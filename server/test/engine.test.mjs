import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryStore } from '../../platform/src/store.mjs';
import { createExecutors } from '../lib/executors/registry.mjs';
import { createEngine, canTask } from '../lib/engine/runner.mjs';
import { makeCommand } from '../lib/engine/runtime.mjs';

/**
 * 作业引擎：命令构造 / 状态机 / 真进程执行 / 日志。
 * 用 node 自身当"假执行器"，避免测试依赖 opencode 是否安装、是否联网。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-engine-ws-'));

function setup() {
  const store = createMemoryStore();
  const engine = createEngine({ store, workspaceRoot: WORKSPACE });
  return { store, engine };
}

const nodeCmd = (code) => ({ bin: process.execPath, args: ['-e', code] });

/* ---------------- 命令构造 ---------------- */

test('命令构造：opencode 必须带 --auto（否则非交互下会卡权限）与模型', () => {
  const cmd = makeCommand({ executorId: 'opencode', prompt: 'P', model: 'volcengine/x' });
  assert.equal(cmd.bin, 'opencode');
  assert.deepEqual(cmd.args.slice(0, 3), ['run', '--auto', '--standalone']);
  assert.ok(cmd.args.includes('--model'));
  assert.equal(cmd.args.at(-1), 'P');
});

test('命令构造：claude-code 用 -p，codex 用 exec', () => {
  assert.equal(makeCommand({ executorId: 'claude-code', prompt: 'P' }).args[0], '-p');
  assert.equal(makeCommand({ executorId: 'codex', prompt: 'P' }).args[0], 'exec');
});

test('命令构造：dsh 无 CLI 时给出可读错误（不假装能跑）', () => {
  assert.throws(() => makeCommand({ executorId: 'dsh', prompt: 'P' }), (e) => e.code === 'NO_COMMAND' && /DSH 暂无独立 CLI/.test(e.message));
});

/* ---------------- 状态机 ---------------- */

test('任务状态机：只允许既定流转', () => {
  assert.equal(canTask('draft', 'running'), true);
  assert.equal(canTask('running', 'review'), true);
  assert.equal(canTask('review', 'running'), false, '评审中不能直接重跑');
  assert.equal(canTask('failed', 'running'), true, '失败允许重试');
  assert.equal(canTask('done', 'running'), false);
});

/* ---------------- 执行 ---------------- */

test('执行成功：stdout/stderr 分别入库，状态 draft→running→review', async () => {
  const { store, engine } = setup();
  store.putAgent({ id: 'a1', name: '实现', executorId: 'opencode', model: 'm', systemPrompt: '你是实现工程师' });
  store.putTask({ id: 't1', projectId: 'P', title: '任务', agentId: 'a1', executorId: 'opencode', state: 'draft' });

  const { runId, done } = engine.startTask('t1', {
    command: nodeCmd("console.log('out-1'); console.error('err-1')"),
  });
  const res = await done;
  assert.equal(res.ok, true);
  assert.equal(store.getTask('t1').state, 'review');

  const logs = store.listLogs(runId);
  assert.ok(logs.some((l) => l.stream === 'stdout' && l.text === 'out-1'));
  assert.ok(logs.some((l) => l.stream === 'stderr' && l.text === 'err-1'));
  assert.ok(logs[0].text.startsWith('$ '), '第一条应是命令行记录');
  assert.equal(store.getExecRun(runId).state, 'succeeded');
  assert.equal(store.getExecRun(runId).exitCode, 0);
});

test('执行失败：非零退出码 → 任务 failed，run 记录 exitCode', async () => {
  const { store, engine } = setup();
  store.putTask({ id: 't2', projectId: 'P', title: '会失败', executorId: 'opencode', state: 'draft' });
  const { runId, done } = engine.startTask('t2', { command: nodeCmd('console.log("before"); process.exit(3)') });
  const res = await done;
  assert.equal(res.ok, false);
  assert.equal(store.getTask('t2').state, 'failed');
  assert.equal(store.getExecRun(runId).exitCode, 3);
  assert.match(store.getExecRun(runId).summary, /退出码 3/);
});

test('stdin 已关闭：子进程不会挂住（回归：曾因 stdin 未关而永不结束）', async () => {
  const { store, engine } = setup();
  store.putTask({ id: 't3', projectId: 'P', title: '读 stdin', executorId: 'opencode', state: 'draft' });
  const { done } = engine.startTask('t3', {
    command: nodeCmd("process.stdin.on('end', () => console.log('eof')); process.stdin.resume();"),
    timeoutMs: 8000,
  });
  const res = await done;
  assert.equal(res.ok, true, '应因 stdin EOF 正常退出，而不是超时');
});

test('超时：进程被终止并标记失败', async () => {
  const { store, engine } = setup();
  store.putTask({ id: 't4', projectId: 'P', title: '慢任务', executorId: 'opencode', state: 'draft' });
  const { runId, done } = engine.startTask('t4', {
    command: nodeCmd('setTimeout(() => {}, 60000)'),
    timeoutMs: 1200,
  });
  const res = await done;
  assert.equal(res.ok, false);
  assert.equal(store.getTask('t4').state, 'failed');
  assert.match(store.getExecRun(runId).summary, /超时/);
});

