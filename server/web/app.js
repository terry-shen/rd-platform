/* 主界面：hash 路由 + 视图渲染。所有权限判定都在服务端，前端按角色隐藏入口。 */
const state = {
  user: null,
  projectId: localStorage.getItem('rdp.project') || 'PRJ-SMS-2026-Q4',
};

const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dot = (lv) => `<span class="dot ${esc(lv)}"></span>`;
const fmtTime = (iso) => (iso ? String(iso).replace('T', ' ').replace(/\..*$/, '') : '—');
const PHASE_LABEL = { discussion: '讨论', design: '设计', dev: '开发', test: '测试', done: '完成' };
/** 下一阶段（用于推进按钮的提示，和后端 advancePhase 的链路一致） */
const PHASE_NEXT = { discussion: 'design', design: 'dev', dev: 'test', test: 'done' };

/** AR 当前阶段对应任务类型：功能设计未通过前是 ar-design，通过后是 ar-code */
function arTaskKind(req) {
  if (req?.level !== 'AR') return null;
  return req.workflowStatus === 'functional_design' ? 'ar-design' : 'ar-code';
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    method: opts.method ?? 'GET',
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) { window.location.replace('/login'); throw new Error('未登录'); }
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 200) }; }
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

/* ---------------- 导航 ---------------- */

const NAV = [
  { group: '工作台', items: [{ key: 'overview', label: '概览', icon: '◱' }] },
  { group: '我的', items: [{ key: 'mywork', label: '我的工作台', icon: '★' }] },
  { group: '需求', items: [{ key: 'requirements', label: '需求树与追溯', icon: '◈' }] },
  {
    group: '研发',
    items: [
      { key: 'tasks', label: '作业看板', icon: '▦' },
      { key: 'agents', label: '智能体', icon: '🤖' },
      { key: 'runs', label: '作业实例', icon: '⚙' },
    ],
  },
  { group: '质量', items: [{ key: 'quality', label: '门禁与问题', icon: '✓' }] },
  { group: '交付', items: [{ key: 'releases', label: '交付版本', icon: '⬢' }] },
  {
    group: '知识',
    items: [
      { key: 'knowledge', label: '知识库', icon: '📚' },
      { key: 'skills', label: '技能库', icon: '⚡' },
    ],
  },
  { group: '治理', items: [{ key: 'risks', label: '风险台账', icon: '⚠' }] },
  {
    group: '设置',
    items: [
      { key: 'executors', label: '执行器', icon: '⚡' },
      { key: 'members', label: '成员与权限', icon: '👥', adminOnly: true },
      { key: 'audit', label: '审计日志', icon: '⌘', adminOnly: true },
      { key: 'profile', label: '个人信息', icon: '☺' },
    ],
  },
];

function renderNav() {
  const parts = NAV.map((group) => {
    const items = group.items.filter((i) => !i.adminOnly || (state.user && state.user.role === 'admin'));
    if (!items.length) return '';
    const links = items.map((i) => `<a class="nav-item" href="#/${i.key}" data-nav="${i.key}"><span class="nav-icon">${i.icon}</span><span>${esc(i.label)}</span></a>`).join('');
    return `<div class="nav-group"><div class="nav-title">${esc(group.group)}</div>${links}</div>`;
  });
  document.getElementById('nav').innerHTML = parts.join('');
}

function markNav(key) {
  for (const a of document.querySelectorAll('[data-nav]')) a.classList.toggle('active', a.dataset.nav === key);
}

/* ---------------- 路由 ---------------- */

const VIEWS = {
  overview: { title: '概览', render: renderOverview },
  mywork: { title: '我的工作台', render: renderMyWork, afterRender: afterRenderMyWork },
  conv: { title: '讨论作业', render: renderConversation, afterRender: afterRenderConversation },
  'project-new': { title: '新建项目', render: renderProjectNew },
  'project-settings': { title: '项目设置', render: renderProjectSettings },
  requirements: { title: '需求树与追溯', render: renderRequirements, afterRender: afterRenderRequirements },
  tasks: { title: '作业看板', render: renderTasks, afterRender: afterRenderTasks },
  agents: { title: '智能体', render: renderAgents },
  runs: { title: '作业实例', render: renderRuns },
  quality: { title: '门禁与问题', render: renderQuality },
  releases: { title: '交付版本', render: renderReleases },
  knowledge: { title: '知识库', render: renderKnowledge },
  skills: { title: '技能库', render: renderSkills },
  risks: { title: '风险台账', render: renderRisks },
  executors: { title: '执行器', render: renderExecutors },
  members: { title: '成员与权限', render: renderMembers, adminOnly: true },
  audit: { title: '审计日志', render: renderAudit, adminOnly: true },
  profile: { title: '个人信息', render: renderProfile },
};

