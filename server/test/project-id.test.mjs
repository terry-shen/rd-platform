import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/**
 * 项目编号：不限制格式，只要求非空、能进 URL、不重复（大小写不敏感）。
 */
async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-pid-'));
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
  return { call, pm, stop: async () => {
    await new Promise((r) => built.server.close(r));
    built.domain.close();
    built.authDb.close();
  } };
}

const mk = (call, pm, id) => call('/api/projects', { method: 'POST', cookie: pm, body: { id, name: `项目-${id}` } });

test('编号不限格式：中文 / 小写 / 单字符 / 下划线 / 点号 都能建', async () => {
  const s = await start();
  try {
    for (const id of ['中文项目-01', 'lib-2027', 'X', '项目_带下划线', 'proj.v2', 'a b'.replace(' ', '')]) {
      const r = await mk(s.call, s.pm, id);
      assert.equal(r.status, 201, `${id} 应该能创建：${r.body.error ?? ''}`);
      assert.equal(r.body.project.id, id, '编号原样保存，不改大小写');
    }
  } finally { await s.stop(); }
});

test('编号仍挡住会破坏 URL 的字符与超长', async () => {
  const s = await start();
  try {
    for (const [id, hint] of [['a/b', '斜杠'], ['a\\b', '反斜杠'], ['a?b', '问号'], ['a#b', '井号'], ['a b', '空格']]) {
      const r = await mk(s.call, s.pm, id);
      assert.equal(r.status, 400, `${hint} 应被拒绝`);
      assert.match(r.body.error, /不能包含/);
    }
    const long = await mk(s.call, s.pm, 'A'.repeat(70));
    assert.equal(long.status, 400);
    assert.match(long.body.error, /太长/);
  } finally { await s.stop(); }
});

test('查重不区分大小写，且报出已存在的那个编号', async () => {
  const s = await start();
  try {
    const a = await mk(s.call, s.pm, 'CaseTest');
    assert.equal(a.status, 201);
    const b = await mk(s.call, s.pm, 'casetest');
    assert.equal(b.status, 409);
    assert.match(b.body.error, /CaseTest/);

    const again = await mk(s.call, s.pm, 'CaseTest');
    assert.equal(again.status, 409);
  } finally { await s.stop(); }
});

test('中文编号的项目仍能正常访问各接口（路径参数解码）', async () => {
  const s = await start();
  try {
    const id = '图书系统-2027';
    await mk(s.call, s.pm, id);
    const enc = encodeURIComponent(id);

    const members = await s.call(`/api/projects/${enc}/members`, { cookie: s.pm });
    assert.equal(members.status, 200, '成员接口要能按中文编号访问');

    const preview = await s.call(`/api/projects/${enc}/delete-preview`, { cookie: s.pm });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.project.id, id);

    const ws = await s.call(`/api/projects/${enc}/workspace`, { cookie: s.pm });
    assert.equal(ws.status, 400, '未绑定时应给出「还没绑定」而不是 404');
    assert.match(ws.body.error, /还没有绑定操作空间/);
  } finally { await s.stop(); }
});
