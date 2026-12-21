/**
 * 运营指标派生层：从「Run + 事件 + 门禁决策 + 推送 + PR」算出看板契约。
 *
 * 原则：
 *   1. 只从真实记录派生，算不出来就给 null 并说明，不编数；
 *   2. 指标按「段位 × 小类」分组，与看板原型同构；
 *   3. 输出纯 JSON，前端/报表/告警共用同一份契约。
 */
import { riskView, summarizeRisks } from './risk.mjs';
import { issueView } from './issue.mjs';

export const STAGE_OF_TEMPLATE = {
  'design.design': { stage: '设计', sub: '方案设计', key: 'design.scheme' },
  'impl.feature': { stage: '开发', sub: '编码实现', key: 'dev.impl' },
  'test.unit': { stage: '测试', sub: '用例设计', key: 'test.case' },
  'review.mr': { stage: '测试', sub: '代码评审', key: 'test.review' },
};

export function classify(templateId) {
  return STAGE_OF_TEMPLATE[templateId] ?? { stage: '其他', sub: templateId ?? '未知', key: `other.${templateId ?? 'unknown'}` };
}

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const round1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);

/** 单次 Run 的事实 */
export function runFacts(run, extras = {}) {
  const events = Array.isArray(run.history) ? run.history : [];
  const times = events.map((e) => Date.parse(e.at)).filter((t) => Number.isFinite(t));
  const startedAt = times.length ? Math.min(...times) : null;
  const endedAt = times.length ? Math.max(...times) : null;
  const gate = extras.gate ?? null;
  const pushes = extras.pushes ?? [];
  const prs = extras.prs ?? [];
  const cls = classify(run.templateId);

  const failedGates = gate
    ? ['push', 'run', 'merge'].filter((k) => gate[k] && gate[k].allowed === false).length
    : 0;
  // "被拦"只认 push 决策：post_push 结果还没回来时 run/merge 天然是 false，
  // 把它算成"被拦"会把在途作业误判成失败。
  const blocked = Boolean(gate?.push && gate.push.allowed === false);
  const firstPush = pushes.find((p) => p.result?.status === 'pushed') ?? null;
  const firstPr = prs[0] ?? null;
  const pushToPrMs = firstPush && firstPr ? Date.parse(firstPr.at) - Date.parse(firstPush.at) : null;

  return {
    runId: run.id,
    templateId: run.templateId,
    templateVersion: run.templateVersion,
    requirementId: run.requirementId,
    projectId: run.projectId,
    stage: cls.stage,
    sub: cls.sub,
    key: cls.key,
    state: run.state,
    attempts: run.attempts ?? 1,
    events: events.length,
    startedAt,
    endedAt,
    durationMs: startedAt && endedAt ? endedAt - startedAt : null,
    gatesEvaluated: gate ? 1 : 0,
    gatesFailed: failedGates,
    gateBlocked: blocked,
    humanApprovals: events.filter((e) => ['review.approve'].includes(e.event)).length + pushes.filter((p) => p.outcome === 'allowed-once').length,
    pushes: pushes.length,
    pushApproved: pushes.filter((p) => p.outcome === 'allowed-once').length,
    prs: prs.length,
    merged: prs.some((p) => p.state === 'merged' || p.merged === true),
    pushToPrMs,
    attribution: Boolean(run.requirementId),
  };
}

/**
 * 汇总成看板契约。
 * @param {{runs:Array, gates:Map|object, pushes:Array, prs:Array, windowDays?:number, now?:number}} input
 */
