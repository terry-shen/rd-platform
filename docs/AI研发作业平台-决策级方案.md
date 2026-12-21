# 软件研发 AI 作业平台（工作名 RDP）· 决策级方案

| 项目 | 内容 |
|---|---|
| 文档版本 | v0.1（决策评审稿） |
| 日期 | 2026-12-14 |
| 定位 | 企业内部研发作业平台（自用，对标华为云 CodeArts / 阿里云云效） |
| 技术底座 | DeepSeek Harness（本机版本 `0.3.0-rc.1`，插件化扩展） |
| 文档性质 | 决策级方案：只回答「做什么、为什么、怎么落、多久多少钱、还差谁拍板」，不含代码 |
| 读者 | 研发管理者、平台/架构负责人、试点团队负责人 |

> 阅读约定：带「〔来源〕」标记的结论有外部或本地依据（见附录 A）；带「〔假设〕」标记的是需要你确认的前提；带「〔未核实〕」标记的是二手信息或预印本，不能作为立项依据。

---

## 0. 一页决策卡

**一句话定位**：RDP 把研发工作从「人找工具」重构为「人下作业、平台跑作业」——以**作业**为最小可交付单元，用 DSH 承载 Agent 执行，用门禁和留痕保证可管，用交付结果指标证明价值。

**推荐路线（三阶段 + 一段运营）**

| 阶段 | 周期 | 一句话目标 |
|---|---|---|
| P0 试点闭环 | 第 1–6 周 | 一个团队、两类作业、端到端跑通并有数 |
| P1 作业引擎 | 第 7–14 周 | 作业可配置：新作业上线从「写代码」变「改模板」 |
| P2 全链路治理 | 第 15–24 周 | 需求到发布的 8 类作业打通，审计、成本、度量闭环 |
| P3 规模运营 | 第 25 周起 | 模板市场、知识自更新、跨团队基准与效能运营 |

**七条不可动摇的取舍**

1. **不自研 Agent 运行时**：直接扩展 DSH，只做作业层、集成层、门户层。
2. **不自研 IDE / CI / 制品库 / 需求系统**：用 MCP 与既有工具链对接，平台只做汇聚与门禁。
3. **作业模板是 Git 里的版本化 YAML**：配置即代码，模板变更走 MR，与代码同源。
4. **没有门禁和留痕的作业不许上线**：门禁是治理 AI 随机性的唯一工程手段。
5. **单团队单租户起步**：多租户、企业 RBAC 放到 P2 之后再谈。
6. **作业资产与代码同等治理**：知识条目、Skill、PK 用例集、质量规则全部版本化、走 MR、可审计——它们和代码一样决定交付结果。
7. **运营的对象是问题与风险，不是报表**：每个指标必须有 owner 与三色阈值，每条风险必须有触发信号与复盘日期，否则不许上看板。

**首版范围**：8 类作业（见 §3.2），MVP 只做 2 类——**编码实现**与**代码评审**。

**资源量级**〔假设〕：P0 2.5 FTE × 6 周；P1 4 FTE × 8 周；P2 6 FTE × 10 周。不含被试点团队投入的评审工时。

**需要立刻拍板的三条红线**

| 红线 | 推荐 | 理由 |
|---|---|---|
| 代码能否经云端大模型 | **已定（ADR-001，2026-12-14）：可出域，统一走云端模型** | 省掉私有化部署；残留风险由 §7.1 的四条控制兜住 |
| Agent 能否直接合码 | 否，一律 MR + 人工门禁 | Agent 的错误是「自信的错误」，必须留人工判断点 |
| 是否要求全留痕 | 是，Session 日志即审计 | 出问题能复原「谁、用哪个模板版本、改了哪几行」（§7.4） |

---

## 1. 参考分析：业界在做什么，我们该抄什么

### 1.1 华为：CodeArts + CodeArts Doer + 「二元划分」的作业体系

华为是目前把「研发作业」讲得最透的一家，值得逐条拆。

- **产品面**：华为云 CodeArts 软件开发生产线入选 2025 年 Gartner《DevOps 平台魔力象限》远见者象限，是当期唯一进入的亚洲厂商；参与该报告的 CodeArts 及其配套的 AOM/APM/LTS/ServiceStage 合起来覆盖需求、代码托管、代码检查、构建、测试、部署、运维全生命周期，支持 SaaS 与本地部署〔来源：华为云新闻，2025-10-14〕。
- **AI 面**：CodeArts Doer 分三档——编码助手版（单点编码）、专业版（全流程辅助 + 需求/代码/测试三个知识库）、企业版（**为产品、开发、测试、项目管理等角色配备专属 AI Agent，7×24 小时流水线作业**）〔来源：华为云 2025-12〕。这条产品线的组织形态是「角色化 Agent」，不是「一个通用聊天框」。
- **方法面（最值得抄的一条）**：华为把标准化研发作业活动切成二元——代码提交、编译构建、单测执行、动静态检查、测试验证、部署等**非创造性活动**全面自动化，构成「软件工厂」；需求分析、架构设计、story 设计、软件开发、测试设计等**创造性活动**用高阶工程方法 + 专家经验资产（模板、指导书）保证确定性，并沉淀为五维能力：价值驱动的研发业务流程（作业活动、顺序、输入输出、验证标准）、权责明确的研发角色、工具链、数据、度量〔来源：InfoQ《华为 AI 软件工程实践》，2026-03〕。
- **形态面**：华为硬件工具链平台 IPDCenter 的做法是「**角色工程流模板 + 拖拉拽编排 + 角色作业桌面 + 待办集中**」，目标是「让作业人员直达作业现场，避免多系统穿梭作业」〔来源：华为云 IPDCenter 产品优势文档〕。这正是「作业平台」与「一堆研发工具」的分界线。

**可复用**：作业定义必须含「输入 / 输出 / 验证标准 / 责任角色」四件套；入口应该是**角色桌面**（我的作业、我的门禁、我的待办），而不是又一个对话框。
**不可照搬**：华为的作业体系是三十年 IPD 沉淀 + 组织权威，买产品买不到流程资产。我们没有现成作业资产，所以要「先轻量化、再沉淀」，不能一上来抄全套 IPD 门。

### 1.2 阿里云效：AI 工作台 + MCP，把「个人事项」变成「转交 AI」

- 云效 AI 工作台以「你与 AI 的协作」为中心，把散落的需求、待评审 MR、待审批流水线、代码检测问题聚合成**个人事项视图**，任意一条可「一键转交 AI」，并提供统一的任务跟进视图〔来源：阿里云云效 AI 工作台快速入门文档〕。
- 云效 MCP Server 是开源项目（`aliyun/alibabacloud-devops-mcp-server`），把组织、Codeup 代码库、Projex 工作项、Flow 流水线、Packages 制品、AppStack 应用交付、Testhub 测试全部暴露为工具，AI 助手可自然语言查工作项、读代码、提 MR、跑流水线〔来源：阿里云云效 MCP 文档〕。

**可复用**：①「个人事项 → 转交 AI → 统一跟进」是当前**最容易被一线接受的交互范式**，我们直接照做；②工具链接入一律走 **MCP**，不自造适配层。
**分水岭**：云效的「事」粒度仍是工作项，缺少「作业模板 + 门禁 + 产物」的强约束——它提升的是**操作效率**，我们要提升的是**交付确定性**。

### 1.3 腾讯 CNB：声明式，把「环境与流水线」变成仓库里的配置

CNB 定位 AI Native Git 平台，用仓库根目录的 `.cnb.yml` 声明式定义构建、云原生开发环境和 GPU 节点调度，把代码托管、构建、云端开发、制品、AI 代码助手整合在一个平台里〔来源：腾讯云开发者社区两篇 CNB 文章，2026-08/09〕。

**可复用**：**声明式 + 仓库即配置**。作业模板也应该放在 Git 里、随分支走、可 review，而不是在某个后台表单里点出来。
**不可照搬**：CNB 解决「跑得起来、环境一致」，不解决「谁对哪个作业负责、验收标准是什么、失败怎么回退」。

### 1.4 字节跳动：从「AI 代码贡献率」转向「系统化 AI Development」

公开披露的口径：过去一年 AI 代码贡献率增长 6 倍多，AI Coding token 消耗增长 5 倍（月环比仍高速增长），AI 代码合入率增长 2 倍以上；TRAE 团队半年内超过 90% 的代码由 AI 编写，人均需求吞吐率提升 60%（1.6 倍）。同时其技术负责人明确表示**单一「AI 代码贡献率」指标会失真**——AI 写码速度至少是人的 10 倍，90% 代码由 AI 产出对应的效率提升应远高于 60%——因此把关注点转向三件事：找更合理的交付效率指标、用更稳定的治理让 Vibe Coding 走向真正的软件工程、让上下游角色更好地协作。其内部还在实践「可交互原型替代文档驱动的原型开发」「AI 参与 Spec 编写、Browser Use 自动验证与 Bugfix、自动提交与线上发布」〔来源：沙丘/财联社等对火山引擎 FORCE 大会的报道，2026-06，**二手报道，数字未核实**〕。

**可复用**：①**指标看需求吞吐与交付周期，不看代码行**；②**Spec 驱动的作业链**（需求 → Spec → 实现 → 自动验证 → 发布）可以成为我们作业流的主干。
**分水岭**：字节做的是「流程重构 + 自建工具」，本质是组织变革；我们如果只买/只搭工具，拿不到同样的收益。

### 1.5 Spotify Backstage / Portal、Infosys IDP：门户与软件目录

Backstage 生态的 Portal 增加了 AiKA 知识助手、数据体验等插件，价值来自「把基础设施和团队集中化」后的乘法效应；Infosys 用 Backstage 做内部开发者平台，在近 1000 个云账号的治理约束下提供自助式供给〔来源：Spotify Portal 博客 2025-04；CNCF Infosys 案例 2026-09〕。

**可复用**：**软件目录 / 服务归属是作业分发的元数据基础**——没有「这个仓库归谁、用什么技术栈、谁是评审人」，作业就派不出去。门户要先做「我的作业」聚合。
**不可照搬**：IDP 是「给人自助」，我们要「给 Agent 自助」。权限模型要细到**Agent 身份 + 工具级授权 + 仓库范围**，比传统 IDP 难一档。

### 1.6 开源自主 Agent、蓝鲸作业模型与 SDD 治理研究

- **自主 Agent 环境**（OpenHands 一类）：在沙箱里提供终端、浏览器、编辑器与代码运行能力，让 Agent 端到端地计划、实现、测试、验证，支持本地、云与 Kubernetes 企业部署〔来源：社区文档，**二手**〕。结论：**运行时能力已经商品化，自研性价比低**。
- **蓝鲸作业平台 Job 的作业模型**：作业模板（Template）/ 执行方案（Plan）/ 实例三段式，作业是「一系列命令、文件分发的有序组合」，每个作业可作为原子节点被上层调度；配套高危命令检测、脚本版本管理〔来源：bk-job 仓库说明，**镜像仓库，上游链接未核验**〕。结论：**「模板—方案—实例」三段式和「高危操作检测」直接可用在我们的作业模型与安全门禁上**。
- **SDD（规范驱动开发）治理研究**：多篇 2026 年的预印本提出「Spec 驱动 + 多 Agent + 零信任 + 验证门禁」的企业级参考架构，主张用确定性工程实践治理随机性 AI；其中引用的对照研究称有经验的开发者在 AI 辅助下实际慢 19% 却自认快 20%〔来源：Zenodo 预印本，**未经同行评审，引用数据未核实**〕。结论：**没有门禁与度量的「AI 提效」很可能是感知提效**，这条我们必须前置。

