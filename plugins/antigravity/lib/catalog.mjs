// Antigravity 混合模型目录（内置元数据表 + 上游动态发现兜底）：
// - 内置表保留已知模型（含 Gemini Helium、Gemini 4、Claude 5.5 等）的精确上下文、思考档位与运行时映射；
// - 上游返回但不在内置表内的非内部、未禁用模型，按上游字段推导保守默认规则，保留原 runtimeId 供按需启用。

import { asString, isRecord } from './paths.mjs';

export const CLIENT_MODELS = [
  {
    id: 'gemini-helium',
    name: 'Gemini Helium',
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
      off: 'gemini-helium-xhigh',
      low: 'gemini-helium-xhigh',
      medium: 'gemini-helium-xhigh',
      high: 'gemini-helium-xhigh',
      xhigh: 'gemini-helium-xhigh',
    },
    availableMatch: /gemini[- ]?(?:4[- ])?helium/i,
  },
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
    id: 'gemini-3.1-flash-image',
    name: 'Gemini 3.1 Flash Image',
    inputModalities: ['text', 'image'],
    outputModalities: ['text', 'image'],
    supportsPdf: false,
    supportsJsonSchemaOutput: false,
    contextWindow: 65536,
    maxTokens: 65536,
    reasoningEfforts: [],
    thinkingStyle: 'none',
    defaultEffort: 'off',
    runtimeByEffort: {
      off: 'gemini-3.1-flash-image',
    },
    availableMatch: /^gemini[- ]3\.1[- ]flash[- ]image(?:$|[-_ ])/i,
  },
  {
    id: 'gemini-nano-banana-3',
    name: 'Nano Banana 3',
    inputModalities: ['text', 'image'],
    outputModalities: ['text', 'image'],
    supportsPdf: false,
    supportsJsonSchemaOutput: false,
    contextWindow: 131072,
    maxTokens: 65536,
    reasoningEfforts: [],
    thinkingStyle: 'none',
    defaultEffort: 'off',
    runtimeByEffort: {
      off: 'gemini-nano-banana-3',
    },
    availableMatch: /^(?:gemini[- ])?nano[- ]banana[- ]3(?:$|[-_ ])/i,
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

function clampFraction(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildDiscoveredModel(runtimeId, info = {}) {
  const id = String(runtimeId || '').trim();
  const provider = String(info?.modelProvider || info?.apiProvider || '');
  const isClaude = /^claude[- ]/i.test(id) || /anthropic/i.test(provider);
  const isGemini = /^gemini[- ]/i.test(id) || /google/i.test(provider);
  const supportsImages = info?.supportsImages === undefined ? (isGemini || isClaude) : Boolean(info.supportsImages);
  const supportsThinking = info?.supportsThinking === undefined ? (isGemini || isClaude) : Boolean(info.supportsThinking);
  const inputModalities = isGemini && supportsImages
    ? ['text', 'image', 'audio', 'video']
    : supportsImages
      ? ['text', 'image']
      : ['text'];
  const rawContext = Number(info?.contextWindow || info?.maxInputTokens || info?.inputTokenLimit);
  const rawOutput = Number(info?.maxTokens || info?.maxOutputTokens || info?.outputTokenLimit);
  const contextWindow = Number.isFinite(rawContext) && Math.floor(rawContext) > 0
    ? Math.floor(rawContext)
    : (isClaude ? 200000 : isGemini ? 1048576 : 128000);
  const maxTokens = Number.isFinite(rawOutput) && Math.floor(rawOutput) > 0
    ? Math.floor(rawOutput)
    : (isClaude ? 64000 : 65536);
  const thinkingStyle = supportsThinking ? (isClaude ? 'budget' : 'level') : 'none';
  const reasoningEfforts = supportsThinking
    ? (/(?:^|[-_ ])xhigh(?:$|[-_ ])/i.test(id) ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high'])
    : [];
  const defaultEffort = supportsThinking ? 'high' : 'off';
  const quotaInfo = isRecord(info?.quotaInfo) ? info.quotaInfo : {};

  const modelProvider = asString(info?.modelProvider);
  const apiProvider = asString(info?.apiProvider);
  const supportsPdf = info?.supportsPdf === undefined ? isGemini : Boolean(info.supportsPdf);
  const supportsJsonSchemaOutput = info?.supportsJsonSchemaOutput === undefined
    ? !isClaude
    : Boolean(info.supportsJsonSchemaOutput);

  return {
    id,
    name: asString(info?.displayName) || asString(info?.label) || asString(info?.name) || id,
    source: 'discovered',
    runtimeId: id,
    available: true,
    ...(modelProvider ? { modelProvider } : {}),
    ...(apiProvider ? { apiProvider } : {}),
    inputModalities,
    outputModalities: ['text'],
    supportsPdf,
    supportsJsonSchemaOutput,
    contextWindow,
    maxTokens,
    reasoningEfforts,
    thinkingStyle,
    defaultEffort,
    runtimeByEffort: {
      off: id,
      low: id,
      medium: id,
      high: id,
      xhigh: id,
    },
    availableMatch: new RegExp(`^${escapeRegExp(id)}$`, 'i'),
    ...(clampFraction(quotaInfo.remainingFraction) !== undefined
      ? { remainingFraction: clampFraction(quotaInfo.remainingFraction) }
      : {}),
    ...(quotaInfo.resetTime ? { resetTime: String(quotaInfo.resetTime) } : {}),
  };
}

export function normalizeDiscoveredEntry(raw) {
  if (!isRecord(raw)) return undefined;
  const id = asString(raw.id)?.trim();
  if (!id || MODEL_BY_ID.has(id)) return undefined;
  const base = buildDiscoveredModel(id, {
    displayName: raw.name,
    contextWindow: raw.contextWindow,
    maxTokens: raw.maxTokens,
    modelProvider: raw.modelProvider,
    apiProvider: raw.apiProvider,
    supportsPdf: raw.supportsPdf,
    supportsJsonSchemaOutput: raw.supportsJsonSchemaOutput,
    supportsImages: Array.isArray(raw.inputModalities) ? raw.inputModalities.includes('image') : undefined,
    supportsThinking: Array.isArray(raw.reasoningEfforts) ? raw.reasoningEfforts.length > 0 : undefined,
    quotaInfo: {
      remainingFraction: raw.remainingFraction,
      resetTime: raw.resetTime,
    },
  });
  const runtimeId = asString(raw.runtimeId)?.trim() || base.runtimeId;
  return {
    ...base,
    runtimeId,
    runtimeByEffort: {
      off: runtimeId,
      low: runtimeId,
      medium: runtimeId,
      high: runtimeId,
      xhigh: runtimeId,
    },
    ...(raw.available !== undefined ? { available: Boolean(raw.available) } : {}),
    ...(Array.isArray(raw.inputModalities) && raw.inputModalities.length ? { inputModalities: raw.inputModalities } : {}),
    ...(Array.isArray(raw.outputModalities) && raw.outputModalities.length ? { outputModalities: raw.outputModalities } : {}),
    ...(Array.isArray(raw.reasoningEfforts) ? { reasoningEfforts: raw.reasoningEfforts } : {}),
    ...(asString(raw.thinkingStyle) ? { thinkingStyle: raw.thinkingStyle } : {}),
    ...(asString(raw.defaultEffort) ? { defaultEffort: raw.defaultEffort } : {}),
  };
}

const SPECIALIZED_INTERNAL_RUNTIME_RE = /(?:^|[-_])(?:worker|orchestrator)(?:$|[-_])/i;
const SPECIALIZED_INTERNAL_LABEL_RE = /\((?:worker|orchestrator)\)/i;

function isExcludedRuntimeModel(runtimeId, info, { allowSpecialized = false } = {}) {
  const trimmedId = String(runtimeId || '').trim();
  if (!trimmedId || !isRecord(info)) return true;
  if (info.isInternal === true || info.disabled === true || /disabled/i.test(trimmedId)) return true;
  if (trimmedId.startsWith('chat_') || trimmedId.startsWith('tab_')) return true;
  if (!allowSpecialized) {
    const displayLabel = [info.displayName, info.label, info.name].filter((v) => typeof v === 'string').join(' ');
    if (SPECIALIZED_INTERNAL_RUNTIME_RE.test(trimmedId) || SPECIALIZED_INTERNAL_LABEL_RE.test(displayLabel)) {
      return true;
    }
  }
  return false;
}

export function discoverUnknownModels(modelsObj) {
  if (!isRecord(modelsObj)) return [];
  const claimed = new Set();
  for (const builtin of CLIENT_MODELS) {
    for (const hit of availableModelMatches(modelsObj, builtin)) {
      claimed.add(hit.runtimeId);
    }
  }
  const discovered = [];
  for (const [runtimeId, info] of Object.entries(modelsObj)) {
    const trimmedId = String(runtimeId || '').trim();
    if (claimed.has(runtimeId)) continue;
    if (isExcludedRuntimeModel(trimmedId, info, { allowSpecialized: false })) continue;
    if (MODEL_BY_ID.has(trimmedId)) continue;
    discovered.push(buildDiscoveredModel(trimmedId, info));
  }
  discovered.sort((a, b) => a.id.localeCompare(b.id));
  return discovered;
}

export function getModel(modelId, extraModels) {
  const key = String(modelId || '').trim();
  if (!key) return undefined;
  const builtin = MODEL_BY_ID.get(key);
  if (builtin) return builtin;
  if (Array.isArray(extraModels)) {
    const found = extraModels.find((item) => isRecord(item) && item.id === key);
    if (found) return normalizeDiscoveredEntry(found) || found;
  } else if (extraModels instanceof Map) {
    const found = extraModels.get(key);
    if (found) return normalizeDiscoveredEntry(found) || found;
  }
  return undefined;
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
  if (e === 'xhigh' || e === 'extra-high' || e === 'extra') return 'xhigh';
  if (e === 'minimal') return 'minimal';
  if (e === 'low' || e === 'medium' || e === 'high') return e;
  return 'high';
}

export function resolveStaticRuntimeModel(model, effort) {
  const e = normalizeEffort(effort);
  const map = model.runtimeByEffort || {};
  return map[e] || map.high || map.medium || map.low || map.off || model.runtimeId || model.id;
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
    source: model.source === 'discovered' ? 'discovered' : 'builtin',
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
  if (!modelsObj || typeof modelsObj !== 'object' || !model?.availableMatch) return results;
  const allowSpecialized = SPECIALIZED_INTERNAL_RUNTIME_RE.test(String(model.id || ''));
  for (const [runtimeId, info] of Object.entries(modelsObj)) {
    const trimmedId = String(runtimeId || '').trim();
    if (isExcludedRuntimeModel(trimmedId, info, { allowSpecialized })) continue;
    const labels = [trimmedId, info.displayName, info.label, info.name, info.modelName]
      .filter((v) => typeof v === 'string');
    if (labels.some((label) => model.availableMatch.test(label))) {
      results.push({ runtimeId, info });
    }
  }
  return results;
}
