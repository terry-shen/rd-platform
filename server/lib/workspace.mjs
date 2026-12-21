/**
 * 项目操作空间：路径校验、类型探测、交付件扫描、哈希。
 *
 * 设计约束（写死在这里，别处不要绕过）：
 *   1. 纯只读——绝不在用户仓库里创建/修改/删除任何文件
 *   2. 只扫约定的分类目录，不扫整个仓库（大仓库会卡死）
 *   3. 有文件数/单文件大小/总大小上限，超限返回部分结果而不是报错
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

/** 默认三类交付件 */
export const DEFAULT_CATEGORIES = [
  { key: 'design', label: '设计交付件', dir: 'design', order: 1 },
  { key: 'dev', label: '开发交付件', dir: 'dev', order: 2 },
  { key: 'test', label: '测试交付件', dir: 'test', order: 3 },
];

/** 扫描时跳过的目录名（任何层级命中都跳过） */
export const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.cache', 'target', 'bin', 'obj',
]);

export const LIMITS = {
  maxFiles: 5000,
  maxFileBytes: 50 * 1024 * 1024,     // 单文件 50MB
  maxTotalBytes: 500 * 1024 * 1024,   // 总 500MB
};

/** 校验操作空间路径：绝对路径 + 存在 + 是目录 + 可读 */
export function validateWorkspacePath(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw Object.assign(new Error('操作空间路径不能为空'), { status: 400 });
  if (!path.isAbsolute(raw)) throw Object.assign(new Error('操作空间必须是绝对路径（如 D:\\work\\my-repo）'), { status: 400 });
  const abs = path.resolve(raw);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw Object.assign(new Error(`目录不存在：${abs}`), { status: 400 });
  }
  if (!stat.isDirectory()) throw Object.assign(new Error(`不是目录：${abs}`), { status: 400 });
  try {
    fs.readdirSync(abs).slice(0, 1);
  } catch {
    throw Object.assign(new Error(`没有读取权限：${abs}`), { status: 400 });
  }
  return abs;
}

/** 是否是 git 仓库（有 .git 目录或文件即可，不要求能执行 git） */
export function detectKind(absPath) {
  try {
    return fs.existsSync(path.join(absPath, '.git')) ? 'git' : 'dir';
  } catch {
    return 'dir';
  }
}

/** 规范化分类配置：保留默认三类，允许追加自定义；key/dir 必须是安全的一级目录名 */
export function normalizeCategories(input) {
  const list = Array.isArray(input) && input.length ? input : DEFAULT_CATEGORIES;
  const seenKey = new Set();
  const seenDir = new Set();
  const out = [];
  list.forEach((c, i) => {
    const rawKey = String(c?.key ?? '').trim();
    // key 必须本来就是小写：禁止 "Design" 与 "design" 并存造成歧义
    if (!/^[a-z][a-z0-9_-]{1,30}$/.test(rawKey)) {
      throw Object.assign(new Error(`分类 key 不合法：${c?.key}（小写字母开头，2–31 位，不能含大写）`), { status: 400 });
    }
    const key = rawKey;
    const label = String(c?.label ?? '').trim();
    const dir = String(c?.dir ?? '').trim();
    if (!label) throw Object.assign(new Error(`分类 ${key} 缺少中文名`), { status: 400 });
    if (!/^[A-Za-z0-9._-]{1,60}$/.test(dir) || dir.includes('..')) {
      throw Object.assign(new Error(`分类目录名不合法：${dir}（只能是工作目录下的一级目录名）`), { status: 400 });
    }
    if (seenKey.has(key)) throw Object.assign(new Error(`分类 key 重复：${key}`), { status: 400 });
    if (seenDir.has(dir)) throw Object.assign(new Error(`分类目录重复：${dir}`), { status: 400 });
    seenKey.add(key); seenDir.add(dir);
    out.push({ key, label, dir, order: Number(c?.order ?? i + 1) });
  });
  return out.sort((a, b) => a.order - b.order);
}

