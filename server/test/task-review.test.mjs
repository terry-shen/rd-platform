import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';
import { parseOutputJson, validateOutputs, buildDiscussionDigest } from '../lib/task-output.mjs';

/**
 * 审核闭环：提交审核必须指定审核人 + 产出清单；审核通过才生成 SR/AR。
 */
const P = 'PRJ-REVIEW';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-review-'));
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
  const login = async (u) => (await call('/api/login', {
    method: 'POST', body: { username: u, password: u === 'admin' ? 'admin-pass' : 'user-pass' },
  })).cookie;

  const pm = await login('pm');
  const dev = await login('dev');
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: P, name: '审核闭环' } });
  await call(`/api/projects/${P}/members`, { method: 'POST', cookie: pm, body: { userName: 'dev', role: 'developer' } });

  const rr = (await call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: P, level: 'RR', title: '客户原始需求' } })).body.requirement;
  const ir = (await call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: P, level: 'IR', parentId: rr.id, title: '登录页与主页面分离' } })).body.requirement;
  // dev 是这条需求的责任人（否则他没权限提交/讨论）；pm 作为项目经理也有权限
  await call(`/api/requirements/` + encodeURIComponent(ir.id), {
    method: 'PATCH', cookie: pm, body: { owner: 'dev' },
  });
  // 文档是提交审核的硬门槛：setup 里先补一份，免得每个用例都要自己造
  await call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, {
    method: 'POST', cookie: pm,
    body: { title: '测试文档', content: `# 测试文档\n${'内容行\n'.repeat(40)}` },
  });
  const task = (await call('/api/tasks', {
    method: 'POST', cookie: pm,
    body: { projectId: P, title: '登录页拆分设计', requirementId: ir.id, executorId: 'dsh' },
  })).body.task;
  // 塞一条 agent 消息，避免真调模型
  built.domain.store.addMessage({ taskId: task.id, role: 'agent', author: '设计智能体', content: '设计：登录页独立、主页面独立' });

  return {
    call, pm, dev, built, ir, task,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

/* ---------- 纯函数 ---------- */

test('解析产出：只接受 IR / SR / AR，坏的丢弃并说明原因', () => {
  const raw = '```json\n[{"level":"SR","title":"a","description":"来自当前文档的详细说明","acceptance":"b"},{"level":"RR","title":"跨层","description":"x","acceptance":"x"},{"level":"AR","title":"缺验收","description":"来自文档"},{"level":"SR","title":"缺详细说明","acceptance":"b"}]\n```';
  const { items, errors } = parseOutputJson(raw);
  assert.equal(items.length, 1);
  assert.equal(items[0].description, '来自当前文档的详细说明');
  assert.match(errors.join(' '), /只允许 IR \/ SR \/ AR/);
  assert.match(errors.join(' '), /缺少验收标准/);
  assert.match(errors.join(' '), /缺少详细说明/);
});

test('校验产出：空清单、非法层级、缺验收都拒绝', () => {
  assert.throws(() => validateOutputs([]), /至少要有 1 条/);
  assert.throws(() => validateOutputs([{ level: 'RR', title: 'x', acceptance: 'y' }]), /只允许 IR \/ SR \/ AR/);
  assert.throws(() => validateOutputs([{ level: 'SR', title: 'x' }]), /缺少验收标准/);
  const ok = validateOutputs([{ level: 'SR', title: 'a', description: '来自文档', acceptance: 'b' }]);
  assert.equal(ok[0].seq, 1);
  assert.equal(ok[0].description, '来自文档');
});

test('讨论摘要：带上用户诉求与最近的设计产出', () => {
  const d = buildDiscussionDigest([
    { role: 'user', content: '拆分登录页' },
    { role: 'agent', content: '方案 A' },
    { role: 'system', content: '忽略我' },
  ]);
  assert.match(d, /拆分登录页/);
  assert.match(d, /方案 A/);
  assert.ok(!d.includes('忽略我'), 'system 消息不该进摘要');
});

/* ---------- API ---------- */

test('提交审核：必须指定审核人、必须是项目成员、产出不能为空', async () => {
  const s = await start();
  try {
    const noRev = await s.call(`/api/tasks/${s.task.id}/submit`, { method: 'POST', cookie: s.dev, body: { outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] } });
    assert.equal(noRev.status, 400);
    assert.match(noRev.body.error, /必须指定审核人/);

    const notMember = await s.call(`/api/tasks/${s.task.id}/submit`, { method: 'POST', cookie: s.dev, body: { reviewer: 'nobody', outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] } });
    assert.equal(notMember.status, 400);
    assert.match(notMember.body.error, /不是项目成员/);

    const noOut = await s.call(`/api/tasks/${s.task.id}/submit`, { method: 'POST', cookie: s.dev, body: { reviewer: 'dev', outputs: [] } });
    assert.equal(noOut.status, 400);
    assert.match(noOut.body.error, /至少要有 1 条/);
  } finally { await s.stop(); }
});

