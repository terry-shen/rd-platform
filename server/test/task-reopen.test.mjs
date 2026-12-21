import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomain } from '../lib/domain.mjs';

const PM = { username: 'pm', role: 'pm' };
const P = 'PRJ-REOPEN';

function setup() {
  const domain = createDomain({});
  domain.createProject({ id: P, name: '重开审核验证', manager: 'pm' });
  domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
  return domain;
}

async function approveRrTask(domain, outputs) {
  const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '客户原始需求' });
  const task = domain.createTask({
    projectId: P, requirementId: rr.id, title: 'RR 客户需求分析',
    executorId: 'opencode', createdBy: 'pm', actor: PM,
  });
  domain.store.addMessage({ taskId: task.id, role: 'agent', author: '需求经理', content: '分析完成' });
  domain.saveManualDoc(rr.id, {
    title: '客户需求分析', by: 'pm',
    content: `# 客户需求分析\n\n${'客户诉求和分析。\n'.repeat(30)}`,
  });
  domain.saveTaskOutputs(task.id, { outputs });
  domain.submitTaskReview(task.id, { reviewer: 'pm', by: 'pm', actor: PM, outputs });
  await domain.reviewTask(task.id, { decision: 'approve', user: PM });
  return { rr, task: domain.store.getTask(task.id) };
}

const activeIrs = (domain, rr) => domain.listRequirements(P).requirements
  .filter((r) => r.level === 'IR' && r.parentId === rr.id && !r.deletedAt);

test('已审核任务的下级需求全部删除后：可重新提交审核并重新生成', async () => {
  const domain = setup();
  try {
    const { rr, task } = await approveRrTask(domain, [
      { level: 'IR', title: '初始需求一', description: '详细说明一' },
      { level: 'IR', title: '初始需求二', description: '详细说明二' },
    ]);
    const irs = activeIrs(domain, rr);
    assert.equal(irs.length, 2);
    for (const ir of irs) domain.deleteRequirement(ir.id, { by: 'pm' });

    const info = domain.taskDetail(task.id).reopen;
    assert.equal(info.canReopen, true);
    assert.equal(info.activeChildren, 0);
    assert.equal(info.missingOutputs, 2);

    const next = [
      { level: 'IR', title: '新的初始需求一', description: '新详细说明一' },
      { level: 'IR', title: '新的初始需求二', description: '新详细说明二' },
    ];
    const sub = domain.submitTaskReview(task.id, { reviewer: 'pm', by: 'pm', actor: PM, outputs: next });
    assert.equal(sub.task.state, 'review');
    assert.ok(domain.taskMessages(task.id).some((m) => /任务已重新打开/.test(m.content)));
    const reviewed = await domain.reviewTask(task.id, { decision: 'approve', user: PM });
    assert.equal(reviewed.created.length, 2);
    assert.equal(activeIrs(domain, rr).length, 2);
  } finally {
    domain.close?.();
  }
});

test('只删除部分下级需求：重开审核只补建缺失的需求，不重复创建现存需求', async () => {
  const domain = setup();
  try {
    const outputs = [
      { level: 'IR', title: '初始需求一', description: '详细说明一' },
      { level: 'IR', title: '初始需求二', description: '详细说明二' },
    ];
    const { rr, task } = await approveRrTask(domain, outputs);
    const irs = activeIrs(domain, rr);
    domain.deleteRequirement(irs[0].id, { by: 'pm' });

    const info = domain.taskDetail(task.id).reopen;
    assert.equal(info.canReopen, true);
    assert.equal(info.activeChildren, 1);
    assert.equal(info.missingOutputs, 1);

    const sub = domain.submitTaskReview(task.id, { reviewer: 'pm', by: 'pm', actor: PM, outputs });
    assert.equal(sub.task.state, 'review');
    const reviewed = await domain.reviewTask(task.id, { decision: 'approve', user: PM });
    assert.equal(reviewed.created.length, 1, '只补建被删除的那一条');
    assert.equal(reviewed.skipped.length, 1, '现存同级同名需求跳过');
    assert.equal(activeIrs(domain, rr).length, 2);
  } finally {
    domain.close?.();
  }
});

test('下级需求仍存在且与清单匹配：保持锁定并给出可操作提示', async () => {
  const domain = setup();
  try {
    const outputs = [
      { level: 'IR', title: '初始需求一', description: '详细说明一' },
      { level: 'IR', title: '初始需求二', description: '详细说明二' },
    ];
    const { rr, task } = await approveRrTask(domain, outputs);
    const info = domain.taskDetail(task.id).reopen;
    assert.equal(info.canReopen, false);
    assert.equal(info.activeChildren, 2);
    assert.throws(
      () => domain.submitTaskReview(task.id, { reviewer: 'pm', by: 'pm', actor: PM, outputs }),
      /仍有 2 条下级需求存在/,
    );
    assert.equal(activeIrs(domain, rr).length, 2);
  } finally {
    domain.close?.();
  }
});

test('AR 已审核任务不允许重新生成下级需求', () => {
  const domain = setup();
  try {
    const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '原始需求' });
    const ir = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '初始需求' });
    const sr = domain.createRequirement({ projectId: P, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: '可测' });
    const ar = domain.createRequirement({ projectId: P, level: 'AR', parentId: sr.id, title: '功能模块', acceptance: '用例通过' });
    const task = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 编码实现',
      executorId: 'opencode', createdBy: 'pm', actor: PM,
    });
    const done = domain.store.putTask({
      ...domain.store.getTask(task.id), state: 'done', reviewState: 'approved',
      reviewer: 'pm', reviewedAt: new Date().toISOString(),
    });
    assert.equal(domain.taskDetail(done.id).reopen.canReopen, false);
    assert.throws(
      () => domain.submitTaskReview(done.id, { reviewer: 'pm', by: 'pm', actor: PM, outputs: [] }),
      /AR 编码实现任务已审核通过/,
    );
  } finally {
    domain.close?.();
  }
});
