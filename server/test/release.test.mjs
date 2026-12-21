import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers, seedDemo } from '../scripts/seed.mjs';

/**
 * 版本交付：发布门槛必须"拿不到证据就不放行"。
 * 门槛四项：需求全完成 / 无未收敛 blocker / 阶段门 D4 通过 / 有回滚方案。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-rel-'));
  const built = buildServer({ dataDir });
  ensureAdmin(built.authDb, { password: 'admin-pass' });
  seedUsers(built.authDb, 'user-pass');
  seedDemo(built.domain);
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

  return {
    call,
    login: async (u, p) => (await call('/api/login', { method: 'POST', body: { username: u, password: p } })).cookie,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

const P = 'PRJ-SMS-2026-Q4';

test('发布门槛：需求未完成 / 有 blocker / D4 未过 → block，且逐条说明原因', async () => {
  const s = await start();
  try {
    const ck = await s.login('pm', 'user-pass');
    const { status, body } = await s.call('/api/releases', {
      method: 'POST', cookie: ck,
      body: { projectId: P, version: 'v0.9.0', requirementIds: ['SR-001'], rollback: '回滚镜像到上一版' },
    });
    assert.equal(status, 201);
    assert.equal(body.verdict, 'block');

    const byId = Object.fromEntries(body.checks.map((c) => [c.id, c]));
    assert.equal(byId['requirements-done'].status, 'fail');
    assert.match(byId['requirements-done'].detail, /未完成：SR-001/);
    assert.equal(byId['no-open-blocker'].status, 'fail');
    assert.match(byId['no-open-blocker'].detail, /ISSUE-001/);
    assert.equal(byId['stage-gate-d4'].status, 'fail');
    assert.equal(byId['rollback-plan'].status, 'pass');
  } finally { await s.stop(); }
});

test('发布门槛：没选需求 / 没写回滚方案 都要拦', async () => {
  const s = await start();
  try {
    const ck = await s.login('pm', 'user-pass');
    const { body } = await s.call('/api/releases', {
      method: 'POST', cookie: ck,
      body: { projectId: P, version: 'v0.9.1', requirementIds: [] },
    });
    const byId = Object.fromEntries(body.checks.map((c) => [c.id, c]));
    assert.equal(byId['requirements-done'].status, 'fail');
    assert.match(byId['requirements-done'].detail, /未选择任何需求/);
    assert.equal(byId['rollback-plan'].status, 'fail');
    assert.equal(body.verdict, 'block');
  } finally { await s.stop(); }
});

test('发布被门槛拦住 → 409，且不改变状态', async () => {
  const s = await start();
  try {
    const ck = await s.login('pm', 'user-pass');
    const { body } = await s.call('/api/releases', {
      method: 'POST', cookie: ck,
      body: { projectId: P, version: 'v0.9.2', requirementIds: ['SR-001'], rollback: '回滚方案' },
    });
    const publish = await s.call(`/api/releases/${body.release.id}/publish`, { method: 'POST', cookie: ck });
    assert.equal(publish.status, 409);
    assert.match(publish.body.error, /发布门槛未通过/);

    const detail = await s.call(`/api/releases/${body.release.id}`, { cookie: ck });
    assert.equal(detail.body.release.status, 'candidate', '被拦后仍是候选，不能变成已发布');
  } finally { await s.stop(); }
});

test('版本号唯一：同项目重复版本 → 409', async () => {
  const s = await start();
  try {
    const ck = await s.login('pm', 'user-pass');
    await s.call('/api/releases', { method: 'POST', cookie: ck, body: { projectId: P, version: 'v1.0.0', requirementIds: ['SR-001'] } });
    const dup = await s.call('/api/releases', { method: 'POST', cookie: ck, body: { projectId: P, version: 'v1.0.0', requirementIds: ['SR-001'] } });
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /已存在/);
  } finally { await s.stop(); }
});

test('权限：只读角色不能建发布单；项目隔离', async () => {
  const s = await start();
  try {
    const viewer = await s.login('viewer', 'user-pass');
    const denied = await s.call('/api/releases', { method: 'POST', cookie: viewer, body: { projectId: P, version: 'v2.0.0', requirementIds: ['SR-001'] } });
    assert.equal(denied.status, 403);

    const ck = await s.login('pm', 'user-pass');
    await s.call('/api/releases', { method: 'POST', cookie: ck, body: { projectId: P, version: 'v3.0.0', requirementIds: ['SR-001'] } });
    const other = await s.call('/api/releases?projectId=OTHER', { cookie: ck });
    assert.equal(other.body.releases.length, 0, '别的项目看不到');
  } finally { await s.stop(); }
});
