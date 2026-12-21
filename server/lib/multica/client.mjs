/**
 * Multica 适配器（ADR-026）。
 *
 * 定位：Multica 是**执行与协作底座**（Agent 池、运行时、任务看板、运行日志、IM 通知），
 * 本平台是**工程交付流程层**（需求树、验收标准、门禁、阶段门、台账、度量）。两者通过此适配器对接。
 *
 * 通道选择：**优先 CLI**（`multica issue create/assign/comment/status/runs`，命令语法来自官方文档），
 * REST 端点待真机确认后再启用——宁可显式"未验证"，也不猜路径。
 *
 * 安全默认：`allowExec=false` 时只返回将要执行的命令，不启动子进程。
 */
import { spawnSync } from 'node:child_process';

const TIMEOUT = 20000;

export function createMulticaClient({ bin = 'multica', allowExec = false, workspaceSlug = '' } = {}) {
  const base = ['--workspace-id', workspaceSlug].filter(Boolean);

  function run(args, { input } = {}) {
    if (!allowExec) {
      return {
        status: 'dry-run',
        detail: {
          command: [bin, ...args].join(' '),
          stdin: input ? `${input.slice(0, 120)}${input.length > 120 ? '…' : ''}` : undefined,
          note: '未开启真实执行（RDP_MULTICA_ALLOW_EXEC!=1）：命令已生成但未运行',
        },
      };
    }
    const r = spawnSync(bin, args, { encoding: 'utf8', timeout: TIMEOUT, input, windowsHide: true, shell: false });
    if (r.error) return { status: 'failed', detail: { error: r.error.message, args } };
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
    return { status: r.status === 0 ? 'ok' : 'failed', detail: { exitCode: r.status, output: out.slice(-4000) } };
  }

  return {
    bin,
    allowExec,

    health() {
      if (!allowExec) {
        return { configured: true, reachable: 'unknown', mode: 'dry-run', reason: '未开启真实执行，无法探测 multica CLI' };
      }
      const r = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 8000, windowsHide: true, shell: false });
      if (r.error) return { configured: true, reachable: false, mode: 'cli', reason: r.error.code === 'ENOENT' ? `未安装（${bin} 不在 PATH）` : r.error.message };
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n')[0];
      return { configured: true, reachable: r.status === 0, mode: 'cli', version: out.slice(0, 120) };
    },

    /** 建任务：标题带需求号，描述放验收标准（平台的 SR/AR → Multica issue） */
    createIssue({ title, description, project }) {
      const args = ['issue', 'create', '--title', title];
      if (project) args.push('--project', project);
      args.push('--description-stdin');
      return run(args, { input: description ?? '' });
    },

    assign(issueId, to) {
      return run(['issue', 'assign', issueId, '--to', to]);
    },

    comment(issueId, content) {
      return run(['issue', 'comment', 'add', issueId, '--content-stdin'], { input: content ?? '' });
    },

    setStatus(issueId, status) {
      return run(['issue', 'status', issueId, status]);
    },

    listRuns(issueId) {
      return run(['issue', 'runs', issueId]);
    },
  };
}
