import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDomain } from '../lib/domain.mjs';

const PM = { username: 'pm', role: 'pm' };
const P = 'PRJ-AR-TWO-STAGE';

function setup() {
  const domain = createDomain({});
  domain.createProject({ id: P, name: 'AR 两阶段', manager: 'pm' });
  domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
  const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '原始需求' });
  const ir = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '初始需求' });
  const sr = domain.createRequirement({ projectId: P, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: '可测' });
  const ar = domain.createRequirement({ projectId: P, level: 'AR', parentId: sr.id, title: '功能模块', acceptance: '用例通过' });
  return { domain, rr, ir, sr, ar };
}

function statusOf(domain, id) {
  return domain.listRequirements(P).requirements.find((r) => r.id === id)?.workflowStatus;
}

test('AR 软件实现设计审核通过后才进入编码，编码任务默认 ar-code', async () => {
  const { domain, ar } = setup();
  try {
    assert.equal(statusOf(domain, ar.id), 'functional_design');
    assert.throws(
      () => domain.createTask({ projectId: P, requirementId: ar.id, title: '提前编码', kind: 'ar-code', executorId: 'opencode' }),
      /AR 软件实现设计尚未审核通过/,
    );
    const design = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 软件实现设计', executorId: 'opencode', actor: PM,
    });
    assert.equal(design.kind, 'ar-design');
    domain.store.addMessage({ taskId: design.id, role: 'agent', author: '设计智能体', content: '功能设计完成' });
    domain.saveManualDoc(ar.id, { title: 'AR 软件实现设计文档', content: '# AR 软件实现设计文档\n\n实现方案与验证计划。'.repeat(20) });
    domain.submitTaskReview(design.id, { reviewer: 'pm', outputs: [], by: 'pm', actor: PM });
    const reviewed = await domain.reviewTask(design.id, { decision: 'approve', user: PM });
    assert.equal(reviewed.design, true);
    assert.equal(statusOf(domain, ar.id), 'coding');

    const code = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 编码实现', executorId: 'opencode', actor: PM,
    });
    assert.equal(code.kind, 'ar-code');
  } finally {
    domain.close?.();
  }
});

test('AR 软件实现设计审核通过后自动启动编码作业', async () => {
  const { domain, ar } = setup();
  try {
    const designAgent = domain.store.putAgent({
      id: 'agent-design', projectId: P, name: '设计智能体', executorId: 'dsh',
      model: null, systemPrompt: '设计', skills: [], enabled: true,
    });
    const codeAgent = domain.store.putAgent({
      id: 'agent-code', projectId: P, name: '代码开发智能体', executorId: 'dsh',
      model: null, systemPrompt: '实现当前 AR 的代码', skills: [], enabled: true,
    });
    const design = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 软件实现设计',
      kind: 'ar-design', agentId: designAgent.id, executorId: 'dsh', actor: PM,
    });
    domain.store.addMessage({ taskId: design.id, role: 'agent', author: '设计智能体', content: '设计完成' });
    domain.saveManualDoc(ar.id, { title: 'AR 软件实现设计文档', content: '# 设计\n\n实现方案与验证计划。'.repeat(20) });
    domain.submitTaskReview(design.id, { reviewer: 'pm', outputs: [], by: 'pm', actor: PM });
    const reviewed = await domain.reviewTask(design.id, { decision: 'approve', user: PM });

    assert.ok(reviewed.codeJobId, 'AR 软件实现设计审核通过后应自动启动编码作业');
    assert.equal(statusOf(domain, ar.id), 'coding');
    await new Promise((r) => setTimeout(r, 80));
    const codeTask = domain.listTasks(P).find((t) => t.requirementId === ar.id && t.kind === 'ar-code');
    assert.ok(codeTask, '自动编码作业应创建 ar-code 任务');
    assert.equal(codeTask.agentId, codeAgent.id, '应优先使用代码开发智能体');
  } finally {
    domain.close?.();
  }
});

test('编码任务按代码差异生成代码变更说明', async () => {
  const { domain, ar } = setup();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-ar-code-'));
  try {
    fs.mkdirSync(path.join(root, 'dev', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dev', 'src', 'a.js'), 'export const value = 1;\n');
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: root, stdio: 'ignore' });
    domain.setProjectWorkspace(P, { workspacePath: root });

    domain.saveManualDoc(ar.id, { title: 'AR 软件实现设计文档', content: '# 设计\n\n实现方案。'.repeat(20) });
    const design2 = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 软件实现设计', executorId: 'opencode', actor: PM,
    });
    domain.store.putTask({ ...design2, state: 'done', reviewState: 'approved' });
    const code = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 编码实现', executorId: 'opencode', actor: PM,
    });
    fs.writeFileSync(path.join(root, 'dev', 'src', 'a.js'), 'export const value = 2;\n');
    fs.writeFileSync(path.join(root, 'dev', 'src', 'b.js'), 'export const added = true;\n');
    const generated = await domain.generateRequirementDoc(ar.id, { taskId: code.id, by: 'pm' });
    assert.equal(generated.source, 'code-change');
    assert.equal(generated.doc.docType, 'code-change');
    assert.match(generated.doc.content, /代码修改路径/);
    assert.match(generated.doc.content, /dev\/src\/a\.js/);
    assert.match(generated.doc.content, /与上一版本的差异点/);
    assert.match(generated.doc.content, /-export const value = 1/);
    assert.match(generated.doc.content, /\+export const value = 2/);
    assert.match(generated.doc.content, /dev\/src\/b\.js/);
    assert.match(generated.doc.content, /\+export const added = true/);
  } finally {
    domain.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
