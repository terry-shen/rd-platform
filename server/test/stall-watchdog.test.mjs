import test from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../lib/engine/runtime.mjs';

const nodeCmd = (code) => ({ bin: process.execPath, args: ['-e', code] });

test('空闲看门狗：进程不再输出时判定卡死并终止（总时长不设限也能发现挂死）', async () => {
  const res = await execute({
    command: nodeCmd('setTimeout(() => {}, 5000)'),
    cwd: process.cwd(),
    timeoutMs: 0,          // 总时长不限
    idleTimeoutMs: 250,    // 250ms 无输出即判卡死
  });
  assert.equal(res.timedOut, false);
  assert.equal(res.idleTimedOut, true);
  assert.ok(res.durationMs < 3000, '应在空闲阈值附近被终止，而不是等 5 秒');
});

test('空闲看门狗：持续有输出不会被误杀', async () => {
  const cmd = "let n=0; const t=setInterval(()=>{ console.log('tick', ++n); if(n>=5){ clearInterval(t); } }, 100);";
  const res = await execute({
    command: nodeCmd(cmd),
    cwd: process.cwd(),
    timeoutMs: 0,
    idleTimeoutMs: 2000,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.idleTimedOut, false);
});

test('空闲看门狗：只有无换行的进度碎片不算有效进展，仍会判卡死', async () => {
  const res = await execute({
    command: nodeCmd("setInterval(() => process.stdout.write('.'), 50)"),
    cwd: process.cwd(),
    timeoutMs: 0,
    idleTimeoutMs: 250,
  });
  assert.equal(res.idleTimedOut, true, '没有完整日志行的输出不应刷新看门狗');
});