test('状态守卫：review 中的任务不能再次启动 / done 不能取消', async () => {
  const { store, engine } = setup();
  store.putTask({ id: 't5', projectId: 'P', title: '任务', executorId: 'opencode', state: 'review' });
  assert.throws(() => engine.startTask('t5', { command: nodeCmd('0') }), (e) => e.code === 'BAD_STATE');

  store.putTask({ id: 't6', projectId: 'P', title: '任务', executorId: 'opencode', state: 'done' });
  assert.throws(() => engine.cancelTask('t6'), (e) => e.code === 'BAD_STATE');
});

test('取消：draft/running 可取消，并记录系统日志', () => {
  const { store, engine } = setup();
  store.putTask({ id: 't7', projectId: 'P', title: '任务', executorId: 'opencode', state: 'running' });
  const task = engine.cancelTask('t7');
  assert.equal(task.state, 'cancelled');
  assert.ok(task.finishedAt);
});

test('日志增量：after 参数只返回新增行', async () => {
  const { store, engine } = setup();
  store.putTask({ id: 't8', projectId: 'P', title: '任务', executorId: 'opencode', state: 'draft' });
  const { runId, done } = engine.startTask('t8', { command: nodeCmd("for (let i=0;i<3;i++) console.log('line-'+i)") });
  await done;
  const all = store.listLogs(runId);
  const tail = store.listLogs(runId, all.length - 2);
  assert.equal(tail.length, 2);
  assert.ok(tail[1].seq > tail[0].seq);
});

test('中文不被 chunk 边界切坏（回归：曾出现 � 乱码）', async () => {
  const { store, engine } = setup();
  store.putTask({ id: 't9', projectId: 'P', title: '中文输出', executorId: 'opencode', state: 'draft' });
  // 逐字节写中文，逼出多字节跨 chunk 的场景
  const code = [
    "const s = '提交遵循 Conventional Commits，一次提交只做一件事';",
    "process.stdout.write(s.slice(0, 8));",
    "setTimeout(() => process.stdout.write(s.slice(8) + '\\n'), 30);",
  ].join('');
  const { runId, done } = engine.startTask('t9', { command: nodeCmd(code) });
  await done;
  const lines = store.listLogs(runId).filter((l) => l.stream === 'stdout').map((l) => l.text);
  assert.equal(lines.length, 1, '同一行不应被拆成多条');
  assert.equal(lines[0], '提交遵循 Conventional Commits，一次提交只做一件事');
  assert.ok(!lines[0].includes('\uFFFD'), '不应出现替换字符');
});

test('日志上限：超过 maxLogLines 后停止入库，并留一条说明（长任务不撑爆库）', async () => {
  const store = createMemoryStore();
  const engine = createEngine({ store, workspaceRoot: WORKSPACE, maxLogLines: 20 });
  store.putTask({ id: 't10', projectId: 'P', title: '刷日志', executorId: 'opencode', state: 'draft' });
  const { runId, done } = engine.startTask('t10', {
    command: nodeCmd("for (let i = 0; i < 200; i++) console.log('line-' + i)"),
  });
  await done;
  const logs = store.listLogs(runId);
  assert.ok(logs.length < 60, `日志应被截断，实际 ${logs.length}`);
  assert.ok(logs.some((l) => /超过 20 行/.test(l.text)), '应有截断说明');
  assert.equal(store.getTask('t10').state, 'review', '截断不影响任务结论');
});

test('提前收工：杀掉长任务，把结果采纳为「待评审」而不是失败', async () => {
  const { store, engine } = setup();
  store.putTask({ id: 't11', projectId: 'P', title: '长任务', executorId: 'opencode', state: 'draft' });
  const { runId } = engine.startTask('t11', { command: nodeCmd("console.log('开始'); setTimeout(() => {}, 60000)") });

  await new Promise((r) => setTimeout(r, 400));
  const result = engine.stopTask('t11', { summary: '人工提前结束' });
  assert.equal(result.runId, runId);
  assert.equal(store.getTask('t11').state, 'review', '收工 = 待评审，不是 failed');
  assert.equal(store.getExecRun(runId).state, 'succeeded');
  assert.equal(store.getExecRun(runId).summary, '人工提前结束');

  // 进程被杀后会触发 close，不能让状态被回写成 failed
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(store.getTask('t11').state, 'review', '迟到的 close 不能覆盖人工结论');
});

test('提前收工：非 running 状态拒绝', () => {
  const { store, engine } = setup();
  store.putTask({ id: 't12', projectId: 'P', title: '任务', executorId: 'opencode', state: 'review' });
  assert.throws(() => engine.stopTask('t12'), (e) => e.code === 'BAD_STATE');
});
