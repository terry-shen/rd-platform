/* 客户侧入口：不依赖登录态，只做三件事——展示项目、提交、回执。 */
const $ = (s) => document.querySelector(s);

function alertBox(text, kind = 'error') {
  const box = $('#portal-alert');
  if (!text) { box.hidden = true; return; }
  box.textContent = text;
  box.className = `portal-alert ${kind}`;
  box.hidden = false;
}

async function loadInfo() {
  try {
    const res = await fetch('/api/portal/info', { credentials: 'same-origin' });
    const info = await res.json();
    if (!info.enabled) {
      alertBox('客户侧入口尚未开启，请联系项目负责人。', 'error');
      $('#portal-submit').disabled = true;
      return;
    }
    const projects = (info.projects ?? []).length ? info.projects : ['PRJ-SMS-2026-Q4'];
    $('#portal-project').innerHTML = projects.map((p) => `<option value="${p}">${p}</option>`).join('');
  } catch {
    alertBox('无法连接服务，请稍后再试。', 'error');
  }
}

$('#portal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const fd = new FormData(form);
  const btn = $('#portal-submit');
  btn.disabled = true;
  alertBox('');
  try {
    const res = await fetch('/api/portal/requests', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: String(fd.get('token') ?? '').trim(),
        projectId: String(fd.get('projectId')),
        title: String(fd.get('title') ?? '').trim(),
        expectation: String(fd.get('expectation') ?? '').trim(),
        contact: String(fd.get('contact') ?? '').trim(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `提交失败（HTTP ${res.status}）`);

    form.hidden = true;
    $('#portal-done').hidden = false;
    $('#portal-ticket').innerHTML = `内部编号：<b class="mono">${escapeHtml(data.requirement?.id ?? '')}</b><br/>
      <span class="muted">${escapeHtml(data.requirement?.title ?? '')}</span>`;
  } catch (e) {
    alertBox(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

$('#portal-again').addEventListener('click', () => {
  const form = $('#portal-form');
  form.reset();
  form.hidden = false;
  $('#portal-done').hidden = true;
  alertBox('');
  form.querySelector('input[name="title"]').focus();
});

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

loadInfo();
