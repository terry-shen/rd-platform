/**
 * 门禁执行器（模拟版）：按真实模板的 gate.kind 逐条求值。
 * 与 run-day0 的差异：支持设计段 / 测试段 / 评审段的专属门禁，结果由 ctx 提供的"演员状态"决定。
 */

export function runGates(template, phase, ctx = {}) {
  const gates = template.gates?.[phase] ?? [];
  const results = [];
  const log = [];

  gates.forEach((g, index) => {
    let status = 'pass';
    let note = '';
    const p = g.params ?? {};

    switch (g.kind) {
      case 'commit_review':
        status = ctx.commitApproved ? 'pass' : 'fail';
        note = ctx.commitApproved ? `提交审核人 ${ctx.commitReviewer ?? '?'} 已批准` : '提交审核未通过';
        break;
      case 'human_review': {
        const need = p.min_approvals ?? 1;
        const got = ctx.humanApprovals ?? 0;
        status = got >= need ? 'pass' : 'fail';
        note = `人工 approve ${got}/${need}`;
        break;
      }
      case 'secret_scan':
        status = (ctx.secrets ?? []).length ? 'fail' : 'pass';
        note = (ctx.secrets ?? []).length ? `发现 ${ctx.secrets.length} 处疑似密钥` : '无密钥';
        break;
      case 'forbidden_paths':
        status = (ctx.forbidden ?? []).length ? 'fail' : 'pass';
        note = (ctx.forbidden ?? []).length ? `命中禁止路径 ${ctx.forbidden.join(', ')}` : '无禁止路径';
        break;
      case 'coverage_delta': {
        const need = p.threshold_pct ?? 0;
        const delta = ctx.coverageDelta ?? 0;
        status = delta >= need ? 'pass' : 'fail';
        note = `覆盖率变化 ${delta >= 0 ? '+' : ''}${delta}%（阈值 ${need}%）`;
        break;
      }
      case 'budget': {
        const cap = p.tokens ?? Infinity;
        const used = ctx.tokensUsed ?? 0;
        status = used <= cap ? 'pass' : 'fail';
        note = `Token ${used.toLocaleString()} / ${Number.isFinite(cap) ? cap.toLocaleString() : '无上限'}`;
        break;
      }
      case 'typecheck':
      case 'lint':
      case 'build':
        status = ctx.verifyOk === false ? 'fail' : 'pass';
        note = `模拟 ${g.kind}（${(p.cwd ?? 'root')}）`;
        break;
      case 'test':
        status = ctx.verifyOk === false ? 'fail' : 'pass';
        note = '模拟测试执行';
        break;
      case 'custom':
        ({ status, note } = customGate(g.check, ctx, p));
        break;
      default:
        status = 'pass';
        note = `未模拟（${g.kind}）`;
    }

    results.push({ gate: g.kind, index, status, findings: status === 'fail' ? [{ severity: 'blocker', rule: `sim.${g.kind}` }] : [] });
    log.push({ phase, index, kind: g.kind, check: g.check ?? null, blocking: g.blocking === true, scope: g.scope ?? null, status, note });
  });

  return { results, log };
}

function customGate(check, ctx, p) {
  switch (check) {
    case 'design_completeness': {
      const need = p.require_sections ?? [];
      const got = new Set(ctx.designSections ?? []);
      const missing = need.filter((s) => !got.has(s));
      return { status: missing.length ? 'fail' : 'pass', note: missing.length ? `设计文档缺少章节：${missing.join('、')}` : `${need.length} 个必备章节齐全` };
    }
    case 'knowledge_cited':
      return { status: ctx.knowledgeCited ? 'pass' : 'fail', note: ctx.knowledgeCited ? '含 knowledge 引用段' : '缺少 knowledge 引用段' };
    case 'pk_converged':
      return { status: ctx.pkVerdict === 'fail' ? 'fail' : 'pass', note: `PK 结论：${ctx.pkVerdict ?? 'pass'}` };
    case 'quality_findings_no_blocker': {
      const bad = (ctx.secrets ?? []).length + (ctx.forbidden ?? []).length;
      return { status: bad ? 'fail' : 'pass', note: bad ? `${bad} 条阻断级 findings` : '无阻断级 findings' };
    }
    case 'assertions_not_weak':
      return { status: (ctx.weakAssertions ?? 0) > 0 ? 'fail' : 'pass', note: `弱断言 ${ctx.weakAssertions ?? 0} 处` };
    case 'findings_schema_valid':
      return { status: ctx.findingsValid ? 'pass' : 'fail', note: ctx.findingsValid ? 'findings schema 合法' : 'findings 不合规' };
    case 'evidence_present':
      return { status: ctx.findingsEvidence ? 'pass' : 'fail', note: ctx.findingsEvidence ? '每条 findings 带文件行号与理由' : '存在无证据的 findings' };
    default:
      return { status: 'pass', note: `未模拟的 custom（${check}）` };
  }
}