### 1.7 结论：六条共识、三条分水岭

**六条业界共识**

1. **作业标准化是前提**：没有「输入/输出/验证标准/责任角色」的活动不叫作业，叫聊天。
2. **二元划分**：非创造性作业全自动（软件工厂），创造性作业人机协作（Agent 出草案、人做决策）。
3. **角色化 Agent 是组织形态，不是功能**：产品/开发/测试/PM 各有专属 Agent 与专属作业。
4. **门禁与留痕是规模化的前提**：审批分级、沙箱执行、全链路审计。
5. **度量看交付结果**：需求吞吐、交付周期、变更失败率，而不是代码行占比。
6. **工具链靠标准协议接**：MCP 是当前的公共接缝，别重造。

**三条分水岭（决定我们方案的形状）**

| 分水岭 | 大厂怎么过 | 我们的约束 | 方案应对 |
|---|---|---|---|
| 卖的是「流程资产 + 工具链」，我们只有工具链 | 三十年 IPD 沉淀 | 没有作业资产 | 先把作业资产化（模板 + 验收标准进 Git），再谈自动化率 |
| 门禁靠组织权威 | 流程即纪律 | 我们没有强制力 | 门禁必须**工程强制**（CI 卡点 + 审批策略 + 沙箱默认拒绝） |
| 模型与数据在自己手里 | 自研模型 + 私有数据 | 代码出域已获准（ADR-001），改由算力预算与供应商条款约束 | 云端模型 + 四项出域控制 + 仓库级回退开关（§7.1） |

---

## 2. 作业模型：平台的内核抽象

### 2.1 什么是「作业」

> **作业（Work）** = 有明确输入、明确责任角色、明确执行者（人或 Agent）、明确验收标准与门禁、并留下完整留痕的**最小可交付工作单元**。

这个定义里有四个要件不能少：**输入**（缺了就跑偏）、**责任角色**（缺了没人负责）、**验收标准 + 门禁**（缺了无法判断做完没做完）、**留痕**（缺了无法复盘与审计）。

### 2.2 四要素

| 要素 | 说明 | 存放位置 | 与 DSH 的对应 |
|---|---|---|---|
| **作业模板** Template | 版本化声明式定义：输入契约、责任角色、执行者类型、Agent/工具/技能、门禁、产物、SLA | Git 仓库 `work-templates/*.yaml` | AgentPreset + Skills + Tools 配置 |
| **作业实例** Run | 一次具体执行，绑定需求单号、仓库、分支、执行者 | 作业服务 DB | 一个 Session（+ worktree） |
| **作业产物** Artifact | MR、测试报告、设计文档、变更说明、指标事件 | 产物登记表 + 外部系统 URI | workspaceChanges / forge / 附件 |
| **作业流** Flow | 多类作业按阶段编排，带阶段门 | 流程定义 YAML | workflow / agent-team DAG |

### 2.3 二元划分怎么落到作业上

| | 非创造性作业 | 创造性作业 |
|---|---|---|
| 典型作业 | 编码实现、代码评审、测试设计与单测、缺陷修复、发布变更、知识沉淀 | 需求澄清、方案设计 |
| 执行者 | `agent`（默认全自动） | `hybrid`（Agent 出草案，人定稿） |
| 人的角色 | 审批人 / 抽查人 | 决策人 / 作者 |
| 成功标准 | 门禁全绿 + 人工门禁点通过 | 评审通过 + 结论留痕 |
| 度量重点 | 承接率、一次通过率、成本 | 评审轮次、方案返工率 |

### 2.4 作业模板示意（P0 草案，正式 schema 在 P1 定稿）

```yaml
# work-templates/impl.feature.yaml
id: impl.feature
version: 3
stage: build                 # spec | design | build | verify | release
title: 按 Spec 实现一个可合入的变更
owner: platform-team         # 作业 Owner（模板与验收标准负责人）
inputs:
  required: [demand_id, spec_path, repo, base_branch]
  optional: [design_doc, related_issue]
role: developer              # 责任角色（人）
executor: agent              # agent | human | hybrid
agent:
  preset: rd-implementer     # DSH AgentPreset
  skills: [clean-code, repo-conventions, test-pyramid]
  sandbox: workspace-write
  max_turns: 60
  budget_tokens: 800000
outputs:
  - {kind: change_request, required: true}
  - {kind: test_report, required: true}
  - {kind: change_note, required: true}
gates:
  - build: pass
  - unit_test: pass
  - coverage_delta: ">= -0.5%"      # 不允许覆盖率明显下降
  - static_scan: no_blocker
  - human_review: required          # 至少 1 名人类评审人
sla: {first_response: 30m, complete: 1d}
```

### 2.5 作业实例状态机

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Ready: 输入齐备且模板版本锁定
    Ready --> Running: 认领（Agent 或人）
    Running --> Blocked: 缺输入 / 需澄清 / 审批未决
    Blocked --> Running: 阻塞解除
    Running --> InReview: 产物就绪（MR / 报告）
    InReview --> Running: 评审打回
    InReview --> GateCheck: 评审通过
    GateCheck --> Running: 门禁失败且可修（重试）
    GateCheck --> Done: 全部门禁通过
    GateCheck --> Failed: 门禁失败且不可修 / 超预算
    Done --> [*]
    Failed --> [*]
