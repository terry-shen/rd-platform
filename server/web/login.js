/* 登录页：独立页面。登录成功由服务端跳转，不在前端藏两套界面。 */
const form = document.getElementById('login-form');
const errBox = document.getElementById('login-error');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errBox.hidden = true;
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  btn.textContent = '登录中…';

  const fd = new FormData(form);
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: String(fd.get('username') ?? '').trim(),
        password: String(fd.get('password') ?? ''),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errBox.textContent = res.status === 401
        ? '用户名或密码错误'
        : (data.error ?? `登录失败（HTTP ${res.status}）`);
      errBox.hidden = false;
      return;
    }
    window.location.replace('/');
  } catch (e) {
    errBox.textContent = `网络错误：${e.message}`;
    errBox.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '登 录';
  }
});
