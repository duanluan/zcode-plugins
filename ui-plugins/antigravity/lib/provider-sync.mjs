// 把插件网关写成 ZCode 的自定义供应商：
// - 新版：~/.zcode/v2/provider_config.json（providerConfigRules / modelConfigRules）
// - 旧版：~/.zcode/v2/config.json（provider.<id>）
// 写入前备份，只改本插件管理标记归属的条目。

import fs from 'node:fs';
import path from 'node:path';
import {
  backupDir,
  isRecord,
  jsonString,
  readJsonFile,
  writeFileAtomic,
  zcodeConfigPath,
  zcodeProviderConfigPath,
} from './paths.mjs';
import { MANAGED_MARKER } from './config.mjs';

const GOOGLE_GENAI_REASONING_MAP = `{
  "generationConfig": {
    "thinkingConfig": {
      "thinkingLevel": reasoningLevel
    }
  }
}`;

export function providerBaseURL(port) {
  return `http://127.0.0.1:${port}`;
}

export function providerGenAIBaseURL(port) {
  return `${providerBaseURL(port)}/v1beta`;
}

function readRawObject(file, { required = false, label = file } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (!required && error && error.code === 'ENOENT') return { exists: false, raw: '', root: undefined };
    throw new Error(`读取 ${label} 失败：${error?.message || error}`);
  }
  const cleaned = raw.replace(/^\uFEFF/, '');
  let root;
  try {
    root = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(`${label} 不是有效 JSON（未修改）：${error?.message || error}`);
  }
  if (!isRecord(root)) throw new Error(`${label} 顶层必须是对象（未修改）`);
  return { exists: true, raw, root };
}

function isManagedLegacyProvider(provider) {
  return isRecord(provider) && provider[MANAGED_MARKER] === 1;
}

export function isOwnedModernProviderRule(rule, config) {
  if (!isRecord(rule) || rule.providerId !== config.providerId) return false;
  const ruleConfig = isRecord(rule.config) ? rule.config : {};
  const api = isRecord(ruleConfig.api) ? ruleConfig.api : {};
  const access = isRecord(ruleConfig.access) ? ruleConfig.access : {};
  const fieldsMatch = rule.providerName === config.providerName
    && api.type === 'google-generative-ai'
    && access.type === 'api-key';
  if (!fieldsMatch) return false;
  if (config.managedProviderId === config.providerId) return true;
  // 兼容旧版本已写入但没有归属记录的条目：必须同时匹配本机地址与本机 API Key。
  const apiKeyMatches = typeof config.apiKey === 'string' && config.apiKey !== '' && access.apiKey === config.apiKey;
  let baseUrlMatches = false;
  try {
    const parsed = new URL(String(api.baseUrl || ''));
    const hostOk = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const pathOk = parsed.pathname === '/v1beta' || parsed.pathname === '/v1beta/';
    baseUrlMatches = parsed.protocol === 'http:' && hostOk && pathOk;
  } catch { /* 非法地址不算本插件条目 */ }
  return apiKeyMatches && baseUrlMatches;
}

function matchingModernProviderRules(providerConfig, config) {
  const rules = providerConfig?.root?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return [];
  return rules.filter((rule) => isRecord(rule) && rule.providerId === config.providerId);
}

function isOwnedModernProviderConfig(providerConfig, config) {
  const rules = matchingModernProviderRules(providerConfig, config);
  if (rules.length > 0) return rules.every((rule) => isOwnedModernProviderRule(rule, config));
  return config.managedProviderId === config.providerId;
}

function backupFile(file, raw, reason) {
  fs.mkdirSync(backupDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const safeReason = String(reason || 'backup').replace(/[^a-zA-Z0-9_-]/g, '-');
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = attempt ? `-${String(attempt).padStart(2, '0')}` : '';
    const dest = path.join(backupDir(), `${path.basename(file)}-${stamp}-${safeReason}${suffix}.bak`);
    try {
      fs.writeFileSync(dest, raw, { mode: 0o600, flag: 'wx' });
      try { fs.chmodSync(dest, 0o600); } catch { /* Windows */ }
      pruneBackups(path.basename(file));
      return dest;
    } catch (error) {
      if (error && error.code === 'EEXIST') continue;
      throw new Error(`备份 ${file} 失败，未修改原文件：${error?.message || error}`);
    }
  }
  throw new Error(`备份 ${file} 失败：同一时间戳的备份过多`);
}

