# 本地模拟器（不碰真实仓库）

两个脚本，覆盖两个层次：

| 脚本 | 覆盖 | 用时 |
|---|---|---|
| `run-day0.mjs` | **第 0 步**：分支保护、单作业、密钥拦截、G1 提交审核 | ~6s |
| `run-full-flow.mjs` | **全流程**：4 类作业串联、红蓝军、需求树四层联动、追溯矩阵、SIT | ~3s |

```bash
node sim/run-day0.mjs        # → sim/out/
node sim/run-full-flow.mjs   # → sim/out-full/
```

## run-day0：证明"门禁是硬的"

真 git + 真 `pre-receive` 钩子 + 真状态机：

1. 直推 `main` 被拒；2 父提交的 merge 放行；
2. Agent 第一轮故意留 `AKIA...` 假密钥 → `secret_scan` + `custom` 双失败 → Run 转 `Blocked`；
3. G1 提交审核：拒绝 → 修复 → 批准（共 2 次人工闸）；
4. 合并 approve 与提交审核是不同人；
5. commit trailer 带 `Run / 模板 / 模型 / AR`。

## run-full-flow：证明"多作业与需求树能联动"

| 作业 | 模板 | 需求 | 看点 |
|---|---|---|---|
| design | `design.design@1` | SR-002 | hybrid + PK + 架构双签（2 人） |
| impl | `impl.feature@2` | AR-001 | PK blocker 被修复；误提交编译产物被 `forbidden_paths` 拦住 |
| test | `test.unit@1` | SR-002 | PK 找漏测；覆盖率增量是**硬门禁** |
| review | `review.mr@1` | AR-001 | 只读、无提交，产出结构化 findings |

同时演示：

- **需求树自检**：孤儿 AR-999、悬挂 OR-002、验收标准不可测 OR-002 全部被识别；
- **PK 三条裁决规则**：无证据降级（D1-02）、重复去重（B1-03）、未闭合 major → `conditional`（V1-02）；
- **追溯矩阵**：OR→IR 50%、IR→SR 100%、SR→AR 100%、SR→用例 50%、AR→PR 100%；
- **SIT 暴露未实现需求**：SR-003 用例失败，说明"没做完的需求藏不住"。

## 目录

```
sim/
├─ run-day0.mjs            第 0 步模拟
├─ run-full-flow.mjs       全流程模拟
├─ lib/
│  ├─ requirements.mjs     需求树：校验 / 状态推进 / 追溯矩阵 / 完成度 / 缺口
│  ├─ pk.mjs               红蓝军裁决：证据强制 / 去重 / 收敛 / 成本闸
│  └─ mock-gates.mjs       按模板 gate.kind 求值（模拟版）
├─ fixtures/
│  ├─ project.json         单作业模拟数据
│  ├─ project-full.json    全流程数据（含孤儿/悬挂）
│  └─ pk-claims.json       三个段位的 PK 剧本
└─ out*/                   生成物（已 gitignore）
```

## 它验证不了什么

| 简化 | 真实情况 |
|---|---|
| `node --check / node --test` 代替 `tsc / jest / oxlint / vite build` | 真仓库要 `npm ci`（需要网络与时间） |
| 本地 `pre-receive` 钩子代替 GitHub 分支保护 | GitHub 侧还要开 secret scanning / push protection |
| 人审、PK、知识注入是脚本演员 | 真实需要 DSH 运行时与 LLM |
| Token、AI 贡献率是按预算折算的模拟值 | 真实来自 `tokenMeter` 与 diff 归因 |

**判断标准**：模拟证明的是"结构与规则成立"，不是"跑过真实项目"。第 0 步上真实仓库后，第一件事就是替换掉这些简化项。

## 下一步

真实仓库执行见 [`p0/第0步执行手册.md`](../../p0/第0步执行手册.md)；
模拟里每一步都能在手册里找到对应动作。
