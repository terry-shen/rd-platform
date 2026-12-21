#!/usr/bin/env node
/**
 * 清空业务数据，保留账号。
 *
 * 用法：
 *   node scripts/reset.mjs --yes      # 非交互执行（脚本/CI 用）
 *   node scripts/reset.mjs            # 交互：需要输入 yes 确认
 *
 * 会删除：data/platform.db（业务库：项目/需求/任务/运行/日志/发布/风险/问题/知识/技能）
 *         data/uploads/*（知识库附件）
 * 会保留：data/auth.db（账号与会话）、schema、模板
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { config } from '../lib/config.mjs';
import { openAuthDb } from '../lib/db.mjs';
import { listUsers } from '../lib/auth.mjs';

const DB = path.join(config.dataDir, 'platform.db');
const SIDE = [`${DB}-wal`, `${DB}-shm`];
const UPLOADS = path.join(config.dataDir, 'uploads');

async function confirm(question) {
  if (process.argv.includes('--yes')) return true;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function main() {
  console.log('将要清空：');
  console.log(`  业务库   ${DB}`);
  console.log(`  附件目录 ${UPLOADS}`);
  console.log('将保留：账号（auth.db）；表结构会在下次启动时重建。');

  const ok = await confirm('\n确认清空？输入 yes 继续：');
  if (!ok) { console.log('已取消。'); return; }

  // 安全护栏：只允许删自己 dataDir 下的文件
  const root = path.resolve(config.dataDir);
  for (const f of [DB, ...SIDE]) {
    const abs = path.resolve(f);
    if (!abs.startsWith(root)) throw new Error(`拒绝删除 ${abs}（不在 ${root} 内）`);
    if (fs.existsSync(abs)) {
      fs.rmSync(abs);
      console.log('已删除', path.basename(abs));
    }
  }
  if (fs.existsSync(UPLOADS)) {
    for (const name of fs.readdirSync(UPLOADS)) fs.rmSync(path.join(UPLOADS, name), { force: true });
    console.log('已清空附件目录');
  }

  const authDb = openAuthDb(path.join(config.dataDir, 'auth.db'));
  const users = listUsers(authDb);
  const staff = users.filter((u) => /^\d{3}$/.test(u.username));
  console.log(`\n保留账号 ${users.length} 个（其中工号 ${staff.length} 个：${staff.map((u) => u.username).join(', ') || '无'}）`);
  authDb.close();

  console.log('\n完成。重启服务后会得到空库：');
  console.log('  cd server && node main.mjs');
}

main().catch((e) => {
  console.error('清空失败：', e.message);
  process.exitCode = 1;
});
