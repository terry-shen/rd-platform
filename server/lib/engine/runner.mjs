/**
 * 任务编排：状态机 + 运行记录 + 日志落库。
 *
 * 状态机（task）：
 *   draft → running → review → done
 *                  ↘ failed
 *   draft/queued → cancelled
 *
 * 一条 task 可以有多次 run（重试）；run 自己记录 exitCode 与摘要。
 */
import { execute, makeCommand, resolveBin, killTree } from './runtime.mjs';

const BIN_OF = { opencode: 'opencode', 'claude-code': 'claude', codex: 'codex', dsh: 'dsh' };
const commandBin = (id) => BIN_OF[id] ?? id;

/**
 * 失败诊断：把常见失败翻译成"下一步做什么"。
 * 典型场景：模型在 `opencode models` 清单里，但上游不接受（清单 ≠ 可用）。
 */
function diagnoseFailure({ ok, logs, model, executorId }) {
  if (ok) return null;
  const text = logs.join('\n');

  if (/model does not exist|model not found|unknown model/i.test(text)) {
    const suggest = suggestModel(model, logs);
    return {
      summary: model ? `模型 ${model} 不被上游接受` : '模型不可用',
      details: [
        `诊断：执行器清单里可能有这个模型名，但它并未真正开通（清单≠可用）。`,
        suggest ? `建议改用：${suggest}` : '建议：在「智能体」页点「测模型」确认一个可用的，再派活。',
        '操作：编辑该智能体 → 换模型 → 点「测模型」验证通过后再执行。',
      ],
    };
  }

  if (/ENOENT|not recognized as an internal|不是内部或外部命令/i.test(text)) {
    return {
      summary: `执行器 ${executorId ?? ''} 未找到`,
      details: ['诊断：命令行工具不在 PATH，或配置的 bin 路径不对。', `操作：配置 RDP_${String(executorId ?? '').toUpperCase().replace(/-/g, '')}_BIN 指向真实可执行文件。`],
    };
  }

  if (/401|unauthorized|invalid api key|authentication/i.test(text)) {
    return {
      summary: '模型服务鉴权失败',
      details: ['诊断：该 provider 的 API Key 失效或未配置。', '操作：在命令行工具的配置里更新 key，或在 DSH/opencode 设置里重登。'],
    };
  }

  return null;
}

/** 从日志里的可用模型清单挑一个最接近的（优先同名去掉日期后缀） */
function suggestModel(model, logs) {
  if (!model) return null;
  const listed = logs
    .map((l) => (l.match(/\b([a-z][\w.-]*\/[\w.-]+)\b/i) ?? [])[1])
    .filter(Boolean);
  const stripDate = (id) => id.replace(/[-_.]?\d{6}$/, '');
  const sameBase = [...new Set(listed)].find((m) => stripDate(m) === stripDate(model) && m !== model);
  if (sameBase) return sameBase;
  // 再退一步：同 provider 下不带日期后缀的第一条
  const provider = model.split('/')[0];
  const sameProvider = [...new Set(listed)].find((m) => m.startsWith(`${provider}/`) && !/\d{6}/.test(m));
  return sameProvider ?? null;
}

