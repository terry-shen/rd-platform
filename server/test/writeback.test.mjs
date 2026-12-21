import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';
import { createEngine } from '../lib/engine/runner.mjs';
import { createExecutors } from '../lib/executors/registry.mjs';

/**
 * 流程回写：作业结束后，需求下要留下痕迹，并在合适的时候自动推进一级。
 * 关键边界：失败不推进、不自动进「完成」、没绑需求就不写。
 */
const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-wb-ws-'));

function setup() {
  const domain = createDomain({
    templatesDir: path.resolve('.', '..', 'work-templates'),
    executors: createExecutors({}),
    workspaceRoot: WORKSPACE,
    engineFactory: (store) => createEngine({ store, workspaceRoot: WORKSPACE }),
  });
  const projectId = 'PRJ-WB';
  domain.createProject({ id: projectId, name: '回写测试项目' });
  domain.createRequirement({ projectId, level: 'RR', title: '客户原始需求' });
  domain.createRequirement({ projectId, level: 'IR', parentId: 'RR-001', title: '初始需求' });
  domain.createRequirement({ projectId, level: 'SR', parentId: 'IR-001', title: '系统需求', acceptance: '越权 403' });
  const agent = domain.createAgent({ projectId, name: '实现', executorId: 'opencode' });
  return { domain, projectId, agent };
}

const okCmd = () => ({ bin: process.execPath, args: ['-e', "console.log('ok')"] });
const failCmd = () => ({ bin: process.execPath, args: ['-e', 'process.exit(2)'] });

async function runTask(domain, { projectId, agent, templateId, requirementId, command }) {
  const task = domain.createTask({ projectId, title: '作业', requirementId, templateId, templateVersion: 1, agentId: agent.id });
  domain.startTask(task.id, { command });
  await new Promise((r) => setTimeout(r, 900));
  return domain.taskDetail(task.id);
}

test('成功：写两条评论（作业完成 + 阶段推进），阶段前进一级', async () => {
  const { domain, projectId, agent } = setup();
  const before = domain.getRequirement('SR-001').phase;
  assert.equal(before, 'discussion');

  await runTask(domain, { projectId, agent, templateId: 'impl.feature', requirementId: 'SR-001', command: okCmd() });

  const after = domain.getRequirement('SR-001').phase;
  assert.equal(after, 'design', '成功且模板匹配时推进一级');

  const comments = domain.listComments('SR-001');
  assert.equal(comments.length, 2);
  assert.match(comments[0].body, /作业完成/);
  assert.match(comments[1].body, /阶段自动推进：讨论 → 设计/);
});

test('失败：只写一条评论，阶段不动', async () => {
  const { domain, projectId, agent } = setup();
  const detail = await runTask(domain, { projectId, agent, templateId: 'impl.feature', requirementId: 'SR-001', command: failCmd() });
  assert.equal(detail.task.state, 'failed');

  assert.equal(domain.getRequirement('SR-001').phase, 'discussion', '失败不能推进阶段');
  const comments = domain.listComments('SR-001');
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /作业失败/);
});

test('不自动进「完成」：已是最后一格就不再推进', async () => {
  const { domain, projectId, agent } = setup();
  domain.advancePhase('SR-001', { to: 'design' });
  domain.advancePhase('SR-001', { to: 'dev' });
  domain.advancePhase('SR-001', { to: 'test' });
  domain.advancePhase('SR-001', { to: 'done' });

  await runTask(domain, { projectId, agent, templateId: 'test.unit', requirementId: 'SR-001', command: okCmd() });
  assert.equal(domain.getRequirement('SR-001').phase, 'done', '完成状态保持不变');
  const comments = domain.listComments('SR-001');
  assert.ok(comments.every((c) => !/阶段自动推进/.test(c.body)), '不应出现阶段推进评论');
});

test('没绑需求的任务：执行照常，但不产生评论', async () => {
  const { domain, projectId, agent } = setup();
  const task = domain.createTask({ projectId, title: '无主作业', templateId: 'impl.feature', templateVersion: 1, agentId: agent.id });
  domain.startTask(task.id, { command: okCmd() });
  await new Promise((r) => setTimeout(r, 900));

  assert.equal(domain.taskDetail(task.id).task.state, 'review');
  assert.equal(domain.listComments('SR-001').length, 0);
});

test('重启清账：残留的 running 任务变成 failed，并写评论说明不是任务本身失败', () => {
  const { domain, projectId, agent } = setup();
  const task = domain.createTask({ projectId, title: '被重启打断', requirementId: 'SR-001', agentId: agent.id });
  domain.store.putTask({ ...domain.store.getTask(task.id), state: 'running' });
  domain.store.putExecRun({ id: 'run-stale', taskId: task.id, state: 'running', startedAt: new Date().toISOString() });

  const rec = domain.recoverInterruptedTasks();
  assert.equal(rec.recovered, 1);
  assert.equal(domain.store.getTask(task.id).state, 'failed');
  assert.equal(domain.store.getExecRun('run-stale').state, 'failed');
  assert.match(domain.store.getExecRun('run-stale').summary, /重启/);

  const last = domain.listComments('SR-001').slice(-1)[0];
  assert.match(last.body, /作业中断/);
  assert.match(last.body, /可直接重跑/);
});
