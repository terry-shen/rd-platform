import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, runFacts, aggregateDashboard, STAGE_OF_TEMPLATE } from '../src/metrics.mjs';

const T = (s) => Date.parse(`2026-12-14T0${s}:00:00Z`);

const mkRun = (over = {}) => ({
  id: 'run-1', templateId: 'impl.feature', templateVersion: 2,
  projectId: 'PRJ-1', requirementId: 'AR-1', state: 'Done', attempts: 1,
  history: [
    { at: '2026-12-14T01:00:00Z', event: 'inputs.ready', from: 'Draft', to: 'Ready' },
    { at: '2026-12-14T02:00:00Z', event: 'review.approve', from: 'InReview', to: 'GateCheck' },
    { at: '2026-12-14T03:00:00Z', event: 'gate.pass', from: 'GateCheck', to: 'Done' },
  ],
  ...over,
});

test('分类：四个模板都映射到段位与小类', () => {
  assert.deepEqual(classify('impl.feature'), { stage: '开发', sub: '编码实现', key: 'dev.impl' });
  assert.equal(classify('design.design').stage, '设计');
  assert.equal(classify('test.unit').stage, '测试');
  assert.equal(classify('review.mr').sub, '代码评审');
  assert.equal(classify('unknown.tpl').stage, '其他');
  assert.equal(Object.keys(STAGE_OF_TEMPLATE).length, 4);
});

test('单 Run 事实：时长、人工闸、门禁拦截、推送→PR', () => {
  const f = runFacts(mkRun(), {
    gate: { push: { allowed: false }, run: { allowed: true }, merge: { allowed: true } },
    pushes: [{ runId: 'run-1', at: '2026-12-14T02:30:00Z', outcome: 'allowed-once', result: { status: 'pushed' } }],
    prs: [{ runId: 'run-1', at: '2026-12-14T02:40:00Z', number: 9, state: 'merged' }],
  });
  assert.equal(f.stage, '开发');
  assert.equal(f.durationMs, T('3') - T('1'));
  assert.equal(f.gatesFailed, 1);
  assert.equal(f.gateBlocked, true);
  assert.equal(f.humanApprovals, 2, 'review.approve 1 次 + push 批准 1 次');
  assert.equal(f.pushToPrMs, 10 * 60 * 1000);
  assert.equal(f.merged, true);
  assert.equal(f.attribution, true);
});

test('缺少记录时事实为 null 而不是 0（不编数）', () => {
  const f = runFacts({ ...mkRun(), history: [] }, {});
  assert.equal(f.durationMs, null);
  assert.equal(f.pushToPrMs, null);
  assert.equal(f.gatesEvaluated, 0);
});

test('聚合：KPI、段位灯、树、明细、问题派生', () => {
  const runs = [
    mkRun({ id: 'r1' }),
    mkRun({ id: 'r2', state: 'Failed', history: [] }),
    mkRun({ id: 'r3', templateId: 'design.design', templateVersion: 1, requirementId: 'SR-1' }),
  ];
  const gates = new Map([
    ['r1', { push: { allowed: true }, run: { allowed: true }, merge: { allowed: true } }],
    ['r2', { push: { allowed: false }, run: { allowed: false }, merge: { allowed: false } }],
  ]);
  const pushes = [{ runId: 'r1', at: '2026-12-14T02:30:00Z', outcome: 'allowed-once', result: { status: 'pushed' } }];
  const prs = [{ runId: 'r1', at: '2026-12-14T02:40:00Z', number: 9, state: 'merged' }];

  const d = aggregateDashboard({ runs, gates, pushes, prs, source: 'test', now: T('1') });
  assert.equal(d.meta.runs, 3);
  assert.equal(d.meta.source, 'test');
  assert.equal(d.kpi.find((k) => k.key === 'runs').v, 3);
  assert.equal(d.kpi.find((k) => k.key === 'done').v, 2);
  assert.equal(d.kpi.find((k) => k.key === 'blockRate').v, 33.3);
  assert.equal(d.kpi.find((k) => k.key === 'humanGates').v, 3, 'r1/r3 各有一次 review.approve，r1 再加一次 push 批准');
  assert.equal(d.kpi.find((k) => k.key === 'attribution').v, 100);

  const dev = d.stages.find((s) => s.n === '开发');
  assert.equal(dev.st, 'red', '开发段 2 个作业里 1 个被拦（50% > 40% 阈值）→ 红');
  const design = d.stages.find((s) => s.n === '设计');
  assert.equal(design.st, 'green');
  assert.equal(d.stages.find((s) => s.n === '发布').st, 'grey');

  assert.ok(d.tree.find((g) => g.g === '开发').items.some((i) => i.k === 'dev.impl'));
  assert.ok(d.detail['dev.impl'].m.length >= 3);
  assert.ok(d.issues.some((i) => i.id === 'ISS-r2'), '被门禁拦的 Run 应派生为问题');
  assert.deepEqual(d.risks, []);
  assert.equal(d.facts.length, 3);
});