async function route() {
  stopTasksPoll();
  const raw = location.hash.replace(/^#\/?/, '') || 'overview';
  const key = raw.split('?')[0];
  // 支持 #/conv?task=xxx 这类带参数的页面
  state.routeQuery = new URLSearchParams(raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '');
  const view = VIEWS[key] ?? VIEWS.overview;
  if (view.adminOnly && state.user.role !== 'admin') { location.hash = '#/overview'; return; }
  markNav(VIEWS[key] ? key : 'overview');
  document.getElementById('crumbs').innerHTML = `<span>${esc(state.projectId)}</span><span class="sep">/</span><b>${esc(view.title)}</b>`;
  const box = document.getElementById('view');
  box.innerHTML = '<div class="loading">加载中…</div>';
  try {
    box.innerHTML = await view.render();
    if (view.afterRender) await view.afterRender();
  } catch (e) {
    box.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
}

window.addEventListener('hashchange', route);

/** 只重渲需求树（折叠状态存在 state.reqCollapsed 里，不重新拉接口就不行，这里整体重渲） */
/**
 * 需求树视图 = 折叠 + 完成筛选 + 分页，全部只改 DOM 的 display，不发请求、不重建树。
 * 每行带 data-chain（所有祖先 id）与 data-phase；祖先里任一被折叠就隐藏。
 */
function applyTreeCollapse() {
  const collapsed = state.reqCollapsed ?? new Set();
  const box = document.getElementById('tree-box');
  if (!box) return;
  const rows = [...box.querySelectorAll('.tree-row')];
  const byId = new Map(rows.map((r) => [r.dataset.id, r]));
  const filter = state.reqFilter ?? 'open';

  // 先按完成状态筛选：未完成 / 已完成 / 全部；祖先即使不满足筛选也保留为路径
  let candidates;
  if (filter === 'all') {
    candidates = new Set(rows);
  } else {
    const wantDone = filter === 'done';
    candidates = new Set();
    for (const row of rows) {
      const done = row.dataset.wf === 'done';
      if (done !== wantDone) continue;
      candidates.add(row);
      for (const id of (row.dataset.chain ?? '').split(',')) {
        if (!id) continue;
        const parent = byId.get(id);
        if (parent) candidates.add(parent);
      }
    }
  }

  const visible = rows.filter((row) => {
    if (!candidates.has(row)) return false;
    const chain = row.dataset.chain ? row.dataset.chain.split(',') : [];
    return !chain.some((id) => collapsed.has(id));
  });

  const size = Number(state.reqPageSize) || 100;
  const pages = Math.max(1, Math.ceil(visible.length / size));
  let page = Number(state.reqTreePage) || 1;
  page = Math.min(Math.max(1, page), pages);
  state.reqTreePage = page;
  const pageRows = new Set(visible.slice((page - 1) * size, page * size));

  for (const row of rows) {
    row.style.display = pageRows.has(row) ? '' : 'none';
  }
  // 折叠按钮的方向箭头跟着变
  for (const btn of box.querySelectorAll('.fold-btn')) {
    const isCollapsed = collapsed.has(btn.dataset.id);
    btn.textContent = isCollapsed ? '▸' : '▾';
    btn.title = isCollapsed ? '展开' : '折叠';
  }
  // 标题旁的「N 项已折叠」提示也同步
  for (const row of box.querySelectorAll('.tree-row')) {
    const btn = row.querySelector('.fold-btn');
    if (!btn) continue;
    const hint = row.querySelector('.fold-hint');
    if (!hint) continue;
    const collapsedNow = collapsed.has(btn.dataset.id);
    const count = row.dataset.count ?? '';
    hint.textContent = collapsedNow && Number(count) > 0 ? `（${count} 项已折叠）` : '';
  }
  // 分页/筛选控件同步
  const info = document.getElementById('req-page-info');
  if (info) info.textContent = `共 ${visible.length} 条，第 ${page} / ${pages} 页`;
  const prev = document.getElementById('req-prev');
  const next = document.getElementById('req-next');
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= pages;
  for (const b of document.querySelectorAll('.req-size-btn')) {
    b.classList.toggle('active', Number(b.dataset.size) === size);
  }
  for (const b of document.querySelectorAll('.req-filter-btn')) {
    b.classList.toggle('active', b.dataset.filter === filter);
  }
}

async function refreshRequirementTree() {
  await route();
}

/* ---------------- 概览 ---------------- */

async function renderOverview() {
  const d = await api(`/api/dashboard?projectId=${encodeURIComponent(state.projectId)}`);
  const gate = await api('/api/stage-gate', { method: 'POST', body: { projectId: state.projectId, gate: 'D1' } }).catch(() => null);

  const kpis = (d.kpi ?? []).map((k) => `<div class="stat"><div class="stat-label">${esc(k.l)}</div><div class="stat-value">${esc(k.v)}<span class="stat-unit">${esc(k.u)}</span></div></div>`).join('');
  const stages = (d.stages ?? []).map((s) => `<tr><td>${dot(s.st)}${esc(s.n)}</td><td class="muted">${esc(s.tip)}</td></tr>`).join('');
  const issues = (d.issues ?? []).slice(0, 5).map((i) => `<tr><td class="mono">${esc(i.id)}</td><td>${esc(i.t)}</td><td class="${i.s === 'blocker' ? 's-red' : ''}">${esc(i.s)}</td><td>${esc(i.own)}</td></tr>`).join('');

  const gateBlock = gate
    ? `<div class="gate-row"><span class="badge ${gate.verdict === 'pass' ? 'ok' : gate.verdict === 'block' ? 'bad' : 'warn'}">${esc(gate.verdict)}</span><span class="muted">${esc(gate.summary)}</span></div>
       <table class="table compact"><tbody>${(gate.checks ?? []).map((c) => `<tr><td>${dot(c.status === 'pass' ? 'green' : c.status === 'fail' ? 'red' : 'amber')}${esc(c.name)}</td><td class="muted">${esc(c.detail)}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">暂无结论</div>';

  const riskBlock = d.riskSummary
    ? `<div class="risk-chips"><span class="chip red">红 ${d.riskSummary.byLevel.red}</span><span class="chip amber">黄 ${d.riskSummary.byLevel.amber}</span><span class="chip green">绿 ${d.riskSummary.byLevel.green}</span><span class="chip grey">逾期 ${d.riskSummary.overdue}</span></div>`
    : '<div class="empty">尚未登记风险</div>';

  return `
    <section class="stats">${kpis}</section>
    <div class="grid-2">
      <div class="card"><h3>阶段门（D1 概念→计划）</h3>${gateBlock}</div>
      <div class="card"><h3>段位健康度</h3><table class="table compact"><tbody>${stages || '<tr><td class="muted">暂无数据</td></tr>'}</tbody></table>
        <h3 class="mt">风险概览</h3>${riskBlock}</div>
    </div>
    <div class="card"><h3>待处理问题</h3>
      ${issues ? `<table class="table"><thead><tr><th>ID</th><th>问题</th><th>严重度</th><th>负责人</th></tr></thead><tbody>${issues}</tbody></table>` : '<div class="empty">没有未收敛问题</div>'}
    </div>`;
}

/* ---------------- 需求 ---------------- */

/* ---------------- 操作空间 ---------------- */

/* ---------------- AR 代码实现关联 ---------------- */

/** 手工录入文档：模型不可用时的兜底，同样满足提交门槛 */
/* ---------------- 批量作业 ---------------- */

let batchPoll = null;

/** 弹窗：勾选的需求 + 选技能/智能体 → 提交批量作业 */
async function openBatchJob(ids) {
  const list = (state.myRequirements ?? []).filter((r) => ids.includes(r.id));
  if (!list.length) { toast('先勾选要作业的需求', true); return; }
  const [{ agents = [] }, { skills = [] }] = await Promise.all([
    api('/api/agents').catch(() => ({ agents: [] })),
    api('/api/skills').catch(() => ({ skills: [] })),
  ]);
  const agentOptions = agents.filter((a) => a.enabled)
    .map((a) => `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.executorId)}${a.model ? ` · ${esc(a.model)}` : ''}</option>`).join('');
  const skillOptions = skills.map((s) => `<option value="${esc(s.name)}">${esc(s.name)}</option>`).join('');
  const rows = list.map((r, i) => `<tr><td class="num">${i + 1}</td>
    <td><span class="lv lv-${esc(r.level)}">${esc(r.level)}</span></td>
    <td class="mono small">${esc(r.code ?? r.id)}</td>
    <td>${esc(r.title)}</td></tr>`).join('');

  openModal(`批量作业 · 已选 ${list.length} 条`, `
    <label class="field"><span>智能体</span>
      <select id="bj-agent">${agentOptions || '<option value="">（先去智能体页建一个）</option>'}</select></label>
    <label class="field"><span>本轮技能（多选，应用到每一条）</span>
      <select id="bj-skills" multiple size="6">${skillOptions}</select></label>
    <p class="hint">将按下面顺序逐条执行：<b>讨论一轮 → 生成文档 → 抽取下一层清单（AR 不抽清单）</b>。
      RR 会生成客户需求分析文档并抽取 IR 清单（每条带详细说明）；产出都是草稿，你回来确认后再提交审核。单条失败会跳过继续。</p>
    <table class="table compact"><thead><tr><th>#</th><th>层级</th><th>编号</th><th>标题</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="hint" id="bj-est">每条预计 1–3 分钟，合计约 ${Math.max(1, list.length)}–${list.length * 3} 分钟</p>
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>取消</button>
      <button type="button" class="btn-primary" id="bj-start">开始执行</button>
    </div>`, async () => {}, { wide: true });

  document.getElementById('bj-start')?.addEventListener('click', async () => {
    const picked = [...(document.getElementById('bj-skills')?.selectedOptions ?? [])].map((o) => o.value);
    try {
      const r = await api('/api/batch/jobs', {
        method: 'POST',
        body: {
          projectId: state.projectId, requirementIds: ids,
          agentId: document.getElementById('bj-agent')?.value || undefined,
          skills: picked,
        },
      });
      document.getElementById('modal').close();
      if (r.skipped?.length) toast(`${r.skipped.length} 条无权限已跳过`, true);
      toast(`已开始批量作业（${r.total} 条）`);
      await openBatchProgress(r.jobId);
    } catch (e) { toast(e.message, true); }
  });
}

/** 进度面板：轮询服务端，逐条显示状态 */
async function openBatchProgress(jobId) {
  if (batchPoll) { clearTimeout(batchPoll); batchPoll = null; }
  openModal('批量作业进度', `
    <div class="bv-head">
      <b id="bv-title">准备中…</b>
      <span class="muted small" id="bv-elapsed"></span>
    </div>
    <div class="bv-bar"><div class="bv-fill" id="bv-fill" style="width:0%"></div></div>
    <div class="bv-list" id="bv-list"></div>
    <div class="modal-actions">
      <button type="button" class="btn-sm" id="bv-cancel">取消剩余</button>
      <button type="button" class="btn-sm" data-close>关闭（后台继续）</button>
    </div>`, async () => {}, { wide: true });

  const STATE = { pending: '待执行', running: '执行中', done: '成功', failed: '失败', skipped: '已跳过' };
  const render = (st) => {
    const title = document.getElementById('bv-title');
    if (title) {
      title.textContent = st.status === 'running'
        ? `进行中 ${st.summary.finished}/${st.summary.total}`
        : `已完成 ${st.summary.done} 成功 · ${st.summary.failed} 失败${st.summary.skipped ? ` · ${st.summary.skipped} 跳过` : ''}`;
    }
    const el = document.getElementById('bv-elapsed');
    if (el) el.textContent = `${Math.round((st.elapsedMs ?? 0) / 1000)}s`;
    const fill = document.getElementById('bv-fill');
    if (fill) fill.style.width = `${st.summary.percent}%`;
    const list = document.getElementById('bv-list');
    if (list) {
      list.innerHTML = (st.items ?? []).map((it) => `
        <div class="bv-item ${esc(it.status)}">
          <span class="bv-icon">${
            it.status === 'done' ? '✓' : it.status === 'failed' ? '✗' : it.status === 'running' ? '▶' : '·'}</span>
          <span class="mono small">${esc(it.code)}</span>
          <span class="bv-label">${esc(STATE[it.status] ?? it.status)}${it.status === 'running' && it.stage ? ` · ${esc(BATCH_STAGE_LABEL[it.stage] ?? it.stage)}` : ''}</span>
          <span class="muted small">${
            it.docVersion ? `文档 v${it.docVersion}` : ''}${
            it.outputCount ? ` · 清单 ${it.outputCount} 条` : ''}${
            it.durationMs ? ` · ${Math.round(it.durationMs / 1000)}s` : ''}</span>
          ${it.error ? `<span class="bv-err">${esc(it.error)}</span>` : ''}
        </div>`).join('');
    }
  };

  document.getElementById('bv-cancel')?.addEventListener('click', async () => {
    try { await api(`/api/batch/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: {} }); toast('已请求取消，当前这条跑完就停'); }
    catch (e) { toast(e.message, true); }
  });

  const tick = async () => {
    try {
      const st = await api(`/api/batch/jobs/${encodeURIComponent(jobId)}`);
      render(st);
      if (st.status !== 'running') {
        batchPoll = null;
        if (st.status === 'done') toast(`批量作业完成：${st.summary.done} 条成功`);
        else if (st.status === 'partial') toast(`完成 ${st.summary.done} 条，失败 ${st.summary.failed} 条`, true);
        else if (st.status === 'failed') toast(`批量作业失败：${st.summary.failed} 条`, true);
        await route();
        return;
      }
      batchPoll = setTimeout(tick, 2000);
    } catch (e) {
      batchPoll = null;
      toast(`进度读取失败：${e.message}`, true);
    }
  };
  await tick();
}

async function openManualDoc(reqId) {
  openModal(`手工录入文档 · ${reqId}`, `
    <p class="hint">如果自动生成不可用（模型报错/超时），可以在这里直接写或粘贴一份。
      它和自动生成的文档进同一条版本线，都算满足提交审核的门槛。</p>
    <label class="field"><span>标题</span><input id="md-title" placeholder="如 功能设计文档" /></label>
    <label class="field"><span>正文（Markdown）</span>
      <textarea id="md-content" rows="14" placeholder="## 背景&#10;…&#10;&#10;## 结论&#10;…"></textarea></label>
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>取消</button>
      <button type="button" class="btn-primary" id="md-save">保存为最新版</button>
    </div>`, async () => {}, { wide: true });

  document.getElementById('md-save')?.addEventListener('click', async () => {
    const title = String(document.getElementById('md-title')?.value ?? '').trim();
    const content = String(document.getElementById('md-content')?.value ?? '').trim();
    if (!content) { toast('正文不能为空', true); return; }
    try {
      const r = await api(`/api/requirements/${encodeURIComponent(reqId)}/docs`, {
        method: 'POST', body: { title, content },
      });
      toast(`已保存 v${r.doc.version}`);
      document.getElementById('modal').close();
      await openRequirementDetail(reqId);
    } catch (e) { toast(e.message, true); }
  });
}

async function openArImplementation(reqId) {
  const st = await api(`/api/requirements/${encodeURIComponent(reqId)}/implementation`);
  const tone = { implemented: 'ok', needs_review: 'warn', drifted: 'bad', unimplemented: 'grey' }[st.status] ?? 'grey';
  const rows = (st.links ?? []).length
    ? st.links.map((l) => `<tr>
        <td class="mono small">${esc(l.relPath)}</td>
        <td><span class="chip grey">${esc(l.source)}</span></td>
        <td class="muted small">${l.taskId ? esc(l.taskId.slice(0, 14)) : '—'}</td>
        <td><button class="btn-sm" data-act="ar-unlink" data-id="${esc(reqId)}" data-path="${esc(l.relPath)}">解绑</button></td>
      </tr>`).join('')
    : '<tr><td colspan="4" class="empty">还没有关联任何代码文件</td></tr>';

  openModal(`代码实现 · ${reqId}`, `
    <div class="gate-row">
      <span class="badge ${tone}">${esc(st.statusLabel ?? st.status)}</span>
      <span class="muted">${esc(st.reason ?? '')}</span>
    </div>
    <p class="hint">${esc(st.requirement?.title ?? '')}</p>
    <table class="table compact">
      <thead><tr><th>文件</th><th>来源</th><th>来自任务</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <label class="field"><span>手工关联（每行一个相对路径，相对操作空间）</span>
      <textarea id="ar-paths" rows="2" placeholder="dev/src/class-scope.js"></textarea></label>
    <div class="row-actions">
      <button type="button" class="btn-sm" id="ar-link">关联这些文件</button>
      <button type="button" class="btn-sm" id="ar-analyze">🤖 让智能体分析代码</button>
      ${st.links?.length ? '<button type="button" class="btn-sm" id="ar-confirm">确认实现一致</button>' : ''}
    </div>
    <div id="ar-analyze-box"></div>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`, async () => {}, { wide: true });

  document.getElementById('ar-link')?.addEventListener('click', async () => {
    const relPaths = (document.getElementById('ar-paths')?.value ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (!relPaths.length) { toast('填至少一个路径', true); return; }
    try {
      const r = await api(`/api/requirements/${encodeURIComponent(reqId)}/code-links`, { method: 'POST', body: { relPaths } });
      toast(`已关联，当前状态：${r.statusLabel ?? r.status}`);
      document.getElementById('modal').close();
      await openArImplementation(reqId);
    } catch (e) { toast(e.message, true); }
  });

  document.getElementById('ar-confirm')?.addEventListener('click', async () => {
    try {
      const r = await api(`/api/requirements/${encodeURIComponent(reqId)}/implementation/confirm`, { method: 'POST', body: {} });
      toast(`已确认，状态：${r.state?.statusLabel ?? 'implemented'}`);
      document.getElementById('modal').close();
      await openArImplementation(reqId);
    } catch (e) { toast(e.message, true); }
  });

  document.getElementById('ar-analyze')?.addEventListener('click', async () => {
    const box = document.getElementById('ar-analyze-box');
    box.innerHTML = '<div class="loading">正在让智能体读代码分析（约 30–90 秒）…</div>';
    try {
      const r = await api(`/api/requirements/${encodeURIComponent(reqId)}/analyze-code`, { method: 'POST', body: {} });
      if (!r.ok) {
        box.innerHTML = `<div class="empty">分析失败：${esc(r.error ?? '未知')}</div>`;
        return;
      }
      const tone2 = { matched: 'ok', partial: 'warn', mismatched: 'bad' }[r.verdict] ?? 'grey';
      box.innerHTML = `
        <div class="gate-row"><span class="badge ${tone2}">${esc(r.verdict)}</span><span class="muted">${esc(r.reason ?? '')}</span></div>
        ${(r.suggestFiles ?? []).length
          ? `<p class="hint">建议关联：${r.suggestFiles.map((f) => `<span class="mono">${esc(f)}</span>`).join('、')}
             <button type="button" class="btn-sm" id="ar-adopt">采纳这些文件</button></p>`
          : '<p class="hint">智能体没有给出建议文件</p>'}`;
      document.getElementById('ar-adopt')?.addEventListener('click', async () => {
        try {
          await api(`/api/requirements/${encodeURIComponent(reqId)}/code-links`, {
            method: 'POST', body: { relPaths: r.suggestFiles, source: 'ai-suggested' },
          });
          toast('已采纳建议并关联');
          document.getElementById('modal').close();
          await openArImplementation(reqId);
        } catch (e) { toast(e.message, true); }
      });
    } catch (e) {
      box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  });
}

/** 交付件归档：冻结版本快照 / 查看 / 与历史版本对比 */
async function openReleaseArchive(releaseId) {
  const data = await api(`/api/releases/${encodeURIComponent(releaseId)}/archive`);
  const rel = data.release ?? {};
  const version = rel.version ?? '';

  const rows = (data.groups ?? []).map((g) => `
    <tr><td><b>${esc(g.category)}</b></td><td class="num">${g.files.length}</td><td class="num">${fmtBytes(g.bytes)}</td></tr>`).join('');

  const canArchive = state.user && ['admin', 'pm', 'dev'].includes(state.user.role);
  openModal(`交付件 · ${version}`, `
    ${data.archived
      ? `<div class="gate-row">
           <span class="badge ok">已归档</span>
           <span class="muted">${data.snapshot.totalFiles} 个文件 · ${fmtBytes(data.snapshot.totalBytes)}${data.snapshot.commitHash ? ` · commit ${esc(data.snapshot.commitHash.slice(0, 8))}` : ''}</span>
         </div>
         <p class="mono small">${esc(data.snapshot.workspacePath)}</p>
         <table class="table compact"><thead><tr><th>分类</th><th>文件数</th><th>大小</th></tr></thead><tbody>${rows}</tbody></table>
         <label class="field"><span>与历史版本对比</span><input id="arch-base" placeholder="基准版本号，如 v1.0.0" /></label>
         <div id="arch-diff"></div>`
      : `<div class="empty">该版本还没有归档交付件。<br/>归档会冻结当前操作空间的文件清单（路径 + 大小 + 哈希），之后目录怎么变都不影响这个版本。</div>`}
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>关闭</button>
      ${canArchive ? `<button type="button" class="${data.archived ? 'btn-sm' : 'btn-primary'}" id="arch-do">${data.archived ? '重新归档' : '归档当前交付件'}</button>` : ''}
      ${data.archived ? '<button type="button" class="btn-sm" id="arch-cmp">对比</button>' : ''}
    </div>`, async () => {}, { wide: true });

  document.getElementById('arch-do')?.addEventListener('click', async () => {
    try {
      const r = await api(`/api/releases/${encodeURIComponent(releaseId)}/archive`, { method: 'POST', body: {} });
      toast(`已归档 ${r.snapshot.totalFiles} 个文件${r.replaced ? '（覆盖同版本旧快照）' : ''}`);
      document.getElementById('modal').close();
      await openReleaseArchive(releaseId);
    } catch (e) {
      toast(e.message, true);
    }
  });

  document.getElementById('arch-cmp')?.addEventListener('click', async () => {
    const base = document.getElementById('arch-base')?.value?.trim();
    const box = document.getElementById('arch-diff');
    if (!base) { toast('填一个基准版本号', true); return; }
    try {
      const d = await api(`/api/releases/${encodeURIComponent(releaseId)}/archive/diff?base=${encodeURIComponent(base)}`);
      const list = (items, sign, cls) => items.map((f) => `<div class="${cls} mono small">${sign} ${esc(f.relPath)}</div>`).join('');
      box.innerHTML = `
        <div class="gate-row"><span class="badge ok">+${d.counts.added}</span><span class="badge blue">~${d.counts.modified}</span><span class="badge bad">-${d.counts.removed}</span><span class="muted">相对 ${esc(base)}</span></div>
        ${d.pathChanged ? '<p class="hint">注意：两个版本的归档路径不同，差异可能是换了目录造成的</p>' : ''}
        <div style="max-height:30vh;overflow:auto">
          ${list(d.added, '+', 'diff-add')}${list(d.modified, '~', 'diff-mod')}${list(d.removed, '-', 'diff-del')}
        </div>
        ${!d.counts.added && !d.counts.modified && !d.counts.removed ? '<div class="empty small">与基准版本无变化</div>' : ''}`;
    } catch (e) {
      box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  });
}

async function renderWorkspace() {
  const pid = state.projectId;
  if (!pid) return '<div class="card"><div class="empty">先选择一个项目</div></div>';
  const canWrite = state.user && ['admin', 'pm'].includes(state.user.role);

  let scan = null;
  let error = null;
  try {
    scan = await api(`/api/projects/${encodeURIComponent(pid)}/workspace`);
  } catch (e) {
    error = e.message;
  }

  if (error) {
    return `
      <div class="card">
        <div class="card-head"><h3>操作空间</h3></div>
        <div class="empty">
          ${esc(error)}
          ${canWrite ? '<div style="margin-top:10px"><button class="btn-primary" data-act="ws-bind">绑定本地目录</button></div>' : ''}
        </div>
      </div>`;
  }

  const groups = (scan.groups ?? []).map((g) => {
    const rows = g.files.length
      ? g.files.slice(0, 100).map((f) => `<tr>
          <td class="mono small">${esc(f.relPath)}</td>
          <td class="num">${fmtBytes(f.size)}</td>
          <td class="muted small">${fmtTime(f.mtime)}</td>
        </tr>`).join('')
      : `<tr><td colspan="3" class="empty">${g.exists ? '这个分类下还没有文件' : `没有 <span class="mono">${esc(g.dir)}/</span> 目录`}</td></tr>`;
    return `
      <div class="card">
        <div class="card-head">
          <h3>${esc(g.label)} <span class="mono muted small">${esc(g.dir)}/</span></h3>
          <span class="muted small">${g.files.length} 个文件 · ${fmtBytes(g.bytes)}</span>
        </div>
        <table class="table compact">
          <thead><tr><th>相对路径</th><th>大小</th><th>修改时间</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${g.files.length > 100 ? `<p class="hint">只显示前 100 个，共 ${g.files.length} 个</p>` : ''}
      </div>`;
  }).join('');

  return `
    <div class="card">
      <div class="card-head">
        <h3>操作空间 <span class="chip ${scan.kind === 'git' ? 'green' : 'grey'}">${scan.kind === 'git' ? 'git 仓库' : '普通目录'}</span></h3>
        <span class="row-actions">
          <button class="btn-sm" data-act="ws-rescan">重新扫描</button>
          ${canWrite ? '<button class="btn-sm" data-act="ws-bind">更换目录</button>' : ''}
        </span>
      </div>
      <p class="mono small">${esc(scan.root)}</p>
      <div class="gate-row">
        <span class="badge ok">${scan.totalFiles} 个文件</span>
        <span class="badge grey">${fmtBytes(scan.totalBytes)}</span>
        <span class="muted small">扫描于 ${fmtTime(scan.scannedAt)}</span>
      </div>
      ${scan.truncated ? `<p class="hint danger">已截断：${esc(scan.truncatedReason)}（只统计了部分文件）</p>` : ''}
      ${scan.missingDirs?.length ? `<p class="hint">缺少分类目录：${scan.missingDirs.map((d) => `<span class="mono">${esc(d)}/</span>`).join('、')} —— 在这些目录下放文件即可被自动归集</p>` : ''}
      ${scan.skipped?.length ? `<p class="hint">跳过 ${scan.skipped.length} 个文件（${esc(scan.skipped[0].reason)}）</p>` : ''}
    </div>
    ${groups || '<div class="card"><div class="empty">没有扫描到任何分类目录</div></div>'}`;
}

/* ---------------- 整页：新建项目 ---------------- */

const DEFAULT_CATS_TEXT = [
  'design|设计交付件|design',
  'dev|开发交付件|dev',
  'test|测试交付件|test',
].join('\n');

function parseCatsText(text) {
  return String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const [key, label, dir] = line.split('|').map((x) => x.trim());
    return { key, label, dir };
  });
}

async function renderProjectNew() {
  const canWrite = state.user && ['admin', 'pm'].includes(state.user.role);
  if (!canWrite) return '<div class="card"><div class="empty">只有 pm / admin 能新建项目</div></div>';

  return `
    <div class="card">
      <div class="card-head">
        <h3>新建项目</h3>
        <span class="row-actions"><button class="btn-sm" data-act="goto" data-view="overview">取消</button></span>
      </div>
      <p class="hint">项目是需求的归属单位；<b>操作空间</b>是这个项目代码与交付件所在的本机目录，
        绑定后派活与平台验证都会默认在它里面执行。</p>
      <div class="form-grid">
        <label class="field"><span>项目编号 <b class="req">*</b></span>
          <input id="np-id" placeholder="如 PRJ-LIB-2027 或 图书系统-01（不限格式，不重复即可）" /></label>
        <label class="field"><span>项目名称 <b class="req">*</b></span>
          <input id="np-name" placeholder="如 图书借阅系统" /></label>
        <label class="field"><span>客户 / 需求方</span><input id="np-customer" placeholder="可选" /></label>
        <label class="field"><span>产品线</span><input id="np-product" placeholder="可选" /></label>
        <label class="field"><span>项目经理（用户名）</span>
          <input id="np-manager" placeholder="如 pm 或 001 —— 他登录后能看到这个项目" /></label>
      </div>
      <label class="field"><span>项目信息说明</span>
        <textarea id="np-desc" rows="3" placeholder="目标 / 范围 / 边界，方便成员上手"></textarea></label>
    </div>

    <div class="card">
      <div class="card-head"><h3>操作空间（可选，建完也能补）</h3></div>
      <label class="field"><span>本地目录（绝对路径）</span>
        <input id="np-ws" placeholder="D:\\work\\my-project —— git 仓或普通目录都行" /></label>
      <label class="field"><span>交付件分类（每行：key|中文名|目录名）</span>
        <textarea id="np-cats" rows="4">${DEFAULT_CATS_TEXT}</textarea></label>
      <p class="hint">平台只读这个目录：按分类目录扫描交付件，不会改动你的任何文件。</p>
    </div>

    <div class="card">
      <div class="row-actions">
        <button class="btn-primary" id="np-submit">创建项目</button>
        <button class="btn-sm" data-act="goto" data-view="overview">取消</button>
      </div>
    </div>`;
}

/* ---------------- 整页：项目设置 ---------------- */

async function renderProjectSettings() {
  const pid = state.projectId;
  if (!pid) return '<div class="card"><div class="empty">先选择一个项目</div></div>';
  const canWrite = state.user && ['admin', 'pm'].includes(state.user.role);
  const { projects = [] } = await api('/api/projects');
  const p = projects.find((x) => x.id === pid);
  if (!p) return '<div class="card"><div class="empty">项目不存在或你无权访问</div></div>';

  // 操作空间扫描（没绑定时不报错，展示引导）
  let scan = null;
  let scanError = null;
  try {
    scan = await api(`/api/projects/${encodeURIComponent(pid)}/workspace`);
  } catch (e) {
    scanError = e.message;
  }

  // 成员
  let members = [];
  let roles = [];
  try {
    const m = await api(`/api/projects/${encodeURIComponent(pid)}/members`);
    members = m.members ?? [];
    roles = m.roles ?? [];
  } catch { /* 非成员看不到成员列表 */ }

  const memberRows = members.length
    ? members.map((m) => `<tr>
        <td class="mono">${esc(m.userName)}</td>
        <td><span class="chip grey">${esc(m.roleLabel ?? m.role)}</span></td>
        <td class="row-actions">${canWrite
          ? `<button class="btn-sm" data-act="member-remove" data-user="${esc(m.userName)}" data-role="${esc(m.role)}">移除</button>`
          : ''}</td>
      </tr>`).join('')
    : '<tr><td colspan="3" class="empty">还没有成员</td></tr>';

  const wsBlock = scan
    ? `<div class="gate-row">
         <span class="badge ${scan.kind === 'git' ? 'green' : 'grey'}">${scan.kind === 'git' ? 'git 仓库' : '普通目录'}</span>
         <span class="badge ok">${scan.totalFiles} 个文件</span>
         <span class="badge grey">${fmtBytes(scan.totalBytes)}</span>
         <span class="muted small">扫描于 ${fmtTime(scan.scannedAt)}</span>
       </div>
       ${scan.truncated ? `<p class="hint danger">已截断：${esc(scan.truncatedReason)}</p>` : ''}
       ${scan.missingDirs?.length ? `<p class="hint">缺少分类目录：${scan.missingDirs.map((d) => `<span class="mono">${esc(d)}/</span>`).join('、')}</p>` : ''}
       ${(scan.groups ?? []).map((g) => `
         <details class="ws-group">
           <summary><b>${esc(g.label)}</b> <span class="mono muted small">${esc(g.dir)}/</span>
             <span class="muted small">${g.files.length} 个 · ${fmtBytes(g.bytes)}</span></summary>
           ${g.files.length
             ? `<table class="table compact"><tbody>${g.files.slice(0, 60).map((f) => `<tr>
                  <td class="mono small">${esc(f.relPath)}</td><td class="num">${fmtBytes(f.size)}</td>
                  <td class="muted small">${fmtTime(f.mtime)}</td></tr>`).join('')}</tbody></table>`
             : `<p class="hint">${g.exists ? '这个分类下还没有文件' : `没有 ${esc(g.dir)}/ 目录`}</p>`}
         </details>`).join('')}`
    : `<div class="empty">${esc(scanError ?? '还没有绑定操作空间')}</div>`;

  return `
    <div class="card">
      <div class="card-head">
        <h3>项目设置 · ${esc(p.name)} <span class="mono muted small">${esc(p.id)}</span></h3>
        <span class="row-actions">
          <button class="btn-sm" data-act="ws-rescan">重新扫描</button>
          <button class="btn-sm" data-act="goto" data-view="overview">返回概览</button>
        </span>
      </div>
      ${canWrite ? '' : '<p class="hint">你不是该项目的项目经理，只能查看。</p>'}
      <div class="form-grid">
        <label class="field"><span>项目名称</span><input id="ps-name" value="${esc(p.name)}" ${canWrite ? '' : 'disabled'} /></label>
        <label class="field"><span>客户 / 需求方</span><input id="ps-customer" value="${esc(p.customer ?? '')}" ${canWrite ? '' : 'disabled'} /></label>
        <label class="field"><span>产品线</span><input id="ps-product" value="${esc(p.productLine ?? '')}" ${canWrite ? '' : 'disabled'} /></label>
        <label class="field"><span>项目经理（用户名）</span><input id="ps-manager" value="${esc(p.manager ?? '')}" ${canWrite ? '' : 'disabled'} /></label>
      </div>
      <label class="field"><span>项目信息说明</span>
        <textarea id="ps-desc" rows="3" ${canWrite ? '' : 'disabled'}>${esc(p.description ?? '')}</textarea></label>
      <label class="field"><span>单轮讨论 / 作业超时（分钟；<b>0 或留空 = 不限制</b>）</span>
        <input id="ps-timeout" type="number" min="1" max="1440" step="1" placeholder="30"
          value="${p.taskTimeoutMs ? Math.round(p.taskTimeoutMs / 60000) : ''}" ${canWrite ? '' : 'disabled'} /></label>
      ${canWrite ? '<div class="row-actions"><button class="btn-primary" id="ps-save">保存基本信息</button></div>' : ''}
    </div>

    <div class="card">
      <div class="card-head"><h3>操作空间</h3></div>
      <label class="field"><span>本地目录（绝对路径）</span>
        <input id="ps-ws" value="${esc(p.workspacePath ?? '')}" placeholder="D:\\work\\my-project" ${canWrite ? '' : 'disabled'} /></label>
      <label class="field"><span>交付件分类（每行：key|中文名|目录名）</span>
        <textarea id="ps-cats" rows="4" ${canWrite ? '' : 'disabled'}>${esc((p.workspaceCategories ?? [
          { key: 'design', label: '设计交付件', dir: 'design' },
          { key: 'dev', label: '开发交付件', dir: 'dev' },
          { key: 'test', label: '测试交付件', dir: 'test' },
        ]).map((c) => `${c.key}|${c.label}|${c.dir}`).join('\n'))}</textarea></label>
      ${canWrite ? '<div class="row-actions"><button class="btn-primary" id="ps-ws-save">保存并重新扫描</button></div>' : ''}
      <div style="margin-top:10px">${wsBlock}</div>
    </div>

    <div class="card">
      <div class="card-head"><h3>项目成员 <span class="muted">（${members.length} 人）</span></h3></div>
      <table class="table compact">
        <thead><tr><th>用户名</th><th>项目角色</th><th>操作</th></tr></thead>
        <tbody>${memberRows}</tbody>
      </table>
      ${canWrite ? `
        <div class="row-actions" style="margin-top:10px">
          <input id="ps-member-name" placeholder="用户名，如 007" style="max-width:200px" />
          <select id="ps-member-role">${roles.map((r) => `<option value="${esc(r.key)}">${esc(r.label)}</option>`).join('')}</select>
          <button class="btn-sm" id="ps-member-add">添加成员</button>
        </div>` : ''}
      <p class="hint">项目角色决定职责：<b>pm / req_manager</b> 能看本项目全部需求与作业；其他角色只看自己的，但能读全局知识库与技能库。</p>
    </div>

    ${canWrite ? `
    <div class="card">
      <div class="card-head"><h3 class="danger-h">危险操作：删除整个项目</h3></div>
      <p class="hint danger">删除会<b>永久清除</b>该项目下的全部需求、作业历史与运行日志、发布单、风险、问题、成员关系、项目级知识技能。<b>不可恢复。</b></p>
      <button class="btn-sm danger" id="ps-delete-preview">查看将删除什么…</button>
      <div id="ps-delete-box"></div>
    </div>` : ''}`;
}

async function openWorkspaceBind() {
  const pid = state.projectId;
  const { projects = [] } = await api('/api/projects');
  const p = projects.find((x) => x.id === pid) ?? {};
  openModal('绑定操作空间', `
    <p class="hint">指向本地的项目目录（git 仓或普通目录都行）。平台约定三个子目录：
      <span class="mono">design/</span>（设计交付件）、<span class="mono">dev/</span>（开发交付件）、
      <span class="mono">test/</span>（测试交付件）。<b>平台只读，不会改动你的文件。</b></p>
    <label class="field"><span>本地目录（绝对路径）</span>
      <input id="ws-path" value="${esc(p.workspacePath ?? '')}" placeholder="D:\\work\\my-project" /></label>
    <label class="field"><span>分类目录（每行一个：key|中文名|目录名）</span>
      <textarea id="ws-cats" rows="4">${esc((p.workspaceCategories ?? [
        { key: 'design', label: '设计交付件', dir: 'design' },
        { key: 'dev', label: '开发交付件', dir: 'dev' },
        { key: 'test', label: '测试交付件', dir: 'test' },
      ]).map((c) => `${c.key}|${c.label}|${c.dir}`).join('\n'))}</textarea></label>
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>取消</button>
      <button type="button" class="btn-primary" id="ws-save">保存并扫描</button>
    </div>`, async () => {}, { wide: true });

  document.getElementById('ws-save')?.addEventListener('click', async () => {
    const pathValue = document.getElementById('ws-path')?.value?.trim();
    const catsRaw = document.getElementById('ws-cats')?.value ?? '';
    const categories = catsRaw.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const [key, label, dir] = line.split('|').map((x) => x.trim());
      return { key, label, dir };
    });
    try {
      await api(`/api/projects/${encodeURIComponent(pid)}/workspace`, {
        method: 'POST',
        body: { workspacePath: pathValue, categories: categories.length ? categories : null },
      });
      toast('已绑定，正在扫描…');
      document.getElementById('modal').close();
      await loadProjects();
      route();
    } catch (e) {
      toast(e.message, true);
    }
  });
}

/* ---------------- 我的工作台 ---------------- */

async function renderMyWork() {
  const [d, reviews] = await Promise.all([
    api(`/api/my/work?projectId=${encodeURIComponent(state.projectId)}`),
    api(`/api/reviews/pending?projectId=${encodeURIComponent(state.projectId)}`).catch(() => ({ tasks: [] })),
  ]);
  const tasks = d.tasks ?? [];
  const reqs = d.requirements ?? [];
  state.myRequirements = reqs;
  state.myTaskFilter ??= 'open';
  state.myReqFilter ??= 'open';
  // 大项目里"我的需求"可能很多；默认一次展示足够多，避免同层 SR 被分页藏到下一页
  state.myReqPageSize ??= 1000;
  state.myReqPage = 1;
  const toReview = reviews.tasks ?? [];
  const TASK_DONE_STATES = new Set(['done', 'cancelled']);
  const taskDoneCount = tasks.filter((t) => TASK_DONE_STATES.has(t.state)).length;
  const taskOpenCount = tasks.length - taskDoneCount;
  const ownReqs = reqs.filter((r) => !r.isContext);
  const myReqDoneCount = ownReqs.filter((r) => r.workflowStatus === 'done').length;
  const myReqOpenCount = ownReqs.length - myReqDoneCount;

  const taskRows = tasks.length
    ? tasks.map((t) => `
      <tr class="my-task-row" data-state="${esc(t.state)}">
        <td><b>${esc(t.title)}</b><div class="muted small">${(t.assignees ?? []).map((a) => `${esc(a.userName)}（${esc(a.roleLabel ?? a.role ?? '成员')}）`).join('、') || '未派发'}</div></td>
        <td class="mono">${esc(t.requirementId ?? '—')}</td>
        <td><span class="chip ${t.state === 'review' ? 'blue' : t.state === 'running' ? 'amber' : 'grey'}">${esc(TASK_STATE_LABEL[t.state] ?? t.state)}</span></td>
        <td class="mono muted">${esc(t.executorId ?? '—')}</td>
        <td class="row-actions">
          <button class="btn-sm" data-act="task-conv" data-id="${esc(t.id)}">讨论作业</button>
        </td>
      </tr>`).join('')
    : '<tr><td colspan="5" class="empty">还没有派给你的任务</td></tr>';

  // 工作台按树形组织：祖先作为上下文行（灰、不可勾选），自己的需求可勾选
  const myById = new Map(reqs.map((r) => [r.id, r]));
  const myChildren = new Map();
  const myRoots = [];
  for (const r of reqs) {
    if (r.parentId && myById.has(r.parentId)) {
      if (!myChildren.has(r.parentId)) myChildren.set(r.parentId, []);
      myChildren.get(r.parentId).push(r);
    } else {
      myRoots.push(r);
    }
  }
const MY_ORDER = { RR: 0, IR: 1, SR: 2, AR: 3, CR: 4, OR: 5 };
  const sortMy = (a, b) => (MY_ORDER[a.level] ?? 9) - (MY_ORDER[b.level] ?? 9)
    || String(a.code ?? a.id).localeCompare(String(b.code ?? b.id), undefined, { numeric: true });
  myRoots.sort(sortMy);
  for (const list of myChildren.values()) list.sort(sortMy);

  const myRow = (r, depth, chain = []) => {
    const kids = myChildren.get(r.id) ?? [];
    const own = !r.isContext;
    const row = `
      <tr class="my-req-row${own ? '' : ' context-row'}" data-id="${esc(r.id)}" data-chain="${esc(chain.join(','))}" data-own="${own ? '1' : '0'}" data-wf="${esc(r.workflowStatus ?? '')}">
        <td>${own
          ? `<input type="checkbox" class="my-req-cb" data-id="${esc(r.id)}" ${r.canWork ? '' : 'disabled title="无作业权限"'} />`
          : '<span class="muted small">·</span>'}</td>
        <td><span class="tree-branch" style="padding-left:${depth * 18}px">${depth ? '└' : ''}</span>
            <span class="lv lv-${esc(r.level)}">${esc(r.level)}</span></td>
        <td class="mono${own ? '' : ' muted'}">${esc(r.code ?? r.id)}</td>
        <td${own ? '' : ' class="muted"'}>${esc(r.title)}${own ? '' : ' <span class="muted small">（上下文）</span>'}</td>
        <td><span class="state">${esc(r.workflowLabel ?? PHASE_LABEL[r.phase] ?? '讨论')}</span></td>
        <td class="row-actions">
          <button class="btn-sm" data-act="req-detail" data-id="${esc(r.id)}">明细</button>
          ${own && r.canWork ? `<button class="btn-sm btn-primary" data-act="discuss" data-id="${esc(r.id)}">开始作业</button>` : ''}
        </td>
      </tr>`;
    return row + kids.map((k) => myRow(k, depth + 1, [...chain, r.id])).join('');
  };

  const reqRows = reqs.length
    ? myRoots.map((r) => myRow(r, 0, [])).join('')
    : '<tr><td colspan="6" class="empty">还没有指派给你的需求</td></tr>';

  const reviewRows = toReview.length
    ? toReview.map((t) => `
      <tr>
        <td><b>${esc(t.title)}</b><div class="muted small">提交人 ${esc(t.submittedBy ?? '—')} · 审核人 ${esc(t.reviewer ?? '未指定')}</div></td>
        <td class="mono">${esc(t.requirementId ?? '—')}</td>
        <td class="mono">${esc(t.outputs)} 条</td>
        <td class="row-actions">${t.canReview
          ? `<button class="btn-primary" data-act="task-review" data-id="${esc(t.id)}">审核</button>`
          : '<span class="muted small">无权限</span>'}</td>
      </tr>`).join('')
    : '<tr><td colspan="4" class="empty">没有待我审核的作业</td></tr>';

  return `
    <section class="stats">
      <div class="stat"><div class="stat-label">我的任务</div><div class="stat-value">${esc(d.stats?.tasks ?? 0)}</div></div>
      <div class="stat"><div class="stat-label">待评审</div><div class="stat-value">${esc(d.stats?.review ?? 0)}</div></div>
      <div class="stat"><div class="stat-label">我的需求</div><div class="stat-value">${esc(d.stats?.requirements ?? 0)}</div></div>
      <div class="stat"><div class="stat-label">待我审核</div><div class="stat-value">${esc(toReview.length)}</div></div>
    </section>
    <div class="card">
      <h3>待我审核 ${toReview.length ? `<span class="badge blue">${toReview.length}</span>` : ''}</h3>
      <table class="table">
        <thead><tr><th>作业 / 提交人</th><th>需求</th><th>产出</th><th>操作</th></tr></thead>
        <tbody>${reviewRows}</tbody>
      </table>
    </div>
    <div class="card">
      <h3>我的任务</h3>
      <div class="row-actions filter-tabs">
        <span class="muted small">筛选</span>
        <button type="button" class="btn-sm my-task-filter-btn" data-act="my-task-filter" data-filter="open">未完成（${taskOpenCount}）</button>
        <button type="button" class="btn-sm my-task-filter-btn" data-act="my-task-filter" data-filter="done">已完成（${taskDoneCount}）</button>
        <button type="button" class="btn-sm my-task-filter-btn" data-act="my-task-filter" data-filter="all">全部（${tasks.length}）</button>
      </div>
      <table class="table">
        <thead><tr><th>任务 / 负责人</th><th>需求</th><th>状态</th><th>执行器</th><th>操作</th></tr></thead>
        <tbody>${taskRows}</tbody>
      </table>
    </div>
    <div class="card">
      <h3>我的需求</h3>
      <div class="row-actions filter-tabs">
        <span class="muted small">筛选</span>
        <button type="button" class="btn-sm my-req-filter-btn" data-act="my-req-filter" data-filter="open">未完成（${myReqOpenCount}）</button>
        <button type="button" class="btn-sm my-req-filter-btn" data-act="my-req-filter" data-filter="done">已完成（${myReqDoneCount}）</button>
        <button type="button" class="btn-sm my-req-filter-btn" data-act="my-req-filter" data-filter="all">全部（${ownReqs.length}）</button>
      </div>
      <div class="row-actions" style="margin-bottom:8px">
        <label class="check-row" style="display:inline-flex;gap:6px;align-items:center">
          <input type="checkbox" id="my-req-all" />
          <span class="muted small">全选</span>
        </label>
        <span class="muted small" id="my-req-count">已选 0 条</span>
        <button class="btn-primary btn-sm" id="my-req-batch" disabled>批量作业</button>
        <span class="muted small">勾选后一次跑完：讨论 → 生成文档 → 抽下一层清单（RR 抽 IR，每条带详细说明）</span>
      </div>
      <table class="table">
        <thead><tr><th style="width:36px"></th><th>层级</th><th>编号</th><th>标题</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${reqRows}</tbody>
      </table>
      <div class="row-actions pager">
        <button type="button" class="btn-sm" id="my-req-prev" data-act="my-req-page" data-dir="prev">上一页</button>
        <span class="muted small" id="my-req-page-info"></span>
        <button type="button" class="btn-sm" id="my-req-next" data-act="my-req-page" data-dir="next">下一页</button>
        <span class="muted small">每页</span>
        <button type="button" class="btn-sm my-req-size-btn" data-act="my-req-page-size" data-size="50">50</button>
        <button type="button" class="btn-sm my-req-size-btn" data-act="my-req-page-size" data-size="100">100</button>
        <button type="button" class="btn-sm my-req-size-btn" data-act="my-req-page-size" data-size="200">200</button>
        <button type="button" class="btn-sm my-req-size-btn" data-act="my-req-page-size" data-size="500">500</button>
        <button type="button" class="btn-sm my-req-size-btn" data-act="my-req-page-size" data-size="1000">1000</button>
      </div>
    </div>`;
}

/** 我的工作台渲染后：勾选与批量作业按钮 */
async function afterRenderMyWork() {
  const boxes = () => [...document.querySelectorAll('.my-req-cb:not(:disabled)')];
  const countEl = document.getElementById('my-req-count');
  const btn = document.getElementById('my-req-batch');
  const all = document.getElementById('my-req-all');
  const sync = () => {
    const picked = boxes().filter((b) => b.checked);
    if (countEl) countEl.textContent = `已选 ${picked.length} 条`;
    if (btn) btn.disabled = picked.length === 0;
  };
  boxes().forEach((b) => b.addEventListener('change', sync));
  all?.addEventListener('change', () => {
    boxes().forEach((b) => { b.checked = all.checked; });
    sync();
  });
  btn?.addEventListener('click', async () => {
    const ids = boxes().filter((b) => b.checked).map((b) => b.dataset.id);
    if (!ids.length) { toast('先勾选要作业的需求', true); return; }
    await openBatchJob(ids);
  });
  sync();
  applyMyTaskView();
  applyMyReqView();
}

/** 工作台任务筛选：未完成 / 已完成 / 全部（只改 DOM） */
function applyMyTaskView() {
  const rows = [...document.querySelectorAll('.my-task-row')];
  const filter = state.myTaskFilter ?? 'open';
  for (const row of rows) {
    const done = row.dataset.state === 'done' || row.dataset.state === 'cancelled';
    row.style.display = (filter === 'all' || (filter === 'done') === done) ? '' : 'none';
  }
  for (const b of document.querySelectorAll('.my-task-filter-btn')) {
    b.classList.toggle('active', b.dataset.filter === filter);
  }
}

/** 工作台需求：完成筛选 + 分页（只改 DOM；祖先路径保留为上下文行） */
function applyMyReqView() {
  const rows = [...document.querySelectorAll('.my-req-row')];
  const byId = new Map(rows.map((r) => [r.dataset.id, r]));
  const filter = state.myReqFilter ?? 'open';
  let candidates;
  if (filter === 'all') {
    candidates = new Set(rows);
  } else {
    const wantDone = filter === 'done';
    candidates = new Set();
    for (const row of rows) {
      if (row.dataset.own !== '1') continue;
      const done = row.dataset.wf === 'done';
      if (done !== wantDone) continue;
      candidates.add(row);
      for (const id of (row.dataset.chain ?? '').split(',')) {
        if (!id) continue;
        const parent = byId.get(id);
        if (parent) candidates.add(parent);
      }
    }
  }
  const visible = rows.filter((r) => candidates.has(r));
  const size = Number(state.myReqPageSize) || 100;
  const pages = Math.max(1, Math.ceil(visible.length / size));
  let page = Number(state.myReqPage) || 1;
  page = Math.min(Math.max(1, page), pages);
  state.myReqPage = page;
  const pageRows = new Set(visible.slice((page - 1) * size, page * size));
  for (const row of rows) row.style.display = pageRows.has(row) ? '' : 'none';
  const info = document.getElementById('my-req-page-info');
  if (info) info.textContent = `共 ${visible.length} 条，第 ${page} / ${pages} 页`;
  const prev = document.getElementById('my-req-prev');
  const next = document.getElementById('my-req-next');
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= pages;
  for (const b of document.querySelectorAll('.my-req-size-btn')) {
    b.classList.toggle('active', Number(b.dataset.size) === size);
  }
  for (const b of document.querySelectorAll('.my-req-filter-btn')) {
    b.classList.toggle('active', b.dataset.filter === filter);
  }
}

/* ---------------- 需求树与追溯：映射矩阵按需渲染 ---------------- */

const REQ_MATRIX_PAIRS = [
  { key: 'RR→IR', row: 'RR', col: 'IR' },
  { key: 'IR→SR', row: 'IR', col: 'SR' },
  { key: 'SR→AR', row: 'SR', col: 'AR' },
];
const MATRIX_GRID_LIMIT = 5000;   // 单元格超过这个数就改成稀疏映射清单
const MATRIX_MORE_STEP = 100;
const PROBLEM_PAGE_SIZE = 10;

/**
 * 预计算三组矩阵的行/列/映射，供按钮计数与按需渲染。
 * 映射查找是 Map/Set，避免原来每格 links.some(...) 的 O(行×列×边数)。
 */
function indexRequirementMatrices(items, links) {
  const byLevel = { RR: [], IR: [], SR: [], AR: [], CR: [], OR: [] };
  for (const r of items) {
    if (byLevel[r.level]) byLevel[r.level].push(r);
  }
  for (const list of Object.values(byLevel)) {
    list.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
  const out = {};
  for (const pair of REQ_MATRIX_PAIRS) {
    const rows = byLevel[pair.row] ?? [];
    const cols = byLevel[pair.col] ?? [];
    const rowIds = new Set(rows.map((r) => r.id));
    const colIds = new Set(cols.map((c) => c.id));
    const mapped = new Map();   // rowId -> Set(colId)
    const add = (rowId, colId) => {
      if (!mapped.has(rowId)) mapped.set(rowId, new Set());
      mapped.get(rowId).add(colId);
    };
    // 父需求映射：col.parentId === row.id（与原矩阵口径一致）
    for (const c of cols) {
      if (c.parentId && rowIds.has(c.parentId)) add(c.parentId, c.id);
    }
    // 横向关联：两个方向都算（与原矩阵口径一致）
    for (const l of links) {
      if (rowIds.has(l.src) && colIds.has(l.dst)) add(l.src, l.dst);
      else if (colIds.has(l.src) && rowIds.has(l.dst)) add(l.dst, l.src);
    }
    let mappedCount = 0;
    for (const set of mapped.values()) mappedCount += set.size;
    out[pair.key] = {
      ...pair, rows, cols, mapped, mappedCount,
      colById: new Map(cols.map((c) => [c.id, c])),
    };
  }
  return out;
}

/** 渲染单组矩阵：小矩阵画网格；大矩阵降级为「有映射的配对清单」，保持映射信息不丢 */
function renderRequirementMatrix(pairKey) {
  const m = state.reqPage?.matrices?.[pairKey];
  if (!m) return '<div class="empty small">没有矩阵数据</div>';
  if (!m.rows.length || !m.cols.length) {
    return `<div class="empty small">还没有 ${esc(m.row)} / ${esc(m.col)}</div>`;
  }
  const cellCount = m.rows.length * m.cols.length;
  const itemLabel = (r) => `<span class="mono">${esc(r.code ?? r.id)}</span>${r.title ? `<span class="muted small"> ${esc(r.title)}</span>` : ''}`;

  if (cellCount <= MATRIX_GRID_LIMIT) {
    const cell = (a, b) => {
      const isParent = b.parentId === a.id;
      const isLinked = Boolean(m.mapped.get(a.id)?.has(b.id));
      if (isParent) return '<span class="map-dot parent" title="父需求">●</span>';
      if (isLinked) return '<span class="map-dot linked" title="关联">○</span>';
      return '<span class="map-dot none">·</span>';
    };
    return `
      <table class="table compact map-table">
        <thead><tr><th>${esc(m.row)} \\ ${esc(m.col)}</th>${m.cols.map((c) => `<th class="mono" title="${esc(c.title)}">${esc(c.code ?? c.id)}</th>`).join('')}</tr></thead>
        <tbody>${m.rows.map((a) => `<tr><th class="mono" title="${esc(a.title)}">${esc(a.code ?? a.id)}</th>${m.cols.map((b) => `<td class="map-cell">${cell(a, b)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>`;
  }

  // 稀疏视图：只展示有映射的行，每行列出映射到的列
  const mappedRows = m.rows.filter((a) => (m.mapped.get(a.id)?.size ?? 0) > 0);
  if (!mappedRows.length) return '<div class="empty small">没有任何映射</div>';
  const limit = state.matrixLimit?.[pairKey] ?? MATRIX_MORE_STEP;
  const shown = mappedRows.slice(0, limit);
  const remaining = mappedRows.length - shown.length;
  const rowsHtml = shown.map((a) => {
    const cs = [...(m.mapped.get(a.id) ?? [])]
      .map((id) => m.colById.get(id)).filter(Boolean)
      .sort((x, y) => String(x.id).localeCompare(String(y.id)));
    return `<tr><th>${itemLabel(a)}</th><td>${cs.map((c) => itemLabel(c)).join('<span class="muted">、</span>')}</td></tr>`;
  }).join('');
  return `
    <p class="hint">共 ${m.rows.length} × ${m.cols.length} = ${cellCount} 个单元格、${m.mappedCount} 个映射；
      为避免一次性绘制几万格拖慢页面，这里只列出有映射的配对（共 ${mappedRows.length} 行）。</p>
    <table class="table compact map-sparse">
      <thead><tr><th style="width:42%">${esc(m.row)}</th><th>${esc(m.col)}（有映射）</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    ${remaining > 0 ? `<div class="row-actions"><button type="button" class="btn-sm" data-act="matrix-more" data-pair="${esc(pairKey)}">显示更多（还有 ${remaining} 行）</button></div>` : ''}`;
}

async function renderRequirements() {
  const [data, trace, implData] = await Promise.all([
    api(`/api/requirements?projectId=${encodeURIComponent(state.projectId)}`),
    api(`/api/requirements/trace?projectId=${encodeURIComponent(state.projectId)}`),
    // IR 的实现度（AR 有几个真的关联了代码且确认过）
    api(`/api/implementation/summary?projectId=${encodeURIComponent(state.projectId)}`).catch(() => ({ irs: [] })),
  ]);
  const implSummary = new Map((implData.irs ?? []).map((x) => [x.id, x]));
  const items = [...(data.requirements ?? [])];
  const links = data.links ?? [];
  const byId = new Map(items.map((r) => [r.id, r]));
  // 矩阵按需渲染：只预计算索引（O(n) 级别），不产生 DOM
  state.matrixActive = null;
  state.matrixLimit = {};
  state.reqPage = { matrices: indexRequirementMatrices(items, links) };
  state.reqFilter ??= 'open';
  state.reqPageSize ??= 100;
  state.reqTreePage = 1;

  // 分层建树：RR → IR → SR → AR；旧 CR/OR 树保留展示
  const children = new Map();
  const roots = [];
  const order = { RR: 0, IR: 1, SR: 2, AR: 3, CR: 4, OR: 5 };
  const sortBy = (a, b) => (order[a.level] - order[b.level]) || String(a.id).localeCompare(String(b.id));
  for (const r of items) {
    const pid = r.parentId ?? null;
    if (pid && byId.has(pid)) {
      if (!children.has(pid)) children.set(pid, []);
      children.get(pid).push(r);
    } else {
      roots.push(r);
    }
  }
  roots.sort(sortBy);
  for (const list of children.values()) list.sort(sortBy);
  // 折叠「全部」时需要知道哪些节点有子
  state.reqParents = new Set([...children.entries()].filter(([, v]) => v.length).map(([k]) => k));

  // 每个节点的横向关联数（父需求之外的映射边）
  const linkCount = new Map();
  for (const l of links) {
    linkCount.set(l.src, (linkCount.get(l.src) ?? 0) + 1);
    linkCount.set(l.dst, (linkCount.get(l.dst) ?? 0) + 1);
  }

  const LEVEL_HINT = { RR: '原始需求（一句话客户需求）', IR: '初始需求', SR: '系统需求', AR: '分配需求', CR: '旧模型·客户诉求', OR: '旧模型·业务目标' };
  const collapsed = state.reqCollapsed ??= new Set();

  const renderNode = (r, depth, chain = []) => {
    const kids = children.get(r.id) ?? [];
    const hasKids = kids.length > 0;
    const related = linkCount.get(r.id) ?? 0;
    const legacyRoot = ['CR', 'OR'].includes(r.level)
      || (depth === 0 && r.level !== 'RR')
      || chain.some((id) => ['CR', 'OR'].includes(byId.get(id)?.level));
    const isCollapsed = collapsed.has(r.id);
    // IR 行显示实现度；AR 行显示自身实现状态
    let implBadge = null;
    if (r.level === 'IR') {
      const s = implSummary.get(r.id);
      if (s && s.total > 0) {
        const tone = s.badge === 'done' ? 'green' : s.badge === 'warn' ? 'amber' : 'grey';
        implBadge = { tone, label: `实现 ${s.implemented}/${s.total}`, title: `已实现 ${s.implemented}，待复核 ${s.needs_review ?? 0}，有差异 ${s.drifted ?? 0}，未实现 ${s.unimplemented ?? 0}` };
      }
    }
    // 折叠时提示还有几个子项没展开
    const hiddenCount = isCollapsed ? kids.length : 0;
    const row = `
      <div class="tree-row lv-${esc(r.level)}" data-id="${esc(r.id)}" data-chain="${esc(chain.join(','))}" data-wf="${esc(r.workflowStatus ?? '')}" data-count="${kids.length}" style="--depth:${depth}">
        <span class="tree-fold">${hasKids
          ? `<button class="fold-btn" data-act="toggle-fold" data-id="${esc(r.id)}" title="${isCollapsed ? '展开' : '折叠'}">${isCollapsed ? '▸' : '▾'}</button>`
          : '<span class="fold-none"></span>'}</span>
        <span class="lv lv-${esc(r.level)}" title="${esc(LEVEL_HINT[r.level] ?? '')}">${esc(r.level)}</span>
        <span class="mono tree-id">${esc(r.code ?? r.id)}</span>
        <span class="tree-title" style="padding-left:${depth * 16}px" title="${esc(r.title)}${r.description ? ` — ${esc(r.description)}` : ''}">${esc(r.title)}<span class="fold-hint muted small">${hiddenCount ? ` （${hiddenCount} 项已折叠）` : ''}</span></span>
        <span class="tree-acc${r.acceptance ? '' : ' muted'}" title="${esc(r.acceptance ?? '')}">${r.acceptance ? esc(r.acceptance) : '未写验收标准'}</span>
        <span class="tree-owner${r.ownerSource === 'manager' ? ' default' : ''}" title="${r.ownerSource === 'task' ? '来自已派发的作业' : r.ownerSource === 'requirement' ? '需求上指定的责任人' : r.ownerSource === 'manager' ? '未派发，默认项目经理' : '没有项目经理也没有指派人'}">${esc(r.owner ?? '—')}</span>
        <span class="state">${esc(r.workflowLabel ?? PHASE_LABEL[r.phase] ?? '讨论')}</span>
        <span class="tree-marks">
          ${legacyRoot ? '<span class="chip grey" title="旧模型 CR/OR 数据：只读保留，不参与新流程">旧模型</span>' : ''}
          ${related ? `<span class="chip blue" title="横向关联数">关联 ${related}</span>` : ''}
          ${implBadge ? `<span class="chip ${implBadge.tone}" title="${esc(implBadge.title)}">${esc(implBadge.label)}</span>` : ''}
        </span>
        <span class="tree-actions">
          <button class="btn-sm" data-act="req-detail" data-id="${esc(r.id)}">明细</button>
          ${r.level === 'AR' ? `<button class="btn-sm" data-act="ar-impl" data-id="${esc(r.id)}">代码</button>` : ''}
          ${legacyRoot ? '<span class="muted small">只读</span>' : (r.canWork ? `<button class="btn-sm" data-act="discuss" data-id="${esc(r.id)}">${r.level === 'AR' ? (r.workflowStatus === 'functional_design' ? '功能设计' : '编码实现') : '讨论'}</button>` : `<button class="btn-sm" disabled title="只有项目经理或该需求责任人能开展作业">${r.level === 'AR' ? (r.workflowStatus === 'functional_design' ? '功能设计' : '编码实现') : '讨论'}</button>`)}
          ${legacyRoot ? '' : (r.canWork ? `<button class="btn-sm" data-act="assign-agent" data-id="${esc(r.id)}" data-title="${esc(r.title)}" data-level="${esc(r.level)}">派活</button>` : "")}
          ${!legacyRoot && r.level === 'AR' && r.workflowStatus === 'testing' ? `<button class="btn-sm btn-primary" data-act="test-passed" data-id="${esc(r.id)}">测试通过</button>` : ''}
          ${legacyRoot ? '' : `<button class="btn-sm" data-act="relate" data-id="${esc(r.id)}" data-level="${esc(r.level)}">关联</button>`}
        </span>
      </div>`;
    // 折叠时整棵子树都不渲染
    // 始终渲染全部子孙（折叠靠 CSS 隐藏），这样折叠/展开无需重新请求与重建 DOM
    return row + kids.map((k) => renderNode(k, depth + 1, [...chain, r.id])).join('');
  };

  const treeHtml = roots.length
    ? `<div class="tree-head">
         <span></span><span>层级</span><span>编号</span><span>标题</span><span>验收标准</span><span>责任人</span><span>状态</span><span>标记</span><span>操作</span>
       </div>${roots.map((r) => renderNode(r, 0, [])).join('')}`
    : '<div class="empty">该项目还没有需求</div>';

  const matrixButtons = REQ_MATRIX_PAIRS.map(({ key }) => {
    const m = state.reqPage.matrices[key];
    return `<button type="button" class="btn-sm matrix-btn" data-act="matrix-toggle" data-pair="${esc(key)}">${esc(key)}（${m.rows.length} × ${m.cols.length}，${m.mappedCount} 个映射）</button>`;
  }).join('');
  const cellKey = { 'RR→IR': 'rrToIr', 'IR→SR': 'irToSr', 'SR→AR': 'srToAr', 'SR→用例': 'srToCase', 'AR→PR': 'arToPr' };
  const coverage = Object.entries(trace.coverage ?? {}).map(([edge, pct]) => {
    const pair = trace.cells?.[cellKey[edge]] ?? [];
    const cls = pct === 100 ? 's-green' : (pct === null || pct === undefined) ? 's-grey' : 's-amber';
    return `<tr><td>${esc(edge)}</td><td class="${cls}">${pct === null || pct === undefined ? '—' : `${pct}%`}</td>
      <td class="mono muted">${esc(pair[0] ?? 0)} / ${esc(pair[1] ?? 0)}</td></tr>`;
  }).join('');

  const problemList = data.problems ?? [];
  state.reqProblems = problemList;
  state.reqProblemPage = 1;
  const reqDoneCount = items.filter((r) => r.workflowStatus === 'done').length;
  const reqOpenCount = items.length - reqDoneCount;

  return `
    <div class="card" id="req-problem-card">
      <div class="card-head">
        <h3>自检问题 <span class="muted">（${problemList.length} 条）</span></h3>
        <span class="muted small">需求树结构校验发现的问题；每页 ${PROBLEM_PAGE_SIZE} 条</span>
      </div>
      <table class="table compact">
        <thead><tr><th style="width:170px">自检项</th><th style="width:260px">需求编号</th><th>说明</th></tr></thead>
        <tbody id="req-problem-body"></tbody>
      </table>
      <div class="row-actions pager">
        <button type="button" class="btn-sm" id="req-problem-prev" data-act="req-problem-page" data-dir="prev">上一页</button>
        <span class="muted small" id="req-problem-info"></span>
        <button type="button" class="btn-sm" id="req-problem-next" data-act="req-problem-page" data-dir="next">下一页</button>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h3>需求树 <span class="muted">（${items.length} 条）</span></h3>
        <span class="muted small">RR 原始需求 → IR 初始需求 → SR 系统需求 → AR 分配需求（AR 粒度=可独立测试验收的功能模块）</span>
        <span class="row-actions">
          <button class="btn-sm" data-act="fold-all">全部折叠</button>
          <button class="btn-sm" data-act="unfold-all">全部展开</button>
          <button class="btn-sm" data-act="new-requirement">＋ 新建需求</button>
          <button class="btn-sm" data-act="import-req">⬆ 批量导入</button>
        </span></div>
      <div class="row-actions filter-tabs">
        <span class="muted small">筛选</span>
        <button type="button" class="btn-sm req-filter-btn" data-act="req-filter" data-filter="open">未完成（${reqOpenCount}）</button>
        <button type="button" class="btn-sm req-filter-btn" data-act="req-filter" data-filter="done">已完成（${reqDoneCount}）</button>
        <button type="button" class="btn-sm req-filter-btn" data-act="req-filter" data-filter="all">全部（${items.length}）</button>
      </div>
      <div class="tree" id="tree-box">${treeHtml}</div>
      <div class="row-actions pager">
        <button type="button" class="btn-sm" id="req-prev" data-act="req-page" data-dir="prev">上一页</button>
        <span class="muted small" id="req-page-info"></span>
        <button type="button" class="btn-sm" id="req-next" data-act="req-page" data-dir="next">下一页</button>
        <span class="muted small">每页</span>
        <button type="button" class="btn-sm req-size-btn" data-act="req-page-size" data-size="50">50</button>
        <button type="button" class="btn-sm req-size-btn" data-act="req-page-size" data-size="100">100</button>
        <button type="button" class="btn-sm req-size-btn" data-act="req-page-size" data-size="200">200</button>
      </div>
    <p class="hint">父子关系来自「父需求」：RR 是入口，IR/SR/AR 逐层向下；一个 RR 可按客户需求澄清结果对应多条 IR。横向映射可在相邻层之间建立。旧 CR/OR 数据只读保留，不参与新模型流程。</p>
    </div>
    <div class="grid-2 wide-left">
      <div class="card">
        <h3>映射矩阵</h3>
        <p class="hint">默认收起，点下面的按钮按需展开。单元格超过 ${MATRIX_GRID_LIMIT} 个的矩阵会自动改为「映射清单」，只列出有映射的配对。</p>
        <div class="row-actions matrix-btns">${matrixButtons}</div>
        <div class="matrix-box" id="req-matrix-box"><div class="empty small">点上面的按钮展开对应的矩阵</div></div>
        <p class="hint"><span class="map-dot parent">●</span> 父需求 &nbsp; <span class="map-dot linked">○</span> 关联 &nbsp; <span class="map-dot none">·</span> 无</p>
      </div>
      <div class="card">
        <h3>追溯覆盖</h3>
        <table class="table compact"><thead><tr><th>边</th><th>覆盖</th><th>计数</th></tr></thead><tbody>${coverage}</tbody></table>
      </div>
    </div>`;
}

/** 自检问题表：每次只渲染当前页 10 行，避免长列表拖慢页面 */
function renderReqProblems() {
  const body = document.getElementById('req-problem-body');
  if (!body) return;
  const list = state.reqProblems ?? [];
  const pages = Math.max(1, Math.ceil(list.length / PROBLEM_PAGE_SIZE));
  let page = Number(state.reqProblemPage) || 1;
  page = Math.min(Math.max(1, page), pages);
  state.reqProblemPage = page;
  const slice = list.slice((page - 1) * PROBLEM_PAGE_SIZE, page * PROBLEM_PAGE_SIZE);
  body.innerHTML = slice.length
    ? slice.map((p) => `<tr>
        <td><span class="chip amber mono">${esc(p.code)}</span></td>
        <td class="mono">${esc(p.id)}</td>
        <td>${esc(p.msg)}</td>
      </tr>`).join('')
    : '<tr><td colspan="3" class="empty">自检通过，没有问题</td></tr>';
  const info = document.getElementById('req-problem-info');
  if (info) info.textContent = `共 ${list.length} 条，第 ${page} / ${pages} 页`;
  const prev = document.getElementById('req-problem-prev');
  const next = document.getElementById('req-problem-next');
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= pages;
}

async function afterRenderRequirements() {
  applyTreeCollapse();
  renderReqProblems();
}

/* ---------------- 作业 ---------------- */

async function renderRuns() {
  const [{ runs = [] }, { executors = [] }] = await Promise.all([api('/api/runs'), api('/api/executors')]);
  const execOptions = executors.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}${e.dryRun ? '（dry-run）' : ''}</option>`).join('');

  const rows = runs.length ? runs.map((r) => `
    <tr>
      <td class="mono">${esc(r.code ?? r.id)}</td>
      <td><span class="state">${esc(r.state)}</span></td>
      <td>${esc(r.template)}</td>
      <td class="mono">${esc(r.requirementId)}</td>
      <td>${r.gatesPassed ? '<span class="s-green">已过</span>' : '<span class="muted">未过</span>'}</td>
      <td class="num">${esc(r.pushRequests)}</td>
      <td class="muted">${fmtTime(r.updatedAt)}</td>
      <td class="row-actions">
        <button class="btn-sm" data-act="dispatch" data-id="${esc(r.id)}">派发执行器</button>
        <button class="btn-sm" data-act="dispatches" data-id="${esc(r.id)}">派发记录</button>
      </td>
    </tr>`).join('') : '<tr><td colspan="8" class="empty">还没有作业实例</td></tr>';

  return `
    <div class="card">
      <div class="card-head"><h3>新建作业</h3>
        <span class="muted">先建实例，再选执行器派发</span></div>
      <form id="new-run-form" class="inline-form">
        <label class="field"><span>模板</span>
          <select name="templateId">${['impl.feature@2', 'design.design@1', 'test.unit@1', 'review.mr@1'].map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select>
        </label>
        <label class="field"><span>需求编号</span><input name="requirementId" placeholder="如 AR-001" required /></label>
        <label class="field"><span>执行器</span><select name="executorId">${execOptions}</select></label>
        <button class="btn-primary" type="submit">创建并派发</button>
      </form>
    </div>
    <div class="card">
      <h3>作业实例</h3>
      <table class="table">
        <thead><tr><th>Run</th><th>状态</th><th>模板</th><th>需求</th><th>门禁</th><th>推送</th><th>最后活动</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/* ---------------- 质量 / 风险 ---------------- */

/* ---------------- 作业看板（Agent 派活 → 真执行） ---------------- */

const TASK_COLUMNS = [
  { key: 'draft', label: '待启动', tone: 'grey' },
  { key: 'running', label: '执行中', tone: 'amber' },
  { key: 'review', label: '待评审', tone: 'blue' },
  { key: 'done', label: '已完成', tone: 'green' },
];
const TASK_EXTRA = [
  { key: 'failed', label: '失败', tone: 'red' },
  { key: 'cancelled', label: '已取消', tone: 'grey' },
];
const TASK_STATE_LABEL = Object.fromEntries([...TASK_COLUMNS, ...TASK_EXTRA].map((c) => [c.key, c.label]));

function taskCard(t) {
  const run = t.latestRun;
  const runLine = run
    ? `<div class="muted small">run ${esc(run.state)}${run.exitCode === null || run.exitCode === undefined ? '' : ` · exit ${esc(run.exitCode)}`}</div>`
    : '<div class="muted small">尚未执行</div>';
  const liveLine = t.state === 'running'
    ? `<div class="task-live">已运行 ${esc(fmtDuration(t.elapsedMs ?? 0))}${t.lastLog ? ` · ${esc(t.lastLog.text)}` : ''}</div>`
    : '';
  const actions = [];
  if (t.state === 'draft' || t.state === 'failed') actions.push(`<button class="btn-sm" data-act="task-start" data-id="${esc(t.id)}">执行</button>`);
  if (t.state === 'running') actions.push(`<button class="btn-sm" data-act="task-stop" data-id="${esc(t.id)}">结束并采纳</button>`);
  if (t.state === 'running' || t.state === 'draft') actions.push(`<button class="btn-sm" data-act="task-cancel" data-id="${esc(t.id)}">取消</button>`);
  if (['review', 'done'].includes(t.state)) actions.push(`<button class="btn-sm" data-act="task-verify" data-id="${esc(t.id)}">平台验证</button>`);
  if (t.state === 'review' && (t.reviewState ?? 'pending') === 'pending') {
    const mine = !t.reviewer || t.reviewer === state.user?.username;
    actions.push(mine
      ? `<button class="btn-primary" data-act="task-review" data-id="${esc(t.id)}">审核</button>`
      : `<span class="muted small">等待 ${esc(t.reviewer)} 审核</span>`);
  }
  if (t.reviewState === 'rejected') actions.push('<span class="muted small" style="color:var(--red)">已打回</span>');
  // 讨论入口统一：任何地方点「讨论」都进同一个页面（已完成的进去是回顾历史）
  actions.unshift(`<button class="btn-sm" data-act="task-conv" data-id="${esc(t.id)}">讨论</button>`);
  actions.push(`<button class="btn-sm" data-act="task-logs" data-id="${esc(t.id)}">日志</button>`);

  return `
    <div class="task-card ${esc(t.state)}">
      <div class="task-title" title="${esc(t.title)}">${esc(t.title)}</div>
      <div class="task-meta">
        <span class="chip ${esc(TASK_COLUMNS.concat(TASK_EXTRA).find((c) => c.key === t.state)?.tone ?? 'grey')}">${esc(TASK_STATE_LABEL[t.state] ?? t.state)}</span>
        ${t.requirementId ? `<span class="chip grey mono">${esc(t.requirementId)}</span>` : ''}
        <span class="chip grey">${esc(t.executorId ?? '—')}</span>
      </div>
      ${liveLine}
      ${runLine}
      <div class="task-actions">${actions.join('')}</div>
    </div>`;
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/* ---------------- 作业看板：任务 + 后台批量作业动态进度 ---------------- */

const BATCH_ITEM_LABEL = { pending: '待执行', running: '执行中', done: '成功', failed: '失败', skipped: '已跳过' };
const BATCH_STAGE_LABEL = {
  preparing: '准备中', discussing: '讨论中', document: '生成文档',
  extract: '抽取清单', submit: '提交审核', done: '完成', failed: '失败',
};
const BATCH_JOB_STATUS = { running: '进行中', done: '已完成', partial: '部分完成', failed: '失败', cancelled: '已取消' };

let tasksPollTimer = null;

function stopTasksPoll() {
  if (tasksPollTimer) { clearTimeout(tasksPollTimer); tasksPollTimer = null; }
}

function taskBoardHtml(tasks = []) {
  const columns = TASK_COLUMNS.map((col) => {
    const items = tasks.filter((t) => t.state === col.key);
    return `
      <div class="task-col">
        <div class="task-col-head"><span class="dot ${esc(col.tone)}"></span>${esc(col.label)}<span class="count">${items.length}</span></div>
        <div class="task-col-body">${items.length ? items.map(taskCard).join('') : '<div class="empty small">空</div>'}</div>
      </div>`;
  }).join('');
  const extras = TASK_EXTRA.map((col) => {
    const items = tasks.filter((t) => t.state === col.key);
    if (!items.length) return '';
    return `<div class="task-col">
      <div class="task-col-head"><span class="dot ${esc(col.tone)}"></span>${esc(col.label)}<span class="count">${items.length}</span></div>
      <div class="task-col-body">${items.map(taskCard).join('')}</div>
    </div>`;
  }).join('');
  return columns + extras;
}

function batchBoardHtml(jobs = []) {
  // 这里只呈现执行过程中的进度：所有条目都已结束（完成/失败/跳过）的批次不再显示
  const activeJobs = jobs.filter((job) =>
    (job.items ?? []).some((it) => it.status === 'pending' || it.status === 'running'));
  if (!activeJobs.length) return '';
  const list = activeJobs.map((job) => {
    const sum = job.summary ?? {};
    const tone = job.status === 'running' ? 'amber'
      : job.status === 'failed' ? 'red'
        : job.status === 'partial' ? 'amber'
          : job.status === 'cancelled' ? 'grey' : 'green';
    const items = (job.items ?? []).map((it) => {
      const stage = it.stage ? BATCH_STAGE_LABEL[it.stage] ?? it.stage : '';
      const extra = [
        it.docVersion ? `文档 v${it.docVersion}` : '',
        it.outputCount ? `清单 ${it.outputCount} 条` : '',
        it.durationMs ? `${Math.round(it.durationMs / 1000)}s` : '',
      ].filter(Boolean).join(' · ');
      return `<div class="bv-item ${esc(it.status)}">
        <span class="bv-icon">${it.status === 'done' ? '✓' : it.status === 'failed' ? '✗' : it.status === 'running' ? '▶' : '·'}</span>
        <span class="mono small">${esc(it.code)}</span>
        <span class="bv-label">${esc(BATCH_ITEM_LABEL[it.status] ?? it.status)}${it.status === 'running' && stage ? ` · ${esc(stage)}` : ''}</span>
        <span class="muted small">${esc(extra)}</span>
        ${it.error ? `<span class="bv-err">${esc(it.error)}</span>` : ''}
      </div>`;
    }).join('');
    return `<div class="batch-job">
      <div class="batch-job-head">
        <span class="chip ${tone}">${esc(BATCH_JOB_STATUS[job.status] ?? job.status)}</span>
        <b>${esc(job.actor ?? '—')} 发起的批量作业</b>
        <span class="muted small">${esc(job.agentName ?? '')} · ${sum.done ?? 0}/${sum.total ?? 0} 完成${sum.failed ? ` · ${sum.failed} 失败` : ''} · 已运行 ${fmtDuration(job.elapsedMs ?? 0)}</span>
        <span class="row-actions" style="margin-left:auto">
          <button type="button" class="btn-sm" data-act="batch-progress" data-id="${esc(job.jobId)}">查看进度</button>
          ${job.status === 'running' ? `<button type="button" class="btn-sm" data-act="batch-cancel" data-id="${esc(job.jobId)}">取消剩余</button>` : ''}
        </span>
      </div>
      <div class="bv-bar"><div class="bv-fill" style="width:${sum.percent ?? 0}%"></div></div>
      <div class="bv-list">${items}</div>
    </div>`;
  }).join('');
  return `<div class="card-head"><h3>后台批量作业 <span class="muted small">每 2.5 秒自动刷新</span></h3></div>
    ${list}`;
}

/** 作业看板动态轮询：任务列 + 后台批量作业进度 */
async function pollTasksPage() {
  tasksPollTimer = null;
  if (!document.getElementById('task-board')) return;
  try {
    const [{ tasks = [] }, { jobs = [] }] = await Promise.all([
      api(`/api/tasks?projectId=${encodeURIComponent(state.projectId)}`),
      api(`/api/batch/jobs?projectId=${encodeURIComponent(state.projectId)}`).catch(() => ({ jobs: [] })),
    ]);
    const board = document.getElementById('task-board');
    if (!board) return;
    board.innerHTML = taskBoardHtml(tasks);
    const batchBox = document.getElementById('batch-board');
    if (batchBox) {
      const html = batchBoardHtml(jobs);
      batchBox.innerHTML = html;
      batchBox.style.display = html ? '' : 'none';
    }
  } catch { /* 轮询失败下一轮再试，不打断当前页面 */ }
  if (document.getElementById('task-board')) tasksPollTimer = setTimeout(pollTasksPage, 2500);
}

async function afterRenderTasks() {
  stopTasksPoll();
  await pollTasksPage();
}

async function renderTasks() {
  const [{ tasks = [] }, { agents = [] }, { executors = [] }, { jobs: batchJobs = [] }] = await Promise.all([
    api(`/api/tasks?projectId=${encodeURIComponent(state.projectId)}`),
    api('/api/agents'),
    api('/api/executors'),
    api(`/api/batch/jobs?projectId=${encodeURIComponent(state.projectId)}`).catch(() => ({ jobs: [] })),
  ]);

  const agentOptions = agents.length
    ? agents.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.executorId)}${a.model ? ` · ${esc(a.model)}` : ''}</option>`).join('')
    : '<option value="">（先在「智能体」页创建一个）</option>';
  const batchHtml = batchBoardHtml(batchJobs);

  return `
    <div class="card">
      <div class="card-head"><h3>派活给智能体</h3><span class="muted">任务由平台在本机起真实进程执行，日志实时入库</span></div>
      <form id="task-form" class="inline-form">
        <label class="field grow"><span>任务</span><input name="title" placeholder="如：为 SR-001 补越权单测" required /></label>
        <label class="field"><span>需求编号</span><input name="requirementId" placeholder="AR-001（可选）" /></label>
        <label class="field"><span>智能体</span><select name="agentId" required>${agentOptions}</select></label>
        <button class="btn-primary" type="submit" ${agents.length ? '' : 'disabled'}>创建并执行</button>
      </form>
    </div>
    <div class="card" id="batch-board"${batchHtml ? '' : ' style="display:none"'}>${batchHtml}</div>
    <div class="task-board" id="task-board">${taskBoardHtml(tasks)}</div>`;
}

/* ---------------- 智能体 ---------------- */

/** 选定执行器 → 拉取该执行器的可用模型，填进 datalist */
/** 编辑智能体：约束要求变化时，直接改它（执行器/模型/提示词都能改） */
function agentSkillOptions(skills, selected = []) {
  const picked = new Set(selected ?? []);
  return (skills ?? []).map((s) => `<option value="${esc(s.name)}" ${picked.has(s.name) ? 'selected' : ''}>${esc(s.name)}${s.description ? ` · ${esc(String(s.description).slice(0, 40))}` : ''}</option>`).join('');
}

async function openAgentEdit(agentId) {
  const [{ agents = [], executors = [] }, { skills = [] }] = await Promise.all([
    api('/api/agents'),
    api(`/api/skills?projectId=${encodeURIComponent(state.projectId)}`).catch(() => ({ skills: [] })),
  ]);
  const agent = agents.find((a) => a.id === agentId);
  if (!agent) { toast('智能体不存在', true); return; }
  const execOptions = executors.map((e) => `<option value="${esc(e.id)}" ${e.id === agent.executorId ? 'selected' : ''}>${esc(e.name)}（${esc(e.id)}）</option>`).join('');
  openModal(`编辑智能体：${agent.name}`, `
    <label class="field"><span>名称</span><input name="name" value="${esc(agent.name)}" required /></label>
    <label class="field"><span>角色</span>
      <select name="role">
        ${['dev', 'pm', 'reviewer', 'red', 'designer', 'tester'].map((r) => `<option value="${r}" ${agent.role === r ? 'selected' : ''}>${esc(r)}</option>`).join('')}
      </select></label>
    <label class="field"><span>执行器</span><select name="executorId" id="edit-agent-exec">${execOptions}</select></label>
    <label class="field"><span>模型</span>
      <input name="model" id="edit-agent-model" list="edit-agent-model-list" value="${esc(agent.model ?? '')}" />
      <datalist id="edit-agent-model-list"></datalist>
      <small class="muted" id="edit-agent-model-hint"></small></label>
    <label class="field"><span>系统提示词（约束要求）</span><textarea name="systemPrompt" rows="6">${esc(agent.systemPrompt ?? '')}</textarea></label>
    <label class="field"><span>技能（可选）</span>
      <select name="skills" id="edit-agent-skills" multiple size="5">${agentSkillOptions(skills, agent.skills ?? [])}</select>
      <small class="muted">保存后这些技能会默认随智能体启用；讨论时还能额外选择</small></label>
    <p class="hint">改完记得点列表里的「测模型」确认新模型能用。</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">保存</button></div>`, async (form) => {
    const fd = new FormData(form);
    await api(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      body: {
        name: String(fd.get('name') ?? '').trim(),
        role: String(fd.get('role') ?? ''),
        executorId: String(fd.get('executorId')),
        model: String(fd.get('model') ?? '').trim() || null,
        systemPrompt: String(fd.get('systemPrompt') ?? '').trim() || null,
        skills: fd.getAll('skills').map(String),
      },
    });
    toast('已保存');
  });

  // 编辑弹窗里的模型自动关联
  const sel = document.getElementById('edit-agent-exec');
  const fill = async (executorId) => {
    const list = document.getElementById('edit-agent-model-list');
    const hint = document.getElementById('edit-agent-model-hint');
    if (!list || !hint) return;
    hint.textContent = '正在读取可用模型…';
    try {
      const r = await api(`/api/executors/${encodeURIComponent(executorId)}/models`);
      list.innerHTML = (r.models ?? []).map((m) => `<option value="${esc(m.id)}"></option>`).join('');
      hint.textContent = (r.models ?? []).length ? `${r.models.length} 个可选` : (r.note ?? '可手填');
    } catch (e) { hint.textContent = `读取失败：${e.message}`; }
  };
  sel?.addEventListener('change', () => fill(sel.value));
  if (sel) fill(sel.value);
}

async function loadAgentModels(executorId) {
  const list = document.getElementById('agent-model-list');
  const hint = document.getElementById('agent-model-hint');
  if (!list || !hint) return;
  if (!executorId) { list.innerHTML = ''; hint.textContent = '先选执行器'; return; }

  hint.textContent = '正在读取可用模型…';
  try {
    const data = await api(`/api/executors/${encodeURIComponent(executorId)}/models`);
    const models = data.models ?? [];
    list.innerHTML = models.map((m) => `<option value="${esc(m.id)}"></option>`).join('');
    if (!models.length) {
      hint.textContent = data.note ?? '没有可自动发现的模型，请手填';
      return;
    }
    const providers = [...new Set(models.map((m) => m.provider).filter(Boolean))];
    hint.textContent = providers.length
      ? `${models.length} 个可选，覆盖 ${providers.length} 个 provider（${providers.slice(0, 4).join(' / ')}${providers.length > 4 ? ' 等' : ''}）`
      : `${models.length} 个可选`;
    // 没填过就预填第一个，避免用户面对空白
    const input = document.getElementById('agent-model');
    if (input && !input.value) input.value = models[0].id;
  } catch (e) {
    hint.textContent = `读取失败：${e.message}`;
  }
}

async function renderAgents() {
  const [{ agents = [] }, { executors = [] }, { skills = [] }] = await Promise.all([
    api('/api/agents'),
    api('/api/executors'),
    api(`/api/skills?projectId=${encodeURIComponent(state.projectId)}`).catch(() => ({ skills: [] })),
  ]);

  const execOptions = executors
    .map((e) => `<option value="${esc(e.id)}">${esc(e.name)}（${esc(e.id)}）${e.dryRun ? ' · dry-run' : ''}</option>`)
    .join('');

  const rows = agents.length
    ? agents.map((a) => `
      <tr>
        <td><b>${esc(a.name)}</b></td>
        <td>${esc(a.role ?? '—')}</td>
        <td>${(a.skills ?? []).length ? (a.skills ?? []).map((s) => `<span class="chip blue">${esc(s)}</span>`).join(' ') : '<span class="muted">—</span>'}</td>
        <td class="mono">${esc(a.executorId)}</td>
        <td class="mono">${esc(a.model ?? '默认')}</td>
        <td>${a.enabled ? '<span class="s-green">启用</span>' : '<span class="muted">停用</span>'}</td>
        <td class="row-actions">
          <button class="btn-sm" data-act="agent-edit" data-id="${esc(a.id)}">编辑</button>
          <button class="btn-sm" data-act="agent-test" data-id="${esc(a.id)}" data-name="${esc(a.name)}">测模型</button>
          <button class="btn-sm" data-act="agent-toggle" data-id="${esc(a.id)}" data-enabled="${a.enabled ? '1' : '0'}">${a.enabled ? '停用' : '启用'}</button>
          <button class="btn-sm" data-act="agent-delete" data-id="${esc(a.id)}" data-name="${esc(a.name)}">删除</button>
        </td>
      </tr>`).join('')
    : '<tr><td colspan="7" class="empty">还没有智能体。建一个，它就能接活。</td></tr>';

  // 表单渲染后自动按当前执行器加载一次模型清单
  setTimeout(() => {
    const sel = document.getElementById('agent-exec');
    if (sel) loadAgentModels(sel.value);
  }, 0);

  return `
    <div class="card">
      <div class="card-head"><h3>新建智能体</h3><span class="muted">智能体 = 角色 + 执行器 + 模型 + 系统提示词 + 可选技能</span></div>
      <form id="agent-form" class="inline-form wrap">
        <label class="field"><span>名称</span><input name="name" placeholder="如：后端实现智能体" required /></label>
        <label class="field"><span>角色</span>
          <select name="role">
            <option value="dev">开发</option><option value="pm">产品/项目经理</option>
            <option value="reviewer">评审</option><option value="red">红军</option>
          </select>
        </label>
        <label class="field"><span>执行器</span><select name="executorId" id="agent-exec" required>${execOptions}</select></label>
        <label class="field"><span>模型</span>
          <input name="model" id="agent-model" list="agent-model-list" placeholder="选执行器后自动列出，也可手填" />
          <datalist id="agent-model-list"></datalist>
          <small class="muted" id="agent-model-hint">选择执行器后自动加载可用模型</small>
        </label>
        <label class="field grow"><span>系统提示词</span><textarea name="systemPrompt" rows="2" placeholder="它是谁、守什么规矩、产出什么"></textarea></label>
        <label class="field"><span>技能（可选）</span>
          <select name="skills" multiple size="4">${agentSkillOptions(skills)}</select>
        </label>
        <button class="btn-primary" type="submit">创建智能体</button>
      </form>
    </div>
    <div class="card">
      <h3>智能体（${agents.length}）</h3>
      <table class="table">
        <thead><tr><th>名称</th><th>角色</th><th>技能</th><th>执行器</th><th>模型</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/* ---------------- 交付版本 ---------------- */

/* ---------------- 知识库 ---------------- */

function fmtBytes(n) {
  if (!n) return '—';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

async function renderKnowledge() {
  const bin = state.kbBin === true;
  const { items = [], types = [] } = await api(`/api/knowledge?projectId=${encodeURIComponent(state.projectId)}&includeDeleted=${bin ? '1' : '0'}`);
  const typeOptions = types.map((t) => `<option value="${esc(t.key)}">${esc(t.label)}</option>`).join('');
  const canWrite = state.user && ['admin', 'pm', 'dev'].includes(state.user.role);

  const rows = items.length
    ? items.map((k) => `
      <tr>
        <td class="pick-col"><input type="checkbox" class="kb-pick" data-id="${esc(k.id)}" /></td>
        <td><b>${esc(k.title)}</b>${k.fileName ? `<div class="muted small">📎 ${esc(k.fileName)} · ${fmtBytes(k.fileSize)}</div>` : ''}${k.source ? `<div class="muted small">来源：${esc(k.source)}</div>` : ''}</td>
        <td><span class="chip grey">${esc(k.typeLabel ?? k.type)}</span></td>
        <td class="muted">${esc(k.scope)}${k.projectId ? ` · ${esc(k.projectId)}` : ' · 组织级'}</td>
        <td class="muted">${esc(k.uploadedBy ?? '—')}</td>
        <td class="muted">${fmtTime(bin ? k.deletedAt : k.createdAt)}</td>
        <td class="row-actions">
          <button class="btn-sm" data-act="kb-view" data-id="${esc(k.id)}">查看</button>
          ${bin
            ? `<button class="btn-sm" data-act="kb-restore-one" data-id="${esc(k.id)}">恢复</button>`
            : `<button class="btn-sm" data-act="kb-edit" data-id="${esc(k.id)}">编辑</button>
               <button class="btn-sm" data-act="kb-delete" data-id="${esc(k.id)}">删除</button>`}
        </td>
      </tr>`).join('')
    : `<tr><td colspan="7" class="empty">${bin ? '回收站是空的' : '还没有知识条目。可以写一条、上传文件，或从 .md 自动生成。'}</td></tr>`;

  return `
    <div class="card">
      <div class="card-head"><h3>${bin ? '回收站' : '知识库'} <span class="muted">（${items.length} 条）</span></h3>
        <span class="row-actions">
          ${canWrite ? `<button class="btn-sm" data-act="kb-bin-toggle">${bin ? '← 返回知识库' : '🗑 回收站'}</button>` : ''}
          ${canWrite && !bin ? '<button class="btn-primary" data-act="kb-new">＋ 文本条目</button><button class="btn-sm" data-act="kb-upload">⬆ 上传文件</button><button class="btn-sm" data-act="kb-generate">🧠 从 md 生成</button>' : ''}
          ${canWrite ? `<button class="btn-sm danger" data-act="kb-batch" data-mode="${bin ? 'restore' : 'delete'}" disabled>${bin ? '恢复选中' : '删除选中'}</button>` : ''}
          ${!canWrite ? '<span class="muted small">只读</span>' : ''}
        </span>
      </div>
      <table class="table">
        <thead><tr>
          <th class="pick-col"><input type="checkbox" id="kb-select-all" /></th>
          <th>标题</th><th>类型</th><th>范围</th><th>上传人</th><th>时间</th><th>操作</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="hint">${bin
        ? '删除是软删除：条目进这里，可随时恢复。'
        : '支持文本类文件（md / txt / json / yaml / csv / 代码，≤5MB）；「从 md 生成」用智能体抽取条目，先预览再决定是否入库。'}</p>
    </div>
    <input type="file" id="kb-file" accept=".md,.markdown,.txt,.json,.yml,.yaml,.csv,.log,.ts,.js,.mjs,.py,.java,.go,.sql" hidden />
    <div class="card" hidden id="kb-type-tpl">${typeOptions}</div>`;
}

/* ---------------- 技能库 ---------------- */

async function renderSkills() {
  const { skills = [], tools = [], settings = {} } = await api('/api/skills');
  const dirs = settings.dirs ?? [];
  const lastScan = settings.lastScan ?? null;
  const rows = skills.length
    ? skills.map((s) => `
      <tr>
        <td><b class="mono">${esc(s.name)}</b></td>
        <td class="muted">${esc(s.description ?? '—')}</td>
        <td>${(s.tools ?? []).map((t) => `<span class="chip grey">${esc(t)}</span>`).join(' ') || '<span class="muted">—</span>'}</td>
        <td>${s.source === 'directory'
          ? `<span class="chip blue" title="${esc(s.sourcePath ?? '')}">目录扫描</span>`
          : '<span class="chip grey">手工</span>'}</td>
        <td class="muted">${esc(s.createdBy ?? '—')}</td>
        <td class="row-actions">
          <button class="btn-sm" data-act="skill-edit" data-name="${esc(s.name)}">编辑</button>
          <button class="btn-sm" data-act="skill-delete" data-name="${esc(s.name)}">删除</button>
        </td>
      </tr>`).join('')
    : '<tr><td colspan="6" class="empty">还没有技能。技能 = 名字 + 提示词 + 工具白名单，团队可复用。</td></tr>';

  const canWrite = state.user && ['admin', 'pm'].includes(state.user.role);
  const scanErrors = (lastScan?.errors ?? []).slice(0, 20);
  const lastScanHtml = lastScan
    ? `<div class="hint">上次扫描：${esc(fmtTime(lastScan.at))} · 发现 ${lastScan.found ?? 0} · 新增 ${lastScan.created ?? 0} · 更新 ${lastScan.updated ?? 0} · 跳过 ${lastScan.skipped ?? 0} · 移除 ${lastScan.removed ?? 0}
        ${scanErrors.length ? `<ul class="issues">${scanErrors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
      </div>`
    : '';

  return `
    <div class="card">
      <div class="card-head"><h3>技能集合目录 <span class="muted">（${dirs.length}）</span></h3>
        <span class="muted small">支持多个目录；保存后点「重新扫描技能」才会更新技能库</span>
      </div>
      <label class="field"><span>目录（每行一个绝对路径；可多选多个技能归档目录）</span>
        <textarea id="skill-dirs" rows="4" placeholder="C:\\Users\\me\\.agents\\skills" ${canWrite ? '' : 'disabled'}>${esc(dirs.join('\n'))}</textarea></label>
      <div class="row-actions">
        ${canWrite
          ? '<button type="button" class="btn-primary" data-act="skill-save-dirs">保存目录</button><button type="button" class="btn-sm" data-act="skill-rescan">重新扫描技能</button>'
          : '<span class="muted small">只读</span>'}
      </div>
      <p class="hint">每个目录会递归查找 SKILL.md；手动新建或旧数据中的同名技能不会被覆盖。扫描后仅更新目录来源的技能。</p>
      ${lastScanHtml}
    </div>
    <div class="card">
      <div class="card-head"><h3>技能库 <span class="muted">（${skills.length}）</span></h3>
        ${canWrite ? '<button class="btn-primary" data-act="skill-new">＋ 新建技能</button>' : '<span class="muted small">只读</span>'}
      </div>
      <table class="table">
        <thead><tr><th>名称</th><th>说明</th><th>工具</th><th>来源</th><th>创建人</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="hint">技能是可复用的能力定义：一段提示词 + 允许的工具。派活时可挂给智能体；目录扫描来源的技能会在重新扫描时同步。</p>
    </div>`;
}

const RELEASE_TONE = { draft: 'grey', candidate: 'amber', released: 'green', 'rolled-back': 'red' };

async function renderReleases() {
  const [{ releases = [] }, { requirements = [] }] = await Promise.all([
    api(`/api/releases?projectId=${encodeURIComponent(state.projectId)}`),
    api(`/api/requirements?projectId=${encodeURIComponent(state.projectId)}`),
  ]);

  const candidates = requirements.filter((r) => ['SR', 'AR'].includes(r.level));
  const reqOptions = candidates.length
    ? candidates.map((r) => `<label class="check-row"><input type="checkbox" name="requirementIds" value="${esc(r.id)}" />
        <span class="mono">${esc(r.id)}</span><span class="check-title">${esc(r.title)}</span>
        <span class="chip ${r.workflowStatus === 'done' ? 'green' : 'grey'}">${esc(r.workflowLabel ?? PHASE_LABEL[r.phase] ?? '讨论')}</span></label>`).join('')
    : '<div class="empty small">该项目还没有 SR/AR 需求</div>';

  const rows = releases.length
    ? releases.map((r) => `
      <tr>
        <td class="mono"><b>${esc(r.version)}</b></td>
        <td><span class="chip ${esc(RELEASE_TONE[r.status] ?? 'grey')}">${esc(r.statusLabel ?? r.status)}</span></td>
        <td class="num">${esc((r.requirementIds ?? []).length)}</td>
        <td class="muted">${esc(r.createdBy ?? '—')}</td>
        <td class="muted">${fmtTime(r.createdAt)}</td>
        <td class="muted">${fmtTime(r.releasedAt)}</td>
        <td class="row-actions">
        <button class="btn-sm" data-act="release-detail" data-id="${esc(r.id)}">门槛</button>
        <button class="btn-sm" data-act="release-archive" data-id="${esc(r.id)}">交付件</button>
        ${r.status === 'released' ? '' : `<button class="btn-sm" data-act="release-publish" data-id="${esc(r.id)}">发布</button>`}
        </td>
      </tr>`).join('')
    : '<tr><td colspan="7" class="empty">还没有发布单。建一个，门槛会告诉你还差什么。</td></tr>';

  return `
    <div class="card">
      <div class="card-head"><h3>新建发布单</h3><span class="muted">门槛：需求全完成 · 无未收敛 blocker · D4 通过 · 有回滚方案</span></div>
      <form id="release-form" class="release-form">
        <div class="inline-form">
          <label class="field"><span>版本号</span><input name="version" placeholder="如 v1.0.0" required /></label>
          <label class="field grow"><span>回滚方案</span><input name="rollback" placeholder="如：回滚镜像到 v0.9.x，并重放变更前的 SQL" /></label>
        </div>
        <div class="field"><span>交付需求（SR / AR）</span><div class="check-list">${reqOptions}</div></div>
        <div class="inline-form"><button class="btn-primary" type="submit">创建发布单</button></div>
      </form>
    </div>
    <div class="card">
      <h3>发布记录（${releases.length}）</h3>
      <table class="table">
        <thead><tr><th>版本</th><th>状态</th><th>需求数</th><th>创建人</th><th>创建时间</th><th>发布时间</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function renderQuality() {
  const { issues = [], summary } = await api(`/api/issues?projectId=${encodeURIComponent(state.projectId)}`);
  const rows = issues.length ? issues.map((i) => `
    <tr><td class="mono">${esc(i.id)}</td><td>${esc(i.t)}</td>
      <td class="${i.s === 'blocker' ? 's-red' : i.s === 'critical' ? 's-amber' : ''}">${esc(i.s)}</td>
      <td>${esc(i.src)}</td><td>${esc(i.own)}</td><td class="num">${esc(i.age)}</td>
      <td><span class="state">${esc(i.state)}</span></td></tr>`).join('') : '<tr><td colspan="7" class="empty">还没有登记问题</td></tr>';

  return `
    <section class="stats">
      <div class="stat"><div class="stat-label">未收敛问题</div><div class="stat-value">${esc(summary?.open ?? 0)}</div></div>
      <div class="stat"><div class="stat-label">blocker</div><div class="stat-value s-red">${esc(summary?.bySeverity?.blocker ?? 0)}</div></div>
      <div class="stat"><div class="stat-label">无负责人的 blocker</div><div class="stat-value">${esc(summary?.unownedBlockers ?? 0)}</div></div>
      <div class="stat"><div class="stat-label">最老账龄</div><div class="stat-value">${esc(summary?.oldestDays ?? 0)}<span class="stat-unit">天</span></div></div>
    </section>
    <div class="card"><h3>问题台账</h3>
      <table class="table"><thead><tr><th>ID</th><th>问题</th><th>严重度</th><th>来源</th><th>负责人</th><th>账龄</th><th>状态</th></tr></thead>
      <tbody>${rows}</tbody></table>
    </div>`;
}

async function renderRisks() {
  const { risks = [] } = await api(`/api/risks?projectId=${encodeURIComponent(state.projectId)}`);
  const rows = risks.length ? risks.map((r) => `
    <tr><td class="mono">${esc(r.code ?? r.id)}</td><td>${esc(r.t)}<div class="muted mono">${esc(r.c)}</div></td>
      <td>${dot(r.level)}${esc(r.score)}</td><td>${esc(r.own)}</td>
      <td><span class="state">${esc(r.st)}</span></td>
      <td class="${r.overdue ? 's-red' : ''}">${esc(r.due)}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">尚未登记风险</td></tr>';

  return `<div class="card"><h3>风险台账</h3>
    <table class="table"><thead><tr><th>ID</th><th>风险</th><th>分值</th><th>责任人</th><th>状态</th><th>复盘日期</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

/* ---------------- 执行器 ---------------- */

async function renderExecutors() {
  const data = await api('/api/executors?health=1');
  const rows = (data.health ?? []).map((e) => `
    <tr>
      <td><b>${esc(e.name)}</b><div class="muted mono">${esc(e.id)}</div></td>
      <td>${esc(e.kind)}</td>
      <td>${e.reachable ? `<span class="s-green">可达</span><div class="muted mono">${esc(e.version ?? '')}</div>` : `<span class="s-red">不可用</span><div class="muted">${esc(e.reason ?? '')}</div>`}</td>
      <td>${e.dryRun ? '<span class="badge warn">dry-run</span>' : '<span class="badge ok">可执行</span>'}</td>
      <td class="muted mono">${esc(e.baseUrl ?? '')}</td>
    </tr>`).join('');

  return `
    <div class="card">
      <div class="card-head"><h3>Agent 执行器（架构图 L1）</h3>
        <span class="badge ${data.allowExecute ? 'ok' : 'warn'}">${data.allowExecute ? '真实执行已开启' : 'dry-run（只生成命令）'}</span></div>
      <table class="table"><thead><tr><th>执行器</th><th>类型</th><th>健康</th><th>模式</th><th>端点</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="empty">未配置执行器</td></tr>'}</tbody></table>
      <p class="hint">平台只依赖执行器契约：DSH 走 HTTP，opencode / Claude Code / Codex 走 CLI。
        真实执行需设置 <code>RDP_EXECUTOR_ALLOW_EXEC=1</code>；默认只生成命令、不落地执行。</p>
    </div>`;
}

/* ---------------- 成员 / 审计 / 个人 ---------------- */

async function renderMembers() {
  const [{ users }, policy] = await Promise.all([api('/api/admin/users'), api('/api/policy')]);
  const rows = users.map((u) => `
    <tr data-user="${esc(u.id)}">
      <td class="mono">${esc(u.username)}</td>
      <td>${esc(u.displayName)}</td>
      <td><select class="inline-select" data-role-for="${esc(u.id)}" ${u.id === state.user.id ? 'disabled' : ''}>
        ${Object.entries(policy.roles).map(([k, v]) => `<option value="${esc(k)}" ${u.role === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}
      </select></td>
      <td>${u.active ? '<span class="s-green">启用</span>' : '<span class="s-red">已停用</span>'}</td>
      <td class="muted">${fmtTime(u.createdAt)}</td>
      <td class="row-actions">
        <button class="btn-sm" data-act="save-role" data-id="${esc(u.id)}">保存角色</button>
        <button class="btn-sm" data-act="toggle" data-id="${esc(u.id)}" data-active="${u.active ? '1' : '0'}">${u.active ? '停用' : '启用'}</button>
        <button class="btn-sm" data-act="reset-pwd" data-id="${esc(u.id)}" data-name="${esc(u.username)}">重置口令</button>
      </td>
    </tr>`).join('');

  const matrix = Object.entries(policy.roles).map(([k, v]) => `
    <tr><td><b>${esc(v.label)}</b><div class="muted mono">${esc(k)}</div></td>
      <td class="mono">${v.perms.includes('*') ? '全部权限' : v.perms.map(esc).join('、')}</td></tr>`).join('');

  return `
    <div class="card">
      <div class="card-head"><h3>成员（${users.length}）</h3>
        <button class="btn-primary" data-act="new-user">+ 新建成员</button></div>
      <table class="table"><thead><tr><th>用户名</th><th>姓名</th><th>角色</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody></table>
      <p class="hint">停用或重置口令会让该用户所有会话立即失效。当前是<b>全局角色</b>；项目级成员与项目角色属于 P1。</p>
    </div>
    <div class="card"><h3>角色权限矩阵</h3>
      <table class="table compact"><thead><tr><th>角色</th><th>权限</th></tr></thead><tbody>${matrix}</tbody></table></div>`;
}

async function renderAudit() {
  const { entries = [] } = await api('/api/audit?limit=200');
  const rows = entries.length ? entries.map((a) => `
    <tr><td class="mono muted">${fmtTime(a.at)}</td><td>${esc(a.actor ?? '—')}</td>
      <td>${esc(a.role ?? '—')}</td><td>${esc(a.action)}</td><td class="mono">${esc(a.target ?? '—')}</td></tr>`).join('')
    : '<tr><td colspan="5" class="empty">暂无审计记录</td></tr>';
  return `<div class="card"><h3>审计日志 <span class="muted">（最近 200 条）</span></h3>
    <table class="table"><thead><tr><th>时间</th><th>操作人</th><th>角色</th><th>动作</th><th>对象</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

async function renderProfile() {
  return `
    <div class="card narrow"><h3>个人信息</h3>
      <dl class="kv"><dt>用户名</dt><dd class="mono">${esc(state.user.username)}</dd>
        <dt>姓名</dt><dd>${esc(state.user.displayName)}</dd>
        <dt>角色</dt><dd>${esc(state.user.role)}</dd></dl></div>
    <div class="card narrow"><h3>修改口令</h3>
      <form id="pwd-form" class="stack">
        <label class="field"><span>当前口令</span><input name="oldPassword" type="password" required /></label>
        <label class="field"><span>新口令（至少 8 位）</span><input name="newPassword" type="password" minlength="8" required /></label>
        <label class="field"><span>确认新口令</span><input name="confirmPassword" type="password" minlength="8" required /></label>
        <p id="pwd-msg" class="form-error" hidden></p>
        <button class="btn-primary" type="submit">保存并重新登录</button>
      </form></div>`;
}

/* ---------------- 讨论弹窗 ---------------- */

async function openDiscussion(reqId) {
  const [{ comments }, data] = await Promise.all([
    api(`/api/requirements/${encodeURIComponent(reqId)}/comments`),
    api(`/api/requirements?projectId=${encodeURIComponent(state.projectId)}`),
  ]);
  const req = (data.requirements ?? []).find((r) => r.id === reqId);
  const list = comments.length
    ? comments.map((c) => `<li><div class="c-head"><b>${esc(c.author)}</b> <span class="muted">${esc(c.role ?? '')} · ${fmtTime(c.at)}</span></div><div>${esc(c.body)}</div></li>`).join('')
    : '<li class="muted">还没有讨论。先把要解决的问题说清楚，再谈实现。</li>';

  openModal(`讨论 ${reqId}`, `
    <p class="muted">${esc(req ? req.title : '')} · 当前状态：<b>${esc(req?.workflowLabel ?? PHASE_LABEL[req?.phase] ?? '讨论')}</b></p>
    <ul class="comment-list">${list}</ul>
    <label class="field"><span>补充说明 / 澄清</span><textarea name="body" rows="3" required placeholder="例如：越权时应返回 403 还是 404？"></textarea></label>
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>关闭</button>
      <button type="submit" class="btn-primary">发表</button>
    </div>`, async (form) => {
    const body = String(new FormData(form).get('body') ?? '').trim();
    if (!body) throw new Error('内容不能为空');
    await api(`/api/requirements/${encodeURIComponent(reqId)}/comments`, { method: 'POST', body: { body } });
    toast('已发表');
  });
}

async function openDispatch(runId) {
  const { executors } = await api('/api/executors');
  openModal('派发到执行器', `
    <p class="muted">作业 <span class="mono">${esc(runId)}</span> · 平台会把作业上下文交给执行器，并记录派发结果。</p>
    <label class="field"><span>执行器</span><select name="executorId">
      ${executors.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}${e.dryRun ? '（dry-run）' : ''}</option>`).join('')}
    </select></label>
    <label class="field"><span>阶段</span><select name="phase">
      ${Object.entries(PHASE_LABEL).map(([k, v]) => `<option value="${esc(k)}" ${k === 'dev' ? 'selected' : ''}>${esc(v)}</option>`).join('')}
    </select></label>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">派发</button></div>`, async (form) => {
    const fd = new FormData(form);
    const res = await api(`/api/runs/${encodeURIComponent(runId)}/dispatch`, {
      method: 'POST',
      body: { executorId: fd.get('executorId'), phase: fd.get('phase') },
    });
    toast(`派发结果：${res.status}`);
    return res;
  });
}

async function openDispatches(runId) {
  const { dispatches } = await api(`/api/runs/${encodeURIComponent(runId)}/dispatches`);
  const rows = dispatches.length ? dispatches.map((d) => `
    <tr><td class="mono muted">${fmtTime(d.at)}</td><td>${esc(d.executorId)}</td>
      <td>${esc(PHASE_LABEL[d.phase] ?? d.phase ?? '—')}</td>
      <td><span class="state">${esc(d.status)}</span></td>
      <td class="mono muted">${esc(d.detail?.command ?? d.detail?.reason ?? '')}</td></tr>`).join('')
    : '<tr><td colspan="5" class="empty">还没有派发记录</td></tr>';
  openModal(`派发记录 ${runId}`, `
    <table class="table compact"><thead><tr><th>时间</th><th>执行器</th><th>阶段</th><th>结果</th><th>命令/原因</th></tr></thead>
    <tbody>${rows}</tbody></table>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`, async () => {});
}

/* ---------------- 事件 ---------------- */

/** 发布门槛弹窗：四条检查逐项列出，pending 的写清"还差什么" */
/** 平台验证：自己跑检查命令，把真实退出码摆出来（agent 自述不算数） */
/** 关联：在"父需求"之外建立横向映射（典型：一个 IR 服务多个 OR） */
/** 需求明细：一条需求的全生命周期档案（追溯用） */
/** 知识：文本条目 */
/**
 * 从 .md 生成知识：选文件 → 看切块 → 异步生成（进度可见）→ 预览编辑 → 确认导入。
 * 逐块串行调用智能体，所以可能跑几分钟；每块完成条目就出现在预览里。
 */
async function openKnowledgeGenerate() {
  const { agents = [] } = await api('/api/agents').catch(() => ({ agents: [] }));
  const usable = agents.filter((a) => a.enabled && !a.deletedAt);
  if (!usable.length) { toast('先去「智能体」页建一个', true); return; }
  const agentOptions = usable.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.executorId)}${a.model ? ` · ${esc(a.model)}` : ''}</option>`).join('');

  openModal('从 Markdown 生成知识', `
    <div class="row-actions">
      <button type="button" class="btn-sm" data-act="kbgen-pick">选择 .md 文件…</button>
      <input type="file" id="kbgen-file" accept=".md,.markdown,.txt" hidden />
      <span class="muted small" id="kbgen-name">未选择文件</span>
    </div>
    <label class="field"><span>用哪个智能体</span><select id="kbgen-agent">${agentOptions}</select></label>
    <div id="kbgen-chunks" class="muted small"></div>
    <div class="row-actions">
      <button type="button" class="btn-primary" id="kbgen-start" disabled>开始生成</button>
      <span class="muted small" id="kbgen-hint"></span>
    </div>
    <div id="kbgen-progress"></div>
    <div id="kbgen-preview"></div>
    <div class="modal-actions" id="kbgen-actions">
      <button type="button" class="btn-sm" data-close>关闭</button>
    </div>`, async () => {}, { wide: true });

  let fileText = '';
  let fileName = '';
  const fileInput = document.getElementById('kbgen-file');
  document.querySelector('[data-act="kbgen-pick"]')?.addEventListener('click', () => fileInput?.click());

  fileInput?.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    if (f.size > 500 * 1024) { toast('文件超过 500KB，请拆小后再试', true); return; }
    fileName = f.name;
    fileText = await f.text();
    document.getElementById('kbgen-name').textContent = `${f.name} · ${fmtBytes(f.size)}`;
    // 本地预估切块数（与服务端同规则：按 ## 标题）
    const guess = (fileText.match(/^##\s+\S/gm) ?? []).length + 1;
    document.getElementById('kbgen-chunks').textContent = `预计约 ${guess} 块（实际以服务端切分为准）；每块一次模型调用，可能需要几分钟`;
    document.getElementById('kbgen-start').disabled = false;
  });

  document.getElementById('kbgen-start')?.addEventListener('click', async () => {
    const agentId = document.getElementById('kbgen-agent')?.value;
    const startBtn = document.getElementById('kbgen-start');
    startBtn.disabled = true;
    startBtn.textContent = '生成中…';
    const progress = document.getElementById('kbgen-progress');
    progress.innerHTML = '<div class="loading">已提交，智能体开始逐块抽取…</div>';

    try {
      const job = await api('/api/knowledge/generate', {
        method: 'POST',
        body: { fileName, content: fileText, projectId: state.projectId, agentId },
      });
      let done = false;
      while (!done) {
        await new Promise((r) => setTimeout(r, 2000));
        const st = await api(`/api/knowledge/generate/${encodeURIComponent(job.jobId)}`);
        renderKbJobProgress(progress, st);
        renderKbJobPreview(st.items ?? [], st.status === 'running');
        if (st.status !== 'running') {
          done = true;
          if (st.status === 'failed') toast(`生成失败：${st.error ?? '未知'}`, true);
          else toast(`生成完成：${st.progress.totalItems} 条，请核对后导入`);
          startBtn.textContent = '重新生成';
          startBtn.disabled = false;
        }
      }
    } catch (e) {
      toast(e.message, true);
      progress.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      startBtn.disabled = false;
      startBtn.textContent = '开始生成';
    }
  });
}

const KB_TYPE_OPTIONS = [['standard', '规范'], ['code_fact', '代码事实'], ['lesson', '经验教训'], ['domain', '领域']];

/* ---------------- 提交审核：选审核人 + 确认产出的 SR/AR ---------------- */

const OUT_LEVELS = [
  ['RR', 'RR 原始需求'], ['IR', 'IR 初始需求'],
  ['SR', 'SR 系统需求'], ['AR', 'AR 分配需求'],
];

/** 本环节只允许产出的层级（按关联需求层级），用于提交审核时的下拉限制 */
const OUTPUT_LEVELS_BY_REQ = {
  RR: ['IR'], IR: ['SR'], SR: ['AR'], AR: [],
};

async function openSubmitReview(taskId) {
  const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}`).catch(() => ({ task: null }));
  const reopen = detail.reopen ?? null;
  if (detail.task?.reviewState === 'approved' && !reopen?.canReopen) {
    toast(reopen?.reason ?? '该任务已审核通过，无需再提交', true);
    return;
  }
  const reopenHint = detail.task?.reviewState === 'approved' && reopen?.canReopen
    ? `<p class="hint" style="color:var(--amber)">${esc(reopen.reason ?? '原审核通过生成的下级需求已删除或缺失，可重新提交审核')}。本次提交会重新打开审核并重新生成需求。</p>`
    : '';
  const { members = [] } = await api(`/api/projects/${encodeURIComponent(state.projectId)}/members`).catch(() => ({ members: [] }));
  if (!members.length) { toast('项目还没有成员，先点 👥 加人', true); return; }
  const me = state.user?.username;
  const memOptions = members.map((m) => `<option value="${esc(m.userName)}" ${m.userName === me ? 'selected' : ''}>${esc(m.userName)}（${esc(m.roleLabel ?? m.role)}）${m.userName === me ? ' · 自己' : ''}</option>`).join('');
  const existing = await api(`/api/tasks/${encodeURIComponent(taskId)}/outputs`).catch(() => ({ outputs: [] }));
  // 按关联需求层级限制可选层级，避免提交越级条目
  let reqLevel = null;
  if (detail.task?.requirementId) {
    const d = await api(`/api/requirements/${encodeURIComponent(detail.task.requirementId)}/detail`).catch(() => null);
    reqLevel = d?.requirement?.level ?? null;
  }
  const allowedLevels = OUTPUT_LEVELS_BY_REQ[reqLevel] ?? null;
  const levelOptions = (OUT_LEVELS.filter(([v]) => !allowedLevels || allowedLevels.includes(v)));

  // AR 软件实现设计任务：只审设计文档，不涉及代码
  if (reqLevel === 'AR' && detail.task?.kind === 'ar-design') {
    const docData = await api(`/api/requirements/${encodeURIComponent(detail.task.requirementId)}/docs`).catch(() => ({ docs: [] }));
    const designDoc = (docData.docs ?? []).find((d) => d.docType === 'ar-design') ?? null;
    const hasDoc = Boolean(designDoc);
    const docLine = hasDoc
      ? `已生成 v${designDoc.version}（${esc(designDoc.docType)}，${designDoc.content.length} 字符）${designDoc.summary ? ` · ${esc(designDoc.summary)}` : ''}`
      : '<span style="color:var(--amber)">还没有 AR 软件实现设计文档 —— 提交前必须先有一份</span>';
    openModal(`提交 AR 软件实现设计审核 · ${detail.task.requirementId?.split('~').pop() ?? ''}`, `
      <p class="hint">本阶段审核的是 <b>AR 软件实现设计文档</b>，不涉及代码实现。审核通过后 AR 进入编码实现阶段。</p>
      <p class="hint">AR 软件实现设计文档：${docLine}</p>
      <label class="field"><span>审核人（可以是自己）</span><select id="rv-reviewer">${memOptions}</select></label>
      <div class="modal-actions">
        <button type="button" class="btn-sm" data-close>取消</button>
        <button type="button" class="btn-primary" id="rv-code-submit"${hasDoc ? '' : ' disabled title="先完成 AR 软件实现设计文档"'}>提交 AR 软件实现设计审核</button>
      </div>`, async () => {}, { wide: true });

    document.getElementById('rv-code-submit')?.addEventListener('click', async () => {
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}/submit`, {
          method: 'POST',
          body: { reviewer: document.getElementById('rv-reviewer').value, outputs: [] },
        });
        toast('已提交 AR 软件实现设计审核');
        document.getElementById('modal').close();
        route();
      } catch (e) { toast(e.message, true); }
    });
    return;
  }

  // AR 编码任务（及历史 AR 任务）：审核代码变更，不再审核需求清单
  if (reqLevel === 'AR') {
    const cc = await api(`/api/tasks/${encodeURIComponent(taskId)}/code-changes`).catch((e) => ({ ok: false, error: e.message }));
    const fileRows = (cc.details ?? []).map((d) => `
      <tr>
        <td class="mono small">${esc(d.relPath)}</td>
        <td><span class="chip ${d.status === 'added' ? 'green' : d.status === 'deleted' ? 'bad' : 'grey'}">${
          d.status === 'added' ? '新增' : d.status === 'deleted' ? '删除' : '修改'}</span></td>
        <td class="num" style="color:var(--green)">${d.additions ?? '—'}</td>
        <td class="num" style="color:var(--red)">${d.deletions ?? '—'}</td>
      </tr>`).join('');
    const isCodeTask = detail.task?.kind === 'ar-code';
    const hasDoc = Boolean(cc.doc);
    const docLine = hasDoc
      ? `已生成 v${cc.doc.version}（${cc.doc.docType}，${cc.doc.bytes} 字符）${cc.doc.summary ? ` · ${esc(cc.doc.summary)}` : ''}`
      : `<span style="color:var(--amber)">还没有${isCodeTask ? '代码变更说明' : ' AR 设计文档'} —— 提交前必须先有一份</span>`;
    openModal(`提交${isCodeTask ? '编码' : ''}审核 · ${cc.requirement?.code ?? ''} 实现`, `
      <p class="hint">这一层审核的是 <b>${isCodeTask ? 'AR 编码实现 + 代码变更说明' : 'AR 设计文档 + 代码实现'}</b>，不是需求清单。审核通过后，这些改动会关联到
        <b class="mono">${esc(cc.requirement?.code ?? '')}</b>「${esc(cc.requirement?.title ?? '')}」上。</p>
      ${cc.ok
        ? `<div class="gate-row">
             <span class="badge ${cc.mode === 'git' ? 'green' : 'amber'}">${cc.mode === 'git' ? 'git 变更' : '按修改时间推断'}</span>
             <span class="badge ok">${cc.summary.files} 个文件</span>
             <span class="badge" style="color:var(--green)">+${cc.summary.additions}</span>
             <span class="badge" style="color:var(--red)">-${cc.summary.deletions}</span>
           </div>
           <p class="mono small">工作目录：${esc(cc.workspace)}</p>
           ${cc.workspaceBranch ? `<p class="mono small">工作树分支：${esc(cc.workspaceBranch)}</p>` : ''}
           ${cc.baseCommit ? `<p class="mono small">基线 commit：${esc(String(cc.baseCommit).slice(0, 10))}</p>` : ''}
           ${cc.note ? `<p class="hint">${esc(cc.note)}</p>` : ''}
           ${fileRows
             ? `<table class="table compact"><thead><tr><th>文件路径</th><th>类型</th><th>+</th><th>−</th></tr></thead><tbody>${fileRows}</tbody></table>`
             : '<div class="empty small">没有检测到代码改动</div>'}`
        : `<div class="empty" style="color:var(--red)">${esc(cc.error ?? '读取代码变更失败')}</div>`}
      <p class="hint">${isCodeTask ? '代码变更说明' : 'AR 设计文档'}：${docLine}</p>
      <label class="field"><span>审核人（可以是自己）</span><select id="rv-reviewer">${memOptions}</select></label>
      <div class="modal-actions">
        <button type="button" class="btn-sm" data-close>取消</button>
        <button type="button" class="btn-primary" id="rv-code-submit"${hasDoc ? '' : ` disabled title="先完成${isCodeTask ? '代码变更说明' : ' AR 设计文档'}"`}>${isCodeTask ? '提交编码审核' : '提交代码审核'}</button>
      </div>`, async () => {}, { wide: true });

    document.getElementById('rv-code-submit')?.addEventListener('click', async () => {
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}/submit`, {
          method: 'POST',
          body: { reviewer: document.getElementById('rv-reviewer').value, outputs: [] },
        });
        toast(isCodeTask ? '已提交编码审核' : '已提交代码审核');
        document.getElementById('modal').close();
        route();
      } catch (e) { toast(e.message, true); }
    });
    return;
  }

  openModal('提交审核', `
    <label class="field"><span>审核人（可以是自己）</span><select id="rv-reviewer">${memOptions}</select></label>
    ${reopenHint}
    <p class="hint">审核通过后，下面这些条目会**真正落成需求**挂在该 ${esc(reqLevel ?? '')} 下；审核前只是草稿。
      每条都必须填写“详细说明”，内容来自当前分析文档（本层输出产物）。</p>
    <div class="row-actions">
      <button type="button" class="btn-sm" id="rv-extract">🤖 从当前文档/讨论抽取 ${esc((allowedLevels ?? []).join('/') || '需求')} 清单</button>
      <button type="button" class="btn-sm" id="rv-add">＋ 手动加一行</button>
      <span class="muted small" id="rv-hint"></span>
    </div>
    <table class="table compact" id="rv-table">
      <thead><tr><th style="width:90px">层级</th><th style="width:20%">标题</th><th>详细说明（来自当前分析文档）</th><th>验收标准</th><th style="width:90px">责任人</th><th style="width:40px"></th></tr></thead>
      <tbody id="rv-body"></tbody>
    </table>
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>取消</button>
      <button type="button" class="btn-primary" id="rv-submit">提交审核</button>
    </div>`, async () => {}, { wide: true });

  const body = document.getElementById('rv-body');
  const defaultLevel = allowedLevels?.[0] ?? 'SR';
  const addRow = (o = { level: defaultLevel, title: '', description: '', acceptance: '', owner: '' }) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><select class="rv-level">${levelOptions.map(([v, l]) => `<option value="${v}" ${o.level === v ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
      <td><input class="rv-title" value="${esc(o.title)}" placeholder="一条讲一个点" /></td>
      <td><textarea class="rv-desc" rows="2" placeholder="来自当前分析文档的详细说明">${esc(o.description ?? '')}</textarea></td>
      <td><input class="rv-acc" value="${esc(o.acceptance)}" placeholder="怎么算做对了" /></td>
      <td><select class="rv-owner">
        <option value="">（未指定）</option>
        ${members.map((m) => `<option value="${esc(m.userName)}" ${o.owner === m.userName ? 'selected' : ''}>${esc(m.userName)}（${esc(m.roleLabel ?? m.role)}）</option>`).join('')}
      </select></td>
      <td><button type="button" class="btn-sm" onclick="this.closest('tr').remove()">×</button></td>`;
    body.appendChild(tr);
  };

  const seed = (existing.outputs ?? []).length ? existing.outputs : [];
  if (seed.length) seed.forEach(addRow); else addRow({ level: defaultLevel });

  document.getElementById('rv-add')?.addEventListener('click', () => addRow({ level: defaultLevel }));

  document.getElementById('rv-extract')?.addEventListener('click', async () => {
    const hint = document.getElementById('rv-hint');
    hint.textContent = '正在从讨论里抽取（约 30–90 秒）…';
    try {
      const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/extract-outputs`, { method: 'POST', body: {} });
      body.innerHTML = '';
      (r.items ?? []).forEach(addRow);
      if (!(r.items ?? []).length) addRow({ level: defaultLevel });
      hint.textContent = `抽取到 ${r.items.length} 条${r.errors?.length ? `，丢弃 ${r.errors.length} 条：${r.errors[0]}` : ''}（请核对）`;
    } catch (e) {
      hint.textContent = `抽取失败：${e.message}（可以手动填）`;
    }
  });

  document.getElementById('rv-submit')?.addEventListener('click', async () => {
    const rows = [...body.querySelectorAll('tr')];
    const outputs = rows.map((tr) => ({
      level: tr.querySelector('.rv-level')?.value,
      title: tr.querySelector('.rv-title')?.value?.trim(),
      description: tr.querySelector('.rv-desc')?.value?.trim(),
      acceptance: tr.querySelector('.rv-acc')?.value?.trim(),
      owner: tr.querySelector('.rv-owner')?.value?.trim() || null,
    })).filter((o) => o.title || o.description || o.acceptance);
    if (!outputs.length) { toast('至少填一条需求', true); return; }
    if (outputs.some((o) => !o.description)) { toast('每条清单都需要填写详细说明（来自当前分析文档）', true); return; }
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/submit`, {
        method: 'POST',
        body: { reviewer: document.getElementById('rv-reviewer').value, outputs },
      });
      toast('已提交审核');
      document.getElementById('modal').close();
      route();
    } catch (e) {
      toast(e.message, true);
    }
  });
}

/* ---------------- 审核：通过（生成 SR/AR）或打回 ---------------- */

async function openReviewTask(taskId) {
  const { outputs = [], task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/outputs`);
  const { members = [] } = await api(`/api/projects/${encodeURIComponent(state.projectId)}/members`).catch(() => ({ members: [] }));
  let reqLevel = null;
  if (task?.requirementId) {
    const d = await api(`/api/requirements/${encodeURIComponent(task.requirementId)}/detail`).catch(() => null);
    reqLevel = d?.requirement?.level ?? null;
  }

  // AR 审核按任务阶段展示：功能设计审设计说明书，编码审代码变更 + 代码变更说明
  if (reqLevel === 'AR') {
    const isDesign = task?.kind === 'ar-design';
    const isCodeTask = task?.kind === 'ar-code';
    const docData = await api(`/api/requirements/${encodeURIComponent(task.requirementId)}/docs`).catch(() => ({ docs: [] }));
    const wantDoc = isDesign ? 'ar-design' : task?.kind === 'ar-code' ? 'code-change' : 'ar-design';
    const doc = (docData.docs ?? []).find((d) => d.docType === wantDoc) ?? null;
    const cc = isDesign
      ? null
      : await api(`/api/tasks/${encodeURIComponent(taskId)}/code-changes`).catch(() => null);
    const fileRows = (cc?.details ?? []).map((d) => `<tr><td class="mono small">${esc(d.relPath)}</td><td>${d.status === 'added' ? '新增' : d.status === 'deleted' ? '删除' : '修改'}</td><td class="num">${d.additions ?? '—'}</td><td class="num">${d.deletions ?? '—'}</td></tr>`).join('');
    openModal(`审核：${task.title}`, `
      <div class="gate-row">
        <span class="badge blue">${isDesign ? 'AR 软件实现设计审核' : '编码审核'}</span>
        <span class="muted">提交人 ${esc(task.createdBy ?? '—')} · 审核人 ${esc(task.reviewer ?? '（未指定，项目经理可代审）')}</span>
      </div>
      ${cc?.ok
        ? `<div class="gate-row"><span class="badge ${cc.mode === 'git' ? 'green' : 'amber'}">${cc.mode === 'git' ? 'git 变更' : '按修改时间推断'}</span>
            <span class="badge ok">${cc.summary.files} 个文件</span>
            <span class="badge" style="color:var(--green)">+${cc.summary.additions}</span>
            <span class="badge" style="color:var(--red)">-${cc.summary.deletions}</span></div>
          ${fileRows ? `<table class="table compact"><thead><tr><th>文件路径</th><th>类型</th><th>+</th><th>−</th></tr></thead><tbody>${fileRows}</tbody></table>` : '<div class="empty small">没有检测到代码改动</div>'}`
        : ''}
      <h4 class="detail-h">${isDesign ? 'AR 软件实现设计文档' : isCodeTask ? '代码变更说明' : 'AR 设计文档'}</h4>
      <pre class="doc-content">${esc(doc?.content ?? '（还没有对应文档）')}</pre>
      <label class="field"><span>审核意见（打回必填）</span><textarea id="rv-note" rows="3" placeholder="通过可不填；打回请说明要改什么"></textarea></label>
      <div class="modal-actions">
        <button type="button" class="btn-sm" data-close>取消</button>
        <button type="button" class="btn-sm danger" id="rv-reject">打回</button>
        <button type="button" class="btn-primary" id="rv-approve">${isDesign ? '通过 AR 软件实现设计审核' : '通过编码审核'}</button>
      </div>`, async () => {}, { wide: true });
    const act = async (decision) => {
      try {
        const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/review`, {
          method: 'POST',
          body: { decision, note: document.getElementById('rv-note')?.value?.trim() || null },
        });
        toast(decision === 'approve'
          ? (isDesign
            ? (res.codeJobId ? 'AR 软件实现设计审核通过，已自动启动编码作业' : 'AR 软件实现设计审核通过，AR 进入编码阶段')
            : '编码审核通过')
          : '已打回');
        document.getElementById('modal').close();
        route();
      } catch (e) { toast(e.message, true); }
    };
    document.getElementById('rv-approve')?.addEventListener('click', () => act('approve'));
    document.getElementById('rv-reject')?.addEventListener('click', () => act('reject'));
    return;
  }

  const ownerOptions = (cur) => `<option value="">（沿用原指定）</option>${members.map((m) =>
    `<option value="${esc(m.userName)}" ${cur === m.userName ? 'selected' : ''}>${esc(m.userName)}（${esc(m.roleLabel ?? m.role)}）</option>`).join('')}`;
  const rows = outputs.length
    ? outputs.map((o) => `<tr>
        <td><span class="lv lv-${esc(o.level)}">${esc(o.level)}</span></td>
        <td>${esc(o.title)}</td>
        <td class="muted">${esc(o.description ?? '—')}</td>
        <td class="muted">${esc(o.acceptance ?? '')}</td>
        <td><select class="rv-owner-edit" data-id="${esc(o.id)}" data-orig="${esc(o.owner ?? '')}">${ownerOptions(o.owner)}</select></td>
      </tr>`).join('')
    : '<tr><td colspan="5" class="empty">这条作业**没有产出清单**（是审核功能上线前提交的）。<br/>需要提交人重新提交，补上要生成的清单才能审核通过。</td></tr>';
  const targetLabel = reqLevel === 'RR' ? 'IR' : reqLevel === 'IR' ? 'SR' : reqLevel === 'SR' ? 'AR' : '需求';

  openModal(`审核：${task.title}`, `
    <div class="gate-row">
      <span class="badge blue">待审核</span>
      <span class="muted">提交人 ${esc(task.createdBy ?? '—')} · 审核人 ${esc(task.reviewer ?? '（未指定，项目经理可代审）')}</span>
    </div>
    <h4 class="detail-h">将生成的 ${esc(targetLabel)}（通过后才落库）</h4>
    <table class="table compact">
      <thead><tr><th style="width:60px">层级</th><th>标题</th><th>详细说明</th><th>验收标准</th><th style="width:130px">责任人（可改）</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <label class="field"><span>审核意见（打回必填）</span><textarea id="rv-note" rows="3" placeholder="通过可不填；打回请说明要改什么"></textarea></label>
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>取消</button>
      <button type="button" class="btn-sm danger" id="rv-reject">打回</button>
      <button type="button" class="btn-primary" id="rv-approve">通过并生成 ${outputs.length} 条需求</button>
    </div>`, async () => {}, { wide: true });

  const act = async (decision) => {
    try {
      // 审核时改了责任人：先存回草稿清单，审核通过后落成需求就是新责任人
      if (decision === 'approve') {
        const selects = [...document.querySelectorAll('.rv-owner-edit')];
        if (selects.some((s) => s.dataset.orig !== undefined && s.value !== s.dataset.orig)) {
          const next = outputs.map((o) => {
            const sel = selects.find((s) => s.dataset.id === String(o.id));
            return { ...o, owner: sel && sel.value !== sel.dataset.orig ? (sel.value || null) : o.owner };
          });
          await api(`/api/tasks/${encodeURIComponent(taskId)}/outputs`, { method: 'PATCH', body: { outputs: next } });
        }
      }
      const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/review`, {
        method: 'POST',
        body: { decision, note: document.getElementById('rv-note')?.value?.trim() || null },
      });
      toast(decision === 'approve'
        ? `审核通过，已生成 ${r.created?.length ?? 0} 条需求`
        : '已打回，任务回到可编辑状态');
      document.getElementById('modal').close();
      route();
    } catch (e) {
      toast(e.message, true);
    }
  };
  document.getElementById('rv-approve')?.addEventListener('click', () => act('approve'));
  document.getElementById('rv-reject')?.addEventListener('click', () => act('reject'));
}

function renderKbJobProgress(el, st) {
  const p = st.progress ?? {};
  const dots = (st.chunks ?? []).map((c) => {
    const color = c.status === 'done' ? 'var(--green)' : c.status === 'failed' ? 'var(--red)' : c.status === 'running' ? 'var(--amber)' : 'var(--line-soft)';
    return `<span title="第${c.index}块 ${esc(c.title)}（${c.status}${c.count ? ` · ${c.count}条` : ''}）" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${color};margin-right:4px"></span>`;
  }).join('');
  el.innerHTML = `
    <div class="gate-row">
      <span class="badge ${st.status === 'done' ? 'ok' : st.status === 'failed' ? 'bad' : 'blue'}">${esc(st.status)}</span>
      <span class="muted">第 ${p.doneChunks ?? 0}/${p.totalChunks ?? 0} 块 · 已生成 ${p.totalItems ?? 0} 条 · ${Math.round((p.elapsedMs ?? 0) / 1000)}s</span>
    </div>
    <div style="margin:6px 0">${dots}</div>
    ${st.truncated ? '<p class="hint">文档较长，已按上限截断（最多 30 块 / 200 条）</p>' : ''}`;
}

