import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 可见性：
 *   项目经理（项目成员里的 pm/req_manager）→ 本项目全部需求与作业
 *   普通员工 → 只看自己负责/自己派活的需求（含祖先链路）、自己的作业
 *   知识库/技能库 → 全局可见
 */
async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-scope-'));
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
  return {
    call, login,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

async function seedProject(s) {
  const pm = await s.login('pm');
  await s.call('/api/projects', { method: 'POST', cookie: pm, body: { id: 'PRJ-A', name: '项目A' } });
  await s.call('/api/projects', { method: 'POST', cookie: pm, body: { id: 'PRJ-B', name: '项目B' } });
  const add = await s.call('/api/projects/PRJ-A/members', { method: 'POST', cookie: pm, body: { userName: 'dev', role: 'developer' } });

  const rr = await s.call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: 'PRJ-A', level: 'RR', title: '客户原始需求' } });
  const ir = await s.call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: 'PRJ-A', level: 'IR', parentId: rr.body.requirement.id, title: '初始需求' } });
  const mine = await s.call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: 'PRJ-A', level: 'SR', parentId: ir.body.requirement.id, title: '我的需求', acceptance: 'y' } });
  await s.call(`/api/requirements/${mine.body.requirement.id}`, { method: 'PATCH', cookie: pm, body: { owner: 'dev' } });
  const other = await s.call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: 'PRJ-A', level: 'SR', parentId: ir.body.requirement.id, title: '别人的需求', acceptance: 'z' } });
  await s.call(`/api/requirements/${other.body.requirement.id}`, { method: 'PATCH', cookie: pm, body: { owner: 'reviewer' } });
  await s.call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: 'PRJ-B', level: 'RR', title: 'B 原始需求' } });

  return { pm, mineId: mine.body.requirement.code ?? mine.body.requirement.id, otherId: other.body.requirement.code ?? other.body.requirement.id, members: add.body.members };
}

test('建项目时创建者自动成为项目经理（否则无法自举）', async () => {
  const s = await start();
  try {
    const pm = await s.login('pm');
    await s.call('/api/projects', { method: 'POST', cookie: pm, body: { id: 'PRJ-Z', name: '自举' } });
    const members = await s.call('/api/projects/PRJ-Z/members', { cookie: pm });
    assert.ok(members.body.members.some((m) => m.userName === 'pm' && m.role === 'pm'));
  } finally { await s.stop(); }
});

test('项目可见：pm 看自己的两个项目，dev 只看被加入的那个，admin 全看', async () => {
  const s = await start();
  try {
    await seedProject(s);
    const dev = await s.login('dev');
    const admin = (await s.call('/api/login', { method: 'POST', body: { username: 'admin', password: 'admin-pass' } })).cookie;
    const pm = await s.login('pm');

    const devP = await s.call('/api/projects', { cookie: dev });
    assert.deepEqual(devP.body.projects.map((p) => p.id), ['PRJ-A'], 'dev 只看到 PRJ-A');

    const pmP = await s.call('/api/projects', { cookie: pm });
    assert.equal(pmP.body.projects.length, 2);

    const adminP = await s.call('/api/projects', { cookie: admin });
    assert.equal(adminP.body.projects.length, 2);
  } finally { await s.stop(); }
});

test('需求可见：pm 看项目全部；dev 只看自己的 + 祖先链路，看不到同事的', async () => {
  const s = await start();
  try {
    const { pm, mineId, otherId } = await seedProject(s);
    const dev = await s.login('dev');

    const pmView = await s.call('/api/requirements?projectId=PRJ-A', { cookie: pm });
    assert.equal(pmView.body.requirements.length, 4, 'pm 看到全部 4 条');

    const devView = await s.call('/api/requirements?projectId=PRJ-A', { cookie: dev });
    const ids = devView.body.requirements.map((r) => r.code ?? r.id);
    assert.ok(ids.includes(mineId), '自己的需求可见');
    assert.ok(!ids.includes(otherId), '同事的需求不可见');
    assert.ok(ids.some((id) => id.startsWith('RR-')), '祖先链路可见，才能看懂上下文');
    assert.equal(devView.body.scoped, true);
  } finally { await s.stop(); }
});

test('作业可见：dev 只看自己派的活，pm 看全部', async () => {
  const s = await start();
  try {
    const { pm } = await seedProject(s);
    const dev = await s.login('dev');
    await s.call('/api/tasks', { method: 'POST', cookie: pm, body: { projectId: 'PRJ-A', title: 'pm 的活', executorId: 'opencode' } });
    await s.call('/api/tasks', { method: 'POST', cookie: dev, body: { projectId: 'PRJ-A', title: 'dev 的活', executorId: 'opencode' } });

    const pmTasks = await s.call('/api/tasks?projectId=PRJ-A', { cookie: pm });
    assert.equal(pmTasks.body.tasks.length, 2);

    const devTasks = await s.call('/api/tasks?projectId=PRJ-A', { cookie: dev });
    assert.equal(devTasks.body.tasks.length, 1);
    assert.equal(devTasks.body.tasks[0].title, 'dev 的活');
  } finally { await s.stop(); }
});

test('员工不能管理项目成员；项目经理可以', async () => {
  const s = await start();
  try {
    const { pm } = await seedProject(s);
    const dev = await s.login('dev');
    const denied = await s.call('/api/projects/PRJ-A/members', { method: 'POST', cookie: dev, body: { userName: 'reviewer', role: 'tester' } });
    assert.equal(denied.status, 403);

    const ok = await s.call('/api/projects/PRJ-A/members', { method: 'POST', cookie: pm, body: { userName: 'reviewer', role: 'tester' } });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.members.some((m) => m.userName === 'reviewer' && m.role === 'tester'));
  } finally { await s.stop(); }
});

test('知识库与技能库是全局的：不在项目里的员工也能读', async () => {
  const s = await start();
  try {
    const pm = await s.login('pm');
    await s.call('/api/knowledge', { method: 'POST', cookie: pm, body: { title: '全局规范', content: '对所有项目生效' } });
    await s.call('/api/skills', { method: 'POST', cookie: pm, body: { name: 'global-skill', prompt: 'x' } });

    const dev = await s.login('dev');
    assert.equal((await s.call('/api/knowledge', { cookie: dev })).body.items.length, 1);
    assert.equal((await s.call('/api/skills', { cookie: dev })).body.skills.length, 1);
  } finally { await s.stop(); }
});

test('兼容历史项目：没有成员记录时全局 pm 兜底（否则老数据对谁都不可见）', async () => {
  const s = await start();
  try {
    const pm = await s.login('pm');
    await s.call('/api/projects', { method: 'POST', cookie: pm, body: { id: 'PRJ-OLD', name: '老项目' } });
    // 清掉成员记录，模拟升级前的历史项目
    await s.call('/api/projects/PRJ-OLD/members/pm/pm', { method: 'DELETE', cookie: pm, body: {} });

    const pmProjects = await s.call('/api/projects', { cookie: pm });
    assert.ok(pmProjects.body.projects.some((p) => p.id === 'PRJ-OLD'), 'pm 仍能看到历史项目');

    const members = await s.call('/api/projects/PRJ-OLD/members', { cookie: pm });
    assert.equal(members.status, 200, 'pm 仍能管理历史项目的成员');

    const dev = await s.login('dev');
    const devProjects = await s.call('/api/projects', { cookie: dev });
    assert.equal(devProjects.body.projects.some((p) => p.id === 'PRJ-OLD'), false, 'dev 不该凭空看到老项目');
  } finally { await s.stop(); }
});
