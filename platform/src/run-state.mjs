/**
 * 作业实例（Run）状态机。
 *
 * 与文档 §2.5 一一对应：
 *   Draft → Ready → Running → InReview → GateCheck → Done / Failed
 *   Running ↔ Blocked（缺输入 / 待审批）、InReview → Running（评审打回）、
 *   GateCheck → Running（门禁可修）、Failed → Running（重试开新 Session，Run 不变）
 *
 * 设计要点：状态推进必须带事件（event），不做"直接改 state"的隐式操作，便于审计回放。
 */

export const STATES = ['Draft', 'Ready', 'Running', 'Blocked', 'InReview', 'GateCheck', 'Done', 'Failed'];
export const TERMINAL = new Set(['Done', 'Failed']);

/**
 * 合法流转表。guard 返回 true / 字符串（不满足的原因）。
 */
export const TRANSITIONS = [
  { from: 'Draft', to: 'Ready', event: 'inputs.ready', desc: '输入齐备且模板版本锁定' },
  { from: 'Ready', to: 'Running', event: 'claim', desc: '认领（人或 Agent）' },
  { from: 'Running', to: 'Blocked', event: 'block', desc: '缺输入 / 需澄清 / 审批未决' },
  { from: 'Blocked', to: 'Running', event: 'unblock', desc: '阻塞解除' },
  { from: 'Running', to: 'InReview', event: 'artifacts.ready', desc: '产物就绪（PR / 报告）' },
  { from: 'InReview', to: 'Running', event: 'review.reject', desc: '评审打回' },
  { from: 'InReview', to: 'GateCheck', event: 'review.approve', desc: '评审通过' },
  { from: 'GateCheck', to: 'Running', event: 'gate.fail', desc: '门禁失败且可修' },
  { from: 'GateCheck', to: 'Done', event: 'gate.pass', desc: '全部门禁通过' },
  { from: 'GateCheck', to: 'Failed', event: 'gate.fatal', desc: '门禁失败且不可修 / 超预算' },
  { from: 'Failed', to: 'Running', event: 'retry', desc: '重试：开新 Session，Run 不变' },
];

export const GUARDS = {
  'inputs.ready': (run, ctx) => {
    const required = ctx.requiredInputs ?? [];
    const provided = new Set(ctx.inputs ?? []);
    const missing = required.filter((k) => !provided.has(k));
    return missing.length === 0 ? true : `缺少输入：${missing.join(', ')}`;
  },
  claim: (run, ctx) => (ctx.actor ? true : '必须指定认领人（人或 Agent）'),
  'artifacts.ready': (run, ctx) => {
    const required = ctx.requiredOutputs ?? [];
    const got = new Set(ctx.artifacts ?? []);
    const missing = required.filter((k) => !got.has(k));
    return missing.length === 0 ? true : `缺少产物：${missing.join(', ')}`;
  },
  'review.approve': (run, ctx) => (ctx.reviewApproved === true ? true : '评审未通过'),
  'gate.pass': (run, ctx) => (ctx.gatesPassed === true ? true : '门禁未全部通过'),
  'gate.fail': (run, ctx) => (ctx.retryable === true ? true : '门禁失败不可修，应转 Failed'),
};

export class TransitionError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'TransitionError';
  }
}

/** 查找某个状态下可用的流转 */
export function transitionsFrom(state) {
  return TRANSITIONS.filter((t) => t.from === state);
}

/**
 * 判断能否流转，返回 { ok, reason? }。
 */
export function canTransition(run, event, ctx = {}) {
  if (!run || !STATES.includes(run.state)) return { ok: false, reason: `非法状态：${run?.state}` };
  if (TERMINAL.has(run.state) && event !== 'retry') {
    return { ok: false, reason: `终态 ${run.state} 不可再流转（除 retry）` };
  }
  const t = TRANSITIONS.find((x) => x.from === run.state && x.event === event);
  if (!t) return { ok: false, reason: `状态 ${run.state} 不接受事件 ${event}` };
  const guard = GUARDS[event];
  if (guard) {
    const r = guard(run, ctx);
    if (r !== true) return { ok: false, reason: r };
  }
  return { ok: true, to: t.to };
}

/**
 * 推进状态，返回新的 Run（不修改入参，事件写入 history）。
 */
export function transition(run, event, ctx = {}) {
  const r = canTransition(run, event, ctx);
  if (!r.ok) throw new TransitionError(`[${run?.id ?? '?'}] ${run?.state} --${event}--> 失败：${r.reason}`);

  const next = {
    ...run,
    state: r.to,
    history: [...(run.history ?? []), { at: ctx.at ?? null, event, from: run.state, to: r.to, by: ctx.actor ?? null }],
  };
  if (event === 'retry') {
    next.attempts = (run.attempts ?? 1) + 1;
    next.newSession = true; // 执行尝试 +1；Run id 不变
  }
  return next;
}

export function createRun({ id, templateId, templateVersion, projectId, requirementId }) {
  if (!id) throw new Error('Run 必须有 id');
  if (!templateId || !templateVersion) throw new Error('Run 必须锁定模板 id 与版本');
  if (!projectId || !requirementId) throw new Error('Run 必须挂到 project + requirement（ADR-010）');
  return {
    id,
    templateId,
    templateVersion,
    projectId,
    requirementId,
    state: 'Draft',
    attempts: 1,
    sessionIds: [],
    history: [],
  };
}
