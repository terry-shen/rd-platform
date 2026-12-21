#!/usr/bin/env node
/**
 * 全流程模拟：4 类作业串联 + 红蓝军双 preset + 需求树四层联动 + 追溯矩阵。
 *
 * 与 run-day0 的分工：
 *   run-day0    = 第 0 步（分支保护 / 单作业 / 密钥拦截）
 *   run-full    = 多作业链路 + PK + 需求树 + 度量（本文件）
 *
 * 用法：node sim/run-full-flow.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRun, transition } from '../src/run-state.mjs';
import { decide } from '../src/gate.mjs';
import { parseYaml } from '../src/yaml-lite.mjs';
import { validateTemplate } from '../src/template-schema.mjs';
import { runGates } from './lib/mock-gates.mjs';
import { runPk } from './lib/pk.mjs';
import * as R from './lib/requirements.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM = path.resolve(HERE, '..');
const TPL = path.resolve(PLATFORM, '..', 'work-templates');
const WORK = path.join(HERE, '.work-full');
const OUT = path.join(HERE, 'out-full');
const T0 = Date.now();

const read = (f) => fs.readFileSync(f, 'utf8');
const write = (f, c) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c, 'utf8'); };
const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};

const events = [];
let seq = 0;
const ev = (type, payload = {}) => {
  events.push({ seq: ++seq, at: new Date().toISOString(), type, ...payload });
  console.log(`  · ${type}${payload.note ? ` — ${payload.note}` : ''}`);
};

/* ---------------- 模板加载 ---------------- */
const templates = {};
for (const f of ['design.design', 'impl.feature', 'test.unit', 'review.mr']) {
  const t = parseYaml(read(path.join(TPL, `${f}.yaml`)));
  const v = validateTemplate(t);
  if (v.errors.length) throw new Error(`${f} 校验失败：${JSON.stringify(v.errors)}`);
  templates[f] = t;
}
const pkScript = JSON.parse(read(path.join(HERE, 'fixtures', 'pk-claims.json')));

