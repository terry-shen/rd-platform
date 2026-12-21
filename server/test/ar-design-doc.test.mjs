import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';
import { docMetaForLevel, buildDocPrompt } from '../lib/doc-type.mjs';

const PM = { username: 'pm', role: 'pm' };
const P = 'PRJ-AR-DESIGN';

function makeChain(domain) {
  const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '客户需求' });
  const ir = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '初始需求', acceptance: '可测' });
  const sr = domain.createRequirement({ projectId: P, level: 'SR', parentId: ir.id, title: '系统需求', acceptance: '可测' });
  const ar = domain.createRequirement({ projectId: P, level: 'AR', parentId: sr.id, title: '功能模块', acceptance: '用例通过' });
  return { rr, ir, sr, ar };
}

test('AR 文档元信息与提示词：先写可指导实现的设计文档', () => {
  const meta = docMetaForLevel('AR');
  assert.equal(meta.docType, 'ar-design');
  assert.equal(meta.label, 'AR 软件实现设计');
  const prompt = buildDocPrompt({
    level: 'AR',
    requirement: { id: `${P}~AR-001`, title: '功能模块' },
    discussion: '先设计再实现。',
    taskTitle: 'AR 软件实现设计',
  });
  assert.match(prompt, /AR 软件实现设计文档/);
  assert.match(prompt, /实现方案/);
  assert.match(prompt, /测试与自验证计划/);
  assert.match(prompt, /先写清能直接指导代码实现/);
  assert.doesNotMatch(prompt, /改动文件\n（列出改了哪些文件/);

  const domain = createDomain({});
  const pb = domain.outputPlanFor('AR', 'ar-design').playbook;
  assert.equal(pb.outputKind, 'design-doc');
  assert.match(pb.goal, /AR 软件实现设计文档/);
  assert.match(pb.criteria, /自验证/);
  assert.match(pb.forbid, /不要修改代码/);
  domain.close?.();
});

test('AR 设计文档作为工作区 Markdown 自动记录为需求文档', async () => {
  const domain = createDomain({});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-ar-design-'));
  try {
    domain.createProject({ id: P, name: 'AR 设计文档验证', manager: 'pm' });
    domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
    const { ar } = makeChain(domain);
    const task = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 软件实现设计',
      executorId: 'opencode', createdBy: 'pm', workdir: root, actor: PM,
    });
    fs.writeFileSync(path.join(root, 'AR-001_设计文档.md'), `# AR-001 设计文档

## 需求背景与目标
按 SR 验收标准实现功能模块。

## 实现方案
按文档分步实现。

## 影响范围与改动文件
src/module.mjs

## 实施步骤
1. 建模块
2. 补测试

## 测试与自验证计划
运行 node --test，覆盖正常与边界。

## 风险与待确认
无。
`, 'utf8');

    const generated = await domain.generateRequirementDoc(ar.id, { taskId: task.id, by: 'pm' });
    assert.equal(generated.ok, true);
    assert.equal(generated.source, 'workspace');
    assert.equal(generated.docs.length, 1);
    const docs = domain.listRequirementDocs(ar.id);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].docType, 'ar-design');
    assert.equal(docs[0].sourceKind, 'workspace-file');
    assert.equal(docs[0].title, 'AR-001 设计文档');
    assert.match(docs[0].content, /测试与自验证计划/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    domain.close?.();
  }
});

test('AR 没有设计文档时不能直接审核通过', async () => {
  const domain = createDomain({});
  try {
    domain.createProject({ id: P, name: 'AR 审核门槛', manager: 'pm' });
    domain.addProjectMember(P, { userName: 'pm', role: 'pm' });
    const { ar } = makeChain(domain);
    const task = domain.createTask({
      projectId: P, requirementId: ar.id, title: 'AR 实现',
      executorId: 'opencode', createdBy: 'pm', actor: PM,
    });
    domain.store.putTask({
      ...domain.store.getTask(task.id), state: 'review', reviewState: 'pending', reviewer: 'pm',
    });
    await assert.rejects(
      () => domain.reviewTask(task.id, { decision: 'approve', user: PM }),
      /AR 软件实现设计文档还不存在/,
    );
  } finally {
    domain.close?.();
  }
});
