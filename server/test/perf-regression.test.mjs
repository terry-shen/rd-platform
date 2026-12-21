import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomain } from '../lib/domain.mjs';

/**
 * 性能回归守卫：
 * 列表类接口（需求树 / 我的工作台 / 批量提交权限过滤）不能按需求条数回读全量数据。
 * 以前每条需求都调用 canWorkOnRequirement → store.listRequirements + N+1 指派人查询，
 * 1000 条需求时要 6 秒。这里用调用次数锁住 O(1) 的批量读取。
 */

const ADMIN = { username: 'root', role: 'admin' };

function baseProject() {
  const domain = createDomain({});
  const pid = 'PRJ-PERF';
  domain.createProject({ id: pid, name: '性能回归', manager: 'pm' });
  for (const [userName, role] of [['pm', 'pm'], ['mgr', 'req_manager'], ['dev', 'developer'], ['reviewer', 'designer']]) {
    domain.addProjectMember(pid, { userName, role });
  }
  const rr = domain.createRequirement({ projectId: pid, level: 'RR', title: '客户原始需求' });
  const ir = domain.createRequirement({ projectId: pid, level: 'IR', parentId: rr.id, title: '初始需求' });
  domain.updateRequirement(ir.id, { owner: 'dev' });
  const sr = domain.createRequirement({ projectId: pid, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: '越权 403' });
  domain.updateRequirement(sr.id, { owner: 'reviewer' });
  const ar = domain.createRequirement({ projectId: pid, level: 'AR', parentId: sr.id, title: '功能模块', acceptance: '用例通过' });
  domain.updateRequirement(ar.id, { owner: 'reviewer' });
  return { domain, pid, rr, ir, sr, ar };
}

function instrument(store) {
  const counts = { listRequirements: 0, listTasks: 0, listAllAssignees: 0, listAssignees: 0 };
  for (const name of Object.keys(counts)) {
    const orig = store[name].bind(store);
    store[name] = (...args) => { counts[name] += 1; return orig(...args); };
  }
  return counts;
}

test('权限语义不变：PM/admin 全可作业；req_manager 只读；责任人（含最新作业指派人）可作业', () => {
  const { domain, pid, ir, sr, ar } = baseProject();
  try {
    // 最新作业指派 dev → dev 是该 AR 的责任人来源
    const task = domain.createTask({ projectId: pid, title: '作业', requirementId: ar.id, executorId: 'opencode', createdBy: 'pm' });
    domain.assignTask(task.id, { assignees: [{ userName: 'dev' }] });

    const pmReqs = domain.scopedRequirements({ username: 'pm', role: 'pm' }, pid).requirements;
    assert.ok(pmReqs.length >= 4);
    assert.ok(pmReqs.every((r) => r.canWork === true), 'PM 全部可作业');

    const adminReqs = domain.scopedRequirements(ADMIN, pid).requirements;
    assert.ok(adminReqs.every((r) => r.canWork === true), 'admin 全部可作业');

    const mgrReqs = domain.scopedRequirements({ username: 'mgr', role: 'dev' }, pid).requirements;
    assert.ok(mgrReqs.length >= 4, '需求经理仍能看到项目需求');
    assert.ok(mgrReqs.every((r) => r.canWork === false), '需求经理必须只读（不能被放宽）');

    const devReqs = domain.scopedRequirements({ username: 'dev', role: 'dev' }, pid).requirements;
    const devOr = devReqs.find((r) => r.id === ir.id);
    assert.equal(devOr?.canWork, true, '需求 owner 是 dev，应可作业');
    assert.equal(devOr?.ownerSource, 'requirement');
    assert.equal(devReqs.find((r) => r.id === sr.id)?.canWork, false, 'SR 是别人的，dev 只读');
    const devCr = devReqs.find((r) => r.level === 'RR');
    assert.equal(devCr?.ownerSource, 'manager', '没人负责的需求默认归项目经理');
    assert.equal(devCr?.owner, 'pm');
    assert.equal(devCr?.canWork, false, 'dev 对默认归项目经理的需求只读');

    // myWork 包含被指派任务对应的需求，且最新作业指派人分支给 dev 作业权
    const work = domain.myWork({ username: 'dev', role: 'dev' }, pid);
    const workSr = work.requirements.find((r) => r.id === ar.id);
    assert.ok(workSr, 'dev 被指派了 AR 的作业，工作台应能看到');
    assert.equal(workSr.canWork, true, '最新作业指派人是 dev，dev 可作业');
    const workOr = work.requirements.find((r) => r.id === ir.id);
    assert.equal(workOr?.canWork, true);
  } finally {
    domain.close?.();
  }
});

