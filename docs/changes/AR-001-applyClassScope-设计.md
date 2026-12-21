# AR-001 设计方案：applyClassScope 中间件

| 项 | 值 |
|---|---|
| 需求 | `AR-001` 实现 applyClassScope 中间件（父：`SR-001` 列表越权校验生效） |
| 父链 | `CR-005` → `OR-002` → `IR-001` → `SR-001` → `AR-001` |
| 目标仓库 | `terry-shen/senior_middle_school_study` 的 `backend`（本地模拟仓库仅含 `backend/src/app.mjs`，文件名为建议落点） |
| 知识依据 | `kb-mxn9dk4d-kqxv`、`kb-mxn9dk4v-81oj`、`kb-mxn9dk4p-jgzp` |
| 状态 | 设计稿，待评审；本轮不改代码 |

## 0. 结论

1. **客户端传来的 `classId` 只是“筛选条件”，不是身份**。调用者是谁、属于哪些班，一律由服务端会话 + 成员关系表解析。
2. **越权在查询层拦截，不做查后过滤**。`applyClassScope` 解析出不可变的 `classScope`，仓储层必须用它生成 `WHERE class_id IN (...)`；拿不到 scope 的查询不允许执行。
3. **空班级语义：空作用域 = 无可见数据，不是“同班”**。`assertSameClass('','') === true` 的旧语义废弃，两个空值不得放行。

## 1. 知识库依据

| 知识条目 | 约束 | 落到本设计 |
|---|---|---|
| `kb-mxn9dk4d-kqxv` 接口鉴权规范 | 列表/详情先校验归属；越权 403；不泄漏；单测覆盖本班 N / 他班 403 / 无归属空列表 | §5、§6、§7 |
| `kb-mxn9dk4v-81oj` 班级/角色/越权 | 学生可属多个班；教师看本班、学生看自己、管理员全部；跨班读取 403 且审计留痕 | §4、§5、§6.4 |
| `kb-mxn9dk4p-jgzp` 代码事实 | API 层只做路由/权限/审计，业务规则集中在 `domain.mjs`；先改 domain 再补测试 | §8 落地顺序 |

## 2. 方案选择

| 方案 | 做法 | 取舍 | 结论 |
|---|---|---|---|
| A. 会话派生成员关系 + 查询层注入 | session → userId；`class_member` → allowedClassIds；仓储强制 scope | 需要成员表和路由接线；不可被前端绕过 | **选定** |
| B. 客户端传 classId，与 `user.classId` 单字段比较 | 沿用 `assertSameClass` | 不支持多班；没有“用户→班级”关系数据；空串相等会放行 | 否决 |
| C. 先查全量再应用层过滤 | handler 里 filter | 总数/分页泄漏、易漏接、性能差 | 否决 |

## 3. 相对现有实现的 5 处修改（v2）

现有 `backend/src/app.mjs` 只有 `getClassId` + `assertSameClass`，没有用户归属数据，PK `B1-01` 仍然成立。v2 修改：

1. **补数据源**：新增/复用班级成员关系（`class_member`），不再只比较两个字符串。
2. **空值语义反转**：`resolveClassScope` 对空成员关系返回 `empty`，列表直接返回 `[]`；禁止把 `'' === ''` 当同班。
3. **强制点前移**：scope 注入仓储查询，不做查后过滤；handler 不得直接读 `req.query.classId`。
4. **错误契约统一**：403 只返回 `code/message/requestId`，不透露班级是否存在；越权写审计。
5. **测试替换**：删除“空入参视为同班”的错误断言，改为本班 N / 他班 403 / 无归属空列表 + 边界用例。

## 4. 输入：classId 从哪来

### 4.1 三层来源，互不替代

| 层 | 来源 | 用途 | 是否可信 |
|---|---|---|---|
| 调用者身份 | 现有会话（cookie `sid` → `readSession` → `user.id/role`） | 确定 userId、角色 | 服务端可信 |
| 成员关系 | `class_member(user_id, class_id, member_role)`，按 `user_id` 查询 | 得到 allowedClassIds | 服务端可信 |
| 目标班级 | 列表/导出：query `classId`；详情：路径 `:id` 对应资源的 `class_id` | 只做筛选/定位 | 客户端可控，只作筛选 |

