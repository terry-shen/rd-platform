/**
 * 风险台账（ADR-008）：无 owner、无触发条件、无复盘日期的风险不允许入库。
 * 纯逻辑，便于离线单测；入库约束在 schema 里也有 CHECK 兜底。
 */

export const RISK_CATEGORIES = ['delivery', 'quality', 'security', 'cost', 'capability', 'dependency'];
export const RISK_STATUSES = ['watch', 'triggered', 'mitigated', 'closed'];
export const RISK_STRATEGIES = ['avoid', 'mitigate', 'transfer', 'accept'];

/** 三色阈值：p×i ≥16 红，≥8 黄，其余绿（与看板一致） */
export function riskScore({ probability, impact }) {
  const score = Number(probability) * Number(impact);
  const level = score >= 16 ? 'red' : score >= 8 ? 'amber' : 'green';
  return { score, level };
}

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(Date.parse(s));

/**
 * 入库前校验。
 * @returns {{ok:boolean, errors:string[], warnings:string[]}}
 */
export function validateRisk(r = {}) {
  const errors = [];
  const warnings = [];

  if (!String(r.id ?? '').trim()) errors.push('缺少 id');
  if (!String(r.title ?? '').trim()) errors.push('缺少标题');
  if (!RISK_CATEGORIES.includes(r.category)) errors.push(`category 必须是 ${RISK_CATEGORIES.join('/')}`);
  if (!RISK_STATUSES.includes(r.status ?? 'watch')) errors.push(`status 必须是 ${RISK_STATUSES.join('/')}`);
  if (r.strategy && !RISK_STRATEGIES.includes(r.strategy)) errors.push(`strategy 必须是 ${RISK_STRATEGIES.join('/')}`);

  const p = Number(r.probability);
  const i = Number(r.impact);
  if (!Number.isInteger(p) || p < 1 || p > 5) errors.push('probability 必须是 1–5 的整数');
  if (!Number.isInteger(i) || i < 1 || i > 5) errors.push('impact 必须是 1–5 的整数');

  // ADR-008 的三要素
  if (!String(r.owner ?? '').trim()) errors.push('必须有 owner（无责任人的风险不算风险）');
  if (!isDate(r.reviewDue)) errors.push('reviewDue 必须是合法日期（无复盘日期的风险会烂在台账里）');
  const t = r.trigger;
  const triggerOk = t && typeof t === 'object' && String(t.metric ?? '').trim() && t.op && t.threshold !== undefined && t.threshold !== null;
  if (!triggerOk) errors.push('必须有可量化的 trigger（metric / op / threshold），否则无法自动预警');

  if (Number.isInteger(p) && Number.isInteger(i) && p * i >= 16 && !String(r.mitigation ?? '').trim()) {
    warnings.push('红色风险建议补充 mitigation（当前为空）');
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** 看板 / 报表视图（与原型字段对齐：t 标题、c 分类、p 概率、i 影响、own 责任人、st 状态、due 复盘） */
export function riskView(r, now = Date.now()) {
  const { score, level } = riskScore(r);
  const overdue = isDate(r.reviewDue) ? Date.parse(r.reviewDue) < now : false;
  return {
    id: r.id,
    t: r.title,
    c: `${r.category}${r.stage ? ` · ${r.stage}` : ''}`,
    p: Number(r.probability),
    i: Number(r.impact),
    score,
    level,
    own: r.owner,
    st: r.status ?? 'watch',
    due: r.reviewDue,
    overdue,
    trigger: r.trigger,
    mitigation: r.mitigation ?? null,
  };
}

/** 汇总：按三色计数、逾期数、Top 风险 */
export function summarizeRisks(risks = [], now = Date.now()) {
  const views = risks.map((r) => riskView(r, now));
  const open = views.filter((v) => v.st !== 'closed');
  const byLevel = { red: 0, amber: 0, green: 0 };
  for (const v of open) byLevel[v.level] += 1;
  return {
    total: views.length,
    open: open.length,
    byLevel,
    overdue: open.filter((v) => v.overdue).length,
    missingOwner: open.filter((v) => !v.own).length,
    top: [...open].sort((a, b) => b.score - a.score).slice(0, 3).map((v) => ({ id: v.id, t: v.t, score: v.score, level: v.level })),
  };
}
