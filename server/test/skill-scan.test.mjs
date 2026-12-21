import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDomain } from '../lib/domain.mjs';

function writeSkill(root, folder, name, description, body, extra = '') {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}\n`, 'utf8');
}

function setup() {
  const domain = createDomain({});
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-skill-a-'));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-skill-b-'));
  writeSkill(rootA, 'skill-one', 'skill-one', '第一个技能', '# 技能一\n按流程执行。', 'tools: [fs, shell]\n');
  writeSkill(rootB, 'nested', 'skill-two', '第二个技能', '# 技能二\n只做检查。');
  return { domain, rootA, rootB };
}

const getSkill = (domain, name) => domain.listSkills().find((s) => s.name === name) ?? null;

test('技能集合目录：保存多个目录、手动扫描、重新扫描同步新增/更新/移除', () => {
  const { domain, rootA, rootB } = setup();
  try {
    domain.setSkillSettings({ dirs: [] });
    assert.throws(() => domain.scanSkills({ by: 'pm' }), /还没有配置技能集合目录/);
    const saved = domain.setSkillSettings({ dirs: [rootA, rootB] });
    assert.deepEqual(saved.dirs, [rootA, rootB]);
    assert.deepEqual(domain.getSkillSettings().dirs, [rootA, rootB]);

    const first = domain.scanSkills({ by: 'pm' });
    assert.equal(first.found, 2);
    assert.equal(first.created, 2);
    assert.equal(first.errors.length, 0);
    const one = domain.listSkills().find((s) => s.name === 'skill-one');
    assert.equal(one.source, 'directory');
    assert.equal(one.sourcePath, path.join(rootA, 'skill-one', 'SKILL.md'));
    assert.equal(one.description, '第一个技能');
    assert.match(one.prompt, /第一个技能/);
    assert.match(one.prompt, /技能源文件位于本机/);
    assert.deepEqual(one.tools, ['fs', 'shell']);
    assert.ok(domain.listSkills().some((s) => s.name === 'skill-two'));

    const second = domain.scanSkills({ by: 'pm' });
    assert.equal(second.unchanged, 2);
    assert.equal(second.created, 0);

    fs.writeFileSync(path.join(rootA, 'skill-one', 'SKILL.md'), '---\nname: skill-one\ndescription: 更新后的说明\n---\n\n# 新内容\n', 'utf8');
    const third = domain.scanSkills({ by: 'pm' });
    assert.equal(third.updated, 1);
    assert.equal(getSkill(domain, 'skill-one').description, '更新后的说明');
    assert.match(getSkill(domain, 'skill-one').prompt, /更新后的说明/);

    fs.rmSync(path.join(rootB, 'nested'), { recursive: true, force: true });
    const fourth = domain.scanSkills({ by: 'pm' });
    assert.equal(fourth.removed, 1);
    assert.equal(getSkill(domain, 'skill-two'), null);
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
    domain.close?.();
  }
});

test('扫描不覆盖同名手工技能；非法目录拒绝保存', () => {
  const { domain, rootA } = setup();
  try {
    domain.createSkill({ name: 'skill-one', prompt: '手工技能', by: 'pm' });
    domain.setSkillSettings({ dirs: [rootA] });
    const r = domain.scanSkills({ by: 'pm' });
    assert.equal(r.skipped, 1);
    assert.match(r.errors.join(' '), /同名技能已存在/);
    assert.equal(getSkill(domain, 'skill-one').prompt, '手工技能');
    assert.equal(getSkill(domain, 'skill-one').source ?? null, null);

    assert.throws(() => domain.setSkillSettings({ dirs: ['relative/path'] }), /绝对路径/);
    assert.throws(() => domain.setSkillSettings({ dirs: [path.join(rootA, 'missing')] }), /不存在/);
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    domain.close?.();
  }
});

test('旧版“来自技能目录”导入的技能可被重新扫描刷新', () => {
  const { domain, rootA } = setup();
  try {
    domain.createSkill({
      name: 'skill-one',
      prompt: '【来自 opencode 全局技能库】旧说明\n\n技能源文件位于本机 C:/old/skill-one/SKILL.md。',
      by: 'admin',
    });
    domain.setSkillSettings({ dirs: [rootA] });
    const r = domain.scanSkills({ by: 'pm' });
    assert.equal(r.updated, 1);
    assert.equal(getSkill(domain, 'skill-one').source, 'directory');
    assert.equal(getSkill(domain, 'skill-one').description, '第一个技能');
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    domain.close?.();
  }
});
