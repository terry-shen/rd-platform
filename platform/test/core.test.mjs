import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRun, transition, canTransition, transitionsFrom, TransitionError, TERMINAL, STATES,
} from '../src/run-state.mjs';
import { decide, evaluatePhase } from '../src/gate.mjs';

const mkRun = () => createRun({
  id: 'run-1', templateId: 'impl.feature', templateVersion: 2,
  projectId: 'PRJ-1', requirementId: 'AR-1',
});

test('主链路：Draft → Ready → Running → InReview → GateCheck → Done', () => {
  let r = mkRun();
  assert.equal(r.state, 'Draft');
  r = transition(r, 'inputs.ready', { requiredInputs: ['a'], inputs: ['a'], actor: 'human:pm' });
  assert.equal(r.state, 'Ready');
  r = transition(r, 'claim', { actor: 'agent:impl' });
  assert.equal(r.state, 'Running');
  r = transition(r, 'artifacts.ready', { requiredOutputs: ['change_request'], artifacts: ['change_request'] });
  assert.equal(r.state, 'InReview');
  r = transition(r, 'review.approve', { reviewApproved: true });
  assert.equal(r.state, 'GateCheck');
  r = transition(r, 'gate.pass', { gatesPassed: true });
  assert.equal(r.state, 'Done');
  assert.equal(r.history.length, 5);
});

test('守卫：缺输入不能 Ready；无认领人不能 Running', () => {
  const r = mkRun();
  assert.equal(canTransition(r, 'inputs.ready', { requiredInputs: ['a'], inputs: [] }).ok, false);
  const ready = transition(r, 'inputs.ready', { requiredInputs: [], inputs: [] });
  assert.equal(canTransition(ready, 'claim', {}).ok, false);
});

test('非法事件：Draft 不接受 claim', () => {
  assert.throws(() => transition(mkRun(), 'claim', { actor: 'x' }), TransitionError);
});

test('评审打回回到 Running；门禁可修也回 Running', () => {
  let r = mkRun();
  r = transition(r, 'inputs.ready', { requiredInputs: [], inputs: [] });
  r = transition(r, 'claim', { actor: 'x' });
  r = transition(r, 'artifacts.ready', { requiredOutputs: [], artifacts: [] });
  r = transition(r, 'review.reject', {});
  assert.equal(r.state, 'Running');
});

test('重试：Failed → Running，Run id 不变、attempts+1、开新 Session', () => {
  let r = mkRun();
  r = transition(r, 'inputs.ready', { requiredInputs: [], inputs: [] });
  r = transition(r, 'claim', { actor: 'x' });
  r = transition(r, 'artifacts.ready', { requiredOutputs: [], artifacts: [] });
  r = transition(r, 'review.approve', { reviewApproved: true });
  r = transition(r, 'gate.fatal', {});
  assert.equal(r.state, 'Failed');
  const retried = transition(r, 'retry', {});
  assert.equal(retried.state, 'Running');
  assert.equal(retried.id, r.id);
  assert.equal(retried.attempts, 2);
  assert.equal(retried.newSession, true);
});

test('终态不再接受流转（retry 除外）', () => {
  const done = { ...mkRun(), state: 'Done' };
  assert.ok(TERMINAL.has(done.state));
  assert.equal(canTransition(done, 'review.reject', {}).ok, false);
  assert.equal(canTransition(done, 'retry', {}).ok, false); // Done 不是 Failed
});

test('createRun 必须绑定 project + requirement（ADR-010）', () => {
  assert.throws(() => createRun({ id: 'r', templateId: 't', templateVersion: 1 }));
});

test('状态机覆盖文档中的 8 个状态', () => {
  assert.deepEqual(STATES, ['Draft', 'Ready', 'Running', 'Blocked', 'InReview', 'GateCheck', 'Done', 'Failed']);
  assert.ok(transitionsFrom('GateCheck').some((t) => t.to === 'Failed'));
});

