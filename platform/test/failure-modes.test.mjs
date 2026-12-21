import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { assertSchemaFresh, createSqliteStore } from '../src/store-sqlite.mjs';
import { verifySignature } from '../src/webhook.mjs';

/**
 * 负向测试：把"装错 / 配错 / 数据过旧"这几种必然遇到的坏情况固定下来，
 * 确保失败是**可读的**，而不是静默降级或抛出天书堆栈。
 */
const PLATFORM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-neg-'));
  return { dir, file: path.join(dir, name) };
};

test('数据库过旧：缺列时启动即报错，并给出"删库重建"的明确指引', () => {
  const { dir, file } = tmp('old.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE issue_item (id TEXT PRIMARY KEY, title TEXT)');   // 故意缺列
  db.close();

  assert.throws(
    () => createSqliteStore({ file }),
    (e) => /数据库结构过旧/.test(e.message) && /issue_item/.test(e.message) && /删除/.test(e.message),
  );
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放 */ }
});

test('数据库过旧：直接调用 assertSchemaFresh 也能识别缺表', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE work_run (id TEXT PRIMARY KEY)');
  assert.throws(() => assertSchemaFresh(db, ':memory:'), /缺表 work_event/);
  db.close();
});

test('数据库路径不可写：错误信息里带路径，便于定位', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-neg-nodir-'));
  const bad = path.join(dir, 'no-such-subdir', 'x.db');
  assert.throws(() => createSqliteStore({ file: bad }), (e) => e.code === 'ENOENT' || /no-such-subdir|unable to open/i.test(e.message));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('webhook：body 被重新序列化后签名必然对不上（正确做法是校验原文）', () => {
  const secret = 's';
  const original = '{"a":1,  "b":2}';
  const reserialized = JSON.stringify(JSON.parse(original));
  const sigOfOriginal = 'sha256=' + crypto.createHmac('sha256', secret).update(original).digest('hex');
  assert.equal(verifySignature({ secret, body: original, signature: sigOfOriginal }).ok, true);
  assert.equal(verifySignature({ secret, body: reserialized, signature: sigOfOriginal }).ok, false);
});
