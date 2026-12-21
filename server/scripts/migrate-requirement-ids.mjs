/**
 * 迁移：需求编号改成「项目内自增」，内部 id 加项目前缀。
 *
 * 旧：IR-003（全局自增，跨项目连续）
 * 新：VENUS-V100R002#IR-001（内部唯一键，界面展示为 IR-001）
 *
 * 用法（建议先停服）：
 *   node scripts/migrate-requirement-ids.mjs           # 预演，只打印计划
 *   node scripts/migrate-requirement-ids.mjs --apply   # 执行（先自动备份）
 *
 * 安全：外键在事务内临时关闭，失败整体回滚；库文件先复制一份。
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

const db = new DatabaseSync(dbPath);
// 换连接时改这个引用（db.close() 之后还用 db 会报 "database is not open"）
let ACTIVE = db;
const has = (t) => ACTIVE.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
const cols = (t) => (has(t) ? ACTIVE.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name) : []);

const reqs = db.prepare('SELECT id, project_id, level, parent_id, title, created_at FROM requirement ORDER BY project_id, level, created_at, id').all();
if (!reqs.length) {
  console.log('库里没有需求，无需迁移。');
  process.exit(0);
}
if (reqs.every((r) => String(r.id).includes('~'))) {
  console.log('所有需求都已是项目内编号格式，无需迁移。');
  process.exit(0);
}

/* ---------- 1. 规划映射 ---------- */
// 历史迁移脚本：新模型层级 + 旧模型层级都保留，保证旧编号可迁移
const LEVEL_ORDER = ['RR', 'CR', 'OR', 'IR', 'SR', 'AR'];
const byProject = new Map();
for (const r of reqs) {
  if (!byProject.has(r.project_id)) byProject.set(r.project_id, []);
  byProject.get(r.project_id).push(r);
}

const mapping = new Map();
for (const [projectId, list] of byProject) {
  const seq = {};
  const ordered = [...list].sort((a, b) => {
    const la = LEVEL_ORDER.indexOf(a.level);
    const lb = LEVEL_ORDER.indexOf(b.level);
    if (la !== lb) return la - lb;
    const ca = String(a.created_at ?? '');
    const cb = String(b.created_at ?? '');
    if (ca !== cb) return ca.localeCompare(cb);
    return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
  });
  for (const r of ordered) {
    seq[r.level] = (seq[r.level] ?? 0) + 1;
    const code = `${r.level}-${String(seq[r.level]).padStart(3, '0')}`;
    mapping.set(r.id, { newId: `${projectId}~${code}`, code });
  }
}
const map = (id) => mapping.get(id)?.newId ?? id;

console.log(`共 ${reqs.length} 条需求，${byProject.size} 个项目：\n`);
for (const [projectId, list] of byProject) {
  const items = list.map((r) => mapping.get(r.id).code);
  const head = items.slice(0, 4).join(', ');
  console.log(`  ${projectId}: ${head}${items.length > 4 ? ` …共 ${items.length} 条` : ''}`);
}
const sample = [...mapping.entries()].slice(0, 8);
console.log('\n编号示例：');
for (const [oldId, m] of sample) console.log(`  ${oldId.padEnd(14)} → ${m.newId}`);
if (mapping.size > sample.length) console.log(`  … 还有 ${mapping.size - sample.length} 条`);

if (!APPLY) {
  console.log('\n这是预演。加 --apply 才会写库（会先备份）。');
  process.exit(0);
}

/* ---------- 2. 备份 ---------- */
db.close();
const backup = path.join(dataDir, `platform.${Date.now()}.before-req-id-migration.db`);
fs.copyFileSync(dbPath, backup);
console.log(`\n已备份：${backup}`);

/* ---------- 3. 执行 ---------- */
const db2 = new DatabaseSync(dbPath);
ACTIVE = db2;
db2.exec('PRAGMA foreign_keys = OFF');

const run = (sql, ...args) => db2.prepare(sql).run(...args);
const stats = { requirement: 0, requirement_link: 0, requirement_comment: 0, task: 0, work_run: 0, release: 0, ar_code_link: 0, ar_implementation: 0 };