/* ---------------- 门禁聚合 ---------------- */

const tpl = {
  gates: {
    pre_push: [
      { kind: 'commit_review', blocking: true, scope: 'run' },
      { kind: 'test', blocking: true, scope: 'run' },
      { kind: 'gitleaks', blocking: true, scope: 'run', params: { max_severity: 'critical' } },
    ],
    post_push: [
      { kind: 'test', blocking: true, scope: 'merge' },
      { kind: 'human_review', blocking: true, scope: 'merge' },
      { kind: 'coverage_delta', blocking: false, scope: 'merge' },
    ],
  },
};

test('fail-closed：阻断门禁缺结果即失败', () => {
  const r = evaluatePhase(tpl, 'pre_push', [{ gate: 'commit_review', status: 'pass' }]);
  assert.equal(r.passed, false);
  assert.match(r.reasons.join('|'), /没有结果/);
});

test('工具 error 标记可重试', () => {
  const r = evaluatePhase(tpl, 'pre_push', [
    { gate: 'commit_review', status: 'pass' },
    { gate: 'test', status: 'error' },
    { gate: 'gitleaks', status: 'pass' },
  ]);
  assert.equal(r.passed, false);
  assert.equal(r.needsRetry, true);
});

test('findings 严重度：等于阈值通过，超过阈值失败', () => {
  // 阈值 max_severity=critical，语义是"允许到 critical"，blocker 才算越界
  const atLimit = evaluatePhase(tpl, 'pre_push', [
    { gate: 'commit_review', status: 'pass' },
    { gate: 'test', status: 'pass' },
    { gate: 'gitleaks', status: 'pass', findings: [{ severity: 'critical' }] },
  ]);
  assert.equal(atLimit.passed, true, 'critical 等于阈值，应放行');

  const overLimit = evaluatePhase(tpl, 'pre_push', [
    { gate: 'commit_review', status: 'pass' },
    { gate: 'test', status: 'pass' },
    { gate: 'gitleaks', status: 'pass', findings: [{ severity: 'blocker' }] },
  ]);
  assert.equal(overLimit.passed, false, 'blocker 超过阈值，应阻断');

  const minor = evaluatePhase(tpl, 'pre_push', [
    { gate: 'commit_review', status: 'pass' },
    { gate: 'test', status: 'pass' },
    { gate: 'gitleaks', status: 'pass', findings: [{ severity: 'minor' }] },
  ]);
  assert.equal(minor.passed, true);
});

test('决策拆分：非阻断门禁失败不影响 push / merge', () => {
  const d = decide(tpl, {
    pre: [
      { gate: 'commit_review', status: 'pass' },
      { gate: 'test', status: 'pass' },
      { gate: 'gitleaks', status: 'pass' },
    ],
    post: [
      { gate: 'test', status: 'pass' },
      { gate: 'human_review', status: 'pass' },
      { gate: 'coverage_delta', status: 'fail', findings: [{ severity: 'major' }] },
    ],
  });
  assert.equal(d.push.allowed, true);
  assert.equal(d.run.allowed, true);
  assert.equal(d.merge.allowed, true, '覆盖率只是告警，不阻断合并');
});

test('决策拆分：scope=merge 的阻断门禁不阻止 push，但阻止 merge', () => {
  const d = decide(tpl, {
    pre: [
      { gate: 'commit_review', status: 'pass' },
      { gate: 'test', status: 'pass' },
      { gate: 'gitleaks', status: 'pass' },
    ],
    post: [
      { gate: 'test', status: 'pass' },
      { gate: 'human_review', status: 'fail' },
      { gate: 'coverage_delta', status: 'pass' },
    ],
  });
  assert.equal(d.push.allowed, true);
  assert.equal(d.run.allowed, true, '人工评审是 merge 闸，不是 run 闸');
  assert.equal(d.merge.allowed, false);
});
