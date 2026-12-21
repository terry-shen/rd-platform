/**
 * 门禁 findings → 问题台账的升级规则（ADR-021）。
 *
 * findings 是"某次门禁跑出来的结果"，不天然等于"要建的问题"：
 *   - 低于升级阈值的一律不进台账（否则台账会被 minor 淹掉）
 *   - 同一条 finding（rule + file + line）不重复建单，除非上一条已经收敛
 *   - 升级出来的问题 source = gate，并挂回产生它的 Run
 */
import { SEVERITIES } from './issue.mjs';

const RANK = Object.fromEntries(SEVERITIES.map((s, i) => [s, i])); // blocker=0 最高

/** 严重度是否达到阈值（threshold 含本级） */
export function atLeast(severity, threshold) {
  const a = RANK[severity];
  const t = RANK[threshold];
  if (a === undefined || t === undefined) return false;
  return a <= t;
}

export function dedupeKey(f = {}) {
  return [f.rule ?? 'unknown-rule', f.file ?? '-', f.line ?? '-'].join('|');
}

/** 过滤非法 finding：没有 rule 或 severity 不在词表里的一律丢弃 */
export function normalizeFindings(list = []) {
  return (Array.isArray(list) ? list : [])
    .filter((f) => f && String(f.rule ?? '').trim() && SEVERITIES.includes(f.severity))
    .map((f) => ({
      rule: String(f.rule).trim(),
      severity: f.severity,
      file: f.file ?? null,
      line: f.line ?? null,
      message: f.message ?? null,
      tool: f.tool ?? null,
      dedupeKey: dedupeKey(f),
    }));
}

/**
 * 生成待升级的问题草稿。
 * @param {Array} findings 原始 findings
 * @param {{minSeverity?: string}} [opts]
 */
export function escalationsFor(findings = [], opts = {}) {
  const threshold = opts.minSeverity ?? 'blocker';
  return normalizeFindings(findings)
    .filter((f) => atLeast(f.severity, threshold))
    .map((f) => ({
      title: `${f.rule}${f.file ? ` @ ${f.file}${f.line ? `:${f.line}` : ''}` : ''}`,
      severity: f.severity,
      source: 'gate',
      dedupeKey: f.dedupeKey,
      note: f.message ?? null,
      rule: f.rule,
      file: f.file,
      line: f.line,
      tool: f.tool,
    }));
}
