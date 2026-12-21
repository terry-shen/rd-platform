# AGENTS.md —— 高中学习系统（senior_middle_school_study）

> 本文件是**作业平台给 Agent 的仓库级作业指导书**，也是人看的第一份规范。
> 放置在仓库根目录；`work-templates/impl.feature.yaml` 通过 `skills: sms-repo-conventions` 加载本文件。
> 修改本文件属于「作业资产变更」，走 PR + Owner review。

## 0. 一句话

Node/TypeScript 单体仓库：`backend`（Express 5 + Prisma 5 + PostgreSQL）、`frontend`（Vite + TypeScript）。
需求规格在 `openspec/`，**先有 change 再写代码**。

## 1. 仓库地图

| 路径 | 内容 | 改动注意 |
|---|---|---|
| `backend/src/routes/` | Express 路由（auth/classes/students/homework/learning/netdisk…） | 路由只做参数校验与编排，业务逻辑放 `services/` |
| `backend/src/services/` | 业务服务（homework/learning/netdisk-index/analytics/auth…） | 大文件（`netdisk-index-service.ts` 约 58KB、`learning-service.ts` 约 38KB），改动前先读结构 |
| `backend/src/adapters/` | LLM 适配器（openai / ollama / qwen / zhipu） | 新增供应商必须实现 `base.ts` 契约 |
| `backend/prisma/schema.prisma` | 数据模型 | **改 schema 必须同时给出迁移与回滚说明** |
| `backend/tests/` | Jest 测试（`services/*.test.ts` 为主） | 新增 service 必须带单测 |
| `frontend/src/` | 前端源码（oxlint + prettier） | 提交前必须 `npm run lint` |
| `frontend/.oxlintrc.json` | lint 规则 | 不允许为了让 lint 通过而放宽规则 |
| `openspec/specs/` | 已生效的规格（11 个能力域） | 规格是验收依据，不是文档装饰 |
| `openspec/changes/` | 进行中的变更（proposal / design / specs / tasks） | 作业必须绑定一个 change 目录 |
| `docs/` | 架构、API、部署、故障排查文档 | 行为变化要同步文档 |
| `scripts/` | 安装、部署、数据库初始化脚本 | 一次性脚本放 `scripts/tmp/<run-id>/` |
| `deploy/` | nginx、docker、**待接通的 CI 工作流** | CI 需在 `.github/workflows/` 生效，见 §7 |

## 2. 环境与命令（不得自行发挥）

**后端**（Node 20，与 `Dockerfile.api` 保持一致）

```bash
cd backend
npm ci
npx prisma generate
npm run build          # tsc，strict
npx jest --ci --silent # NODE_ENV=test
```

**前端**（Node 22，Vite 8 要求 >= 20.19 或 >= 22.12）

```bash
cd frontend
npm ci
npm run lint           # oxlint，0 error 才算过
npm run build          # tsc -b && vite build
```

**数据库**：本地用 `docker-compose.yml`；`database/init.sql` 仅用于初始化结构。

> 版本纪律：后端 Node 20、前端 Node 22。不要用本机默认版本跑 CI 等价的检查。

## 3. 隐私与数据（教育产品，红线）

- **学生个人信息、成绩、作业照片属于个人信息**：不得写入日志、不得放进提交、不得用于本地调试夹具。
- 测试数据一律用合成数据；需要真实样本时必须脱敏并说明来源。
- 试卷/题目图片、OCR 结果（`*-result.json`、`exam-text.txt` 等）**不得提交**；确需样本，放 `docs/samples/` 并 ≤ 100KB。
- 任何密钥、token、数据库口令只能走 `.env`（已被忽略），**永不提交、永不写进代码、永不写进 PR 描述**。

## 4. 目录与文件纪律

**禁止提交**：

- 构建产物：`backend/dist/`、`frontend/dist/`、`*.test.js`、`*.test.js.map`、`*.test.d.ts`
- 模型与二进制：`**/*.traineddata`（现有 `eng.traineddata` 5.2MB、`chi_sim.traineddata` 2.4MB 属历史遗留，不再新增）
- 演示材料与大图：`*.pptx`、根目录 `*.png`（>200KB）
- 一次性结果：`import-result.json`、`split-result.json`、`mineru-*-test.json`、`mcq-test-output.json`
- 根目录一次性脚本：`check-*.py`、`check-*.cjs`、`test-*.cjs`

**新增文件的正确位置**：

| 类型 | 位置 |
|---|---|
| 一次性调试脚本 | `scripts/tmp/<run-id>/`（作业结束前删除） |
| 可复用工具脚本 | `scripts/` |
| 规格与变更 | `openspec/` |
| 说明文档 | `docs/` |
| 测试夹具 | 就近 `__fixtures__/` 或 `tests/helpers/` |