test('列表接口的数据库读取次数不随需求条数增长（scopedRequirements / myWork / 批量权限过滤）', () => {
  const { domain, pid } = baseProject();
  try {
    // 造 200 条归 dev 所有的需求：让旧实现走 200 次 per-row canWork
    for (let i = 0; i < 200; i += 1) {
      const r = domain.createRequirement({ projectId: pid, level: 'RR', title: `批量需求 ${i}` });
      domain.updateRequirement(r.id, { owner: 'dev' });
    }
    const pm = { username: 'pm', role: 'pm' };
    const dev = { username: 'dev', role: 'dev' };

    let counts = instrument(domain.store);
    domain.scopedRequirements(pm, pid);
    assert.ok(counts.listRequirements <= 1, `PM scopedRequirements 不应重复读需求，实际 ${counts.listRequirements}`);
    assert.ok(counts.listTasks <= 2, `PM scopedRequirements 的任务读取应批量，实际 ${counts.listTasks}`);
    assert.equal(counts.listAssignees, 0, '不应再逐任务查指派人');

    counts = instrument(domain.store);
    domain.scopedRequirements(dev, pid);
    assert.ok(counts.listRequirements <= 1, `dev scopedRequirements 不应逐行回读需求，实际 ${counts.listRequirements}`);
    assert.ok(counts.listTasks <= 2, `dev scopedRequirements 不应逐行回读任务，实际 ${counts.listTasks}`);
    assert.equal(counts.listAssignees, 0, '不应再逐任务查指派人');

    counts = instrument(domain.store);
    domain.myWork(dev, pid);
    assert.ok(counts.listRequirements <= 1, `myWork 不应逐行回读需求，实际 ${counts.listRequirements}`);
    assert.ok(counts.listTasks <= 1, `myWork 任务应只读一次，实际 ${counts.listTasks}`);
    assert.ok(counts.listAllAssignees <= 1, `myWork 指派人应批量读一次，实际 ${counts.listAllAssignees}`);
    assert.equal(counts.listAssignees, 0, '不应再逐任务查指派人');

    // 全部选中无权限的需求：进入过滤后应在权限校验处被剔除，不应启动作业
    // （reviewer 是 IR 的 owner，所以另造一条默认归项目经理的需求）
    const unauthorized = domain.createRequirement({ projectId: pid, level: 'RR', title: '没有权限的需求' });
    const unauthorizedId = unauthorized.id;
    counts = instrument(domain.store);
    assert.throws(
      () => domain.startBatchJob({ user: { username: 'reviewer', role: 'reviewer' }, projectId: pid, requirementIds: [unauthorizedId] }),
      /没有作业权限|选中的需求都没有作业权限/,
    );
    assert.ok(counts.listRequirements <= 2, `批量权限过滤不应逐条回读需求，实际 ${counts.listRequirements}`);
    assert.ok(counts.listTasks <= 1, `批量权限过滤任务应只读一次，实际 ${counts.listTasks}`);
    assert.ok(counts.listAllAssignees <= 1, `批量权限过滤指派人应批量读一次，实际 ${counts.listAllAssignees}`);
    assert.equal(counts.listAssignees, 0, '批量权限过滤不应逐任务查指派人');
  } finally {
    domain.close?.();
  }
});

test('我的工作台任务：别人在我负责的需求上开的任务也要返回', () => {
  const { domain, pid, ir, sr } = baseProject();
  try {
    const mine = domain.createTask({
      projectId: pid, title: '别人在我负责的需求上开的作业', requirementId: ir.id,
      executorId: 'opencode', createdBy: 'mgr',
    });
    const others = domain.createTask({
      projectId: pid, title: '别人在别人需求上开的作业', requirementId: sr.id,
      executorId: 'opencode', createdBy: 'mgr',
    });
    const work = domain.myWork({ username: 'dev', role: 'dev' }, pid);
    assert.ok(work.tasks.some((t) => t.id === mine.id), '自己需求上的任务不能漏');
    assert.ok(!work.tasks.some((t) => t.id === others.id), '不相关需求的任务不应出现');
  } finally {
    domain.close?.();
  }
});
