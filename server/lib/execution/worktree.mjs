/**
 * 任务级 Git 工作树。
 *
 * 这里只做 git 本身的事，不依赖 store / domain：
 *   - 一个 AR 编码任务一个 worktree + 一个 rdp/<taskId> 分支；
 *   - 项目操作空间不是 Git 仓库、或没有操作空间时，返回 skipped，由调用方降级；
 *   - 已存在的工作树只做校验后复用，绝不自动 reset / 删除已有代码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function isGitWorkspace(root) {
  return Boolean(root) && fs.existsSync(path.join(root, '.git'));
}

export function safeSegment(value) {
  const s = String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_');
  return !s || s === '.' || s === '..' ? '_' : s;
}

function insideRoot(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function worktreePathFor({ worktreeRoot, projectId, taskId }) {
  if (!worktreeRoot) throw new Error('未配置 worktreeRoot');
  const root = path.resolve(worktreeRoot);
  const target = path.resolve(root, safeSegment(projectId), safeSegment(taskId));
  if (!insideRoot(root, target)) throw new Error('工作树路径越界');
  return target;
}

async function runGit(args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (e) {
    return {
      ok: false,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
      code: e.code,
    };
  }
}

async function headOf(repoRoot) {
  const r = await runGit(['rev-parse', 'HEAD'], repoRoot);
  return r.ok ? r.stdout.trim() : null;
}

/**
 * 确保任务有独立工作树。非 Git 项目返回 { skipped: true, mode: 'shared' }。
 * 其它错误（路径被占用、分支冲突、git 失败）抛异常，不静默回退到共享目录。
 */
export async function ensureTaskWorktree({ task, project, worktreeRoot } = {}) {
  const repoRoot = project?.workspacePath ? path.resolve(project.workspacePath) : null;
  if (!repoRoot) {
    return { skipped: true, mode: 'shared', reason: '项目还没有绑定操作空间' };
  }
  if (!isGitWorkspace(repoRoot)) {
    return { skipped: true, mode: 'shared', reason: '项目操作空间不是 Git 仓库' };
  }
  if (!task?.id) throw new Error('任务 id 为空，无法创建工作树');

  const root = path.resolve(worktreeRoot ?? path.join(path.dirname(repoRoot), '.rdp-worktrees'));
  const branch = task.worktreeBranch || `rdp/${safeSegment(task.id)}`;
  const target = task.worktreePath
    ? path.resolve(task.worktreePath)
    : worktreePathFor({ worktreeRoot: root, projectId: project.id, taskId: task.id });
  if (!insideRoot(root, target)) throw new Error(`工作树路径越界：${target}`);

  if (fs.existsSync(target)) {
    if (!fs.existsSync(path.join(target, '.git'))) {
      throw new Error(`工作树目录已存在，但不是 Git 工作树：${target}`);
    }
    const current = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], target);
    if (!current.ok) throw new Error(`读取工作树分支失败：${current.stderr || current.stdout}`);
    if (current.stdout.trim() !== branch) {
      throw new Error(`工作树分支不匹配：期望 ${branch}，实际 ${current.stdout.trim()}`);
    }
    return {
      mode: 'worktree', skipped: false, path: target, branch,
      baseCommit: task.baseCommit ?? (await headOf(target)), created: false, reused: true,
    };
  }

  const baseCommit = task.baseCommit ?? (await headOf(repoRoot));
  if (!baseCommit) {
    return { skipped: true, mode: 'shared', reason: 'Git 仓库还没有提交，无法创建工作树' };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });

  const branchExists = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot);
  const args = branchExists.ok
    ? ['worktree', 'add', target, branch]
    : ['worktree', 'add', '-b', branch, target, baseCommit];
  const added = await runGit(args, repoRoot);
  if (!added.ok) {
    throw new Error(`创建 Git 工作树失败：${(added.stderr || added.stdout || '').trim() || 'git 返回非零'}`);
  }
  return {
    mode: 'worktree', skipped: false, path: target, branch, baseCommit,
    created: true, reused: false,
  };
}
