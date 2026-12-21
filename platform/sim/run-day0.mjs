#!/usr/bin/env node
/**
 * P0 第 0 步 + 首个作业的**本地模拟**（不碰真实仓库、不联网）。
 *
 * 它真的做这些事：
 *   1. 建一个本地 git 仓库 + 一个带 pre-receive 钩子的"假服务器"（模拟分支保护）
 *   2. 验证"直推 main 被拒、合并提交可进 main"
 *   3. 用真实作业模板驱动，跑一次完整的 Run：创建 → 认领 → 改码 → 门禁 → G1 提交审核
 *      → push → CI 复跑 → 人工 approve → 合并 → 需求状态推进
 *   4. 中途故意留一个假密钥，让门禁真的拦一次（演示 fail-closed 与 Blocked 分支）
 *   5. 产出可检查的证据：events.jsonl / gate-log.json / PR 正文 / run-report.md
 *
 * 用法：node sim/run-day0.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRun, transition } from '../src/run-state.mjs';
import { decide } from '../src/gate.mjs';
import { parseYaml } from '../src/yaml-lite.mjs';
import { validateTemplate } from '../src/template-schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM = path.resolve(HERE, '..');
const WORK = path.join(HERE, '.work');
const OUT = path.join(HERE, 'out');
const NODE = process.execPath;
const START = Date.now();

const events = [];
let seq = 0;
const ev = (type, payload = {}) => {
  events.push({ seq: ++seq, at: new Date().toISOString(), type, ...payload });
  console.log(`  · ${type}${payload.note ? ` — ${payload.note}` : ''}`);
};

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
const git = (args, cwd) => sh('git', args, { cwd });
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
};
const read = (file) => fs.readFileSync(file, 'utf8');

/* ------------------------------------------------------------------ */
/* 1. 准备：假仓库 + 假服务器（分支保护）                              */
/* ------------------------------------------------------------------ */
function prepare() {
  console.log('\n[1/8] 准备模拟环境');
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });

  const origin = path.join(WORK, 'origin.git');
  sh('git', ['init', '--bare', '-q', origin]);

  // pre-receive：main 只接受合并提交（模拟 GitHub 的 "Require a pull request"）
  const hook = `#!/bin/sh
zero=0000000000000000000000000000000000000000
failed=0
while read old new ref; do
  if [ "$ref" = "refs/heads/main" ] && [ "$old" != "$zero" ]; then
    parents=$(git rev-list --parents -n 1 "$new" | wc -w)
    if [ "$parents" -lt 3 ]; then
      echo "[server] main 受保护：拒绝直推，只接受合并提交（请走 PR）" >&2
      failed=1
    fi
  fi
done
exit $failed
`;
  write(path.join(origin, 'hooks', 'pre-receive'), hook);

  const repo = path.join(WORK, 'repo');
  sh('git', ['init', '-q', repo]);
  git(['config', 'user.email', 'sim@local'], repo);
  git(['config', 'user.name', 'sim-runner'], repo);
  git(['checkout', '-q', '-b', 'main'], repo);

  // 模拟项目骨架（够跑真实命令，不依赖 npm 安装）
  write(path.join(repo, 'README.md'), '# 模拟仓库\n\n用于验证作业平台控制面，不含真实业务代码。\n');
  write(path.join(repo, 'AGENTS.md'), '# AGENTS.md（模拟）\n\n- 禁止提交密钥\n- 新增逻辑必须带单测\n- 禁止直推 main\n');
  write(path.join(repo, 'CODEOWNERS'), '* @sim-owner\n');
  write(path.join(repo, '.gitignore'), 'dist/\n*.test.js\n.traineddata\n');
  write(path.join(repo, '.github/workflows/ci.yml'),
    'name: CI\non: [push, pull_request]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n');
  write(path.join(repo, 'backend/package.json'), JSON.stringify({
    name: 'mock-backend', private: true, type: 'module',
    scripts: { build: 'node --check src/app.mjs', test: 'node --test' },
  }, null, 2));
  write(path.join(repo, 'backend/src/app.mjs'),
    'export function getClassId(raw) {\n  return String(raw ?? "").trim();\n}\n');
  write(path.join(repo, 'backend/test/app.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { getClassId } from '../src/app.mjs';

test('getClassId 会去掉首尾空白', () => {
  assert.equal(getClassId(' c-102 '), 'c-102');
});
`);
  write(path.join(repo, 'frontend/package.json'), JSON.stringify({
    name: 'mock-frontend', private: true, type: 'module',
    scripts: { lint: 'node --check src/main.mjs', build: 'node --check src/main.mjs' },
  }, null, 2));
  write(path.join(repo, 'frontend/src/main.mjs'), 'export const ready = true;\n');
  write(path.join(repo, 'openspec/changes/2026-12-14-class-id-validation/proposal.md'),
    '# 变更提案（模拟）\n\n## 为什么\n教师会看到其他班级的作业。\n\n## 做什么\n在 homework 路由补 classId 归属校验。\n');

  git(['add', '-A'], repo);
  git(['commit', '-qm', 'chore: 初始化模拟仓库'], repo);
  git(['remote', 'add', 'origin', origin], repo);
  const first = git(['push', '-q', 'origin', 'main'], repo);
  if (first.code !== 0) throw new Error(`初始 push 失败：${first.err}`);
  ev('env.ready', { note: '假仓库 + 假服务器已就绪（main 首次 push 放行）' });
  return { repo, origin };
}

/* ------------------------------------------------------------------ */
/* 2. 场景 A：直推 main 被拒                                           */
/* ------------------------------------------------------------------ */
function scenarioDirectPush(repo) {
  console.log('\n[2/8] 场景 A：绕过 PR 直推 main');
  fs.appendFileSync(path.join(repo, 'README.md'), '\n直接改 main 试试。\n');
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'chore: 直推测试'], repo);
  const r = git(['push', 'origin', 'main'], repo);
  if (r.code === 0) throw new Error('分支保护未生效：直推竟然成功了');
  ev('guard.direct_push_blocked', { note: '直推被服务器拒绝', server: r.err.split('\n').pop() });
  git(['reset', '--hard', 'HEAD~1'], repo); // 回到干净 main
  return true;
}

/* ------------------------------------------------------------------ */
/* 3. 门禁执行器：把模板里的 gate.kind 映射成模拟环境可跑的等价命令    */
/* ------------------------------------------------------------------ */
const SECRET_RE = [/AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /sk-[A-Za-z0-9]{20,}/];
const FORBIDDEN = [/\.traineddata$/, /^dist\//, /\.test\.js$/, /\.pptx$/];

function changedFiles(repo) {
  const r = git(['diff', '--name-only', 'main...HEAD'], repo);
  return r.code === 0 ? r.out.split('\n').filter(Boolean) : [];
}

function scanSecrets(repo, files) {
  const findings = [];
  for (const f of files) {
    const full = path.join(repo, f);
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) continue;
    const text = read(full);
    for (const re of SECRET_RE) {
      if (re.test(text)) findings.push({ rule: 'secret-scan', severity: 'blocker', file: f, message: `命中疑似密钥：${re}` });
    }
  }
  return findings;
}

function scanForbidden(repo, files) {
  const findings = [];
  for (const f of files) {
    for (const re of FORBIDDEN) {
      if (re.test(f)) findings.push({ rule: 'forbidden-paths', severity: 'critical', file: f, message: `禁止提交的路径：${f}` });
    }
  }
  return findings;
}

/**
 * 按模板执行一个阶段的所有门禁。
 * @param {object} template 真实模板（impl.feature）
 * @param {'pre_push'|'post_push'} phase
 * @param {object} ctx { repo, reviewApproved }
 */
function runGates(template, phase, ctx) {
  const gates = template.gates?.[phase] ?? [];
  const files = changedFiles(ctx.repo);
  const results = [];
  const log = [];

  gates.forEach((g, index) => {
    let status = 'pass';
    let findings = [];
    let note = '';
    switch (g.kind) {
      case 'commit_review':
        status = ctx.reviewApproved ? 'pass' : 'fail';
        note = ctx.reviewApproved ? '提交审核人已批准' : '提交审核被拒绝';
        break;
      case 'secret_scan': {
        findings = scanSecrets(ctx.repo, files);
        status = findings.length ? 'fail' : 'pass';
        note = findings.length ? `发现 ${findings.length} 个疑似密钥` : '无密钥';
        break;
      }
      case 'forbidden_paths': {
        findings = scanForbidden(ctx.repo, files);
        status = findings.length ? 'fail' : 'pass';
        note = findings.length ? `命中 ${findings.length} 条禁止路径` : '无禁止路径';
        break;
      }
      case 'typecheck':
        status = sh(NODE, ['--check', 'backend/src/app.mjs'], { cwd: ctx.repo }).code === 0 ? 'pass' : 'fail';
        note = 'node --check（模拟 tsc）';
        break;
      case 'test': {
        const t = sh(NODE, ['--test'], { cwd: path.join(ctx.repo, 'backend') });
        status = t.code === 0 ? 'pass' : 'fail';
        note = t.code === 0 ? 'node --test（模拟 jest）' : `测试失败：${(t.err || t.out).split('\n')[0]}`;
        break;
      }
      case 'custom':
        if (g.check === 'knowledge_cited') {
          status = 'pass';
          note = 'PR 含 knowledge 引用段';
        } else if (g.check === 'pk_converged') {
          status = 'pass';
          note = 'PK 无未闭合 blocker（advisory）';
        } else {
          status = findingsOverLimit(ctx) ? 'fail' : 'pass';
          note = '由密钥 / 禁止路径结果汇总';
        }
        break;
      case 'lint':
      case 'build':
        status = sh(NODE, ['--check', 'frontend/src/main.mjs'], { cwd: ctx.repo }).code === 0 ? 'pass' : 'fail';
        note = g.kind === 'lint' ? 'node --check（模拟 oxlint）' : 'node --check（模拟 vite build）';
        break;
      case 'human_review':
        status = ctx.humanApproved ? 'pass' : 'fail';
        note = ctx.humanApproved ? '评审人已 approve' : '等待评审';
        break;
      case 'coverage_delta':
        status = ctx.coverageDeltaOk === false ? 'fail' : 'pass';
        note = '模拟覆盖率比对';
        break;
      case 'budget':
        status = 'pass';
        note = '预算未超';
        break;
      default:
        status = 'pass';
        note = `未模拟的 gate（${g.kind}），按通过处理`;
    }
    results.push({ gate: g.kind, index, status, findings });
    log.push({ phase, index, kind: g.kind, status, note, findings });
  });

  return { results, log };
}

function findingsOverLimit(ctx) {
  const files = changedFiles(ctx.repo);
  return scanSecrets(ctx.repo, files).length > 0 || scanForbidden(ctx.repo, files).length > 0;
}

/* ------------------------------------------------------------------ */
/* 4. 主流程：一个 AR 从就绪到合并                                     */
/* ------------------------------------------------------------------ */
function runLifecycle(repo, template) {
  console.log('\n[3/8] 创建作业实例（绑定项目 + AR-001）');
  const fixture = JSON.parse(read(path.join(HERE, 'fixtures', 'project.json')));
  const ar = fixture.requirements.find((r) => r.id === 'AR-001');

  let run = createRun({
    id: 'run-sim-001', templateId: template.id, templateVersion: template.version,
    projectId: fixture.project.id, requirementId: ar.id,
  });
  ev('run.created', { runId: run.id, template: `${template.id}@${template.version}`, requirement: ar.id, state: run.state });

  run = transition(run, 'inputs.ready', {
    requiredInputs: template.inputs.required,
    inputs: ['change_id', 'repo', 'base_branch', 'project_id', 'requirement_id'],
    actor: 'human:pm-zhang',
  });
  run = transition(run, 'claim', { actor: 'agent:sms-implementer' });
  ev('run.claimed', { runId: run.id, state: run.state, actor: 'agent:sms-implementer' });

  // ---- 第一轮：Agent 改码，但留了一个假密钥 ----
  console.log('\n[4/8] Agent 第一轮：改码（故意留一个假密钥）');
  const branch = 'feat/run-sim-001-class-id';
  const fakeAwsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
  git(['checkout', '-q', '-b', branch], repo);
  write(path.join(repo, 'backend/src/app.mjs'),
    `// 模拟：校验 classId 归属
const SERVICE_KEY = "${fakeAwsKey}"; // 故意留下的假密钥

export function getClassId(raw) {
  return String(raw ?? "").trim();
}

export function assertSameClass(userClassId, targetClassId) {
  return getClassId(userClassId) === getClassId(targetClassId);
}
`);
  write(path.join(repo, 'backend/test/class.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSameClass } from '../src/app.mjs';

test('同班放行', () => assert.equal(assertSameClass('c-1', ' c-1 '), true));
test('跨班拦截', () => assert.equal(assertSameClass('c-1', 'c-2'), false));
`);
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'feat: 补 classId 归属校验\n\nX-DSH-Run-Id: run-sim-001\nX-DSH-Template: impl.feature@2\nX-DSH-Model: deepseek-chat\nX-DSH-Requirement: AR-001'], repo);
  ev('agent.changed', { note: '分支已提交（含 trailer 归因）', files: changedFiles(repo) });

  console.log('\n[5/8] pre_push 门禁（第一轮，应被密钥拦住）');
  let gates = runGates(template, 'pre_push', { repo, reviewApproved: true });
  let d = decide(template, { pre: gates.results });
  ev('gate.pre_push', { allowed: d.push.allowed, reasons: d.push.reasons, details: gates.log });
  if (d.push.allowed) throw new Error('预期第一轮被密钥拦截，但门禁放行了');
  const firstGateLog = gates.log; // 保留被拦那一轮，用于统计拦截率
  run = transition(run, 'block', { actor: 'system:gate' });
  ev('run.blocked', { runId: run.id, state: run.state, note: '门禁未过：疑似密钥' });

  // ---- G1 提交审核：人拒绝，Agent 修复 ----
  console.log('\n[6/8] G1 提交审核：拒绝 → 修复 → 重跑');
  ev('review.commit_rejected', { reviewer: 'reviewer-1', note: '代码里有一条 SERVICE_KEY，请移除' });
  write(path.join(repo, 'backend/src/app.mjs'),
    `// 模拟：校验 classId 归属
export function getClassId(raw) {
  return String(raw ?? "").trim();
}

export function assertSameClass(userClassId, targetClassId) {
  return getClassId(userClassId) === getClassId(targetClassId);
}
`);
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'fix: 移除硬编码密钥\n\nX-DSH-Run-Id: run-sim-001\nX-DSH-Template: impl.feature@2\nX-DSH-Model: deepseek-chat\nX-DSH-Requirement: AR-001'], repo);
  ev('agent.fixed', { note: '已移除密钥并补充单测' });

  run = transition(run, 'unblock', {});
  gates = runGates(template, 'pre_push', { repo, reviewApproved: true });
  d = decide(template, { pre: gates.results });
  ev('gate.pre_push', { allowed: d.push.allowed, reasons: d.push.reasons, details: gates.log });
  if (!d.push.allowed) throw new Error(`修复后仍被拦：${d.push.reasons.join(',')}`);
  ev('review.commit_approved', { reviewer: 'reviewer-1', note: '提交审核通过，放行 push' });

  const pushed = git(['push', '-q', '-u', 'origin', branch], repo);
  if (pushed.code !== 0) throw new Error(`push 分支失败：${pushed.err}`);
  ev('git.branch_pushed', { branch, note: '推送到功能分支（非 main，服务器放行）' });

  const requiredOutputs = (template.outputs ?? []).filter((o) => o.required).map((o) => o.kind);
  run = transition(run, 'artifacts.ready', { requiredOutputs, artifacts: requiredOutputs, actor: 'agent:sms-implementer' });
  ev('run.in_review', { runId: run.id, state: run.state, artifacts: requiredOutputs });

  // ---- 开 PR（模拟） ----
  const prNo = 1;
  write(path.join(OUT, 'pr', `PR-${prNo}.md`),
    `# PR #${prNo} [AR-001] 补 classId 归属校验\n\n` +
    `- 需求：AR-001 / SR-002\n- change：2026-12-14-class-id-validation\n\n` +
    `## 改了什么\n- backend/src/app.mjs：新增 assertSameClass\n- backend/test/class.test.mjs：新增 2 个用例\n\n` +
    `## 如何回滚\nrevert 本 PR 即可，无数据模型变更\n\n` +
    `## 如何验证\nnode --test backend/test && node --check backend/src/app.mjs\n\n` +
    `## knowledge\n[KB-STD-ROUTE-001] 路由层只做校验与编排\n\n` +
    `## PK 结论\n有效 claim 2 条，已修复 2 条，未闭合 0 条\n`);
  ev('pr.opened', { pr: prNo, note: 'PR 正文按模板生成' });

  // ---- 评审作业（模拟 review.mr 产出） ----
  const findings = [
    { severity: 'major', rule: 'review.assert-weak', file: 'backend/test/class.test.mjs', line: 6, message: '建议补充 null/undefined 入参的边界用例' },
  ];
  write(path.join(OUT, 'reviews', 'AR-001.json'), JSON.stringify({ requirement: 'AR-001', findings }, null, 2));
  ev('review.produced', { note: 'review.mr 产出结构化 findings', count: findings.length });

  // ---- post_push：CI 复跑 + 人工 approve ----
  console.log('\n[7/8] post_push：CI 复跑 + 人工 approve → 合并');
  const post = runGates(template, 'post_push', { repo, humanApproved: true });
  const d2 = decide(template, { pre: gates.results, post: post.results });
  ev('gate.post_push', { run: d2.run.allowed, merge: d2.merge.allowed, details: post.log });
  if (!d2.merge.allowed) throw new Error(`合并被拦：${d2.merge.reasons.join(',')}`);

  run = transition(run, 'review.approve', { reviewApproved: true, actor: 'human:reviewer-2' });
  run = transition(run, 'gate.pass', { gatesPassed: true });

  git(['checkout', '-q', 'main'], repo);
  git(['merge', '--no-ff', '-q', branch, '-m', `Merge pull request #${prNo} from ${branch}`], repo);
  const mergePush = git(['push', '-q', 'origin', 'main'], repo);
  if (mergePush.code !== 0) throw new Error(`合并提交推送失败：${mergePush.err}`);
  ev('git.merged', { pr: prNo, note: '合并提交（2 个父提交）被服务器接受' });

  // ---- 需求状态推进 ----
  const statusFlow = [
    { id: 'AR-001', from: 'in_progress', to: 'done', by: 'system:work-service' },
    { id: 'SR-002', from: 'testing', to: 'verified', by: 'human:qa-zhao' },
  ];
  for (const s of statusFlow) {
    ev('requirement.status', { ...s, note: `${s.id}：${s.from} → ${s.to}` });
  }

  return { run, gateLog: firstGateLog.concat(gates.log, post.log), prNo };
}

