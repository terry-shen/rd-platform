import test from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/requirements.mjs';

const tree = (requirements) => R.loadTree({ project: { id: 'P' }, requirements });

test('新模型：RR 根、IR→RR、SR→IR、AR→SR 无问题；非 RR 根不进入新模型', () => {
  const t = tree([
    { id: 'RR-1', level: 'RR', parent: null },
    { id: 'IR-1', level: 'IR', parent: 'RR-1' },
    { id: 'SR-1', level: 'SR', parent: 'IR-1', acceptance: '可测' },
    { id: 'AR-1', level: 'AR', parent: 'SR-1', acceptance: '可测' },
    { id: 'IR-2', level: 'IR', parent: null },
  ]);
  const codes = R.validateTree(t).map((p) => `${p.code}:${p.id}`);
  assert.ok(!codes.some((c) => c.endsWith(':IR-1') || c.endsWith(':SR-1') || c.endsWith(':AR-1')));
  assert.ok(!codes.some((c) => c.endsWith(':IR-2')), '旧式 IR 根不进入新模型校验');
});

test('旧 CR/OR 根子树保留可读，但不参与新模型校验、追溯和完成度', () => {
  const t = tree([
    { id: 'CR-1', level: 'CR', parent: null },
    { id: 'OR-1', level: 'OR', parent: 'CR-1', acceptance: '可测' },
    { id: 'IR-9', level: 'IR', parent: 'OR-1' },
    { id: 'RR-1', level: 'RR', parent: null },
    { id: 'IR-1', level: 'IR', parent: 'RR-1' },
  ]);
  const problems = R.validateTree(t);
  assert.equal(problems.some((p) => /未知层级|跨层/.test(p.msg)), false);
  const trace = R.traceability(t);
  assert.deepEqual(trace.cells.rrToIr, [1, 1]);
  assert.equal(trace.coverage['RR→IR'], 100);
  assert.equal(trace.coverage['OR→IR'], undefined);
  const roll = R.rollup(t);
  assert.equal(roll.RR.total, 1);
  assert.equal(roll.IR.total, 1);
});

test('新模型孤儿 IR（父级不存在）仍被校验', () => {
  const t = tree([
    { id: 'RR-1', level: 'RR', parent: null },
    { id: 'IR-1', level: 'IR', parent: 'RR-404' },
  ]);
  const codes = R.validateTree(t).map((p) => `${p.code}:${p.id}`);
  assert.ok(codes.includes('R03:IR-1'));
});

test('RR 与 IR 一对多：一个 RR 可以有多个 IR', () => {
  const t = tree([
    { id: 'RR-1', level: 'RR', parent: null },
    { id: 'IR-1', level: 'IR', parent: 'RR-1' },
    { id: 'IR-2', level: 'IR', parent: 'RR-1' },
  ]);
  const problems = R.validateTree(t);
  assert.equal(problems.some((p) => p.id === 'RR-1'), false, 'RR 本身不应有问题');
});
