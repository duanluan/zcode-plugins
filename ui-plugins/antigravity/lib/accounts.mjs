// 多账号档案管理（~/.zcode/antigravity-accounts.json）：
// - 每个账号档案严格隔离凭据、projectId、启用模型清单（enabledModels）与上游目录缓存
// - 仅支持手动切换激活账号，不做自动轮换
// - 别名大小写不敏感唯一且拒绝 Windows 保留设备名，防止跨平台缓存路径碰撞
// - 所有写入经跨进程文件锁保护；损坏的账号文件拒绝静默覆盖

import fs from 'node:fs';
import path from 'node:path';
import {
  accountsPath,
  accountCachePath,
  backupDir,
  cachePath,
  credentialPath,
  isRecord,
  isWindowsReservedName,
  asString,
  readJsonSafe,
  withFileLockSync,
  writeJsonAtomic,
} from './paths.mjs';
import { DEFAULT_ENABLED_MODELS, loadPluginConfig, updatePluginConfig } from './config.mjs';

const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

export function normalizeAlias(raw) {
  return String(raw ?? '').trim();
}

export function validateAlias(raw) {
  const alias = normalizeAlias(raw);
  if (!alias) throw new Error('账号别名不能为空');
  if (!ALIAS_RE.test(alias)) {
    throw new Error(`账号别名 "${alias}" 无效：只能包含字母、数字、点、下划线和连字符，且以字母或数字开头（最长 48 字符）`);
  }
  if (isWindowsReservedName(alias)) {
    throw new Error(`账号别名 "${alias}" 与 Windows 系统保留名称冲突，请换一个别名`);
  }
  return alias;
}

function findAliasCaseInsensitive(accounts, alias) {
  const key = String(alias || '').trim();
  const lower = key.toLowerCase();
  if (!lower || !isRecord(accounts)) return undefined;
  if (Object.hasOwn(accounts, key)) return key;
  return Object.keys(accounts).find((existing) => existing.toLowerCase() === lower);
}

