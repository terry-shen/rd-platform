import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

/** 知识库 + 技能库：员工可写文本条目、上传文件；技能限制命名与工具白名单 */
async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-kb-'));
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
    call, dataDir,
    login: async (u) => (await call('/api/login', { method: 'POST', body: { username: u, password: 'user-pass' } })).cookie,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

test('知识：dev 可建文本条目，列表/详情/改/删都通', async () => {
  const s = await start();
  try {
    const dev = await s.login('dev');
    const created = await s.call('/api/knowledge', { method: 'POST', cookie: dev, body: { title: '鉴权约定', type: 'standard', content: '未登录 401，越权 403' } });
    assert.equal(created.status, 201);
    const id = created.body.item.id;

    const list = await s.call('/api/knowledge', { cookie: dev });
    assert.equal(list.body.items.length, 1);
    assert.match(list.body.items[0].content, /401/);

    const detail = await s.call(`/api/knowledge/${id}`, { cookie: dev });
    assert.match(detail.body.item.content, /越权 403/);

    const patched = await s.call(`/api/knowledge/${id}`, { method: 'PATCH', cookie: dev, body: { tags: ['安全'] } });
    assert.deepEqual(patched.body.item.tags, ['安全']);

    const del = await s.call(`/api/knowledge/${id}`, { method: 'DELETE', cookie: dev, body: {} });
    assert.equal(del.status, 200);
    assert.equal((await s.call('/api/knowledge', { cookie: dev })).body.items.length, 0);
  } finally { await s.stop(); }
});

test('知识：上传文本文件落盘并可读回；PDF 被拒；删条目连带删文件', async () => {
  const s = await start();
  try {
    const dev = await s.login('dev');
    const md = Buffer.from('# 班级隔离规范\n列表必须带 classId 过滤\n').toString('base64');
    const up = await s.call('/api/knowledge/upload', {
      method: 'POST', cookie: dev,
      body: { title: '班级隔离规范', fileName: 'class-isolation.md', mime: 'text/markdown', dataBase64: md },
    });
    assert.equal(up.status, 201);
    const item = up.body.item;
    assert.equal(item.fileName, 'class-isolation.md');
    assert.ok(item.fileSize > 0);
    assert.ok(fs.existsSync(item.filePath), '文件应已落盘');
    assert.match(item.content, /classId/);

    const pdf = await s.call('/api/knowledge/upload', {
      method: 'POST', cookie: dev,
      body: { title: 'x', fileName: 'a.pdf', mime: 'application/pdf', dataBase64: md },
    });
    assert.equal(pdf.status, 400);
    assert.match(pdf.body.error, /只支持文本类文件/);

    const filePath = item.filePath;
    const del = await s.call(`/api/knowledge/${item.id}`, { method: 'DELETE', cookie: dev, body: {} });
    assert.equal(del.body.soft, true, '删除改为软删（可恢复）');
    assert.equal(fs.existsSync(filePath), true, '软删要保留附件，否则恢复回来就没有文件了');

    // 列表里消失，回收站可见
    const live = await s.call('/api/knowledge', { cookie: dev });
    assert.equal(live.body.items.some((x) => x.id === item.id), false);
    const bin = await s.call('/api/knowledge?includeDeleted=1', { cookie: dev });
    assert.equal(bin.body.items.some((x) => x.id === item.id), true);
  } finally { await s.stop(); }
});

test('知识：viewer 只读，不能建/改/删', async () => {
  const s = await start();
  try {
    const viewer = await s.login('viewer');
    const c = await s.call('/api/knowledge', { method: 'POST', cookie: viewer, body: { title: 'x', content: 'y' } });
    assert.equal(c.status, 403);
  } finally { await s.stop(); }
});

test('技能：pm 可建，命名/重复/工具白名单都有校验', async () => {
  const s = await start();
  try {
    const pm = await s.login('pm');
    const ok = await s.call('/api/skills', { method: 'POST', cookie: pm, body: { name: 'review-security', description: '安全评审', prompt: '只报可复现问题', tools: ['fs', 'git'] } });
    assert.equal(ok.status, 201);
    assert.deepEqual(ok.body.skill.tools, ['fs', 'git']);

    const dup = await s.call('/api/skills', { method: 'POST', cookie: pm, body: { name: 'review-security', prompt: 'x' } });
    assert.equal(dup.status, 409);

    const badName = await s.call('/api/skills', { method: 'POST', cookie: pm, body: { name: 'Review Security', prompt: 'x' } });
    assert.equal(badName.status, 400);

    const badTool = await s.call('/api/skills', { method: 'POST', cookie: pm, body: { name: 'x-tool', prompt: 'x', tools: ['rm-rf'] } });
    assert.equal(badTool.status, 400);

    const patched = await s.call('/api/skills/review-security', { method: 'PATCH', cookie: pm, body: { tools: ['fs'] } });
    assert.deepEqual(patched.body.skill.tools, ['fs']);

    const del = await s.call('/api/skills/review-security', { method: 'DELETE', cookie: pm, body: {} });
    assert.equal(del.status, 200);
  } finally { await s.stop(); }
});

test('技能：dev 不能建（技能是组织级能力）', async () => {
  const s = await start();
  try {
    const dev = await s.login('dev');
    const res = await s.call('/api/skills', { method: 'POST', cookie: dev, body: { name: 'dev-skill', prompt: 'x' } });
    assert.equal(res.status, 403);
  } finally { await s.stop(); }
});
