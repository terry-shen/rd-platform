# 知识工程与 Skill 工程设计

> 一句话：**知识是"读的资产"，Skill 是"做的资产"**。两者都必须版本化、可审计、可复用，否则 Agent 每次都在重新猜规范。
> 定位：L2 作业层的两个子能力，被所有作业段（需求/设计/开发/测试/发布）共用。

## 1. 为什么必须先建这两块

试点仓库的现状暴露了缺口：

| 现状 | 问题 | 后果 |
|---|---|---|
| `openspec/specs/` 有 11 个能力规格 | 规格只给人看，Agent 靠猜 | 每次作业重新理解业务，结论不可比 |
| `.opencode/` 有 6 个 skill | 无版本、无评测、无权限 | 同一 skill 昨今行为不同，问题无法复现 |
| 评审意见与复盘结论散在 PR 与聊天里 | 不回流 | 同类问题重复犯，红军每轮都要重新发现 |

结论：**没有知识工程，作业是"每次从零开始"；没有 Skill 工程，作业是"每次重新发明方法"。**

## 2. 知识工程（Knowledge Engineering）

### 2.1 四类知识

| 类型 | 内容 | 来源 | 维护方式 | 变化频率 |
|---|---|---|---|---|
| `standard` 规范类 | 编码规范、设计规范、测试规范、安全规范、作业规范 | 人工编写 | Git + MR + Owner review | 低 |
| `code_fact` 事实类 | 模块结构、接口契约、依赖关系、领域模型、ADR 决策 | 自动索引（LSP / 代码图 / openspec） | 流水线自动重建 | 高（随代码） |
| `lesson` 经验类 | 评审意见、缺陷模式、踩坑、复盘结论 | 作业产物回流 | Agent 起草 + 人审 | 中 |
| `domain` 业务类 | 教材/考点/题库模型、学生数据模型说明 | 人工 + 脱敏 | Git + MR + 双人 review | 低 |

### 2.2 条目 schema

```yaml
id: KB-STD-TEST-003            # 稳定 id，永不复用
type: standard                 # standard | code_fact | lesson | domain
scope: repo                    # org | team | repo | service
owner: sms-platform
title: 路由层与服务层的边界规则
source: git://openspec/specs/backend-conventions/spec.md#L12-L48
version: 2
confidence: high               # high | medium | low
evidence: [git://..., session:run-2026-1201-004]
valid_from: 2026-12-01
review_due: 2027-03-01         # 到期未复评 → 检索降权 + 进待办
supersedes: KB-STD-TEST-001
tags: [backend, routes, services]
access: internal               # public | internal | restricted（对齐代码分级）
chunk: section                  # section | file | paragraph
```

**硬规则**

1. `id` 不可复用、不可改名；变更 = `version+1` + `supersedes` 链。
2. `lesson` 类必须带 `evidence`（指向一次真实作业/PR/缺陷），否则不入库。
3. `access: restricted` 的条目在检索层就被过滤，不进入任何云端模型的上下文（与 ADR-001 的分级控制联动）。
4. `review_due` 到期未复评 → 自动降权，连续两次过期 → 自动下架。

### 2.3 流水线

```mermaid
flowchart LR
    A["采集<br/>Git / 会话日志 / PR 意见 / 缺陷库"] --> B["归一<br/>统一 schema + 去 PII"]
    B --> C["校验<br/>去重 / 冲突 / 过期 / 权限"]
    C --> D["索引<br/>FTS5 + 代码图（P2 加向量）"]
    D --> E["下发<br/>按作业段 + 权限过滤 + 预算裁剪"]
    E --> F["埋点<br/>召回 / 引用 / 采纳"]
    F --> G["回流<br/>高价值结论 → lesson 草稿"]
    G --> C
```

### 2.4 检索分层（不做过度工程）

