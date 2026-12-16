// Antigravity 对外暴露的客户端模型清单与运行时模型映射。
// 元数据参考 ZCode 内置 Google 模型规则与 CLIProxyAPI 最新 Antigravity 模型注册表：
// Gemini 4 的四个模型在 Antigravity 侧的运行时 ID 分别带 -high / -xhigh 后缀。

export const CLIENT_MODELS = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    supportsPdf: true,
    supportsJsonSchemaOutput: true,
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-4-carbon-high',
      low: 'gemini-4-carbon-high',
      medium: 'gemini-4-carbon-high',
      high: 'gemini-4-carbon-high',
      xhigh: 'gemini-4-carbon-high',
    },
    availableMatch: /gemini[- ]4[- ]carbon/i,
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    supportsPdf: true,
    supportsJsonSchemaOutput: true,
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-4-neon-xhigh',
      low: 'gemini-4-neon-xhigh',
      medium: 'gemini-4-neon-xhigh',
      high: 'gemini-4-neon-xhigh',
      xhigh: 'gemini-4-neon-xhigh',
    },
    availableMatch: /gemini[- ]4[- ]neon/i,
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    supportsPdf: true,
    supportsJsonSchemaOutput: true,
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-4-hydrogen-xhigh',
      low: 'gemini-4-hydrogen-xhigh',
      medium: 'gemini-4-hydrogen-xhigh',
      high: 'gemini-4-hydrogen-xhigh',
      xhigh: 'gemini-4-hydrogen-xhigh',
    },
    availableMatch: /gemini[- ]4[- ]hydrogen/i,
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    supportsPdf: true,
    supportsJsonSchemaOutput: true,
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-4-argon-high',
      low: 'gemini-4-argon-high',
      medium: 'gemini-4-argon-high',
      high: 'gemini-4-argon-high',
      xhigh: 'gemini-4-argon-high',
    },
    availableMatch: /gemini[- ]4[- ]argon/i,
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    contextWindow: 393216,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-3.8-flash-high',
      minimal: 'gemini-3.8-flash-high',
      low: 'gemini-3.8-flash-high',
      medium: 'gemini-3.8-flash-high',
      high: 'gemini-3.8-flash-high',
      xhigh: 'gemini-3.8-flash-high',
    },
    availableMatch: /gemini[- ]3\.8[- ]flash/i,
  },
  {
    id: 'gemini-3.7-flash',
    name: 'Gemini 3.7 Flash',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    contextWindow: 393216,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-3.7-flash-high',
      minimal: 'gemini-3.7-flash-high',
      low: 'gemini-3.7-flash-high',
      medium: 'gemini-3.7-flash-high',
      high: 'gemini-3.7-flash-high',
      xhigh: 'gemini-3.7-flash-high',
    },
    availableMatch: /gemini[- ]3\.7[- ]flash/i,
  },
  {
    id: 'gemini-3.6-flash',
    name: 'Gemini 3.6 Flash',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-3.6-flash-high',
      minimal: 'gemini-3.6-flash-high',
      low: 'gemini-3.6-flash-high',
      medium: 'gemini-3.6-flash-high',
      high: 'gemini-3.6-flash-high',
      xhigh: 'gemini-3.6-flash-high',
    },
    availableMatch: /gemini[- ]3\.6[- ]flash/i,
  },
  {
    id: 'gemini-3.5-flash',
    name: 'Gemini 3.5 Flash',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-3.5-flash-extra-low',
      low: 'gemini-3.5-flash-low',
      medium: 'gemini-3.5-flash-low',
      high: 'gemini-3-flash-agent',
      xhigh: 'gemini-3-flash-agent',
    },
    availableMatch: /gemini[- ]3\.5[- ]flash|gemini[- ]3[- ]flash[- ]agent/i,
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro',
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    contextWindow: 1048576,
    maxTokens: 65535,
    reasoningEfforts: ['low', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-3.1-pro-low',
      low: 'gemini-3.1-pro-low',
      medium: 'gemini-pro-agent',
      high: 'gemini-pro-agent',
      xhigh: 'gemini-pro-agent',
    },
    availableMatch: /gemini[- ]3\.1[- ]pro|gemini-pro-agent/i,
  },
  {
    id: 'gemini-3-flash',
    name: 'Gemini 3 Flash',
    inputModalities: ['text', 'image', 'audio', 'video'],
    outputModalities: ['text'],
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'level',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'gemini-3-flash',
      low: 'gemini-3-flash',
      medium: 'gemini-3-flash',
      high: 'gemini-3-flash',
      xhigh: 'gemini-3-flash',
    },
    availableMatch: /^gemini[- ]3[- ]flash$/i,
  },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    contextWindow: 200000,
    maxTokens: 64000,
    reasoningEfforts: ['high'],
    thinkingStyle: 'budget',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'claude-opus-4-6-thinking',
      low: 'claude-opus-4-6-thinking',
      medium: 'claude-opus-4-6-thinking',
      high: 'claude-opus-4-6-thinking',
    },
    availableMatch: /^claude[- ]opus[- ]4[- .]6(?:$|[-_ ])/i,
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    contextWindow: 200000,
    maxTokens: 64000,
    reasoningEfforts: ['high'],
    thinkingStyle: 'budget',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'claude-sonnet-4-6',
      low: 'claude-sonnet-4-6',
      medium: 'claude-sonnet-4-6',
      high: 'claude-sonnet-4-6',
    },
    availableMatch: /^claude[- ]sonnet[- ]4[- .]6(?:$|[-_ ])/i,
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    supportsPdf: false,
    supportsJsonSchemaOutput: false,
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'budget',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'claude-opus-5-5-high',
      low: 'claude-opus-5-5-high',
      medium: 'claude-opus-5-5-high',
      high: 'claude-opus-5-5-high',
    },
    availableMatch: /^claude[- ]opus[- ]5[- .]5(?:$|[-_ ])/i,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    supportsPdf: false,
    supportsJsonSchemaOutput: false,
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoningEfforts: ['low', 'medium', 'high'],
    thinkingStyle: 'budget',
    defaultEffort: 'high',
    runtimeByEffort: {
      off: 'claude-sonnet-5-5-high',
      low: 'claude-sonnet-5-5-high',
      medium: 'claude-sonnet-5-5-high',
      high: 'claude-sonnet-5-5-high',
    },
    availableMatch: /^claude[- ]sonnet[- ]5[- .]5(?:$|[-_ ])/i,
  },
  {
    id: 'gpt-oss-120b',
    name: 'GPT-OSS 120B',
    inputModalities: ['text'],
    outputModalities: ['text'],
    contextWindow: 114000,
    maxTokens: 32768,
    reasoningEfforts: [],
    thinkingStyle: 'none',
    defaultEffort: 'off',
    runtimeByEffort: {
      off: 'gpt-oss-120b-medium',
    },
    availableMatch: /^gpt[- ]oss[- ]120b(?:$|[-_ ])/i,
  },
];

