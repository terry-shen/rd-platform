/**
 * 红蓝军 PK 引擎（按《红蓝军PK协议》实现的裁决规则，不含 LLM）。
 *
 * 规则（与文档一一对应）：
 *   - 证据强制：无证据 claim 降级为 advisory，不计入有效发现；
 *   - 去重：同一 file+line+claim 只计一次，重复不计分（防刷分）；
 *   - 收敛：某轮新增有效 claim 为 0 即收敛，或达到 max_rounds；
 *   - 结论：有未闭合 blocker/critical → fail；有未闭合 major → conditional；否则 pass；
 *   - 成本闸：红军 Token 超预算 → 立即停止并转人工。
 */

export const SEVERITY_WEIGHT = { blocker: 4, critical: 3, major: 2, minor: 1 };
export const EVIDENCE_STRENGTH = { repro_script: 1.0, failing_test: 1.0, spec_clause: 0.8, measurement: 0.6 };
export const IMPACT_SCOPE = { security: 1.5, correctness: 1.2, maintainability: 0.8, style: 0.3 };

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * @param {object} cfg
 * @param {string} cfg.stage design|build|verify
 * @param {Array<{round:number, claims:Array}>} cfg.rounds
 * @param {object} [cfg.rules] { maxRounds, redBudgetTokens, costPerRoundTokens, baselineTokens }
 */
export function runPk({ stage, rounds, rules = {} }) {
  const maxRounds = rules.maxRounds ?? 3;
  const redBudget = rules.redBudgetTokens ?? 300_000;
  const perRound = rules.costPerRoundTokens ?? 90_000;
  const baseline = rules.baselineTokens ?? 400_000;

  const seen = new Set();
  const claims = [];
  let tokens = 0;
  let converged = false;
  let stoppedByBudget = false;

  for (const r of rounds) {
    if (tokens + perRound > redBudget) { stoppedByBudget = true; break; }
    if (r.round > maxRounds) break;
    tokens += perRound;
    let newValid = 0;

    for (const c of r.claims ?? []) {
      const key = `${norm(c.affected?.file)}:${c.affected?.line}:${norm(c.claim).slice(0, 40)}`;
      const hasEvidence = Boolean(c.evidence && EVIDENCE_STRENGTH[c.evidence.kind]);
      let verdict;
      if (seen.has(key)) {
        verdict = 'rejected';
      } else if (!hasEvidence) {
        verdict = 'downgraded'; // 无证据 → advisory
      } else {
        verdict = 'accepted';
        newValid++;
      }
      seen.add(key);
      const score = verdict === 'accepted'
        ? (SEVERITY_WEIGHT[c.severity] ?? 0) *
          (EVIDENCE_STRENGTH[c.evidence.kind] ?? 0) *
          (IMPACT_SCOPE[c.impact] ?? 1)
        : 0;
      claims.push({
        id: c.id, round: r.round, severity: c.severity, claim: c.claim,
        evidence: c.evidence ?? null, affected: c.affected ?? null,
        resolvedByBlue: Boolean(c.resolvedByBlue), verdict,
        score: Math.round(score * 100) / 100,
      });
    }
    if (newValid === 0) { converged = true; break; }
  }

  const accepted = claims.filter((c) => c.verdict === 'accepted');
  const open = accepted.filter((c) => !c.resolvedByBlue);
  const verdict =
    open.some((c) => c.severity === 'blocker' || c.severity === 'critical') ? 'fail'
    : open.some((c) => c.severity === 'major') ? 'conditional'
    : 'pass';

  const total = claims.length;
  return {
    stage,
    verdict,
    converged: converged || stoppedByBudget,
    stoppedByBudget,
    rounds: rounds.length,
    claims,
    stats: {
      totalClaims: total,
      accepted: accepted.length,
      downgraded: claims.filter((c) => c.verdict === 'downgraded').length,
      rejected: claims.filter((c) => c.verdict === 'rejected').length,
      fixedByBlue: accepted.filter((c) => c.resolvedByBlue).length,
      openBlockers: open.filter((c) => c.severity === 'blocker' || c.severity === 'critical').length,
      validFindRate: total === 0 ? null : Math.round((accepted.length / total) * 1000) / 10,
    },
    cost: {
      redTokens: tokens,
      baselineTokens: baseline,
      costRatio: Math.round((tokens / baseline) * 100) / 100,
    },
  };
}
