/**
 * DSH 适配器：把 DSH 当作"Agent 执行引擎"来调用，而不是运行环境。
 *
 * P0 只做两件事：
 *   1. 探活（服务能否连到 DSH 的 HTTP 入口）
 *   2. 暴露"发起一次 Agent 作业"的接口边界（当前返回 not-implemented，但契约先定死）
 *
 * 之所以先定契约：平台与 DSH 的耦合点必须收敛到一个文件，
 * 换 SDK/换部署形态（headless / ACP / 远程）时只改这里。
 */

export function createDshAdapter({ baseUrl, token = '', timeoutMs = 2000, fetchImpl = globalThis.fetch } = {}) {
  const url = String(baseUrl ?? '').replace(/\/+$/, '');

  async function withTimeout(promise, ms) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`超时 ${ms}ms`)), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    baseUrl: url,

    /** 探活：GET / 能拿到 2xx/3xx 即视为可达（DSH Web GUI 暴露同一端口） */
    async health() {
      if (!url) return { configured: false, reachable: false, reason: '未配置 RDP_DSH_BASE_URL' };
      try {
        const res = await withTimeout(fetchImpl(url, {
          method: 'GET',
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }), timeoutMs);
        return { configured: true, reachable: true, status: res.status, baseUrl: url };
      } catch (e) {
        return { configured: true, reachable: false, baseUrl: url, reason: e.message };
      }
    },

    /**
     * 发起一次 Agent 作业（契约占位）。
     * 真正的实现取决于 DSH 的会话 API：create session → send message → 订阅事件。
     * 目前返回 501 语义，避免"看起来能用其实没接"。
     */
    async startAgentTask() {
      return {
        ok: false,
        code: 'not-implemented',
        reason: 'DSH 会话 API 尚未接通（P1）；平台侧作业、门禁、需求树等能力不受影响',
      };
    },
  };
}
