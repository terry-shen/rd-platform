# 控制面内核（P0 骨架）

零依赖 Node 实现，只做**控制面三件核心事**：模板校验、Run 状态机、门禁聚合。
不含 Agent 执行——那是 DSH 的事（ADR-009）。

## 目录

```
platform/
├─ src/
│  ├─ yaml-lite.mjs         YAML 子集解析（零依赖，只为读作业模板）
│  ├─ template-schema.mjs   模板校验：T01–T25 共 25 条规则
│  ├─ run-state.mjs         Run 状态机：8 状态 / 11 流转 / 守卫
│  ├─ gate.mjs              门禁聚合：push / run / merge 三个决策（fail-closed）
│  └─ cli.mjs               validate / states / demo
├─ test/                    212 个用例，node --test
├─ sim/                     本地模拟器（第 0 步 / 全流程）
├─ dsh-plugin/              DSH Host 插件 bundle（工具 + 5 个 preset）
├─ schema.sql               SQLite 全量建表（作业面 + 资产面 + 运营面）
├─ src/store.mjs            存储接口 + 内存实现
├─ src/store-sqlite.mjs     SQLite 实现（node:sqlite，零依赖）
└─ repo-files/              可直接复制进试点仓库的文件（第 0 步用）
```

**持久化**：`createStore({ dbPath })` 落 SQLite，不传则内存。口径是「Run 主体 + 事件 append-only + 门禁决策取最新 + 推送审计独立表」，重启不丢已由测试证明（关库重开再读）。

## DSH 插件（dsh-plugin/）

把控制面装进 DSH：**25 个工具 + 5 个作业 preset + 执行期守卫 + 平台中介 push + GitHub 接入 + 需求树 + 阶段门 + webhook 驱动 + 风险与问题台账**，Agent 执行仍由 DSH 负责。

| 工具 | 作用 |
|---|---|
| `work_template_validate` | 模板校验（T01–T25） |
| `work_run_create` / `work_run_advance` / `work_run_list` | Run 生命周期 |
| `work_gate_decide` | push / run / merge 三向决策 |
| `work_pk_run` | 红蓝军裁决 |
| `work_policy_explain` | 解释某 preset 的有效策略（排查"为什么被拦"） |
| `work_push_request` / `work_push_log` | **平台中介 push**：Agent 只能请求，审批通过后由平台持凭证代推 |
| `work_pr_open` / `work_pr_sync` | **GitHub 接入**：平台代建 draft PR、同步 CI 与 PR 状态 |
| `work_req_create` / `work_req_list` / `work_req_advance` / `work_req_link` / `work_req_trace` | **项目维度**：四层需求树（RR→IR→SR→AR）+ 追溯矩阵；旧 CR/OR 仅历史兼容 |
| `work_stage_gate` | **阶段门**：D1–D5 逐条检查，出 pass / conditional / block |
| `work_webhook_ingest` / `work_webhook_log` | **webhook 驱动**：签名校验 + 投递去重 + PR 事件自动推进 Run |
| `work_risk_register` / `work_risk_list` / `work_risk_review` | **风险台账**：强制 owner / trigger / review_due；三色阈值；复盘必须写说明 |
| `work_issue_register` / `work_issue_list` / `work_issue_transition` | **问题台账**：固定状态机；关闭必须带修复证据；blocker 无负责人由 D4 判定 |

**权限两层**：`restrict` 行收紧工具面（红军看不到写工具、评审看不到 shell）；Host `guard` 在执行期按 preset 身份拦命令（`git push`、改远端、CLI 合并、读 `.env`）。
工具名拦不住 shell 里干什么，**"不得自己 push"这条底线由命令级规则兜住**。

**角色桌面**（Client 半边）：注册到 `conversation.input.dock`，四张卡（我的作业 / 待我评审 / 待我审批 / 失败待处理），点开看列表；未接入 Host 数据时标注「模拟数据」。

| preset | 段位 | 工具面 |
|---|---|---|
| `sms-designer` | 设计 | fs / search / skill / subagent（**无 shell**） |
| `sms-implementer` | 开发 | + bash |
| `sms-red-engineer` | 对抗 | fs / search / bash / skill |
| `sms-test-designer` | 测试 | fs / search / bash / skill |
| `sms-reviewer` | 评审 | fs / search / skill（只读） |

安装（需要 Full access 权限）：

```text
plugin_manager install_bundle  target = <绝对路径>/platform/dsh-plugin
```

**已知限制**（骨架阶段，别当成品）：

