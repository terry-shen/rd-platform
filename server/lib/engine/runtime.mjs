/**
 * 作业运行器：把一条 task 变成一次真实进程执行，并把输出流式落库。
 *
 * 设计要点：
 *   - 参数走数组，不经 shell（避免注入）
 *   - stdout / stderr 按行切，逐行回调（写 run_log）
 *   - 超时与取消都要杀**整棵进程树**（Windows 用 taskkill /T）
 *   - 执行器命令是唯一需要"懂某家 CLI"的地方，收敛在 makeCommand
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export const EXECUTOR_COMMANDS = {
  // --auto：自动批准未显式拒绝的权限（否则非交互环境下会卡在权限确认）
  // --standalone：用私有 server，避免依赖后台常驻服务，行为可预测
  opencode: (prompt, model) => ({
    bin: 'opencode',
    args: ['run', '--auto', '--standalone', ...(model ? ['--model', model] : []), prompt],
  }),
  'claude-code': (prompt, model) => ({
    bin: 'claude',
    args: ['-p', prompt, ...(model ? ['--model', model] : [])],
  }),
  codex: (prompt, model) => ({
    bin: 'codex',
    args: ['exec', ...(model ? ['--model', model] : []), prompt],
  }),
};

export function makeCommand({ executorId, prompt, model, binPath }) {
  const factory = EXECUTOR_COMMANDS[executorId];
  if (!factory) {
    const err = new Error(
      executorId === 'dsh'
        ? 'DSH 暂无独立 CLI（当前机器只有桌面端）；请改用 opencode，或后续接 DSH 的 HTTP 会话 API'
        : `未定义的执行器：${executorId}`,
    );
    err.code = 'NO_COMMAND';
    throw err;
  }
  const cmd = factory(prompt, model);
  return binPath ? { ...cmd, bin: binPath } : cmd;
}

/**
 * Windows 上 npm 全局包只有 .cmd/.ps1 垫片，Node 的 spawn 不会解析它们（ENOENT）。
 * 这里按 "显式配置 → PATH 里的 .exe → 同名命令" 的顺序解析真实可执行文件。
 */
export function resolveBin(bin, { explicit, pathEnv = process.env.PATH ?? '' } = {}) {
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of pathEnv.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = `${dir}\\${bin}${ext}`;
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch { /* ignore */ }
    }
  }
  return bin;
}

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch { /* 进程可能已退出 */ }
}

/**
 * 执行一条命令，逐行回调输出。
 * @returns {{exitCode:number|null, signal:string|null, timedOut:boolean, error?:string, durationMs:number}}
 */
export function execute({ command, cwd, timeoutMs = 0, idleTimeoutMs = 0, onLog = () => {}, env, envUnset = [], onSpawn } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      // 有些宿主变量会让子进程行为变形（例：NODE_TEST_CONTEXT 会让 node --test 跳过执行并 exit 0，
      // 等于伪造"全绿"）。需要能显式摘掉。
      const childEnv = { ...process.env, ...(env ?? {}) };
      for (const key of envUnset) delete childEnv[key];
      child = spawn(command.bin, command.args, {
        cwd,
        env: childEnv,
        windowsHide: true,
        shell: false,
        // stdin 必须是 ignore：否则子进程可能一直等 stdin EOF（表现就是"启动了但毫无输出"）
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ exitCode: null, signal: null, timedOut: false, idleTimedOut: false, error: e.message, durationMs: 0 });
      return;
    }

    let timedOut = false;
    let idleTimedOut = false;
    if (typeof onSpawn === 'function') {
      try { onSpawn(child); } catch { /* 回调失败不影响执行 */ }
    }
    // timeoutMs <= 0 表示不限制（批量大工程作业可能跑很久，硬超时会白干）
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
      }, timeoutMs)
      : null;
    // 空闲看门狗：总时长不限，但连续 idleTimeoutMs 没有任何输出就判定卡死（如工具/测试挂死）。
    // 每次收到 stdout/stderr 数据都会重置；0 表示关闭。
    let idleTimer = null;
    const armIdle = () => {
      if (!(idleTimeoutMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        killTree(child.pid);
      }, idleTimeoutMs);
    };
    armIdle();

    // 中文字符是多字节的：chunk 边界可能把字符劈开。
    // 用 StringDecoder 保留不完整字节，再按行切分后输出——否则日志里会出现 �。
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const pending = { stdout: '', stderr: '' };
    const emit = (stream) => (chunk) => {
      // 只在真正产生完整日志行时重置空闲计时：只有进度条/无换行的零碎输出
      // 不算有效进展，否则挂死的工具会一直刷新看门狗。
      pending[stream] += decoders[stream].write(chunk);
      const parts = pending[stream].split(/\r?\n/);
      pending[stream] = parts.pop() ?? '';
      for (const line of parts) {
        if (line.trim() === '') continue;
        onLog({ stream, text: line });
        armIdle();
      }
    };
    const flush = (stream) => {
      pending[stream] += decoders[stream].end();
      const tail = pending[stream].trim();
      pending[stream] = '';
      if (tail) onLog({ stream, text: tail });
    };
    child.stdout?.on('data', emit('stdout'));
    child.stderr?.on('data', emit('stderr'));

    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      resolve({ exitCode: null, signal: null, timedOut, idleTimedOut, error: e.message, durationMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      flush('stdout');
      flush('stderr');
      resolve({ exitCode: code, signal, timedOut, idleTimedOut, durationMs: Date.now() - started });
    });
  });
}
