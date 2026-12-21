/**
 * 问题/缺陷台账（ADR-020）：与门禁 findings 的区别——
 * findings 是"某次门禁在某个 Run 上产出的一条结果"，本台账是"要有人负责关掉的问题"。
 *
 * 纪律：
 *   - 关闭必须带修复证据（fixEvidence），不允许"点一下就关"
 *   - blocker 没有负责人 → 阶段门 D4 视为未收敛
 *   - 状态只能按固定图流转，重开走 open
 */

export const SEVERITIES = ['blocker', 'critical', 'major', 'minor'];
export const ISSUE_STATUSES = ['open', 'in_progress', 'fixed', 'verified', 'closed', 'wontfix'];
export const ISSUE_SOURCES = ['manual', 'gate', 'review', 'prod'];

/** 已能从"阻塞"角度移除的状态 */
export const RESOLVED = ['verified', 'closed', 'wontfix'];

const NEXT = {
  open: ['in_progress', 'wontfix'],
  in_progress: ['fixed', 'wontfix'],
  fixed: ['verified', 'open'],
  verified: ['closed'],
  closed: ['open'],
  wontfix: ['open'],
};

export const issueTransitions = (from) => NEXT[from] ?? [];

export function canTransitionIssue(from, to) {
  if (!ISSUE_STATUSES.includes(to)) return { ok: false, reason: `未知状态：${to}` };
  const allowed = NEXT[from] ?? [];
  return allowed.includes(to)
    ? { ok: true }
    : { ok: false, reason: `不允许 ${from} → ${to}（可选：${allowed.join('/') || '无'}）` };
}

export function validateIssue(i = {}) {
  const errors = [];
  const warnings = [];
  if (!String(i.id ?? '').trim()) errors.push('缺少 id');
  if (!String(i.title ?? '').trim()) errors.push('缺少标题');
  if (!SEVERITIES.includes(i.severity)) errors.push(`severity 必须是 ${SEVERITIES.join('/')}`);
  if (!ISSUE_STATUSES.includes(i.status ?? 'open')) errors.push(`status 必须是 ${ISSUE_STATUSES.join('/')}`);
  if (!ISSUE_SOURCES.includes(i.source ?? 'manual')) errors.push(`source 必须是 ${ISSUE_SOURCES.join('/')}`);
  if ((i.status === 'closed') && !String(i.fixEvidence ?? '').trim()) {
    errors.push('关闭问题必须提供修复证据（fixEvidence）');
  }
  if (i.status === 'wontfix' && !String(i.note ?? '').trim()) {
    errors.push('标记 wontfix 必须说明理由');
  }
  if (i.severity === 'blocker' && !String(i.owner ?? '').trim()) {
    warnings.push('blocker 尚未指定负责人（阶段门 D4 会判定为未收敛）');
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** 看板视图：与原型 issues 字段对齐（s 严重度、st 小类、src 来源、own 负责人、age 账龄） */
export function issueView(i, now = Date.now()) {
  const found = Date.parse(i.foundAt ?? '');
  const ageDays = Number.isFinite(found) ? Math.max(0, Math.round((now - found) / 86400000)) : null;
  return {
    id: i.id,
    t: i.title,
    s: i.severity,
    st: i.category ?? i.source ?? 'manual',
    src: i.source ?? 'manual',
    own: i.owner ?? '—',
    age: ageDays === null ? '—' : `${ageDays}d`,
    ageDays,
    state: i.status ?? 'open',
    runId: i.runId ?? null,
    fixEvidence: i.fixEvidence ?? null,
  };
}

/** 阶段门 D4 用的口径：未收敛的 blocker */
export function openBlockers(issues = []) {
  return issues.filter((i) => i.severity === 'blocker' && !RESOLVED.includes(i.status ?? 'open'));
}

export function summarizeIssues(issues = [], now = Date.now()) {
  const views = issues.map((i) => issueView(i, now));
  const open = views.filter((v) => !RESOLVED.includes(v.state));
  const bySeverity = { blocker: 0, critical: 0, major: 0, minor: 0 };
  for (const v of open) bySeverity[v.s] += 1;
  return {
    total: views.length,
    open: open.length,
    bySeverity,
    unownedBlockers: open.filter((v) => v.s === 'blocker' && (v.own === '—' || !v.own)).length,
    oldestDays: open.reduce((a, v) => Math.max(a, v.ageDays ?? 0), 0),
    worst: [...open].sort((a, b) => SEVERITIES.indexOf(a.s) - SEVERITIES.indexOf(b.s) || (b.ageDays ?? 0) - (a.ageDays ?? 0)).slice(0, 3),
  };
}