test('提交审核成功：产出存草稿、任务进 pending、需求树未变', async () => {
  const s = await start();
  try {
    const r = await s.call(`/api/tasks/${s.task.id}/submit`, {
      method: 'POST', cookie: s.dev,
      body: { reviewer: 'dev', outputs: [{ level: 'SR', title: '拆成两个路由', acceptance: '登录页不渲染工作台' }] },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.task.state, 'review');
    assert.equal(r.body.task.reviewState, 'pending');
    assert.equal(r.body.task.reviewer, 'dev');

    const outs = await s.call(`/api/tasks/${s.task.id}/outputs`, { cookie: s.dev });
    assert.equal(outs.body.outputs.length, 1);

    const tree = await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm });
    assert.equal(tree.body.requirements.length, 2, '审核前不能生成需求');
  } finally { await s.stop(); }
});

test('审核通过：IR 作业只产出 SR，任务置 done', async () => {
  const s = await start();
  try {
    const sub = await s.call(`/api/tasks/${s.task.id}/submit`, {
      method: 'POST', cookie: s.dev,
      body: {
        reviewer: 'dev',
        outputs: [
          { level: 'SR', title: '拆成两个路由', acceptance: '登录页不渲染工作台' },
          { level: 'SR', title: '登录后跳工作台', acceptance: '2 秒内进入工作台' },
        ],
      },
    });
    assert.equal(sub.status, 200, JSON.stringify(sub.body).slice(0, 120));

    const r = await s.call(`/api/tasks/${s.task.id}/review`, { method: 'POST', cookie: s.dev, body: { decision: 'approve' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.created.length, 2);

    const tree = (await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm })).body.requirements;
    const byId = new Map(tree.map((x) => [x.id, x]));
    const srs = tree.filter((x) => x.level === 'SR');
    assert.equal(srs.length, 2);
    assert.equal(tree.filter((x) => x.level === 'AR').length, 0, 'IR 作业不该产出 AR');
    assert.ok(srs.every((x) => x.parentId === s.ir.id), 'SR 都挂 IR');

    const ir = byId.get(s.ir.id);
    assert.equal(ir.phase, 'design', 'IR 阶段推进一级');

    const t = await s.call(`/api/tasks/${s.task.id}`, { cookie: s.pm });
    assert.equal(t.body.task.state, 'done');
    assert.equal(t.body.task.reviewState, 'approved');
  } finally { await s.stop(); }
});

test('分层校验：IR 作业不允许交 AR（层级由需求决定）', async () => {
  const s = await start();
  try {
    const r = await s.call(`/api/tasks/${s.task.id}/submit`, {
      method: 'POST', cookie: s.dev,
      body: { reviewer: 'dev', outputs: [{ level: 'AR', title: '错层级的实现动作', acceptance: 'CI 绿' }] },
    });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /只允许 SR/);

    const tree = await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm });
    assert.equal(tree.body.requirements.length, 2, '被拒后需求树不能变');
  } finally { await s.stop(); }
});

test('打回：必须写意见；任务回 draft；意见进会话', async () => {
  const s = await start();
  try {
    await s.call(`/api/tasks/${s.task.id}/submit`, {
      method: 'POST', cookie: s.dev,
      body: { reviewer: 'pm', outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] },
    });

    const noNote = await s.call(`/api/tasks/${s.task.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'reject' } });
    assert.equal(noNote.status, 400);
    assert.match(noNote.body.error, /打回必须写审核意见/);

    const r = await s.call(`/api/tasks/${s.task.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'reject', note: '验收标准不够可测' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.task.state, 'draft');
    assert.equal(r.body.task.reviewState, 'rejected');

    const msgs = await s.call(`/api/tasks/${s.task.id}/messages`, { cookie: s.dev });
    assert.ok(msgs.body.messages.some((m) => m.content.includes('验收标准不够可测')), '意见要进会话');
  } finally { await s.stop(); }
});

test('权限：非审核人且非项目经理不能审核', async () => {
  const s = await start();
  try {
    await s.call(`/api/tasks/${s.task.id}/submit`, {
      method: 'POST', cookie: s.dev,
      body: { reviewer: 'pm', outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] },
    });
    // dev 指定给 pm 审，dev 自己不是审核人也不是项目经理 → 403
    const r = await s.call(`/api/tasks/${s.task.id}/review`, { method: 'POST', cookie: s.dev, body: { decision: 'approve' } });
    assert.equal(r.status, 403);
  } finally { await s.stop(); }
});

test('待我审核：审核人能看到，重复审核 409', async () => {
  const s = await start();
  try {
    await s.call(`/api/tasks/${s.task.id}/submit`, {
      method: 'POST', cookie: s.dev,
      body: { reviewer: 'pm', outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] },
    });
    const pending = await s.call(`/api/reviews/pending?projectId=${P}`, { cookie: s.pm });
    assert.ok(pending.body.tasks.some((t) => t.id === s.task.id));

    await s.call(`/api/tasks/${s.task.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'approve' } });
    const again = await s.call(`/api/tasks/${s.task.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'approve' } });
    assert.equal(again.status, 409);
  } finally { await s.stop(); }
});
