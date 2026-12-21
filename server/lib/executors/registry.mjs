/**
 * 执行器注册表：按架构图 L1 的"多执行器"形态装配。
 *
 * 默认内置四个：
 *   dsh         HTTP  — 本机 DSH Web 入口（探活；会话 API 待接）
 *   opencode    CLI   — opencode run <prompt>
 *   claude-code CLI   — claude -p <prompt>
 *   codex       CLI   — codex exec <prompt>
 *
 * 全都可以用环境变量覆盖/关闭：
 *   RDP_DSH_BASE_URL         DSH 入口
 *   RDP_EXECUTOR_ALLOW_EXEC  1 才真的起子进程（默认 dry-run）
 *   RDP_EXECUTOR_DISABLE    逗号分隔的 id，禁用某些执行器
 */
import { createCliExecutor, createHttpExecutor } from './base.mjs';

const DEFS = [
  {
    id: 'dsh', name: 'DSH（DeepSeek Harness）', kind: 'http',
    capabilities: { canDiscuss: true, canDesign: true, canCode: true, canTest: true, streaming: true },
  },
  {
    id: 'opencode', name: 'opencode', kind: 'cli', bin: 'opencode',
    taskArgs: ['run', '{prompt}'],
    capabilities: { canDiscuss: true, canDesign: true, canCode: true, canTest: true, streaming: false },
  },
  {
    id: 'claude-code', name: 'Claude Code', kind: 'cli', bin: 'claude',
    taskArgs: ['-p', '{prompt}'],
    capabilities: { canDiscuss: true, canDesign: true, canCode: true, canTest: true, streaming: false },
  },
  {
    id: 'codex', name: 'Codex CLI', kind: 'cli', bin: 'codex',
    taskArgs: ['exec', '{prompt}'],
    capabilities: { canDiscuss: true, canDesign: true, canCode: true, canTest: false, streaming: false },
  },
];

export function createExecutors(config = {}) {
  const disabled = new Set(String(config.disable ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const allowExecute = config.allowExecute === true || config.allowExecute === '1';
  const workspaceRoot = config.workspaceRoot;
  const registry = new Map();

  for (const def of DEFS) {
    if (disabled.has(def.id)) continue;
    const exec = def.kind === 'http'
      ? createHttpExecutor({ ...def, baseUrl: config.dshBaseUrl }, {})
      : createCliExecutor(def, { allowExecute, workspaceRoot });
    registry.set(def.id, exec);
  }

  return {
    allowExecute,
    get: (id) => registry.get(id) ?? null,
    list: () => [...registry.values()].map((e) => ({
      id: e.id, name: e.name, kind: e.kind, dryRun: e.dryRun,
      endpoint: e.kind === 'http' ? e.baseUrl : (e.bin ?? null),
      capabilities: e.capabilities(),
    })),
    async healthAll() {
      const out = [];
      for (const e of registry.values()) {
        const h = await e.health();
        out.push({ id: e.id, name: e.name, kind: e.kind, dryRun: e.dryRun, ...h });
      }
      return out;
    },
  };
}
