// 插件自身配置 ~/.zcode/antigravity.json：端口、本地网关密钥、激活账号、启用的模型、代理、自备 OAuth 与客户端标识。

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { pluginConfigPath, writeJsonAtomic, withFileLockSync, isRecord } from './paths.mjs';

export const DEFAULT_PORT = 18080;
export const PORT_SCAN_END = 18180;
export const DEFAULT_PROVIDER_ID = 'zcode-antigravity-plugin';
export const DEFAULT_PROVIDER_NAME = 'Google Antigravity';
export const DEFAULT_ENABLED_MODELS = ['gemini-helium', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'];
export const MANAGED_MARKER = 'x-zcode-antigravity-plugin-managed';
export const DEFAULT_CALLBACK_PORT = 51121;
export const CALLBACK_SCAN_END = 51221;

export function normalizePort(value, fallback = DEFAULT_PORT) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

export function normalizeProxyUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const url = new URL(candidate);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

export function maskProxyUrl(raw) {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString().replace(/\/$/, '');
  } catch {
    return String(raw)
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***:***@')
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@');
  }
}

function normalizeOAuthClientConfig(raw) {
  if (!isRecord(raw)) return undefined;
  const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
  const clientSecret = typeof raw.clientSecret === 'string' ? raw.clientSecret.trim() : '';
  if (!clientId && !clientSecret) return undefined;
  return { clientId, clientSecret };
}

function normalizeClientIdentityConfig(raw) {
  if (!isRecord(raw)) return undefined;
  const cliVersion = typeof raw.cliVersion === 'string' ? raw.cliVersion.trim() : '';
  const buildCl = typeof raw.buildCl === 'string' ? raw.buildCl.trim() : '';
  const userAgent = typeof raw.userAgent === 'string' ? raw.userAgent.trim() : '';
  if (!cliVersion && !buildCl && !userAgent) return undefined;
  return {
    ...(cliVersion ? { cliVersion } : {}),
    ...(buildCl ? { buildCl } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

export function normalizeConfig(raw) {
  const doc = isRecord(raw) ? raw : {};
  const enabled = Array.isArray(doc.enabledModels)
    ? doc.enabledModels.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
    : DEFAULT_ENABLED_MODELS.slice();
  const proxy = normalizeProxyUrl(doc.proxy);
  const oauthClient = normalizeOAuthClientConfig(doc.oauthClient);
  const clientIdentity = normalizeClientIdentityConfig(doc.clientIdentity);
  const activeAccount = typeof doc.activeAccount === 'string' ? doc.activeAccount.trim() : '';
  const out = {
    ...doc,
    port: normalizePort(doc.port),
    apiKey: typeof doc.apiKey === 'string' ? doc.apiKey : '',
    providerId: typeof doc.providerId === 'string' && doc.providerId.trim() ? doc.providerId.trim() : DEFAULT_PROVIDER_ID,
    providerName: typeof doc.providerName === 'string' && doc.providerName.trim() ? doc.providerName.trim() : DEFAULT_PROVIDER_NAME,
    enabledModels: [...new Set(enabled)],
    autoStart: doc.autoStart !== false,
    proxy,
    proxyMode: !proxy && doc.proxyMode === 'direct' ? 'direct' : 'auto',
  };
  if (activeAccount) out.activeAccount = activeAccount;
  else delete out.activeAccount;
  if (oauthClient) out.oauthClient = oauthClient;
  else delete out.oauthClient;
  if (clientIdentity) out.clientIdentity = clientIdentity;
  else delete out.clientIdentity;
  return out;
}

export function sanitizeConfigForDisplay(config) {
  if (!isRecord(config)) return null;
  const out = {
    ...config,
    apiKey: config.apiKey ? '***' : '',
    proxy: config.proxy ? maskProxyUrl(config.proxy) : '',
  };
  if (isRecord(config.oauthClient)) {
    out.oauthClient = {
      ...(config.oauthClient.clientId ? { clientId: config.oauthClient.clientId } : {}),
      ...(config.oauthClient.clientSecret ? { clientSecret: '***' } : {}),
    };
  }
  return out;
}

export function loadPluginConfig() {
  const file = pluginConfigPath();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`读取插件配置 ${file} 失败（未修改原文件）：${error?.message || error}`);
  }
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`读取插件配置 ${file} 失败（未修改原文件）：${error?.message || error}`);
  }
  if (!isRecord(raw)) throw new Error(`插件配置 ${file} 顶层必须是 JSON 对象（未修改原文件）`);
  return normalizeConfig(raw);
}

export function ensurePluginConfig() {
  return withFileLockSync('config', () => {
    const existing = loadPluginConfig();
    if (existing && existing.apiKey) return existing;
    const next = normalizeConfig({
      ...(existing || {}),
      port: existing?.port ?? DEFAULT_PORT,
      apiKey: existing?.apiKey || randomBytes(24).toString('hex'),
      providerId: existing?.providerId || DEFAULT_PROVIDER_ID,
      providerName: existing?.providerName || DEFAULT_PROVIDER_NAME,
      enabledModels: existing?.enabledModels?.length ? existing.enabledModels : DEFAULT_ENABLED_MODELS,
      autoStart: existing?.autoStart !== false,
    });
    savePluginConfig(next);
    return next;
  });
}

export function savePluginConfig(config) {
  const normalized = normalizeConfig(config);
  writeJsonAtomic(pluginConfigPath(), normalized, 0o600);
  return normalized;
}

export function updatePluginConfig(patch) {
  return withFileLockSync('config', () => {
    const current = loadPluginConfig() || normalizeConfig({});
    const next = normalizeConfig({ ...current, ...patch });
    savePluginConfig(next);
    return next;
  });
}