function renderKbJobPreview(items, stillRunning = false) {
  const box = document.getElementById('kbgen-preview');
  if (!box) return;
  if (!items.length) { box.innerHTML = '<p class="muted small">还没有抽到条目…</p>'; return; }
  const rows = items.map((it, i) => `
    <tr data-row="${i}" ${it.duplicate ? 'class="dup"' : ''}>
      <td class="pick-col"><input type="checkbox" class="kbgen-pick" data-row="${i}" ${it.duplicate ? '' : 'checked'} /></td>
      <td><input class="kbgen-title" data-row="${i}" value="${esc(it.title)}" />
        <div class="muted small">第 ${it.chunk} 块「${esc(it.chunkTitle ?? '')}」${it.duplicate ? ' · <b>疑似重复</b>' : ''}</div></td>
      <td><select class="kbgen-type" data-row="${i}">${KB_TYPE_OPTIONS.map(([v, l]) => `<option value="${v}" ${it.type === v ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
      <td><textarea class="kbgen-content" data-row="${i}" rows="2">${esc(it.content)}</textarea></td>
    </tr>`).join('');
  box.innerHTML = `
    <div class="card-head" style="margin-top:10px">
      <h3>预览 <span class="muted">（${items.length} 条，重复默认不勾选）</span></h3>
      <button type="button" class="btn-primary" id="kbgen-import">${stillRunning ? `先导入已产出的 ${items.length} 条` : '确认导入'}</button>
    </div>
    ${stillRunning ? '<p class="hint">生成还在进行，后面几块还会继续产出条目；可以等全部完成再一次性导入。</p>' : ''}
    <table class="table compact kbgen-table">
      <thead><tr><th class="pick-col"></th><th>标题</th><th>类型</th><th>正文（可编辑）</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;

  document.getElementById('kbgen-import')?.addEventListener('click', async () => {
    const picked = [...document.querySelectorAll('.kbgen-pick:checked')].map((el) => Number(el.dataset.row));
    if (!picked.length) { toast('一条都没选', true); return; }
    const payload = picked.map((i) => ({
      title: document.querySelector(`.kbgen-title[data-row="${i}"]`)?.value ?? '',
      type: document.querySelector(`.kbgen-type[data-row="${i}"]`)?.value ?? 'standard',
      content: document.querySelector(`.kbgen-content[data-row="${i}"]`)?.value ?? '',
      source: items[i]?.source ?? null,
    }));
    try {
      const r = await api('/api/knowledge/import', {
        method: 'POST',
        body: { projectId: state.projectId, items: payload, fileName: items[0]?.source?.split('#')[0]?.replace('md:', '') ?? null },
      });
      toast(`已导入 ${r.created} 条${r.skipped.length ? `，跳过 ${r.skipped.length} 条` : ''}`);
      if (r.skipped.length) console.warn('跳过原因', r.skipped);
      document.getElementById('modal').close();
      state.kbBin = false;
      route();
    } catch (e) {
      toast(e.message, true);
    }
  });
}

async function openKnowledgeForm(item) {
  const types = [['standard', '规范标准'], ['code_fact', '代码事实'], ['lesson', '经验教训'], ['domain', '领域知识']];
  const typeOptions = types.map(([k, v]) => `<option value="${k}" ${item?.type === k ? 'selected' : ''}>${v}</option>`).join('');
  openModal(item ? `编辑知识：${item.title}` : '新建知识条目', `
    <label class="field"><span>标题</span><input name="title" value="${esc(item?.title ?? '')}" required /></label>
    <label class="field"><span>类型</span><select name="type">${typeOptions}</select></label>
    <label class="field"><span>标签（逗号分隔）</span><input name="tags" value="${esc((item?.tags ?? []).join(', '))}" /></label>
    <label class="field"><span>正文</span><textarea name="content" rows="10" required placeholder="可以直接写规范、经验、领域知识；智能体派活时会读到这里">${esc(item?.content ?? '')}</textarea></label>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">保存</button></div>`, async (form) => {
    const fd = new FormData(form);
    const body = {
      title: String(fd.get('title') ?? '').trim(),
      type: String(fd.get('type')),
      tags: String(fd.get('tags') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      content: String(fd.get('content') ?? ''),
      projectId: item?.projectId ?? state.projectId,
    };
    if (item) await api(`/api/knowledge/${encodeURIComponent(item.id)}`, { method: 'PATCH', body });
    else await api('/api/knowledge', { method: 'POST', body });
    toast(item ? '已保存' : '知识条目已创建');
  });
}

/** 知识：上传文件（前端读 base64，后端落盘） */
function openKnowledgeUpload() {
  const input = document.getElementById('kb-file');
  if (!input) return;
  input.value = '';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast('文件超过 5MB', true); return; }
    try {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
        reader.onerror = () => reject(new Error('读取文件失败'));
        reader.readAsDataURL(file);
      });
      await api('/api/knowledge/upload', {
        method: 'POST',
        body: {
          title: file.name.replace(/\.[^.]+$/, ''),
          fileName: file.name,
          mime: file.type || 'text/plain',
          dataBase64,
          type: 'standard',
          projectId: state.projectId,
        },
      });
      toast(`已上传：${file.name}`);
      route();
    } catch (e) {
      toast(e.message, true);
    }
  };
  input.click();
}

