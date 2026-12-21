import test from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../sim/lib/requirements.mjs';
import { runPk } from '../sim/lib/pk.mjs';
import { runGates } from '../sim/lib/mock-gates.mjs';

const fixture = {
  project: { id: 'P1' },
  requirements: [
    { id: 'RR-1', level: 'RR', parent: null },
    { id: 'RR-2', level: 'RR', parent: null },
    { id: 'IR-1', level: 'IR', parent: 'RR-1', acceptance: 'ok' },
    { id: 'SR-1', level: 'SR', parent: 'IR-1', acceptance: 'ok', status: 'testing' },
    { id: 'SR-2', level: 'SR', parent: 'IR-1', acceptance: '待补充' },
    { id: 'AR-1', level: 'AR', parent: 'SR-1', acceptance: 'ok', status: 'in_progress' },
    { id: 'AR-9', level: 'AR', parent: null, acceptance: 'ok' },
    { id: 'SR-9', level: 'SR', parent: 'RR-1', acceptance: 'ok' }, // 跨层：SR 的父是 RR
  ],
};

test('需求树：孤儿 / 悬挂 / 跨层 / 验收缺失 都能识别', () => {
  const tree = R.loadTree(fixture);
  const codes = R.validateTree(tree).map((p) => `${p.code}:${p.id}`);
  assert.ok(!codes.includes('R02:AR-9'), '旧模型根不报问题');
  assert.ok(codes.includes('R04:SR-9'), '应识别跨层（SR 父为 RR）');
  assert.ok(codes.includes('R05:SR-2'), '应识别验收标准不可测');
  assert.ok(codes.includes('R06:RR-2'), '应识别悬挂（未分解）');
});

test('需求状态：只允许逐级推进', () => {
  const tree = R.loadTree(fixture);
  assert.equal(R.advance(tree, 'AR-1', 'done', 'qa').to, 'done');
  assert.throws(() => R.advance(tree, 'SR-1', 'draft', 'x'), /非法/);
});

test('追溯矩阵：只统计相邻层与验证/实现边', () => {
  const tree = R.loadTree(fixture);
  tree.runs.push({ requirementId: 'SR-1', templateId: 'test.unit', pr: 1 });
  tree.runs.push({ requirementId: 'AR-1', templateId: 'impl.feature', pr: 2 });
  const t = R.traceability(tree);
  assert.deepEqual(t.cells.rrToIr, [1, 2], '两个 RR 中只有一个分了 IR');
  assert.equal(t.cells.irToSr[0], 1);
  assert.equal(t.coverage['RR→IR'], 50);
});

test('完成度：RR/IR 以已分解计，SR/AR 以状态计', () => {
  const tree = R.loadTree(fixture);
  const roll = R.rollup(tree);
  assert.deepEqual(roll.RR, { total: 2, done: 1 });
  assert.deepEqual(roll.IR, { total: 1, done: 1 });
});

test('PK：无证据降级、重复去重、未闭合 blocker 判 fail', () => {
  const r = runPk({
    stage: 'build',
    rules: { maxRounds: 3, redBudgetTokens: 900000, costPerRoundTokens: 100000 },
    rounds: [
      { round: 1, claims: [
        { id: 'A', severity: 'blocker', claim: '越权', evidence: { kind: 'repro_script' }, affected: { file: 'a.ts', line: 1 } },
        { id: 'B', severity: 'minor', claim: '注释', evidence: null, affected: { file: 'a.ts', line: 2 } },
      ] },
      { round: 2, claims: [
        { id: 'C', severity: 'blocker', claim: '越权', evidence: { kind: 'repro_script' }, affected: { file: 'a.ts', line: 1 } },
      ] },
    ],
  });
  assert.equal(r.claims.find((c) => c.id === 'A').verdict, 'accepted');
  assert.equal(r.claims.find((c) => c.id === 'B').verdict, 'downgraded');
  assert.equal(r.claims.find((c) => c.id === 'C').verdict, 'rejected', '重复 claim 应去重');
  assert.equal(r.verdict, 'fail', '未闭合 blocker 应判 fail');
  assert.equal(r.converged, true);
});

test('PK：蓝军修复后 blocker 不再阻断；未闭合 major 判 conditional', () => {
  const r = runPk({
    stage: 'verify',
    rules: { maxRounds: 2, redBudgetTokens: 900000 },
    rounds: [{ round: 1, claims: [
      { id: 'A', severity: 'major', claim: '缺边界用例', evidence: { kind: 'failing_test' }, affected: { file: 't.ts', line: 3 }, resolvedByBlue: true },
      { id: 'B', severity: 'major', claim: '异常分支未覆盖', evidence: { kind: 'measurement' }, affected: { file: 's.ts', line: 9 } },
    ] }],
  });
  assert.equal(r.verdict, 'conditional');
  assert.equal(r.stats.openBlockers, 0);
});

test('PK：红军超预算立即停止', () => {
  const r = runPk({
    stage: 'build',
    rules: { maxRounds: 5, redBudgetTokens: 150000, costPerRoundTokens: 100000 },
    rounds: [
      { round: 1, claims: [{ id: 'A', severity: 'minor', claim: 'x', evidence: { kind: 'spec_clause' }, affected: { file: 'f', line: 1 } }] },
      { round: 2, claims: [] },
      { round: 3, claims: [] },
    ],
  });
  assert.equal(r.stoppedByBudget, true);
  assert.equal(r.cost.redTokens, 100000);
});

test('门禁：设计完备性缺章节即失败；评审 findings 无证据即失败', () => {
  const tpl = {
    gates: {
      pre_push: [{ kind: 'custom', check: 'design_completeness', blocking: true, scope: 'run', params: { require_sections: ['背景', '回滚'] } }],
      post_push: [{ kind: 'custom', check: 'evidence_present', blocking: true, scope: 'run' }],
    },
  };
  const pre = runGates(tpl, 'pre_push', { designSections: ['背景'] });
  assert.equal(pre.results[0].status, 'fail');
  const post = runGates(tpl, 'post_push', { findingsEvidence: false });
  assert.equal(post.results[0].status, 'fail');
});
