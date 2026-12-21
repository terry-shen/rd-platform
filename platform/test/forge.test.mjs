import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCommitTrailers, prTitle, buildPrBody, ciConclusion,
  normalizePrPayload, suggestedEvents,
} from '../src/forge.mjs';
import { createGitHubForge } from '../src/forge-github.mjs';

const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TPL_DIR = path.join(PLATFORM, '..', 'work-templates');

/* ---------------- 纯逻辑 ---------------- */

test('commit trailer：只取 X-DSH-* 归因字段', () => {
  const msg = [
    'feat: 补校验', '', '一些正文', '',
    'X-DSH-Run-Id: run-1', 'X-DSH-Template: impl.feature@2',
    'X-DSH-Requirement: AR-001', 'Signed-off-by: someone',
  ].join('\n');
  assert.deepEqual(parseCommitTrailers(msg), {
    'X-DSH-Run-Id': 'run-1',
    'X-DSH-Template': 'impl.feature@2',
    'X-DSH-Requirement': 'AR-001',
  });
  assert.deepEqual(parseCommitTrailers(''), {});
});

test('PR 标题：必须带需求号', () => {
  assert.equal(prTitle('AR-001', '补 classId 校验'), '[AR-001] 补 classId 校验');
  assert.equal(prTitle(null, ''), '[NO-REQ] 未命名变更');
});

test('PR 正文：包含需求、门禁、knowledge、PK、归因', () => {
  const body = buildPrBody({
    run: { id: 'run-9', templateId: 'impl.feature', templateVersion: 2, requirementId: 'AR-001', projectId: 'PRJ-1' },
    requirement: { id: 'AR-001', title: '补 classId 归属校验' },
    opts: {
      changeId: '2026-12-14-class-id', summary: '新增 assertSameClass', impact: 'homework 路由',
      rollback: 'revert 本 PR', verify: 'node --test',
      files: ['backend/src/app.mjs', 'backend/test/class.test.mjs'],
      knowledge: ['KB-STD-ROUTE-001'],
      gates: [{ phase: 'pre_push', kind: 'test', status: 'pass' }, { phase: 'post_push', kind: 'human_review', status: 'fail' }],
      pk: { verdict: 'conditional', stats: { accepted: 2, totalClaims: 2, openBlockers: 0 } },
      model: 'deepseek-chat',
    },
  });
  for (const s of ['AR-001', '补 classId 归属校验', '2026-12-14-class-id', '新增 assertSameClass',
    'homework 路由', 'revert 本 PR', 'node --test', 'KB-STD-ROUTE-001',
    'conditional', '2/2', 'run-9', 'impl.feature@2', 'deepseek-chat', 'PRJ-1']) {
    assert.ok(body.includes(s), `正文缺少：${s}`);
  }
  assert.match(body, /\| pre_push \| test \| ✅ pass \|/);
  assert.match(body, /❌ fail/);
});

test('CI 收敛：pass / fail / pending / none', () => {
  assert.equal(ciConclusion([]).state, 'none');
  assert.equal(ciConclusion([{ name: 'a', status: 'completed', conclusion: 'success' },
    { name: 'b', status: 'completed', conclusion: 'skipped' }]).state, 'pass');
  const fail = ciConclusion([{ name: 'a', status: 'completed', conclusion: 'success' },
    { name: 'b', status: 'completed', conclusion: 'failure' }]);
  assert.equal(fail.state, 'fail');
  assert.deepEqual(fail.failing, ['b']);
  const pending = ciConclusion([{ name: 'a', status: 'in_progress' }]);
  assert.equal(pending.state, 'pending');
  assert.deepEqual(pending.pending, ['a']);
});

test('PR 状态 → Run 事件建议', () => {
  assert.deepEqual(suggestedEvents({ state: 'open' }).events, ['artifacts.ready']);
  assert.deepEqual(suggestedEvents({ state: 'closed', merged: true }).events, ['review.approve', 'gate.pass']);
  assert.deepEqual(suggestedEvents({ state: 'closed', merged: false }).events, ['review.reject']);
  assert.deepEqual(suggestedEvents({}).events, []);
});

test('webhook 归一化', () => {
  const pr = normalizePrPayload({
    pull_request: { number: 11, title: '[AR-001] x', state: 'closed', merged: true, draft: false,
      html_url: 'https://x/11', head: { ref: 'feat/a', sha: 'abc' }, base: { ref: 'main' }, user: { login: 'bot' } },
  });
  assert.equal(pr.number, 11);
  assert.equal(pr.merged, true);
  assert.equal(pr.head, 'feat/a');
  assert.equal(pr.author, 'bot');
});

/* ---------------- Forge 适配层 ---------------- */

const fakeTransport = (log, responder) => async (req) => {
  log.push(req);
  return responder(req);
};

test('forge：默认禁网（allowNetwork=false，无 transport 时直接拒绝）', async () => {
  const f = createGitHubForge({ owner: 'o', repo: 'r' });
  await assert.rejects(() => f.getPullRequest(1), /网络调用被禁用/);
});

test('forge：创建 PR 走 POST /pulls，返回归一化结果', async () => {
  const log = [];
  const f = createGitHubForge({
    owner: 'terry-shen', repo: 'sms', transport: fakeTransport(log, () => ({
      status: 201, json: { number: 12, html_url: 'https://x/12', draft: true, state: 'open' },
    })),
  });
  const pr = await f.createPullRequest({ head: 'feat/a', base: 'main', title: 't', body: 'b' });
  assert.equal(pr.number, 12);
  assert.equal(pr.draft, true);
  assert.equal(log[0].method, 'POST');
  assert.equal(log[0].path, '/repos/terry-shen/sms/pulls');
  assert.equal(log[0].body.head, 'feat/a');
});

test('forge：HTTP 非 2xx 抛错并带状态码', async () => {
  const f = createGitHubForge({
    owner: 'o', repo: 'r',
    transport: async () => ({ status: 422, json: { message: 'Validation Failed' } }),
  });
  await assert.rejects(() => f.getPullRequest(1), (e) => e.status === 422 && /Validation Failed/.test(e.message));
});

test('forge：check-runs 归一化', async () => {
  const f = createGitHubForge({
    owner: 'o', repo: 'r',
    transport: async () => ({ status: 200, json: { check_runs: [
      { name: 'backend', status: 'completed', conclusion: 'success' },
      { name: 'frontend', status: 'in_progress', conclusion: null },
    ] } }),
  });
  const checks = await f.listCheckRuns('abc');
  assert.deepEqual(checks[0], { name: 'backend', status: 'completed', conclusion: 'success' });
  assert.equal(checks[1].conclusion, undefined);
});
