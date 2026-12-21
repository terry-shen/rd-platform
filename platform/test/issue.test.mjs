import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateIssue, issueView, summarizeIssues, openBlockers, canTransitionIssue,
  SEVERITIES, ISSUE_STATUSES, RESOLVED,
} from '../src/issue.mjs';
import { aggregateDashboard } from '../src/metrics.mjs';

const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const base = (over = {}) => ({
  id: 'ISSUE-001', projectId: 'P', title: '越权未返回 403', severity: 'blocker',
  status: 'open', source: 'review', owner: 'backend-owner',
  foundAt: '2026-12-01T00:00:00Z', ...over,
});

/* ---------------- 纯逻辑 ---------------- */

test('状态机：只允许固定流转', () => {
  assert.equal(canTransitionIssue('open', 'in_progress').ok, true);
  assert.equal(canTransitionIssue('in_progress', 'fixed').ok, true);
  assert.equal(canTransitionIssue('fixed', 'verified').ok, true);
  assert.equal(canTransitionIssue('verified', 'closed').ok, true);
  assert.equal(canTransitionIssue('closed', 'open').ok, true, '重开走 open');
  assert.equal(canTransitionIssue('open', 'closed').ok, false, '不能跳过修复直接关');
  assert.equal(canTransitionIssue('open', 'done').ok, false);
  assert.deepEqual(ISSUE_STATUSES.length, 6);
});

test('校验：关闭必须有修复证据，wontfix 必须有理由', () => {
  assert.equal(validateIssue(base()).ok, true);

  const noEvidence = validateIssue(base({ status: 'closed' }));
  assert.equal(noEvidence.ok, false);
  assert.match(noEvidence.errors.join(), /修复证据/);

  const withEvidence = validateIssue(base({ status: 'closed', fixEvidence: 'test/class.test.mjs 通过' }));
  assert.equal(withEvidence.ok, true);

  const wontfix = validateIssue(base({ status: 'wontfix' }));
  assert.equal(wontfix.ok, false);
  assert.match(wontfix.errors.join(), /理由/);

  assert.equal(validateIssue(base({ severity: 'huge' })).ok, false);
  assert.equal(validateIssue(base({ source: 'email' })).ok, false);
});

test('blocker 无负责人 → 警告（不拦登记）', () => {
  const v = validateIssue(base({ owner: null }));
  assert.equal(v.ok, true);
  assert.match(v.warnings.join(), /负责人/);
});

test('视图与汇总：账龄、未收敛 blocker、最该先处理', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const v = issueView(base(), now);
  assert.equal(v.ageDays, 10);
  assert.equal(v.age, '10d');
  assert.equal(v.s, 'blocker');

  const s = summarizeIssues([
    base({ id: 'I1' }),
    base({ id: 'I2', severity: 'minor', status: 'closed', fixEvidence: 'x' }),
    base({ id: 'I3', severity: 'critical', owner: null }),
  ], now);
  assert.equal(s.total, 3);
  assert.equal(s.open, 2, 'closed 不计入 open');
  assert.equal(s.bySeverity.blocker, 1);
  assert.equal(s.unownedBlockers, 0, 'I1 有 owner，I3 不是 blocker');
  assert.equal(s.worst[0].id, 'I1');
  assert.equal(openBlockers([base({ status: 'closed', fixEvidence: 'x' })]).length, 0);
  assert.deepEqual(RESOLVED, ['verified', 'closed', 'wontfix']);
  assert.equal(SEVERITIES[0], 'blocker');
});
