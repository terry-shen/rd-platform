import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomain } from '../lib/domain.mjs';

const P = 'PRJ-VISIBILITY';

function setup() {
  const domain = createDomain({});
  domain.createProject({ id: P, name: '可见性验证', manager: 'pm' });
  domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
  domain.addProjectMember(P, { userName: 'dev', role: 'developer' });
  domain.addProjectMember(P, { userName: 'mgr', role: 'req_manager' });
  return domain;
}

test('派给成员的作业：成员在需求树/工作台都能看到需求，工作台统计只算本人需求', () => {
  const domain = setup();
  try {
    const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '原始需求' });
    const ir = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '初始需求' });
    const sr = domain.createRequirement({ projectId: P, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: '可测' });
    domain.updateRequirement(rr.id, { owner: 'mgr' });
    domain.updateRequirement(ir.id, { owner: 'mgr' });
    domain.updateRequirement(sr.id, { owner: 'mgr' });
    const task = domain.createTask({
      projectId: P, requirementId: sr.id, title: '给 dev 的作业',
      executorId: 'opencode', createdBy: 'mgr',
    });
    domain.assignTask(task.id, { assignees: [{ userName: 'dev' }] });

    const dev = { username: 'dev', role: 'developer' };
    const scoped = domain.scopedRequirements(dev, P);
    assert.ok(scoped.requirements.some((r) => r.id === sr.id), '被指派任务对应的需求必须可见');
    assert.ok(scoped.requirements.some((r) => r.id === rr.id), '祖先链路保留');
    assert.equal(scoped.requirements.find((r) => r.id === sr.id)?.canWork, true);

    const work = domain.myWork(dev, P);
    assert.ok(work.requirements.some((r) => r.id === sr.id));
    assert.equal(work.stats.requirements, 1, '我的需求统计不应把上下文祖先算进去');
    assert.equal(work.requirements.filter((r) => !r.isContext).length, 1);

    assert.ok(domain.scopedTasks(dev, P).some((t) => t.id === task.id), '委派的任务也要出现在作业列表');
  } finally {
    domain.close?.();
  }
});
