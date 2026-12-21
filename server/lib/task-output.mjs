/**
 * 任务产出抽取：把设计讨论的结论变成结构化的下一层需求清单。
 *
 * 为什么单独成文件：模型输出不可靠，解析逻辑必须有单测覆盖，
 * 而且这套「只输出 JSON 数组 + 容错解析」的做法在知识生成里已经验证过。
 */

const ALLOWED_LEVELS = ['IR', 'SR', 'AR'];

/** 给模型的提示词：按当前环节抽取下一层清单，每条必须带来自当前分析文档的详细说明 */
export function buildOutputExtractPrompt({ taskTitle, requirementId, requirementTitle, discussion, playbook, currentDoc, currentDocs }) {
  // playbook 由 domain 按关联需求层级给出：RR→IR、IR→SR、SR→AR、AR→代码
  const target = playbook?.produceLevel;
  if (!target) {
    return `你正在处理一条 AR 的设计与编码实现。这一层不产出需求条目：应先形成 AR 设计文档，再按设计文档实现代码并自验证。
如果讨论记录里有值得沉淀的后续需求，请明确说明「建议新建 XX 层级需求」，但不要在这里生成需求清单。

上下文：
- 任务：${taskTitle}
- 关联需求：${requirementId ?? '（无）'} ${requirementTitle ?? ''}

--- 讨论记录开始 ---
${discussion}
--- 讨论记录结束 ---`;
  }
  const label = { IR: '初始需求（IR）', SR: '系统需求（SR）', AR: '分配需求（AR）' }[target] ?? target;
  const docs = Array.isArray(currentDocs) && currentDocs.length
    ? currentDocs
    : (currentDoc ? [currentDoc] : []);
  let remaining = 60000;
  const docChunks = [];
  for (const d of docs) {
    if (remaining <= 0) break;
    const content = String(d?.content ?? '');
    const chunk = content.slice(0, Math.min(remaining, 30000));
    remaining -= chunk.length;
    if (!chunk.trim()) continue;
    docChunks.push(`### ${d?.title ?? d?.filePath ?? '分析文档'}\n${d?.filePath ? `文件：${d.filePath}\n` : ''}${chunk}`);
  }
  const docText = docChunks.length
    ? `\n--- 当前分析文档（本层输出产物；description 必须主要来自这里）---\n${docChunks.join('\n\n')}\n--- 当前分析文档结束 ---\n`
    : '\n（本环节当前还没有生成分析文档，请主要依据讨论记录提取；仍要给出详细说明。）\n';
  return `你正在进行「${playbook.activity}」，要把这条 ${requirementId ?? ''} 的讨论结论，提炼成**下一层**的 ${label} 清单。

硬性要求：
- 层级只能是 ${target}，**不允许任何其它层级**（不要输出 NOR 的上一级，也不要往下多走一层）
- ${playbook.forbid}
- 验收标准：${playbook.criteria}
- 一条只讲一个点；宁可拆开，不要合并
${target === 'AR' ? '- AR 粒度：一个可独立测试和验收的功能模块/交付单元，不是单个函数、接口调用、字段、按钮或一次代码改动\n' : ''}- 不要把上级需求的原文换个说法再列一遍
- 标题 ≤40 字，能一眼看出做什么
- 每条必须输出 description（详细说明）：对标题做详细补充说明，必须从下方当前分析文档正文中提炼场景、目标、范围、边界、关键约束或判据，不能只复述标题，也不要编造文档里没有的结论
- description 建议 80–300 字，保留文档中的关键结论和原文要点
- 如果讨论里没有足够信息支撑某条，宁可不写，不要编造
- 不要把上级需求的原文换个说法再列一遍

示例风格：${playbook.examples}

只输出 JSON 数组，不要任何解释文字、不要 Markdown 围栏：
[{"level":"${target}","title":"…","description":"…（来自当前分析文档的详细说明）…","acceptance":"…","owner":"…"}]

上下文：
- 任务：${taskTitle}
- 关联需求：${requirementId ?? '（无）'} ${requirementTitle ?? ''}
- 本环节：${playbook.activity} → 产出 ${target}
${docText}

--- 讨论记录开始 ---
${discussion}
--- 讨论记录结束 ---`;
}

