/**
 * 独立 Web 服务的配置（全部走环境变量，不读 DSH profile）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(HERE, '..');
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

const env = process.env;
const dataDir = path.resolve(env.RDP_DATA_DIR ?? path.join(SERVER_ROOT, 'data'));

export const config = {
  /** 监听地址：默认只听本机 */
  host: env.RDP_HOST ?? '127.0.0.1',
  port: Number(env.RDP_PORT ?? 8787),

  /** 数据目录（SQLite 库 + 上传/附件） */
  dataDir,

  /** 任务工作树根目录（AR 编码任务隔离用；默认放在数据目录下，不污染代码仓库） */
  worktreeRoot: path.resolve(env.RDP_WORKTREE_ROOT ?? path.join(dataDir, 'worktrees')),

  /** DSH 执行引擎地址（Web GUI 暴露的 HTTP 入口） */
  dshBaseUrl: env.RDP_DSH_BASE_URL ?? 'http://127.0.0.1:59315',
  dshToken: env.RDP_DSH_TOKEN ?? '',

  /** 初始管理员口令（仅首次建库用；生产必须改） */
  bootstrapAdminPassword: env.RDP_ADMIN_PASSWORD ?? 'rdp-admin-2026',

  /** 会话有效期（秒） */
  sessionTtl: Number(env.RDP_SESSION_TTL ?? 8 * 60 * 60),
  cookieName: 'rdp_sid',

  /** 静态前端目录 */
  webDir: path.join(SERVER_ROOT, 'web'),

  /** 执行器：真实执行开关、禁用列表、工作目录（架构图 L1） */
  executorAllowExec: env.RDP_EXECUTOR_ALLOW_EXEC === '1',
  executorDisable: env.RDP_EXECUTOR_DISABLE ?? '',
  workspaceRoot: path.resolve(env.RDP_WORKSPACE_ROOT ?? REPO_ROOT),

  /** 客户侧入口（ADR-027）：设置后 /portal 才能提交；留空则入口关闭 */
  portalToken: env.RDP_PORTAL_TOKEN ?? '',

  /** 作业执行：单任务超时与单次运行日志上限（长任务不能撑爆库） */
  // 0 = 不限制（批量大工程作业可能跑很久）
  taskTimeoutMs: Number(env.RDP_TASK_TIMEOUT_MS ?? 0),
  // 空闲看门狗：总时长不限；连续无输出超过此时间才判定卡死（0 关闭）
  turnIdleTimeoutMs: Number(env.RDP_TURN_IDLE_TIMEOUT_MS ?? 15 * 60 * 1000),
  maxLogLines: Number(env.RDP_MAX_LOG_LINES ?? 2000),

  /** Multica 对接（ADR-026）：执行与协作底座 */
  multicaBin: env.RDP_MULTICA_BIN ?? 'multica',
  multicaAllowExec: env.RDP_MULTICA_ALLOW_EXEC === '1',
  multicaWorkspace: env.RDP_MULTICA_WORKSPACE ?? '',

  /**
   * 执行器真实可执行文件（ADR-027）。
   * Windows 上 npm 全局包只有 .cmd/.ps1 垫片，Node spawn 不解析 → 需要显式指向 .exe。
   * 未配置时把空串交给 resolveBin，由它按 PATH 探测。
   */
  executorBins: (() => {
    const appData = env.APPDATA ?? '';
    const opencodeExe = appData
      ? path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
      : '';
    const probed = opencodeExe && fs.existsSync(opencodeExe) ? opencodeExe : '';
    return {
      opencode: env.RDP_OPENCODE_BIN ?? probed,
      'claude-code': env.RDP_CLAUDE_BIN ?? '',
      codex: env.RDP_CODEX_BIN ?? '',
      dsh: env.RDP_DSH_BIN ?? '',
    };
  })(),
};

export function dbPath() {
  return path.join(config.dataDir, 'platform.db');
}

export function ensureDataDir() {
  // 由调用方（main / seed）负责 mkdir，避免模块导入即写盘
  return config.dataDir;
}

/** 作业模板目录（仓库内 work-templates） */
export const templatesDir = path.join(REPO_ROOT, 'work-templates');
