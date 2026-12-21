/**
 * 批量作业：把一个需求列表按顺序跑完「开作业 → 讨论 → 生成文档 → 抽清单」。
 *
 * 这里只放纯结构逻辑（job 形状、状态推进、汇总），真正的模型调用与落库由 domain 注入。
 * 设计取舍：job 存内存，不落库——批量是几百秒的事，服务重启就该重来。
 */

// 执行中的批次不清理；跑完后再保留 24 小时，供作业看板回看结果
export const BATCH_RETENTION_MS = 24 * 60 * 60 * 1000;
export const BATCH_ITEM_STATES = ['pending', 'running', 'done', 'failed', 'skipped'];

export const BATCH_STATE_LABEL = {
  pending: '待执行',
  running: '执行中',
  done: '成功',
  failed: '失败',
  skipped: '已跳过',
};

/** 建一个批量作业骨架 */
export function createBatchJob({ projectId, actor, agentId, agentName, skills, requirements }) {
  const jobId = `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    jobId,
    projectId: projectId ?? null,
    actor: actor ?? null,
    agentId: agentId ?? null,
    agentName: agentName ?? null,
    skills: skills ?? [],
    items: requirements.map((r) => ({
      requirementId: r.id,
      code: r.code ?? r.id,
      level: r.level,
      title: r.title,
      status: 'pending',
      stage: null,
      startedAt: null,
      finishedAt: null,
      taskId: null,
      docVersion: null,
      outputCount: 0,
      error: null,
      durationMs: 0,
    })),
    status: 'running',
    cancelRequested: false,
    currentIndex: -1,
    startedAt: Date.now(),
    finishedAt: null,
  };
}

/** 汇总计数 */
export function batchSummary(job) {
  const counts = { pending: 0, running: 0, done: 0, failed: 0, skipped: 0 };
  for (const it of job.items) counts[it.status] = (counts[it.status] ?? 0) + 1;
  return {
    total: job.items.length,
    ...counts,
    finished: counts.done + counts.failed + counts.skipped,
    percent: job.items.length ? Math.round(((counts.done + counts.failed + counts.skipped) / job.items.length) * 100) : 0,
  };
}

/** 对外暴露的作业视图（轮询用） */
export function batchView(job) {
  return {
    jobId: job.jobId,
    status: job.status,
    actor: job.actor,
    agentName: job.agentName,
    skills: job.skills,
    currentIndex: job.currentIndex,
    current: job.currentIndex >= 0 ? job.items[job.currentIndex] ?? null : null,
    items: job.items,
    summary: batchSummary(job),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
  };
}

/** 收尾：根据各条状态决定整体状态 */
export function finalizeBatch(job) {
  const s = batchSummary(job);
  job.finishedAt = Date.now();
  if (s.done === 0 && s.failed > 0) job.status = 'failed';
  else if (s.failed > 0) job.status = 'partial';
  else if (job.cancelRequested) job.status = 'cancelled';
  else job.status = 'done';
  return job;
}

/** 该不该停：取消请求或已到最后 */
export function shouldStop(job) {
  return Boolean(job.cancelRequested);
}
