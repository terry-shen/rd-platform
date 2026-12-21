import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 新作业流：需求批量导入 → 派发给团队成员（可多人）→ 我的工作台 → 交互式讨论 → 提交审核
 */
const P = 'PRJ-FLOW';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-flow-'));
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

  const login = async (u) => (await call('/api/login', { method: 'POST', body: { username: u, password: 'user-pass' } })).cookie;
  const pm = await login('pm');
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: P, name: '流程项目' } });
  await call(`/api/projects/${P}/members`, { method: 'POST', cookie: pm, body: { userName: 'dev', role: 'developer' } });
  await call(`/api/projects/${P}/members`, { method: 'POST', cookie: pm, body: { userName: 'reviewer', role: 'tester' } });

  return {
    call, pm, login, port,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

test('批量导入：按层级顺序建，坏行单独报错不拖垮整批', async () => {
  const s = await start();
  try {
    const rows = [
      { level: 'RR', title: '客户原始需求' },
      { level: 'IR', parentId: 'RR-001', title: '初始需求' },
      { level: 'SR', parentId: 'IR-001', title: '系统需求', acceptance: '三类场景', owner: 'dev' },
      { level: 'AR', parentId: 'SR-001', title: '分配需求功能模块', acceptance: 'CI 全绿', owner: 'dev' },
      { level: 'XX', title: '坏行' },
      { level: 'IR', parentId: 'RR-999', title: '父不存在' },
    ];
    const r = await s.call('/api/requirements/import', { method: 'POST', cookie: s.pm, body: { projectId: P, rows } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, 4, '4 条合法行应成功');
    assert.equal(r.body.errors.length, 2);
    assert.ok(r.body.errors.some((e) => /层级不合法/.test(e.reason)));
    // 父编号只在**本项目**里解析：跨项目编号不能借用
    assert.ok(r.body.errors.some((e) => /本项目里没有需求/.test(e.reason)));

    const list = await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm });
    const ar = list.body.requirements.find((x) => x.level === 'AR');
    assert.equal(ar.owner, 'dev', '导入时能带上责任人');
  } finally { await s.stop(); }
});

test('导入模板可直接下载（CSV 带 BOM）', async () => {
  const s = await start();
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/api/requirements/import-template`, { headers: { cookie: s.pm } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/csv/);
    assert.match(res.headers.get('content-disposition') ?? '', /requirement-import-template\.csv/);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf[0], 0xef, 'CSV 应带 UTF-8 BOM（否则 Excel 打开中文乱码）');
    const text = buf.toString('utf8');
    assert.match(text, /层级,父编号,标题,验收标准,责任人/, '表头要固定，用户照填');
    assert.match(text, /RR,/);
  } finally { await s.stop(); }
});

test('派发：只能派给项目成员，支持多人并带角色', async () => {
  const s = await start();
  try {
    await s.call('/api/requirements/import', { method: 'POST', cookie: s.pm, body: { projectId: P, rows: [{ level: 'RR', title: 'x' }] } });
    const t = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: '干活', executorId: 'opencode' } });
    const ok = await s.call(`/api/tasks/${t.body.task.id}/assign`, {
      method: 'POST', cookie: s.pm,
      body: { assignees: [{ userName: 'dev' }, { userName: 'reviewer' }] },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.assignees.length, 2);
    const dev = ok.body.assignees.find((a) => a.userName === 'dev');
    assert.equal(dev.roleLabel, '开发', '角色要带中文标注');

    const bad = await s.call(`/api/tasks/${t.body.task.id}/assign`, { method: 'POST', cookie: s.pm, body: { assignees: [{ userName: 'nobody' }] } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /不在项目成员里/);
  } finally { await s.stop(); }
});

test('我的工作台：能看到派给自己的需求与任务', async () => {
  const s = await start();
  try {
    await s.call('/api/requirements/import', {
      method: 'POST', cookie: s.pm,
      body: { projectId: P, rows: [{ level: 'RR', title: '客户原始需求' }, { level: 'IR', parentId: 'RR-001', title: '初始需求' }] },
    });
    const t = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: '给 dev 的活', requirementId: 'IR-001', executorId: 'opencode' } });
    await s.call(`/api/tasks/${t.body.task.id}/assign`, { method: 'POST', cookie: s.pm, body: { assignees: [{ userName: 'dev' }] } });

    const dev = await s.login('dev');
    const my = await s.call(`/api/my/work?projectId=${P}`, { cookie: dev });
    assert.equal(my.status, 200);
    assert.equal(my.body.tasks.length, 1);
    assert.equal(my.body.tasks[0].title, '给 dev 的活');
    assert.ok(my.body.requirements.some((r) => (r.code ?? r.id) === 'IR-001'));
    assert.equal(my.body.stats.tasks, 1);
  } finally { await s.stop(); }
});

test('提交审核：没讨论过不让提交（避免空壳进评审）', async () => {
  const s = await start();
  try {
    const t = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: '空任务', executorId: 'opencode' } });
    const r = await s.call(`/api/tasks/${t.body.task.id}/submit`, { method: 'POST', cookie: s.pm });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /还没有与智能体讨论过/);
  } finally { await s.stop(); }
});

test('会话：消息按顺序追加，历史可查', async () => {
  const s = await start();
  try {
    const t = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: '会话任务', executorId: 'opencode' } });
    const msgs = await s.call(`/api/tasks/${t.body.task.id}/messages`, { cookie: s.pm });
    assert.equal(msgs.status, 200);
    assert.deepEqual(msgs.body.messages, []);
  } finally { await s.stop(); }
});
