import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomain } from '../lib/domain.mjs';

const PM = { username: 'pm', role: 'pm' };

function setup() {
  const domain = createDomain({});
  const pid = 'PRJ-WF';
  domain.createProject({ id: pid, name: '状态机', manager: 'pm' });
  domain.addProjectMember(pid, { userName: 'pm', role: 'pm' });
  return { domain, pid };
}

function statusOf(domain, pid, id) {
  const rec = domain.listRequirements(pid).requirements.find((r) => r.id === id);
  return rec ? { code: rec.workflowStatus, label: rec.workflowLabel, stage: rec.workflowStage } : null;
}

function approveTask(domain, projectId, requirementId, kind = null) {
  const t = domain.createTask({ projectId, title: '实现', requirementId, kind, executorId: 'opencode' });
  domain.store.putTask({ ...t, state: 'done', reviewState: 'approved' });
  return t;
}

test('RR→IR→SR→AR 状态自动生成与逐层卷积', () => {
  const { domain, pid } = setup();
  try {
    const rr = domain.createRequirement({ projectId: pid, level: 'RR', title: '原始需求' });
    assert.deepEqual(statusOf(domain, pid, rr.id), { code: 'customer_analysis', label: '客户需求分析', stage: 0 });

    const ir = domain.createRequirement({ projectId: pid, level: 'IR', parentId: rr.id, title: '初始需求' });
    assert.equal(statusOf(domain, pid, rr.id).label, '完成');
    assert.equal(statusOf(domain, pid, ir.id).label, '系统设计');

    const sr = domain.createRequirement({ projectId: pid, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: '可测' });
    assert.equal(statusOf(domain, pid, ir.id).label, '完成');
    assert.equal(statusOf(domain, pid, sr.id).label, '功能设计');

    const ar1 = domain.createRequirement({ projectId: pid, level: 'AR', parentId: sr.id, title: '功能模块一', acceptance: '通过' });
    const ar2 = domain.createRequirement({ projectId: pid, level: 'AR', parentId: sr.id, title: '功能模块二', acceptance: '通过' });
    for (const id of [rr.id, ir.id, sr.id, ar1.id, ar2.id]) {
      assert.equal(statusOf(domain, pid, id).label, '功能设计', `AR 尚未完成功能设计时 ${domain.getRequirement(id).level} 应为功能设计`);
    }

    // 功能设计未通过、编码未完成都不能标记测试通过
    assert.throws(() => domain.markRequirementTestPassed(ar1.id, { user: PM }), /审核通过/);

    // 只有一条 AR 功能设计通过：该 AR 进入编码，但另一条还在设计，父级仍为功能设计
    approveTask(domain, pid, ar1.id, 'ar-design');
    assert.equal(statusOf(domain, pid, ar1.id).label, '编码实现');
    assert.equal(statusOf(domain, pid, sr.id).label, '功能设计');
    assert.equal(statusOf(domain, pid, rr.id).label, '功能设计');

    // 两条 AR 功能设计都通过：父级一起进入编码实现
    approveTask(domain, pid, ar2.id, 'ar-design');
    for (const id of [rr.id, ir.id, sr.id, ar1.id, ar2.id]) {
      assert.equal(statusOf(domain, pid, id).label, '编码实现', `全部 AR 功能设计通过后 ${domain.getRequirement(id).level} 应进入编码实现`);
    }
    assert.throws(() => domain.markRequirementTestPassed(ar1.id, { user: PM }), /审核通过/);

    // 只有一条 AR 编码审核通过：该 AR 进入测试，另一条和父级仍在编码
    approveTask(domain, pid, ar1.id, 'ar-code');
    assert.equal(statusOf(domain, pid, ar1.id).label, '测试');
    assert.equal(statusOf(domain, pid, sr.id).label, '编码实现');

    // 两条 AR 编码都到测试：SR → 测试，逐层向上卷积
    approveTask(domain, pid, ar2.id, 'ar-code');
    for (const id of [sr.id, ir.id, rr.id]) {
      assert.equal(statusOf(domain, pid, id).label, '测试', `${domain.getRequirement(id).level} 应进入测试`);
    }

    // 单条 AR 测试通过 → AR 完成；SR 仍等最后一条
    domain.markRequirementTestPassed(ar1.id, { user: PM });
    assert.equal(statusOf(domain, pid, ar1.id).label, '完成');
    assert.equal(statusOf(domain, pid, sr.id).label, '测试');
    assert.equal(statusOf(domain, pid, rr.id).label, '测试');

    // 最后一条 AR 测试通过 → 全链路完成
    domain.markRequirementTestPassed(ar2.id, { user: PM });
    for (const id of [ar1.id, ar2.id, sr.id, ir.id, rr.id]) {
      assert.equal(statusOf(domain, pid, id).label, '完成', `需求 ${id} 最终应完成`);
    }

    // 状态写入明细与工作台
    const detail = domain.requirementDetail(rr.id);
    assert.equal(detail.requirement.workflowLabel, '完成');
    assert.equal(detail.children[0].workflowLabel, '完成');
  } finally {
    domain.close?.();
  }
});

test('卷积不把「阶段完成」误当「最终完成」：父级等待全部下级测试通过', () => {
  const { domain, pid } = setup();
  try {
    const rr = domain.createRequirement({ projectId: pid, level: 'RR', title: '原始需求' });
    const ir1 = domain.createRequirement({ projectId: pid, level: 'IR', parentId: rr.id, title: '初始需求一' });
    const ir2 = domain.createRequirement({ projectId: pid, level: 'IR', parentId: rr.id, title: '初始需求二' });
    // IR 有 SR 子级 → IR 显示「完成」(stage 1)，但还没测试
    const sr1 = domain.createRequirement({ projectId: pid, level: 'SR', parentId: ir1.id, title: '系统需求一', acceptance: 'x' });
    assert.equal(statusOf(domain, pid, ir1.id).label, '完成');
    assert.equal(statusOf(domain, pid, ir1.id).stage, 1);
    assert.equal(statusOf(domain, pid, rr.id).label, '完成');
    assert.equal(statusOf(domain, pid, rr.id).stage, 1, 'IR 只是阶段完成，不能让 RR 提前进入测试');
  } finally {
    domain.close?.();
  }
});

test('AR 层抽取清单直接跳过：不调用模型、不产出清单', async () => {
  const { domain, pid } = setup();
  try {
    const rr = domain.createRequirement({ projectId: pid, level: 'RR', title: '原始需求' });
    const ir = domain.createRequirement({ projectId: pid, level: 'IR', parentId: rr.id, title: '初始需求' });
    const sr = domain.createRequirement({ projectId: pid, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: 'y' });
    const ar = domain.createRequirement({ projectId: pid, level: 'AR', parentId: sr.id, title: '功能模块', acceptance: 'z' });
    const task = domain.createTask({ projectId: pid, title: 'AR 实现', requirementId: ar.id, executorId: 'opencode' });
    const result = await domain.extractTaskOutputs(task.id);
    assert.equal(result.skipped, true, 'AR 应跳过抽取');
    assert.equal(result.ok, true);
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.errors, []);
  } finally {
    domain.close?.();
  }
});
