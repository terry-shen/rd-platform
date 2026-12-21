/**
 * 需求文档：层级 → 文档类型、生成提示词、容错解析、长度限制。
 *
 * 新模型一条需求按层级沉淀一份文档，可多版本迭代：
 *   RR → 需求分析    IR → 系统设计    SR → 功能设计
 *   AR 功能设计 → AR 软件实现设计文档（指导代码实现）
 *   AR 编码实现 → 代码变更说明（平台按代码差异生成）
 * 旧 CR/OR 文档类型保留只读兼容。
 */

export const DOC_TYPE_BY_LEVEL = {
  RR: { docType: 'requirement-analysis', label: '客户需求分析', keep: '客户一句话诉求、业务背景与问题、角色与场景、业务目标与价值、范围与边界、约束与假设、风险与待确认、成功判据' },
  IR: { docType: 'system-design', label: '系统设计', keep: '系统边界、模块划分、数据流、接口概览、技术选型' },
  SR: { docType: 'functional-design', label: '功能设计', keep: '功能模块、职责、输入输出、依赖、异常处理' },
  AR: { docType: 'ar-design', label: 'AR 软件实现设计', keep: '需求背景与目标、实现方案、影响范围与文件、接口/数据/流程、实施步骤、测试与自验证计划、风险与待确认' },
  // 旧模型只读兼容
  CR: { docType: 'requirement-analysis', label: '需求分析', keep: '问题、角色、场景、边界、成功判据' },
  OR: { docType: 'system-design', label: '系统设计', keep: '系统边界、模块划分、数据流、接口概览、技术选型' },
};

export const MAX_DOC_BYTES = 200 * 1024;
export const MIN_DOC_CHARS = 200;

/** AR 编码阶段由平台根据代码差异生成的说明文档 */
export const CODE_CHANGE_DOC = {
  docType: 'code-change',
  label: '代码变更',
  keep: '代码修改路径、本次变更摘要、与上一版本的差异点、测试用例代码变更、自验证结果、风险与待确认',
};

/** 层级 → 文档类型信息（未知层级返回 null） */
export function docMetaForLevel(level) {
  return DOC_TYPE_BY_LEVEL[level] ?? null;
}

/** 任务类型决定当前应产出哪类文档：AR 编码任务是代码变更说明，其余沿用层级文档 */
export function docMetaForTask(task, level) {
  if (level === 'AR' && task?.kind === 'ar-code') return CODE_CHANGE_DOC;
  return docMetaForLevel(level);
}

/** 按层级选择文档骨架：AR 设计文档用于指导后续代码实现 */
function skeletonFor(level) {
  if (level === 'AR') {
    return `## 需求背景与目标
（这条 AR 对应的 SR/AR 是什么，验收标准是什么）

## 实现方案
（技术路线、模块/组件划分、关键设计决策）

## 影响范围与改动文件
（要改哪些文件、模块、接口、数据结构；明确不做什么）

## 接口与数据流程
（输入输出、调用关系、数据结构或状态变化）

## 实施步骤
（按顺序列出编码步骤，供后续直接照着实现）

## 测试与自验证计划
（要补哪些测试、跑什么命令、边界/异常用例、怎么算完成）

## 风险与待确认
（兼容性、性能、依赖、未定事项）`;
  }
  if (level === 'RR') {
    return `## 客户诉求
（一句话客户需求的原文）

## 业务背景与问题
（客户提出的是什么诉求，背后真正要解决的是什么）

## 多维度分析
### 谁 / 什么场景（Who & Where）
### 要解决什么（What & Why）
### 使用方式（How）
### 业务目标与价值
### 范围与边界
### 约束与假设
### 风险与待确认

## 成功判据
（怎么算解决了，可度量；供后续验证）`;
  }
  if (level === 'CR') {
    return `## 背景与问题
（客户提出的是什么诉求，背后真正要解决的是什么）

## 角色与场景
（谁在什么场景下用它）

## 范围与边界
（做什么、明确不做什么）

## 成功判据
（怎么算解决了，可度量）`;
  }
  return `## 背景
（这一层的输入是什么）

## 结论
（本层的设计结论，按要点列）

## 细节
（关键流程 / 接口 / 数据结构）

## 待确认
（还没定的事，标清楚）`;
}