/** 流式计算 sha256，不把整个文件读进内存 */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 递归列目录（跳过忽略名单），返回相对路径集合 */
function walk(dir, root, acc, limits, counter) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;   // 读不了就跳过，不中断整体扫描
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (counter.files >= limits.maxFiles) { counter.truncated = '文件数超过上限'; return; }
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (IGNORE_DIRS.has(e.name)) continue;
      walk(abs, root, acc, limits, counter);
      continue;
    }
    if (!e.isFile()) continue;    // 符号链接等一律不跟
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;   // 防穿越
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (stat.size > limits.maxFileBytes) {
      counter.skipped.push({ relPath: rel, reason: `超过单文件上限（${Math.round(stat.size / 1024 / 1024)}MB）` });
      continue;
    }
    if (counter.bytes + stat.size > limits.maxTotalBytes) { counter.truncated = '总大小超过上限'; return; }
    counter.bytes += stat.size;
    counter.files += 1;
    acc.push({ relPath: rel, size: stat.size, mtime: stat.mtime.toISOString() });
  }
}

/**
 * 扫描操作空间的交付件：按分类目录归集。
 * 返回结构按分类分组，带统计与截断提示。
 */
export function scanWorkspace({ root, categories, limits = LIMITS } = {}) {
  const absRoot = validateWorkspacePath(root);
  const cats = normalizeCategories(categories);
  const groups = [];
  const counter = { files: 0, bytes: 0, truncated: null, skipped: [] };

  for (const c of cats) {
    const dirAbs = path.join(absRoot, c.dir);
    let exists = false;
    try { exists = fs.statSync(dirAbs).isDirectory(); } catch { exists = false; }
    if (!exists) {
      groups.push({ key: c.key, label: c.label, dir: c.dir, exists: false, files: [], bytes: 0 });
      continue;
    }
    const acc = [];
    walk(dirAbs, absRoot, acc, limits, counter);
    groups.push({
      key: c.key, label: c.label, dir: c.dir, exists: true,
      files: acc, bytes: acc.reduce((n, f) => n + f.size, 0),
    });
  }

  return {
    root: absRoot,
    kind: detectKind(absRoot),
    categories: cats,
    groups,
    totalFiles: counter.files,
    totalBytes: counter.bytes,
    truncated: Boolean(counter.truncated),
    truncatedReason: counter.truncated,
    skipped: counter.skipped,
    scannedAt: new Date().toISOString(),
    missingDirs: groups.filter((g) => !g.exists).map((g) => g.dir),
  };
}

/** 给归档用：扫描 + 计算哈希，返回扁平文件清单 */
export async function collectDeliveryFiles({ root, categories, limits = LIMITS } = {}) {
  const scan = scanWorkspace({ root, categories, limits });
  const files = [];
  for (const g of scan.groups) {
    for (const f of g.files) {
      const abs = path.join(scan.root, f.relPath);
      let sha256 = '';
      try {
        sha256 = await sha256File(abs);
      } catch {
        scan.skipped.push({ relPath: f.relPath, reason: '读取失败，已跳过' });
        continue;
      }
      files.push({ category: g.key, relPath: f.relPath, size: f.size, sha256, mtime: f.mtime });
    }
  }
  return {
    root: scan.root, kind: scan.kind, categories: scan.categories,
    files, totalFiles: files.length, totalBytes: files.reduce((n, f) => n + f.size, 0),
    truncated: scan.truncated, skipped: scan.skipped, scannedAt: scan.scannedAt,
    missingDirs: scan.missingDirs,
  };
}

/** 取 git HEAD（不是 git 仓或失败都返回 null，不报错） */
export function gitHead(root, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', 'HEAD'], { cwd: root, timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) { resolve(null); return; }
      resolve(String(stdout ?? '').trim() || null);
    });
  });
}

/** 两版快照对比：新增 / 修改（哈希变了）/ 删除 */
export function diffSnapshots(baseFiles = [], nextFiles = []) {
  const base = new Map(baseFiles.map((f) => [f.relPath, f]));
  const next = new Map(nextFiles.map((f) => [f.relPath, f]));
  const added = [];
  const modified = [];
  const removed = [];
  for (const [rel, f] of next) {
    const old = base.get(rel);
    if (!old) added.push(f);
    else if (old.sha256 !== f.sha256 || old.category !== f.category) modified.push({ ...f, categoryFrom: old.category });
  }
  for (const [rel, f] of base) if (!next.has(rel)) removed.push(f);
  return { added, modified, removed, counts: { added: added.length, modified: modified.length, removed: removed.length } };
}
