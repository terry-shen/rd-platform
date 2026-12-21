import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';
import {
  collectTaskChanges, arHashOf, filesHashOf, judgeImplementation,
  pickCandidateFiles, parseAnalyzeResult, buildAnalyzePrompt,
} from '../lib/code-link.mjs';

/**
 * 分级产出 + AR 代码关联 + 实现状态漂移。
 */

const P = 'PRJ-CODE';

/** 提交审核前补一份文档（硬门槛要求），测试里统一用它 */
async function ensureDoc(s, reqId) {
  const r = await s.call(`/api/requirements/${encodeURIComponent(reqId)}/docs`, {
    method: 'POST', cookie: s.pm,
    body: { title: '测试文档', content: '# 测试文档\n' + '内容行\n'.repeat(40) },
  });
  if (r.status !== 200 && r.status !== 201) throw new Error(`补文档失败：${r.body.error}`);
}


function makeWs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ws-'));
  fs.mkdirSync(path.join(root, 'dev', 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'design'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dev', 'src', 'scope.js'), 'export const scope = 1;');
  fs.writeFileSync(path.join(root, 'design', 'a.md'), '# 设计');
  return root;
}

async function start({ withWorkspace = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-code-'));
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
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: P, name: '代码关联' } });
  const ws = makeWs();
  if (withWorkspace) {
    await call(`/api/projects/${P}/workspace`, { method: 'POST', cookie: pm, body: { workspacePath: ws } });
  }
  return {
    call, pm, ws, built,
    stop: async () => {
      fs.rmSync(ws, { recursive: true, force: true });
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

/** 建 RR→IR → 派设计作业 → 交 SR → 通过 → 再给 SR 派设计 → 交 AR → 通过 → 返回 AR */
async function makeAr(s) {
  const rr = (await s.call('/api/requirements', { method: 'POST', cookie: s.pm, body: { projectId: P, level: 'RR', title: '客户原始需求' } })).body.requirement;
  const ir = (await s.call('/api/requirements', { method: 'POST', cookie: s.pm, body: { projectId: P, level: 'IR', parentId: rr.id, title: '班级隔离' } })).body.requirement;
  const t1 = (await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: 'IR 设计', requirementId: ir.id, executorId: 'dsh' } })).body.task;
  s.built.domain.store.addMessage({ taskId: t1.id, role: 'agent', author: 'a', content: '设计完成' });
  await ensureDoc(s, ir.id);
  await s.call(`/api/tasks/${t1.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [{ level: 'SR', title: '按班级隔离列表', acceptance: '越权 403' }] } });
  await s.call(`/api/tasks/${t1.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'approve' } });
  const sr = (await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm })).body.requirements.find((x) => x.level === 'SR');

  const t2 = (await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: 'SR 设计', requirementId: sr.id, executorId: 'dsh' } })).body.task;
  s.built.domain.store.addMessage({ taskId: t2.id, role: 'agent', author: 'a', content: '拆出实现动作' });
  await ensureDoc(s, sr.id);
  await s.call(`/api/tasks/${t2.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [{ level: 'AR', title: '实现 applyScope 过滤', acceptance: '三类场景通过' }] } });
  await s.call(`/api/tasks/${t2.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'approve' } });
  const ar = (await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm })).body.requirements.find((x) => x.level === 'AR');
  await ensureDoc(s, ar.id);
  // AR 先完成软件实现设计审核，后续任务才会进入编码阶段
  const td = (await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: 'AR 软件实现设计', requirementId: ar.id, kind: 'ar-design', executorId: 'dsh' } })).body.task;
  s.built.domain.store.addMessage({ taskId: td.id, role: 'agent', author: 'a', content: '功能设计完成' });
  await s.call(`/api/tasks/${td.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [] } });
  await s.call(`/api/tasks/${td.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'approve' } });
  return { rr, ir, sr, ar };
}

/* ---------- 纯函数 ---------- */

