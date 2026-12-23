/**
 * 独立 Web 服务入口：静态前端 + REST API + SQLite 持久化。
 *
 * 与 DSH 的关系：DSH 是"执行引擎适配器"，本服务不依赖 DSH 就能启动与使用
 * （探活失败只影响 Agent 执行相关能力，不影响作业/门禁/需求/看板）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config, dbPath, templatesDir } from './lib/config.mjs';
import { openAuthDb } from './lib/db.mjs';
import { purgeExpiredSessions, createSession, hashPassword, audit, readSession, destroySession } from './lib/auth.mjs';
import { parseCookies } from './lib/http.mjs';
import { createDomain } from './lib/domain.mjs';
import { createDshAdapter } from './lib/dsh.mjs';
import { createExecutors } from './lib/executors/registry.mjs';
import { createMulticaClient } from './lib/multica/client.mjs';
import { createEngine } from './lib/engine/runner.mjs';
import { createApi } from './api.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function buildServer({ port = config.port, host = config.host, dataDir = config.dataDir } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const worktreeRoot = process.env.RDP_WORKTREE_ROOT ? config.worktreeRoot : path.join(dataDir, 'worktrees');
  const authDb = openAuthDb(path.join(dataDir, 'auth.db'));
  purify(authDb);

  const executors = createExecutors({
    dshBaseUrl: config.dshBaseUrl,
    allowExecute: config.executorAllowExec,
    disable: config.executorDisable,
    workspaceRoot: config.workspaceRoot,
  });
  const multica = createMulticaClient({
    bin: config.multicaBin,
    allowExec: config.multicaAllowExec,
    workspaceSlug: config.multicaWorkspace,
  });

  const domain = createDomain({
    dbPath: path.join(dataDir, 'platform.db'),
    templatesDir,
    executors,
    workspaceRoot: config.workspaceRoot,
    worktreeRoot,
    multica,
    executorBins: config.executorBins,
    // 讨论一轮的上限，和引擎共用同一个配置（默认 15 分钟）
    taskTimeoutMs: config.taskTimeoutMs,
    // 空闲看门狗：总时长不限，连续无输出超过阈值才判定卡死
    turnIdleTimeoutMs: config.turnIdleTimeoutMs,
    // 引擎通过工厂注入：它需要 domain 内部同一个 store，实例化顺序不能颠倒
    engineFactory: (store) => createEngine({
      store,
      workspaceRoot: config.workspaceRoot,
      bins: config.executorBins,
      defaultTimeoutMs: config.taskTimeoutMs,
      maxLogLines: config.maxLogLines,
    }),
  });
  try { domain.loadTemplates(); } catch (e) { console.warn('[boot] 模板加载失败：', e.message); }
  // 重启会带走子进程：把库里残留的 running 清成 failed，避免僵尸任务
  try {
    const rec = domain.recoverInterruptedTasks();
    if (rec.recovered) console.warn(`[boot] 清理中断任务 ${rec.recovered} 个：${rec.ids.join(', ')}`);
  } catch (e) { console.warn('[boot] 清理中断任务失败：', e.message); }

  const dsh = createDshAdapter({ baseUrl: config.dshBaseUrl, token: config.dshToken });
  const api = createApi({ domain, authDb, config: { ...config, sessionTtl: config.sessionTtl }, dsh });

  const server = http.createServer(async (req, res) => {
    try {
      if (await api.handle(req, res)) return;

      const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
      const pathname = decodeURIComponent(url.pathname);
      const sid = parseCookies(req.headers.cookie)[config.cookieName];
      const session = sid ? readSession(authDb, sid) : null;

      const sendPage = (name) => {
        const file = path.join(config.webDir, name);
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        res.end(fs.readFileSync(file));
      };
      const redirect = (to) => { res.writeHead(302, { location: to, 'cache-control': 'no-store' }); res.end(); };

      // 页面路由：登录页与主界面是两个独立页面（不再是同一页切换）
      if (pathname === '/' || pathname === '/app' || pathname === '/app.html') {
        if (!session) return redirect('/login');
        return sendPage('app.html');
      }
      if (pathname === '/login' || pathname === '/login.html') {
        if (session) return redirect('/');
        return sendPage('login.html');
      }
      // 客户侧入口：不需要登录（凭项目 token 提交），也不暴露任何内部数据
      if (pathname === '/portal' || pathname === '/portal.html') {
        return sendPage('portal.html');
      }
      if (pathname === '/logout') {
        if (sid) destroySession(authDb, sid);
        return redirect('/login');
      }
      // 浏览器自动请求的图标：返回 204，避免控制台里出现无意义的 404
      if (pathname === '/favicon.ico') {
        res.writeHead(204, { 'cache-control': 'max-age=86400' });
        res.end();
        return;
      }

      const rel = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
      const file = path.join(config.webDir, rel);
      if (!file.startsWith(config.webDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      // 开发期禁缓存：修好前端后刷新即可生效，不会被旧 app.js 卡住
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      console.error('[http]', e);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal-error' }));
    }
  });

  return { server, domain, authDb, dsh, port, host };
}

function purify(authDb) {
  purgeExpiredSessions(authDb);
}

/** 首次启动时建管理员账号（口令来自 env，缺省值仅用于本地） */
export function ensureAdmin(authDb, { password = config.bootstrapAdminPassword } = {}) {
  const row = authDb.prepare('SELECT id FROM user_account WHERE role = ?').get('admin');
  if (row) return null;
  const id = 'u-admin';
  const { salt, hash } = hashPassword(password);
  authDb.prepare(`INSERT INTO user_account (id, username, display_name, password_hash, salt, role, active, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, 1, ?)`).run(id, 'admin', '平台管理员', hash, salt, 'admin', new Date().toISOString());
  audit(authDb, { actor: 'system', action: 'bootstrap.admin' });
  return { username: 'admin' };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const { server, authDb, dsh } = buildServer();
  const created = ensureAdmin(authDb);
  server.listen(config.port, config.host, async () => {
    const health = await dsh.health();
    console.log(`\nRDP 平台 Web 服务已启动`);
    console.log(`  地址:   http://${config.host}:${config.port}`);
    console.log(`  数据:   ${dbPath()}`);
    console.log(`  DSH:    ${health.reachable ? `可达 (${health.status})` : `不可达（${health.reason}）`}`);
    if (created) console.log(`  初始账号: admin / ${config.bootstrapAdminPassword}（请立即修改）`);
    console.log('');
  });
}