```

**与 DSH 的关键对应**：一个 Run 绑定一个 Session；**重试开新 Session，Run 不变**（Session 是执行尝试，Run 是业务实例）。这样审计口径稳定，也不会因为上下文污染导致重试结果不可比。

![作业生命周期时序](./assets/work-lifecycle-sequence.png)

> 完整时序（20 步）：AR 就绪 → 创建 Session → 计划确认 → 改码自测 → 红蓝军对抗 → pre_push 门禁 → **G1 提交审核** → push + draft PR → CI 回写 → AR 置 done → 人工 approve → 合并 → SR 验证 → 事件落库 → 追溯更新。
> 图中同时标出：左侧 Run 状态轨、右侧项目门 D2–D4、以及"拒绝 → Blocked"的虚线分支。生成脚本：[`gen_work_lifecycle.py`](../scripts/gen_work_lifecycle.py)。

### 2.6 门禁（Gate）的分类

| 类型 | 例子 | 执行方 | 失败后果 |
|---|---|---|---|
| 自动硬门禁 | 编译、单测、静态扫描、覆盖率、密钥扫描、依赖漏洞 | CI / 工具 | 阻断合入 |
| 提交门禁 | push 前：人工审 diff 与摘要、密钥/敏感路径扫描 | 人 + 自动扫描 | 阻断 push（ADR-003） |
| 自动软门禁 | 复杂度增量、重复率增量、AI 生成比例 | 分析脚本 | 告警 + 需说明 |
| 人工门禁 | 代码评审、设计评审、发布审批 | 人（DSH 审批） | 阻断流转 |
| 成本门禁 | 单作业 Token / 时长超预算 | 平台 | 暂停 + 需审批续跑 |

---

## 3. 能力地图与首版范围

### 3.1 五层能力地图

| 层 | 能力 | 由谁提供 | 我们的投入 |
|---|---|---|---|
| L4 门户与度量 | 角色桌面、作业看板、度量大盘、审计查询 | 自研（Web 插件） | 中 |
| L3 集成 | Git/MR、CI、制品、需求、IM、文档 | 既有系统 + MCP | 中 |
| L2 作业层 | 模板库、实例管理、门禁引擎、产物登记、**知识服务、Skill 注册中心、PK 编排器、质量工具适配** | 自研（Host 插件） | 高（核心） |
| L1 Agent 内核 | Agent 循环、工具注册、子代理、会话日志、审批、沙箱 | DSH（复用） | 低 |
| L0 基础设施 | 算力、模型路由、存储、执行器 | 云/机房 + DSH | 低 |

**判断**：真正需要自研的是 **L2 作业层**；L4 是必要但不难；L1/L0 自研是浪费。

### 3.2 首版 8 类作业

| # | 作业 | 责任角色 | 执行者 | 触发 | 关键产物 | 主要门禁 | 进入版本 |
|---|---|---|---|---|---|---|---|
| 1 | 需求澄清 `demand.refine` | 产品经理 | hybrid | 工作项创建 | spec.md + 验收标准 | 人工确认 Spec | P2 |
| 2 | 方案设计 `design.design` | 架构师 | hybrid | Spec 确认 | design.md + ADR | 架构评审 | P2 |
| 3 | 编码实现 `impl.feature` | 开发 | agent | Spec 或缺陷就绪 | MR + 测试报告 | 构建 / 单测 / 覆盖率 / 静态扫描 / CR | **P0** |
| 4 | 代码评审 `review.mr` | 评审人 | agent（辅助） | MR 创建 | 评审意见（分级） | 不阻断（辅助类） | **P0** |
| 5 | 测试设计与单测 `test.unit` | 测试 / 开发 | agent | 实现完成 | 用例集 + 覆盖率报告 | 覆盖率门禁 | P1 |
| 6 | 缺陷修复 `bugfix.issue` | 开发 | agent | 缺陷单 | MR + 复现与回归说明 | 同上 + 复现证据 | P1 |
| 7 | 发布变更 `release.deploy` | 运维 / 开发 | hybrid | 合并后 | 变更单 + 回滚预案 | 人工审批 + 灰度 | P2 |
| 8 | 知识沉淀 `docs.sync` | 全员 | agent | 合并后 / 定期 | 文档 PR | 无阻断 | P2 |

### 3.3 MVP 边界（做什么 / 不做什么）

**MVP（P0）做**：一个团队、1–2 个仓库、作业 3 与 4；GitLab MR 打通；四级审批；4 个基础指标；角色桌面雏形。

**MVP 明确不做**：需求系统双向同步、设计评审门禁、发布编排、多租户、企业 SSO/RBAC、模板市场、私有模型部署（ADR-001 已决定不做）、移动端。

### 3.4 知识工程（Knowledge Engineering）

| 项 | 决策 |
|---|---|
| 知识类型 | `standard` 规范 / `code_fact` 代码事实 / `lesson` 经验 / `domain` 业务，四类分开治理 |
| 检索 | P0：结构化过滤 + FTS5 + 文件引用；**P0/P1 不建向量库**，P2 视条目量再评估 |
| 回流 | 评审意见与 PK 有效发现 → `lesson` 草稿 → 人审入库；同一模式 3 次确认升级为 `standard` |
| 硬约束 | 条目带 `review_due`，过期降权、连续过期下架；`restricted` 不进云端模型上下文 |
| 度量 | 命中率、采纳率、过期率、冲突数、孤儿率 |

细节：[知识工程与Skill工程设计.md](./知识工程与Skill工程设计.md)

### 3.5 Skill 工程

| 项 | 决策 |
|---|---|
| 定义 | Skill = 可执行的知识（步骤 + 检查清单 + 工具编排），与"读的知识"分开治理 |
| 生命周期 | `draft` → `shadow` → `certified` → `published` → `deprecated`，`evals` 通过率 ≥ 90% 才可认证 |
| 版本 | **模板必须固定版本**（`name@version`，禁 `@latest`），升级是显式 PR |
| 安全 | 工具白名单 + 签名 + 外部源锁 commit + 全量审计；`risk: high` 不得用于有对外写权限的作业 |
| 度量 | 复用次数、评测通过率、事故数、下架率 |

### 3.6 AI 红蓝军 PK（设计 / 开发 / 测试三段）

| 段位 | 蓝军 | 红军 | 有效证据 |
|---|---|---|---|
| 设计 | 方案 + ADR | 攻击非功能需求与隐含假设 | 规范条款 / 场景推演 / 测算 |
| 开发 | 实现 + 单测 | 构造反例、越权、边界、日志泄漏 | **可复现脚本**或**失败单测** |
| 测试 | 用例设计 | 找漏测（等价类/边界/状态迁移/弱断言） | 变异体存活 / 漏测推演 |

三条铁律：①**证据强制**（无证据 claim 降为 advisory，不计分）；②**裁判独立**（blocking 模式必须含人）；③**成本闸**（`max_rounds` 默认 3，成本 ≤ 2.5× 基准）。

启用策略：P0 只做一次演示不阻断 → P1 `advisory` 校准裁判 → P2 对涉权限/学生数据/数据迁移的作业改 `blocking`。
细节：[红蓝军PK协议.md](./红蓝军PK协议.md)

### 3.7 分段质量保障工具

| 段位 | 现在就能接 | P1 新增 | P2 新增 |
|---|---|---|---|
| 设计 | — | 设计完备性检查 | 依赖方向、API 契约、复杂度度量 |
| 开发 | tsc、oxlint、jest | semgrep、依赖漏洞、覆盖率变化 | 重复率 |
| 测试 | jest | 覆盖率增量门禁 | 变异测试、契约测试、flaky 检测 |
| 发布 | — | — | SBOM、镜像扫描、变更风险评分 |

统一契约：工具只产出 `{status, summary, findings[], duration_ms}`，门禁只认 findings；**没进注册表的工具不得出现在模板里**。
细节：[质量保障工具矩阵.md](./质量保障工具矩阵.md)

### 3.8 研发运营（段位经营）

数据已经有了（Run 事件、门禁结果、PK claim、知识/Skill 埋点），缺的是**模型、呈现与闭环**。

| 层 | 内容 | 下钻 |
|---|---|---|
| L0 总览 | 6 张北极星卡 + 四段红黄绿灯 + 风险 Top5 | 点段位 |
| L1 段位 | 设计 / 开发 / 测试 / 发布，各自 KPI 与趋势 | 点小类 |
| L2 小类 | 每段 5 个小类（如"架构与依赖""覆盖与有效性""变更"） | 点明细 |
| L3 明细 | 作业列表 / 问题台账 / 风险条目 → 到 Run、PR、门禁结果 | — |

三个硬规则：①**问题与风险分开管**（问题已发生，风险可能发生）；②风险必须有 `trigger` 绑定指标阈值，越阈自动置"已触发"并生成动作卡；③每个 Playbook 对应可执行动作，运营产出必须回改模板/门禁/知识/Skill。

呈现：本轮已产出[可交互看板原型（HTML）](../prototypes/研发运营看板.html)，设计见[研发运营与风险治理设计.md](./研发运营与风险治理设计.md)。

### 3.9 项目维度与需求分解（客户需求 → OR → IR → SR → AR）

平台的管理单元是**项目**：需求按四层分解、逐层可追溯，作业挂在最底层需求上，而不是游离的任务。

| 层 | 产出物 | 责任角色 | 退出条件（门禁） |
|---|---|---|---|
| 客户需求 CR | 客户需求单（原始记录） | 客户 / 市场 | 来源可追溯、客户确认 |
| **OR** 产品包需求 | 价值主张 / 范围 / 验收标准 | 研发产品管理工程师 | 验收标准**可测** |
| **IR** 初始需求 | 技术解读 / 影响面 / 约束 | 研发 SE | 依赖与风险已列 |
| **SR** 系统需求 | 系统功能 / 非功能 / 接口 / 数据 | 研发 SE | **可测试、可分配** |
| **AR** 分配需求 | 分配需求 + 详细设计 | 设计师 | **可独立开发与单测** |
| 实现与验证 | 变更 / 单测 / SR 验证 / SIT | 开发 / 测试 | 门禁全绿 + 追溯完整 |

四条硬规则：

1. **不可跨层**：SR 不能直接从客户需求来，AR 不能绕过 SR；跨层即追溯断裂，门禁直接拦。
2. **可验证**：每条 SR/AR 必须自带验证方式，否则不许进开发。
3. **单一真相**：需求树主数据只在一处（建议平台为主），Jira/飞书只做镜像或单向同步，禁止双写。
4. **阶段门 ≠ 作业门禁**：阶段门（D1–D5）管"能否进入下一阶段"，作业门禁管"这次变更能否合入"，混用会互相卡死。

**追溯必须自动**：分支名与 commit trailer（`X-DSH-Requirement: AR-xxx`）自动挂接，人只做确认——靠人填表，两周就烂。

看板双维度：**段位是横向（谁在干），项目是纵向（为谁而干）**，可切换。

细节：[项目维度与需求分解设计.md](./项目维度与需求分解设计.md) · 图：[需求分解链](./assets/requirement-decomposition.png)

---

## 4. 架构设计与 DSH 映射

### 4.1 分层架构

```mermaid
flowchart TB
    subgraph L4["L4 门户与度量"]
        UI1["角色桌面：我的作业/门禁/待办"]
        UI2["作业看板与度量大盘"]
        UI3["审计查询与成本"]
    end
    subgraph L2["L2 作业层（自研）"]
        W1["作业模板库（Git YAML）"]
        W2["作业服务：实例/状态机/门禁"]
        W3["产物登记"]
        W4["上下文与知识（仓库索引/规范/历史）"]
    end
    subgraph L1["L1 Agent 内核（DSH 复用）"]
        A1["Agent 循环与 Session"]
        A2["Skills / AgentPreset"]
        A3["Subagent / AgentTeam / Workflow"]
        A4["审批 / 沙箱 / 权限"]
    end
    subgraph L3["L3 工具链集成"]
        T1["GitLab / GitHub：MR"]
        T2["CI / 制品库"]
        T3["需求：Jira/禅道/飞书"]
        T4["IM：飞书/企微/钉钉"]
    end
    subgraph L0["L0 基础设施"]
        I1["模型路由：云端（含仓库级回退）"]
        I2["执行器 / 沙箱 / 存储"]
    end
    UI1 --> W2
    UI2 --> W2
    UI3 --> A1
    W2 --> A2
    W2 --> A3
    A1 --> A4
    A2 --> A1
    A1 --> T1
    W2 --> T2
    W2 --> T3
    W2 --> T4
    A1 --> I1
    A4 --> I2
