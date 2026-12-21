/**
 * HTTP 基础设施：极简路由、JSON body、cookie、错误映射。
 * 不引第三方框架——Node 内置 http 足够，也便于在受限环境里跑。
 */
export function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function readJson(req, limit = 1024 * 512) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 路由表：{ method, pattern: RegExp, perm, handler }
 * handler(ctx) => 返回值（自动 200 JSON）或 { status, body }
 */
export function createRouter() {
  const routes = [];
  const add = (method, pattern, perm, handler) => routes.push({ method, pattern, perm, handler });
  return {
    get: (p, perm, h) => add('GET', p, perm, h),
    post: (p, perm, h) => add('POST', p, perm, h),
    put: (p, perm, h) => add('PUT', p, perm, h),
    patch: (p, perm, h) => add('PATCH', p, perm, h),
    delete: (p, perm, h) => add('DELETE', p, perm, h),
    match(method, pathname) {
      for (const r of routes) {
        if (r.method !== method) continue;
        const m = pathname.match(r.pattern);
      // 路径参数一律解码：项目编号/用户名可以含中文等非 ASCII 字符
      if (m) {
        return {
          route: r,
          params: m.slice(1).map((v) => {
            try { return decodeURIComponent(v); } catch { return v; }
          }),
        };
      }
      }
      return null;
    },
  };
}
