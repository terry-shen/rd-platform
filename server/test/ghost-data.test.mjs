import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 「建了却看不到」的幽灵数据：非项目成员不能往该项目写数据。
 * 建成功但自己看不见，比直接 403 更糟。
 */
const P = 'PRJ-GHOST';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-ghost-'));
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

  const admin = await login('admin');
  await call('/api/projects', { method: 'POST', cookie: admin, body: { id: P, name: '幽灵项目' } });
  return { call, login, admin, stop: async () => {
    await new Promise((r) => built.server.close(r));
    built.domain.close();
    built.authDb.close();
  } };
}

const mkCR = (call, cookie, title = 'x') => call('/api/requirements', { method: 'POST', cookie, body: { projectId: P, level: 'RR', title } });

test('非成员（有 req.write 也不行）不能在这个项目建需求；加进成员后就可以', async () => {
  const s = await start();
  try {
    const pm = await s.login('pm');
    const denied = await mkCR(s.call, pm, '我要偷偷建');
    assert.equal(denied.status, 403);
    assert.match(denied.body.error, /不是项目 .* 的成员/, '应说明"不是成员"，而不是含混的 forbidden');

    const after = await s.call(`/api/requirements?projectId=${P}`, { cookie: s.admin });
    assert.equal(after.body.requirements.length, 0, '被拒的数据不能落库');

    // 加进项目后就能建
    await s.call(`/api/projects/${P}/members`, { method: 'POST', cookie: s.admin, body: { userName: 'pm', role: 'pm' } });
    const ok = await mkCR(s.call, pm, '成员建的');
    assert.equal(ok.status, 201);

    // 建完必须能看见（这正是用户遇到的问题）
    const mine = await s.call(`/api/requirements?projectId=${P}`, { cookie: pm });
    assert.equal(mine.body.requirements.length, 1);
  } finally { await s.stop(); }
});

test('没有 req.write 的角色连建都进不来（RBAC 第一道）', async () => {
  const s = await start();
  try {
    await s.call(`/api/projects/${P}/members`, { method: 'POST', cookie: s.admin, body: { userName: 'reviewer', role: 'tester' } });
    const rev = await s.login('reviewer');
    const r = await mkCR(s.call, rev, '评审想建');
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'forbidden');
  } finally { await s.stop(); }
});

test('非成员也不能改 / 删 / 查明细 / 建作业 / 导入', async () => {
  const s = await start();
  try {
    const cr = await mkCR(s.call, s.admin, '正常需求');
    const id = cr.body.requirement.id;
    const pm = await s.login('pm');   // 有 req.write，但不是成员

    assert.equal((await s.call(`/api/requirements/${id}`, { method: 'PATCH', cookie: pm, body: { title: 'x' } })).status, 403);
    assert.equal((await s.call(`/api/requirements/${id}`, { method: 'DELETE', cookie: pm, body: {} })).status, 403);
    assert.equal((await s.call(`/api/requirements/${id}/detail`, { cookie: pm })).status, 403);
    assert.equal((await s.call('/api/tasks', { method: 'POST', cookie: pm, body: { projectId: P, title: 'x', executorId: 'opencode' } })).status, 403);
    assert.equal((await s.call('/api/requirements/import', { method: 'POST', cookie: pm, body: { projectId: P, rows: [{ level: 'RR', title: 'x' }] } })).status, 403);
  } finally { await s.stop(); }
});
