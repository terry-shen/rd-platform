/**
 * 知识生成用的纯函数：把 .md 切块、把模型输出解析成条目。
 *
 * 单独成文件的原因：这两件事最容易出错（围栏误切、模型乱输出），
 * 单独出来才能用单测把边界钉死，不用起服务。
 */

/** 标题归一化：去空白、标点、统一大小写，用于查重 */
export function normalizeTitle(s) {
  return String(s ?? '')
    .replace(/[\s\u3000]/g, '')
    .replace(/[，。、；：？！""''（）【】《》·,.;:?!"'()<>[\]{}\-_/\\|@#$%^&*+=~`]/g, '')
    .toLowerCase();
}

/**
 * 按 Markdown 标题切块。
 *
 * 规则：
 *   - 主切分用二级标题 ##（一级 # 作为文档标题并入第一块）
 *   - ``` 围栏内的 ## 不算标题（先扫描围栏状态再判断）
 *   - 单块超过 maxChars 再按空行（段落）二次切
 *   - 最多 maxChunks 块，超出截断
 */
export function splitMarkdown(text, { maxChunks = 30, maxChars = 8000 } = {}) {
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  if (!src.trim()) return [];

  const blocks = [];
  let curTitle = '（开头）';
  let curLines = [];
  let inFence = false;
  let docTitle = null;

  const flush = () => {
    const body = curLines.join('\n').trim();
    if (body) blocks.push({ title: curTitle, content: body });
    curLines = [];
  };

  for (const line of src.split('\n')) {
    const fence = line.match(/^\s*(```|~~~)/);
    if (fence) inFence = !inFence;

    if (!inFence) {
      const h1 = line.match(/^#\s+(.+)$/);
      if (h1 && !docTitle) {
        docTitle = h1[1].trim();
        continue;   // 文档标题不单独成块，最后并入第一块标题
      }
      const h2 = line.match(/^##\s+(.+)$/);
      if (h2) {
        flush();
        curTitle = h2[1].trim();
        curLines = [];
        continue;
      }
    }
    curLines.push(line);
  }
  flush();

  // 文档标题参与第一块的标题（便于追溯）
  if (docTitle && blocks.length) blocks[0].title = `${docTitle} · ${blocks[0].title}`;

  // 超长块按段落再切
  const chunks = [];
  for (const b of blocks) {
    if (b.content.length <= maxChars) { chunks.push(b); continue; }
    const paras = b.content.split(/\n\s*\n/);
    let buf = '';
    let part = 1;
    for (const p of paras) {
      if (buf.length + p.length > maxChars && buf.trim()) {
        chunks.push({ title: `${b.title}（${part}）`, content: buf.trim() });
        buf = '';
        part += 1;
      }
      buf += `${p}\n\n`;
    }
    if (buf.trim()) chunks.push({ title: `${b.title}${part > 1 ? `（${part}）` : ''}`, content: buf.trim() });
  }

  const limited = chunks.slice(0, maxChunks);
  return limited.map((c, i) => ({ index: i + 1, title: c.title, content: c.content }));
}

/**
 * 解析模型输出。模型不会老实用纯 JSON，所以要容错：
 *   - 去掉 ```json 围栏
 *   - 取第一个 [ 到最后一个 ]
 *   - 逐条校验，坏的丢弃并给出原因（不因为一条坏就整体失败）
 */
export function parseKnowledgeJson(raw, { maxTitle = 60 } = {}) {
  const text = String(raw ?? '');
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) {
    return { items: [], errors: ['模型输出里找不到 JSON 数组'] };
  }
  let arr;
  try {
    arr = JSON.parse(cleaned.slice(start, end + 1));
  } catch (e) {
    return { items: [], errors: [`JSON 解析失败：${e.message}`] };
  }
  if (!Array.isArray(arr)) return { items: [], errors: ['输出不是数组'] };

  const TYPES = ['standard', 'code_fact', 'lesson', 'domain'];
  const items = [];
  const errors = [];

  arr.forEach((raw2, i) => {
    const title = String(raw2?.title ?? '').trim();
    const content = String(raw2?.content ?? '').trim();
    const typeRaw = String(raw2?.type ?? '').trim().toLowerCase();
    const type = TYPES.includes(typeRaw) ? typeRaw : 'standard';
    if (!title) { errors.push(`第 ${i + 1} 条缺少标题`); return; }
    if (!content) { errors.push(`第 ${i + 1} 条「${title}」缺少正文`); return; }
    items.push({
      title: title.length > maxTitle ? `${title.slice(0, maxTitle)}…` : title,
      type,
      typeAdjusted: typeRaw && !TYPES.includes(typeRaw) ? typeRaw : null,
      content,
    });
  });

  return { items, errors };
}

/** 给模型的提示词（每块一次调用） */
export function buildKnowledgePrompt({ fileName, chunkTitle, chunkIndex, total, content }) {
  return `你是知识库编辑。从下面这段文档中抽取**所有**值得沉淀的知识条目，越多越好。

要求：
- 每条必须自包含、可独立复用；禁止流水账、日记式记录、无判据的空话
- title ≤30 字，一眼看出讲什么（不要"关于…的说明"这类）
- type 四选一：
  standard（规范/必须遵守的约定）
  code_fact（代码事实/实现细节/约定俗成的结构）
  lesson（经验教训/踩过的坑/根因与解法）
  domain（领域概念/业务术语/边界）
- content 用 Markdown，必须包含「结论 + 判据或做法 +（如有）反例或证据」
- 一条只讲一个知识点；宁可拆成两条，不要合并成一坨

只输出 JSON 数组，不要任何解释文字、不要 Markdown 围栏：
[{"title":"…","type":"standard","content":"…"}]

文档：${fileName}
片段：第 ${chunkIndex}/${total} 块「${chunkTitle}」

--- 文档内容开始 ---
${content}
--- 文档内容结束 ---`;
}
