/**
 * GitHub Forge 适配层：只做 HTTP 调用与错误归一，不做业务判断。
 *
 * 安全默认：`allowNetwork=false` 时**不发起任何网络请求**（与 push 的 dry-run 一致）。
 * 测试通过注入 `transport` 跑通全部分支，不需要网络与 token。
 */
export function createGitHubForge(options = {}) {
  const {
    owner, repo, token,
    apiBase = 'https://api.github.com',
    allowNetwork = false,
    transport,
  } = options;

  if (!owner || !repo) throw new Error('forge 需要 owner 与 repo');

  async function request(method, pathname, body) {
    if (typeof transport === 'function') {
      const r = await transport({ method, path: pathname, body, apiBase });
      return normalizeResponse(r, `${method} ${pathname}`);
    }
    if (!allowNetwork) {
      throw new Error(`网络调用被禁用（allowNetwork=false）：${method} ${pathname}`);
    }
    if (typeof fetch !== 'function') throw new Error('当前运行时不支持 fetch');
    const res = await fetch(`${apiBase}${pathname}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'x-github-api-version': '2022-11-28',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return normalizeResponse({ status: res.status, json }, `${method} ${pathname}`);
  }

  function normalizeResponse(r, what) {
    const status = r?.status ?? 0;
    if (status < 200 || status >= 300) {
      const msg = r?.json?.message ?? r?.json?.raw ?? 'unknown error';
      const err = new Error(`${what} 失败（HTTP ${status}）：${msg}`);
      err.status = status;
      throw err;
    }
    return r?.json ?? null;
  }

  const repoPath = `/repos/${owner}/${repo}`;

  return {
    owner, repo, kind: 'github', allowNetwork,

    async createPullRequest({ head, base = 'main', title, body, draft = true }) {
      const pr = await request('POST', `${repoPath}/pulls`, { head, base, title, body, draft });
      return { number: pr.number, url: pr.html_url, draft: Boolean(pr.draft), state: pr.state };
    },

    async getPullRequest(number) {
      const pr = await request('GET', `${repoPath}/pulls/${number}`);
      return {
        number: pr.number, title: pr.title, state: pr.state, merged: Boolean(pr.merged),
        draft: Boolean(pr.draft), url: pr.html_url, head: pr.head?.ref, sha: pr.head?.sha,
        base: pr.base?.ref, author: pr.user?.login,
      };
    },

    async listCheckRuns(ref) {
      const data = await request('GET', `${repoPath}/commits/${ref}/check-runs`);
      return (data?.check_runs ?? []).map((c) => ({
        name: c.name, status: c.status, conclusion: c.conclusion ?? undefined,
      }));
    },

    async comment(number, body) {
      const c = await request('POST', `${repoPath}/issues/${number}/comments`, { body });
      return { id: c.id, url: c.html_url };
    },

    async merge(number, { method = 'merge', commitTitle } = {}) {
      const r = await request('PUT', `${repoPath}/pulls/${number}/merge`, { merge_method: method, commit_title: commitTitle });
      return { merged: Boolean(r.merged), sha: r.sha, message: r.message };
    },
  };
}
