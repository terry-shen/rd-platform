## 变更说明

- **需求**：AR-___ / SR-___（必填，对应 openspec change：___）
- **改了什么**：
- **为什么**：
- **影响面**（接口 / 数据模型 / 权限 / 学生数据）：
- **如何回滚**：
- **如何验证**（命令 + 预期）：

## 门禁自检

- [ ] `cd backend && npm run build` 通过（strict tsc）
- [ ] `cd backend && npx jest --ci --silent` 通过
- [ ] `cd frontend && npm run lint` 0 error
- [ ] `cd frontend && npm run build` 通过
- [ ] 未提交 `*.traineddata` / `dist/` / `*.test.js` / 一次性脚本
- [ ] 无密钥、无学生个人信息进入代码或日志

## 知识与红蓝军（AI 产出的变更必填）

- **knowledge**: `[KB-...]`（本变更依据的知识条目；`cite: true` 的作业缺失会被打回）
- **PK 结论**：有效 claim __ 条，已修复 __ 条，未闭合 __ 条（原因：____）
- **提交审核人**：@____（不得与合并 approve 人为同一人）
