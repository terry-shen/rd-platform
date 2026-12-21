# AI 红蓝军 PK 协议（设计 / 开发 / 测试三段）

> 一句话：红蓝军不是为了"让两个 Agent 吵架"，而是把蓝军**自信的错误**变成红军必须举证的**可证伪结论**，再由裁判裁决。
> 边界：红军只找问题、不改码；蓝军负责修改与反驳；裁判独立于人机混合。

## 1. 为什么需要

单个 Agent 的两个固有缺陷：

1. **自我一致性偏置**：自己写的方案自己能"验证通过"。
2. **无成本认错**：评审意见说"看起来没问题"时，没有任何机制能证伪。

红蓝军解决的是"谁来证伪"。前提是**证据强制**——没有证据的攻击不算攻击，只能算意见。

## 2. 三段位的红蓝职责

| 段位 | 蓝军（生产方） | 红军（对抗方） | 有效证据形态 | 裁判关注点 |
|---|---|---|---|---|
| 设计 `design.design` | 方案、架构、接口设计、ADR | 攻击非功能需求：性能/可用性/安全/可维护性/成本；质疑隐含假设、边界场景、回滚路径 | 引用的规范条款、反例场景推演、容量/复杂度测算、历史事故类比 | 假设是否被显式化；失败模式是否覆盖 |
| 开发 `impl.feature` | 实现 + 单测 | 构造反例：边界输入、异常路径、并发/竞态、绕过校验、数据一致性、日志泄漏 | **可执行的复现脚本**或**失败的单测** | 能否复现；修复是否治本 |
| 测试 `test.unit` | 用例设计 | 找漏测：等价类缺失、边界未覆盖、状态迁移未覆盖、断言过弱 | 变异体存活证据（变异测试）或漏测场景推演 | 覆盖是否实质提升 |

## 3. 单轮流程

```mermaid
sequenceDiagram
    participant B as 蓝军（生产方）
    participant R as 红军（对抗方）
    participant J as 裁判（agent + 人）
    participant G as 门禁
    B->>B: 产出（方案 / 实现 / 用例）+ 自评
    B->>R: 提交产出（**不含自评结论**）
    R->>R: 攻击，产出 claims（每条必须带证据）
    R->>J: 提交 claims
    J->>J: 逐条裁决：证据是否成立？严重度是否正确？
    J->>B: 有效 claims（blocker / critical / major）
    B->>B: 修复或书面反驳（引用证据）
    B->>J: 提交修复/反驳
    J->>J: 裁决反驳；判定是否收敛
    J->>G: 输出 PK 结论（pass / conditional / fail）
```

**关键设计**：红军看到的产出里**不含蓝军的自评**。否则红军会被自评锚定，PK 退化为互相背书。

## 4. Claim schema（结构化，禁止散文）

```json
{
  "id": "R1-003",
  "round": 1,
  "claimed_by": "red",
  "severity": "blocker",
  "claim": "路由入参未校验 classId 归属，教师可越权读取他人班级作业",
  "affected": { "file": "backend/src/routes/homework.ts", "line": 42 },
  "evidence": {
    "kind": "repro_script",
    "ref": ".dsh/pk/R1-003/repro.mjs",
    "observed": "返回 200 且包含 3 条非本班记录"
  },
  "fixable_by_blue": true,
  "status": "open"
}
```

`evidence.kind` 只接受四种：`repro_script` / `failing_test` / `spec_clause` / `measurement`。

**不接受**："我觉得不安全""可能有问题""建议再确认一下"。这类只能记为 `advisory`，不计入严重度。

## 5. 裁判判定与评分

单条 claim 得分：

```
score = severity_weight × evidence_strength × impact_scope
severity_weight: blocker 4 / critical 3 / major 2 / minor 1
evidence_strength: 可复现 1.0 / 规格条款 0.8 / 测量 0.6 / 无证据 0.2（降为 advisory）
impact_scope: 数据安全 1.5 / 正确性 1.2 / 可维护性 0.8 / 风格 0.3
```

