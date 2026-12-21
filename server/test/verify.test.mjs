import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';
import { createEngine } from '../lib/engine/runner.mjs';
import { createExecutors } from '../lib/executors/registry.mjs';

/**
 * 平台侧验证：由平台自己在任务工作目录跑检查命令，拿真实退出码。
 * 关键原则：agent 说"测试通过"不算数，平台自己跑出来的才算。
 */
function makeRepo({ passing }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-verify-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(
    path.join(dir, 'test/a.test.js'),
    passing
      ? "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n"
      : "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('bad', () => assert.equal(1, 2));\n",
  );
  return dir;
}

function setup() {
  const domain = createDomain({
    templatesDir: path.resolve('.', '..', 'work-templates'),
    executors: createExecutors({}),
    workspaceRoot: os.tmpdir(),
    engineFactory: (store) => createEngine({ store, workspaceRoot: os.tmpdir() }),
  });
  const agent = domain.createAgent({ projectId: 'P', name: '实现', executorId: 'opencode' });
  return { domain, agent };
}

test('验证通过：平台自己跑测试，退出码 0', async () => {
  const { domain, agent } = setup();
  const dir = makeRepo({ passing: true });
  const task = domain.createTask({ projectId: 'P', title: '任务', agentId: agent.id, workdir: dir });

  const result = await domain.verifyTask(task.id);
  assert.equal(result.passed, true);
  assert.equal(result.cwd, dir);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[0].exitCode, 0);
  assert.ok(result.results[0].durationMs >= 0);
});

test('验证失败：测试挂了就是失败，哪怕任务状态是 review', async () => {
  const { domain, agent } = setup();
  const dir = makeRepo({ passing: false });
  const task = domain.createTask({ projectId: 'P', title: '任务', agentId: agent.id, workdir: dir });
  // 人为把任务标成待评审（模拟 agent 自称完成）
  domain.store.putTask({ ...domain.store.getTask(task.id), state: 'review' });

  const result = await domain.verifyTask(task.id);
  assert.equal(result.passed, false);
  assert.equal(result.results[0].ok, false);
  assert.notEqual(result.results[0].exitCode, 0);
});

test('工作目录不存在：直接 400，不去猜', async () => {
  const { domain, agent } = setup();
  const task = domain.createTask({ projectId: 'P', title: '任务', agentId: agent.id, workdir: path.join(os.tmpdir(), 'nope-' + Date.now()) });
  await assert.rejects(() => domain.verifyTask(task.id), (e) => e.status === 400 && /工作目录不存在/.test(e.message));
});

test('任务没指定 workdir 时拒绝验证（不在服务器根跑全量测试充数）', async () => {
  const { domain, agent } = setup();
  const task = domain.createTask({ projectId: 'P', title: '任务', agentId: agent.id });
  assert.equal(task.workdir, null);
  await assert.rejects(() => domain.verifyTask(task.id), (e) => e.status === 400 && /没有指定工作目录/.test(e.message));

  // 显式给 checks 时才允许用服务器工作目录（例如跑一个与环境无关的健康检查）
  const result = await domain.verifyTask(task.id, { checks: [{ name: 'echo', cmd: process.execPath, args: ['-e', 'process.exit(0)'] }] });
  assert.equal(result.passed, true);
});