const TASK_TRANSITIONS = {
  draft: ['running', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['review', 'done', 'failed', 'cancelled'],
  review: ['done', 'failed'],
  done: [],
  failed: ['running'],       // 允许重试
  cancelled: [],
};

export function canTask(state, to) {
  return (TASK_TRANSITIONS[state] ?? []).includes(to);
}

export function createEngine({ store, workspaceRoot, bins = {}, executeImpl = execute, defaultTimeoutMs = 15 * 60 * 1000, maxLogLines = 2000 }) {
  const running = new Map();   // taskId -> { childRunId }
  let finishHook = null;

  function nowIso() {
    return new Date().toISOString();
  }

  function newId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function buildPrompt(task, agent) {
    const head = agent?.systemPrompt ? `${agent.systemPrompt}\n\n` : '';
    const ctx = [
      `任务：${task.title}`,
      task.requirementId ? `需求：${task.requirementId}` : null,
      task.templateId ? `作业模板：${task.templateId}@${task.templateVersion}` : null,
    ].filter(Boolean).join('\n');
    return `${head}${ctx}\n\n${task.prompt ?? '请按团队规范完成上述任务，并在结束前自检。'}`;
  }

  /**
   * 启动一次任务（异步执行）。返回 run 记录，不等完成。
   */
  function startTask(taskId, { command: commandOverride, timeoutMs } = {}) {
    const task = store.getTask(taskId);
    if (!canTask(task.state, 'running')) {
      const err = new Error(`任务状态 ${task.state} 不能启动`);
      err.code = 'BAD_STATE';
      throw err;
    }
    const agent = task.agentId ? store.listAgents().find((a) => a.id === task.agentId) : null;
    const prompt = buildPrompt(task, agent);
    const executorId = task.executorId ?? agent?.executorId;
    const command = commandOverride ?? makeCommand({
      executorId,
      prompt,
      model: task.model ?? agent?.model ?? null,
      binPath: resolveBin(commandBin(executorId), { explicit: bins[executorId] }),
    });

    const runId = newId('run');
    const startedAt = nowIso();
    store.putTask({ ...task, state: 'running', startedAt });
    store.putExecRun({
      id: runId, taskId, agentId: task.agentId ?? null,
      executorId: task.executorId ?? agent?.executorId ?? null,
      state: 'running', startedAt,
    });
    store.appendLogs(runId, [{ stream: 'system', text: `$ ${command.bin} ${command.args.join(' ')}` }]);
    running.set(taskId, { runId });

    // 日志上限：长任务（agent 会跑几十分钟）不能把库撑爆；超出后只留一条说明
    let logLines = 0;
    let truncated = false;
    const recordLog = (line) => {
      logLines += 1;
      if (logLines <= maxLogLines) {
        store.appendLogs(runId, [line]);
        return;
      }
      if (!truncated) {
        truncated = true;
        store.appendLogs(runId, [{ stream: 'system', text: `输出超过 ${maxLogLines} 行，后续不再入库（任务仍在运行）` }]);
      }
    };

    const done = executeImpl({
      command,
      cwd: task.worktreePath || task.workdir || workspaceRoot,
      timeoutMs: timeoutMs ?? defaultTimeoutMs,
      onLog: recordLog,
      onSpawn: (child) => {
        const rec = running.get(taskId);
        if (rec) rec.child = child;
      },
    }).then((result) => {
      const rec = running.get(taskId);
      const adopted = rec?.mode === 'adopted';
      running.delete(taskId);
      // 人工提前结束：状态已在 stopTask 里定稿，这里不再覆盖
      if (adopted) {
        return { runId, ok: true, summary: rec.summary ?? '人工提前结束', adopted: true, result };
      }
      const finishedAt = nowIso();
      const ok = result.exitCode === 0 && !result.timedOut;
      let summary = result.error
        ? `启动失败：${result.error}`
        : result.timedOut
          ? `超时被终止（${Math.round(result.durationMs / 1000)}s）`
          : `退出码 ${result.exitCode}，耗时 ${Math.round(result.durationMs / 1000)}s`;

      // 失败可诊断：把常见错误翻译成人能照着做的下一步，而不是只丢一个退出码
      const advice = diagnoseFailure({
        ok,
        logs: store.listLogs(runId).map((l) => l.text),
        model: task.model ?? agent?.model ?? null,
        executorId: task.executorId ?? agent?.executorId ?? null,
      });
      if (advice) summary = `${summary}｜${advice.summary}`;

      store.putExecRun({
        id: runId, taskId,
        agentId: task.agentId ?? null,
        executorId: task.executorId ?? agent?.executorId ?? null,
        state: ok ? 'succeeded' : 'failed',
        exitCode: result.exitCode,
        summary,
        startedAt,
        finishedAt,
      });
      store.appendLogs(runId, [{ stream: 'system', text: summary }]);
      for (const line of advice?.details ?? []) {
        store.appendLogs(runId, [{ stream: 'system', text: line }]);
      }

      const next = ok ? 'review' : 'failed';
      store.putTask({ ...store.getTask(taskId), state: next, finishedAt });
      // 交给上层做"流程回写"（写评论、推进需求阶段）；失败不能影响执行结果本身
      if (finishHook) {
        try {
          finishHook({ task: store.getTask(taskId), runId, ok, summary, exitCode: result.exitCode, durationMs: result.durationMs });
        } catch (e) {
          store.appendLogs(runId, [{ stream: 'system', text: `流程回写失败：${e.message}` }]);
        }
      }
      return { runId, ok, summary, result };
    });

    return { runId, task: store.getTask(taskId), done };
  }

  /**
   * 提前收工：agent 已产出可用结论时，不必等它自己结束。
   * 杀进程 + 把当前结果采纳为「待评审」——不是失败。
   */
  function stopTask(taskId, { summary = '人工提前结束，采纳当前输出' } = {}) {
    const task = store.getTask(taskId);
    if (task.state !== 'running') {
      const err = new Error(`任务状态 ${task.state} 不能结束`);
      err.code = 'BAD_STATE';
      throw err;
    }
    const rec = running.get(taskId);
    if (!rec) {
      const err = new Error('找不到运行中的进程（可能刚结束）');
      err.code = 'BAD_STATE';
      throw err;
    }
    rec.mode = 'adopted';
    rec.summary = summary;
    if (rec.child?.pid) killTree(rec.child.pid);

    const finishedAt = nowIso();
    store.putExecRun({
      id: rec.runId, taskId,
      agentId: task.agentId ?? null, executorId: task.executorId ?? null,
      state: 'succeeded', exitCode: null, summary,
      startedAt: task.startedAt ?? finishedAt, finishedAt,
    });
    store.appendLogs(rec.runId, [{ stream: 'system', text: summary }]);
    const updated = store.putTask({ ...task, state: 'review', finishedAt });
    if (finishHook) {
      try { finishHook({ task: updated, runId: rec.runId, ok: true, summary }); } catch { /* 回写失败不影响 */ }
    }
    return { runId: rec.runId, task: updated };
  }

  function cancelTask(taskId) {
    const task = store.getTask(taskId);
    if (!canTask(task.state, 'cancelled')) {
      const err = new Error(`任务状态 ${task.state} 不能取消`);
      err.code = 'BAD_STATE';
      throw err;
    }
    store.putTask({ ...task, state: 'cancelled', finishedAt: nowIso() });
    const r = running.get(taskId);
    if (r) store.appendLogs(r.runId, [{ stream: 'system', text: '取消请求已记录（进程将随超时终止）' }]);
    return store.getTask(taskId);
  }

  function taskDetail(taskId) {
    const task = store.getTask(taskId);
    return { task, runs: store.listExecRuns(taskId) };
  }

  return {
    startTask, stopTask, cancelTask, taskDetail, canTask,
    setFinishHook(fn) { finishHook = typeof fn === 'function' ? fn : null; },
  };
}
