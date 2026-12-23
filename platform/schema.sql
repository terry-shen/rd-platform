-- AI 研发作业平台 · 控制面 SQLite schema（P0 版）
-- 对应文档：§5.2 作业面核心表 / §5.4 资产面与 PK 表 / 项目维度与需求分解设计 §5
-- 约定：时间统一 ISO8601 文本；金额与 Token 用 INTEGER；枚举用 CHECK 约束。

PRAGMA foreign_keys = ON;

-- ---------- 项目与需求树（ADR-010） ----------
CREATE TABLE IF NOT EXISTS project (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  customer      TEXT,
  product_line  TEXT,
  stage         TEXT NOT NULL DEFAULT 'concept'
                CHECK (stage IN ('concept','plan','develop','verify','release','lifecycle')),
  milestones    TEXT,                 -- JSON 数组
    baseline_json TEXT,                 -- 基线指标（P0 采集后回填）
      description   TEXT,                 -- 项目信息说明（目标 / 范围 / 边界）
      manager       TEXT,                 -- 项目负责人用户名（登录后能看到这个项目）
      workspace_path TEXT,                -- 项目操作空间：本地目录绝对路径
      workspace_kind TEXT,                -- git / dir（绑定时探测）
      workspace_categories TEXT,          -- JSON：交付件分类 [{key,label,dir,order}]
      task_timeout_ms INTEGER,            -- 单轮讨论/作业超时（毫秒）；NULL 用全局默认
      created_at    TEXT NOT NULL
    );

  -- 交付版本归档：把一个版本的交付件清单冻结下来（不随目录变化）
  CREATE TABLE IF NOT EXISTS delivery_snapshot (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL,
    release_id      TEXT,
    version         TEXT NOT NULL,
    commit_hash     TEXT,
    workspace_path  TEXT NOT NULL,
    total_files     INTEGER NOT NULL,
    total_bytes     INTEGER NOT NULL,
    categories_json TEXT,
    created_by      TEXT,
    created_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_snapshot_project ON delivery_snapshot(project_id, version);

  CREATE TABLE IF NOT EXISTS delivery_file (
    snapshot_id TEXT NOT NULL,
    category    TEXT NOT NULL,
    rel_path    TEXT NOT NULL,
    size        INTEGER NOT NULL,
    sha256      TEXT NOT NULL,
    mtime       TEXT,
    PRIMARY KEY (snapshot_id, rel_path)
  );
  CREATE INDEX IF NOT EXISTS idx_delivery_file_cat ON delivery_file(snapshot_id, category);

  -- AR 与代码文件的关联：实现任务的 git 变更自动挂 / 人工指定 / 智能体建议
  CREATE TABLE IF NOT EXISTS ar_code_link (
    requirement_id TEXT NOT NULL,
    rel_path       TEXT NOT NULL,
    source         TEXT NOT NULL,        -- task-git / manual / ai-suggested
    task_id        TEXT,
    added_by       TEXT,
    added_at       TEXT NOT NULL,
    PRIMARY KEY (requirement_id, rel_path)
  );
  CREATE INDEX IF NOT EXISTS idx_ar_link_req ON ar_code_link(requirement_id);

  -- AR 实现状态与漂移基线
  CREATE TABLE IF NOT EXISTS ar_implementation (
    requirement_id TEXT PRIMARY KEY,
    status         TEXT NOT NULL,        -- unimplemented / implemented / needs_review / drifted
    ar_hash        TEXT,                 -- 校验时 AR 描述哈希
    files_hash     TEXT,                 -- 校验时关联文件合并哈希
    ai_verdict     TEXT,                 -- matched / partial / mismatched
    ai_reason      TEXT,
    checked_at     TEXT,
    checked_by     TEXT
  );

  -- 需求文档：每个需求按层级沉淀一份文档，可多版本迭代
  CREATE TABLE IF NOT EXISTS requirement_doc (
    id             TEXT PRIMARY KEY,
    requirement_id TEXT NOT NULL,
    doc_type       TEXT NOT NULL,     -- requirement-analysis / system-design / functional-design / detailed-design / implementation-note
    version        INTEGER NOT NULL,
    title          TEXT,
    content        TEXT NOT NULL,     -- markdown
    summary        TEXT,              -- 相对上一版的变更摘要（模型生成）
    file_path      TEXT,              -- 任务工作目录产出文件的绝对路径（工作区文档）
    source_task_id TEXT,
    source_kind    TEXT NOT NULL,     -- generated / manual
    created_by     TEXT,
    created_at     TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_req_doc_version ON requirement_doc(requirement_id, version);
  CREATE INDEX IF NOT EXISTS idx_req_doc_req ON requirement_doc(requirement_id);

CREATE TABLE IF NOT EXISTS project_member (
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  user_name  TEXT NOT NULL,
  role       TEXT NOT NULL
             CHECK (role IN ('req_manager','se','designer','developer','tester','pm','quality')),
  PRIMARY KEY (project_id, user_name, role)
);

-- 需求树：新模型 RR→IR→SR→AR；旧 CR/OR 数据保留兼容，相邻性由应用层校验
CREATE TABLE IF NOT EXISTS requirement (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  level      TEXT NOT NULL CHECK (level IN ('RR','CR','OR','IR','SR','AR')),
  parent_id  TEXT REFERENCES requirement(id),
  title      TEXT NOT NULL,
  description TEXT,                   -- 详细说明（从上一环节分析文档提炼，补充标题）
  status     TEXT NOT NULL DEFAULT 'draft'
             CHECK (status IN ('draft','approved','in_progress','done','testing','verified','rejected')),
  acceptance TEXT,                    -- 验收标准（OR/SR/AR 必填，由门禁校验）
  owner      TEXT,
  design     TEXT,                    -- 设计说明 / 方案要点（明细里展示）
  deleted_at TEXT,                    -- 软删除：为追溯保留历史，不在树上显示
  updated_at TEXT,
  entered_at TEXT,                    -- 进入本层时间（算停留时长）
  left_at    TEXT,                    -- 离开本层时间
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_req_project_level ON requirement(project_id, level);
CREATE INDEX IF NOT EXISTS idx_req_parent ON requirement(parent_id);

CREATE TABLE IF NOT EXISTS requirement_link (
  src_id  TEXT NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  dst_id  TEXT NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  kind    TEXT NOT NULL CHECK (kind IN ('derives','verifies','implements')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (src_id, dst_id, kind)
);

CREATE TABLE IF NOT EXISTS stage_gate (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  gate        TEXT NOT NULL CHECK (gate IN ('D1','D2','D3','D4','D5')),
  verdict     TEXT NOT NULL CHECK (verdict IN ('pass','fail','conditional')),
  evidence_ref TEXT,                  -- 无证据视为未通过
  decided_by  TEXT,
  decided_at  TEXT NOT NULL
);

-- ---------- 作业模板与实例 ----------
CREATE TABLE IF NOT EXISTS work_template (
  id         TEXT NOT NULL,
  version    INTEGER NOT NULL,
  stage      TEXT NOT NULL,
  definition TEXT NOT NULL,           -- YAML 原文快照（Git 为真相源，这里存索引与快照）
  owner      TEXT,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deprecated')),
  git_ref    TEXT,
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS work_run (
  id               TEXT PRIMARY KEY,
  template_id      TEXT NOT NULL,
  template_version INTEGER NOT NULL,
  project_id       TEXT NOT NULL REFERENCES project(id),
  requirement_id   TEXT NOT NULL REFERENCES requirement(id),
  repo             TEXT,
  executor_type    TEXT NOT NULL CHECK (executor_type IN ('agent','human','hybrid')),
  session_id       TEXT,              -- 当前 Session（重试换新 Session，Run 不变）
  actor            TEXT,
  state            TEXT NOT NULL DEFAULT 'Draft'
                   CHECK (state IN ('Draft','Ready','Running','Blocked','InReview','GateCheck','Done','Failed')),
  attempts         INTEGER NOT NULL DEFAULT 1,
  tokens_used      INTEGER NOT NULL DEFAULT 0,
  cost_cents       INTEGER NOT NULL DEFAULT 0,
  started_at       TEXT,
  finished_at      TEXT,
  FOREIGN KEY (template_id, template_version) REFERENCES work_template(id, version)
);
CREATE INDEX IF NOT EXISTS idx_run_project ON work_run(project_id);
CREATE INDEX IF NOT EXISTS idx_run_req ON work_run(requirement_id);
CREATE INDEX IF NOT EXISTS idx_run_state ON work_run(state);

CREATE TABLE IF NOT EXISTS work_event (
  run_id  TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  seq     INTEGER NOT NULL,
  type    TEXT NOT NULL,
  payload TEXT,                       -- JSON
  at      TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS work_artifact (
  run_id TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  kind   TEXT NOT NULL,
  uri    TEXT NOT NULL,
  hash   TEXT,
  meta   TEXT,
  PRIMARY KEY (run_id, kind, uri)
);

CREATE TABLE IF NOT EXISTS work_metric (
  run_id TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  name   TEXT NOT NULL,
  value  REAL NOT NULL,
  unit   TEXT,
  at     TEXT NOT NULL
);

-- ---------- 门禁与发现 ----------
CREATE TABLE IF NOT EXISTS gate_result (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  phase      TEXT NOT NULL CHECK (phase IN ('pre_push','post_push')),
  gate_kind  TEXT NOT NULL,
  tool       TEXT,
  status     TEXT NOT NULL CHECK (status IN ('pass','fail','error','skipped')),
  scope      TEXT CHECK (scope IN ('run','merge')),
  findings_ref TEXT,                  -- 原始日志只存引用
  at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quality_finding (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id       TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  tool         TEXT NOT NULL,
  rule         TEXT NOT NULL,         -- 规则标识（无 rule 的 finding 不得入库）
  severity     TEXT NOT NULL CHECK (severity IN ('blocker','critical','major','minor')),
  file         TEXT,
  line         INTEGER,
  message      TEXT,
  waived       INTEGER NOT NULL DEFAULT 0,
  waive_reason TEXT,                  -- 豁免必须留痕
  created_at   TEXT NOT NULL
);

-- 平台中介 push 的审计（ADR-012）：请求、审批结果、执行结果
CREATE TABLE IF NOT EXISTS push_request (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  branch       TEXT NOT NULL,
  remote       TEXT NOT NULL,
  preset       TEXT,
  outcome      TEXT,                  -- allowed-once / rejected / cancelled / unavailable / error / failed
  result_json  TEXT,                  -- 执行器返回（pushed / simulated）
  note         TEXT,
  requested_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_run ON push_request(run_id);

-- 平台代建的 PR（ADR-014）：一个 Run 可能对应多个 PR（重开/补提）
CREATE TABLE IF NOT EXISTS pull_request (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  number     INTEGER NOT NULL,
  url        TEXT,
  draft      INTEGER NOT NULL DEFAULT 1,
  state      TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pr_run ON pull_request(run_id);

-- Webhook 投递去重与审计（ADR-018）：同一 delivery id 只处理一次
CREATE TABLE IF NOT EXISTS webhook_delivery (
  id       TEXT PRIMARY KEY,
  event    TEXT NOT NULL,
  run_id   TEXT,
  action   TEXT NOT NULL,
  payload  TEXT,
  at       TEXT NOT NULL
);

-- 问题/缺陷台账（ADR-020）：关闭必须带修复证据
CREATE TABLE IF NOT EXISTS issue_item (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL DEFAULT 'PRJ-UNSET',
  title         TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('blocker','critical','major','minor')),
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','in_progress','fixed','verified','closed','wontfix')),
  source        TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','gate','review','prod')),
  owner         TEXT,
  run_id        TEXT,
  note          TEXT,
  dedupe_key    TEXT,                 -- 同一条门禁 finding 不重复建单
  fix_evidence  TEXT,
  found_at      TEXT NOT NULL,
  closed_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_issue_project ON issue_item(project_id);

-- 需求讨论（ADR-025）：讨论是需求的一部分，不是散落的 IM 消息
CREATE TABLE IF NOT EXISTS requirement_comment (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  requirement_id TEXT NOT NULL,
  author         TEXT NOT NULL,
  role           TEXT,
  body           TEXT NOT NULL,
  at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comment_req ON requirement_comment(requirement_id);

-- 作业派发记录：哪个执行器、什么时候、结果如何（ADR-025）
CREATE TABLE IF NOT EXISTS run_dispatch (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL,
  executor_id TEXT NOT NULL,
  phase       TEXT,
  status      TEXT NOT NULL,
  detail      TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dispatch_run ON run_dispatch(run_id);

-- ============ 作业引擎（ADR-027）：Agent / 任务 / 运行 / 日志 ============

CREATE TABLE IF NOT EXISTS agent (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL DEFAULT 'PRJ-UNSET',
  name          TEXT NOT NULL,
  role          TEXT,
  executor_id   TEXT NOT NULL,          -- opencode / claude-code / codex / dsh
  model         TEXT,                   -- 如 volcengine/deepseek-v4.1-flash
  system_prompt TEXT,
  tools_json    TEXT,
  skills_json   TEXT,                   -- 智能体默认启用的技能名数组（可选）
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  deleted_at    TEXT          -- 软删除：历史作业仍要能引用到它
);
CREATE INDEX IF NOT EXISTS idx_agent_project ON agent(project_id);

CREATE TABLE IF NOT EXISTS task (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL,
  requirement_id   TEXT,
  kind             TEXT,          -- ar-design / ar-code（AR 两阶段任务；旧任务为空）
  template_id      TEXT,
  template_version INTEGER,
  agent_id         TEXT,
  executor_id      TEXT,
  model            TEXT,
  title            TEXT NOT NULL,
  prompt           TEXT,
  workdir          TEXT,          -- 任务工作目录（默认取服务器 RDP_WORKSPACE_ROOT）
  workspace_mode   TEXT,          -- shared / worktree（ar-code 默认 worktree）
  worktree_path    TEXT,          -- 任务级 Git 工作树路径
  worktree_branch  TEXT,          -- 任务级分支，如 rdp/<taskId>
  execution_backend TEXT,         -- native / orca（M1 只有 native）
    created_by       TEXT,          -- 谁派的活（员工只看到自己的作业空间）
    reviewer         TEXT,          -- 审核人（提交审核时指定，可为自己）
    review_state     TEXT,          -- none / pending / approved / rejected
    reviewed_at      TEXT,
    review_note      TEXT,          -- 审核意见（打回必填）
    priority         INTEGER NOT NULL DEFAULT 0,
  state            TEXT NOT NULL DEFAULT 'draft'
                   CHECK (state IN ('draft','queued','running','review','done','failed','cancelled')),
  created_at       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT
);
  CREATE INDEX IF NOT EXISTS idx_task_state ON task(state);

  -- 任务产出草稿：提交审核时确认的 SR/AR，审核通过才落成真实需求
  CREATE TABLE IF NOT EXISTS task_output (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT NOT NULL,
    level      TEXT NOT NULL,      -- SR / AR
    title      TEXT NOT NULL,
    description TEXT,              -- 详细说明（来自当前分析文档的内容）
    acceptance TEXT,
    owner      TEXT,
    seq        INTEGER NOT NULL,
    at         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_task_output ON task_output(task_id, seq);

-- 任务负责人：一个任务可以派给多个人（项目团队成员）
CREATE TABLE IF NOT EXISTS task_assignee (
  task_id   TEXT NOT NULL,
  user_name TEXT NOT NULL,
  role      TEXT,                 -- 派发时该成员的项目角色
  at        TEXT NOT NULL,
  PRIMARY KEY (task_id, user_name)
);
CREATE INDEX IF NOT EXISTS idx_task_assignee_user ON task_assignee(user_name);

-- 交互式作业：人与智能体的多轮讨论记录
CREATE TABLE IF NOT EXISTS task_message (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  role    TEXT NOT NULL,          -- user / agent / system
  author  TEXT,
  content TEXT NOT NULL,
  at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_message ON task_message(task_id, id);

CREATE TABLE IF NOT EXISTS run (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL,
  agent_id    TEXT,
  executor_id TEXT,
  state       TEXT NOT NULL,
  exit_code   INTEGER,
  summary     TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_task ON run(task_id);

CREATE TABLE IF NOT EXISTS run_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id  TEXT NOT NULL,
  seq     INTEGER NOT NULL,
  stream  TEXT NOT NULL,
  text    TEXT NOT NULL,
  at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_log ON run_log(run_id, seq);

-- ============ 版本交付（ADR-027）：一次发布的完整凭据 ============

CREATE TABLE IF NOT EXISTS release (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  version         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','candidate','released','rolled-back')),
  requirement_ids TEXT,          -- JSON 数组
  artifacts_json  TEXT,          -- JSON 数组：分支 / PR / 镜像 / SBOM
  rollback        TEXT,          -- 回滚方案（必填才能发布）
  note            TEXT,
  created_by      TEXT,
  created_at      TEXT NOT NULL,
  released_at     TEXT,
  UNIQUE(project_id, version)
);
CREATE INDEX IF NOT EXISTS idx_release_project ON release(project_id);

-- ---------- 红蓝军 ----------
CREATE TABLE IF NOT EXISTS pk_session (
  id          TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  stage       TEXT NOT NULL,
  binding     TEXT NOT NULL CHECK (binding IN ('advisory','blocking')),
  max_rounds  INTEGER NOT NULL DEFAULT 3,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  verdict     TEXT CHECK (verdict IN ('pass','conditional','fail')),
  started_at  TEXT NOT NULL,
  ended_at    TEXT
);

CREATE TABLE IF NOT EXISTS pk_claim (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES pk_session(id) ON DELETE CASCADE,
  round       INTEGER NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('blocker','critical','major','minor')),
  claim       TEXT NOT NULL,
  evidence_kind TEXT CHECK (evidence_kind IN ('repro_script','failing_test','spec_clause','measurement')),
  evidence_ref TEXT,
  judge_verdict TEXT CHECK (judge_verdict IN ('accepted','rejected','downgraded')),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','fixed','rebutted','closed'))
);

-- ---------- 知识与技能 ----------
CREATE TABLE IF NOT EXISTS knowledge_item (
  id         TEXT PRIMARY KEY,
  project_id TEXT,                    -- NULL = 组织级（跨项目可用）
  type       TEXT NOT NULL CHECK (type IN ('standard','code_fact','lesson','domain')),
  scope      TEXT NOT NULL CHECK (scope IN ('org','team','repo','service')),
  version    INTEGER NOT NULL DEFAULT 1,
  title      TEXT NOT NULL,
  content    TEXT,                    -- 正文（文本条目）
  file_name  TEXT,                    -- 上传文件：原始名
  file_path  TEXT,                    -- 上传文件：落盘绝对路径
  file_size  INTEGER,
  mime       TEXT,
  tags       TEXT,                    -- JSON 数组
  uploaded_by TEXT,
  source     TEXT,
  confidence TEXT CHECK (confidence IN ('high','medium','low')),
  access     TEXT NOT NULL DEFAULT 'internal' CHECK (access IN ('public','internal','restricted')),
  review_due TEXT,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale','deprecated','conflict')),
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_kb_type_scope ON knowledge_item(type, scope);

CREATE TABLE IF NOT EXISTS knowledge_usage (
  item_id TEXT NOT NULL REFERENCES knowledge_item(id) ON DELETE CASCADE,
  run_id  TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  cited   INTEGER NOT NULL DEFAULT 0,
  adopted INTEGER NOT NULL DEFAULT 0,
  at      TEXT NOT NULL,
  PRIMARY KEY (item_id, run_id)
);

CREATE TABLE IF NOT EXISTS skill (
  name            TEXT PRIMARY KEY,
  project_id      TEXT,               -- NULL = 组织级
  description     TEXT,
  prompt          TEXT,               -- 技能的系统提示词正文
  tools           TEXT,               -- JSON 数组（工具白名单）
  input_schema    TEXT,               -- JSON（输入约定）
  created_by      TEXT,
  updated_at      TEXT,
  source          TEXT,               -- directory = 从技能目录扫描；NULL/其它 = 手工
  source_path     TEXT,               -- 扫描来源 SKILL.md 绝对路径
  owner           TEXT NOT NULL,
  stages          TEXT,               -- JSON 数组
  risk            TEXT NOT NULL DEFAULT 'low' CHECK (risk IN ('low','medium','high')),
  current_version INTEGER,
  status          TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','shadow','certified','published','deprecated'))
);

CREATE TABLE IF NOT EXISTS skill_version (
  name            TEXT NOT NULL REFERENCES skill(name) ON DELETE CASCADE,
  version         INTEGER NOT NULL,
  tools           TEXT,               -- JSON 数组（白名单）
  evals_pass_rate REAL,
  signature       TEXT,
  published_at    TEXT,
  PRIMARY KEY (name, version)
);

CREATE TABLE IF NOT EXISTS skill_usage (
  name    TEXT NOT NULL,
  version INTEGER NOT NULL,
  run_id  TEXT NOT NULL REFERENCES work_run(id) ON DELETE CASCADE,
  outcome TEXT CHECK (outcome IN ('ok','failed','aborted')),
  at      TEXT NOT NULL,
  PRIMARY KEY (name, version, run_id)
);

-- 全局设置（技能集合目录等），值为 JSON 字符串
CREATE TABLE IF NOT EXISTS app_setting (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TEXT
);

-- ---------- 运营：问题 / 风险 / 动作 / 快照 / 目录 ----------
CREATE TABLE IF NOT EXISTS issue_item (
  id          TEXT PRIMARY KEY,
  stage       TEXT,
  subcategory TEXT,
  severity    TEXT NOT NULL CHECK (severity IN ('blocker','critical','major','minor')),
  source      TEXT NOT NULL,
  title       TEXT NOT NULL,
  owner       TEXT,
  state       TEXT NOT NULL DEFAULT 'open'
              CHECK (state IN ('open','triaged','in_progress','fixed','verified','closed','accepted','waived')),
  run_id      TEXT REFERENCES work_run(id),
  opened_at   TEXT NOT NULL,
  closed_at   TEXT
);

CREATE TABLE IF NOT EXISTS risk_item (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL DEFAULT 'PRJ-UNSET',   -- 风险按项目归属
  title         TEXT NOT NULL,
  category      TEXT NOT NULL CHECK (category IN ('delivery','quality','security','cost','capability','dependency')),
  stage         TEXT,
  trigger_json  TEXT,                 -- {metric, op, threshold, window}；无 trigger 的风险不得上看板
  probability   INTEGER NOT NULL CHECK (probability BETWEEN 1 AND 5),
  impact        INTEGER NOT NULL CHECK (impact BETWEEN 1 AND 5),
  owner         TEXT NOT NULL,        -- 无 owner 的风险不得入库
  strategy      TEXT CHECK (strategy IN ('avoid','mitigate','transfer','accept')),
  mitigation    TEXT,
  contingency   TEXT,
  status        TEXT NOT NULL DEFAULT 'watch' CHECK (status IN ('watch','triggered','mitigated','closed')),
  review_due    TEXT NOT NULL,        -- 无复盘日期的风险不得入库
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_playbook (
  id          TEXT PRIMARY KEY,
  trigger_ref TEXT NOT NULL,          -- 关联 risk_item 或 metric 条件
  action      TEXT NOT NULL,
  owner       TEXT NOT NULL,
  sla         TEXT
);

CREATE TABLE IF NOT EXISTS metric_snapshot (
  metric_key         TEXT NOT NULL,
  dims_json          TEXT NOT NULL,   -- 维度组合（stage/subcategory/project/team...）
  period             TEXT NOT NULL,   -- 2026-W50 / 2026-12-14
  value              REAL NOT NULL,
  definition_version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (metric_key, dims_json, period, definition_version)
);

CREATE TABLE IF NOT EXISTS service_catalog (
  repo       TEXT PRIMARY KEY,
  owner_team TEXT,
  tech_stack TEXT,
  reviewers  TEXT,                    -- JSON 数组
  tier       TEXT CHECK (tier IN ('core','standard','experimental'))
);