/**
 * 解析模型输出。容错规则与知识生成一致：
 * 剥围栏 → 取第一个 [ 到最后一个 ] → 逐条校验 → 坏的丢弃并说明原因
 */
export function parseOutputJson(raw, { allowedLevels = ALLOWED_LEVELS } = {}) {
  const text = String(raw ?? '');
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) return { items: [], errors: ['模型输出里找不到 JSON 数组'] };

  let arr;
  try {
    arr = JSON.parse(cleaned.slice(start, end + 1));
  } catch (e) {
    return { items: [], errors: [`JSON 解析失败：${e.message}`] };
  }
  if (!Array.isArray(arr)) return { items: [], errors: ['输出不是数组'] };

  const items = [];
  const errors = [];
  arr.forEach((raw2, i) => {
    const level = String(raw2?.level ?? '').trim().toUpperCase();
    const title = String(raw2?.title ?? '').trim();
    const description = String(raw2?.description ?? raw2?.detail ?? '').trim();
    const acceptance = String(raw2?.acceptance ?? '').trim();
    const owner = String(raw2?.owner ?? '').trim() || null;

    if (!allowedLevels.includes(level)) {
      errors.push(`第 ${i + 1} 条层级不合法：「${raw2?.level ?? ''}」（只允许 ${allowedLevels.join(' / ')}）`);
      return;
    }
    if (!title) { errors.push(`第 ${i + 1} 条缺少标题`); return; }
    if (!description) { errors.push(`第 ${i + 1} 条「${title}」缺少详细说明`); return; }
    // IR（初始需求）不强制验收标准；SR/AR 必须有可测验收标准
    if (level !== 'IR' && !acceptance) { errors.push(`第 ${i + 1} 条「${title}」缺少验收标准`); return; }
    items.push({
      level,
      title: title.length > 60 ? `${title.slice(0, 60)}…` : title,
      description,
      acceptance,
      owner,
    });
  });
  return { items, errors };
}

export function parseMarkdownFields(block) {
  const fields = {};
  let current = null;
  for (const line of String(block ?? '').split(/\r?\n/)) {
    const bold = line.match(/^\s*[-*]?\s*\*\*(.+?)\*\*\s*[：:]?\s*(.*)$/);
    const plain = bold ? null : line.match(/^\s*[-*]\s*([^：:]{1,20})\s*[：:]\s*(.*)$/);
    const m = bold || plain;
    if (m) {
      current = String(m[1] ?? '').replace(/[：:]\s*$/, '').trim();
      fields[current] = String(m[2] ?? '').trim();
      continue;
    }
    if (current && line.trim()) fields[current] += `\n${line.trim().replace(/^[-*]\s*/, '')}`;
  }
  return fields;
}

function tableCells(line) {
  const cleaned = String(line ?? '').trim().replace(/^\|/, '').replace(/\|$/, '');
  return cleaned.split('|').map((cell) => cell
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .trim());
}

function isTableSeparator(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, '')));
}