try {
  db2.exec('BEGIN');
  try {
    // 先把 parent_id 指向新 id（此时 id 还没变，用旧 id 当锚点）
    for (const r of reqs) {
      if (r.parent_id) run('UPDATE requirement SET parent_id = ? WHERE id = ?', map(r.parent_id), r.id);
    }
    // 再改自身 id
    for (const r of reqs) {
      run('UPDATE requirement SET id = ? WHERE id = ?', map(r.id), r.id);
      stats.requirement += 1;
    }

    // 需求之间的横向边（两端都要改；主键是三元组，改成先删后插更稳）
    if (has('requirement_link')) {
      const links = db2.prepare('SELECT src_id, dst_id, kind FROM requirement_link').all();
      db2.prepare('DELETE FROM requirement_link').run();
      for (const l of links) {
        run('INSERT OR IGNORE INTO requirement_link (src_id, dst_id, kind) VALUES (?, ?, ?)', map(l.src_id), map(l.dst_id), l.kind);
        stats.requirement_link += 1;
      }
    }

    // 评论
    if (has('requirement_comment') && cols('requirement_comment').includes('requirement_id')) {
      for (const c of db2.prepare('SELECT DISTINCT requirement_id AS rid FROM requirement_comment WHERE requirement_id IS NOT NULL').all()) {
        stats.requirement_comment += run('UPDATE requirement_comment SET requirement_id = ? WHERE requirement_id = ?', map(c.rid), c.rid).changes;
      }
    }

    // 作业
    if (has('task') && cols('task').includes('requirement_id')) {
      for (const t of db2.prepare('SELECT id, requirement_id AS rid FROM task WHERE requirement_id IS NOT NULL').all()) {
        stats.task += run('UPDATE task SET requirement_id = ? WHERE id = ?', map(t.rid), t.id).changes;
      }
    }

    // 作业实例
    if (has('work_run') && cols('work_run').includes('requirement_id')) {
      for (const w of db2.prepare('SELECT id, requirement_id AS rid FROM work_run WHERE requirement_id IS NOT NULL').all()) {
        stats.work_run += run('UPDATE work_run SET requirement_id = ? WHERE id = ?', map(w.rid), w.id).changes;
      }
    }

    // 发布单：requirement_ids 是 JSON 数组
    if (has('release') && cols('release').includes('requirement_ids')) {
      for (const r of db2.prepare('SELECT id, requirement_ids AS ids FROM release WHERE requirement_ids IS NOT NULL').all()) {
        let arr;
        try { arr = JSON.parse(r.ids); } catch { continue; }
        if (!Array.isArray(arr)) continue;
        stats.release += run('UPDATE release SET requirement_ids = ? WHERE id = ?', JSON.stringify(arr.map(map)), r.id).changes;
      }
    }

    // AR ↔ 代码
    if (has('ar_code_link')) {
      for (const a of db2.prepare('SELECT requirement_id AS rid FROM ar_code_link').all()) {
        if (!mapping.has(a.rid)) continue;
        stats.ar_code_link += run('UPDATE ar_code_link SET requirement_id = ? WHERE requirement_id = ?', map(a.rid), a.rid).changes;
      }
    }
    if (has('ar_implementation')) {
      for (const a of db2.prepare('SELECT requirement_id AS rid FROM ar_implementation').all()) {
        if (!mapping.has(a.rid)) continue;
        stats.ar_implementation += run('UPDATE ar_implementation SET requirement_id = ? WHERE requirement_id = ?', map(a.rid), a.rid).changes;
      }
    }
    db2.exec('COMMIT');
  } catch (e) {
    db2.exec('ROLLBACK');
    throw e;
  }
  db2.exec('PRAGMA foreign_keys = ON');

  // 一致性自检：不能有指向不存在需求的 parent_id / 边
  const orphanParent = db2.prepare(`SELECT COUNT(*) AS n FROM requirement r
    WHERE r.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM requirement p WHERE p.id = r.parent_id)`).get().n;
  const orphanLink = db2.prepare(`SELECT COUNT(*) AS n FROM requirement_link l
    WHERE NOT EXISTS (SELECT 1 FROM requirement x WHERE x.id = l.src_id)
       OR NOT EXISTS (SELECT 1 FROM requirement y WHERE y.id = l.dst_id)`).get().n;

  console.log('\n✔ 迁移完成');
  for (const [k, v] of Object.entries(stats)) if (v) console.log(`  ${k}: ${v} 处`);
  console.log(`  孤儿父引用: ${orphanParent} | 孤儿边: ${orphanLink}`);
  if (orphanParent || orphanLink) {
    console.error('\n✘ 检出孤儿引用，建议从备份恢复后人工排查。');
    process.exit(2);
  }
  console.log('\n重启服务后生效，界面编号会显示为 IR-001 这种短格式。');
} catch (e) {
  try { db2.exec('PRAGMA foreign_keys = ON'); } catch { /* 连接可能已坏，忽略 */ }
  console.error(`\n✘ 迁移失败（已回滚）：${e.message}`);
  console.error(`  备份可恢复：${backup}`);
  process.exit(1);
} finally {
  db2.close();
}
