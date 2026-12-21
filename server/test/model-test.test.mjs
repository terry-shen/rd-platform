import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';
import { createExecutors } from '../lib/executors/registry.mjs';
import { config } from '../lib/config.mjs';

/**
 * 模型"清单里有 ≠ 真能用"：opencode models 会列出未开通的模型名，
 * 派活才发现失败成本太高，所以提供 testAgentModel 先测一次。
 */
function setup() {
  return createDomain({
    templatesDir: path.resolve('.', '..', 'work-templates'),
    executors: createExecutors({}),
    workspaceRoot: config.workspaceRoot,
    executorBins: config.executorBins,
  });
}

const HAS_OPENCODE = (() => {
  try {
    const bin = config.executorBins.opencode || 'opencode';
    return bin === 'opencode' ? false : fs.existsSync(bin);
  } catch { return false; }
})();

test('测模型：不存在的 agent 直接 404', async () => {
  const d = setup();
  await assert.rejects(() => d.testAgentModel('agent-nope'), (e) => e.status === 404);
});

test('测模型：没填模型直接 400（别浪费一次进程）', async () => {
  const d = setup();
  const a = d.createAgent({ projectId: 'P', name: '无模型', executorId: 'opencode', model: null });
  await assert.rejects(() => d.testAgentModel(a.id), (e) => e.status === 400 && /没有填模型/.test(e.message));
});

test('测模型：dsh 没有 CLI → 明确报错而不是假装能测', async () => {
  const d = setup();
  const a = d.createAgent({ projectId: 'P', name: 'dsh', executorId: 'dsh', model: 'x' });
  const r = await d.testAgentModel(a.id);
  assert.equal(r.ok, false);
  assert.match(r.reason, /DSH|dsH|未定义|CLI/i);
});

test('测模型：能识别「上游不认识这个模型」并给出同款通用名建议', { skip: !HAS_OPENCODE && '本机没有 opencode' }, async () => {
  const d = setup();
  // 这个模型在 opencode 清单里，但上游不接受
  const bad = d.createAgent({ projectId: 'P', name: '坏模型', executorId: 'opencode', model: 'volcengine/deepseek-v4-1-flash-261017' });
  const r = await d.testAgentModel(bad.id);
  assert.equal(r.ok, false);
  assert.match(r.reason, /清单里有|不认识/);
  if (r.suggestion) {
    assert.ok(!/\d{6}/.test(r.suggestion), `建议应优先不带日期后缀，实际 ${r.suggestion}`);
  }
});