async function openKnowledgeView(id) {
  const { item } = await api(`/api/knowledge/${encodeURIComponent(id)}`);
  openModal(item.title, `
    <div class="detail-head"><span class="chip grey">${esc(item.type)}</span>
      <span class="muted small">${item.fileName ? `📎 ${esc(item.fileName)} · ${fmtBytes(item.fileSize)}` : '文本条目'}</span></div>
    <pre class="verify-tail" style="max-height:52vh">${esc(item.content ?? '')}</pre>
    <p class="hint">上传人：${esc(item.uploadedBy ?? '—')} · ${fmtTime(item.createdAt)}</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`, async () => {});
}

/** 技能：新建/编辑 */
async function openSkillForm(skill) {
  const all = ['fs', 'shell', 'git', 'lsp', 'web'];
  const checks = all.map((t) => `<label class="check-row"><input type="checkbox" name="tools" value="${t}" ${(skill?.tools ?? []).includes(t) ? 'checked' : ''} /><span class="mono">${t}</span></label>`).join('');
  openModal(skill ? `编辑技能：${skill.name}` : '新建技能', `
    <label class="field"><span>名称</span><input name="name" value="${esc(skill?.name ?? '')}" ${skill ? 'disabled' : 'required'} placeholder="小写字母/数字/连字符，如 review-security" /></label>
    <label class="field"><span>一句话说明</span><input name="description" value="${esc(skill?.description ?? '')}" placeholder="这个技能解决什么问题" /></label>
    <label class="field"><span>提示词</span><textarea name="prompt" rows="7" required placeholder="告诉智能体它是谁、守什么规矩、产出什么">${esc(skill?.prompt ?? '')}</textarea></label>
    <div class="field"><span>允许的工具</span><div class="check-list">${checks}</div></div>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">保存</button></div>`, async (form) => {
    const fd = new FormData(form);
    const body = {
      description: String(fd.get('description') ?? '').trim(),
      prompt: String(fd.get('prompt') ?? ''),
      tools: fd.getAll('tools').map(String),
    };
    if (skill) await api(`/api/skills/${encodeURIComponent(skill.name)}`, { method: 'PATCH', body });
    else await api('/api/skills', { method: 'POST', body: { ...body, name: String(fd.get('name') ?? '').trim() } });
    toast(skill ? '已保存' : '技能已创建');
  });
}

