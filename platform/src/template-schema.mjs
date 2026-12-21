/**
 * 作业模板校验器（对应 work-templates/README.md §7 的 14 条规则 + 若干补充）。
 *
 * 设计原则：
 *   1. 规则编号稳定（T01…），报错可直接指向文档条款；
 *   2. 只做静态校验，不执行任何命令（门禁命令的可执行性留给运行时）；
 *   3. 返回结构固定：{ errors:[], warnings:[] }，便于 CI 与 UI 复用。
 */

export const STAGES = ['spec', 'design', 'build', 'verify', 'release'];
export const ROLES = ['pm', 'architect', 'developer', 'reviewer', 'qa', 'ops'];
export const EXECUTORS = ['agent', 'human', 'hybrid'];
export const TRIGGERS = ['workitem.created', 'mr.created', 'schedule', 'manual'];
export const GATE_KINDS = ['build', 'test', 'lint', 'typecheck', 'coverage_delta', 'secret_scan',
  'dependency_scan', 'forbidden_paths', 'human_review', 'commit_review', 'budget', 'custom'];
export const OUTPUT_KINDS = ['change_request', 'test_report', 'design_doc', 'spec', 'review_findings',
  'change_note', 'doc_update', 'deploy_plan'];
export const KNOWLEDGE_TYPES = ['standard', 'code_fact', 'lesson', 'domain'];

/** 指标字典（README §8） */
export const METRICS = new Set([
  'lead_time', 'mr_first_pass_rate', 'ai_code_contribution', 'ai_adoption_rate', 'review_hours',
  'review_comment_density', 'blocker_count', 'token_cost', 'run_success_rate', 'gate_block_rate',
  'rework_rate', 'knowledge_hit_rate', 'knowledge_adoption_rate', 'knowledge_stale_rate',
  'skill_reuse_count', 'skill_eval_pass_rate', 'pk_find_rate', 'pk_valid_find_rate',
  'pk_cost_ratio', 'defect_escape_rate',
]);