| 层 | 手段 | 引入版本 |
|---|---|---|
| L1 结构化过滤 | `type` / `scope` / `access` / `tags` 精确过滤 | P0 |
| L2 关键词 | SQLite FTS5（复用 `dsh-session-query-sqlite` 的同一套能力） | P0 |
| L3 文件引用 | 仓库内 `AGENTS.md`、`openspec/specs`、`docs/` 直接引用 | P0 |
| L4 语义检索 | 向量索引 + 重排 | **P2**（P0/P1 不建向量库） |
| L5 上下文裁剪 | 按 `knowledge.max_tokens` 预算取 Top-K，超预算降级 | P0 |

**P0 的取舍**：先用「结构化过滤 + FTS5 + 文件引用」三件套。经验值：一个中型仓库的规范类知识不超过 200 条，关键词检索足够；上向量是当 `lesson` 类超过 2000 条以后的事。

### 2.5 冲突与过期治理

- **冲突检测**：同 `type` + 同 `scope` + 同 `tags` 下，两条规范结论相反 → 标记 `conflict`，阻断入库并进 Owner 待办。
- **过期率**：`review_due` 超期条目占比，目标 < 10%。
- **孤儿条目**：90 天内零召回 → 进入淘汰候选。
- **引用断裂**：`source` 指向的文件/行号失效 → 自动标记 `stale`。

### 2.6 回流闭环（这是知识工程能否自生长的关键）

1. `review.mr` 与红蓝军产出的 claim，裁判确认为"有效发现"后 → 生成 `lesson` 草稿。
2. 同一模式在 3 个不同作业里被重复确认 → 提升为 `standard` 提案。
3. 人审通过 → 入库并 version+1。
4. 该 `lesson` 被作业引用且采纳 → `confidence` 上调；被推翻 → 下调并记入 `evidence`。

### 2.7 权限与分级

- 与代码分级联动：`internal` 条目可进云端模型上下文；`restricted` 只进本地/私有模型。
- 学生个人信息（姓名、成绩、作业照片）**任何情况下不得成为知识条目**，采集阶段做 PII 剔除并留剔除日志。
- 平台侧只存索引与元数据，源文件留在原系统（Git / 文档库），避免两套真相。

### 2.8 度量

`knowledge_hit_rate`（有召回且被引用的作业占比）、`knowledge_adoption_rate`（召回后被采纳）、`knowledge_stale_rate`（过期条目占比）、`knowledge_conflict_count`、`knowledge_orphan_rate`。

---

## 3. Skill 工程（Skill Engineering）

### 3.1 知识与 Skill 的分界

| 维度 | 知识 | Skill |
|---|---|---|
| 形态 | 被读进上下文 | 被加载并执行步骤 |
| 产出 | 影响判断 | 改变行为（跑命令、检查清单、生成产物） |
| 失败代价 | 理解偏差 | 做错事（跑错命令、漏检查） |
| 治理强度 | 版本 + 复评 | 版本 + **评测集** + 风险分级 + 工具白名单 |
| 谁维护 | 规范 Owner | Skill Owner（通常就是作业 Owner） |

### 3.2 包结构与元数据

```
skills/sms-repo-conventions/
  SKILL.md            # 触发条件、适用作业段、步骤、检查清单（人读+模型读）
  skill.yaml          # 元数据与契约
  evals/              # 评测用例（至少 3 个）
    01-new-route.md
    02-missing-test.md
    03-sensitive-file.md
  CHANGELOG.md
```

```yaml
name: sms-repo-conventions
version: 1
owner: sms-platform
stages: [build, verify]            # 适用作业段
inputs: [repo, change_id]
outputs: [conventions_report]
tools: [fs, lsp]                   # 只能用这些工具
risk: medium                       # low | medium | high（high 需平台组批准）
evals:
  pass_threshold: 0.9              # 通过率门槛
  cases: 3
entry: SKILL.md
```

### 3.3 生命周期与认证门槛

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Shadow: 作者自测通过
    Shadow --> Certified: 影子模式跑满 1 周且 evals ≥ 0.9
    Certified --> Published: Owner 批 + 平台组上架
    Published --> Deprecated: 复评不通过 / 被新版本取代
    Deprecated --> [*]
    Certified --> Draft: 评测回归失败
