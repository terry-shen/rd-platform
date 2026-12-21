/**
 * 存储层接口与内存实现。
 *
 * 接口刻意做小（Run / 门禁决策 / 推送审计 / 模板缓存），
 * 这样 SQLite 实现与内存实现可以共用同一套契约测试。
 */

export function createMemoryStore() {
  const runs = new Map();
  const templates = new Map();
  const gateDecisions = new Map(); // runId -> { push, run, merge }
  const pushRequests = [];
  const pullRequests = [];
  const requirements = new Map();
  const links = [];
  const webhooks = new Map();
  const risks = new Map();
  const issues = new Map();
  const agents = new Map();
  const tasks = new Map();
  const execRuns = new Map();
  const logs = [];
  const releases = new Map();
  const projects = new Map();
  const knowledge = new Map();
  const skills = new Map();
  const settings = new Map();
  const members = [];   // { projectId, userName, role }
  const assignees = [];  // { taskId, userName, role }
  const taskMessages = [];   // { taskId, role, author, content, at, id }
  const taskOutputs = [];    // { taskId, level, title, acceptance, owner, seq }
  const snapshots = new Map();   // 交付件快照
  const arLinks = new Map();     // AR ↔ 代码：${reqId}|${relPath} -> link
  const arImpls = new Map();     // AR 实现状态
  const reqDocs = new Map();     // 需求文档：requirementId -> [版本数组]
  const comments = [];
  const dispatches = [];

  return {
    kind: 'memory',

    cacheTemplate(tpl) {
      templates.set(`${tpl.id}@${tpl.version}`, tpl);
      return tpl;
    },
    getTemplate(id, version) {
      return templates.get(`${id}@${version}`) ?? null;
    },
    getLatestTemplate(id) {
      return [...templates.values()].filter((t) => t.id === id).sort((a, b) => b.version - a.version)[0] ?? null;
    },

    addRun(run) { runs.set(run.id, run); return run; },
    getRun(id) {
      const r = runs.get(id);
      if (!r) throw new Error(`Run 不存在：${id}`);
      return r;
    },
    putRun(run) {
      const cur = runs.get(run.id);
      const before = cur?.history?.length ?? 0;
      const after = run.history?.length ?? 0;
      if (after < before) throw new Error(`事件不可删：Run ${run.id} 已有 ${before} 条，收到 ${after} 条`);
      runs.set(run.id, run);
      return run;
    },
    listRuns() { return [...runs.values()]; },

    recordGate(runId, decision) { if (runId) gateDecisions.set(runId, decision); },
    getGate(runId) { return gateDecisions.get(runId) ?? null; },

    addPushRequest(req) { pushRequests.push(req); return req; },
    requestsFor(runId) { return pushRequests.filter((r) => r.runId === runId); },
    listPushRequests(runId) {
      return runId ? this.requestsFor(runId) : [...pushRequests];
    },

    addPr(runId, pr) {
      const rec = { runId, at: new Date().toISOString(), ...pr };
      pullRequests.push(rec);
      return rec;
    },
    listPrs(runId) { return pullRequests.filter((p) => p.runId === runId); },
    getLatestPr(runId) { return this.listPrs(runId).slice(-1)[0] ?? null; },

    putRequirement(r) {
      requirements.set(r.id, { ...requirements.get(r.id), ...r });
      return requirements.get(r.id);
    },
    getRequirement(id) {
      const r = requirements.get(id);
      if (!r) throw new Error(`需求不存在：${id}`);
      return r;
    },
    listRequirements(projectId) {
      const all = [...requirements.values()];
      return projectId ? all.filter((r) => r.projectId === projectId) : all;
    },
    addLink(link) {
      const dup = links.find((l) => l.src === link.src && l.dst === link.dst && l.kind === link.kind);
      if (dup) return dup;
      const rec = { at: new Date().toISOString(), ...link };
      links.push(rec);
      return rec;
    },
    listLinks() { return [...links]; },
    removeLink(src, dst, kind) {
      const i = links.findIndex((l) => l.src === src && l.dst === dst && l.kind === kind);
      if (i >= 0) links.splice(i, 1);
      return i >= 0;
    },

    wasDelivered(id) { return webhooks.has(id); },
    addWebhook(rec) {
      const row = { at: new Date().toISOString(), ...rec };
      webhooks.set(row.id, row);
      return row;
    },
    listWebhooks() { return [...webhooks.values()]; },

    putRisk(r) {
      risks.set(r.id, { ...risks.get(r.id), ...r });
      return risks.get(r.id);
    },
    getRisk(id) {
      const r = risks.get(id);
      if (!r) throw new Error(`风险不存在：${id}`);
      return r;
    },
    listRisks(projectId) {
      const all = [...risks.values()];
      return projectId ? all.filter((r) => r.projectId === projectId) : all;
    },

    putIssue(i) {
      issues.set(i.id, { ...issues.get(i.id), ...i });
      return issues.get(i.id);
    },
    getIssue(id) {
      const i = issues.get(id);
      if (!i) throw new Error(`问题不存在：${id}`);
      return i;
    },
    listIssues(projectId) {
      const all = [...issues.values()];
      return projectId ? all.filter((i) => i.projectId === projectId) : all;
    },

    addComment(c) {
      const rec = { at: new Date().toISOString(), ...c };
      comments.push(rec);
      return rec;
    },
    listComments(requirementId) {
      return comments.filter((c) => c.requirementId === requirementId);
    },

    putAgent(a) {
      agents.set(a.id, { ...agents.get(a.id), ...a });
      return agents.get(a.id);
    },
    getAgent(id) {
      const a = agents.get(id);
      if (!a) throw new Error(`Agent 不存在：${id}`);
      return a;
    },
    listAgents(projectId) {
      const all = [...agents.values()];
      return projectId ? all.filter((a) => a.projectId === projectId) : all;
    },

    putTask(t) {
      tasks.set(t.id, { ...tasks.get(t.id), ...t });
      return tasks.get(t.id);
    },
    getTask(id) {
      const t = tasks.get(id);
      if (!t) throw new Error(`任务不存在：${id}`);
      return t;
    },
    listTasks(projectId) {
      const all = [...tasks.values()].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
      return projectId ? all.filter((t) => t.projectId === projectId) : all;
    },

    putExecRun(run) {
      execRuns.set(run.id, { ...execRuns.get(run.id), ...run });
      return execRuns.get(run.id);
    },
    getExecRun(id) {
      return execRuns.get(id) ?? null;
    },
    listExecRuns(taskId) {
      const all = [...execRuns.values()];
      return taskId ? all.filter((r) => r.taskId === taskId) : all;
    },

    appendLogs(runId, entries) {
      let seq = logs.filter((l) => l.runId === runId).length;
      const out = [];
      for (const e of entries) {
        seq += 1;
        const rec = { runId, seq, stream: e.stream ?? 'stdout', text: String(e.text ?? ''), at: new Date().toISOString() };
        logs.push(rec);
        out.push(rec);
      }
      return out;
    },
    listLogs(runId, afterSeq = 0) {
      return logs.filter((l) => l.runId === runId && l.seq > afterSeq);
    },

    putRelease(r) {
      releases.set(r.id, { ...releases.get(r.id), ...r });
      return releases.get(r.id);
    },

    putProject(p) {
      projects.set(p.id, { ...projects.get(p.id), ...p });
      return projects.get(p.id);
    },
    getProject(id) {
      return projects.get(id) ?? null;
    },
    listProjects() {
      return [...projects.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    putSnapshot(s) {
      snapshots.set(s.id, {
        createdAt: new Date().toISOString(), ...s,
        files: snapshots.get(s.id)?.files ?? [],
      });
      return snapshots.get(s.id);
    },
    getSnapshot(id) {
      return snapshots.get(id) ?? null;
    },
    listSnapshots(projectId) {
      const all = [...snapshots.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return projectId ? all.filter((s) => s.projectId === projectId) : all;
    },
    putSnapshotFiles(snapshotId, files) {
      const cur = snapshots.get(snapshotId);
      if (!cur) throw new Error(`快照不存在：${snapshotId}`);
      cur.files = [...(cur.files ?? []), ...files.map((f) => ({ snapshotId, ...f }))];
      return this.listSnapshotFiles(snapshotId);
    },
    listSnapshotFiles(snapshotId) {
      return (snapshots.get(snapshotId)?.files ?? []).map((f) => ({ ...f }));
    },
    /* ---------------- 需求文档 ---------------- */
    putRequirementDoc(doc) {
      const key = doc.requirementId;
      const list = reqDocs.get(key) ?? [];
      const version = doc.version ?? (list.reduce((n, d) => Math.max(n, d.version), 0) + 1);
      const rec = {
        id: doc.id ?? `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        requirementId: key, docType: doc.docType, version,
        title: doc.title ?? null, content: doc.content, summary: doc.summary ?? null,
        filePath: doc.filePath ?? null,
        sourceTaskId: doc.sourceTaskId ?? null, sourceKind: doc.sourceKind ?? 'generated',
        createdBy: doc.createdBy ?? null, createdAt: doc.createdAt ?? new Date().toISOString(),
      };
      reqDocs.set(key, [...list, rec]);
      return rec;
    },
    listRequirementDocs(requirementId) {
      return [...(reqDocs.get(requirementId) ?? [])].sort((a, b) => b.version - a.version);
    },
    getRequirementDoc(requirementId, version) {
      return (reqDocs.get(requirementId) ?? []).find((d) => d.version === version) ?? null;
    },
    setArLinks(requirementId, links) {
      const at = new Date().toISOString();
      for (const l of links) {
        arLinks.set(`${requirementId}|${l.relPath}`, {
          requirementId, relPath: l.relPath, source: l.source ?? 'manual',
          taskId: l.taskId ?? null, addedBy: l.addedBy ?? null, addedAt: at,
        });
      }
      return this.listArLinks(requirementId);
    },
    listArLinks(requirementId) {
      return [...arLinks.values()].filter((l) => l.requirementId === requirementId)
        .sort((a, b) => a.relPath.localeCompare(b.relPath)).map((l) => ({ ...l }));
    },
    removeArLink(requirementId, relPath) {
      return arLinks.delete(`${requirementId}|${relPath}`);
    },
    clearArLinks(requirementId) {
      let n = 0;
      for (const [k, v] of [...arLinks]) if (v.requirementId === requirementId) { arLinks.delete(k); n += 1; }
      return n;
    },
    putArImpl(rec) {
      arImpls.set(rec.requirementId, { checkedAt: new Date().toISOString(), ...rec });
      return this.getArImpl(rec.requirementId);
    },
    getArImpl(requirementId) {
      return arImpls.get(requirementId) ?? null;
    },
    listArImpls() {
      return [...arImpls.values()];
    },

    putKnowledge(k) {
      knowledge.set(k.id, { ...knowledge.get(k.id), ...k });
      return knowledge.get(k.id);
    },
    getKnowledge(id) {
      return knowledge.get(id) ?? null;
    },
    listKnowledge(projectId) {
      const all = [...knowledge.values()]
        .filter((k) => !k.deletedAt)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      if (!projectId) return all;
      return all.filter((k) => !k.projectId || k.projectId === projectId);
    },
    listDeletedKnowledge(projectId) {
      const all = [...knowledge.values()]
        .filter((k) => k.deletedAt)
        .sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
      if (!projectId) return all;
      return all.filter((k) => !k.projectId || k.projectId === projectId);
    },
    softDeleteKnowledge(id, at = new Date().toISOString()) {
      const cur = knowledge.get(id);
      if (!cur) return false;
      knowledge.set(id, { ...cur, deletedAt: at });
      return true;
    },
    restoreKnowledge(id) {
      const cur = knowledge.get(id);
      if (!cur) return false;
      knowledge.set(id, { ...cur, deletedAt: null });
      return true;
    },
    deleteKnowledge(id) {
      return knowledge.delete(id);
    },

    putSkill(s) {
      skills.set(s.name, { ...skills.get(s.name), ...s });
      return skills.get(s.name);
    },
    getSkill(name) {
      return skills.get(name) ?? null;
    },
    listSkills(projectId) {
      const all = [...skills.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
      if (!projectId) return all;
      return all.filter((s) => !s.projectId || s.projectId === projectId);
    },
    deleteSkill(name) {
      return skills.delete(name);
    },
    getSetting(key) {
      return settings.get(key) ?? null;
    },
    putSetting(key, value) {
      const rec = { key, value: value == null ? null : String(value), updatedAt: new Date().toISOString() };
      settings.set(key, rec);
      return rec;
    },

    putMember(m) {
      const dup = members.find((x) => x.projectId === m.projectId && x.userName === m.userName && x.role === m.role);
      if (dup) return dup;
      members.push({ ...m });
      return m;
    },
    listMembers(projectId) {
      return members.filter((m) => m.projectId === projectId).sort((a, b) => a.role.localeCompare(b.role) || a.userName.localeCompare(b.userName));
    },
    membershipsOf(userName) {
      return members.filter((m) => m.userName === userName);
    },
    removeMember(projectId, userName, role) {
      const i = members.findIndex((m) => m.projectId === projectId && m.userName === userName && m.role === role);
      if (i < 0) return false;
      members.splice(i, 1);
      return true;
    },

    purgeProject(projectId) {
      const counts = {};
      const dropMap = (map, pred) => {
        let n = 0;
        for (const [k, v] of [...map]) { if (pred(v)) { map.delete(k); n += 1; } }
        return n;
      };
      const dropList = (arr, pred) => {
        let n = 0;
        for (let i = arr.length - 1; i >= 0; i -= 1) { if (pred(arr[i])) { arr.splice(i, 1); n += 1; } }
        return n;
      };
      const taskIds = new Set([...tasks.values()].filter((t) => t.projectId === projectId).map((t) => t.id));
      const reqIds = new Set([...requirements.values()].filter((r) => r.projectId === projectId).map((r) => r.id));
      counts.runs = dropMap(runs, (r) => taskIds.has(r.taskId));
      counts.task_messages = dropList(taskMessages, (m) => taskIds.has(m.taskId));
      counts.task_assignees = dropList(assignees, (a) => taskIds.has(a.taskId));
      counts.tasks = dropMap(tasks, (t) => t.projectId === projectId);
      counts.requirement_comments = dropList(comments, (c) => reqIds.has(c.requirementId));
      counts.requirement_links = dropList(links, (l) => reqIds.has(l.src) || reqIds.has(l.dst));
      counts.requirements = dropMap(requirements, (r) => r.projectId === projectId);
      counts.members = dropList(members, (m) => m.projectId === projectId);
      counts.releases = dropMap(releases, (r) => r.projectId === projectId);
      counts.risks = dropMap(risks, (r) => r.projectId === projectId);
      counts.issues = dropMap(issues, (i) => i.projectId === projectId);
      counts.agents = dropMap(agents, (a) => a.projectId === projectId);
      counts.skills = dropMap(skills, (s) => s.projectId === projectId);
      counts.knowledge = dropMap(knowledge, (k) => k.projectId === projectId);
      counts.project = dropMap(projects, (p) => p.id === projectId);
      return counts;
    },

    setAssignees(taskId, list) {
      for (let i = assignees.length - 1; i >= 0; i -= 1) {
        if (assignees[i].taskId === taskId) assignees.splice(i, 1);
      }
      for (const a of list) assignees.push({ taskId, userName: a.userName, role: a.role ?? null });
      return this.listAssignees(taskId);
    },
    clearAssignees(taskId) {
      return this.setAssignees(taskId, []);
    },
    listAssignees(taskId) {
      return assignees.filter((a) => a.taskId === taskId).map((a) => ({ ...a }));
    },
    listAllAssignees() {
      return assignees.map((a) => ({ ...a }));
    },
    tasksOfAssignee(userName) {
      return assignees.filter((a) => a.userName === userName).map((a) => a.taskId);
    },

    addMessage(m) {
      const rec = { id: taskMessages.length + 1, at: new Date().toISOString(), ...m, content: String(m.content ?? '') };
      taskMessages.push(rec);
      return rec;
    },
    listMessages(taskId) {
      return taskMessages.filter((m) => m.taskId === taskId).sort((a, b) => a.id - b.id).map((m) => ({ ...m }));
    },
    setTaskOutputs(taskId, list) {
      for (let i = taskOutputs.length - 1; i >= 0; i -= 1) {
        if (taskOutputs[i].taskId === taskId) taskOutputs.splice(i, 1);
      }
      list.forEach((o, i) => {
        taskOutputs.push({
          taskId, level: o.level, title: o.title, description: o.description ?? null,
          acceptance: o.acceptance ?? null, owner: o.owner ?? null, seq: o.seq ?? i + 1,
        });
      });
      return this.listTaskOutputs(taskId);
    },
    listTaskOutputs(taskId) {
      return taskOutputs
        .filter((o) => o.taskId === taskId)
        .sort((a, b) => a.seq - b.seq)
        .map((o, i) => ({ id: i + 1, ...o }));
    },
    getRelease(id) {
      return releases.get(id) ?? null;
    },
    listReleases(projectId) {
      const all = [...releases.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return projectId ? all.filter((r) => r.projectId === projectId) : all;
    },
    addDispatch(d) {
      const rec = { at: new Date().toISOString(), ...d };
      dispatches.push(rec);
      return rec;
    },
    listDispatches(runId) {
      return runId ? dispatches.filter((d) => d.runId === runId) : [...dispatches];
    },

    close() { /* 内存实现无需关闭 */ },
  };
}
