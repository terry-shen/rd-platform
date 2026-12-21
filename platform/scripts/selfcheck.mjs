#!/usr/bin/env node
/**
 * 一键自检：把"证明这套东西是好的"需要的命令全跑一遍，输出统一报告。
 *
 * 覆盖：platform 内核测试 / 模板校验 / 两个模拟器 / server 端到端测试
 *       + 关键产物是否存在。
 *
 * 用法：node platform/scripts/selfcheck.mjs
 * 退出码：全绿 0，任一失败 1。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM = path.resolve(HERE, '..');
const REPO = path.resolve(PLATFORM, '..');
const SERVER = path.join(REPO, 'server');
const NODE = process.execPath;

const steps = [];
const step = (name, cwd, args, pick) => {
  const started = Date.now();
  try {
    const out = execFileSync(NODE, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    steps.push({ name, ok: true, ms: Date.now() - started, detail: pick ? pick(out) : 'OK' });
  } catch (e) {
    const text = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
    steps.push({ name, ok: false, ms: Date.now() - started, detail: pick ? pick(text) : text.trim().split('\n').slice(-3).join(' | ') });
  }
};

const num = (out, re) => (out.match(re) ?? [])[1] ?? '?';
const testLine = (o) => `${num(o, /ℹ pass (\d+)/)} 通过 / ${num(o, /ℹ fail (\d+)/)} 失败`;

step('platform 内核测试', PLATFORM, ['--test'], testLine);
step('server 端到端测试', SERVER, ['--test'], testLine);
step('模板校验', PLATFORM, ['src/cli.mjs', 'validate', '../work-templates'], (o) => (o.match(/共 \d+ 个模板.*$/m) ?? [''])[0].trim());
step('第 0 步模拟', PLATFORM, ['sim/run-day0.mjs'], (o) => (o.match(/模拟完成.*$/m) ?? [''])[0].trim());
step('全流程模拟', PLATFORM, ['sim/run-full-flow.mjs'], (o) => (o.match(/^\d+ 个作业.*$/m) ?? [''])[0].trim());

const artifacts = [
  ['platform/schema.sql', '建表脚本'],
  ['platform/src/store-sqlite.mjs', 'SQLite 存储'],
  ['server/main.mjs', 'Web 服务入口'],
  ['server/lib/executors/registry.mjs', '执行器注册表'],
  ['server/web/app.html', '主界面'],
  ['server/web/login.html', '登录页'],
];

const pad = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s).padEnd(n, ' '));

console.log('\n交付自检\n' + '═'.repeat(78));
for (const s of steps) {
  console.log(`${s.ok ? '✔' : '✘'} ${pad(s.name, 16)} ${pad(`${s.ms}ms`, 8)} ${s.detail}`);
}
console.log('─'.repeat(78));
for (const [rel, label] of artifacts) {
  const p = path.join(REPO, rel);
  const exists = fs.existsSync(p);
  const size = exists ? `${(fs.statSync(p).size / 1024).toFixed(1)} KB` : '缺失';
  console.log(`${exists ? '✔' : '✘'} ${pad(label, 16)} ${pad(rel, 42)} ${size}`);
}
console.log('═'.repeat(78));

const failed = steps.filter((s) => !s.ok).length + artifacts.filter(([rel]) => !fs.existsSync(path.join(REPO, rel))).length;
console.log(failed ? `✘ ${failed} 项需要处理` : '✔ 全部通过');
process.exitCode = failed ? 1 : 0;
