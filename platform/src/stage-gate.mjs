/**
 * 项目阶段门（D1–D5）：管"项目能否进入下一阶段"，与作业门禁（G0–G3）是两套编号。
 *
 * 判定原则：
 *   - 每条检查只有四种结果：pass / fail / warn / unknown
 *   - **unknown 不是 pass**：拿不到证据（如 SIT 未接入）时给 conditional，并写明缺什么
 *   - 任一 fail → block；否则有 unknown 或 warn → conditional；全 pass → pass
 */

export const GATES = ['D1', 'D2', 'D3', 'D4', 'D5'];

const EXIT_OF = {
  D1: { stage: '概念', next: '计划', focus: '需求承诺' },
  D2: { stage: '计划', next: '开发', focus: '方案基线' },
  D3: { stage: '开发', next: '验证', focus: '开发完成' },
  D4: { stage: '验证', next: '发布', focus: '验证通过' },
  D5: { stage: '发布', next: '（交付）', focus: '发布' },
};

const ok = (id, name, detail) => ({ id, name, status: 'pass', detail });
const bad = (id, name, detail) => ({ id, name, status: 'fail', detail });
const warn = (id, name, detail) => ({ id, name, status: 'warn', detail });
const unknown = (id, name, detail) => ({ id, name, status: 'unknown', detail });

const list = (arr) => (arr.length ? arr.join('、') : '无');

/** 每个父级是否都有子级 */
function childrenMap(requirements) {
  const m = new Map();
  for (const r of requirements) {
    const p = r.parentId ?? r.parent ?? null;
    if (!p) continue;
    m.set(p, [...(m.get(p) ?? []), r]);
  }
  return m;
}

/** 新模型只评估以 RR 为根的活跃树；旧 CR/OR 根子树不进入阶段门。 */
function activeRequirements(requirements) {
  const byId = new Map(requirements.map((r) => [r.id, r]));
  const kids = childrenMap(requirements);
  const active = new Set();
  const walk = (r) => {
    if (!r || active.has(r.id)) return;
    active.add(r.id);
    for (const c of kids.get(r.id) ?? []) walk(c);
  };
  for (const r of requirements) {
    if (r.level === 'RR' && !(r.parentId ?? r.parent)) walk(r);
  }
  // 活动层级但父级丢失的孤儿纳入，保证孤儿检查能报出来
  for (const r of requirements) {
    const p = r.parentId ?? r.parent;
    if (['RR', 'IR', 'SR', 'AR'].includes(r.level) && p && !byId.has(p)) active.add(r.id);
  }
  return requirements.filter((r) => active.has(r.id));
}

/**
 * @param {object} input
 * @param {string} input.gate            D1..D5
 * @param {Array}  input.requirements    需求记录
 * @param {object} input.trace           requirements.mjs 的 traceability 结果
 * @param {Array}  [input.issues]        问题（未闭合 blocker 等）
 * @param {Array}  [input.risks]         风险台账（需要 owner / reviewDue / trigger）
 * @param {object} [input.runs]          运行统计 {humanApprovals, gateBlocks, gateDecisions}
 */
