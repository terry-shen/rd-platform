import fs from 'node:fs';

const file = 'docs/changes/CR-001-requirements.json';
const tree = JSON.parse(fs.readFileSync(file, 'utf8'));

const srMeta = {
  'SR-001': ['U+I', 'P0'], 'SR-002': ['U+I', 'P1'], 'SR-003': ['I', 'P1'], 'SR-004': ['U+I+A', 'P1'],
  'SR-005': ['U+R', 'P0'], 'SR-006': ['I+S', 'P0'], 'SR-007': ['U+I', 'P1'], 'SR-008': ['P+U', 'P1'], 'SR-009': ['I', 'P1'],
  'SR-010': ['U+I', 'P0'], 'SR-011': ['U+I', 'P0'], 'SR-012': ['I', 'P0'], 'SR-013': ['U+I', 'P0'], 'SR-014': ['I+P', 'P0'],
  'SR-015': ['U+I', 'P0'], 'SR-016': ['I', 'P0'], 'SR-017': ['I+S', 'P1'],
  'SR-018': ['U+I', 'P0'], 'SR-019': ['U+I', 'P1'], 'SR-020': ['I', 'P1'],
  'SR-021': ['U+I+A', 'P0'], 'SR-022': ['I+A', 'P0'], 'SR-023': ['U+I', 'P1'],
  'SR-024': ['S+U', 'P0'], 'SR-025': ['M+R', 'P1'], 'SR-026': ['R+A', 'P2'],
  'SR-027': ['I+R', 'P0'], 'SR-028': ['I+U', 'P1'], 'SR-029': ['I+A', 'P0'],
};

const arMeta = {
  'AR-001': ['U', 'P0'], 'AR-002': ['I', 'P0'], 'AR-003': ['U', 'P0'], 'AR-004': ['U', 'P1'],
  'AR-005': ['I', 'P1'], 'AR-006': ['U+I', 'P1'], 'AR-007': ['U', 'P2'], 'AR-008': ['U+R', 'P0'],
  'AR-009': ['I+S', 'P0'], 'AR-010': ['U', 'P1'], 'AR-011': ['U+I', 'P1'], 'AR-012': ['P+U', 'P1'],
  'AR-013': ['I', 'P1'], 'AR-014': ['U+I', 'P0'], 'AR-015': ['U+I', 'P0'], 'AR-016': ['I', 'P0'],
  'AR-017': ['U+I', 'P0'], 'AR-018': ['I', 'P0'], 'AR-019': ['U', 'P0'], 'AR-020': ['I', 'P0'],
  'AR-021': ['I', 'P1'], 'AR-022': ['U+I', 'P0'], 'AR-023': ['U+I', 'P1'], 'AR-024': ['I', 'P1'],
  'AR-025': ['U+A', 'P0'], 'AR-026': ['I+A', 'P0'], 'AR-027': ['U+I', 'P1'], 'AR-028': ['U+S', 'P0'],
  'AR-029': ['M+R', 'P1'], 'AR-030': ['R+A', 'P2'],
  'AR-031': ['I+U', 'P0'], 'AR-032': ['U+I', 'P1'], 'AR-033': ['I+U', 'P0'],
};

for (const r of tree.requirements) {
  if (r.level === 'SR') { const m = srMeta[r.id]; if (m) { r.verify = m[0]; r.priority = m[1]; } }
  if (r.level === 'AR') { const m = arMeta[r.id]; if (m) { r.verify = m[0]; r.priority = m[1]; } }
}

const extra = [
  { id: 'SR-027', level: 'SR', parent: 'IR-003', title: '人员管理界面（列表/创建/编辑/停用/重置）', acceptance: 'admin 可完成列表/创建/编辑/停用/重置 5 类操作；分页/搜索/筛选与 API 一致；空态/错误提示可见；非 admin 导航隐藏且直访 403', verify: 'I+R', priority: 'P0', status: 'draft' },
  { id: 'SR-028', level: 'SR', parent: 'IR-001', title: '角色权限矩阵编辑界面', acceptance: '保存后下一次请求生效；diff 可见；失败恢复原勾选；非 admin 导航不可见且直访 403', verify: 'I+U', priority: 'P1', status: 'draft' },
  { id: 'SR-029', level: 'SR', parent: 'IR-006', title: '审计查询界面（过滤/分页/详情）', acceptance: '过滤/分页正确；详情无明文口令；无编辑入口；非 admin 403', verify: 'I+A', priority: 'P0', status: 'draft' },
  { id: 'AR-031', level: 'AR', parent: 'SR-027', title: '人员管理页改造（分页/搜索/筛选/弹窗）', acceptance: '5 类操作端到端；筛选一致；直访 403', verify: 'I+U', priority: 'P0', status: 'draft' },
  { id: 'AR-032', level: 'AR', parent: 'SR-028', title: '角色矩阵编辑页（勾选/diff/提交）', acceptance: '保存生效；失败恢复；非 admin 403', verify: 'U+I', priority: 'P1', status: 'draft' },
  { id: 'AR-033', level: 'AR', parent: 'SR-029', title: '审计页过滤/分页/详情', acceptance: '过滤分页正确；详情无口令；只读', verify: 'I+U', priority: 'P0', status: 'draft' },
];

// 保持分层顺序：SR 追加在最后一个 SR 之后，AR 追加在最后一个 AR 之后
const srs = tree.requirements.filter((r) => r.level === 'SR');
const ars = tree.requirements.filter((r) => r.level === 'AR');
const others = tree.requirements.filter((r) => !['SR', 'AR'].includes(r.level));
const newSrs = extra.filter((r) => r.level === 'SR');
const newArs = extra.filter((r) => r.level === 'AR');

tree.requirements = [...others, ...srs, ...newSrs, ...ars, ...newArs];
tree._comment = 'CR-001 角色与人员管理：需求分解树（CR→OR→IR→SR→AR，74 节点）。SR/AR 含 verify（验证方式）与 priority（优先级）；字段与 platform/src/requirements.mjs 兼容，可直接 loadTree + validateTree 校验。';
tree.project.name = 'AI 研发作业平台 · 角色与人员管理';
tree.project.stage = 'plan';

fs.writeFileSync(file, JSON.stringify(tree, null, 2) + '\n', 'utf8');
console.log('nodes', tree.requirements.length, 'SR', tree.requirements.filter((r) => r.level === 'SR').length, 'AR', tree.requirements.filter((r) => r.level === 'AR').length);
