import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';
import { docMetaForLevel, buildDocPrompt, parseDocResult, diffLines, MIN_DOC_CHARS } from '../lib/doc-type.mjs';

/**
 * 需求文档：每层沉淀一份，可多版本迭代，硬门槛 + 手工兜底。
 */

const P = 'PRJ-DOC';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-doc-'));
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
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: P, name: '文档' } });
  await call(`/api/projects/${P}/members`, { method: 'POST', cookie: pm, body: { userName: 'pm', role: 'pm' } });
  return { call, pm, built, stop: async () => {
    await new Promise((r) => built.server.close(r));
    built.domain.close();
    built.authDb.close();
  } };
}

const mkReq = async (s, level, parentId) => (await s.call('/api/requirements', {
  method: 'POST', cookie: s.pm,
  body: { projectId: P, level, parentId, title: `${level} 测试`, acceptance: ['SR', 'AR'].includes(level) ? '可测' : null },
})).body.requirement;

const mkIr = async (s) => {
  const rr = await mkReq(s, 'RR');
  return mkReq(s, 'IR', rr.id);
};

const DOC = `# 测试文档\n${'内容行\n'.repeat(45)}`;

/* ---------- 纯函数 ---------- */

test('层级 → 文档类型映射完整', () => {
  const expect = {
    RR: 'requirement-analysis', IR: 'system-design',
    SR: 'functional-design', AR: 'ar-design',
  };
  for (const [lv, type] of Object.entries(expect)) {
    assert.equal(docMetaForLevel(lv).docType, type, `${lv} 应映射到 ${type}`);
  }
  assert.equal(docMetaForLevel('XX'), null);
});

test('生成提示词：带上一版要求增量更新；AR 用设计文档骨架', () => {
  const p1 = buildDocPrompt({
    level: 'IR', requirement: { title: 't' }, discussion: '讨论',
    previousDoc: { version: 2, content: '# v2 正文' }, taskTitle: 'tk',
  });
  assert.match(p1, /上一版文档（v2）/);
  assert.match(p1, /不要推倒重写/);
  assert.match(p1, /"title"/);

  const p2 = buildDocPrompt({ level: 'AR', requirement: { title: 't' }, discussion: 'd', previousDoc: null, taskTitle: '' });
  assert.match(p2, /实现方案/);
  assert.match(p2, /测试与自验证计划/);
  assert.match(p2, /指导代码实现/);
});

test('解析：过短拒绝、非 JSON 拒绝、正常通过', () => {
  assert.equal(parseDocResult('{"content":"短"}').ok, false);
  assert.equal(parseDocResult('没有 json').ok, false);
  const ok = parseDocResult(JSON.stringify({ title: 't', content: 'x'.repeat(MIN_DOC_CHARS + 10), summary: '首版' }));
  assert.equal(ok.ok, true);
  assert.equal(ok.summary, '首版');
});

test('行级 diff：识别新增/删除/未变', () => {
  const d = diffLines('a\nb\nc', 'a\nB\nc\nd');
  assert.equal(d.counts.same, 2);
  assert.equal(d.counts.del, 1);
  assert.equal(d.counts.add, 2);
});

/* ---------- API ---------- */

test('手工录入：版本自增，列表倒序', async () => {
  const s = await start();
  try {
    const ir = await mkIr(s);
    const v1 = await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { method: 'POST', cookie: s.pm, body: { title: 'a', content: DOC } });
    assert.equal(v1.status, 200);
    assert.equal(v1.body.doc.version, 1);
    assert.equal(v1.body.doc.sourceKind, 'manual');

    const v2 = await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { method: 'POST', cookie: s.pm, body: { title: 'b', content: `${DOC}\n补一行` } });
    assert.equal(v2.body.doc.version, 2);

    const list = await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { cookie: s.pm });
    assert.equal(list.body.versions.length, 2);
    assert.equal(list.body.versions[0].version, 2, '最新在前');
    assert.ok(list.body.versions[0].bytes > 0, '列表带字节数');
    assert.equal(list.body.latest.version, 2);
  } finally { await s.stop(); }
});

test('差异接口：两版对比 + 摘要', async () => {
  const s = await start();
  try {
    const ir = await mkIr(s);
    await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { method: 'POST', cookie: s.pm, body: { content: '# v1\n第一段\n第二段' } });
    await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { method: 'POST', cookie: s.pm, body: { content: '# v1\n第一段改了\n第二段\n新增一段' } });
    const diff = await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs/diff`, { cookie: s.pm });
    assert.equal(diff.status, 200);
    assert.equal(diff.body.fromVersion, 1);
    assert.equal(diff.body.toVersion, 2);
    assert.ok(diff.body.counts.add >= 1);
    assert.ok(diff.body.lines.length > 0);
  } finally { await s.stop(); }
});

test('硬门槛：没有文档不能提交审核；补了文档就能提交', async () => {
  const s = await start();
  try {
    const ir = await mkIr(s);
    const t = (await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: '设计', requirementId: ir.id, executorId: 'dsh' } })).body.task;
    s.built.domain.store.addMessage({ taskId: t.id, role: 'agent', author: 'a', content: '完成' });

    const noDoc = await s.call(`/api/tasks/${t.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] } });
    assert.equal(noDoc.status, 400);
    assert.match(noDoc.body.error, /缺少「系统设计」文档/);

    await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { method: 'POST', cookie: s.pm, body: { content: DOC } });
    const ok = await s.call(`/api/tasks/${t.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body).slice(0, 100));
  } finally { await s.stop(); }
});

test('层级错误的报错优先于文档缺失（先看内容对不对）', async () => {
  const s = await start();
  try {
    const ir = await mkIr(s);
    const t = (await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: '设计', requirementId: ir.id, executorId: 'dsh' } })).body.task;
    s.built.domain.store.addMessage({ taskId: t.id, role: 'agent', author: 'a', content: '完成' });
    const r = await s.call(`/api/tasks/${t.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [{ level: 'AR', title: '越级', acceptance: 'y' }] } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /只允许 SR/, '应先报层级错误');
  } finally { await s.stop(); }
});

test('空内容与超长拒绝', async () => {
  const s = await start();
  try {
    const ir = await mkIr(s);
    const empty = await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { method: 'POST', cookie: s.pm, body: { content: '   ' } });
    assert.equal(empty.status, 400);
    const huge = await s.call(`/api/requirements/${encodeURIComponent(ir.id)}/docs`, { method: 'POST', cookie: s.pm, body: { content: 'x'.repeat(210 * 1024) } });
    assert.equal(huge.status, 400);
    assert.match(huge.body.error, /太大/);
  } finally { await s.stop(); }
});

test('四层都能存文档，类型各自正确', async () => {
  const s = await start();
  try {
    let parent = null;
    const created = [];
    for (const lv of ['RR', 'IR', 'SR', 'AR']) {
      const req = await mkReq(s, lv, parent?.id);
      created.push(req);
      parent = req;
    }
    for (const req of created) {
      const r = await s.call(`/api/requirements/${encodeURIComponent(req.id)}/docs`, { method: 'POST', cookie: s.pm, body: { content: DOC } });
      assert.equal(r.status, 200, `${req.level} 应能存文档`);
      assert.equal(r.body.doc.docType, docMetaForLevel(req.level).docType);
    }
  } finally { await s.stop(); }
});
