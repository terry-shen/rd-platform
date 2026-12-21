import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySignature, parseHeaders, normalizeEvent, planActions } from '../src/webhook.mjs';

const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'shhh';
const sign = (body, secret = SECRET) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

const prBody = (over = {}) => JSON.stringify({
  action: 'closed',
  pull_request: {
    number: 31, title: '[AR-7] x', state: 'closed', merged: true, draft: false,
    html_url: 'https://x/31',
    head: { ref: 'feat/ar-007-x', sha: 'abc' },
    base: { ref: 'main' },
    ...over,
  },
});

/* ---------------- 签名与归一化 ---------------- */

test('签名：正确通过、错误拒绝、缺 secret 时跳过并标注', () => {
  const body = prBody();
  assert.equal(verifySignature({ secret: SECRET, body, signature: sign(body) }).ok, true);
  assert.equal(verifySignature({ secret: SECRET, body, signature: sign(body, 'other') }).ok, false);
  assert.equal(verifySignature({ secret: SECRET, body, signature: null }).ok, false);
  const skipped = verifySignature({ secret: null, body });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.match(skipped.reason, /跳过校验/);
});

test('headers：大小写不敏感', () => {
  const h = parseHeaders({ 'X-GitHub-Event': 'pull_request', 'x-github-delivery': 'd-1', 'X-Hub-Signature-256': 'sha256=1' });
  assert.equal(h.event, 'pull_request');
  assert.equal(h.deliveryId, 'd-1');
  assert.equal(h.signature, 'sha256=1');
});

test('归一化与动作计划：合并 / 关闭 / 打开 / CI', () => {
  const merged = normalizeEvent({ event: 'pull_request', payload: JSON.parse(prBody()) });
  assert.equal(merged.kind, 'pr.merged');
  assert.equal(merged.branch, 'feat/ar-007-x');
  assert.deepEqual(planActions(merged).events, ['review.approve', 'gate.pass']);

  const closed = normalizeEvent({ event: 'pull_request', payload: { pull_request: { number: 1, state: 'closed', merged: false, head: { ref: 'feat/x' } } } });
  assert.equal(closed.kind, 'pr.closed');
  assert.deepEqual(planActions(closed).events, ['review.reject']);

  const opened = normalizeEvent({ event: 'pull_request', payload: { pull_request: { number: 2, state: 'open', head: { ref: 'feat/y' } } } });
  assert.equal(opened.kind, 'pr.opened');
  assert.deepEqual(planActions(opened).events, ['artifacts.ready']);

  const ciFail = normalizeEvent({ event: 'check_suite', payload: { check_suite: { conclusion: 'failure', status: 'completed', head_branch: 'feat/y' } } });
  assert.equal(ciFail.kind, 'ci.completed');
  const ciPlan = planActions(ciFail);
  assert.equal(ciPlan.effect, 'advisory');
  assert.deepEqual(ciPlan.events, [], 'CI 失败不自动改 Run 状态');

  assert.equal(normalizeEvent({ event: 'ping', payload: {} }), null);
  assert.equal(planActions(null).effect, 'ignore');
});
