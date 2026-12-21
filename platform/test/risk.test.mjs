import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { riskScore, validateRisk, riskView, summarizeRisks, RISK_CATEGORIES } from '../src/risk.mjs';
import { aggregateDashboard } from '../src/metrics.mjs';

const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const base = (over = {}) => ({
  id: 'RISK-001', projectId: 'P', title: '门禁拦截率偏高', category: 'quality',
  probability: 3, impact: 3, owner: 'tech-lead',
  trigger: { metric: 'gate_block_rate', op: '>=', threshold: 0.3, window: '7d' },
  reviewDue: '2026-12-21', status: 'watch', ...over,
});

/* ---------------- 纯逻辑 ---------------- */

test('三色阈值：p×i ≥16 红，≥8 黄，其余绿', () => {
  assert.equal(riskScore({ probability: 4, impact: 5 }).level, 'red');
  assert.equal(riskScore({ probability: 3, impact: 3 }).level, 'amber');
  assert.equal(riskScore({ probability: 1, impact: 2 }).level, 'green');
  assert.equal(riskScore({ probability: 4, impact: 5 }).score, 20);
});

test('校验：ADR-008 三要素缺一不可', () => {
  assert.equal(validateRisk(base()).ok, true);

  const noOwner = validateRisk(base({ owner: '  ' }));
  assert.equal(noOwner.ok, false);
  assert.ok(noOwner.errors.some((e) => /owner/.test(e)));

  const noDue = validateRisk(base({ reviewDue: '明天' }));
  assert.equal(noDue.ok, false);
  assert.ok(noDue.errors.some((e) => /reviewDue/.test(e)));

  const noTrigger = validateRisk(base({ trigger: { metric: 'x' } }));
  assert.equal(noTrigger.ok, false);
  assert.ok(noTrigger.errors.some((e) => /trigger/.test(e)));
});

test('校验：分类/状态/概率范围', () => {
  assert.equal(validateRisk(base({ category: 'whatever' })).ok, false);
  assert.equal(validateRisk(base({ status: 'done' })).ok, false);
  assert.equal(validateRisk(base({ probability: 6 })).ok, false);
  assert.equal(validateRisk(base({ impact: 0 })).ok, false);
  assert.equal(validateRisk(base({ strategy: 'ignore' })).ok, false);
  assert.deepEqual(RISK_CATEGORIES.length, 6);
});

test('红色风险缺措施 → 只报警告，不拦入库', () => {
  const v = validateRisk(base({ probability: 5, impact: 5 }));
  assert.equal(v.ok, true);
  assert.match(v.warnings.join(), /mitigation/);
});

test('视图与汇总：逾期、三色分布、Top', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  const v = riskView(base({ reviewDue: '2026-12-18' }), now);
  assert.equal(v.overdue, true);
  assert.equal(v.level, 'amber');

  const s = summarizeRisks([
    base({ id: 'R1', probability: 5, impact: 5 }),
    base({ id: 'R2', reviewDue: '2026-12-01' }),
    base({ id: 'R3', status: 'closed' }),
  ], now);
  assert.equal(s.total, 3);
  assert.equal(s.open, 2, 'closed 不计入 open');
  assert.equal(s.byLevel.red, 1);
  assert.equal(s.byLevel.amber, 1);
  assert.equal(s.overdue, 1);
  assert.equal(s.top[0].id, 'R1', 'Top 按分值降序');
});

test('看板：风险进入契约，形状与原型一致', () => {
  const d = aggregateDashboard({
    runs: [], risks: [
      base({ id: 'R1', probability: 5, impact: 5, reviewDue: '2020-01-01', status: 'watch' }),
      base({ id: 'R2', status: 'closed' }),
    ],
  });
  assert.equal(d.risks.length, 2);
  const r1 = d.risks[0];
  for (const k of ['id', 't', 'c', 'p', 'i', 'own', 'st', 'due']) assert.ok(k in r1, `缺少字段 ${k}`);
  assert.equal(r1.level, 'red');
  assert.equal(r1.overdue, true);
  assert.equal(d.riskSummary.open, 1, 'closed 不计入 open');
  assert.equal(d.riskSummary.overdue, 1);

  const empty = aggregateDashboard({ runs: [] });
  assert.deepEqual(empty.risks, []);
  assert.equal(empty.riskSummary, null);
});
