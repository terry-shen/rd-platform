import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';
import {
  validateWorkspacePath, detectKind, normalizeCategories, scanWorkspace,
  collectDeliveryFiles, diffSnapshots, DEFAULT_CATEGORIES,
} from '../lib/workspace.mjs';

/**
 * 项目操作空间：绑定本地目录 → 按分类扫描交付件 → 版本归档快照 → 对比。
 */

/** 造一个带三类目录的操作空间样本 */
function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-sample-'));
  for (const sub of ['design', 'dev/src', 'test', 'node_modules/x', 'dist']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'design', '架构.md'), '# 架构设计');
  fs.writeFileSync(path.join(root, 'dev', 'src', 'main.js'), 'v1');
  fs.writeFileSync(path.join(root, 'test', 'a.test.js'), 'test');
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'vendor.js'), 'ignored');
  fs.writeFileSync(path.join(root, 'dist', 'bundle.js'), 'ignored');
  return root;
}

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-ws-'));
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
  await call('/api/projects', { method: 'POST', cookie: pm, body: { id: 'PRJ-WS', name: '操作空间' } });
  return { call, pm, login, stop: async () => {
    await new Promise((r) => built.server.close(r));
    built.domain.close();
    built.authDb.close();
  } };
}

/* ---------- 纯函数 ---------- */

