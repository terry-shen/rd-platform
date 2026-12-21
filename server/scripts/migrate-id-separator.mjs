/**
 * 把内部 id 的分隔符从 `#` 换成 `~`。
 *
 * 原因：`#` 在 URL 里是 fragment 分隔符。前端拼 `/api/requirements/PRJ-x#IR-001/detail`
 * 会被浏览器截断成 `/api/requirements/PRJ-x` → 404。
 * `~` 是 RFC 3986 的 unreserved 字符，放路径里不需要编码。
 *
 * 用法：node scripts/migrate-id-separator.mjs [--apply]
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const APPLY = process.argv.includes('--apply');
const dataDir = process.env.RDP_DATA_DIR || path.join(process.cwd(), 'data');
const dbPath = path.join(dataDir, 'platform.db');
if (!fs.existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}`);
  process.exit(1);
}

let ACTIVE = new DatabaseSync(dbPath);
const db = ACTIVE;
const has = (t) => Boolean(ACTIVE.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t));

const sample = db.prepare("SELECT id FROM requirement WHERE id LIKE '%#%' LIMIT 3").all();
const count = db.prepare("SELECT COUNT(*) AS n FROM requirement WHERE id LIKE '%#%'").get().n;
if (!count) {
  console.log('没有含 # 的编号，无需处理。');
  process.exit(0);
}
console.log(`将转换 ${count} 条需求的编号分隔符：# → ~`);
for (const s of sample) console.log(`  ${s.id} → ${s.id.replace('#', '~')}`);

if (!APPLY) {
  console.log('\n这是预演。加 --apply 执行（会先备份）。');
  process.exit(0);
}

db.close();
const backup = path.join(dataDir, `platform.${Date.now()}.before-sep-migration.db`);
fs.copyFileSync(dbPath, backup);
console.log(`\n已备份：${backup}`);

const db2 = new DatabaseSync(dbPath);
ACTIVE = db2;
db2.exec('PRAGMA foreign_keys = OFF');

// 每条 SQL 都是纯字符串替换，不依赖读取具体行
const statements = [
  ['requirement', 'id'],
  ['requirement', 'parent_id'],
  ['requirement_link', 'src_id'],
  ['requirement_link', 'dst_id'],
  ['requirement_comment', 'requirement_id'],
  ['task', 'requirement_id'],
  ['work_run', 'requirement_id'],
  ['ar_code_link', 'requirement_id'],
  ['ar_implementation', 'requirement_id'],
  ['release', 'requirement_ids'],
];

try {
  db2.exec('BEGIN');
  let total = 0;
  for (const [table, col] of statements) {
    if (!has(table)) continue;
    const r = db2.prepare(`UPDATE "${table}" SET "${col}" = REPLACE("${col}", '#', '~') WHERE "${col}" LIKE '%#%'`).run();
    if (r.changes) {
      console.log(`  ${table}.${col}: ${r.changes} 行`);
      total += r.changes;
    }
  }
  db2.exec('COMMIT');
  console.log(`\n✔ 转换完成，共更新 ${total} 行。`);
} catch (e) {
  db2.exec('ROLLBACK');
  console.error(`\n✘ 失败（已回滚）：${e.message}`);
  db2.close();
  process.exit(1);
}
db2.exec('PRAGMA foreign_keys = ON');

// 自检：不能有孤儿引用
const orphanParent = db2.prepare(`SELECT COUNT(*) AS n FROM requirement r
  WHERE r.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM requirement p WHERE p.id = r.parent_id)`).get().n;
const orphanLink = db2.prepare(`SELECT COUNT(*) AS n FROM requirement_link l
  WHERE NOT EXISTS (SELECT 1 FROM requirement x WHERE x.id = l.src_id)
     OR NOT EXISTS (SELECT 1 FROM requirement y WHERE y.id = l.dst_id)`).get().n;
console.log(`  孤儿父引用: ${orphanParent} | 孤儿边: ${orphanLink}`);
db2.close();
console.log('重启服务后生效。');
