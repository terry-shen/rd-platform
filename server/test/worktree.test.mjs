import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDomain } from '../lib/domain.mjs';

const PM = { username: 'pm', role: 'pm' };
const P = 'PRJ-WORKTREE';

function setup({ git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-wt-repo-'));
  const worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-wt-root-'));
  if (git) {
    fs.mkdirSync(path.join(root, 'dev', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dev', 'src', 'a.js'), 'export const value = 1;\n');
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: root, stdio: 'ignore' });
  }
  const domain = createDomain({ worktreeRoot });
  domain.createProject({ id: P, name: '工作树测试', manager: 'pm' });
  domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
  if (git) domain.setProjectWorkspace(P, { workspacePath: root });
  const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '原始需求' });
  const ir = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '初始需求' });
  const sr = domain.createRequirement({ projectId: P, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: '可测' });
  const ar = domain.createRequirement({ projectId: P, level: 'AR', parentId: sr.id, title: '功能模块', acceptance: '用例通过' });
  domain.saveManualDoc(ar.id, { title: 'AR 软件实现设计文档', content: '# 设计\n\n实现方案。'.repeat(20) });
  const design = domain.createTask({
    projectId: P, requirementId: ar.id, title: 'AR 软件实现设计',
    kind: 'ar-design', executorId: 'opencode', actor: PM,
  });
  domain.store.putTask({ ...design, state: 'done', reviewState: 'approved' });
  return { domain, root, worktreeRoot, ar };
}

test('AR 编码任务创建独立 worktree，代码变更与 AR 实现关联使用该工作树', async () => {
  const { domain, root, worktreeRoot, ar } = setup();
  try {
    const designTask = domain.store.listTasks(P).find((t) => t.kind === 'ar-design');
    assert.equal(designTask.workspaceMode, 'shared');
    const code = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 编码实现',
      kind: 'ar-code', executorId: 'opencode', actor: PM,
    });
    assert.equal(code.workspaceMode, 'worktree');
    const info = await domain.ensureTaskWorkspace(code.id);
    assert.equal(info.workspaceMode, 'worktree');
    assert.equal(info.worktreeBranch, `rdp/${code.id}`);
    assert.ok(info.worktreePath?.startsWith(path.resolve(worktreeRoot)));
    assert.ok(fs.existsSync(path.join(info.worktreePath, 'dev', 'src', 'a.js')));
    assert.equal(domain.resolveTaskCwd(domain.store.getTask(code.id)), info.worktreePath);
    assert.equal(domain.taskWorkspaceInfo(code.id).worktreePath, info.worktreePath);
    const contextFile = path.join(
      path.dirname(info.worktreePath), `${path.basename(info.worktreePath)}.context`, 'ar-software-design.md',
    );
    assert.ok(fs.existsSync(contextFile), '已审核的 AR 设计应同步到工作树旁只读上下文');
    assert.match(fs.readFileSync(contextFile, 'utf8'), /实现方案/);

    const messageCount = domain.taskMessages(code.id).length;
    const again = await domain.ensureTaskWorkspace(code.id);
    assert.equal(again.worktreePath, info.worktreePath);
    assert.equal(domain.taskMessages(code.id).length, messageCount, '重复准备不应重复提示');

    // 项目共享目录的改动不应该进入工作树的代码变更说明
    fs.writeFileSync(path.join(root, 'dev', 'src', 'a.js'), 'export const value = 2;\n');
    fs.writeFileSync(path.join(info.worktreePath, 'dev', 'src', 'a.js'), 'export const value = 3;\n');
    const generated = await domain.generateRequirementDoc(ar.id, { taskId: code.id, by: 'pm' });
    assert.match(generated.doc.content, /\+export const value = 3/);
    assert.doesNotMatch(generated.doc.content, /\+export const value = 2/);

    const archived = await domain.archiveArImplementation({
      task: domain.store.getTask(code.id),
      parent: ar,
      by: 'pm',
    });
    assert.ok(archived.files.includes('dev/src/a.js'));
    const state = await domain.computeArState(ar.id);
    assert.equal(state.status, 'implemented');
  } finally {
    domain.close?.();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(worktreeRoot, { recursive: true, force: true });
  }
});

test('非 Git 项目明确降级为共享目录', async () => {
  const { domain, root, worktreeRoot, ar } = setup({ git: false });
  try {
    const code = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 编码实现',
      kind: 'ar-code', executorId: 'opencode', actor: PM,
    });
    const info = await domain.ensureTaskWorkspace(code.id);
    assert.equal(info.workspaceMode, 'shared');
    assert.equal(info.worktreePath, null);
    const updated = domain.store.getTask(code.id);
    assert.equal(updated.workspaceMode, 'shared');
    assert.match(domain.taskMessages(code.id).map((m) => m.content).join('\n'), /降级为共享工作目录/);
  } finally {
    domain.close?.();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(worktreeRoot, { recursive: true, force: true });
  }
});