/**
 * 生成文档的提示词。
 * 关键：把上一版全文给进去，要求"不丢已有结论的增量更新"，并输出变更摘要。
 */
export function buildDocPrompt({ level, requirement, discussion, previousDoc, taskTitle }) {
  const meta = docMetaForLevel(level);
  if (!meta) throw new Error(`不支持的层级：${level}`);
  const prev = previousDoc?.content
    ? `\n上一版文档（v${previousDoc.version}）全文如下。请**在此基础上更新**，保留仍然成立的内容，不要推倒重写：\n---\n${previousDoc.content}\n---\n`
    : '\n这是首版，没有历史版本。\n';

  const role = level === 'RR' ? '需求经理' : level === 'AR' ? '开发工程师' : '架构师';
  const rrExtra = level === 'RR'
    ? '- 这是客户需求分析：围绕客户的一句话原始需求做多维度分析，形成唯一一份客户需求分析文档，供 IR 环节作为输入；不要输出 IR/SR/AR 清单\n'
    : '';
  const arExtra = level === 'AR'
    ? '- 这是 AR 软件实现设计文档：必须先写清能直接指导代码实现的方案、影响文件、接口/数据、实施步骤与测试/自验证计划；本阶段只写设计文档，不改代码、不假装已经完成代码实现\n'
    : '';
  const docName = level === 'AR' ? 'AR 软件实现设计文档' : `${meta.label}文档`;
  return `你是资深${role}。根据下面的讨论记录，写一份**${docName}**。

文档要求：
- 用 Markdown，按这个骨架组织：
${skeletonFor(level)}
- 内容重点：${meta.keep}
- 只写这一层的事，不要越级写下一层的设计细节
- 不要输出需求条目清单（那是另一件事），只写文档正文
${rrExtra}${arExtra}- 事实优先：讨论里没定的事写进「待确认」，不要编造
${prev}
讨论记录：
--- 讨论记录开始 ---
${discussion}
--- 讨论记录结束 ---

必须输出 JSON，不要 Markdown 围栏、不要解释文字：
{"title":"${meta.label}文档标题","content":"# ...markdown 正文...","summary":"${previousDoc ? '相对上一版改了哪几处（一句话，说具体）' : '首版，概括本版覆盖了什么'}"}`;
}

/** 解析模型输出：容忍围栏、前后噪音 */
export function parseDocResult(raw) {
  const text = String(raw ?? '').replace(/```(?:json)?/gi, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: '输出里找不到 JSON 对象' };
  let obj;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    return { ok: false, error: `JSON 解析失败：${e.message}` };
  }
  const content = String(obj?.content ?? '').trim();
  if (!content) return { ok: false, error: '文档正文为空' };
  if (content.length < MIN_DOC_CHARS) {
    return { ok: false, error: `文档正文太短（${content.length} 字，至少 ${MIN_DOC_CHARS} 字），请补充讨论后再生成` };
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  const truncated = bytes > MAX_DOC_BYTES;
  return {
    ok: true,
    title: String(obj?.title ?? '').trim() || null,
    content: truncated ? content.slice(0, Math.floor(content.length * (MAX_DOC_BYTES / bytes))) : content,
    summary: String(obj?.summary ?? '').trim() || null,
    truncated,
    bytes,
  };
}

/**
 * 行级 diff（LCS）：给前后两版文本，返回逐行标注。
 * 前端也用同一逻辑做渲染，这里放后端方便接口直接给结果。
 */
export function diffLines(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  const n = a.length;
  const m = b.length;
  // 行数过多时退化为"整体替换"，避免 O(n*m) 爆内存
  if (n * m > 400_000) {
    return [
      ...a.map((line) => ({ type: 'del', text: line })),
      ...b.map((line) => ({ type: 'add', text: line })),
    ];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i += 1; }
    else { out.push({ type: 'add', text: b[j] }); j += 1; }
  }
  while (i < n) { out.push({ type: 'del', text: a[i] }); i += 1; }
  while (j < m) { out.push({ type: 'add', text: b[j] }); j += 1; }
  const counts = out.reduce((acc, l) => { acc[l.type] = (acc[l.type] ?? 0) + 1; return acc; }, {});
  return { lines: out, counts };
}