export function deriveAliasFromEmail(email, existingAliases = []) {
  const taken = new Set([...existingAliases].map((item) => String(item).toLowerCase()));
  const local = String(email || '').split('@')[0] || 'account';
  let base = local
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '')
    .slice(0, 40);
  if (!base || isWindowsReservedName(base)) base = 'account';
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 40)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 32)}-${Date.now().toString(36)}`;
}

function normalizeModelList(raw, fallback = DEFAULT_ENABLED_MODELS) {
  if (!Array.isArray(raw)) return fallback.slice();
  return [...new Set(raw.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))];
}

function normalizeAccountRecord(alias, raw) {
  if (!isRecord(raw)) return undefined;
  const refresh = asString(raw.refresh);
  const access = asString(raw.access);
  if (!refresh && !access) return undefined;
  const now = new Date().toISOString();
  return {
    alias,
    refresh: refresh || '',
    access: access || '',
    expires: Number.isFinite(Number(raw.expires)) ? Number(raw.expires) : 0,
    projectId: asString(raw.projectId) || '',
    email: asString(raw.email) || '',
    enabledModels: normalizeModelList(raw.enabledModels, DEFAULT_ENABLED_MODELS),
    createdAt: asString(raw.createdAt) || now,
    updatedAt: asString(raw.updatedAt) || now,
  };
}

function emptyStore() {
  return { schemaVersion: 1, active: '', accounts: {} };
}

function backupLegacyCredential(rawText) {
  try {
    fs.mkdirSync(backupDir(), { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const dest = path.join(backupDir(), `antigravity-oauth.json-${stamp}-before-accounts-migration.bak`);
    fs.writeFileSync(dest, rawText, { mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(dest, 0o600); } catch { /* Windows */ }
  } catch { /* 备份失败不阻断迁移 */ }
}

function cleanupLegacyMigrationBackups() {
  try {
    const dir = backupDir();
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('antigravity-oauth.json-') && name.endsWith('-before-accounts-migration.bak')) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function readAccountsFileStrict() {
  const file = accountsPath();
  let rawText;
  try {
    rawText = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`读取账号档案文件 ${file} 失败（未修改原文件）：${error?.message || error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`账号档案文件 ${file} 不是有效 JSON（未修改原文件）：${error?.message || error}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`账号档案文件 ${file} 顶层必须是 JSON 对象（未修改原文件）`);
  }
  return parsed;
}

function migrateLegacyUnlocked() {
  const storeFile = accountsPath();
  if (fs.existsSync(storeFile)) return null;
  const legacyFile = credentialPath();
  if (!fs.existsSync(legacyFile)) return null;
  let legacyRawText = '';
  let legacy;
  try {
    legacyRawText = fs.readFileSync(legacyFile, 'utf8');
    legacy = JSON.parse(legacyRawText.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!isRecord(legacy) || (!asString(legacy.refresh) && !asString(legacy.access))) return null;
  backupLegacyCredential(legacyRawText);

  let inheritedModels = DEFAULT_ENABLED_MODELS.slice();
  try {
    const cfg = loadPluginConfig();
    if (cfg && Array.isArray(cfg.enabledModels) && cfg.enabledModels.length) {
      inheritedModels = cfg.enabledModels.slice();
    }
  } catch { /* 配置损坏时不阻断账号读取 */ }

  const alias = deriveAliasFromEmail(legacy.email, []);
  const now = new Date().toISOString();
  const record = normalizeAccountRecord(alias, {
    ...legacy,
    enabledModels: inheritedModels,
    createdAt: now,
    updatedAt: now,
  });
  if (!record) return null;
  const store = {
    schemaVersion: 1,
    active: alias,
    accounts: { [alias]: record },
  };
  writeJsonAtomic(storeFile, store, 0o600);

  const legacyCache = readJsonSafe(cachePath(), null);
  if (isRecord(legacyCache)) {
    try {
      writeJsonAtomic(accountCachePath(alias), legacyCache, 0o600);
    } catch { /* 缓存迁移失败不阻断 */ }
  }
  try {
    const cfg = loadPluginConfig();
    if (cfg) updatePluginConfig({ activeAccount: alias, enabledModels: record.enabledModels });
  } catch { /* 忽略 */ }
  return store;
}

function readAccountStoreUnlocked() {
  if (!fs.existsSync(accountsPath()) && fs.existsSync(credentialPath())) {
    const migrated = migrateLegacyUnlocked();
    if (migrated) return migrated;
  }
  const raw = readAccountsFileStrict();
  if (!raw) return emptyStore();
  const accounts = {};
  if (isRecord(raw.accounts)) {
    for (const [alias, value] of Object.entries(raw.accounts)) {
      const normalized = normalizeAccountRecord(alias, value);
      if (normalized) accounts[alias] = normalized;
    }
  }
  const aliases = Object.keys(accounts);
  let active = asString(raw.active) || '';
  if (active && !Object.hasOwn(accounts, active)) active = aliases[0] || '';
  if (!active && aliases.length) active = aliases[0];
  return { schemaVersion: 1, active, accounts };
}

export function readAccountStore() {
  if (!fs.existsSync(accountsPath()) && fs.existsSync(credentialPath())) {
    return withFileLockSync('accounts', () => readAccountStoreUnlocked());
  }
  return readAccountStoreUnlocked();
}

function saveAccountStoreUnlocked(store) {
  const accounts = {};
  for (const [alias, value] of Object.entries(store?.accounts || {})) {
    const normalized = normalizeAccountRecord(alias, value);
    if (normalized) accounts[alias] = normalized;
  }
  const aliases = Object.keys(accounts);
  let active = asString(store?.active) || '';
  if (active && !Object.hasOwn(accounts, active)) active = aliases[0] || '';
  if (!active && aliases.length) active = aliases[0];
  const next = { schemaVersion: 1, active, accounts };
  writeJsonAtomic(accountsPath(), next, 0o600);
  return next;
}

export function saveAccountStore(store) {
  return withFileLockSync('accounts', () => saveAccountStoreUnlocked(store));
}

function mirrorActiveToConfig(store) {
  try {
    const cfg = loadPluginConfig();
    if (!cfg) return;
    const active = store.active && Object.hasOwn(store.accounts, store.active)
      ? store.accounts[store.active]
      : undefined;
    if (active) {
      updatePluginConfig({ activeAccount: active.alias, enabledModels: active.enabledModels });
    } else if (cfg.activeAccount) {
      updatePluginConfig({ activeAccount: '', enabledModels: DEFAULT_ENABLED_MODELS });
    }
  } catch { /* 配置未初始化或损坏时不阻断账号操作 */ }
}

export function hasAnyAccount() {
  if (fs.existsSync(accountsPath())) {
    try {
      const store = readAccountStore();
      return Object.keys(store.accounts).length > 0;
    } catch {
      return false;
    }
  }
  const legacy = readJsonSafe(credentialPath(), null);
  return Boolean(isRecord(legacy) && (asString(legacy.refresh) || asString(legacy.access)));
}

export function listAccounts() {
  const store = readAccountStore();
  return Object.values(store.accounts).map((acc) => ({
    alias: acc.alias,
    active: acc.alias === store.active,
    email: acc.email || undefined,
    projectId: acc.projectId || undefined,
    expires: acc.expires || undefined,
    enabledModels: acc.enabledModels.slice(),
    createdAt: acc.createdAt,
    updatedAt: acc.updatedAt,
  }));
}

export function getAccount(alias) {
  const store = readAccountStore();
  const key = findAliasCaseInsensitive(store.accounts, alias);
  return key ? store.accounts[key] : undefined;
}

export function getActiveAccount() {
  const store = readAccountStore();
  if (!store.active || !Object.hasOwn(store.accounts, store.active)) return undefined;
  return store.accounts[store.active];
}

export function findAccountByEmail(email) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return undefined;
  const store = readAccountStore();
  return Object.values(store.accounts).find((acc) => String(acc.email || '').trim().toLowerCase() === target);
}

function mergeCredentialFields(existing, incoming) {
  const out = { ...(existing || {}) };
  if (isRecord(incoming)) {
    if (asString(incoming.refresh)) out.refresh = incoming.refresh;
    if (asString(incoming.access)) out.access = incoming.access;
    if (Number.isFinite(Number(incoming.expires)) && Number(incoming.expires) > 0) {
      out.expires = Number(incoming.expires);
    }
    if (asString(incoming.email)) out.email = incoming.email;
    if (asString(incoming.projectId)) out.projectId = incoming.projectId;
  }
  return out;
}

export function upsertAccountLogin(credentials, { requestedAlias, defaultEnabledModels } = {}) {
  return withFileLockSync('accounts', () => {
    const store = readAccountStoreUnlocked();
    const now = new Date().toISOString();
    const fallbackModels = Array.isArray(defaultEnabledModels) && defaultEnabledModels.length
      ? normalizeModelList(defaultEnabledModels)
      : DEFAULT_ENABLED_MODELS.slice();

    let targetAlias = '';
    let action = 'created';
    const explicit = normalizeAlias(requestedAlias);
    if (explicit) {
      const validated = validateAlias(explicit);
      const existingKey = findAliasCaseInsensitive(store.accounts, validated);
      if (existingKey) {
        const existingRec = store.accounts[existingKey];
        const existingEmail = String(existingRec?.email || '').trim().toLowerCase();
        const incomingEmail = String(credentials?.email || '').trim().toLowerCase();
        if (existingEmail && incomingEmail && existingEmail !== incomingEmail) {
          throw new Error(`账号别名 "${validated}" 已被另一个邮箱（${existingRec.email}，档案 ${existingKey}）占用；请换一个别名或先删除原档案`);
        }
        targetAlias = existingKey;
        action = 'updated';
      } else {
        targetAlias = validated;
        action = 'created';
      }
    } else {
      const matched = credentials?.email
        ? Object.values(store.accounts).find(
          (acc) => String(acc.email || '').trim().toLowerCase() === String(credentials.email).trim().toLowerCase(),
        )
        : undefined;
      if (matched) {
        targetAlias = matched.alias;
        action = 'updated';
      } else {
        targetAlias = deriveAliasFromEmail(credentials?.email, Object.keys(store.accounts));
        action = 'created';
      }
    }

    const existing = Object.hasOwn(store.accounts, targetAlias) ? store.accounts[targetAlias] : undefined;
    const merged = mergeCredentialFields(existing, credentials);
    const record = normalizeAccountRecord(targetAlias, {
      ...merged,
      enabledModels: Array.isArray(existing?.enabledModels) ? existing.enabledModels : fallbackModels,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    });
    if (!record) throw new Error('无效的登录凭据，无法保存账号档案');

    store.accounts[targetAlias] = record;
    store.active = targetAlias;
    const saved = saveAccountStoreUnlocked(store);
    mirrorActiveToConfig(saved);
    return { alias: targetAlias, action, account: saved.accounts[targetAlias] };
  });
}

export function updateAccountCredentials(alias, credentials) {
  return withFileLockSync('accounts', () => {
    const store = readAccountStoreUnlocked();
    const rawKey = normalizeAlias(alias) || store.active;
    const key = findAliasCaseInsensitive(store.accounts, rawKey);
    if (!key || !store.accounts[key]) return undefined;
    const existing = store.accounts[key];
    const merged = mergeCredentialFields(existing, credentials);
    const updated = normalizeAccountRecord(key, {
      ...merged,
      enabledModels: existing.enabledModels,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    });
    if (!updated) return undefined;
    store.accounts[key] = updated;
    saveAccountStoreUnlocked(store);
    return updated;
  });
}

export function updateAccountEnabledModels(alias, enabledModels) {
  return withFileLockSync('accounts', () => {
    const store = readAccountStoreUnlocked();
    const ids = normalizeModelList(enabledModels, []);
    const rawKey = normalizeAlias(alias) || store.active;
    const key = findAliasCaseInsensitive(store.accounts, rawKey);
    if (key && store.accounts[key]) {
      store.accounts[key].enabledModels = ids;
      store.accounts[key].updatedAt = new Date().toISOString();
      const saved = saveAccountStoreUnlocked(store);
      if (saved.active === key) mirrorActiveToConfig(saved);
      return saved.accounts[key].enabledModels.slice();
    }
    if (Object.keys(store.accounts).length > 0 && normalizeAlias(alias)) {
      throw new Error(`账号档案 "${alias}" 不存在`);
    }
    // 尚未登录任何账号时允许更新插件配置中的默认启用模型
    try {
      const savedCfg = updatePluginConfig({ enabledModels: ids });
      return savedCfg.enabledModels.slice();
    } catch {
      return ids;
    }
  });
}

export function getActiveEnabledModels(configFallback) {
  const active = getActiveAccount();
  if (active && Array.isArray(active.enabledModels)) return active.enabledModels.slice();
  if (configFallback && Array.isArray(configFallback.enabledModels)) return configFallback.enabledModels.slice();
  return DEFAULT_ENABLED_MODELS.slice();
}

export function switchActiveAccount(alias) {
  const validated = validateAlias(alias);
  return withFileLockSync('accounts', () => {
    const store = readAccountStoreUnlocked();
    const key = findAliasCaseInsensitive(store.accounts, validated);
    if (!key) {
      const available = Object.keys(store.accounts);
      throw new Error(`账号档案 "${validated}" 不存在${available.length ? `（现有档案：${available.join('、')}）` : '（当前尚未登录任何账号）'}`);
    }
    const previous = store.active;
    store.active = key;
    const saved = saveAccountStoreUnlocked(store);
    mirrorActiveToConfig(saved);
    return {
      previous,
      active: key,
      changed: previous !== key,
      account: saved.accounts[key],
    };
  });
}

export function renameAccount(fromAlias, toAlias) {
  const fromValidated = validateAlias(fromAlias);
  const toValidated = validateAlias(toAlias);
  return withFileLockSync('accounts', () => {
    const store = readAccountStoreUnlocked();
    const fromKey = findAliasCaseInsensitive(store.accounts, fromValidated);
    if (!fromKey) throw new Error(`账号档案 "${fromValidated}" 不存在`);
    const existingTarget = findAliasCaseInsensitive(store.accounts, toValidated);
    if (existingTarget && existingTarget !== fromKey) {
      throw new Error(`目标别名 "${toValidated}" 已存在（与 "${existingTarget}" 冲突）`);
    }
    if (fromKey === toValidated) throw new Error(`新旧别名相同（${fromKey}）`);

    const record = { ...store.accounts[fromKey], alias: toValidated, updatedAt: new Date().toISOString() };
    delete store.accounts[fromKey];
    store.accounts[toValidated] = record;
    if (store.active === fromKey) store.active = toValidated;
    const saved = saveAccountStoreUnlocked(store);
    mirrorActiveToConfig(saved);

    const oldCache = accountCachePath(fromKey);
    const newCache = accountCachePath(toValidated);
    if (oldCache !== newCache) {
      try {
        if (fs.existsSync(oldCache)) {
          fs.mkdirSync(path.dirname(newCache), { recursive: true });
          fs.renameSync(oldCache, newCache);
        }
      } catch {
        try { fs.unlinkSync(oldCache); } catch { /* ignore */ }
      }
    }
    return { from: fromKey, to: toValidated, active: saved.active, account: saved.accounts[toValidated] };
  });
}

export function removeAccount(alias, { allowActiveFallback = false } = {}) {
  return withFileLockSync('accounts', () => {
    const store = readAccountStoreUnlocked();
    const requested = normalizeAlias(alias);
    const rawKey = requested || (allowActiveFallback ? store.active : '');
    const key = findAliasCaseInsensitive(store.accounts, rawKey);
    if (!key || !store.accounts[key]) {
      return { removed: false, alias: requested || rawKey, active: store.active, activeChanged: false };
    }
    const previousActive = store.active;
    const removedAccount = store.accounts[key];
    delete store.accounts[key];
    if (store.active === key) {
      store.active = Object.keys(store.accounts)[0] || '';
    }
    const saved = saveAccountStoreUnlocked(store);
    mirrorActiveToConfig(saved);

    try { fs.unlinkSync(accountCachePath(key)); } catch { /* ignore */ }
    const legacy = readJsonSafe(credentialPath(), null);
    if (isRecord(legacy)) {
      const sameEmail = Boolean(
        removedAccount.email && legacy.email
        && String(removedAccount.email).toLowerCase() === String(legacy.email).toLowerCase(),
      );
      const sameRefresh = Boolean(removedAccount.refresh && legacy.refresh && removedAccount.refresh === legacy.refresh);
      if (sameEmail || sameRefresh || Object.keys(saved.accounts).length === 0) {
        try { fs.unlinkSync(credentialPath()); } catch { /* ignore */ }
        cleanupLegacyMigrationBackups();
      }
    } else if (Object.keys(saved.accounts).length === 0) {
      cleanupLegacyMigrationBackups();
    }
    return {
      removed: true,
      alias: key,
      email: removedAccount.email || undefined,
      active: saved.active,
      activeChanged: previousActive !== saved.active,
      remaining: Object.keys(saved.accounts),
    };
  });
}

export function readAccountCache(alias) {
  const key = normalizeAlias(alias) || getActiveAccount()?.alias;
  if (!key) return null;
  const cached = readJsonSafe(accountCachePath(key), null);
  return isRecord(cached) ? cached : null;
}

export function writeAccountCache(alias, payload) {
  const key = normalizeAlias(alias) || getActiveAccount()?.alias;
  if (!key) return;
  writeJsonAtomic(accountCachePath(key), payload, 0o600);
}
