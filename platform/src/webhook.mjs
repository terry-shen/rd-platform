/**
 * GitHub Webhook 接入：签名校验 → 归一化 → 映射到 Run 事件。
 *
 * 纯逻辑（可离线单测），HTTP 端点由宿主/网关负责转发（P1）。
 * 默认**不做任何状态变更的假设**：只有在 canTransition 允许时才推进，
 * 否则返回 ignored 并说明原因——外部事件不能污染状态机。
 */
import crypto from 'node:crypto';

/** 常量时间比较 HMAC-SHA256 签名（形如 sha256=abc...） */
export function verifySignature({ secret, body, signature }) {
  if (!secret) return { ok: true, skipped: true, reason: '未配置 secret，跳过校验（仅限本地）' };
  if (!signature) return { ok: false, reason: '缺少 X-Hub-Signature-256' };
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(body ?? '').digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  if (a.length !== b.length) return { ok: false, reason: '签名长度不符' };
  return crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: '签名不匹配' };
}

/** 从 headers 里取事件类型与投递 id（大小写不敏感） */
export function parseHeaders(headers = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[String(k).toLowerCase()] = v;
  return {
    event: lower['x-github-event'] ?? null,
    deliveryId: lower['x-github-delivery'] ?? null,
    signature: lower['x-hub-signature-256'] ?? null,
  };
}

/**
 * 归一化事件。
 * @returns {{kind:string, pr?:object, branch?:string, sha?:string, ci?:object}|null}
 */
export function normalizeEvent({ event, payload }) {
  if (event === 'pull_request' && payload?.pull_request) {
    const pr = payload.pull_request;
    return {
      kind: pr.merged ? 'pr.merged' : pr.state === 'closed' ? 'pr.closed' : 'pr.opened',
      pr: {
        number: pr.number, state: pr.state, merged: Boolean(pr.merged), draft: Boolean(pr.draft),
        branch: pr.head?.ref ?? null, sha: pr.head?.sha ?? null,
      },
      branch: pr.head?.ref ?? null,
      sha: pr.head?.sha ?? null,
    };
  }
  if (event === 'check_suite' && payload?.check_suite) {
    const cs = payload.check_suite;
    return {
      kind: 'ci.completed',
      ci: { conclusion: cs.conclusion ?? null, status: cs.status ?? null, headBranch: cs.head_branch ?? null, sha: cs.head_sha ?? null },
      branch: cs.head_branch ?? null,
      sha: cs.head_sha ?? null,
    };
  }
  if (event === 'push' && payload) {
    return { kind: 'push.received', branch: String(payload.ref ?? '').replace('refs/heads/', ''), sha: payload.after ?? null };
  }
  return null;
}

/**
 * 归一化事件 → 建议的 Run 事件序列。
 * @returns {{events:string[], effect:string, reason:string}}
 */
export function planActions(norm) {
  if (!norm) return { events: [], effect: 'ignore', reason: '不支持的事件类型' };
  switch (norm.kind) {
    case 'pr.opened':
      return { events: ['artifacts.ready'], effect: 'advance', reason: 'PR 已创建：产物就绪' };
    case 'pr.merged':
      return { events: ['review.approve', 'gate.pass'], effect: 'advance', reason: 'PR 已合并：评审通过且合入门禁通过' };
    case 'pr.closed':
      return { events: ['review.reject'], effect: 'advance', reason: 'PR 被关闭：打回修改' };
    case 'ci.completed':
      return norm.ci?.conclusion === 'failure'
        ? { events: [], effect: 'advisory', reason: 'CI 失败：记录但不自动改 Run 状态（由人工或门禁判定）' }
        : { events: [], effect: 'ignore', reason: `CI ${norm.ci?.conclusion ?? 'unknown'}：无需推进` };
    case 'push.received':
      return { events: [], effect: 'ignore', reason: '推送事件已由平台侧记录，无需处理' };
    default:
      return { events: [], effect: 'ignore', reason: `未覆盖：${norm.kind}` };
  }
}