/** 新建需求：归属当前项目，层级/父需求按相邻层约束来选 */
/** 批量导入：下载模板 → 填 CSV → 上传解析 → 提交 */
/**
 * 派活：派给**项目团队成员**（1 人或多人，带角色标注），
 * 同时选一个智能体作为"讨论时调用的工具"。
 */
async function openAssignRequirement(reqId, title, level) {
  const [{ agents = [] }, { members = [] }, detail] = await Promise.all([
    api('/api/agents'),
    api(`/api/projects/${encodeURIComponent(state.projectId)}/members`).catch(() => ({ members: [] })),
    api(`/api/requirements/${encodeURIComponent(reqId)}/detail`).catch(() => null),
  ]);
  if (!members.length) { toast('项目还没有成员，先点顶栏 👥 加人', true); return; }

  const memberRows = members.map((m) => `
    <label class="check-row">
      <input type="checkbox" name="assignee" value="${esc(m.userName)}" />
      <span class="mono">${esc(m.userName)}</span>
      <span class="chip grey">${esc(m.roleLabel ?? m.role)}</span>
    </label>`).join('');
  const agentOptions = agents.filter((a) => a.enabled)
    .map((a) => `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.executorId)}${a.model ? ` · ${esc(a.model)}` : ''}</option>`).join('');

  // 按关联需求的层级告诉用户「这一步做完会产出什么」
  const req = { level, workflowStatus: detail?.requirement?.workflowStatus ?? null };
  const taskKind = arTaskKind(req);
  const STAGE_TEXT = {
    RR: '客户需求分析 → 先生成<b>客户需求分析文档</b>，再抽取 IR 清单（每条带详细说明）',
    IR: '系统设计 → 产出 <b>SR</b>（系统需求）',
    SR: '功能设计 → 产出 <b>AR</b>（分配需求：可独立测试验收的功能模块）',
    AR: taskKind === 'ar-code'
      ? 'AR 编码实现 → 按已审核的 <b>AR 软件实现设计文档</b>生成代码和测试用例代码；不产出需求'
      : 'AR 软件实现设计 → 只生成 <b>AR 软件实现设计文档</b>，不修改代码；不产出需求',
  };
  const plan = { text: STAGE_TEXT[req?.level] ?? '未知层级', next: null };

  openModal(`派活：${reqId}`, `
    <div class="gate-row"><span class="badge ${req?.level === 'AR' ? 'green' : 'blue'}">${esc(req?.level ?? '?')}</span>
      <span class="muted small">${plan.text}</span></div>
    <label class="field"><span>任务标题</span><input name="title" value="${esc(title)}" required /></label>
    <div class="field"><span>派给项目成员（可多选）</span><div class="check-list">${memberRows}</div></div>
    <label class="field"><span>讨论时调用的智能体</span>
      <select name="agentId" ${agentOptions ? 'required' : 'disabled'}>${agentOptions || '<option value="">（先去智能体页建一个）</option>'}</select></label>
    <label class="field"><span>工作目录（可选，平台验证要在这里跑测试）</span>
      <input name="workdir" placeholder="绝对路径，如 D:\\work\\my-repo；留空则不跑验证" /></label>
    <p class="hint">派发后成员会在「我的工作台」看到它，并能与智能体多轮讨论、反复修正，最后提交审核。</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">创建并派发</button></div>`, async (form) => {
    const fd = new FormData(form);
    const picked = fd.getAll('assignee').map(String);
    if (!picked.length) throw new Error('至少选一个成员');
    const { task } = await api('/api/tasks', {
      method: 'POST',
      body: {
        projectId: state.projectId,
        requirementId: reqId,
        kind: taskKind,
        title: String(fd.get('title')).trim(),
        agentId: String(fd.get('agentId') ?? '') || null,
        workdir: String(fd.get('workdir') ?? '').trim() || null,
        createdBy: state.user?.username,
      },
    });
    await api(`/api/tasks/${encodeURIComponent(task.id)}/assign`, {
      method: 'POST',
      body: { assignees: picked.map((userName) => ({ userName })) },
    });
    toast(`已派给 ${picked.length} 人，可在「我的工作台」讨论`);
  });
}

