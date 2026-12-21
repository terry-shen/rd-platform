import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';
import { config } from '../lib/config.mjs';

/**
 * 客户侧入口：不登录也能提交，但必须凭 token；
 * 提交后落成一条 RR（原始需求），并把客户原话写进评论（可追溯）。
 */
const TOKEN = 'portal-test-token';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-portal-'));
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

  return {
    call,
    port,
    // 需求必须归属真实项目：先备好一个
    seedProject: async (id = 'PRJ-PORTAL') => {
      const ck = (await call('/api/login', { method: 'POST', body: { username: 'pm', password: 'user-pass' } })).cookie;
      await call('/api/projects', { method: 'POST', cookie: ck, body: { id, name: '测试项目' } });
    },
    login: async (u, p) => (await call('/api/login', { method: 'POST', body: { username: u, password: p } })).cookie,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

test('客户入口页不需要登录也能打开', async () => {
  const s = await start();
  try {
    // /portal 返回 HTML 而不是 302 到登录页
    const page = await fetch(`http://127.0.0.1:${s.port}/portal`, { redirect: 'manual' });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /需求提交/);
    assert.match(html, /portal\.js/);
  } finally { await s.stop(); }
});

test('提交：token 正确 → 建 RR，返回内部编号，并把客户原话写进评论', async () => {
  const saved = config.portalToken;
  config.portalToken = TOKEN;
  const s = await start();
  await s.seedProject('PRJ-PORTAL');
  try {
    const res = await s.call('/api/portal/requests', {
      method: 'POST',
      body: { token: TOKEN, projectId: 'PRJ-PORTAL', title: '教师只能看到本班作业', expectation: '别的班的作业看不到', contact: '张老师' },
    });
    assert.equal(res.status, 201);
    assert.match(res.body.requirement.code ?? res.body.requirement.id, /RR-/);
    assert.equal(res.body.requirement.level, 'RR');

    // 内部可查到，评论里有客户原话与来源
    const ck = await s.login('pm', 'user-pass');
    const comments = await s.call(`/api/requirements/${res.body.requirement.id}/comments`, { cookie: ck });
    assert.equal(comments.body.comments.length, 1);
    assert.match(comments.body.comments[0].body, /来源：客户侧入口（张老师）/);
    assert.match(comments.body.comments[0].body, /客户期望：别的班的作业看不到/);
  } finally {
    config.portalToken = saved;
    await s.stop();
  }
});

test('提交：token 错误 → 403；缺标题 → 400', async () => {
  const saved = config.portalToken;
  config.portalToken = TOKEN;
  const s = await start();
  try {
    const bad = await s.call('/api/portal/requests', { method: 'POST', body: { token: 'wrong', projectId: 'P', title: 'x' } });
    assert.equal(bad.status, 403);

    const noTitle = await s.call('/api/portal/requests', { method: 'POST', body: { token: TOKEN, projectId: 'P', title: '  ' } });
    assert.equal(noTitle.status, 400);
  } finally {
    config.portalToken = saved;
    await s.stop();
  }
});

test('没配 token → 503（入口关闭，且不偷偷建单）', async () => {
  const saved = config.portalToken;
  config.portalToken = '';
  const s = await start();
  try {
    const closed = await s.call('/api/portal/requests', { method: 'POST', body: { token: 'anything', projectId: 'P', title: 'x' } });
    assert.equal(closed.status, 503);
    assert.match(closed.body.error, /未开启/);

    const ck = await s.login('pm', 'user-pass');
    const reqs = await s.call('/api/requirements?projectId=P', { cookie: ck });
    assert.equal((reqs.body.requirements ?? []).length, 0, '关闭状态下不能产生需求');
  } finally {
    config.portalToken = saved;
    await s.stop();
  }
});