**禁止**从 query/body/header 读取 `role`、`userId`、`teacherId`、`scope`；即使传了也忽略。

### 4.2 各入口

| 入口 | 目标 classId 来源 | 说明 |
|---|---|---|
| 列表 `GET /api/homework?classId=c-1` | query `classId`，单值、可选 | 未传 = 不按班筛选，但仍受 allowed 集合约束 |
| 详情 `GET /api/homework/:id` | 服务端按 `id` 查资源的 `class_id` | 客户端传的 classId 忽略；不得用 query 决定归属 |
| 导出 `GET /api/homework/export?classId=c-1` | 同列表 | 复用同一 scope，禁止另写过滤 |

### 4.3 归一化与非法入参

- `classId` 必须是**单值字符串**；`getAll().length > 1` → 400。
- `trim()`；空串视为“未传”；长度 1–64；字符集 `[A-Za-z0-9_-]`；含控制字符/NUL → 400。
- 不做“猜测修复”；不把数组、对象、数字隐式转字符串。
- SQL 一律参数化，禁止拼接。

### 4.4 中间件输出契约

```js
ctx.classScope = Object.freeze({
  userId,
  role,                       // teacher | student | admin
  requestedClassId,           // string | null
  allowedClassIds,            // 仅来自 DB
  effectiveClassIds,          // requested ∩ allowed，或 allowed
  mode,                       // 'all' | 'class' | 'student' | 'empty'
  bypassAudited               // admin 全量时为 true
});
```

handler 只能消费 `ctx.classScope`；原始 `classId` 不再向下传。

## 5. 校验逻辑（顺序固定）

1. **认证**：无会话/会话过期 → 401 `AUTH_REQUIRED`（现有中间件先做）。
2. **解析**：按 §4.3 校验 `classId`；非法 → 400 `INVALID_CLASS_ID`。
3. **取成员关系**：`listClassMembers(user.id)`；DB 异常 → 500，**失败关闭**，不执行查询。
4. **角色判定**：
   - `admin`：allowed = 全部，记 `class_scope.admin_bypass` 审计；
   - `teacher`：allowed = 该用户 `member_role='teacher'` 的班；
   - `student`：allowed = 该用户 `member_role='student'` 的班，且查询追加 `student_id = user.id`；
   - 其他/未知角色：默认拒绝，403 `SCOPE_DENIED`，审计。
5. **无成员关系**：allowed 为空 → `mode='empty'`，列表/导出直接 `{items:[],total:0}`；**不返回 403**（对应 SR-001“无班级空列表”）。
6. **有成员关系但请求班不在 allowed** → 403 `CLASS_FORBIDDEN`，不查数据，不透露班级是否存在。
7. **注入 scope**：`effectiveClassIds` 交给仓储；为空时短路，不执行 SQL；非空时 `WHERE class_id IN (?,...)`，`count` 与列表同源。
8. **详情**：用 `WHERE id=? AND class_id IN (...)` 查；查不到统一 403（非 admin），admin 才允许 404；不先查再判断。

### 5.1 决策矩阵（必须逐行有测试）

| 调用者 | classId | 结果 |
|---|---|---|
| 教师，属于 c-1 | 未传 | 200，c-1 全部 |
| 教师，属于 c-1 | c-1 | 200，c-1 全部 |
| 教师，属于 c-1 | c-2 | 403 `CLASS_FORBIDDEN` |
| 教师，属于 c-1、c-2 | 未传 | 200，两班并集 |
| 学生，属于 c-1 | c-1 | 200，仅本人记录 |
| 无任何班 | 未传 | 200，`[]` |
| 无任何班 | c-1 | 200，`[]`（“无归属”优先于“越权”） |
| admin | 任意 | 200；审计 bypass |
| 未知角色 | 任意 | 403 `SCOPE_DENIED` |

