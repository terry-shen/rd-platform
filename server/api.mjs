/**
 * REST API：所有业务能力都从这里出去，并按角色做权限判定。
 *
 * 约定：
 *   - 每个路由声明所需权限（read / *.write），判定集中在 `can()`；
 *   - 写操作成功后写审计，审计失败不影响主流程（但会打日志）；
 *   - 错误统一映射：DomainError.status，其余 500 且不回显堆栈。
 */
import { json, readJson, parseCookies, createRouter } from './lib/http.mjs';
import {
  ROLES, can, createSession, readSession, destroySession, verifyPassword, audit, listAudit,
  listUsers, getUser, createUser, updateUser, resetPassword, changeOwnPassword,
} from './lib/auth.mjs';
import { DomainError } from './lib/domain.mjs';

export function createApi({ domain, authDb, config, dsh }) {
  const router = createRouter();
  const cookieName = config.cookieName;

  const ok = (body) => ({ status: 200, body });
  const created = (body) => ({ status: 201, body });

  /* ---------------- 认证 ---------------- */

  router.post(/^\/api\/login$/, null, async ({ body, req }) => {
    const { username, password } = body ?? {};
    if (!username || !password) throw new DomainError('用户名与密码必填', 400);
    const row = authDb.prepare('SELECT * FROM user_account WHERE username = ? AND active = 1').get(String(username));
    if (!row || !verifyPassword(password, row.salt, row.password_hash)) {
      audit(authDb, { actor: String(username), action: 'login.failed', ip: req.socket?.remoteAddress });
      throw new DomainError('用户名或密码错误', 401);
    }
    const { sid, expiresAt } = createSession(authDb, row.id, {
      ttlSeconds: config.sessionTtl, userAgent: req.headers['user-agent'],
    });
    audit(authDb, { actor: row.username, role: row.role, action: 'login', ip: req.socket?.remoteAddress });
    return {
      status: 200,
      body: { user: publicUser(row), expiresAt },
      cookie: `${cookieName}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${config.sessionTtl}`,
    };
  });

  router.post(/^\/api\/logout$/, null, async ({ req }) => {
    const sid = parseCookies(req.headers.cookie)[cookieName];
    if (sid) {
      const s = readSession(authDb, sid);
      destroySession(authDb, sid);
      if (s) audit(authDb, { actor: s.user.username, role: s.user.role, action: 'logout' });
    }
    return { status: 200, body: { ok: true }, cookie: `${cookieName}=; Path=/; Max-Age=0` };
  });

  router.get(/^\/api\/me$/, 'read', async ({ user }) => ok({ user }));

  /* ---------------- 健康与元信息 ---------------- */

  router.get(/^\/api\/health$/, null, async () => ok({
    ok: true,
    service: 'rdp-platform',
    version: '0.1.0',
    mode: 'standalone-web',
    dsh: await dsh.health(),
    time: new Date().toISOString(),
  }));

  router.get(/^\/api\/policy$/, 'read', async () => ok({
    ...domain.policy(),
    roles: Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, { label: v.label, perms: v.perms }])),
  }));

  router.get(/^\/api\/templates$/, 'read', async () => ok({ templates: domain.loadTemplates() }));

  /* ---------------- 项目（所有需求都归属项目） ---------------- */

  /* ---------------- 知识库 / 技能库 ---------------- */

  router.get(/^\/api\/knowledge$/, 'read', async ({ url }) => ok({
    items: domain.listKnowledge(url.searchParams.get('projectId') ?? undefined, {
      includeDeleted: url.searchParams.get('includeDeleted') === '1',
    }),
    deleted: url.searchParams.get('includeDeleted') === '1',
    types: domain.KNOWLEDGE_TYPES.map((t) => ({ key: t, label: domain.KNOWLEDGE_TYPE_LABEL[t] })),
  }));

  /* ---- 知识生成：.md → 智能体抽取 → 预览 → 导入 ---- */

  router.post(/^\/api\/knowledge\/generate$/, 'knowledge.write', async ({ body, user }) => {
    const r = domain.startKnowledgeJob({ ...(body ?? {}), by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'knowledge.generate.start',
      target: r.jobId, detail: { fileName: r.fileName, chunks: r.chunks },
    });
    return ok(r);
  });

  router.get(/^\/api\/knowledge\/generate\/([^/]+)$/, 'knowledge.write', async ({ params }) =>
    ok(domain.getKnowledgeJob(params[0])));

  router.post(/^\/api\/knowledge\/import$/, 'knowledge.write', async ({ body, user }) => {
    const r = domain.importKnowledge({ ...(body ?? {}), by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'knowledge.import',
      target: body?.projectId ?? null, detail: { created: r.created, skipped: r.skipped.length, fileName: body?.fileName ?? null },
    });
    return ok(r);
  });

  router.post(/^\/api\/knowledge\/batch-delete$/, 'knowledge.write', async ({ body, user }) => {
    const r = domain.batchDeleteKnowledge(body?.ids ?? []);
    audit(authDb, { actor: user.username, role: user.role, action: 'knowledge.batchDelete', detail: { count: r.deleted } });
    return ok(r);
  });

  router.post(/^\/api\/knowledge\/batch-restore$/, 'knowledge.write', async ({ body, user }) => {
    const r = domain.batchRestoreKnowledge(body?.ids ?? []);
    audit(authDb, { actor: user.username, role: user.role, action: 'knowledge.batchRestore', detail: { count: r.restored } });
    return ok(r);
  });

  router.post(/^\/api\/knowledge$/, 'knowledge.write', async ({ body, user }) => {
    const item = domain.createKnowledge({ ...(body ?? {}), by: user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'knowledge.create', target: item.id, detail: { type: item.type } });
    return created({ item });
  });

  // 员工上传文件：前端读成 base64 提交（零依赖，限 5MB，仅文本类）
  router.post(/^\/api\/knowledge\/upload$/, 'knowledge.write', async ({ body, user }) => {
    const item = domain.uploadKnowledge({ ...(body ?? {}), by: user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'knowledge.upload', target: item.id, detail: { fileName: item.fileName, size: item.fileSize } });
    return created({ item });
  });

  router.get(/^\/api\/knowledge\/([^/]+)$/, 'read', async ({ params }) => ok({ item: domain.getKnowledge(params[0]) }));

  router.patch(/^\/api\/knowledge\/([^/]+)$/, 'knowledge.write', async ({ params, body, user }) => {
    const item = domain.updateKnowledge(params[0], body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'knowledge.update', target: params[0], detail: Object.keys(body ?? {}) });
    return ok({ item });
  });

  router.delete(/^\/api\/knowledge\/([^/]+)$/, 'knowledge.write', async ({ params, user }) => {
    const result = domain.deleteKnowledge(params[0]);
    audit(authDb, { actor: user.username, role: user.role, action: 'knowledge.delete', target: params[0] });
    return ok(result);
  });

  router.get(/^\/api\/skills$/, 'read', async ({ url }) => ok({
    skills: domain.listSkills(url.searchParams.get('projectId') ?? undefined),
    tools: domain.SKILL_TOOLS,
    settings: domain.getSkillSettings(),
  }));

  router.post(/^\/api\/skills$/, 'skill.write', async ({ body, user }) => {
    const skill = domain.createSkill({ ...(body ?? {}), by: user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'skill.create', target: skill.name });
    return created({ skill });
  });

  router.put(/^\/api\/skills\/settings$/, 'skill.write', async ({ body, user }) => {
    const settings = domain.setSkillSettings({ dirs: body?.dirs ?? [] });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'skill.settings',
      detail: { dirs: settings.dirs.length },
    });
    return ok({ settings });
  });

  router.post(/^\/api\/skills\/scan$/, 'skill.write', async ({ user }) => {
    const result = domain.scanSkills({ by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'skill.scan',
      detail: { found: result.found, created: result.created, updated: result.updated, removed: result.removed },
    });
    return ok(result);
  });

  router.patch(/^\/api\/skills\/([^/]+)$/, 'skill.write', async ({ params, body, user }) => {
    const skill = domain.updateSkill(params[0], body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'skill.update', target: params[0], detail: Object.keys(body ?? {}) });
    return ok({ skill });
  });

  router.delete(/^\/api\/skills\/([^/]+)$/, 'skill.write', async ({ params, user }) => {
    const result = domain.deleteSkill(params[0]);
    audit(authDb, { actor: user.username, role: user.role, action: 'skill.delete', target: params[0] });
    return ok(result);
  });

  router.get(/^\/api\/projects$/, 'read', async ({ user }) => ok({
    projects: domain.scopedProjects(user),
    stages: domain.PROJECT_STAGES.map((s) => ({ key: s, label: domain.PROJECT_STAGE_LABEL[s] })),
  }));

  // 项目成员：pm 及以上可管
  router.get(/^\/api\/projects\/([^/]+)\/members$/, 'read', async ({ params }) => ok({
    members: domain.listProjectMembers(params[0]),
    roles: domain.PROJECT_ROLES.map((r) => ({ key: r, label: domain.PROJECT_ROLE_LABEL[r] })),
  }));

  router.post(/^\/api\/projects\/([^/]+)\/members$/, 'project.write', async ({ params, body, user }) => {
    if (!domain.isProjectManager(user, params[0])) throw new DomainError('只有该项目的项目经理可以管理成员', 403);
    const members = domain.addProjectMember(params[0], body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'project.member.add', target: params[0], detail: { userName: body?.userName, role: body?.role } });
    return ok({ members });
  });

  router.delete(/^\/api\/projects\/([^/]+)\/members\/([^/]+)\/([^/]+)$/, 'project.write', async ({ params, user }) => {
    if (!domain.isProjectManager(user, params[0])) throw new DomainError('只有该项目的项目经理可以管理成员', 403);
    // params 已在 http 层统一解码，这里不要再解一次
    const members = domain.removeProjectMember(params[0], params[1], params[2]);
    audit(authDb, { actor: user.username, role: user.role, action: 'project.member.remove', target: params[0], detail: { userName: params[1], role: params[2] } });
    return ok({ members });
  });

  router.post(/^\/api\/projects$/, 'project.write', async ({ body, user }) => {
    const project = domain.createProject(body ?? {});
    // 创建者自动成为该项目的项目经理（否则新人无法自己进项目 → 死锁）
    domain.addProjectMember(project.id, { userName: user.username, role: 'pm' });
    // 指定了项目经理 → 也把他挂成该项目的 pm，这样他登录就能看到这个项目
    const manager = String(body?.manager ?? '').trim();
    if (manager && manager !== user.username) {
      domain.addProjectMember(project.id, { userName: manager, role: 'pm' });
    }
    audit(authDb, {
      actor: user.username, role: user.role, action: 'project.create', target: project.id,
      detail: { name: project.name, manager: manager || null },
    });
    return created({ project });
  });

  router.patch(/^\/api\/projects\/([^/]+)$/, 'project.write', async ({ params, body, user }) => {
    if (!domain.isProjectManager(user, params[0])) throw new DomainError('只有该项目的项目经理可以修改项目', 403);
    // 操作空间单独走 setProjectWorkspace（要做路径校验与类型探测）
    if ('workspacePath' in (body ?? {}) || 'workspaceCategories' in (body ?? {})) {
      const ws = domain.setProjectWorkspace(params[0], {
        workspacePath: 'workspacePath' in body ? body.workspacePath : undefined,
        categories: body.workspaceCategories,
      });
      const rest = { ...body };
      delete rest.workspacePath;
      delete rest.workspaceCategories;
      const project = Object.keys(rest).length ? domain.updateProject(params[0], rest) : ws.project;
      audit(authDb, {
        actor: user.username, role: user.role, action: 'project.workspace', target: params[0],
        detail: { path: ws.project?.workspacePath ?? null, kind: ws.project?.workspaceKind ?? null },
      });
      return ok({ project, workspace: ws });
    }
    const project = domain.updateProject(params[0], body ?? {});
    const manager = String(body?.manager ?? '').trim();
    if (manager) domain.addProjectMember(params[0], { userName: manager, role: 'pm' });
    audit(authDb, { actor: user.username, role: user.role, action: 'project.update', target: params[0], detail: body ?? {} });
    return ok({ project });
  });

  // 删除项目：不可恢复，先预览再确认
  router.get(/^\/api\/projects\/([^/]+)\/delete-preview$/, 'read', async ({ params, user }) => {
    if (!domain.isProjectManager(user, params[0])) throw new DomainError('只有该项目的项目经理可以删除项目', 403);
    return ok(domain.deleteProjectPreview(params[0]));
  });

  /* ---- 项目操作空间：绑定、扫描 ---- */

  router.get(/^\/api\/projects\/([^/]+)\/workspace$/, 'read', async ({ params }) =>
    ok(domain.scanProjectWorkspace(params[0])));

  router.post(/^\/api\/projects\/([^/]+)\/workspace$/, 'project.write', async ({ params, body, user }) => {
    if (!domain.isProjectManager(user, params[0])) throw new DomainError('只有该项目的项目经理可以设置操作空间', 403);
    const r = domain.setProjectWorkspace(params[0], { workspacePath: body?.workspacePath, categories: body?.categories });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'project.workspace', target: params[0],
      detail: { path: r.project?.workspacePath ?? null, kind: r.workspaceKind ?? null },
    });
    return ok(r);
  });

  router.post(/^\/api\/projects\/([^/]+)\/workspace\/categories$/, 'project.write', async ({ params, body, user }) => {
    if (!domain.isProjectManager(user, params[0])) throw new DomainError('只有该项目的项目经理可以改交付件分类', 403);
    const r = domain.setProjectWorkspace(params[0], { workspacePath: body?.workspacePath, categories: body?.categories });
    audit(authDb, { actor: user.username, role: user.role, action: 'project.workspace.categories', target: params[0] });
    return ok(r);
  });

  router.delete(/^\/api\/projects\/([^/]+)$/, 'project.write', async ({ params, body, user }) => {
    if (!domain.isProjectManager(user, params[0])) throw new DomainError('只有该项目的项目经理可以删除项目', 403);
    const result = domain.deleteProject(params[0], { confirm: body?.confirm, by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'project.delete', target: params[0],
      detail: { name: result.project.name, counts: result.counts },
    });
    return ok(result);
  });

  /* ---------------- 看板 ---------------- */

  router.get(/^\/api\/dashboard$/, 'read', async ({ url }) => ok(domain.dashboard(url.searchParams.get('projectId') ?? undefined)));

  /* ---------------- 执行器（架构图 L1：DSH / opencode / Claude Code / Codex） ---------------- */

  router.get(/^\/api\/executors$/, 'read', async ({ url }) => {
    const withHealth = url.searchParams.get('health') === '1';
    return ok({
      allowExecute: Boolean(config.executorAllowExec),
      executors: domain.listExecutors(),
      health: withHealth ? await domain.executorHealth() : null,
    });
  });

  /* ---------------- Multica 对接（ADR-026：执行与协作底座） ---------------- */

  router.get(/^\/api\/integrations\/multica$/, 'read', async () => ok({
    ...domain.multicaHealth(),
    binding: {
      direction: '需求(SR/AR) → Multica issue；issue 状态/评论/运行 → 平台讨论与作业记录',
      mode: config.multicaAllowExec ? 'cli-exec' : 'dry-run',
      note: '默认 dry-run 只生成命令；RDP_MULTICA_ALLOW_EXEC=1 才真正调用 multica CLI',
    },
  }));

  /* ---------------- 作业引擎：Agent / 任务 / 日志（ADR-027） ---------------- */

  router.get(/^\/api\/agents$/, 'read', async ({ url }) => ok({
    agents: domain.listAgents(url.searchParams.get('projectId') ?? undefined),
    executors: domain.listExecutors(),
  }));

  router.post(/^\/api\/agents$/, 'run.write', async ({ body, user }) => {
    const agent = domain.createAgent(body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'agent.create', target: agent.id, detail: { executorId: agent.executorId } });
    return created({ agent });
  });

  // 选定执行器后，模型栏自动列出可用模型
  router.get(/^\/api\/executors\/([^/]+)\/models$/, 'read', async ({ params }) =>
    ok(await domain.listExecutorModels(params[0])));

  // 测模型：真跑一次最小请求，避免"派活后才发现模型不可用"
  router.post(/^\/api\/agents\/([^/]+)\/test-model$/, 'run.write', async ({ params, user }) => {
    const result = await domain.testAgentModel(params[0]);
    audit(authDb, { actor: user.username, role: user.role, action: 'agent.testModel', target: params[0], detail: { model: result.model, ok: result.ok } });
    return ok(result);
  });

  router.patch(/^\/api\/agents\/([^/]+)$/, 'run.write', async ({ params, body, user }) => {
    const agent = domain.updateAgent(params[0], body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'agent.update', target: agent.id, detail: body ?? {} });
    return ok({ agent });
  });

  router.delete(/^\/api\/agents\/([^/]+)$/, 'run.write', async ({ params, user }) => {
    const result = domain.deleteAgent(params[0], { by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'agent.delete', target: params[0],
      detail: { referencedBy: result.referencedBy },
    });
    return ok(result);
  });

  router.get(/^\/api\/tasks$/, 'read', async ({ url, user }) => ok({
    tasks: domain.scopedTasks(user, url.searchParams.get('projectId') ?? undefined),
    states: domain.TASK_STATES,
  }));

  router.post(/^\/api\/tasks$/, 'run.write', async ({ body, user }) => {
    domain.assertProjectAccess(user, body?.projectId);
    const task = domain.createTask({ ...(body ?? {}), createdBy: user.username, actor: user });
    audit(authDb, { actor: user.username, role: user.role, action: 'task.create', target: task.id, detail: { executorId: task.executorId } });
    return created({ task });
  });

  router.get(/^\/api\/tasks\/([^/]+)$/, 'read', async ({ params }) => ok(domain.taskDetail(params[0])));

  router.get(/^\/api\/tasks\/([^/]+)\/workspace$/, 'read', async ({ params }) =>
    ok(domain.taskWorkspaceInfo(params[0])));

  // 补工作目录 / 改标题（平台验证要在 workdir 里跑测试）
  router.patch(/^\/api\/tasks\/([^/]+)$/, 'run.write', async ({ params, body, user }) => {
    const task = domain.updateTask(params[0], body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'task.update', target: params[0], detail: body ?? {} });
    return ok({ task });
  });

  /** 我的工作台：派给我的需求 + 任务 */
  router.get(/^\/api\/my\/work$/, 'read', async ({ user, url }) =>
    ok(domain.myWork(user, url.searchParams.get('projectId') ?? undefined)));

  /** 派发给团队成员（1 人或多人） */
  router.post(/^\/api\/tasks\/([^/]+)\/assign$/, 'run.write', async ({ params, body, user }) => {
    const result = domain.assignTask(params[0], { assignees: body?.assignees ?? [] });
    audit(authDb, { actor: user.username, role: user.role, action: 'task.assign', target: params[0], detail: { assignees: (body?.assignees ?? []).map((a) => a.userName) } });
    return ok(result);
  });

  /** 会话历史 */
  router.get(/^\/api\/tasks\/([^/]+)\/messages$/, 'read', async ({ params }) => ok({
    messages: domain.taskMessages(params[0]),
    assignees: domain.taskAssignees(params[0]),
    liveTurn: domain.taskLiveTurn(params[0]),
  }));

  /** 一轮讨论（同步调用智能体） */
  router.post(/^\/api\/tasks\/([^/]+)\/messages$/, 'run.write', async ({ params, body, user }) => {
    const result = await domain.runTaskTurn(params[0], { content: body?.content, skills: body?.skills, by: user.username, actor: user });
    audit(authDb, { actor: user.username, role: user.role, action: 'task.turn', target: params[0], detail: { ok: result.ok } });
    return ok(result);
  });

  /** 异步一轮讨论：立即返回 turnId，前端轮询进度（一轮真调模型要 2–4 分钟） */
  router.post(/^\/api\/tasks\/([^/]+)\/turns$/, 'run.write', async ({ params, body, user }) => {
    const started = domain.startTaskTurn(params[0], { content: body?.content, skills: body?.skills, by: user.username, actor: user });
    audit(authDb, { actor: user.username, role: user.role, action: 'task.turn.start', target: params[0], detail: { turnId: started.turnId } });
    return ok(started);
  });

  /** 查这一轮的进度：状态 + 已产出的输出行 */
  router.get(/^\/api\/tasks\/([^/]+)\/turns\/([^/]+)$/, 'read', async ({ params }) =>
    ok(domain.getTaskTurn(params[0], params[1])));

  /** 提交审核 */
  router.post(/^\/api\/tasks\/([^/]+)\/submit$/, 'run.write', async ({ params, body, user }) => {
    const result = domain.submitTaskReview(params[0], {
      reviewer: body?.reviewer, outputs: body?.outputs, by: user.username, actor: user,
    });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'task.submit', target: params[0],
      detail: { reviewer: body?.reviewer ?? null, outputs: (body?.outputs ?? []).length },
    });
    return ok(result);
  });

  /** 产出草稿（提交后、审核前可查看/再编辑） */
  router.get(/^\/api\/tasks\/([^/]+)\/outputs$/, 'read', async ({ params }) => ok({
    outputs: domain.taskOutputs(params[0]),
    task: domain.taskDetail(params[0]).task,
  }));

  /** 从讨论抽取 SR/AR 候选（不落库） */
  router.post(/^\/api\/tasks\/([^/]+)\/extract-outputs$/, 'run.write', async ({ params, body, user }) => {
    const result = await domain.extractTaskOutputs(params[0], { agentId: body?.agentId });
    // 讨论中抽取的清单直接进草稿，页面能立刻在表格里编辑与派责任人
    if (body?.save && result.items.length) {
      result.outputs = domain.saveTaskOutputs(params[0], { outputs: result.items });
    }
    audit(authDb, {
      actor: user.username, role: user.role, action: 'task.extractOutputs', target: params[0],
      detail: { items: result.items.length, errors: result.errors.length },
    });
    return ok(result);
  });

  /* ---- 批量作业：勾选一批需求，按序跑完讨论/文档/清单 ---- */

  router.get(/^\/api\/batch\/jobs$/, 'read', async ({ url, user }) => {
    const projectId = url.searchParams.get('projectId') ?? undefined;
    domain.assertProjectAccess(user, projectId);
    return ok({ jobs: domain.listBatchJobs(user, projectId) });
  });

  router.post(/^\/api\/batch\/jobs$/, 'run.write', async ({ body, user }) => {
    const r = domain.startBatchJob({
      user, projectId: body?.projectId,
      requirementIds: body?.requirementIds ?? [],
      agentId: body?.agentId, skills: body?.skills ?? [],
    });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'batch.start', target: r.jobId,
      detail: { total: r.total, skipped: (r.skipped ?? []).length },
    });
    return ok(r);
  });

  router.get(/^\/api\/batch\/jobs\/([^/]+)$/, 'read', async ({ params, user }) => ok(domain.batchJobStatus(params[0], { user })));

  router.post(/^\/api\/batch\/jobs\/([^/]+)\/cancel$/, 'run.write', async ({ params, user }) => {
    const r = domain.cancelBatchJob(params[0], { user });
    audit(authDb, { actor: user.username, role: user.role, action: 'batch.cancel', target: params[0] });
    return ok(r);
  });
  /** 这条需求的所有作业（按时间倒序）：讨论页用来展示历史，避免重复开工 */
  router.get(/^\/api\/requirements\/([^/]+)\/tasks$/, 'read', async ({ params, user }) => {
    const detail = domain.requirementDetail(params[0]);
    domain.assertProjectAccess(user, detail.requirement?.projectId);
    return ok({
      requirement: detail.requirement,
      tasks: (detail.tasks ?? []).map((t) => ({
        id: t.id, title: t.title, state: t.state, executorId: t.executorId,
        reviewer: t.reviewer ?? null, reviewState: t.reviewState ?? null,
        createdAt: t.createdAt, finishedAt: t.finishedAt ?? null,
      })),
      current: params[0],
    });
  });
  /** AR 层的审核对象是代码：给审核人看改了哪些文件、多少行 */
  router.get(/^\/api\/tasks\/([^/]+)\/code-changes$/, 'read', async ({ params }) => ok(await domain.taskCodeChanges(params[0])));
  /** 保存产出清单草稿（含责任人），讨论过程中随时可改 */
  router.patch(/^\/api\/tasks\/([^/]+)\/outputs$/, 'run.write', async ({ params, body, user }) => {
    const outputs = domain.saveTaskOutputs(params[0], { outputs: body?.outputs ?? [] });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'task.saveOutputs', target: params[0],
      detail: { count: outputs.length },
    });
    return ok({ outputs });
  });

  /** 审核：通过（生成 SR/AR）或打回 */
  router.post(/^\/api\/tasks\/([^/]+)\/review$/, 'run.write', async ({ params, body, user }) => {
    const result = await domain.reviewTask(params[0], { decision: body?.decision, note: body?.note, user });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'task.review', target: params[0],
      detail: { decision: body?.decision, created: (result.created ?? []).length },
    });
    return ok(result);
  });

  /** 待我审核 */
  router.get(/^\/api\/reviews\/pending$/, 'read', async ({ user, url }) =>
    ok({ tasks: domain.pendingReviews(user, url.searchParams.get('projectId') ?? undefined) }));

  /* ---- AR ↔ 代码：关联、实现状态、聚合、智能体分析 ---- */

  router.get(/^\/api\/requirements\/([^/]+)\/implementation$/, 'read', async ({ params }) =>
    ok(await domain.computeArState(params[0])));

  router.post(/^\/api\/requirements\/([^/]+)\/code-links$/, 'req.write', async ({ params, body, user }) => {
    const r = await domain.linkArCode(params[0], { relPaths: body?.relPaths, source: body?.source ?? 'manual', by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'ar.linkCode', target: params[0],
      detail: { files: (body?.relPaths ?? []).length, status: r.status },
    });
    return ok(r);
  });

  router.post(/^\/api\/requirements\/([^/]+)\/code-links\/remove$/, 'req.write', async ({ params, body, user }) => {
    const state = await domain.unlinkArCode(params[0], { relPaths: body?.relPaths });
    audit(authDb, { actor: user.username, role: user.role, action: 'ar.unlinkCode', target: params[0], detail: { files: (body?.relPaths ?? []).length } });
    return ok(state);
  });

  router.post(/^\/api\/requirements\/([^/]+)\/implementation\/confirm$/, 'req.write', async ({ params, user }) => {
    const impl = await domain.refreshArImplementation(params[0], { by: user.username, confirm: true });
    audit(authDb, { actor: user.username, role: user.role, action: 'ar.confirmImpl', target: params[0] });
    return ok({ implementation: impl, state: await domain.computeArState(params[0]) });
  });

  router.get(/^\/api\/implementation\/summary$/, 'read', async ({ url }) =>
    ok({ irs: await domain.implementationSummary(url.searchParams.get('projectId') ?? undefined) }));

  /* ---- 需求文档：多版本、可对比 ---- */

  router.get(/^\/api\/requirements\/([^/]+)\/docs$/, 'read', async ({ params }) => {
    const docs = domain.listRequirementDocs(params[0]);
    return ok({
      docs,
      latest: docs[0] ?? null,
      // 列表里不带正文，避免一次拉几百 KB
      versions: docs.map((d) => ({
        version: d.version, docType: d.docType, title: d.title,
        summary: d.summary, filePath: d.filePath ?? null, sourceKind: d.sourceKind,
        sourceTaskId: d.sourceTaskId, createdBy: d.createdBy, createdAt: d.createdAt,
        bytes: Buffer.byteLength(d.content, 'utf8'),
      })),
    });
  });

  router.get(/^\/api\/requirements\/([^/]+)\/docs\/diff$/, 'read', async ({ params, url }) =>
    ok(domain.requirementDocDiff(params[0], {
      from: url.searchParams.get('from'), to: url.searchParams.get('to'),
    })));

  router.post(/^\/api\/requirements\/([^/]+)\/docs\/generate$/, 'run.write', async ({ params, body, user }) => {
    const r = await domain.generateRequirementDoc(params[0], {
      taskId: body?.taskId, agentId: body?.agentId, by: user.username,
    });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'requirement.docGenerate', target: params[0],
      detail: { ok: r.ok, version: r.doc?.version ?? null },
    });
    return ok(r);
  });

  router.post(/^\/api\/requirements\/([^/]+)\/docs$/, 'req.write', async ({ params, body, user }) => {
    const doc = domain.saveManualDoc(params[0], { title: body?.title, content: body?.content, by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'requirement.docManual', target: params[0],
      detail: { version: doc.version },
    });
    return ok({ doc });
  });

  router.post(/^\/api\/requirements\/([^/]+)\/analyze-code$/, 'run.write', async ({ params, body, user }) => {
    const r = await domain.analyzeArCode(params[0], { agentId: body?.agentId });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'ar.analyzeCode', target: params[0],
      detail: { verdict: r.verdict, suggested: (r.suggestFiles ?? []).length },
    });
    return ok(r);
  });

  router.post(/^\/api\/tasks\/([^/]+)\/start$/, 'run.write', async ({ params, body, user }) => {
    const started = domain.startTask(params[0], {});
    audit(authDb, { actor: user.username, role: user.role, action: 'task.start', target: params[0], detail: { runId: started.runId } });
    return ok(started);
  });

  router.post(/^\/api\/tasks\/([^/]+)\/cancel$/, 'run.write', async ({ params, user }) => {
    const task = domain.cancelTask(params[0]);
    audit(authDb, { actor: user.username, role: user.role, action: 'task.cancel', target: params[0] });
    return ok({ task });
  });

  // 提前收工：采纳当前输出为「待评审」，与「取消」（丢弃）区分开
  router.post(/^\/api\/tasks\/([^/]+)\/stop$/, 'run.write', async ({ params, body, user }) => {
    const result = domain.stopTask(params[0], { summary: body?.summary });
    audit(authDb, { actor: user.username, role: user.role, action: 'task.stop', target: params[0], detail: { runId: result.runId } });
    return ok(result);
  });

  // 平台侧验证：自己跑检查命令拿退出码，不接受 agent 自述
  router.post(/^\/api\/tasks\/([^/]+)\/verify$/, 'run.write', async ({ params, body, user }) => {
    const result = await domain.verifyTask(params[0], { checks: body?.checks });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'task.verify', target: params[0],
      detail: { passed: result.passed, results: result.results.map((r) => `${r.name}:${r.ok}`) },
    });
    return ok(result);
  });

  router.get(/^\/api\/runs\/([^/]+)\/logs$/, 'read', async ({ params, url }) => ok({
    logs: domain.listRunLogs(params[0], Number(url.searchParams.get('after') ?? 0)),
  }));

  /* ---------------- 版本交付（ADR-027） ---------------- */

  router.get(/^\/api\/releases$/, 'read', async ({ url }) => ok({
    releases: domain.listReleases(url.searchParams.get('projectId') ?? undefined),
    statusLabel: domain.RELEASE_LABEL,
  }));

  router.post(/^\/api\/releases$/, 'run.write', async ({ body, user }) => {
    const result = domain.createRelease({ ...(body ?? {}), by: user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'release.create', target: result.release.id, detail: { version: result.release.version } });
    return created(result);
  });

  router.get(/^\/api\/releases\/([^/]+)$/, 'read', async ({ params }) => ok(domain.getReleaseWithChecklist(params[0])));

  /* ---- 交付件归档：冻结快照、读归档、版本对比 ---- */

  router.post(/^\/api\/releases\/([^/]+)\/archive$/, 'run.write', async ({ params, user }) => {
    const result = await domain.archiveRelease(params[0], { by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'release.archive', target: params[0],
      detail: { version: result.snapshot?.version, files: result.snapshot?.totalFiles, commit: result.commit ?? null },
    });
    return ok(result);
  });

  router.get(/^\/api\/releases\/([^/]+)\/archive$/, 'read', async ({ params }) => ok(domain.getReleaseArchive(params[0])));

  router.get(/^\/api\/releases\/([^/]+)\/archive\/diff$/, 'read', async ({ params, url }) =>
    ok(domain.diffReleaseArchive(params[0], { baseVersion: url.searchParams.get('base') ?? undefined })));

  router.post(/^\/api\/releases\/([^/]+)\/publish$/, 'run.write', async ({ params, body, user }) => {
    const result = domain.publishRelease(params[0], { by: user.username, acceptConditional: body?.acceptConditional === true });
    audit(authDb, { actor: user.username, role: user.role, action: 'release.publish', target: params[0], detail: { version: result.release.version } });
    return ok(result);
  });

  /* ---------------- 客户侧入口（ADR-027，无需登录，凭项目 token） ---------------- */

  router.get(/^\/api\/portal\/info$/, null, async () => ok({
    enabled: Boolean(config.portalToken),
    hint: config.portalToken ? '可提交需求' : '入口未开启：设置 RDP_PORTAL_TOKEN 后可用',
    projects: [...new Set(domain.listRequirements().requirements.map((r) => r.projectId))].sort(),
  }));

  router.post(/^\/api\/portal\/requests$/, null, async ({ body, req }) => {
    const token = String(body?.token ?? '').trim();
    if (!config.portalToken) throw new DomainError('客户侧入口未开启（未配置 RDP_PORTAL_TOKEN）', 503);
    if (!token || token !== config.portalToken) throw new DomainError('提交凭证无效', 403);

    const result = domain.submitPortalRequest({
      projectId: String(body?.projectId ?? '').trim(),
      title: body?.title,
      expectation: body?.expectation,
      contact: String(body?.contact ?? '').trim() || null,
    });
    audit(authDb, {
      actor: result.requirement.id, role: 'customer', action: 'portal.request',
      target: result.requirement.id, detail: { projectId: result.requirement.projectId, ip: req.socket?.remoteAddress ?? null },
    });
    return created({ requirement: result.requirement, message: `已收到，内部编号 ${result.requirement.id}` });
  });

  router.post(/^\/api\/integrations\/multica\/issues$/, 'req.write', async ({ body, user }) => {
    const { requirementId } = body ?? {};
    if (!requirementId) throw new DomainError('requirementId 必填', 400);
    const result = await domain.mirrorRequirement(requirementId);
    audit(authDb, {
      actor: user.username, role: user.role, action: 'multica.mirror', target: requirementId,
      detail: { status: result.status },
    });
    return ok(result);
  });

  router.post(/^\/api\/runs\/([^/]+)\/dispatch$/, 'run.write', async ({ params, body, user }) => {
    const [runId] = params;
    const { executorId, phase } = body ?? {};
    if (!executorId) throw new DomainError('executorId 必填', 400);
    const result = await domain.dispatchRun(runId, { executorId, phase });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'run.dispatch', target: runId,
      detail: { executorId, phase, status: result.status },
    });
    return ok(result);
  });

  router.get(/^\/api\/runs\/([^/]+)\/dispatches$/, 'read', async ({ params }) => ok({ dispatches: domain.listDispatches(params[0]) }));

  /* ---------------- 需求树 ---------------- */

  router.get(/^\/api\/requirements$/, 'read', async ({ url, user }) =>
    ok(domain.scopedRequirements(user, url.searchParams.get('projectId') ?? undefined)));

  router.get(/^\/api\/requirements\/trace$/, 'read', async ({ url }) => ok(domain.trace(url.searchParams.get('projectId') ?? undefined)));

  router.post(/^\/api\/requirements$/, 'req.write', async ({ body, user }) => {
    domain.assertProjectAccess(user, body?.projectId);
    const rec = domain.createRequirement(body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'requirement.create', target: rec.id, detail: { level: rec.level } });
    return created({ requirement: rec });
  });

  router.post(/^\/api\/stage-gate$/, 'read', async ({ body }) => {
    const { projectId, gate } = body ?? {};
    if (!projectId || !gate) throw new DomainError('projectId 与 gate 必填');
    return ok(domain.stageGate(projectId, gate));
  });

  /* ---------------- 需求讨论与阶段（架构图：需求→设计→开发→测试） ---------------- */

  router.get(/^\/api\/requirements\/([^/]+)\/comments$/, 'read', async ({ params }) => ok({ comments: domain.listComments(params[0]) }));

  // 横向映射：在"父需求"之外建立关联（一个 IR 可以服务多个 RR）
  // 明细：一条需求的全生命周期档案（上游链路 / 下游 / 关联 / 设计 / 作业过程 / 讨论）
  router.get(/^\/api\/requirements\/([^/]+)\/detail$/, 'read', async ({ params, user }) => {
    const rec = domain.requirementDetail(params[0]);
    domain.assertProjectAccess(user, rec.requirement?.projectId);
    return ok(rec);
  });

  // 批量导入：前端解析 CSV/Excel 成行数组后提交
  router.post(/^\/api\/requirements\/import$/, 'req.write', async ({ body, user }) => {
    domain.assertProjectAccess(user, body?.projectId);
    const result = domain.importRequirements({ projectId: body?.projectId, rows: body?.rows, by: user.username });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'requirement.import',
      target: body?.projectId ?? null, detail: { total: result.total, ok: result.ok, failed: result.errors.length },
    });
    return ok(result);
  });

  // 导入模板（CSV，带 BOM，Excel 双击即开）
  router.get(/^\/api\/requirements\/import-template$/, 'read', async ({ res }) => {
    const csv = [
      '层级,父编号,标题,验收标准,责任人',
      'RR,,客户：老师要能按班级看作业提交情况,,',
      'IR,RR-001,作业按班级隔离的初始需求,越权访问返回 403 且不泄漏学生信息,',
      'SR,IR-001,列表接口按 classId 隔离,本班返回 N 条；他班 403；无班级空列表,007',
      'AR,SR-001,班级隔离功能模块（查询/校验/异常处理）,单测覆盖三类场景且 CI 全绿,008',
    ].join('\r\n');
    const payload = Buffer.from(`\uFEFF${csv}`, 'utf8');
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="requirement-import-template.csv"',
      'content-length': payload.length,
      'cache-control': 'no-store',
    });
    res.end(payload);
    return null;
  });

  router.patch(/^\/api\/requirements\/([^/]+)$/, 'req.write', async ({ params, body, user }) => {
    domain.assertProjectAccess(user, domain.requirementDetail(params[0]).requirement?.projectId);
    const requirement = domain.updateRequirement(params[0], body ?? {}, { by: user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'requirement.update', target: params[0], detail: Object.keys(body ?? {}) });
    return ok({ requirement });
  });

  router.delete(/^\/api\/requirements\/([^/]+)$/, 'req.write', async ({ params, body, user }) => {
    domain.assertProjectAccess(user, domain.requirementDetail(params[0]).requirement?.projectId);
    const result = domain.deleteRequirement(params[0], { by: user.username, reason: body?.reason });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'requirement.delete', target: params[0],
      detail: { reason: body?.reason ?? null, deleted: result.deleted.length, tasksCancelled: result.tasksCancelled },
    });
    return ok(result);
  });

  // 删除前预览：明确告诉用户会连带删掉哪些子需求 / 作业
  router.get(/^\/api\/requirements\/([^/]+)\/delete-preview$/, 'read', async ({ params }) => ok(domain.deletePreview(params[0])));

  router.post(/^\/api\/requirements\/([^/]+)\/links$/, 'req.write', async ({ params, body, user }) => {
    const result = domain.addRequirementLink(params[0], { to: body?.to, kind: body?.kind ?? 'derives' });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'requirement.link',
      target: params[0], detail: { to: body?.to, kind: result.link.kind, created: result.created },
    });
    return ok(result);
  });

  router.post(/^\/api\/requirements\/([^/]+)\/comments$/, 'req.write', async ({ params, body, user }) => {
    const comment = domain.addComment(params[0], {
      author: user.displayName || user.username, role: user.role, body: body?.body,
    });
    audit(authDb, { actor: user.username, role: user.role, action: 'requirement.comment', target: params[0] });
    return created({ comment });
  });

  router.post(/^\/api\/requirements\/([^/]+)\/phase$/, 'req.write', async ({ params, body, user }) => {
    const requirement = domain.advancePhase(params[0], { to: body?.to, by: user.displayName || user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'requirement.phase', target: params[0], detail: { to: body?.to } });
    return ok({ requirement });
  });

  /** AR 测试通过 → 完成；父级按状态机自动卷积（读时计算） */
  router.post(/^\/api\/requirements\/([^/]+)\/test-passed$/, 'run.write', async ({ params, user }) => {
    const requirement = domain.markRequirementTestPassed(params[0], {
      by: user.displayName || user.username, user,
    });
    audit(authDb, {
      actor: user.username, role: user.role, action: 'requirement.testPassed', target: params[0],
    });
    return ok({ requirement });
  });

  /* ---------------- 作业 ---------------- */

  router.get(/^\/api\/runs$/, 'read', async () => ok({ runs: domain.listRuns() }));

  router.post(/^\/api\/runs$/, 'run.write', async ({ body, user }) => {
    const run = domain.createRun(body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'run.create', target: run.id, detail: { template: `${run.templateId}@${run.templateVersion}` } });
    return created({ run });
  });

  router.post(/^\/api\/runs\/([^/]+)\/advance$/, 'run.write', async ({ params, body, user }) => {
    const [runId] = params;
    const { event, ctx = {} } = body ?? {};
    if (!event) throw new DomainError('event 必填');
    const run = domain.advanceRun(runId, event, { ...ctx, actor: ctx.actor ?? `${user.role}:${user.username}` });
    audit(authDb, { actor: user.username, role: user.role, action: 'run.advance', target: runId, detail: { event, state: run.state } });
    return ok({ run });
  });

  router.post(/^\/api\/gate$/, 'gate.write', async ({ body, user }) => {
    const result = domain.gateDecide(body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'gate.decide', target: (body ?? {}).runId ?? null, detail: { push: result.push.allowed } });
    return ok(result);
  });

  /* ---------------- 风险 ---------------- */

  router.get(/^\/api\/risks$/, 'read', async ({ url }) => ok(domain.listRisks(url.searchParams.get('projectId') ?? undefined)));

  router.post(/^\/api\/risks$/, 'risk.write', async ({ body, user }) => {
    const { risk, warnings } = domain.createRisk(body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'risk.create', target: risk.id });
    return created({ risk, warnings });
  });

  router.post(/^\/api\/risks\/([^/]+)\/review$/, 'risk.write', async ({ params, body, user }) => {
    const [id] = params;
    const risk = domain.reviewRisk(id, { ...(body ?? {}), by: user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'risk.review', target: id, detail: { status: body?.status } });
    return ok({ risk });
  });

  /* ---------------- 问题 ---------------- */

  router.get(/^\/api\/issues$/, 'read', async ({ url }) => ok(domain.listIssues(
    url.searchParams.get('projectId') ?? undefined,
    url.searchParams.get('status') ?? undefined,
  )));

  router.post(/^\/api\/issues$/, 'issue.write', async ({ body, user }) => {
    const { issue, warnings } = domain.createIssue(body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'issue.create', target: issue.id });
    return created({ issue, warnings });
  });

  router.post(/^\/api\/issues\/([^/]+)\/transition$/, 'issue.write', async ({ params, body, user }) => {
    const [id] = params;
    const issue = domain.transitionIssue(id, { ...(body ?? {}), by: user.username });
    audit(authDb, { actor: user.username, role: user.role, action: 'issue.transition', target: id, detail: { to: body?.to } });
    return ok({ issue });
  });

  /* ---------------- 审计 ---------------- */

  router.get(/^\/api\/audit$/, 'admin', async ({ url }) => ok({ entries: listAudit(authDb, Number(url.searchParams.get('limit') ?? 100)) }));

  /* ---------------- 用户与权限管理 ---------------- */

  router.get(/^\/api\/admin\/users$/, 'admin', async () => ok({ users: listUsers(authDb) }));

  router.post(/^\/api\/admin\/users$/, 'admin', async ({ body, user }) => {
    const { username, displayName, role, password } = body ?? {};
    if (!username || !role || !password) throw new DomainError('username / role / password 必填', 400);
    // 既支持"字母开头"的登录名，也支持纯数字工号（如 001 / 10023）
    if (!/^(?:[a-zA-Z][\w.-]{2,31}|\d{3,12})$/.test(String(username))) {
      throw new DomainError('用户名需以字母开头（3–32 位，可含字母数字._-），或使用 3–12 位纯数字工号');
    }
    if (String(password).length < 8) throw new DomainError('初始口令至少 8 位');
    if (authDb.prepare('SELECT id FROM user_account WHERE username = ?').get(String(username))) {
      throw new DomainError(`用户名已存在：${username}`, 409);
    }
    const newUser = createUser(authDb, { username: String(username), displayName, role, password: String(password) });
    audit(authDb, { actor: user.username, role: user.role, action: 'user.create', target: newUser.id, detail: { role } });
    return created({ user: newUser });
  });

  router.patch(/^\/api\/admin\/users\/([^/]+)$/, 'admin', async ({ params, body, user }) => {
    const [id] = params;
    const target = getUser(authDb, id);
    if (!target) throw new DomainError(`用户不存在：${id}`, 404);
    if (id === user.id && body?.active === false) throw new DomainError('不能停用自己', 400);
    if (id === user.id && body?.role && body.role !== 'admin') {
      throw new DomainError('不能降级自己（请让其他管理员操作）', 400);
    }
    const updated = updateUser(authDb, id, body ?? {});
    audit(authDb, { actor: user.username, role: user.role, action: 'user.update', target: id, detail: body ?? {} });
    return ok({ user: updated });
  });

  router.post(/^\/api\/admin\/users\/([^/]+)\/password$/, 'admin', async ({ params, body, user }) => {
    const [id] = params;
    if (!getUser(authDb, id)) throw new DomainError(`用户不存在：${id}`, 404);
    if (String(body?.password ?? '').length < 8) throw new DomainError('新口令至少 8 位', 400);
    resetPassword(authDb, id, String(body.password));
    audit(authDb, { actor: user.username, role: user.role, action: 'user.password.reset', target: id });
    return ok({ ok: true, note: '该用户的所有会话已失效，需重新登录' });
  });

  router.post(/^\/api\/me\/password$/, 'read', async ({ body, user }) => {
    const { oldPassword, newPassword } = body ?? {};
    if (String(newPassword ?? '').length < 8) throw new DomainError('新口令至少 8 位', 400);
    try {
      changeOwnPassword(authDb, user.id, String(oldPassword ?? ''), String(newPassword));
    } catch (e) {
      throw new DomainError(e.message, 400);
    }
    audit(authDb, { actor: user.username, role: user.role, action: 'user.password.change' });
    return ok({ ok: true, note: '口令已更新，所有会话已失效，请重新登录' });
  });

  /* ---------------- 分发 ---------------- */

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    if (!url.pathname.startsWith('/api/')) return false;

    let user = null;
    const sid = parseCookies(req.headers.cookie)[cookieName];
    const session = sid ? readSession(authDb, sid) : null;
    if (session) user = session.user;

    const found = router.match(req.method, url.pathname);
    if (!found) { json(res, 404, { error: 'not-found', path: url.pathname }); return true; }

    const { route, params } = found;
    if (route.perm && route.perm !== 'admin' && !user) { json(res, 401, { error: 'unauthenticated' }); return true; }
    if (route.perm === 'admin' && (!user || user.role !== 'admin')) { json(res, 403, { error: 'forbidden', need: 'admin' }); return true; }

    let body = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') body = await readJson(req).catch((e) => { throw e; });

    if (route.perm && route.perm !== 'admin' && !can(user.role, route.perm)) {
      json(res, 403, { error: 'forbidden', need: route.perm, role: user.role });
      return true;
    }

    try {
      const out = await route.handler({ req, res, url, params, body, user });
      const status = out?.status ?? 200;
      const headers = out?.cookie ? { 'set-cookie': out.cookie } : {};
      json(res, status, out?.body ?? out ?? {}, headers);
    } catch (e) {
      const status = e instanceof DomainError ? e.status : (e.status ?? 500);
      if (status >= 500) console.error('[api]', e);
      json(res, status, { error: e.message ?? 'internal-error', detail: e.detail ?? null });
    }
    return true;
  }

  return { handle, router };
}

function publicUser(row) {
  return { id: row.id, username: row.username, displayName: row.display_name, role: row.role };
}
