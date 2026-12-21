/**
 * AR ↔ 代码：变更采集、哈希、实现状态判定、候选文件摘要。
 *
 * 设计约束：
 *   1. 只读——不修改用户仓库（git 只做查询）
 *   2. 状态判定是"读时计算"的纯函数，所以 AR 描述一改立刻能反映为待复核
 *   3. 非 git 目录要能降级（按文件修改时间推断），并在结果里注明
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { sha256File } from './workspace.mjs';

function run(cmd, args, cwd, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout ?? '') });
    });
  });
}

/** 同步读取工作区当前 HEAD，供 AR 编码任务创建时记录差异基线 */
export function readGitHead(root) {
  if (!root || !fs.existsSync(root)) return null;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root, timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim() || null;
  } catch {
    return null;
  }
}

/**
 * 取本次任务相对基线 commit 的 unified diff，用于生成《代码变更说明》。
 * 只取本次检测到的改动文件，避免把工作区其他文件也带进报告。
 */
export async function collectTaskDiff({ root, baseCommit, files = [], maxBytes = 120000 } = {}) {
  const absRoot = path.resolve(root ?? '.');
  if (!fs.existsSync(path.join(absRoot, '.git'))) {
    return { ok: false, mode: 'none', diff: '', note: '非 git 仓库，无法提供行级 diff' };
  }
  const cleanFiles = [...new Set((files ?? []).map((p) => String(p).replace(/\\/g, '/')))].filter(Boolean);
  if (!cleanFiles.length) {
    return { ok: true, mode: 'git', diff: '', note: '本次没有检测到代码文件变更' };
  }
  const ref = baseCommit || 'HEAD';
  const res = await run('git', [
    'diff', '--no-color', '--no-ext-diff', '--unified=3', ref, '--', ...cleanFiles,
  ], absRoot, 15000);
  if (!res.ok) {
    return { ok: false, mode: 'git', diff: '', note: `读取 git diff 失败（基线 ${ref}）` };
  }
  let full = res.out;
  // git diff 不包含未跟踪的新文件：逐个补成「新增文件」diff，代码生成场景很常见
  for (const rel of cleanFiles) {
    if (full.includes(`b/${rel}`)) continue;
    const abs = path.join(absRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const added = await run('git', ['diff', '--no-index', '--no-color', '--unified=3', '--', '/dev/null', rel], absRoot, 8000);
    // git diff --no-index 在“有差异”时退出码为 1，但 stdout 就是需要的 diff
    if (added.out.trim()) full += `\n${added.out}`;
  }
  const truncated = Buffer.byteLength(full, 'utf8') > maxBytes;
  const diff = truncated ? full.slice(0, maxBytes) : full;
  return {
    ok: true, mode: 'git', diff, truncated,
    note: truncated ? `diff 超过 ${Math.round(maxBytes / 1024)}KB，已截断` : null,
  };
}

/**
 * 取「这一次实现任务改动了哪些文件」。
 *
 * git 优先：base..HEAD 的提交 + 工作区未提交改动
 * 非 git 降级：mtime 晚于任务开始时间的文件（标注 mode='mtime'）
 */
export async function collectTaskChanges({ root, baseCommit, startedAt, devDirs = ['dev', 'test'] } = {}) {
  const absRoot = path.resolve(root);
  const isUnderDevDir = (rel) => devDirs.some((d) => rel === d || rel.startsWith(`${d}/`));
  const clean = (list) => [...new Set(list)]
    .map((p) => String(p).trim().replace(/\\/g, '/'))
    .filter((p) => p && !p.startsWith('..') && !path.isAbsolute(p))
    .filter(isUnderDevDir);

  const hasGit = fs.existsSync(path.join(absRoot, '.git'));
  if (hasGit) {
    const files = [];
    const stats = new Map();   // relPath -> { additions, deletions, status }
    // 增删行数：审核人要知道"改了多少"，只知道文件名不够
    // 相对基线比较工作区（包含已提交和未提交改动），才能覆盖编码任务本轮产出
    const numstatArgs = baseCommit ? ['diff', '--numstat', baseCommit] : ['diff', '--numstat', 'HEAD'];
    const numstat = await run('git', numstatArgs, absRoot);
    if (numstat.ok) {
      for (const line of numstat.out.split('\n')) {
        const [add, del, rel] = line.split('\t');
        if (!rel) continue;
        stats.set(rel.trim().replace(/\\/g, '/'), {
          additions: Number(add) || 0, deletions: Number(del) || 0, status: 'modified',
        });
      }
    }
    if (baseCommit) {
      const diff = await run('git', ['diff', '--name-only', baseCommit], absRoot);
      if (diff.ok) files.push(...diff.out.split('\n'));
    }
    const status = await run('git', ['status', '--porcelain'], absRoot);
    if (status.ok) {
      for (const line of status.out.split('\n')) {
        const rel = line.slice(3).trim();
        if (rel) {
          files.push(rel);
          const flag = line.slice(0, 2).trim();
          const key = rel.replace(/\\/g, '/');
          const prev = stats.get(key) ?? { additions: 0, deletions: 0, status: 'modified' };
          stats.set(key, {
            ...prev,
            status: flag.includes('A') || flag === '??' ? 'added' : flag.includes('D') ? 'deleted' : prev.status,
          });
        }
      }
    }
    const cleanFiles = clean(files);
    return {
      mode: 'git',
      files: cleanFiles,
      details: cleanFiles.map((rel) => ({ relPath: rel, ...(stats.get(rel) ?? { additions: 0, deletions: 0, status: 'modified' }) })),
      note: baseCommit ? null : '任务未记录基线 commit，仅取工作区改动',
    };
  }

  // 非 git：按修改时间推断
  const cutoff = startedAt ? new Date(startedAt).getTime() : 0;
  const found = [];
  const walk = (dir, depth = 0) => {
    if (depth > 6 || found.length > 500) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (['node_modules', '.git', 'dist', 'build', 'coverage'].includes(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { walk(abs, depth + 1); continue; }
      try {
        const st = fs.statSync(abs);
        if (st.mtimeMs >= cutoff) found.push(path.relative(absRoot, abs).split(path.sep).join('/'));
      } catch { /* 忽略读失败 */ }
    }
  };
  for (const d of devDirs) walk(path.join(absRoot, d));
  const cleanMtime = clean(found);
  return {
    mode: 'mtime',
    files: cleanMtime,
    details: cleanMtime.map((rel) => ({ relPath: rel, additions: null, deletions: null, status: 'modified' })),
    note: '非 git 仓库，按文件修改时间推断改动',
  };
}

/** AR 描述哈希：标题 + 验收标准 + 设计说明 */
export function arHashOf(requirement) {
  const text = [requirement?.title ?? '', requirement?.acceptance ?? '', requirement?.design ?? ''].join('\n');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 关联文件的合并哈希：按路径排序后逐个计算再拼 */
export async function filesHashOf({ root, relPaths = [], maxFiles = 200 } = {}) {
  const list = [...new Set(relPaths)].sort().slice(0, maxFiles);
  const parts = [];
  for (const rel of list) {
    const abs = path.join(root, rel);
    try {
      const h = await sha256File(abs);
      parts.push(`${rel}:${h}`);
    } catch {
      parts.push(`${rel}:MISSING`);
    }
  }
  return crypto.createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
}

/**
 * 判定实现状态（纯函数，读时计算）。
 *
 * links 为空 → unimplemented
 * 有链接但基线哈希与当前不一致 → needs_review（并说明是哪边变了）
 * 一致 → implemented
 * 智能体判过 mismatched → drifted
 */
export function judgeImplementation({ links = [], impl = null, arHash, filesHash } = {}) {
  if (!links.length) {
    return { status: 'unimplemented', reason: '还没有关联任何代码文件' };
  }
  if (impl?.aiVerdict === 'mismatched') {
    return { status: 'drifted', reason: impl.aiReason || '智能体判定实现与描述不匹配' };
  }
  if (!impl?.checkedAt) {
    return { status: 'needs_review', reason: '尚未确认过实现与描述是否一致' };
  }
  const arChanged = impl.arHash && impl.arHash !== arHash;
  const filesChanged = impl.filesHash && impl.filesHash !== filesHash;
  if (arChanged && filesChanged) return { status: 'needs_review', reason: 'AR 描述与关联代码都已变更' };
  if (arChanged) return { status: 'needs_review', reason: 'AR 描述已变更，需确认代码是否仍然匹配' };
  if (filesChanged) return { status: 'needs_review', reason: '关联代码已变更，需确认是否仍满足 AR' };
  const missing = (impl.missingFiles ?? 0);
  if (missing) return { status: 'needs_review', reason: `有 ${missing} 个关联文件已不存在` };
  return { status: 'implemented', reason: '实现与描述一致（参考上次确认）' };
}

const STATUS_LABEL = {
  unimplemented: '未实现',
  implemented: '已实现',
  needs_review: '待复核',
  drifted: '有差异',
};

export function statusLabel(s) {
  return STATUS_LABEL[s] ?? s;
}

/**
 * 给智能体分析的候选文件：只给路径 + 前若干行，控制上下文体积。
 * 优先挑与 AR 标题/验收标准关键词命中的文件，没有命中就取最近的几个。
 */
export function pickCandidateFiles({ root, relPaths = [], ar = {}, maxFiles = 24, headLines = 30 } = {}) {
  const keywords = `${ar.title ?? ''} ${ar.acceptance ?? ''}`
    .toLowerCase()
    .split(/[^\w\u4e00-\u9fa5]+/)
    .filter((w) => w.length >= 2);
  const scored = relPaths.map((rel) => {
    const lower = rel.toLowerCase();
    const score = keywords.reduce((n, k) => n + (lower.includes(k) ? 1 : 0), 0);
    return { rel, score };
  }).sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));

  const picked = scored.slice(0, maxFiles).map(({ rel }) => {
    const abs = path.join(root, rel);
    let head = '';
    try {
      const text = fs.readFileSync(abs, 'utf8');
      head = text.split('\n').slice(0, headLines).join('\n');
      if (text.length > 4000) head = head.slice(0, 4000);
    } catch {
      head = '(读取失败)';
    }
    return { relPath: rel, head };
  });
  return { files: picked, keywords, totalCandidates: relPaths.length };
}

/** 给智能体的提示词：判断实现与描述是否匹配 */
export function buildAnalyzePrompt({ ar, requirementChain, files }) {
  const chain = (requirementChain ?? []).map((r) => `${r.id}（${r.level}）：${r.title}`).join('\n');
  const fileBlocks = files.map((f) => `### ${f.relPath}\n\`\`\`\n${f.head}\n\`\`\``).join('\n\n');
  return `你是代码审计员。下面是一条 AR（分配需求，功能模块级）需求，以及候选代码文件的开头片段。
请判断：**这些代码是否真的实现了这条 AR**，并指出哪些文件是它的实现。

要求：
- verdict 三选一：matched（明确实现）/ partial（部分实现）/ mismatched（看不出实现或明显不符）
- reason 说清楚依据：命中了哪些函数/逻辑，缺了什么
- suggestFiles 只列你认定属于该 AR 实现的文件路径（必须是候选列表里的）
- 宁缺毋滥：看不出就判 partial 或 mismatched，不要凑数

只输出 JSON，不要解释文字、不要 Markdown 围栏：
{"verdict":"partial","reason":"…","suggestFiles":["dev/src/x.js"]}

需求链路：
${chain || '（无）'}

目标 AR：${ar.id} ${ar.title}
验收标准：${ar.acceptance ?? '（未填）'}
设计说明：${ar.design ?? '（未填）'}

候选代码文件（共 ${files.length} 个）：
${fileBlocks}`;
}

/** 解析智能体分析结果 */
export function parseAnalyzeResult(raw) {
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
  const verdict = String(obj?.verdict ?? '').trim().toLowerCase();
  if (!['matched', 'partial', 'mismatched'].includes(verdict)) {
    return { ok: false, error: `verdict 不合法：${obj?.verdict}` };
  }
  const files = Array.isArray(obj?.suggestFiles)
    ? obj.suggestFiles.map((s) => String(s).trim().replace(/\\/g, '/')).filter(Boolean)
    : [];
  return {
    ok: true, verdict, reason: String(obj?.reason ?? '').trim() || null,
    suggestFiles: files,
  };
}