> 语义说明：SR-001 的“无班级空列表”和“越权 403”在“无成员 + 显式 classId”处冲突。本设计取“无归属优先”，因为该用户没有任何可越的班，返回空集不泄漏信息。若安全要求改为 403，只需改一个分支并补用例，但需同步修改 SR-001 验收，不能代码迁就测试。

## 6. 越权时返回什么

### 6.1 状态与响应体

| 场景 | HTTP | error.code | 响应体 |
|---|---|---|---|
| 未登录 | 401 | `AUTH_REQUIRED` | `{error:{code,message,requestId}}` |
| 参数非法 | 400 | `INVALID_CLASS_ID` | 同上 |
| 跨班/详情越权 | 403 | `CLASS_FORBIDDEN` | 同上 |
| 未知角色 | 403 | `SCOPE_DENIED` | 同上 |
| 无归属 | 200 | — | `{items:[],total:0}` |

403 示例：

```json
{
  "error": {
    "code": "CLASS_FORBIDDEN",
    "message": "无权访问该班级",
    "requestId": "req-20261214-0001"
  }
}
```

### 6.2 不泄漏清单

- 不返回目标 `classId`、班级名、学生数、`total`、任何学生字段。
- 不区分“班级不存在”和“无权限”：教师请求不存在的 c-9 也返回 403。
- 不返回“资源不存在”之外的提示性文案；`message` 固定。
- 响应头 `Cache-Control: no-store`、`X-Request-Id`；不设置 `WWW-Authenticate`（那是 401）。
- 校验在查询前完成，避免通过耗时/行数侧信道判断班级是否存在。

### 6.3 审计

| 动作 | 触发 | 字段 |
|---|---|---|
| `class_scope.denied` | 跨班、未知角色 | actor、role、target=classId/资源 id、route、method、requestId、reason、ip |
| `class_scope.admin_bypass` | admin 全量访问 | actor、target=classId 或 `*`、route、requestId |
| `class_scope.audit_failed` | 审计写失败 | actor、requestId、error；拒绝结论不变，仅告警 |

审计只记标识，不记学生姓名/成绩/请求体。审计失败不得把 403 改成 200。

## 7. 三种测试场景怎么写

### 7.1 夹具

| 数据 | 内容 |
|---|---|
| 班级 | c-1 三条作业、c-2 两条、c-3 零条 |
| 成员 | teacherA→c-1；teacherB→c-2；teacherAB→c-1,c-2；studentA→c-1；teacherNone→无；admin→全部 |
| 会话 | 每个用户登录后取 cookie；测试用临时 DB，跑完销毁 |

### 7.2 T1 本班可见 N 条

```js
// GIVEN teacherA 属于 c-1，c-1 有 3 条
// WHEN  GET /api/homework?classId=c-1
// THEN  200；total=3；items.length=3；每条 classId==='c-1'；不含 c-2 的 id
// AND   GET ?classId=c-1&page=1&size=2 → 2 条、total 仍为 3（证明过滤在 SQL 层）
```

### 7.3 T2 他班 403

```js
// GIVEN teacherA 属于 c-1
// WHEN  GET /api/homework?classId=c-2
// THEN  403；error.code==='CLASS_FORBIDDEN'
// AND   Object.keys(error) 恰为 ['code','message','requestId']
// AND   响应文本不含 'c-2'、不含学生姓名/成绩、不含 total
// AND   audit_log 恰有一条 class_scope.denied，actor=teacherA，target='c-2'
// AND   （可选）查询 spy 调用次数为 0，证明未查数据
```

### 7.4 T3 无归属空列表

```js
// GIVEN teacherNone 没有任何班级
// WHEN  GET /api/homework（不带 classId）
// THEN  200；body 深等于 {items:[],total:0}；不是 403
// AND   GET /api/homework?classId=c-1 → 仍为 200 + 空列表（无归属优先）
// AND   不产生 class_scope.denied 审计（避免把正常空集当攻击）
```

### 7.5 边界与回归（覆盖率 ≥80% 的主力）