function openImportRequirements() {
  openModal('批量导入需求', `
    <p class="hint">1）先下载模板，按列填写：<b>层级, 父编号, 标题, 验收标准, 责任人</b><br/>
       2）保存为 CSV（Excel：文件 → 另存为 → CSV UTF-8）<br/>
       3）选文件上传，先预览再导入。父编号必须是库里已有或本批次更早的行。</p>
    <div class="row-actions">
      <a class="btn-sm" href="/api/requirements/import-template" download>⬇ 下载模板</a>
      <button type="button" class="btn-sm" data-act="import-pick">选择文件…</button>
    </div>
    <input type="file" id="import-file" accept=".csv,.txt,.tsv" hidden />
    <div id="import-preview" class="mt"></div>
    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>取消</button>
      <button type="button" class="btn-primary" id="import-submit" disabled>开始导入</button>
    </div>`, async () => {});

  const fileInput = document.getElementById('import-file');
  const preview = document.getElementById('import-preview');
  const submit = document.getElementById('import-submit');
  let rows = [];

  document.querySelector('[data-act="import-pick"]')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const text = await file.text();
    rows = parseRequirementCsv(text);
    if (!rows.length) {
      preview.innerHTML = '<div class="empty">没解析到数据行（检查表头是否为：层级,父编号,标题,验收标准,责任人）</div>';
      submit.disabled = true;
      return;
    }
    preview.innerHTML = `
      <div class="gate-row"><span class="badge ok">${rows.length} 行</span><span class="muted">预览前 8 行</span></div>
      <table class="table compact"><thead><tr><th>#</th><th>层级</th><th>父编号</th><th>标题</th><th>责任人</th></tr></thead><tbody>
        ${rows.slice(0, 8).map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.level)}</td><td class="mono">${esc(r.parentId ?? '')}</td><td>${esc(r.title)}</td><td>${esc(r.owner ?? '')}</td></tr>`).join('')}
      </tbody></table>`;
    submit.disabled = false;
  });

  submit?.addEventListener('click', async () => {
    submit.disabled = true;
    submit.textContent = '导入中…';
    try {
      const r = await api('/api/requirements/import', { method: 'POST', body: { projectId: state.projectId, rows } });
      const errs = (r.errors ?? []).map((e) => `<li>第 ${e.row} 行 ${esc(e.title)}：${esc(e.reason)}</li>`).join('');
      preview.innerHTML = `
        <div class="gate-row"><span class="badge ${r.errors.length ? 'bad' : 'ok'}">成功 ${r.ok} / ${r.total}</span></div>
        ${errs ? `<ul class="issues">${errs}</ul>` : '<div class="empty">全部导入成功</div>'}`;
      toast(`导入完成：成功 ${r.ok} 条${r.errors.length ? `，失败 ${r.errors.length} 条` : ''}`);
      setTimeout(() => { document.getElementById('modal').close(); route(); }, 1200);
    } catch (e) {
      toast(e.message, true);
      submit.disabled = false;
      submit.textContent = '开始导入';
    }
  });
}

/** 极简 CSV 解析：支持引号包裹与逗号/制表符分隔（模板就是这两种） */
function parseRequirementCsv(text) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!clean) return [];
  const lines = clean.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const delim = (lines[0].match(/\t/g) ?? []).length > (lines[0].match(/,/g) ?? []).length ? '\t' : ',';
  const split = (line) => {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = !quoted;
      } else if (ch === delim && !quoted) {
        out.push(cur); cur = '';
      } else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim());
  };
  const header = split(lines[0]).map((h) => h.replace(/\s/g, ''));
  const idx = (name) => header.findIndex((h) => h === name);
  const iLevel = idx('层级');
  const iParent = idx('父编号');
  const iTitle = idx('标题');
  const iAcc = idx('验收标准');
  const iOwner = idx('责任人');
  if (iLevel < 0 || iTitle < 0) return [];

  const rows = [];
  for (let n = 1; n < lines.length; n += 1) {
    const c = split(lines[n]);
    if (!c[iLevel] && !c[iTitle]) continue;
    rows.push({
      row: n + 1,
      level: String(c[iLevel] ?? '').toUpperCase(),
      parentId: iParent >= 0 ? (c[iParent] || null) : null,
      title: c[iTitle] ?? '',
      acceptance: iAcc >= 0 ? (c[iAcc] || null) : null,
      owner: iOwner >= 0 ? (c[iOwner] || null) : null,
    });
  }
  return rows;
}

async function openNewRequirement() {
  const data = await api(`/api/requirements?projectId=${encodeURIComponent(state.projectId)}`);
  const items = data.requirements ?? [];
  const byId = new Map(items.map((r) => [r.id, r]));
  const isLegacyRooted = (r) => {
    const seen = new Set();
    let cur = r;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (['CR', 'OR'].includes(cur.level)) return true;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return false;
  };
  const PARENT_OF = { RR: null, IR: 'RR', SR: 'IR', AR: 'SR' };
  const optionsFor = (level) => {
    const pl = PARENT_OF[level];
    if (!pl) return '<option value="">（RR 是入口需求，无父）</option>';
    const list = items.filter((r) => r.level === pl && !isLegacyRooted(r));
    return list.length
      ? list.map((r) => `<option value="${esc(r.id)}">${esc(r.id)} · ${esc(r.title)}</option>`).join('')
      : `<option value="">（暂无可用父级：先建 ${esc(pl)}）</option>`;
  };
  const levelOptions = ['RR', 'IR', 'SR', 'AR']
    .map((lv) => `<option value="${lv}">${lv}</option>`).join('');

  openModal(`新建需求 · ${state.projectId}`, `
    <label class="field"><span>层级</span>
      <select name="level" id="new-req-level">${levelOptions}</select></label>
    <label class="field"><span>父需求</span>
      <select name="parentId" id="new-req-parent">${optionsFor('RR')}</select></label>
    <label class="field"><span>标题</span><input name="title" required placeholder="一句话说清这条需求" /></label>
    <label class="field"><span>详细说明（可选；从上一环节分析文档补充标题）</span><textarea name="description" rows="3" placeholder="详细说明这条需求的目标、范围、边界与约束"></textarea></label>
    <label class="field"><span>验收标准（SR/AR 必填）</span><textarea name="acceptance" rows="2" placeholder="怎样算做对了：可执行的判据"></textarea></label>
    <p class="hint">需求归属当前项目（<b>${esc(state.projectId)}</b>）。新模型入口是 <b>RR 原始需求</b>，逐层为
        RR → IR → SR → AR；AR 是一个可独立测试验收的功能模块。旧 CR/OR 数据只读保留，不再用于新建。</p>
    <p class="hint">RR 只填一句话客户需求描述；多维度分析留给需求经理在「客户需求分析」作业中展开。一个 RR 可按客户需求澄清结果对应多条 IR。</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">创建</button></div>`, async (form) => {
    const fd = new FormData(form);
    const level = String(fd.get('level'));
    const parentId = String(fd.get('parentId') ?? '').trim() || null;
    await api('/api/requirements', {
      method: 'POST',
      body: {
        projectId: state.projectId,
        level,
        parentId,
        title: String(fd.get('title') ?? '').trim(),
        description: String(fd.get('description') ?? '').trim() || null,
        acceptance: String(fd.get('acceptance') ?? '').trim() || null,
      },
    });
    toast(`${level} 已创建`);
  });

  // 切层级时联动父需求下拉
  const levelSel = document.getElementById('new-req-level');
  const parentSel = document.getElementById('new-req-parent');
  levelSel?.addEventListener('change', () => {
    parentSel.innerHTML = optionsFor(levelSel.value);
  });
}

/** 把需求文档按来源分组：工作区文件按 filePath 各算一份，生成/手工文档按 docType 分组保留版本 */
function groupRequirementDocs(docs) {
  const all = docs ?? [];
  // 已经有任务工作区产出文档时，旧的历史模型生成文档不再重复展示（仍保留在库里可追溯）
  const hasWorkspaceFiles = all.some((d) => d.sourceKind === 'workspace-file' || d.filePath);
  const visible = hasWorkspaceFiles ? all.filter((d) => d.sourceKind !== 'generated') : all;
  const groups = new Map();
  for (const d of visible) {
    const key = d.filePath ? `file:${d.filePath}` : `${d.sourceKind ?? 'generated'}:${d.docType ?? ''}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key, filePath: d.filePath ?? null, docType: d.docType ?? null,
        sourceKind: d.sourceKind ?? null, title: d.title ?? d.filePath ?? '文档',
        latest: d, versions: [],
      });
    }
    groups.get(key).versions.push(d);
  }
  return [...groups.values()].map((g) => {
    g.versions.sort((a, b) => b.version - a.version);
    g.latest = g.versions[0];
    g.title = g.latest.title ?? g.filePath ?? g.docType ?? '文档';
    return g;
  });
}

async function openRequirementDetail(id) {
  const d = await api(`/api/requirements/${encodeURIComponent(id)}/detail`);
  const r = d.requirement ?? {};
  // 本层文档：多版本，能看差异
  const docData = await api(`/api/requirements/${encodeURIComponent(id)}/docs`).catch(() => ({ docs: [] }));
  const docGroups = groupRequirementDocs(docData.docs ?? []);
  const docLabel = docGroups.length ? `（${docGroups.length} 份）` : '（还没有）';
  const docsHtml = docGroups.length
    ? docGroups.map((g, gi) => `<div class="doc-box" data-doc-group="${gi}">
        <div class="doc-bar">
          <b>${esc(g.title)}</b>
          ${g.filePath ? `<span class="mono small muted">${esc(g.filePath)}</span>` : `<span class="chip grey">${esc(g.sourceKind ?? 'generated')}</span>`}
          ${g.versions.length > 1 ? `<select class="doc-version-select" data-group="${gi}">${g.versions.map((v, vi) => `<option value="${v.version}" ${vi === 0 ? 'selected' : ''}>v${v.version} · ${fmtTime(v.createdAt)}</option>`).join('')}</select><button class="btn-sm doc-diff-btn" data-group="${gi}">查看差异</button>` : ''}
          <span class="muted small">${esc(g.latest.summary ?? '')}</span>
        </div>
        <pre class="doc-content" data-doc-content="${gi}">${esc(g.latest.content)}</pre>
      </div>`).join('')
    : `<div class="empty small">这一层还没有文档。去「讨论」里聊几轮后生成，或在这里手工录入一份。
        <div class="row-actions" style="margin-top:8px"><button class="btn-sm" data-act="doc-manual" data-id="${esc(id)}">手工录入</button></div></div>`;
  const kv = (k, v) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`;

  const pathHtml = (d.path ?? []).map((p) => `<span class="chip grey mono" title="${esc(p.title)}">${esc(p.id)}</span>`).join('<span class="muted"> → </span>');
  const childrenHtml = (d.children ?? []).length
    ? (d.children ?? []).map((c) => `<div class="detail-item"><span class="lv lv-${esc(c.level)}">${esc(c.level)}</span>
        <span class="mono">${esc(c.id)}</span><span>${esc(c.title)}</span>
        <span class="chip ${c.workflowStatus === 'done' ? 'green' : 'grey'}">${esc(c.workflowLabel ?? PHASE_LABEL[c.phase] ?? '讨论')}</span></div>`).join('')
    : '<div class="empty small">没有子需求</div>';

  const relatedHtml = (d.related ?? []).length
    ? (d.related ?? []).map((x) => `<div class="detail-item"><span class="lv lv-${esc(x.level)}">${esc(x.level)}</span>
        <span class="mono">${esc(x.id)}</span><span>${esc(x.title)}</span><span class="chip grey">${esc(x.kind)}</span></div>`).join('')
    : '<div class="empty small">没有横向关联</div>';

  const tasksHtml = (d.tasks ?? []).length
    ? `<table class="table compact"><thead><tr><th>任务</th><th>状态</th><th>执行器</th><th>最近运行</th><th>时间</th></tr></thead><tbody>
        ${(d.tasks ?? []).map((t) => `<tr>
          <td>${esc(t.title)}</td>
          <td><span class="chip ${t.state === 'review' ? 'blue' : t.state === 'failed' ? 'red' : 'grey'}">${esc(TASK_STATE_LABEL[t.state] ?? t.state)}</span></td>
          <td class="mono">${esc(t.executorId ?? '—')}</td>
          <td class="mono muted">${t.run ? `exit ${esc(t.run.exitCode)}${t.run.summary ? ` · ${esc(t.run.summary)}` : ''}` : '—'}</td>
          <td class="muted">${fmtTime(t.createdAt)}</td>
        </tr>`).join('')}</tbody></table>`
    : '<div class="empty small">还没有派过作业</div>';

  const commentsHtml = (d.comments ?? []).length
    ? `<ul class="comment-list">${(d.comments ?? []).map((c) => `<li>
        <div class="c-head"><b>${esc(c.author ?? '—')}</b><span class="muted">${fmtTime(c.at)}</span>
          ${c.role === 'system' ? '<span class="chip grey">系统</span>' : ''}</div>
        <div class="c-body">${esc(c.body)}</div></li>`).join('')}</ul>`
    : '<div class="empty small">没有讨论记录</div>';

  const releasesHtml = (d.releases ?? []).length
    ? (d.releases ?? []).map((x) => `<span class="chip ${x.status === 'released' ? 'green' : 'amber'}">${esc(x.version)} · ${esc(x.status)}</span>`).join(' ')
    : '<span class="muted">尚未进入任何发布单</span>';

  const body = `
    <div class="detail-head">
      <span class="lv lv-${esc(r.level)}">${esc(r.level)}</span>
      <b class="mono">${esc(r.id)}</b>
      <span>${esc(r.title)}</span>
      ${r.deletedAt ? '<span class="chip red">已删除</span>' : ''}
    </div>
    <div class="detail-path">上游链路：${pathHtml || '<span class="muted">（顶层）</span>'}</div>
    <table class="table compact"><tbody>
      ${kv('状态', `<span class="state">${esc(r.workflowLabel ?? PHASE_LABEL[r.phase] ?? '讨论')}</span>`)}
      ${kv('责任人', r.owner ? `<b>${esc(r.owner)}</b>` : '<span class="muted">未指派</span>')}
      ${kv('详细说明', r.description ? `<div class="detail-design">${esc(r.description)}</div>` : '<span class="muted">未填写</span>')}
      ${kv('验收标准', r.acceptance ? esc(r.acceptance) : '<span class="muted">未填写</span>')}
      ${kv('设计说明', r.design ? `<div class="detail-design">${esc(r.design)}</div>` : '<span class="muted">未填写</span>')}
      ${kv('创建 / 更新', `${fmtTime(r.createdAt)}${r.updatedAt ? ` · ${fmtTime(r.updatedAt)}` : ''}`)}
      ${kv('涉及发布', releasesHtml)}
      ${kv('统计', `子需求 ${esc(d.stats?.children ?? 0)} · 关联 ${esc(d.stats?.related ?? 0)} · 作业 ${esc(d.stats?.tasks ?? 0)}（完成 ${esc(d.stats?.completedTasks ?? 0)} / 失败 ${esc(d.stats?.failedTasks ?? 0)}）· 讨论 ${esc(d.stats?.comments ?? 0)}`)}
    </tbody></table>

    <h4 class="detail-h">下游分解</h4>${childrenHtml}
    <h4 class="detail-h">横向关联</h4>${relatedHtml}
    <h4 class="detail-h">作业过程</h4>${tasksHtml}
    <h4 class="detail-h">本层文档 <span class="muted small">${docLabel}</span></h4>${docsHtml}
    <h4 class="detail-h">讨论与留痕</h4>${commentsHtml}

    <div class="modal-actions">
      <button type="button" class="btn-sm" data-close>关闭</button>
      <button type="button" class="btn-sm" data-act="req-edit" data-id="${esc(r.id)}">编辑</button>
      ${r.level === 'AR' && r.workflowStatus === 'testing' ? `<button type="button" class="btn-sm btn-primary" data-act="test-passed" data-id="${esc(r.id)}">测试通过</button>` : ''}
      ${r.deletedAt ? '' : `<button type="button" class="btn-sm" data-act="req-delete" data-id="${esc(r.id)}">删除</button>`}
    </div>`;

  openModal(`需求明细：${r.id}`, body, async () => {}, { wide: true });

  // 文档区交互：切版本 / 看差异
  document.querySelectorAll('.doc-version-select').forEach((sel) => {
    sel.addEventListener('change', () => {
      const gi = Number(sel.dataset.group);
      const g = docGroups[gi];
      const doc = g?.versions.find((x) => String(x.version) === String(sel.value));
      const el = document.querySelector(`[data-doc-content="${gi}"]`);
      if (doc && el) el.textContent = doc.content;
    });
  });
  document.querySelectorAll('.doc-diff-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const gi = Number(btn.dataset.group);
      const g = docGroups[gi];
      const sel = document.querySelector(`.doc-version-select[data-group="${gi}"]`);
      const to = Number(sel?.value ?? g?.latest.version ?? 0);
      const from = g?.versions.find((v) => v.version < to)?.version;
      if (!to) { toast('还没有文档', true); return; }
      try {
        const diff = await api(`/api/requirements/${encodeURIComponent(id)}/docs/diff?to=${to}${from ? `&from=${from}` : ''}`);
        const rows = (diff.lines ?? []).map((l) => `<div class="diff-line diff-${l.type}">${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '} ${esc(l.text)}</div>`).join('');
        openModal(`文档差异：v${diff.fromVersion ?? '（首版）'} → v${diff.toVersion}`, `
          <div class="gate-row">
            <span class="badge ok">+${diff.counts.add ?? 0}</span>
            <span class="badge bad">-${diff.counts.del ?? 0}</span>
            <span class="muted">${esc(diff.summary ?? '')}</span>
          </div>
          <pre class="diff-view">${rows || '<div class="empty small">两版完全一致</div>'}</pre>
          <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`,
          async () => {}, { wide: true });
      } catch (e) { toast(e.message, true); }
    });
  });
}

/** 编辑：标题 / 验收标准 / 责任人 / 设计说明 */
async function openRequirementEdit(id) {
  const d = await api(`/api/requirements/${encodeURIComponent(id)}/detail`);
  const r = d.requirement ?? {};
  openModal(`编辑 ${r.id}`, `
    <label class="field"><span>标题</span><input name="title" value="${esc(r.title)}" required /></label>
    <label class="field"><span>详细说明</span><textarea name="description" rows="4" placeholder="来自上一环节分析文档的详细说明">${esc(r.description ?? '')}</textarea></label>
    <label class="field"><span>验收标准</span><textarea name="acceptance" rows="2">${esc(r.acceptance ?? '')}</textarea></label>
    <label class="field"><span>责任人</span><input name="owner" value="${esc(r.owner ?? '')}" placeholder="如 zhang.san" /></label>
    <label class="field"><span>设计说明</span><textarea name="design" rows="4" placeholder="方案要点、影响面、回滚思路">${esc(r.design ?? '')}</textarea></label>
    <p class="hint">保存会写一条变更留痕（谁改了哪些字段），用于追溯。</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">保存</button></div>`, async (form) => {
    const fd = new FormData(form);
    const body = {};
    for (const k of ['title', 'description', 'acceptance', 'owner', 'design']) body[k] = String(fd.get(k) ?? '');
    await api(`/api/requirements/${encodeURIComponent(id)}`, { method: 'PATCH', body });
    toast('已保存（含变更留痕）');
  });
}

async function openRequirementDelete(id) {
  const pv = await api(`/api/requirements/${encodeURIComponent(id)}/delete-preview`);
  const desc = pv.descendants ?? [];
  const list = desc.length
    ? desc.map((d) => `<li><span class="lv lv-${esc(d.level)}">${esc(d.level)}</span> <span class="mono">${esc(d.id)}</span> ${esc(d.title)}</li>`).join('')
    : '<li class="muted">没有子需求</li>';

  if (pv.blocked) {
    openModal(`不能删除 ${id}`, `<div class="gate-row"><span class="badge bad">blocked</span><span class="muted">${esc(pv.blocked)}</span></div>
      <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`, async () => {});
    return;
  }

  openModal(`删除 ${id}`, `
    <p>将<b>级联删除</b>以下 <b>${desc.length}</b> 条子需求${(pv.tasks ?? []).length ? `，并取消 <b>${pv.tasks.length}</b> 个未完成作业` : ''}：</p>
    <ul class="issues" style="max-height:30vh;overflow:auto">${list}</ul>
    <p class="hint">软删除：从需求树上移除，但评论、作业记录与历史都保留，明细仍可查。</p>
    <label class="field"><span>删除原因（可选）</span><input name="reason" placeholder="如：需求撤销 / 重复" /></label>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">确认删除（含子需求）</button></div>`, async (form) => {
    const reason = String(new FormData(form).get('reason') ?? '').trim();
    const r = await api(`/api/requirements/${encodeURIComponent(id)}`, { method: 'DELETE', body: { reason } });
    toast(`已删除 ${r.deleted?.length ?? 1} 条需求${r.tasksCancelled ? `，取消 ${r.tasksCancelled} 个作业` : ''}`);
  });
}

async function openRelate(srcId, level) {
  const data = await api(`/api/requirements?projectId=${encodeURIComponent(state.projectId)}`);
  const items = data.requirements ?? [];
  const byId = new Map(items.map((r) => [r.id, r]));
  const isLegacyRooted = (r) => {
    const seen = new Set();
    let cur = r;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (['CR', 'OR'].includes(cur.level)) return true;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return false;
  };
  const PAIRS = { RR: ['IR'], IR: ['RR', 'SR'], SR: ['IR', 'AR'], AR: ['SR'] };
  const targets = (PAIRS[level] ?? []);
  if (!targets.length) { toast('顶层需求没有可关联的相邻层', true); return; }

  const options = targets.map((lv) => {
    const list = items.filter((r) => r.level === lv && !isLegacyRooted(r));
    if (!list.length) return '';
    return `<optgroup label="${esc(lv)}">${list.map((r) => `<option value="${esc(r.id)}">${esc(r.id)} · ${esc(r.title)}</option>`).join('')}</optgroup>`;
  }).join('');

  openModal(`关联：${srcId}`, `
    <label class="field"><span>关联到（相邻层）</span><select name="to" required>${options}</select></label>
    <p class="hint">父需求表达"从属"；关联表达"服务/支撑"——一个 ${esc(level)} 可以关联多个相邻层需求。</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">建立关联</button></div>`, async (form) => {
    const to = String(new FormData(form).get('to') ?? '');
    const r = await api(`/api/requirements/${encodeURIComponent(srcId)}/links`, { method: 'POST', body: { to, kind: 'derives' } });
    toast(r.created ? `已关联 ${to}` : `已存在关联 ${to}`);
  });
}

/**
 * 交互式作业：与智能体多轮讨论，反复修正，最后提交审核。
 * 一轮 = 一条 user 消息 + 一条 agent 回复；历史会一起带给智能体。
 */
async function renderConversation() {
  const taskId = state.routeQuery?.get('task');
  if (!taskId) return '<div class="card"><div class="empty">缺少任务参数：请从作业看板或工作台点「讨论」进入</div></div>';
  const [{ task }, { agents = [] }, { skills = [] }] = await Promise.all([
    api(`/api/tasks/${encodeURIComponent(taskId)}`),
    api('/api/agents').catch(() => ({ agents: [] })),
    api('/api/skills').catch(() => ({ skills: [] })),
  ]);
  state.convTaskId = taskId;
  state.convReqId = task.requirementId ?? null;
  state.convTaskKind = task.kind ?? null;
  state.convStageShown = false;
  // 直接在渲染时把环节定下来（横幅要立刻显示，不能等会话加载完）
  const STAGE_META = {
    RR: ['客户需求分析', '生成客户需求分析文档，并可抽取 IR 清单（每条带详细说明）', 'red'],
    IR: ['系统设计', '只产出 SR（系统需求）', 'amber'],
    SR: ['功能设计', '只产出 AR（分配需求：可独立测试验收的功能模块）', 'blue'],
  };
  const AR_STAGE_META = {
    'ar-design': ['AR 软件实现设计', '只生成 AR 软件实现设计文档，不修改代码', 'blue'],
    'ar-code': ['AR 编码实现', '按已审核的 AR 软件实现设计文档生成代码和测试用例代码', 'green'],
  };
  let stageLevel = null;
  if (task.requirementId) {
    const detail = await api(`/api/requirements/${encodeURIComponent(task.requirementId)}/detail`).catch(() => null);
    stageLevel = detail?.requirement?.level ?? null;
  }
  state.convStageLevel = stageLevel;
  const noListStage = stageLevel === 'AR';
  const docTabLabel = stageLevel === 'RR'
    ? '客户需求分析文档'
    : stageLevel === 'AR'
    ? (task.kind === 'ar-code' ? '代码变更' : task.kind === 'ar-design' ? 'AR 软件实现设计文档' : 'AR 设计文档')
      : '本层文档';
  const sm = stageLevel === 'AR'
    ? (AR_STAGE_META[task.kind] ?? ['AR 设计与编码实现', '先写 AR 设计文档，再按文档实现代码并自验证', 'green'])
    : STAGE_META[stageLevel];
  const stageHtml = sm
    ? `<div class="stage-banner tone-${sm[2]}"><b>${esc(stageLevel)} 环节：${esc(sm[0])}</b><span>${esc(sm[1])}</span></div>`
    : '<div class="stage-banner"><b>未关联需求</b><span>这条作业没有挂需求，产出层级不受限制</span></div>';
  const agentOptions = agents.filter((a) => a.enabled)
    .map((a) => `<option value="${esc(a.id)}" title="默认技能：${esc((a.skills ?? []).join('、') || '未配置')}" ${a.id === task.agentId ? 'selected' : ''}>${esc(a.name)} · ${esc(a.executorId)}${a.model ? ` · ${esc(a.model)}` : ''}${(a.skills ?? []).length ? ` · 技能:${a.skills.join('、')}` : ''}</option>`)
    .join('');
  const selectedAgent = agents.find((a) => a.id === task.agentId);
  const defaultSkillsText = (selectedAgent?.skills ?? []).join('、') || '未配置';
  const skillOptions = skills.map((s) => `<option value="${esc(s.name)}" title="${esc(s.description ?? '')}">${esc(s.name)}</option>`).join('');
  const assigneeText = (state.convAssignees ?? []).map((a) => `${a.userName}（${a.roleLabel ?? a.role ?? '成员'}）`).join('、') || '未派发';

  return `
    <div class="card conv-card">
      <div class="card-head">
        <h3>讨论作业 · ${esc(task.title)}</h3>
        <span class="row-actions">
          <button class="btn-sm" data-act="conv-back">← 返回</button>
        </span>
      </div>
      ${stageHtml}
      <div class="conv-toolbar">
        <label class="conv-field"><span>智能体</span>
          <select id="conv-agent">${agentOptions || '<option value="">（先去智能体页建一个）</option>'}</select>
        </label>
        <span class="conv-meta">需求：<b class="mono">${esc(state.convReqCode ?? task.requirementId?.split('~').pop() ?? '—')}</b></span>
        <span class="conv-meta">负责人：<b id="conv-hint">${esc(assigneeText)}</b></span>
        <span class="conv-meta">工作目录：<span class="mono small">${esc(task.worktreePath ?? task.workdir ?? '（未设置）')}</span></span>
        ${task.worktreePath
          ? `<span class="conv-meta">工作树：<b class="mono small">${esc(task.worktreeBranch ?? '—')}</b> · 隔离执行</span>`
          : (task.workspaceMode === 'worktree'
            ? '<span class="conv-meta">工作树：<b>首次执行时创建</b></span>'
            : '<span class="conv-meta">工作区：<b>共享目录</b></span>')}
        <span class="conv-meta">默认技能：<b id="conv-agent-skills">${esc(defaultSkillsText)}</b></span>
        <span class="conv-meta">本需求历史：<select id="conv-hist" class="conv-hist-sel"><option value="">加载中…</option></select></span>
      </div>
      <div class="conv-layout">
        <div class="conv-main">
          <div class="conv" id="conv-box"><div class="loading">加载会话…</div></div>
          <div class="conv-input">
            <textarea id="conv-text" rows="3" placeholder="说你要什么：先给方案 / 改这里 / 补验收标准…（Ctrl+Enter 发送）"></textarea>
            <div class="row-actions">
              <button type="button" class="btn-primary" id="conv-send">发送给智能体</button>
              <button type="button" class="btn-sm" id="conv-submit">提交审核</button>
            </div>
          </div>
        </div>
        <aside class="conv-side">
          <div class="conv-tabs">
            ${noListStage ? '' : '<button type="button" class="conv-tab active" data-tab="list">产出清单</button>'}
            <button type="button" class="conv-tab ${noListStage ? 'active' : ''}" data-tab="doc">${esc(docTabLabel)}</button>
          </div>
          ${noListStage ? '' : `<div class="conv-pane" id="pane-list">
            <div class="conv-out-head">
              <span class="row-actions">
                <button type="button" class="btn-sm" id="conv-extract" title="从讨论里抽取清单">抽取</button>
                <button type="button" class="btn-sm" id="conv-add-row" title="手工加一条">＋</button>
              </span>
            </div>
            <p class="hint small" id="conv-out-hint">讨论/生成文档后点「抽取」；每条都要填写来自当前分析文档的详细说明，并指定责任人。</p>
            <div class="conv-out-list" id="conv-out-list"></div>
          </div>`}
          <div class="conv-pane" id="pane-doc"${noListStage ? '' : ' style="display:none"'}>
            <div class="conv-out-head">
              <span class="row-actions">
          <button type="button" class="btn-sm" id="conv-doc-gen" title="${state.convTaskKind === 'ar-code' ? '根据本次代码差异生成代码变更说明' : '采集任务工作目录里的 Markdown 文档；没有文件时按讨论生成'}">${state.convTaskKind === 'ar-code' ? '生成代码变更说明' : '采集 / 生成文档'}</button>
              </span>
            </div>
            <div class="conv-doc-body" id="conv-doc-body"><div class="empty small">还没有文档。讨论几轮后点「生成」。</div></div>
            <p class="hint small" id="conv-doc-status">要把某段改掉，直接在左边说「把待确认里的 XX 改成 YY」——智能体已经能看到这份文档。</p>
          </div>
          <details class="conv-skills-wrap">
            <summary>本轮技能</summary>
            <select id="conv-skills" multiple size="6">${skillOptions}</select>
          </details>
        </aside>
      </div>
    </div>`;
}