## 5. 规格流程（OpenSpec）

1. 先有 `openspec/changes/<date>-<slug>/`：`proposal.md`（为什么做）、`design.md`（怎么做）、`specs/<capability>/spec.md`（可验收行为）、`tasks.md`（拆解）。
2. 作业实例必须绑定 `change_id`；`specs/` 里没有对应能力的改动视为越界，停下来问人。
3. 行为变化 → 同步 `openspec/specs/` 与 `docs/`；**规格与代码不一致时，以规格为准，先改规格再改代码**。

## 6. 提交与分支纪律

- **分支**：`feat|fix|chore/<run-id>-<slug>`，从 `main` 切出；**禁止直接推 `main`**，禁止 force push 受保护分支。
- **提交信息**：Conventional Commits（`feat:` / `fix:` / `refactor:` / `test:` / `docs:` / `chore:`），一个 commit 一个意图。
- **必须带 trailer**（度量与审计口径的来源）：

```
X-DSH-Run-Id: <run id>
X-DSH-Template: impl.feature@1
X-DSH-Model: deepseek-chat
```

- **push 前必须人工提交审核**（ADR-003）：把 diff 与摘要交给提交审核人确认，未获批不得 push。沙箱内本地 commit 不受此限。

## 7. 门禁（与作业模板一一对应）

| 门禁 | 命令/条件 | 阻断 |
|---|---|---|
| typecheck | `cd backend && npm run build` | push |
| unit test | `cd backend && npx jest --ci --silent` | push + merge |
| lint | `cd frontend && npm run lint` | push |
| build | `cd frontend && npm run build` | push + merge |
| 密钥扫描 | 无 `.env`/证书/口令 | push |
| 禁止路径 | §4 清单 | push |
| 覆盖率 | 变化 ≥ -0.5% | 告警 |
| 人工评审 | ≥1 人 approve，且不得是提交审核人 | merge |

> **当前状态警告**：CI 工作流目前位于 `deploy/github-workflows/ci.yml`，`main` 分支尚未接通 CI 与分支保护。接通前，上述门禁只能在本地执行，属"弱门禁"。接通是 P0 第 0 步。

## 8. 什么时候必须停下来问人

1. 需要改 `prisma/schema.prisma` 或写数据迁移。
2. 需要新增依赖（尤其含原生编译的包）。
3. 改动跨 3 个以上能力域，或单次 diff 超过 400 行。
4. 需要动 `auth`、权限中间件、学生数据查询。
5. 规格没写清楚，或实现与规格冲突。
6. 本地门禁连续 2 次失败原因不同（说明理解错了）。
7. 预算（Token/时长）剩余不足 20%。

## 9. 知识、Skill 与红蓝军

### 9.1 知识使用

- 作业开场先检索知识（模板 `knowledge.required` 声明的类型），并在工作笔记里记下命中的条目 id。
- 产物必须带 `knowledge: [KB-...]` 引用段（`knowledge.cite: true`），否则评审直接打回。
- 两条知识结论冲突时**停下来问人**，不得自行挑一条执行。
- `access: restricted` 的条目不得粘贴到任何外部渠道或云端上下文。

### 9.2 Skill 使用

- 只能使用模板 `agent.skills` 里声明的 Skill，且**版本固定**；禁止临时加载未认证 Skill。
- Skill 与实现习惯冲突时以 Skill 为准，并在变更说明里记录例外理由。
- 发现 Skill 有错（步骤失效、命令过时）→ 提 issue 给 Owner，**不在作业里私改 Skill**。

### 9.3 红蓝军

- 提交给红军前，先剥离蓝军的自评结论（红军不得被自评锚定）。
- 收到红军 claim：逐条处理——要么修复，要么写带证据的书面反驳；**禁止无理由绕过**。
- 不得修改红军 claim 或自行降低 severity，只有裁判能裁决。
- 涉及权限、学生个人信息、数据迁移的 `blocker`，即使本作业 PK 配置为 `advisory` 也必须修复。

## 10. 产出要求

每次作业交付必须包含：

1. 变更请求（MR），标题含 `[<change_id>]`。
2. 变更说明：改了什么 / 为什么 / 影响面 / 如何回滚 / 如何验证。
3. 测试证据：新增或更新的用例清单 + 本地执行结果。
4. **知识引用段**：`knowledge: [KB-...]`（列出本作业依据的知识条目）。
5. **PK 结论摘要**（若开启）：有效 claim 数、已修复数、未闭合项与理由。
6. 未做与遗留：明确列出本次没解决的问题。