```

![控制面 / 数据面架构](./assets/architecture-control-data-plane.png)

> 上图由 [`scripts/gen_architecture.py`](../scripts/gen_architecture.py) 生成（Pillow 绘制，脚本内置布局自检）。改布局请改脚本重跑，避免图文不一致。

> **L1 的落地修正（ADR-025）**：L1 不再是"DSH 独占"，而是 **Agent 执行器适配层** —— DSH、opencode、Claude Code、Codex 都是可插拔实现，平台只依赖统一契约（探活 / 能力 / 派发 / 记录）。这也让"换执行器"不需要改 L2/L4。

### 4.2 模块 → DSH 机制映射（包名取自本机发行版内置插件包清单）

> 说明：下表包名均可在本机安装版本的插件包清单中查到；清单列出的是**可装载包**，不代表当前 profile 已全部启用。

| 平台模块 | DSH 机制（包名） | 说明 |
|---|---|---|
| Agent 运行时 / 会话 | `dsh-agent`、`dsh-agent-loop`、`dsh-session-store` | 直接复用，不自研 |
| 作业类型（角色 Agent） | `dsh-agent-preset`、`dsh-agent-preset-registry`、`dsh-persona` | 一个作业类型 = 一个 preset |
| 作业指导书 | `dsh-skill`、`dsh-skill-filesystem`、`dsh-tool-skill` | 规范、检查清单写成 skill |
| 作业分解与并行 | `dsh-subagent`、`dsh-agent-team`、`dsh-tool-workflow`、`dsh-workflow-ptc` | 大作业拆子代理，DAG 用 agent-team |
| 触发 | `dsh-webhook`、`dsh-webhook-github`、`dsh-schedule`、`dsh-im` + `dsh-im-connector-lark` | 需求/MR 事件、定时作业、IM 指令 |
| 执行环境 | `dsh-sandbox-local`、`dsh-sandbox-policy`、`dsh-tool-terminal`、`dsh-bash-sandbox` | 默认只读，写操作按策略放行 |
| 门禁与审批 | `dsh-user-approval`、`dsh-permission-presets`、`dsh-plan-mode`、`dsh-experimental-auto-review` | 人工卡点 + 计划评审 + 自动审查 |
| 代码变更 | `dsh-forge-gitlab`、`dsh-forge-github`、`dsh-experimental-forge-session`、`dsh-experimental-worktree` | MR 创建与跟踪、分支隔离 |
| 产物与差异 | `dsh-workspace-changes`、`dsh-tool-present` | 变更清单与 diff 即产物 |
| 审计与事件 | `dsh-session-persistence-sqlite`、`dsh-session-query-sqlite`、`dsh-session-projection`、`dsh-session-log-export` | Session 日志即审计源，FTS5 可检索 |
| 度量与成本 | `dsh-token-meter`、`dsh-otel`、`dsh-session-stats` | Token、时延、工具成本可采集 |
| 知识上下文 | `dsh-file-reference-local`、`dsh-agent-instructions`、`dsh-lsp`、`dsh-mcp-resources` | AGENTS.md 规范 + LSP 精确检索 |
| 工具接入 | `dsh-mcp-manager`、`dsh-mcp-client` | 一切外部系统走 MCP |
| 门户 | `dsh-client-ui-*`（chat / session-panel / sidebar / dockkit / slots）、`dsh-action-cards` | 角色桌面用 Slot 插件实现 |
| 存储 | `dsh-storage`、`dsh-storage-sqlite`、`dsh-storage-domain` | 作业表落在 domain 存储 |
| 认证与访问 | `dsh-host-authentication-token`、`dsh-client-remote-connection`、`dsh-api-remote-access` | 服务化部署的鉴权基础 |
| 部署形态 | `dsh-web-app`（Web）、`dsh-headless`（一次性）、`dsh-acp`、`dsh-sdk-jsonrpc-server` | 平台用 Web 形态，自动化用 headless/ACP |
| 知识服务 | `dsh-session-query-sqlite`（FTS5）、`dsh-file-reference-local`、`dsh-mcp-resources` | 知识检索与引用；P2 再评估向量 |
| Skill 注册与加载 | `dsh-skill`、`dsh-skill-filesystem`、`dsh-tool-skill`、`dsh-upstream-skills` | 版本化技能；外部源锁 commit |
| 红蓝军编排 | `dsh-agent-team`、`dsh-subagent`、`dsh-subagent-model-selection`、`dsh-tool-workflow` | 双 preset + 不同模型 + DAG 编排 |
| 质量工具门禁 | `dsh-tools`（guard）、`dsh-otel` | findings 归一并进度量 |
| 运营数据管道 | `dsh-otel`、`dsh-session-projection`、`dsh-token-meter`、`dsh-session-stats` | 只归集既有事件，不新建埋点 |

### 4.3 主链路（P0 要跑通的就是这 8 步）

1. 需求就绪 → 触发事件（webhook 或 IM 指令）。
2. 作业服务按模板 `impl.feature` 创建 Run，锁定模板版本，分配 Session + worktree。
3. Agent 加载 preset 与 skills，读取 Spec、AGENTS.md、相关代码与历史。
4. Agent 改码、写测试、本地跑构建与单测（沙箱内）。
5. 自检通过后创建 MR（forge），登记产物。
6. 门禁：CI 结果回写 + 人工评审（审批服务）。
7. 通过则合并；失败则按状态机回退或重试（新 Session）。
8. 事件、Token、时长、产物落库 → 度量与审计可查。

### 4.4 自研清单（只有这三块）

| 子系统 | 交付形态 | 关键设计 |
|---|---|---|
| 作业服务 | DSH Host 插件（TypeScript） | 模板解析与校验、Run 状态机、门禁聚合、产物登记；不对模型暴露内部实现，只提供工具 |
| 角色桌面 | DSH Web 客户端插件（Slot） | 「我的作业 / 待我评审 / 待我审批 / 失败待处理」四张卡 |
| 指标服务 | 投影 + OTel 导出 | 复用 Session 日志与 tokenMeter，不新建埋点体系 |

### 4.5 明确不自研

Agent 循环、工具注册与调度、沙箱实现、会话持久化、模型接入、MCP 协议、UI 框架、终端与文件系统能力。

### 4.6 平台与 DSH 的边界：控制面 / 数据面

**一句话**：作业平台是**控制面**（定义作业、编排、门禁、度量、资产治理），DSH 是**数据面**（真正跑 Agent、调工具、改代码、留日志）。二者不是"调一个 API"，而是"契约 + 运行时"。

| 能力 | 作业平台（控制面，必须自研） | DSH（数据面，直接复用） |
|---|---|---|
| 作业定义 | 模板 schema、版本、校验 | 只认最终产物：preset + skills + tools + sandbox |
| 作业状态 | `work_run` 状态机、重试策略、SLA | 一次执行 = 一个 Session（重试开新 Session） |
| 门禁 | 规则聚合、G1 提交审核、findings 归一、豁免 | 提供原语：审批、权限预设、沙箱、超时 |
| 知识工程 | 条目 schema、冲突/过期、检索与埋点 | 提供通道：文件引用、FTS5、MCP resources |
| Skill 治理 | 生命周期、评测、权限、版本固定 | 提供加载：`skill` / `skill-filesystem` |
| 红蓝军 | 编排、裁判规则、成本闸、结论落库 | 提供执行：subagent / agent-team / 多模型路由 |
| 度量与运营 | 语义层、快照、风险台账、动作闭环 | 提供事件：Session 日志、tokenMeter、OTel |
| Agent 真正干活 | — | 全部 |

**四种"调用"形态**（按场景选，不是四选一）：

| 形态 | DSH 机制 | 适用 |
|---|---|---|
| 进程内嵌入（推荐 P0） | Host 插件 + 工具注册 + Slot | 拿到会话事件、门禁与审批最快 |
| 一次性运行 | `dsh-headless` bundle | 批处理、影子模式、回归对比 |
| 协议调用 | `dsh-acp`（JSON-RPC stdio）、`dsh-sdk-jsonrpc-server` | 平台与运行时物理解耦、多实例 |
| 事件触发 | `dsh-webhook`、`dsh-schedule` | 需求/MR 事件、定时作业 |

**反模式（必须避免）**："只做一个外壳去调 DSH" —— 那样做出来是个套壳，没有治理价值。判据很简单：**如果把 DSH 换掉，平台还剩下什么？** 剩下的必须是作业资产、门禁规则、知识库、Skill Registry、度量与风险台账；如果剩下的是一个转发层，这个平台就不该建。

---

## 5. 数据模型

### 5.1 实体关系

```mermaid
erDiagram
    WORK_TEMPLATE ||--o{ WORK_RUN : instantiates
    WORK_RUN ||--o{ WORK_EVENT : logs
    WORK_RUN ||--o{ WORK_ARTIFACT : produces
    WORK_RUN ||--o{ WORK_METRIC : measures
    SERVICE_CATALOG ||--o{ WORK_RUN : routes
    KNOWLEDGE_ITEM ||--o{ WORK_RUN : cited_by
    SKILL ||--o{ WORK_RUN : loaded_by
    WORK_RUN ||--|| PK_SESSION : spawns
    PK_SESSION ||--o{ PK_CLAIM : contains
```

### 5.2 作业面核心表

| 表 | 关键字段 | 说明 |
|---|---|---|
| `work_template` | id, name, version, stage, definition(yaml), owner, status, git_ref | 模板以 Git 为真相源，DB 只存索引 |
| `work_run` | id, template_id, template_version, **project_id, requirement_id**, repo, executor_type, session_id, actor, status, started_at, finished_at, cost | 模板版本必须落库；Run 必须挂到具体需求 |
| `work_event` | run_id, seq, type, payload, at | 投影表；审计最终以 Session 日志为准 |
| `work_artifact` | run_id, kind, uri, hash, meta | MR/报告/文档统一登记，便于聚合成「一次完整交付」 |
| `work_metric` | run_id, name, value, unit, at | 作业级指标，向上聚合成团队指标 |
| `service_catalog` | repo, owner_team, tech_stack, reviewers, tier | 作业分发的元数据（对齐 Backstage 软件目录思路） |

### 5.3 关键设计约束

- **一个 Run 可有多个 Session**（重试/并行子作业），但 Run ID 唯一 → 业务口径与执行口径分离。
- **模板版本不可变**：任何修改都是新版本，历史 Run 永远指向当时版本。
- **产物靠引用不靠拷贝**：MR、报告放原系统，平台存 URI + hash，避免两套真相。
- **事件不可删**：只追加；修订用新事件表达。

### 5.4 资产面与 PK 表

| 表 | 关键字段 | 说明 |
|---|---|---|
| `knowledge_item` | id, type, scope, version, confidence, source, review_due, access, status | 知识条目；`id` 永不复用 |
| `knowledge_usage` | item_id, run_id, cited, adopted, at | 召回/引用/采纳埋点，算命中率与采纳率 |
| `skill` | name, owner, stages, risk, current_version, status | Skill 主表 |
| `skill_version` | name, version, tools, evals_pass_rate, published_at, signature | 版本与评测记录 |
| `skill_usage` | name, version, run_id, outcome | 复用计数与事故归因 |
| `pk_session` | id, run_id, stage, binding, max_rounds, tokens_used | 一次 PK 会话 |
| `pk_claim` | id, session_id, round, severity, claim, evidence_ref, judge_verdict | 每条 claim 与裁决 |
| `gate_result` | run_id, gate, tool, status, summary, findings_ref | 门禁结果，原始日志只存引用 |
| `push_request` | id, run_id, branch, remote, preset, outcome, result_json, requested_at | 平台中介 push 审计（ADR-012） |
| `pull_request` | id, run_id, number, url, draft, state, created_at | 平台代建的 PR（ADR-014），一个 Run 可多次 |
| `webhook_delivery` | id, event, run_id, action, payload, at | webhook 投递去重与审计（ADR-018） |
| `issue_item` | id, project_id, title, severity, status, source, owner, run_id, fix_evidence, found_at | 问题台账（ADR-020），关闭必须带修复证据 |
| `quality_finding` | id, run_id, tool, rule, severity, file, line, waived, waive_reason | 统一 findings，豁免也留痕 |
| `fact_run` / `fact_gate` / `fact_pk` | run_id, stage, outcome, duration, tokens... | 运营事实表，可重算 |
| `metric_snapshot` | metric_key, dims_json, period, value, definition_version | 日增量聚合快照，口径变更留版本 |
| `issue_item` | id, stage, subcategory, severity, source, owner, state, opened_at, closed_at | 问题台账 |
| `risk_item` | id, project_id, category, stage, trigger_json, p, i, owner, strategy, mitigation, review_due, status | 风险台账（ADR-019：强制 owner / trigger / review_due） |
| `action_playbook` | trigger_ref, action, owner, sla | 动作闭环 |
| `project` | id, name, customer, stage, milestones, baseline_json | 项目容器 |
| `project_member` | project_id, user, role | 角色决定能接哪一层作业 |
| `requirement` | id, project_id, level(CR/OR/IR/SR/AR), parent_id, status, acceptance, entered_at, left_at | 自引用树；`level` 必须与父级相邻 |
| `requirement_link` | src_id, dst_id, kind(derives/verifies/implements) | 追溯边：分解 / 验证 / 实现 |
| `stage_gate` | project_id, gate(D1..D5), verdict, evidence_ref, decided_by, decided_at | 阶段门结论，无证据视为未通过 |

**连线规则**：`work_run` 是所有资产的连接点——一个 Run 可引用 N 条知识、加载 M 个 Skill 版本、产生 1 个 PK 会话、N 条门禁结果。

---

## 6. 度量体系

### 6.1 北极星

> **单需求端到端交付周期**（工作项创建 → 生产验证通过）与**需求吞吐**（每团队每周完成的需求数）。

选它的理由：字节自己也指出代码贡献率会失真〔§1.4〕，而交付周期与吞吐是客户/业务真正感知的东西。

### 6.2 三层指标

| 层 | 指标 | 口径要点 | 采集 |
|---|---|---|---|
| 能力与行为 | AI 建议采纳率 | 采纳次数 / 推荐次数（受推荐频率影响，慎用） | DSH 遥测 |
| | AI 代码贡献率 | 采纳的 AI 生成行 / 变更行 | MR diff + 归因 |
| | AI 合入采纳率 | 合并后仍保留的 AI 生成行 / AI 生成行 | 合并后 diff 比对 |
| | 作业承接率 | Agent 承接的 Run / 总 Run | 作业服务 |
| | 门禁拦截率 / 误拦率 | 失败门禁 / 总门禁；人工判定误拦 / 总失败（抽样） | 作业服务 + 抽样 |
| 交付效能 | Lead Time、部署频率、变更失败率、MTTR | 行业标准口径（DORA 四指标） | CI/CD + 事件 |
| | MR 一次通过率 | 首次评审即无 blocker 的 MR / 总 MR | Git + 评审记录 |
| | 人均评审时长 | 评审人投入到本团队 MR 的工时 | 抽样/问询 |
| 业务结果 | 需求交付数、缺陷逃逸率 | 上线后发现的缺陷 / 总缺陷 | 缺陷系统 |
| | 单需求成本 | (Token 成本 + 平台分摊 + 人工工时) / 需求数 | 成本核算 |
| 知识与技能 | 知识命中率 / 采纳率 / 过期率 | 有召回且被引用 / 召回后被采纳 / 过期条目占比 | 知识服务埋点 |
| | Skill 复用次数 / 评测通过率 | 被模板引用数 / `evals` 通过率 | Skill Registry |
| 红蓝军 | PK 发现率 / 有效发现率 | 每轮有效 claim 数 / 有效 claim 占比（< 30% 说明红军刷分） | PK 服务 |
| | PK 成本比 | PK 成本 / 基准作业成本（目标 ≤ 2.5） | tokenMeter |
| | 缺陷逃逸率 | 开 PK 组 vs 未开组的上线缺陷率 | 缺陷库回溯 |

### 6.3 反指标（防「感知提效、实际降质」）

代码重复率、重构类变更占比、评审意见密度（每 MR 意见数）、回退率（合并后被 revert 的比例）、Agent 重试率、超预算作业占比。

预印本引用的对照研究提示存在「实际变慢但自认变快」的情况〔§1.6，未核实〕，因此反指标必须与正向指标同屏展示，且**不作为个人 KPI**。

### 6.4 基线与对比设计

1. 试点前 4 周采集基线（同一团队、同一仓库、同一指标口径）。
2. 试点期同团队前后对比 + 一个未使用平台的对照团队（同期）。
3. 每月固定复盘一次，异常波动先查口径变更。
4. **禁止**用「AI 代码行占比」作为考核指标——会直接诱导灌水。

### 6.5 运营看板与风险联动

| 联动 | 规则 |
|---|---|
| 指标越阈 → 风险 | 命中 `risk_item.trigger` → 状态置"已触发" → 生成动作卡（owner + 措施 + 期限） |
| 问题积压 → 升级 | 超 SLA 未处理 → 升级上一级 + 进周会必读清单 |
| 红灯持续 → 复盘 | 某段红灯连续 2 周 → 强制进入双周风险评审 |
| 运营产出 → 平台 | 每条 Playbook 必须落成模板阈值/门禁规则/知识条目/Skill 的改动，否则视为无效运营 |

看板指标必须有 `owner` 与三色阈值；无 owner 的指标不上看板（详见[研发运营与风险治理设计.md](./研发运营与风险治理设计.md) §4.2）。

---

## 7. 安全、合规与部署形态

### 7.1 模型路由决策与数据出域控制

**决策（ADR-001，2026-12-14）**：代码允许出域到云端大模型；平台**不建设私有模型部署**，统一走云端 API（默认 DeepSeek，按作业类型可配置备用供应商）。

由此释放的三项收益：省掉私有化部署与模型运维（P1 约 1 FTE × 4 周 + P2 硬件预算）；模型能力随供应商迭代，不必自建微调；Token 成本可直接核算到作业粒度（`dsh-token-meter` 原生支持）。

**获准出域不等于不用管**，以下四条控制必须保留：

| # | 控制 | 实现要点 |
|---|---|---|
| 1 | 密钥与凭证绝不出域 | 提交前密钥扫描 + `.env` / 证书路径黑名单 + 读取侧屏蔽 |
| 2 | 个人数据、客户数据脱敏 | 作业上下文构建时字段级脱敏；客户数据仓库默认禁止接入作业 |
| 3 | 供应商数据条款 | 要求「不用于训练 + 明确的数据保留期限 + 传输加密」，落到采购协议 |
| 4 | 出域行为可审计 | 记录每次外发的 provider / 模型 / 字节量 / 作业 ID，可查可导出 |

**回退预案**：模板中预留 `model.route` 字段（`cloud` / `private`）。若监管变化或某类仓库被重新划为核心，按仓库级开关回退到私有模型分支，不改代码、不改作业定义。

### 7.2 执行安全

- 沙箱默认只读；写操作进 worktree，按 `workspace-write` 限定在仓库目录。
- 网络出口白名单（只允许包管理源、内部制品库）。
- 高危命令检测（对齐蓝鲸作业平台的做法）。
- 工具级授权：Agent 身份单独授权，不复用人的全权 token。
- 超时与预算双闸：单工具超时策略 + 单作业 Token 预算。

### 7.3 审批分级

| 级别 | 动作 | 审批人 |
|---|---|---|
| L1 只读 | 读代码、读工作项、读 CI 结果 | 无需审批 |
| L2 写工作区 | 改文件、跑测试、跑构建 | 自动允许（沙箱内） |
| L3 对外写 | 推分支、建 MR、写评论 | **提交审核人逐次审批（ADR-003）**，不可批量预授权 |
| L4 交付 | 合并、发布、改配置 | **必须人工审批** |

**红线**：Agent 永不持有 L4 权限。

### 7.4 审计与留痕

每次作业必须能回答六个问题：谁触发、用哪个模板版本、读了什么上下文、调了哪些工具、改了哪些行、是谁批的。DSH 的 Session 日志天然覆盖前五项，第六项由审批服务补齐。保留期与导出方式需与合规对齐。

### 7.5 身份、权限与部署形态

- **现状**：DSH 有 Peer/principal 级访问控制（`dsh-api-remote-access`）与 token 认证（`dsh-host-authentication-token`），但**没有企业 RBAC、没有组织/租户模型**〔判断〕。
- **P0–P1 方案**：单实例 + 团队级隔离（一个团队一个 Workspace 集合）+ 网关做 SSO 与准入。
- **P2 方案**：接入 LDAP/SSO，补齐角色（平台管理员 / 作业 Owner / 评审人 / 普通研发），数据表加 team 维度。
- **部署演进**：P0 单机 `dsh web` + SQLite + OTel；P2 多实例 + 外部数据库 + 统一日志。

### 7.6 提交审核（Commit Review）设计

**原则（ADR-003）**：Agent **不得直接合码**，也**不得在未经人工确认的情况下把代码推到远端**；一切「对外写」都要过一道提交审核。

> 编号约定：**作业闸用 `G0–G3`**（Gate，管单次变更）；**项目阶段门用 `D1–D5`**（Decision Gate，管能否进入下一阶段）。两组编号不混用。

**四道闸**

| 闸 | 位置 | 检查内容 | 执行者 | 阻断对象 |
|---|---|---|---|---|
| G0 自检闸 | 沙箱内，commit 前 | 密钥扫描、lint/format、单测冒烟、禁止路径（`.env`、证书、CI 密钥文件） | 自动（hook） | 本地 commit |
| G1 提交闸 | push 前 | 人看 diff + 结构化摘要（改了什么 / 为什么 / 风险点），确认后才放行 push | **人（提交审核人）** | `git push` |
| G2 合并闸 | MR | CI 全绿 + ≥1 名评审人 approve + 受保护分支 | 自动 + 人 | 合并 |
| G3 发布闸 | 发布 | 变更审批 + 灰度观察 | 人 | 发布 |

**技术落点**：Agent 在 worktree 内可自由 commit（本地、沙箱、无网络）；**`git push` 不由 Agent 执行**——Agent 只能调 `work_push_request`，平台校验门禁/分支/角色/配额后经 DSH 审批服务请人确认，`allowed-once` 才由平台持凭证代推（ADR-012）；shell 里的 `git push` 另由 Host guard 拦截（ADR-011）。服务器侧再用受保护分支 + push rules 兜底。**归因要求**：Agent 的 commit 必须带 trailer（`X-DSH-Run-Id`、`X-DSH-Template`、`X-DSH-Model`），既是审计凭证，也是「AI 代码贡献率 / 合入采纳率」的口径来源。

**待讨论的四个细节（需要你选）**

1. **审核粒度**：每个 commit / 每次 push（推荐）/ 每个 Agent 自声明的逻辑批次。
2. **审核介质**：DSH 内的 diff 卡片直接审（推荐用于 G1）/ 推到远端 draft MR 再在 GitLab 审（留给 G2，评审人习惯不变）。
3. **审核强度分级**：是否对「小 diff（如 <50 行）+ 非敏感路径」走「自动检 + 抽样」，其余全量人工。
4. **超时与升级**：G1 卡住 30 分钟未审时，是否 IM 提醒 + 转值班人 + 自动挂起作业。

**必须提前认清的冲突**：G1 做「逐次人工提交审核」会显著抬高评审负担，与 P0 的 Go/No-Go 门槛（人均评审工时 ≤ 基线 + 10%）直接打架。建议 **G1 只做安全与授权判断**（快、可批量、可抽样），把质量判断留给 G2 的 MR 评审——这样既守住「人看过才出网」，又不把评审人变成流水线工人。

---

## 8. 选型对比与 DSH 缺口

### 8.1 三条路线对比

| 维度 | DSH 扩展（推荐） | 云厂商全家桶 | 全自研 |
|---|---|---|---|
| 交付速度 | 快（内核现成） | 最快（开箱） | 最慢 |
| 作业层定制 | 高（作业模型自己定） | 低（受产品形态约束） | 最高 |
| 合规可控 | 高（可私有化，本期按 ADR-001 用云端） | 中（数据在厂商侧） | 高 |
| 被绑定风险 | 低（开源内核 + 插件） | 高 | 无 |
| 成本 | 中（人力为主） | 中高（订阅 + 扩容） | 高（长期人力） |
| 主要风险 | 内核为 RC 版本，需锁版本 | 作业模型被产品牵着走 | 一年内出不来 |

**推荐**：DSH 扩展为主，云厂商能力用 MCP 按需接（例如先接代码托管与 CI，不接整套研发管理）。

### 8.2 DSH 缺口与补法

| # | 缺口 | 影响 | 补法 | 优先级 |
|---|---|---|---|---|
| 1 | 无企业 RBAC / 组织模型 | 无法多团队分权 | 网关 + 表加 team 维度 + 角色表 | P2 前置 |
| 2 | 无多租户 | 不能对外售卖 | 本期不做（自用） | — |
| 3 | 无作业编排 UI（拖拽） | 作业流靠 YAML 手写 | P1 先 YAML + 校验器，P2 再做可视化 | P1 |
| 4 | 制品库/CI 深度集成 | 门禁只能靠 CI 回调 | 用 MCP 接既有 CI；门禁以回调结果为准 | P0 |
| 5 | 多模型路由能力有限 | 单供应商故障时无退路；成本无法按作业类型差异化 | 主用 DeepSeek，备用供应商按需经 LLM seam 接入；作业层按 `model.route` 路由（ADR-001 后优先级下调） | P2 |
| 6 | 内核为 `0.3.0-rc.1` | 升级可能破坏插件 | 锁版本 + `engines.dsh` 约束 + 升级回归清单 | P0 |
| 7 | 无知识库与向量检索 | 知识只能靠文件引用，经验无法复用 | 自建知识服务（FTS5 起步），P2 评估向量 | P1 |
| 8 | 无 Skill 注册中心 | 技能无版本、无评测、无权限 | 自研 Registry（元数据/评测/权限），加载复用 `dsh-skill` | P1 |
| 9 | 无 PK 编排器 | 红蓝军只能手工跑，结论不留痕 | 用 `dsh-agent-team` + 双 preset 编排，裁判结论落库 | P1 |
| 10 | 无指标语义层与 BI | 看板要自己算指标，口径各写各的 | 自研轻量语义层（指标 × 维度 × 时间）+ 快照表，P2 再谈外接 BI | P1 |

### 8.3 版本策略

- 锁定 `0.3.0-rc.1`，插件声明 `engines.dsh` 约束。
- 每季度评估一次升级，升级前跑回归清单（作业模板解析、门禁、MR 创建、审批、度量）。
- 自研插件全部走公开扩展点（工具注册、Slot、Host Service），不 patch 内核。

---

## 9. 分期路线与验收

| 阶段 | 周期 | 范围 | 主要产出 | Exit Criteria | 人力 | 主要风险 |
|---|---|---|---|---|---|---|
| **P0 试点闭环** | 1–6 周 | 高中学习系统开发小组 / 1 仓 / 作业 3+4 / **GitHub** / 四级审批 / 知识三件套（过滤 + FTS5 + 文件引用）/ 3 个固定版本 Skill / 质量工具最小集 / **运营总览原型（HTML）+ 10 条风险台账** / **需求树最小闭环（4 层手工建 + AR→PR 追溯）** | 可演示的端到端闭环 + 试点报告 + 看板原型 | ①≥20 个真实需求作业跑通；②AI 变更合入率与 MR 一次通过率可测且不低于人工基线；③无 P0 安全事件；④人均评审工时 ≤ 基线 + 10%；⑤`cite: true` 作业的知识引用率 ≥ 80%；⑥AR→PR 追溯覆盖率 100% | 2.5 FTE | 模板设计过重导致无人用；CI 未接通导致门禁形同虚设；四层需求对小团队过重 |
| **P1 作业引擎** | 7–14 周 | 模板化（5 类作业）、实例状态机、产物登记、门禁可配置、角色桌面、**知识服务 v1、Skill Registry v1、PK advisory 校准** | 作业引擎 v1 + 5 套模板 + 知识/技能底座 | ①新作业上线 ≤1 天（改配置而非写代码）；②门禁误拦率 ≤15%；③模板复用 ≥3 个团队；④≥3 个 Skill 认证且全部固定版本；⑤PK 有效发现率 ≥ 50% | 4 FTE | 门禁设计过严被绕过；知识/Skill 维护无人认领 |
| **P2 全链路治理** | 15–24 周 | 8 类作业、需求/测试/发布接入、审计与成本、**平台内运营看板与风险自动联动**、3 团队推广、**向量检索、Skill 市场、高风险作业 PK blocking、变异测试/SBOM/镜像扫描** | 平台 v1.0 + 运营手册 | ①端到端链路 8 类作业覆盖；②审计可回答六问（§7.4）；③3 团队指标正向且反指标无恶化；④开 PK 组的上线缺陷率显著低于未开组；⑤风险闭环率 ≥ 80% | 6 FTE | 流程 Owner 投入不足；PK 成本失控 |
| **P3 规模运营** | 25 周+ | 模板市场、知识库自更新、跨团队基准、成本与模型路由优化 | 运营体系 + 季度效能报告 | ①模板复用率 ≥60%；②单需求 Token 成本环比下降；③跨团队基线可比较 | 4–6 FTE 常态 | 指标被当成考核工具而失真 |

**Go / No-Go 门槛（P0 结束决策）**：交付周期不劣化（≤ +5%）、评审负担不上升（人均评审时长 ≤ 基线 + 10%）、单需求成本可核算。三条同时满足才进 P1。

### 9.1 P0 第 0 步（必须先做，否则后段门禁无意义）

试点仓库 `terry-shen/senior_middle_school_study` 的 CI 工作流目前位于 `deploy/github-workflows/ci.yml`，仓库根目录**没有 `.github/`**，即 `main` 分支上 CI 与分支保护都没接通（详见 [`p0/仓库现状体检.md`](../p0/仓库现状体检.md) 第 1 项）。P0 开工第一件事：

1. 把 CI 工作流落到 `.github/workflows/ci.yml`；
2. `main` 开分支保护（require PR + 1 approve + status checks 必过 + 禁 force push）；
3. 开启 GitHub Secret scanning 与 push protection；
4. 后端补一条 `npm run verify`（build + jest），让模板与 CI 用同一条命令。

### 9.2 P0 启动包（已产出）

| 产物 | 位置 | 状态 |
|---|---|---|
| 作业模板规范 v1（字段、校验、门禁两段式） | [`work-templates/README.md`](../work-templates/README.md) | 定稿，可冻结 |
| 编码实现模板 | [`work-templates/impl.feature.yaml`](../work-templates/impl.feature.yaml) | 定稿 |
| 代码评审模板 | [`work-templates/review.mr.yaml`](../work-templates/review.mr.yaml) | 定稿 |
| 试点仓库作业指导书 | [`p0/AGENTS.md`](../p0/AGENTS.md) | 待提 PR 入仓 |
| 试点仓库现状体检 | [`p0/仓库现状体检.md`](../p0/仓库现状体检.md) | 完成（10 项发现，4 项 P0 前置） |
| 端到端演示脚本 | [`p0/演示脚本.md`](../p0/演示脚本.md) | 完成（S0–S10 + 验收清单） |
| 知识工程与 Skill 工程设计 | [`docs/知识工程与Skill工程设计.md`](./知识工程与Skill工程设计.md) | 完成（schema / 生命周期 / 评测 / 分期） |
| 红蓝军 PK 协议 | [`docs/红蓝军PK协议.md`](./红蓝军PK协议.md) | 完成（claim schema / 裁判规则 / 防共谋 / 度量） |
| 分段质量保障工具矩阵 | [`docs/质量保障工具矩阵.md`](./质量保障工具矩阵.md) | 完成（adapter 契约 / 分段矩阵 / 工具注册表） |
| 设计段、测试段模板 | [`work-templates/design.design.yaml`](../work-templates/design.design.yaml)、[`test.unit.yaml`](../work-templates/test.unit.yaml) | 定稿，含红蓝军段 |
| 研发运营与风险治理设计 | [`docs/研发运营与风险治理设计.md`](./研发运营与风险治理设计.md) | 完成（信息架构 / 指标模型 / 问题与风险台账 / 动作闭环） |
| **研发运营看板原型** | [`prototypes/研发运营看板.html`](../prototypes/研发运营看板.html) | 可交互单文件（Mock 数据），L0–L3 + 风险矩阵 |
| 项目维度与需求分解设计 | [`docs/项目维度与需求分解设计.md`](./项目维度与需求分解设计.md) | 完成（四层分解 / 阶段门 / 追溯矩阵 / 流动效率） |
| **需求分解链图** | [`docs/assets/requirement-decomposition.png`](./assets/requirement-decomposition.png) | 角色 · 产出物 · 退出条件 + RTM + 阶段门 |
| **作业生命周期时序图** | [`docs/assets/work-lifecycle-sequence.png`](./assets/work-lifecycle-sequence.png) | 20 步时序 + Run 状态轨 + G1 提交闸 + D2–D4 项目门 + 红蓝军介入点 |
| **P0 第 0 步执行手册** | [`p0/第0步执行手册.md`](../p0/第0步执行手册.md) | 接通 CI / 分支保护 / 密钥扫描 / verify 命令，含验收与回滚 |
| **控制面内核（可运行）** | [`platform/`](../platform/README.md) | 模板校验 T01–T25、Run 状态机、门禁聚合；`node --test` 26/26 通过 |
| 控制面建表 | [`platform/schema.sql`](../platform/schema.sql) | 项目 / 需求树 / Run / 门禁 / PK / 知识 / 技能 / 运营 全量表结构 |
| 仓库可直接落地的文件 | [`platform/repo-files/`](../platform/repo-files/) | `ci.yml` / `CODEOWNERS` / PR 模板 / `.gitignore` 追加 |
| **第 0 步本地模拟器** | [`platform/sim/`](../platform/sim/README.md) | 真 git + 真钩子 + 真模板驱动：直推被拒 / 密钥被拦 / G1 在环 / 合并闭环；产出 `out/run-report.md` |
| **全流程模拟器** | [`platform/sim/run-full-flow.mjs`](../platform/sim/run-full-flow.mjs) | 4 类作业串联 + 红蓝军三段 + 需求树四层联动 + 追溯矩阵 + SIT；产出 `out-full/run-report.md` |
| **DSH Host 插件骨架** | [`platform/dsh-plugin/`](../platform/dsh-plugin/README.md) | 25 个控制面工具 + 5 个作业 preset + 执行期策略守卫 + 平台中介 push + GitHub 接入（PR/CI）+ 需求树 + 阶段门 D1–D5 + webhook 驱动 + 风险与问题台账 + findings 自动升级；212 测试 + 14 项安装自检，待真实加载 |
| **真机验证清单** | [`p0/真机验证清单.md`](../p0/真机验证清单.md) | 由脚本按代码现读生成：装 bundle → 工具可见 → preset 可见 → guard 拦截 → 桌面渲染 → 持久化 |
| **插件故障手册** | [`p0/插件故障手册.md`](../p0/插件故障手册.md) | 9 类失败模式的"症状 → 原因 → 改法"，坏情况已固化为负向测试 |
| **真机验证记录** | [`p0/真机验证记录.md`](../p0/真机验证记录.md) | 首次在真实 DSH 中安装并调用的实际输出（含首装失败与修复） |
| **看板接线（真实数据）** | [`platform/src/metrics.mjs`](../platform/src/metrics.mjs) | 从事件流派生 `kpi / stages / tree / detail / issues`；`build-dashboard.mjs` 把真实作业结果注入原型 |
| **角色桌面（Client 插件）** | [`platform/dsh-plugin/client.js`](../platform/dsh-plugin/client.js) | 四张卡（我的作业 / 待我评审 / 待我审批 / 失败待处理），注册到 `conversation.input.dock`，用假 React 渲染验证 |

---

## 10. 组织与运营

**三个角色，缺一不可**

| 角色 | 职责 | 谁来做 |
|---|---|---|
| 平台组（3–5 人） | 作业引擎、门户、指标、集成 | 研发效能/基础架构团队 |
| 作业 Owner（每类作业 1 人） | 模板与验收标准、门禁阈值、复盘 | 业务团队资深工程师 + 架构师 |
| 评审人 | 人工门禁点 | 各团队指定，轮值 |

**试点团队**：**高中学习系统开发小组**（按 10–15 人、1 个主仓的形状落地），主仓 `terry-shen/senior_middle_school_study`（GitHub，TypeScript 单体仓，已在用 OpenSpec）。

**试点团队选择标准**（后续扩团队时沿用）：10–15 人、有稳定的需求来源、仓库中等规模、团队负责人愿意投入、近期没有大版本冲刺。

**推广节奏**：1 团队（P0）→ 3 团队（P2）→ 全量（P3）。每次推广先跑 **2 周影子模式**（Agent 出结果但不影响交付），再切正式。

**激励设计**：把「贡献可复用作业模板」「维护验收标准」计入个人/团队技术贡献，否则作业资产永远长不出来。

---

## 11. 决策记录

### 11.1 已定决策（ADR）

| ADR | 决策 | 日期 | 影响 | 后续动作 |
|---|---|---|---|---|
| **ADR-001** | 代码允许出域到云端大模型；不建设私有模型部署，统一走云端 API，保留仓库级 `model.route` 回退开关 | 2026-12-14 | 省掉 P1 约 1 FTE × 4 周私有化工作与 P2 硬件预算；模型能力随供应商迭代；Token 成本可核算到作业粒度 | ①采购协议落实「不用于训练 + 保留期限 + 传输加密」；②P0 上线密钥扫描与字段级脱敏；③模板 schema 增加 `model.route` 字段 |
| **ADR-002** | P0 试点范围锁定：**高中学习系统开发小组** + 主仓 [`terry-shen/senior_middle_school_study`](https://github.com/terry-shen/senior_middle_school_study) + **GitHub** 托管 + 2 类作业（编码实现 + 代码评审）+ 四级审批 + 4 个基础指标 | 2026-12-14 | P0 边界锁定；仓库体检发现 CI 未接通，需前置第 0 步 | ①完成 §9.1 第 0 步（CI 接通 + 分支保护）；②`p0/AGENTS.md` 提 PR 入仓 |
| **ADR-003** | Agent 不得直接合码；push 前必须经过人工提交审核，合码走 MR + 人工 approve；审核粒度与介质待定 | 2026-12-14 | 增加一道人工卡点，评审负担上升，需用分级强度对冲 | ①定四个细节（§7.6）；②P0 实现 push 审批与 commit trailer 归因 |
| **ADR-004** | 知识工程走"轻检索"路线：P0/P1 用结构化过滤 + FTS5 + 文件引用，**不建向量库**；条目版本化、带复评期、可下架 | 2026-12-14 | 省掉 P0/P1 的向量库建设与运维成本；代价是语义检索能力延后到 P2 | ①P0 落 `knowledge_item` 表与检索接口；②P2 视条目量评估向量 |
| **ADR-005** | Skill 必须固定版本 + 评测认证才可上架（`evals` ≥ 90%）；模板引用 `name@version`，禁 `@latest` | 2026-12-14 | 保证同一模板历次执行可比；代价是升级要走 PR | ①P0 落 3 个内置 Skill 并打版本；②P1 建 Registry 与评测流水线 |
| **ADR-006** | 红蓝军分阶段：P0 关闭 → P1 `advisory` 校准 → P2 高风险作业 `blocking`；证据强制 + 裁判含人 + 成本 ≤ 2.5× | 2026-12-14 | 避免 PK 变成"互相吹捧"或成本失控 | ①P1 只测裁判准确率；②P2 按作业风险分级启用 |
| **ADR-007** | 质量工具统一走 Gate Adapter，门禁只认结构化 findings；不在平台内重写检查能力；豁免必须留痕 | 2026-12-14 | 门禁口径统一、可度量、可换工具 | ①P0 落 adapter 契约与注册表；②P0 接通现有 CI + 密钥扫描 |
| **ADR-008** | 运营层只归集既有事件（Run/门禁/PK/知识/Skill/Git/CI），不新建埋点体系；指标必须带 owner 与三色阈值；风险必须带触发信号、责任人与复盘日期 | 2026-12-14 | 避免另起一套数据采集；让看板从"报表"变成"动作入口" | ①P0 出总览原型与 10 条风险台账；②P1 落语义层与快照表；③P2 打通风险自动触发 |
| **ADR-009** | 平台=控制面、DSH=数据面；平台只做作业定义/状态/门禁/资产治理/度量，所有 Agent 执行与工具调用交给 DSH；四类调用形态并存，P0 用进程内插件形态 | 2026-12-14 | 决定自研投入集中在 L2（作业层），避免重造运行时；代价是与 DSH 版本耦合 | ①P0 落 Host 插件 + 两段式门禁；②P1 评估 headless/ACP 解耦；③锁 `0.3.0-rc.1` 并维护升级回归清单 |
| **ADR-010** | 管理单元为「项目 + 需求树」：客户需求 → OR → IR → SR → AR 四层分解、不可跨层；需求树单一真相（先平台为主，P1 才做同步）；阶段门与作业门禁分离；追溯靠分支名与 commit trailer 自动挂接 | 2026-12-14 | 平台从"作业编排"升级为"项目与需求治理"；代价是需求 / 角色 / 阶段门的额外建模与录入 | ①P0 手工建 4 层 + AR→PR 追溯；②P1 落需求 CRUD、层级校验与 D1–D3；③P2 做 SIT 与变更影响面分析 |
| **ADR-011** | 权限做两层：preset 作用域 `restrict` 收紧工具面 + Host `guard` 按 preset 身份在**执行期**拦命令；`git push` / 改远端 / CLI 合并 / 读密钥对所有角色一律禁止 | 2026-12-14 | 守住 ADR-003 的物理落点——工具白名单拦不住 bash 里干什么 | ①P0 落 policy + guard + restrict；②P1 把 push 改为"平台中介工具"（审批通过后由平台代执行）；③P2 加审计日志与例外审批 |
| **ADR-012** | push 改由平台中介：Agent 只能调 `work_push_request` 发起请求，平台校验（门禁已过 / 分支合规 / 角色有写权限 / 配额）后经 DSH 审批服务请人确认，**`allowed-once` 才由平台持凭证代执行**；Agent 永不接触远端凭证 | 2026-12-14 | ADR-003 从"靠规则拦截"升级为"结构上不可达"：没有批准工具、没有凭证、没有直推路径 | ①P0 已实现 9 个工具与审批接线（dry-run 默认）；②P1 接真实凭证与 `ctx.subprocess`；③P2 推送审计进 `work_event` 并联动告警 |
| **ADR-013** | P0 持久化用 SQLite（`node:sqlite`，零依赖）：Run 主体在 `work_run`、状态流转在 `work_event`（append-only）、门禁决策取最新一条、推送审计独立表；外键缺失的 project / requirement / template 自动补占位 | 2026-12-14 | 解决"Host 重启数据全丢"；append-only 保证审计可回放；占位行让平台在需求服务就绪前也能跑通 | ①已落地并通过重启测试；②P1 由需求服务 / 模板服务接管占位写入；③P2 加事件快照与按 Run 导出 |
| **ADR-014** | GitHub 接入分两层：`forge.mjs` 纯逻辑（PR 标题/正文、trailer 解析、CI 收敛、PR 状态→事件建议）+ `forge-github.mjs` 传输层（可注入 transport，默认 `allowNetwork=false`）；PR 一律 draft、标题带需求号、正文含门禁与归因；`work_pr_sync` 只给建议不擅自改状态 | 2026-12-14 | 让"PR 生命周期"可测、可离线、可替换（GitLab 只需换传输层）；默认禁网避免误发 | ①P0 已实现建 PR 与同步；②P1 接 webhook（PR 事件驱动 Run 推进）；③P2 接 GitLab/Gitea 适配 |
| **ADR-015** | 运营指标只从真实记录派生（算不出来给 `null` 不编数）；「被拦」口径只认 **push 决策**，不把在途作业的 `run/merge=false` 算成失败；看板契约固定为 `kpi / stages / tree / detail / issues / risks`，前端与报表共用 | 2026-12-14 | 避免"看板数字好看但不可信"；契约固定使原型、报表、告警可并行开发 | ①已接入 SQLite 真实数据并生成 live 看板；②P1 补时间桶趋势与同比；③P2 把 issues/risks 接到台账表 |
| **ADR-016** | 需求树逻辑上移到 `src/requirements.mjs`（插件与模拟器共用），插件暴露 `work_req_*` 五个工具；**创建即校验**（相邻层、验收标准、全局唯一编号），**追溯靠事实**（SR→用例看 test.unit 作业、AR→PR 看 PR 记录），不靠人工勾选 | 2026-12-14 | 需求树从"文档里的模型"变成"可执行的约束"；避免两套实现漂移 | ①已落 5 个工具 + 追溯 KPI；②P1 接 D2/D3 阶段门；③P2 做变更影响面分析 |
| **ADR-017** | 阶段门 D1–D5 由 `work_stage_gate` 执行：逐条检查出 `pass/fail/warn/unknown` 四态，**unknown 不当作 pass**（缺陷库、SIT、SBOM、风险台账未接入时整门最多 conditional）；判定只读证据、不自行推进阶段 | 2026-12-14 | 避免"没证据也算过"；让"能不能进下一阶段"从会议结论变成可复算的判定 | ①已落 D1–D5 判定与看板联动；②P1 接缺陷库/SIT/SBOM 与风险台账；③P2 把门禁结论写入 `stage_gate` 表并做趋势 |
| **ADR-018** | PR 事件经 webhook 驱动 Run：签名校验（HMAC-SHA256）+ delivery id 去重 + 只有 `canTransition` 允许才推进；合并的 PR 作为"评审通过+门禁通过"的证据，但**产物不齐不推进**；CI 失败只记 advisory | 2026-12-14 | 把"PR 合并"自动落成"作业完成"，同时不允许外部事件污染状态机 | ①P0 已实现 ingest/log 与四条事件映射；②P1 起 HTTP 端点与真实 GitHub App；③P2 接 check_suite 与部署事件 |
| **ADR-019** | 风险台账三要素强制（owner / 可量化 trigger / review_due）：工具层校验 + `risk_item` 表 CHECK 双保险；红色风险（p×i≥16）缺措施只报警告不拦入库；复盘必须写说明；看板风险面板与阶段门 D5 共用同一份数据 | 2026-12-14 | 让 ADR-008"风险必须有 owner 与复核期"从规范变成约束；同时让 D5 的 `risk.discipline` 从 unknown 变成可判定 | ①已落 3 个工具 + 看板/阶段门联动；②P1 接指标越阈自动置"已触发"；③P2 加风险趋势与复盘质量评估 |
| **ADR-020** | 问题台账与门禁 findings 分离：findings 是"某次门禁在某 Run 上的结果"，台账是"要有人负责关掉的问题"；固定状态机、关闭必须带修复证据、blocker 无负责人由阶段门 D4 单独判定 | 2026-12-14 | 补上 D4 最后一块 unknown；避免"发现问题很多但没人关" | ①已落 3 个工具 + D4 联动 + 看板同源；②P1 把门禁 findings 自动升级成 blocker 问题；③P2 接缺陷趋势与重开率 |
| **ADR-021** | 门禁 findings 按阈值自动升级为台账问题：去重键 `rule｜file｜line`、未收敛即复用、已收敛则视为复发新建、升级源标记 `gate` 并挂回 Run | 2026-12-14 | 打通"门禁发现 → 有人负责 → 带证据关闭"的闭环，同时避免台账被 minor 淹没 | ①已落升级与去重；②P1 支持按项目/规则配置阈值与豁免；③P2 统计 finding→issue 转换率与复发率 |
| **ADR-022** | P0 不做数据库迁移：启动时先比对"已存在表的列"，缺列即抛错并提示删除重建（而非写入时才炸）；任何初始化失败都必须先关句柄，避免 Windows 锁文件 | 2026-12-14 | 结构漂移是必然发生的（已加过 project_id / dedupe_key），与其让人对着 `no such column` 猜，不如启动就讲清楚代价 | ①已落 `checkExistingColumns` + `assertSchemaFresh` 与负向测试；②P1 引入版本化迁移（schema_version + 顺序脚本）；③P2 提供导出/导入以支持升级 |
| **ADR-023** | 插件必须**包自包含**：`src/` 为唯一真源，`scripts/pack-bundle.mjs` 把 17 个运行期依赖镜像到 `dsh-plugin/lib/` 与 `dsh-plugin/schema.sql`；镜像一致性、无跨包引用、隔离副本可加载由测试固定 | 2026-12-14 | 首次真机安装即失败于 `ERR_MODULE_NOT_FOUND`，证明"离线全绿"不等于"装得上"；镜像+测试是零构建成本下的最简解 | ①已落 pack + 5 项测试并真实装通；②P1 改为正式构建产物（打包时 inline）；③P2 发布到私有 registry |
| **ADR-024** | **修正形态**：作业平台是**独立 Web 服务**（自有进程 / 端口 / 会话 / RBAC），不是 DSH 插件。DSH 与各类研发工具都降为**执行与集成适配器**（HTTP 调用或 SDK），控制面数据与业务规则留在服务侧。原 Host 插件与角色桌面保留为"可选增强"，不再是接入前提 | 2026-12-14 | 多角色 Web 接入是企业内部平台的硬需求，插件形态绑死单机 DSH 会话、无法多用户；独立服务可独立部署、独立鉴权、独立审计 | ①P0 落 HTTP 服务 + 登录/RBAC + 复用内核；②P1 接 DSH HTTP API 与 GitHub/CI 适配器；③P2 做多租户与 SSO |
| **ADR-025** | **L1 泛化为执行器适配层**：契约固定为 `health / capabilities / startTask`，首批实现 DSH（HTTP）、opencode、Claude Code、Codex（CLI）；派发一律落 `run_dispatch` 审计；默认 `dry-run` 只生成命令，真实执行需 `RDP_EXECUTOR_ALLOW_EXEC=1`。同时把**需求讨论**（`requirement_comment`）与**需求阶段**（讨论→设计→开发→测试→完成，逐级推进）纳入服务端模型 | 2026-12-14 | 架构图里 L1 原本写死 DSH；实际团队会同时用多家 Agent 工具，绑死一家等于把平台做成某工具的壳。讨论与阶段进需求模型，是因为"需求不是一条记录，而是一段有过程的对话" | ①P0 已落执行器注册表 + 派发审计 + 讨论/阶段；②P1 接 DSH 会话 API 与各家 CLI 的非交互模式；③P2 做执行器配额、并发与成本归集 |
| **ADR-026** | **以 Multica 为执行与协作底座，平台专注工程交付流程层**：不 fork Multica 重造流程；两者通过 CLI/API 双向同步（需求→issue、门禁结论→评论、issue 状态/评论/运行→平台）。已建成的 L2（需求树/门禁/阶段门/台账/度量）保持为唯一真源；`server/lib/executors/` 的 CLI 直连降为备用通道 | 2026-12-14 | 调研确认 Multica 原生覆盖 31 种 Agent CLI、daemon 运行时、看板、实时进度、日志回放、IM/cron/webhook 与 PR 关联，重复造这部分不划算；而它明确不做需求分解、可执行验收标准、门禁与阶段门——正是我们的差异化。许可为 Multica License（Apache 2.0 + 附加条件）：**组织内部自托管免商业许可**，但不得改其 UI 品牌；若只用其后端/daemon/CLI，必须在文档声明 built on Multica | ①P0 已落 Multica 适配器（dry-run 默认）与调研方案；②P1 自托管部署 + 需求建单/状态回写；③P2 度量合并与 Skills 互通 |
| **ADR-027**（取代 023/024/025/026 的形态判断） | **平台回归"一个独立 Web 系统"，作业引擎自研**：Agent（角色 + 执行器 + 模型 + 提示词）→ 任务 → 本机进程执行 → 日志入库 → 状态机（draft→running→review→done/failed）；DSH 插件退役并归档；Multica 只借概念（issue/agent/task/run/comment）不作运行依赖 | 2026-12-14 | 用户明确要求一个系统内同时具备"类 Multica 作业"与"客户需求到版本交付的端到端流程"。两套系统叠放会带来两套账号、两套看板、双写一致性成本；且 Multica 的 daemon 协议与 Go 后端无法直接复用，其价值集中在 UI 与 CLI 适配（已被我们的执行器契约覆盖）。DSH 无独立 CLI（只有桌面端），插件形态与"独立 Web 系统"目标冲突 | ①S1 作业引擎（已落：Agent/任务/日志/状态机 + opencode 真跑）；②S2 SSE 实时日志 + 前端作业看板 + 需求↔任务；③S3 客户入口 + Release 交付；④S4 多机 daemon |

### 11.2 待拍板

| # | 议题 | 选项 | 我的推荐 | 影响面 | 拍板人 |
|---|---|---|---|---|---|
| 1 | 提交审核四个细节（粒度 / 介质 / 分级 / 超时） | 见 §7.6 | 每次 push + DSH 内 diff 卡片 + 分级强度 + IM 升级 | 决定评审负担 | 研发负责人 + 平台组 |
| 2 | 投入量级 | 小/中/大 | **P0 2.5 FTE × 6 周**（ADR-001 后 P1 可减 1 FTE × 4 周） | 决定节奏 | 研发负责人 + 财务 |
| 3 | 是否全留痕 | 是 / 抽检 | **是**（Session 日志即审计） | 合规与存储成本 | 合规 |
| 4 | 是否采购云厂商平台补 L3 | 采购 / 不采购 | **先不采购**，MCP 接现有工具链 | 成本与锁定 | 采购 + 平台组 |
| 5 | 试点 Go/No-Go 门槛 | 定性 / 定量 | **三条定量门槛**（§9） | 决定是否继续投 | 研发负责人 |
| 6 | P0 是否做需求澄清 / 方案设计两类创造性作业 | 做 / 不做 | **不做**（P2 再上，先用编码与评审跑出基线） | 决定 P0 是否失焦 | 研发负责人 |

---

## 附录 A：参考资料

**华为**

1. 华为云：CodeArts 入选 2025 Gartner《DevOps 平台魔力象限》远见者 — https://www.huaweicloud.com/intl/zh-cn/news/20251014171409926.html
2. 华为云：CodeArts 智能助手（CodeArts Doer）三档能力与角色 Agent — https://www.huaweicloud.com/lab/paas/codearts-ai-reward.html
3. InfoQ：华为 AI 软件工程实践（非创造性/创造性二元划分、软件工厂、五维能力） — https://www.infoq.cn/article/IPk1UBNeqdj88ZlEWFsk
4. 华为云：CraftArts IPDCenter 产品优势（角色工程流模板、角色作业桌面） — https://support.huaweicloud.com/productdesc-craftartsipdcenter/ipdcenter_01_0002.html
5. 华为：制造研发工具链（软件）解决方案彩页 — https://e.huawei.com/cn/documents/solutions/manufacturing/997f6e93229242699dddb37ff6585865

**阿里云**

6. 云效 AI 工作台快速入门（个人事项聚合、一键转交 AI） — https://help.aliyun.com/en/yunxiao/getting-started/ai-workbench-quickstart
7. 云效 MCP 工具使用说明（开源 MCP Server 能力范围） — https://www.alibabacloud.com/help/zh/yunxiao/developer-reference/cloud-effect-mcp-tool-instructions
8. 通义灵码：衡量 AI 辅助编程带来的收益（采纳率 / AI 代码生成占比口径） — https://www.alibabacloud.com/help/zh/lingma/how-to-measure-the-benefits-of-ai-assisted-programming

**腾讯**

9. 腾讯云 CNB 免费额度实测（AI Native Git 平台定位与能力拼图） — https://cloud.tencent.com.cn/developer/article/2731284
10. 腾讯云 CNB GPU 节点与 `.cnb.yml` 声明式调度 — https://cloud.tencent.com.cn/developer/article/2736024

**字节跳动**

11. 字节内部规模化使用 AI 编码（AI 代码贡献率 6 倍、TRAE 90%、指标失真论述） — https://www.shaqiu.cn/tracking/WX-VOLCENGINE-case-055 （二手报道）
12. 火山引擎总裁谈字节内部落地 AI Coding 生产流程 — https://www.163.com/dy/article/L045RVM405198CJN.html （二手报道）

**国际实践与研究**

13. IEEE Computer Society：Engineering the AI-Native Enterprise（多 Agent、多模型、Spec 驱动） — https://www.computer.org/publications/tech-news/trends/engineering-ai-enterprise
14. Spotify Portal：AiKA 知识助手与数据插件 — https://backstage.spotify.com/discover/blog/aika-data-plugins-coming-to-portal
15. CNCF：Infosys 基于 Backstage 的治理型自助 IDP 案例 — https://www.cncf.io/case-studies/infosys-ltd-8/
16. Springer：From AI Assistants to AI-Dev-Systems（三层模型，团队围绕 AI-Dev-System 重组） — https://link.springer.com/chapter/10.1007/978-3-032-39205-3_8
17. IEEE：Spec-Driven AI（多 Agent、人工门禁、可审计产物） — https://ieeexplore.ieee.org/document/11756433

**开源与预印本**

18. 蓝鲸作业平台（bk-job）作业模型：模板 / 执行方案 / 实例、高危命令检测 — https://github.com/StanfordLintw/bk-job （镜像仓库，上游链接未核验）
19. SDD-First Multi-Agent Orchestration Harness（零信任治理参考架构，预印本） — https://zenodo.org/records/21326422
20. OpenHands 类自主 Agent 环境能力说明 — https://github.com/joanmarcriera/Home-office-automations/blob/8a501d41e7d87112e401f233c701577a7d93418a/docs/tools/development_ops/openhands.md （第三方文档，二手）

**本地依据**

21. 本机 DSH 安装版本 `0.3.0-rc.1`（通过运行时代码检查读取）。
22. 本机插件包清单：`@deepseek-ai/dsh-agent-preset` 技能包内 `references/packages.md`（620 行，列出全部可装载插件包及其职责）。

---

## 附录 B：术语表

| 术语 | 含义 |
|---|---|
| 作业 Work | 最小可交付工作单元，含输入、责任角色、执行者、验收标准、留痕 |
| 作业模板 Template | 作业的版本化声明式定义，存于 Git |
| 作业实例 Run | 一次具体执行，绑定需求、仓库与 Session |
| 作业产物 Artifact | MR、报告、文档、变更说明等交付物 |
| 作业流 Flow | 多类作业按阶段门编排的执行序列 |
| 门禁 Gate | 自动或人工的通过条件，决定作业能否流转 |
| 承接率 | Agent 承接的作业实例占全部实例的比例 |
| 二元划分 | 非创造性作业（全自动）/ 创造性作业（人机协作） |
| 角色桌面 | 以个人/角色为中心的作业入口，聚合我的作业、待评审、待审批 |
| Session | DSH 的一次 Agent 执行上下文，是作业实例的执行载体 |
| AgentPreset | DSH 中声明的 Agent 能力组合，对应一种作业类型 |
| Skill | 作业指导书（规范、检查清单、方法），运行时按需加载 |

---

## 附录 C：未核实与二手信息清单

| 内容 | 出处 | 状态 | 用途限制 |
|---|---|---|---|
| 字节 AI 代码贡献率 6 倍、TRAE 90% 代码由 AI 编写、人均吞吐 1.6 倍 | 沙丘/财联社报道 | 二手，数字未核实 | 仅作趋势参考，不作为立项测算依据 |
| 「有经验开发者 AI 辅助下慢 19% 却自认快 20%」 | Zenodo 预印本引用 | 未核实原文 | 仅用于说明需要反指标，不引用具体数值 |
| 华为「研发效率提升 40%」等厂商口径 | 华为云新闻 | 厂商自述 | 不作横向对比依据 |
| OpenHands 部署与协议细节 | 第三方仓库文档 | 二手 | 仅作能力类比 |
| 蓝鲸 bk-job 上游仓库链接 | 镜像仓库 | 未核验 | 引用作业模型概念，不引用实现细节 |
| 单需求成本模型 | 本文推导 | 假设 | P0 需用实测数据替换 |

---

**下一步**：ADR-001/002/003 已定，P0 启动包已产出（§9.2）。开工顺序：①做 §9.1 第 0 步（CI 接通 + 分支保护 + 密钥扫描）；②把 `p0/AGENTS.md` 提 PR 入仓；③按 `p0/演示脚本.md` 跑第一轮。仍待拍板的是 §11.2 的 6 条，其中第 1 条（提交审核四个细节）会直接影响 P0 的评审负担，建议在第 0 步期间定下来。
