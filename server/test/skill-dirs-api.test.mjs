import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-skill-api-'));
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
  const login = async (u, p = 'user-pass') => (await call('/api/login', { method: 'POST', body: { username: u, password: p } })).cookie;
  return { call, login, stop: async () => {
    await new Promise((r) => built.server.close(r));
    built.domain.close();
    built.authDb.close();
  } };
}

test('技能集合目录 API：保存多个目录、手动扫描、返回来源；只读角色不能改', async () => {
  const s = await start();
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-skill-api-a-'));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-skill-api-b-'));
  try {
    for (const [root, name] of [[rootA, 'api-skill-a'], [rootB, 'api-skill-b']]) {
      fs.mkdirSync(path.join(root, name), { recursive: true });
      fs.writeFileSync(path.join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} 说明\n---\n\n# ${name}\n`, 'utf8');
    }
    const pm = await s.login('pm');
    const viewer = await s.login('viewer');
    const saved = await s.call('/api/skills/settings', { method: 'PUT', cookie: pm, body: { dirs: [rootA, rootB] } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.settings.dirs, [rootA, rootB]);

    const read = await s.call('/api/skills', { cookie: pm });
    assert.deepEqual(read.body.settings.dirs, [rootA, rootB]);

    const denied = await s.call('/api/skills/scan', { method: 'POST', cookie: viewer, body: {} });
    assert.equal(denied.status, 403);

    const scan = await s.call('/api/skills/scan', { method: 'POST', cookie: pm, body: {} });
    assert.equal(scan.status, 200);
    assert.equal(scan.body.created, 2);
    const list = await s.call('/api/skills', { cookie: pm });
    const a = list.body.skills.find((x) => x.name === 'api-skill-a');
    assert.equal(a.source, 'directory');
    assert.equal(a.sourcePath, path.join(rootA, 'api-skill-a', 'SKILL.md'));
    assert.equal(list.body.settings.lastScan.created, 2);

    const bad = await s.call('/api/skills/settings', { method: 'PUT', cookie: pm, body: { dirs: ['relative'] } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /绝对路径/);
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
    await s.stop();
  }
});
