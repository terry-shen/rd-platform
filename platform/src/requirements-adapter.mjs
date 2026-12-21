/**
 * 需求树适配层：把存储记录拼成 core（上移后的 requirements 逻辑）能吃的 tree 结构。
 * 纯函数，不碰 I/O。
 */

// 新模型活动层级；旧 CR/OR 仅作为历史数据保留。
export const LEVELS = ['RR', 'IR', 'SR', 'AR'];
export const LEGACY_LEVELS = ['CR', 'OR'];

/** 父级必须是上一层的需求；RR 是入口，无父 */
export function parentLevelOf(level) {
  const i = LEVELS.indexOf(level);
  return i > 0 ? LEVELS[i - 1] : null;
}

/**
 * 校验一条需求能否挂到指定父级下。
 * @returns {{ok:boolean, reason?:string}}
 */
export function checkPlacement({ level, parent, existingIds }) {
  if (!LEVELS.includes(level)) return { ok: false, reason: `未知层级：${level}` };
  const needParent = parentLevelOf(level);
  if (level === 'RR') {
    return parent ? { ok: false, reason: 'RR 是入口需求（根层级），不能有父需求' } : { ok: true };
  }
  if (!parent) return { ok: false, reason: `${level} 必须挂在 ${needParent} 下` };
  if (!existingIds?.includes(parent.id)) return { ok: false, reason: `父需求不存在：${parent.id}` };
  if (parent.level !== needParent) {
    return { ok: false, reason: `跨层：${level} 的父级必须是 ${needParent}，实际 ${parent.level}` };
  }
  return { ok: true };
}

/** 生成下一个编号：AR-001 / SR-002 …（按同层最大值 +1） */
export function nextId(level, existing) {
  const nums = existing
    .filter((r) => r.level === level)
    .map((r) => Number((r.id.match(/(\d+)$/) ?? [])[1] ?? 0))
    .filter((n) => Number.isFinite(n));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return `${level}-${String(next).padStart(3, '0')}`;
}

/** 从存储记录 + 运行记录构造 tree（与 core 的 validateTree/traceability 契约一致） */
export function treeFromRecords({ project, requirements, runs = [], members = [] }) {
  return {
    project,
    members,
    // core 逻辑用 `parent` 字段；存储记录用 `parentId`，这里对齐两者
    items: new Map(requirements.map((r) => [r.id, { ...r, parent: r.parentId ?? r.parent ?? null }])),
    runs,
  };
}