function pruneBackups(prefix) {
  try {
    const files = fs.readdirSync(backupDir())
      .filter((name) => name.startsWith(`${prefix}-`) && name.endsWith('.bak'))
      .sort();
    while (files.length > 20) {
      const old = files.shift();
      try { fs.unlinkSync(path.join(backupDir(), old)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function commitWrites(updates) {
  const effective = updates.filter((update) => update.after && (!update.exists || update.before !== update.after));
  if (!effective.length) return { backup: '', changed: false };
  let firstBackup = '';
  for (const update of effective) {
    if (!update.exists) continue;
    const backup = backupFile(update.path, update.before, update.reason);
    if (!firstBackup) firstBackup = backup;
  }
  const written = [];
  try {
    for (const update of effective) {
      writeFileAtomic(update.path, update.after, 0o600);
      const actual = fs.readFileSync(update.path, 'utf8');
      if (actual !== update.after) throw new Error(`${update.path} 写后校验失败`);
      written.push(update);
    }
  } catch (error) {
    for (let i = written.length - 1; i >= 0; i--) {
      const prev = written[i];
      try {
        if (prev.exists) writeFileAtomic(prev.path, prev.before, 0o600);
        else { try { fs.unlinkSync(prev.path); } catch { /* ignore */ } }
      } catch { /* ignore rollback failure, report original error */ }
    }
    throw new Error(`写入 ZCode 配置失败，已尝试回退${firstBackup ? `（备份：${firstBackup}）` : ''}：${error?.message || error}`);
  }
  return { backup: firstBackup, changed: written.length > 0 };
}

function legacyModelEntry(model, index) {
  const variants = (model.reasoningEfforts || []).filter((level) => ['low', 'medium', 'high'].includes(level));
  const entry = {
    ...(model.name && model.name !== model.id ? { name: model.name } : {}),
    limit: { context: model.contextWindow, output: model.maxTokens },
    modalities: { input: model.inputModalities || ['text'], output: model.outputModalities || ['text'] },
    zcode: { modified: false, priority: 200 + index },
  };
  if (variants.length) {
    entry.reasoning = {
      enabled: true,
      variants,
      defaultVariant: variants.includes('high') ? 'high' : variants[variants.length - 1],
    };
  }
  return entry;
}

function buildLegacyProvider(config, models) {
  const modelMap = {};
  models.forEach((model, index) => {
    modelMap[model.id] = legacyModelEntry(model, index);
  });
  return {
    name: config.providerName,
    kind: 'anthropic',
    options: {
      apiKey: config.apiKey,
      baseURL: providerBaseURL(config.port),
      apiKeyRequired: true,
    },
    enabled: true,
    source: 'custom',
    models: modelMap,
    [MANAGED_MARKER]: 1,
  };
}

function buildModelRule(providerId, model) {
  const inputs = new Set(model.inputModalities || ['text']);
  const properties = {
    contextWindow: model.contextWindow,
    inputFormat: {
      supportsText: true,
      supportsImage: inputs.has('image'),
      supportsAudio: inputs.has('audio'),
      supportsVideo: inputs.has('video'),
      supportsPdf: Boolean(model.supportsPdf),
    },
    supportsJsonSchemaOutput: Boolean(model.supportsJsonSchemaOutput),
  };
  const optionSpecs = {
    maxOutputTokens: { max: model.maxTokens },
  };
  if ((model.thinkingStyle === 'level' || model.thinkingStyle === 'budget')
    && Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length) {
    optionSpecs.reasoningLevel = {
      values: model.reasoningEfforts,
      map: GOOGLE_GENAI_REASONING_MAP,
    };
  } else {
    optionSpecs.reasoningLevel = {
      values: ['disabled'],
      map: '{}',
    };
  }
  return {
    providerId,
    modelId: model.id,
    config: { enabled: true, properties, optionSpecs },
  };
}

function buildProviderRule(config, models) {
  const ids = models.map((model) => model.id);
  return {
    providerId: config.providerId,
    providerName: config.providerName,
    enabled: true,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: config.apiKey },
      api: { type: 'google-generative-ai', baseUrl: providerGenAIBaseURL(config.port) },
      personalModelIds: ids,
      modelOrder: ids,
    },
  };
}

function prepareModernConfig({ providerConfig, owned, config, models }) {
  const root = isRecord(providerConfig?.root) ? providerConfig.root : { schemaVersion: 1, config: {} };
  if (root.schemaVersion !== undefined && String(root.schemaVersion) !== '1') {
    throw new Error('不支持的 ZCode provider_config.json 版本（schemaVersion 不是 1），未修改配置');
  }
  const next = structuredClone(root);
  if (next.schemaVersion === undefined) next.schemaVersion = 1;
  if (!isRecord(next.config)) next.config = {};
  const cfg = next.config;
  if (!isRecord(cfg.providerConfigRules)) cfg.providerConfigRules = {};
  if (!isRecord(cfg.modelConfigRules)) cfg.modelConfigRules = {};
  const providerRulesRoot = cfg.providerConfigRules;
  const modelRulesRoot = cfg.modelConfigRules;
  if (!Array.isArray(providerRulesRoot.providerRules)) providerRulesRoot.providerRules = [];
  if (!Array.isArray(modelRulesRoot.providerModelRules)) modelRulesRoot.providerModelRules = [];
  if (!Array.isArray(modelRulesRoot.manualProviderModelRules)) modelRulesRoot.manualProviderModelRules = [];

  let foundExisting = false;
  for (const [rootObj, key] of [
    [providerRulesRoot, 'providerRules'],
    [modelRulesRoot, 'providerModelRules'],
  ]) {
    const kept = [];
    for (const rule of rootObj[key]) {
      if (!isRecord(rule)) throw new Error(`ZCode ${key} 包含无效规则，拒绝覆盖`);
      if (rule.providerId === config.providerId) {
        foundExisting = true;
        continue;
      }
      kept.push(rule);
    }
    rootObj[key] = kept;
  }
  if (foundExisting && !owned) {
    throw new Error(`ZCode provider_config.json 已存在同名 Provider ${config.providerId}，但它不是本插件创建的；为避免覆盖用户配置已停止`);
  }

  if (!models.length) throw new Error('没有可写入 ZCode 的模型');
  const ids = models.map((model) => model.id);
  const manualModelIds = new Set(
    modelRulesRoot.manualProviderModelRules
      .filter((rule) => isRecord(rule) && rule.providerId === config.providerId && typeof rule.modelId === 'string')
      .map((rule) => rule.modelId),
  );
  providerRulesRoot.providerRules.push(buildProviderRule(config, models));
  for (const model of models) {
    // ZCode 禁止同一 (providerId, modelId) 同时出现在 providerModelRules 与 manualProviderModelRules
    if (manualModelIds.has(model.id)) continue;
    modelRulesRoot.providerModelRules.push(buildModelRule(config.providerId, model));
  }

  const selection = isRecord(cfg.defaultModelSelection) ? cfg.defaultModelSelection : {};
  if (!Object.keys(selection).length || selection.providerId === config.providerId) {
    const chosen = ids.includes(selection.modelId) ? selection.modelId : ids[0];
    const chosenModel = models.find((model) => model.id === chosen);
    const hasThinking = (chosenModel?.thinkingStyle === 'level' || chosenModel?.thinkingStyle === 'budget')
      && Array.isArray(chosenModel?.reasoningEfforts) && chosenModel.reasoningEfforts.length > 0;
    const levels = hasThinking ? chosenModel.reasoningEfforts : ['disabled'];
    const prevLevel = isRecord(selection.options) && typeof selection.options.reasoningLevel === 'string'
      ? selection.options.reasoningLevel
      : '';
    const defaultLevel = (selection.modelId === chosen && levels.includes(prevLevel))
      ? prevLevel
      : (levels.includes(chosenModel?.defaultEffort) ? chosenModel.defaultEffort : levels[levels.length - 1]);
    cfg.defaultModelSelection = {
      providerId: config.providerId,
      modelId: chosen,
      options: { reasoningLevel: defaultLevel },
    };
  }
  return next;
}

function prepareModernRemoval({ providerConfig, owned, config }) {
  if (!providerConfig.exists) return null;
  const next = structuredClone(providerConfig.root);
  if (!isRecord(next.config)) return null;
  const cfg = next.config;
  let found = false;
  for (const [rootObj, key] of [
    [cfg.providerConfigRules, 'providerRules'],
    [cfg.modelConfigRules, 'providerModelRules'],
  ]) {
    if (!isRecord(rootObj) || !Array.isArray(rootObj[key])) continue;
    const kept = [];
    for (const rule of rootObj[key]) {
      if (isRecord(rule) && rule.providerId === config.providerId) {
        found = true;
        continue;
      }
      kept.push(rule);
    }
    rootObj[key] = kept;
  }
  if (found && !owned) {
    throw new Error('ZCode provider_config.json 存在同名 Provider，但无法确认归属，拒绝删除');
  }
  if (isRecord(cfg.defaultModelSelection) && cfg.defaultModelSelection.providerId === config.providerId) {
    delete cfg.defaultModelSelection;
    found = true;
  }
  if (Array.isArray(cfg.providerOrder)) {
    const kept = cfg.providerOrder.filter((id) => id !== config.providerId);
    if (kept.length !== cfg.providerOrder.length) found = true;
    cfg.providerOrder = kept;
  }
  return found ? next : null;
}

export function syncZCodeProvider({ config, models }) {
  if (!models || !models.length) throw new Error('没有可写入 ZCode 的模型');
  const legacyRead = readRawObject(zcodeConfigPath(), { required: false, label: 'ZCode config.json' });
  const modernRead = readRawObject(zcodeProviderConfigPath(), { required: false, label: 'ZCode provider_config.json' });

  let legacyAfter = null;
  if (legacyRead.exists) {
    const legacyRoot = structuredClone(legacyRead.root);
    if (!isRecord(legacyRoot.provider)) legacyRoot.provider = {};
    const existing = legacyRoot.provider[config.providerId];
    if (existing !== undefined && !isManagedLegacyProvider(existing)) {
      throw new Error(`ZCode 已存在同名 Provider "${config.providerId}"，但它不是本插件创建的；为避免覆盖用户配置已停止`);
    }
    legacyRoot.provider[config.providerId] = buildLegacyProvider(config, models);
    legacyAfter = jsonString(legacyRoot);
  }

  const modernOwned = isOwnedModernProviderConfig(modernRead, config);
  const modernAfterObj = prepareModernConfig({
    providerConfig: modernRead,
    owned: modernOwned,
    config,
    models,
  });
  const modernAfter = jsonString(modernAfterObj);

  const updates = [];
  if (legacyAfter) {
    updates.push({
      path: zcodeConfigPath(),
      exists: true,
      before: legacyRead.raw,
      after: legacyAfter,
      reason: 'before-sync',
    });
  }
  updates.push({
    path: zcodeProviderConfigPath(),
    exists: modernRead.exists,
    before: modernRead.raw,
    after: modernAfter,
    reason: 'provider-before-sync',
  });
  const { backup, changed } = commitWrites(updates);
  return {
    backup,
    changed,
    providerId: config.providerId,
    providerName: config.providerName,
    baseURL: providerBaseURL(config.port),
    apiBaseURL: providerGenAIBaseURL(config.port),
    models: models.map((model) => model.id),
  };
}

export function removeZCodeProvider({ config }) {
  const legacyRead = readRawObject(zcodeConfigPath(), { required: false, label: 'ZCode config.json' });
  const modernRead = readRawObject(zcodeProviderConfigPath(), { required: false, label: 'ZCode provider_config.json' });
  if (!legacyRead.exists && !modernRead.exists) {
    return { changed: false, removed: false, message: '没有找到 ZCode 配置文件，无需删除' };
  }
  let owned = false;
  let legacyAfter = null;
  let legacyFound = false;
  if (legacyRead.exists) {
    const legacyRoot = structuredClone(legacyRead.root);
    if (isRecord(legacyRoot.provider) && legacyRoot.provider[config.providerId] !== undefined) {
      if (!isManagedLegacyProvider(legacyRoot.provider[config.providerId])) {
        throw new Error(`ZCode config.json 中的同名 Provider "${config.providerId}" 不是本插件创建的，拒绝删除`);
      }
      owned = true;
      legacyFound = true;
      delete legacyRoot.provider[config.providerId];
      legacyAfter = jsonString(legacyRoot);
    }
  }
  const modernOwned = isOwnedModernProviderConfig(modernRead, config);
  const modernAfterObj = prepareModernRemoval({
    providerConfig: modernRead,
    owned: modernOwned,
    config,
  });
  const modernAfter = modernAfterObj ? jsonString(modernAfterObj) : null;
  if (!legacyFound && !modernAfter) {
    return { changed: false, removed: false, message: `ZCode 中没有本插件的 Provider（${config.providerId}），无需删除` };
  }
  const updates = [];
  if (legacyAfter) {
    updates.push({
      path: zcodeConfigPath(),
      exists: legacyRead.exists,
      before: legacyRead.raw,
      after: legacyAfter,
      reason: 'before-remove',
    });
  }
  if (modernAfter) {
    updates.push({
      path: zcodeProviderConfigPath(),
      exists: modernRead.exists,
      before: modernRead.raw,
      after: modernAfter,
      reason: 'provider-before-remove',
    });
  }
  const { backup, changed } = commitWrites(updates);
  return { changed, removed: true, backup, providerId: config.providerId };
}

export function updateManagedBaseURLIfNeeded({ config, port }) {
  if (config.port === port) return { changed: false };
  const updates = [];
  const legacyRead = readRawObject(zcodeConfigPath(), { required: false, label: 'ZCode config.json' });
  if (legacyRead.exists) {
    const provider = isRecord(legacyRead.root.provider) ? legacyRead.root.provider[config.providerId] : undefined;
    if (isManagedLegacyProvider(provider)) {
      const legacyRoot = structuredClone(legacyRead.root);
      legacyRoot.provider[config.providerId].options = {
        ...(isRecord(legacyRoot.provider[config.providerId].options) ? legacyRoot.provider[config.providerId].options : {}),
        baseURL: providerBaseURL(port),
      };
      updates.push({
        path: zcodeConfigPath(),
        exists: true,
        before: legacyRead.raw,
        after: jsonString(legacyRoot),
        reason: 'before-port-update',
      });
    }
  }
  const modernRead = readRawObject(zcodeProviderConfigPath(), { required: false, label: 'ZCode provider_config.json' });
  if (modernRead.exists) {
    const next = structuredClone(modernRead.root);
    const rules = next?.config?.providerConfigRules?.providerRules;
    if (Array.isArray(rules)) {
      let touched = false;
      for (const rule of rules) {
        if (isOwnedModernProviderRule(rule, config) && isRecord(rule.config.api)) {
          rule.config.api.baseUrl = providerGenAIBaseURL(port);
          touched = true;
        }
      }
      if (touched) {
        updates.push({
          path: zcodeProviderConfigPath(),
          exists: true,
          before: modernRead.raw,
          after: jsonString(next),
          reason: 'provider-before-port-update',
        });
      }
    }
  }
  if (!updates.length) return { changed: false };
  const result = commitWrites(updates);
  return { changed: result.changed, backup: result.backup };
}
