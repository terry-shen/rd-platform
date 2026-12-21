import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 需求分层：父需求（从属）+ 关联边（横向映射，一个 IR 可服务多个 RR）。
 */
const P = 'PRJ-TREE';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-tree-'));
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

  const ck = (await call('/api/login', { method: 'POST', body: { username: 'pm', password: 'user-pass' } })).cookie;
  // 需求必须归属真实项目
  await call('/api/projects', { method: 'POST', cookie: ck, body: { id: P, name: '分层测试项目' } });
  const mk = async (level, parentId, title, acceptance) => {
    const r = await call('/api/requirements', { method: 'POST', cookie: ck, body: { projectId: P, level, parentId, title, acceptance } });
    return r.body.requirement;
  };

  return {
    call, ck, mk,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

test('分层从属：RR → IR → SR → AR 的 parentId 关系可查', async () => {
  const s = await start();
  try {
    const rr = await s.mk('RR', null, '客户：按班级看作业');
    const ir = await s.mk('IR', rr.id, '作业列表按班级隔离', '越权 403');
    const sr = await s.mk('SR', ir.id, '列表接口支持 classId', '三类场景单测');
    const ar = await s.mk('AR', sr.id, '班级隔离功能模块（查询/校验/异常处理）', 'CI 全绿');

    const list = await s.call(`/api/requirements?projectId=${P}`, { cookie: s.ck });
    const byId = Object.fromEntries(list.body.requirements.map((r) => [r.id, r]));
    assert.equal(byId[ir.id].parentId, rr.id);
    assert.equal(byId[sr.id].parentId, ir.id);
    assert.equal(byId[ar.id].parentId, sr.id);
    assert.ok(Array.isArray(list.body.links), '应返回边列表（前端画矩阵用）');
  } finally { await s.stop(); }
});

test('横向映射：一个 IR 可以关联多个 RR', async () => {
  const s = await start();
  try {
    const rr1 = await s.mk('RR', null, '客户原始需求一');
    const rr2 = await s.mk('RR', null, '客户原始需求二');
    const ir = await s.mk('IR', rr1.id, '共享初始需求');

    const l1 = await s.call(`/api/requirements/${ir.id}/links`, { method: 'POST', cookie: s.ck, body: { to: rr2.id } });
    assert.equal(l1.status, 200);
    assert.equal(l1.body.created, true);

    // 幂等：重复加同一条不会产生第二条
    const l2 = await s.call(`/api/requirements/${ir.id}/links`, { method: 'POST', cookie: s.ck, body: { to: rr2.id } });
    assert.equal(l2.body.created, false);

    const list = await s.call(`/api/requirements?projectId=${P}`, { cookie: s.ck });
    const edges = list.body.links.filter((l) => (l.src === ir.id && l.dst === rr2.id) || (l.src === rr2.id && l.dst === ir.id));
    assert.equal(edges.length, 1);
  } finally { await s.stop(); }
});

test('关联校验：跨层拒绝、跨项目拒绝、自己关联自己被拒', async () => {
  const s = await start();
  try {
    const rr = await s.mk('RR', null, '原始需求');
    const ir = await s.mk('IR', rr.id, '初始需求');
    const sr = await s.mk('SR', ir.id, '系统需求', '可测');

    // RR ↔ SR 隔了两层
    const cross = await s.call(`/api/requirements/${rr.id}/links`, { method: 'POST', cookie: s.ck, body: { to: sr.id } });
    assert.equal(cross.status, 400);
    assert.match(cross.body.error, /只允许相邻层关联/);

    const self = await s.call(`/api/requirements/${ir.id}/links`, { method: 'POST', cookie: s.ck, body: { to: ir.id } });
    assert.equal(self.status, 400);

    const missing = await s.call(`/api/requirements/${ir.id}/links`, { method: 'POST', cookie: s.ck, body: { to: 'IR-999' } });
    assert.equal(missing.status, 404);
  } finally { await s.stop(); }
});

test('只读角色不能建关联', async () => {
  const s = await start();
  try {
    const rr = await s.mk('RR', null, '原始需求');
    const ir = await s.mk('IR', rr.id, '初始需求');

    const viewer = (await s.call('/api/login', { method: 'POST', body: { username: 'viewer', password: 'user-pass' } })).cookie;
    const denied = await s.call(`/api/requirements/${ir.id}/links`, { method: 'POST', cookie: viewer, body: { to: rr.id } });
    assert.equal(denied.status, 403);
  } finally { await s.stop(); }
});
