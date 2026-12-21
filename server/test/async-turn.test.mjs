import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 异步讨论：一轮真调模型要 2–4 分钟，同步等待会超时/丢结果。
 * 改成 立刻返回 turnId → 轮询进度（带已产出输出）。
 */
const P = 'PRJ-TURN';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-turn-'));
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
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: P, name: '异步讨论' } });
  const agent = (await call('/api/agents', {
    method: 'POST', cookie: pm,
    body: { name: '假智能体', executorId: 'dsh', model: null },   // dsh 没有 CLI → 会立刻失败，方便测状态机
  })).body.agent;
  const task = (await call('/api/tasks', {
    method: 'POST', cookie: pm,
    body: { projectId: P, title: '异步任务', agentId: agent.id, executorId: 'dsh' },
  })).body.task;

  return {
    call, pm, task, port,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

test('异步讨论：立刻返回 turnId，不阻塞', async () => {
  const s = await start();
  try {
    const t0 = Date.now();
    const r = await s.call(`/api/tasks/${s.task.id}/turns`, { method: 'POST', cookie: s.pm, body: { content: '给个方案' } });
    const cost = Date.now() - t0;
    assert.equal(r.status, 200);
    assert.ok(r.body.turnId, '应返回 turnId');
    assert.equal(r.body.status, 'running');
    assert.ok(cost < 2000, `应立即返回，实际 ${cost}ms`);
  } finally { await s.stop(); }
});

test('轮询：能查到状态，失败的轮次带错误信息', async () => {
  const s = await start();
  try {
    const started = await s.call(`/api/tasks/${s.task.id}/turns`, { method: 'POST', cookie: s.pm, body: { content: '跑一下' } });
    let last = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      last = await s.call(`/api/tasks/${s.task.id}/turns/${started.body.turnId}`, { cookie: s.pm });
      if (last.body.status !== 'running') break;
    }
    assert.equal(last.status, 200);
    assert.ok(['done', 'failed'].includes(last.body.status), `最终状态应结束，实际 ${last.body.status}`);
    assert.ok(Array.isArray(last.body.lines), '应带输出行');
    if (last.body.status === 'failed') assert.ok(last.body.error, '失败要给出原因');
  } finally { await s.stop(); }
});

test('轮询守卫：不存在的 turnId 404；空内容 400', async () => {
  const s = await start();
  try {
    const bad = await s.call(`/api/tasks/${s.task.id}/turns/turn-nope`, { cookie: s.pm });
    assert.equal(bad.status, 404);

    const empty = await s.call(`/api/tasks/${s.task.id}/turns`, { method: 'POST', cookie: s.pm, body: { content: '  ' } });
    assert.equal(empty.status, 400);
  } finally { await s.stop(); }
});

test('同步端点仍然可用（兼容旧调用与测试）', async () => {
  const s = await start();
  try {
    const r = await s.call(`/api/tasks/${s.task.id}/messages`, { method: 'POST', cookie: s.pm, body: { content: '同步跑一次' } });
    // dsh 没有 CLI：要么 200（有回复），要么 400（明确说执行器不可用），绝不能 500
    assert.ok([200, 400].includes(r.status), `实际 ${r.status}`);
    if (r.status === 200) assert.ok(Array.isArray(r.body.messages), '同步端点仍返回完整消息');
    else assert.match(r.body.error, /DSH|CLI|执行器/i);
  } finally { await s.stop(); }
});