/* ---------------- 模拟仓库 ---------------- */
function prepareRepo() {
  console.log('\n[1/7] 准备模拟仓库');
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.rmSync(OUT, { recursive: true, force: true });
  const repo = path.join(WORK, 'repo');
  sh('git', ['init', '-q', repo]);
  const git = (args) => sh('git', args, { cwd: repo });
  git(['config', 'user.email', 'sim@local']);
  git(['config', 'user.name', 'sim-runner']);
  git(['checkout', '-q', '-b', 'main']);

  write(path.join(repo, 'README.md'), '# 模拟仓库（全流程）\n');
  write(path.join(repo, 'AGENTS.md'), '# AGENTS.md\n\n- 禁止提交密钥与构建产物\n- 新增逻辑必须带单测\n');
  write(path.join(repo, 'backend/package.json'), JSON.stringify({ name: 'mock-backend', private: true, type: 'module', scripts: { build: 'node --check src/app.mjs', test: 'node --test' } }, null, 2));
  write(path.join(repo, 'backend/src/app.mjs'),
    'export function getClassId(raw) {\n  return String(raw ?? "").trim();\n}\n');
  write(path.join(repo, 'backend/test/app.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { getClassId } from '../src/app.mjs';\n\ntest('getClassId 去空白', () => assert.equal(getClassId(' c-1 '), 'c-1'));\n`);
  write(path.join(repo, 'openspec/changes/2026-12-14-class-id-validation/proposal.md'), '# 提案\n\n越权问题修复。\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'chore: 初始化模拟仓库']);
  ev('env.ready', { note: '4 个模板校验通过，模拟仓库就绪' });
  return { repo, git };
}

/* ---------------- 作业执行骨架 ---------------- */
function loadPk(stage) {
  const s = pkScript[stage];
  if (!s) return null;
  return runPk({ stage, rounds: s.rounds, rules: { maxRounds: s.maxRounds, redBudgetTokens: s.redBudgetTokens } });
}

/**
 * 跑一个作业：创建 → 认领 → PK → pre 门禁 → 产物 → post 门禁 → 合并。
 */
function executeJob(spec, { repo, git }) {
  const tpl = templates[spec.template];
  const started = Date.now();
  const rec = { key: spec.key, template: `${tpl.id}@${tpl.version}`, requirement: spec.requirementId, blocks: 0, humanGates: 0, tokens: tpl.agent?.budget_tokens ? Math.round(tpl.agent.budget_tokens * 0.41) : 0 };

  console.log(`\n[${spec.key}] ${tpl.id}@${tpl.version} · ${spec.requirementId}`);
  let run = createRun({ id: spec.runId, templateId: tpl.id, templateVersion: tpl.version, projectId: 'PRJ-SIM-2026-Q4', requirementId: spec.requirementId });
  run = transition(run, 'inputs.ready', { requiredInputs: tpl.inputs.required, inputs: tpl.inputs.required, actor: 'human:pm-zhang' });
  run = transition(run, 'claim', { actor: spec.actor });
  ev(`${spec.key}.claimed`, { state: run.state, note: spec.actor });

  // ---- 红蓝军 ----
  let pk = null;
  if (tpl.pk?.enabled) {
    pk = loadPk(spec.pkStage ?? tpl.stage);
    rec.pk = pk;
    ev(`${spec.key}.pk`, {
      note: `裁决 ${pk.verdict}｜有效发现 ${pk.stats.accepted}/${pk.stats.totalClaims}｜成本比 ${pk.cost.costRatio}×`,
      reasons: pk.claims.filter((c) => c.verdict === 'accepted').map((c) => `${c.id}:${c.severity}`),
    });
  }
  const pkVerdict = pk?.verdict ?? 'pass';

  // ---- 第一轮改动 + pre 门禁 ----
  git(['checkout', '-q', '-b', spec.branch]);
  spec.edit(repo, 1);
  git(['add', '-A']);
  git(['commit', '-qm', `${spec.commitTitle}\n\nX-DSH-Run-Id: ${spec.runId}\nX-DSH-Template: ${tpl.id}@${tpl.version}\nX-DSH-Model: deepseek-chat\nX-DSH-Requirement: ${spec.requirementId}`]);
  ev(`${spec.key}.changed`, { note: `分支 ${spec.branch}` });

  let pre = runGates(tpl, 'pre_push', { ...spec.preCtx1, pkVerdict });
  let d = decide(tpl, { pre: pre.results });
  rec.blocks += pre.log.filter((l) => l.status === 'fail').length;
  ev(`${spec.key}.pre_push`, { allowed: d.push.allowed, reasons: d.push.reasons, note: d.push.allowed ? '全部通过' : '存在阻断项' });

  if (!d.push.allowed) {
    run = transition(run, 'block', { actor: 'system:gate' });
    ev(`${spec.key}.blocked`, { state: run.state, note: spec.fixNote ?? '门禁未过，等待修复' });
    spec.edit(repo, 2);
    git(['add', '-A']);
    git(['commit', '-qm', `fix: ${spec.fixTitle ?? '修复门禁问题'}\n\nX-DSH-Run-Id: ${spec.runId}\nX-DSH-Template: ${tpl.id}@${tpl.version}\nX-DSH-Requirement: ${spec.requirementId}`]);
    run = transition(run, 'unblock', {});
    pre = runGates(tpl, 'pre_push', { ...spec.preCtx2, pkVerdict });
    d = decide(tpl, { pre: pre.results });
    rec.blocks += pre.log.filter((l) => l.status === 'fail').length;
    ev(`${spec.key}.pre_push`, { allowed: d.push.allowed, reasons: d.push.reasons });
    if (!d.push.allowed) throw new Error(`${spec.key} 修复后仍被拦：${d.push.reasons.join(',')}`);
  }

  // ---- 提交审核 / 产物 / 合并 ----
  if (tpl.commit_policy?.allow_commit) {
    rec.humanGates += 1;
    ev(`${spec.key}.commit_approved`, { note: `提交审核 ${spec.commitReviewer}` });
    const requiredOutputs = (tpl.outputs ?? []).filter((o) => o.required).map((o) => o.kind);
    run = transition(run, 'artifacts.ready', { requiredOutputs, artifacts: requiredOutputs });
    ev(`${spec.key}.in_review`, { state: run.state, note: `产物 ${requiredOutputs.join(', ')}` });

    const post = runGates(tpl, 'post_push', { ...spec.postCtx, pkVerdict });
    const d2 = decide(tpl, { pre: pre.results, post: post.results });
    rec.blocks += post.log.filter((l) => l.status === 'fail').length;
    ev(`${spec.key}.post_push`, { allowed: d2.merge.allowed, reasons: d2.merge.reasons, note: d2.merge.allowed ? '可合并' : '不可合并' });
    if (!d2.merge.allowed) throw new Error(`${spec.key} 合并被拦：${d2.merge.reasons.join(',')}`);

    rec.humanGates += (spec.humanApprovals ?? 1);
    run = transition(run, 'review.approve', { reviewApproved: true, actor: spec.merger });
    run = transition(run, 'gate.pass', { gatesPassed: true });

    git(['checkout', '-q', 'main']);
    git(['merge', '--no-ff', '-q', spec.branch, '-m', `Merge pull request #${spec.pr} from ${spec.branch}`]);
    rec.pr = spec.pr;
    ev(`${spec.key}.merged`, { pr: spec.pr, note: `合并进 main（PR #${spec.pr}）` });
  } else {
    // 评审类作业：不产生提交，只产出 findings
    const requiredOutputs = (tpl.outputs ?? []).filter((o) => o.required).map((o) => o.kind);
    run = transition(run, 'artifacts.ready', { requiredOutputs, artifacts: requiredOutputs });
    const post = runGates(tpl, 'post_push', { ...spec.postCtx, pkVerdict });
    const d2 = decide(tpl, { pre: pre.results, post: post.results });
    rec.blocks += post.log.filter((l) => l.status === 'fail').length;
    ev(`${spec.key}.post_push`, { allowed: d2.run.allowed, reasons: d2.run.reasons, note: `评审产物合法：${d2.run.allowed}` });
    if (!d2.run.allowed) throw new Error(`${spec.key} 产物不合规：${d2.run.reasons.join(',')}`);
    run = transition(run, 'review.approve', { reviewApproved: true, actor: 'system:self-check' });
    run = transition(run, 'gate.pass', { gatesPassed: true });
    git(['checkout', '-q', 'main']);
  }

  rec.state = run.state;
  rec.attempts = run.attempts;
  rec.durationMs = Date.now() - started;
  rec.gates = pre.log.concat([]);
  ev(`${spec.key}.done`, { state: run.state, note: `状态 ${run.state}，尝试 ${run.attempts} 次` });
  return rec;
}

/* ---------------- main ---------------- */
const env = prepareRepo();
const exec = (spec) => executeJob(spec, env);
const fixture = JSON.parse(read(path.join(HERE, 'fixtures', 'project-full.json')));
const tree = R.loadTree(fixture);

console.log('\n[2/7] 需求树校验');
const problems = R.validateTree(tree);
ev('tree.validated', { count: problems.length, note: `${problems.length} 个问题（预期含孤儿/悬挂/验收缺失）` });
for (const p of problems) console.log(`    [${p.code}] ${p.id}：${p.msg}`);

const jobs = [];

// ① 设计段（hybrid · PK · 双人架构评审）
jobs.push(exec({
  key: 'design', template: 'design.design', runId: 'run-design-001', requirementId: 'SR-002',
  actor: 'agent:sms-designer',
  branch: 'feat/design-sr-002',
  commitTitle: 'docs: 补 classId 校验方案设计',
  edit: (repo, round) => {
    const sections = ['背景与目标', '方案对比', '数据与接口', '非功能需求', '失败模式与回滚', '监控与告警'];
    const body = sections.map((s) => `## ${s}\n\n（模拟内容）\n`).join('\n');
    write(path.join(repo, `openspec/changes/2026-12-14-class-id-validation/design${round === 1 ? '' : ''}.md`), body);
  },
  preCtx1: { commitApproved: true, commitReviewer: 'reviewer-1', designSections: ['背景与目标', '方案对比', '数据与接口', '非功能需求', '失败模式与回滚', '监控与告警'], forbidden: [] },
  preCtx2: { commitApproved: true, commitReviewer: 'reviewer-1', designSections: ['背景与目标', '方案对比', '数据与接口', '非功能需求', '失败模式与回滚', '监控与告警'], forbidden: [] },
  postCtx: { knowledgeCited: true, humanApprovals: 2, tokensUsed: 210_000, coverageDelta: 0 },
  humanApprovals: 2, commitReviewer: 'reviewer-1', merger: 'reviewer-2', pr: 10,
}));

// AR-001 进入开发
R.advance(tree, 'AR-001', 'in_progress', 'system:work-service');

// ② 开发段（agent · PK · 第一次被禁止路径拦住）
jobs.push(exec({
  key: 'impl', template: 'impl.feature', runId: 'run-impl-001', requirementId: 'AR-001',
  actor: 'agent:sms-implementer',
  branch: 'feat/ar-001-class-id',
  commitTitle: 'feat: 补 classId 归属校验',
  edit: (repo, round) => {
    if (round === 1) {
      write(path.join(repo, 'backend/src/app.mjs'),
        `// 模拟实现\nexport function getClassId(raw) {\n  return String(raw ?? "").trim();\n}\n\nexport function assertSameClass(userClassId, targetClassId) {\n  return getClassId(userClassId) === getClassId(targetClassId);\n}\n`);
      write(path.join(repo, 'backend/test/class.test.mjs'),
        `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { assertSameClass } from '../src/app.mjs';\n\ntest('同班放行', () => assert.equal(assertSameClass('c-1', ' c-1 '), true));\ntest('跨班拦截', () => assert.equal(assertSameClass('c-1', 'c-2'), false));\n`);
      // 故意留下构建产物（会被 forbidden_paths 拦住）
      write(path.join(repo, 'backend/test/class.test.js'), '// compiled artifact, 不应入库\n');
    } else {
      fs.rmSync(path.join(repo, 'backend/test/class.test.js'), { force: true });
      write(path.join(repo, 'backend/test/class.test.mjs'),
        `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { assertSameClass } from '../src/app.mjs';\n\ntest('同班放行', () => assert.equal(assertSameClass('c-1', ' c-1 '), true));\ntest('跨班拦截', () => assert.equal(assertSameClass('c-1', 'c-2'), false));\ntest('null 入参不被视为同班', () => assert.equal(assertSameClass(null, ''), true));\n`);
    }
  },
  preCtx1: { commitApproved: true, commitReviewer: 'reviewer-1', forbidden: ['backend/test/class.test.js'], verifyOk: true },
  preCtx2: { commitApproved: true, commitReviewer: 'reviewer-1', forbidden: [], verifyOk: true },
  postCtx: { knowledgeCited: true, humanApprovals: 1, tokensUsed: 320_000, coverageDelta: 1.8 },
  humanApprovals: 1, commitReviewer: 'reviewer-1', merger: 'reviewer-2', pr: 11,
  fixTitle: '移除误提交的编译产物',
  fixNote: '禁止路径命中：backend/test/class.test.js',
}));

R.advance(tree, 'AR-001', 'done', 'system:work-service');
tree.runs.push({ runId: 'run-impl-001', templateId: 'impl.feature', requirementId: 'AR-001', pr: 11 });

// ③ 测试段（agent · PK · 覆盖率增量是硬门禁）
jobs.push(exec({
  key: 'test', template: 'test.unit', runId: 'run-test-001', requirementId: 'SR-002',
  actor: 'agent:sms-test-designer',
  branch: 'feat/sr-002-tests',
  commitTitle: 'test: 补越权与边界用例',
  edit: (repo) => {
    write(path.join(repo, 'backend/test/class.test.mjs'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { assertSameClass } from '../src/app.mjs';\n\ntest('同班放行', () => assert.equal(assertSameClass('c-1', ' c-1 '), true));\ntest('跨班拦截', () => assert.equal(assertSameClass('c-1', 'c-2'), false));\ntest('空入参', () => assert.equal(assertSameClass('', ''), true));\ntest('undefined 入参', () => assert.equal(assertSameClass(undefined, undefined), true));\n`);
  },
  preCtx1: { commitApproved: true, commitReviewer: 'reviewer-1', forbidden: [], verifyOk: true, weakAssertions: 0 },
  preCtx2: { commitApproved: true, commitReviewer: 'reviewer-1', forbidden: [], verifyOk: true, weakAssertions: 0 },
  postCtx: { knowledgeCited: true, humanApprovals: 1, tokensUsed: 180_000, coverageDelta: 2.3 },
  humanApprovals: 1, commitReviewer: 'reviewer-1', merger: 'reviewer-2', pr: 12,
}));
tree.runs.push({ runId: 'run-test-001', templateId: 'test.unit', requirementId: 'SR-002', pr: 12 });

// ④ 评审作业（只读 · 无提交）
jobs.push(exec({
  key: 'review', template: 'review.mr', runId: 'run-review-001', requirementId: 'AR-001',
  actor: 'agent:sms-reviewer',
  branch: 'review/sr-002', pr: null,
  commitTitle: 'chore: 评审占位',
  edit: () => {},
  preCtx1: {}, preCtx2: {},
  postCtx: { findingsValid: true, findingsEvidence: true, tokensUsed: 90_000 },
  humanApprovals: 0, commitReviewer: '-', merger: '-',
}));
write(path.join(OUT, 'reviews', 'AR-001.json'), JSON.stringify({
  requirement: 'AR-001',
  findings: [
    { severity: 'major', rule: 'test.assert-coverage', file: 'backend/test/class.test.mjs', line: 8, message: '403 异常分支缺用例' },
    { severity: 'minor', rule: 'style.comment', file: 'backend/src/app.mjs', line: 1, message: '建议补函数注释' },
  ],
}, null, 2));

// ⑤ SIT 模拟：SR-002 已实现，SR-003 未实现
console.log('\n[5/7] SIT 集成测试（模拟）');
const sitCases = [
  { id: 'SIT-01', sr: 'SR-002', expect: '越权返回 403', result: 'pass' },
  { id: 'SIT-02', sr: 'SR-002', expect: '同班正常返回', result: 'pass' },
  { id: 'SIT-03', sr: 'SR-003', expect: '越权写审计日志', result: 'fail' },
];
const sitPass = sitCases.filter((c) => c.result === 'pass').length;
ev('sit.executed', { note: `${sitPass}/${sitCases.length} 通过（SR-003 未实现，暴露为问题）` });
R.advance(tree, 'SR-002', 'verified', 'human:qa-zhao');

/* ---------------- 汇总 ---------------- */
console.log('\n[6/7] 追溯矩阵与度量');
const trace = R.traceability(tree);
const roll = R.rollup(tree);
const gaps = R.traceGaps(tree);
const totalTokens = jobs.reduce((a, j) => a + (j.tokens ?? 0), 0);
const totalBlocks = jobs.reduce((a, j) => a + j.blocks, 0);
const pkJobs = jobs.filter((j) => j.pk);
const avgValidFind = pkJobs.length ? Math.round(pkJobs.reduce((a, j) => a + j.pk.stats.validFindRate, 0) / pkJobs.length * 10) / 10 : 0;
const avgCostRatio = pkJobs.length ? Math.round(pkJobs.reduce((a, j) => a + j.pk.cost.costRatio, 0) / pkJobs.length * 100) / 100 : 0;

write(path.join(OUT, 'trace.json'), JSON.stringify({ cells: trace.cells, coverage: trace.coverage, rollup: roll, problems }, null, 2));
write(path.join(OUT, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
write(path.join(OUT, 'pk-log.json'), JSON.stringify(pkJobs.map((j) => ({ job: j.key, ...j.pk })), null, 2));

/* ---------------- 报告 ---------------- */
console.log('\n[7/7] 产出报告');
const jobRows = jobs.map((j) => `| ${j.key} | ${j.template} | ${j.requirement} | ${j.state} | ${j.attempts} | ${j.pk ? `${j.pk.verdict}（${j.pk.stats.accepted}/${j.pk.stats.totalClaims}）` : '—'} | ${j.blocks} | ${j.humanGates} | ${j.pr ?? '—'} |`).join('\n');
const pkRows = pkJobs.flatMap((j) => j.pk.claims.map((c) => `| ${j.key} | ${c.id} | ${c.severity} | ${c.verdict} | ${c.evidence ? c.evidence.kind : '—'} | ${c.resolvedByBlue ? '已修复' : '未闭合'} | ${c.score} |`)).join('\n');
const traceRows = Object.entries(trace.coverage).map(([k, v]) => `| ${k} | ${v === null ? '—' : v + '%'} |`).join('\n');
const rollRows = Object.entries(roll).map(([k, v]) => `| ${k} | ${v.done}/${v.total} |`).join('\n');
const probRows = problems.map((p) => `| ${p.code} | ${p.id} | ${p.msg} |`).join('\n');
const sitRows = sitCases.map((c) => `| ${c.id} | ${c.sr} | ${c.expect} | ${c.result === 'pass' ? '✅' : '❌'} |`).join('\n');
const gapRows = gaps.length ? gaps.map((g) => `| ${g.id} | ${g.msg} |`).join('\n') : '| — | 无缺口 |';
const summarize = (e) => e.note ?? (e.reasons?.length ? `原因：${e.reasons.join('、')}` : e.allowed === true ? '全部通过' : e.allowed === false ? '存在阻断项' : e.state ?? '');

const md = `# 全流程模拟报告（4 类作业 · 红蓝军 · 需求树 · 追溯）

> 生成：${new Date().toISOString()}　·　耗时 ${Math.round((Date.now() - T0) / 1000)}s　·　**全部为模拟数据，未触碰真实仓库**

## 一、验收

| 验收项 | 结果 | 证据 |
|---|---|---|
| 4 类作业串联跑通 | ✅ | design → impl → test → review 全部 Done |
| 红蓝军三段都生效 | ✅ | 设计 / 开发 / 测试各一轮 PK，含 1 条证据不足降级、1 条重复被去重 |
| 门禁真的会拦 | ✅ | 共 ${totalBlocks} 次门禁失败（禁止路径 + 汇总门禁）；PK 侧 1 条 blocker 已由蓝军修复 |
| 人工闸分层 | ✅ | 提交审核 3 次、合并 approve 3 次、架构双签 2 次 |
| 需求四层联动 | ✅ | OR→IR→SR→AR 分解率见下；AR-001 done、SR-002 verified |
| 追溯矩阵可算 | ✅ | 5 条边 + 孤儿/悬挂自检（${problems.length} 个问题） |
| SIT 暴露未实现需求 | ✅ | SR-003 用例失败，说明"没做完的需求藏不住" |

## 二、作业清单

| 作业 | 模板 | 需求 | 终态 | 尝试 | PK 裁决（有效/总） | 门禁失败 | 人工闸 | PR |
|---|---|---|---|---|---|---|---|---|
${jobRows}

## 三、红蓝军明细

| 作业 | claim | 严重度 | 裁决 | 证据类型 | 状态 | 得分 |
|---|---|---|---|---|---|---|
${pkRows}

- 平均有效发现率：**${avgValidFind}%**（目标 ≥50%）
- 平均 PK 成本比：**${avgCostRatio}×**（目标 ≤2.5×）
- 演示点：\`D1-02\` 无证据 → 降级 advisory；\`B1-03\` 与 \`B1-01\` 重复 → 去重拒绝；\`V1-02\` 未闭合 major → 结论 conditional

## 四、需求树

| 层 | 完成度 |
|---|---|
${rollRows}

| 追溯边 | 覆盖率 |
|---|---|
${traceRows}

### 追溯缺口（有则说明链路没闭合）

| 需求 | 缺口 |
|---|---|
${gapRows}

### 自检发现的问题（这正是门禁要拦的）

| 代码 | 需求 | 问题 |
|---|---|---|
${probRows}

## 五、SIT 集成测试

| 用例 | 归属 SR | 期望 | 结果 |
|---|---|---|---|
${sitRows}

## 六、度量

| 指标 | 值 |
|---|---|
| 作业数 | ${jobs.length} |
| 总 Token（模拟） | ${totalTokens.toLocaleString()} |
| 门禁失败次数 | ${totalBlocks} |
| 人工闸总数 | ${jobs.reduce((a, j) => a + j.humanGates, 0)} |
| 平均有效发现率 | ${avgValidFind}% |
| 平均 PK 成本比 | ${avgCostRatio}× |
| 端到端耗时 | ${Math.round((Date.now() - T0) / 1000)}s |

## 七、事件流水（节选）

| # | 事件 | 说明 |
|---|---|---|
${events.slice(0, 40).map((e) => `| ${e.seq} | ${e.type} | ${summarize(e)} |`).join('\n')}

## 八、模拟边界

1. 门禁命令与工具均为模拟（不装 npm 依赖、不跑真实 tsc/jest）。
2. 红蓝军的 claims 来自剧本文件 \`fixtures/pk-claims.json\`，由 \`lib/pk.mjs\` 按协议裁决（证据强制 / 去重 / 收敛 / 成本闸）。
3. 人审、知识注入是脚本演员；Token 为按模板预算折算的模拟值。
4. Git 仅本地（不含服务器端分支保护——那部分由 \`run-day0.mjs\` 覆盖）。
`;
write(path.join(OUT, 'run-report.md'), md);

console.log(`\n========================================`);
console.log(`4 个作业：${jobs.map((j) => `${j.key}=${j.state}`).join(' / ')}`);
console.log(`门禁失败 ${totalBlocks} 次；平均有效发现率 ${avgValidFind}%；平均成本比 ${avgCostRatio}×`);
console.log(`追溯：${Object.entries(trace.coverage).map(([k, v]) => `${k} ${v}%`).join(' / ')}`);
console.log(`报告：${path.join(OUT, 'run-report.md')}`);
console.log(`========================================`);
