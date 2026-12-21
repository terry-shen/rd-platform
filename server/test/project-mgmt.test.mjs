import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 项目管理：建（带说明 + 指定经理）/ 改 / 删（连根拔起，需手打编号确认）
 */
const P = 'PRJ-MGMT';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-mgmt-'));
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
    method: 'POST',
    body: { username: u, password: u === 'admin' ? 'admin-pass' : 'user-pass' },
  })).cookie;
  return { call, login, stop: async () => {
    await new Promise((r) => built.server.close(r));
    built.domain.close();
    built.authDb.close();
  } };
}

test('建项目：带信息说明 + 指定项目经理；经理登录后能看到', async () => {
  const s = await start();
  try {
    const admin = await s.login('admin');
    const r = await s.call('/api/projects', {
      method: 'POST', cookie: admin,
      body: { id: P, name: '角色权限系统', description: '目标：打通角色与权限；边界：不含单点登录', manager: 'pm' },
    });
    assert.equal(r.status, 201);
    assert.match(r.body.project.description, /角色与权限/);
    assert.equal(r.body.project.manager, 'pm');

    const pm = await s.login('pm');
    const mine = await s.call('/api/projects', { cookie: pm });
    assert.ok(mine.body.projects.some((p) => p.id === P), '被指定的经理登录后应能看到');
  } finally { await s.stop(); }
});

test('改项目：名称/说明/经理都能改，非经理不能改', async () => {
  const s = await start();
  try {
    const admin = await s.login('admin');
    await s.call('/api/projects', { method: 'POST', cookie: admin, body: { id: P, name: '原名', manager: 'pm' } });

    const pm = await s.login('pm');
    const u = await s.call(`/api/projects/${P}`, { method: 'PATCH', cookie: pm, body: { name: '新名', description: '补充说明' } });
    assert.equal(u.status, 200);
    assert.equal(u.body.project.name, '新名');
    assert.equal(u.body.project.description, '补充说明');

    const dev = await s.login('dev');
    const denied = await s.call(`/api/projects/${P}`, { method: 'PATCH', cookie: dev, body: { name: 'x' } });
    assert.equal(denied.status, 403);
  } finally { await s.stop(); }
});

test('删除项目：必须手打项目编号；确认后连需求/作业一起清空', async () => {
  const s = await start();
  try {
    const admin = await s.login('admin');
    await s.call('/api/projects', { method: 'POST', cookie: admin, body: { id: P, name: '要删的项目' } });
  await s.call('/api/requirements', { method: 'POST', cookie: admin, body: { projectId: P, level: 'RR', title: '需求一' } });
    await s.call('/api/tasks', { method: 'POST', cookie: admin, body: { projectId: P, title: '作业一', executorId: 'opencode' } });

    const pv = await s.call(`/api/projects/${P}/delete-preview`, { cookie: admin });
    assert.equal(pv.status, 200);
    assert.equal(pv.body.counts.requirements, 1);
    assert.equal(pv.body.counts.tasks, 1);
    assert.match(pv.body.confirmHint, new RegExp(P));

    // 不填确认 → 拒绝
    const no = await s.call(`/api/projects/${P}`, { method: 'DELETE', cookie: admin, body: {} });
    assert.equal(no.status, 400);
    assert.match(no.body.error, /危险操作/);

    // 填错 → 拒绝
    const wrong = await s.call(`/api/projects/${P}`, { method: 'DELETE', cookie: admin, body: { confirm: 'WRONG' } });
    assert.equal(wrong.status, 400);

    // 正确确认 → 全删
    const del = await s.call(`/api/projects/${P}`, { method: 'DELETE', cookie: admin, body: { confirm: P } });
    assert.equal(del.status, 200);
    assert.equal(del.body.counts.project, 1);
    assert.equal(del.body.counts.requirements, 1);

    const after = await s.call('/api/projects', { cookie: admin });
    assert.equal(after.body.projects.some((p) => p.id === P), false);
    const reqs = await s.call(`/api/requirements?projectId=${P}`, { cookie: admin });
    assert.equal(reqs.body.requirements.length, 0, '需求应清空');
  } finally { await s.stop(); }
});

test('删除项目：非项目经理不能删', async () => {
  const s = await start();
  try {
    const admin = await s.login('admin');
    await s.call('/api/projects', { method: 'POST', cookie: admin, body: { id: P, name: '受保护' } });
    const dev = await s.login('dev');
    const r = await s.call(`/api/projects/${P}`, { method: 'DELETE', cookie: dev, body: { confirm: P } });
    assert.equal(r.status, 403);
  } finally { await s.stop(); }
});
