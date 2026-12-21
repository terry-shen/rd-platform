# 作业模板规范 v1（P0 定稿）

> 状态：**v1 冻结**。P0/P1 期内字段语义不改，只允许新增可选字段。
> 真相源：Git。`work-templates/*.yaml` 是唯一权威，作业服务数据库只存索引与版本号。

## 1. 文件与版本

- 一个文件一个模板：`work-templates/<id>.yaml`。
- 文件路径不变，内容变更时 `version` 递增；历史版本由 Git 保留。
- **版本不可变**：已发布的 Run 永远指向它创建时锁定的 `version`，复盘时按 Git tag / commit 取回。

## 2. 顶层字段

| 字段 | 类型 | 必填 | 说明 | 校验规则 |
|---|---|---|---|---|
| `id` | string | 是 | 形如 `impl.feature` | 匹配 `^[a-z][a-z0-9]*\.[a-z][a-z0-9-]*$`；全局唯一；**一经发布不可改名** |
| `version` | int | 是 | 从 1 开始 | 同一 id 只增不减 |
| `stage` | enum | 是 | `spec` / `design` / `build` / `verify` / `release` | 必须是枚举值 |
| `title` | string | 是 | 一句话说明这个作业交付什么 | 不超过 60 字 |
| `owner` | string | 是 | 作业 Owner（模板与验收标准负责人） | 团队 handle 或邮箱 |
| `role` | enum | 是 | 责任角色（人）：`pm` / `architect` / `developer` / `reviewer` / `qa` / `ops` | 枚举 |
| `executor` | enum | 是 | `agent` / `human` / `hybrid` | 见 §7 校验 |
| `model` | object | 否 | `{route, preferred, fallback?}`；`route` ∈ `cloud` / `private`，缺省 `cloud`（ADR-001） | `private` 必须显式声明 |
| `trigger` | object | 是 | `{event, cron?}`；`event` ∈ `workitem.created` / `mr.created` / `schedule` / `manual` | `schedule` 必须带 `cron` |
| `inputs` | object | 是 | `{required: string[], optional?: string[]}` | `required` 非空 |
| `context` | object | 是 | `{repo, base_branch, paths?, specs?}` | `repo` 必填 |
| `agent` | object | 条件 | 见 §3 | `executor=human` 时必须省略 |
| `outputs` | array | 是 | 见 §4 | 至少一个 `required: true` |
| `gates` | object | 是 | `{pre_push: Gate[], post_push: Gate[]}` | 见 §6 |
| `commit_policy` | object | 是 | `{allow_commit, push_requires_review, trailer[]}` | `push_requires_review` 必须为 `true`（ADR-003 硬约束） |
| `sla` | object | 是 | `{first_response, complete}`，如 `30m` / `1d` | 时间单位 ∈ `m` / `h` / `d` |
| `metrics` | string[] | 否 | 该作业要采集的指标名 | 必须是 §7 指标字典中的键 |
| `handoff` | object | 否 | `{on_pass?, on_fail?}`，值为模板 id 数组 | 引用的 id 必须存在 |
| `knowledge` | object | 否 | 知识契约：`{required, scope?, max_tokens?, cite?}` | 见 §5.1 |
| `pk` | object | 否 | 红蓝军配置：`{enabled, blue, red, judge, converge, binding}` | 见 §5.2 |
| `quality` | object | 否 | 质量工具清单：`{tools, report_to?}` | 见 §5.3 |

## 3. `agent` 段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `preset` | string | 是 | DSH AgentPreset 名，一个作业类型对应一个 preset |
| `skills` | string[] | 是 | 作业指导书（规范、检查清单），运行时按需加载 |
| `tools` | string[] | 是 | 允许调用的工具白名单，超出即拒绝 |
| `sandbox` | enum | 是 | `read-only` / `workspace-write`；评审类作业一律 `read-only` |
| `max_turns` | int | 是 | 单次执行步数上限 |
| `budget_tokens` | int | 是 | 单作业 Token 预算，超预算按 `budget` 门禁处理 |
| `timeout` | string | 否 | 单作业墙钟上限，如 `3600s` / `2h` |

## 4. `outputs` 条目

`{kind, required?, path?}`，`kind` 取值：

`change_request` / `test_report` / `design_doc` / `spec` / `review_findings` / `change_note` / `doc_update` / `deploy_plan`

产物只登记 URI + hash，不拷贝内容（避免两套真相）。

## 5. 知识、PK、质量工具三段

### 5.1 `knowledge`（知识契约）

| 字段 | 类型 | 说明 |
|---|---|---|
| `required` | string[] | 本作业必须消费的知识类型：`standard` / `code_fact` / `lesson` / `domain` |
| `scope` | string[] | 检索范围：`org` / `team` / `repo` / `service` |
| `max_tokens` | int | 知识注入上下文的 Token 上限，超限按优先级裁剪 |
| `cite` | bool | `true` 时产物必须带 `knowledge: [KB-...]` 引用段，否则评审打回 |

设计依据见 [`docs/知识工程与Skill工程设计.md`](../docs/知识工程与Skill工程设计.md)。

### 5.2 `pk`（红蓝军）

