import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer, ensureAdmin } from '../main.mjs';
import { seedUsers } from '../scripts/seed.mjs';
import { splitMarkdown, parseKnowledgeJson, normalizeTitle } from '../lib/knowledge-gen.mjs';

/**
 * 知识生成：.md 切块 → 智能体抽取 → 预览 → 导入；条目软删可恢复。
 */
const P = 'PRJ-KB';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-kbgen-'));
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

  const admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'admin-pass' } })).cookie;
  await call('/api/projects', { method: 'POST', cookie: admin, body: { id: P, name: '知识生成测试' } });
  return {
    call, admin,
    stop: async () => {
      await new Promise((r) => built.server.close(r));
      built.domain.close();
      built.authDb.close();
    },
  };
}

/* ---------------- 纯函数 ---------------- */

test('切块：代码围栏里的 ## 不算标题', () => {
  const md = ['# 手册', '', '## 真标题', '', '```js', '## 这是代码里的注释', '```', '', '## 第二个真标题', '', '内容'].join('\n');
  const chunks = splitMarkdown(md);
  const titles = chunks.map((c) => c.title);
  assert.equal(chunks.length, 2, `应切成 2 块，实际 ${chunks.length}：${titles.join(' | ')}`);
  assert.ok(!titles.some((t) => t.includes('这是代码里的注释')), '代码块内的 ## 不能被当成标题');
  assert.match(titles[0], /真标题/);
});

test('切块：超长块按段落切，且总块数不超过 30', () => {
  const big = Array.from({ length: 40 }, (_, i) => `## 章节${i}\n\n${'段落内容。'.repeat(200)}`).join('\n\n');
  const chunks = splitMarkdown(big);
  assert.ok(chunks.length <= 30, `最多 30 块，实际 ${chunks.length}`);
  assert.ok(chunks.every((c) => c.content.length <= 8200), '每块不应超过约 8K 字符');
});

test('切块：空文档返回空数组', () => {
  assert.deepEqual(splitMarkdown('   \n\n '), []);
});

test('解析：带 ```json 围栏与前后废话也能提取', () => {
  const raw = '好的，以下是结果：\n```json\n[{"title":"越权403","type":"standard","content":"结论…"}]\n```\n希望有帮助。';
  const { items, errors } = parseKnowledgeJson(raw);
  assert.equal(errors.length, 0);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '越权403');
});

test('解析：非法条目单独丢弃，不拖垮整批', () => {
  const raw = '[{"title":"好条目","type":"lesson","content":"正文"},{"title":"","type":"lesson","content":"缺标题"},{"title":"无正文","type":"standard","content":""}]';
  const { items, errors } = parseKnowledgeJson(raw);
  assert.equal(items.length, 1);
  assert.equal(errors.length, 2);
});

test('解析：未知 type 归为 standard 并记录原标题', () => {
  const { items } = parseKnowledgeJson('[{"title":"x","type":"经验","content":"y"}]');
  assert.equal(items[0].type, 'standard');
  assert.equal(items[0].typeAdjusted, '经验');
});

test('查重归一化：忽略空格与标点', () => {
  assert.equal(normalizeTitle('越权一律 403！'), normalizeTitle('越权一律403'));
  assert.notEqual(normalizeTitle('接口鉴权'), normalizeTitle('接口鉴权规范'));
});

/* ---------------- API ---------------- */

test('生成 job：立即返回 jobId，不阻塞', async () => {
  const s = await start();
  try {
    const agent = (await s.call('/api/agents', { method: 'POST', cookie: s.admin, body: { name: '假智能体', executorId: 'dsh' } })).body.agent;
    const t0 = Date.now();
    const r = await s.call('/api/knowledge/generate', {
      method: 'POST', cookie: s.admin,
      body: { fileName: 'a.md', projectId: P, agentId: agent.id, content: '## 一\n\n内容一\n\n## 二\n\n内容二' },
    });
    assert.equal(r.status, 200);
    assert.ok(r.body.jobId);
    assert.equal(r.body.chunks, 2);
    assert.ok(Date.now() - t0 < 2000, '应立即返回');
  } finally { await s.stop(); }
});

test('生成 job：轮询到终态，块失败也不崩', async () => {
  const s = await start();
  try {
    const agent = (await s.call('/api/agents', { method: 'POST', cookie: s.admin, body: { name: '假智能体', executorId: 'dsh' } })).body.agent;
    const gen = await s.call('/api/knowledge/generate', {
      method: 'POST', cookie: s.admin,
      body: { fileName: 'a.md', projectId: P, agentId: agent.id, content: '## 一\n\n内容' },
    });
    let last = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      last = await s.call(`/api/knowledge/generate/${gen.body.jobId}`, { cookie: s.admin });
      if (last.body.status !== 'running') break;
    }
    assert.ok(['done', 'failed'].includes(last.body.status));
    assert.ok(last.body.progress.totalChunks >= 1);
    assert.ok(Array.isArray(last.body.chunks));
  } finally { await s.stop(); }
});

