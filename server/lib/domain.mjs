/**
 * 领域服务：把 platform 内核（模板/状态机/门禁/需求树/风险/问题/指标）包装成 Web 服务可调的操作。
 *
 * 这里不碰 HTTP，只做"输入的语义校验 + 内核调用 + 落库"，方便单测。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { splitMarkdown, parseKnowledgeJson, buildKnowledgePrompt, normalizeTitle } from './knowledge-gen.mjs';
import { ensureTaskWorkspace as ensureExecutionWorkspace, resolveTaskWorkspace, workspaceInfoForTask } from './execution/workspace.mjs';
import {
  parseOutputJson, validateOutputs, buildDiscussionDigest, buildOutputExtractPrompt,
  parseStructuredOutputsFromDocs,
} from './task-output.mjs';
import { scanWorkspaceMarkdown } from './doc-files.mjs';
import {
  validateWorkspacePath, detectKind, normalizeCategories, scanWorkspace,
  collectDeliveryFiles, gitHead, diffSnapshots, DEFAULT_CATEGORIES,
} from './workspace.mjs';
import {
  docMetaForLevel, docMetaForTask, buildDocPrompt, parseDocResult, diffLines, MAX_DOC_BYTES,
} from './doc-type.mjs';
import {
  createBatchJob, batchSummary, batchView, finalizeBatch, BATCH_RETENTION_MS,
} from './batch.mjs';
import {
  collectTaskChanges, readGitHead, collectTaskDiff, arHashOf, filesHashOf, judgeImplementation, statusLabel,
  pickCandidateFiles, buildAnalyzePrompt, parseAnalyzeResult,
} from './code-link.mjs';
import { parseYaml } from '../../platform/src/yaml-lite.mjs';
import { validateTemplate, validateTemplates } from '../../platform/src/template-schema.mjs';
import { createRun as newRun, transition, canTransition } from '../../platform/src/run-state.mjs';
import { decide } from '../../platform/src/gate.mjs';
import { createMemoryStore } from '../../platform/src/store.mjs';
import { createSqliteStore } from '../../platform/src/store-sqlite.mjs';
import * as REQ from '../../platform/src/requirements.mjs';
import { LEVELS, LEGACY_LEVELS, checkPlacement, nextId, treeFromRecords } from '../../platform/src/requirements-adapter.mjs';
import { execute, resolveBin, makeCommand } from './engine/runtime.mjs';
import { scanSkillDirectories } from './skill-scan.mjs';
import { evaluateStageGate, GATES } from '../../platform/src/stage-gate.mjs';
import { validateRisk, riskView, summarizeRisks, RISK_CATEGORIES, RISK_STATUSES, RISK_STRATEGIES } from '../../platform/src/risk.mjs';
import {
  validateIssue, issueView, summarizeIssues, canTransitionIssue,
  SEVERITIES, ISSUE_STATUSES, ISSUE_SOURCES,
} from '../../platform/src/issue.mjs';
import { escalationsFor } from '../../platform/src/findings.mjs';
import { aggregateDashboard } from '../../platform/src/metrics.mjs';
import { summarize as summarizePolicy, PRESET_RULES } from '../../platform/src/policy.mjs';

export class DomainError extends Error {
  constructor(message, status = 400, detail) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.detail = detail;
  }
}

export function createDomain({
  dbPath, templatesDir, store: injected, executors, workspaceRoot, worktreeRoot, multica, engine, engineFactory,
  executorBins = {}, taskTimeoutMs = 0, turnIdleTimeoutMs = 15 * 60 * 1000,
} = {}) {
  const resolvedWorktreeRoot = path.resolve(worktreeRoot ?? path.join(os.tmpdir(), 'rdp-worktrees'));
  // 一轮讨论的上限：0 表示不限制（批量大工程可能跑很久）。项目级可覆盖。
  const turnTimeoutMs = Number(taskTimeoutMs) > 0 ? Number(taskTimeoutMs) : 0;
  // 空闲看门狗：总时长仍不限；连续这么久没有任何输出才判定卡死。0 表示关闭。
  const idleTimeoutMs = Number(turnIdleTimeoutMs) > 0 ? Number(turnIdleTimeoutMs) : 0;
  const store = injected ?? (dbPath ? createSqliteStore({ file: dbPath }) : createMemoryStore());
  // 引擎需要 store，所以支持传入工厂而不是实例
  const engineRef = engine ?? (engineFactory ? engineFactory(store) : null);
  // 作业结束 → 回写需求（评论 + 阶段自动推进）
  if (engineRef && typeof engineRef.setFinishHook === 'function') {
    engineRef.setFinishHook(recordTaskOutcome);
  }
  const templateCache = new Map();

  /* ---------------- 模板 ---------------- */

  function loadTemplates() {
    if (!templatesDir || !fs.existsSync(templatesDir)) {
      throw new DomainError(`模板目录不存在：${templatesDir}`, 500);
    }
    const files = fs.readdirSync(templatesDir).filter((f) => /\.ya?ml$/.test(f)).sort();
    const entries = files.map((f) => ({ fileName: f, template: parseYaml(fs.readFileSync(path.join(templatesDir, f), 'utf8')) }));
    const results = validateTemplates(entries);
    for (const e of entries) {
      if (!results.find((r) => r.fileName === e.fileName)?.errors.length) {
        templateCache.set(`${e.template.id}@${e.template.version}`, e.template);
        store.cacheTemplate(e.template);
      }
    }
    return results;
  }

  function getTemplate(id, version) {
    if (version === undefined || version === null) throw new DomainError('templateVersion 必填', 400);
    const key = `${id}@${Number(version)}`;
    if (!templateCache.has(key)) {
      const t = store.getTemplate?.(id, Number(version));
      if (!t) throw new DomainError(`模板未加载：${key}`, 404);
      templateCache.set(key, t);
    }
    return templateCache.get(key);
  }

  /** 取某模板的最新版本（门禁判定只需要模板定义，不需要指定版本） */
  function latestTemplate(id) {
    const hits = [...templateCache.entries()]
      .filter(([k]) => k.startsWith(`${id}@`))
      .map(([, v]) => v)
      .sort((a, b) => Number(b.version) - Number(a.version));
    if (hits.length) return hits[0];
    const t = store.getLatestTemplate?.(id);
    if (!t) throw new DomainError(`模板未加载：${id}`, 404);
    return t;
  }

  /* ---------------- 需求树 ---------------- */

  /**
   * 展示用编号：内部 id 形如 `PRJ-x#IR-001`，对外只露 `IR-001`。
   * 老数据（没有 # 前缀的）原样返回，兼容不迁移的情况。
   */
  /**
   * 把「IR-001」这种展示编号解析成内部 id。
   * 内部 id 形如 PROJ#IR-001；短编号在全库唯一时直接接受，多项目重名则要求用完整编号。
   */
  function resolveRequirementId(input) {
    const s = String(input ?? '').trim();
    if (!s || s.includes('~')) return s;
    if (!/^(RR|CR|OR|IR|SR|AR)-\d+$/.test(s)) return s;
    const hits = store.listRequirements().filter((r) => r.id.endsWith(`~${s}`));
    if (hits.length === 1) return hits[0].id;
    if (hits.length > 1) {
      throw new DomainError(`${s} 在多个项目里都存在，请用完整编号（如 ${hits[0].id}）`, 409);
    }
    return s;
  }

  /**
   * 每条需求的「当前责任人」。
   *
   * 优先级：最近一次派发出去的作业的指派人 → 需求自身的 owner → 项目经理。
   * 未派发的需求默认显示项目经理（他是这件事的最终负责人）。
   */
  /**
   * 某条需求的「作业责任人」：项目经理之外，只有这些人能开展作业。
   * 来源优先级和责任人列一致：已派发作业的指派人 → 需求 owner → 项目经理。
   */
  function requirementWorkers(requirementId) {
    const req = store.listRequirements().find((r) => r.id === requirementId);
    if (!req) return [];
    const map = currentOwnerMap(req.projectId);
    return map.get(req.id)?.ownerNames ?? [];
  }

  /** 谁能在这条需求上开展作业：项目经理、admin、或该需求的责任人本人 */
  function canWorkOnRequirement(user, requirementId) {
    if (!user) return false;
    const req = store.listRequirements().find((r) => r.id === requirementId);
    if (!req) return false;
    if (isAdmin(user)) return true;
    // 注意：这里用「严格的项目经理」而不是宽泛的管理角色
    // 需求经理(req_manager)/系统工程师(se) 能管理需求，但"开展作业"是责任人的事
    if (isStrictProjectManager(user, req.projectId)) return true;
    return requirementWorkers(req.id).includes(user.username);
  }

  /**
   * 严格的项目经理：admin / 项目 manager 字段本人 / 项目角色恰为 pm。
   * 和 isProjectManager 的区别：后者把 req_manager 等管理角色也算进来（用于"能不能管需求"），
   * 前者只认真正意义上的项目经理（用于"能不能开展作业"）。
   */
  function isStrictProjectManager(user, projectId) {
    if (!user) return false;
    if (isAdmin(user)) return true;
    const project = store.getProject(projectId);
    if (!project) return false;
    if (project.manager && project.manager === user.username) return true;
    const mine = store.membershipsOf(user.username).filter((m) => m.projectId === projectId);
    if (!mine.length) return user.role === 'pm';
    return mine.some((m) => m.role === 'pm');
  }

  function assertCanWork(user, requirementId, { action = '开展作业' } = {}) {
    if (!canWorkOnRequirement(user, requirementId)) {
      const req = store.listRequirements().find((r) => r.id === requirementId);
      const who = req ? requirementWorkers(req.id) : [];
      throw new DomainError(
        `只有项目经理或该需求的责任人才能${action}${who.length ? `（当前责任人：${who.join('、')}）` : ''}`,
        403,
      );
    }
  }

  function groupAssignees(list = []) {
    const byTask = new Map();
    for (const a of list) {
      if (!byTask.has(a.taskId)) byTask.set(a.taskId, []);
      byTask.get(a.taskId).push(a);
    }
    return byTask;
  }

  /**
   * 每条需求的当前责任人。
   *
   * preloaded 可传已读好的 requirements / tasks / assigneesByTask，避免列表接口重复全量查询。
   * 优先级不变：最近作业指派人 → 需求 owner → 项目经理。
   */
  function currentOwnerMap(projectId, preloaded = {}) {
    const project = projectId ? store.getProject(projectId) : null;
    const manager = project?.manager ?? null;
    // 每个需求取"最新一次作业"的指派人
    const tasks = preloaded.tasks ?? store.listTasks(projectId);
    const all = preloaded.requirements ?? store.listRequirements(projectId);
    const byTask = preloaded.assigneesByTask ?? groupAssignees(preloaded.assignees ?? store.listAllAssignees());
    const latestTask = new Map();
    for (const task of tasks) {
      if (!task.requirementId) continue;
      const cur = latestTask.get(task.requirementId);
      const at = String(task.createdAt ?? '');
      if (!cur || at > String(cur.createdAt ?? '')) latestTask.set(task.requirementId, task);
    }
    const out = new Map();
    for (const r of all) {
      const task = latestTask.get(r.id);
      const assignees = task ? (byTask.get(task.id) ?? []).map((a) => a.userName) : [];
      if (assignees.length) {
        out.set(r.id, { owner: assignees.join('、'), ownerSource: 'task', ownerTaskId: task.id, ownerNames: assignees });
      } else if (r.owner) {
        out.set(r.id, { owner: r.owner, ownerSource: 'requirement', ownerNames: [r.owner] });
      } else if (manager) {
        out.set(r.id, { owner: manager, ownerSource: 'manager', ownerNames: [manager] });
      } else {
        out.set(r.id, { owner: null, ownerSource: 'none', ownerNames: [] });
      }
    }
    return out;
  }

  /**
   * 一次算出「这个用户在这个项目能开展作业的需求集合」。
   * 权限语义与 canWorkOnRequirement 完全一致：admin / 严格 PM 全项目可作业；
   * 其余人只有自己是该需求责任人（最新作业指派人 → owner → 经理）才可作业。
   */
  function buildWorkAccess(user, projectId, preloaded = {}) {
    if (!user) return { all: false, ids: new Set() };
    if (isAdmin(user) || isStrictProjectManager(user, projectId)) return { all: true, ids: null };
    const owners = preloaded.owners ?? currentOwnerMap(projectId, preloaded);
    const ids = new Set();
    for (const [id, info] of owners) {
      if ((info.ownerNames ?? []).includes(user.username)) ids.add(id);
    }
    return { all: false, ids };
  }

  function hasWorkAccess(access, requirementId) {
    return Boolean(access && (access.all || access.ids.has(requirementId)));
  }

  /* ---------------- 需求状态机：按子级/AR 审核/测试自动推导 ---------------- */

  const WORKFLOW_LABEL = {
    demand_discussion: '需求讨论',
    demand_analysis: '需求分析',
    customer_analysis: '客户需求分析',
    system_design: '系统设计',
    functional_design: '功能设计',
    coding: '编码实现',
    testing: '测试',
    done: '完成',
  };
  const LEVEL_INITIAL_STATUS = {
    RR: 'customer_analysis',
    // 旧模型层级只用于历史数据显示，不参与新流程
    CR: 'demand_discussion',
    OR: 'demand_analysis',
    IR: 'system_design',
    SR: 'functional_design',
    AR: 'functional_design',
  };

  /** AR 软件实现设计任务审核通过，才允许进入编码阶段 */
  function arDesignApproved(requirementId) {
    return store.listTasks().some((t) =>
      t.requirementId === requirementId && t.kind === 'ar-design'
      && t.state === 'done' && t.reviewState === 'approved');
  }

  /**
   * 自动推导每条需求的状态。
   * - RR/IR：没有下一层 → 本层分析/设计状态；生成下一层 → 完成；
   * - SR：没有 AR → 功能设计；AR 未完成功能设计 → 功能设计；全部完成功能设计 → 编码实现；AR 全部到测试/完成 → 测试；
   * - AR：功能设计未通过 → 功能设计；功能设计通过 → 编码实现；编码审核通过 → 测试；标记测试通过 → 完成；
   * - 卷积：全下级进入测试/完成 → 父级测试；全下级完成 → 父级完成。
   * 内部 stage 区分「设计阶段完成(1)」与「全链路完成(4)」，避免把阶段完成误当测试通过。
   */
  function computeWorkflowStatuses(projectId, preloaded = {}) {
    const requirements = (preloaded.requirements ?? store.listRequirements(projectId))
      .filter((r) => !r.deletedAt);
    const tasks = preloaded.tasks ?? store.listTasks(projectId);
    const byId = new Map(requirements.map((r) => [r.id, r]));
    const childrenOf = new Map();
    for (const r of requirements) {
      if (!r.parentId || !byId.has(r.parentId)) continue;
      if (!childrenOf.has(r.parentId)) childrenOf.set(r.parentId, []);
      childrenOf.get(r.parentId).push(r.id);
    }
    const arDesignApprovedIds = new Set();
    const arCodeApprovedIds = new Set();
    const legacyArActiveIds = new Set();
    for (const t of tasks) {
      if (!t.requirementId) continue;
      if (byId.get(t.requirementId)?.level !== 'AR') continue;
      const approved = t.state === 'done' && t.reviewState === 'approved';
      if (t.kind === 'ar-design') {
        if (approved) arDesignApprovedIds.add(t.requirementId);
      } else if (t.kind === 'ar-code' || !t.kind) {
        if (approved) arCodeApprovedIds.add(t.requirementId);
        else if (!t.kind && !['done', 'cancelled'].includes(t.state)) legacyArActiveIds.add(t.requirementId);
      }
    }
    const memo = new Map();
    const leafMemo = new Map();
    const visiting = new Set();
    const allLeavesAreAr = (id) => {
      if (leafMemo.has(id)) return leafMemo.get(id);
      const kids = childrenOf.get(id) ?? [];
      const result = kids.length
        ? kids.every(allLeavesAreAr)
        : (byId.get(id)?.level === 'AR');
      leafMemo.set(id, result);
      return result;
    };
    const calc = (id) => {
      if (memo.has(id)) return memo.get(id);
      if (visiting.has(id)) return { code: 'done', label: '完成', stage: 1 };
      visiting.add(id);
      const r = byId.get(id);
      let res;
      if (!r) {
        res = { code: 'demand_discussion', stage: 0 };
      } else if (r.level === 'AR') {
        if (r.testPassedAt) res = { code: 'done', stage: 4 };
        else if (arCodeApprovedIds.has(r.id)) res = { code: 'testing', stage: 3 };
        else if (arDesignApprovedIds.has(r.id)) res = { code: 'coding', stage: 2 };
        else if (legacyArActiveIds.has(r.id)) res = { code: 'coding', stage: 2 };
        else res = { code: 'functional_design', stage: 1 };
      } else {
        const kids = childrenOf.get(id) ?? [];
        if (!kids.length) {
          res = { code: LEVEL_INITIAL_STATUS[r.level] ?? 'demand_discussion', stage: 0 };
        } else {
          const states = kids.map(calc);
          const allDone = states.every((s) => s.stage >= 4);
          const allTested = states.every((s) => s.stage >= 3);
          if (allDone) res = { code: 'done', stage: 4 };
          else if (allTested) res = { code: 'testing', stage: 3 };
          else if (r.level === 'SR') res = states.every((s) => s.stage >= 2)
            ? { code: 'coding', stage: 2 }
            : { code: 'functional_design', stage: 1 };
          // 任意 xR：所有下级分支都已生成到 AR 且完成功能设计 → 当前处于编码实现/开发态
          else if (allLeavesAreAr(id)) res = states.every((s) => s.stage >= 2)
            ? { code: 'coding', stage: 2 }
            : { code: 'functional_design', stage: 1 };
          else res = { code: 'done', stage: 1 };
        }
      }
      res = { ...res, label: WORKFLOW_LABEL[res.code] ?? res.code };
      visiting.delete(id);
      memo.set(id, res);
      return res;
    };
    for (const r of requirements) calc(r.id);
    return memo;
  }

  function withWorkflow(r, wfMap) {
    const w = wfMap?.get(r.id);
    return {
      ...r,
      workflowStatus: w?.code ?? null,
      workflowLabel: w?.label ?? null,
      workflowStage: w?.stage ?? null,
    };
  }

  function requirementCode(id) {
    const s = String(id ?? '');
    const i = s.indexOf('~');
    return i >= 0 ? s.slice(i + 1) : s;
  }

  function tree(projectId) {
    const requirements = store.listRequirements(projectId);
    const runs = store.listRuns()
      .filter((r) => !projectId || r.projectId === projectId)
      .map((r) => ({ runId: r.id, requirementId: r.requirementId, templateId: r.templateId, pr: store.getLatestPr(r.id)?.number ?? null }));
    return treeFromRecords({ project: { id: projectId ?? 'ALL' }, requirements, runs });
  }

  function listRequirements(projectId) {
    const t = tree(projectId);
    const ids = new Set([...t.items.keys()]);
    // 软删除的需求不在树上出现，但历史仍在库里（明细里可查）
    // code = 展示用编号（项目内序号）；内部 id 带项目前缀以保证主键唯一
    // 复用刚建好的树节点，少一次全量需求读；指派人一次批量读（不再是每条最新任务 N+1）
    const allTreeReqs = [...t.items.values()];
    const projectTasks = store.listTasks(projectId);
    const owners = currentOwnerMap(projectId, { requirements: allTreeReqs, tasks: projectTasks });
    const wfMap = computeWorkflowStatuses(projectId, { requirements: allTreeReqs, tasks: projectTasks });
    const withCode = (r) => {
      const w = withWorkflow(r, wfMap);
      return { ...w, code: requirementCode(r.id), ...(owners.get(r.id) ?? {}) };
    };
    const alive = [...t.items.values()].filter((r) => !r.deletedAt).map(withCode);
    const aliveIds = new Set(alive.map((r) => r.id));
    // 只返回本项目内的边：跨项目的边是数据错误，不往外漏
    const links = store.listLinks()
      .filter((l) => aliveIds.has(l.src) && aliveIds.has(l.dst))
      .map((l) => ({ src: l.src, dst: l.dst, kind: l.kind }));
    return {
      requirements: alive,
      links,
      rollup: REQ.rollup(t),
      problems: REQ.validateTree(t),
    };
  }

  /**
   * 关联边：除了"父需求"这条主从关系，需求之间还需要横向映射。
   * 典型场景：一个 IR（初始需求）同时服务多个 RR（原始需求）——
   * 树只能表达一个父，映射必须用边来表达。
   */
  const LINK_PAIRS = [
    ['RR', 'IR'], ['IR', 'SR'], ['SR', 'AR'],
  ];
  // 表上有 CHECK 约束，非法 kind 会被静默丢弃——所以这里先挡一道
  const LINK_KINDS = ['derives', 'verifies', 'implements'];

  function addRequirementLink(srcId, { to, kind = 'derives' } = {}) {
    srcId = resolveRequirementId(srcId);
    if (!LINK_KINDS.includes(kind)) throw new DomainError(`kind 只支持 ${LINK_KINDS.join(' / ')}`, 400);
    const all = store.listRequirements();
    const src = all.find((r) => r.id === srcId);
    const dst = all.find((r) => r.id === to);
    if (!src) throw new DomainError(`需求不存在：${srcId}`, 404);
    if (!dst) throw new DomainError(`目标需求不存在：${to}`, 404);
    if (src.projectId !== dst.projectId) throw new DomainError('不能跨项目建立关联', 400);
    if (src.id === dst.id) throw new DomainError('不能关联自己', 400);
    if (isLegacyRootedRequirement(src) || isLegacyRootedRequirement(dst)) {
      throw new DomainError('旧模型需求（CR/OR 根）不参与新模型关联', 400);
    }

    const pair = [src.level, dst.level].sort();
    const ok = LINK_PAIRS.some(([a, b]) => [a, b].sort().join() === pair.join());
    if (!ok) {
      throw new DomainError(`只允许相邻层关联：${LINK_PAIRS.map((p) => p.join('↔')).join('、')}；收到 ${src.level}↔${dst.level}`, 400);
    }

    const before = store.listLinks().filter((l) => l.src === src.id && l.dst === dst.id && l.kind === kind);
    store.addLink({ src: src.id, dst: dst.id, kind, createdAt: new Date().toISOString() });
    return { link: { src: src.id, dst: dst.id, kind }, created: before.length === 0 };
  }

  /* ---------------- 需求的增删改 + 明细（追溯用） ---------------- */

  /* ---------------- 项目 ---------------- */

  /* ---------------- 知识库 / 技能库 ---------------- */

  const KNOWLEDGE_TYPES = ['standard', 'code_fact', 'lesson', 'domain'];
  const KNOWLEDGE_TYPE_LABEL = { standard: '规范标准', code_fact: '代码事实', lesson: '经验教训', domain: '领域知识' };
  const SKILL_TOOLS = ['fs', 'shell', 'git', 'lsp', 'web'];
  const UPLOAD_DIR = path.join(path.dirname(dbPath ?? ''), 'uploads');

  function uploadsDir() {
    const dir = UPLOAD_DIR || path.join(process.cwd(), 'data', 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function listKnowledge(projectId, { includeDeleted = false } = {}) {
    const src = includeDeleted ? store.listDeletedKnowledge(projectId) : store.listKnowledge(projectId);
    return src.map((k) => ({
      ...k,
      // 列表不带正文，避免一次拉几百 KB
      content: k.content ? `${k.content.slice(0, 120)}${k.content.length > 120 ? '…' : ''}` : null,
      typeLabel: KNOWLEDGE_TYPE_LABEL[k.type] ?? k.type,
    }));
  }

  function createKnowledge({ title, type, scope, content, tags, projectId, by } = {}) {
    const name = String(title ?? '').trim();
    if (!name) throw new DomainError('知识标题必填', 400);
    if (!KNOWLEDGE_TYPES.includes(type ?? 'standard')) throw new DomainError(`type 只支持 ${KNOWLEDGE_TYPES.join(' / ')}`, 400);
    if (!String(content ?? '').trim()) throw new DomainError('知识正文不能为空', 400);
    const id = `kb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return store.putKnowledge({
      id, projectId: projectId ?? null, type: type ?? 'standard', scope: scope ?? 'org',
      title: name, content: String(content), tags: tags ?? [],
      uploadedBy: by ?? null, status: 'active', createdAt: new Date().toISOString(),
    });
  }

  /**
   * 上传文件：前端读成 base64 传上来（零依赖、限 5MB），落盘后登记一条知识。
   * 只接受文本类（md/txt/json/yaml/csv）——二进制（pdf/docx）先拒绝，避免存了却读不出内容。
   */
  const TEXT_MIME = /^(text\/|application\/(json|yaml|x-yaml|xml|javascript|typescript))/i;
  const TEXT_EXT = /\.(md|markdown|txt|json|ya?ml|csv|log|ts|js|mjs|py|java|go|sql)$/i;

  function uploadKnowledge({ title, fileName, mime, dataBase64, type, scope, tags, projectId, by } = {}) {
    const fname = String(fileName ?? '').trim();
    if (!fname) throw new DomainError('文件名必填', 400);
    if (!TEXT_EXT.test(fname) && !TEXT_MIME.test(String(mime ?? ''))) {
      throw new DomainError('目前只支持文本类文件（md / txt / json / yaml / csv / 代码）；PDF/Word 请先转文本再上传', 400);
    }
    const raw = String(dataBase64 ?? '');
    if (!raw) throw new DomainError('文件内容为空', 400);
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length) throw new DomainError('文件内容为空或不是合法 base64', 400);
    if (buf.length > 5 * 1024 * 1024) throw new DomainError('文件超过 5MB，请拆分或改用文本条目', 413);

    const id = `kb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const safe = fname.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 80);
    const dir = uploadsDir();
    const filePath = path.join(dir, `${id}-${safe}`);
    fs.writeFileSync(filePath, buf);

    return store.putKnowledge({
      id, projectId: projectId ?? null, type: type ?? 'standard', scope: scope ?? 'org',
      title: String(title ?? '').trim() || fname, content: buf.toString('utf8').slice(0, 20000),
      fileName: fname, filePath, fileSize: buf.length, mime: mime ?? 'text/plain',
      tags: tags ?? [], uploadedBy: by ?? null, status: 'active', createdAt: new Date().toISOString(),
    });
  }

  function getKnowledge(id) {
    const k = store.getKnowledge(id);
    if (!k) throw new DomainError(`知识条目不存在：${id}`, 404);
    return k;
  }

  function updateKnowledge(id, patch = {}) {
    const cur = getKnowledge(id);
    const next = { ...cur };
    if ('title' in patch) {
      const v = String(patch.title ?? '').trim();
      if (!v) throw new DomainError('标题不能为空', 400);
      next.title = v;
    }
    if ('content' in patch) next.content = String(patch.content ?? '');
    if ('type' in patch) {
      if (!KNOWLEDGE_TYPES.includes(patch.type)) throw new DomainError(`type 只支持 ${KNOWLEDGE_TYPES.join(' / ')}`, 400);
      next.type = patch.type;
    }
    if ('tags' in patch) next.tags = Array.isArray(patch.tags) ? patch.tags : [];
    if ('status' in patch) next.status = patch.status;
    next.updatedAt = new Date().toISOString();
    return store.putKnowledge(next);
  }

  /** 软删除：知识是资产，误删代价大。进回收站，可恢复。 */
  function deleteKnowledge(id) {
    const cur = store.getKnowledge(id);
    if (!cur) throw new DomainError(`知识不存在：${id}`, 404);
    if (cur.deletedAt) return { id, deleted: true, alreadyDeleted: true };
    store.softDeleteKnowledge(id);
    return { id, deleted: true, soft: true };
  }

  function batchDeleteKnowledge(ids = []) {
    const list = [...new Set((ids ?? []).map(String))];
    if (!list.length) throw new DomainError('没有选中任何条目', 400);
    const deleted = [];
    const missing = [];
    for (const id of list) {
      const cur = store.getKnowledge(id);
      if (!cur) { missing.push(id); continue; }
      if (cur.deletedAt) { deleted.push(id); continue; }
      store.softDeleteKnowledge(id);
      deleted.push(id);
    }
    return { deleted: deleted.length, ids: deleted, missing };
  }

  function batchRestoreKnowledge(ids = []) {
    const list = [...new Set((ids ?? []).map(String))];
    if (!list.length) throw new DomainError('没有选中任何条目', 400);
    const restored = [];
    const missing = [];
    for (const id of list) {
      const cur = store.getKnowledge(id);
      if (!cur) { missing.push(id); continue; }
      store.restoreKnowledge(id);
      restored.push(id);
    }
    return { restored: restored.length, ids: restored, missing };
  }

  /**
   * 选智能体：优先项目内的，没有就用全局的（智能体本身不绑项目时也能用）。
   * 之前这里只看项目内，导致「刚建的项目没智能体 → 分析/抽取直接报没有可用智能体」。
   */
  function pickAgent(projectId, agentId) {
    const all = store.listAgents().filter((a) => a.enabled && !a.deletedAt);
    if (agentId) return all.find((a) => a.id === agentId) ?? null;
    return all.find((a) => a.projectId === projectId) ?? all[0] ?? null;
  }

  /**
   * AR 软件实现设计审核通过后自动启动编码作业：优先用代码开发类智能体，
   * 没有再回退到原设计任务使用的智能体。不要沿用设计批次的技能（如 sr-functional-design），
   * 编码阶段由 AR_CODE playbook 约束“只写代码和测试用例代码”。
   */
  function pickArCodeAgent(task, projectId) {
    const agents = store.listAgents().filter((a) => a.enabled && !a.deletedAt);
    const isCodeAgent = (a) => /代码|代码开发|代码实现|研发/i.test(`${a.name ?? ''} ${a.systemPrompt ?? ''}`);
    const candidates = agents.filter(isCodeAgent);
    return candidates.find((a) => a.projectId === projectId)
      ?? candidates.find((a) => a.id === task.agentId)
      ?? candidates[0]
      ?? agents.find((a) => a.id === task.agentId)
      ?? pickAgent(projectId);
  }
  /* ---------------- 知识生成：.md → 智能体抽取 → 预览 → 导入 ---------------- */

  /* ---------------- 分级产出：IR→SR、SR→AR、AR→代码 ---------------- */

  /**
   * 每个层级的「讨论」到底在干什么，以及只允许产出什么。
   *
   * 这是流程的主线：一层只往下走一层，不允许越级。
   * RR 讨论 = 客户需求分析 → 客户需求分析文档 + IR 清单（一个 RR 可对应多条 IR）；
   * IR 讨论 = 系统设计 → SR；SR 讨论 = 功能设计 → AR；AR 讨论 = 编码实现 → 代码。
   * AR 是分配需求（可独立测试验收的功能模块），不是函数/字段/按钮级动作。
   */
  const STAGE_PLAYBOOK = {
    RR: {
      activity: '客户需求分析',
      produceLevel: 'IR',
      outputKind: 'list',
      goal: '由需求经理围绕客户的一句话原始需求做多维度澄清，形成客户需求分析文档，并从文档中抽取 IR 清单（一条 RR 可对应多条 IR）',
      forbid: 'SR / AR 一概不要输出——那是系统需求与分配需求环节的工作',
      criteria: '客户需求分析文档必须覆盖：客户一句话诉求、业务背景与问题、角色与场景、业务目标与价值、范围与边界、约束与假设、风险与待确认、成功判据等维度；每条 IR 除标题、责任人外，必须带“详细说明”，详细说明来自当前客户需求分析文档正文，补充标题的业务场景、目标、边界与判据',
      examples: '「老师只能看到本班作业提交情况」→ 一份客户需求分析文档 + 多条 IR（如“班级作业查看权限隔离”“越权访问拦截”等），每条 IR 附详细说明',
    },
    IR: {
      activity: '系统设计',
      produceLevel: 'SR',
      goal: '把初始需求（IR）落成系统级、可测的系统需求（SR）',
      forbid: 'AR 一概不要输出——那是分配需求环节的工作；也不要把 IR 原文换个说法再抄一遍',
      criteria: '每条 SR 必须可测：给定输入、期望输出、边界条件都要写清楚',
      examples: '「列表接口按 classId 隔离，越权返回 403」「权限中间件统一拦截越权访问」',
    },
    SR: {
      activity: '功能设计',
      produceLevel: 'AR',
      goal: '把系统需求（SR）分配到可独立实现、可独立测试验收的功能模块（AR）',
      forbid: '不要再输出 SR——现状已经是 SR 了，往下走一层；也不要把 AR 拆成函数/字段/按钮级动作',
      criteria: '每条 AR 必须是一个可独立测试和验收的功能模块/交付单元，带可执行验收标准（用例通过、接口行为、边界条件等）；不要把单个函数、接口调用、字段、按钮或一次代码改动拆成一条 AR',
      examples: '「音频采集模块（录音、缓冲、异常处理、读缓冲约束）」；不是「写一个语音转文字的调用函数」',
    },
    AR: {
      activity: 'AR 软件实现设计',
      produceLevel: null,
      outputKind: 'design-doc',
      goal: '为这条分配需求（AR，功能模块）形成能直接指导编码的 AR 软件实现设计文档',
      forbid: '不要修改代码；不要输出任何需求条目（RR/IR/SR/AR）；本阶段只写 AR 软件实现设计文档，代码实现由后续编码阶段完成',
      criteria: 'AR 软件实现设计文档必须写清需求背景与目标、实现方案、影响范围与改动文件、接口/数据/流程、实施步骤、测试与自验证计划；必须能直接指导后续编码',
      examples: '只在任务工作目录写 AR 软件实现设计文档 Markdown（如 AR-001_软件实现设计.md）；不要改代码',
    },
    AR_CODE: {
      activity: 'AR 编码实现',
      produceLevel: null,
      outputKind: 'code',
      goal: '严格按已审核通过的 AR 软件实现设计文档生成业务代码和测试用例代码',
      forbid: '不要生成或修改软件实现设计文档；不要输出任何需求条目（RR/IR/SR/AR）；只写代码和测试用例代码；代码变更说明由平台根据代码差异生成',
      criteria: '业务代码与测试用例必须按功能设计落地，能够运行并通过自验证；平台能看出改动文件并完成验证',
      examples: '按 AR-001_软件实现设计.md 实现业务代码、补测试用例代码并自验证；不要重写设计文档',
    },
  };

  /** AR 阶段按任务类型选 playbook：新任务 ar-design/ar-code；历史任务无 kind 按旧编码实现处理 */
  function playbookFor(level, kind) {
    if (level === 'AR') return kind === 'ar-design' ? STAGE_PLAYBOOK.AR : STAGE_PLAYBOOK.AR_CODE;
    return STAGE_PLAYBOOK[level];
  }

  /** 按关联需求层级（及 AR 任务类型）决定这一步能产出什么 */
  function outputPlanFor(level, kind) {
    const p = playbookFor(level, kind);
    if (!p) return null;
    if (!p.produceLevel) return { allowedLevels: [], next: null, playbook: p };
    return { allowedLevels: [p.produceLevel], next: p.produceLevel, playbook: p };
  }

  /** 旧模型（CR/OR 根）只读兼容：新流程入口只允许 RR→IR→SR→AR。 */
  function isLegacyRootedRequirement(req) {
    if (!req) return false;
    const all = store.listRequirements();
    const byId = new Map(all.map((r) => [r.id, r]));
    const seen = new Set();
    let cur = req;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (LEGACY_LEVELS.includes(cur.level)) return true;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return false;
  }

  function assertNewModelRequirement(req, action = '继续处理') {
    if (isLegacyRootedRequirement(req)) {
      throw new DomainError(`这是旧模型需求（CR/OR 根），不能${action}；请从 RR 开始走新流程`, 400);
    }
  }

  /**
   * 一条 AR 作业的代码变更：审核人看到的就是这个。
   * 返回改了哪些文件、每个文件增删多少行、以及基线/当前 commit。
   */
  async function taskCodeChangeData(task) {
    const project = store.getProject(task.projectId);
    const workspace = resolveTaskCwd(task);
    if (!workspace) {
      return { ok: false, error: '该项目还没有绑定操作空间，看不到代码变更', files: [], details: [] };
    }
    const req = task.requirementId
      ? store.listRequirements().find((r) => r.id === task.requirementId)
      : null;
    const cats = project.workspaceCategories ?? DEFAULT_CATEGORIES;
    const devDirs = cats.filter((c) => c.key !== 'design').map((c) => c.dir);
    const changes = await collectTaskChanges({
      root: workspace, baseCommit: task.baseCommit ?? null,
      startedAt: task.startedAt ?? task.createdAt, devDirs,
    });
    const details = changes.details ?? [];
    return {
      ok: true,
      mode: changes.mode,
      note: changes.note,
      workspace,
      workspaceMode: task.workspaceMode ?? null,
      workspaceBranch: task.worktreeBranch ?? null,
      executionBackend: task.executionBackend ?? 'native',
      baseCommit: task.baseCommit ?? null,
      files: changes.files,
      details,
      summary: {
        files: details.length,
        additions: details.reduce((n, d) => n + (d.additions ?? 0), 0),
        deletions: details.reduce((n, d) => n + (d.deletions ?? 0), 0),
      },
      requirement: req ? { id: req.id, code: requirementCode(req.id), title: req.title } : null,
    };
  }

  async function taskCodeChanges(taskId) {
    const task = store.getTask(taskId);
    const data = await taskCodeChangeData(task);
    const docs = task.requirementId ? latestRequirementDocs(task.requirementId) : [];
    const expected = task.kind === 'ar-code' ? 'code-change' : task.kind === 'ar-design' ? 'ar-design' : null;
    const d = expected ? (docs.find((x) => x.docType === expected) ?? null) : (docs[0] ?? null);
    return {
      ...data,
      // AR 软件实现设计任务返回设计文档；编码任务返回代码变更说明
      doc: d ? { version: d.version, docType: d.docType, summary: d.summary, bytes: d.content.length } : null,
    };
  }

  function buildCodeChangeReport(task, req, data, diff) {
    const details = data.details ?? [];
    const isTest = (p) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/i.test(String(p ?? ''));
    const tests = details.filter((d) => isTest(d.relPath));
    const lines = [
      '# 代码变更说明',
      '',
      `> 任务：${task.title}｜AR：${data.requirement?.code ?? requirementCode(req.id)}｜基线：${data.baseCommit ?? '未记录'}｜采集方式：${data.mode === 'git' ? 'git diff' : '按修改时间推断'}`,
    ];
    if (data.note) lines.push(`> ${data.note}`);
    lines.push('', '## 代码修改路径', '');
    if (details.length) {
      lines.push('| 文件路径 | 类型 | 新增 | 删除 |', '|---|---|---|---|');
      for (const d of details) {
        lines.push(`| ${d.relPath} | ${d.status === 'added' ? '新增' : d.status === 'deleted' ? '删除' : '修改'} | ${d.additions ?? '—'} | ${d.deletions ?? '—'} |`);
      }
    } else {
      lines.push('本次未检测到代码文件变更。');
    }
    lines.push('', '## 测试用例代码变更', '');
    if (tests.length) {
      for (const d of tests) lines.push(`- ${d.relPath}（${d.status === 'added' ? '新增' : d.status === 'deleted' ? '删除' : '修改'}，+${d.additions ?? 0}/-${d.deletions ?? 0}）`);
    } else {
      lines.push('本次未检测到测试用例文件变更。');
    }
    lines.push('', '## 与上一版本的差异点', '');
    if (diff?.ok && String(diff.diff ?? '').trim()) {
      lines.push('```diff', String(diff.diff).trimEnd(), '```');
      if (diff.note) lines.push(`\n> ${diff.note}`);
    } else {
      lines.push(diff?.note ?? '没有可展示的行级差异。');
    }
    lines.push('', '## 自验证', '', '编码任务需按 AR 软件实现设计文档完成自验证；平台验证结果与执行记录见任务验证/运行日志。');
    lines.push('', '## 风险与待确认', '', '（由平台按代码变更自动汇总；如有未完成项请在任务中补充）');
    return `${lines.join('\n')}\n`;
  }

  async function ensureCodeChangeDoc(task, { by } = {}) {
    const req = task?.requirementId
      ? store.listRequirements().find((r) => r.id === task.requirementId)
      : null;
    if (!req) throw new DomainError('任务没有关联需求，无法生成代码变更说明', 400);
    if (task.kind !== 'ar-code') throw new DomainError('只有 AR 编码任务可以生成代码变更说明', 400);
    const data = await taskCodeChangeData(task);
    if (!data.ok) throw new DomainError(data.error ?? '无法读取代码变更', 400);
    const diff = await collectTaskDiff({
      root: data.workspace, baseCommit: data.baseCommit, files: data.files, maxBytes: 80000,
    });
    const content = buildCodeChangeReport(task, req, data, diff);
    const latest = listRequirementDocs(req.id).find((d) => d.docType === 'code-change') ?? null;
    if (latest && latest.content === content) return latest;
    return store.putRequirementDoc({
      requirementId: req.id,
      docType: 'code-change',
      title: '代码变更说明',
      content,
      summary: '根据代码差异自动生成',
      sourceKind: 'generated',
      sourceTaskId: task.id,
      createdBy: by ?? null,
    });
  }

  /**
   * 一条 AR 作业的代码变更  /**
   * AR 实现归档：取这个实现任务改动的文件，挂到 AR 上，并更新实现状态。
   * 是 reviewTask 里 AR 分支的实际执行者。
   */
  async function archiveArImplementation({ task, parent, by } = {}) {
    const project = store.getProject(task.projectId);
    const workspace = resolveTaskCwd(task);
    if (!workspace) {
      throw new DomainError('该项目还没有绑定操作空间，无法归档代码实现', 400);
    }
    const cats = project.workspaceCategories ?? DEFAULT_CATEGORIES;
    const devDirs = cats.filter((c) => !['design'].includes(c.key)).map((c) => c.dir);
    const changes = await collectTaskChanges({
      root: workspace, baseCommit: task.baseCommit ?? null,
      startedAt: task.startedAt ?? task.createdAt, devDirs,
    });
    if (changes.files.length) {
      store.setArLinks(parent.id, changes.files.map((relPath) => ({
        relPath, source: 'task-git', taskId: task.id, addedBy: by ?? null,
      })));
    }
    const impl = await refreshArImplementation(parent.id, { by: by ?? null, confirm: changes.files.length > 0 });
    return {
      linked: changes.files.length, files: changes.files, mode: changes.mode,
      note: changes.note, status: impl?.status ?? 'unimplemented',
    };
  }

  /** 读时计算 AR 的实现状态（不写库） */
  async function computeArState(requirementId) {
    requirementId = resolveRequirementId(requirementId);
    const req = store.listRequirements().find((r) => r.id === requirementId);
    if (!req) throw new DomainError(`需求不存在：${requirementId}`, 404);
    assertNewModelRequirement(req, '查看实现状态');
    if (req.level !== 'AR') throw new DomainError(`只有 AR 才有实现状态（当前是 ${req.level}）`, 400);
    const project = store.getProject(req.projectId);
    const links = store.listArLinks(req.id);
    const impl = store.getArImpl(req.id);
    const arHash = arHashOf(req);
    let filesHash = null;
    let missing = 0;
    if (links.length) {
      const groups = new Map();
      for (const l of links) {
        let root = project?.workspacePath ?? null;
        if (l.taskId) {
          try {
            const t = store.getTask(l.taskId);
            const p = t.projectId ? store.getProject(t.projectId) : project;
            root = resolveTaskWorkspace(t, p) ?? root;
          } catch { /* 任务已不存在时退回项目工作区 */ }
        }
        if (!root) { missing += 1; continue; }
        if (!fs.existsSync(path.join(root, l.relPath))) missing += 1;
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(l.relPath);
      }
      if (groups.size === 1) {
        const [only] = groups.entries();
        filesHash = await filesHashOf({ root: only[0], relPaths: only[1] });
      } else if (groups.size > 1) {
        const parts = [];
        for (const [root, relPaths] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          parts.push(`${root}:${await filesHashOf({ root, relPaths })}`);
        }
        filesHash = crypto.createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
      }
    }
    const judged = judgeImplementation({ links, impl: impl ? { ...impl, missingFiles: missing } : null, arHash, filesHash });
    return {
      requirement: { id: req.id, title: req.title, level: req.level, projectId: req.projectId },
      links, impl, arHash, filesHash, missing, ...judged,
      statusLabel: statusLabel(judged.status),
    };
  }

  /** 确认一致 / 重新基线：把当前哈希存为基线 */
  async function refreshArImplementation(requirementId, { by, confirm = true, aiVerdict, aiReason } = {}) {
    requirementId = resolveRequirementId(requirementId);
    const state = await computeArState(requirementId);
    if (!confirm) return state.impl;
    const rec = store.putArImpl({
      requirementId, status: 'implemented',
      arHash: state.arHash, filesHash: state.filesHash,
      aiVerdict: aiVerdict ?? state.impl?.aiVerdict ?? null,
      aiReason: aiReason ?? state.impl?.aiReason ?? null,
      checkedAt: new Date().toISOString(), checkedBy: by ?? null,
    });
    return rec;
  }

  /** 手工关联/解绑代码文件 */
  async function linkArCode(requirementId, { relPaths = [], source = 'manual', taskId, by } = {}) {
    requirementId = resolveRequirementId(requirementId);
    const req = store.listRequirements().find((r) => r.id === requirementId);
    if (!req) throw new DomainError(`需求不存在：${requirementId}`, 404);
    assertNewModelRequirement(req, '关联代码');
    if (req.level !== 'AR') throw new DomainError(`只有 AR 能关联代码实现（当前是 ${req.level}）`, 400);
    const project = store.getProject(req.projectId);
    if (!project?.workspacePath) throw new DomainError('该项目还没有绑定操作空间', 400);

    const clean = [...new Set((relPaths ?? []).map((p) => String(p).trim().replace(/\\/g, '/')))].filter(Boolean);
    if (!clean.length) throw new DomainError('没有指定要关联的文件', 400);
    for (const rel of clean) {
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new DomainError(`路径不合法：${rel}`, 400);
      if (!fs.existsSync(path.join(project.workspacePath, rel))) throw new DomainError(`文件不存在：${rel}`, 400);
    }
    store.setArLinks(requirementId, clean.map((relPath) => ({ relPath, source, taskId, addedBy: by ?? null })));
    const state = await computeArState(requirementId);
    return { links: state.links, status: state.status, statusLabel: state.statusLabel, reason: state.reason };
  }

  async function unlinkArCode(requirementId, { relPaths = [] } = {}) {
    requirementId = resolveRequirementId(requirementId);
    store.getTask;   // 无副作用，仅为可读性
    for (const rel of relPaths ?? []) store.removeArLink(requirementId, String(rel).replace(/\\/g, '/'));
    return computeArState(requirementId);
  }

  /**
   * 让智能体读代码判断「这条 AR 是否真的被实现了」。
   * 只给候选文件的开头片段控制上下文；结果不自动落库，由人决定是否采纳建议。
   */
  async function analyzeArCode(requirementId, { agentId, timeoutMs = 180000 } = {}) {
    requirementId = resolveRequirementId(requirementId);
    const req = store.listRequirements().find((r) => r.id === requirementId);
    if (!req) throw new DomainError(`需求不存在：${requirementId}`, 404);
    assertNewModelRequirement(req, '分析代码');
    if (req.level !== 'AR') throw new DomainError(`只有 AR 能做代码分析（当前是 ${req.level}）`, 400);
    const project = store.getProject(req.projectId);
    if (!project?.workspacePath) throw new DomainError('该项目还没有绑定操作空间', 400);

    const cats = project.workspaceCategories ?? DEFAULT_CATEGORIES;
    const codeDirs = cats.filter((c) => c.key !== 'design').map((c) => c.dir);
    const all = store.listRequirements(req.projectId).filter((r) => !r.deletedAt);
    const byId = new Map(all.map((r) => [r.id, r]));
    const chain = [];
    let cur = req;
    while (cur?.parentId && byId.has(cur.parentId)) { cur = byId.get(cur.parentId); chain.unshift(cur); }

    // 候选文件：只从非设计分类目录里取
    const scan = scanWorkspace({ root: project.workspacePath, categories: cats });
    const relPaths = scan.groups.filter((g) => codeDirs.includes(g.dir)).flatMap((g) => g.files.map((f) => f.relPath));
    if (!relPaths.length) {
      return { ok: false, error: '操作空间里没有可分析的代码文件（dev/ 或 test/ 下没有文件）', verdict: null, suggestFiles: [] };
    }
    const picked = pickCandidateFiles({ root: project.workspacePath, relPaths, ar: req });

    const agent = agentId
      ? store.listAgents().find((a) => a.id === agentId)
      : pickAgent(req.projectId);
    if (!agent) throw new DomainError('没有可用的智能体，请先在「智能体」页建一个', 400);
    const currentDoc = req ? (latestRequirementDocs(req.id)[0] ?? null) : null;

    const binPath = resolveBin(agent.executorId === 'claude-code' ? 'claude' : agent.executorId,
      { explicit: executorBins[agent.executorId] });
    const command = makeCommand({
      executorId: agent.executorId,
      prompt: buildAnalyzePrompt({ ar: req, requirementChain: chain, files: picked.files }),
      model: agent.model ?? null, binPath,
    });
    const lines = [];
    const res = await execute({
      command, cwd: project.workspacePath, timeoutMs,
      envUnset: ['NODE_TEST_CONTEXT'],
      onLog: (l) => lines.push(l),
    });
    const raw = lines.filter((l) => l.stream === 'stdout').map((l) => l.text).join('\n');
    const parsed = parseAnalyzeResult(raw);
    // 记录 AI 判定（不覆盖人的基线确认，只加 aiVerdict）
    if (parsed.ok) {
      const prev = store.getArImpl(req.id);
      store.putArImpl({
        requirementId: req.id,
        status: parsed.verdict === 'mismatched' ? 'drifted' : (prev?.status ?? 'needs_review'),
        arHash: prev?.arHash ?? null, filesHash: prev?.filesHash ?? null,
        aiVerdict: parsed.verdict, aiReason: parsed.reason,
        checkedAt: prev?.checkedAt ?? null, checkedBy: prev?.checkedBy ?? null,
      });
    }
    return {
      ok: parsed.ok, error: parsed.error ?? null,
      verdict: parsed.verdict ?? null, reason: parsed.reason ?? null,
      suggestFiles: parsed.suggestFiles ?? [],
      agent: agent.name, candidates: picked.files.length,
      exitCode: res.exitCode,
      tail: lines.slice(-4).map((l) => `[${l.stream}] ${l.text}`),
    };
  }
  /** IR 层的实现聚合：看这个 IR 下的 AR 有几个真做了 */
  async function implementationSummary(projectId) {
    const reqs = store.listRequirements(projectId).filter((r) => !r.deletedAt);
    const byId = new Map(reqs.map((r) => [r.id, r]));
    const ars = reqs.filter((r) => r.level === 'AR');
    const impls = new Map(store.listArImpls().map((x) => [x.requirementId, x]));

    const arState = new Map();
    for (const ar of ars) {
      const links = store.listArLinks(ar.id);
      const rec = impls.get(ar.id) ?? null;
      const judged = judgeImplementation({ links, impl: rec, arHash: arHashOf(ar), filesHash: rec?.filesHash ?? null });
      arState.set(ar.id, { status: judged.status, links: links.length, reason: judged.reason });
    }

    // 每个 IR 收集其子孙里的 AR
    const irs = reqs.filter((r) => r.level === 'IR');
    const childrenOf = new Map();
    for (const r of reqs) {
      if (!r.parentId) continue;
      if (!childrenOf.has(r.parentId)) childrenOf.set(r.parentId, []);
      childrenOf.get(r.parentId).push(r);
    }
    const collectArs = (rootId) => {
      const out = [];
      const walk = (id) => {
        for (const c of childrenOf.get(id) ?? []) {
          if (c.level === 'AR') out.push(c);
          else walk(c.id);
        }
      };
      walk(rootId);
      return out;
    };

    return irs.map((ir) => {
      const list = collectArs(ir.id);
      const counted = { total: list.length, implemented: 0, needs_review: 0, drifted: 0, unimplemented: 0 };
      for (const ar of list) {
        const st = arState.get(ar.id)?.status ?? 'unimplemented';
        counted[st] = (counted[st] ?? 0) + 1;
      }
      const pct = counted.total ? Math.round((counted.implemented / counted.total) * 1000) / 10 : null;
      return {
        id: ir.id, title: ir.title, phase: ir.phase ?? 'discussion',
        ...counted, percent: pct,
        badge: counted.total === 0 ? 'none'
          : counted.implemented === counted.total ? 'done'
            : (counted.needs_review + counted.drifted) > 0 ? 'warn' : 'partial',
      };
    });
  }
  const KB_JOB_TTL = 30 * 60 * 1000;
  const KB_MAX_CHARS = 500 * 1024;    // 单文件上限
  const KB_MAX_ITEMS = 200;           // 单次生成的安全阀（不是产品上限）
  const knowledgeJobs = new Map();

  /** 预览用：与项目现有条目 + 本 job 已生成的做标题查重 */
  function markDuplicates(items, projectId) {
    const seen = new Set(store.listKnowledge(projectId).map((k) => normalizeTitle(k.title)));
    for (const it of items) {
      const key = normalizeTitle(it.title);
      it.duplicate = seen.has(key);
      seen.add(key);
    }
    return items;
  }

  /**
   * 启动一次知识生成。逐块串行调用智能体——文档长时会跑很久，
   * 所以立刻返回 jobId，前端轮询进度与已产出的条目。
   */
  function startKnowledgeJob({ fileName, content, projectId, agentId, by } = {}) {
    const text = String(content ?? '');
    if (!text.trim()) throw new DomainError('文档内容为空', 400);
    if (text.length > KB_MAX_CHARS) {
      throw new DomainError(`文档过大（${Math.round(text.length / 1024)}KB），上限 ${KB_MAX_CHARS / 1024}KB`, 400);
    }
    const agent = agentId
      ? store.listAgents().find((a) => a.id === agentId)
      : pickAgent(projectId);
    if (!agent) throw new DomainError('没有可用的智能体，请先在「智能体」页建一个', 400);

    const chunks = splitMarkdown(text);
    if (!chunks.length) throw new DomainError('从文档里没解析出任何内容', 400);

    const jobId = `kbjob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const job = {
      jobId, projectId: projectId ?? null, fileName: String(fileName ?? '未命名.md'),
      agentId: agent.id, agentName: agent.name,
      status: 'running', error: null,
      chunks: chunks.map((c) => ({ index: c.index, title: c.title, chars: c.content.length, status: 'pending', count: 0 })),
      items: [],
      truncated: chunks.length >= 30,
      startedAt: Date.now(), finishedAt: null,
    };
    knowledgeJobs.set(jobId, job);
    const timer = setTimeout(() => knowledgeJobs.delete(jobId), KB_JOB_TTL);
    if (typeof timer.unref === 'function') timer.unref();

    runKnowledgeJob(job, chunks, agent).catch((e) => {
      job.status = 'failed'; job.error = e.message; job.finishedAt = Date.now();
    });

    return { jobId, chunks: job.chunks.length, fileName: job.fileName, agentName: job.agentName };
  }

  async function runKnowledgeJob(job, chunks, agent) {
    const binPath = resolveBin(agent.executorId === 'claude-code' ? 'claude' : agent.executorId,
      { explicit: executorBins[agent.executorId] });
    for (const chunk of chunks) {
      if (job.items.length >= KB_MAX_ITEMS) { job.truncated = true; break; }
      const meta = job.chunks.find((c) => c.index === chunk.index);
      meta.status = 'running';
      try {
        const command = makeCommand({
          executorId: agent.executorId,
          prompt: buildKnowledgePrompt({
            fileName: job.fileName, chunkTitle: chunk.title,
            chunkIndex: chunk.index, total: chunks.length, content: chunk.content,
          }),
          model: agent.model ?? null,
          binPath,
        });
        const lines = [];
        await execute({
          command, cwd: workspaceRoot, timeoutMs: 240000,
          envUnset: ['NODE_TEST_CONTEXT'],
          onLog: (l) => lines.push(l),
        });
        const raw = lines.filter((l) => l.stream === 'stdout').map((l) => l.text).join('\n');
        const { items, errors } = parseKnowledgeJson(raw);
        const withMeta = items.map((it) => ({
          ...it,
          chunk: chunk.index,
          chunkTitle: chunk.title,
          source: `md:${job.fileName}#${chunk.title}`,
        }));
        markDuplicates(withMeta, job.projectId);
        job.items.push(...withMeta);
        meta.status = 'done';
        meta.count = withMeta.length;
        if (errors.length) meta.errors = errors.slice(0, 5);
      } catch (e) {
        meta.status = 'failed';
        meta.errors = [e.message];
      }
    }
    job.status = 'done';
    job.finishedAt = Date.now();
  }

  function getKnowledgeJob(jobId) {
    const job = knowledgeJobs.get(jobId);
    if (!job) throw new DomainError('生成任务不存在或已过期（30 分钟）', 404);
    const doneChunks = job.chunks.filter((c) => c.status === 'done' || c.status === 'failed').length;
    return {
      jobId: job.jobId, status: job.status, error: job.error,
      fileName: job.fileName, agentName: job.agentName,
      progress: {
        doneChunks, totalChunks: job.chunks.length, totalItems: job.items.length,
        elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
      },
      chunks: job.chunks, items: job.items, truncated: job.truncated,
    };
  }

  /**
   * 确认导入：用户在预览里改过、勾选过的条目才进来。
   * 记录来源与机器生成标记（confidence=medium），便于日后回溯。
   */
  function importKnowledge({ projectId, items = [], fileName, by } = {}) {
    if (!Array.isArray(items) || !items.length) throw new DomainError('没有要导入的条目', 400);
    if (projectId && !store.getProject(projectId)) throw new DomainError(`项目不存在：${projectId}`, 400);
    const created = [];
    const skipped = [];
    for (const [i, raw] of items.entries()) {
      try {
        const record = createKnowledge({
          title: raw.title, type: raw.type, scope: raw.scope ?? 'team',
          content: raw.content, tags: raw.tags ?? ['md-generated'],
          projectId: projectId ?? null, by,
        });
        store.putKnowledge({
          ...record,
          source: raw.source ?? (fileName ? `md:${fileName}` : null),
          confidence: 'medium',
        });
        created.push(record.id);
      } catch (e) {
        skipped.push({ index: i, title: raw?.title ?? '', reason: e.message });
      }
    }
    return { created: created.length, ids: created, skipped, total: items.length };
  }

  function listSkills(projectId) {
    return store.listSkills(projectId);
  }

  function createSkill({ name, description, prompt, tools, projectId, inputSchema, by } = {}) {
    const n = String(name ?? '').trim();
    if (!n) throw new DomainError('技能名称必填', 400);
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(n)) throw new DomainError('技能名称只能是小写字母/数字/连字符（如 review-security）', 400);
    if (!String(prompt ?? '').trim()) throw new DomainError('技能提示词不能为空', 400);
    if (store.getSkill(n)) throw new DomainError(`技能已存在：${n}（请改名或改用编辑）`, 409);
    const badTools = (tools ?? []).filter((t) => !SKILL_TOOLS.includes(t));
    if (badTools.length) throw new DomainError(`未知工具：${badTools.join(', ')}（可选 ${SKILL_TOOLS.join(' / ')}）`, 400);
    return store.putSkill({
      name: n, projectId: projectId ?? null, description: description ?? null,
      prompt: String(prompt), tools: tools ?? [], inputSchema: inputSchema ?? null,
      createdBy: by ?? null, updatedAt: new Date().toISOString(),
    });
  }

  function updateSkill(name, patch = {}) {
    const cur = store.getSkill(name);
    if (!cur) throw new DomainError(`技能不存在：${name}`, 404);
    const next = { ...cur };
    if ('description' in patch) next.description = patch.description ?? null;
    if ('prompt' in patch) {
      const v = String(patch.prompt ?? '').trim();
      if (!v) throw new DomainError('提示词不能为空', 400);
      next.prompt = v;
    }
    if ('tools' in patch) {
      const bad = (patch.tools ?? []).filter((t) => !SKILL_TOOLS.includes(t));
      if (bad.length) throw new DomainError(`未知工具：${bad.join(', ')}`, 400);
      next.tools = patch.tools ?? [];
    }
    next.updatedAt = new Date().toISOString();
    return store.putSkill(next);
  }

  function deleteSkill(name) {
    if (!store.getSkill(name)) throw new DomainError(`技能不存在：${name}`, 404);
    store.deleteSkill(name);
    return { name, deleted: true };
  }

  /* ---------------- 技能集合目录（多目录 + 手动重新扫描） ---------------- */

  const SKILL_DIRS_SETTING = 'skill_dirs';
  const SKILL_LAST_SCAN_SETTING = 'skill_last_scan';

  function defaultSkillDirs() {
    // 兼容原来自动扫描的 .agents/skills；之后由用户配置覆盖
    const dir = path.join(os.homedir(), '.agents', 'skills');
    return fs.existsSync(dir) ? [dir] : [];
  }

  function normalizeSkillDirs(input) {
    const rawList = Array.isArray(input) ? input : String(input ?? '').split(/\r?\n/);
    const dirs = [];
    for (const raw of rawList) {
      let s = String(raw ?? '').trim();
      if (!s) continue;
      if (s.startsWith('~')) s = path.join(os.homedir(), s.slice(1));
      if (!path.isAbsolute(s)) throw new DomainError(`技能集合目录必须是绝对路径：${raw}`, 400);
      const abs = path.resolve(s);
      let stat;
      try { stat = fs.statSync(abs); } catch { throw new DomainError(`技能集合目录不存在：${abs}`, 400); }
      if (!stat.isDirectory()) throw new DomainError(`技能集合目录不是文件夹：${abs}`, 400);
      if (!dirs.includes(abs)) dirs.push(abs);
      if (dirs.length > 30) throw new DomainError('技能集合目录最多 30 个', 400);
    }
    return dirs;
  }

  function getSkillSettings() {
    const stored = store.getSetting?.(SKILL_DIRS_SETTING);
    let dirs = null;
    if (stored?.value != null) {
      try {
        const parsed = JSON.parse(stored.value);
        if (Array.isArray(parsed)) dirs = parsed.filter((x) => typeof x === 'string');
      } catch { dirs = []; }
    }
    let lastScan = null;
    const scanRec = store.getSetting?.(SKILL_LAST_SCAN_SETTING);
    if (scanRec?.value) {
      try { lastScan = JSON.parse(scanRec.value); } catch { lastScan = null; }
    }
    return { dirs: dirs ?? defaultSkillDirs(), lastScan };
  }

  function setSkillSettings({ dirs } = {}) {
    const normalized = normalizeSkillDirs(dirs);
    store.putSetting(SKILL_DIRS_SETTING, JSON.stringify(normalized));
    store.putSetting(SKILL_LAST_SCAN_SETTING, null);
    return { dirs: normalized, lastScan: null };
  }

  function scanSkills({ by } = {}) {
    const { dirs } = getSkillSettings();
    if (!dirs.length) throw new DomainError('还没有配置技能集合目录，请先填写目录并保存', 400);
    const scan = scanSkillDirectories(dirs);
    const existing = new Map(store.listSkills().map((s) => [s.name, s]));
    const seen = new Set();
    const result = {
      dirs, found: scan.skills.length,
      created: 0, updated: 0, unchanged: 0, skipped: 0, removed: 0,
      errors: [...scan.errors],
    };
    for (const s of scan.skills) {
      if (seen.has(s.name)) {
        result.skipped += 1;
        result.errors.push(`同名技能重复，已跳过：${s.name}（${s.sourcePath}）`);
        continue;
      }
      seen.add(s.name);
      const cur = existing.get(s.name);
      const legacyImported = cur && cur.source !== 'directory'
        && /技能源文件位于本机/.test(String(cur.prompt ?? ''));
      if (cur && cur.source !== 'directory' && !legacyImported) {
        result.skipped += 1;
        result.errors.push(`同名技能已存在（手工/旧数据），已跳过：${s.name}`);
        continue;
      }
      const tools = (s.tools ?? []).filter((t) => SKILL_TOOLS.includes(t));
      const next = {
        name: s.name,
        projectId: cur?.projectId ?? null,
        description: s.description ?? null,
        prompt: s.prompt,
        tools,
        inputSchema: cur?.inputSchema ?? null,
        createdBy: cur?.createdBy ?? by ?? 'scan',
        updatedAt: new Date().toISOString(),
        source: 'directory',
        sourcePath: s.sourcePath,
      };
      if (!cur) {
        store.putSkill(next);
        result.created += 1;
      } else if (
        cur.description !== next.description
        || cur.prompt !== next.prompt
        || cur.sourcePath !== next.sourcePath
        || JSON.stringify(cur.tools ?? []) !== JSON.stringify(tools)
      ) {
        store.putSkill({ ...cur, ...next });
        result.updated += 1;
      } else {
        result.unchanged += 1;
      }
    }
    for (const cur of store.listSkills()) {
      if (cur.source === 'directory' && !seen.has(cur.name)) {
        store.deleteSkill(cur.name);
        result.removed += 1;
      }
    }
    const summary = { at: new Date().toISOString(), by: by ?? null, ...result };
    store.putSetting(SKILL_LAST_SCAN_SETTING, JSON.stringify(summary));
    return summary;
  }

  const PROJECT_STAGES = ['concept', 'plan', 'develop', 'verify', 'release', 'lifecycle'];
  const PROJECT_STAGE_LABEL = {
    concept: '概念', plan: '计划', develop: '开发', verify: '验证', release: '发布', lifecycle: '生命周期',
  };

  function listProjects() {
    const reqs = store.listRequirements();
    const tasks = store.listTasks();
    return store.listProjects().map((p) => {
      const mine = reqs.filter((r) => r.projectId === p.id && !r.deletedAt);
      const wf = computeWorkflowStatuses(p.id, {
        requirements: mine, tasks: tasks.filter((t) => t.projectId === p.id),
      });
      return {
        ...p,
        stageLabel: PROJECT_STAGE_LABEL[p.stage] ?? p.stage,
        stats: {
          requirements: mine.length,
          openRequirements: mine.filter((r) => wf.get(r.id)?.code !== 'done').length,
          tasks: tasks.filter((t) => t.projectId === p.id).length,
        },
      };
    });
  }

  function createProject({ id, name, customer, productLine, stage, description, manager } = {}) {
    // 项目编号只要求"能用、不冲突"：不限制大小写与字符集，允许中文
    const pid = String(id ?? '').trim();
    const pname = String(name ?? '').trim();
    if (!pid) throw new DomainError('项目编号必填', 400);
    if (pid.length > 64) throw new DomainError(`项目编号太长（${pid.length} 位），最多 64 位`, 400);
    // 这几个字符会破坏 URL 路由或造成歧义，必须挡掉
    if (/[/\\?#~ \s]/.test(pid)) {
      throw new DomainError('项目编号不能包含斜杠、反斜杠、问号、井号、波浪号或空格', 400);
    }
    if (!pname) throw new DomainError('项目名称必填', 400);
    // 大小写不敏感查重：避免 PRJ-x 与 prj-X 并存造成混淆
    const dup = store.listProjects().find((p) => p.id.toLowerCase() === pid.toLowerCase());
    if (dup) throw new DomainError(`项目编号已存在：${dup.id}（编号不区分大小写）`, 409);
    if (stage && !PROJECT_STAGES.includes(stage)) throw new DomainError(`stage 只支持 ${PROJECT_STAGES.join(' / ')}`, 400);

    return store.putProject({
      id: pid, name: pname, customer: customer ?? null, productLine: productLine ?? null,
      description: String(description ?? '').trim() || null,
      manager: String(manager ?? '').trim() || null,
      stage: stage ?? 'concept', createdAt: new Date().toISOString(),
    });
  }

  function updateProject(id, patch = {}) {
    const cur = store.getProject(id);
    if (!cur) throw new DomainError(`项目不存在：${id}`, 404);
    const next = { ...cur };
    if ('name' in patch) {
      const v = String(patch.name ?? '').trim();
      if (!v) throw new DomainError('项目名称不能为空', 400);
      next.name = v;
    }
    if ('customer' in patch) next.customer = patch.customer || null;
    if ('productLine' in patch) next.productLine = patch.productLine || null;
    if ('description' in patch) next.description = String(patch.description ?? '').trim() || null;
    if ('manager' in patch) next.manager = String(patch.manager ?? '').trim() || null;
    if ('stage' in patch) {
      if (!PROJECT_STAGES.includes(patch.stage)) throw new DomainError(`stage 只支持 ${PROJECT_STAGES.join(' / ')}`, 400);
      next.stage = patch.stage;
    }
    // 单轮讨论/作业超时：按分钟传入更友好，内部存毫秒
    if ('taskTimeoutMinutes' in patch || 'taskTimeoutMs' in patch) {
      const minutes = Number(patch.taskTimeoutMinutes);
      // 0 或留空 = 不限制（批量大工程作业可能跑很久）
      if (minutes === 0 || patch.taskTimeoutMs === 0) {
        next.taskTimeoutMs = 0;
        return store.putProject(next);
      }
      const ms = Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60_000) : Number(patch.taskTimeoutMs);
      if (!Number.isFinite(ms) || ms <= 0) {
        next.taskTimeoutMs = 0;
        return store.putProject(next);
      }
      next.taskTimeoutMs = Math.round(ms);
    }
    return store.putProject(next);
  }

  /**
   * 删除项目 = 连根拔起：需求、作业、运行日志、发布、风险、问题、成员、项目级知识技能。
   * 这是不可恢复操作，所以：
   *   1) 必须显式传 confirm（等于项目编号）
   *   2) 先给预览，把"会删掉多少东西"摆清楚
   */
  /* ---------------- 项目操作空间 ---------------- */

  /** 绑定/解绑操作空间：校验路径、探测类型、规范分类 */
  function setProjectWorkspace(projectId, { workspacePath, categories } = {}) {
    const project = store.getProject(projectId);
    if (!project) throw new DomainError(`项目不存在：${projectId}`, 404);

    // 传 null / 空字符串 = 解绑
    if (workspacePath === null || workspacePath === '') {
      return store.putProject({ ...project, workspacePath: null, workspaceKind: null });
    }
    const abs = validateWorkspacePath(workspacePath);
    const kind = detectKind(abs);
    const cats = categories ? normalizeCategories(categories) : (project.workspaceCategories ?? DEFAULT_CATEGORIES);
    const saved = store.putProject({ ...project, workspacePath: abs, workspaceKind: kind, workspaceCategories: cats });
    return { project: saved, workspaceKind: kind, categories: cats };
  }

  /** 实时扫描操作空间（只读，不落库） */
  function scanProjectWorkspace(projectId) {
    const project = store.getProject(projectId);
    if (!project) throw new DomainError(`项目不存在：${projectId}`, 404);
    if (!project.workspacePath) throw new DomainError('该项目还没有绑定操作空间，请先在项目设置里指定本地目录', 400);
    return scanWorkspace({ root: project.workspacePath, categories: project.workspaceCategories ?? DEFAULT_CATEGORIES });
  }

  /** 冻结某个版本的交付件快照 */
  async function archiveRelease(releaseId, { by } = {}) {
    const rel = store.getRelease(releaseId);
    if (!rel) throw new DomainError(`发布单不存在：${releaseId}`, 404);
    const project = store.getProject(rel.projectId);
    if (!project?.workspacePath) throw new DomainError('该项目还没有绑定操作空间，无法归档交付件', 400);

    const collected = await collectDeliveryFiles({
      root: project.workspacePath,
      categories: project.workspaceCategories ?? DEFAULT_CATEGORIES,
    });
    const commit = collected.kind === 'git' ? await gitHead(collected.root) : null;

    // 同版本重复归档：覆盖旧的（用户改完文件想重新冻结是合理操作）
    const existed = store.listSnapshots(rel.projectId).find((s) => s.version === rel.version);
    const snapshotId = existed?.id ?? `snap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const snapshot = store.putSnapshot({
      id: snapshotId, projectId: rel.projectId, releaseId: rel.id, version: rel.version,
      commitHash: commit, workspacePath: collected.root,
      totalFiles: collected.totalFiles, totalBytes: collected.totalBytes,
      categories: collected.categories, createdBy: by ?? null,
    });
    store.putSnapshotFiles(snapshotId, collected.files);
    if (rel.releaseId !== undefined && !rel.id) throw new DomainError('发布单缺少 id', 500);
    store.putRelease({ ...rel, artifacts: collected.files.map((f) => `${f.category}:${f.relPath}`).slice(0, 200) });

    return {
      snapshot, files: collected.files,
      truncated: collected.truncated, skipped: collected.skipped,
      missingDirs: collected.missingDirs, commit,
      replaced: Boolean(existed),
    };
  }

  function getReleaseArchive(releaseId) {
    const rel = store.getRelease(releaseId);
    if (!rel) throw new DomainError(`发布单不存在：${releaseId}`, 404);
    const snapshot = store.listSnapshots(rel.projectId).find((s) => s.version === rel.version);
    if (!snapshot) return { release: rel, archived: false, snapshot: null, files: [] };
    const files = store.listSnapshotFiles(snapshot.id);
    const byCategory = {};
    for (const f of files) {
      byCategory[f.category] ??= { category: f.category, files: [], bytes: 0 };
      byCategory[f.category].files.push(f);
      byCategory[f.category].bytes += f.size;
    }
    return {
      release: rel, archived: true, snapshot, files,
      groups: Object.values(byCategory),
    };
  }

  /** 版本对比：与指定基准版本比交付件变化 */
  function diffReleaseArchive(releaseId, { baseVersion } = {}) {
    const cur = getReleaseArchive(releaseId);
    if (!cur.archived) throw new DomainError('当前版本还没有归档交付件', 400);
    if (!baseVersion) throw new DomainError('需要指定基准版本 baseVersion', 400);
    const base = store.listSnapshots(cur.release.projectId).find((s) => s.version === baseVersion);
    if (!base) throw new DomainError(`基准版本不存在或未归档：${baseVersion}`, 404);
    const baseFiles = store.listSnapshotFiles(base.id);
    const diff = diffSnapshots(baseFiles, cur.files);
    return {
      from: baseVersion, to: cur.release.version,
      pathChanged: base.workspacePath !== cur.snapshot.workspacePath,
      ...diff,
    };
  }

  /** 解析任务实际工作目录：任务自己的 > 项目操作空间 > 全局工作区 */
  function resolveTaskCwd(task) {
    const project = task?.projectId ? store.getProject(task.projectId) : null;
    if (task?.worktreePath) return task.worktreePath;
    const resolved = resolveTaskWorkspace(task, project);
    if (resolved) return resolved;
    return project?.workspacePath || workspaceRoot;
  }

  /** 给任务准备工作区（M1：AR 编码任务的独立 Git worktree；其它任务保持共享目录） */
  async function ensureTaskWorkspace(taskId, { silent = false } = {}) {
    let task = store.getTask(taskId);
    const project = task.projectId ? store.getProject(task.projectId) : null;
    const before = workspaceInfoForTask(task, project);
    // 只有显式标记 worktree 的新任务才创建工作树；旧任务保持共享目录
    if (task.workspaceMode !== 'worktree') {
      return before;
    }
    const result = await ensureExecutionWorkspace({ task, project, worktreeRoot: resolvedWorktreeRoot });
    if (result.mode === 'worktree' && !result.skipped) {
      const changed = !task.worktreePath || task.worktreePath !== result.path
        || task.worktreeBranch !== result.branch || (task.baseCommit ?? null) !== (result.baseCommit ?? null);
      if (changed) {
        task = store.putTask({
          ...task,
          workspaceMode: 'worktree',
          worktreePath: result.path,
          worktreeBranch: result.branch,
          executionBackend: 'native',
          baseCommit: result.baseCommit ?? task.baseCommit ?? null,
        });
      }
      if (!silent && result.created) {
        store.addMessage({
          taskId, role: 'system', author: 'system',
          content: `已创建任务工作树：${result.branch}（${result.path}）`,
        });
      }
      syncArDesignContext(task);
      return workspaceInfoForTask(task, project);
    }
    if (result.skipped && result.mode === 'shared') {
      if (task.workspaceMode !== 'shared') {
        task = store.putTask({
          ...task,
          workspaceMode: 'shared',
          worktreePath: null,
          worktreeBranch: null,
          executionBackend: 'native',
        });
        if (!silent) {
          store.addMessage({
            taskId, role: 'system', author: 'system',
            content: `当前项目操作空间不是 Git 仓库，编码任务降级为共享工作目录：${result.reason ?? '未绑定 Git 仓库'}`,
          });
        }
      }
      return workspaceInfoForTask(task, project);
    }
    // orca 等未接通的后端：不能悄悄降级成共享目录
    throw new DomainError(result.reason ?? '任务执行工作区不可用', 400);
  }

  /** 工作树旁边的只读上下文文件，避免长设计文档只进前 8000 字 */
  function arDesignContextPath(task) {
    if (task?.kind !== 'ar-code' || !task.worktreePath) return null;
    return path.join(path.dirname(task.worktreePath), `${path.basename(task.worktreePath)}.context`, 'ar-software-design.md');
  }

  function syncArDesignContext(task) {
    const file = arDesignContextPath(task);
    if (!file || !task.requirementId) return null;
    const doc = latestRequirementDocs(task.requirementId).find((d) => d.docType === 'ar-design') ?? null;
    if (!doc?.content) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(doc.content), 'utf8');
    return file;
  }

  function taskWorkspaceInfo(taskId) {
    const task = store.getTask(taskId);
    const project = task.projectId ? store.getProject(task.projectId) : null;
    return workspaceInfoForTask(task, project);
  }

  function deleteProjectPreview(id) {
    const p = store.getProject(id);
    if (!p) throw new DomainError(`项目不存在：${id}`, 404);
    const reqs = store.listRequirements(id).filter((r) => !r.deletedAt);
    const tasks = store.listTasks(id);
    return {
      project: { id: p.id, name: p.name },
      counts: {
        requirements: reqs.length,
        tasks: tasks.length,
        runs: store.listRuns().filter((r) => tasks.some((t) => t.id === r.taskId)).length,
        releases: store.listReleases(id).length,
        risks: store.listRisks(id).length,
        issues: store.listIssues(id).length,
        members: store.listMembers(id).length,
        agents: store.listAgents(id).length,
        knowledge: store.listKnowledge(id).length,
        skills: store.listSkills(id).length,
      },
      confirmHint: `请输入项目编号 ${p.id} 以确认`,
    };
  }

  function deleteProject(id, { confirm, by } = {}) {
    const p = store.getProject(id);
    if (!p) throw new DomainError(`项目不存在：${id}`, 404);
    if (String(confirm ?? '').trim().toUpperCase() !== p.id) {
      throw new DomainError(`危险操作：请输入项目编号 ${p.id} 确认删除`, 400);
    }
    const preview = deleteProjectPreview(id);
    const counts = store.purgeProject(id);
    return { project: { id: p.id, name: p.name }, counts, preview: preview.counts, by: by ?? null };
  }

  // status 也允许改：SR 的验证状态由测试结论驱动（draft / testing / verified）
  const EDITABLE_FIELDS = ['title', 'description', 'acceptance', 'owner', 'design', 'status'];

  /* ---------------- 项目成员与可见性 ---------------- */

  const PROJECT_ROLES = ['req_manager', 'se', 'designer', 'developer', 'tester', 'pm', 'quality'];
  const PROJECT_ROLE_LABEL = {
    req_manager: '需求经理', se: '系统工程师', designer: '设计', developer: '开发',
    tester: '测试', pm: '项目经理', quality: '质量',
  };
  const PM_ROLES = ['pm', 'req_manager'];

  function isAdmin(user) {
    return user?.role === 'admin';
  }

  /** 项目级项目经理：全局 admin，或在本项目里挂着 pm / req_manager */
  function projectHasMembers(projectId) {
    return store.listMembers(projectId).length > 0;
  }

  function isProjectManager(user, projectId) {
    if (!user) return false;
    if (isAdmin(user)) return true;
    // 历史项目还没有成员关系时，全局 pm 兜底当项目 pm——
    // 否则升级后老项目没人能管、也看不到，等于数据凭空消失
    if (!projectHasMembers(projectId)) return user.role === 'pm';
    return store.membershipsOf(user.username).some((m) => m.projectId === projectId && PM_ROLES.includes(m.role));
  }

  function listProjectMembers(projectId) {
    if (!store.getProject(projectId)) throw new DomainError(`项目不存在：${projectId}`, 404);
    return store.listMembers(projectId).map((m) => ({ ...m, roleLabel: PROJECT_ROLE_LABEL[m.role] ?? m.role }));
  }

  /**
   * 能否操作某个项目：admin 全通；否则必须是该项目成员。
   * 历史项目还没有成员记录时，全局 pm 兜底（否则老项目没人管得了）。
   *
   * 存在的意义：拦住「往自己看不见的项目里建数据」的幽灵操作——
   * 建成功了却看不到，比直接 403 更糟。
   */
  function canAccessProject(user, projectId) {
    if (!user || !projectId) return false;
    if (isAdmin(user)) return true;
    if (!store.getProject(projectId)) return false;
    const members = store.listMembers(projectId);
    if (!members.length) return user.role === 'pm';
    return members.some((m) => m.userName === user.username);
  }

  function assertProjectAccess(user, projectId) {
    if (!canAccessProject(user, projectId)) {
      throw new DomainError(
        `你不是项目 ${projectId} 的成员，无法在这里创建或修改数据（请让项目经理在「项目成员」里把你加进来）`,
        403,
      );
    }
    return true;
  }

  function addProjectMember(projectId, { userName, role } = {}) {
    if (!store.getProject(projectId)) throw new DomainError(`项目不存在：${projectId}`, 404);
    const name = String(userName ?? '').trim();
    if (!name) throw new DomainError('成员用户名必填', 400);
    if (!PROJECT_ROLES.includes(role)) throw new DomainError(`role 只支持 ${PROJECT_ROLES.join(' / ')}`, 400);
    store.putMember({ projectId, userName: name, role });
    return listProjectMembers(projectId);
  }

  function removeProjectMember(projectId, userName, role) {
    const ok = store.removeMember(projectId, userName, role);
    if (!ok) throw new DomainError('该成员角色不存在', 404);
    return listProjectMembers(projectId);
  }

  /**
   * 可见项目：admin 全部；有成员记录只看这些项目；
   * 没有成员记录（新人/老数据）兜底为自己 owner 的需求所在项目。
   */
  function scopedProjects(user) {
    const all = listProjects();
    if (isAdmin(user)) return all;
    const mine = new Set(store.membershipsOf(user?.username ?? '').map((m) => m.projectId));
    const fallback = new Set(
      store.listRequirements().filter((r) => r.owner === user?.username && !r.deletedAt).map((r) => r.projectId),
    );
    return all.filter((p) => mine.has(p.id) || fallback.has(p.id)
      || (!projectHasMembers(p.id) && user?.role === 'pm'));
  }

  /**
   * 需求可见性：项目 PM / admin 看全部；
   * 普通成员只看「自己是责任人」+「自己有任务」的需求，外加它们的祖先链路。
   */
  function scopedRequirements(user, projectId) {
    const base = listRequirements(projectId);
    // 每条需求带上「我能不能在这上面开展作业」，前端据此决定按钮是否可点。
    // 权限一次算好（不再逐行回读全量需求/任务，那是 O(n²)）。
    const owners = new Map(base.requirements.map((r) => [r.id, {
      owner: r.owner, ownerSource: r.ownerSource, ownerNames: r.ownerNames ?? [], ownerTaskId: r.ownerTaskId,
    }]));
    const access = buildWorkAccess(user, projectId, { owners });
    const withPerm = (list) => list.map((r) => ({ ...r, canWork: hasWorkAccess(access, r.id) }));
    if (isAdmin(user) || isProjectManager(user, projectId)) {
      return { ...base, requirements: withPerm(base.requirements) };
    }

    const me = user?.username;
    const allAssignees = store.listAllAssignees();
    const myAssignedTaskIds = new Set(allAssignees.filter((a) => a.userName === me).map((a) => a.taskId));
    const myTaskReqIds = new Set(
      store.listTasks(projectId)
        .filter((t) => t.createdBy === me || myAssignedTaskIds.has(t.id))
        .map((t) => t.requirementId).filter(Boolean),
    );
    const byId = new Map(base.requirements.map((r) => [r.id, r]));
    const visible = new Set();
    for (const r of base.requirements) {
      const ownerNames = owners.get(r.id)?.ownerNames ?? [];
      if (ownerNames.includes(me) || r.owner === me || myTaskReqIds.has(r.id)) {
        visible.add(r.id);
        let cur = r.parentId ? byId.get(r.parentId) : null;
        while (cur) {
          visible.add(cur.id);
          cur = cur.parentId ? byId.get(cur.parentId) : null;
        }
      }
    }
    return {
      ...base,
      requirements: withPerm(base.requirements.filter((r) => visible.has(r.id))),
      links: base.links.filter((l) => visible.has(l.src) && visible.has(l.dst)),
      scoped: true,
    };
  }

  /** 作业可见性：admin / 项目 PM 看全部；其他人只看自己派的活（历史空值兜底可见） */
  function scopedTasks(user, projectId) {
    const all = listTasks(projectId);
    if (isAdmin(user) || isProjectManager(user, projectId)) return all;
    const me = user?.username;
    const myAssignedTaskIds = new Set(
      store.listAllAssignees().filter((a) => a.userName === me).map((a) => a.taskId),
    );
    return all.filter((t) => !t.createdBy || t.createdBy === me || myAssignedTaskIds.has(t.id));
  }

  /* ---------------- 派发给团队成员（多人）+ 我的工作台 ---------------- */

  /** 派发：把一个任务指给若干项目成员（带项目角色），1 人或多人 */
  function assignTask(taskId, { assignees = [] } = {}) {
    const task = store.getTask(taskId);
    const members = store.listMembers(task.projectId);
    const bad = assignees.filter((a) => !members.some((m) => m.userName === a.userName));
    if (bad.length) {
      throw new DomainError(`这些用户不在项目成员里：${bad.map((b) => b.userName).join(', ')}（请先在项目成员里添加）`, 400);
    }
    const list = assignees.map((a) => {
      const m = members.find((x) => x.userName === a.userName);
      return { userName: a.userName, role: a.role ?? m?.role ?? null };
    });
    store.setAssignees(taskId, list);
    if (task.requirementId) {
      store.addComment({
        requirementId: task.requirementId,
        author: 'system', role: 'system',
        body: `派发：${task.title} → ${list.map((a) => `${a.userName}（${PROJECT_ROLE_LABEL[a.role] ?? a.role ?? '成员'}）`).join('、')}`,
      });
    }
    return { task: store.getTask(taskId), assignees: taskAssignees(taskId) };
  }

  function taskAssignees(taskId) {
    return store.listAssignees(taskId).map((a) => ({ ...a, roleLabel: PROJECT_ROLE_LABEL[a.role] ?? a.role }));
  }

  /** 我的工作台：派给我的需求 + 派给我的任务 */
  function myWork(user, projectId) {
    const me = user?.username;
    // 一次批量读指派关系：任务列表与权限计算共用，避免逐任务 N+1 查询
    const allAssignees = store.listAllAssignees();
    const assigneesByTask = groupAssignees(allAssignees);
    const myTaskIds = new Set(allAssignees.filter((a) => a.userName === me).map((a) => a.taskId));
    const projectTasks = store.listTasks(projectId);
    const rawReqs = store.listRequirements(projectId);
    const owners = currentOwnerMap(projectId, { requirements: rawReqs, tasks: projectTasks, assigneesByTask });
    // 我负责的需求（自己是 owner）上的任务也算我的：别人（如需求经理）在这条需求上开的作业不能漏
    const myOwnedReqIds = new Set(
      rawReqs.filter((r) => {
        if (r.deletedAt) return false;
        const info = owners.get(r.id);
        // 项目经理兜底只用于展示，不把全项目未指派需求都塞进 PM 的"我的需求"
        return info?.ownerSource !== 'manager' && (info?.ownerNames ?? []).includes(me);
      }).map((r) => r.id),
    );
    const tasks = projectTasks
      .filter((t) => myTaskIds.has(t.id) || t.createdBy === me || (t.requirementId && myOwnedReqIds.has(t.requirementId)))
      .map((t) => ({
        id: t.id, title: t.title, state: t.state, requirementId: t.requirementId,
        agentId: t.agentId, executorId: t.executorId, model: t.model,
        createdAt: t.createdAt,
        assignees: (assigneesByTask.get(t.id) ?? []).map((a) => ({
          ...a, roleLabel: PROJECT_ROLE_LABEL[a.role] ?? a.role,
        })),
      }));
    const reqIds = new Set(tasks.map((t) => t.requirementId).filter(Boolean));
    // 工作台也要能看出上下游：把自己的需求 + 祖先链路一起返回，祖先标 isContext
    const allReqs = rawReqs.filter((r) => !r.deletedAt);
    const access = buildWorkAccess(user, projectId, { owners });
    const wfMap = computeWorkflowStatuses(projectId, { requirements: rawReqs, tasks: projectTasks });
    const byIdAll = new Map(allReqs.map((r) => [r.id, r]));
    const mine = allReqs.filter((r) => myOwnedReqIds.has(r.id) || r.owner === me || reqIds.has(r.id));
    const seen = new Set(mine.map((r) => r.id));
    const context = [];
    for (const r of mine) {
      let cur = r.parentId ? byIdAll.get(r.parentId) : null;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        context.push({ ...cur, isContext: true });
        cur = cur.parentId ? byIdAll.get(cur.parentId) : null;
      }
    }
    const requirements = [...mine, ...context].map((r) => {
      const w = withWorkflow(r, wfMap);
      return {
        id: r.id, code: requirementCode(r.id), level: r.level, title: r.title,
        phase: r.phase ?? 'discussion', owner: r.owner ?? null,
        parentId: r.parentId ?? null, isContext: Boolean(r.isContext),
        workflowStatus: w.workflowStatus, workflowLabel: w.workflowLabel, workflowStage: w.workflowStage,
        canWork: hasWorkAccess(access, r.id),
      };
    });
    return {
      user: { username: me, role: user?.role ?? null },
      tasks,
      requirements,
      stats: {
        tasks: tasks.length,
        running: tasks.filter((t) => t.state === 'running').length,
        review: tasks.filter((t) => t.state === 'review').length,
        requirements: mine.length,
      },
    };
  }

  /* ---------------- 交互式作业：与智能体多轮讨论 ---------------- */

  function taskMessages(taskId) {
    store.getTask(taskId);
    return store.listMessages(taskId);
  }

  /**
   * 拼本轮提示词。
   * `skills` 是本轮选用的技能（来自技能库），把它们的提示词追加到系统提示后——
   * 技能是"这一轮额外借用的能力"，不改变智能体本身。
   */
  function buildConversationPrompt(task, agent, history, userText, skills = [], currentDoc = null) {
    const skillBlock = skills.length
      ? `\n\n【本轮启用的技能】\n${skills.map((s) => `## ${s.name}\n${s.prompt ?? s.description ?? ''}`).join('\n\n')}`
      : '';
    const head = `${agent?.systemPrompt ? `${agent.systemPrompt}\n` : ''}${skillBlock}${skillBlock ? '\n' : ''}`;

    // 这一轮到底在做什么：按关联需求层级给出明确的工作范围，防止一股脑输出全部层级
    const req = task.requirementId
      ? store.listRequirements().find((r) => r.id === task.requirementId)
      : null;
    if (req) assertNewModelRequirement(req, '编辑产出清单');
    const plan = req ? outputPlanFor(req.level, task.kind) : null;
    const pb = plan?.playbook;
    const stageBlock = pb
      ? `\n【本环节的职责范围】
当前环节：${req.level} 的「${pb.activity}」
目标：${pb.goal}
${pb.produceLevel
  ? `本轮唯一允许产出的层级：${pb.produceLevel}（只产这一层，不要往下多走一层）`
  : pb.outputKind === 'design-doc'
    ? '本轮产出只有 AR 软件实现设计文档，不修改代码、不产出任何需求条目'
    : pb.outputKind === 'design-code'
      ? '本轮产出是 AR 软件实现设计文档 + 代码实现，不产出任何需求条目'
      : pb.outputKind === 'doc'
        ? '本轮产出只有一份客户需求分析文档，不产出任何需求条目/清单'
        : '本轮产出是业务代码和测试用例代码，不生成设计文档、不产出任何需求条目'}
禁止：${pb.forbid}
验收标准要求：${pb.criteria}
示例：${pb.examples}
如果用户的要求超出本环节范围，直接说明「这属于后续环节，需要先把当前层产出定下来」，不要越级生成。\n`
      : '';

    const ctx = [
      `任务：${task.title}`,
      task.requirementId
        ? `需求：${req ? `${requirementCode(req.id)}（${req.level}）${req.title}` : task.requirementId}`
        : null,
      req?.acceptance ? `该需求的验收标准：${req.acceptance}` : null,
      task.templateId ? `作业模板：${task.templateId}@${task.templateVersion}` : null,
      task.kind === 'ar-code' && task.worktreePath
        ? `完整 AR 软件实现设计文档（只读上下文，编码前请先读取）：${arDesignContextPath(task)}`
        : null,
    ].filter(Boolean).join('\n');
    const past = history.slice(-8).map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`).join('\n');
    // 已有文档时把正文带上：用户往往要"基于这份文档改某一段"，不给全文智能体就会答偏
    const docBlock = currentDoc?.content
      ? `\n当前${currentDoc.docType ? `「${currentDoc.docType}」` : ''}文档（v${currentDoc.version}）内容：\n--- 文档开始 ---\n${String(currentDoc.content).slice(0, 8000)}${String(currentDoc.content).length > 8000 ? '\n…（后略）' : ''}\n--- 文档结束 ---\n`
      : '';
    return `${head}${stageBlock}${ctx}${docBlock}\n${past ? `此前的讨论：\n${past}\n\n` : ''}用户最新要求：${userText}\n\n请给出可执行的结果；如果要改方案，直接给出修改后的版本。如果用户要求修改当前文档，请**说明改哪一段、改成什么**，不要整篇重写。`;
  }

  /**
   * 一轮讨论：把用户的话追加进会话，带上历史调用智能体，再把回复记进会话。
   * 不改变任务状态——状态由「提交审核」显式推进。
   */
  async function runTaskTurn(taskId, { content, by, skills, actor, timeoutMs = turnTimeoutMs } = {}) {
    return runTaskTurnInner(taskId, { content, by, skills, actor, timeoutMs, onLine: null });
  }

  /**
   * 异步一轮讨论：立刻返回 turnId，前端轮询进度。
   * 起因：一轮真调模型要 2–4 分钟，同步等待既不能看进度，也容易超时/断线丢结果。
   */
  const activeTurns = new Map();
  // taskId → 最近一轮（含批量作业的后台轮次），会话页靠它轮询实时输出
  const taskLatestTurns = new Map();
  const TURN_TTL = 30 * 60 * 1000;

  function createTurnRecord(taskId, extra = {}) {
    const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const rec = {
      turnId, taskId, status: 'running', ok: null, error: null,
      lines: [], startedAt: Date.now(), finishedAt: null,
      stage: null, ...extra,
    };
    activeTurns.set(turnId, rec);
    taskLatestTurns.set(taskId, rec);
    return rec;
  }

  function finishTurnRecord(rec, patch = {}) {
    Object.assign(rec, patch, { finishedAt: rec.finishedAt ?? Date.now() });
    const timer = setTimeout(() => {
      activeTurns.delete(rec.turnId);
      if (taskLatestTurns.get(rec.taskId) === rec) taskLatestTurns.delete(rec.taskId);
    }, TURN_TTL);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function taskLiveTurn(taskId) {
    const rec = taskLatestTurns.get(taskId);
    if (!rec) return null;
    return {
      turnId: rec.turnId, taskId, status: rec.status, ok: rec.ok, error: rec.error,
      stage: rec.stage ?? null,
      lines: rec.lines.slice(-300),
      elapsedMs: (rec.finishedAt ?? Date.now()) - rec.startedAt,
    };
  }

  function startTaskTurn(taskId, { content, by, skills, actor } = {}) {
    store.getTask(taskId);   // 不存在直接 404
    if (!String(content ?? '').trim()) throw new DomainError('内容不能为空', 400);
    const rec = createTurnRecord(taskId);

    runTaskTurnInner(taskId, {
      content, by, skills, actor, timeoutMs: turnTimeoutMs,
      onLine: (l) => { if (rec.lines.length < 2000) rec.lines.push(l); },
    }).then((r) => {
      finishTurnRecord(rec, { status: 'done', ok: r.ok });
    }).catch((e) => {
      finishTurnRecord(rec, { status: 'failed', ok: false, error: e.message });
    });

    return { turnId: rec.turnId, status: 'running' };
  }

  function getTaskTurn(taskId, turnId) {
    const rec = activeTurns.get(turnId);
    if (!rec || rec.taskId !== taskId) throw new DomainError('这一轮讨论不存在或已过期（30 分钟）', 404);
    return {
      turnId, taskId, status: rec.status, ok: rec.ok, error: rec.error,
      lines: rec.lines.slice(-300),
      elapsedMs: (rec.finishedAt ?? Date.now()) - rec.startedAt,
      messages: rec.status === 'done' ? store.listMessages(taskId) : null,
    };
  }

  async function runTaskTurnInner(taskId, { content, by, skills: skillNames, actor, timeoutMs = turnTimeoutMs, onLine = null, ignoreProjectTimeout = false } = {}) {
    let task = store.getTask(taskId);
    // 讨论也要看权限：只有项目经理或该需求责任人能对话，其他人只读
    if (task.requirementId && actor) assertCanWork(actor, task.requirementId, { action: '讨论这条需求' });
    if (task.requirementId) {
      const req = store.listRequirements().find((r) => r.id === task.requirementId);
      if (req) assertNewModelRequirement(req, '继续讨论/生成');
    }
    // 取消/失败的任务重新发消息继续讨论时，先把状态刷新为可编辑（重新触发）
    if (['cancelled', 'failed'].includes(task.state)) task = reviveTaskForResume(taskId, '继续讨论');
    // 项目可以单独设超时，没有就用全局默认；批量作业传 ignoreProjectTimeout 保持不限制
    const projectTimeout = Number(store.getProject(task.projectId)?.taskTimeoutMs);
    if (!ignoreProjectTimeout && Number.isFinite(projectTimeout) && projectTimeout > 0) timeoutMs = projectTimeout;
    // AR 编码任务第一次执行前才准备工作树；非 Git 项目由 ensureTaskWorkspace 降级并记一条系统消息
    if (task.workspaceMode === 'worktree') {
      try {
        await ensureTaskWorkspace(taskId);
        task = store.getTask(taskId);
        if (task.kind === 'ar-code') syncArDesignContext(task);
      } catch (e) {
        throw new DomainError(`准备工作树失败：${e.message}`, 400);
      }
    }
    const text = String(content ?? '').trim();
    if (!text) throw new DomainError('内容不能为空', 400);
    const agent = task.agentId ? store.listAgents().find((a) => a.id === task.agentId) : null;
    // 本轮技能：从技能库取，找不到就跳过并提示（不让整轮失败）
    const pickedSkills = [];
    const missingSkills = [];
    const requestedSkills = [...new Set([
      ...(agent?.skills ?? []),
      ...(skillNames ?? []),
    ].map(String))];
    for (const name of requestedSkills) {
      const sk = store.listSkills(task.projectId).concat(store.listSkills());
      const hit = sk.find((s) => s.name === name);
      if (hit) pickedSkills.push(hit); else missingSkills.push(name);
    }
    const history = store.listMessages(taskId);
    store.addMessage({ taskId, role: 'user', author: by ?? null, content: text });
    if (pickedSkills.length) {
      store.addMessage({
        taskId, role: 'system', author: 'system',
        content: `本轮启用技能：${pickedSkills.map((s) => s.name).join('、')}${missingSkills.length ? `（未找到：${missingSkills.join('、')}）` : ''}`,
      });
      store.putTask({ ...store.getTask(taskId), skillsJson: pickedSkills.map((s) => s.name) });
    }

    const executorId = task.executorId ?? agent?.executorId;
    if (!executorId) throw new DomainError('该任务没有执行器，无法调用智能体', 400);
    const binPath = resolveBin(executorId === 'claude-code' ? 'claude' : executorId, { explicit: executorBins[executorId] });
    let command;
    try {
      command = makeCommand({
        executorId,
        prompt: buildConversationPrompt(
          task, agent, history, text, pickedSkills,
            // 编码阶段以已审核的 AR 软件实现设计文档为上下文，避免被后续代码变更说明覆盖
          task.requirementId
            ? ((task.kind === 'ar-code' || task.kind === 'ar-design')
              ? (latestRequirementDocs(task.requirementId).find((d) => d.docType === 'ar-design') ?? null)
              : (latestRequirementDocs(task.requirementId)[0] ?? null))
            : null,
        ),
        model: task.model ?? agent?.model ?? null,
        binPath,
      });
    } catch (e) {
      throw new DomainError(e.message, 400);
    }

    const lines = [];
    const res = await execute({
      command,
      cwd: resolveTaskCwd(task),
      timeoutMs,
      idleTimeoutMs,
      envUnset: ['NODE_TEST_CONTEXT'],
      onLog: (l) => { lines.push(l); onLine?.(l); },
    });
    const reply = lines.filter((l) => l.stream === 'stdout').map((l) => l.text).join('\n').trim()
      || lines.filter((l) => l.stream === 'stderr').map((l) => l.text).join('\n').trim()
      || '(智能体没有返回内容)';
    store.addMessage({ taskId, role: 'agent', author: agent?.name ?? executorId, content: reply });
    // 智能体可能在本轮把分析文档直接写进工作目录：自动收为需求文档
    if (task.requirementId) {
      try { syncTaskWorkspaceDocs(task, { by }); } catch { /* 文件采集失败不阻断本轮讨论 */ }
    }

    const ok = res.exitCode === 0 && !res.timedOut && !res.idleTimedOut;
    if (ok && task.requirementId && task.kind === 'ar-code') {
      try { await ensureCodeChangeDoc(task, { by }); } catch { /* 代码变更说明生成失败不阻断本轮讨论 */ }
    }
    if (!ok) {
      // 失败要说清楚"卡在哪"：超时的时候，已产出的内容才是最有价值的线索
      const stdoutLines = lines.filter((l) => l.stream === 'stdout').length;
      const lastLines = lines.slice(-3).map((l) => `[${l.stream}] ${String(l.text).slice(0, 160)}`).join(' | ');
      const reason = res.idleTimedOut
        ? `执行卡死：连续 ${Math.round(idleTimeoutMs / 1000)} 秒没有任何输出，已终止（已产出 ${stdoutLines} 行）`
        : res.timedOut
          ? `超时（${timeoutMs > 0 ? Math.round(timeoutMs / 1000) + ' 秒内没跑完' : '未知上限'}，已产出 ${stdoutLines} 行）`
          : `退出码 ${res.exitCode}（已产出 ${stdoutLines} 行）`;
      store.addMessage({
        taskId, role: 'system', author: 'system',
        content: `本轮调用失败：${reason}${lastLines ? `\n最后的输出：${lastLines}` : '\n没有任何输出'}`,
      });
    }
    return { ok, durationMs: res.durationMs, messages: store.listMessages(taskId) };
  }

  /**
   * 提交审核：必须指定审核人，并附上要落成的 SR/AR 产出清单。
   * 产出先存草稿（task_output），**审核通过才落成真实需求**——否则打回时需求树已被污染。
   */
  /** 取消/失败的任务重新开始讨论或提交时，自动恢复为可编辑状态（重新触发状态刷新） */
  function reviveTaskForResume(taskId, reason) {
    const cur = store.getTask(taskId);
    if (!['cancelled', 'failed'].includes(cur.state)) return cur;
    const oldLabel = cur.state === 'cancelled' ? '已取消' : '失败';
    const revived = store.putTask({
      ...cur, state: 'draft',
      reviewState: null, reviewer: null, reviewedAt: null, reviewNote: null,
      startedAt: null, finishedAt: null,
    });
    store.addMessage({
      taskId, role: 'system', author: 'system',
      content: `任务已重新激活（原状态：${oldLabel}），${reason}`,
    });
    return revived;
  }

  /**
   * 已审核通过的任务，如果它生成的下级需求被删除/缺失，就允许重新提交审核。
   * 用 task_output 的 level + title 与当前未删除的下级需求匹配，避免重复生成。
   */
  function taskReopenInfo(task) {
    if (!task || task.state !== 'done' || task.reviewState !== 'approved') {
      return { canReopen: false, reason: null, missingOutputs: 0, activeChildren: 0 };
    }
    if (!task.requirementId) {
      return { canReopen: false, reason: '该任务没有关联需求，不能重新生成下级需求', missingOutputs: 0, activeChildren: 0 };
    }
    const all = store.listRequirements();
    const parent = all.find((r) => r.id === task.requirementId);
    if (!parent || parent.deletedAt) {
      return { canReopen: false, reason: '关联需求不存在或已删除，不能重新生成下级需求', missingOutputs: 0, activeChildren: 0 };
    }
    if (parent.level === 'AR') {
      return { canReopen: false, reason: 'AR 编码实现任务已审核通过，不重新生成下级需求', missingOutputs: 0, activeChildren: 0 };
    }
    const activeChildren = all.filter((r) => r.parentId === parent.id && !r.deletedAt);
    const outputs = store.listTaskOutputs(task.id);
    const missingOutputs = outputs.filter((o) => !activeChildren.some((c) => c.level === o.level && c.title === o.title));
    const canReopen = activeChildren.length === 0 || missingOutputs.length > 0;
    if (canReopen) {
      return {
        canReopen: true,
        reason: activeChildren.length === 0
          ? '原审核通过生成的下级需求已全部删除，可重新提交审核并重新生成'
          : `有 ${missingOutputs.length} 条清单产出对应的下级需求已删除或变更，可重新提交审核`,
        missingOutputs: missingOutputs.length,
        activeChildren: activeChildren.length,
      };
    }
    return {
      canReopen: false,
      reason: `已审核通过且仍有 ${activeChildren.length} 条下级需求存在；如需重新生成，请先删除这些下级需求`,
      missingOutputs: 0,
      activeChildren: activeChildren.length,
    };
  }

  function reopenApprovedTaskForRegeneration(taskId, reason) {
    const cur = store.getTask(taskId);
    if (cur.state !== 'done' || cur.reviewState !== 'approved') return cur;
    const info = taskReopenInfo(cur);
    if (!info.canReopen) throw new DomainError(info.reason ?? '该任务不能重新提交审核', 409);
    const revived = store.putTask({
      ...cur, state: 'draft',
      reviewState: null, reviewer: null, reviewedAt: null, reviewNote: null,
      startedAt: null, finishedAt: null,
    });
    const why = reason ?? info.reason ?? '重新提交审核';
    store.addMessage({
      taskId, role: 'system', author: 'system',
      content: `任务已重新打开（原状态：已审核通过），${why}。`,
    });
    if (cur.requirementId) {
      store.addComment({
        requirementId: cur.requirementId, author: 'system', role: 'system',
        body: `作业重新打开：${cur.title}；${why}（原审核通过生成的下级需求已删除或缺失）`,
      });
    }
    return revived;
  }

  function submitTaskReview(taskId, { reviewer, outputs, by, actor } = {}) {
    let task = store.getTask(taskId);
    if (task.requirementId && actor) assertCanWork(actor, task.requirementId, { action: '提交这条需求的审核' });
    if (task.requirementId) {
      const req = store.listRequirements().find((r) => r.id === task.requirementId);
      if (req) assertNewModelRequirement(req, '提交审核/生成下级');
    }
    if (task.requirementId) {
      try { syncTaskWorkspaceDocs(task, { by }); } catch { /* 文档采集失败不阻断提交；后续硬门槛会提示补文档 */ }
    }
    // 已有讨论结果的取消/失败任务：用户再次提交审核即视为重新执行，刷新任务状态
    if (['cancelled', 'failed'].includes(task.state)) {
      const hasAgent = store.listMessages(taskId).some((m) => m.role === 'agent');
      if (hasAgent) task = reviveTaskForResume(taskId, '继续提交审核');
    }
    if (task.state === 'done' && task.reviewState === 'approved') {
      const reopen = taskReopenInfo(task);
      if (!reopen.canReopen) {
        throw new DomainError(reopen.reason ?? '该任务已审核通过，无需再提交', 409);
      }
      task = reopenApprovedTaskForRegeneration(taskId, reopen.reason);
    }
    if (['done', 'cancelled'].includes(task.state)) throw new DomainError(`任务已是 ${task.state}，不能提交审核`, 409);
    if (task.reviewState === 'approved') throw new DomainError('该任务已审核通过，无需再提交', 409);

    const messages = store.listMessages(taskId);
    if (!messages.some((m) => m.role === 'agent')) {
      throw new DomainError('还没有与智能体讨论过，先让智能体产出结果再提交审核', 400);
    }

    // 审核人必须是项目成员（允许指定自己，即自审）
    const reviewerName = String(reviewer ?? '').trim();
    if (!reviewerName) throw new DomainError('必须指定审核人（可以是自己）', 400);
    const members = store.listMembers(task.projectId);
    if (!members.some((m) => m.userName === reviewerName)) {
      throw new DomainError(`审核人 ${reviewerName} 不是项目成员，请先在「项目成员」里添加`, 400);
    }

    // 产出层级由关联需求决定：IR 作业只能交 SR，SR 作业只能交 AR，AR 作业不需要交需求
    const parent = task.requirementId
      ? store.listRequirements().find((r) => r.id === task.requirementId)
      : null;
    const plan = parent ? outputPlanFor(parent.level, task.kind) : null;
    if (parent && !plan) {
      throw new DomainError(`${parent.level} 不适合直接派作业：请把作业挂在 IR / SR / AR 上`, 400);
    }
    const cleaned = validateOutputs(outputs, {
      allowedLevels: plan?.allowedLevels ?? ['SR', 'AR'],
      // AR 层审核的是代码，本来就没有清单；没关联需求的作业也不产子需求，同样不拦
      allowEmpty: !parent || parent.level === 'AR' || Boolean(plan && plan.allowedLevels.length === 0),
    });
    // 硬门槛：这一层必须先沉淀出文档。手工录入也算，避免模型挂了就永远交不上去
    if (task.requirementId) {
      const req = store.listRequirements().find((r) => r.id === task.requirementId);
      if (req?.level === 'AR' && task.kind === 'ar-code' && !arDesignApproved(req.id)) {
        throw new DomainError('AR 软件实现设计尚未审核通过，不能提交编码作业', 400);
      }
      const docMeta = req ? docMetaForTask(task, req.level) : null;
      const hasDoc = req && task.kind === 'ar-design'
        ? hasRequirementDocType(req.id, 'ar-design')
        : req && task.kind === 'ar-code'
          ? hasRequirementDocType(req.id, 'code-change')
          : req ? hasRequirementDoc(req.id) : true;
      if (docMeta && !hasDoc) {
        throw new DomainError(
          `缺少「${docMeta.label}」文档：先在讨论页生成，或点「手工录入」补一份`,
          400,
        );
      }
    }
    const saved = store.setTaskOutputs(taskId, cleaned);

    const reviewerLabel = members.find((m) => m.userName === reviewerName)?.userName ?? reviewerName;
    const arReviewLabel = parent?.level === 'AR'
      ? (task.kind === 'ar-design' ? 'AR 软件实现设计审核' : task.kind === 'ar-code' ? '编码审核' : 'AR 实现审核')
      : null;
    const reviewLabel = parent?.level === 'RR' ? '客户需求分析审核' : (arReviewLabel ?? '设计审核');
    const updated = store.putTask({
      ...task, state: 'review', reviewer: reviewerName, reviewState: 'pending',
      reviewedAt: null, reviewNote: null,
    });
    store.addMessage({
      taskId, role: 'system', author: by ?? 'system',
      content: parent?.level === 'AR'
        ? `已提交${reviewLabel}（提交人 ${by ?? '成员'}，审核人 ${reviewerLabel}）`
        : `已提交审核（提交人 ${by ?? '成员'}，审核人 ${reviewerLabel}），产出 ${cleaned.length} 条 ${plan?.allowedLevels?.join('/') ?? 'SR/AR'} 待审核通过后生成`,
    });
    if (task.requirementId) {
      store.addComment({
        requirementId: task.requirementId, author: by ?? 'system', role: 'system',
        body: parent?.level === 'AR'
          ? `提交${reviewLabel}：${task.title} → 审核人 ${reviewerLabel}`
          : `${parent?.level === 'RR' ? '提交客户需求分析审核' : '提交设计审核'}：${task.title} → 审核人 ${reviewerLabel}；待生成 ${cleaned.length} 条（${cleaned.map((o) => o.level).join('/')}）`,
      });
    }
    return { task: updated, outputs: saved, messages: store.listMessages(taskId) };
  }

  function taskOutputs(taskId) {
    store.getTask(taskId);
    return store.listTaskOutputs(taskId);
  }

  /**
   * 讨论过程中保存产出清单草稿。
   * 和提交审核时的校验不同：这里允许清单暂时不完整（边讨论边补），只挡住明显非法的层级。
   */
  function saveTaskOutputs(taskId, { outputs = [] } = {}) {
    const task = store.getTask(taskId);
    const req = task.requirementId
      ? store.listRequirements().find((r) => r.id === task.requirementId)
      : null;
    const plan = req ? outputPlanFor(req.level, task.kind) : null;
    const allowed = plan?.allowedLevels ?? null;
    const cleaned = (Array.isArray(outputs) ? outputs : []).map((o, i) => {
      const level = String(o?.level ?? '').trim().toUpperCase();
      const title = String(o?.title ?? '').trim();
      if (!title) throw new DomainError(`第 ${i + 1} 条缺少标题`, 400);
      if (!['RR', 'IR', 'SR', 'AR'].includes(level)) {
        throw new DomainError(`第 ${i + 1} 条层级不合法：${o?.level}`, 400);
      }
      if (allowed && !allowed.includes(level)) {
        // allowedLevels 为空 = 本环节不产出需求条目（AR 的产出是代码）
        throw new DomainError(
          allowed.length
            ? `第 ${i + 1} 条层级 ${level} 超出本环节范围（只允许 ${allowed.join(' / ')}）`
            : `第 ${i + 1} 条：本环节产出的是代码，不产出需求条目`,
          400,
        );
      }
      return {
        level, title,
        description: String(o?.description ?? '').trim() || null,
        acceptance: String(o?.acceptance ?? '').trim() || null,
        owner: String(o?.owner ?? '').trim() || null,
        seq: i + 1,
      };
    });
    return store.setTaskOutputs(taskId, cleaned);
  }

  /**
   * 用智能体从讨论里抽取下一层候选（不落库，给用户确认）。
   * 与知识生成同一套做法：强约束提示词 + 容错解析 + 逐条校验。
   */
  async function extractTaskOutputs(taskId, { agentId, timeoutMs = 180000 } = {}) {
    const task = store.getTask(taskId);
    const req = task.requirementId ? store.listRequirements().find((r) => r.id === task.requirementId) : null;
    if (req) assertNewModelRequirement(req, '抽取下一层清单');
    // 本环节允许的层级：RR→IR、IR→SR、SR→AR、AR→（不产需求）
    const plan = req ? outputPlanFor(req.level, task.kind) : null;
    // AR 层产出代码，不需要也不允许调用模型抽取下一层清单
    if (plan && plan.allowedLevels.length === 0) {
      return { items: [], errors: [], agent: null, ok: true, skipped: true, exitCode: 0, tail: [] };
    }
    if (req) {
      try { syncTaskWorkspaceDocs(task); } catch { /* 后续仍可基于已有文档/讨论抽取 */ }
    }
    const allDocs = req ? latestRequirementDocs(req.id) : [];
    const currentDocs = allDocs.some((d) => d.filePath) ? allDocs.filter((d) => d.filePath) : allDocs;
    const structured = req
      ? parseStructuredOutputsFromDocs(currentDocs, { allowedLevels: plan?.allowedLevels ?? [] })
      : { items: [], errors: [] };
    if (structured.items.length) {
      return {
        items: structured.items,
        errors: structured.errors,
        outputs: structured.items,
        agent: null, ok: true, source: 'markdown', exitCode: 0, tail: [],
      };
    }
    const messages = store.listMessages(taskId);
    if (!messages.some((m) => m.role === 'agent')) {
      throw new DomainError('还没有与智能体讨论过，没有可抽取的内容', 400);
    }
    const agent = agentId
      ? store.listAgents().find((a) => a.id === agentId)
      : (task.agentId ? store.listAgents().find((a) => a.id === task.agentId) : null)
        ?? pickAgent(task.projectId);
    if (!agent) throw new DomainError('没有可用的智能体，请先在「智能体」页建一个', 400);

    const binPath = resolveBin(agent.executorId === 'claude-code' ? 'claude' : agent.executorId,
      { explicit: executorBins[agent.executorId] });
    const command = makeCommand({
      executorId: agent.executorId,
      prompt: buildOutputExtractPrompt({
        taskTitle: task.title,
        requirementId: task.requirementId,
        requirementTitle: req?.title ?? null,
        discussion: buildDiscussionDigest(messages),
        currentDocs,
    // 按层级限定抽取范围：RR 只许提 IR、IR 只许提 SR、SR 只许提 AR
      playbook: req ? outputPlanFor(req.level, task.kind)?.playbook ?? null : null,
      }),
      model: agent.model ?? null,
      binPath,
    });

    const lines = [];
    const res = await execute({
      command, cwd: resolveTaskCwd(task), timeoutMs, idleTimeoutMs,
      envUnset: ['NODE_TEST_CONTEXT'],
      onLog: (l) => lines.push(l),
    });
    if (res.idleTimedOut) {
      return {
        items: [], errors: [`执行卡死：连续 ${Math.round(idleTimeoutMs / 1000)} 秒没有任何输出，已终止`],
        agent: agent.name, ok: false, exitCode: res.exitCode, tail: [],
      };
    }
  const raw = lines.filter((l) => l.stream === 'stdout').map((l) => l.text).join('\n');
  // 按本环节允许的层级解析：RR 只认 IR、IR 只认 SR、SR 只认 AR……否则会把正常产出全判成非法
  let { items, errors } = parseOutputJson(raw, { allowedLevels: plan?.allowedLevels ?? undefined });
  // 模型偶尔不按 JSON 输出，而是直接给 Markdown 表格/清单；再从原始输出里解析一次
  if (!items.length) {
    const markdown = parseStructuredOutputsFromDocs(
      [{ title: '模型输出', content: raw }],
      { allowedLevels: plan?.allowedLevels ?? [] },
    );
    if (markdown.items.length) {
      items = markdown.items;
      errors = markdown.errors;
    }
  }
  return {
      items, errors, agent: agent.name,
      ok: res.exitCode === 0 && items.length > 0,
      exitCode: res.exitCode,
      tail: lines.slice(-6).map((l) => `[${l.stream}] ${l.text}`),
    };
  }

  /**
   * 审核：RR 通过 → 按 IR 清单生成多条 IR；IR/SR 通过 → 批量生成下一层；AR 通过 → 归档代码；打回 → 任务回 draft。
   * 生成过程若某条失败，已创建的回滚（软删），保证要么全成要么全不成。
   */
  async function reviewTask(taskId, { decision, note, user } = {}) {
    const task = store.getTask(taskId);
    if (task.requirementId) {
      const req = store.listRequirements().find((r) => r.id === task.requirementId);
      if (req) assertNewModelRequirement(req, '审核并生成下级');
    }
    if (task.requirementId) {
      try { syncTaskWorkspaceDocs(task, { by: user?.username }); } catch { /* 文档采集失败不阻断审核 */ }
    }
    const by = user?.username ?? null;
    const dec = String(decision ?? '').trim();
    if (!['approve', 'reject'].includes(dec)) throw new DomainError("decision 只支持 approve / reject", 400);
    if (task.reviewState === 'approved') throw new DomainError('该任务已审核通过，不能重复审核', 409);

    // 权限：指定的审核人本人，或该项目经理
    const isReviewer = task.reviewer && task.reviewer === by;
    const canManage = isProjectManager(user, task.projectId);
    if (!isReviewer && !canManage) throw new DomainError('只有该任务的审核人或项目经理可以审核', 403);

    const now = new Date().toISOString();
    if (dec === 'reject') {
      const reason = String(note ?? '').trim();
      if (!reason) throw new DomainError('打回必须写审核意见', 400);
      const updated = store.putTask({
        ...task, state: 'draft', reviewState: 'rejected', reviewedAt: now, reviewNote: reason,
      });
      store.addMessage({
        taskId, role: 'system', author: by ?? 'system',
        content: `审核被打回（${by ?? '审核人'}）：${reason}\n请继续讨论修正后重新提交。`,
      });
      if (task.requirementId) {
        store.addComment({
          requirementId: task.requirementId, author: by ?? 'system', role: 'system',
          body: `设计审核被打回：${task.title} —— ${reason}`,
        });
      }
      return { task: updated, created: [], rejected: true };
    }

    // 通过：按关联需求的层级决定产出什么
    if (!task.requirementId) throw new DomainError('该任务没有关联需求，无法归档产出', 400);
    const parent = store.listRequirements().find((r) => r.id === task.requirementId);
    if (!parent) throw new DomainError(`关联需求不存在：${task.requirementId}`, 400);
    const plan = outputPlanFor(parent.level, task.kind);
    if (!plan) throw new DomainError(`${parent.level} 不适合直接派作业：请把作业挂在 IR / SR / AR 上`, 400);

    // AR 的实现作业：不产出子需求，改为归档代码变更 + 更新实现状态
    if (parent.level === 'AR') {
      if (task.kind === 'ar-design') {
        if (!hasRequirementDocType(parent.id, 'ar-design')) {
          throw new DomainError('AR 软件实现设计文档还不存在，不能审核通过', 400);
        }
        const done = store.putTask({
          ...task, state: 'done', reviewState: 'approved', reviewedAt: now,
          reviewNote: String(note ?? '').trim() || null,
        });
        store.addMessage({
          taskId, role: 'system', author: by ?? 'system',
          content: `AR 软件实现设计审核通过（${by ?? '审核人'}）：AR 进入编码实现阶段`,
        });
        store.addComment({
          requirementId: task.requirementId, author: by ?? 'system', role: 'system',
          body: `AR 软件实现设计审核通过：${task.title}；进入编码实现阶段`,
        });
        // 审核通过 = AR 状态进入 coding：如果还没有活跃的编码任务，自动发起编码批次。
        // 编码批次的 ar-code 任务由 runBatchJob 按 AR 状态创建/复用，不会在功能设计状态提前跑代码。
        let codeJob = null;
        let codeJobError = null;
        try {
          const activeCode = store.listTasks(task.projectId).some((t) =>
            t.requirementId === parent.id && t.kind === 'ar-code'
            && ['draft', 'running', 'review'].includes(t.state));
          if (!activeCode && user) {
            const codeAgent = pickArCodeAgent(task, task.projectId);
            if (!codeAgent) throw new DomainError('没有可用的代码开发智能体，无法自动启动编码作业', 400);
            const started = startBatchJob({
              user,
              projectId: task.projectId,
              requirementIds: [parent.id],
              agentId: codeAgent.id,
              // 不沿用设计批次的技能，避免 sr-functional-design 把编码任务带偏
              skills: [],
            });
            codeJob = started;
            store.addMessage({
              taskId, role: 'system', author: 'system',
              content: `已自动启动编码作业：${started.jobId}（智能体：${started.agentName}）`,
            });
            store.addComment({
              requirementId: task.requirementId, author: by ?? 'system', role: 'system',
              body: `AR 软件实现设计审核通过后自动启动编码作业：${started.jobId}；智能体 ${started.agentName}`,
            });
          }
        } catch (e) {
          // 自动启动失败不回滚软件实现设计审核，但必须留下可见提示，供人工重新发起编码作业。
          codeJobError = String(e.message ?? e).slice(0, 300);
          store.addMessage({
            taskId, role: 'system', author: 'system',
            content: `自动启动编码作业失败：${codeJobError}`,
          });
          store.addComment({
            requirementId: task.requirementId, author: by ?? 'system', role: 'system',
            body: `AR 软件实现设计审核通过，但自动启动编码作业失败：${codeJobError}`,
          });
        }
        return {
          task: done, created: [], design: true,
          codeJobId: codeJob?.jobId ?? null,
          codeJobAgent: codeJob?.agentName ?? null,
          codeJobError,
        };
      }
      if (task.kind === 'ar-code') {
        if (!arDesignApproved(parent.id)) {
          throw new DomainError('AR 软件实现设计尚未审核通过，不能审核编码作业', 400);
        }
        if (!hasRequirementDocType(parent.id, 'code-change')) {
          await ensureCodeChangeDoc(task, { by });
        }
        if (!hasRequirementDocType(parent.id, 'code-change')) {
          throw new DomainError('代码变更说明还不存在，不能审核通过', 400);
        }
      } else if (!hasRequirementDoc(parent.id)) {
        throw new DomainError('AR 软件实现设计文档还不存在，不能审核通过', 400);
      }
      const impl = await archiveArImplementation({ task, parent, by, note });
      const done = store.putTask({ ...task, state: 'done', reviewState: 'approved', reviewedAt: now, reviewNote: String(note ?? '').trim() || null });
      store.addMessage({
        taskId, role: 'system', author: by ?? 'system',
        content: `编码审核通过（${by ?? '审核人'}）：关联 ${impl.linked} 个代码文件${impl.mode === 'mtime' ? '（非 git 仓库，按修改时间推断）' : ''}`,
      });
      store.addComment({
        requirementId: task.requirementId, author: by ?? 'system', role: 'system',
        body: `AR 实现归档：${task.title}；关联 ${impl.linked} 个文件（${impl.files.slice(0, 5).join(', ')}${impl.files.length > 5 ? ' …' : ''}）`,
      });
      return { task: done, created: [], implementation: impl };
    }

    // RR 通过前必须已有客户需求分析文档；通过后按确认的 IR 清单生成（一个 RR 可对应多条 IR）
    if (parent.level === 'RR' && !hasRequirementDoc(parent.id)) {
      throw new DomainError('RR 客户需求分析文档还不存在，不能审核通过', 400);
    }

    const outputs = validateOutputs(store.listTaskOutputs(taskId), { allowedLevels: plan.allowedLevels });
    const createdIds = [];
    const skipped = [];
    const existingChildren = store.listRequirements(task.projectId)
      .filter((r) => r.parentId === task.requirementId && !r.deletedAt);
    try {
      for (const o of outputs) {
        if (existingChildren.some((c) => c.level === o.level && c.title === o.title)) {
          skipped.push({ level: o.level, title: o.title });
          continue;
        }
        const rec = createRequirement({
          projectId: task.projectId, level: o.level, parentId: task.requirementId,
          title: o.title, description: o.description, acceptance: o.acceptance,
        });
        const owner = o.owner ?? parent.owner ?? null;
        if (owner) store.putRequirement({ ...rec, owner, updatedAt: now });
        existingChildren.push(rec);
        createdIds.push(rec.id);
      }
    } catch (e) {
      // 补偿：把已经创建的回滚（软删），避免半成品污染需求树
      for (const id of createdIds) {
        const rec = store.listRequirements().find((r) => r.id === id);
        if (rec) store.putRequirement({ ...rec, deletedAt: now, updatedAt: now });
      }
      throw new DomainError(`生成需求失败，已回滚：${e.message}`, 400);
    }

    // 父需求阶段推进一级（IR 设计完成 → design；SR 设计完成 → dev 之类），不直接跳到完成
    const PHASE_ORDER = ['discussion', 'design', 'dev', 'test', 'done'];
    const curIdx = PHASE_ORDER.indexOf(parent.phase ?? 'discussion');
    if (curIdx >= 0 && curIdx < PHASE_ORDER.length - 1) {
      store.putRequirement({ ...parent, phase: PHASE_ORDER[curIdx + 1], updatedAt: now });
    }

    const updated = store.putTask({ ...task, state: 'done', reviewState: 'approved', reviewedAt: now, reviewNote: String(note ?? '').trim() || null });
    const reviewLabel = parent.level === 'RR' ? '客户需求分析审核' : '设计审核';
    store.addMessage({
      taskId, role: 'system', author: by ?? 'system',
      content: `${reviewLabel}通过（${by ?? '审核人'}）：已生成 ${createdIds.length} 条 ${plan.allowedLevels.join('/')} ${createdIds.join(', ')}${skipped.length ? `；跳过 ${skipped.length} 条已存在的下级需求` : ''}`,
    });
    store.addComment({
      requirementId: task.requirementId, author: by ?? 'system', role: 'system',
      body: `${reviewLabel}通过：${task.title}；已生成 ${createdIds.length} 条 ${plan.allowedLevels.join('/')}（${createdIds.join(', ')}）${skipped.length ? `；跳过 ${skipped.length} 条已存在` : ''}`,
    });
    return { task: updated, created: createdIds, outputs, skipped };
  }

  /* ---------------- 需求文档：每层沉淀一份，可多版本迭代 ---------------- */

  /**
   * 工作区文件的归属：同一个文件第一次被哪条需求采集，就归哪条需求。
   * 批量作业共用项目工作目录时，避免后跑的 IR/SR 作业把别人的文档也收进来。
   */
  function workspaceFileOwners() {
    const owners = new Map();
    for (const r of store.listRequirements()) {
      for (const d of store.listRequirementDocs(r.id)) {
        if (!d.filePath) continue;
        const at = Date.parse(d.createdAt ?? '') || 0;
        const prev = owners.get(d.filePath);
        if (!prev || at < prev.at) owners.set(d.filePath, { requirementId: r.id, at });
      }
    }
    return owners;
  }

  function requirementDocsOwned(requirementId) {
    const id = resolveRequirementId(requirementId);
    const owners = workspaceFileOwners();
    return store.listRequirementDocs(id).filter((d) =>
      !d.filePath || owners.get(d.filePath)?.requirementId === id);
  }

  function docMatchText(text) {
    return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}_]+/gu, '');
  }

  function longestCommonSubstring(a, b) {
    const x = docMatchText(a);
    const y = docMatchText(b);
    if (!x || !y) return 0;
    let best = 0;
    let prev = new Array(y.length + 1).fill(0);
    for (let i = 1; i <= x.length; i += 1) {
      const row = new Array(y.length + 1).fill(0);
      for (let j = 1; j <= y.length; j += 1) {
        if (x[i - 1] === y[j - 1]) {
          row[j] = prev[j - 1] + 1;
          if (row[j] > best) best = row[j];
        }
      }
      prev = row;
    }
    return best;
  }

  function workspaceFileOwnershipScore(file, req) {
    const fileText = `${file?.title ?? ''} ${file?.fileName ?? ''} ${file?.relPath ?? ''}`;
    const reqText = String(req?.title ?? '');
    const shorter = Math.min(docMatchText(fileText).length, docMatchText(reqText).length);
    const common = longestCommonSubstring(fileText, reqText);
    if (common < 4) return 0;
    // 先看共同片段长度，片段相同时再用占比打破平局；避免短标题靠常见词抢归属
    return common + (shorter ? common / shorter : 0);
  }

  /** 该需求的所有文档版本（最新在前） */
  function listRequirementDocs(requirementId) {
    return requirementDocsOwned(requirementId);
  }

  /** 该需求当前是否已有文档（硬门槛用） */
  function hasRequirementDoc(requirementId) {
    return requirementDocsOwned(requirementId).length > 0;
  }

  function hasRequirementDocType(requirementId, docType) {
    return requirementDocsOwned(requirementId).some((d) => d.docType === docType);
  }

  /** 每个文档源只取最新一版：工作区文件按 filePath 分组，生成/手工文档按 docType 分组 */
  function latestRequirementDocs(requirementId) {
    const docs = requirementDocsOwned(requirementId);
    const seen = new Set();
    const out = [];
    for (const d of docs) {
      const key = d.filePath ? `file:${d.filePath}` : `${d.sourceKind}:${d.docType}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(d);
    }
    return out;
  }

  /**
   * 把任务工作目录里产出的 Markdown 自动收进需求文档。
   * 智能体已经写好的文档直接作为本层产出，不再额外调用模型重写。
   */
  function syncTaskWorkspaceDocs(task, { by } = {}) {
    if (!task?.requirementId) return { found: 0, imported: 0, updated: 0, docs: [], errors: [] };
    const req = store.listRequirements().find((r) => r.id === task.requirementId);
    if (!req || isLegacyRootedRequirement(req)) return { found: 0, imported: 0, updated: 0, docs: [], errors: [] };
    // AR 编码任务的说明文档由平台按代码差异生成，不从工作区 Markdown 采集
    if (task.kind === 'ar-code') return { found: 0, imported: 0, updated: 0, skipped: 0, docs: [], errors: [] };
  const root = resolveTaskCwd(task);
  const sinceMs = Date.parse(task.startedAt ?? task.createdAt ?? '') || 0;
  const scan = scanWorkspaceMarkdown(root, { sinceMs });
  const meta = docMetaForTask(task, req.level) ?? { docType: 'requirement-analysis' };
  const owners = workspaceFileOwners();
  const candidates = store.listRequirements()
    .filter((r) => r.projectId === req.projectId && !r.deletedAt);
  const latestByPath = new Map();
  for (const d of listRequirementDocs(req.id)) {
    if (d.filePath && !latestByPath.has(d.filePath)) latestByPath.set(d.filePath, d);
  }
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const touched = [];
  for (const f of scan.files) {
    const owner = owners.get(f.filePath);
    if (owner && owner.requirementId !== req.id) { skipped += 1; continue; }
    if (!owner) {
      const best = candidates
        .map((r) => ({ requirementId: r.id, score: workspaceFileOwnershipScore(f, r) }))
        .sort((a, b) => b.score - a.score)[0];
      if (best && best.requirementId !== req.id && best.score >= 4) { skipped += 1; continue; }
    }
    const prev = latestByPath.get(f.filePath);
      if (prev && prev.content === f.content) continue;
      const doc = store.putRequirementDoc({
        requirementId: req.id,
        docType: meta.docType,
        title: f.title || path.basename(f.filePath, path.extname(f.filePath)),
        content: f.content,
        summary: prev ? '任务产出文件更新' : '任务产出文件',
        filePath: f.filePath,
        sourceTaskId: task.id,
        sourceKind: 'workspace-file',
        createdBy: by ?? task.createdBy ?? null,
      });
      touched.push(doc);
      if (prev) updated += 1;
      else imported += 1;
    }
  return { found: scan.files.length, imported, updated, skipped, docs: touched, errors: scan.errors };
  }

  /** 手工录入一版文档：模型不可用时的兜底，同样满足门槛 */
  function saveManualDoc(requirementId, { title, content, by } = {}) {
    const id = resolveRequirementId(requirementId);
    const req = store.listRequirements().find((r) => r.id === id);
    if (!req) throw new DomainError(`需求不存在：${requirementId}`, 404);
    assertNewModelRequirement(req, '生成文档');
    const meta = docMetaForLevel(req.level);
    if (!meta) throw new DomainError(`${req.level} 没有对应的文档类型`, 400);
    const text = String(content ?? '').trim();
    if (!text) throw new DomainError('文档内容不能为空', 400);
    if (Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) {
      throw new DomainError(`文档太大（超过 ${Math.round(MAX_DOC_BYTES / 1024)}KB）`, 400);
    }
    return store.putRequirementDoc({
      requirementId: id, docType: meta.docType,
      title: String(title ?? '').trim() || `${meta.label}文档`,
      content: text, summary: '手工录入', sourceKind: 'manual', createdBy: by ?? null,
    });
  }

  /**
   * 生成文档新版本：把讨论记录 + 上一版全文交给模型，产出增量更新的文档。
   * 失败不写版本（避免污染版本线），错误原样返回给前端提示。
   */
  async function generateRequirementDoc(requirementId, { taskId, agentId, by, timeoutMs } = {}) {
    const id = resolveRequirementId(requirementId);
    const req = store.listRequirements().find((r) => r.id === id);
    if (!req) throw new DomainError(`需求不存在：${requirementId}`, 404);
    assertNewModelRequirement(req, '生成文档');
    const task = taskId ? store.getTask(taskId) : null;
    const meta = docMetaForTask(task, req.level);
    if (!meta) throw new DomainError(`${req.level} 没有对应的文档类型`, 400);

    // AR 编码阶段：代码变更说明由平台根据代码差异生成，不调用模型
    if (task?.kind === 'ar-code') {
      const doc = await ensureCodeChangeDoc(task, { by });
      return {
        ok: true, doc, docs: [doc], agent: null, source: 'code-change',
        previousVersion: doc?.version ?? null,
      };
    }
    // 智能体已在任务工作目录里写了 Markdown：直接收为需求文档，不再调用模型重新生成
    if (task) {
      const synced = syncTaskWorkspaceDocs(task, { by });
      const workspaceDocs = latestRequirementDocs(id).filter((d) => d.filePath && d.docType === meta.docType);
      if (workspaceDocs.length) {
        return {
          ok: true,
          doc: workspaceDocs[0],
          docs: workspaceDocs,
          agent: null,
          source: 'workspace',
          previousVersion: workspaceDocs[0]?.version ?? null,
          synced,
        };
      }
    }
    const messages = task ? store.listMessages(task.id) : store.listComments(id).map((c) => ({
      role: 'user', author: c.author, content: c.body, at: c.at,
    }));
    if (!messages.length) throw new DomainError('还没有讨论内容，先和智能体聊几轮再生成文档', 400);

    const agent = agentId
      ? store.listAgents().find((a) => a.id === agentId)
      : (task?.agentId ? store.listAgents().find((a) => a.id === task.agentId) : null) ?? pickAgent(req.projectId);
    if (!agent) throw new DomainError('没有可用的智能体，请先在「智能体」页建一个', 400);

    const previous = listRequirementDocs(id).find((d) => d.docType === meta.docType) ?? null;
    const binPath = resolveBin(agent.executorId === 'claude-code' ? 'claude' : agent.executorId,
      { explicit: executorBins[agent.executorId] });
    const command = makeCommand({
      executorId: agent.executorId,
      prompt: buildDocPrompt({
        level: req.level, requirement: req,
        discussion: buildDiscussionDigest(messages),
        previousDoc: previous, taskTitle: task?.title ?? '',
      }),
      model: agent.model ?? null,
      binPath,
    });

    const lines = [];
    const res = await execute({
      command,
      cwd: task ? resolveTaskCwd(task) : workspaceRoot,
      timeoutMs: timeoutMs ?? Math.min(turnTimeoutMs, 300000),
      idleTimeoutMs,
      envUnset: ['NODE_TEST_CONTEXT'],
      onLog: (l) => lines.push(l),
    });
    if (res.idleTimedOut) {
      return {
        ok: false,
        error: `执行卡死：连续 ${Math.round(idleTimeoutMs / 1000)} 秒没有任何输出，已终止`,
        agent: agent.name, previousVersion: previous?.version ?? null,
      };
    }
    const raw = lines.filter((l) => l.stream === 'stdout').map((l) => l.text).join('\n');
    const parsed = parseDocResult(raw);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, agent: agent.name, previousVersion: previous?.version ?? null };
    }
    const doc = store.putRequirementDoc({
      requirementId: id, docType: meta.docType,
      title: parsed.title ?? `${meta.label}文档`,
      content: parsed.content, summary: parsed.summary,
      sourceTaskId: task?.id ?? null, sourceKind: 'generated',
      createdBy: by ?? null,
    });
    store.addComment({
      requirementId: id, author: by ?? 'system', role: 'system',
      body: `生成${meta.label}文档 v${doc.version}${doc.summary ? `：${doc.summary}` : ''}`,
    });
    return {
      ok: true, doc, agent: agent.name,
      previousVersion: previous?.version ?? null,
      truncated: parsed.truncated,
    };
  }

  /** 两个版本的差异：行级对比 + 各自摘要 */
  function requirementDocDiff(requirementId, { from, to } = {}) {
    const id = resolveRequirementId(requirementId);
    const docs = listRequirementDocs(id);
    if (!docs.length) throw new DomainError('该需求还没有文档', 404);
    const toV = Number(to) || docs[0].version;
    const fromV = Number(from) || (docs.find((d) => d.version < toV)?.version ?? null);
    const next = docs.find((d) => d.version === toV);
    if (!next) throw new DomainError(`版本不存在：v${toV}`, 404);
    const base = fromV ? docs.find((d) => d.version === fromV) : null;
    if (fromV && !base) throw new DomainError(`版本不存在：v${fromV}`, 404);
    const diff = diffLines(base?.content ?? '', next.content);
    return {
      fromVersion: base?.version ?? null,
      toVersion: next.version,
      summary: next.summary,
      counts: diff.counts,
      lines: Array.isArray(diff) ? diff : diff.lines,
    };
  }

  /* ---------------- 批量作业：勾选一批需求，按序跑完讨论/文档/清单 ---------------- */

  const batchJobs = new Map();

  /** 只有跑完的批次才进入清理计时；执行中的批次不会因为超过 30 分钟被删掉 */
  function scheduleBatchCleanup(job) {
    const timer = setTimeout(() => batchJobs.delete(job.jobId), BATCH_RETENTION_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  /** 提交批量作业：先剔掉没权限的，再把剩下的排进队列后台跑 */
  function startBatchJob({ user, projectId, requirementIds = [], agentId, skills = [] } = {}) {
    if (!projectId) throw new DomainError('projectId 必填', 400);
    const ids = [...new Set((requirementIds ?? []).map(resolveRequirementId))].filter(Boolean);
    if (!ids.length) throw new DomainError('至少要选一条需求', 400);

    const all = store.listRequirements(projectId);
    const byId = new Map(all.map((r) => [r.id, r]));
    // 权限一次算好：勾几百条时不要每条都回读全量需求/任务
    const access = buildWorkAccess(user, projectId, {
      requirements: all,
      tasks: store.listTasks(projectId),
      assigneesByTask: groupAssignees(store.listAllAssignees()),
    });
    const picked = [];
    const skipped = [];
    for (const id of ids) {
      const req = byId.get(id);
      if (!req) { skipped.push({ requirementId: id, reason: '需求不存在' }); continue; }
      if (isLegacyRootedRequirement(req)) {
        skipped.push({ requirementId: id, code: requirementCode(id), reason: '旧模型需求（CR/OR 根）不进入新的批量流程' });
        continue;
      }
      if (!hasWorkAccess(access, id)) {
        skipped.push({ requirementId: id, code: requirementCode(id), reason: '你不是这条需求的责任人，也没有项目经理权限' });
        continue;
      }
      picked.push({ id: req.id, code: requirementCode(req.id), level: req.level, title: req.title });
    }
    if (!picked.length) {
      throw new DomainError(`选中的需求都没有作业权限（${skipped.map((s) => s.code ?? s.requirementId).join('、')}）`, 403);
    }

    const agent = agentId
      ? store.listAgents().find((a) => a.id === agentId)
      : pickAgent(projectId);
    if (!agent) throw new DomainError('没有可用的智能体，请先在「智能体」页建一个', 400);

    const job = createBatchJob({
      projectId, actor: user?.username ?? null,
      agentId: agent.id, agentName: agent.name, skills,
      requirements: picked,
    });
    batchJobs.set(job.jobId, job);

    runBatchJob(job, { agent, skills }).catch((e) => {
      job.status = 'failed';
      job.finishedAt = Date.now();
      console.warn('[batch] 批量作业异常：', e.message);
      scheduleBatchCleanup(job);
    });

    return { jobId: job.jobId, total: picked.length, skipped, agentName: agent.name };
  }

  /** 串行执行：一条跑完再下一条，单条失败不影响后续 */
  async function runBatchJob(job, { agent, skills }) {
    const systemUser = { username: job.actor ?? 'system', role: 'pm' };
    for (let i = 0; i < job.items.length; i += 1) {
      const item = job.items[i];
      if (job.cancelRequested) { item.status = 'skipped'; continue; }
      job.currentIndex = i;
      item.status = 'running';
      item.stage = 'preparing';
      item.startedAt = Date.now();
      const t0 = Date.now();
      let currentTask = null;
      let liveRec = null;
      let liveFailed = false;
      try {
        const req = store.listRequirements().find((r) => r.id === item.requirementId);
        if (!req) throw new DomainError('需求已不存在', 404);
        const arKind = req.level === 'AR' ? (arDesignApproved(req.id) ? 'ar-code' : 'ar-design') : null;

        // ① 作业：优先复用没结束的，没有就新建
        let task = store.listTasks(job.projectId)
          .filter((t) => t.requirementId === item.requirementId && (!arKind || t.kind === arKind || !t.kind))
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
        if (!task || ['done', 'cancelled'].includes(task.state)) {
          task = createTask({
            projectId: job.projectId, requirementId: item.requirementId,
            kind: arKind,
            title: `${item.code} ${item.title} · 批量作业`,
            agentId: agent.id, executorId: agent.executorId,
            createdBy: job.actor ?? null, actor: systemUser,
          });
        } else if (task.agentId !== agent.id) {
          task = store.putTask({ ...task, agentId: agent.id, executorId: agent.executorId, model: agent.model ?? task.model });
        }
        item.taskId = task.id;
        // 让作业看板能看到「执行中」：讨论/文档/（非 AR）抽清单期间任务置为 running
        currentTask = store.putTask({
          ...task, state: 'running',
          startedAt: task.startedAt ?? new Date().toISOString(),
        });

        // ② 讨论一轮
        item.stage = 'discussing';
        // 给会话页注册一轮可轮询的实时记录：后台批量讨论也能看到输出/进度
        liveRec = createTurnRecord(task.id, { stage: 'discussing' });
        const prompt = req.level === 'RR'
          ? `请按客户需求分析职责完成 ${item.code}（${item.title}）。\n`
            + 'RR 输入是一句话客户需求，请由需求经理做多维度分析，形成一份客户需求分析文档，并从文档中抽取 IR 清单（可多条）。\n'
            + '要求：每条 IR 必须带详细说明（来自客户需求分析文档正文），不要输出 SR/AR。'
          : req.level === 'AR'
            ? (arKind === 'ar-design'
              ? `请按 AR 软件实现设计职责完成 ${item.code}（${item.title}）。\n`
                + '只写一份能直接指导后续编码的 AR 软件实现设计文档；本阶段不要修改代码。\n'
                + '要求：不输出任何需求条目清单。'
                + `${req.acceptance ? `\n该需求的验收标准：${req.acceptance}` : ''}`
              : `请按 AR 编码实现职责完成 ${item.code}（${item.title}）。\n`
                + '严格按已审核通过的 AR 软件实现设计文档生成业务代码和测试用例代码，并完成自验证。\n'
                + '要求：不生成设计文档，不输出任何需求条目清单。'
                + `${req.acceptance ? `\n该需求的验收标准：${req.acceptance}` : ''}`)
            : `请按本环节职责完成 ${item.code}（${item.title}）的分析与设计。`
              + `${req.acceptance ? `\n该需求的验收标准：${req.acceptance}` : ''}`
              + '\n要求：给出可直接落成文档的结构，并列出下一层的分解要点。'
              + (req.level === 'SR'
                ? '\n写大型 Markdown 时必须分块：先写标题与章节骨架，再按小节/表格分批小步 write/edit；单次内容控制在约 2000–4000 字符，不要一次写整份文档或整章；完成后运行技能校验脚本直到 0 ERROR。'
                : '');
        // 批量大工程不受项目/全局超时限制：忽略项目覆盖，避免 30 分钟被砍
        const turn = await runTaskTurnInner(task.id, {
          content: prompt, by: job.actor ?? 'system', skills, actor: systemUser,
          onLine: (l) => { if (liveRec.lines.length < 2000) liveRec.lines.push(l); },
          ignoreProjectTimeout: true,
        });
        liveRec.stage = 'document';
        if (turn.ok === false) throw new DomainError('讨论这一轮没有成功（详见会话里的系统消息）', 400);

        // ③ 生成文档（自动，不用人点）
        item.stage = 'document';
        const doc = await generateRequirementDoc(item.requirementId, {
          taskId: task.id, agentId: agent.id, by: job.actor ?? 'system', timeoutMs: 0,
        });
        if (doc.ok) item.docVersion = doc.doc.version;
        else item.error = `文档：${doc.error}`;

        // ④ 抽下一层清单（落草稿；RR 抽 IR，IR 抽 SR，SR 抽 AR）；AR 产出代码，不抽清单
        if (req.level !== 'AR') {
          item.stage = 'extract';
          liveRec.stage = 'extract';
          try {
            const ex = await extractTaskOutputs(task.id, { agentId: agent.id, timeoutMs: 0 });
            if (ex.items?.length) {
              // 责任人一律是发起批量的人自己（模型可能瞎编 owner，不能信）；
              // 审核时若要换人，在审核界面的责任人下拉里改
              const mine = ex.items.map((o) => ({ ...o, owner: job.actor || null }));
              const saved = saveTaskOutputs(task.id, { outputs: mine });
              item.outputCount = saved.length;
            }
          } catch (e) {
            item.error = item.error ? `${item.error}；清单：${e.message}` : `清单：${e.message}`;
          }
        }

        // ⑤ 自动提交审核（审核人默认也是自己）：批量跑完直接进待我审核
        item.stage = 'submit';
        liveRec.stage = 'submit';
        try {
          const docOnly = req.level === 'AR';
          const pending = docOnly ? [] : store.listTaskOutputs(task.id);
          if (pending.length || docOnly) {
            submitTaskReview(task.id, {
              reviewer: job.actor, outputs: pending, by: job.actor ?? 'system',
              actor: systemUser,
            });
            item.reviewState = 'pending';
          }
        } catch (e) {
          item.error = item.error ? `${item.error}；提交审核：${e.message}` : `提交审核：${e.message}`;
        }

        // 提交审核成功会把任务置为 review；若没产出清单/提交失败，别让任务一直卡在 running
        const afterSubmit = store.getTask(task.id);
        if (afterSubmit && afterSubmit.state === 'running') {
          store.putTask({ ...afterSubmit, state: item.error ? 'failed' : 'draft' });
        }

        item.status = 'done';
        item.stage = 'done';
      } catch (e) {
        liveFailed = true;
        item.status = 'failed';
        item.stage = 'failed';
        item.error = String(e.message ?? e).slice(0, 200);
        if (currentTask) {
          const latest = store.getTask(currentTask.id);
          if (latest && latest.state === 'running') {
            try { store.putTask({ ...latest, state: 'failed', finishedAt: new Date().toISOString() }); } catch { /* 状态回写失败不掩盖原错误 */ }
          }
        }
      } finally {
        if (liveRec) {
          finishTurnRecord(liveRec, {
            status: liveFailed ? 'failed' : 'done', ok: !liveFailed,
            error: liveFailed ? (item.error ?? null) : null, stage: item.stage,
          });
        }
        item.durationMs = Date.now() - t0;
        item.finishedAt = Date.now();
      }
    }
    job.currentIndex = -1;
    finalizeBatch(job);
    scheduleBatchCleanup(job);
  }

  function canSeeBatchJob(user, job) {
    if (!user) return false;
    if (isAdmin(user)) return true;
    if (isProjectManager(user, job.projectId)) return true;
    return Boolean(job.actor) && job.actor === user.username;
  }

  /** 作业看板用：列出本项目的批量作业（执行中优先），供后台进度动态展示 */
  function listBatchJobs(user, projectId) {
    if (!projectId) throw new DomainError('projectId 必填', 400);
    const order = { running: 0, partial: 1, failed: 2, done: 3, cancelled: 4 };
    return [...batchJobs.values()]
      .filter((j) => j.projectId === projectId && canSeeBatchJob(user, j))
      .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .slice(0, 30)
      .map(batchView);
  }

  function batchJobStatus(jobId, { user } = {}) {
    const job = batchJobs.get(jobId);
    if (!job) throw new DomainError('批量作业不存在或已过期，请重新提交', 404);
    if (user && !canSeeBatchJob(user, job)) throw new DomainError('只有发起人或项目经理能查看该批量作业', 403);
    return batchView(job);
  }

  function cancelBatchJob(jobId, { user } = {}) {
    const job = batchJobs.get(jobId);
    if (!job) throw new DomainError('批量作业不存在或已过期', 404);
    if (user && !canSeeBatchJob(user, job)) throw new DomainError('只有发起人或项目经理能取消该批量作业', 403);
    job.cancelRequested = true;
    return { jobId, cancelRequested: true };
  }

  /** 待我审核的任务 */
  function pendingReviews(user, projectId) {
    return store.listTasks(projectId)
      .filter((t) => t.state === 'review' && (t.reviewState ?? 'pending') === 'pending')
      .filter((t) => t.reviewer === user?.username || !t.reviewer)
      .map((t) => ({
        id: t.id, title: t.title, requirementId: t.requirementId, projectId: t.projectId,
        reviewer: t.reviewer ?? null, submittedBy: t.createdBy ?? null,
        outputs: store.listTaskOutputs(t.id).length,
        canReview: t.reviewer === user?.username || !t.reviewer || isProjectManager(user, t.projectId),
      }));
  }

  /* ---------------- 需求批量导入 ---------------- */

  const IMPORT_LEVEL_ORDER = { RR: 0, IR: 1, SR: 2, AR: 3 };

  /**
   * 批量导入需求：按层级顺序创建（保证父需求先存在）。
   * 每一行独立报错，不会因为一行失败就整体放弃。
   */
  function importRequirements({ projectId, rows = [], by } = {}) {
    if (!projectId) throw new DomainError('projectId 必填', 400);
    if (!store.getProject(projectId)) throw new DomainError(`项目不存在：${projectId}`, 400);
    if (!Array.isArray(rows) || !rows.length) throw new DomainError('没有可导入的行', 400);

    const sorted = rows
      .map((r, i) => ({ ...r, __row: r.row ?? i + 2 }))   // 表头占第 1 行
      .sort((a, b) => (IMPORT_LEVEL_ORDER[String(a.level).toUpperCase()] ?? 9) - (IMPORT_LEVEL_ORDER[String(b.level).toUpperCase()] ?? 9) || a.__row - b.__row);

    // 父编号解析：
    //   "#N"  → 引用本批次第 N 行（表头算第 1 行），适合全新项目，不会和历史编号撞
    //   其他   → 必须是**本项目**里已有的需求（不能借用别的项目的编号）
    const rowToId = new Map();       // 行号 -> 新建出来的需求 id
    const projectReq = new Map(store.listRequirements(projectId).filter((r) => !r.deletedAt).map((r) => [r.id, r]));
    const resolveParent = (raw, row) => {
      const text = String(raw ?? '').trim();
      if (!text) return null;
      if (text.startsWith('#')) {
        const n = Number(text.slice(1));
        if (!Number.isInteger(n)) throw new DomainError(`父引用格式不对：${text}（应为 #行号）`);
        const id = rowToId.get(n);
        if (!id) throw new DomainError(`第 ${row} 行引用了 #${n}，但那一行还没成功创建（或行号不对）`);
        return id;
      }
      // 允许写展示编号（IR-001），内部统一用完整 id
      const resolved = resolveRequirementId(text);
      if (!projectReq.has(resolved)) {
        throw new DomainError(`本项目里没有需求 ${text}（跨项目编号不能借用；新建请用 #行号 引用同批次的上一行）`);
      }
      return resolved;
    };

    const created = [];
    const errors = [];
    for (const r of sorted) {
      try {
        const level = String(r.level ?? '').trim().toUpperCase();
        if (!IMPORT_LEVEL_ORDER.hasOwnProperty(level)) throw new DomainError(`层级不合法：${r.level}（应为 RR/IR/SR/AR）`);
        const parentId = resolveParent(r.parentId, r.__row);
        const rec = createRequirement({
          projectId, level, parentId,
          title: String(r.title ?? '').trim(),
          acceptance: String(r.acceptance ?? '').trim() || null,
        });
        if (r.owner) store.putRequirement({ ...rec, owner: String(r.owner).trim(), updatedAt: new Date().toISOString() });
        rowToId.set(r.__row, rec.id);
        projectReq.set(rec.id, rec);
        created.push({ row: r.__row, id: rec.id, level, title: rec.title });
      } catch (e) {
        errors.push({ row: r.__row, title: r.title ?? '', reason: e.message });
      }
    }
    return { created, errors, total: rows.length, ok: created.length };
  }

  function updateRequirement(id, patch = {}, { by } = {}) {
    id = resolveRequirementId(id);
    const cur = store.listRequirements().find((r) => r.id === id);
    if (!cur) throw new DomainError(`需求不存在：${id}`, 404);
    if (cur.deletedAt) throw new DomainError('该需求已删除，不能修改', 409);

    const next = { ...cur };
    const changes = [];
    for (const key of EDITABLE_FIELDS) {
      if (!(key in patch)) continue;
      const val = patch[key] === '' ? null : patch[key];
      if (val === next[key]) continue;
      if (key === 'title' && !String(val ?? '').trim()) throw new DomainError('标题不能为空', 400);
      if (key === 'status' && !['draft', 'testing', 'verified'].includes(String(val ?? 'draft'))) {
        throw new DomainError('status 只支持 draft / testing / verified', 400);
      }
    // 验收标准是门禁的判据：SR/AR 不允许清空
    if (key === 'acceptance' && ['SR', 'AR'].includes(cur.level) && !String(val ?? '').trim()) {
        throw new DomainError(`${cur.level} 的验收标准不能清空（阶段门与发布门槛依赖它）`, 400);
      }
      changes.push({ field: key, from: next[key] ?? null, to: val ?? null });
      next[key] = val ?? null;
    }
    if (!changes.length) return cur;

    next.updatedAt = new Date().toISOString();
    const saved = store.putRequirement(next);
    // 变更留痕：谁在什么时候改了什么（追溯历史靠它）
    store.addComment({
      requirementId: id, author: by ?? 'system', role: 'system',
      body: `变更：${changes.map((c) => `${c.field}（${fmt(c.from)} → ${fmt(c.to)}）`).join('；')}`,
    });
    return saved;
  }

  function fmt(v) {
    if (v === null || v === undefined || v === '') return '空';
    const s = String(v);
    return s.length > 40 ? `${s.slice(0, 40)}…` : s;
  }

  /** 软删除：从树上移除，但历史、评论、作业记录都留着（追溯要求） */
  /**
   * 删除需求：连同它下面的所有子孙一起删（RR → IR/SR/AR；IR → SR/AR）。
   *
   * 语义仍是**软删除**（历史、评论、作业记录保留），但会：
   *   - 级联把子孙都标记删除
   *   - 把这些需求下未完成的作业置为 cancelled（记录还在）
   *   - 移除相关关联边
   * 已进入「已发布」发布单的需求不允许删（交付过的东西不能凭空消失）。
   */
  function collectDescendants(all, rootId) {
    const childrenOf = new Map();
    for (const r of all) {
      if (!r.parentId || r.deletedAt) continue;
      if (!childrenOf.has(r.parentId)) childrenOf.set(r.parentId, []);
      childrenOf.get(r.parentId).push(r);
    }
    const out = [];
    const queue = [...(childrenOf.get(rootId) ?? [])];
    while (queue.length) {
      const cur = queue.shift();
      out.push(cur);
      queue.push(...(childrenOf.get(cur.id) ?? []));
    }
    return out;
  }

  /** 删除前预览：告诉用户会连带删掉什么（前端据此确认） */
  function deletePreview(id) {
    id = resolveRequirementId(id);
    const all = store.listRequirements();
    const cur = all.find((r) => r.id === id);
    if (!cur) throw new DomainError(`需求不存在：${id}`, 404);
    if (cur.deletedAt) throw new DomainError('该需求已删除', 409);

    const descendants = collectDescendants(all, id);
    const targets = [cur, ...descendants];
    const taskIds = store.listTasks().filter((t) => targets.some((x) => x.id === t.requirementId)).map((t) => t.id);
    const releasedIn = store.listReleases()
      .filter((r) => r.status === 'released' && (r.requirementIds ?? []).some((rid) => targets.some((x) => x.id === rid)));
    return {
      requirement: { id: cur.id, level: cur.level, title: cur.title },
      descendants: descendants.map((d) => ({ id: d.id, level: d.level, title: d.title })),
      tasks: taskIds,
      releasedIn: releasedIn.map((r) => r.version),
      blocked: releasedIn.length ? `已随发布单 ${releasedIn.map((r) => r.version).join(', ')} 交付，不能删除` : null,
    };
  }

  function deleteRequirement(id, { by, reason } = {}) {
    id = resolveRequirementId(id);
    const preview = deletePreview(id);
    if (preview.blocked) throw new DomainError(preview.blocked, 409);

    const all = store.listRequirements();
    const cur = all.find((r) => r.id === id);
    const ids = [cur.id, ...preview.descendants.map((d) => d.id)];
    const at = new Date().toISOString();

    // 1) 级联软删
    for (const rid of ids) {
      const rec = store.listRequirements().find((r) => r.id === rid);
      if (!rec) continue;
      store.putRequirement({ ...rec, deletedAt: at, updatedAt: at });
    }
    // 2) 相关作业：没结束的置为 cancelled（记录保留，便于追溯）
    let cancelled = 0;
    for (const t of store.listTasks()) {
      if (!ids.includes(t.requirementId)) continue;
      if (['done', 'cancelled'].includes(t.state)) continue;
      store.putTask({ ...t, state: 'cancelled', finishedAt: at });
      cancelled += 1;
    }
    // 3) 移除关联边
    const edges = store.listLinks().filter((l) => ids.includes(l.src) || ids.includes(l.dst));
    if (edges.length && typeof store.removeLink === 'function') {
      for (const e of edges) store.removeLink(e.src, e.dst, e.kind);
    }
    // 3.5) 未发布的发布单里把它摘掉，避免悬空引用（已发布的上面已经拒绝）
    let removedFromReleases = 0;
    for (const rel of store.listReleases()) {
      const hit = (rel.requirementIds ?? []).filter((rid) => ids.includes(rid));
      if (!hit.length) continue;
      store.putRelease({ ...rel, requirementIds: (rel.requirementIds ?? []).filter((rid) => !ids.includes(rid)) });
      removedFromReleases += hit.length;
    }
    // 4) 留痕：根需求一条汇总评论
    store.addComment({
      requirementId: id, author: by ?? 'system', role: 'system',
      body: `需求已删除${reason ? `：${reason}` : ''}（软删除，历史保留）`
        + `${preview.descendants.length ? `；级联删除 ${preview.descendants.length} 条子需求（${ids.slice(1).join(', ')}）` : ''}`
        + `${cancelled ? `；取消 ${cancelled} 个未完成作业` : ''}`
        + `${removedFromReleases ? `；从 ${removedFromReleases} 个未发布发布单中移除` : ''}`,
    });
    return { deleted: ids, descendants: preview.descendants.length, tasksCancelled: cancelled, removedFromReleases };
  }

  /**
   * 明细：一条需求的全生命周期档案——上游链路、下游分解、横向关联、
   * 设计说明、责任人、作业过程、讨论历史、涉及哪些发布。
   */
  function requirementDetail(id) {
    id = resolveRequirementId(id);
    const all = store.listRequirements();
    const rec = all.find((r) => r.id === id);
    if (!rec) throw new DomainError(`需求不存在：${id}`, 404);
    const wfMap = computeWorkflowStatuses(rec.projectId, { requirements: all, tasks: store.listTasks(rec.projectId) });
    const byId = new Map(all.map((r) => [r.id, r]));

    // 上游链路：从根到自身
    const path = [];
    let cursor = rec;
    const guard = new Set();
    while (cursor && !guard.has(cursor.id)) {
      guard.add(cursor.id);
      path.unshift({ id: cursor.id, level: cursor.level, title: cursor.title, phase: cursor.phase ?? null });
      cursor = cursor.parentId ? byId.get(cursor.parentId) : null;
    }

    const children = all.filter((r) => r.parentId === id && !r.deletedAt)
      .map((r) => ({ id: r.id, level: r.level, title: r.title, phase: r.phase ?? null, acceptance: r.acceptance ?? null }));

    const links = store.listLinks();
    const related = links
      .filter((l) => l.src === id || l.dst === id)
      .map((l) => {
        const otherId = l.src === id ? l.dst : l.src;
        const other = byId.get(otherId);
        return other ? { id: other.id, level: other.level, title: other.title, kind: l.kind, phase: other.phase ?? null } : null;
      })
      .filter(Boolean);

    const tasks = store.listTasks()
      .filter((t) => t.requirementId === id)
      .map((t) => {
        const runs = store.listExecRuns(t.id);
        const latest = runs.slice(-1)[0] ?? null;
        return {
          id: t.id, title: t.title, state: t.state, executorId: t.executorId, model: t.model,
          workdir: t.workdir, createdAt: t.createdAt, startedAt: t.startedAt, finishedAt: t.finishedAt,
          run: latest ? { id: latest.id, state: latest.state, exitCode: latest.exitCode, summary: latest.summary } : null,
        };
      })
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

    const runs = store.listRuns().filter((r) => r.requirementId === id)
      .map((r) => ({ id: r.id, template: `${r.templateId}@${r.templateVersion}`, state: r.state, attempts: r.attempts }));

    const releases = store.listReleases(rec.projectId)
      .filter((r) => (r.requirementIds ?? []).includes(id))
      .map((r) => ({ id: r.id, version: r.version, status: r.status, releasedAt: r.releasedAt ?? null }));

    const comments = store.listComments(id);
    const phaseHistory = comments
      .filter((c) => /阶段/.test(c.body) && /(推进|自动推进)/.test(c.body))
      .map((c) => ({ at: c.at, by: c.author, body: c.body }));

    return {
      // code = 对外展示编号（项目内序号），id 是内部唯一键
      requirement: { ...withWorkflow(rec, wfMap), code: requirementCode(rec.id) },
      path: path.map((r) => ({ ...withWorkflow(r, wfMap), code: requirementCode(r.id) })),
      children: children.map((r) => ({ ...withWorkflow(r, wfMap), code: requirementCode(r.id) })),
      related: related.map((r) => ({ ...withWorkflow(r, wfMap), code: requirementCode(r.id) })),
      tasks,
      runs,
      releases,
      comments,
      phaseHistory,
      stats: {
        children: children.length,
        related: related.length,
        tasks: tasks.length,
        comments: comments.length,
        completedTasks: tasks.filter((t) => t.state === 'review' || t.state === 'done').length,
        failedTasks: tasks.filter((t) => t.state === 'failed').length,
      },
    };
  }

  function createRequirement({ projectId, level, parentId, title, description, acceptance, id, status }) {
    if (!projectId) throw new DomainError('projectId 必填');
    // 所有需求必须挂在真实项目下：不存在就让用户先建项目，而不是静默造一个占位
    if (!store.getProject(projectId)) {
      throw new DomainError(`项目不存在：${projectId}（请先创建项目）`, 400);
    }
    if (!LEVELS.includes(level)) throw new DomainError(`level 必须是 ${LEVELS.join('/')}`);
    // 允许用展示编号当父级（批量导入里写 parentId: 'IR-001'）
    parentId = resolveRequirementId(parentId);
    const all = store.listRequirements();
    let parent = null;
    if (parentId) {
      parent = all.find((r) => r.id === parentId);
      if (!parent) throw new DomainError(`父需求不存在：${parentId}`, 404);
      if (parent.projectId !== projectId) throw new DomainError('父需求不属于同一个项目');
      if (isLegacyRootedRequirement(parent)) {
        throw new DomainError('不能在旧模型（CR/OR 根）子树下新建需求；新模型入口是 RR');
      }
    }
   const placement = checkPlacement({ level, parent, existingIds: all.map((r) => r.id) });
   if (!placement.ok) throw new DomainError(placement.reason);
   if (['SR', 'AR'].includes(level) && !String(acceptance ?? '').trim()) {
      throw new DomainError(`${level} 必须提供可测的验收标准`);
    }
    // 编号按项目内自增：每个项目各自从 1 开始（内部 id 带项目前缀保证主键唯一）
    const projectReqs = all.filter((r) => r.projectId === projectId);
    const seqCode = nextId(level, projectReqs);
    const finalId = id ?? `${projectId}~${seqCode}`;
    if (all.some((r) => r.id === finalId)) throw new DomainError(`需求 id 已存在：${finalId}`, 409);
   const rec = store.putRequirement({
     id: finalId, projectId, level, parentId: parent?.id ?? null,
     title: String(title ?? '').trim() || '(未命名)',
     description: String(description ?? '').trim() || null,
     acceptance: acceptance ?? null, status: status ?? 'draft',
      // 阶段从「讨论」开始：新需求先讨论，再设计/开发/测试（ADR-025）
      phase: 'discussion',
    });
    if (parent) store.addLink({ src: parent.id, dst: finalId, kind: 'derives' });
    return { ...rec, code: requirementCode(finalId) };
  }

  function trace(projectId) {
    const t = tree(projectId);
    return { ...REQ.traceability(t), problems: REQ.validateTree(t), gaps: REQ.traceGaps(t) };
  }

  function stageGate(projectId, gate, { risks, issues } = {}) {
    if (!GATES.includes(gate)) throw new DomainError(`gate 必须是 ${GATES.join('/')}`);
    const t = tree(projectId);
    const riskList = risks ?? store.listRisks(projectId).filter((r) => (r.status ?? 'watch') !== 'closed');
    const issueList = issues ?? store.listIssues(projectId).map((i) => ({
      id: i.id, severity: i.severity, owner: i.owner ?? null,
      state: ['verified', 'closed', 'wontfix'].includes(i.status ?? 'open') ? 'closed' : 'open',
    }));
    const humanApprovals = store.listRuns().reduce((a, r) => a + (r.history ?? []).filter((e) => e.event === 'review.approve').length, 0)
      + store.listPushRequests().filter((p) => p.outcome === 'allowed-once').length;
    return evaluateStageGate({
      gate, requirements: [...t.items.values()], trace: REQ.traceability(t), risks: riskList, issues: issueList,
      runs: { humanApprovals },
    });
  }

  /* ---------------- 作业 ---------------- */

  function listRuns() {
    return store.listRuns().map((r) => ({
      id: r.id, state: r.state, template: `${r.templateId}@${r.templateVersion}`,
      projectId: r.projectId, requirementId: r.requirementId,
      attempts: r.attempts, steps: (r.history ?? []).length,
      gatesPassed: store.getGate(r.id)?.push?.allowed === true,
      pushRequests: store.requestsFor(r.id).length,
      updatedAt: (r.history ?? []).slice(-1)[0]?.at ?? null,
    }));
  }

  function createRun({ templateId, templateVersion, projectId, requirementId }) {
    if (!templateId || !templateVersion) throw new DomainError('templateId 与 templateVersion 必填');
    if (!projectId || !requirementId) throw new DomainError('projectId 与 requirementId 必填');
    getTemplate(templateId, templateVersion);      // 未加载即 404
    const run = newRun({
      id: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      templateId, templateVersion: Number(templateVersion), projectId, requirementId,
    });
    return store.addRun(run);
  }

  function advanceRun(runId, event, ctx = {}) {
    const run = store.getRun(runId);
    const check = canTransition(run, event, ctx);
    if (!check.ok) throw new DomainError(check.reason ?? '流转不允许', 409);
    return store.putRun(transition(run, event, ctx));
  }

  function gateDecide({ templateId, runId, pre = [], post = [], findings = [] }) {
    const tpl = latestTemplate(templateId);
    const decision = decide(tpl, { pre, post });
    const brief = (x) => ({ allowed: x.allowed, reasons: x.reasons });
    const result = { push: brief(decision.push), run: brief(decision.run), merge: brief(decision.merge), needsRetry: decision.needsRetry };
    if (runId) store.recordGate(runId, result);
    if (findings.length) {
      const run = runId ? store.getRun(runId) : null;
      const drafts = escalationsFor(findings, { minSeverity: 'blocker' });
      const existing = store.listIssues();
      result.escalated = drafts.map((d) => {
        const dup = existing.find((i) => i.dedupeKey && i.dedupeKey === d.dedupeKey
          && !['verified', 'closed', 'wontfix'].includes(i.status ?? 'open'));
        if (dup) return { id: dup.id, rule: d.rule, reused: true };
        const id = `ISSUE-${String(existing.length + 1).padStart(3, '0')}`;
        const rec = store.putIssue({ ...d, id, projectId: run?.projectId ?? 'PRJ-UNSET', runId: runId ?? null, status: 'open', foundAt: new Date().toISOString() });
        return { id: rec.id, rule: d.rule, reused: false };
      });
    }
    return result;
  }

  /* ---------------- 风险 ---------------- */

  function listRisks(projectId) {
    const list = store.listRisks(projectId);
    return { risks: list.map((r) => riskView(r)), summary: summarizeRisks(list) };
  }

  function createRisk(input) {
    const all = store.listRisks();
    const id = input.id ?? `RISK-${String(all.length + 1).padStart(3, '0')}`;
    if (all.some((r) => r.id === id)) throw new DomainError(`风险 id 已存在：${id}`, 409);
    const candidate = {
      id, projectId: input.projectId, title: input.title, category: input.category,
      stage: input.stage ?? null, probability: Number(input.probability), impact: Number(input.impact),
      owner: input.owner, trigger: input.trigger, strategy: input.strategy ?? null,
      mitigation: input.mitigation ?? null, contingency: input.contingency ?? null,
      status: 'watch', reviewDue: input.reviewDue,
    };
    const v = validateRisk(candidate);
    if (!v.ok) throw new DomainError(v.errors.join('；'), 422, v.errors);
    return { risk: riskView(store.putRisk(candidate)), warnings: v.warnings };
  }

  function reviewRisk(id, { status, note, by, reviewDue }) {
    const rec = store.listRisks().find((r) => r.id === id);
    if (!rec) throw new DomainError(`风险不存在：${id}`, 404);
    if (!RISK_STATUSES.includes(status)) throw new DomainError(`status 必须是 ${RISK_STATUSES.join('/')}`);
    if (!String(note ?? '').trim()) throw new DomainError('复盘必须写说明');
    return riskView(store.putRisk({
      ...rec, status, reviewDue: reviewDue ?? rec.reviewDue,
      lastReview: { at: new Date().toISOString(), by: by ?? 'unknown', note },
    }));
  }

  /* ---------------- 问题 ---------------- */

  function listIssues(projectId, status) {
    let list = store.listIssues(projectId);
    if (status) list = list.filter((i) => (i.status ?? 'open') === status);
    return { issues: list.map((i) => issueView(i)), summary: summarizeIssues(list) };
  }

  function createIssue(input) {
    const all = store.listIssues();
    const id = input.id ?? `ISSUE-${String(all.length + 1).padStart(3, '0')}`;
    if (all.some((i) => i.id === id)) throw new DomainError(`问题 id 已存在：${id}`, 409);
    const candidate = {
      id, projectId: input.projectId, title: input.title, severity: input.severity,
      status: 'open', source: input.source ?? 'manual', owner: input.owner ?? null,
      runId: input.runId ?? null, note: input.note ?? null, foundAt: new Date().toISOString(),
    };
    const v = validateIssue(candidate);
    if (!v.ok) throw new DomainError(v.errors.join('；'), 422, v.errors);
    return { issue: issueView(store.putIssue(candidate)), warnings: v.warnings };
  }

  function transitionIssue(id, { to, note, evidence, by }) {
    const rec = store.listIssues().find((i) => i.id === id);
    if (!rec) throw new DomainError(`问题不存在：${id}`, 404);
    const from = rec.status ?? 'open';
    const check = canTransitionIssue(from, to);
    if (!check.ok) throw new DomainError(check.reason, 409);
    if (to === 'fixed' && !String(note ?? '').trim()) throw new DomainError('标记 fixed 需要修复说明');
    if (to === 'closed' && !String(evidence ?? rec.fixEvidence ?? '').trim()) throw new DomainError('关闭问题必须提供修复证据');
    if (to === 'wontfix' && !String(note ?? '').trim()) throw new DomainError('wontfix 必须说明理由');
    return issueView(store.putIssue({
      ...rec, status: to, note: note ?? rec.note ?? null,
      fixEvidence: evidence ?? rec.fixEvidence ?? null,
      closedAt: to === 'closed' ? new Date().toISOString() : rec.closedAt ?? null,
      lastBy: by ?? 'unknown',
    }));
  }

  /* ---------------- 看板 ---------------- */

  function dashboard(projectId) {
    const runs = store.listRuns().filter((r) => !projectId || r.projectId === projectId);
    const gates = new Map(runs.map((r) => [r.id, store.getGate(r.id)]));
    const pushes = store.listPushRequests().filter((p) => runs.some((r) => r.id === p.runId));
    const prs = runs.flatMap((r) => store.listPrs(r.id));
    const requirements = store.listRequirements(projectId);
    const risks = store.listRisks(projectId);
    const issues = store.listIssues(projectId);
    return aggregateDashboard({ runs, gates, pushes, prs, requirements, risks, issues, source: 'server' });
  }

  /* ---------------- 需求讨论与阶段（ADR-025） ---------------- */

  const PHASES = ['discussion', 'design', 'dev', 'test', 'done'];
  const PHASE_LABEL = { discussion: '讨论', design: '设计', dev: '开发', test: '测试', done: '完成' };

  function getRequirement(id) {
    id = resolveRequirementId(id);
    const rec = store.listRequirements().find((r) => r.id === id);
    if (!rec) throw new DomainError(`需求不存在：${id}`, 404);
    return rec;
  }

  function listComments(id) {
    id = resolveRequirementId(id);
    getRequirement(id);
    return store.listComments(id);
  }

  function addComment(id, { author, role, body }) {
    id = resolveRequirementId(id);
    getRequirement(id);
    const text = String(body ?? '').trim();
    if (!text) throw new DomainError('评论内容不能为空', 400);
    if (text.length > 4000) throw new DomainError('评论过长（上限 4000 字）', 400);
    return store.addComment({ requirementId: id, author: author ?? 'unknown', role, body: text });
  }

  function advancePhase(id, { to, by }) {
    id = resolveRequirementId(id);
    const rec = getRequirement(id);
    const cur = rec.phase ?? 'discussion';
    if (!PHASES.includes(to)) throw new DomainError(`阶段必须是 ${PHASES.join('/')}`, 400);
    const next = PHASES[PHASES.indexOf(cur) + 1];
    if (to !== next) {
      throw new DomainError(`只能逐阶段推进：${PHASE_LABEL[cur]}(${cur}) → ${next ? PHASE_LABEL[next] : '（已结束）'}`, 409);
    }
    const updated = store.putRequirement({ ...rec, phase: to });
    store.addComment({
      requirementId: id, author: by ?? 'system', role: 'system',
      body: `阶段推进：${PHASE_LABEL[cur]} → ${PHASE_LABEL[to]}`,
    });
    return updated;
  }

  /** AR 测试通过：进入完成；父级按卷积规则自动重算（读时计算，无需写父级） */
  function markRequirementTestPassed(id, { by, user } = {}) {
    id = resolveRequirementId(id);
    const req = store.listRequirements().find((r) => r.id === id);
    if (!req) throw new DomainError(`需求不存在：${id}`, 404);
    if (user) assertCanWork(user, req.id, { action: '标记测试通过' });
    if (req.level !== 'AR') throw new DomainError('只有 AR 可以标记测试通过', 400);
    if (req.testPassedAt) {
      return { requirement: req, alreadyPassed: true };
    }
    const tasks = store.listTasks(req.projectId);
    const allProjectReqs = store.listRequirements(req.projectId);
    const before = computeWorkflowStatuses(req.projectId, { requirements: allProjectReqs, tasks }).get(req.id);
    if (before?.code !== 'testing') {
      throw new DomainError('AR 必须先审核通过并进入「测试」状态，才能标记测试通过', 400);
    }
    const now = new Date().toISOString();
    const updated = store.putRequirement({ ...req, testPassedAt: now, updatedAt: now });
    store.addComment({
      requirementId: req.id, author: by ?? 'system', role: 'system',
      body: 'AR 测试通过：状态进入完成',
    });
    const nextReqs = allProjectReqs.map((r) => (r.id === updated.id ? updated : r));
    const wfMap = computeWorkflowStatuses(req.projectId, { requirements: nextReqs, tasks });
    return {
      requirement: { ...withWorkflow(updated, wfMap), code: requirementCode(updated.id) },
      workflow: wfMap.get(req.id) ?? null,
    };
  }

  /* ---------------- 执行器派发（架构图 L1） ---------------- */

  function listExecutors({ health = false } = {}) {
    return executors.list();
  }

  async function executorHealth() {
    return executors.healthAll();
  }

  function buildPrompt(run, phase) {
    const tpl = store.getTemplate?.(run.templateId, run.templateVersion);
    const head = `你是研发作业执行器。作业：${run.templateId}@${run.templateVersion}；需求：${run.requirementId}；Run：${run.id}；阶段：${PHASE_LABEL[phase] ?? phase}。`;
    const goals = (tpl?.steps ?? []).map((s) => `- ${s.name ?? s.id ?? ''}：${s.desc ?? s.description ?? ''}`).join('\n');
    return `${head}\n${goals ? `作业步骤：\n${goals}\n` : ''}请按作业步骤执行，产出可评审的变更或测试结果，并在结束时给出自检结论。`;
  }

  async function dispatchRun(runId, { executorId, phase } = {}) {
    const run = store.getRun(runId);
    const exec = executors.get(executorId);
    if (!exec) throw new DomainError(`执行器不存在：${executorId}`, 404);
    const ph = phase ?? (run.history?.length ? 'dev' : 'discussion');
    if (!PHASES.includes(ph)) throw new DomainError(`阶段必须是 ${PHASES.join('/')}`, 400);

    const result = await exec.startTask({
      runId, phase: ph,
      prompt: buildPrompt(run, ph),
      workspace: workspaceRoot,
    });
    store.addDispatch({ runId, executorId, phase: ph, status: result.status, detail: result.detail ?? null });
    return result;
  }

  function listDispatches(runId) {
    return store.listDispatches(runId);
  }

  /* ---------------- Multica 对接（ADR-026） ---------------- */

  /** 把一条需求整理成给执行底座的任务描述（标题带需求号，正文放验收标准与追溯） */
  function requirementBrief(id) {
    const rec = getRequirement(id);
    const parent = rec.parentId ? store.listRequirements().find((r) => r.id === rec.parentId) : null;
    const lines = [
      `需求：${rec.id} ${rec.title}`,
      rec.acceptance ? `验收标准：${rec.acceptance}` : '验收标准：（未填写）',
      `层级：${rec.level}${parent ? ` · 父需求：${parent.id} ${parent.title}` : ''}`,
      `阶段：${PHASE_LABEL[rec.phase] ?? '讨论'}`,
      '',
      '执行要求：',
      '- 先读仓库 AGENTS.md 与 openspec 变更目录，再动代码',
      '- 变更需可回滚，并在 PR 描述里写明验证方式',
      '- 完成后把结果与验证证据回写到本任务',
    ];
    return {
      title: `[${rec.id}] ${rec.title}`,
      description: lines.join('\n'),
      requirement: rec,
    };
  }

  /** 建单到 Multica（dry-run 默认）：平台只负责把需求整理成任务，执行由底座调度 */
  function mirrorRequirement(id) {
    if (!multica) throw new DomainError('未配置 Multica 客户端', 500);
    const brief = requirementBrief(id);
    const result = multica.createIssue({ title: brief.title, description: brief.description });
    return { ...result, brief: { title: brief.title, description: brief.description } };
  }

  function multicaHealth() {
    if (!multica) return { configured: false, reachable: false, mode: 'none' };
    return { configured: true, ...multica.health() };
  }

  /* ---------------- 作业引擎：Agent / 任务 / 运行（ADR-027） ---------------- */

  const TASK_STATES = ['draft', 'queued', 'running', 'review', 'done', 'failed', 'cancelled'];

  function listAgents(projectId) {
    return store.listAgents(projectId)
      .filter((a) => !a.deletedAt)
      .map((a) => ({
        ...a, skills: a.skills ?? [],
        systemPrompt: a.systemPrompt ? `${a.systemPrompt.slice(0, 120)}${a.systemPrompt.length > 120 ? '…' : ''}` : null,
      }));
  }

  /**
   * 执行器的可用模型：选定执行器后，模型栏应当能自动列出可选项。
   *
   * opencode → 直接读它自己的清单（`opencode models`，格式 provider/model）
   * 其他 CLI → 模型由各自配置决定，给一组常见值并注明"以 CLI 配置为准"
   */
  const modelCache = new Map();   // executorId -> { at, value }
  const MODEL_TTL = 60 * 1000;
  const BUILTIN_MODELS = {
    'claude-code': ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'],
    codex: ['gpt-5-codex', 'gpt-5', 'o4-mini'],
  };

  async function listExecutorModels(executorId) {
    const cached = modelCache.get(executorId);
    if (cached && Date.now() - cached.at < MODEL_TTL) return cached.value;

    let value;
    if (executorId === 'opencode') {
      const bin = resolveBin('opencode', { explicit: executorBins.opencode });
      const lines = [];
      const res = await execute({
        command: { bin, args: ['models'] },
        cwd: workspaceRoot,
        timeoutMs: 20000,
        envUnset: ['NODE_TEST_CONTEXT'],
        onLog: (l) => { if (l.stream === 'stdout' && l.text.trim()) lines.push(l.text.trim()); },
      });
      const models = lines
        .filter((x) => /^[\w.-]+\/.+$/.test(x))
        .map((id) => ({ id, provider: id.split('/')[0], model: id.slice(id.indexOf('/') + 1) }));
      value = {
        executorId,
        source: 'opencode-models',
        models,
        note: res.exitCode === 0
          ? `来自 opencode 自身的模型清单（${models.length} 个）`
          : `读取失败（exit ${res.exitCode}）：请确认 opencode 已安装并配置了 provider`,
      };
    } else if (BUILTIN_MODELS[executorId]) {
      value = {
        executorId,
        source: 'builtin',
        models: BUILTIN_MODELS[executorId].map((m) => ({ id: m, provider: null, model: m })),
        note: '这些是常见值；实际以该 CLI 的配置与账号权限为准，也可手填',
      };
    } else {
      value = {
        executorId,
        source: 'none',
        models: [],
        note: executorId === 'dsh'
          ? 'DSH 暂无独立 CLI，模型在 DSH 自身设置里选择'
          : '未知执行器',
      };
    }

    modelCache.set(executorId, { at: Date.now(), value });
    return value;
  }

  function listAgentsFull(projectId) {
    return store.listAgents(projectId);
  }

  function normalizeAgentSkills(input, projectId) {
    const raw = Array.isArray(input)
      ? input
      : typeof input === 'string' && input.trim()
        ? input.split(/[,\n]/)
        : [];
    const names = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
    if (!names.length) return [];
    const known = new Map();
    for (const s of [...store.listSkills(projectId), ...store.listSkills()]) known.set(s.name, s);
    const bad = names.filter((n) => !known.has(n));
    if (bad.length) throw new DomainError(`未知技能：${bad.join(', ')}（请先在技能库创建或扫描）`, 400);
    return names;
  }

  function createAgent(input = {}) {
    const { name, executorId, model, systemPrompt, role, projectId, skills } = input;
    if (!String(name ?? '').trim()) throw new DomainError('Agent 名称必填', 400);
    if (!executorId) throw new DomainError('executorId 必填（opencode / claude-code / codex）', 400);
    const known = executors.list().map((e) => e.id);
    if (!known.includes(executorId)) throw new DomainError(`未知执行器：${executorId}（可选：${known.join('/')}）`, 400);
    const cleanSkills = normalizeAgentSkills(skills, projectId);
    const id = `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return store.putAgent({
      id, projectId: projectId ?? 'PRJ-UNSET', name: String(name).trim(), role: role ?? null,
      executorId, model: model ?? null, systemPrompt: systemPrompt ?? null, skills: cleanSkills, enabled: true,
    });
  }

  function updateAgent(id, patch = {}) {
    const cur = store.listAgents().find((a) => a.id === id);
    if (!cur) throw new DomainError(`Agent 不存在：${id}`, 404);
    if (cur.deletedAt) throw new DomainError('该智能体已删除', 409);
    if (patch.executorId && !executors.list().some((e) => e.id === patch.executorId)) {
      throw new DomainError(`未知执行器：${patch.executorId}`, 400);
    }
    if ('name' in patch && !String(patch.name ?? '').trim()) throw new DomainError('智能体名称不能为空', 400);
    const next = { ...cur, ...patch, id };
    if ('skills' in patch) next.skills = normalizeAgentSkills(patch.skills, cur.projectId);
    if ('name' in patch) next.name = String(patch.name).trim();
    if ('model' in patch) next.model = patch.model || null;
    if ('systemPrompt' in patch) next.systemPrompt = patch.systemPrompt || null;
    next.deletedAt = cur.deletedAt ?? null;
    return store.putAgent(next);
  }

  /**
   * 删除智能体：软删（历史作业还要能引用到它是谁在干活）。
   * 正在跑的任务先拦住——不能一边删一边还在用。
   */
  function deleteAgent(id, { by } = {}) {
    const cur = store.listAgents().find((a) => a.id === id);
    if (!cur) throw new DomainError(`Agent 不存在：${id}`, 404);
    if (cur.deletedAt) throw new DomainError('该智能体已删除', 409);

    const running = store.listTasks().filter((t) => t.agentId === id && t.state === 'running');
    if (running.length) {
      throw new DomainError(`该智能体还有 ${running.length} 个进行中的作业（${running.map((t) => t.id).join(', ')}），先结束或取消再删`, 409);
    }
    const tasks = store.listTasks().filter((t) => t.agentId === id);
    const saved = store.putAgent({ ...cur, enabled: false, deletedAt: new Date().toISOString() });
    return { agent: saved, referencedBy: tasks.length };
  }

  /**
   * 测模型：用最小 prompt 真跑一次，确认这个模型**真的能用**。
   *
   * 为什么需要它：`opencode models` 的清单里会混着"登记了但没开通"的模型名，
   * 派活后才发现失败，成本比先测一次高得多。
   */
  async function testAgentModel(agentId, { timeoutMs = 60000 } = {}) {
    const agent = store.listAgents().find((a) => a.id === agentId);
    if (!agent) throw new DomainError(`Agent 不存在：${agentId}`, 404);
    if (!agent.model) throw new DomainError('该智能体没有填模型，无法测试', 400);

    const binPath = resolveBin(
      agent.executorId === 'claude-code' ? 'claude' : agent.executorId,
      { explicit: executorBins[agent.executorId] },
    );
    let command;
    try {
      command = makeCommand({ executorId: agent.executorId, prompt: '只回复两个字母：OK', model: agent.model, binPath });
    } catch (e) {
      return { ok: false, model: agent.model, reason: e.message, suggestion: null, output: [] };
    }

    const lines = [];
    const res = await execute({
      command,
      cwd: workspaceRoot,
      timeoutMs,
      envUnset: ['NODE_TEST_CONTEXT'],
      onLog: (l) => lines.push(`[${l.stream}] ${l.text}`),
    });
    const text = lines.join('\n');
    const modelMissing = /model does not exist|model not found|unknown model/i.test(text);
    const ok = res.exitCode === 0 && !modelMissing;

    let suggestion = null;
    if (!ok) {
      // 失败时到清单里找一个更像"通用可用名"的替代
      try {
        const list = await listExecutorModels(agent.executorId);
        const provider = agent.model.split('/')[0];
        const stripDate = (id) => id.replace(/[-_.]?\d{6}$/, '');
        const candidates = (list.models ?? []).map((m) => m.id);
        // 归一化：忽略 . - _ 与 6 位日期后缀，`v4-1-flash-261017` 与 `v4.1-flash` 视为同一款
        const norm = (id) => id
          .replace(/[._-]?\d{6}$/, '')      // 去掉 6 位日期后缀
          .replace(/[._-]?ga$/i, '')        // 去掉 -ga 这类发布标记
          .replace(/[._-]/g, '')
          .toLowerCase();
        suggestion = candidates.find((m) => m !== agent.model && norm(m) === norm(agent.model) && !/\d{6}/.test(m))
          ?? candidates.find((m) => m !== agent.model && m.startsWith(`${provider}/`) && !/\d{6}/.test(m))
          ?? candidates.find((m) => m !== agent.model && stripDate(m) === stripDate(agent.model))
          ?? null;
      } catch { /* 清单拿不到就不给建议 */ }
    }

    return {
      ok,
      model: agent.model,
      executorId: agent.executorId,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      durationMs: res.durationMs,
      reason: ok ? '模型可用' : modelMissing ? '上游不认识这个模型（清单里有 ≠ 真能用）' : `退出码 ${res.exitCode}`,
      suggestion,
      output: lines.slice(-12),
    };
  }

  function listTasks(projectId) {
    return store.listTasks(projectId).map((t) => {
      const runs = store.listExecRuns(t.id);
      const latestRun = runs.slice(-1)[0] ?? null;
      const logs = latestRun ? store.listLogs(latestRun.id) : [];
      const lastLog = logs.slice(-1)[0] ?? null;
      const elapsedMs = t.state === 'running' && t.startedAt ? Date.now() - Date.parse(t.startedAt) : 0;
      return {
        ...t,
        runs: runs.length,
        latestRun,
        lastLog: lastLog ? { text: lastLog.text.slice(0, 120), stream: lastLog.stream, at: lastLog.at } : null,
        elapsedMs,
      };
    });
  }

  function createTask(input = {}) {
    let { projectId, title, requirementId, kind, templateId, templateVersion, agentId, executorId, model, prompt, priority, workdir, createdBy, workspaceMode, executionBackend } = input;
    requirementId = resolveRequirementId(requirementId);
    const req = requirementId ? store.listRequirements().find((r) => r.id === requirementId) : null;
    if (requirementId) {
      if (req) assertNewModelRequirement(req, '派发作业');
    }
    // 只有项目经理或该需求责任人能派活；其余人只读
    if (requirementId && input.actor) assertCanWork(input.actor, requirementId, { action: '派发作业' });
    if (!projectId) throw new DomainError('projectId 必填', 400);
    if (!String(title ?? '').trim()) throw new DomainError('任务标题必填', 400);
    const agent = agentId ? store.listAgents().find((a) => a.id === agentId) : null;
    if (agentId && !agent) throw new DomainError(`Agent 不存在：${agentId}`, 404);
    const finalExecutor = executorId ?? agent?.executorId;
    if (!finalExecutor) throw new DomainError('需要 executorId 或绑定一个 Agent', 400);
    let taskKind = kind ? String(kind).trim() : null;
    if (taskKind && !['ar-design', 'ar-code'].includes(taskKind)) {
      throw new DomainError('任务类型只支持 ar-design / ar-code', 400);
    }
    if (req?.level === 'AR') {
      if (!taskKind) taskKind = arDesignApproved(req.id) ? 'ar-code' : 'ar-design';
      if (taskKind === 'ar-code' && !arDesignApproved(req.id)) {
        throw new DomainError('AR 软件实现设计尚未审核通过，不能创建编码任务', 400);
      }
    } else if (taskKind) {
      throw new DomainError('只有 AR 需求可以创建 ar-design / ar-code 任务', 400);
    }
    const id = `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const finalWorkdir = workdir ?? store.getProject(projectId)?.workspacePath ?? null;
    const finalWorkspaceMode = workspaceMode ?? (taskKind === 'ar-code' ? 'worktree' : 'shared');
    if (!['shared', 'worktree'].includes(finalWorkspaceMode)) {
      throw new DomainError('workspaceMode 只支持 shared / worktree', 400);
    }
    const finalExecutionBackend = executionBackend ?? 'native';
    if (!['native', 'orca'].includes(finalExecutionBackend)) {
      throw new DomainError('executionBackend 只支持 native / orca', 400);
    }
    return store.putTask({
      id, projectId, title: String(title).trim(), requirementId: requirementId ?? null, kind: taskKind,
      templateId: templateId ?? null, templateVersion: templateVersion ?? null,
      agentId: agentId ?? null, executorId: finalExecutor, model: model ?? agent?.model ?? null,
      // 工作目录默认继承项目操作空间：不再让人手填，填漏也不会跑错地方
      prompt: prompt ?? null,
      workdir: finalWorkdir,
      workspaceMode: finalWorkspaceMode,
      worktreePath: null,
      worktreeBranch: null,
      executionBackend: finalExecutionBackend,
      baseCommit: taskKind === 'ar-code' ? readGitHead(finalWorkdir) : null,
      createdBy: createdBy ?? null,
      priority: Number(priority ?? 0), state: 'draft',
    });
  }

  function startTask(taskId, opts) {
    if (!engineRef) throw new DomainError('作业引擎未初始化', 500);
    try {
      const started = engineRef.startTask(taskId, opts);
      return { runId: started.runId, task: started.task };
    } catch (e) {
      throw new DomainError(e.message, e.code === 'BAD_STATE' ? 409 : 400);
    }
  }

  function cancelTask(taskId) {
    if (!engineRef) throw new DomainError('作业引擎未初始化', 500);
    try { return engineRef.cancelTask(taskId); } catch (e) { throw new DomainError(e.message, 409); }
  }

  /** 提前收工：采纳当前输出为「待评审」，不是失败 */
  function stopTask(taskId, opts) {
    if (!engineRef) throw new DomainError('作业引擎未初始化', 500);
    try { return engineRef.stopTask(taskId, opts); } catch (e) { throw new DomainError(e.message, 409); }
  }

  /**
   * 验证：由**平台自己**在任务工作目录里跑检查命令，拿真实退出码。
   *
   * 为什么不让 agent 自报"测试通过"——那等于让它自己给自己发合格证。
   * 门禁要的是证据，证据只能由不参与干活的第三方产出。
   */
  async function verifyTask(taskId, { checks } = {}) {
    const task = store.getTask(taskId);
    // 优先级：任务自己的 workdir → 项目操作空间 → （仅在显式给了 checks 时）全局工作区
    const project = store.getProject(task.projectId);
    const cwd = task.worktreePath || task.workdir || project?.workspacePath || (checks?.length ? workspaceRoot : null);
    if (!cwd) throw new DomainError('该任务没有指定工作目录（workdir），无法验证', 400);
    if (!fs.existsSync(cwd)) throw new DomainError(`工作目录不存在：${cwd}`, 400);

    const list = checks?.length ? checks : [{ name: '单元测试', cmd: process.execPath, args: ['--test'] }];
    const results = [];
    for (const c of list) {
      const tail = [];
      const res = await execute({
        command: { bin: c.cmd, args: c.args ?? [] },
        cwd,
        timeoutMs: c.timeoutMs ?? 120000,
        // 平台自己跑验证时，必须与宿主的测试上下文隔离：
        // 否则 node --test 会因 NODE_TEST_CONTEXT 直接跳过执行并返回 0（假绿）
        envUnset: ['NODE_TEST_CONTEXT', 'NODE_TEST_KNOWN_GLOBALS'],
        onLog: (l) => { tail.push(`[${l.stream}] ${l.text}`); if (tail.length > 40) tail.shift(); },
      });
      results.push({
        name: c.name ?? c.cmd,
        ok: res.exitCode === 0 && !res.timedOut,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        durationMs: res.durationMs,
        tail: tail.slice(-12),
      });
    }

    const passed = results.every((r) => r.ok);
    const runs = store.listExecRuns(taskId);
    const latest = runs.slice(-1)[0];
    if (latest) {
      store.appendLogs(latest.id, [{
        stream: 'system',
        text: `平台验证（cwd=${cwd}）：${results.map((r) => `${r.name}=${r.ok ? 'pass' : 'fail'}(${r.exitCode})`).join(' · ')}`,
      }]);
    }
    return { taskId, cwd, passed, results, at: new Date().toISOString() };
  }

  function taskDetail(taskId) {
    const task = store.getTask(taskId);
    const runs = store.listExecRuns(taskId);
    const latest = runs.slice(-1)[0] ?? null;
    return {
      task,
      reopen: taskReopenInfo(task),
      runs,
      logs: latest ? store.listLogs(latest.id) : [],
    };
  }

  /** 改任务：标题与工作目录（验证要在 workdir 里跑，常见是事后补上） */
  function updateTask(taskId, patch = {}) {
    const cur = store.getTask(taskId);
    if (['done', 'cancelled'].includes(cur.state)) throw new DomainError(`任务已是 ${cur.state}，不能再改`, 409);
    const next = { ...cur };
    if ('title' in patch) {
      const v = String(patch.title ?? '').trim();
      if (!v) throw new DomainError('任务标题不能为空', 400);
      next.title = v;
    }
    if ('workdir' in patch) {
      const v = String(patch.workdir ?? '').trim();
      if (v && !path.isAbsolute(v)) throw new DomainError('工作目录必须是绝对路径', 400);
      next.workdir = v || null;
    }
    // 讨论时可以换智能体：换的是"接下来由谁来干"，不影响已经产生的消息
    if ('agentId' in patch) {
      const v = String(patch.agentId ?? '').trim();
      if (v) {
        const agent = store.listAgents().find((a) => a.id === v && !a.deletedAt);
        if (!agent) throw new DomainError(`智能体不存在：${v}`, 404);
        next.agentId = agent.id;
        next.executorId = agent.executorId ?? next.executorId;
        next.model = agent.model ?? next.model;
      } else {
        next.agentId = null;
      }
    }
    return store.putTask(next);
  }

  function listRunLogs(runId, afterSeq = 0) {
    return store.listLogs(runId, afterSeq);
  }

  /**
   * 作业结束 → 回写需求（流程自动化的关键一步）。
   *
   * 做两件事，都留痕：
   *   1. 在需求下写一条系统评论（成功/失败、run、耗时）
   *   2. 成功且模板与阶段匹配时，把需求阶段推进一级（只进不退，失败不动）
   *
   * 不自动推进到「完成」——验收必须由人点头，这是阶段门的底线。
   */
  const TEMPLATE_PHASE = {
    'design.design': 'design',
    'impl.feature': 'dev',
    'test.unit': 'test',
    'review.mr': 'review',
  };

  function recordTaskOutcome({ task, runId, ok, summary }) {
    if (!task?.requirementId) return { written: false, reason: '任务没有绑定需求' };
    const req = store.listRequirements(task.projectId).find((r) => r.id === task.requirementId);
    if (!req) return { written: false, reason: `需求不存在：${task.requirementId}` };

    const body = ok
      ? `作业完成：${task.title}\n运行 ${runId} · ${summary}`
      : `作业失败：${task.title}\n运行 ${runId} · ${summary}`;
    store.addComment({
      requirementId: req.id, author: task.agentId ?? 'system', role: 'system',
      body: `${body}\n执行器：${task.executorId ?? '—'}${task.model ? ` · ${task.model}` : ''}`,
    });

    if (!ok) return { written: true, advanced: null };

    const target = TEMPLATE_PHASE[task.templateId];
    if (!target) return { written: true, advanced: null };

    const order = PHASES;
    const curIdx = order.indexOf(req.phase ?? 'discussion');
    const tgtIdx = order.indexOf(target);
    if (curIdx < 0 || tgtIdx < 0 || tgtIdx <= curIdx || target === 'done') {
      return { written: true, advanced: null };
    }

    const to = order[Math.min(curIdx + 1, order.length - 1)];
    const updated = store.putRequirement({ ...req, phase: to });
    store.addComment({
      requirementId: req.id, author: 'system', role: 'system',
      body: `阶段自动推进：${PHASE_LABEL[req.phase ?? 'discussion']} → ${PHASE_LABEL[to]}（因作业 ${task.templateId} 完成）`,
    });
    return { written: true, advanced: to, requirement: updated };
  }

  /**
   * 启动时清账：服务重启会带走所有子进程，但库里还留着 running。
   * 不清理的话，看板上永远挂着一堆"执行中"的僵尸任务。
   */
  function recoverInterruptedTasks() {
    const stale = store.listTasks().filter((t) => t.state === 'running');
    const at = new Date().toISOString();
    for (const t of stale) {
      store.putTask({ ...t, state: 'failed', finishedAt: at });
      const runs = store.listExecRuns(t.id).filter((r) => r.state === 'running');
      for (const r of runs) {
        store.putExecRun({ ...r, state: 'failed', summary: '服务重启导致中断', finishedAt: at });
        store.appendLogs(r.id, [{ stream: 'system', text: '服务重启，本次运行中断（不是任务本身失败）' }]);
      }
      if (t.requirementId) {
        store.addComment({
          requirementId: t.requirementId, author: 'system', role: 'system',
          body: `作业中断：${t.title}\n原因：平台重启，运行被终止；可直接重跑。`,
        });
      }
    }
    return { recovered: stale.length, ids: stale.map((t) => t.id) };
  }

  /* ---------------- 版本交付（ADR-027） ---------------- */

  /**
   * 客户侧入口：一条客户原始需求 → 一条 RR 需求 + 一条来源评论。
   * 客户不接触内部的 IR/SR/AR 分解，分解由产品在需求树里完成。
   */
  function submitPortalRequest({ projectId, title, expectation, contact }) {
    if (!projectId) throw new DomainError('项目不能为空', 400);
    if (!String(title ?? '').trim()) throw new DomainError('请填写需求标题', 400);
    const rec = createRequirement({ projectId, level: 'RR', title: String(title).trim() });
    const lines = [
      `来源：客户侧入口${contact ? `（${contact}）` : ''}`,
      expectation ? `客户期望：${expectation}` : '客户未填写期望',
    ];
    store.addComment({ requirementId: rec.id, author: contact || '客户', role: 'customer', body: lines.join('\n') });
    return { requirement: rec, commentCount: 1 };
  }

  const RELEASE_LABEL = { draft: '草稿', candidate: '候选', released: '已发布', 'rolled-back': '已回滚' };

  /**
   * 发布门槛：四项都要过。unknown（拿不到证据）按不通过处理——发布不能靠猜。
   */
  function releaseChecklist(projectId, requirementIds = [], rollbackPlan = null) {
    const all = store.listRequirements(projectId);
    const wfMap = computeWorkflowStatuses(projectId, { requirements: all, tasks: store.listTasks(projectId) });
    const checks = [];

    const missingIds = requirementIds.filter((id) => !all.some((r) => r.id === id));
    const notDone = requirementIds.filter((id) => {
      const rec = all.find((r) => r.id === id);
      return rec && wfMap.get(id)?.code !== 'done';
    });
    checks.push({
      id: 'requirements-done',
      name: '交付需求均已完成',
      status: !requirementIds.length ? 'fail' : (missingIds.length || notDone.length) ? 'fail' : 'pass',
      detail: !requirementIds.length
        ? '未选择任何需求'
        : missingIds.length
          ? `不存在的需求：${missingIds.map(requirementCode).join(', ')}`
          : notDone.length
            ? `未完成：${notDone.map(requirementCode).join(', ')}`
            : `${requirementIds.length} 条需求均为「完成」`,
    });

    const issues = (listIssues(projectId).issues ?? []);
    const openBlockers = issues.filter((i) => i.s === 'blocker' && !['closed', 'verified', 'wontfix'].includes(i.state));
    checks.push({
      id: 'no-open-blocker',
      name: '无未收敛 blocker',
      status: openBlockers.length ? 'fail' : 'pass',
      detail: openBlockers.length ? `${openBlockers.map((i) => i.id).join(', ')} 仍未收敛` : '问题台账干净',
    });

    let d4;
    try { d4 = stageGate(projectId, 'D4'); } catch (e) { d4 = { verdict: 'unknown', summary: e.message }; }
  checks.push({
    id: 'stage-gate-d4',
    name: '阶段门 D4 通过',
    // block 才是硬拦；conditional（硬性检查都过、只是有未接入的证据）允许在显式接受后发布
    status: d4.verdict === 'block' ? 'fail' : 'pass',
    conditional: d4.verdict === 'conditional',
    detail: `${d4.verdict}${d4.summary ? ` · ${d4.summary}` : ''}`,
  });

    checks.push({
      id: 'rollback-plan',
      name: '具备回滚方案',
      status: rollbackPlan ? 'pass' : 'fail',
      detail: rollbackPlan ? '已填写' : '未填写回滚方案',
    });

    const pass = checks.every((c) => c.status === 'pass');
    return { checks, verdict: pass ? 'pass' : 'block' };
  }

  function listReleases(projectId) {
    return store.listReleases(projectId).map((r) => ({ ...r, statusLabel: RELEASE_LABEL[r.status] ?? r.status }));
  }

  function getReleaseWithChecklist(id) {
    const rel = store.getRelease(id);
    if (!rel) throw new DomainError(`发布单不存在：${id}`, 404);
    const { checks, verdict } = releaseChecklist(rel.projectId, rel.requirementIds ?? [], rel.rollback);
    return { release: { ...rel, statusLabel: RELEASE_LABEL[rel.status] ?? rel.status }, checks, verdict };
  }

  function createRelease(input = {}) {
    const { projectId, version, requirementIds = [], artifacts = [], rollback, note, by } = input;
    if (!projectId) throw new DomainError('projectId 必填', 400);
    if (!String(version ?? '').trim()) throw new DomainError('版本号必填（如 v1.2.0）', 400);
    const dup = store.listReleases(projectId).find((r) => r.version === String(version).trim());
    if (dup) throw new DomainError(`版本号 ${version} 已存在（${dup.id}）`, 409);

    const id = `rel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const rel = store.putRelease({
      id, projectId, version: String(version).trim(), status: 'candidate',
      // 允许传展示编号（SR-001），内部统一存完整 id
      requirementIds: [...new Set(requirementIds.map((x) => resolveRequirementId(x)))],
      artifacts, rollback: rollback ?? null, note: note ?? null,
      createdBy: by ?? null, createdAt: new Date().toISOString(),
    });
    return getReleaseWithChecklist(rel.id);
  }

  function publishRelease(id, { by, acceptConditional = false } = {}) {
    const current = getReleaseWithChecklist(id);
    if (current.release.status === 'released') throw new DomainError('该版本已发布', 409);
    // 有 conditional 项（例如 SIT 数据未接入）时，必须显式接受才能发布
    const conditional = current.checks.filter((c) => c.conditional);
    if (conditional.length && !acceptConditional) {
      throw new DomainError(
        `需要确认后发布：${conditional.map((c) => `${c.name}（${c.detail}）`).join('；')}。`
        + '确认接受这些风险后，带 acceptConditional=true 再发布。',
        409,
      );
    }
    if (current.verdict !== 'pass') {
      const blocked = current.checks.filter((c) => c.status !== 'pass').map((c) => `${c.name}（${c.detail}）`);
      throw new DomainError(`发布门槛未通过：${blocked.join('；')}`, 409);
    }
    const rel = store.putRelease({
      ...current.release, status: 'released',
      acceptedConditional: conditional.length ? conditional.map((c) => `${c.name}: ${c.detail}`) : null,
      releasedAt: new Date().toISOString(), createdBy: current.release.createdBy ?? by ?? null,
    });
    return getReleaseWithChecklist(rel.id);
  }

  function policy() {
    return {
      roles: Object.fromEntries(Object.entries(ROLE_LABELS()).map(([k, v]) => [k, v])),
      presets: Object.keys(PRESET_RULES).map((p) => summarizePolicy(p)),
      gateKinds: GATES,
      levels: LEVELS,
      severities: SEVERITIES,
      issueStatuses: ISSUE_STATUSES,
      issueSources: ISSUE_SOURCES,
      riskCategories: RISK_CATEGORIES,
    };
  }

  function ROLE_LABELS() {
    return { admin: '平台管理员', pm: '产品 / 项目经理', dev: '开发工程师', reviewer: '代码评审', red: '红军', viewer: '只读访客' };
  }

  return {
    store,
    listProjects, createProject, updateProject, deleteProject, deleteProjectPreview,
    setProjectWorkspace, scanProjectWorkspace, archiveRelease, getReleaseArchive, diffReleaseArchive, resolveTaskCwd,
    ensureTaskWorkspace, taskWorkspaceInfo, PROJECT_STAGES, PROJECT_STAGE_LABEL,
    PROJECT_ROLES, PROJECT_ROLE_LABEL, isProjectManager, isAdmin,
    listProjectMembers, addProjectMember, removeProjectMember, canAccessProject, assertProjectAccess,
    scopedProjects, scopedRequirements, scopedTasks,
    assignTask, taskAssignees, myWork,
    taskMessages, taskLiveTurn, runTaskTurn, startTaskTurn, getTaskTurn, submitTaskReview, taskOutputs, extractTaskOutputs, reviewTask, pendingReviews,
    outputPlanFor, computeArState, refreshArImplementation, linkArCode, unlinkArCode, implementationSummary, archiveArImplementation, analyzeArCode, buildConversationPrompt,
    importRequirements, IMPORT_LEVEL_ORDER,
    KNOWLEDGE_TYPES, KNOWLEDGE_TYPE_LABEL, SKILL_TOOLS,
    listKnowledge, createKnowledge, uploadKnowledge, getKnowledge, updateKnowledge, deleteKnowledge,
    batchDeleteKnowledge, batchRestoreKnowledge,
    startKnowledgeJob, getKnowledgeJob, importKnowledge, splitMarkdown, parseKnowledgeJson,
    listSkills, createSkill, updateSkill, deleteSkill,
    getSkillSettings, setSkillSettings, scanSkills,
    loadTemplates, getTemplate,
    listRequirements, createRequirement, updateRequirement, deleteRequirement,
    canWorkOnRequirement, requirementWorkers, assertCanWork, isStrictProjectManager, taskCodeChanges,
    startBatchJob, batchJobStatus, listBatchJobs, cancelBatchJob, deletePreview, requirementDetail,
    addRequirementLink, trace, stageGate,
    listRuns, createRun, advanceRun, gateDecide,
    listRisks, createRisk, reviewRisk,
    listIssues, createIssue, transitionIssue,
    dashboard, policy,
    PHASES, PHASE_LABEL,
    getRequirement, listComments, addComment, advancePhase, markRequirementTestPassed, saveTaskOutputs,
    computeWorkflowStatuses, WORKFLOW_LABEL,
    listRequirementDocs, hasRequirementDoc, saveManualDoc, generateRequirementDoc, requirementDocDiff,
    listExecutors, executorHealth, dispatchRun, listDispatches,
    multicaHealth, mirrorRequirement, requirementBrief,
    TASK_STATES, listAgents, listAgentsFull, createAgent, updateAgent, deleteAgent, testAgentModel, listExecutorModels,
    listTasks, createTask, startTask, stopTask, cancelTask, taskDetail, updateTask, listRunLogs, verifyTask,
    listReleases, getReleaseWithChecklist, createRelease, publishRelease, releaseChecklist, RELEASE_LABEL,
    submitPortalRequest, recoverInterruptedTasks,
    close: () => store.close?.(),
  };
}
