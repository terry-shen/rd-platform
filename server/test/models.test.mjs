import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';
import { createExecutors } from '../lib/executors/registry.mjs';
import { config } from '../lib/config.mjs';

/**
 * 执行器 → 可用模型：选定执行器后，模型栏应能自动列出候选。
 */
function setup() {
  return createDomain({
    templatesDir: path.resolve('.', '..', 'work-templates'),
    executors: createExecutors({}),
    workspaceRoot: config.workspaceRoot,
    executorBins: config.executorBins,
  });
}

test('opencode：从它自己的清单里读出 provider/model', async () => {
  const d = setup();
  const r = await d.listExecutorModels('opencode');
  assert.equal(r.executorId, 'opencode');
  if (r.models.length === 0) {
    // 机器上没装 opencode 时应给出可读说明，而不是静默空列表
    assert.match(r.note, /读取失败|请确认/);
    return;
  }
  assert.equal(r.source, 'opencode-models');
  assert.ok(r.models.length > 0);
  const first = r.models[0];
  assert.ok(first.id.includes('/'), `模型 id 应是 provider/model，实际 ${first.id}`);
  assert.equal(first.provider, first.id.split('/')[0]);
  assert.ok(r.models.every((m) => m.id && m.provider));
});

test('claude-code / codex：没有可探测清单时给常见值并注明以 CLI 为准', async () => {
  const d = setup();
  for (const id of ['claude-code', 'codex']) {
    const r = await d.listExecutorModels(id);
    assert.equal(r.source, 'builtin');
    assert.ok(r.models.length >= 1);
    assert.match(r.note, /以该 CLI 的配置/);
  }
});

test('dsh：没有 CLI 就明确说没有，而不是编造模型', async () => {
  const d = setup();
  const r = await d.listExecutorModels('dsh');
  assert.equal(r.source, 'none');
  assert.equal(r.models.length, 0);
  assert.match(r.note, /DSH/);
});

test('缓存：60 秒内重复调用不再起进程（返回同一份结果）', async () => {
  const d = setup();
  const a = await d.listExecutorModels('opencode');
  const t0 = Date.now();
  const b = await d.listExecutorModels('opencode');
  const cost = Date.now() - t0;
  assert.equal(a, b, '应命中缓存（同一对象）');
  assert.ok(cost < 50, `缓存命中应很快，实际 ${cost}ms`);
});
