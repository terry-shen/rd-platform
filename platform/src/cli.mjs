#!/usr/bin/env node
/**
 * 控制面内核 CLI（零依赖）：
 *   node src/cli.mjs validate [dir]   校验作业模板
 *   node src/cli.mjs states           打印 Run 状态机
 *   node src/cli.mjs demo             跑一遍门禁决策的示例
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml, YamlLiteError } from './yaml-lite.mjs';
import { validateTemplates } from './template-schema.mjs';
import { transition, createRun, transitionsFrom, STATES } from './run-state.mjs';
import { decide } from './gate.mjs';

const [, , cmd, arg] = process.argv;

function loadTemplates(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml')).sort();
  return files.map((f) => {
    const full = path.join(dir, f);
    const raw = fs.readFileSync(full, 'utf8');
    try {
      return { fileName: f, template: parseYaml(raw) };
    } catch (e) {
      if (e instanceof YamlLiteError) {
        return { fileName: f, template: null, parseError: e.message };
      }
      throw e;
    }
  });
}

function cmdValidate(dir = '../work-templates') {
  const entries = loadTemplates(dir);
  if (entries.length === 0) {
    console.error(`目录内没有 .yaml 模板：${path.resolve(dir)}`);
    process.exit(2);
  }
  const parsed = [];
  for (const e of entries) {
    if (e.parseError) {
      console.error(`✗ ${e.fileName} 解析失败：${e.parseError}`);
      process.exitCode = 1;
      continue;
    }
    parsed.push(e);
  }
  const results = validateTemplates(parsed);
  let errors = 0;
  let warnings = 0;
  for (const r of results) {
    const tag = r.errors.length ? '✗' : '✓';
    console.log(`${tag} ${r.fileName}  (${r.id ?? '?'}@${r.version ?? '?'})`);
    for (const e of r.errors) {
      errors++;
      console.log(`    [${e.code}] ${e.msg}`);
    }
    for (const w of r.warnings) {
      warnings++;
      console.log(`    (${w.code}) ${w.msg}`);
    }
  }
  console.log(`\n共 ${results.length} 个模板，错误 ${errors}，警告 ${warnings}`);
  if (errors > 0) process.exitCode = 1;
}

function cmdStates() {
  console.log(`状态：${STATES.join(' → ')}\n`);
  for (const s of STATES) {
    const list = transitionsFrom(s);
    if (!list.length) {
      console.log(`${s}: 终态`);
      continue;
    }
    for (const t of list) console.log(`${s.padEnd(10)} --${t.event.padEnd(16)}--> ${t.to.padEnd(10)} ${t.desc}`);
  }
}

function cmdDemo() {
  const template = {
    id: 'impl.feature', version: 2,
    gates: {
      pre_push: [
        { kind: 'commit_review', blocking: true, scope: 'run' },
        { kind: 'test', blocking: true, scope: 'run' },
        { kind: 'gitleaks', blocking: true, scope: 'run', params: { max_severity: 'critical' } },
      ],
      post_push: [
        { kind: 'test', blocking: true, scope: 'merge' },
        { kind: 'human_review', blocking: true, scope: 'merge' },
        { kind: 'coverage_delta', blocking: false, scope: 'merge' },
      ],
    },
  };

  let run = createRun({ id: 'run-2026-1214-001', templateId: 'impl.feature', templateVersion: 2,
    projectId: 'PRJ-SMS-2026-Q4', requirementId: 'AR-014' });
  run = transition(run, 'inputs.ready', { requiredInputs: ['requirement_id', 'repo'], inputs: ['requirement_id', 'repo'] });
  run = transition(run, 'claim', { actor: 'agent:sms-implementer' });
  run = transition(run, 'artifacts.ready', { requiredOutputs: ['change_request'], artifacts: ['change_request'] });

  // 第一轮：密钥扫描发现 blocker（阈值 critical）→ 阻断 push
  const preWithSecret = [
    { gate: 'commit_review', status: 'pass' },
    { gate: 'test', status: 'pass' },
    { gate: 'gitleaks', status: 'pass', findings: [{ severity: 'blocker', rule: 'gitleaks.generic-api-key' }] },
  ];
  let d = decide(template, { pre: preWithSecret });
  console.log('第一轮 pre_push：', JSON.stringify(d.push));
  console.log('  明细：', d.details.pre.reasons);

  // Agent 修复（移除密钥）后重跑
  const preClean = [
    { gate: 'commit_review', status: 'pass' },
    { gate: 'test', status: 'pass' },
    { gate: 'gitleaks', status: 'pass', findings: [] },
  ];
  d = decide(template, { pre: preClean });
  console.log('修复后 pre_push：', JSON.stringify(d.push));

  run = transition(run, 'review.approve', { reviewApproved: true, actor: 'human:reviewer-1' });
  d = decide(template, {
    pre: preClean,                       // 真实系统里 pre 结果要保留，否则会被判 fail-closed
    post: [
      { gate: 'test', status: 'pass' },
      { gate: 'human_review', status: 'pass' },
      { gate: 'coverage_delta', status: 'fail', findings: [{ severity: 'major' }] },
    ],
  });
  console.log('post_push（覆盖率只是告警）：', JSON.stringify({ run: d.run, merge: d.merge }));

  run = transition(run, 'gate.pass', { gatesPassed: true });
  console.log(`\n最终状态：${run.state}；尝试次数：${run.attempts}；历史步数：${run.history.length}`);
}

switch (cmd) {
  case 'validate': cmdValidate(arg); break;
  case 'states': cmdStates(); break;
  case 'demo': cmdDemo(); break;
  default:
    console.log('用法：node src/cli.mjs <validate|states|demo> [模板目录]');
    process.exit(1);
}
