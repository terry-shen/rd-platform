#!/usr/bin/env node
/**
 * 初始化账号与演示数据。
 *
 * 用法：
 *   node scripts/seed.mjs                # 账号 + 演示项目数据
 *   node scripts/seed.mjs --users-only   # 只建账号
 *   RDP_SEED_PASSWORD=xxx node scripts/seed.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, templatesDir } from '../lib/config.mjs';
import { openAuthDb } from '../lib/db.mjs';
import { hashPassword, audit } from '../lib/auth.mjs';
import { createDomain } from '../lib/domain.mjs';

const password = process.env.RDP_SEED_PASSWORD ?? 'rdp-demo-2026';
const usersOnly = process.argv.includes('--users-only');

const USERS = [
  { id: 'u-admin', username: 'admin', name: '平台管理员', role: 'admin' },
  { id: 'u-pm', username: 'pm', name: '王产品（项目经理）', role: 'pm' },
  { id: 'u-dev', username: 'dev', name: '李开发', role: 'dev' },
  { id: 'u-reviewer', username: 'reviewer', name: '赵评审', role: 'reviewer' },
  { id: 'u-red', username: 'red', name: '孙红军', role: 'red' },
  { id: 'u-viewer', username: 'viewer', name: '访客', role: 'viewer' },
];

export function seedUsers(authDb, pwd = password) {
  const created = [];
  const now = new Date().toISOString();
  for (const u of USERS) {
    if (authDb.prepare('SELECT id FROM user_account WHERE username = ?').get(u.username)) continue;
    const { salt, hash } = hashPassword(pwd);
    authDb.prepare(`INSERT INTO user_account (id, username, display_name, password_hash, salt, role, active, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, 1, ?)`).run(u.id, u.username, u.name, hash, salt, u.role, now);
    created.push(u.username);
  }
  if (created.length) audit(authDb, { actor: 'system', action: 'seed.users', detail: { created } });
  return created;
}

/**
 * 研发团队 20 人：项目经理 2 / 设计 4 / 开发 10 / 测试 4。
 * 工号 001–020，口令统一 sweetheart。
 */
export const TEAM_PLAN = (() => {
  const plan = [];
  const add = (from, to, globalRole, projectRole, label) => {
    for (let i = from; i <= to; i += 1) {
      const no = String(i).padStart(3, '0');
      plan.push({ no, globalRole, projectRole, displayName: `${label}${no}` });
    }
  };
  add(1, 2, 'pm', 'pm', '项目经理');
  add(3, 6, 'dev', 'designer', '设计人员');
  add(7, 16, 'dev', 'developer', '开发人员');
  add(17, 20, 'dev', 'tester', '测试人员');
  return plan;
})();

export function seedTeam(authDb, { password: pwd = 'sweetheart' } = {}) {
  const created = [];
  const now = new Date().toISOString();
  for (const p of TEAM_PLAN) {
    if (authDb.prepare('SELECT id FROM user_account WHERE username = ?').get(p.no)) continue;
    const { salt, hash } = hashPassword(pwd);
    authDb.prepare(`INSERT INTO user_account (id, username, display_name, password_hash, salt, role, active, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, 1, ?)`).run(`u-${p.no}`, p.no, p.displayName, hash, salt, p.globalRole, now);
    created.push(p.no);
  }
  if (created.length) audit(authDb, { actor: 'system', action: 'seed.team', detail: { created } });
  return created;
}