async function afterRenderConversation() {
  const taskId = state.convTaskId;
  if (!taskId) return;
  let busy = false;
  const noListStage = state.convStageLevel === 'AR';
  if (noListStage) state.convOutputs = [];

  const renderConv = (messages, extra = '') => {
    const el = document.getElementById('conv-box');
    if (!el) return;
    const list = (messages ?? []).map((m) => `
      <div class="conv-msg ${esc(m.role)}">
        <div class="conv-head"><b>${esc(m.role === 'user' ? (m.author ?? '我') : m.role === 'agent' ? (m.author ?? '智能体') : '系统')}</b><span class="muted">${fmtTime(m.at)}</span></div>
        <div class="conv-body">${esc(m.content)}</div>
      </div>`).join('');
    el.innerHTML = `${list || '<div class="empty small">还没有讨论，先说一句你要什么</div>'}${extra}`;
    el.scrollTop = el.scrollHeight;
  };

  const LIVE_STAGE = { discussing: '讨论', document: '生成文档', extract: '抽取清单', submit: '提交审核' };
  const livePanel = (live) => {
    const stage = live.stage ? (LIVE_STAGE[live.stage] ?? live.stage) : '';
    const lines = (live.lines ?? []).map((l) => `[${l.stream}] ${l.text}`).join('\n').slice(-4000);
    return `<div id="conv-live">
      <div class="loading" id="conv-progress">智能体工作中${stage ? ` · ${esc(stage)}` : ''}… ${Math.round((live.elapsedMs ?? 0) / 1000)}s（已产出 ${(live.lines ?? []).length} 行）</div>
      <pre class="conv-stream" id="conv-stream">${esc(lines)}</pre>
    </div>`;
  };
  let liveTimer = null;
  const stopLivePoll = () => {
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  };
  const startLivePoll = () => {
    stopLivePoll();
    liveTimer = setInterval(async () => {
      if (!document.getElementById('conv-box')) { stopLivePoll(); return; }
      try {
        const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/messages`);
        const live = r.liveTurn;
        if (live && live.status === 'running') {
          const box = document.getElementById('conv-live');
          if (box) box.outerHTML = livePanel(live);
          else renderConv(r.messages ?? [], livePanel(live));
        } else {
          stopLivePoll();
          renderConv(r.messages ?? []);
        }
        state.convAssignees = r.assignees ?? state.convAssignees;
      } catch { /* 单次轮询失败忽略，下一轮再试 */ }
    }, 1500);
  };

  const load = async () => {
    const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/messages`);
    const live = r.liveTurn;
    renderConv(r.messages ?? [], live && live.status === 'running' ? livePanel(live) : '');
    if (live && live.status === 'running') startLivePoll(); else stopLivePoll();
    state.convAssignees = r.assignees ?? [];
    const hint = document.getElementById('conv-hint');
    if (hint) hint.textContent = (r.assignees ?? []).map((a) => `${a.userName}（${a.roleLabel ?? a.role ?? '成员'}）`).join('、') || '未派发';
  };

  // 换智能体：只影响接下来的对话，已经产生的消息不动
  document.getElementById('conv-agent')?.addEventListener('change', async (e) => {
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH', body: { agentId: e.target.value } });
      const picked = agents.find((a) => a.id === e.target.value);
      const label = document.getElementById('conv-agent-skills');
      if (label) label.textContent = (picked?.skills ?? []).join('、') || '未配置';
      toast('已切换智能体');
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('conv-text')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('conv-send')?.click();
    }
  });

  document.getElementById('conv-send')?.addEventListener('click', async () => {
    if (busy) return;
    const ta = document.getElementById('conv-text');
    const text = String(ta?.value ?? '').trim();
    if (!text) { toast('先写点内容', true); return; }
    busy = true;
    stopLivePoll();
    const btn = document.getElementById('conv-send');
    btn.disabled = true;
    btn.textContent = '智能体工作中…';
    renderConv([], '<div class="loading" id="conv-progress">已提交，智能体正在工作（可能 2–4 分钟）…</div><pre class="conv-stream" id="conv-stream"></pre>');
    try {
      const pickedSkills = [...(document.getElementById('conv-skills')?.selectedOptions ?? [])].map((o) => o.value);
      const started = await api(`/api/tasks/${encodeURIComponent(taskId)}/turns`, { method: 'POST', body: { content: text, skills: pickedSkills } });
      ta.value = '';
      let done = false;
      while (!done) {
        await new Promise((r) => setTimeout(r, 1500));
        const st = await api(`/api/tasks/${encodeURIComponent(taskId)}/turns/${encodeURIComponent(started.turnId)}`);
        const stream = document.getElementById('conv-stream');
        if (stream) {
          stream.textContent = (st.lines ?? []).map((l) => `[${l.stream}] ${l.text}`).join('\n').slice(-4000);
          stream.scrollTop = stream.scrollHeight;
        }
        const prog = document.getElementById('conv-progress');
        if (prog) {
          prog.textContent = st.status === 'running'
            ? `智能体工作中… ${Math.round((st.elapsedMs ?? 0) / 1000)}s（已产出 ${(st.lines ?? []).length} 行）`
            : '正在收尾…';
        }
        if (st.status !== 'running') {
          done = true;
          if (st.messages) renderConv(st.messages);
          else await load();
          // 每轮回复后自动抽取清单；AR 只产代码，不抽清单
          if (!noListStage && st.ok !== false && st.status !== 'failed') await extractOutputs(true);
          if (st.status === 'failed') toast(`本轮失败：${st.error ?? '未知错误'}`, true);
          else if (st.ok === false) toast('本轮调用失败，详见系统消息', true);
        }
      }
    } catch (e) {
      toast(e.message, true);
      await load();
    } finally {
      busy = false;
      btn.disabled = false;
      btn.textContent = '发送给智能体';
    }
  });

  document.getElementById('conv-submit')?.addEventListener('click', async () => {
    // 提交前先把当前编辑的清单存下来，避免"改了责任人但没保存"就提交
    if (!noListStage && (state.convOutputs ?? []).length) {
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}/outputs`, {
          method: 'PATCH', body: { outputs: state.convOutputs },
        });
      } catch (e) {
        toast(`清单保存失败：${e.message}`, true);
        return;
      }
    }
    await openSubmitReview(taskId);
  });

  /* ---------- 产出清单：表格 + 责任人 ---------- */

  const { members = [] } = await api(`/api/projects/${encodeURIComponent(state.projectId)}/members`).catch(() => ({ members: [] }));
  const memberOptions = members.map((m) => `<option value="${esc(m.userName)}">${esc(m.userName)}（${esc(m.roleLabel ?? m.role)}）</option>`).join('');

  const renderOutputs = (outputs) => {
    const box = document.getElementById('conv-out-list');
    if (!box) return;
    state.convOutputs = outputs ?? [];
    if (!state.convOutputs.length) {
      box.innerHTML = '<div class="empty small">还没有清单。讨论几轮后点「抽取」，或点 ＋ 手工加。</div>';
      return;
    }
    box.innerHTML = `
      <table class="table compact out-table">
        <thead><tr><th>层级</th><th>标题 / 详细说明 / 验收标准</th><th>责任人</th><th></th></tr></thead>
        <tbody>${state.convOutputs.map((o, i) => `
          <tr data-idx="${i}">
            <td><span class="lv lv-${esc(o.level)}">${esc(o.level)}</span></td>
            <td>
              <input class="out-title" data-idx="${i}" value="${esc(o.title)}" placeholder="标题" />
              <textarea class="out-desc" data-idx="${i}" rows="2" placeholder="详细说明（来自当前分析文档）">${esc(o.description ?? '')}</textarea>
              <input class="out-acc" data-idx="${i}" value="${esc(o.acceptance ?? '')}" placeholder="${o.level === 'IR' ? '职责边界（IR 可选）' : '验收标准（必填）'}" />
            </td>
            <td>
              <select class="out-owner" data-idx="${i}">
                <option value="">（未指定）</option>
                ${memberOptions.replace(`value="${esc(o.owner ?? '')}"`, `value="${esc(o.owner ?? '')}" selected`)}
              </select>
            </td>
            <td><button type="button" class="btn-sm" data-out-del="${i}" title="删除这一条">✕</button></td>
          </tr>`).join('')}</tbody>
      </table>
      <div class="row-actions" style="margin-top:6px">
        <button type="button" class="btn-sm" id="conv-out-save" title="只是暂存，防止改动丢失；正式提交请点下方的「提交审核」">暂存清单</button>
      </div>`;

    box.querySelectorAll('.out-title, .out-desc, .out-acc').forEach((el) => {
      el.addEventListener('input', () => {
        const i = Number(el.dataset.idx);
        const field = el.classList.contains('out-title') ? 'title'
          : el.classList.contains('out-desc') ? 'description' : 'acceptance';
        state.convOutputs[i][field] = el.value;
      });
    });
    box.querySelectorAll('.out-owner').forEach((el) => {
      el.addEventListener('change', () => { state.convOutputs[Number(el.dataset.idx)].owner = el.value; });
    });
    box.querySelectorAll('[data-out-del]').forEach((el) => {
      el.addEventListener('click', () => {
        state.convOutputs.splice(Number(el.dataset.outDel), 1);
        renderOutputs(state.convOutputs);
      });
    });
    document.getElementById('conv-out-save')?.addEventListener('click', () => saveOutputs());
  };

  const saveOutputs = async () => {
    try {
      const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/outputs`, { method: 'PATCH', body: { outputs: state.convOutputs ?? [] } });
      renderOutputs(r.outputs);
      toast('清单已保存');
    } catch (e) { toast(e.message, true); }
  };

  const extractOutputs = async (silent = false) => {
    const hint = document.getElementById('conv-out-hint');
    if (noListStage) {
    if (hint) hint.textContent = state.convTaskKind === 'ar-code'
      ? 'AR 编码阶段只生成代码和测试用例代码；代码变更说明由平台根据代码差异生成'
      : 'AR 功能设计阶段只生成 AR 软件实现设计文档，不修改代码';
      return;
    }
    const lv = state.convStageLevel ?? '';
    if (hint) hint.textContent = '正在从讨论里抽取清单（约 30–90 秒）…';
    try {
      const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/extract-outputs`, { method: 'POST', body: { save: true } });
      if (r.outputs) renderOutputs(r.outputs);
      else if (r.items?.length) renderOutputs(r.items);
      if (hint) {
        hint.textContent = r.ok
          ? `已抽取 ${(r.outputs ?? r.items ?? []).length} 条${r.errors?.length ? `，${r.errors.length} 条被丢弃` : ''}。请指定责任人后提交审核。`
          : `抽取失败：${(r.errors ?? []).join('；') || '模型没有返回可用清单'}`;
      }
      if (!silent && r.ok) toast(`抽取出 ${(r.outputs ?? r.items ?? []).length} 条`);
    } catch (e) {
      if (hint) hint.textContent = `抽取失败：${e.message}`;
      if (!silent) toast(e.message, true);
    }
  };

  document.getElementById('conv-extract')?.addEventListener('click', () => extractOutputs(false));
  document.getElementById('conv-add-row')?.addEventListener('click', () => {
    const lv = state.convStageLevel ?? 'SR';
    state.convOutputs = [...(state.convOutputs ?? []), { level: lv, title: '', description: '', acceptance: '', owner: '' }];
    renderOutputs(state.convOutputs);
  });

  // 进页面先读已有草稿
  const existing = await api(`/api/tasks/${encodeURIComponent(taskId)}/outputs`).catch(() => ({ outputs: [] }));
  renderOutputs(existing.outputs ?? []);

  /* ---------- 本层文档：Tab 里显示全文，可切版本、看差异、重新生成 ---------- */
  const reqId = state.convReqId;
  const renderDocPane = async () => {
    const body = document.getElementById('conv-doc-body');
    if (!reqId) {
      if (body) body.innerHTML = '<div class="empty small">这条作业没有关联需求，无法生成文档</div>';
      return;
    }
    try {
      const r = await api(`/api/requirements/${encodeURIComponent(reqId)}/docs`);
      let docs = r.docs ?? [];
      if (state.convStageLevel === 'AR') {
        const want = state.convTaskKind === 'ar-code'
          ? 'code-change'
          : state.convTaskKind === 'ar-design' ? 'ar-design' : null;
        if (want) docs = docs.filter((d) => d.docType === want);
      }
      state.convDocVersions = docs;
      const groups = groupRequirementDocs(docs);
      if (!groups.length) {
        if (body) body.innerHTML = state.convTaskKind === 'ar-code'
          ? '<div class="empty small">还没有代码变更说明。编码任务回复后平台会自动根据代码差异生成，也可点「采集 / 生成文档」。</div>'
          : '<div class="empty small">还没有文档。智能体写出 Markdown 后点「采集 / 生成文档」，或讨论几轮后生成。</div>';
        return;
      }
      if (body) {
        body.innerHTML = groups.map((g, gi) => `<details class="conv-doc-item" open data-doc-group="${gi}">
          <summary><b>${esc(g.title)}</b>
            ${g.filePath ? `<span class="mono small muted">${esc(g.filePath)}</span>` : `<span class="chip grey">${esc(g.sourceKind ?? 'generated')}</span>`}
            ${g.versions.length > 1 ? `<select class="conv-doc-version" data-group="${gi}">${g.versions.map((v, vi) => `<option value="${v.version}" ${vi === 0 ? 'selected' : ''}>v${v.version}</option>`).join('')}</select>` : ''}
            <span class="muted small">${esc(g.latest.summary ?? '')}</span>
          </summary>
          <pre class="doc-text" data-doc-content="${gi}">${esc(g.latest.content)}</pre>
        </details>`).join('');
        body.querySelectorAll('.conv-doc-version').forEach((sel) => {
          sel.addEventListener('change', () => {
            const gi = Number(sel.dataset.group);
            const g = groups[gi];
            const doc = g?.versions.find((v) => String(v.version) === String(sel.value));
            const el = body.querySelector(`[data-doc-content="${gi}"]`);
            if (doc && el) el.textContent = doc.content;
          });
        });
      }
    } catch (e) {
      if (body) body.innerHTML = `<div class="empty small">读取失败：${esc(e.message)}</div>`;
    }
  };
  const refreshDocStatus = async () => renderDocPane();
  if (noListStage) await renderDocPane();

  document.querySelectorAll('.conv-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.conv-tab').forEach((b) => b.classList.toggle('active', b === btn));
      const isList = btn.dataset.tab === 'list';
      const listPane = document.getElementById('pane-list');
      const docPane = document.getElementById('pane-doc');
      if (listPane) listPane.style.display = isList ? '' : 'none';
      if (docPane) docPane.style.display = isList ? 'none' : '';
      if (!isList) renderDocPane();
    });
  });
  document.getElementById('conv-doc-gen')?.addEventListener('click', async () => {
    const st = document.getElementById('conv-doc-status');
    if (st) st.textContent = '文档生成中（约 15–40 秒）…';
    try {
      const r = await api(`/api/requirements/${encodeURIComponent(reqId)}/docs/generate`, { method: 'POST', body: { taskId } });
      if (r.ok) {
        const n = r.docs?.length ?? (r.doc ? 1 : 0);
        toast(r.source === 'workspace'
          ? `已采集 ${n} 份任务产出文档`
          : r.source === 'code-change' ? '已生成代码变更说明' : `已生成 v${r.doc.version}`);
        await refreshDocStatus();
        if (st) st.textContent = r.source === 'workspace'
          ? `已采集 ${n} 份任务产出文档；需要修改时直接在左边说。`
          : r.source === 'code-change'
            ? `已生成代码变更说明（v${r.doc.version}）。`
            : `已生成 v${r.doc.version}。要改哪一段，直接在左边说。`;
      } else {
        if (st) st.textContent = `生成失败：${r.error}`;
        toast(r.error, true);
      }
    } catch (e) {
      if (st) st.textContent = `生成失败：${e.message}`;
      toast(e.message, true);
    }
  });
  await refreshDocStatus();
  // 本需求的历史作业：切过去就能看当时的讨论与结论，避免重复开工
  try {
    if (reqId) {
      const hist = await api(`/api/requirements/${encodeURIComponent(reqId)}/tasks`);
      const sel = document.getElementById('conv-hist');
      if (sel) {
        const list = hist.tasks ?? [];
        const STATE = { draft: '草稿', running: '进行中', review: '待审核', done: '已完成', cancelled: '已取消', failed: '失败' };
        sel.innerHTML = list.map((t) => `<option value="${esc(t.id)}" ${t.id === taskId ? 'selected' : ''}>${
          esc(STATE[t.state] ?? t.state)} · ${esc(String(t.createdAt).slice(5, 16).replace('T', ' '))} · ${esc(String(t.title).slice(0, 18))}</option>`).join('');
        sel.addEventListener('change', (e) => {
          if (e.target.value && e.target.value !== taskId) location.hash = `#/conv?task=${encodeURIComponent(e.target.value)}`;
        });
        if (list.length > 1) toast(`本需求有 ${list.length} 个历史作业，可从右上角切换`);
      }
    }
  } catch { /* 历史列表取不到不影响主流程 */ }

  await load();
}

async function openTaskVerify(taskId) {
  openModal('平台验证', '<div id="verify-box"><div class="loading">正在执行检查命令…</div></div>', async () => {});
  try {
    const result = await api(`/api/tasks/${encodeURIComponent(taskId)}/verify`, { method: 'POST', body: {} });
    const rows = result.results.map((r) => `
      <tr>
        <td>${r.ok ? '<span class="s-green">✔</span>' : '<span class="s-red">✘</span>'}</td>
        <td>${esc(r.name)}</td>
        <td class="mono">exit ${esc(r.exitCode ?? '—')}</td>
        <td class="num">${esc(r.durationMs)}ms</td>
      </tr>
      <tr><td></td><td colspan="3"><pre class="verify-tail">${esc((r.tail ?? []).join('\n'))}</pre></td></tr>`).join('');
    const box = document.getElementById('verify-box');
    if (box) {
      box.innerHTML = `
        <div class="gate-row"><span class="badge ${result.passed ? 'ok' : 'bad'}">${result.passed ? 'pass' : 'fail'}</span>
          <span class="muted">工作目录：<span class="mono">${esc(result.cwd)}</span></span></div>
        <table class="table compact"><thead><tr><th></th><th>检查项</th><th>退出码</th><th>耗时</th></tr></thead><tbody>${rows}</tbody></table>
        <p class="hint">这是平台自己跑出来的结果，不是智能体的自述。</p>
        <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`;
    }
  } catch (e) {
    const box = document.getElementById('verify-box');
    if (box) box.innerHTML = `<div class="empty">验证失败：${esc(e.message)}</div><div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`;
  }
}

async function openReleaseChecklist(releaseId, blockedReason) {
  const detail = await api(`/api/releases/${encodeURIComponent(releaseId)}`);
  const rows = (detail.checks ?? []).map((c) => `
    <tr>
      <td>${c.status === 'pass' ? '<span class="s-green">✔</span>' : c.status === 'fail' ? '<span class="s-red">✘</span>' : '<span class="s-grey">?</span>'}</td>
      <td>${esc(c.name)}</td>
      <td class="muted">${esc(c.detail)}</td>
    </tr>`).join('');

  const banner = blockedReason
    ? `<div class="gate-row"><span class="badge bad">block</span><span class="muted">${esc(blockedReason)}</span></div>`
    : `<div class="gate-row"><span class="badge ${detail.verdict === 'pass' ? 'ok' : 'bad'}">${esc(detail.verdict)}</span>
        <span class="muted">${detail.verdict === 'pass' ? '四项门槛全部通过，可以发布' : '还有检查未通过'}</span></div>`;

  openModal(`发布门槛：${detail.release.version}`, `
    ${banner}
    <table class="table compact"><thead><tr><th></th><th>检查项</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="hint">状态：${esc(detail.release.statusLabel ?? detail.release.status)} · 需求 ${esc((detail.release.requirementIds ?? []).length)} 项 · 回滚方案：${detail.release.rollback ? '已填写' : '未填写'}</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`, async () => {});
}

/**
 * 运行日志：打开时拉一次，任务仍在跑就每 2 秒增量拉（after=seq），关闭即停。
 * 服务端日志 seq 单调递增，所以增量拉取不会重复也不会丢。
 */
async function openTaskLogs(taskId) {
  let timer = null;
  const render = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
    const runs = detail.runs ?? [];
    const latest = runs.slice(-1)[0];
    let logs = detail.logs ?? [];
    let after = logs.length ? Math.max(...logs.map((l) => l.seq)) : 0;

    const head = `
      <div class="log-head">
        <div><b>${esc(detail.task?.title ?? taskId)}</b>
          <span class="chip ${detail.task?.state === 'review' ? 'blue' : detail.task?.state === 'failed' ? 'red' : 'grey'}">${esc(TASK_STATE_LABEL[detail.task?.state] ?? detail.task?.state)}</span>
          ${latest ? `<span class="muted small">run ${esc(latest.state)} · exit ${esc(latest.exitCode)} · ${esc(latest.summary ?? '')}</span>` : ''}
        </div>
      </div>`;
    const body = logs.length
      ? logs.map((l) => `<div class="log-line ${esc(l.stream)}"><span class="log-seq">${esc(l.seq)}</span><span class="log-text">${esc(l.text)}</span></div>`).join('')
      : '<div class="empty small">暂无输出</div>';

    const box = document.getElementById('log-box');
    if (box) {
      box.innerHTML = head + `<div class="log-body" id="log-lines">${body}</div>`;
      const lines = document.getElementById('log-lines');
      if (lines) lines.scrollTop = lines.scrollHeight;
    }

    // 还在跑就 2 秒后整块重绘（用全量日志，天然幂等，不会重复也不会漏）
    if (detail.task && latest && latest.state === 'running') {
      timer = setTimeout(() => { render().catch(() => {}); }, 2000);
    }
  };

  openModal(`运行日志`, '<div id="log-box"><div class="loading">加载中…</div></div>', async () => {});
  const dialog = document.getElementById('modal');
  dialog.addEventListener('close', () => { if (timer) clearTimeout(timer); }, { once: true });
  await render();
}

// 智能体表单里换执行器 → 自动刷新模型候选
document.addEventListener('change', (event) => {
  if (event.target && event.target.id === 'agent-exec') {
    const input = document.getElementById('agent-model');
    if (input) input.value = '';
    loadAgentModels(event.target.value);
  }
  // 知识库多选：全选 / 单条勾选 → 更新「删除选中(N)」按钮
  if (event.target && event.target.id === 'kb-select-all') {
    const on = event.target.checked;
    document.querySelectorAll('.kb-pick').forEach((el) => { el.checked = on; });
    updateKbBatchButton();
  }
  if (event.target && event.target.classList?.contains('kb-pick')) {
    updateKbBatchButton();
  }
});

function updateKbBatchButton() {
  const btn = document.querySelector('[data-act="kb-batch"]');
  if (!btn) return;
  const n = document.querySelectorAll('.kb-pick:checked').length;
  const restoring = btn.dataset.mode === 'restore';
  btn.textContent = restoring ? `恢复选中${n ? `(${n})` : ''}` : `删除选中${n ? `(${n})` : ''}`;
  btn.disabled = n === 0;
}