1. Run 只在内存，Host 重启即丢（持久化是 P1）。
2. 工具对所有 Agent 可见，尚未按 preset 做 `ctx.tools.restrict`。
3. bundle 用相对路径引用 `../src`，因此只支持"目录安装"；打包分发需把核心代码拷进 bundle。
4. 未在真实 DSH 中加载验证——本环境无安装权限，仅离线跑通契约与逻辑（212 测试）。


## 运行

```bash
cd platform
node src/cli.mjs validate ../work-templates   # 校验四个作业模板
node src/cli.mjs states                       # 打印状态机
node src/cli.mjs demo                         # 跑一遍门禁决策
node --test                                   # 212 个用例
```

当前结果：**4 个模板 0 错误 0 警告；217/217 测试通过；离线安装自检 14/14；已在真实 DSH 中安装并跑通（见 [`p0/真机验证记录.md`](../p0/真机验证记录.md)）。**

打包纪律：插件运行期只引用**包内**文件。改了 `src/` 之后必须重跑镜像，否则测试会红：

```bash
node scripts/pack-bundle.mjs        # 把 17 个共享模块镜像到 dsh-plugin/lib/
node scripts/pack-bundle.mjs --check # 只检查是否过期
```

装不上、装上了不生效时看：[`p0/插件故障手册.md`](../p0/插件故障手册.md)（症状 → 原因 → 改法，含已被测试固定的坏情况）。

安装前自检与真机验证清单：

```bash
node scripts/selfcheck.mjs                           # 一键跑完：测试 + 模板 + 自检 + 模拟 + 看板
node scripts/verify-install.mjs                     # 14 项自检
node scripts/verify-install.mjs --write-checklist   # 生成 p0/真机验证清单.md
```

角色桌面的静态预览（直接渲染真实组件，非手绘）：

```bash
node scripts/render-preview.mjs   # → dsh-plugin/docs/preview.html
```

运营看板接线（跑一遍真实作业 → 派生指标 → 注入原型）：

```bash
node scripts/build-dashboard.mjs          # 现场造演示库 → sim/out-dash/dashboard.html
node scripts/build-dashboard.mjs <db>     # 读已有 SQLite
```

数据契约在 `src/metrics.mjs`：`kpi / stages / tree / detail / issues / risks`，原型与报表共用同一份 JSON。

## 与文档的对应关系

| 代码 | 文档 | 说明 |
|---|---|---|
| `template-schema.mjs` | [work-templates/README.md](../work-templates/README.md) §7 | T01–T25 规则编号与文档条款一一对应 |
| `run-state.mjs` | 决策方案 §2.5 状态机图 | 重试开新 Session、Run 不变 |
| `gate.mjs` | §7.6 四道闸 + 质量矩阵 §2 | pre_push 决定 push，post_push 决定 merge |
| `schema.sql` | §5.2 / §5.4 / 项目设计 §5 | 项目 / 需求树 / Run / 门禁 / PK / 知识 / 技能 / 运营 |

## 两条已固化的硬约束

1. **fail-closed**：阻断门禁缺结果 = 失败。没有"没跑就算过"。
2. **两段式门禁**：`scope=run` 管作业完成，`scope=merge` 管合入；`pre_push` 只放行 push，CI 复跑才可作为合并依据。

## 还没做的（按 P0 优先级）

| # | 事项 | 说明 |
|---|---|---|
| 1 | ~~DSH Host 插件封装~~ | 已完成骨架（`dsh-plugin/`，6 工具 + 5 preset）；待真实加载验证 |
| 2 | SQLite 落地 | `schema.sql` 建库；`storage-domain` 或 `better-sqlite3` 二选一 |
| 3 | GitHub 接入 | `forge-github` 建 PR、回写 CI 状态、读 PR 事件 |
| 4 | 角色桌面 | client-ui Slot 插件：我的作业 / 待评审 / 待审批 / 失败待处理 |
| 5 | 需求树 | 4 层 CRUD + 层级校验（RR→IR→SR→AR；旧 CR/OR 只读兼容） |
| 6 | 工具白名单 | 按 preset 用 `ctx.tools.restrict` 收紧（红军不得写文件、评审只能读） |

## 设计取舍（为什么先做这三块）

- **模板校验**先做：模板是所有作业的入口，模板错了后面全错；而且它不依赖网络、不依赖 DSH，可独立验证。
- **状态机**先做：它是"Run 不变、Session 可变"这条审计原则的载体，做成纯函数最易测。
- **门禁聚合**先做：它决定 push/merge，是平台"有治理价值"的核心证明；先跑通纯逻辑，再接真实工具。
