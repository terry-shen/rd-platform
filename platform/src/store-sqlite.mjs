/**
 * SQLite 实现（Node 内置 node:sqlite，无第三方依赖）。
 *
 * 口径：
 *   - Run 主体落 work_run；状态流转落 work_event（append-only，按 seq 递增）
 *   - 门禁决策落 work_event（type = gate.decision），取最新一条
 *   - 推送审计落 push_request（request / outcome / result 全留痕）
 *
 * 约束说明：schema 里 work_run 对 project / requirement 有外键，
 * 为了让"先跑通再补需求服务"可行，这里会**自动补建占位** project 与 requirement（P1 改为由需求服务驱动）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCHEMA = path.resolve(HERE, '../schema.sql');

/**
 * P0 没有迁移机制：`CREATE TABLE IF NOT EXISTS` 不会给旧表补列。
 * 与其在第一次写入时抛出难懂的 "no such column"，不如启动时就说清楚。
 */
const REQUIRED_COLUMNS = {
  work_run: ['id', 'state', 'template_id', 'project_id', 'requirement_id'],
  work_event: ['run_id', 'seq', 'type', 'payload', 'at'],
  work_template: ['id', 'version', 'definition'],
  push_request: ['id', 'run_id', 'branch', 'outcome'],
  pull_request: ['run_id', 'number', 'draft', 'state'],
  requirement: ['id', 'project_id', 'level', 'parent_id'],
  requirement_link: ['src_id', 'dst_id', 'kind'],
  risk_item: ['id', 'project_id', 'owner', 'review_due', 'trigger_json'],
  issue_item: ['id', 'project_id', 'severity', 'status', 'dedupe_key', 'fix_evidence'],
  webhook_delivery: ['id', 'event', 'action', 'at'],
  requirement_comment: ['id', 'requirement_id', 'author', 'body', 'at'],
  run_dispatch: ['id', 'run_id', 'executor_id', 'status', 'at'],
  agent: ['id', 'name', 'executor_id', 'enabled'],
  task: ['id', 'project_id', 'title', 'state'],
  run: ['id', 'task_id', 'state', 'started_at'],
  run_log: ['id', 'run_id', 'seq', 'text'],
  release: ['id', 'project_id', 'version', 'status'],
  app_setting: ['key', 'value'],
};

/** 只做加法式补列（新增可空列），不改不删；换不来就得重建库 */
const ADDITIVE_COLUMNS = {
  requirement: [
    { name: 'phase', ddl: "TEXT DEFAULT 'discussion'" },
    { name: 'test_passed_at', ddl: 'TEXT' },
    { name: 'design', ddl: 'TEXT' },
    { name: 'description', ddl: 'TEXT' },
    { name: 'deleted_at', ddl: 'TEXT' },
    { name: 'updated_at', ddl: 'TEXT' },
  ],
  task: [
    { name: 'workdir', ddl: 'TEXT' },
    { name: 'workspace_mode', ddl: 'TEXT' },
    { name: 'worktree_path', ddl: 'TEXT' },
    { name: 'worktree_branch', ddl: 'TEXT' },
    { name: 'execution_backend', ddl: 'TEXT' },
    { name: 'kind', ddl: 'TEXT' },
    { name: 'created_by', ddl: 'TEXT' },
    { name: 'reviewer', ddl: 'TEXT' },
    { name: 'review_state', ddl: 'TEXT' },
    { name: 'reviewed_at', ddl: 'TEXT' },
    { name: 'review_note', ddl: 'TEXT' },
    { name: 'base_commit', ddl: 'TEXT' },
    { name: 'skills_json', ddl: 'TEXT' },
  ],
  task_output: [
    { name: 'description', ddl: 'TEXT' },
  ],
  requirement_doc: [
    { name: 'file_path', ddl: 'TEXT' },
  ],
  knowledge_item: [
    { name: 'project_id', ddl: 'TEXT' },
    { name: 'content', ddl: 'TEXT' },
    { name: 'file_name', ddl: 'TEXT' },
    { name: 'file_path', ddl: 'TEXT' },
    { name: 'file_size', ddl: 'INTEGER' },
    { name: 'mime', ddl: 'TEXT' },
    { name: 'tags', ddl: 'TEXT' },
    { name: 'uploaded_by', ddl: 'TEXT' },
    { name: 'updated_at', ddl: 'TEXT' },
    { name: 'deleted_at', ddl: 'TEXT' },
    { name: 'source', ddl: 'TEXT' },
    { name: 'confidence', ddl: 'TEXT' },
  ],
  skill: [
    { name: 'project_id', ddl: 'TEXT' },
    { name: 'description', ddl: 'TEXT' },
    { name: 'prompt', ddl: 'TEXT' },
    { name: 'tools', ddl: 'TEXT' },
    { name: 'input_schema', ddl: 'TEXT' },
    { name: 'created_by', ddl: 'TEXT' },
    { name: 'updated_at', ddl: 'TEXT' },
    { name: 'source', ddl: 'TEXT' },
    { name: 'source_path', ddl: 'TEXT' },
  ],
  task_assignee: [{ name: 'role', ddl: 'TEXT' }],
  agent: [{ name: 'deleted_at', ddl: 'TEXT' }, { name: 'skills_json', ddl: 'TEXT' }],
  project: [
    { name: 'description', ddl: 'TEXT' },
    { name: 'manager', ddl: 'TEXT' },
    { name: 'workspace_path', ddl: 'TEXT' },
    { name: 'workspace_kind', ddl: 'TEXT' },
    { name: 'workspace_categories', ddl: 'TEXT' },
    { name: 'task_timeout_ms', ddl: 'INTEGER' },
  ],
};