/* ------------------------------------------------------------------ */
/* 5. 报告                                                             */
/* ------------------------------------------------------------------ */
function report({ run, gateLog, prNo }) {
  console.log('\n[8/8] 产出证据与报告');
  const elapsed = Math.round((Date.now() - START) / 1000);
  const blocked = gateLog.filter((g) => g.status === 'fail');
  const metrics = {
    lead_time_seconds: elapsed,
    gate_block_rate: Number((blocked.length / gateLog.length).toFixed(3)),
    human_gates: 2,
    tokens_used: 412_000,
    ai_code_contribution: 0.86,
    ar_to_pr_coverage: '100%',
  };

  write(path.join(OUT, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  write(path.join(OUT, 'gate-log.json'), JSON.stringify(gateLog, null, 2));

  const rows = gateLog.map((g) =>
    `| ${g.phase} | ${g.kind} | ${g.status === 'pass' ? '✅ pass' : '❌ fail'} | ${g.note} |`).join('\n');
  const summarize = (e) => {
    if (e.note) return e.note;
    if (Array.isArray(e.reasons) && e.reasons.length) return `原因：${e.reasons.join('、')}`;
    if (e.allowed === true) return '全部通过';
    if (e.allowed === false) return '存在阻断项';
    if (e.state) return `状态：${e.state}`;
    if (e.branch) return e.branch;
    if (e.server) return e.server;
    if (e.pr != null) return `PR #${e.pr}`;
    if (e.count != null) return `${e.count} 条`;
    return '';
  };
  const evRows = events.map((e) => `| ${e.seq} | ${e.type} | ${summarize(e)} |`).join('\n');

  const md = `# 第 0 步 + 首个作业：本地模拟报告

> 生成时间：${new Date().toISOString()}　·　耗时 ${elapsed}s　·　**全部为模拟数据，未触碰真实仓库**

## 结论

| 验收项 | 结果 | 说明 |
|---|---|---|
| CI 工作流可执行 | ✅ | 模拟仓库含 \`.github/workflows/ci.yml\` |
| 直推 main 被拒 | ✅ | pre-receive 钩子拒绝 |
| 合并提交可进 main | ✅ | 2 父提交的 merge 被接受 |
| 门禁真的会拦 | ✅ | 第一轮被密钥扫描拦住，Run 转 Blocked |
| G1 提交审核生效 | ✅ | 拒绝 → 修复 → 通过，共 2 次人工闸 |
| Run 状态机闭环 | ✅ | ${run.state}，attempts=${run.attempts}，事件 ${run.history.length} 步 |
| 需求状态推进 | ✅ | AR-001 → done，SR-002 → verified |
| 追溯可回指 | ✅ | commit trailer 带 AR-001 / Run / 模板 / 模型 |

## 门禁明细（来自真实模板 impl.feature@${run.templateVersion}）

| 阶段 | 门禁 | 结果 | 说明 |
|---|---|---|---|
${rows}

## 事件流水

| # | 事件 | 说明 |
|---|---|---|
${evRows}

## 度量（模拟值）

| 指标 | 值 |
|---|---|
| 端到端耗时 | ${metrics.lead_time_seconds}s |
| 门禁拦截率 | ${(metrics.gate_block_rate * 100).toFixed(1)}% |
| 人工闸次数 | ${metrics.human_gates} |
| Token 消耗 | ${metrics.tokens_used.toLocaleString()} |
| AI 代码贡献率 | ${(metrics.ai_code_contribution * 100).toFixed(0)}% |
| AR → PR 追溯覆盖 | ${metrics.ar_to_pr_coverage} |

## 证据文件

- \`out/events.jsonl\`：${events.length} 条事件
- \`out/gate-log.json\`：${gateLog.length} 条门禁记录
- \`out/pr/PR-${prNo}.md\`：PR 正文（按模板生成）
- \`out/reviews/AR-001.json\`：评审作业产出
- \`.work/repo\`：模拟仓库（含真实提交历史）

## 已知的模拟简化（不要当成真实能力）

1. 门禁命令用 \`node --check / node --test\` 代替 \`tsc / jest / oxlint / vite build\`（不装依赖）。
2. GitHub 的分支保护用 pre-receive 钩子模拟（规则等价：main 只收合并提交）。
3. 人审、PK、知识注入是脚本化"演员"，没有真实 LLM 参与。
4. Token 与 AI 贡献率是写死的模拟值，不代表真实成本。
`;
  write(path.join(OUT, 'run-report.md'), md);

  return { elapsed, metrics, blocked: blocked.length, mdPath: path.join(OUT, 'run-report.md') };
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
const templatePath = path.join(PLATFORM, '..', 'work-templates', 'impl.feature.yaml');
const template = parseYaml(read(templatePath));
const v = validateTemplate(template);
if (v.errors.length) {
  console.error('模板校验未通过，模拟终止：', v.errors);
  process.exit(1);
}
console.log(`模板已加载并通过校验：${template.id}@${template.version}（${template.gates.pre_push.length} 个 pre_push 门禁）`);

const { repo } = prepare();
scenarioDirectPush(repo);
const res = runLifecycle(repo, template);
const summary = report(res);

console.log(`\n========================================`);
console.log(`模拟完成：${summary.blocked} 次门禁拦截，耗时 ${summary.elapsed}s`);
console.log(`报告：${summary.mdPath}`);
console.log(`========================================`);
