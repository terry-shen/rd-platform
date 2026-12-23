/**
 * 执行工作区解析与 M0 后端边界。
 *
 * M1 只落地 native 后端；orca 后端预留在 execution_backend 字段里，
 * 后续适配器接上之前遇到 orca 会明确返回 skipped，而不是悄悄跑错目录。
 */
import { ensureTaskWorktree } from './worktree.mjs';

export function defaultWorkspaceMode(task) {
  // 新任务由 createTask 显式写入 worktree；旧任务缺字段时按共享目录兼容
  return task?.workspaceMode ?? 'shared';
}

export function executionBackendForTask(task) {
  return task?.executionBackend ?? 'native';
}

export function resolveTaskWorkspace(task, project) {
  if (task?.worktreePath) return task.worktreePath;
  if (task?.workdir) return task.workdir;
  return project?.workspacePath ?? null;
}

export function workspaceInfoForTask(task, project) {
  return {
    workspaceMode: task?.workspaceMode ?? defaultWorkspaceMode(task),
    executionBackend: executionBackendForTask(task),
    worktreePath: task?.worktreePath ?? null,
    worktreeBranch: task?.worktreeBranch ?? null,
    baseCommit: task?.baseCommit ?? null,
    resolvedWorkspace: resolveTaskWorkspace(task, project),
    projectWorkspace: project?.workspacePath ?? null,
  };
}

/**
 * 需要时准备工作树。返回 { mode, skipped, path?, branch?, reason? }。
 * 目前只有 native backend + workspaceMode=worktree 会真正创建 worktree。
 */
export async function ensureTaskWorkspace({ task, project, worktreeRoot } = {}) {
  if (executionBackendForTask(task) !== 'native') {
    return {
      skipped: true, mode: task?.workspaceMode ?? defaultWorkspaceMode(task),
      reason: `执行后端 ${executionBackendForTask(task)} 尚未接通`,
    };
  }
  if ((task?.workspaceMode ?? defaultWorkspaceMode(task)) !== 'worktree') {
    return { skipped: true, mode: 'shared', reason: '当前任务使用共享工作目录' };
  }
  return ensureTaskWorktree({ task, project, worktreeRoot });
}