test('空数据也能出契约（不抛错）', () => {
  const d = aggregateDashboard({});
  assert.equal(d.meta.runs, 0);
  assert.equal(d.kpi.find((k) => k.key === 'runs').v, 0);
  assert.equal(d.stages.length, 4);
  assert.deepEqual(d.tree, []);
  assert.deepEqual(d.issues, []);
});

test('全部被拦时段位为红', () => {
  const runs = [mkRun({ id: 'a' }), mkRun({ id: 'b' })];
  const gates = new Map([
    ['a', { push: { allowed: false } }],
    ['b', { push: { allowed: false } }],
  ]);
  const d = aggregateDashboard({ runs, gates });
  assert.equal(d.stages.find((s) => s.n === '开发').st, 'red');
});

test('项目维度：有需求数据时补「追溯覆盖」KPI', () => {
  const requirements = [
    { id: 'SR-001', level: 'SR', parentId: 'IR-001', status: 'testing' },
    { id: 'SR-002', level: 'SR', parentId: 'IR-001', status: 'draft' },
    { id: 'AR-001', level: 'AR', parentId: 'SR-001', status: 'done' },
  ];
  const runs = [mkRun({ id: 'r1', requirementId: 'AR-001' })];
  const prs = [{ runId: 'r1', number: 9, at: '2026-12-14T02:40:00Z', state: 'merged' }];
  const d = aggregateDashboard({ runs, prs, requirements });
  const k = d.kpi.find((x) => x.key === 'trace');
  assert.ok(k, '有需求数据时必须出现追溯 KPI');
  assert.equal(k.v, 50, '两个 SR 只有一个分了 AR');
  assert.deepEqual(k.detail.srWithAr, [1, 2]);
  assert.deepEqual(k.detail.arWithPr, [1, 1]);
  assert.equal(d.meta.requirements, 3, 'meta 里记需求条数');

  // 没有需求数据时不出现该指标（不编数）
  const noReq = aggregateDashboard({ runs });
  assert.equal(noReq.kpi.find((x) => x.key === 'trace'), undefined);
});

/* ---------------- 与看板原型的契约 ---------------- */

test('看板契约：字段齐备且类型正确（原型直接消费）', () => {
  const runs = [mkRun({ id: 'r1' })];
  const gates = new Map([['r1', { push: { allowed: true } }]]);
  const d = aggregateDashboard({ runs, gates, source: 'test' });

  assert.equal(typeof d.meta.generatedAt, 'string');
  assert.equal(typeof d.meta.source, 'string');
  for (const k of d.kpi) {
    assert.equal(typeof k.l, 'string');
    assert.ok(['number', 'string'].includes(typeof k.v));
    assert.equal(typeof k.u, 'string');
    assert.equal(typeof k.d, 'number');
    assert.match(k.good, /^(up|down|neutral)$/);
    assert.ok(Array.isArray(k.s) && k.s.length === 5, '迷你趋势必须是 5 点');
  }
  for (const s of d.stages) {
    assert.ok(['设计', '开发', '测试', '发布'].includes(s.n));
    assert.match(s.st, /^(green|amber|red|grey)$/);
    assert.equal(typeof s.tip, 'string');
  }
  for (const g of d.tree) {
    assert.equal(typeof g.g, 'string');
    for (const it of g.items) {
      assert.equal(typeof it.k, 'string');
      assert.equal(typeof it.n, 'string');
    }
  }
  for (const [key, v] of Object.entries(d.detail)) {
    assert.equal(typeof key, 'string');
    assert.equal(typeof v.n, 'string');
    assert.ok(Array.isArray(v.m) && v.m.length >= 3);
    assert.ok(Array.isArray(v.iss) && Array.isArray(v.rk));
  }
  assert.ok(Array.isArray(d.issues) && Array.isArray(d.risks));
});

test('原型支持注入真实数据：有 __RDP_DASH__ 时优先使用', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const proto = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../prototypes/研发运营看板.html');
  const html = fs.readFileSync(proto, 'utf8');
  assert.match(html, /window\.__RDP_DASH__/, '原型必须支持注入真实数据');
  assert.match(html, /: MOCK;/, '没有注入时应回退到演示数据');
  for (const field of ['DATA.kpi', 'DATA.stages', 'DATA.tree', 'DATA.detail', 'DATA.issues', 'DATA.risks']) {
    assert.ok(html.includes(field), `原型未消费 ${field}`);
  }
});
