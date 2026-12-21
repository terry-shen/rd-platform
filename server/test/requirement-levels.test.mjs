import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * IPD 模型：RR（原始需求）是入口，IR/SR/AR 必须逐层挂在父级下。
 * 旧 CR/OR 数据只读兼容，不再允许新建。
 */
const P = 'PRJ-LV';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-lv-'));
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
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: P, name: '分层起点' } });
  return {
    call, pm,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

const mk = (call, pm, body) => call('/api/requirements', { method: 'POST', cookie: pm, body: { projectId: P, ...body } });

test('入口只能是 RR：RR 可无父，IR/SR/AR 无父都被拒', async () => {
  const s = await start();
  try {
    const rr = await mk(s.call, s.pm, { level: 'RR', title: '客户原始需求' });
    assert.equal(rr.status, 201);
    assert.equal(rr.body.requirement.parentId, null);

    for (const level of ['IR', 'SR', 'AR']) {
      const r = await mk(s.call, s.pm, { level, title: `直接开始的 ${level}`, acceptance: 'x' });
      assert.equal(r.status, 400, `${level} 不应允许无父创建`);
      assert.match(r.body.error, /必须挂在/);
    }
  } finally { await s.stop(); }
});

test('旧层级 CR/OR 不再允许新建', async () => {
  const s = await start();
  try {
    for (const level of ['CR', 'OR']) {
      const r = await mk(s.call, s.pm, { level, title: `旧层级 ${level}`, acceptance: 'x' });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /RR\/IR\/SR\/AR/);
    }
  } finally { await s.stop(); }
});

test('正确父子链 RR→IR→SR→AR 可以创建；RR 不能带父', async () => {
  const s = await start();
  try {
    const rr = await mk(s.call, s.pm, { level: 'RR', title: '原始需求' });
    assert.equal(rr.status, 201);
    const rr2 = await mk(s.call, s.pm, { level: 'RR', parentId: rr.body.requirement.id, title: '带父 RR' });
    assert.equal(rr2.status, 400);
    assert.match(rr2.body.error, /不能有父需求/);

    const ir = await mk(s.call, s.pm, { level: 'IR', parentId: rr.body.requirement.id, title: '初始需求' });
    assert.equal(ir.status, 201);
    const sr = await mk(s.call, s.pm, { level: 'SR', parentId: ir.body.requirement.id, title: '系统需求', acceptance: '三类场景' });
    assert.equal(sr.status, 201);
    const ar = await mk(s.call, s.pm, { level: 'AR', parentId: sr.body.requirement.id, title: '分配需求：班级隔离功能模块', acceptance: '用例全绿' });
    assert.equal(ar.status, 201);
  } finally { await s.stop(); }
});

test('填了父需求就必须相邻：IR 挂 RR 可以，IR 挂 SR 不行', async () => {
  const s = await start();
  try {
    const rr = await mk(s.call, s.pm, { level: 'RR', title: '原始需求' });
    const ir = await mk(s.call, s.pm, { level: 'IR', parentId: rr.body.requirement.id, title: '初始需求' });
    assert.equal(ir.status, 201);

    const bad = await mk(s.call, s.pm, { level: 'IR', parentId: ir.body.requirement.id, title: '跨层' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /跨层/);
  } finally { await s.stop(); }
});

test('批量导入使用 RR→IR→SR→AR，并拒绝旧层级', async () => {
  const s = await start();
  try {
    const r = await s.call('/api/requirements/import', {
      method: 'POST', cookie: s.pm,
      body: {
        projectId: P,
        rows: [
          { level: 'RR', parentId: '', title: '客户原始需求' },
          { level: 'IR', parentId: 'RR-001', title: '初始需求' },
          { level: 'SR', parentId: 'IR-001', title: '系统需求', acceptance: '三类场景' },
          { level: 'AR', parentId: 'SR-001', title: '分配需求功能模块', acceptance: '用例全绿' },
          { level: 'CR', parentId: '', title: '旧 CR' },
          { level: 'OR', parentId: '', title: '旧 OR' },
        ],
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, 4);
    assert.equal(r.body.errors.length, 2);
    assert.ok(r.body.errors.every((e) => /层级不合法/.test(e.reason)));
  } finally { await s.stop(); }
});
