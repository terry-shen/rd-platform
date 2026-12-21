/**
 * 门禁聚合器：把工具结果（findings）折算成三个决策——
 *   push   能不能推（pre_push，全部 scope=run 的阻断门禁）
 *   run    这次作业算不算完成（scope=run 的阻断门禁）
 *   merge  能不能合入（post_push，scope=merge 的阻断门禁 + CI 复跑）
 *
 * 关键约定（失败即拒，fail-closed）：
 *   - 阻断门禁没有结果 → 视为失败，绝不默认通过；
 *   - status=error（工具本身挂了）→ 不算通过，标记 needsRetry；
 *   - findings 里的最高严重度超过该门禁的 max_severity → 失败。
 */

export const SEVERITY_ORDER = ['minor', 'major', 'critical', 'blocker'];

export function severityRank(s) {
  const i = SEVERITY_ORDER.indexOf(s);
  return i < 0 ? -1 : i;
}

export function worstSeverity(findings = []) {
  let worst = null;
  for (const f of findings) {
    if (worst === null || severityRank(f?.severity) > severityRank(worst)) worst = f?.severity ?? null;
  }
  return worst;
}

const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

/**
 * @param {object} template 作业模板
 * @param {string} phase 'pre_push' | 'post_push'
 * @param {Array<{gate:string, status:string, findings?:Array, tool?:string}>} results 工具回执
 * @returns {{ passed:boolean, needsRetry:boolean, details:Array, reasons:string[] }}
 */
export function evaluatePhase(template, phase, results = []) {
  const gates = asArray(template?.gates?.[phase]);
  const byGate = new Map();
  for (const r of results) {
    if (r?.gate) byGate.set(r.gate, r);
    if (r?.index != null) byGate.set(`#${r.index}`, r);
  }

  const details = [];
  const reasons = [];
  let needsRetry = false;

  gates.forEach((g, index) => {
    // 优先按序号匹配：同一阶段可能有多个同 kind 的 custom 门禁
    const r = byGate.get(`#${index}`) ?? byGate.get(g?.kind) ?? null;
    const blocking = g?.blocking === true;
    const entry = {
      index, kind: g?.kind, check: g?.check ?? null,
      scope: g?.scope ?? null, blocking, status: r?.status ?? 'missing',
    };

    if (!r) {
      entry.verdict = blocking ? 'fail' : 'skip';
      if (blocking) reasons.push(`门禁 ${g?.kind}#${index} 没有结果（fail-closed）`);
    } else if (r.status === 'error') {
      entry.verdict = 'fail';
      needsRetry = true;
      if (blocking) reasons.push(`门禁 ${g?.kind}#${index} 执行出错（可重试）`);
    } else if (r.status === 'skipped') {
      entry.verdict = blocking ? 'fail' : 'skip';
      if (blocking) reasons.push(`门禁 ${g?.kind}#${index} 被跳过，但它是阻断门禁`);
    } else {
      const worst = worstSeverity(asArray(r.findings));
      const maxSev = g?.params?.max_severity ?? null;
      const overLimit = maxSev && worst && severityRank(worst) > severityRank(maxSev);
      const ok = r.status === 'pass' && !overLimit;
      entry.verdict = ok ? 'pass' : 'fail';
      entry.worstSeverity = worst;
      if (!ok && blocking) {
        reasons.push(overLimit
          ? `门禁 ${g?.kind}#${index} 发现 ${worst}，超过阈值 ${maxSev}`
          : `门禁 ${g?.kind}#${index} 未通过（status=${r.status}）`);
      }
    }
    details.push(entry);
  });

  const passed = reasons.length === 0;
  return { passed, needsRetry, details, reasons };
}

/**
 * 汇总：给出 push / run / merge 三个决策。
 * @param {object} template
 * @param {{pre?:Array, post?:Array}} results
 */
export function decide(template, results = {}) {
  const pre = evaluatePhase(template, 'pre_push', results.pre ?? []);
  const post = evaluatePhase(template, 'post_push', results.post ?? []);

  const pushBlockers = pre.details.filter((d) => d.blocking && d.scope === 'run' && d.verdict !== 'pass');
  const runBlockers = [...pre.details, ...post.details]
    .filter((d) => d.blocking && d.scope === 'run' && d.verdict !== 'pass');
  const mergeBlockers = post.details.filter((d) => d.blocking && d.scope === 'merge' && d.verdict !== 'pass');

  // reason 要能被人读懂：序号 + 门禁种类 + 具体检查项，否则用户只看到 "#3 custom"
  const label = (d) => `#${d.index} ${d.kind}${d.check ? `（${d.check}）` : ''} 未通过（${d.status}）`;
  return {
    push: { allowed: pushBlockers.length === 0, reasons: pushBlockers.map(label) },
    run: { allowed: runBlockers.length === 0, reasons: runBlockers.map(label) },
    merge: { allowed: mergeBlockers.length === 0, reasons: mergeBlockers.map(label) },
    needsRetry: pre.needsRetry || post.needsRetry,
    details: { pre, post },
  };
}
