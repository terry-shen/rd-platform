import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atLeast, dedupeKey, normalizeFindings, escalationsFor } from '../src/findings.mjs';

const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const finding = (over = {}) => ({
  rule: 'no-orphan-test', severity: 'blocker', file: 'backend/test/class.test.mjs', line: 12,
  message: 'png fixture 无归属', tool: 'vitest', ...over,
});

/* ---------------- 纯逻辑 ---------------- */

test('严重度门槛：blocker 最高，atLeast 含本级', () => {
  assert.equal(atLeast('blocker', 'blocker'), true);
  assert.equal(atLeast('critical', 'blocker'), false);
  assert.equal(atLeast('blocker', 'critical'), true);
  assert.equal(atLeast('minor', 'major'), false);
  assert.equal(atLeast('weird', 'blocker'), false);
});

test('归一化：丢弃无 rule 或非法严重度的 finding', () => {
  const list = normalizeFindings([
    finding(),
    { severity: 'blocker' },
    finding({ rule: '' }),
    finding({ severity: 'nope' }),
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].dedupeKey, dedupeKey(finding()));
});

test('升级草稿：默认只升级 blocker，阈值可放宽', () => {
  const findings = [finding(), finding({ rule: 'coverage-low', severity: 'critical' }), finding({ rule: 'style', severity: 'minor' })];
  const strict = escalationsFor(findings);
  assert.equal(strict.length, 1);
  assert.equal(strict[0].rule, 'no-orphan-test');

  const loose = escalationsFor(findings, { minSeverity: 'critical' });
  assert.equal(loose.length, 2);
  assert.ok(loose.every((d) => d.source === 'gate'));
  assert.match(loose[0].title, /backend\/test\/class\.test\.mjs:12/);
});

test('去重键：rule + file + line', () => {
  assert.equal(dedupeKey(finding()), 'no-orphan-test|backend/test/class.test.mjs|12');
  assert.equal(dedupeKey(finding({ line: 13 })), 'no-orphan-test|backend/test/class.test.mjs|13');
  assert.equal(dedupeKey({ rule: 'x' }), 'x|-|-');
});