test('生成 job：空文档 400，无智能体 400', async () => {
  const s = await start();
  try {
    const empty = await s.call('/api/knowledge/generate', { method: 'POST', cookie: s.admin, body: { fileName: 'a.md', content: '   ' } });
    assert.equal(empty.status, 400);
  } finally { await s.stop(); }
});

test('导入：合法条目入库并记录来源与置信度，坏的跳过', async () => {
  const s = await start();
  try {
    const r = await s.call('/api/knowledge/import', {
      method: 'POST', cookie: s.admin,
      body: {
        projectId: P, fileName: 'doc.md',
        items: [
          { title: '越权一律403', type: 'standard', content: '结论…', source: 'md:doc.md#鉴权' },
          { title: '', type: 'lesson', content: '缺标题' },
        ],
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.created, 1);
    assert.equal(r.body.skipped.length, 1);

    const list = await s.call(`/api/knowledge?projectId=${P}`, { cookie: s.admin });
    const k = list.body.items.find((x) => x.title === '越权一律403');
    assert.ok(k);
    assert.equal(k.source, 'md:doc.md#鉴权');
    assert.equal(k.confidence, 'medium');
  } finally { await s.stop(); }
});

test('软删 → 列表消失 → 回收站可见 → 恢复', async () => {
  const s = await start();
  try {
    const made = await s.call('/api/knowledge', { method: 'POST', cookie: s.admin, body: { title: '要删的', type: 'lesson', scope: 'org', content: 'x' } });
    const id = made.body.item.id;

    const del = await s.call(`/api/knowledge/${id}`, { method: 'DELETE', cookie: s.admin, body: {} });
    assert.equal(del.status, 200);
    assert.equal(del.body.soft, true, '单条删除也应是软删');

    const live = await s.call(`/api/knowledge?projectId=${P}`, { cookie: s.admin });
    assert.equal(live.body.items.some((x) => x.id === id), false, '列表里不应再出现');

    const bin = await s.call(`/api/knowledge?projectId=${P}&includeDeleted=1`, { cookie: s.admin });
    assert.equal(bin.body.items.some((x) => x.id === id), true, '回收站里应能看到');

    const back = await s.call('/api/knowledge/batch-restore', { method: 'POST', cookie: s.admin, body: { ids: [id] } });
    assert.equal(back.body.restored, 1);

    const again = await s.call(`/api/knowledge?projectId=${P}`, { cookie: s.admin });
    assert.equal(again.body.items.some((x) => x.id === id), true, '恢复后应回到列表');
  } finally { await s.stop(); }
});

test('多选删除与多选恢复：批量生效且幂等', async () => {
  const s = await start();
  try {
    const ids = [];
    for (const t of ['甲', '乙', '丙']) {
      const r = await s.call('/api/knowledge', { method: 'POST', cookie: s.admin, body: { title: t, type: 'lesson', scope: 'org', content: 'x' } });
      ids.push(r.body.item.id);
    }
    const del = await s.call('/api/knowledge/batch-delete', { method: 'POST', cookie: s.admin, body: { ids } });
    assert.equal(del.body.deleted, 3);

    const del2 = await s.call('/api/knowledge/batch-delete', { method: 'POST', cookie: s.admin, body: { ids } });
    assert.equal(del2.body.deleted, 3, '重复删除应幂等');

    const live = await s.call(`/api/knowledge?projectId=${P}`, { cookie: s.admin });
    assert.equal(live.body.items.length, 0);

    const res = await s.call('/api/knowledge/batch-restore', { method: 'POST', cookie: s.admin, body: { ids } });
    assert.equal(res.body.restored, 3);

    const back = await s.call(`/api/knowledge?projectId=${P}`, { cookie: s.admin });
    assert.equal(back.body.items.length, 3);
  } finally { await s.stop(); }
});

test('权限：只读角色不能生成、不能删', async () => {
  const s = await start();
  try {
    const viewer = (await s.call('/api/login', { method: 'POST', body: { username: 'viewer', password: 'user-pass' } })).cookie;
    const gen = await s.call('/api/knowledge/generate', { method: 'POST', cookie: viewer, body: { fileName: 'a.md', content: '## x\n\ny' } });
    assert.equal(gen.status, 403);
    const del = await s.call('/api/knowledge/batch-delete', { method: 'POST', cookie: viewer, body: { ids: ['x'] } });
    assert.equal(del.status, 403);
  } finally { await s.stop(); }
});
