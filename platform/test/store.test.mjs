import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryStore } from '../src/store.mjs';
import { createSqliteStore } from '../src/store-sqlite.mjs';
import { parseYaml } from '../src/yaml-lite.mjs';

const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TPL_DIR = path.join(PLATFORM, '..', 'work-templates');

const mkRun = (id = 'run-1') => ({
  id, templateId: 'impl.feature', templateVersion: 2,
  projectId: 'PRJ-S', requirementId: 'AR-1',
  state: 'Draft', attempts: 1, history: [],
});

/** 同一套契约跑两种实现 */
const IMPLS = [
  ['memory', () => createMemoryStore()],
  ['sqlite', () => createSqliteStore({ file: ':memory:' })],
];

for (const [name, make] of IMPLS) {
  test(`[${name}] 模板缓存：按版本取、取最新`, () => {
    const s = make();
    s.cacheTemplate({ id: 'impl.feature', version: 1, stage: 'build', owner: 'o' });
    s.cacheTemplate({ id: 'impl.feature', version: 2, stage: 'build', owner: 'o' });
    assert.equal(s.getTemplate('impl.feature', 1).version, 1);
    assert.equal(s.getTemplate('impl.feature', 2).version, 2);
    assert.equal(s.getLatestTemplate('impl.feature').version, 2);
    assert.equal(s.getTemplate('nope', 9), null);
    s.close();
  });

  test(`[${name}] Run：写入、读取、状态推进与历史`, () => {
    const s = make();
    s.addRun(mkRun());
    assert.equal(s.getRun('run-1').state, 'Draft');

    const advanced = { ...mkRun(), state: 'Ready', history: [{ at: 't1', event: 'inputs.ready', from: 'Draft', to: 'Ready', by: 'human:pm' }] };
    s.putRun(advanced);
    const back = s.getRun('run-1');
    assert.equal(back.state, 'Ready');
    assert.equal(back.history.length, 1);
    assert.equal(back.history[0].event, 'inputs.ready');
    assert.equal(s.listRuns().length, 1);
    s.close();
  });

  test(`[${name}] 事件不可删：历史条数减少即报错`, () => {
    const s = make();
    s.addRun(mkRun());
    s.putRun({ ...mkRun(), state: 'Ready', history: [{ at: 't1', event: 'inputs.ready', from: 'Draft', to: 'Ready' }] });
    assert.throws(() => s.putRun({ ...mkRun(), state: 'Draft', history: [] }), /事件不可删/);
    s.close();
  });

  test(`[${name}] 门禁决策：记录后可按 Run 取回最新`, () => {
    const s = make();
    s.addRun(mkRun());
    s.recordGate('run-1', { push: { allowed: false, reasons: ['x'] }, run: { allowed: false }, merge: { allowed: false } });
    s.recordGate('run-1', { push: { allowed: true, reasons: [] }, run: { allowed: true }, merge: { allowed: true } });
    const gate = s.getGate('run-1');
    assert.equal(gate.push.allowed, true);
    assert.equal(s.getGate('run-other'), null);
    s.close();
  });

  test(`[${name}] 推送审计：按 Run 查与全量查`, () => {
    const s = make();
    s.addRun(mkRun());
    s.addPushRequest({ id: 'p1', runId: 'run-1', branch: 'feat/a-1', remote: 'origin', outcome: 'allowed-once', at: 't1', result: { status: 'pushed' } });
    s.addPushRequest({ id: 'p2', runId: 'run-1', branch: 'feat/a-2', remote: 'origin', outcome: 'rejected', at: 't2' });
    assert.equal(s.requestsFor('run-1').length, 2);
    assert.equal(s.listPushRequests().length, 2);
    assert.equal(s.listPushRequests('run-1')[0].result.status, 'pushed');
    s.close();
  });

  test(`[${name}] PR 记录：可按 Run 追加与取最近一次`, () => {
    const s = make();
    s.addRun(mkRun());
    assert.equal(s.getLatestPr('run-1'), null);
    s.addPr('run-1', { number: 11, url: 'https://x/11', draft: true, state: 'open' });
    s.addPr('run-1', { number: 12, url: 'https://x/12', draft: true, state: 'open' });
    const prs = s.listPrs('run-1');
    assert.equal(prs.length, 2);
    assert.equal(s.getLatestPr('run-1').number, 12);
    assert.equal(prs[0].draft, true);
    s.close();
  });
}

/* ---------------- 重启不丢（真文件库） ---------------- */

test('SQLite 真文件：关掉再开，Run / 门禁 / 推送审计 / 模板都在', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-store-'));
  const file = path.join(dir, 'rdp.db');
  const tpl = parseYaml(fs.readFileSync(path.join(TPL_DIR, 'impl.feature.yaml'), 'utf8'));

  const s1 = createSqliteStore({ file });
  s1.cacheTemplate(tpl);
  s1.addRun(mkRun('run-persist'));
  s1.putRun({
    ...mkRun('run-persist'), state: 'Ready',
    history: [{ at: new Date().toISOString(), event: 'inputs.ready', from: 'Draft', to: 'Ready', by: 'human:pm' }],
  });
  s1.recordGate('run-persist', { push: { allowed: true, reasons: [] }, run: { allowed: false }, merge: { allowed: false } });
  s1.addPushRequest({ id: 'p1', runId: 'run-persist', branch: 'feat/ar-009-x', remote: 'origin', outcome: 'allowed-once', at: new Date().toISOString(), result: { status: 'pushed' } });
  s1.close();

  assert.ok(fs.existsSync(file), '数据库文件应已创建');
  assert.ok(fs.statSync(file).size > 0);

  const s2 = createSqliteStore({ file });
  const runs = s2.listRuns();
  assert.equal(runs.length, 1, '重启后应能读到之前创建的 Run');
  assert.equal(runs[0].id, 'run-persist');
  assert.equal(runs[0].state, 'Ready', '状态不应丢失');
  assert.equal(s2.getGate('run-persist').push.allowed, true, '门禁决策不应丢失');

  const pushes = s2.requestsFor('run-persist');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].outcome, 'allowed-once');
  assert.equal(pushes[0].result.status, 'pushed');
  assert.equal(s2.getTemplate('impl.feature', 2)?.id, 'impl.feature', '模板缓存也应持久化');

  s2.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ }
});

test('SQLite 外键：缺失的 project / requirement 会自动补占位', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-fk-'));
  const store = createSqliteStore({ file: path.join(dir, 'f.db') });
  const run = store.addRun(mkRun('run-fk'));
  assert.equal(store.getRun(run.id).projectId, 'PRJ-S');
  store.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('默认实现仍是内存（不传 file 时不落盘）', () => {
  const store = createMemoryStore();
  assert.equal(store.kind, 'memory');
});