/** 整页（新建项目 / 项目设置）里的按钮：按 id 处理，不走 data-act 委托 */
async function handlePageButton(id) {
  const val = (k) => String(document.getElementById(k)?.value ?? '').trim();

  if (id === 'np-submit') {
    const body = {
      id: val('np-id'), name: val('np-name'),
      customer: val('np-customer') || null, productLine: val('np-product') || null,
      manager: val('np-manager') || null, description: val('np-desc') || null,
    };
    if (!body.id || !body.name) { toast('项目编号与名称必填', true); return true; }
    try {
      const r = await api('/api/projects', { method: 'POST', body });
      const wsPath = val('np-ws');
      if (wsPath) {
        try {
          await api(`/api/projects/${encodeURIComponent(r.project.id)}/workspace`, {
            method: 'POST', body: { workspacePath: wsPath, categories: parseCatsText(val('np-cats')) },
          });
        } catch (e) {
          toast(`项目已建，但操作空间没绑上：${e.message}`, true);
        }
      }
      state.projectId = r.project.id;
      localStorage.setItem('rdp.project', r.project.id);
      await loadProjects();
      toast(`项目已创建：${r.project.name}`);
      location.hash = '#/overview';
      route();
    } catch (e) { toast(e.message, true); }
    return true;
  }

  if (id === 'ps-save') {
    try {
      const timeoutMinutes = val('ps-timeout');
      await api(`/api/projects/${encodeURIComponent(state.projectId)}`, {
        method: 'PATCH',
        body: {
          name: val('ps-name'), customer: val('ps-customer') || null,
          productLine: val('ps-product') || null, manager: val('ps-manager') || null,
          description: val('ps-desc') || null,
          taskTimeoutMinutes: timeoutMinutes === '' ? 0 : Number(timeoutMinutes),
        },
      });
      toast('已保存');
      await loadProjects();
      route();
    } catch (e) { toast(e.message, true); }
    return true;
  }

  if (id === 'ps-ws-save') {
    try {
      const r = await api(`/api/projects/${encodeURIComponent(state.projectId)}/workspace`, {
        method: 'POST',
        body: { workspacePath: val('ps-ws'), categories: parseCatsText(val('ps-cats')) },
      });
      toast(`操作空间已更新（${r.workspaceKind === 'git' ? 'git 仓库' : '普通目录'}）`);
      await loadProjects();
      route();
    } catch (e) { toast(e.message, true); }
    return true;
  }

  if (id === 'ps-member-add') {
    const userName = val('ps-member-name');
    const role = String(document.getElementById('ps-member-role')?.value ?? '');
    if (!userName) { toast('填用户名', true); return true; }
    try {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}/members`, { method: 'POST', body: { userName, role } });
      toast('成员已添加');
      route();
    } catch (e) { toast(e.message, true); }
    return true;
  }

  if (id === 'ps-delete-preview') {
    const box = document.getElementById('ps-delete-box');
    try {
      const pv = await api(`/api/projects/${encodeURIComponent(state.projectId)}/delete-preview`);
      const rows = Object.entries(pv.counts ?? {}).map(([k, v]) => `<tr><td>${esc(DELETE_LABEL[k] ?? k)}</td><td class="mono">${esc(v)}</td></tr>`).join('');
      box.innerHTML = `
        <table class="table compact"><thead><tr><th>将被永久删除</th><th>数量</th></tr></thead><tbody>${rows}</tbody></table>
        <label class="field"><span>确认请输入项目编号 <b class="mono">${esc(pv.project.id)}</b></span>
          <input id="ps-delete-confirm" placeholder="${esc(pv.project.id)}" /></label>
        <div class="row-actions"><button class="btn-sm danger" id="ps-delete-go">永久删除</button></div>`;
    } catch (e) { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
    return true;
  }

  if (id === 'ps-delete-go') {
    try {
      const r = await api(`/api/projects/${encodeURIComponent(state.projectId)}`, { method: 'DELETE', body: { confirm: val('ps-delete-confirm') } });
      toast(`项目已删除（清理 ${Object.values(r.counts ?? {}).reduce((a, b) => a + b, 0)} 条记录）`);
      state.projectId = null;
      localStorage.removeItem('rdp.project');
      await loadProjects();
      location.hash = '#/overview';
      route();
    } catch (e) { toast(e.message, true); }
    return true;
  }
  return false;
}

document.addEventListener('click', async (event) => {
  const plainBtn = event.target.closest('button');
  if (plainBtn?.id && await handlePageButton(plainBtn.id)) return;
  const btn = event.target.closest('[data-act]');
  if (!btn) {
    if (event.target.closest('[data-close]')) document.getElementById('modal').close();
    return;
  }
  const act = btn.dataset.act;

  try {
    // 所有「讨论作业」都进同一个页面：#/conv?task=
    // 需求上还没有作业时自动开一条草稿作业，保证每个需求点进去都是同一个界面
    if (act === 'discuss') {
      const reqId = btn.dataset.id;
      const detail = await api(`/api/requirements/${encodeURIComponent(reqId)}/detail`).catch(() => null);
      const taskKind = arTaskKind(detail?.requirement);
      // 优先复用还没结束的作业，避免每次点「讨论」都开新任务
      const all = detail?.tasks ?? [];
      const matching = all.filter((t) => !taskKind || t.kind === taskKind || !t.kind);
      const active = matching.find((t) => ['draft', 'running', 'review'].includes(t.state));
      const latest = active ?? matching[0];
      if (latest) {
        location.hash = `#/conv?task=${encodeURIComponent(latest.id)}`;
        return;
      }
      try {
        const { agents = [] } = await api('/api/agents');
        const agent = agents.filter((a) => a.enabled)[0]
          ?? agents[0]
          ?? null;
        const created = await api('/api/tasks', {
          method: 'POST',
          body: {
            projectId: state.projectId,
            kind: taskKind,
            title: `${detail?.requirement?.title ?? reqId} · ${taskKind === 'ar-design' ? '软件实现设计' : taskKind === 'ar-code' ? '编码实现' : '讨论'}`,
            requirementId: reqId,
            agentId: agent?.id,
            executorId: agent?.executorId ?? 'opencode',
          },
        });
        toast('已为该需求新开一条讨论作业');
        location.hash = `#/conv?task=${encodeURIComponent(created.task.id)}`;
      } catch (e) {
        toast(`开会话失败：${e.message}`, true);
      }
      return;
    }
    if (act === 'dispatch') { await openDispatch(btn.dataset.id); return; }
    if (act === 'dispatches') { await openDispatches(btn.dataset.id); return; }
    if (act === 'task-logs') { await openTaskLogs(btn.dataset.id); return; }
    if (act === 'task-verify') { await openTaskVerify(btn.dataset.id); return; }
    if (act === 'release-detail') { await openReleaseChecklist(btn.dataset.id); return; }

    if (act === 'relate') { await openRelate(btn.dataset.id, btn.dataset.level); return; }
    if (act === 'req-detail') { await openRequirementDetail(btn.dataset.id); return; }
    if (act === 'req-edit') { await openRequirementEdit(btn.dataset.id); return; }
    if (act === 'req-delete') { await openRequirementDelete(btn.dataset.id); return; }
    if (act === 'new-requirement') { await openNewRequirement(); return; }
    if (act === 'import-req') { openImportRequirements(); return; }
    if (act === 'task-conv') { location.hash = `#/conv?task=${encodeURIComponent(btn.dataset.id)}`; return; }
    if (act === 'conv-back') {
      location.hash = '#/tasks';
      return;
    }
    if (act === 'task-review') { await openReviewTask(btn.dataset.id); return; }

    if (act === 'kb-new') { await openKnowledgeForm(null); return; }
    if (act === 'kb-upload') { openKnowledgeUpload(); return; }
    if (act === 'kb-view') { await openKnowledgeView(btn.dataset.id); return; }
    if (act === 'kb-edit') {
      const { item } = await api(`/api/knowledge/${encodeURIComponent(btn.dataset.id)}`);
      await openKnowledgeForm(item);
      return;
    }
    if (act === 'kb-delete') {
      if (!window.confirm('删除这条知识？（会进回收站，可恢复）')) return;
      await api(`/api/knowledge/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE', body: {} });
      toast('已移入回收站');
      route();
      return;
    }

    if (act === 'kb-bin-toggle') {
      state.kbBin = state.kbBin !== true;
      route();
      return;
    }

    if (act === 'kb-restore-one') {
      await api('/api/knowledge/batch-restore', { method: 'POST', body: { ids: [btn.dataset.id] } });
      toast('已恢复');
      route();
      return;
    }

    if (act === 'kb-batch') {
      const ids = [...document.querySelectorAll('.kb-pick:checked')].map((el) => el.dataset.id);
      if (!ids.length) { toast('先勾选条目', true); return; }
      const restoring = btn.dataset.mode === 'restore';
      if (!restoring && !window.confirm(`把选中的 ${ids.length} 条移入回收站？（可恢复）`)) return;
      const r = await api(`/api/knowledge/${restoring ? 'batch-restore' : 'batch-delete'}`, { method: 'POST', body: { ids } });
      toast(restoring ? `已恢复 ${r.restored} 条` : `已移入回收站 ${r.deleted} 条`);
      route();
      return;
    }

    if (act === 'kb-generate') {
      await openKnowledgeGenerate();
      return;
    }

    if (act === 'ws-bind') { await openWorkspaceBind(); return; }
    if (act === 'ws-rescan') { route(); return; }
    if (act === 'goto') { state.projectId = state.projectId; location.hash = `#/${btn.dataset.view}`; return; }
    if (act === 'release-archive') { await openReleaseArchive(btn.dataset.id); return; }
    if (act === 'ar-impl') { await openArImplementation(btn.dataset.id); return; }
    if (act === 'doc-manual') { await openManualDoc(btn.dataset.id); return; }
    // 需求树折叠：只重渲树，不重新拉接口
    if (act === 'toggle-fold') {
      const c = state.reqCollapsed ??= new Set();
      if (c.has(btn.dataset.id)) c.delete(btn.dataset.id); else c.add(btn.dataset.id);
      applyTreeCollapse();
      return;
    }
    if (act === 'fold-all' || act === 'unfold-all') {
      state.reqCollapsed = new Set();
      if (act === 'fold-all') {
    // 折叠所有有子节点的需求（RR / IR / SR）
        for (const id of state.reqParents ?? []) state.reqCollapsed.add(id);
      }
      applyTreeCollapse();
      return;
    }
    // 映射矩阵按需渲染：点按钮才画，避免首屏一次性绘制几十万格
    if (act === 'matrix-toggle') {
      const pair = btn.dataset.pair;
      const box = document.getElementById('req-matrix-box');
      if (!box) return;
      if (state.matrixActive === pair) {
        state.matrixActive = null;
        box.innerHTML = '<div class="empty small">点上面的按钮展开对应的矩阵</div>';
      } else {
        state.matrixActive = pair;
        box.innerHTML = renderRequirementMatrix(pair);
      }
      for (const b of document.querySelectorAll('.matrix-btn')) {
        b.classList.toggle('active', b.dataset.pair === state.matrixActive);
      }
      return;
    }
    if (act === 'matrix-more') {
      const pair = btn.dataset.pair;
      state.matrixLimit ??= {};
      state.matrixLimit[pair] = (state.matrixLimit[pair] ?? MATRIX_MORE_STEP) + MATRIX_MORE_STEP;
      const box = document.getElementById('req-matrix-box');
      if (box) box.innerHTML = renderRequirementMatrix(pair);
      return;
    }
    if (act === 'req-filter') {
      state.reqFilter = btn.dataset.filter ?? 'open';
      state.reqTreePage = 1;
      applyTreeCollapse();
      return;
    }
    if (act === 'req-page') {
      state.reqTreePage = (Number(state.reqTreePage) || 1) + (btn.dataset.dir === 'next' ? 1 : -1);
      applyTreeCollapse();
      return;
    }
    if (act === 'req-page-size') {
      state.reqPageSize = Number(btn.dataset.size) || 100;
      state.reqTreePage = 1;
      applyTreeCollapse();
      return;
    }
    if (act === 'req-problem-page') {
      state.reqProblemPage = (Number(state.reqProblemPage) || 1) + (btn.dataset.dir === 'next' ? 1 : -1);
      renderReqProblems();
      return;
    }
    if (act === 'my-task-filter') {
      state.myTaskFilter = btn.dataset.filter ?? 'open';
      applyMyTaskView();
      return;
    }
    if (act === 'my-req-filter') {
      state.myReqFilter = btn.dataset.filter ?? 'open';
      state.myReqPage = 1;
      applyMyReqView();
      return;
    }
    if (act === 'my-req-page') {
      state.myReqPage = (Number(state.myReqPage) || 1) + (btn.dataset.dir === 'next' ? 1 : -1);
      applyMyReqView();
      return;
    }
    if (act === 'my-req-page-size') {
      state.myReqPageSize = Number(btn.dataset.size) || 100;
      state.myReqPage = 1;
      applyMyReqView();
      return;
    }
    if (act === 'batch-progress') {
      await openBatchProgress(btn.dataset.id);
      return;
    }
    if (act === 'batch-cancel') {
      try {
        await api(`/api/batch/jobs/${encodeURIComponent(btn.dataset.id)}/cancel`, { method: 'POST', body: {} });
        toast('已请求取消，当前这条跑完就停');
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (act === 'test-passed') {
      try {
        await api(`/api/requirements/${encodeURIComponent(btn.dataset.id)}/test-passed`, { method: 'POST', body: {} });
        toast('已标记测试通过，状态进入完成');
        const modal = document.getElementById('modal');
        if (modal?.open) modal.close();
        await route();
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (act === 'ar-unlink') {
      try {
        await api(`/api/requirements/${encodeURIComponent(btn.dataset.id)}/code-links/remove`, {
          method: 'POST', body: { relPaths: [btn.dataset.path] },
        });
        toast('已解绑');
        document.getElementById('modal').close();
        await openArImplementation(btn.dataset.id);
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (act === 'skill-new') { await openSkillForm(null); return; }
    if (act === 'skill-save-dirs') {
      try {
        const dirs = String(document.getElementById('skill-dirs')?.value ?? '')
          .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        await api('/api/skills/settings', { method: 'PUT', body: { dirs } });
        toast('技能集合目录已保存，点「重新扫描技能」更新技能库');
        await route();
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (act === 'skill-rescan') {
      try {
        const r = await api('/api/skills/scan', { method: 'POST', body: {} });
        toast(`扫描完成：新增 ${r.created}，更新 ${r.updated}，跳过 ${r.skipped}，移除 ${r.removed}`);
        await route();
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (act === 'skill-edit') {
      const { skills = [] } = await api('/api/skills');
      const one = skills.find((s) => s.name === btn.dataset.name);
      await openSkillForm(one);
      return;
    }
    if (act === 'skill-delete') {
      if (!window.confirm(`删除技能 ${btn.dataset.name}？`)) return;
      await api(`/api/skills/${encodeURIComponent(btn.dataset.name)}`, { method: 'DELETE', body: {} });
      toast('已删除');
      route();
      return;
    }

    if (act === 'member-remove') {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}/members/${encodeURIComponent(btn.dataset.user)}/${encodeURIComponent(btn.dataset.role)}`, { method: 'DELETE', body: {} });
      toast('已移除');
      await openProjectMembers();
      return;
    }

    if (act === 'member-add') {
      const userName = String(document.getElementById('member-name')?.value ?? '').trim();
      const role = String(document.getElementById('member-role')?.value ?? '');
      if (!userName) { toast('请输入用户名', true); return; }
      try {
        await api(`/api/projects/${encodeURIComponent(state.projectId)}/members`, { method: 'POST', body: { userName, role } });
        toast('成员已添加');
        await openProjectMembers();
      } catch (e) {
        toast(e.message, true);
      }
      return;
    }

    if (act === 'release-publish') {
      try {
        await api(`/api/releases/${encodeURIComponent(btn.dataset.id)}/publish`, { method: 'POST', body: {} });
        toast('已发布');
        route();
      } catch (e) {
        // 门槛不过时把每一条原因摊开，而不是只丢一句错误
        await openReleaseChecklist(btn.dataset.id, e.message);
      }
      return;
    }

    if (act === 'task-start') {
      await api(`/api/tasks/${encodeURIComponent(btn.dataset.id)}/start`, { method: 'POST', body: {} });
      toast('已启动，正在执行…');
      route();
      return;
    }

    if (act === 'task-cancel') {
      await api(`/api/tasks/${encodeURIComponent(btn.dataset.id)}/cancel`, { method: 'POST', body: {} });
      toast('已取消');
      route();
      return;
    }

    if (act === 'task-stop') {
      await api(`/api/tasks/${encodeURIComponent(btn.dataset.id)}/stop`, { method: 'POST', body: {} });
      toast('已结束并采纳当前输出，进入待评审');
      route();
      return;
    }

    if (act === 'agent-toggle') {
      const enabled = btn.dataset.enabled === '1';
      await api(`/api/agents/${encodeURIComponent(btn.dataset.id)}`, { method: 'PATCH', body: { enabled: !enabled } });
      toast(enabled ? '已停用' : '已启用');
      route();
      return;
    }

    if (act === 'agent-edit') {
      await openAgentEdit(btn.dataset.id);
      return;
    }

    if (act === 'agent-delete') {
      if (!window.confirm(`删除智能体「${btn.dataset.name}」？\n\n已派给它的历史作业记录会保留（仍可追溯是谁干的），但之后不能再选它。`)) return;
      try {
        const r = await api(`/api/agents/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE', body: {} });
        toast(`已删除${r.referencedBy ? `（历史作业 ${r.referencedBy} 个保留）` : ''}`);
        route();
      } catch (e) {
        toast(e.message, true);
      }
      return;
    }

    if (act === 'agent-test') {
      const name = btn.dataset.name ?? '';
      openModal(`测模型：${name}`, '<div id="model-test-box"><div class="loading">正在真跑一次最小请求（约 3–10 秒）…</div></div>', async () => {});
      try {
        const r = await api(`/api/agents/${encodeURIComponent(btn.dataset.id)}/test-model`, { method: 'POST', body: {} });
        const box = document.getElementById('model-test-box');
        if (!box) return;
        const tail = (r.output ?? []).slice(-6).map((l) => `<div class="log-line">${esc(l)}</div>`).join('');
        box.innerHTML = `
          <div class="gate-row">
            <span class="badge ${r.ok ? 'ok' : 'bad'}">${r.ok ? '可用' : '不可用'}</span>
            <span class="muted mono">${esc(r.model)}</span>
            <span class="muted">${esc(r.reason)} · ${esc(r.durationMs)}ms</span>
          </div>
          ${r.suggestion ? `<p class="hint">建议改用：<b class="mono">${esc(r.suggestion)}</b>（点「编辑」改完再测一次）</p>` : ''}
          <pre class="verify-tail">${esc(tail)}</pre>
          <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`;
      } catch (e) {
        const box = document.getElementById('model-test-box');
        if (box) box.innerHTML = `<div class="empty">测试失败：${esc(e.message)}</div><div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`;
      }
      return;
    }

    if (act === 'assign-agent') {
      const reqId = btn.dataset.id;
      await openAssignRequirement(reqId, btn.dataset.title ?? '', btn.dataset.level ?? '');
      return;
    }

    if (act === 'phase') {
      const id = btn.dataset.id;
      const order = ['discussion', 'design', 'dev', 'test', 'done'];
      const cur = btn.dataset.phase || 'discussion';
      const next = order[order.indexOf(cur) + 1];
      if (!next) { toast('已经是最后阶段', true); return; }
      await api(`/api/requirements/${encodeURIComponent(id)}/phase`, { method: 'POST', body: { to: next } });
      toast(`已推进到「${PHASE_LABEL[next]}」`);
      document.getElementById('modal').close();
      route();
      return;
    }

    if (act === 'save-role') {
      const id = btn.dataset.id;
      const select = document.querySelector(`[data-role-for="${id}"]`);
      await api(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: { role: select.value } });
      toast('角色已更新');
      route();
      return;
    }

    if (act === 'toggle') {
      const id = btn.dataset.id;
      const active = btn.dataset.active === '1';
      await api(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: { active: !active } });
      toast(active ? '已停用' : '已启用');
      route();
      return;
    }

    if (act === 'reset-pwd') {
      openModal(`重置口令：${btn.dataset.name}`, `
        <label class="field"><span>新口令（至少 8 位）</span><input name="password" type="password" minlength="8" required /></label>
        <p class="hint">重置后该用户所有会话立即失效。</p>
        <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
          <button type="submit" class="btn-primary">确认重置</button></div>`, async (form) => {
        const password = new FormData(form).get('password');
        await api(`/api/admin/users/${encodeURIComponent(btn.dataset.id)}/password`, { method: 'POST', body: { password } });
        toast('口令已重置');
      });
      return;
    }

    if (act === 'new-user') {
      const policy = await api('/api/policy');
      const roleOptions = Object.entries(policy.roles).map(([k, v]) => `<option value="${esc(k)}">${esc(v.label)}（${esc(k)}）</option>`).join('');
      openModal('新建成员', `
        <label class="field"><span>用户名</span><input name="username" required placeholder="字母开头，3–32 位" /></label>
        <label class="field"><span>姓名</span><input name="displayName" placeholder="如 李开发" /></label>
        <label class="field"><span>角色</span><select name="role">${roleOptions}</select></label>
        <label class="field"><span>初始口令（至少 8 位）</span><input name="password" type="password" minlength="8" required /></label>
        <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
          <button type="submit" class="btn-primary">创建</button></div>`, async (form) => {
        const body = Object.fromEntries([...new FormData(form).entries()].map(([k, v]) => [k, String(v)]));
        await api('/api/admin/users', { method: 'POST', body });
        toast('成员已创建');
      });
      return;
    }
  } catch (e) {
    toast(e.message, true);
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target;

  if (form.id === 'pwd-form') {
    event.preventDefault();
    const fd = new FormData(form);
    const msg = document.getElementById('pwd-msg');
    msg.hidden = true;
    if (fd.get('newPassword') !== fd.get('confirmPassword')) {
      msg.textContent = '两次输入的新口令不一致';
      msg.hidden = false;
      return;
    }
    try {
      await api('/api/me/password', { method: 'POST', body: { oldPassword: fd.get('oldPassword'), newPassword: fd.get('newPassword') } });
      toast('口令已更新，请重新登录');
      setTimeout(() => window.location.replace('/login'), 800);
    } catch (e) {
      msg.textContent = e.message;
      msg.hidden = false;
    }
    return;
  }

  if (form.id === 'new-run-form') {
    event.preventDefault();
    const fd = new FormData(form);
    const [templateId, version] = String(fd.get('templateId')).split('@');
    try {
      const { run } = await api('/api/runs', {
        method: 'POST',
        body: { templateId, templateVersion: Number(version), projectId: state.projectId, requirementId: String(fd.get('requirementId')).trim() },
      });
      const res = await api(`/api/runs/${encodeURIComponent(run.id)}/dispatch`, {
        method: 'POST',
        body: { executorId: fd.get('executorId'), phase: 'dev' },
      });
      toast(`作业已创建并派发：${res.status}`);
      route();
    } catch (e) {
      toast(e.message, true);
    }
  }

  if (form.id === 'task-form') {
    event.preventDefault();
    const fd = new FormData(form);
    try {
      const { task } = await api('/api/tasks', {
        method: 'POST',
        body: {
          projectId: state.projectId,
          title: String(fd.get('title')).trim(),
          requirementId: String(fd.get('requirementId') ?? '').trim() || null,
          agentId: String(fd.get('agentId')),
        },
      });
      await api(`/api/tasks/${encodeURIComponent(task.id)}/start`, { method: 'POST', body: {} });
      toast('已派活并开始执行');
      route();
    } catch (e) {
      toast(e.message, true);
    }
  }

  if (form.id === 'agent-form') {
    event.preventDefault();
    const fd = new FormData(form);
    try {
      await api('/api/agents', {
        method: 'POST',
        body: {
          projectId: state.projectId,
          name: String(fd.get('name')).trim(),
          role: String(fd.get('role')),
          executorId: String(fd.get('executorId')),
          model: String(fd.get('model') ?? '').trim() || null,
          systemPrompt: String(fd.get('systemPrompt') ?? '').trim() || null,
          skills: fd.getAll('skills').map(String),
        },
      });
      toast('智能体已创建');
      route();
    } catch (e) {
      toast(e.message, true);
    }
  }

  if (form.id === 'release-form') {
    event.preventDefault();
    const fd = new FormData(form);
    const requirementIds = fd.getAll('requirementIds').map(String);
    try {
      const result = await api('/api/releases', {
        method: 'POST',
        body: {
          projectId: state.projectId,
          version: String(fd.get('version')).trim(),
          rollback: String(fd.get('rollback') ?? '').trim() || null,
          requirementIds,
        },
      });
      if (result.verdict === 'pass') toast('发布单已创建，门槛全部通过');
      else {
        const blocked = (result.checks ?? []).filter((c) => c.status !== 'pass').map((c) => c.name);
        toast(`发布单已创建，但还差：${blocked.join('、')}`, true);
      }
      route();
    } catch (e) {
      toast(e.message, true);
    }
  }

  if (form.id === 'member-form') {
    event.preventDefault();
    const fd = new FormData(form);
    try {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}/members`, {
        method: 'POST',
        body: { userName: String(fd.get('userName') ?? '').trim(), role: String(fd.get('role')) },
      });
      toast('成员已添加');
      await openProjectMembers();
    } catch (e) {
      toast(e.message, true);
    }
  }
});

/* ---------------- 弹窗 / 提示 ---------------- */

function openModal(title, innerHtml, onSubmit, opts = {}) {
  const modal = document.getElementById('modal');
  modal.classList.toggle('wide', Boolean(opts.wide));
  modal.classList.toggle('fullscreen', Boolean(opts.fullscreen));
  const body = document.getElementById('modal-body');
  body.classList.toggle('fullscreen', Boolean(opts.fullscreen));
  body.innerHTML = `<h3>${esc(title)}</h3>${innerHtml}`;
  body.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await onSubmit(body);
      modal.close();
      route();
    } catch (err) {
      toast(err.message, true);
    }
  };
  modal.showModal();
}

function toast(text, isError = false) {
  let box = document.getElementById('toast');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toast';
    box.className = 'toast';
    document.body.append(box);
  }
  box.textContent = text;
  box.classList.toggle('error', isError);
  box.classList.add('show');
  clearTimeout(box._t);
  box._t = setTimeout(() => box.classList.remove('show'), 2600);
}

/* ---------------- 启动 ---------------- */

document.getElementById('user-btn').addEventListener('click', () => {
  const menu = document.getElementById('user-menu');
  menu.hidden = !menu.hidden;
});

document.getElementById('btn-refresh').addEventListener('click', route);

async function refreshDsh() {
  const pill = document.getElementById('dsh-pill');
  try {
    const h = await api('/api/health');
    if (h.dsh && h.dsh.reachable) {
      pill.textContent = 'DSH 可达';
      pill.className = 'pill ok';
      pill.title = `${h.dsh.baseUrl} · HTTP ${h.dsh.status}`;
    } else {
      pill.textContent = 'DSH 未连';
      pill.className = 'pill bad';
      pill.title = (h.dsh && h.dsh.reason) || '未配置';
    }
  } catch {
    pill.textContent = 'DSH 未知';
  }
}

async function loadProjects() {
  const sel = document.getElementById('project-switch');
  const { projects = [] } = await api('/api/projects').catch(() => ({ projects: [] }));
  state.projects = projects;

  // 项目是需求的归属：没有项目时先引导建项目，而不是假装有个默认项目
  if (!projects.length) {
    sel.innerHTML = '<option value="">（还没有项目）</option>';
    state.projectId = null;   // 必须清空，否则会往"看不见的项目"里建需求
    toast('你还不是任何项目的成员，请联系项目经理把你加进来', true);
  } else {
    if (!projects.some((p) => p.id === state.projectId)) state.projectId = projects[0].id;
    sel.innerHTML = projects.map((p) => `<option value="${esc(p.id)}" ${p.id === state.projectId ? 'selected' : ''}>${esc(p.name)}（${esc(p.id)}）</option>`).join('');
  }

  const canWrite = state.user && ['admin', 'pm'].includes(state.user.role);
  document.getElementById('btn-new-project').hidden = !canWrite;
  // 成员的增删已并入「项目设置」整页，顶栏不再单独开入口
  const mb = document.getElementById('btn-members');
  if (mb) mb.hidden = true;
  const sb = document.getElementById('btn-project-settings');
  if (sb) {
    sb.hidden = !canWrite;
    sb.onclick = () => { location.hash = '#/project-settings'; };
  }
}

function openNewProject() {
  openModal('新建项目', `
    <label class="field"><span>项目编号</span><input name="id" placeholder="如 PRJ-LIB-2027 或 图书系统-01（不限格式，不重复即可）" required /></label>
    <label class="field"><span>项目名称</span><input name="name" placeholder="如 图书借阅系统" required /></label>
      <label class="field"><span>客户 / 需求方</span><input name="customer" placeholder="可选" /></label>
      <label class="field"><span>产品线</span><input name="productLine" placeholder="可选" /></label>
      <label class="field"><span>项目经理（用户名）</span><input name="manager" placeholder="如 pm 或 001 —— 他登录后就能看到这个项目" /></label>
      <label class="field"><span>项目信息说明</span><textarea name="description" rows="3" placeholder="目标 / 范围 / 边界，方便成员上手"></textarea></label>
      <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">创建</button></div>`, async (form) => {
    const fd = new FormData(form);
    const { project } = await api('/api/projects', {
      method: 'POST',
      body: {
        id: String(fd.get('id') ?? '').trim(),
        name: String(fd.get('name') ?? '').trim(),
        customer: String(fd.get('customer') ?? '').trim() || null,
        productLine: String(fd.get('productLine') ?? '').trim() || null,
        manager: String(fd.get('manager') ?? '').trim() || null,
        description: String(fd.get('description') ?? '').trim() || null,
      },
    });
    state.projectId = project.id;
    localStorage.setItem('rdp.project', project.id);
    toast(`项目已创建：${project.name}`);
    await loadProjects();
    route();
  });
}

/** 项目成员：项目经理管成员，员工只读自己的项目 */
/**
 * 项目设置：改信息 / 换项目经理 / 删除项目（不可恢复）。
 * 删除会把作业历史、需求、发布、风险、问题全部连根拔掉，所以要求手打项目编号确认。
 */
async function openProjectSettings() {
  const projectId = state.projectId;
  if (!projectId) { toast('先选择项目', true); return; }
  const { projects = [] } = await api('/api/projects');
  const p = projects.find((x) => x.id === projectId) ?? { id: projectId, name: projectId };

  openModal(`项目设置 · ${p.name}`, `
    <label class="field"><span>项目名称</span><input name="name" value="${esc(p.name)}" required /></label>
    <label class="field"><span>客户 / 需求方</span><input name="customer" value="${esc(p.customer ?? '')}" /></label>
    <label class="field"><span>产品线</span><input name="productLine" value="${esc(p.productLine ?? '')}" /></label>
    <label class="field"><span>项目经理（用户名）</span><input name="manager" value="${esc(p.manager ?? '')}" placeholder="如 pm" /></label>
    <label class="field"><span>项目信息说明</span><textarea name="description" rows="4" placeholder="目标 / 范围 / 边界">${esc(p.description ?? '')}</textarea></label>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>取消</button>
      <button type="submit" class="btn-primary">保存</button></div>
    <hr class="sep" />
    <h4 class="danger-h">危险操作：删除整个项目</h4>
    <p class="hint danger">
      删除会<b>永久清除</b>：该项目下的<b>全部需求、作业历史与运行日志、发布单、风险、问题、成员关系、项目级知识/技能</b>。
      <b>此操作不可恢复，也不在回收站里。</b>
    </p>
    <div class="row-actions">
      <button type="button" class="btn-sm danger" id="proj-delete-preview">查看将删除什么…</button>
    </div>
    <div id="proj-delete-box"></div>`, async (form) => {
    const fd = new FormData(form);
    await api(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: {
        name: String(fd.get('name') ?? '').trim(),
        customer: String(fd.get('customer') ?? '').trim() || null,
        productLine: String(fd.get('productLine') ?? '').trim() || null,
        manager: String(fd.get('manager') ?? '').trim() || null,
        description: String(fd.get('description') ?? '').trim() || null,
      },
    });
    toast('项目已更新');
    await loadProjects();
  });

  document.getElementById('proj-delete-preview')?.addEventListener('click', async () => {
    const box = document.getElementById('proj-delete-box');
    try {
      const pv = await api(`/api/projects/${encodeURIComponent(projectId)}/delete-preview`);
      const c = pv.counts ?? {};
      const rows = Object.entries(c).map(([k, v]) => `<tr><td>${esc(DELETE_LABEL[k] ?? k)}</td><td class="mono">${esc(v)}</td></tr>`).join('');
      box.innerHTML = `
        <table class="table compact"><thead><tr><th>将被永久删除</th><th>数量</th></tr></thead><tbody>${rows}</tbody></table>
        <label class="field"><span>确认请输入项目编号 <b class="mono">${esc(pv.project.id)}</b></span><input id="proj-confirm" placeholder="${esc(pv.project.id)}" /></label>
        <div class="row-actions"><button type="button" class="btn-sm danger" id="proj-delete-go">永久删除这个项目</button></div>`;
      document.getElementById('proj-delete-go')?.addEventListener('click', async () => {
        const confirmText = String(document.getElementById('proj-confirm')?.value ?? '').trim();
        if (confirmText.toUpperCase() !== pv.project.id) { toast('输入的编号不一致，已取消', true); return; }
        try {
          const r = await api(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE', body: { confirm: confirmText } });
          toast(`项目已删除（清理 ${Object.values(r.counts ?? {}).reduce((a, b) => a + b, 0)} 条记录）`);
          state.projectId = null;
          localStorage.removeItem('rdp.project');
          document.getElementById('modal').close();
          await loadProjects();
          route();
        } catch (e) {
          toast(e.message, true);
        }
      });
    } catch (e) {
      box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  });
}

const DELETE_LABEL = {
  requirements: '需求', tasks: '作业', runs: '运行记录', releases: '发布单',
  risks: '风险', issues: '问题', members: '成员关系', agents: '智能体', knowledge: '项目级知识', skills: '项目级技能',
};

async function openProjectMembers() {
  const projectId = state.projectId;
  if (!projectId) { toast('先选择项目', true); return; }
  const { members = [], roles = [] } = await api(`/api/projects/${encodeURIComponent(projectId)}/members`);

  const rows = members.length
    ? members.map((m) => `<tr>
        <td class="mono">${esc(m.userName)}</td>
        <td><span class="chip grey">${esc(m.roleLabel ?? m.role)}</span></td>
        <td class="row-actions"><button class="btn-sm" data-act="member-remove" data-user="${esc(m.userName)}" data-role="${esc(m.role)}">移除</button></td>
      </tr>`).join('')
    : '<tr><td colspan="3" class="empty">还没有成员</td></tr>';

  const roleOptions = roles.map((r) => `<option value="${esc(r.key)}">${esc(r.label)}</option>`).join('');
  openModal(`项目成员 · ${projectId}`, `
    <table class="table compact"><thead><tr><th>用户名</th><th>项目角色</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>
    <h4 class="detail-h">添加成员</h4>
    <div class="inline-form">
      <label class="field"><span>用户名</span><input id="member-name" placeholder="如 dev" /></label>
      <label class="field"><span>项目角色</span><select id="member-role">${roleOptions}</select></label>
      <button class="btn-primary" type="button" data-act="member-add">添加</button>
    </div>
    <p class="hint">项目角色决定职责：<b>pm / req_manager</b> 能看本项目全部需求与作业；其他角色只能看到自己的需求与作业，但能读全局知识库与技能库。</p>
    <div class="modal-actions"><button type="button" class="btn-sm" data-close>关闭</button></div>`, async () => {});
}

(async function boot() {
  try {
    const { user } = await api('/api/me');
    state.user = user;
    document.getElementById('user-name').textContent = user.displayName || user.username;
    document.getElementById('user-role').textContent = user.role;
    document.getElementById('user-avatar').textContent = (user.displayName || user.username).slice(0, 1).toUpperCase();
    renderNav();
    await loadProjects();
document.getElementById('btn-new-project').addEventListener('click', () => { location.hash = '#/project-new'; });
    document.getElementById('project-switch').addEventListener('change', (event) => {
      state.projectId = event.target.value;
      localStorage.setItem('rdp.project', state.projectId);
      route();
    });
    await route();
    refreshDsh();
  } catch (e) {
    if (e.message !== '未登录') {
      document.getElementById('view').innerHTML = `<div class="empty">初始化失败：${esc(e.message)}</div>`;
    }
  }
})();