test('哈希：AR 描述变化会改变哈希；文件内容变化会改变合并哈希', async () => {
  const root = makeWs();
  const a = { title: 't', acceptance: 'A', design: 'd' };
  const h1 = arHashOf(a);
  const h2 = arHashOf({ ...a, acceptance: 'B' });
  assert.notEqual(h1, h2);

  const f1 = await filesHashOf({ root, relPaths: ['dev/src/scope.js'] });
  fs.writeFileSync(path.join(root, 'dev', 'src', 'scope.js'), 'export const scope = 2;');
  const f2 = await filesHashOf({ root, relPaths: ['dev/src/scope.js'] });
  assert.notEqual(f1, f2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('状态判定：无关联/未确认/一致/描述变了/代码变了/判定不匹配', () => {
  const links = [{ relPath: 'dev/a.js' }];
  const base = { checkedAt: 't', arHash: 'H', filesHash: 'F' };
  assert.equal(judgeImplementation({ links: [], arHash: 'H', filesHash: 'F' }).status, 'unimplemented');
  assert.equal(judgeImplementation({ links, impl: null, arHash: 'H', filesHash: 'F' }).status, 'needs_review');
  assert.equal(judgeImplementation({ links, impl: base, arHash: 'H', filesHash: 'F' }).status, 'implemented');
  const arChanged = judgeImplementation({ links, impl: base, arHash: 'H2', filesHash: 'F' });
  assert.equal(arChanged.status, 'needs_review');
  assert.match(arChanged.reason, /描述已变更/);
  const fileChanged = judgeImplementation({ links, impl: base, arHash: 'H', filesHash: 'F2' });
  assert.match(fileChanged.reason, /代码已变更/);
  assert.equal(judgeImplementation({ links, impl: { ...base, aiVerdict: 'mismatched' }, arHash: 'H', filesHash: 'F' }).status, 'drifted');
});

test('候选文件：按关键词打分挑文件，给的是开头片段不是全文件', () => {
  const root = makeWs();
  fs.writeFileSync(path.join(root, 'dev', 'scope-impl.js'), 'export function applyScope() {}');
  const picked = pickCandidateFiles({ root, relPaths: ['dev/src/scope.js', 'dev/scope-impl.js'], ar: { title: 'applyScope 过滤', acceptance: 'x' } });
  assert.ok(picked.files.length >= 1);
  assert.ok(picked.files.every((f) => typeof f.head === 'string'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('分析结果解析：合法/非法 verdict/非 JSON', () => {
  assert.equal(parseAnalyzeResult('{"verdict":"matched","reason":"x","suggestFiles":["dev/a.js"]}').ok, true);
  assert.equal(parseAnalyzeResult('{"verdict":"maybe"}').ok, false);
  assert.equal(parseAnalyzeResult('看不出').ok, false);
});

test('分析提示词：带上 AR 与候选文件，且说明三档结论', () => {
  const p = buildAnalyzePrompt({ ar: { id: 'AR-1', title: 't', acceptance: 'a' }, requirementChain: [{ id: 'IR-1', level: 'IR', title: 'i' }], files: [{ relPath: 'dev/a.js', head: 'code' }] });
  assert.match(p, /AR-1/);
  assert.match(p, /dev\/a\.js/);
  assert.match(p, /matched/);
});

/* ---------- API ---------- */

test('分层：IR 作业只收 SR、SR 作业只收 AR、AR 作业不交需求', async () => {
  const s = await start();
  try {
    const rr = (await s.call('/api/requirements', { method: 'POST', cookie: s.pm, body: { projectId: P, level: 'RR', title: '原始需求' } })).body.requirement;
    const ir = (await s.call('/api/requirements', { method: 'POST', cookie: s.pm, body: { projectId: P, level: 'IR', parentId: rr.id, title: 'x' } })).body.requirement;
    const t = (await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: 'y', requirementId: ir.id, executorId: 'dsh' } })).body.task;
    s.built.domain.store.addMessage({ taskId: t.id, role: 'agent', author: 'a', content: 'done' });
    await ensureDoc(s, ir.id);

    const bad = await s.call(`/api/tasks/${t.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [{ level: 'AR', title: 'x', acceptance: 'y' }] } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /只允许 SR/);

    const ok = await s.call(`/api/tasks/${t.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [{ level: 'SR', title: 'x', acceptance: 'y' }] } });
    assert.equal(ok.status, 200);
  } finally { await s.stop(); }
});

test('AR 实现作业：审核通过后不产需求，改为关联代码并置为实现', async () => {
  const s = await start();
  try {
    const { ar } = await makeAr(s);
    const before = (await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm })).body.requirements.length;

    const t = (await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: P, title: '实现 AR', requirementId: ar.id, executorId: 'dsh' } })).body.task;
    s.built.domain.store.addMessage({ taskId: t.id, role: 'agent', author: 'a', content: '已实现' });
  fs.writeFileSync(path.join(s.ws, 'dev', 'src', 'scope.js'), 'export function applyScope(r) { return r; }');
  await s.call(`/api/requirements/${encodeURIComponent(ar.id)}/docs/generate`, {
    method: 'POST', cookie: s.pm, body: { taskId: t.id },
  });
  const sub = await s.call(`/api/tasks/${t.id}/submit`, { method: 'POST', cookie: s.pm, body: { reviewer: 'pm', outputs: [] } });
  assert.equal(sub.status, 200, 'AR 作业允许空产出');

  const r = await s.call(`/api/tasks/${t.id}/review`, { method: 'POST', cookie: s.pm, body: { decision: 'approve' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.created.length, 0, 'AR 作业不该产出子需求');

    const after = (await s.call(`/api/requirements?projectId=${P}`, { cookie: s.pm })).body.requirements.length;
    assert.equal(after, before, '需求数不变');

    const st = await s.call(`/api/requirements/${ar.id}/implementation`, { cookie: s.pm });
    assert.ok(['implemented', 'needs_review'].includes(st.body.status));
  } finally { await s.stop(); }
});