export function seedDemo(domain) {
const P = 'PRJ-SMS-2026-Q4';
// 项目是需求的归属：先建项目，需求才有地方挂
if (!domain.store.getProject(P)) {
  domain.createProject({ id: P, name: '高中学习系统 · 2026 Q4', customer: '示范中学', productLine: '课后服务', stage: 'develop' });
}
const existing = domain.listRequirements(P).requirements;
  if (existing.length) return { skipped: true, requirements: existing.length };

  const rr = domain.createRequirement({ projectId: P, level: 'RR', title: '客户：老师要能按班级查看作业提交情况' });
  const ir = domain.createRequirement({ projectId: P, level: 'IR', parentId: rr.id, title: '作业查询按班级隔离', acceptance: '越权访问返回 403 且不泄漏学生信息' });
  const sr1 = domain.createRequirement({ projectId: P, level: 'SR', parentId: ir.id, title: '列表接口按 classId 隔离', acceptance: '单测覆盖本班/他班/无班级三种场景' });
  const sr2 = domain.createRequirement({ projectId: P, level: 'SR', parentId: ir.id, title: '越权分支写审计日志', acceptance: '审计表存在对应记录且含 userId' });
  const ar1 = domain.createRequirement({ projectId: P, level: 'AR', parentId: sr1.id, title: '班级隔离功能模块（查询/校验/异常处理）', acceptance: '三场景用例全部通过' });
  domain.createRequirement({ projectId: P, level: 'AR', parentId: sr2.id, title: '越权审计功能模块（记录/脱敏/导出）', acceptance: '审计记录含 userId 与 classId' });

  const run = domain.createRun({ templateId: 'impl.feature', templateVersion: '2', projectId: P, requirementId: ar1.id });
  domain.advanceRun(run.id, 'inputs.ready', { requiredInputs: [], inputs: [], actor: 'human:pm' });
  domain.advanceRun(run.id, 'claim', { actor: 'agent:impl' });
  const pre = Array.from({ length: 8 }, (_, i) => ({ index: i, status: 'pass' }));
  domain.gateDecide({ templateId: 'impl.feature', runId: run.id, pre });

  domain.createRisk({
    projectId: P, title: '越权路径缺少审计日志', category: 'security', stage: 'D3',
    probability: 4, impact: 5, owner: '李开发',
    trigger: { metric: 'audit_miss_count', op: '>', threshold: 0, window: '1d' },
    mitigation: '统一走审计中间件', reviewDue: '2026-12-18',
  });
  domain.createRisk({
    projectId: P, title: '门禁拦截率偏高', category: 'quality', stage: 'D3',
    probability: 3, impact: 3, owner: '王产品',
    trigger: { metric: 'gate_block_rate', op: '>=', threshold: 0.3, window: '7d' },
    mitigation: '把门禁前移，实现前先跑 lint/单测', reviewDue: '2026-12-21',
  });

  const i1 = domain.createIssue({ projectId: P, title: '作业接口越权未返回 403', severity: 'blocker', source: 'review', owner: '李开发' });
  domain.createIssue({ projectId: P, title: '覆盖率门禁在 CI 与本地不一致', severity: 'major', source: 'gate' });

  return { project: P, requirements: 7, run: run.id, issues: 2, firstIssue: i1.issue.id };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const authDb = openAuthDb(path.join(config.dataDir, 'auth.db'));
  const created = seedUsers(authDb);
  console.log(`账号：新建 ${created.length} 个${created.length ? `（${created.join(', ')}）` : '（已存在，跳过）'}`);

  // --reset-passwords：把内置账号口令统一重置（忘了口令、或想恢复演示环境时用）
  if (process.argv.includes('--reset-passwords')) {
    const present = USERS.filter((u) => authDb.prepare('SELECT id FROM user_account WHERE username = ?').get(u.username));
    for (const u of present) {
      const { salt, hash } = hashPassword(password);
      authDb.prepare('UPDATE user_account SET password_hash = ?, salt = ?, active = 1 WHERE username = ?').run(hash, salt, u.username);
    }
    authDb.prepare('DELETE FROM user_session').run();
    console.log(`口令已重置（${present.map((u) => u.username).join(', ')}），所有会话已失效`);
  }

  console.log(`统一口令：${password}`);

  // --team：建 20 人研发团队（工号 001–020，口令 sweetheart）并加入演示项目
  if (process.argv.includes('--team')) {
    const team = seedTeam(authDb);
    console.log(`研发团队：新建 ${team.length} 人${team.length ? `（${team[0]}…${team[team.length - 1]}）` : '（已存在，跳过）'}`);
    if (!usersOnly) {
      const d = createDomain({ dbPath: path.join(config.dataDir, 'platform.db'), templatesDir });
      if (!d.store.getProject('PRJ-SMS-2026-Q4')) {
        d.createProject({ id: 'PRJ-SMS-2026-Q4', name: '高中学习系统 · 2026 Q4', stage: 'develop' });
      }
      for (const p of TEAM_PLAN) {
        try { d.addProjectMember('PRJ-SMS-2026-Q4', { userName: p.no, role: p.projectRole }); } catch { /* 项目不存在就跳过 */ }
      }
      console.log(`项目成员：${d.listProjectMembers('PRJ-SMS-2026-Q4').length} 人（含既有账号）`);
      d.close();
    }
  }

  if (!usersOnly) {
    const domain = createDomain({
      dbPath: path.join(config.dataDir, 'platform.db'),
      templatesDir,
    });
    domain.loadTemplates();
    const result = seedDemo(domain);
    console.log('演示数据：', JSON.stringify(result));
    domain.close();
  }
  authDb.close();
}
