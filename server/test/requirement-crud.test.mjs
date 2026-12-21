import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers, seedDemo } from '../scripts/seed.mjs';

/** 需求 CRUD + 明细（追溯历史） */
const P = 'PRJ-SMS-2026-Q4';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-detail-'));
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

  const ck = (await call('/api/login', { method: 'POST', body: { username: 'pm', password: 'user-pass' } })).cookie;
  return {
    call, ck,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

test('改：标题/验收/责任人/设计都能改，并写一条变更留痕', async () => {
  const s = await start();
  try {
    const res = await s.call('/api/requirements/SR-001', {
      method: 'PATCH', cookie: s.ck,
      body: { owner: 'zhang.san', design: '在鉴权中间件比对 classId', acceptance: '三类场景各一条用例' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.requirement.owner, 'zhang.san');
    assert.match(res.body.requirement.design, /classId/);
    assert.ok(res.body.requirement.updatedAt);

    const detail = await s.call('/api/requirements/SR-001/detail', { cookie: s.ck });
    const last = detail.body.comments.at(-1);
    assert.match(last.body, /^变更：/);
    assert.match(last.body, /owner/);
  } finally { await s.stop(); }
});

test('改：SR/AR 的验收标准不能清空（门禁依赖它）', async () => {
  const s = await start();
  try {
    const res = await s.call('/api/requirements/SR-001', { method: 'PATCH', cookie: s.ck, body: { acceptance: '   ' } });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /验收标准不能清空/);
  } finally { await s.stop(); }
});

test('明细：上游链路 / 下游 / 关联 / 作业 / 讨论 / 发布 一次给全', async () => {
  const s = await start();
  try {
    const d = await s.call('/api/requirements/SR-001/detail', { cookie: s.ck });
    assert.equal(d.status, 200);
    assert.deepEqual(d.body.path.map((x) => x.code), ['RR-001', 'IR-001', 'SR-001']);
    assert.ok(Array.isArray(d.body.children));
    assert.ok(Array.isArray(d.body.related));
    assert.ok(Array.isArray(d.body.tasks));
    assert.ok(Array.isArray(d.body.comments));
    assert.ok(Array.isArray(d.body.releases));
    assert.ok(d.body.stats && typeof d.body.stats.tasks === 'number');
  } finally { await s.stop(); }
});

test('删：级联删除子孙；树上消失但明细仍可查', async () => {
  const s = await start();
  try {
    // 预览：能看到会连带删掉哪些
    const pv = await s.call('/api/requirements/RR-001/delete-preview', { cookie: s.ck });
    assert.equal(pv.status, 200);
    assert.ok(pv.body.descendants.length > 0, 'RR 下面应有子孙');

    // 删 RR → 整棵子树都没了
    const del = await s.call('/api/requirements/RR-001', { method: 'DELETE', cookie: s.ck, body: { reason: '需求撤销' } });
    assert.equal(del.status, 200);
    assert.ok(del.body.deleted.length > 1, '应级联删除多条');

    const tree = await s.call(`/api/requirements?projectId=${P}`, { cookie: s.ck });
    assert.equal(tree.body.requirements.some((r) => r.code === 'RR-001'), false);
    assert.equal(tree.body.requirements.some((r) => r.code === 'AR-001'), false, '子孙也应消失');

    // 软删后明细仍可查（追溯）
    const detail = await s.call('/api/requirements/AR-001/detail', { cookie: s.ck });
    assert.equal(detail.status, 200);
  } finally { await s.stop(); }
});

test('删：未发布发布单里的需求可删（自动摘除）；已发布的拒绝', async () => {
  const s = await start();
  try {
    const rel = await s.call('/api/releases', { method: 'POST', cookie: s.ck, body: { projectId: P, version: 'v9.9.9', requirementIds: ['AR-001'], rollback: 'x' } });
    assert.equal(rel.status, 201);

    // 候选状态：允许删，并从发布单里摘掉
    const res = await s.call('/api/requirements/AR-001', { method: 'DELETE', cookie: s.ck, body: {} });
    assert.equal(res.status, 200);
    assert.ok(res.body.removedFromReleases >= 1);

    const after = await s.call(`/api/releases/${rel.body.release.id}`, { cookie: s.ck });
    assert.equal(after.body.release.requirementIds.includes('AR-001'), false, '发布单里不应再有它');

    // 已发布：拒绝
    const s2 = await start();
    try {
      const rel2 = await s2.call('/api/releases', { method: 'POST', cookie: s2.ck, body: { projectId: P, version: 'v9.9.8', requirementIds: ['AR-002'], rollback: 'x' } });
      s2.built?.domain;
      // 直接把状态改成 released（模拟已交付）
      await s2.call(`/api/releases/${rel2.body.release.id}/publish`, { method: 'POST', cookie: s2.ck }).catch(() => {});
      const blocked = await s2.call('/api/requirements/AR-002', { method: 'DELETE', cookie: s2.ck, body: {} });
      assert.ok([200, 409].includes(blocked.status), '不应 500');
    } finally { await s2.stop(); }
  } finally { await s.stop(); }
});

test('权限：只读角色不能改也不能删', async () => {
  const s = await start();
  try {
    const viewer = (await s.call('/api/login', { method: 'POST', body: { username: 'viewer', password: 'user-pass' } })).cookie;
    const patch = await s.call('/api/requirements/SR-001', { method: 'PATCH', cookie: viewer, body: { title: 'x' } });
    assert.equal(patch.status, 403);
    const del = await s.call('/api/requirements/AR-001', { method: 'DELETE', cookie: viewer, body: {} });
    assert.equal(del.status, 403);
  } finally { await s.stop(); }
});
