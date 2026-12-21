import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 独立 Web 服务的端到端测试：真起一个 HTTP 服务、真发请求、真查 SQLite。
 * 覆盖：认证、拒绝、RBAC、审计、跨重启持久化。
 */

async function start({ withDemo = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-web-'));
  const built = buildServer({ dataDir });
  ensureAdmin(built.authDb, { password: 'admin-pass' });
  seedUsers(built.authDb, 'user-pass');
  if (withDemo) {
    const { seedDemo } = await import('../scripts/seed.mjs');
    seedDemo(built.domain);
  }
  await new Promise((resolve) => built.server.listen(0, '127.0.0.1', resolve));
  const { port } = built.server.address();
  const base = `http://127.0.0.1:${port}`;

  const call = async (p, { method = 'GET', body, cookie } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: res.headers.get('set-cookie') };
  };

  const login = async (username, password) => {
    const r = await call('/api/login', { method: 'POST', body: { username, password } });
    return { ...r, cookie: (r.setCookie ?? '').split(';')[0] };
  };

  const stop = async () => {
    await new Promise((resolve) => built.server.close(resolve));
    built.domain.close();
    built.authDb.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ }
  };

  return { base, call, login, stop, built, dataDir };
}

test('health 无需登录，且报告 DSH 连通性（不可达也不影响启动）', async () => {
  const s = await start();
  try {
    const r = await s.call('/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.mode, 'standalone-web');
    assert.ok('reachable' in r.body.dsh, '必须报告 DSH 可达性');
  } finally { await s.stop(); }
});

test('登录：口令错误 401，正确则下发 HttpOnly cookie', async () => {
  const s = await start();
  try {
    const bad = await s.login('admin', 'wrong');
    assert.equal(bad.status, 401);

    const good = await s.login('admin', 'admin-pass');
    assert.equal(good.status, 200);
    assert.equal(good.body.user.role, 'admin');
    assert.match(good.setCookie, /rdp_sid=/);
    assert.match(good.setCookie, /HttpOnly/);

    const me = await s.call('/api/me', { cookie: good.cookie });
    assert.equal(me.body.user.username, 'admin');
  } finally { await s.stop(); }
});

test('未登录访问业务接口 → 401', async () => {
  const s = await start();
  try {
    for (const p of ['/api/runs', '/api/requirements', '/api/dashboard', '/api/policy']) {
      const r = await s.call(p);
      assert.equal(r.status, 401, `${p} 应要求登录`);
    }
  } finally { await s.stop(); }
});

test('RBAC：viewer 不能写，pm 能写，审计只对 admin 开放', async () => {
  const s = await start({ withDemo: true });
  try {
    const viewer = await s.login('viewer', 'user-pass');
    const pm = await s.login('pm', 'user-pass');
    const admin = await s.login('admin', 'admin-pass');

    const read = await s.call('/api/requirements?projectId=PRJ-SMS-2026-Q4', { cookie: viewer.cookie });
    assert.equal(read.status, 200, 'viewer 可读');

    const viewerWrite = await s.call('/api/requirements', {
      method: 'POST', cookie: viewer.cookie,
      body: { projectId: 'PRJ-SMS-2026-Q4', level: 'RR', title: 'x' },
    });
    assert.equal(viewerWrite.status, 403, 'viewer 不可写');

    const pmWrite = await s.call('/api/requirements', {
      method: 'POST', cookie: pm.cookie,
      body: { projectId: 'PRJ-SMS-2026-Q4', level: 'SR', parentId: 'IR-001', title: '补充用例', acceptance: '用例通过' },
    });
    assert.equal(pmWrite.status, 201);
    assert.match(pmWrite.body.requirement.code ?? pmWrite.body.requirement.id, /SR-0\d+$/);

    assert.equal((await s.call('/api/audit', { cookie: pm.cookie })).status, 403);
    const audit = await s.call('/api/audit?limit=20', { cookie: admin.cookie });
    assert.equal(audit.status, 200);
    assert.ok(audit.body.entries.some((e) => e.action === 'requirement.create'), '写操作必须留审计');
    assert.ok(audit.body.entries.some((e) => e.action === 'login'), '登录也要留审计');
  } finally { await s.stop(); }
});

test('需求层级校验在服务端生效（跨层 422/400）', async () => {
  const s = await start({ withDemo: true });
  try {
    const pm = await s.login('pm', 'user-pass');
    const bad = await s.call('/api/requirements', {
      method: 'POST', cookie: pm.cookie,
      body: { projectId: 'PRJ-SMS-2026-Q4', level: 'AR', parentId: 'IR-001', title: '跨层', acceptance: 'x' },
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /跨层/);

    const noAcceptance = await s.call('/api/requirements', {
      method: 'POST', cookie: pm.cookie,
      body: { projectId: 'PRJ-SMS-2026-Q4', level: 'SR', parentId: 'IR-001', title: '无验收' },
    });
    assert.equal(noAcceptance.status, 400);
    assert.match(noAcceptance.body.error, /验收标准/);
  } finally { await s.stop(); }
});

test('看板/追溯/阶段门都返回真实结构', async () => {
  const s = await start({ withDemo: true });
  try {
    const pm = await s.login('pm', 'user-pass');
    const dash = await s.call('/api/dashboard?projectId=PRJ-SMS-2026-Q4', { cookie: pm.cookie });
    assert.equal(dash.status, 200);
    assert.ok(Array.isArray(dash.body.kpi) && dash.body.kpi.length >= 5);
    assert.ok(dash.body.meta.requirements >= 6);

    const trace = await s.call('/api/requirements/trace?projectId=PRJ-SMS-2026-Q4', { cookie: pm.cookie });
    assert.equal(trace.status, 200);
    assert.ok('RR→IR' in trace.body.coverage);

    const gate = await s.call('/api/stage-gate', {
      method: 'POST', cookie: pm.cookie, body: { projectId: 'PRJ-SMS-2026-Q4', gate: 'D1' },
    });
    assert.equal(gate.status, 200);
    assert.ok(['pass', 'conditional', 'block'].includes(gate.body.verdict));
  } finally { await s.stop(); }
});

test('问题台账：关闭必须带修复证据（服务端强制）', async () => {
  const s = await start({ withDemo: true });
  try {
    const pm = await s.login('pm', 'user-pass');
    const created = await s.call('/api/issues', {
      method: 'POST', cookie: pm.cookie,
      body: { projectId: 'PRJ-SMS-2026-Q4', title: '新问题', severity: 'major', owner: '李开发' },
    });
    assert.equal(created.status, 201);
    const id = created.body.issue.id;

    const skip = await s.call(`/api/issues/${id}/transition`, { method: 'POST', cookie: pm.cookie, body: { to: 'closed', evidence: 'x' } });
    assert.equal(skip.status, 409, 'open 不能直接 closed');

    await s.call(`/api/issues/${id}/transition`, { method: 'POST', cookie: pm.cookie, body: { to: 'in_progress' } });
    await s.call(`/api/issues/${id}/transition`, { method: 'POST', cookie: pm.cookie, body: { to: 'fixed', note: '已修' } });
    await s.call(`/api/issues/${id}/transition`, { method: 'POST', cookie: pm.cookie, body: { to: 'verified' } });
    const noEvidence = await s.call(`/api/issues/${id}/transition`, { method: 'POST', cookie: pm.cookie, body: { to: 'closed' } });
    assert.equal(noEvidence.status, 400, '没有证据不能关闭');

    const ok = await s.call(`/api/issues/${id}/transition`, {
      method: 'POST', cookie: pm.cookie, body: { to: 'closed', evidence: 'backend/test 全绿' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.issue.state, 'closed');
  } finally { await s.stop(); }
});

test('登出后会话立即失效', async () => {
  const s = await start();
  try {
    const a = await s.login('admin', 'admin-pass');
    assert.equal((await s.call('/api/me', { cookie: a.cookie })).status, 200);
    const out = await s.call('/api/logout', { method: 'POST', cookie: a.cookie });
    assert.equal(out.status, 200);
    const after = await s.call('/api/me', { cookie: a.cookie });
    assert.equal(after.status, 401, '服务端会话必须真的删掉');
  } finally { await s.stop(); }
});

test('重启后数据仍在（SQLite 持久化 + 账号不丢）', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-web-restart-'));
  let built = buildServer({ dataDir });
  ensureAdmin(built.authDb, { password: 'admin-pass' });
  const { seedDemo } = await import('../scripts/seed.mjs');
  seedDemo(built.domain);
  await new Promise((r) => built.server.listen(0, '127.0.0.1', r));
  let port = built.server.address().port;
  const login1 = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass' }),
  });
  const cookie = (login1.headers.get('set-cookie') ?? '').split(';')[0];
  const before = await (await fetch(`http://127.0.0.1:${port}/api/runs`, { headers: { cookie } })).json();
  await new Promise((r) => built.server.close(r));
  built.domain.close();
  built.authDb.close();

  built = buildServer({ dataDir });
  await new Promise((r) => built.server.listen(0, '127.0.0.1', r));
  port = built.server.address().port;
  const login2 = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass' }),
  });
  assert.equal(login2.status, 200, '账号必须持久化');
  const cookie2 = (login2.headers.get('set-cookie') ?? '').split(';')[0];
  const after = await (await fetch(`http://127.0.0.1:${port}/api/runs`, { headers: { cookie: cookie2 } })).json();
  assert.deepEqual(after.runs.map((r) => r.id), before.runs.map((r) => r.id), '作业实例必须存活');

  await new Promise((r) => built.server.close(r));
  built.domain.close();
  built.authDb.close();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('前端资源：app.js 可编译，页面引用的脚本/样式都存在', async () => {
  const vm = await import('node:vm');
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const webDir = path.join(here, '..', 'web');

  const appJs = fs.readFileSync(path.join(webDir, 'app.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'app.js' }),
    'app.js 必须能编译（语法错误会让整个页面失效，登录按钮点了没反应）');

  // 两个页面各自只加载自己的脚本
  const loginHtml = fs.readFileSync(path.join(webDir, 'login.html'), 'utf8');
  const appHtml = fs.readFileSync(path.join(webDir, 'app.html'), 'utf8');
  assert.ok(loginHtml.includes('/login.js') && loginHtml.includes('/style.css'));
  assert.ok(appHtml.includes('/app.js') && appHtml.includes('/style.css'));

  const loginJs = fs.readFileSync(path.join(webDir, 'login.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(loginJs, { filename: 'login.js' }), 'login.js 必须能编译');

  for (const id of ['login-form']) {
    assert.ok(loginHtml.includes(`id="${id}"`), `login.html 缺少 #${id}`);
  }
  for (const id of ['nav', 'view', 'user-menu', 'project-switch', 'modal']) {
    assert.ok(appHtml.includes(`id="${id}"`), `app.html 缺少 #${id}（app.js 依赖它）`);
  }
  for (const ref of ['/app.js', '/login.js', '/style.css']) {
    assert.ok(fs.existsSync(path.join(webDir, ref.slice(1))), `${ref} 不存在`);
  }
});

test('静态资源禁缓存（修好前端后刷新即生效）', async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.base}/app.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  } finally { await s.stop(); }
});
test('页面路由：未登录访问 / 跳登录页；已登录访问 /login 跳回主界面', async () => {
  const s = await start();
  try {
    const anon = await fetch(s.base + '/', { redirect: 'manual' });
    assert.equal(anon.status, 302);
    assert.equal(anon.headers.get('location'), '/login');

    const loginPage = await fetch(s.base + '/login');
    assert.equal(loginPage.status, 200);
    const html = await loginPage.text();
    assert.match(html, /登录 · AI 研发作业平台/);
    assert.ok(html.includes('/login.js'));

    const a = await s.login('admin', 'admin-pass');
    const app = await fetch(s.base + '/', { headers: { cookie: a.cookie }, redirect: 'manual' });
    assert.equal(app.status, 200);
    const appHtml = await app.text();
    assert.match(appHtml, /id="nav"/, '主界面应有侧边导航');
    assert.ok(appHtml.includes('/app.js'));

    const backToApp = await fetch(s.base + '/login', { headers: { cookie: a.cookie }, redirect: 'manual' });
    assert.equal(backToApp.status, 302);
    assert.equal(backToApp.headers.get('location'), '/');
  } finally { await s.stop(); }
});

test('用户管理：管理员可建人 / 改角色 / 停用 / 重置口令，非管理员 403', async () => {
  const s = await start();
  try {
    const admin = await s.login('admin', 'admin-pass');
    const pm = await s.login('pm', 'user-pass');

    assert.equal((await s.call('/api/admin/users', { cookie: pm.cookie })).status, 403);

    const list0 = await s.call('/api/admin/users', { cookie: admin.cookie });
    assert.equal(list0.status, 200);
    assert.ok(list0.body.users.length >= 6);

    const created = await s.call('/api/admin/users', {
      method: 'POST', cookie: admin.cookie,
      body: { username: 'zhangsan', displayName: '张三', role: 'dev', password: 'init-pass-1' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.user.role, 'dev');

    const dup = await s.call('/api/admin/users', {
      method: 'POST', cookie: admin.cookie,
      body: { username: 'zhangsan', displayName: '张三', role: 'dev', password: 'init-pass-1' },
    });
    assert.equal(dup.status, 409);

    const zs = await s.login('zhangsan', 'init-pass-1');
    assert.equal((await s.call('/api/me', { cookie: zs.cookie })).status, 200);

    const changed = await s.call(`/api/admin/users/${created.body.user.id}`, {
      method: 'PATCH', cookie: admin.cookie, body: { role: 'reviewer' },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.user.role, 'reviewer');

    const disabled = await s.call(`/api/admin/users/${created.body.user.id}`, {
      method: 'PATCH', cookie: admin.cookie, body: { active: false },
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.user.active, false);
    assert.equal((await s.call('/api/me', { cookie: zs.cookie })).status, 401, '停用后旧会话立即失效');

    const selfOff = await s.call(`/api/admin/users/${admin.body?.user?.id ?? 'u-admin'}`, {
      method: 'PATCH', cookie: admin.cookie, body: { active: false },
    });
    assert.equal(selfOff.status, 400, '不能停用自己');

    const reset = await s.call(`/api/admin/users/${created.body.user.id}/password`, {
      method: 'POST', cookie: admin.cookie, body: { password: 'new-pass-123' },
    });
    assert.equal(reset.status, 200);

    const audit = await s.call('/api/audit?limit=50', { cookie: admin.cookie });
    for (const action of ['user.create', 'user.update', 'user.password.reset']) {
      assert.ok(audit.body.entries.some((e) => e.action === action), `审计应包含 ${action}`);
    }
  } finally { await s.stop(); }
});

test('改密：本人可改，旧口令错误被拒，改完旧会话失效', async () => {
  const s = await start();
  try {
    const u = await s.login('dev', 'user-pass');
    const wrong = await s.call('/api/me/password', {
      method: 'POST', cookie: u.cookie, body: { oldPassword: 'bad-pass', newPassword: 'brand-new-1' },
    });
    assert.equal(wrong.status, 400);

    const ok = await s.call('/api/me/password', {
      method: 'POST', cookie: u.cookie, body: { oldPassword: 'user-pass', newPassword: 'brand-new-1' },
    });
    assert.equal(ok.status, 200);
    assert.equal((await s.call('/api/me', { cookie: u.cookie })).status, 401, '改密后旧会话失效');

    const relogin = await s.login('dev', 'brand-new-1');
    assert.equal(relogin.status, 200);
  } finally { await s.stop(); }
});

test('登录页与主界面是两套独立资源（不再是同一页切换）', async () => {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const web = path.join(here, '..', 'web');
  const loginHtml = fs.readFileSync(path.join(web, 'login.html'), 'utf8');
  const appHtml = fs.readFileSync(path.join(web, 'app.html'), 'utf8');
  assert.ok(loginHtml.includes('/login.js') && !loginHtml.includes('/app.js'), '登录页不应加载主界面脚本');
  assert.ok(appHtml.includes('/app.js') && !appHtml.includes('/login.js'), '主界面不应加载登录脚本');
  assert.ok(appHtml.includes('class="sidebar"'), '主界面需要有侧边导航');
  assert.ok(!fs.existsSync(path.join(web, 'index.html')), '旧的单页入口应删除');
});
test('需求讨论：发表 / 列表 / 空内容被拒 / 权限', async () => {
  const s = await start({ withDemo: true });
  try {
    const pm = await s.login('pm', 'user-pass');
    const viewer = await s.login('viewer', 'user-pass');

    const post = await s.call('/api/requirements/SR-001/comments', {
      method: 'POST', cookie: pm.cookie, body: { body: '越权时应返回 403 还是 404？需要产品确认。' },
    });
    assert.equal(post.status, 201);
    assert.equal(post.body.comment.author, '王产品（项目经理）');

    const list = await s.call('/api/requirements/SR-001/comments', { cookie: pm.cookie });
    assert.equal(list.status, 200);
    assert.ok(list.body.comments.some((c) => c.body.includes('403')));

    const empty = await s.call('/api/requirements/SR-001/comments', { method: 'POST', cookie: pm.cookie, body: { body: '   ' } });
    assert.equal(empty.status, 400);

    const denied = await s.call('/api/requirements/SR-001/comments', { method: 'POST', cookie: viewer.cookie, body: { body: 'x' } });
    assert.equal(denied.status, 403);

    const missing = await s.call('/api/requirements/NOPE-1/comments', { cookie: pm.cookie });
    assert.equal(missing.status, 404);
  } finally { await s.stop(); }
});

test('需求阶段：讨论→设计→开发…只能逐级推进，越级 409', async () => {
  const s = await start({ withDemo: true });
  try {
    const pm = await s.login('pm', 'user-pass');
    const first = await s.call('/api/requirements/SR-001/phase', { method: 'POST', cookie: pm.cookie, body: { to: 'design' } });
    assert.equal(first.status, 200);
    assert.equal(first.body.requirement.phase, 'design');

    const skip = await s.call('/api/requirements/SR-001/phase', { method: 'POST', cookie: pm.cookie, body: { to: 'test' } });
    assert.equal(skip.status, 409, '不能跳阶段');

    const next = await s.call('/api/requirements/SR-001/phase', { method: 'POST', cookie: pm.cookie, body: { to: 'dev' } });
    assert.equal(next.status, 200);

    const comments = await s.call('/api/requirements/SR-001/comments', { cookie: pm.cookie });
    assert.ok(comments.body.comments.some((c) => c.body.includes('阶段推进')), '推进应留痕');
  } finally { await s.stop(); }
});

test('执行器：列表 / 健康检查 / dry-run 派发 / 未知执行器 404', async () => {
  const s = await start({ withDemo: true });
  try {
    const pm = await s.login('pm', 'user-pass');
    const list = await s.call('/api/executors', { cookie: pm.cookie });
    assert.equal(list.status, 200);
    const ids = list.body.executors.map((e) => e.id);
    for (const id of ['dsh', 'opencode', 'claude-code', 'codex']) assert.ok(ids.includes(id), `缺少执行器 ${id}`);

    const health = await s.call('/api/executors?health=1', { cookie: pm.cookie });
    assert.ok(Array.isArray(health.body.health) && health.body.health.length >= 4);
    assert.ok(health.body.health.every((h) => typeof h.reachable === 'boolean'));

    const runsResp = await s.call('/api/runs', { cookie: pm.cookie });
    const runId = runsResp.body.runs[0].id;

    const dry = await s.call(`/api/runs/${runId}/dispatch`, { method: 'POST', cookie: pm.cookie, body: { executorId: 'opencode', phase: 'dev' } });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.status, 'dry-run');
    assert.ok(dry.body.detail.command.includes('opencode'), 'dry-run 应给出生成了什么命令');

    const dsh = await s.call(`/api/runs/${runId}/dispatch`, { method: 'POST', cookie: pm.cookie, body: { executorId: 'dsh', phase: 'design' } });
    assert.equal(dsh.body.status, 'not-implemented', 'DSH 会话 API 未接通要如实返回');

    const log = await s.call(`/api/runs/${runId}/dispatches`, { cookie: pm.cookie });
    assert.equal(log.body.dispatches.length, 2, '派发要留记录');

    const unknown = await s.call(`/api/runs/${runId}/dispatch`, { method: 'POST', cookie: pm.cookie, body: { executorId: 'nope' } });
    assert.equal(unknown.status, 404);

    const viewer = await s.login('viewer', 'user-pass');
    const denied = await s.call(`/api/runs/${runId}/dispatch`, { method: 'POST', cookie: viewer.cookie, body: { executorId: 'opencode' } });
    assert.equal(denied.status, 403, '只读角色不能派发');
  } finally { await s.stop(); }
});

test('Multica 对接：健康探测 + 需求建单（dry-run 给命令，不真调 CLI）', async () => {
  const s = await start({ withDemo: true });
  try {
    const pm = await s.login('pm', 'user-pass');

    const health = await s.call('/api/integrations/multica', { cookie: pm.cookie });
    assert.equal(health.status, 200);
    assert.equal(health.body.mode, 'dry-run', '默认必须是 dry-run');
    assert.equal(health.body.binding.mode, 'dry-run');

    const mirrored = await s.call('/api/integrations/multica/issues', {
      method: 'POST', cookie: pm.cookie, body: { requirementId: 'SR-001' },
    });
    assert.equal(mirrored.status, 200);
    assert.equal(mirrored.body.status, 'dry-run');
    assert.match(mirrored.body.detail.command, /multica issue create --title \[[^\]]*SR-001\]/);
    assert.match(mirrored.body.brief.description, /验收标准/);

    const viewer = await s.login('viewer', 'user-pass');
    const denied = await s.call('/api/integrations/multica/issues', {
      method: 'POST', cookie: viewer.cookie, body: { requirementId: 'SR-001' },
    });
    assert.equal(denied.status, 403, '只读角色不能建单');

    const missing = await s.call('/api/integrations/multica/issues', { method: 'POST', cookie: pm.cookie, body: {} });
    assert.equal(missing.status, 400);

    const audit = await s.call('/api/audit?limit=30', { cookie: (await s.login('admin', 'admin-pass')).cookie });
    assert.ok(audit.body.entries.some((e) => e.action === 'multica.mirror'), '建单要留审计');
  } finally { await s.stop(); }
});
