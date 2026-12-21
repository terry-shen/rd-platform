/**
 * 需求树：加载、校验、状态推进、追溯矩阵、汇总。
 * 这是"项目维度"的核心数据逻辑，做成纯函数便于单测与复用。
 */

// 活动模型：RR → IR → SR → AR。旧 CR / OR 只作为历史数据保留，不参与新模型统计/门禁。
export const LEVELS = ['RR', 'IR', 'SR', 'AR'];
export const LEGACY_LEVELS = ['CR', 'OR'];
const ACTIVE_LEVEL_SET = new Set(LEVELS);
const LEGACY_LEVEL_SET = new Set(LEGACY_LEVELS);

/**
 * 只取以 RR 为根的活跃子树。旧 CR/OR 根及其旧子树不进入新模型校验、矩阵、汇总和门禁。
 */
export function activeTreeIds(tree) {
  const items = [...tree.items.values()];
  const byId = new Map(items.map((r) => [r.id, r]));
  const children = new Map();
  for (const r of items) {
    const p = r.parent ?? r.parentId ?? null;
    if (!p) continue;
    children.set(p, [...(children.get(p) ?? []), r]);
  }
  const ids = new Set();
  const walk = (r) => {
    if (ids.has(r.id)) return;
    if (!ACTIVE_LEVEL_SET.has(r.level)) return;
    ids.add(r.id);
    for (const c of children.get(r.id) ?? []) walk(c);
  };
  for (const r of items) {
    if (r.level === 'RR' && !(r.parent ?? r.parentId)) walk(r);
  }
  // 新模型层级但父级丢失的孤儿也纳入校验，避免被静默忽略
  for (const r of items) {
    const p = r.parent ?? r.parentId;
    if (ACTIVE_LEVEL_SET.has(r.level) && p && !byId.has(p)) ids.add(r.id);
  }
  return ids;
}

function isKnownLevel(level) {
  return ACTIVE_LEVEL_SET.has(level) || LEGACY_LEVEL_SET.has(level);
}

export function loadTree(fixture) {
  return {
    project: fixture.project,
    members: fixture.members ?? [],
    items: new Map((fixture.requirements ?? []).map((r) => [r.id, { ...r }])),
    runs: [],           // { runId, templateId, requirementId, pr, verdict }
  };
}

/** 层级相邻性、孤儿、悬挂、验收标准缺失 */
export function validateTree(tree) {
  const problems = [];
  const activeIds = activeTreeIds(tree);
  for (const r of tree.items.values()) {
    if (!isKnownLevel(r.level)) {
      problems.push({ code: 'R01', id: r.id, msg: `未知层级 ${r.level}` });
      continue;
    }
    if (!activeIds.has(r.id)) continue;   // 旧模型根子树不参与新模型校验
    const idx = LEVELS.indexOf(r.level);
    if (r.level === 'RR') {
      if (r.parent ?? r.parentId) problems.push({ code: 'R04', id: r.id, msg: 'RR 是根层级，不能有父需求' });
    } else if (!(r.parent ?? r.parentId)) {
      problems.push({ code: 'R02', id: r.id, msg: `缺少父需求：${r.level} 必须挂在 ${LEVELS[idx - 1]} 下` });
    } else {
      const p = tree.items.get(r.parent ?? r.parentId);
      if (!p) problems.push({ code: 'R03', id: r.id, msg: `父需求不存在：${r.parent ?? r.parentId}` });
      else if (p.level !== LEVELS[idx - 1]) {
        problems.push({ code: 'R04', id: r.id, msg: `跨层：${r.level} 的父级是 ${p.level}，必须相邻` });
      }
    }
    if (['SR', 'AR'].includes(r.level) && (!r.acceptance || r.acceptance.includes('待补充'))) {
      problems.push({ code: 'R05', id: r.id, msg: '验收标准缺失或不可测' });
    }
  }
  // 悬挂：RR/IR/SR 没有子需求
  for (const r of tree.items.values()) {
    if (!activeIds.has(r.id) || !['RR', 'IR', 'SR'].includes(r.level)) continue;
    const hasChild = [...tree.items.values()].some((c) => c.parent === r.id);
    if (!hasChild) problems.push({ code: 'R06', id: r.id, msg: `悬挂需求：${r.level} 尚未分解` });
  }
  return problems;
}

export function childrenOf(tree, id) {
  return [...tree.items.values()].filter((r) => r.parent === id);
}

export function descendantsOf(tree, id) {
  const out = [];
  const walk = (pid) => childrenOf(tree, pid).forEach((c) => { out.push(c); walk(c.id); });
  walk(id);
  return out;
}