/** 质量工具注册表（质量保障工具矩阵 §8） */
export const TOOL_REGISTRY = new Set([
  'tsc', 'oxlint', 'jest', 'jest-coverage', 'forbidden-paths', 'gitleaks', 'semgrep',
  'npm-audit', 'jscpd', 'depcruise', 'openapi-lint', 'design-checklist', 'complexity-metrics',
  'mutation-testing', 'flaky-check', 'contract-test', 'sbom', 'image-scan',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const SKILL_RE = /^[a-z0-9-]+@\d+$/;
const ID_RE = /^[a-z][a-z0-9]*\.[a-z][a-z0-9-]*$/;

function gatesOf(tpl, phase) {
  return asArray(tpl?.gates?.[phase]);
}

/**
 * 校验单个模板。
 * @param {object} tpl 解析后的模板对象
 * @param {{ fileName?: string, allTemplates?: object[] }} [ctx]
 */
export function validateTemplate(tpl, ctx = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, msg) => errors.push({ code, msg });
  const warn = (code, msg) => warnings.push({ code, msg });

  if (!isObj(tpl)) {
    err('T00', '模板根节点必须是映射');
    return { errors, warnings };
  }

  // T01 / T03 / T04 / T05 / T06
  if (typeof tpl.id !== 'string' || !ID_RE.test(tpl.id)) {
    err('T01', `id 必须匹配 ${ID_RE}，实际：${JSON.stringify(tpl.id)}`);
  }
  if (!Number.isInteger(tpl.version) || tpl.version < 1) {
    err('T03', `version 必须是 ≥1 的整数，实际：${JSON.stringify(tpl.version)}`);
  }
  if (!STAGES.includes(tpl.stage)) err('T04', `stage 必须是 ${STAGES.join('/')}`);
  if (!ROLES.includes(tpl.role)) err('T05', `role 必须是 ${ROLES.join('/')}`);
  if (!EXECUTORS.includes(tpl.executor)) err('T06', `executor 必须是 ${EXECUTORS.join('/')}`);

  // T07 / T08 agent 段
  const agent = tpl.agent;
  if (tpl.executor === 'agent' || tpl.executor === 'hybrid') {
    if (!isObj(agent)) err('T07', 'executor 为 agent/hybrid 时必须声明 agent 段');
    else {
      if (!Array.isArray(agent.tools) || agent.tools.length === 0) err('T07', 'agent.tools 必须非空');
      if (!Array.isArray(agent.skills) || agent.skills.length === 0) err('T16', 'agent.skills 必须非空');
      if (!['read-only', 'workspace-write'].includes(agent.sandbox)) {
        err('T07', `agent.sandbox 必须是 read-only 或 workspace-write，实际：${JSON.stringify(agent.sandbox)}`);
      }
    }
  }
  if (tpl.executor === 'human' && agent != null) err('T08', 'executor 为 human 时不得声明 agent 段');

  // T16 skills 必须固定版本
  for (const s of asArray(agent?.skills)) {
    if (typeof s !== 'string' || !SKILL_RE.test(s)) {
      err('T16', `skill 必须固定版本（name@N），实际：${JSON.stringify(s)}`);
    }
  }

  // T09 push_requires_review 硬约束
  if (tpl.commit_policy?.push_requires_review !== true) {
    err('T09', 'commit_policy.push_requires_review 必须为 true（ADR-003）');
  }

  // T10 allow_commit → pre_push 必须含 commit_review(scope=run)
  if (tpl.commit_policy?.allow_commit === true) {
    const hasCommitReview = gatesOf(tpl, 'pre_push').some(
      (g) => g?.kind === 'commit_review' && g?.scope === 'run');
    if (!hasCommitReview) err('T10', 'allow_commit=true 的模板必须在 pre_push 含 commit_review 且 scope=run');
  }

  // T11 hybrid → pre_push 至少一个人工闸
  if (tpl.executor === 'hybrid') {
    const hasHuman = gatesOf(tpl, 'pre_push').some(
      (g) => g?.kind === 'human_review' || g?.kind === 'commit_review');
    if (!hasHuman) err('T11', 'executor=hybrid 时 pre_push 必须含人工闸（human_review 或 commit_review）');
  }

  // T12 read-only 不得产出 change_request
  if (agent?.sandbox === 'read-only') {
    const bad = asArray(tpl.outputs).some((o) => o?.kind === 'change_request');
    if (bad) err('T12', 'sandbox=read-only 的模板不得声明 change_request 输出');
  }

  // T13 / T14 / T25 门禁通用校验
  let blockingCount = 0;
  for (const phase of ['pre_push', 'post_push']) {
    const list = asArray(tpl.gates?.[phase]);
    if (tpl.gates?.[phase] != null && !Array.isArray(tpl.gates[phase])) {
      err('T13', `gates.${phase} 必须是数组`);
    }
    list.forEach((g, idx) => {
      if (!isObj(g)) return err('T13', `gates.${phase}[${idx}] 必须是映射`);
      if (!GATE_KINDS.includes(g.kind)) err('T25', `gates.${phase}[${idx}].kind 未知：${JSON.stringify(g.kind)}`);
      if (g.blocking === true) {
        blockingCount++;
        if (!g.scope) err('T13', `gates.${phase}[${idx}] 为 blocking 但未声明 scope`);
      }
    });
  }
  if (blockingCount === 0) err('T14', '模板至少需要一个 blocking:true 的门禁');

  // T15 outputs 至少一个 required
  const outs = asArray(tpl.outputs);
  if (outs.length === 0) err('T15', 'outputs 不能为空');
  else if (!outs.some((o) => o?.required === true)) err('T15', 'outputs 至少需要一个 required:true');
  for (const o of outs) {
    if (!OUTPUT_KINDS.includes(o?.kind)) err('T15', `outputs.kind 未知：${JSON.stringify(o?.kind)}`);
  }

  // T17 knowledge
  if (tpl.knowledge != null) {
    if (!isObj(tpl.knowledge)) err('T17', 'knowledge 必须是映射');
    for (const k of asArray(tpl.knowledge?.required)) {
      if (!KNOWLEDGE_TYPES.includes(k)) err('T17', `knowledge.required 含未知类型：${k}`);
    }
  }

  // T18 metrics
  for (const m of asArray(tpl.metrics)) {
    if (!METRICS.has(m)) err('T18', `metrics 含未登记的键：${m}`);
  }

  // T19 quality.tools
  if (tpl.quality != null) {
    for (const t of asArray(tpl.quality?.tools)) {
      if (!TOOL_REGISTRY.has(t)) err('T19', `quality.tools 未在注册表：${t}`);
    }
  }

  // T20 / T21 / T22 红蓝军
  const pk = tpl.pk;
  if (pk != null && pk.enabled === true) {
    const blue = pk.blue?.preset;
    const red = pk.red?.preset;
    if (!blue || !red) err('T20', 'pk.enabled=true 时必须声明 blue.preset 与 red.preset');
    if (blue && red && blue === red) err('T20', '红蓝军不得使用同一个 preset（防共谋）');
    if (pk.binding === 'blocking' && !String(pk.judge?.mode ?? '').includes('human')) {
      err('T20', 'pk.binding=blocking 时 judge.mode 必须含 human');
    }
    const total = Number(agent?.budget_tokens ?? 0);
    const redBudget = Number(pk.red?.budget_tokens ?? 0);
    if (total > 0 && redBudget > total * 0.6) {
      err('T21', `红军预算 ${redBudget} 超过总预算的 60%（${Math.floor(total * 0.6)}）`);
    }
    const blueModel = pk.blue?.model;
    const redModel = pk.red?.model;
    if (blueModel && redModel && blueModel === redModel && blueModel === tpl.model?.preferred) {
      err('T22', '红军与蓝军不得共用同一模型路由');
    }
    if (pk.binding === 'blocking') warn('W01', 'blocking 模式会显著抬高成本，请确认已登记风险条目');
  } else if (pk != null && pk.enabled !== false) {
    warn('W01', 'pk 段存在但未显式 enabled:true/false');
  }

  // T24 trigger
  if (!isObj(tpl.trigger) || !TRIGGERS.includes(tpl.trigger.event)) {
    err('T24', `trigger.event 必须是 ${TRIGGERS.join('/')}`);
  }
  if (tpl.trigger?.event === 'schedule' && !tpl.trigger?.cron) {
    err('T24', 'trigger.event=schedule 时必须提供 cron');
  }

  return { errors, warnings };
}

/**
 * 批量校验：单模板规则 + 跨模板规则（id 唯一、handoff 引用）。
 * @param {Array<{fileName:string, template:object}>} entries
 */
export function validateTemplates(entries) {
  const results = [];
  const byId = new Map();
  for (const { fileName, template } of entries) {
    const r = validateTemplate(template, { fileName });
    results.push({ fileName, id: template?.id, version: template?.version, ...r });
    if (template?.id) {
      if (byId.has(template.id)) {
        r.errors.push({ code: 'T02', msg: `模板 id 重复：${template.id}` });
      } else {
        byId.set(template.id, { fileName, version: template.version });
      }
    }
  }
  // T23 handoff 引用必须存在
  for (const r of results) {
    const tpl = entries.find((e) => e.fileName === r.fileName)?.template;
    for (const key of ['on_pass', 'on_fail']) {
      for (const ref of asArray(tpl?.handoff?.[key])) {
        if (!byId.has(ref)) r.errors.push({ code: 'T23', msg: `handoff.${key} 引用了不存在的模板：${ref}` });
      }
    }
  }
  return results;
}
