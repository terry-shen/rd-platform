/**
 * 任务产出文档采集：把智能体在任务工作目录里写出的 Markdown 当作需求文档。
 * 只读文件系统，不落库；落库由 domain 处理。
 */
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.cache', '.idea', '.vscode']);
const MAX_DEPTH = 6;
const MAX_FILES = 40;
const MAX_FILE_BYTES = 512 * 1024;

function titleOf(content, filePath) {
  const heading = String(content ?? '').split(/\r?\n/).find((l) => /^#\s+\S/.test(l));
  if (heading) return heading.replace(/^#\s+/, '').trim();
  return path.basename(filePath, path.extname(filePath));
}

/**
 * 扫描工作目录下的 Markdown；默认只取 sinceMs 之后修改的文件。
 * 返回按修改时间升序的列表，越晚生成的越靠后。
 */
export function scanWorkspaceMarkdown(root, { sinceMs = 0, maxFiles = MAX_FILES } = {}) {
  const files = [];
  const errors = [];
  if (!root || !fs.existsSync(root)) return { files, errors };
  let rootStat;
  try { rootStat = fs.statSync(root); } catch (e) {
    return { files, errors: [`无法读取工作目录：${root}（${e.message}）`] };
  }
  if (!rootStat.isDirectory()) return { files, errors: [`工作目录不是文件夹：${root}`] };

  const walk = (dir, depth) => {
    if (files.length >= maxFiles || depth > MAX_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
      errors.push(`读取目录失败：${dir}（${e.message}）`);
      return;
    }
    for (const e of entries) {
      if (files.length >= maxFiles) break;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        walk(path.join(dir, e.name), depth + 1);
        continue;
      }
      if (!e.isFile() || !/\.(md|markdown)$/i.test(e.name)) continue;
      const filePath = path.join(dir, e.name);
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }
      if (stat.size > MAX_FILE_BYTES) {
        errors.push(`Markdown 过大（超过 ${Math.round(MAX_FILE_BYTES / 1024)}KB），已跳过：${filePath}`);
        continue;
      }
      if (sinceMs && stat.mtimeMs + 1000 < sinceMs) continue;
      let content;
      try { content = fs.readFileSync(filePath, 'utf8'); } catch (e) {
        errors.push(`读取 Markdown 失败：${filePath}（${e.message}）`);
        continue;
      }
      if (!content.trim()) continue;
      files.push({
        filePath,
        relPath: path.relative(root, filePath).split(path.sep).join('/'),
        fileName: e.name,
        title: titleOf(content, filePath),
        content,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  };
  walk(root, 0);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));
  return { files, errors };
}
