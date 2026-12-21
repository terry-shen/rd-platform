import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomain } from '../lib/domain.mjs';
import { buildOutputExtractPrompt } from '../lib/task-output.mjs';

const PM = { username: 'pm', role: 'pm' };
const P = 'PRJ-RR-ANALYSIS';

function setup() {
  const domain = createDomain({});
  domain.createProject({ id: P, name: 'RR 客户需求分析', manager: 'pm' });
  domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
  return domain;
}

function makeRrTask(domain) {
  const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '老师只能看到本班作业提交情况' });
  const task = domain.createTask({
    projectId: P, requirementId: rr.id, title: 'RR 客户需求分析',
    executorId: 'opencode', createdBy: 'pm', actor: PM,
  });
  domain.store.addMessage({ taskId: task.id, role: 'agent', author: '需求经理', content: '已完成多维度客户需求分析' });
  domain.saveManualDoc(rr.id, {
    title: '客户需求分析', by: 'pm',
    content: '# 客户需求分析\n\n## 客户诉求\n老师只能看到本班作业提交情况\n\n## 多维度分析\n场景、角色、边界、成功判据……\n'.repeat(8),
  });
  return { rr, task };
}

test('RR 作业：从客户需求分析文档抽取 IR 清单，每条带详细说明；可生成多条 IR', async () => {
  const domain = setup();
  try {
    const { rr, task } = makeRrTask(domain);
    const doc = domain.listRequirementDocs(rr.id)[0];
    const prompt = buildOutputExtractPrompt({
      taskTitle: 'RR 客户需求分析', requirementId: rr.id, requirementTitle: rr.title,
      discussion: '讨论内容', playbook: domain.outputPlanFor('RR').playbook, currentDoc: doc,
    });
    assert.match(prompt, /初始需求（IR）/);
    assert.match(prompt, /description/);
    assert.match(prompt, /详细说明/);
    assert.match(prompt, /客户诉求/);

    const outputs = [
      { level: 'IR', title: '班级作业查看权限隔离', description: '来自客户需求分析文档：按班级隔离查看范围，越权不可见。' },
      { level: 'IR', title: '越权访问拦截', description: '来自客户需求分析文档：越权访问应被拦截并给出明确反馈。' },
    ];
    assert.throws(
      () => domain.submitTaskReview(task.id, {
        reviewer: 'pm', by: 'pm', actor: PM,
        outputs: [{ level: 'SR', title: '越级 SR', acceptance: 'x' }],
      }),
      /只允许 IR/,
    );
    domain.saveTaskOutputs(task.id, { outputs });
    const sub = domain.submitTaskReview(task.id, { reviewer: 'pm', by: 'pm', actor: PM, outputs });
    assert.equal(sub.task.state, 'review');
    assert.equal(sub.outputs.length, 2);
    assert.equal(sub.outputs[0].description, outputs[0].description);

    const reviewed = await domain.reviewTask(task.id, { decision: 'approve', user: PM });
    assert.equal(reviewed.task.state, 'done');
    assert.equal(reviewed.created.length, 2, 'RR 审核按确认的 IR 清单生成多条 IR');
    const irs = domain.listRequirements(P).requirements.filter((r) => r.level === 'IR' && r.parentId === rr.id);
    assert.equal(irs.length, 2);
    assert.equal(irs.find((r) => r.title === '班级作业查看权限隔离').description, outputs[0].description);
  } finally {
    domain.close?.();
  }
});

test('RR 审核：没有客户需求分析文档不能通过', async () => {
  const domain = setup();
  try {
    const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '客户一句话需求' });
    const task = domain.createTask({
      projectId: P, requirementId: rr.id, title: 'RR 客户需求分析',
      executorId: 'opencode', createdBy: 'pm', actor: PM,
    });
    domain.store.addMessage({ taskId: task.id, role: 'agent', author: '需求经理', content: '分析完成' });
    // 绕过 submit 的文档门槛；review 自身也必须挡
    domain.store.setTaskOutputs(task.id, []);
    domain.store.putTask({ ...domain.store.getTask(task.id), state: 'review', reviewer: 'pm', reviewState: 'pending' });
    await assert.rejects(
      () => domain.reviewTask(task.id, { decision: 'approve', user: PM }),
      /客户需求分析文档还不存在/,
    );
  } finally {
    domain.close?.();
  }
});
