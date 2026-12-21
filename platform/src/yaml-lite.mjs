/**
 * YAML 子集解析器（零依赖）。
 *
 * 只覆盖 work-templates/*.yaml 用到的语法：
 *   - 注释（整行 / 行尾，引号内不切）
 *   - 缩进映射、序列（含 "- key: value" 形式的多键条目）
 *   - 行内流式 map `{a: 1, b: [x, y]}` 与 seq `[a, b]`
 *   - 引号字符串、布尔、数字、null
 *
 * 支持多行块标量（| 与 >，含 +/- chomping）：先折叠成单行带转义的字符串，再走标量解析。
 */

export class YamlLiteError extends Error {
  constructor(msg, line) {
    super(line == null ? msg : `第 ${line} 行：${msg}`);
    this.name = 'YamlLiteError';
  }
}

function stripComment(line) {
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inD) inS = !inS;
    else if (ch === '"' && !inS) inD = !inD;
    else if (ch === '#' && !inS && !inD && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTop(s, delim) {
  const out = [];
  let depth = 0, inS = false, inD = false, start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" && !inD) inS = !inS;
    else if (ch === '"' && !inS) inD = !inD;
    else if (!inS && !inD) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth--;
      else if (ch === delim && depth === 0) {
        out.push(s.slice(start, i));
        start = i + 1;
      }
    }
  }
  out.push(s.slice(start));
  return out;
}

function unquote(s) {
  if (s.length >= 2 && s[0] === '"' && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s[0] === "'" && s.endsWith("'")) return s.slice(1, -1);
  return s;
}

/**
 * 把块标量折叠成单行双引号字符串（保留换行语义）。
 * 例：`prefix: |` + 两行缩进内容 → `prefix: "第一行\n第二行"`
 */
function foldBlockScalars(rawLines) {
  const out = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const m = line.match(/^(\s*)([A-Za-z_][\w.\-]*):\s*([|>])([+-]?)\s*$/);
    if (!m) { out.push(line); continue; }

    const baseIndent = m[1].length;
    const style = m[3];
    const body = [];
    let j = i + 1;
    let minIndent = Infinity;
    while (j < rawLines.length) {
      const l = rawLines[j];
      if (!l.trim()) { body.push(''); j++; continue; }
      const ind = l.match(/^ */)[0].length;
      if (ind <= baseIndent) break;
      minIndent = Math.min(minIndent, ind);
      body.push(l);
      j++;
    }
    while (body.length && body[body.length - 1] === '') body.pop();
    const dedented = body.map((l) => (l === '' ? '' : l.slice(minIndent)));
    const value = style === '|'
      ? dedented.join('\n')
      : dedented.join(' ').replace(/\s+/g, ' ').trim();
    out.push(`${m[1]}${m[2]}: ${JSON.stringify(value)}`);
    i = j - 1;
  }
  return out;
}

export function parseScalar(raw) {
  const s = raw.trim();
  if (s === '') return null;
  if (s[0] === '{') {
    if (!s.endsWith('}')) throw new YamlLiteError(`流式 map 未闭合：${s}`);
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const part of splitTop(inner, ',')) {
      const p = part.trim();
      if (!p) continue;
      const colon = p.indexOf(':');
      if (colon < 0) throw new YamlLiteError(`流式 map 缺少冒号：${p}`);
      obj[unquote(p.slice(0, colon).trim())] = parseScalar(p.slice(colon + 1));
    }
    return obj;
  }
  if (s[0] === '[') {
    if (!s.endsWith(']')) throw new YamlLiteError(`流式 seq 未闭合：${s}`);
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTop(inner, ',').map((x) => parseScalar(x));
  }
  if ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'"))) return unquote(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

const KEY_RE = /^([A-Za-z_][\w.\-]*)\s*:(?:\s+(.*))?$/;

export function parseYaml(text) {
  const raw = foldBlockScalars(text.split(/\r?\n/));
  const lines = [];
  raw.forEach((line, idx) => {
    if (/^\s*\|/.test(line) || /^\s*>/.test(line)) {
      throw new YamlLiteError('块标量折叠失败（| / > 未被识别为映射值）', idx + 1);
    }
    const stripped = stripComment(line).replace(/\s+$/, '');
    if (!stripped.trim()) return;
    const indent = stripped.match(/^ */)[0].length;
    if (indent % 2 !== 0) throw new YamlLiteError(`缩进必须为 2 的倍数`, idx + 1);
    lines.push({ ind: indent, text: stripped.trim(), ln: idx + 1 });
  });

  let i = 0;
  const peek = () => lines[i];

  function parseBlock(indent) {
    const cur = peek();
    if (!cur) return null;
    return cur.text.startsWith('- ') || cur.text === '-' ? parseSeq(cur.ind) : parseMap(cur.ind);
  }

  function parseMap(indent) {
    const obj = {};
    while (i < lines.length) {
      const cur = peek();
      if (cur.ind < indent) break;
      if (cur.ind > indent) throw new YamlLiteError('缩进超出预期', cur.ln);
      if (cur.text.startsWith('- ')) break;
      const m = cur.text.match(KEY_RE);
      if (!m) throw new YamlLiteError(`无法解析的映射行：${cur.text}`, cur.ln);
      const key = m[1];
      const rest = (m[2] ?? '').trim();
      i++;
      if (rest === '') {
        const nxt = peek();
        obj[key] = nxt && nxt.ind > indent ? parseBlock(nxt.ind) : null;
      } else {
        obj[key] = parseScalar(rest);
      }
    }
    return obj;
  }

  function parseSeq(indent) {
    const arr = [];
    while (i < lines.length) {
      const cur = peek();
      if (cur.ind < indent) break;
      if (cur.ind > indent) throw new YamlLiteError('序列项缩进超出预期', cur.ln);
      if (!(cur.text.startsWith('- ') || cur.text === '-')) break;
      const rest = cur.text === '-' ? '' : cur.text.slice(2).trim();
      i++;
      if (rest === '') {
        const nxt = peek();
        arr.push(nxt && nxt.ind > indent ? parseBlock(nxt.ind) : null);
        continue;
      }
      const m = rest.match(KEY_RE);
      if (m && rest[0] !== '{') {
        // "- key: value" → 该条目的映射，后续同层键继续并入
        const item = {};
        const key = m[1];
        const val = (m[2] ?? '').trim();
        if (val === '') {
          const nxt = peek();
          item[key] = nxt && nxt.ind > indent ? parseBlock(nxt.ind) : null;
        } else {
          item[key] = parseScalar(val);
        }
        const nxt = peek();
        if (nxt && nxt.ind > indent) {
          Object.assign(item, parseMap(nxt.ind));
        }
        arr.push(item);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  const root = parseBlock(0);
  if (i < lines.length) throw new YamlLiteError(`多余内容：${lines[i].text}`, lines[i].ln);
  return root;
}