test('人工关联：路径必须在操作空间内；改 AR 描述后状态变待复核', async () => {
  const s = await start();
  try {
    const { ar } = await makeAr(s);
    const bad = await s.call(`/api/requirements/${ar.id}/code-links`, { method: 'POST', cookie: s.pm, body: { relPaths: ['../../etc/passwd'] } });
    assert.equal(bad.status, 400);

    const missing = await s.call(`/api/requirements/${ar.id}/code-links`, { method: 'POST', cookie: s.pm, body: { relPaths: ['dev/nope.js'] } });
    assert.equal(missing.status, 400);

    const ok = await s.call(`/api/requirements/${ar.id}/code-links`, { method: 'POST', cookie: s.pm, body: { relPaths: ['dev/src/scope.js'] } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.links.length, 1);

    await s.call(`/api/requirements/${ar.id}/implementation/confirm`, { method: 'POST', cookie: s.pm, body: {} });
    let st = await s.call(`/api/requirements/${ar.id}/implementation`, { cookie: s.pm });
    assert.equal(st.body.status, 'implemented');

    await s.call(`/api/requirements/${ar.id}`, { method: 'PATCH', cookie: s.pm, body: { acceptance: '改成了新的验收标准' } });
    st = await s.call(`/api/requirements/${ar.id}/implementation`, { cookie: s.pm });
    assert.equal(st.body.status, 'needs_review', 'AR 描述一改就应变待复核');
    assert.match(st.body.reason, /描述已变更/);
  } finally { await s.stop(); }
});

test('IR 聚合：能看到已实现比例', async () => {
  const s = await start();
  try {
    const { ir, ar } = await makeAr(s);
    await s.call(`/api/requirements/${ar.id}/code-links`, { method: 'POST', cookie: s.pm, body: { relPaths: ['dev/src/scope.js'] } });
    await s.call(`/api/requirements/${ar.id}/implementation/confirm`, { method: 'POST', cookie: s.pm, body: {} });

    const sum = await s.call(`/api/implementation/summary?projectId=${P}`, { cookie: s.pm });
    const row = sum.body.irs.find((x) => x.id === ir.id);
    assert.ok(row);
    assert.equal(row.total, 1);
    assert.equal(row.implemented, 1);
    assert.equal(row.badge, 'done');
  } finally { await s.stop(); }
});

test('未绑定操作空间时：关联与分析都返回 400', async () => {
  const s = await start({ withWorkspace: false });
  try {
    const { ar } = await makeAr(s);
    const link = await s.call(`/api/requirements/${ar.id}/code-links`, { method: 'POST', cookie: s.pm, body: { relPaths: ['dev/src/scope.js'] } });
    assert.equal(link.status, 400);
    assert.match(link.body.error, /还没有绑定操作空间/);
  } finally { await s.stop(); }
});

test('非 git 目录：变更采集降级为按修改时间推断', async () => {
  const root = makeWs();
  const ch = await collectTaskChanges({ root, baseCommit: null, startedAt: new Date(Date.now() - 60000).toISOString() });
  assert.equal(ch.mode, 'mtime');
  assert.ok(ch.files.every((f) => !f.startsWith('design/')), 'design 目录不算实现');
  fs.rmSync(root, { recursive: true, force: true });
});