```

门槛（缺一不可）：① `evals` 通过率 ≥ 90%；② 声明的 `tools` 与 `risk` 匹配（`high` 必须人工批准）；③ 有回滚说明；④ 有至少 1 个真实作业的成功记录。

### 3.4 评测（这是 Skill 与"随手写的提示词"的根本差别）

- 每个用例 = 输入 fixture + 期望行为（可判定：产出字段、检查清单命中项、**不得做**的事）。
- 每次 `version+1` 必须全量重跑；回归失败不得发布。
- 用例集只增不减（发现新失败模式 → 加成用例）。

### 3.5 版本固定与复用规则

- **模板引用必须固定版本**：`agent.skills: [sms-repo-conventions@1]`，**禁止 `@latest`**。理由：同一模板昨今两跑必须可比。
- 升级 skill 是显式动作：改模板 → 走 PR → 记录升级理由。
- 员工个人使用可以 `@latest`，但一旦进了作业模板就必须固定。

### 3.6 分发与权限

- 目录：按作业段（spec/design/build/verify/release）分类 + 搜索 + 订阅（新版本发布通知）。
- 权限：谁能用（团队/作业段）、谁能改（owner）、谁能上架（平台组）。
- 引用计数与效果分：被多少模板引用、加载后作业成功率变化 → 决定是否推荐。

### 3.7 供应链安全（Skill 能执行命令，必须当代码对待）

- 签名与来源校验；外部来源走 `upstreamSkills` 通道并锁 commit（不跟浮动分支）。
- 工具白名单：`skill.yaml.tools` 之外的工具调用一律拒绝。
- 沙箱运行；`risk: high` 的 skill 禁止在有 L3（对外写）权限的作业里使用。
- 全部审计：谁在哪个 Run 里用了哪个版本。

### 3.8 度量

`skill_reuse_count`、`skill_eval_pass_rate`、`skill_incident_count`（因 skill 导致的失败作业数）、`skill_deprecation_rate`。

---

## 4. DSH 落点

| 能力 | DSH 机制 | 自研部分 |
|---|---|---|
| Skill 加载与触发 | `dsh-skill`、`dsh-skill-filesystem`、`dsh-tool-skill` | Registry（元数据/版本/权限/评测） |
| 外部 Skill 源 | `dsh-upstream-skills`（锁 commit 下载） | 来源白名单 |
| 知识检索 | `dsh-session-query-sqlite`（FTS5）、`dsh-file-reference-local`、`dsh-mcp-resources` | 知识服务（schema/校验/冲突/过期） |
| 上下文预算 | `dsh-tool-result-pruner`、`systemPrompt.variable` | 按 `knowledge.max_tokens` 裁剪 |
| 埋点 | `dsh-otel`、`dsh-session-telemetry-otel` | 召回/引用/采纳事件 |
| 作业资产存储 | `dsh-storage-sqlite` + `dsh-storage-domain` | 知识/技能元数据表 |

## 5. 分期（明确"先不做什么"）

| 能力 | P0 | P1 | P2 |
|---|---|---|---|
| 知识检索 | 结构化过滤 + FTS5 + 文件引用 | 知识服务 v1（校验/冲突/过期） | 向量检索 + 自动回流闭环 |
| 知识回流 | 人工手工补 | 从评审意见生成 `lesson` 草稿 | 3 次确认自动升 `standard` |
| Skill | 3 个内置 skill（固定版本）+ 仓库 `skills/` 目录 | Registry v1（生命周期/评测/权限） | 市场页 + 效果分 + 自动淘汰 |
| 向量库 | **不建** | **不建** | 条目 > 2000 时评估 |

## 6. 与作业模板的契约

模板通过三个段消费本设计：

```yaml
knowledge:
  required: [standard, code_fact]   # 本作业必须消费哪些知识类型
  scope: [repo]
  max_tokens: 12000
  cite: true                        # 产物必须引用知识 id，否则评审打回

agent:
  skills: [sms-repo-conventions@1]  # 必须固定版本
```

**校验**：`agent.skills` 每项必须匹配 `^[a-z0-9-]+@\d+$`；`knowledge.cite: true` 的作业，评审阶段校验产物里是否有 `knowledge: [KB-...]` 引用段。
