import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 智能体 CRUD：创建 / 修改（约束调整）/ 删除（软删，历史作业仍可追溯）
 */
async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-agent-'));
  const built = buildServer({ dataDir });
  ensureAdmin(built.authDb, { password: 'admin-pass' });
  seedUsers(built.authDb, 'user-pass');
  await new Promise((r) => built.server.listen(0, '127.0.0.1', r));
  const port = built.server.address().port;

  const call = async (p, opt = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: opt.method ?? 'GET',
      headers: { 'content-type': 'application/json', ...(opt.cookie ? { cookie: opt.cookie } : {}) },
      body: opt.body ? JSON.stringify(opt.body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})), cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };

  const pm = (await call('/api/login', { method: 'POST', body: { username: 'pm', password: 'user-pass' } })).cookie;
  // 任务必须挂在真实项目下，且派活者得是项目成员
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: 'PRJ-AGENT', name: '智能体测试项目' } });
  return {
    call, pm, built,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

async function makeAgent(s) {
  const r = await s.call('/api/agents', {
    method: 'POST', cookie: s.pm,
    body: { name: '设计智能体', role: 'designer', executorId: 'opencode', model: 'volcengine/deepseek-v4.1-flash', systemPrompt: '你是设计人员' },
  });
  return r.body.agent;
}

test('创建：名称/角色/执行器/模型/提示词都能带', async () => {
  const s = await start();
  try {
    const a = await makeAgent(s);
    assert.ok(a.id);
    assert.equal(a.role, 'designer');
    assert.equal(a.executorId, 'opencode');
    assert.match(a.model, /deepseek/);
  } finally { await s.stop(); }
});

test('创建/修改：智能体可绑定多个可选 Skill 技能', async () => {
  const s = await start();
  try {
    const createdSkill = await s.call('/api/skills', {
      method: 'POST', cookie: s.pm,
      body: { name: 'agent-design-check', description: '设计检查', prompt: '检查验收标准与边界', tools: [] },
    });
    assert.equal(createdSkill.status, 201, JSON.stringify(createdSkill.body).slice(0, 200));
    const r = await s.call('/api/agents', {
      method: 'POST', cookie: s.pm,
      body: {
        name: '带技能智能体', role: 'designer', executorId: 'opencode',
        systemPrompt: '设计', skills: ['agent-design-check'],
      },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.agent.skills, ['agent-design-check']);

    const list = await s.call('/api/agents', { cookie: s.pm });
    assert.deepEqual(list.body.agents.find((a) => a.id === r.body.agent.id).skills, ['agent-design-check']);

    const p = await s.call(`/api/agents/${r.body.agent.id}`, {
      method: 'PATCH', cookie: s.pm, body: { skills: [] },
    });
    assert.equal(p.status, 200);
    assert.deepEqual(p.body.agent.skills, []);

    const unknown = await s.call(`/api/agents/${r.body.agent.id}`, {
      method: 'PATCH', cookie: s.pm, body: { skills: ['not-exist-skill'] },
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error, /未知技能/);
  } finally { await s.stop(); }
});

test('修改：名称 / 提示词 / 模型 / 执行器都能改（约束调整场景）', async () => {
  const s = await start();
  try {
    const a = await makeAgent(s);
    const p1 = await s.call(`/api/agents/${a.id}`, { method: 'PATCH', cookie: s.pm, body: { name: '设计智能体 v2', systemPrompt: '产出必须含验收标准' } });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.agent.name, '设计智能体 v2');
    assert.match(p1.body.agent.systemPrompt, /验收标准/);

    const p2 = await s.call(`/api/agents/${a.id}`, { method: 'PATCH', cookie: s.pm, body: { model: 'volcengine/deepseek-v4-pro' } });
    assert.equal(p2.body.agent.model, 'volcengine/deepseek-v4-pro');

    const p3 = await s.call(`/api/agents/${a.id}`, { method: 'PATCH', cookie: s.pm, body: { executorId: 'codex' } });
    assert.equal(p3.body.agent.executorId, 'codex');

    const bad = await s.call(`/api/agents/${a.id}`, { method: 'PATCH', cookie: s.pm, body: { name: '   ' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /名称不能为空/);
  } finally { await s.stop(); }
});

test('删除：软删，列表里消失，历史作业仍引用得到', async () => {
  const s = await start();
  try {
    const a = await makeAgent(s);
    const t = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: 'PRJ-AGENT', title: '历史作业', agentId: a.id, executorId: 'opencode' } });
    assert.equal(t.status, 201, `任务应能创建：${JSON.stringify(t.body).slice(0, 120)}`);

    const del = await s.call(`/api/agents/${a.id}`, { method: 'DELETE', cookie: s.pm, body: {} });
    assert.equal(del.status, 200);
    assert.equal(del.body.referencedBy, 1);

    const list = await s.call('/api/agents', { cookie: s.pm });
    assert.equal(list.body.agents.length, 0, '列表里不应再出现');

    const task = await s.call(`/api/tasks/${t.body.task.id}`, { cookie: s.pm });
    assert.equal(task.status, 200);
    assert.equal(task.body.task.agentId, a.id, '历史作业仍保留 agentId，可追溯');

    const again = await s.call(`/api/agents/${a.id}`, { method: 'DELETE', cookie: s.pm, body: {} });
    assert.equal(again.status, 409);
  } finally { await s.stop(); }
});

test('删除：有进行中的作业时拒绝（不能一边删一边用）', async () => {
  const s = await start();
  try {
    const a = await makeAgent(s);
    const t = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: 'PRJ-AGENT', title: '跑着的作业', agentId: a.id, executorId: 'opencode' } });
    // 直接改状态为 running（不真起进程，避免测试跑 1 分钟）
    s.built.domain.store.putTask({ ...s.built.domain.store.getTask(t.body.task.id), state: 'running' });
    const del = await s.call(`/api/agents/${a.id}`, { method: 'DELETE', cookie: s.pm, body: {} });
    assert.equal(del.status, 409);
    assert.match(del.body.error, /进行中的作业/);
  } finally { await s.stop(); }
});
