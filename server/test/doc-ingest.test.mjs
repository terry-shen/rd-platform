import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';

const P = 'PRJ-DOC-INGEST';

test('任务工作目录的 Markdown 直接收为多份需求文档，并作为抽取清单的依据', async () => {
  const domain = createDomain({});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-doc-ingest-'));
  try {
    domain.createProject({ id: P, name: '文档采集', manager: 'pm' });
    const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '客户一句话需求' });
    const task = domain.createTask({
      projectId: P, requirementId: rr.id, title: 'RR 客户需求分析',
      executorId: 'opencode', workdir: root, createdBy: 'pm',
    });
    fs.writeFileSync(path.join(root, '需求分析文档.md'), '# 客户需求分析\n\n## 客户诉求\n一句话需求。\n', 'utf8');
    fs.writeFileSync(path.join(root, 'RR-001_客户需求分析_IR.md'), `# RR-001 客户需求分析（RR → IR）

# 二、IR 清单（本轮产出）

### IR-01 语音速记转文字入库

- **责任人：** 产品（需求定义）
- **详细说明：** 来自客户需求分析文档：语音转文字入库并持久化，支持编辑查看。
- **可验证目标：**
  - 语音输入后生成文字笔记

### IR-02 端侧本地自动分类

- **责任人：** 模型团队
- **详细说明：** 来自客户需求分析文档：端侧小模型自动分类，不调用云端大模型。
- **可验证目标：**
  - 无网络请求也能完成分类
`, 'utf8');

    const generated = await domain.generateRequirementDoc(rr.id, { taskId: task.id, by: 'pm' });
    assert.equal(generated.ok, true);
    assert.equal(generated.source, 'workspace');
    assert.equal(generated.docs.length, 2);
    const all = domain.listRequirementDocs(rr.id);
    assert.equal(all.length, 2);
    assert.ok(all.every((d) => d.sourceKind === 'workspace-file' && d.filePath));
    assert.ok(all.some((d) => d.title === '客户需求分析'));
    assert.ok(all.some((d) => d.title.includes('RR-001 客户需求分析')));

    const extracted = await domain.extractTaskOutputs(task.id);
    assert.equal(extracted.ok, true);
    assert.equal(extracted.source, 'markdown');
    assert.equal(extracted.items.length, 2);
    assert.equal(extracted.items[0].level, 'IR');
    assert.equal(extracted.items[0].title, '语音速记转文字入库');
    assert.match(extracted.items[0].description, /语音转文字入库并持久化/);
    assert.match(extracted.items[0].acceptance, /语音输入后生成文字笔记/);
    assert.match(extracted.items[0].owner, /产品/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    domain.close?.();
  }
});
