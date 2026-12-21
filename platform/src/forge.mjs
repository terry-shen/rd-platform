/**
 * Forge 纯逻辑层（无网络、无 SDK）：PR 标题/正文、commit trailer、CI 收敛、PR 状态映射。
 * 逻辑放这里是为了能离线单测；真正打 API 的部分在 forge-github.mjs。
 */

/** 从 commit message 里取 DSH 归因 trailer */
export function parseCommitTrailers(message) {
  const out = {};
  for (const line of String(message ?? '').split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z][\w-]*):\s*(.+)$/);
    if (m && m[1].startsWith('X-DSH-')) out[m[1]] = m[2].trim();
  }
  return out;
}

/** PR 标题：必须带需求号，便于追溯与看板聚合 */
export function prTitle(requirementId, title) {
  const rid = requirementId || 'NO-REQ';
  return `[${rid}] ${String(title ?? '').trim() || '未命名变更'}`;
}

const asList = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');

/**
 * 生成 PR 正文。字段与仓库里的 .github/pull_request_template.md 对齐。
 * @param {object} input
 * @param {object} input.run          { id, templateId, templateVersion, requirementId, projectId }
 * @param {object} [input.requirement] { id, title }
 * @param {object} [input.opts]        { changeId, summary, impact, rollback, verify, files, knowledge, pk, gates, model }
 */
export function buildPrBody(input = {}) {
  const { run = {}, requirement = {}, opts = {} } = input;
  const rid = requirement.id ?? run.requirementId ?? 'NO-REQ';
  const files = asList(opts.files);
  const knowledge = asList(opts.knowledge);
  const gates = asList(opts.gates);
  const pk = opts.pk ?? null;

  const lines = [];
  lines.push('## 变更说明', '');
  lines.push(`- **需求**：${rid}${requirement.title ? ` ${requirement.title}` : ''}`);
  if (opts.changeId) lines.push(`- **change**：\`${opts.changeId}\``);
  lines.push(`- **改了什么**：${opts.summary ?? '（由作业 Run 生成，详见提交记录）'}`);
  lines.push(`- **影响面**：${opts.impact ?? '未声明'}`);
  lines.push(`- **如何回滚**：${opts.rollback ?? 'revert 本 PR'}`);
  lines.push(`- **如何验证**：${opts.verify ?? '见门禁结果'}`);
  if (files.length) {
    lines.push('', '<details><summary>变更文件</summary>', '');
    for (const f of files.slice(0, 50)) lines.push(`- \`${f}\``);
    if (files.length > 50) lines.push(`- …还有 ${files.length - 50} 个文件`);
    lines.push('', '</details>');
  }

  lines.push('', '## 门禁', '');
  if (gates.length) {
    lines.push('| 阶段 | 门禁 | 结果 |', '|---|---|---|');
    for (const g of gates) lines.push(`| ${esc(g.phase)} | ${esc(g.kind)} | ${g.status === 'pass' ? '✅ pass' : `❌ ${esc(g.status)}`} |`);
  } else {
    lines.push('（门禁结果由平台在执行时回写）');
  }

  lines.push('', '## 知识与红蓝军', '');
  lines.push(`- **knowledge**：${knowledge.length ? knowledge.map((k) => `\`${k}\``).join('、') : '（本变更未引用知识条目）'}`);
  if (pk) {
    const s = pk.stats ?? {};
    lines.push(`- **PK**：裁决 \`${pk.verdict}\`，有效发现 ${s.accepted ?? 0}/${s.totalClaims ?? 0}，未闭合 blocker ${s.openBlockers ?? 0}`);
  } else {
    lines.push('- **PK**：本作业未开启红蓝军');
  }

  lines.push('', '## 归因', '');
  lines.push(`- Run：\`${run.id ?? '?'}\`　模板：\`${run.templateId ?? '?'}@${run.templateVersion ?? '?'}\`　模型：\`${opts.model ?? 'deepseek-chat'}\``);
  lines.push(`- 项目：\`${run.projectId ?? '?'}\``);
  lines.push('', '> 由作业平台生成；提交审核与合并审批是两道独立人工闸。');
  return lines.join('\n');
}

const SUCCESS = new Set(['success', 'neutral', 'skipped']);

/**
 * 把 check-runs 收敛成一个结论。
 * @param {Array<{name:string,status:string,conclusion?:string}>} checks
 */
export function ciConclusion(checks = []) {
  if (!checks.length) return { state: 'none', failing: [], pending: [] };
  const failing = checks.filter((c) => c.status === 'completed' && !SUCCESS.has(c.conclusion ?? ''));
  const pending = checks.filter((c) => c.status !== 'completed');
  const state = failing.length ? 'fail' : pending.length ? 'pending' : 'pass';
  return { state, failing: failing.map((c) => c.name), pending: pending.map((c) => c.name) };
}

/** Webhook pull_request → 归一化 */
export function normalizePrPayload(payload = {}) {
  const pr = payload.pull_request ?? payload;
  return {
    number: pr.number ?? null,
    title: pr.title ?? '',
    state: pr.state ?? 'unknown',          // open | closed
    merged: Boolean(pr.merged),
    draft: Boolean(pr.draft),
    url: pr.html_url ?? null,
    head: pr.head?.ref ?? null,
    sha: pr.head?.sha ?? null,
    base: pr.base?.ref ?? null,
    author: pr.user?.login ?? null,
  };
}

/**
 * PR 状态 → Run 事件建议（只建议，不直接改状态；由调用方决定是否推进）。
 * @returns {{events:string[], reason:string}}
 */
export function suggestedEvents(pr = {}) {
  if (!pr || !pr.state) return { events: [], reason: 'PR 状态未知' };
  if (pr.state === 'open') return { events: ['artifacts.ready'], reason: 'PR 已创建：产物就绪，进入评审' };
  if (pr.state === 'closed' && pr.merged) return { events: ['review.approve', 'gate.pass'], reason: 'PR 已合并：评审通过且合入门禁通过' };
  if (pr.state === 'closed' && !pr.merged) return { events: ['review.reject'], reason: 'PR 被关闭：打回修改' };
  return { events: [], reason: `未覆盖的状态：${pr.state}` };
}