test('路径校验：相对路径、不存在、文件都拒绝', () => {
  assert.throws(() => validateWorkspacePath('relative/x'), /绝对路径/);
  assert.throws(() => validateWorkspacePath(path.join(os.tmpdir(), 'no-such-dir-xyz')), /目录不存在/);
  const f = path.join(os.tmpdir(), `ws-file-${Date.now()}.txt`);
  fs.writeFileSync(f, 'x');
  assert.throws(() => validateWorkspacePath(f), /不是目录/);
  fs.rmSync(f, { force: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-'));
  assert.equal(validateWorkspacePath(dir), path.resolve(dir));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('分类校验：重复 key / 非法 key / 穿越目录都拒绝', () => {
  assert.throws(() => normalizeCategories([{ key: 'aa', label: 'A', dir: 'a' }, { key: 'aa', label: 'B', dir: 'b' }]), /重复/);
  assert.throws(() => normalizeCategories([{ key: 'Aa', label: 'x', dir: 'a' }]), /key 不合法/);
  assert.throws(() => normalizeCategories([{ key: 'aa', label: 'x', dir: '../evil' }]), /目录名不合法/);
  const cats = normalizeCategories([...DEFAULT_CATEGORIES, { key: 'deploy', label: '部署件', dir: 'deploy' }]);
  assert.equal(cats.length, 4);
});

test('扫描：按分类归集，忽略 node_modules / dist', () => {
  const root = makeWorkspace();
  const scan = scanWorkspace({ root });
  assert.equal(scan.totalFiles, 3, `应只扫到 3 个文件，实际 ${scan.totalFiles}`);
  const byKey = Object.fromEntries(scan.groups.map((g) => [g.key, g.files.length]));
  assert.equal(byKey.design, 1);
  assert.equal(byKey.dev, 1);
  assert.equal(byKey.test, 1);
  assert.ok(!scan.groups.some((g) => g.files.some((f) => f.relPath.includes('node_modules'))), '忽略名单未生效');
  fs.rmSync(root, { recursive: true, force: true });
});

test('扫描：分类缺失时给出 missingDirs 而不是报错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-empty-'));
  fs.mkdirSync(path.join(root, 'design'));
  fs.writeFileSync(path.join(root, 'design', 'a.md'), 'x');
  const scan = scanWorkspace({ root });
  assert.deepEqual(scan.missingDirs.sort(), ['dev', 'test']);
  assert.equal(scan.totalFiles, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('扫描：文件数超限返回 truncated 且不报错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-many-'));
  fs.mkdirSync(path.join(root, 'dev'), { recursive: true });
  for (let i = 0; i < 12; i += 1) fs.writeFileSync(path.join(root, 'dev', `f${i}.js`), 'x');
  const scan = scanWorkspace({ root, limits: { maxFiles: 5, maxFileBytes: 1024, maxTotalBytes: 1024 * 1024 } });
  assert.equal(scan.truncated, true);
  assert.ok(scan.totalFiles <= 5);
  fs.rmSync(root, { recursive: true, force: true });
});

test('快照对比：新增 / 修改（哈希变了）/ 删除', () => {
  const base = [{ category: 'dev', relPath: 'dev/a.js', size: 1, sha256: 'aa' }, { category: 'design', relPath: 'design/b.md', size: 1, sha256: 'bb' }];
  const next = [{ category: 'dev', relPath: 'dev/a.js', size: 2, sha256: 'cc' }, { category: 'design', relPath: 'design/c.md', size: 1, sha256: 'dd' }];
  const d = diffSnapshots(base, next);
  assert.equal(d.counts.modified, 1);
  assert.equal(d.counts.added, 1);
  assert.equal(d.counts.removed, 1);
  assert.equal(d.added[0].relPath, 'design/c.md');
});

/* ---------- API ---------- */

test('绑定操作空间 + 扫描', async () => {
  const s = await start();
  const root = makeWorkspace();
  try {
    const bind = await s.call('/api/projects/PRJ-WS/workspace', { method: 'POST', cookie: s.pm, body: { workspacePath: root } });
    assert.equal(bind.status, 200);
    assert.ok(['dir', 'git'].includes(bind.body.workspaceKind));

    const scan = await s.call('/api/projects/PRJ-WS/workspace', { cookie: s.pm });
    assert.equal(scan.status, 200);
    assert.equal(scan.body.totalFiles, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await s.stop();
  }
});

test('绑定非法路径 400；未绑定时扫描 400', async () => {
  const s = await start();
  try {
    const bad = await s.call('/api/projects/PRJ-WS/workspace', { method: 'POST', cookie: s.pm, body: { workspacePath: 'rel/path' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /绝对路径/);

    const noWs = await s.call('/api/projects/PRJ-WS/workspace', { cookie: s.pm });
    assert.equal(noWs.status, 400);
    assert.match(noWs.body.error, /还没有绑定操作空间/);
  } finally { await s.stop(); }
});

test('任务默认继承项目操作空间；显式指定则优先', async () => {
  const s = await start();
  const root = makeWorkspace();
  try {
    await s.call('/api/projects/PRJ-WS/workspace', { method: 'POST', cookie: s.pm, body: { workspacePath: root } });
    const t1 = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: 'PRJ-WS', title: '继承', executorId: 'opencode' } });
    assert.equal(t1.body.task.workdir, path.resolve(root));

    const sub = path.join(root, 'dev');
    const t2 = await s.call('/api/tasks', { method: 'POST', cookie: s.pm, body: { projectId: 'PRJ-WS', title: '覆盖', executorId: 'opencode', workdir: sub } });
    assert.equal(t2.body.task.workdir, sub);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await s.stop();
  }
});

test('归档快照：冻结文件清单；之后改文件不影响已归档版本', async () => {
  const s = await start();
  const root = makeWorkspace();
  try {
    await s.call('/api/projects/PRJ-WS/workspace', { method: 'POST', cookie: s.pm, body: { workspacePath: root } });
    const rel = await s.call('/api/releases', { method: 'POST', cookie: s.pm, body: { projectId: 'PRJ-WS', version: 'v1.0.0', requirementIds: [], rollback: 'revert' } });

    const arc = await s.call(`/api/releases/${rel.body.release.id}/archive`, { method: 'POST', cookie: s.pm, body: {} });
    assert.equal(arc.status, 200);
    assert.equal(arc.body.snapshot.totalFiles, 3);
    const before = arc.body.files.map((f) => f.sha256).sort();

    fs.writeFileSync(path.join(root, 'dev', 'src', 'main.js'), 'v2 改过了');
    const read = await s.call(`/api/releases/${rel.body.release.id}/archive`, { cookie: s.pm });
    assert.equal(read.body.archived, true);
    assert.deepEqual(read.body.files.map((f) => f.sha256).sort(), before, '快照必须冻结，不随目录变化');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await s.stop();
  }
});

test('版本对比：识别新增与修改；基准不存在 404', async () => {
  const s = await start();
  const root = makeWorkspace();
  try {
    await s.call('/api/projects/PRJ-WS/workspace', { method: 'POST', cookie: s.pm, body: { workspacePath: root } });
    const r1 = await s.call('/api/releases', { method: 'POST', cookie: s.pm, body: { projectId: 'PRJ-WS', version: 'v1.0.0', requirementIds: [], rollback: 'x' } });
    await s.call(`/api/releases/${r1.body.release.id}/archive`, { method: 'POST', cookie: s.pm, body: {} });

    fs.writeFileSync(path.join(root, 'dev', 'src', 'main.js'), 'v2');
    fs.writeFileSync(path.join(root, 'design', '新设计.md'), '# 新');

    const r2 = await s.call('/api/releases', { method: 'POST', cookie: s.pm, body: { projectId: 'PRJ-WS', version: 'v1.1.0', requirementIds: [], rollback: 'x' } });
    await s.call(`/api/releases/${r2.body.release.id}/archive`, { method: 'POST', cookie: s.pm, body: {} });

    const diff = await s.call(`/api/releases/${r2.body.release.id}/archive/diff?base=v1.0.0`, { cookie: s.pm });
    assert.equal(diff.status, 200);
    assert.equal(diff.body.counts.added, 1);
    assert.equal(diff.body.counts.modified, 1);
    assert.equal(diff.body.counts.removed, 0);

    const noBase = await s.call(`/api/releases/${r2.body.release.id}/archive/diff?base=v9.9.9`, { cookie: s.pm });
    assert.equal(noBase.status, 404);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await s.stop();
  }
});

test('权限：非项目经理不能改操作空间', async () => {
  const s = await start();
  const root = makeWorkspace();
  try {
    const dev = await s.login('dev');
    const r = await s.call('/api/projects/PRJ-WS/workspace', { method: 'POST', cookie: dev, body: { workspacePath: root } });
    assert.equal(r.status, 403);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await s.stop();
  }
});
