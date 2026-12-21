/**
 * Agent 执行器抽象（架构图 L1 的落地）。
 *
 * 平台只依赖这份契约，不依赖某一家工具：
 *   DSH / opencode / Claude Code / Codex 都是"执行器实现"，可并存、可切换、可探活。
 *
 * 契约：
 *   id           唯一标识
 *   name         展示名
 *   kind         'http' | 'cli'
 *   health()     → { reachable, version?, reason? }
 *   capabilities() → { canDiscuss, canDesign, canCode, canTest, streaming }
 *   startTask({ runId, prompt, workspace, phase }) → { status, executorId, detail }
 *
 * 安全默认：CLI 执行器 `dryRun=true` 时只返回将要执行的命令，不真的起进程。
 */
import { spawnSync } from 'node:child_process';

const VERSION_TIMEOUT = 4000;
const TASK_TIMEOUT = 10 * 60 * 1000;

function tryVersion(bin, args = ['--version']) {
  try {
    const r = spawnSync(bin, args, { encoding: 'utf8', timeout: VERSION_TIMEOUT, windowsHide: true, shell: false });
    if (r.error) {
      const code = r.error.code ?? r.error.message;
      return { reachable: false, reason: code === 'ENOENT' ? `未安装（${bin} 不在 PATH）` : String(code) };
    }
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n')[0];
    if (r.status !== 0) return { reachable: false, reason: out || `退出码 ${r.status}` };
    return { reachable: true, version: out.slice(0, 120) };
  } catch (e) {
    return { reachable: false, reason: e.message };
  }
}

/** CLI 型执行器：把"一次作业"翻译成一次子进程调用 */
export function createCliExecutor(def, { allowExecute = false, workspaceRoot }) {
  const { id, name, bin, taskArgs = [], healthArgs } = def;
  return {
    id,
    name,
    kind: 'cli',
    bin,
    dryRun: !allowExecute,
    capabilities: () => def.capabilities ?? { canDiscuss: true, canDesign: true, canCode: true, canTest: true, streaming: false },
    health: () => tryVersion(bin, healthArgs ?? ['--version']),
    async startTask({ runId, prompt, workspace, phase }) {
      const args = taskArgs.map((a) => String(a).replace('{prompt}', prompt ?? '').replace('{phase}', phase ?? ''));
      const cwd = workspace ?? workspaceRoot ?? process.cwd();
      if (!allowExecute) {
        return {
          status: 'dry-run',
          executorId: id,
          detail: {
            command: [bin, ...args].join(' '),
            cwd,
            note: '未开启真实执行（RDP_EXECUTOR_ALLOW_EXEC!=1）：命令已生成但未运行',
          },
        };
      }
      const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: TASK_TIMEOUT, windowsHide: true, shell: false });
      if (r.error) return { status: 'failed', executorId: id, detail: { error: r.error.message, cwd } };
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
      return {
        status: r.status === 0 ? 'completed' : 'failed',
        executorId: id,
        detail: { exitCode: r.status, cwd, output: out.slice(-4000), runId },
      };
    },
  };
}

/** HTTP 型执行器：以探活为主，任务下发需要具体 API（未接通时明确返回 not-implemented） */
export function createHttpExecutor(def, { fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  const baseUrl = String(def.baseUrl ?? '').replace(/\/+$/, '');
  return {
    id: def.id,
    name: def.name,
    kind: 'http',
    baseUrl,
    dryRun: true,
    capabilities: () => def.capabilities ?? { canDiscuss: true, canDesign: true, canCode: true, canTest: true, streaming: true },
    async health() {
      if (!baseUrl) return { reachable: false, reason: '未配置 baseUrl' };
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        const res = await fetchImpl(baseUrl, { method: 'GET', signal: ctrl.signal });
        clearTimeout(timer);
        return { reachable: true, version: `HTTP ${res.status}`, baseUrl };
      } catch (e) {
        return { reachable: false, baseUrl, reason: e.name === 'AbortError' ? '超时' : e.message };
      }
    },
    async startTask() {
      return {
        status: 'not-implemented',
        executorId: def.id,
        detail: { reason: 'HTTP 执行器的会话 API 尚未接通（P1）：当前仅探活。CLI 型执行器可直接派发。' },
      };
    },
  };
}

export { tryVersion };
