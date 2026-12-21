import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';
import { parseStructuredOutputsFromDocs } from '../lib/task-output.mjs';

const PM = { username: 'pm', role: 'pm' };
const P = 'PRJ-SR-TABLE';

const srDoc = (shortName) => `# 系统需求分析说明书：${shortName}

## 8. 系统需求（SR）清单

### 8.1 SR 清单

| SR 编号 | 来源 IR 编号 | SR 描述（≤30 字，5W2H 凝练版） | 类型 | 验证方法 |
|---|---|---|---|---|
| SR-001 | IR-001 | 按分类查看笔记数量与占比 | 功能 | 测试 |
| SR-002 | IR-001 | 飞行模式下可查看统计 | 约束 | 测试 |

### 8.2 SR 详细说明（完整 5W2H）

| SR 编号 | What | Why | Who | When | Where | How | How much |
|---|---|---|---|---|---|---|---|
| SR-001 | 按分类查看数量与占比 | 让分类分布可见 | 个人消费者 | 回顾时 | 设备本地 | 本地聚合 | 数量与占比与笔记数据一致（可复算） |
| SR-002 | 飞行模式查看统计 | 离线可用 | 个人消费者 | 飞行模式时 | 设备本地 | 本地聚合，不请求网络 | 飞行模式下查看成功（无网络请求） |
`;

test('SR 表格清单 + 5W2H 明细能直接解析成待审核 SR', () => {
  const result = parseStructuredOutputsFromDocs(
    [{ title: '系统需求分析说明书', content: srDoc('履历式统计解读') }],
    { allowedLevels: ['SR'] },
  );
  assert.equal(result.errors.length, 0);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].level, 'SR');
  assert.equal(result.items[0].title, '按分类查看笔记数量与占比');
  assert.match(result.items[0].description, /What：按分类查看数量与占比/);
  assert.match(result.items[0].description, /How：本地聚合/);
  assert.equal(result.items[0].acceptance, '数量与占比与笔记数据一致（可复算）');
  assert.match(result.items[1].acceptance, /无网络请求/);
});

test('共用工作目录的批量 IR 不会互相采集对方的说明书，并能直接抽取 SR', async () => {
  const domain = createDomain({});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-sr-table-'));
  try {
    domain.createProject({ id: P, name: 'SR 表格抽取', manager: 'pm' });
    domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
    const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '客户需求' });
    const a = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '个人消费者按分类与时间以图表履历式统计解读' });
    const b = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '荣耀适配与模型团队完成真机适配及试用交付' });
    const taskA = domain.createTask({ projectId: P, requirementId: a.id, title: 'IR 履历式统计解读', executorId: 'opencode', workdir: root, createdBy: 'pm', actor: PM });
    const taskB = domain.createTask({ projectId: P, requirementId: b.id, title: 'IR 真机适配', executorId: 'opencode', workdir: root, createdBy: 'pm', actor: PM });
    fs.writeFileSync(path.join(root, '系统需求分析说明书-履历式统计解读.md'), srDoc('履历式统计解读'), 'utf8');
    fs.writeFileSync(path.join(root, '系统需求分析说明书-真机适配及试用交付.md'), srDoc('真机适配及试用交付'), 'utf8');
    domain.store.addMessage({ taskId: taskA.id, role: 'agent', author: '设计智能体', content: '已完成履历式统计解读的系统需求分析说明书' });

    const docA = await domain.generateRequirementDoc(a.id, { taskId: taskA.id, by: 'pm' });
    assert.equal(docA.source, 'workspace');
    assert.equal(docA.docs.length, 1);
    assert.equal(docA.docs[0].title, '系统需求分析说明书：履历式统计解读');

    const docB = await domain.generateRequirementDoc(b.id, { taskId: taskB.id, by: 'pm' });
    assert.equal(docB.docs.length, 1);
    assert.equal(docB.docs[0].title, '系统需求分析说明书：真机适配及试用交付');

    const extracted = await domain.extractTaskOutputs(taskA.id);
    assert.equal(extracted.source, 'markdown');
    assert.equal(extracted.agent, null);
    assert.equal(extracted.items.length, 2);
    assert.equal(extracted.items[0].level, 'SR');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    domain.close?.();
  }
});
