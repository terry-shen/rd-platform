/**
 * 认证与授权：scrypt 口令、服务端会话、基于角色的权限表。
 *
 * 设计取向：
 *   - 权限判定集中在 `can(role, perm)`，路由只声明所需权限，避免散落 if；
 *   - 会话存服务端，登出即失效（不用 JWT，避免"退不掉"）；
 *   - 所有写操作都记审计（谁、什么角色、对什么做了什么）。
 */
import crypto from 'node:crypto';

export const ROLES = {
  admin: { label: '平台管理员', perms: ['*'] },
  pm: { label: '产品 / 项目经理', perms: ['read', 'req.write', 'project.write', 'knowledge.write', 'skill.write', 'risk.write', 'issue.write', 'run.write', 'gate.write'] },
  dev: { label: '开发工程师', perms: ['read', 'knowledge.write', 'run.write', 'gate.write', 'issue.write'] },
  reviewer: { label: '代码评审', perms: ['read', 'gate.write', 'issue.write'] },
  red: { label: '红军（对抗评审）', perms: ['read', 'issue.write'] },
  viewer: { label: '只读访客', perms: ['read'] },
};

export function can(role, perm) {
  const r = ROLES[role];
  if (!r) return false;
  return r.perms.includes('*') || r.perms.includes(perm) || (perm.startsWith('read') && r.perms.includes('read'));
}

/* ---------------- 口令 ---------------- */

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password, salt, expected) {
  const actual = crypto.scryptSync(String(password), salt, 64);
  const want = Buffer.from(expected, 'hex');
  return actual.length === want.length && crypto.timingSafeEqual(actual, want);
}

/* ---------------- 会话 ---------------- */

export function createSession(db, userId, { ttlSeconds, userAgent }) {
  const sid = crypto.randomBytes(32).toString('hex');
  const createdAt = new Date();
  const expires = new Date(createdAt.getTime() + ttlSeconds * 1000);
  db.prepare('INSERT INTO user_session (sid, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)')
    .run(sid, userId, createdAt.toISOString(), expires.toISOString(), userAgent ?? null);
  return { sid, expiresAt: expires.toISOString() };
}

export function readSession(db, sid) {
  if (!sid) return null;
  const row = db
    .prepare(`SELECT s.sid, s.expires_at, u.id, u.username, u.display_name, u.role, u.active
              FROM user_session s JOIN user_account u ON u.id = s.user_id
              WHERE s.sid = ?`)
    .get(sid);
  if (!row) return null;
  if (Date.parse(row.expires_at) < Date.now()) {
    db.prepare('DELETE FROM user_session WHERE sid = ?').run(sid);
    return null;
  }
  if (!row.active) return null;
  return {
    sid: row.sid,
    user: { id: row.id, username: row.username, displayName: row.display_name, role: row.role },
  };
}

export function destroySession(db, sid) {
  if (sid) db.prepare('DELETE FROM user_session WHERE sid = ?').run(sid);
}

export function purgeExpiredSessions(db) {
  db.prepare('DELETE FROM user_session WHERE expires_at < ?').run(new Date().toISOString());
}

/* ---------------- 审计 ---------------- */

export function audit(db, { actor, role, action, target, detail, ip }) {
  db.prepare('INSERT INTO audit_log (at, actor, role, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), actor ?? null, role ?? null, action,
      target ?? null, detail ? JSON.stringify(detail) : null, ip ?? null);
}

export function listAudit(db, limit = 100) {
  return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit).map((r) => ({
    id: r.id, at: r.at, actor: r.actor, role: r.role, action: r.action,
    target: r.target, detail: r.detail ? JSON.parse(r.detail) : null, ip: r.ip,
  }));
}

/* ---------------- 用户管理 ---------------- */

export function listUsers(db) {
  return db.prepare(`SELECT id, username, display_name, role, active, created_at FROM user_account ORDER BY created_at ASC`)
    .all()
    .map((r) => ({
      id: r.id, username: r.username, displayName: r.display_name,
      role: r.role, active: r.active === 1, createdAt: r.created_at,
    }));
}

export function getUser(db, id) {
  const r = db.prepare('SELECT * FROM user_account WHERE id = ?').get(id);
  return r ? { id: r.id, username: r.username, displayName: r.display_name, role: r.role, active: r.active === 1 } : null;
}

export function createUser(db, { id, username, displayName, role, password }) {
  if (!ROLES[role]) throw new Error(`未知角色：${role}`);
  const { salt, hash } = hashPassword(password);
  const uid = id ?? `u-${username}`;
  db.prepare(`INSERT INTO user_account (id, username, display_name, password_hash, salt, role, active, created_at)
              VALUES (?, ?, ?, ?, ?, ?, 1, ?)`)
    .run(uid, username, displayName || username, hash, salt, role, new Date().toISOString());
  return getUser(db, uid);
}

export function updateUser(db, id, patch) {
  const cur = getUser(db, id);
  if (!cur) return null;
  const role = patch.role ?? cur.role;
  if (!ROLES[role]) throw new Error(`未知角色：${role}`);
  const active = patch.active === undefined ? (cur.active ? 1 : 0) : (patch.active ? 1 : 0);
  db.prepare('UPDATE user_account SET display_name = ?, role = ?, active = ? WHERE id = ?')
    .run(patch.displayName ?? cur.displayName, role, active, id);
  // 停用即踢下线：不让已签发的会话继续用
  if (!active) db.prepare('DELETE FROM user_session WHERE user_id = ?').run(id);
  return getUser(db, id);
}

export function resetPassword(db, id, password) {
  const { salt, hash } = hashPassword(password);
  db.prepare('UPDATE user_account SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, id);
  db.prepare('DELETE FROM user_session WHERE user_id = ?').run(id);
  return true;
}

export function changeOwnPassword(db, id, oldPassword, newPassword) {
  const row = db.prepare('SELECT salt, password_hash FROM user_account WHERE id = ?').get(id);
  if (!row) throw new Error('用户不存在');
  if (!verifyPassword(oldPassword, row.salt, row.password_hash)) throw new Error('原口令不正确');
  return resetPassword(db, id, newPassword);
}
