# AI 研发作业平台（RDP）

企业内部自用的研发作业平台：把"需求 → 作业 → 门禁 → 推送/PR → 度量"这条链变成可执行、可审计的流程。

**形态**：独立 Web 服务（`server/`），自带进程、端口、会话与 RBAC。DSH 与研发工具都是适配器（ADR-024）。

**执行与协作底座**：自托管 Multica（31 种 Agent CLI + daemon 运行时 + 任务看板），通过 CLI/API 双向同步（ADR-026）。
调研与集成方案见 [`docs/multica-调研与集成方案.md`](docs/multica-调研与集成方案.md)。

## 快速开始

```bash
cd server
node scripts/seed.mjs     # 建账号 + 演示数据
node main.mjs             # http://127.0.0.1:8787
```

演示账号：`admin / pm / dev / reviewer / red / viewer`（口令 `rdp-demo-2026`）。
忘了口令：`cd server && node scripts/seed.mjs --reset-passwords --users-only`（会让所有会话失效）。

## 仓库结构

| 目录 | 内容 |
|---|---|
| `server/` | **平台主服务**：HTTP API、登录与 RBAC、前端页面、SQLite 持久化 |
| `server/lib/executors/` | **Agent 执行器适配层**：DSH（HTTP）/ opencode / Claude Code / Codex（CLI） |
| `server/lib/multica/` | Multica 对接（需求建单、状态/评论同步，默认 dry-run） |
| `platform/src/` | 业务内核（零依赖）：模板校验、Run 状态机、门禁、需求树、阶段门、风险/问题台账、指标 |
| `platform/dsh-plugin/` | 可选的 DSH 插件（在 DSH 会话里直接调用同一套内核 + 角色桌面） |
| `work-templates/` | 作业模板（YAML，schema v1） |
| `docs/` | 设计文档与 24 条 ADR |
| `p0/` | P0 试点材料：仓库作业指导、真机验证清单/记录、故障手册 |
| `prototypes/` | 运营看板原型（也可由 `platform/scripts/build-dashboard.mjs` 注入真实数据） |

## 两类运行形态

| 形态 | 入口 | 适用 |
|---|---|---|
| **独立 Web 服务**（主形态） | `server/main.mjs` | 多角色、Web 访问、企业内网部署 |
| DSH 插件（可选增强） | `platform/dsh-plugin/` | 在 DSH 会话里就近调用作业与门禁能力、输入框上方的角色桌面 |

两者共用 `platform/src/` 内核，规则只有一份。

## 测试

```bash
cd platform && node --test     # 217 个：内核 + 插件 + 打包镜像
cd server   && node --test     # 9 个：真起 HTTP 服务、真发请求、真查 SQLite
```

## 当前状态（诚实说明）

- 独立服务已能跑通：登录、RBAC、看板、需求树、作业、阶段门、风险、问题、审计、重启不丢。
- **DSH 仅做探活**：真正"发起 Agent 作业"的会话 API 未接通（P1）。
- **执行器**：opencode / Claude Code / Codex 走 CLI，默认 dry-run（只生成命令，不执行）；未安装时健康检查如实显示"不可用"。
- **需求讨论与阶段**：已可用（讨论、逐级推进、自动留痕）。
- **GitHub/CI 尚未在 Web 服务暴露端点**（内核已有 PR/CI/webhook 能力，P1 接线）。
- 认证是自建 session，未接 SSO；HTTPS、多租户未做。