**PK 结论**：`pass`（无 blocker/critical 未闭合）｜`conditional`（有未闭合 major，允许带条件通过并挂后续作业）｜`fail`（有未闭合 blocker/critical）。

裁判必须逐条给出 `accepted / rejected / downgraded` 与理由，**理由进知识库草稿**（见 `知识工程与Skill工程设计.md` §2.6）。

## 6. 收敛与预算

| 参数 | 默认 | 说明 |
|---|---|---|
| `max_rounds` | 3 | 超过即停，转人工 |
| `stop_when` | 连续 2 轮无新增有效 claim | 防止无限打 |
| `round_budget_tokens` | 300k（红）+ 蓝军按作业预算 | 单轮超限即停 |
| `pk_budget_ratio` | ≤ 2.5× 单作业基准成本 | 超过需审批续跑 |
| `human_review_sample` | 10% | 抽检裁判质量 |

## 7. 防共谋七条（缺一条 PK 就失效）

1. **不同 preset + 不同模型**：红军与蓝军不得是同一个 preset；建议不同供应商，至少不同温度/系统提示。
2. **红军不看蓝军自评**：自评先剥离。
3. **裁判独立**：裁判不参与生产；`blocking` 模式下裁判必须含人。
4. **证据强制**：无证据 claim 自动降级为 advisory，不计分。
5. **claim 去重**：同一 `affected.file+line+claim` 只计一次；红军重复输出同一论点不涨分（防刷分）。
6. **人抽检 10%**：抽检裁判的 `accepted/rejected` 是否正确，偏差 > 15% → 裁判提示词下线重训。
7. **全留痕**：claims、裁决、修复、反驳全部落库，可复盘。

## 8. 与门禁的关系

| 阶段 | `pk.binding` | 含义 |
|---|---|---|
| P0 | 关闭 | 只做一次演示，不阻断 |
| P1 | `advisory` | 结论只记录、不阻断；用于校准裁判准确率 |
| P2 | `blocking`（仅高价值作业） | 未闭合 blocker → 阻断合并 |

**哪些作业开 `blocking`**：涉及权限/鉴权、学生数据、金额或计费、数据迁移的作业；纯文档/样式作业不开。

## 9. 度量与校准

| 指标 | 定义 | 目标 |
|---|---|---|
| `pk_find_rate` | 每轮有效 claim 数（裁判 accepted） | 设计段 ≥1.5，开发段 ≥1.0 |
| `pk_valid_find_rate` | 有效 claim / 全部 claim | ≥ 50%（低于 30% 说明红军刷分） |
| `pk_fix_rate` | 有效 claim 被蓝军修复/反驳成功比例 | ≥ 85% |
| `pk_cost_ratio` | PK 成本 / 基准作业成本 | ≤ 2.5 |
| `defect_escape_rate` | 开 PK 组 vs 未开 PK 组的上线缺陷率 | 显著下降才值得开启 |
| `judge_agreement` | 裁判与人抽检结论一致率 | ≥ 85% |

**唯一能证明 PK 有效的指标是 `defect_escape_rate`**，其余都是过程指标，不能替代它。

## 10. 成本与启用策略

- PK 让单作业成本升到 2–3 倍，所以**按作业风险启用**，不无差别开启。
- 启用顺序：开发段（收益最高、证据最好判定）→ 测试段（变异测试支撑）→ 设计段（最难判定，放最后）。
- 设计段可以用"红军只攻击非功能需求 checklist + 历史事故类比"的轻量版本，成本低得多。

## 11. 失败模式与退出条件

| 失败模式 | 表现 | 处置 |
|---|---|---|
| 红军刷分 | 大量低价值 claim、重复论点 | 去重计分 + 有效发现率监控 + 降级为 advisory |
| 蓝军摆烂 | 只反驳不修复、把问题推给"后续迭代" | 反驳必须带证据，否则判 reject |
| 无限打 | 每轮都有新 major | `max_rounds` 硬停 + 人裁决 |
| 裁判幻觉 | 接受无证据 claim | 抽检 + 一致率监控 + 证据强制前置 |
| PK 掩盖真问题 | 结论 pass 但线上出故障 | 缺陷回溯进 PK 校准，形成新规则 |
