import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatchJob, batchView, finalizeBatch, BATCH_RETENTION_MS } from '../lib/batch.mjs';

test('批量作业项带阶段与起止时间，完成后仍可回看（不被 30 分钟清理）', () => {
  const job = createBatchJob({
    projectId: 'PRJ-P', actor: '004', agentId: 'a', agentName: '设计智能体', skills: ['x'],
  requirements: [{ id: 'PRJ-P~RR-001', code: 'RR-001', level: 'RR', title: '原始需求' }],
  });
  const item = job.items[0];
  assert.equal(item.stage, null);
  assert.equal(item.startedAt, null);

  // 执行中的阶段（看板/进度弹窗据此显示 讨论中/生成文档/抽取清单/提交审核）
  item.status = 'running';
  item.stage = 'discussing';
  item.startedAt = Date.now();
  const view = batchView(job);
  assert.equal(view.items[0].stage, 'discussing');
  assert.equal(view.actor, '004');
  assert.equal(view.agentName, '设计智能体');
  assert.equal(view.finishedAt, null);
  assert.ok(view.startedAt > 0);

  item.status = 'done';
  item.stage = 'done';
  item.finishedAt = Date.now();
  finalizeBatch(job);
  const done = batchView(job);
  assert.equal(done.status, 'done');
  assert.ok(done.finishedAt > 0);
  assert.ok(BATCH_RETENTION_MS >= 24 * 60 * 60 * 1000, '完成后至少保留 24 小时供看板回看');
});