| 用例 | 断言 |
|---|---|
| 未登录 | 401 `AUTH_REQUIRED` |
| `?classId=c-1&classId=c-2` | 400 `INVALID_CLASS_ID` |
| `classId` 超 64 字符/含 `\0` | 400 |
| `?classId=` 空串 | 等同未传，200 |
| `?classId= c-1 ` | trim 后命中 c-1 |
| admin 访问 c-2 | 200；有 bypass 审计 |
| studentA 访问 c-1 | 200；仅本人记录 |
| teacherA 访问 c-9（不存在） | 403，不是 404 |
| 详情跨班 | 403；admin 访问不存在 id 才 404 |
| `assertSameClass('','')` | 必须为 `false`（回归旧缺陷） |

### 7.6 文件与命令

```text
backend/test/class-scope.unit.test.mjs     # resolveClassScope 纯函数
backend/test/class-scope.http.test.mjs     # 三场景 + 边界（真 HTTP）
backend/test/fixtures/class-scope.mjs      # 临时 DB + 用户/班级/作业
```

```bash
node --test --experimental-test-coverage
# 门禁：class-scope/domain 相关文件 lines/branches ≥ 80%，CI 全绿
```

## 8. 完整功能设计清单

| 编号 | 功能 | 关键行为 | 落点 | 验收 | SR | AR | 主责 | 优先级 |
|---|---|---|---|---|---|---|---|---|
| F-01 | 班级成员模型 | `class_member(user_id,class_id,member_role)`，唯一键 + user 索引；支持多班 | DB/仓储 | 多班查询正确；无重复 | SR-004 | AR-005 | 007 | P0 |
| F-02 | 身份与角色解析 | session→user；teacher/student/admin；未知角色拒绝；忽略客户端 role/scope | 会话中间件 | 伪造 role 无效 | SR-004 | AR-006 | 007 | P0 |
| F-03 | classId 解析 | 单值、trim、长度/字符、重复值 400、空串=未传 | 中间件 | 非法入参 400 | SR-001 | AR-001 | 007 | P0 |
| F-04 | 作用域解析 | requested ∩ allowed；未传=allowed；无成员=empty | domain | 决策矩阵全绿 | SR-001/004 | AR-001/006 | 007 | P0 |
| F-05 | 列表强制过滤 | `WHERE class_id IN (...)`；count 同源；空 scope 短路 | 仓储 | 分页/总数正确 | SR-001 | AR-001 | 007 | P0 |
| F-06 | 详情归属 | 按 id + scope 查；非 admin 统一 403 | 详情路由 | 不泄漏存在性/姓名 | SR-002 | AR-002 | 007 | P0 |
| F-07 | 导出隔离 | 复用 scope；CSV 仅本班；行数与列表一致 | 导出路由 | 无跨班行 | SR-003 | AR-003/004 | 007/017 | P0 |
| F-08 | 错误契约 | 401/400/403/200 空；code 固定；不回显 | 全局错误映射 | 快照测试 | SR-005 | AR-007 | 007 | P0 |
| F-09 | 审计与指标 | denied/admin_bypass；403 比率 | audit/metrics | 字段齐全；可告警 | SR-005 | AR-008/011 | 007 | P0/P1 |
| F-10 | 测试与门禁 | 三场景 + 边界；覆盖率 ≥80%；CI | test/CI | 全绿 | SR-006 | AR-009/010 | 017 | P0 |

## 9. SR / AR 分解与分配

### 9.1 既有（编号不变）

| 编号 | 标题 | 父 | 验收 | 主责 | 优先级 |
|---|---|---|---|---|---|
| SR-001 | 列表越权校验生效 | IR-001 | 本班 N / 他班 403 / 无班级空 | 007 | P0 |
| SR-002 | 详情越权校验生效 | IR-002 | 他班 403 且响应不含学生姓名 | 007 | P0 |
| AR-001 | 实现 applyClassScope 中间件 | SR-001 | 三场景 + 边界；覆盖率 ≥80%；CI 绿 | 007 | P0 |
| AR-002 | 详情接口接入归属校验 | SR-002 | 403 回归用例；无姓名泄漏 | 007 | P0 |

### 9.2 新增（补齐“完整设计”缺口）