export const MODEL_BY_ID = new Map(CLIENT_MODELS.map((model) => [model.id, model]));

export function getModel(modelId) {
  return MODEL_BY_ID.get(String(modelId || '')) || undefined;
}

export function isClaudeModel(modelId) {
  return String(modelId || '').toLowerCase().startsWith('claude-');
}

export function needsToolIds(modelId) {
  const id = String(modelId || '').toLowerCase();
  return id.startsWith('claude-') || id.startsWith('gpt-oss-');
}

export function normalizeEffort(value) {
  const e = String(value || '').trim().toLowerCase();
  if (!e || e === 'none' || e === 'disabled' || e === 'off') return 'off';
  if (e === 'max') return 'high';
  if (e === 'xhigh' || e === 'extra-high') return 'xhigh';
  if (e === 'minimal') return 'minimal';
  if (e === 'low' || e === 'medium' || e === 'high') return e;
  return 'high';
}

export function resolveStaticRuntimeModel(model, effort) {
  const e = normalizeEffort(effort);
  const map = model.runtimeByEffort || {};
  return map[e] || map.high || map.medium || map.low || map.off || model.id;
}

export function resolveReasoningEffort(model, requested) {
  const e = normalizeEffort(requested);
  if (e === 'off') return 'off';
  const supported = model.reasoningEfforts || [];
  if (!supported.length) return e;
  if (supported.includes(e)) return e;
  if (e === 'minimal') return supported.includes('low') ? 'low' : supported[0];
  if (supported.includes('high')) return 'high';
  return supported[0];
}

export function modelDisplayMeta(model) {
  return {
    id: model.id,
    name: model.name,
    inputModalities: model.inputModalities,
    outputModalities: model.outputModalities,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoningEfforts: model.reasoningEfforts,
    supportsPdf: Boolean(model.supportsPdf),
    supportsJsonSchemaOutput: Boolean(model.supportsJsonSchemaOutput),
  };
}

export function availableModelMatches(modelsObj, model) {
  const results = [];
  if (!modelsObj || typeof modelsObj !== 'object') return results;
  for (const [runtimeId, info] of Object.entries(modelsObj)) {
    if (!info || typeof info !== 'object') continue;
    if (/disabled/i.test(runtimeId) || info.disabled === true) continue;
    const labels = [runtimeId, info.displayName, info.label, info.name, info.modelName]
      .filter((v) => typeof v === 'string');
    if (labels.some((label) => model.availableMatch.test(label))) {
      results.push({ runtimeId, info });
    }
  }
  return results;
}
