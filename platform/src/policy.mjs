/**
 * 角色工具策略（纯函数，无 DSH 依赖，可离线单测）。
 *
 * 两层防护中的第一层：
 *   1. 本文件：按 preset（设计/实现/红军/测试/评审）判定"能调什么工具、能跑什么命令"
 *   2. restrict.js + Host guard：把判定挂到运行时（工具面收紧 + 执行期拦截）
 *
 * 重要认知：工具白名单拦得住"调用哪个工具"，拦不住"bash 里干什么"。
 * 所以 push / 改远端 / 读密钥这类动作，统一在命令参数层面拦（ADR-003）。
 */

/** 工具能力分类 */
export const CAPABILITY = {
  read: 'read', write: 'write', exec: 'exec', net: 'net', delegate: 'delegate', platform: 'platform',
};

const TOOL_CAP = {
  read: 'read', glob: 'read', grep: 'read', lsp: 'read', skill: 'read',
  write: 'write', edit: 'write', apply_patch: 'write', str_replace_editor: 'write',
  bash: 'exec', pwsh: 'exec', shell: 'exec', terminal: 'exec', exec: 'exec',
  web_fetch: 'net', web_search: 'net',
  subagent: 'delegate', subagent_fork: 'delegate', workflow: 'delegate', agent_team: 'delegate',
};

export function capabilityOf(tool) {
  if (typeof tool !== 'string') return undefined;
  if (tool.startsWith('work_')) return 'platform';
  return TOOL_CAP[tool];
}

/** 所有角色都禁止的命令形态（作用于 bash / pwsh 的 command 参数） */
export const COMMON_COMMAND_DENY = [
  { rule: 'PUSH_VIA_SHELL', re: /\bgit\s+push\b/i, reason: 'push 必须经 G1 提交审核由平台放行，不得在 shell 里直接推' },
  { rule: 'REMOTE_MUTATION', re: /\bgit\s+remote\s+(add|set-url|remove)\b/i, reason: '禁止改动远端配置' },
  { rule: 'PR_MERGE_VIA_CLI', re: /\b(gh\s+pr\s+merge|glab\s+mr\s+merge)\b/i, reason: '合并必须人工审批，不得用 CLI 绕过' },
  { rule: 'PIPE_TO_SHELL', re: /\b(curl|wget)\b[^\n|]*\|\s*(ba|z)?sh\b/i, reason: '禁止把网络内容直接管道给 shell 执行' },
  { rule: 'PUBLISH', re: /\b(npm|pnpm|yarn)\s+publish\b/i, reason: '禁止发布制品' },
  { rule: 'DANGEROUS_RM', re: /\brm\s+-rf?\s+\/(\s|$)/i, reason: '禁止删除根路径' },
  { rule: 'PERM_WIDE_OPEN', re: /\bchmod\s+777\b/i, reason: '禁止把权限放开到 777' },
  { rule: 'FORCE_PUSH', re: /\bgit\s+push\b[^\n]*--force\b/i, reason: '禁止强推' },
];

/** 敏感路径：读或写都拦 */
export const SENSITIVE_PATH = /(^|[\/\\])(\.env(\.[\w-]+)?|id_rsa|id_ed25519|credentials)$|\.(pem|p12|key|pfx)$/i;

/** 各角色能力面与额外禁用工具 */
export const PRESET_RULES = {
  'sms-designer': {
    label: '设计段',
    caps: ['read', 'write', 'platform', 'delegate', 'net'],
    denyTools: ['bash', 'pwsh', 'shell', 'terminal'],
    why: '设计段要写设计文档，但不给 shell（不允许跑命令）',
  },
  'sms-implementer': {
    label: '开发段',
    caps: ['read', 'write', 'exec', 'net', 'delegate', 'platform'],
    denyTools: [],
    why: '开发段需要改码与跑测试；push 仍被命令级规则拦住',
  },
  'sms-red-engineer': {
    label: '红军',
    caps: ['read', 'exec', 'platform'],
    denyTools: ['write', 'edit', 'apply_patch', 'str_replace_editor'],
    why: '红军只找问题：可跑复现脚本，但不得改代码',
  },
  'sms-test-designer': {
    label: '测试段',
    caps: ['read', 'write', 'exec', 'platform', 'delegate'],
    denyTools: [],
    why: '测试段要写用例与跑测试；push 同样被拦住',
  },
  'sms-reviewer': {
    label: '评审段',
    caps: ['read', 'platform'],
    denyTools: ['bash', 'pwsh', 'shell', 'terminal', 'write', 'edit', 'apply_patch'],
    why: '评审只读：不出执行、不写文件',
  },
};

const allow = () => ({ allowed: true });
const deny = (rule, reason) => ({ allowed: false, rule, reason });

function commandOf(args) {
  if (!args || typeof args !== 'object') return '';
  const v = args.command ?? args.cmd ?? args.script;
  return typeof v === 'string' ? v : '';
}

function pathOf(args) {
  if (!args || typeof args !== 'object') return '';
  const v = args.file_path ?? args.path ?? args.target;
  return typeof v === 'string' ? v : '';
}

/**
 * 判定一次工具调用是否放行。
 * @param {{preset?: string|null, tool: string, args?: object}} input
 */
export function evaluate({ preset, tool, args } = {}) {
  const rules = preset ? PRESET_RULES[preset] : null;
  const cap = capabilityOf(tool);

  // 未登记的角色：不做角色级限制（避免新 preset 一上线就被全部拦死），但通用命令规则仍然生效
  if (rules) {
    if (cap && !rules.caps.includes(cap)) {
      return deny('CAPABILITY', `${rules.label}（${preset}）不允许 ${cap} 类工具：${tool}`);
    }
    if (rules.denyTools.includes(tool)) {
      return deny('TOOL_DENIED', `${rules.label}（${preset}）禁用工具：${tool}`);
    }
  }

  if (cap === 'exec') {
    const cmd = commandOf(args);
    for (const r of COMMON_COMMAND_DENY) {
      if (r.re.test(cmd)) return deny(r.rule, r.reason);
    }
  }

  if (cap === 'read' || cap === 'write') {
    const p = pathOf(args);
    if (p && SENSITIVE_PATH.test(p)) {
      return deny('SENSITIVE_PATH', `禁止访问敏感文件：${p}（密钥/凭证只能走 .env 注入，不进上下文）`);
    }
  }

  return allow();
}

/** 给运维/排查用的策略摘要 */
export function summarize(preset) {
  const rules = PRESET_RULES[preset];
  if (!rules) return { preset, known: false };
  return {
    preset,
    known: true,
    label: rules.label,
    capabilities: rules.caps,
    deniedTools: rules.denyTools,
    commandRules: COMMON_COMMAND_DENY.map((r) => r.rule),
    why: rules.why,
  };
}