| 编号 | 标题 | 父 | 验收 | 主责 | 优先级 |
|---|---|---|---|---|---|
| SR-003 | 导出按班级隔离 | IR-001 | 导出行集与列表一致；跨班 0 行 | 003 | P0 |
| SR-004 | 班级归属数据源与角色解析 | OR-002 | 多班、教师/学生/admin/未知角色判定正确 | 003 | P0 |
| SR-005 | 越权响应契约与审计 | OR-002 | 403 体固定；denied/bypass 审计可查 | 003 | P0 |
| SR-006 | 边界语义与回归测试 | OR-002 | 矩阵全绿；覆盖率 ≥80% | 017 | P0 |
| AR-003 | 导出接口接入 class scope | SR-003 | CSV 无跨班行；与列表同源 | 007 | P0 |
| AR-004 | 导出越权回归用例 | SR-003 | 他班 403；行数断言 | 017 | P0 |
| AR-005 | class_member 表与仓储 | SR-004 | 唯一键/索引；多班查询 | 007 | P0 |
| AR-006 | 角色到作用域解析纯函数 | SR-004 | 决策矩阵单测 | 007 | P0 |
| AR-007 | 统一 401/400/403 错误契约 | SR-005 | 快照测试；无泄漏字段 | 007 | P0 |
| AR-008 | 越权审计埋点 | SR-005 | denied/bypass 字段齐全 | 007 | P0 |
| AR-009 | 空班级/管理员/非法入参用例 | SR-006 | 边界表全覆盖 | 017 | P0 |
| AR-010 | 覆盖率门禁与 CI 接线 | SR-006 | ≥80%；CI 阻断 | 017 | P0 |
| AR-011 | 403 比率指标与告警 | SR-005 | 指标可见；阈值告警 | 007 | P1 |

### 9.3 依赖与关键路径

```text
AR-005 → AR-006 → AR-001 → AR-002
                     └──→ AR-003 → AR-004
AR-007 → AR-009
AR-008（可与 AR-001 并行）
AR-010 最后；AR-011 P1
```

**关键路径**：AR-005 → AR-006 → AR-001 → AR-002/AR-003 → AR-009 → AR-010。

### 9.4 角色缺口

项目成员只有 pm（001/pm）、designer（003）、developer（007）、tester（017），**没有 SE**。SR 的正式责任角色是 SE；建议 PM 补一名 SE，或书面授权 003 代管 SR-003/004/005，否则 D2“SR 可分配”门禁的责任人字段不成立。

## 10. 落地顺序与 DoD

1. 先改 `domain`：`listClassMembers`、`resolveClassScope`、`buildClassWhere`（纯函数，先写单测）。
2. 再建/接 `class_member` 与索引；用夹具验证多班。
3. 加 `applyClassScope` 适配器：解析 → 取成员 → 解析 scope → 设置 `ctx.classScope` → 错误映射/审计。
4. 接列表路由；再接详情、导出；handler 删除对原始 `classId` 的读取。
5. 补 HTTP 三场景 + 边界；跑覆盖率门禁。
6. PK 绑定 `blocking`（涉及 auth/学生数据）；人工双签后合入。

**AR-001 DoD**：`node --test` 全绿；`class-scope`/`domain` 覆盖率 ≥80%；三场景 + 401/400/admin/不存在班级/空串用例通过；403 响应无泄漏；审计有记录；`git grep` 无 handler 直接读 `req.query.classId`。

**回滚**：只回退路由接线与适配器，保留纯函数；回滚后跨班风险回归，必须在问题台账重新挂 blocker，不能只回滚代码。

## 11. 待确认（已给默认值）

| # | 问题 | 默认取值 | 影响 |
|---|---|---|---|
| 1 | 真实仓库是否已有 `student.class_id`/教师班级表？ | 优先复用现有关系表；没有才建 `class_member` | 决定 AR-005 是否新增表 |
| 2 | 无成员 + 显式 classId 返回 403 还是空列表？ | 空列表（SR-001 优先） | 改一个分支 + 一条用例 |
| 3 | admin 是否允许全量访问？ | 允许，但必须审计 bypass | 影响 F-02/F-09 |

> 本轮只出设计，未修改 `server/`、`platform/`、数据库或目标仓库代码。
