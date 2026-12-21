# Multica 调研与集成方案（2026-12-14）

> 结论先说：**Multica 值得作为"执行与协作底座"，但不建议 fork 重造我们的流程层**。
> 它覆盖我们架构图的 L1（Agent 内核/执行）与 L4 的大部分门户能力；
> 我们已建成的 L2（需求树 / 门禁 / 阶段门 / 台账 / 度量）它明确不覆盖，且这是我们的差异化。
> 因此推荐：**Multica 自托管 + 平台做工程交付流程层，通过 API/CLI 双向同步**（ADR-026）。

## 1. 它是什么（事实）

| 项 | 内容 |
|---|---|
| 定位 | 研发团队的 Agent 工作台：把团队已在用的 Coding Agent 接到**同一张共享任务看板**，Agent 作为一等队友（有 profile、能评论、报阻塞、改状态） |
| 形态 | Web（Next.js 16）+ 桌面（Electron）+ 移动（Expo）+ **本地守护进程（daemon）** |
| 后端 | Go（Chi + gorilla/websocket + sqlc）+ PostgreSQL 17 |
| 运行模型 | 后端通过 **WebSocket 下发运行**给守护进程；daemon 跑在你自己的机器上，拉起你已登录的 agent CLI |
| 支持工具 | **31 种** agent CLI，含 `dsh`（DeepSeek Harness）、`claude`（Claude Code）、`codex`、`opencode`、`cursor-agent`、`copilot`、`qwen`、`kimi`、`agy`、`codearts` 等 |
| 任务能力 | 入队 → 领取 → 执行 → 完成/失败；WebSocket 实时进度；评论与**插话（steer）**；执行日志可完整回放；失败自动重试；用量统计 |
| 协作 | 项目、工作流（按状态自动交接）、小队（squads）、Skills 复用、收件箱、@智能体 |
| 自动化 | cron 自动巡检 + webhook 触发 |
| 集成 | GitHub / GitLab / Gitea / Forgejo（PR 事件自动关联任务）；Slack / 飞书 / 钉钉 / 企微 / Telegram / 微信；**CLI 与 API 等价**（文档原话："界面上能点的，CLI 和 API 里都能调"）；Multica MCP |
| 部署 | 云端 / 桌面 / **自托管（Docker Compose 或 Helm，GHCR 镜像）** |

