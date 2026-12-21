import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomain } from '../lib/domain.mjs';
import { buildOutputExtractPrompt } from '../lib/task-output.mjs';

const PM = { username: 'pm', role: 'pm' };

function setup() {
  const domain = createDomain({});
  const pid = 'PRJ-IPD';
  domain.createProject({ id: pid, name: 'IPD 模型', manager: 'pm' });
  domain.addProjectMember(pid, { userName: 'pm', role: 'pm' });
  return { domain, pid };
}

test('新模型产出计划：RR→IR、IR→SR、SR→AR；旧 CR/OR 不再有产出计划', () => {
  const { domain } = setup();
  try {
    assert.deepEqual(domain.outputPlanFor('RR').allowedLevels, ['IR']);
    assert.equal(domain.outputPlanFor('RR').playbook.outputKind, 'list');
    assert.match(domain.outputPlanFor('RR').playbook.criteria, /客户需求分析文档/);
    assert.deepEqual(domain.outputPlanFor('IR').allowedLevels, ['SR']);
    assert.deepEqual(domain.outputPlanFor('SR').allowedLevels, ['AR']);
    assert.deepEqual(domain.outputPlanFor('AR').allowedLevels, []);
    assert.equal(domain.outputPlanFor('CR'), null);
    assert.equal(domain.outputPlanFor('OR'), null);

    const srPlan = domain.outputPlanFor('SR').playbook;
    assert.match(srPlan.criteria, /可独立测试和验收的功能模块/);
    assert.match(srPlan.criteria, /不要把单个函数、接口调用、字段、按钮/);
  } finally {
    domain.close?.();
  }
});

test('抽取提示词带当前分析文档，并要求每条带详细说明与功能模块粒度', () => {
  const { domain } = setup();
  try {
    const prompt = buildOutputExtractPrompt({
      taskTitle: 'SR 设计',
      requirementId: 'SR-001',
      requirementTitle: '系统需求',
      discussion: '讨论内容',
      playbook: domain.outputPlanFor('SR').playbook,
      currentDoc: { title: '功能设计', content: '# 功能设计\n\n## 功能模块\n按功能模块拆分，独立测试。' },
    });
    assert.match(prompt, /可独立测试和验收的功能模块/);
    assert.match(prompt, /不是单个函数/);
    assert.match(prompt, /分配需求（AR）/);
    assert.match(prompt, /description/);
    assert.match(prompt, /详细说明/);
    assert.match(prompt, /功能设计/);
  } finally {
    domain.close?.();
  }
});

test('旧模型子树只读兼容：可读取、不参与新模型问题，不能新建子需求/任务', () => {
  const { domain, pid } = setup();
  try {
    const now = new Date().toISOString();
    domain.store.putRequirement({
      id: `${pid}~CR-001`, projectId: pid, level: 'CR', parentId: null,
      title: '旧客户诉求', status: 'draft', phase: 'discussion', createdAt: now,
    });
    domain.store.putRequirement({
      id: `${pid}~OR-001`, projectId: pid, level: 'OR', parentId: `${pid}~CR-001`,
      title: '旧业务目标', status: 'draft', phase: 'discussion', createdAt: now,
    });

    const listed = domain.listRequirements(pid);
    assert.ok(listed.requirements.some((r) => r.code === 'CR-001'), '旧 CR 仍可读取');
    assert.ok(listed.requirements.some((r) => r.code === 'OR-001'), '旧 OR 仍可读取');
    assert.equal(listed.problems.some((p) => /未知层级/.test(p.msg)), false, '旧层级不应报未知层级');

    assert.throws(
      () => domain.createRequirement({ projectId: pid, level: 'IR', parentId: `${pid}~OR-001`, title: '新 IR' }),
      /旧模型/,
    );
    assert.throws(
      () => domain.createTask({ projectId: pid, requirementId: `${pid}~OR-001`, title: '旧树任务', executorId: 'opencode', actor: PM }),
      /旧模型/,
    );
    assert.equal(domain.listRequirements(pid).requirements.some((r) => r.level === 'IR'), false, '不能生成旧树新 IR');
  } finally {
    domain.close?.();
  }
});

test('旧 CR/OR 根子树不计入新模型追溯覆盖率', () => {
  const { domain, pid } = setup();
  try {
    const now = new Date().toISOString();
    domain.store.putRequirement({
      id: `${pid}~CR-001`, projectId: pid, level: 'CR', parentId: null,
      title: '旧客户诉求', status: 'draft', phase: 'discussion', createdAt: now,
    });
    const rr = domain.createRequirement({ projectId: pid, level: 'RR', title: '新原始需求' });
    const ir = domain.createRequirement({ projectId: pid, level: 'IR', parentId: rr.id, title: '新初始需求' });
    const t = domain.trace(pid);
    assert.deepEqual(t.coverage['RR→IR'], 100, '只有 RR 根活跃树参与覆盖率');
    const listed = domain.listRequirements(pid);
    assert.equal(listed.rollup.RR.total, 1);
    assert.equal(listed.rollup.IR.total, 1);
    assert.ok(ir);
  } finally {
    domain.close?.();
  }
});
