import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateStageGate, GATES } from '../src/stage-gate.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const req = (id, level, parentId, extra = {}) => ({ id, level, parentId, title: id, status: 'draft', acceptance: '可测', ...extra });
const traceOf = (cov) => ({ coverage: cov });

/* ---------------- 纯逻辑 ---------------- */

test('阶段门编号固定 D1–D5', () => {
  assert.deepEqual(GATES, ['D1', 'D2', 'D3', 'D4', 'D5']);
  assert.throws(() => evaluateStageGate({ gate: 'D9', requirements: [] }), /未知阶段门/);
});

test('D1：RR 未分解到 IR → block', () => {
  const requirements = [req('RR-001', 'RR', null)];
  const d = evaluateStageGate({ gate: 'D1', requirements });
  assert.equal(d.verdict, 'block');
  assert.ok(d.blocking.some((c) => c.id === 'req.rr.decomposed'));
  assert.equal(d.next, '计划');
});

test('D1：RR 都有 IR → pass', () => {
  const requirements = [
    req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-001'),
  ];
  const d = evaluateStageGate({ gate: 'D1', requirements });
  assert.equal(d.verdict, 'pass');
  assert.equal(d.checks.find((c) => c.id === 'req.rr.decomposed').status, 'pass');
});

test('D1：没有 RR（旧 CR/OR 数据不参与新模型）→ block', () => {
  const requirements = [req('CR-001', 'CR', null), req('OR-001', 'OR', 'CR-001')];
  const d = evaluateStageGate({ gate: 'D1', requirements });
  assert.equal(d.verdict, 'block');
  assert.ok(d.blocking.some((c) => c.id === 'req.rr.exists'));
});

test('D2：IR 未分配 SR / SR 缺验收 → block；追溯 100% 才过', () => {
  const bad = evaluateStageGate({
    gate: 'D2',
    requirements: [req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-001')],
    trace: traceOf({ 'IR→SR': 0 }),
  });
  assert.equal(bad.verdict, 'block');
  assert.ok(bad.blocking.some((c) => c.id === 'req.ir.assigned'));

  const good = evaluateStageGate({
    gate: 'D2',
    requirements: [req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-001'), req('SR-001', 'SR', 'IR-001')],
    trace: traceOf({ 'IR→SR': 100 }),
  });
  assert.equal(good.verdict, 'conditional', '风险台账未接入 → 只能是 conditional，不是 pass');
  assert.ok(good.advisory.some((c) => c.id === 'risk.ledger'));
});

test('D3：AR 未完成 → block；全部 done 且追溯满 → pass', () => {
  const base = [
    req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-001'),
    req('SR-001', 'SR', 'IR-001'),
  ];
  const notDone = evaluateStageGate({
    gate: 'D3',
    requirements: [...base, req('AR-001', 'AR', 'SR-001', { status: 'in_progress' })],
    trace: traceOf({ 'SR→AR': 100 }),
  });
  assert.equal(notDone.verdict, 'block');
  assert.ok(notDone.blocking.some((c) => c.id === 'req.ar.done'));

  const done = evaluateStageGate({
    gate: 'D3',
    requirements: [...base, req('AR-001', 'AR', 'SR-001', { status: 'done' })],
    trace: traceOf({ 'SR→AR': 100 }),
  });
  assert.equal(done.verdict, 'pass');
});

test('D4：SR 未验证 / 缺陷库未接入 → block 或 conditional', () => {
  const requirements = [
    req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-001'),
    req('SR-001', 'SR', 'IR-001', { status: 'testing' }),
  ];
  const blocked = evaluateStageGate({ gate: 'D4', requirements, trace: traceOf({ 'SR→用例': 100 }), issues: [] });
  assert.equal(blocked.verdict, 'block');
  assert.ok(blocked.blocking.some((c) => c.id === 'verify.sr.rate'));

  const verifiedNoIssueSource = evaluateStageGate({
    gate: 'D4',
    requirements: [req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-001'), req('SR-001', 'SR', 'IR-001', { status: 'verified' })],
    trace: traceOf({ 'SR→用例': 100 }),
  });
  assert.equal(verifiedNoIssueSource.verdict, 'conditional');
  assert.ok(verifiedNoIssueSource.advisory.some((c) => c.id === 'quality.blocker'));
  assert.ok(verifiedNoIssueSource.advisory.some((c) => c.id === 'verify.sit'));
});

test('D4：有未闭合 blocker → block', () => {
  const d = evaluateStageGate({
    gate: 'D4',
    requirements: [req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-001'), req('SR-001', 'SR', 'IR-001', { status: 'verified' })],
    trace: traceOf({ 'SR→用例': 100 }),
    issues: [{ id: 'ISS-1', severity: 'blocker', state: 'open' }],
  });
  assert.equal(d.verdict, 'block');
  assert.ok(d.blocking.some((c) => c.id === 'quality.blocker'));
});

test('D5：没有人工审批 → block；有审批但 SBOM 未接入 → conditional', () => {
  const noApproval = evaluateStageGate({ gate: 'D5', requirements: [], runs: { humanApprovals: 0 }, risks: [] });
  assert.equal(noApproval.verdict, 'block');
  assert.ok(noApproval.blocking.some((c) => c.id === 'release.approval'));

  const withApproval = evaluateStageGate({ gate: 'D5', requirements: [], runs: { humanApprovals: 2 }, risks: [] });
  assert.equal(withApproval.verdict, 'conditional');
  assert.ok(withApproval.advisory.map((c) => c.id).includes('release.sbom'));
});

test('D5：风险缺 owner 或复核期 → block', () => {
  const d = evaluateStageGate({
    gate: 'D5', requirements: [], runs: { humanApprovals: 1 },
    risks: [{ id: 'R-1', owner: '' , reviewDue: '2027-01-01' }],
  });
  assert.equal(d.verdict, 'block');
  assert.ok(d.blocking.some((c) => c.id === 'risk.discipline'));
});

test('孤儿需求在任何阶段门都算硬性问题', () => {
  const d = evaluateStageGate({
    gate: 'D1',
    requirements: [req('RR-001', 'RR', null), req('IR-001', 'IR', 'RR-404')],
  });
  assert.ok(d.blocking.some((c) => c.id === 'req.no.orphan'));
});