来源：[官网](https://multica.ai/zh)、[GitHub README](https://github.com/multica-ai/multica/blob/main/README.zh.md)、[CLI 文档](https://multica.ai/docs/zh/cli)、[官网关于页](https://multica.ai/zh/about)。

## 2. 它明确不做什么（这正是我们的位置）

README 自述："**规划是流程的核心：Multica 有项目、工作流和甘特图，但没有冲刺、周期或路线图**"。

第三方 `oh-my-multica`（在 Multica 上做交付流程的尝试）说得更直接：Multica 聚焦 Agent 执行与协作，
"**does not define a complete engineering delivery process**：需求如何进入设计、可执行的验收标准如何形成、
多个开发任务如何按依赖并行……"。

对照本项目已交付的能力：

| 能力 | Multica | 本平台 |
|---|---|---|
| Agent 池 / 运行时 / 守护进程 | ✅ 原生（31 种 CLI） | 适配器骨架（4 种，默认 dry-run） |
| 任务看板 / 评论 / 实时进度 / 日志回放 | ✅ 原生 | 作业 + 讨论（较简） |
| IM / 定时巡检 / webhook | ✅ 原生 | 无（webhook 内核有，未接网关） |
| PR/CI 关联 | ✅ 原生 | 内核有（forge/webhook），Web 未暴露 |
| **四层需求树（CR→OR→IR→SR→AR）** | ❌ | ✅ 已有 + 层级/验收强制 |
| **追溯矩阵（5 条边）** | ❌ | ✅ |
| **作业门禁 G0–G3（typecheck/lint/test/覆盖率/密钥/禁止路径）** | ❌ | ✅ fail-closed + findings 升级 |
| **阶段门 D1–D5（unknown≠pass）** | ❌ | ✅ |
| **风险台账 / 问题台账（三要素强制、关闭要证据）** | ❌ | ✅ |
| **红蓝军 PK 裁决** | ❌ | ✅（内核） |
| **度量口径（门禁拦截率、追溯覆盖、归因覆盖）** | 部分（用量/成功率） | ✅ 派生层 |

## 3. 许可与合规（关键，别踩）

Multica License = **Apache 2.0 全文 + 附加条件**（[LICENSE](https://github.com/multica-ai/multica/blob/main/LICENSE)）：

| 条件 | 对我们的影响 |
|---|---|
| (a) 未经商业许可不得把 Multica 作为**托管服务**提供给第三方，或**嵌入对外销售的产品** | 我们**组织内部自托管**（含多工作区）**不需要**商业许可 ✅ |
| (b) 未经书面豁免不得移除 Multica Logo / 产品名 / 版权信息（UI 定义涵盖 `apps/web`、`apps/desktop`、`apps/mobile`、`packages/views`、`packages/ui` 及其衍生） | 若保留它的 UI，就**不要改它的品牌**；我们自己的面板独立开发不冲突 ✅ |
| (c) 只用**后端 / daemon / CLI**、不带 Multica UI 时，必须保留版权与 NOTICE，并在用户文档声明 "built on Multica" + 仓库链接 | 若将来"只用它后端 + 我们自己的 UI"，必须加这句话 ⚠️ 已写入 ADR-026 |
| `server/ee/`、`packages/ee/` | 另有单独条款，视为商业模块，不碰 |

## 4. 三种方案对比

| 方案 | 做法 | 优点 | 代价 | 结论 |
|---|---|---|---|---|
| **A. 底座 + 流程层（推荐）** | 自托管 Multica 作为执行/协作底座；我们平台保留 L2，做双向同步 | 复用 31 种 CLI、daemon、看板、日志、IM；我们的 217+19 测试与内核全部保留；升级各自独立 | 需要一台 Docker 机器 + 至少一台装了 agent CLI 的运行时；同步要做幂等 | ✅ 推荐 |
| B. Fork Multica 内嵌流程 | 在 Go/Next 代码库加油需求树/门禁/阶段门 | 一个 UI、一个库、一个进程 | 用 Go 重写我们已测过的内核；跟上游**每日发版**走；改 UI 触碰品牌条款；许可风险最高 | ❌ 不建议 |
| C. 只用 Multica CLI/MCP | 不部署服务端，只借 CLI 触发 | 最轻，今天就能用 | 失去共享看板、多用户、审计、运行时管理——等于放弃协作层 | 仅作过渡 |

## 5. 推荐架构（方案 A）

```
┌──────────────────────────────────────────────┐
│ 本平台（工程交付流程层 · L2）                  │
│ 需求树 CR→OR→IR→SR→AR · 验收标准 · 追溯        │
│ 门禁 G0–G3 · 阶段门 D1–D5 · 风险/问题台账       │
│ 度量口径 · 人工审批 · 审计                     │
└───────────────┬──────────────────────────────┘
                │ ①需求→issue ②状态/评论/运行回写
                ▼
┌──────────────────────────────────────────────┐
│ Multica（执行与协作底座 · L1 + L4）            │
│ Agent 池(31 CLI) · daemon 运行时 · 任务看板     │
│ 运行日志 · 插话 · Skills · IM/cron/webhook     │
└──────────────────────────────────────────────┘
```

同步契约（P0 先做①，P1 做②）：

| 方向 | 内容 | 幂等键 |
|---|---|---|
| 平台 → Multica | SR/AR 建 issue（标题 `[AR-001] …`，正文含验收标准/阶段/执行要求） | 需求号 |
| 平台 → Multica | 门禁结论作为 issue 评论；阶段推进切 issue 状态 | runId + 门禁名 |
| Multica → 平台 | issue 状态、评论、运行日志回写 Run 与讨论 | issue id + 事件 id |
| 双向 | "合并/验收"仍由人决定（不自动关单） | — |

## 6. 落地步骤（可验证）

### 6.0 本地免验证码登录（已验证）

自托管默认 `APP_ENV=production`，固定验证码会被**忽略**。本地私有实例改两行即可（`multica-selfhost\.env`）：

```ini
APP_ENV=local                              # 仅 development / dev / local / test 才认可固定码
MULTICA_DEV_VERIFICATION_CODE=123456       # 任意邮箱 + 这个六位码即可登录
```

```bash
docker compose -f docker-compose.selfhost.yml up -d --force-recreate backend
```

判定逻辑在仓库 `server/internal/auth/env.go`（`IsDevEnv`）与 `server/internal/handler/auth.go`（`isDevVerificationCode`：生产环境直接返回 false）。
实测：`POST /auth/verify-code {"email":"任意","code":"123456"}` → 200 + `multica_auth` cookie ✓

> ⚠️ **上线前必须改回** `APP_ENV=production` 并删除 `MULTICA_DEV_VERIFICATION_CODE`，否则任何人可用固定码登录。
> 不想用固定码时的正规做法：从日志读一次性验证码
> `docker compose -f docker-compose.selfhost.yml logs backend --since 5m | grep "Verification code"`。

| 步骤 | 内容 | 验收 |
|---|---|---|
| 0 | 一台 Docker 机器跑 `multica setup self-host`；一台装好 agent CLI 的机器接运行时 | 工作区里出现运行时"在线" |
| 1 | 建 workspace + 一个 agent（用 `dsh` 或 `claude`）+ 一个项目 | 看板上能给 agent 派活并跑完 |
| 2 | 平台侧配 `RDP_MULTICA_BIN` / `RDP_MULTICA_ALLOW_EXEC=1` | `GET /api/integrations/multica` 显示 `reachable` |
| 3 | 平台把一个 SR 建单到 Multica（当前已实现的 dry-run 通道切成真实） | issue 出现在看板，标题带需求号 |
| 4 | 门禁结论回写评论 + 阶段推进切状态 | issue 时间线里有门禁结论 |
| 5 | issue 状态/评论/运行回写到平台 Run 与讨论 | 平台能看到执行日志链接与状态 |
| 6 | 度量合并（Multica 用量 + 平台门禁/追溯） | 看板出现"Agent 用量"与"门禁通过率"并列 |

## 7. 风险与对策

| 风险 | 对策 |
|---|---|
| 上游每日发版，自托管升级频繁 | 锁 tag 部署；升级走"先 staging 再生产"；保留上一版本镜像 |
| 双写不一致 | 全部走幂等键 + `external_link` 映射表；冲突以"平台需求号"为准 |
| 许可误用（对外提供服务 / 改品牌） | 内部自托管；不改 Multica UI 品牌；若只用后端则在文档声明 built on Multica |
| 两套 UI 割裂 | P2 阶段用 Multica 的 iframe/深链把"去执行"变成一次跳转；平台只暴露"流程视图" |
| 团队不愿学两套 | 平台看板"去 Multica 执行"一键深链；日常只看平台，需要看实时日志再进 Multica |

## 8. 与本项目现有代码的关系

| 现有资产 | 变化 |
|---|---|
| `platform/src/*`（内核：模板/状态机/门禁/需求树/阶段门/台账/指标） | **保留**，继续作为流程层唯一真源 |
| `server/lib/executors/*`（CLI 直连 DSH/opencode/Claude/Codex） | 降级为**备用通道**；主通道走 Multica（它已解决"31 种 CLI + daemon + 运行时管理"） |
| `server/lib/multica/client.mjs`（本轮新增） | 平台→Multica 的建单通道，默认 dry-run，CLI 语法来自官方文档 |
| `platform/dsh-plugin/`（DSH 插件） | 保留为可选增强，不影响新架构 |
