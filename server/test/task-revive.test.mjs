import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomain } from '../lib/domain.mjs';

const PM = { username: 'pm', role: 'pm' };

function setup() {
  const domain = createDomain({});
  const pid = 'PRJ-REVIVE';
  domain.createProject({ id: pid, name: '重新执行', manager: 'pm' });
  domain.addProjectMember(pid, { userName: 'pm', role: 'pm' });
  const rr = domain.createRequirement({ projectId: pid, level: 'RR', title: '原始需求' });
  const ir = domain.createRequirement({ projectId: pid, level: 'IR', parentId: rr.id, title: '初始需求' });
  const sr = domain.createRequirement({ projectId: pid, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: 'y' });
  const ar = domain.createRequirement({ projectId: pid, level: 'AR', parentId: sr.id, title: '功能模块', acceptance: 'z' });
  return { domain, pid, ar };
}

test('取消状态的任务已讨论过：提交审核时自动刷新状态并可提交', () => {
  const { domain, ar } = setup();
  try {
    const task = domain.createTask({ projectId: 'PRJ-REVIVE', title: 'AR 实现', requirementId: ar.id, executorId: 'opencode' });
    domain.store.addMessage({ taskId: task.id, role: 'agent', content: '实现完成' });
    domain.saveManualDoc(ar.id, { content: '实现说明内容' });
    domain.store.putTask({ ...domain.store.getTask(task.id), state: 'cancelled' });

    const r = domain.submitTaskReview(task.id, {
      reviewer: 'pm', outputs: [], by: 'pm', actor: PM,
    });
    assert.equal(r.task.state, 'review');
    assert.equal(r.task.reviewState, 'pending');
    assert.ok(domain.taskMessages(task.id).some((m) => /重新激活.*已取消/.test(m.content)), '应留下状态刷新痕迹');
  } finally {
    domain.close?.();
  }
});

test('取消/失败的任务重新发消息时会先恢复为草稿', async () => {
  const { domain, ar } = setup();
  try {
    const task = domain.createTask({ projectId: 'PRJ-REVIVE', title: 'AR 实现', requirementId: ar.id, executorId: 'opencode' });
    domain.store.putTask({ ...domain.store.getTask(task.id), state: 'cancelled', executorId: '__no_such_executor__' });
    await domain.runTaskTurn(task.id, { content: '重新执行', by: 'pm', actor: PM }).catch(() => {});
    assert.equal(domain.store.getTask(task.id).state, 'draft', '新消息发送后任务状态应刷新为草稿');
    assert.ok(domain.taskMessages(task.id).some((m) => /重新激活.*已取消/.test(m.content)));
  } finally {
    domain.close?.();
  }
});

test('异步一轮讨论注册实时记录，可按 task 轮询到输出/状态', async () => {
  const { domain, ar } = setup();
  try {
    const task = domain.createTask({ projectId: 'PRJ-REVIVE', title: 'AR 实现', requirementId: ar.id, executorId: 'opencode' });
    domain.store.putTask({ ...domain.store.getTask(task.id), executorId: '__no_such_executor__' });
    domain.startTaskTurn(task.id, { content: '继续', by: 'pm', actor: PM });
    const during = domain.taskLiveTurn(task.id);
    assert.equal(during?.status, 'running');
    await new Promise((r) => setTimeout(r, 150));
    const after = domain.taskLiveTurn(task.id);
    assert.equal(after?.status, 'failed');
    assert.ok(after?.error);
  } finally {
    domain.close?.();
  }
});
