/**
 * 技能目录扫描：从配置的多个技能集合目录里查找 SKILL.md。
 * 只做文件系统读取与解析，不落库；落库/冲突处理由 domain 负责。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from '../../platform/src/yaml-lite.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.cache', '.idea', '.vscode']);
const MAX_DEPTH = 6;
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_PROMPT_CHARS = 300 * 1024;

function parseFrontmatter(text) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { meta: {}, body: clean.trim() };
  let meta = {};
  try {
    const parsed = parseYaml(m[1]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed;
  } catch { /* frontmatter 不合法时仍按正文导入，name 用目录名 */ }
  return { meta, body: clean.slice(m[0].length).trim() };
}

export function parseSkillMarkdown(text, filePath = '') {
  const { meta, body } = parseFrontmatter(text);
  const fallbackName = filePath ? path.basename(path.dirname(filePath)) : '';
  const name = String(meta.name ?? fallbackName ?? '').trim();
  const fallbackDescription = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? '';
  const description = String(meta.description ?? fallbackDescription).trim();
  const tools = Array.isArray(meta.tools)
    ? meta.tools.map((t) => String(t).trim()).filter(Boolean)
    : (typeof meta.tools === 'string' ? meta.tools.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean) : []);
  const prompt = [
    `【来自技能目录】${description || name}`,
    filePath ? `使用时请按该技能的标准流程执行；技能源文件位于本机 ${filePath}。` : '',
  ].filter(Boolean).join('\n\n').trim();
  return {
    name,
    description: description || null,
    prompt: prompt.length > MAX_PROMPT_CHARS ? `${prompt.slice(0, MAX_PROMPT_CHARS)}\n…（技能文件过长，已截断）` : prompt,
    tools,
  };
}

/**
 * 递归扫描多个目录，找到 SKILL.md 即视为一个技能目录，不再往下钻。
 * @returns {{skills: Array, errors: string[]}}
 */
export function scanSkillDirectories(dirs = []) {
  const skills = [];
  const errors = [];
  let filesSeen = 0;

  for (const raw of dirs ?? []) {
    const root = path.resolve(String(raw));
    let rootStat;
    try {
      rootStat = fs.statSync(root);
    } catch {
      errors.push(`技能目录不存在：${root}`);
      continue;
    }
    if (!rootStat.isDirectory()) {
      errors.push(`不是目录：${root}`);
      continue;
    }

    const files = [];
    const walk = (dir, depth) => {
      if (filesSeen >= MAX_FILES || depth > MAX_DEPTH) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        errors.push(`读取目录失败：${dir}（${e.message}）`);
        return;
      }
      const skillFile = entries.find((e) => e.isFile() && e.name.toLowerCase() === 'skill.md');
      if (skillFile) {
        files.push(path.join(dir, skillFile.name));
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name), depth + 1);
      }
    };
    walk(root, 0);

    for (const filePath of files) {
      if (filesSeen >= MAX_FILES) {
        errors.push(`技能文件数量超过上限 ${MAX_FILES}，已停止扫描`);
        break;
      }
      filesSeen += 1;
      let stat;
      try { stat = fs.statSync(filePath); } catch (e) {
        errors.push(`读取技能文件失败：${filePath}（${e.message}）`);
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) {
        errors.push(`技能文件过大（超过 ${Math.round(MAX_FILE_BYTES / 1024)}KB）：${filePath}`);
        continue;
      }
      let text;
      try { text = fs.readFileSync(filePath, 'utf8'); } catch (e) {
        errors.push(`读取技能文件失败：${filePath}（${e.message}）`);
        continue;
      }
      const parsed = parseSkillMarkdown(text, filePath);
      if (!parsed.name) {
        errors.push(`缺少技能名：${filePath}`);
        continue;
      }
      if (!/^[a-z][a-z0-9-]{1,40}$/.test(parsed.name)) {
        errors.push(`技能名不合法（需小写字母/数字/连字符）：${parsed.name}（${filePath}）`);
        continue;
      }
      if (!parsed.prompt) {
        errors.push(`技能内容为空：${filePath}`);
        continue;
      }
      skills.push({ ...parsed, sourcePath: filePath, sourceDir: root });
    }
  }
  return { skills, errors };
}
