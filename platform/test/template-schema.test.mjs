import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../src/yaml-lite.mjs';
import { validateTemplate, validateTemplates } from '../src/template-schema.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TPL_DIR = path.join(ROOT, 'work-templates');

function loadAll() {
  return fs.readdirSync(TPL_DIR)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => ({ fileName: f, raw: fs.readFileSync(path.join(TPL_DIR, f), 'utf8') }));
}

const entries = loadAll().map((e) => ({ fileName: e.fileName, template: parseYaml(e.raw) }));
const clone = (o) => structuredClone(o);

test('YAML 子集解析：impl.feature 关键字段正确', () => {
  const impl = entries.find((e) => e.fileName === 'impl.feature.yaml').template;
  assert.equal(impl.id, 'impl.feature');
  assert.equal(impl.version, 2);
  assert.equal(impl.executor, 'agent');
  assert.deepEqual(impl.inputs.required, ['change_id', 'repo', 'base_branch']);
  assert.deepEqual(impl.knowledge.required, ['standard', 'code_fact']);
  assert.equal(impl.knowledge.max_tokens, 12000);
  assert.equal(impl.commit_policy.push_requires_review, true);
  assert.equal(impl.pk.enabled, true);
  assert.equal(impl.pk.red.rounds_max, 3);
  assert.equal(impl.gates.pre_push.length, 8);
  assert.equal(impl.gates.pre_push[0].kind, 'commit_review');
  assert.deepEqual(impl.gates.pre_push[2].params.patterns.slice(0, 2),
    ['**/*.traineddata', 'frontend/dist/**']);
  assert.deepEqual(impl.quality.tools, ['tsc', 'oxlint', 'jest', 'gitleaks', 'forbidden-paths']);
  assert.deepEqual(impl.handoff.on_pass, ['review.mr', 'test.unit']);
});

test('YAML 子集解析：流式 map / seq 正确', () => {
  const design = entries.find((e) => e.fileName === 'design.design.yaml').template;
  assert.deepEqual(design.model, { route: 'cloud', preferred: 'deepseek-chat', fallback: 'qwen-max' });
  assert.equal(design.pk.judge.mode, 'agent+human');
  assert.deepEqual(design.gates.pre_push[1].params.require_sections.slice(0, 2), ['背景与目标', '方案对比']);
});

test('四个模板全部通过校验（0 error）', () => {
  const results = validateTemplates(entries);
  assert.equal(results.length, 4, '应校验 4 个模板');
  for (const r of results) {
    assert.deepEqual(r.errors, [], `${r.fileName} 不应有错误：${JSON.stringify(r.errors)}`);
  }
});

test('T09：push_requires_review 必须为 true', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  t.commit_policy.push_requires_review = false;
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T09'));
});

test('T16：skill 必须固定版本', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  t.agent.skills = ['sms-repo-conventions'];
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T16'));
});

test('T20：红蓝军不得共用 preset', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  t.pk.red.preset = t.pk.blue.preset;
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T20'));
});

test('T21：红军预算不得超过总预算 60%', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  t.pk.red.budget_tokens = 900000; // 总预算 800000
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T21'));
});

test('T12：read-only 模板不得产出 change_request', () => {
  const t = clone(entries.find((e) => e.fileName === 'review.mr.yaml').template);
  t.outputs.push({ kind: 'change_request', required: true });
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T12'));
});

test('T13：blocking 门禁必须声明 scope', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  delete t.gates.pre_push[0].scope; // 该门禁仍是 blocking:true
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T13'), '应报 scope 缺失');
});

test('T14：模板至少需要一个 blocking 门禁', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  t.gates.pre_push.forEach((g) => { g.blocking = false; });
  t.gates.post_push.forEach((g) => { g.blocking = false; });
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T14'), '应报无 blocking 门禁');
});

test('T18/T19：指标与工具必须在注册表内', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  t.metrics = ['lead_time', 'made_up_metric'];
  t.quality.tools = ['tsc', 'unknown-tool'];
  const { errors } = validateTemplate(t);
  assert.ok(errors.some((e) => e.code === 'T18'));
  assert.ok(errors.some((e) => e.code === 'T19'));
});

test('T23：handoff 引用必须存在', () => {
  const t = clone(entries.find((e) => e.fileName === 'impl.feature.yaml').template);
  t.handoff.on_pass = ['not.exist'];
  const results = validateTemplates(entries.map((e) =>
    e.fileName === 'impl.feature.yaml' ? { fileName: e.fileName, template: t } : e));
  const r = results.find((x) => x.fileName === 'impl.feature.yaml');
  assert.ok(r.errors.some((e) => e.code === 'T23'));
});

test('T02：模板 id 不得重复', () => {
  const impl = entries.find((e) => e.fileName === 'impl.feature.yaml').template;
  const dup = { fileName: 'dup.yaml', template: clone(impl) };
  const results = validateTemplates([...entries, dup]);
  const r = results.find((x) => x.fileName === 'dup.yaml');
  assert.ok(r.errors.some((e) => e.code === 'T02'));
});