export function aggregateDashboard(input = {}) {
  const runs = input.runs ?? [];
  const gateOf = (id) => (input.gates instanceof Map ? input.gates.get(id) : input.gates?.[id]) ?? null;
  const pushesOf = (id) => (input.pushes ?? []).filter((p) => p.runId === id);
  const prsOf = (id) => (input.prs ?? []).filter((p) => p.runId === id);

  const facts = runs.map((r) => runFacts(r, { gate: gateOf(r.id), pushes: pushesOf(r.id), prs: prsOf(r.id) }));

  const total = facts.length;
  const done = facts.filter((f) => f.state === 'Done').length;
  const blocked = facts.filter((f) => f.gateBlocked).length;
  const approved = facts.reduce((a, f) => a + f.pushApproved, 0);
  const humanGates = facts.reduce((a, f) => a + f.humanApprovals, 0);
  const pushToPr = facts.map((f) => f.pushToPrMs).filter((v) => Number.isFinite(v));
  const durations = facts.map((f) => f.durationMs).filter((v) => Number.isFinite(v));
  const attribution = facts.filter((f) => f.attribution).length;

  // 按段位 × 小类聚合
  const groups = new Map();
  for (const f of facts) {
    const g = groups.get(f.key) ?? { key: f.key, stage: f.stage, sub: f.sub, runs: 0, blocked: 0, attempts: 0, human: 0, durations: [], pushes: 0, prs: 0 };
    g.runs += 1;
    g.blocked += f.gateBlocked ? 1 : 0;
    g.attempts += f.attempts;
    g.human += f.humanApprovals;
    g.pushes += f.pushes;
    g.prs += f.prs;
    if (Number.isFinite(f.durationMs)) g.durations.push(f.durationMs);
    groups.set(f.key, g);
  }

  const stageOrder = ['设计', '开发', '测试', '发布'];
  const stages = stageOrder.map((name) => {
    const items = [...groups.values()].filter((g) => g.stage === name);
    const runsInStage = items.reduce((a, g) => a + g.runs, 0);
    const blockedInStage = items.reduce((a, g) => a + g.blocked, 0);
    const st = runsInStage === 0 ? 'grey' : blockedInStage / runsInStage > 0.4 ? 'red' : blockedInStage > 0 ? 'amber' : 'green';
    const tip = runsInStage === 0
      ? '本窗口无作业'
      : `${runsInStage} 个作业 · 门禁拦截 ${blockedInStage} 次`;
    return { n: name, st, tip };
  });

  const tree = stageOrder
    .map((name) => ({
      g: name,
      items: [...groups.values()]
        .filter((g) => g.stage === name)
        .map((g) => ({ k: g.key, n: g.sub, tag: g.runs ? String(g.runs) : '—' })),
    }))
    .filter((grp) => grp.items.length > 0);

  const detail = {};
  for (const [key, g] of groups) {
    const avgDur = g.durations.length ? round1(g.durations.reduce((a, b) => a + b, 0) / g.durations.length / 1000) : null;
    detail[key] = {
      n: g.sub,
      st: g.runs ? (g.blocked / g.runs > 0.4 ? 'red' : g.blocked ? 'amber' : 'green') : 'grey',
      m: [
        { l: '作业数', v: g.runs, d: 0, good: 'up' },
        { l: '门禁拦截', v: g.blocked, d: 0, good: 'down' },
        { l: '平均尝试', v: round1(g.attempts / (g.runs || 1)), d: 0, good: 'down' },
        { l: '平均时长(秒)', v: avgDur ?? '—', d: 0, good: 'down' },
      ],
      iss: [],
      rk: [],
    };
  }

  const kpi = [
    { key: 'runs', l: '作业数', v: total, u: '个', d: 0, good: 'up', s: series(facts, 'count') },
    { key: 'done', l: '完成作业', v: done, u: '个', d: 0, good: 'up', s: series(facts.filter((f) => f.state === 'Done'), 'count') },
    { key: 'blockRate', l: '门禁拦截率', v: pct(blocked, total) ?? 0, u: '%', d: 0, good: 'neutral', s: series(facts.filter((f) => f.gateBlocked), 'count') },
    { key: 'humanGates', l: '人工闸次数', v: humanGates, u: '次', d: 0, good: 'neutral', s: series(facts, 'human') },
    { key: 'pushToPr', l: '推送→PR', v: pushToPr.length ? round1(pushToPr.reduce((a, b) => a + b, 0) / pushToPr.length / 1000) : '—', u: '秒', d: 0, good: 'down', s: series(facts.filter((f) => Number.isFinite(f.pushToPrMs)), 'count') },
    { key: 'attribution', l: '归因覆盖', v: pct(attribution, total) ?? 0, u: '%', d: 0, good: 'up', s: series(facts.filter((f) => f.attribution), 'count') },
  ];

  // 项目维度：追溯覆盖（有需求数据时才计算，否则不出现该指标）
  const reqs = input.requirements ?? [];
  let traceKpi = null;
  if (reqs.length) {
    const srs = reqs.filter((r) => r.level === 'SR');
    const ars = reqs.filter((r) => r.level === 'AR');
    const parentOf = (r) => r.parentId ?? r.parent ?? null;
    const srWithAr = srs.filter((s) => ars.some((a) => parentOf(a) === s.id)).length;
    const arDone = ars.filter((a) => a.status === 'done');
    const arWithPr = arDone.filter((a) => facts.some((f) => f.requirementId === a.id && f.prs > 0)).length;
    const srCoverage = pct(srWithAr, srs.length);
    const arCoverage = pct(arWithPr, arDone.length);
    traceKpi = {
      key: 'trace', l: '追溯覆盖(SR→AR)', v: srCoverage ?? 0, u: '%', d: 0, good: 'up',
      s: [0, 0, 0, 0, srWithAr],
      detail: { srWithAr: [srWithAr, srs.length], arWithPr: [arWithPr, arDone.length], arCoverage },
    };
    kpi.push(traceKpi);
  }

  return {
    meta: {
      generatedAt: new Date(input.now ?? Date.now()).toISOString(),
      source: input.source ?? 'runtime',
      windowDays: input.windowDays ?? 7,
      runs: total,
      requirements: reqs.length,
      note: durations.length ? undefined : '没有可计算的时长（需至少两个带时间的事件）',
    },
    kpi,
    stages,
    tree,
    detail,
    // 问题：由门禁拦截与推送拒绝派生（真实来源，不是编的）
    // 有问题台账就用台账（真实责任人/证据）；没有则退回"由门禁拦截派生"的旧行为
    issues: Array.isArray(input.issues)
      ? input.issues.map((i) => issueView(i))
      : facts
          .filter((f) => f.gateBlocked || f.pushes > f.pushApproved)
          .map((f) => ({
            id: `ISS-${f.runId}`,
            t: f.gateBlocked ? `门禁拦截：${f.templateId}（${f.gatesFailed} 项未过）` : '推送请求被拒',
            s: f.gatesFailed > 1 ? 'critical' : 'major',
            st: f.sub,
            src: f.gateBlocked ? 'gate' : 'push',
            own: 'platform',
            age: '—',
            state: 'open',
          })),
    // 风险：来自台账（形状与原型字段一致）
    risks: (input.risks ?? []).map((r) => riskView(r)),
    riskSummary: (input.risks ?? []).length ? summarizeRisks(input.risks) : null,
    facts,
  };
}

/** 简易 5 点序列（按时间等分），用于迷你趋势 */
function series(facts, mode) {
  const pts = Array.from({ length: 5 }, () => 0);
  for (const f of facts) {
    if (mode === 'human') pts[4] += f.humanApprovals;
    else pts[4] += 1;
  }
  // 没有历史桶时，用累计值体现"当前量级"而不是伪造趋势
  if (mode === 'human') return [0, 0, 0, 0, pts[4]];
  return [0, 0, 0, 0, pts[4]];
}