| 字段 | 类型 | 说明 |
|---|---|---|
| `enabled` | bool | 是否开启 PK |
| `blue` / `red` | object | `{preset, model?}`；**两者 preset 不得相同**（防共谋） |
| `red.rounds_max` | int | 默认 3 |
| `red.budget_tokens` | int | 红军单轮预算 |
| `judge` | object | `{mode: "agent+human" 或 "agent", evidence_required: true}` |
| `converge` | object | `{max_rounds, stop_when}` |
| `binding` | enum | `advisory`（只记录）/ `blocking`（未闭合 blocker 阻断） |

协议见 [`docs/红蓝军PK协议.md`](../docs/红蓝军PK协议.md)。`binding: blocking` 时 `judge.mode` 必须含 `human`。

### 5.3 `quality`（质量工具段）

`{tools: string[], report_to?: string}`，`tools` 取自工具注册表（见 [`docs/质量保障工具矩阵.md`](../docs/质量保障工具矩阵.md)）。工具只产出统一 findings 结构，门禁只认 findings，不认工具日志。

## 6. 门禁（Gate）

每个 Gate 形如 `{kind, check, blocking, scope, params?}`。

| 字段 | 说明 |
|---|---|
| `kind` | `build` / `test` / `lint` / `typecheck` / `coverage_delta` / `secret_scan` / `dependency_scan` / `forbidden_paths` / `human_review` / `commit_review` / `budget` / `custom` |
| `check` | 判定名，如 `pass` / `no_secret` / `approved` / `within` |
| `blocking` | `true` 时未通过即阻断对应 scope |
| `scope` | `run`（决定作业能否 Done）/ `merge`（决定 MR 能否合并） |
| `params` | 阈值、命令、工作目录、环境变量等 |

**两段式设计**：

- `pre_push`：本地沙箱内能跑的全部检查 + **提交审核**。不通过则 `git push` 被拒绝。
- `post_push`：CI 复跑 + 人工评审 + 覆盖率/预算。**为什么必须复跑**：本地结果由 Agent 环境产生，不可信；`post_push` 是唯一可作为合并依据的口径。

**硬规则**：凡 `commit_policy.allow_commit = true` 的模板，`pre_push` 必须包含 `commit_review` 且 `scope: run`；每个模板至少有一个 `blocking: true` 的 Gate。

## 7. 校验规则（P0 由 `dsh` 作业服务实现）

1. `id` 全局唯一、`version` 单调递增、已发布 id 不可改名。
2. `executor=agent` → `agent` 段必填且 `tools` 非空；`executor=human` → `agent` 段必须省略。
3. `commit_policy.push_requires_review` 恒为 `true`（ADR-003），否则模板拒绝加载。
4. `executor=hybrid` → 必须声明 `gates.pre_push` 中至少一个人工闸（`human_review` 或 `commit_review`）；人或 Agent 混合时，人必须在环内。
5. `sandbox: read-only` 的模板不得声明 `outputs.kind = change_request`。
6. `gates.*[].params.cmd` 里的命令必须能在 `context.repo` 的对应子目录执行（P0 用白名单校验，P1 起进沙箱试跑）。
7. 引用的 `handoff` 模板 id、`metrics` 指标名必须存在。
8. 所有 `blocking: true` 的门禁必须声明 `scope`。
9. `agent.skills` 每项必须匹配 `^[a-z0-9-]+@\d+$`（固定版本，禁止 `@latest`）。
10. `knowledge.cite: true` 时，产物必须含 `knowledge` 引用段（评审阶段校验）。
11. `pk.enabled: true` 时 `pk.blue.preset ≠ pk.red.preset`；`pk.binding: blocking` 时 `judge.mode` 含 `human`。
12. `pk.enabled: true` 时红军预算必须 ≤ 该作业总预算的 60%（防止 PK 吃掉全部预算）。
13. `quality.tools` 每项必须是工具注册表中的键，未知工具名 → 模板拒绝加载。
14. 红蓝军存在时，`pk.red` 与作业执行者不得共享同一个模型路由配置（`model.preferred` 至少一项不同）。

## 8. 指标字典（模板只能引用这些键）

`lead_time` / `mr_first_pass_rate` / `ai_code_contribution` / `ai_adoption_rate` / `review_hours` / `review_comment_density` / `blocker_count` / `token_cost` / `run_success_rate` / `gate_block_rate` / `rework_rate`

（知识/Skill/PK 相关）`knowledge_hit_rate` / `knowledge_adoption_rate` / `knowledge_stale_rate` / `skill_reuse_count` / `skill_eval_pass_rate` / `pk_find_rate` / `pk_valid_find_rate` / `pk_cost_ratio` / `defect_escape_rate`

## 9. 变更流程

1. 改模板 = 提 PR；至少 1 名 Owner + 1 名平台组成员 review。
2. PR 描述必须回答：**验收标准是否变化？**（变了要同步更新 `metrics` 与试点基线）。
3. 合并后旧版本继续服务存量 Run，新 Run 使用新版本。

## 10. 现有模板

| 模板 | 阶段 | 执行者 | 说明 |
|---|---|---|---|
| [`design.design`](./design.design.yaml) | design | hybrid | 方案设计 + 红蓝军对抗（非功能需求与假设攻击） |
| [`impl.feature`](./impl.feature.yaml) | build | agent | 按 OpenSpec change 实现一个可合入的变更（含红蓝军） |
| [`review.mr`](./review.mr.yaml) | verify | agent | 对变更请求做结构化评审（辅助，不阻断合并） |
| [`test.unit`](./test.unit.yaml) | verify | agent | 用例设计与补测（红蓝军找漏测） |