function tableHeaderKey(header) {
  return String(header ?? '')
    .replace(/\*\*/g, '').replace(/`/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * 兼容技能生成的 Markdown 文档：常见格式是「SR 清单表 + SR 详细说明表」，
 * 而不是逐个 SR 写 ### 标题。这里按表头识别 SR/IR/AR 清单并合并 5W2H 明细。
 */
export function parseStructuredOutputsFromTables(docs, { allowedLevels = ALLOWED_LEVELS } = {}) {
  const items = [];
  const errors = [];
  for (const doc of docs ?? []) {
    const lines = String(doc?.content ?? '').split(/\r?\n/);
    const records = new Map();
    let i = 0;
    while (i < lines.length) {
      if (!/^\s*\|/.test(lines[i])) { i += 1; continue; }
      const table = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        table.push(lines[i]);
        i += 1;
      }
      if (table.length < 2) continue;
      const headers = tableCells(table[0]);
      const normalized = headers.map(tableHeaderKey);
      const whatCol = normalized.findIndex((h) => h === 'what');
      const titleCol = normalized.findIndex((h) => /描述|标题/.test(h) && !/编号|id/.test(h));
      if (whatCol < 0 && titleCol < 0) continue;

      for (const level of allowedLevels) {
        const idCol = normalized.findIndex((h) => new RegExp(`^${level}(?:编号|id|序号|no)?$`, 'i').test(h));
        if (idCol < 0) continue;
        for (const rowLine of table.slice(1)) {
          const cells = tableCells(rowLine);
          if (isTableSeparator(cells) || cells.length <= idCol) continue;
          const levelId = String(cells[idCol] ?? '').trim();
          if (!new RegExp(`^${level}[-–— ]?\\d+$`, 'i').test(levelId)) continue;
          const rec = records.get(levelId) ?? {
            levelId, level, title: '', detail: {}, extra: {}, owner: null, acceptance: '', verify: '',
            sourceDoc: doc?.title ?? doc?.filePath ?? null,
          };
          headers.forEach((header, ci) => {
            const cell = String(cells[ci] ?? '').trim();
            if (!cell || ci === idCol) return;
            const key = tableHeaderKey(header);
            if (['what', 'why', 'who', 'when', 'where', 'how', 'howmuch'].includes(key)) {
              rec.detail[key] = cell;
            } else if (/责任人|负责人|owner/.test(key)) {
              rec.owner = cell;
            } else if (/验收标准|acceptance/.test(key)) {
              rec.acceptance = cell;
            } else if (/验证方法/.test(key)) {
              rec.verify = cell;
            } else if (ci === titleCol) {
              rec.title = cell;
            } else {
              rec.extra[header] = cell;
            }
          });
          records.set(levelId, rec);
        }
      }
    }

    const sorted = [...records.values()].sort((a, b) => {
      const na = Number(String(a.levelId).replace(/^\D+/, '')) || 0;
      const nb = Number(String(b.levelId).replace(/^\D+/, '')) || 0;
      return na - nb;
    });
    for (const rec of sorted) {
      const detail = rec.detail;
      const title = String(rec.title || detail.what || '').trim();
      let description = '';
      const detailKeys = ['what', 'why', 'who', 'when', 'where', 'how', 'howmuch'];
      const detailLabels = { what: 'What', why: 'Why', who: 'Who', when: 'When', where: 'Where', how: 'How', howmuch: 'How much' };
      if (detailKeys.some((k) => detail[k])) {
        description = detailKeys.filter((k) => detail[k]).map((k) => `${detailLabels[k]}：${detail[k]}`).join('\n');
      }
      if (!description) {
        const extra = Object.entries(rec.extra).filter(([, v]) => v).map(([k, v]) => `${k}：${v}`);
        description = [rec.title, ...extra].filter(Boolean).join('；');
      }
      if (!description) description = title;
      let acceptance = String(rec.acceptance || detail.howmuch || rec.verify || '').trim();
      if (!acceptance && rec.verify) acceptance = `验证方法：${rec.verify}`;
      if (!title) {
        errors.push(`表格 ${rec.levelId} 缺少标题`);
        continue;
      }
      if (!description) {
        errors.push(`表格 ${rec.levelId}「${title}」缺少详细说明`);
        continue;
      }
      if (rec.level !== 'IR' && !acceptance) {
        errors.push(`表格 ${rec.levelId}「${title}」缺少验收标准`);
        continue;
      }
      items.push({
        level: rec.level,
        title: title.length > 60 ? `${title.slice(0, 60)}…` : title,
        description,
        acceptance,
        owner: rec.owner || null,
        sourceDoc: rec.sourceDoc,
      });
    }
  }
  return { items, errors };
}

/**
 * 从当前分析文档里直接读取已经写好的 IR/SR/AR 清单（标题 + 详细说明 + 责任人/验收标准）。
 * 找不到结构化标题时返回空数组，调用方再走模型抽取兜底。
 */
export function parseStructuredOutputsFromDocs(docs, { allowedLevels = ALLOWED_LEVELS } = {}) {
  const items = [];
  const errors = [];
  const headingRe = /^#{2,4}\s*((IR|SR|AR)[-–— ]?\d+)\s*[:：.\-]?\s*(.+?)\s*#*\s*$/i;
  for (const doc of docs ?? []) {
    const lines = String(doc?.content ?? '').split(/\r?\n/);
    let current = null;
    const flush = () => {
      if (!current) return;
      const level = current.level;
      if (!allowedLevels.includes(level)) { current = null; return; }
      const fields = parseMarkdownFields(Array.isArray(current.block) ? current.block.join('\n') : current.block);
      const description = String(
        fields['详细说明'] ?? fields['详细描述'] ?? fields['描述'] ?? fields['需求描述'] ?? fields['初始需求'] ?? '',
      ).trim();
      const title = String(current.title ?? '').trim();
      if (!title) { errors.push(`第 ${items.length + 1} 条缺少标题`); current = null; return; }
      if (!description) { errors.push(`第 ${items.length + 1} 条「${title}」缺少详细说明`); current = null; return; }
      const acceptance = String(fields['验收标准'] ?? fields['可验证目标'] ?? '').trim();
      if (level !== 'IR' && !acceptance) {
        errors.push(`第 ${items.length + 1} 条「${title}」缺少验收标准`);
        current = null;
        return;
      }
      items.push({
        level,
        title: title.length > 60 ? `${title.slice(0, 60)}…` : title,
        description,
        acceptance,
        owner: String(fields['责任人'] ?? fields['责任角色'] ?? '').trim() || null,
        sourceDoc: doc?.title ?? doc?.filePath ?? null,
      });
      current = null;
    };
    for (const line of lines) {
      const m = line.match(headingRe);
      if (m) {
        flush();
        current = { level: m[2].toUpperCase(), title: m[3].trim(), block: [] };
        continue;
      }
      if (current) {
        if (/^#{1,4}\s+/.test(line)) { flush(); continue; }
        current.block.push(line);
      }
    }
    flush();
  }
  // 技能生成的「系统需求分析说明书」常用表格列 SR，而不是 ### SR-001 标题
  const table = parseStructuredOutputsFromTables(docs, { allowedLevels });
  const seen = new Set(items.map((x) => `${x.level}:${x.title}`));
  for (const item of table.items) {
    const key = `${item.level}:${item.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  errors.push(...table.errors);
  return { items, errors };
}

/** 把讨论记录压成给模型的上下文（只取最近 N 轮 agent 输出 + 全部用户诉求） */
export function buildDiscussionDigest(messages, { maxAgentTurns = 3, maxChars = 12000 } = {}) {
  const list = messages ?? [];
  const users = list.filter((m) => m.role === 'user').map((m) => `用户诉求：${m.content}`);
  const agents = list.filter((m) => m.role === 'agent').slice(-maxAgentTurns)
    .map((m, i) => `设计产出 ${i + 1}：\n${m.content}`);
  const text = [...users, ...agents].join('\n\n');
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

/**
 * 校验产出清单。
 *
 * allowedLevels 由「任务关联需求的层级」决定：
 *   RR 产 IR（并沉淀客户需求分析文档）；IR 产 SR；SR 产 AR；AR 产代码。
 */
export function validateOutputs(outputs, { allowedLevels = ['IR', 'SR', 'AR'], allowEmpty = false } = {}) {
  if (!Array.isArray(outputs) || !outputs.length) {
    if (allowEmpty) return [];
    const what = allowedLevels.length === 1 ? allowedLevels[0] : allowedLevels.join('/');
    throw Object.assign(new Error(`至少要有 1 条 ${what} 产出才能提交审核`), { status: 400 });
  }
  const cleaned = outputs.map((o, i) => {
    const level = String(o?.level ?? '').trim().toUpperCase();
    const title = String(o?.title ?? '').trim();
    const description = String(o?.description ?? o?.detail ?? '').trim();
    const acceptance = String(o?.acceptance ?? '').trim();
    if (!allowedLevels.includes(level)) {
      throw Object.assign(new Error(`第 ${i + 1} 条层级不合法：这一步只允许 ${allowedLevels.join(' / ')}`), { status: 400 });
    }
    if (!title) throw Object.assign(new Error(`第 ${i + 1} 条缺少标题`), { status: 400 });
    // 和 createRequirement 的规则保持一致：IR（初始需求）不强制验收标准；SR/AR 必须有可测验收标准
    if (level !== 'IR' && !acceptance) {
      throw Object.assign(new Error(`第 ${i + 1} 条「${title}」缺少验收标准`), { status: 400 });
    }
    return { level, title, description: description || null, acceptance, owner: String(o?.owner ?? '').trim() || null, seq: i + 1 };
  });
  return cleaned;
}