export function ensureAdditiveColumns(db) {
  const added = [];
  for (const [table, cols] of Object.entries(ADDITIVE_COLUMNS)) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
    if (!exists) continue;
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const col of cols) {
      if (have.has(col.name)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.ddl}`);
      added.push(`${table}.${col.name}`);
    }
  }
  return added;
}

/**
 * 旧库的 requirement.level CHECK 只允许 CR/OR/IR/SR/AR。
 * 新模型需要允许 RR；旧数据不迁移，只重建表结构（保留所有列和行）。
 */
function ensureRequirementLevelCheck(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='requirement'").get();
  if (!row?.sql || row.sql.includes("'RR'")) return false;
  const cols = db.prepare('PRAGMA table_info(requirement)').all().map((c) => `"${c.name}"`);
  const newSql = row.sql
    .replace(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?requirement\b/i, 'CREATE TABLE requirement_new')
    .replace(/CHECK\s*\(\s*level\s+IN\s*\([^)]*\)\s*\)/i, "CHECK (level IN ('RR','CR','OR','IR','SR','AR'))");
  if (!newSql.includes("'RR'")) throw new Error('无法更新 requirement.level 约束');
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN;');
    db.exec('DROP TABLE IF EXISTS requirement_new;');
    db.exec(newSql);
    db.exec(`INSERT INTO requirement_new (${cols.join(',')}) SELECT ${cols.join(',')} FROM requirement;`);
    db.exec('DROP TABLE requirement;');
    db.exec('ALTER TABLE requirement_new RENAME TO requirement;');
    db.exec('CREATE INDEX IF NOT EXISTS idx_req_project_level ON requirement(project_id, level);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_req_parent ON requirement(parent_id);');
    db.exec('COMMIT;');
  } catch (e) {
    try { db.exec('ROLLBACK;'); } catch { /* 已回滚 */ }
    throw e;
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch { /* 保持可诊断 */ }
  }
  return true;
}

export function assertSchemaFresh(db, file) {
  const problems = [];
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!info.length) { problems.push(`缺表 ${table}`); continue; }
    const have = new Set(info.map((c) => c.name));
    const missing = cols.filter((c) => !have.has(c));
    if (missing.length) problems.push(`${table} 缺列 ${missing.join('/')}`);
  }
  if (problems.length) {
    throw new Error(
      `数据库结构过旧：${problems.join('；')}。`
      + `P0 没有迁移机制，请删除 ${file} 后重建（历史数据会丢，先导出）。`,
    );
  }
  return true;
}

/** 只检查"已存在的表"缺哪些列（建表语句不会补列，所以要在 exec 之前查） */
export function checkExistingColumns(db, file) {
  const problems = [];
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
    if (!exists) continue;
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    const missing = cols.filter((c) => !have.has(c));
    if (missing.length) problems.push(`${table} 缺列 ${missing.join('/')}`);
  }
  if (problems.length) {
    throw new Error(
      `数据库结构过旧：${problems.join('；')}。`
      + `P0 没有迁移机制，请删除 ${file} 后重建（历史数据会丢，先导出）。`,
    );
  }
}

export function createSqliteStore({ file = ':memory:', schemaPath = DEFAULT_SCHEMA } = {}) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') {
    try { db.exec('PRAGMA journal_mode = WAL;'); } catch { /* 内存库或只读环境忽略 */ }
  }
  // 先查旧表缺列（建表语句不会补列），再执行 schema，最后确认表都在。
  // 任何一步失败都要关掉句柄，否则 Windows 上会锁住文件。
  try {
    checkExistingColumns(db, file);
    db.exec(fs.readFileSync(schemaPath, 'utf8'));
    ensureAdditiveColumns(db);
    ensureRequirementLevelCheck(db);
    assertSchemaFresh(db, file);
  } catch (e) {
    try { db.close(); } catch { /* 已关闭 */ }
    throw e;
  }

  const nowIso = () => new Date().toISOString();
  const q = (sql) => db.prepare(sql);

  const st = {
    insertTemplate: q(`INSERT INTO work_template (id, version, stage, definition, owner, status)
                       VALUES (?, ?, ?, ?, ?, 'active')
                       ON CONFLICT(id, version) DO UPDATE SET definition = excluded.definition`),
    ensureTemplate: q(`INSERT OR IGNORE INTO work_template (id, version, stage, definition, status)
                       VALUES (?, ?, 'build', '{}', 'active')`),
    insertProject: q(`INSERT OR IGNORE INTO project (id, name, stage, created_at) VALUES (?, ?, 'develop', ?)`),
    upsertProject: q(`INSERT INTO project (id, name, customer, product_line, stage, description, manager,
                    workspace_path, workspace_kind, workspace_categories, task_timeout_ms, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      name = excluded.name, customer = excluded.customer,
                      product_line = excluded.product_line, stage = excluded.stage,
                      description = excluded.description, manager = excluded.manager,
                      workspace_path = excluded.workspace_path, workspace_kind = excluded.workspace_kind,
                      workspace_categories = excluded.workspace_categories,
                      task_timeout_ms = excluded.task_timeout_ms`),
    selectProject: q(`SELECT * FROM project WHERE id = ?`),
    selectProjects: q(`SELECT * FROM project ORDER BY created_at DESC`),
    insertSnapshot: q(`INSERT INTO delivery_snapshot
                       (id, project_id, release_id, version, commit_hash, workspace_path, total_files, total_bytes, categories_json, created_by, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    selectSnapshot: q(`SELECT * FROM delivery_snapshot WHERE id = ?`),
    selectSnapshots: q(`SELECT * FROM delivery_snapshot WHERE (? IS NULL OR project_id = ?) ORDER BY created_at DESC`),
    insertSnapshotFile: q(`INSERT OR REPLACE INTO delivery_file (snapshot_id, category, rel_path, size, sha256, mtime)
                           VALUES (?, ?, ?, ?, ?, ?)`),
    selectSnapshotFiles: q(`SELECT * FROM delivery_file WHERE snapshot_id = ? ORDER BY category, rel_path`),
    insertArLink: q(`INSERT OR REPLACE INTO ar_code_link (requirement_id, rel_path, source, task_id, added_by, added_at)
                     VALUES (?, ?, ?, ?, ?, ?)`),
    selectArLinks: q(`SELECT * FROM ar_code_link WHERE requirement_id = ? ORDER BY rel_path`),
    deleteArLink: q(`DELETE FROM ar_code_link WHERE requirement_id = ? AND rel_path = ?`),
    deleteArLinks: q(`DELETE FROM ar_code_link WHERE requirement_id = ?`),
    upsertArImpl: q(`INSERT INTO ar_implementation
                     (requirement_id, status, ar_hash, files_hash, ai_verdict, ai_reason, checked_at, checked_by)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(requirement_id) DO UPDATE SET
                       status = excluded.status, ar_hash = excluded.ar_hash, files_hash = excluded.files_hash,
                       ai_verdict = excluded.ai_verdict, ai_reason = excluded.ai_reason,
                       checked_at = excluded.checked_at, checked_by = excluded.checked_by`),
    selectArImpl: q(`SELECT * FROM ar_implementation WHERE requirement_id = ?`),
    selectAllArImpl: q(`SELECT * FROM ar_implementation`),
    insertRequirementDoc: q(`INSERT INTO requirement_doc
      (id, requirement_id, doc_type, version, title, content, summary, file_path, source_task_id, source_kind, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    selectRequirementDocs: q(`SELECT * FROM requirement_doc WHERE requirement_id = ? ORDER BY version DESC`),
    selectRequirementDoc: q(`SELECT * FROM requirement_doc WHERE requirement_id = ? AND version = ?`),
    maxRequirementDocVersion: q(`SELECT COALESCE(MAX(version), 0) AS v FROM requirement_doc WHERE requirement_id = ?`),
    insertRequirement: q(`INSERT OR IGNORE INTO requirement (id, project_id, level, title, status, created_at)
                          VALUES (?, ?, 'AR', ?, 'in_progress', ?)`),
    insertRun: q(`INSERT INTO work_run
        (id, template_id, template_version, project_id, requirement_id, repo, executor_type,
         session_id, actor, state, attempts, tokens_used, cost_cents, started_at)
        VALUES (?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?, ?)`),
    updateRun: q(`UPDATE work_run SET state = ?, attempts = ?, session_id = ?, actor = ?,
                  tokens_used = ?, cost_cents = ?, finished_at = ? WHERE id = ?`),
    selectRun: q(`SELECT * FROM work_run WHERE id = ?`),
    selectRuns: q(`SELECT * FROM work_run ORDER BY rowid DESC`),
    maxSeq: q(`SELECT COALESCE(MAX(seq), 0) AS s FROM work_event WHERE run_id = ?`),
    insertEvent: q(`INSERT INTO work_event (run_id, seq, type, payload, at) VALUES (?, ?, ?, ?, ?)`),
    selectEvents: q(`SELECT seq, type, payload, at FROM work_event WHERE run_id = ? ORDER BY seq ASC`),
    insertPush: q(`INSERT INTO push_request (id, run_id, branch, remote, preset, outcome, result_json, note, requested_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    selectPushByRun: q(`SELECT * FROM push_request WHERE run_id = ? ORDER BY requested_at ASC`),
    selectPushAll: q(`SELECT * FROM push_request ORDER BY requested_at ASC`),
    insertPr: q(`INSERT INTO pull_request (run_id, number, url, draft, state, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`),
    selectPrByRun: q(`SELECT * FROM pull_request WHERE run_id = ? ORDER BY id ASC`),
    upsertRequirement: q(`INSERT INTO requirement (id, project_id, level, parent_id, title, description, status, acceptance, phase,
                            test_passed_at, owner, design, deleted_at, updated_at, created_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                          ON CONFLICT(id) DO UPDATE SET
                            project_id = excluded.project_id,
                            level = excluded.level,
                            parent_id = excluded.parent_id,
                            title = excluded.title,
                            description = excluded.description,
                            status = excluded.status,
                            acceptance = excluded.acceptance,
                            phase = excluded.phase,
                            test_passed_at = excluded.test_passed_at,
                            owner = excluded.owner,
                            design = excluded.design,
                            deleted_at = excluded.deleted_at,
                            updated_at = excluded.updated_at`),
    selectRequirement: q(`SELECT * FROM requirement WHERE id = ?`),
    selectRequirements: q(`SELECT * FROM requirement WHERE (? IS NULL OR project_id = ?) ORDER BY rowid ASC`),
    insertLink: q(`INSERT OR IGNORE INTO requirement_link (src_id, dst_id, kind, created_at) VALUES (?, ?, ?, ?)`),
    selectLinks: q(`SELECT * FROM requirement_link ORDER BY rowid ASC`),
    deleteLink: q(`DELETE FROM requirement_link WHERE src_id = ? AND dst_id = ? AND kind = ?`),
    insertComment: q(`INSERT INTO requirement_comment (requirement_id, author, role, body, at) VALUES (?, ?, ?, ?, ?)`),
    selectComments: q(`SELECT * FROM requirement_comment WHERE requirement_id = ? ORDER BY id ASC`),
    insertDispatch: q(`INSERT INTO run_dispatch (run_id, executor_id, phase, status, detail, at) VALUES (?, ?, ?, ?, ?, ?)`),
    selectDispatches: q(`SELECT * FROM run_dispatch WHERE (? IS NULL OR run_id = ?) ORDER BY id ASC`),
    insertWebhook: q(`INSERT OR IGNORE INTO webhook_delivery (id, event, run_id, action, payload, at) VALUES (?, ?, ?, ?, ?, ?)`),
    selectWebhook: q(`SELECT * FROM webhook_delivery WHERE id = ?`),
    selectWebhooks: q(`SELECT * FROM webhook_delivery ORDER BY at ASC`),
  upsertAgent: q(`INSERT INTO agent (id, project_id, name, role, executor_id, model, system_prompt, tools_json, skills_json, enabled, created_at, deleted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, role = excluded.role, executor_id = excluded.executor_id,
    model = excluded.model, system_prompt = excluded.system_prompt,
    tools_json = excluded.tools_json, skills_json = excluded.skills_json, enabled = excluded.enabled,
    deleted_at = excluded.deleted_at`),
    selectAgent: q(`SELECT * FROM agent WHERE id = ?`),
    selectAgents: q(`SELECT * FROM agent WHERE (? IS NULL OR project_id = ?) ORDER BY created_at ASC`),
  upsertTask: q(`INSERT INTO task (id, project_id, requirement_id, kind, template_id, template_version, agent_id,
    executor_id, model, title, prompt, workdir, workspace_mode, worktree_path, worktree_branch, execution_backend,
    created_by, reviewer, review_state, reviewed_at, review_note,
    base_commit, skills_json, priority, state, created_at, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
    kind = excluded.kind,
    agent_id = excluded.agent_id, executor_id = excluded.executor_id, model = excluded.model,
                      title = excluded.title, prompt = excluded.prompt, workdir = excluded.workdir,
                      workspace_mode = excluded.workspace_mode, worktree_path = excluded.worktree_path,
                      worktree_branch = excluded.worktree_branch, execution_backend = excluded.execution_backend,
                      created_by = excluded.created_by, priority = excluded.priority,
                      reviewer = excluded.reviewer, review_state = excluded.review_state,
                      reviewed_at = excluded.reviewed_at, review_note = excluded.review_note,
                      base_commit = excluded.base_commit, skills_json = excluded.skills_json,
                      state = excluded.state, started_at = excluded.started_at, finished_at = excluded.finished_at`),
    selectTask: q(`SELECT * FROM task WHERE id = ?`),
    selectTasks: q(`SELECT * FROM task WHERE (? IS NULL OR project_id = ?) ORDER BY created_at DESC`),
    insertTaskOutput: q(`INSERT INTO task_output (task_id, level, title, description, acceptance, owner, seq, at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    selectTaskOutputs: q(`SELECT * FROM task_output WHERE task_id = ? ORDER BY seq ASC, id ASC`),
    deleteTaskOutputs: q(`DELETE FROM task_output WHERE task_id = ?`),
    upsertExecRun: q(`INSERT INTO run (id, task_id, agent_id, executor_id, state, exit_code, summary, started_at, finished_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT(id) DO UPDATE SET
                        state = excluded.state, exit_code = excluded.exit_code,
                        summary = excluded.summary, finished_at = excluded.finished_at`),
    selectExecRun: q(`SELECT * FROM run WHERE id = ?`),
    selectExecRuns: q(`SELECT * FROM run WHERE (? IS NULL OR task_id = ?) ORDER BY started_at ASC`),
    insertRunLog: q(`INSERT INTO run_log (run_id, seq, stream, text, at) VALUES (?, ?, ?, ?, ?)`),
    selectRunLogs: q(`SELECT * FROM run_log WHERE run_id = ? AND seq > ? ORDER BY seq ASC`),
    upsertRelease: q(`INSERT INTO release (id, project_id, version, status, requirement_ids, artifacts_json, rollback, note, created_by, created_at, released_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT(id) DO UPDATE SET
                        status = excluded.status, requirement_ids = excluded.requirement_ids,
                        artifacts_json = excluded.artifacts_json, rollback = excluded.rollback,
                        note = excluded.note, released_at = excluded.released_at`),
    selectRelease: q(`SELECT * FROM release WHERE id = ?`),
    selectReleases: q(`SELECT * FROM release WHERE (? IS NULL OR project_id = ?) ORDER BY created_at DESC`),
    upsertKnowledge: q(`INSERT INTO knowledge_item (id, project_id, type, scope, version, title, content, file_name, file_path,
                          file_size, mime, tags, uploaded_by, status, created_at, updated_at, deleted_at, source, confidence)
                        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                          title = excluded.title, content = excluded.content, tags = excluded.tags,
                          type = excluded.type, scope = excluded.scope, status = excluded.status,
                          project_id = excluded.project_id, updated_at = excluded.updated_at,
                          deleted_at = excluded.deleted_at,
                          source = excluded.source, confidence = excluded.confidence`),
    selectKnowledge: q(`SELECT * FROM knowledge_item WHERE id = ?`),
    selectKnowledgeList: q(`SELECT * FROM knowledge_item
                            WHERE (? IS NULL OR project_id = ? OR project_id IS NULL)
                              AND deleted_at IS NULL ORDER BY created_at DESC`),
    selectKnowledgeDeleted: q(`SELECT * FROM knowledge_item
                               WHERE (? IS NULL OR project_id = ? OR project_id IS NULL)
                                 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC`),
    setKnowledgeDeleted: q(`UPDATE knowledge_item SET deleted_at = ? WHERE id = ?`),
    deleteKnowledge: q(`DELETE FROM knowledge_item WHERE id = ?`),
    upsertSkill: q(`INSERT INTO skill (name, project_id, description, prompt, tools, input_schema, created_by, updated_at, source, source_path, owner, current_version, status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'published')
                    ON CONFLICT(name) DO UPDATE SET
                      project_id = excluded.project_id, description = excluded.description, prompt = excluded.prompt,
                      tools = excluded.tools, input_schema = excluded.input_schema, updated_at = excluded.updated_at,
                      source = excluded.source, source_path = excluded.source_path`),
    selectSetting: q(`SELECT * FROM app_setting WHERE key = ?`),
    upsertSetting: q(`INSERT INTO app_setting (key, value, updated_at) VALUES (?, ?, ?)
                      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    selectSkill: q(`SELECT * FROM skill WHERE name = ?`),
    selectSkills: q(`SELECT * FROM skill WHERE (? IS NULL OR project_id = ? OR project_id IS NULL) ORDER BY name ASC`),
    deleteSkill: q(`DELETE FROM skill WHERE name = ?`),
    insertMember: q(`INSERT OR IGNORE INTO project_member (project_id, user_name, role) VALUES (?, ?, ?)`),
    selectMembers: q(`SELECT * FROM project_member WHERE project_id = ? ORDER BY role, user_name`),
    selectMemberships: q(`SELECT * FROM project_member WHERE user_name = ?`),
    deleteMember: q(`DELETE FROM project_member WHERE project_id = ? AND user_name = ? AND role = ?`),
    insertAssignee: q(`INSERT OR REPLACE INTO task_assignee (task_id, user_name, role, at) VALUES (?, ?, ?, ?)`),
    selectAssignees: q(`SELECT * FROM task_assignee WHERE task_id = ? ORDER BY user_name`),
    selectAllAssignees: q(`SELECT * FROM task_assignee ORDER BY task_id, user_name`),
    selectAssigneesByUser: q(`SELECT * FROM task_assignee WHERE user_name = ?`),
    deleteAssignee: q(`DELETE FROM task_assignee WHERE task_id = ? AND user_name = ?`),
    deleteAssigneesByTask: q(`DELETE FROM task_assignee WHERE task_id = ?`),
    insertMessage: q(`INSERT INTO task_message (task_id, role, author, content, at) VALUES (?, ?, ?, ?, ?)`),
    selectMessages: q(`SELECT * FROM task_message WHERE task_id = ? ORDER BY id ASC`),
    upsertRisk: q(`INSERT INTO risk_item
        (id, project_id, title, category, stage, trigger_json, probability, impact, owner, strategy,
         mitigation, contingency, status, review_due, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title, category = excluded.category, stage = excluded.stage,
          trigger_json = excluded.trigger_json, probability = excluded.probability,
          impact = excluded.impact, owner = excluded.owner, strategy = excluded.strategy,
          mitigation = excluded.mitigation, contingency = excluded.contingency,
          status = excluded.status, review_due = excluded.review_due`),
    selectRisk: q(`SELECT * FROM risk_item WHERE id = ?`),
    selectRisks: q(`SELECT * FROM risk_item WHERE (? IS NULL OR project_id = ?) ORDER BY rowid ASC`),
    upsertIssue: q(`INSERT INTO issue_item
        (id, project_id, title, severity, status, source, owner, run_id, note, dedupe_key, fix_evidence, found_at, closed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title, severity = excluded.severity, status = excluded.status,
          source = excluded.source, owner = excluded.owner, run_id = excluded.run_id,
          note = excluded.note, dedupe_key = excluded.dedupe_key,
          fix_evidence = excluded.fix_evidence, closed_at = excluded.closed_at`),
    selectIssue: q(`SELECT * FROM issue_item WHERE id = ?`),
    selectIssues: q(`SELECT * FROM issue_item WHERE (? IS NULL OR project_id = ?) ORDER BY rowid ASC`),
  };

  function appendEvent(runId, seq, type, payload, at) {
    st.insertEvent.run(runId, seq, type, JSON.stringify(payload ?? null), at ?? nowIso());
  }

  const store = {
    kind: 'sqlite',
    file,

    cacheTemplate(tpl) {
      st.insertTemplate.run(tpl.id, tpl.version, tpl.stage ?? 'build', JSON.stringify(tpl), tpl.owner ?? null);
      return tpl;
    },
    getTemplate(id, version) {
      const row = db.prepare('SELECT definition FROM work_template WHERE id = ? AND version = ?').get(id, version);
      return row ? JSON.parse(row.definition) : null;
    },
    getLatestTemplate(id) {
      const row = db.prepare('SELECT definition FROM work_template WHERE id = ? ORDER BY version DESC LIMIT 1').get(id);
      return row ? JSON.parse(row.definition) : null;
    },

    addRun(run) {
      const at = nowIso();
      // 外键要求模板行存在；未显式缓存时补占位（P1 由模板服务保证先缓存）
      st.ensureTemplate.run(run.templateId, run.templateVersion);
      st.insertProject.run(run.projectId, `(auto) ${run.projectId}`, at);
      st.insertRequirement.run(run.requirementId, run.projectId, `(auto) ${run.requirementId}`, at);
      st.insertRun.run(
        run.id, run.templateId, run.templateVersion, run.projectId, run.requirementId,
        run.repo ?? null, run.sessionId ?? null, run.actor ?? null,
        run.state, run.attempts ?? 1, run.tokensUsed ?? 0, run.costCents ?? 0, at,
      );
      (run.history ?? []).forEach((h, i) => appendEvent(run.id, i + 1, h.event, h, h.at));
      return run;
    },

    getRun(id) {
      const row = st.selectRun.get(id);
      if (!row) throw new Error(`Run 不存在：${id}`);
      const events = st.selectEvents.all(id);
      return {
        id: row.id,
        templateId: row.template_id,
        templateVersion: row.template_version,
        projectId: row.project_id,
        requirementId: row.requirement_id,
        state: row.state,
        attempts: row.attempts,
        sessionIds: row.session_id ? [row.session_id] : [],
        history: events.map((e) => JSON.parse(e.payload)),
      };
    },

    putRun(run) {
      const maxSeq = st.maxSeq.get(run.id).s;
      const history = run.history ?? [];
      if (history.length < maxSeq) {
        throw new Error(`事件不可删：Run ${run.id} 已记录 ${maxSeq} 条，收到 ${history.length} 条`);
      }
      for (let i = maxSeq; i < history.length; i++) {
        const h = history[i];
        appendEvent(run.id, i + 1, h.event, h, h.at);
      }
      st.updateRun.run(
        run.state, run.attempts ?? 1, run.sessionId ?? null, run.actor ?? null,
        run.tokensUsed ?? 0, run.costCents ?? 0,
        ['Done', 'Failed'].includes(run.state) ? nowIso() : null, run.id,
      );
      return run;
    },

    listRuns() {
      return st.selectRuns.all().map((row) => ({
        id: row.id,
        templateId: row.template_id,
        templateVersion: row.template_version,
        projectId: row.project_id,
        requirementId: row.requirement_id,
        state: row.state,
        attempts: row.attempts,
        history: st.selectEvents.all(row.id).map((e) => JSON.parse(e.payload)),
      }));
    },

    recordGate(runId, decision) {
      if (!runId) return;
      const seq = st.maxSeq.get(runId).s + 1;
      appendEvent(runId, seq, 'gate.decision', decision);
    },
    getGate(runId) {
      const row = db.prepare(`SELECT payload FROM work_event
                              WHERE run_id = ? AND type = 'gate.decision'
                              ORDER BY seq DESC LIMIT 1`).get(runId);
      return row ? JSON.parse(row.payload) : null;
    },

    addPushRequest(req) {
      st.insertPush.run(
        req.id, req.runId, req.branch, req.remote, req.preset ?? null,
        req.outcome ?? null, JSON.stringify(req.result ?? null), req.note ?? null,
        req.at ?? nowIso(),
      );
      return req;
    },
    requestsFor(runId) {
      return st.selectPushByRun.all(runId).map(rowToPush);
    },
    listPushRequests(runId) {
      return (runId ? st.selectPushByRun.all(runId) : st.selectPushAll.all()).map(rowToPush);
    },

    addPr(runId, pr) {
      const at = new Date().toISOString();
      st.insertPr.run(runId, pr.number, pr.url ?? null, pr.draft ? 1 : 0, pr.state ?? null, at);
      return { runId, at, ...pr };
    },
    listPrs(runId) {
      return st.selectPrByRun.all(runId).map((r) => ({
        runId: r.run_id, number: r.number, url: r.url ?? undefined,
        draft: r.draft === 1, state: r.state ?? undefined, at: r.created_at,
      }));
    },
    getLatestPr(runId) { return this.listPrs(runId).slice(-1)[0] ?? null; },

    putRequirement(r) {
      const at = r.createdAt ?? nowIso();
      st.insertProject.run(r.projectId, `(auto) ${r.projectId}`, at);
      st.upsertRequirement.run(
      r.id, r.projectId, r.level, r.parentId ?? null, r.title ?? '(untitled)', r.description ?? null,
        r.status ?? 'draft', r.acceptance ?? null, r.phase ?? 'discussion', r.testPassedAt ?? null,
        r.owner ?? null, r.design ?? null, r.deletedAt ?? null, r.updatedAt ?? null, at,
      );
      return this.getRequirement(r.id);
    },
    getRequirement(id) {
      const row = st.selectRequirement.get(id);
      if (!row) throw new Error(`需求不存在：${id}`);
      return rowToRequirement(row);
    },
    listRequirements(projectId) {
      const pid = projectId ?? null;
      return st.selectRequirements.all(pid, pid).map(rowToRequirement);
    },
    addLink(link) {
      const at = nowIso();
      st.insertLink.run(link.src, link.dst, link.kind, at);
      return { ...link, at };
    },
    listLinks() {
      return st.selectLinks.all().map((r) => ({ src: r.src_id, dst: r.dst_id, kind: r.kind, at: r.created_at }));
    },
    removeLink(src, dst, kind) {
      return st.deleteLink.run(src, dst, kind).changes > 0;
    },

    addComment(c) {
      const at = c.at ?? nowIso();
      st.insertComment.run(c.requirementId, c.author, c.role ?? null, c.body, at);
      return { ...c, at };
    },
    listComments(requirementId) {
      return st.selectComments.all(requirementId).map((r) => ({
        id: r.id, requirementId: r.requirement_id, author: r.author,
        role: r.role ?? undefined, body: r.body, at: r.at,
      }));
    },

  putAgent(a) {
    const at = a.createdAt ?? nowIso();
    st.upsertAgent.run(
      a.id, a.projectId ?? 'PRJ-UNSET', a.name, a.role ?? null, a.executorId, a.model ?? null,
      a.systemPrompt ?? null, a.toolsJson ? JSON.stringify(a.toolsJson) : null,
      Array.isArray(a.skills) && a.skills.length ? JSON.stringify(a.skills) : null,
      a.enabled === false ? 0 : 1, at, a.deletedAt ?? null,
    );
      return this.getAgent(a.id);
    },
    getAgent(id) {
      const row = st.selectAgent.get(id);
      if (!row) throw new Error(`Agent 不存在：${id}`);
      return rowToAgent(row);
    },
    listAgents(projectId) {
      const pid = projectId ?? null;
      return st.selectAgents.all(pid, pid).map(rowToAgent);
    },

  putTask(t) {
    const at = t.createdAt ?? nowIso();
    st.upsertTask.run(
      t.id, t.projectId, t.requirementId ?? null, t.kind ?? null, t.templateId ?? null, t.templateVersion ?? null,
    t.agentId ?? null, t.executorId ?? null, t.model ?? null, t.title, t.prompt ?? null, t.workdir ?? null,
    t.workspaceMode ?? null, t.worktreePath ?? null, t.worktreeBranch ?? null, t.executionBackend ?? null,
    t.createdBy ?? null,
        t.reviewer ?? null, t.reviewState ?? null, t.reviewedAt ?? null, t.reviewNote ?? null,
        t.baseCommit ?? null, t.skillsJson ? JSON.stringify(t.skillsJson) : null,
        t.priority ?? 0, t.state ?? 'draft', at, t.startedAt ?? null, t.finishedAt ?? null,
      );
      return this.getTask(t.id);
    },

    setTaskOutputs(taskId, list) {
      const at = nowIso();
      st.deleteTaskOutputs.run(taskId);
      list.forEach((o, i) => {
        st.insertTaskOutput.run(taskId, o.level, o.title, o.description ?? null, o.acceptance ?? null, o.owner ?? null, o.seq ?? i + 1, at);
      });
      return this.listTaskOutputs(taskId);
    },
    listTaskOutputs(taskId) {
      return st.selectTaskOutputs.all(taskId).map((r) => ({
        id: r.id, taskId: r.task_id, level: r.level, title: r.title, description: r.description ?? null,
        acceptance: r.acceptance ?? null, owner: r.owner ?? null, seq: r.seq,
      }));
    },
    getTask(id) {
      const row = st.selectTask.get(id);
      if (!row) throw new Error(`任务不存在：${id}`);
      return rowToTask(row);
    },
    listTasks(projectId) {
      const pid = projectId ?? null;
      return st.selectTasks.all(pid, pid).map(rowToTask);
    },

    putExecRun(run) {
      st.upsertExecRun.run(
        run.id, run.taskId, run.agentId ?? null, run.executorId ?? null, run.state,
        run.exitCode ?? null, run.summary ?? null, run.startedAt ?? nowIso(), run.finishedAt ?? null,
      );
      return this.getExecRun(run.id);
    },
    getExecRun(id) {
      const row = st.selectExecRun.get(id);
      return row ? rowToExecRun(row) : null;
    },
    listExecRuns(taskId) {
      const tid = taskId ?? null;
      return st.selectExecRuns.all(tid, tid).map(rowToExecRun);
    },

    appendLogs(runId, entries) {
      const have = st.selectRunLogs.all(runId, 0);
      let seq = have.length ? Math.max(...have.map((r) => r.seq)) : 0;
      const out = [];
      for (const e of entries) {
        seq += 1;
        const at = e.at ?? nowIso();
        st.insertRunLog.run(runId, seq, e.stream ?? 'stdout', String(e.text ?? ''), at);
        out.push({ runId, seq, stream: e.stream ?? 'stdout', text: String(e.text ?? ''), at });
      }
      return out;
    },
    listLogs(runId, afterSeq = 0) {
      return st.selectRunLogs.all(runId, afterSeq).map((r) => ({
        runId: r.run_id, seq: r.seq, stream: r.stream, text: r.text, at: r.at,
      }));
    },

    putRelease(r) {
      st.upsertRelease.run(
        r.id, r.projectId, r.version, r.status ?? 'draft',
        JSON.stringify(r.requirementIds ?? []),
        JSON.stringify(r.artifacts ?? []),
        r.rollback ?? null, r.note ?? null, r.createdBy ?? null,
        r.createdAt ?? nowIso(), r.releasedAt ?? null,
      );
      return this.getRelease(r.id);
    },

    /* ---------------- 交付件快照 ---------------- */
    putSnapshot(s) {
      st.insertSnapshot.run(
        s.id, s.projectId, s.releaseId ?? null, s.version, s.commitHash ?? null,
        s.workspacePath, s.totalFiles, s.totalBytes,
        s.categories ? JSON.stringify(s.categories) : null,
        s.createdBy ?? null, s.createdAt ?? nowIso(),
      );
      return this.getSnapshot(s.id);
    },
    getSnapshot(id) {
      const row = st.selectSnapshot.get(id);
      return row ? rowToSnapshot(row) : null;
    },
    listSnapshots(projectId) {
      const pid = projectId ?? null;
      return st.selectSnapshots.all(pid, pid).map(rowToSnapshot);
    },
    putSnapshotFiles(snapshotId, files) {
      for (const f of files) {
        st.insertSnapshotFile.run(snapshotId, f.category, f.relPath, f.size ?? 0, f.sha256 ?? '', f.mtime ?? null);
      }
      return this.listSnapshotFiles(snapshotId);
    },
    listSnapshotFiles(snapshotId) {
      return st.selectSnapshotFiles.all(snapshotId).map((r) => ({
        snapshotId: r.snapshot_id, category: r.category, relPath: r.rel_path,
        size: r.size, sha256: r.sha256, mtime: r.mtime ?? null,
      }));
    },

    /* ---------------- 需求文档（多版本） ---------------- */
    putRequirementDoc(doc) {
      const version = doc.version
        ?? (st.maxRequirementDocVersion.get(doc.requirementId).v + 1);
      const id = doc.id ?? `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      st.insertRequirementDoc.run(
        id, doc.requirementId, doc.docType, version,
        doc.title ?? null, doc.content, doc.summary ?? null,
        doc.filePath ?? null,
        doc.sourceTaskId ?? null, doc.sourceKind ?? 'generated',
        doc.createdBy ?? null, doc.createdAt ?? nowIso(),
      );
      return this.getRequirementDoc(doc.requirementId, version);
    },
    listRequirementDocs(requirementId) {
      return st.selectRequirementDocs.all(requirementId).map(rowToRequirementDoc);
    },
    getRequirementDoc(requirementId, version) {
      const row = st.selectRequirementDoc.get(requirementId, version);
      return row ? rowToRequirementDoc(row) : null;
    },

    /* ---------------- AR ↔ 代码关联与实现状态 ---------------- */
    setArLinks(requirementId, links) {
      const at = nowIso();
      for (const l of links) {
        st.insertArLink.run(requirementId, l.relPath, l.source ?? 'manual', l.taskId ?? null, l.addedBy ?? null, at);
      }
      return this.listArLinks(requirementId);
    },
    listArLinks(requirementId) {
      return st.selectArLinks.all(requirementId).map((r) => ({
        requirementId: r.requirement_id, relPath: r.rel_path, source: r.source,
        taskId: r.task_id ?? null, addedBy: r.added_by ?? null, addedAt: r.added_at,
      }));
    },
    removeArLink(requirementId, relPath) {
      return st.deleteArLink.run(requirementId, relPath).changes > 0;
    },
    clearArLinks(requirementId) {
      return st.deleteArLinks.run(requirementId).changes;
    },
    putArImpl(rec) {
      st.upsertArImpl.run(
        rec.requirementId, rec.status, rec.arHash ?? null, rec.filesHash ?? null,
        rec.aiVerdict ?? null, rec.aiReason ?? null, rec.checkedAt ?? nowIso(), rec.checkedBy ?? null,
      );
      return this.getArImpl(rec.requirementId);
    },
    getArImpl(requirementId) {
      const r = st.selectArImpl.get(requirementId);
      return r ? {
        requirementId: r.requirement_id, status: r.status, arHash: r.ar_hash ?? null,
        filesHash: r.files_hash ?? null, aiVerdict: r.ai_verdict ?? null,
        aiReason: r.ai_reason ?? null, checkedAt: r.checked_at ?? null, checkedBy: r.checked_by ?? null,
      } : null;
    },
    listArImpls() {
      return st.selectAllArImpl.all().map((r) => ({
        requirementId: r.requirement_id, status: r.status, arHash: r.ar_hash ?? null,
        filesHash: r.files_hash ?? null, aiVerdict: r.ai_verdict ?? null,
        aiReason: r.ai_reason ?? null, checkedAt: r.checked_at ?? null, checkedBy: r.checked_by ?? null,
      }));
    },

    putProject(p) {
      st.upsertProject.run(
        p.id, p.name ?? p.id, p.customer ?? null, p.productLine ?? null,
        p.stage ?? 'concept', p.description ?? null, p.manager ?? null,
        p.workspacePath ?? null, p.workspaceKind ?? null,
      p.workspaceCategories ? JSON.stringify(p.workspaceCategories) : null,
      p.taskTimeoutMs ?? null,
      p.createdAt ?? nowIso(),
      );
      return this.getProject(p.id);
    },
    getProject(id) {
      const row = st.selectProject.get(id);
      return row ? rowToProject(row) : null;
    },
    listProjects() {
      return st.selectProjects.all().map(rowToProject);
    },

    putKnowledge(k) {
      st.upsertKnowledge.run(
        k.id, k.projectId ?? null, k.type ?? 'standard', k.scope ?? 'org',
        k.title ?? k.id, k.content ?? null, k.fileName ?? null, k.filePath ?? null,
        k.fileSize ?? null, k.mime ?? null, k.tags ? JSON.stringify(k.tags) : null,
        k.uploadedBy ?? null, k.status ?? 'active',
        k.createdAt ?? nowIso(), k.updatedAt ?? null, k.deletedAt ?? null,
        k.source ?? null, k.confidence ?? null,
      );
      return this.getKnowledge(k.id);
    },
    getKnowledge(id) {
      const row = st.selectKnowledge.get(id);
      return row ? rowToKnowledge(row) : null;
    },
    listKnowledge(projectId) {
      const pid = projectId ?? null;
      return st.selectKnowledgeList.all(pid, pid).map(rowToKnowledge);
    },
    listDeletedKnowledge(projectId) {
      const pid = projectId ?? null;
      return st.selectKnowledgeDeleted.all(pid, pid).map(rowToKnowledge);
    },
    softDeleteKnowledge(id, at = nowIso()) {
      return st.setKnowledgeDeleted.run(at, id).changes > 0;
    },
    restoreKnowledge(id) {
      return st.setKnowledgeDeleted.run(null, id).changes > 0;
    },
    deleteKnowledge(id) {
      return st.deleteKnowledge.run(id).changes > 0;
    },

    putSkill(s) {
      st.upsertSkill.run(
        s.name, s.projectId ?? null, s.description ?? null, s.prompt ?? null,
        s.tools ? JSON.stringify(s.tools) : null, s.inputSchema ? JSON.stringify(s.inputSchema) : null,
        s.createdBy ?? null, s.updatedAt ?? nowIso(),
        s.source ?? null, s.sourcePath ?? null,
        s.owner ?? s.createdBy ?? 'platform',
      );
      return this.getSkill(s.name);
    },
    getSkill(name) {
      const row = st.selectSkill.get(name);
      return row ? rowToSkill(row) : null;
    },
    listSkills(projectId) {
      const pid = projectId ?? null;
      return st.selectSkills.all(pid, pid).map(rowToSkill);
    },
    deleteSkill(name) {
      return st.deleteSkill.run(name).changes > 0;
    },
    getSetting(key) {
      const row = st.selectSetting.get(key);
      return row ? { key: row.key, value: row.value ?? null, updatedAt: row.updated_at ?? null } : null;
    },
    putSetting(key, value) {
      const now = nowIso();
      st.upsertSetting.run(key, value == null ? null : String(value), now);
      return { key, value: value == null ? null : String(value), updatedAt: now };
    },

    putMember(m) {
      st.insertMember.run(m.projectId, m.userName, m.role);
      return { ...m };
    },
    listMembers(projectId) {
      return st.selectMembers.all(projectId).map((r) => ({ projectId: r.project_id, userName: r.user_name, role: r.role }));
    },
    membershipsOf(userName) {
      return st.selectMemberships.all(userName).map((r) => ({ projectId: r.project_id, role: r.role }));
    },
    removeMember(projectId, userName, role) {
      return st.deleteMember.run(projectId, userName, role).changes > 0;
    },

    setAssignees(taskId, list) {
      const at = nowIso();
      st.deleteAssigneesByTask.run(taskId);      // 全量替换语义：重新派发即覆盖
      for (const a of list) st.insertAssignee.run(taskId, a.userName, a.role ?? null, at);
      return this.listAssignees(taskId);
    },
    clearAssignees(taskId) {
      st.deleteAssigneesByTask.run(taskId);
      return [];
    },
    listAssignees(taskId) {
      return st.selectAssignees.all(taskId).map((r) => ({ taskId: r.task_id, userName: r.user_name, role: r.role ?? null }));
    },
    /** 一次读出全部指派关系：列表页按需求算责任人时不再逐任务查（避开 N+1） */
    listAllAssignees() {
      return st.selectAllAssignees.all().map((r) => ({ taskId: r.task_id, userName: r.user_name, role: r.role ?? null }));
    },
    tasksOfAssignee(userName) {
      return st.selectAssigneesByUser.all(userName).map((r) => r.task_id);
    },

    addMessage(m) {
      const at = m.at ?? nowIso();
      st.insertMessage.run(m.taskId, m.role, m.author ?? null, String(m.content ?? ''), at);
      return { ...m, at };
    },
    listMessages(taskId) {
      return st.selectMessages.all(taskId).map((r) => ({
        id: r.id, taskId: r.task_id, role: r.role, author: r.author ?? null, content: r.content, at: r.at,
      }));
    },
    getRelease(id) {
      const row = st.selectRelease.get(id);
      return row ? rowToRelease(row) : null;
    },
    listReleases(projectId) {
      const pid = projectId ?? null;
      return st.selectReleases.all(pid, pid).map(rowToRelease);
    },
    addDispatch(d) {
      const at = d.at ?? nowIso();
      st.insertDispatch.run(d.runId, d.executorId, d.phase ?? null, d.status,
        d.detail ? JSON.stringify(d.detail) : null, at);
      return { ...d, at };
    },
    listDispatches(runId) {
      const rid = runId ?? null;
      return st.selectDispatches.all(rid, rid).map((r) => ({
        id: r.id, runId: r.run_id, executorId: r.executor_id, phase: r.phase ?? undefined,
        status: r.status, detail: r.detail ? JSON.parse(r.detail) : null, at: r.at,
      }));
    },

    wasDelivered(id) { return Boolean(st.selectWebhook.get(id)); },
    addWebhook(rec) {
      const at = nowIso();
      st.insertWebhook.run(rec.id, rec.event, rec.runId ?? null, rec.action, rec.payload ? JSON.stringify(rec.payload) : null, at);
      return { ...rec, at };
    },
    listWebhooks() {
      return st.selectWebhooks.all().map((r) => ({
        id: r.id, event: r.event, runId: r.run_id ?? undefined, action: r.action,
        payload: r.payload ? JSON.parse(r.payload) : undefined, at: r.at,
      }));
    },

    putRisk(r) {
      const at = nowIso();
      st.upsertRisk.run(
        r.id, r.projectId ?? 'PRJ-UNSET', r.title, r.category, r.stage ?? null,
        JSON.stringify(r.trigger ?? null), r.probability, r.impact, r.owner, r.strategy ?? null,
        r.mitigation ?? null, r.contingency ?? null, r.status ?? 'watch', r.reviewDue, at,
      );
      return this.getRisk(r.id);
    },
    getRisk(id) {
      const row = st.selectRisk.get(id);
      if (!row) throw new Error(`风险不存在：${id}`);
      return rowToRisk(row);
    },
    listRisks(projectId) {
      const pid = projectId ?? null;
      return st.selectRisks.all(pid, pid).map(rowToRisk);
    },

    putIssue(i) {
      st.upsertIssue.run(
        i.id, i.projectId ?? 'PRJ-UNSET', i.title, i.severity, i.status ?? 'open',
        i.source ?? 'manual', i.owner ?? null, i.runId ?? null, i.note ?? null,
        i.dedupeKey ?? null, i.fixEvidence ?? null, i.foundAt ?? nowIso(), i.closedAt ?? null,
      );
      return this.getIssue(i.id);
    },
    getIssue(id) {
      const row = st.selectIssue.get(id);
      if (!row) throw new Error(`问题不存在：${id}`);
      return rowToIssue(row);
    },
    listIssues(projectId) {
      const pid = projectId ?? null;
      return st.selectIssues.all(pid, pid).map(rowToIssue);
    },

    /**
     * 连根删除一个项目：需求、作业、运行日志、发布、风险、问题、成员、项目级知识/技能/智能体。
     * 组织级知识（project_id IS NULL）保留。
     * 全部在一个事务里，要么全删要么全不删。
     */
    purgeProject(projectId) {
      const counts = {};
      const run = (label, sql, ...args) => {
        const r = db.prepare(sql).run(...args);
        counts[label] = Number(r.changes ?? 0);
      };
      db.exec('BEGIN');
      try {
        // 1) 任务相关的子表（先取 id 再删）
        const taskIds = db.prepare('SELECT id FROM task WHERE project_id = ?').all(projectId).map((r) => r.id);
        const runIds = taskIds.length
          ? db.prepare(`SELECT id FROM run WHERE task_id IN (${taskIds.map(() => '?').join(',')})`).all(...taskIds).map((r) => r.id)
          : [];
        if (runIds.length) {
          run('run_logs', `DELETE FROM run_log WHERE run_id IN (${runIds.map(() => '?').join(',')})`, ...runIds);
        }
        if (taskIds.length) {
          const ph = taskIds.map(() => '?').join(',');
          run('task_messages', `DELETE FROM task_message WHERE task_id IN (${ph})`, ...taskIds);
          run('task_assignees', `DELETE FROM task_assignee WHERE task_id IN (${ph})`, ...taskIds);
          run('runs', `DELETE FROM run WHERE task_id IN (${ph})`, ...taskIds);
        }
        run('tasks', 'DELETE FROM task WHERE project_id = ?', projectId);

        // 2) 需求相关
        const reqIds = db.prepare('SELECT id FROM requirement WHERE project_id = ?').all(projectId).map((r) => r.id);
        if (reqIds.length) {
          const ph = reqIds.map(() => '?').join(',');
          run('requirement_comments', `DELETE FROM requirement_comment WHERE requirement_id IN (${ph})`, ...reqIds);
          run('requirement_links', `DELETE FROM requirement_link WHERE src_id IN (${ph}) OR dst_id IN (${ph})`, ...reqIds, ...reqIds);
        }
        run('requirements', 'DELETE FROM requirement WHERE project_id = ?', projectId);

        // 3) 其余按 project_id 直接删
        run('releases', 'DELETE FROM release WHERE project_id = ?', projectId);
        run('risks', 'DELETE FROM risk_item WHERE project_id = ?', projectId);
        run('issues', 'DELETE FROM issue_item WHERE project_id = ?', projectId);
        run('stage_gates', 'DELETE FROM stage_gate WHERE project_id = ?', projectId);
        run('agents', 'DELETE FROM agent WHERE project_id = ?', projectId);
        run('skills', 'DELETE FROM skill WHERE project_id = ?', projectId);
        run('knowledge', 'DELETE FROM knowledge_item WHERE project_id = ?', projectId);
        run('members', 'DELETE FROM project_member WHERE project_id = ?', projectId);
        run('project', 'DELETE FROM project WHERE id = ?', projectId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
        throw e;
      }
      return counts;
    },

    close() { db.close(); },
  };

  function rowToPush(row) {
    return {
      id: row.id, runId: row.run_id, branch: row.branch, remote: row.remote,
      preset: row.preset ?? undefined, outcome: row.outcome ?? undefined,
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      note: row.note ?? undefined, at: row.requested_at,
    };
  }

  function rowToRequirement(row) {
    return {
      id: row.id, projectId: row.project_id, level: row.level,
      parentId: row.parent_id ?? null, title: row.title, description: row.description ?? null, status: row.status,
      acceptance: row.acceptance ?? null, phase: row.phase ?? 'discussion', createdAt: row.created_at,
      testPassedAt: row.test_passed_at ?? null,
      owner: row.owner ?? null, design: row.design ?? null,
      deletedAt: row.deleted_at ?? null, updatedAt: row.updated_at ?? null,
    };
  }

  function rowToRisk(row) {
    return {
      id: row.id, projectId: row.project_id, title: row.title, category: row.category,
      stage: row.stage ?? null,
      trigger: row.trigger_json ? JSON.parse(row.trigger_json) : null,
      probability: row.probability, impact: row.impact, owner: row.owner,
      strategy: row.strategy ?? null, mitigation: row.mitigation ?? null,
      contingency: row.contingency ?? null, status: row.status, reviewDue: row.review_due,
    };
  }

  function rowToIssue(row) {
    return {
      id: row.id, projectId: row.project_id, title: row.title, severity: row.severity,
      status: row.status, source: row.source, owner: row.owner ?? null, runId: row.run_id ?? null,
      note: row.note ?? null, dedupeKey: row.dedupe_key ?? null, fixEvidence: row.fix_evidence ?? null,
      foundAt: row.found_at, closedAt: row.closed_at ?? null,
    };
  }

  function rowToAgent(row) {
    return {
      id: row.id, projectId: row.project_id, name: row.name, role: row.role ?? null,
      executorId: row.executor_id, model: row.model ?? null, systemPrompt: row.system_prompt ?? null,
      toolsJson: row.tools_json ? JSON.parse(row.tools_json) : null,
      skills: row.skills_json ? JSON.parse(row.skills_json) : [],
      enabled: row.enabled === 1, createdAt: row.created_at,
      deletedAt: row.deleted_at ?? null,
    };
  }

  function rowToTask(row) {
    return {
      id: row.id, projectId: row.project_id, requirementId: row.requirement_id ?? null,
      kind: row.kind ?? null,
      templateId: row.template_id ?? null, templateVersion: row.template_version ?? null,
    agentId: row.agent_id ?? null, executorId: row.executor_id ?? null, model: row.model ?? null,
    title: row.title, prompt: row.prompt ?? null, workdir: row.workdir ?? null,
    workspaceMode: row.workspace_mode ?? null, worktreePath: row.worktree_path ?? null,
    worktreeBranch: row.worktree_branch ?? null, executionBackend: row.execution_backend ?? null,
    createdBy: row.created_by ?? null,
      reviewer: row.reviewer ?? null, reviewState: row.review_state ?? null,
      reviewedAt: row.reviewed_at ?? null, reviewNote: row.review_note ?? null,
      baseCommit: row.base_commit ?? null, skillsJson: row.skills_json ? JSON.parse(row.skills_json) : null,
      priority: row.priority, state: row.state,
      createdAt: row.created_at, startedAt: row.started_at ?? null, finishedAt: row.finished_at ?? null,
    };
  }

  function rowToExecRun(row) {
    return {
      id: row.id, taskId: row.task_id, agentId: row.agent_id ?? null, executorId: row.executor_id ?? null,
      state: row.state, exitCode: row.exit_code ?? null, summary: row.summary ?? null,
      startedAt: row.started_at, finishedAt: row.finished_at ?? null,
    };
  }

  function rowToRelease(row) {
    return {
      id: row.id, projectId: row.project_id, version: row.version, status: row.status,
      requirementIds: row.requirement_ids ? JSON.parse(row.requirement_ids) : [],
      artifacts: row.artifacts_json ? JSON.parse(row.artifacts_json) : [],
      rollback: row.rollback ?? null, note: row.note ?? null,
      createdBy: row.created_by ?? null, createdAt: row.created_at, releasedAt: row.released_at ?? null,
    };
  }

function rowToProject(row) {
  return {
    id: row.id, name: row.name, customer: row.customer ?? null,
    productLine: row.product_line ?? null, stage: row.stage,
    description: row.description ?? null, manager: row.manager ?? null,
    workspacePath: row.workspace_path ?? null, workspaceKind: row.workspace_kind ?? null,
    workspaceCategories: row.workspace_categories ? JSON.parse(row.workspace_categories) : null,
    taskTimeoutMs: row.task_timeout_ms ?? null,
    createdAt: row.created_at,
  };
}

function rowToRequirementDoc(row) {
  return {
    id: row.id, requirementId: row.requirement_id, docType: row.doc_type,
    version: row.version, title: row.title ?? null, content: row.content,
    summary: row.summary ?? null, filePath: row.file_path ?? null, sourceTaskId: row.source_task_id ?? null,
    sourceKind: row.source_kind, createdBy: row.created_by ?? null, createdAt: row.created_at,
  };
}

function rowToSnapshot(row) {
  return {
    id: row.id, projectId: row.project_id, releaseId: row.release_id ?? null,
    version: row.version, commitHash: row.commit_hash ?? null,
    workspacePath: row.workspace_path, totalFiles: row.total_files, totalBytes: row.total_bytes,
    categories: row.categories_json ? JSON.parse(row.categories_json) : [],
    createdBy: row.created_by ?? null, createdAt: row.created_at,
  };
}

  function rowToKnowledge(row) {
    return {
      id: row.id, projectId: row.project_id ?? null, type: row.type, scope: row.scope,
      title: row.title, content: row.content ?? null,
      fileName: row.file_name ?? null, filePath: row.file_path ?? null,
      fileSize: row.file_size ?? null, mime: row.mime ?? null,
      tags: row.tags ? JSON.parse(row.tags) : [],
      uploadedBy: row.uploaded_by ?? null, status: row.status,
      source: row.source ?? null, confidence: row.confidence ?? null,
      deletedAt: row.deleted_at ?? null,
      createdAt: row.created_at, updatedAt: row.updated_at ?? null,
    };
  }

  function rowToSkill(row) {
    return {
      name: row.name, projectId: row.project_id ?? null,
      description: row.description ?? null, prompt: row.prompt ?? null,
      tools: row.tools ? JSON.parse(row.tools) : [],
      inputSchema: row.input_schema ? JSON.parse(row.input_schema) : null,
      createdBy: row.created_by ?? null, updatedAt: row.updated_at ?? null,
      source: row.source ?? null, sourcePath: row.source_path ?? null,
      status: row.status ?? null,
    };
  }

  return store;
}