export function evaluateStageGate(input = {}) {
  const { gate, requirements = [], trace = null, issues, risks, runs = {} } = input;
  if (!GATES.includes(gate)) {
    throw new Error(`未知阶段门：${gate}（应为 ${GATES.join('/')}）`);
  }

  const active = activeRequirements(requirements);
  const kids = childrenMap(active);
  const ofLevel = (lv) => active.filter((r) => r.level === lv);
  const checks = [];

  const orphans = active.filter((r) => (r.parentId ?? r.parent) && !active.some((x) => x.id === (r.parentId ?? r.parent)));
  const dangling = active.filter((r) => ['RR', 'IR', 'SR'].includes(r.level) && !(kids.get(r.id) ?? []).length);
  const noAcc = active.filter((r) => ['SR', 'AR'].includes(r.level) && !String(r.acceptance ?? '').trim());

  if (gate === 'D1') {
    const rrs = ofLevel('RR');
    const noIr = rrs.filter((o) => !(kids.get(o.id) ?? []).some((k) => k.level === 'IR'));
    checks.push(
      rrs.length ? ok('req.rr.exists', '至少一条 RR', `共 ${rrs.length} 条`) : bad('req.rr.exists', '至少一条 RR', '没有 RR：需求还没有进入新模型'),
      noIr.length ? bad('req.rr.decomposed', 'RR 全部分解到 IR', `未分解：${list(noIr.map((o) => o.id))}`) : ok('req.rr.decomposed', 'RR 全部分解到 IR', `${rrs.length} 条 RR 均有 IR`),
      orphans.length ? bad('req.no.orphan', '无孤儿需求', `父级不存在：${list(orphans.map((r) => r.id))}`) : ok('req.no.orphan', '无孤儿需求', '层级完整'),
    );
  }

  if (gate === 'D2') {
    const irs = ofLevel('IR');
    const noSr = irs.filter((i) => !(kids.get(i.id) ?? []).some((k) => k.level === 'SR'));
    const srNoAcc = noAcc.filter((r) => r.level === 'SR');
    checks.push(
      irs.length ? ok('req.ir.exists', '至少一条 IR', `共 ${irs.length} 条`) : bad('req.ir.exists', '至少一条 IR', '没有 IR，方案未成形'),
      noSr.length ? bad('req.ir.assigned', 'IR 全部分配 SR', `未分配：${list(noSr.map((i) => i.id))}`) : ok('req.ir.assigned', 'IR 全部分配 SR', `${irs.length} 条 IR 均有 SR`),
      srNoAcc.length ? bad('req.sr.acceptance', 'SR 全部可测', `缺验收标准：${list(srNoAcc.map((r) => r.id))}`) : ok('req.sr.acceptance', 'SR 全部可测', '全部 SR 有验收标准'),
      dangling.length ? warn('req.no.dangling', '无悬挂需求', `未分解：${list(dangling.map((r) => r.id))}`) : ok('req.no.dangling', '无悬挂需求', '无未分解项'),
      trace ? level(trace, 'IR→SR', 'trace.irToSr', 'IR→SR 分配率') : unknown('trace.irToSr', 'IR→SR 分配率', '缺少追溯数据'),
      unknown('risk.ledger', '风险台账已建', '风险台账未接入（P1）'),
    );
  }

  if (gate === 'D3') {
    const srs = ofLevel('SR');
    const ars = ofLevel('AR');
    const srNoAr = srs.filter((s) => !(kids.get(s.id) ?? []).some((k) => k.level === 'AR'));
    const arNotDone = ars.filter((a) => (a.status ?? 'draft') !== 'done');
    checks.push(
      ars.length ? ok('req.ar.exists', '至少一条 AR', `共 ${ars.length} 条`) : bad('req.ar.exists', '至少一条 AR', '没有 AR，无法开发'),
      srNoAr.length ? bad('req.sr.decomposed', 'SR 全部分解到 AR', `未分解：${list(srNoAr.map((s) => s.id))}`) : ok('req.sr.decomposed', 'SR 全部分解到 AR', `${srs.length} 条 SR 均有 AR`),
      arNotDone.length ? bad('req.ar.done', 'AR 全部实现完成', `未完成：${list(arNotDone.map((a) => `${a.id}(${a.status ?? 'draft'})`))}`) : ok('req.ar.done', 'AR 全部实现完成', `${ars.length} 条 AR 均 done`),
      trace ? level(trace, 'SR→AR', 'trace.srToAr', 'SR→AR 分配率') : unknown('trace.srToAr', 'SR→AR 分配率', '缺少追溯数据'),
      noAcc.filter((r) => r.level === 'AR').length
        ? bad('req.ar.acceptance', 'AR 全部可验证', `缺验收标准：${list(noAcc.filter((r) => r.level === 'AR').map((r) => r.id))}`)
        : ok('req.ar.acceptance', 'AR 全部可验证', '全部 AR 有验收标准'),
    );
  }

  if (gate === 'D4') {
    const srs = ofLevel('SR');
    const notVerified = srs.filter((s) => (s.status ?? 'draft') !== 'verified');
    const blockers = (issues ?? []).filter((i) => (i.s ?? i.severity) === 'blocker' && (i.state ?? 'open') !== 'closed');
    const unowned = blockers.filter((b) => !String(b.owner ?? '').trim());
    checks.push(
      srs.length === 0
        ? bad('verify.sr.exists', '存在待验证的 SR', '没有 SR：无从验证，先补需求分解')
        : notVerified.length
          ? bad('verify.sr.rate', 'SR 验证率 100%', `未验证：${list(notVerified.map((s) => `${s.id}(${s.status ?? 'draft'})`))}`)
          : ok('verify.sr.rate', 'SR 验证率 100%', `${srs.length} 条 SR 均已验证`),
      trace ? level(trace, 'SR→用例', 'trace.srToCase', 'SR→用例覆盖') : unknown('trace.srToCase', 'SR→用例覆盖', '缺少追溯数据'),
      !Array.isArray(issues)
        ? unknown('quality.blocker', '无未闭合 blocker', '缺陷库未接入（P1），无法判定')
        : blockers.length
          ? bad('quality.blocker', '无未闭合 blocker', `未闭合：${list(blockers.map((b) => b.id))}`)
          : ok('quality.blocker', '无未闭合 blocker', '无 blocker 缺陷'),
      blockers.length && unowned.length
        ? bad('quality.blocker_owner', 'blocker 均有负责人', `未指派：${list(unowned.map((b) => b.id))}`)
        : ok('quality.blocker_owner', 'blocker 均有负责人', blockers.length ? '均有负责人' : '无 blocker'),
      unknown('verify.sit', 'SIT 用例通过率 ≥ 阈值', 'SIT 结果未接入（P1）'),
    );
  }

  if (gate === 'D5') {
    const approvals = runs.humanApprovals ?? 0;
    const badRisks = (risks ?? []).filter((r) => !r.owner || !r.reviewDue);
    checks.push(
      approvals > 0 ? ok('release.approval', '存在人工变更审批', `人工闸 ${approvals} 次`) : bad('release.approval', '存在人工变更审批', '本阶段没有任何人工审批记录'),
      !Array.isArray(risks)
        ? unknown('risk.discipline', '风险具备 owner 与复核期', '风险台账未接入（P1）')
        : badRisks.length
          ? bad('risk.discipline', '风险具备 owner 与复核期', `不合规：${list(badRisks.map((r) => r.id ?? '?'))}`)
          : ok('risk.discipline', '风险具备 owner 与复核期', risks.length ? `${risks.length} 条风险均合规` : '本阶段无登记风险'),
      unknown('release.rollback', '回滚预案已确认', '回滚预案尚未结构化（P1）'),
      unknown('release.sbom', 'SBOM 已生成', 'SBOM 流程未接入（P1）'),
    );
  }

  const blocking = checks.filter((c) => c.status === 'fail');
  const advisory = checks.filter((c) => c.status === 'warn' || c.status === 'unknown');
  const verdict = blocking.length ? 'block' : advisory.length ? 'conditional' : 'pass';

  return {
    gate,
    stage: EXIT_OF[gate].stage,
    next: EXIT_OF[gate].next,
    focus: EXIT_OF[gate].focus,
    verdict,
    checks,
    blocking,
    advisory,
    summary: verdict === 'block'
      ? `${blocking.length} 条硬性检查未通过，不能进入${EXIT_OF[gate].next}`
      : verdict === 'conditional'
        ? `硬性检查通过，但有 ${advisory.length} 条待补证据/待关注`
        : '全部检查通过',
  };
}

function level(trace, key, id, name) {
  const v = trace.coverage?.[key];
  if (v === null || v === undefined) return unknown(id, name, '无法计算');
  return v === 100 ? ok(id, name, '100%') : bad(id, name, `当前 ${v}%`);
}