/** 允许的状态推进（按层级） */
export const STATUS_FLOW = {
  RR: ['draft', 'approved'],
  IR: ['draft', 'approved'],
  SR: ['draft', 'testing', 'verified'],
  AR: ['draft', 'in_progress', 'done'],
};

export function advance(tree, id, to, by) {
  const r = tree.items.get(id);
  if (!r) throw new Error(`需求不存在：${id}`);
  const flow = STATUS_FLOW[r.level] ?? [];
  const from = r.status;
  if (from === to) return { id, from, to, by, changed: false };
  const fi = flow.indexOf(from), ti = flow.indexOf(to);
  if (fi < 0 || ti < 0 || ti !== fi + 1) {
    throw new Error(`需求 ${id}：${from} → ${to} 非法（${r.level} 只允许 ${flow.join(' → ')}）`);
  }
  r.status = to;
  r.left_at = new Date().toISOString();
  return { id, from, to, by, at: r.left_at, changed: true };
}

/**
 * 追溯矩阵：只允许相邻层 + 实现（AR→PR）+ 验证（SR→用例）
 * @returns {{cells:object, coverage:object}}
 */
export function traceability(tree) {
  const activeIds = activeTreeIds(tree);
  const items = [...tree.items.values()].filter((r) => activeIds.has(r.id));
  const count = (pred) => items.filter(pred).length;

  const rrs = items.filter((r) => r.level === 'RR');
  const irs = items.filter((r) => r.level === 'IR');
  const srs = items.filter((r) => r.level === 'SR');
  const ars = items.filter((r) => r.level === 'AR');

  const has = (id) => items.some((x) => x.id === id);
  const rrToIr = rrs.filter((o) => irs.some((i) => i.parent === o.id)).length;
  const irToSr = irs.filter((i) => srs.some((s) => s.parent === i.id)).length;
  const srToAr = srs.filter((s) => ars.some((a) => a.parent === s.id)).length;
  const srToCase = srs.filter((s) => tree.runs.some((r) => r.requirementId === s.id && r.templateId === 'test.unit')).length;
  const implArs = ars.filter((a) => a.status === 'done');
  const arToPr = implArs.filter((a) => tree.runs.some((r) => r.requirementId === a.id && r.pr)).length;

  const pct = (n, d) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);
  return {
    cells: { rrToIr: [rrToIr, rrs.length], irToSr: [irToSr, irs.length], srToAr: [srToAr, srs.length], srToCase: [srToCase, srs.length], arToPr: [arToPr, implArs.length] },
    coverage: {
      'RR→IR': pct(rrToIr, rrs.length),
      'IR→SR': pct(irToSr, irs.length),
      'SR→AR': pct(srToAr, srs.length),
      'SR→用例': pct(srToCase, srs.length),
      'AR→PR': pct(arToPr, implArs.length),
    },
  };
}

/** 每层的完成度：RR/IR 以"已分解"计，SR 以 verified 计，AR 以 done 计 */
export function rollup(tree) {
  const activeIds = activeTreeIds(tree);
  const items = [...tree.items.values()].filter((r) => activeIds.has(r.id));
  const hasChild = (id) => items.some((x) => x.parent === id);
  const stat = (level) => {
    const list = items.filter((r) => r.level === level);
    const done = list.filter((r) => {
      if (level === 'RR' || level === 'IR') return hasChild(r.id);
      if (level === 'SR') return r.status === 'verified';
      return r.status === 'done';
    }).length;
    return { total: list.length, done };
  };
  return { RR: stat('RR'), IR: stat('IR'), SR: stat('SR'), AR: stat('AR') };
}

/** 追溯缺口：已完成但无 PR 的 AR、无用例的 SR、未分配 AR 的 SR */
export function traceGaps(tree) {
  const activeIds = activeTreeIds(tree);
  const items = [...tree.items.values()].filter((r) => activeIds.has(r.id));
  const gaps = [];
  for (const a of items.filter((r) => r.level === 'AR' && r.status === 'done')) {
    if (!tree.runs.some((x) => x.requirementId === a.id && x.pr)) gaps.push({ id: a.id, msg: 'AR 已完成但没有关联 PR' });
  }
  for (const s of items.filter((r) => r.level === 'SR')) {
    if (!tree.runs.some((x) => x.requirementId === s.id && x.templateId === 'test.unit')) gaps.push({ id: s.id, msg: 'SR 没有用例验证记录' });
    if (!items.some((x) => x.parent === s.id)) gaps.push({ id: s.id, msg: 'SR 未分配 AR' });
  }
  return gaps;
}
