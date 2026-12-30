// 本地供应商网关（默认 127.0.0.1:18080）：
// - 向 ZCode 暴露 google-generative-ai（/v1beta/models/...）与旧版 Anthropic（/v1/messages）接口
// - 暴露仅本机可用的管理接口（多账号档案、OAuth 登录、混合模型目录、额度、冷却熔断）
// - 日志带 ISO 时间戳与分类，不记录提示词、回复或密钥

import http from 'node:http';
import fs from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  OAUTH_CALLBACK_PATH,
  OAUTH_SCOPES,
  AUTH_URL as GOOGLE_AUTH_URL,
  AuthError,
  clearAuthCache,
  clientIdentitySummary,
  credentialSummary,
  exchangeAuthorizationCode,
  ensureAccessContext,
  generatePKCE,
  oauthClient,
  readCredentials,
} from './auth.mjs';
import {
  getAccount,
  getActiveAccount,
  getActiveEnabledModels,
  listAccounts,
  readAccountCache,
  removeAccount,
  renameAccount,
  switchActiveAccount,
  updateAccountEnabledModels,
  upsertAccountLogin,
  validateAlias,
  writeAccountCache,
} from './accounts.mjs';
import {
  clearCooldown,
  getCooldownSummary,
  renameCooldownAccount,
} from './cooldown.mjs';
import {
  AntigravityHttpError,
  anthropicErrorTypeForStatus,
  clearClientCaches,
  fetchAccountQuota,
  fetchCatalog,
  streamAntigravityGemini,
  streamAntigravityMessages,
} from './antigravity-client.mjs';
import {
  antigravityTextToEvents,
  createAnthropicEmitter,
  estimateInputTokens,
  eventsToAnthropicMessage,
} from './anthropic.mjs';
import {
  CLIENT_MODELS,
  buildDiscoveredModel,
  getModel,
  normalizeDiscoveredEntry,
} from './catalog.mjs';
import {
  mergeGeminiChunks,
  parseAntigravitySseLine,
  unwrapAntigravityGeminiChunk,
} from './gemini-native.mjs';
import {
  CALLBACK_SCAN_END,
  DEFAULT_CALLBACK_PORT,
  DEFAULT_ENABLED_MODELS,
  ensurePluginConfig,
  loadPluginConfig,
  maskProxyUrl,
  normalizeProxyUrl,
  sanitizeConfigForDisplay,
} from './config.mjs';
import {
  AUTO_PROXY_CANDIDATES,
  applyProxyToEnv,
  describeAntigravityProxy,
  envProxyUrl,
} from './proxy.mjs';
import {
  formatLogLine,
  statePath,
  writeJsonAtomic,
  readJsonSafe,
  isRecord,
  safeJsonParse,
} from './paths.mjs';

export const VERSION = '1.1.1';
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const LOGIN_TIMEOUT_MS = 30 * 60 * 1000;
const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000;
const AUTO_PROXY_HIT_TTL_MS = 30 * 1000;
const AUTO_PROXY_DIRECT_TTL_MS = 3 * 1000;

function logInfo(category, message, extraSecrets = []) {
  console.log(formatLogLine('INFO', category, message, extraSecrets));
}

function logError(category, message, extraSecrets = []) {
  console.error(formatLogLine('ERROR', category, message, extraSecrets));
}

function currentDaemonProxySummary() {
  const normalized = envProxyUrl(process.env);
  if (normalized) return { active: true, url: maskProxyUrl(normalized) };
  return { active: false, url: '' };
}

function resolveInheritedEnvProxy(inheritedProxy) {
  if (inheritedProxy !== undefined) return normalizeProxyUrl(inheritedProxy);
  if (process.env.ANTIGRAVITY_GATEWAY_CHILD === '1') {
    return normalizeProxyUrl(process.env.ANTIGRAVITY_INHERITED_PROXY);
  }
  return envProxyUrl(process.env);
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...(status === 413 ? { Connection: 'close' } : {}),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, type, message, extra = {}) {
  sendJson(res, status, { type: 'error', error: { type, message, ...extra } });
}

function googleStatusName(status) {
  if (status === 400) return 'INVALID_ARGUMENT';
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RESOURCE_EXHAUSTED';
  if (status === 500) return 'INTERNAL';
  if (status === 503) return 'UNAVAILABLE';
  if (status === 504) return 'DEADLINE_EXCEEDED';
  return 'UNKNOWN';
}

function sendGoogleError(res, status, message) {
  sendJson(res, status, {
    error: {
      code: status,
      message: String(message || '未知错误'),
      status: googleStatusName(status),
    },
  });
}

function apiKeyMatches(req, apiKey, url) {
  if (!apiKey) return false;
  const headerKey = String(req.headers['x-api-key'] || '').trim();
  const googleKey = String(req.headers['x-goog-api-key'] || '').trim();
  const auth = String(req.headers.authorization || '').trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() || '';
  const queryKey = String(url?.searchParams?.get('key') || '').trim();
  const provided = googleKey || headerKey || bearer || queryKey;
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(apiKey);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };
    const onData = (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > limit) {
        done = true;
        cleanup();
        req.pause();
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (error) => {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    };
    const onAborted = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(Object.assign(new Error('请求体接收中断'), { statusCode: 400 }));
    };
    const onClose = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(Object.assign(new Error('请求体接收中断'), { statusCode: 400 }));
    };
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
    req.once('close', onClose);
  });
}

function parseJsonBody(text) {
  if (!text.trim()) return {};
  const parsed = safeJsonParse(text);
  if (!isRecord(parsed)) throw Object.assign(new Error('请求体必须是 JSON 对象'), { statusCode: 400 });
  return parsed;
}

function htmlPage(title, message) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;padding:32px;line-height:1.6"><h1>${esc(title)}</h1><p>${esc(message)}</p></body></html>`;
}

function listenOnPort(server, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function buildModelList(enabledModels, catalogModels) {
  const catById = new Map((catalogModels || []).map((m) => [m.id, m]));
  const enabled = new Set(enabledModels || []);
  const seen = new Set();
  const list = [];

  for (const model of CLIENT_MODELS) {
    seen.add(model.id);
    const found = catById.get(model.id);
    list.push({
      id: model.id,
      name: model.name,
      source: 'builtin',
      enabled: enabled.has(model.id),
      available: found ? found.available : null,
      runtimeId: found?.runtimeId || undefined,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities,
      reasoningEfforts: model.reasoningEfforts,
      thinkingStyle: model.thinkingStyle,
      defaultEffort: model.defaultEffort,
      supportsPdf: Boolean(model.supportsPdf),
      supportsJsonSchemaOutput: Boolean(model.supportsJsonSchemaOutput),
      ...(found?.remainingFraction !== undefined ? { remainingFraction: found.remainingFraction } : {}),
      ...(found?.resetTime ? { resetTime: found.resetTime } : {}),
      ...(found?.fiveHourRemainingFraction !== undefined ? { fiveHourRemainingFraction: found.fiveHourRemainingFraction } : {}),
      ...(found?.fiveHourResetTime ? { fiveHourResetTime: found.fiveHourResetTime } : {}),
      ...(found?.weeklyRemainingFraction !== undefined ? { weeklyRemainingFraction: found.weeklyRemainingFraction } : {}),
      ...(found?.weeklyResetTime ? { weeklyResetTime: found.weeklyResetTime } : {}),
    });
  }

  for (const item of catalogModels || []) {
    if (!isRecord(item) || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    const normalized = normalizeDiscoveredEntry(item) || buildDiscoveredModel(item.id, item);
    list.push({
      id: normalized.id,
      name: normalized.name,
      source: 'discovered',
      enabled: enabled.has(normalized.id),
      available: item.available !== undefined ? Boolean(item.available) : true,
      runtimeId: item.runtimeId || normalized.runtimeId,
      contextWindow: normalized.contextWindow,
      maxTokens: normalized.maxTokens,
      inputModalities: normalized.inputModalities,
      outputModalities: normalized.outputModalities,
      reasoningEfforts: normalized.reasoningEfforts,
      thinkingStyle: normalized.thinkingStyle,
      defaultEffort: normalized.defaultEffort,
      supportsPdf: Boolean(normalized.supportsPdf),
      supportsJsonSchemaOutput: Boolean(normalized.supportsJsonSchemaOutput),
      ...(item.remainingFraction !== undefined ? { remainingFraction: item.remainingFraction } : {}),
      ...(item.resetTime ? { resetTime: item.resetTime } : {}),
      ...(item.fiveHourRemainingFraction !== undefined ? { fiveHourRemainingFraction: item.fiveHourRemainingFraction } : {}),
      ...(item.fiveHourResetTime ? { fiveHourResetTime: item.fiveHourResetTime } : {}),
      ...(item.weeklyRemainingFraction !== undefined ? { weeklyRemainingFraction: item.weeklyRemainingFraction } : {}),
      ...(item.weeklyResetTime ? { weeklyResetTime: item.weeklyResetTime } : {}),
    });
  }

  // 用户手动启用过但当前缓存里暂未拉到的动态模型也保留展示，避免悄悄消失
  for (const id of enabled) {
    if (seen.has(id)) continue;
    seen.add(id);
    const fallback = buildDiscoveredModel(id, {});
    list.push({
      id: fallback.id,
      name: fallback.name,
      source: 'discovered',
      enabled: true,
      available: null,
      runtimeId: fallback.runtimeId,
      contextWindow: fallback.contextWindow,
      maxTokens: fallback.maxTokens,
      inputModalities: fallback.inputModalities,
      outputModalities: fallback.outputModalities,
      reasoningEfforts: fallback.reasoningEfforts,
      thinkingStyle: fallback.thinkingStyle,
      defaultEffort: fallback.defaultEffort,
      supportsPdf: Boolean(fallback.supportsPdf),
      supportsJsonSchemaOutput: Boolean(fallback.supportsJsonSchemaOutput),
    });
  }
  return list;
}

export function healthProof(apiKey, challenge) {
  return createHmac('sha256', String(apiKey || '')).update(String(challenge || '')).digest('hex');
}

export function createGateway({ config: initialConfig, reloadFromDisk = false, dynamicProxy = false, proxyCandidates, inheritedProxy }) {
  let config = initialConfig;
  let loginFlow = null;
  let loginStartPromise = null;
  let loginStartAlias = null;
  const cachedCatalogByAlias = new Map();
  const effectiveCandidates = Array.isArray(proxyCandidates) ? proxyCandidates : AUTO_PROXY_CANDIDATES;
  const inheritedEnvProxy = resolveInheritedEnvProxy(inheritedProxy);
  const initialEnvProxy = envProxyUrl(process.env);
  const initialConfigKey = `${initialConfig?.proxy || ''}|${initialConfig?.proxyMode || 'auto'}`;
  const isDaemonChildWithProxy = process.env.ANTIGRAVITY_GATEWAY_CHILD === '1' && Boolean(initialEnvProxy);
  const proxyState = {
    url: initialEnvProxy,
    source: process.env.ANTIGRAVITY_PROXY_SOURCE || (initialEnvProxy ? 'env' : 'direct'),
    checkedAt: isDaemonChildWithProxy ? Date.now() : 0,
    configKey: isDaemonChildWithProxy ? initialConfigKey : '',
    inFlight: null,
  };

  function currentSecrets() {
    return [config?.apiKey, config?.oauthClient?.clientSecret].filter((v) => typeof v === 'string' && v.length >= 6);
  }

  function gwLogInfo(category, message) {
    logInfo(category, message, currentSecrets());
  }

  function gwLogError(category, message) {
    logError(category, message, currentSecrets());
  }

  function refreshConfigFromDisk() {
    if (!reloadFromDisk) return config;
    try {
      const disk = loadPluginConfig();
      if (disk) {
        config = {
          ...disk,
          port: initialConfig.port || disk.port,
          apiKey: disk.apiKey || initialConfig.apiKey,
        };
      }
    } catch { /* 磁盘配置异常时保留当前内存配置 */ }
    return config;
  }

  // 动态同步运行中网关的代理配置：先开 ZCode 后开代理、手动改配置或代理端口切换时无需手动重启网关。
  async function syncGatewayProxy({ force = false } = {}) {
    if (!dynamicProxy) return { url: envProxyUrl(process.env), source: 'static' };
    const cfg = refreshConfigFromDisk();
    const configKey = `${cfg?.proxy || ''}|${cfg?.proxyMode || 'auto'}`;
    const envObj = inheritedEnvProxy ? { HTTPS_PROXY: inheritedEnvProxy } : {};
    const applyResolved = (info, keyForState = configKey) => {
      const prevUrl = envProxyUrl(process.env);
      const nextUrl = applyProxyToEnv(process.env, info.url);
      if (nextUrl !== prevUrl) {
        clearClientCaches();
        gwLogInfo('proxy', `gateway proxy switched: ${maskProxyUrl(prevUrl) || 'direct'} -> ${maskProxyUrl(nextUrl) || 'direct'} (${info.source})`);
      }
      proxyState.url = nextUrl;
      proxyState.source = info.source;
      proxyState.configKey = keyForState;
      proxyState.checkedAt = Date.now();
      return { url: nextUrl, source: info.source };
    };
    if (cfg?.proxy) return applyResolved({ url: cfg.proxy, source: 'config' });
    if (cfg?.proxyMode === 'direct') return applyResolved({ url: '', source: 'disabled' });
    if (inheritedEnvProxy) return applyResolved({ url: inheritedEnvProxy, source: 'env' });

    const now = Date.now();
    if (!force && proxyState.configKey === configKey && proxyState.checkedAt > 0) {
      const ttl = proxyState.url ? AUTO_PROXY_HIT_TTL_MS : AUTO_PROXY_DIRECT_TTL_MS;
      if (now - proxyState.checkedAt < ttl) {
        return { url: proxyState.url, source: proxyState.source };
      }
    }
    if (proxyState.inFlight) return proxyState.inFlight;
    const task = (async () => {
      const info = await describeAntigravityProxy(cfg, effectiveCandidates, { env: envObj });
      // 探测耗时期间若磁盘配置已变（如改为固定代理或关闭代理），以最新配置为准，避免旧探测结果反向覆盖。
      const latestCfg = refreshConfigFromDisk();
      const latestKey = `${latestCfg?.proxy || ''}|${latestCfg?.proxyMode || 'auto'}`;
      if (latestKey !== configKey) {
        if (latestCfg?.proxy) return applyResolved({ url: latestCfg.proxy, source: 'config' }, latestKey);
        if (latestCfg?.proxyMode === 'direct') return applyResolved({ url: '', source: 'disabled' }, latestKey);
      }
      return applyResolved(info, latestKey);
    })().finally(() => {
      if (proxyState.inFlight === task) proxyState.inFlight = null;
    });
    proxyState.inFlight = task;
    return task;
  }

  async function withDynamicProxyRetry(fn, abortSignal) {
    if (!dynamicProxy) return fn();
    const before = await syncGatewayProxy();
    try {
      return await fn();
    } catch (error) {
      const retryable = error?.category === 'proxy_error'
        || error?.category === 'timeout'
        || error?.category === 'network_error';
      if (!retryable || abortSignal?.aborted) throw error;
      const after = await syncGatewayProxy({ force: true });
      if (after.url === before.url) throw error;
      return fn();
    }
  }

  function syncMemoryConfigAfterAccountChange() {
    if (reloadFromDisk) return refreshConfigFromDisk();
    config = {
      ...config,
      activeAccount: activeAlias(),
      enabledModels: getActiveEnabledModels(config),
    };
    return config;
  }

  function currentEnabledModels() {
    const cfg = refreshConfigFromDisk();
    return getActiveEnabledModels(cfg);
  }

  function activeAlias() {
    return getActiveAccount()?.alias || '';
  }

  function isCatalogFresh(entry) {
    return Boolean(entry && Number.isFinite(entry.fetchedAt) && entry.fetchedAt > 0 && (Date.now() - entry.fetchedAt < CATALOG_CACHE_TTL_MS));
  }

  function getCachedCatalogForAlias(alias) {
    if (!alias) return null;
    const mem = cachedCatalogByAlias.get(alias);
    if (mem && isCatalogFresh(mem)) return mem;
    const disk = readAccountCache(alias);
    if (Array.isArray(disk?.catalogModels)) {
      const entry = {
        catalogModels: disk.catalogModels,
        discoveredModels: Array.isArray(disk.discoveredModels)
          ? disk.discoveredModels
          : disk.catalogModels.filter((m) => m?.source === 'discovered'),
        fetchedAt: Number(disk.fetchedAt) || 0,
      };
      cachedCatalogByAlias.set(alias, entry);
      return entry;
    }
    return mem || null;
  }

  function getActiveDiscoveredModels() {
    const alias = activeAlias();
    const cached = getCachedCatalogForAlias(alias);
    return Array.isArray(cached?.discoveredModels) ? cached.discoveredModels : [];
  }

  function resolveKnownModel(modelId) {
    const discovered = getActiveDiscoveredModels();
    const direct = getModel(modelId, discovered);
    if (direct) return direct;
    // 已被明确启用在账号 enabledModels 里的动态模型，即使缓存尚未热身也放行
    const enabled = new Set(currentEnabledModels());
    if (enabled.has(modelId)) return buildDiscoveredModel(modelId, {});
    return undefined;
  }

  function loginStatusPublic() {
    if (!loginFlow) return { status: 'idle' };
    return {
      status: loginFlow.status,
      authUrl: loginFlow.status === 'pending' ? loginFlow.authUrl : undefined,
      redirectUri: loginFlow.status === 'pending' ? loginFlow.redirectUri : undefined,
      alias: loginFlow.alias,
      action: loginFlow.action,
      email: loginFlow.email,
      projectId: loginFlow.projectId,
      error: loginFlow.error,
    };
  }

  function closeFlow(flow, { resetGlobal = false, force = true } = {}) {
    if (!flow) return;
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    if (flow.server) {
      const srv = flow.server;
      flow.server = null;
      try { srv.close(); } catch { /* ignore */ }
      if (force) {
        try { srv.closeAllConnections?.(); } catch { /* ignore */ }
      } else {
        // 允许当前 OAuth 回调响应（Connection: close）完整刷回浏览器后再回收残留连接
        try { srv.closeIdleConnections?.(); } catch { /* ignore */ }
        setTimeout(() => {
          try { srv.closeAllConnections?.(); } catch { /* ignore */ }
        }, 1500).unref();
      }
    }
    if (resetGlobal && loginFlow === flow) loginFlow = null;
  }

  function closeCurrentLogin({ reset = true } = {}) {
    closeFlow(loginFlow, { resetGlobal: reset });
  }

  async function startLoginFlow({ accountAlias } = {}) {
    const requestedAlias = typeof accountAlias === 'string' && accountAlias.trim()
      ? validateAlias(accountAlias)
      : '';
    while (true) {
      if (loginFlow?.status === 'pending' && loginFlow.requestedAlias === requestedAlias) {
        return {
          status: 'pending',
          authUrl: loginFlow.authUrl,
          redirectUri: loginFlow.redirectUri,
        };
      }
      if (loginStartPromise) {
        if (loginStartAlias === requestedAlias) return loginStartPromise;
        await loginStartPromise.catch(() => {});
        continue;
      }
      break;
    }
    loginStartAlias = requestedAlias;
    loginStartPromise = (async () => {
      if (loginFlow) closeCurrentLogin({ reset: true });
      return doStartLoginFlow({ requestedAlias });
    })().finally(() => {
      loginStartPromise = null;
      loginStartAlias = null;
    });
    return loginStartPromise;
  }

  async function doStartLoginFlow({ requestedAlias = '' } = {}) {
    // 提前解析并快照 OAuth 客户端凭据，避免配置非法时先占端口或回调阶段读取到变更后的 client
    const client = oauthClient(refreshConfigFromDisk());
    const { verifier, challenge } = generatePKCE();
    const state = randomBytes(24).toString('base64url');
    const flow = {
      status: 'pending',
      exchanging: false,
      requestedAlias,
      oauthClient: client,
      state,
      verifier,
      redirectUri: '',
      authUrl: '',
      alias: undefined,
      action: undefined,
      email: undefined,
      projectId: undefined,
      error: undefined,
      startedAt: Date.now(),
      timer: null,
      server: null,
    };

    const handler = async (req, res) => {
      let url;
      try { url = new URL(req.url || '/', 'http://localhost'); } catch { sendJson(res, 400, { error: 'bad request' }, { Connection: 'close' }); return; }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
        res.end('Method Not Allowed');
        return;
      }
      if (url.pathname !== OAUTH_CALLBACK_PATH) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end(htmlPage('未找到', '这不是 Antigravity OAuth 回调地址。'));
        return;
      }
      const providerError = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      if (providerError) {
        if (!returnedState || returnedState !== flow.state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
          res.end(htmlPage('登录失败', 'OAuth 回调 state 不匹配'));
          return;
        }
        const message = `OAuth 错误：${providerError.slice(0, 200)}`;
        flow.status = 'failed';
        flow.error = message;
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(htmlPage('登录失败', message));
        closeFlow(flow, { resetGlobal: false, force: false });
        return;
      }
      if (!code || !returnedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(htmlPage('登录失败', 'OAuth 回调缺少 code 或 state'));
        return;
      }
      if (returnedState !== flow.state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(htmlPage('登录失败', 'OAuth state 不匹配'));
        return;
      }
      if (flow.exchanging || flow.status !== 'pending') {
        res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(htmlPage('登录已处理', '这个登录回调已经处理过了，请回到 ZCode 查看状态。'));
        return;
      }
      flow.exchanging = true;
      try {
        // 用户可能在浏览器授权期间才打开代理，换 token 前强制刷新一次当前生效代理
        await syncGatewayProxy({ force: true });
        if (loginFlow !== flow || flow.status !== 'pending') {
          throw new Error('登录已取消');
        }
        const credentials = await exchangeAuthorizationCode({
          code,
          verifier: flow.verifier,
          redirectUri: flow.redirectUri,
          client: flow.oauthClient,
        });
        if (loginFlow !== flow || flow.status !== 'pending') {
          throw new Error('登录已取消');
        }
        const saved = upsertAccountLogin(credentials, {
          requestedAlias: flow.requestedAlias,
          defaultEnabledModels: DEFAULT_ENABLED_MODELS,
        });
        clearCooldown({ accountAlias: saved.alias });
        clearAuthCache();
        clearClientCaches();
        cachedCatalogByAlias.delete(saved.alias);
        syncMemoryConfigAfterAccountChange();
        flow.status = 'completed';
        flow.alias = saved.alias;
        flow.action = saved.action;
        flow.email = saved.account.email || undefined;
        flow.projectId = saved.account.projectId || undefined;
        flow.error = undefined;
        gwLogInfo('auth', `OAuth login ${saved.action} account=${saved.alias} project=${flow.projectId || 'unknown'}`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(htmlPage('登录完成', `Google 账号授权已完成（档案：${saved.alias}），可以关闭此页面并回到 ZCode。`));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        gwLogError('auth', `OAuth callback failed: ${msg}`);
        if (flow.status === 'pending') {
          flow.status = 'failed';
          flow.error = msg;
        }
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(htmlPage('登录失败', msg));
      } finally {
        flow.exchanging = false;
        closeFlow(flow, { resetGlobal: false, force: false });
      }
    };

    const server = http.createServer(handler);
    let boundPort = DEFAULT_CALLBACK_PORT;
    for (let port = DEFAULT_CALLBACK_PORT; port <= CALLBACK_SCAN_END; port++) {
      try {
        await listenOnPort(server, port);
        boundPort = port;
        break;
      } catch (error) {
        if (error && error.code === 'EADDRINUSE' && port < CALLBACK_SCAN_END) continue;
        throw new Error(`无法监听 OAuth 回调端口 ${port}：${error?.message || error}`);
      }
    }
    flow.server = server;
    flow.redirectUri = `http://127.0.0.1:${boundPort}${OAUTH_CALLBACK_PATH}`;
    const params = new URLSearchParams({
      client_id: client.id,
      response_type: 'code',
      redirect_uri: flow.redirectUri,
      scope: OAUTH_SCOPES.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      access_type: 'offline',
      prompt: 'consent',
    });
    flow.authUrl = `${GOOGLE_AUTH_URL}?${params.toString()}`;
    flow.timer = setTimeout(() => {
      if (flow.status === 'pending') {
        flow.status = 'failed';
        flow.error = 'OAuth 登录超时';
      }
      closeFlow(flow, { resetGlobal: false });
    }, LOGIN_TIMEOUT_MS);
    loginFlow = flow;
    return {
      status: 'pending',
      authUrl: flow.authUrl,
      redirectUri: flow.redirectUri,
    };
  }

  async function handleGemini(req, res, url, modelId, action) {
    if (req.method !== 'POST') {
      sendGoogleError(res, 405, '仅支持 POST');
      return;
    }
    let body;
    try {
      body = parseJsonBody(await readBody(req, MAX_BODY_BYTES));
    } catch (error) {
      sendGoogleError(res, error.statusCode || 400, error.message);
      return;
    }
    let resolvedModel;
    try {
      resolvedModel = resolveKnownModel(modelId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      gwLogError('config_error', `gemini resolve model=${modelId}: ${message}`);
      sendGoogleError(res, 500, message);
      return;
    }
    if (!resolvedModel) {
      sendGoogleError(res, 404, `未知模型：${modelId}`);
      return;
    }
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    req.on('aborted', onClose);
    res.on('close', onClose);
    let upstream;
    try {
      const discovered = getActiveDiscoveredModels();
      const extraModels = resolvedModel.source === 'discovered' && !discovered.some((m) => m.id === resolvedModel.id)
        ? [...discovered, resolvedModel]
        : discovered;
      upstream = await withDynamicProxyRetry(
        () => streamAntigravityGemini({ body, modelId, abortSignal: abort.signal, discoveredModels: extraModels }),
        abort.signal,
      );
    } catch (error) {
      const status = error instanceof AuthError ? (error.status || 401)
        : error instanceof AntigravityHttpError ? (error.status >= 400 && error.status <= 599 ? error.status : 502)
          : 500;
      const category = error?.category || 'gemini_error';
      const message = error instanceof Error ? error.message : String(error);
      gwLogError(category, `gemini model=${modelId} status=${status}: ${message}`);
      sendGoogleError(res, status, message);
      req.off('aborted', onClose);
      res.off('close', onClose);
      return;
    }
    let reader = null;
    let streamCompleted = false;
    try {
      const parseAll = async () => {
        const text = await upstream.response.text();
        const chunks = [];
        for (const line of text.split(/\r?\n/)) {
          const parsed = parseAntigravitySseLine(line);
          if (!parsed || parsed._done) continue;
          const chunk = unwrapAntigravityGeminiChunk(parsed, upstream.toolNameMap);
          if (chunk) chunks.push(chunk);
        }
        return chunks;
      };
      if (action === 'generateContent') {
        const chunks = await parseAll();
        const message = mergeGeminiChunks(chunks);
        streamCompleted = true;
        sendJson(res, 200, message);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      reader = upstream.response.body?.getReader() || null;
      if (!reader) {
        streamCompleted = true;
        res.end();
        return;
      }
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!(value instanceof Uint8Array)) continue;
          buffer += decoder.decode(value, { stream: true });
          let newline;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            const parsed = parseAntigravitySseLine(line);
            if (!parsed || parsed._done) continue;
            const chunk = unwrapAntigravityGeminiChunk(parsed, upstream.toolNameMap);
            if (chunk && !res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          const parsed = parseAntigravitySseLine(buffer.trimEnd());
          if (parsed && !parsed._done) {
            const chunk = unwrapAntigravityGeminiChunk(parsed, upstream.toolNameMap);
            if (chunk && !res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        }
        streamCompleted = true;
      } catch (error) {
        if (!abort.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          gwLogError('stream_error', `gemini stream model=${modelId}: ${message}`);
          if (!res.writableEnded && !res.destroyed) {
            const status = Number(error?.status);
            const code = status >= 400 && status <= 599 ? status : 500;
            res.write(`data: ${JSON.stringify({ error: { code, message, status: googleStatusName(code) } })}\n\n`);
          }
        }
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch (error) {
      if (!abort.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        gwLogError('response_error', `gemini response model=${modelId}: ${message}`);
        const status = Number(error?.status);
        const finalStatus = status >= 400 && status <= 599 ? status : 502;
        if (!res.headersSent) sendGoogleError(res, finalStatus, message);
        else if (!res.writableEnded && !res.destroyed) res.end();
      }
    } finally {
      if (!streamCompleted) {
        try { reader?.cancel()?.catch(() => {}); } catch { /* ignore */ }
        if (!abort.signal.aborted) abort.abort();
      }
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  }

  async function handleAdmin(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/admin/status' && req.method === 'GET') {
      const cfg = refreshConfigFromDisk();
      const credentials = readCredentials();
      const accounts = listAccounts();
      const alias = credentials?.alias || '';
      let oauthInfo;
      try {
        oauthInfo = { source: oauthClient(cfg).source };
      } catch (error) {
        oauthInfo = { source: 'invalid', error: error instanceof Error ? error.message : String(error) };
      }
      sendJson(res, 200, {
        ok: true,
        credentials: credentialSummary(credentials),
        accounts,
        cooldown: alias ? getCooldownSummary(alias) : { alias: '', account: null, models: {} },
        login: loginStatusPublic(),
        oauth: oauthInfo,
        clientIdentity: clientIdentitySummary(cfg),
        config: sanitizeConfigForDisplay({
          ...cfg,
          enabledModels: currentEnabledModels(),
        }),
        gateway: {
          pid: process.pid,
          port: cfg.port,
          version: VERSION,
          proxy: { ...currentDaemonProxySummary(), dynamic: Boolean(dynamicProxy) },
        },
      });
      return;
    }
    if (pathname === '/admin/proxy/refresh' && req.method === 'POST') {
      const resolved = await syncGatewayProxy({ force: true });
      sendJson(res, 200, {
        ok: true,
        source: resolved.source,
        proxy: { ...currentDaemonProxySummary(), dynamic: Boolean(dynamicProxy) },
      });
      return;
    }
    if (pathname === '/admin/login/start' && req.method === 'POST') {
      let body = {};
      try {
        body = parseJsonBody(await readBody(req, 64 * 1024));
      } catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
        return;
      }
      let validatedAlias = '';
      if (body.accountAlias !== undefined && body.accountAlias !== null && body.accountAlias !== '') {
        if (typeof body.accountAlias !== 'string') {
          sendJson(res, 400, { ok: false, error: 'accountAlias 必须是字符串' });
          return;
        }
        try {
          validatedAlias = validateAlias(body.accountAlias);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          return;
        }
      }
      try {
        await syncGatewayProxy({ force: true });
        const info = await startLoginFlow({ accountAlias: validatedAlias });
        sendJson(res, 200, { ok: true, ...info });
      } catch (error) {
        const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        const msg = error instanceof Error ? error.message : String(error);
        gwLogError('auth', `login start failed: ${msg}`);
        sendJson(res, status, { ok: false, error: msg });
      }
      return;
    }
    if (pathname === '/admin/login/status' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...loginStatusPublic() });
      return;
    }
    if (pathname === '/admin/login/cancel' && req.method === 'POST') {
      if (loginFlow?.status === 'pending') {
        loginFlow.status = 'cancelled';
      }
      closeCurrentLogin({ reset: false });
      sendJson(res, 200, { ok: true, ...loginStatusPublic() });
      return;
    }
    if (pathname === '/admin/logout' && req.method === 'POST') {
      let body = {};
      try {
        body = parseJsonBody(await readBody(req, 64 * 1024));
      } catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
        return;
      }
      if (body.alias !== undefined && body.alias !== null && typeof body.alias !== 'string') {
        sendJson(res, 400, { ok: false, error: 'alias 必须是字符串' });
        return;
      }
      const explicitAlias = typeof body.alias === 'string' ? body.alias.trim() : '';
      const removed = removeAccount(explicitAlias, { allowActiveFallback: !explicitAlias });
      if (removed.removed) {
        if (removed.alias) {
          clearCooldown({ accountAlias: removed.alias });
          cachedCatalogByAlias.delete(removed.alias);
        }
        clearAuthCache();
        clearClientCaches();
        if (loginFlow) closeCurrentLogin({ reset: true });
        syncMemoryConfigAfterAccountChange();
      }
      sendJson(res, 200, { ok: true, ...removed, ...loginStatusPublic() });
      return;
    }
    if (pathname === '/admin/accounts' && req.method === 'GET') {
      const accounts = listAccounts().map((acc) => ({
        ...acc,
        cooldown: getCooldownSummary(acc.alias),
      }));
      sendJson(res, 200, { ok: true, active: activeAlias(), accounts });
      return;
    }
    if (pathname === '/admin/accounts/use' && req.method === 'POST') {
      let body;
      try {
        body = parseJsonBody(await readBody(req, 64 * 1024));
      } catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
        return;
      }
      try {
        const switched = switchActiveAccount(body.alias);
        if (switched.previous) cachedCatalogByAlias.delete(switched.previous);
        cachedCatalogByAlias.delete(switched.active);
        clearAuthCache();
        clearClientCaches();
        syncMemoryConfigAfterAccountChange();
        gwLogInfo('account', `switched active account ${switched.previous || 'none'} -> ${switched.active}`);
        sendJson(res, 200, {
          ok: true,
          previous: switched.previous,
          active: switched.active,
          changed: switched.changed,
          account: {
            alias: switched.account.alias,
            email: switched.account.email || undefined,
            projectId: switched.account.projectId || undefined,
            enabledModels: switched.account.enabledModels,
          },
        });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (pathname === '/admin/accounts/rename' && req.method === 'POST') {
      let body;
      try {
        body = parseJsonBody(await readBody(req, 64 * 1024));
      } catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
        return;
      }
      try {
        const renamed = renameAccount(body.from, body.to);
        renameCooldownAccount(renamed.from, renamed.to);
        if (cachedCatalogByAlias.has(renamed.from)) {
          cachedCatalogByAlias.set(renamed.to, cachedCatalogByAlias.get(renamed.from));
          cachedCatalogByAlias.delete(renamed.from);
        }
        clearAuthCache();
        clearClientCaches();
        syncMemoryConfigAfterAccountChange();
        sendJson(res, 200, { ok: true, from: renamed.from, to: renamed.to, active: renamed.active });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (pathname === '/admin/accounts/remove' && req.method === 'POST') {
      let body;
      try {
        body = parseJsonBody(await readBody(req, 64 * 1024));
      } catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
        return;
      }
      const targetAlias = typeof body.alias === 'string' ? body.alias.trim() : '';
      if (!targetAlias) {
        sendJson(res, 400, { ok: false, error: 'alias 不能为空' });
        return;
      }
      const removed = removeAccount(targetAlias, { allowActiveFallback: false });
      if (!removed.removed) {
        sendJson(res, 404, { ok: false, error: `账号档案 "${targetAlias}" 不存在` });
        return;
      }
      clearCooldown({ accountAlias: removed.alias });
      cachedCatalogByAlias.delete(removed.alias);
      clearAuthCache();
      clearClientCaches();
      syncMemoryConfigAfterAccountChange();
      sendJson(res, 200, { ok: true, ...removed });
      return;
    }
    if (pathname === '/admin/cooldown' && req.method === 'GET') {
      const all = url.searchParams.get('all') === '1';
      const rawAlias = (url.searchParams.get('account') || '').trim();
      const alias = rawAlias ? (getAccount(rawAlias)?.alias || rawAlias) : activeAlias();
      const summary = all || !alias ? getCooldownSummary() : getCooldownSummary(alias);
      sendJson(res, 200, { ok: true, active: activeAlias(), cooldown: summary });
      return;
    }
    if (pathname === '/admin/cooldown/clear' && req.method === 'POST') {
      let body = {};
      try {
        body = parseJsonBody(await readBody(req, 64 * 1024));
      } catch (error) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
        return;
      }
      const clearAll = Boolean(body.all);
      const rawAlias = typeof body.accountAlias === 'string' ? body.accountAlias.trim() : '';
      const accountAlias = clearAll ? '' : (rawAlias ? (getAccount(rawAlias)?.alias || rawAlias) : activeAlias());
      const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
      const result = clearCooldown({ accountAlias, modelId, all: clearAll });
      sendJson(res, 200, { ok: true, ...result, accountAlias: accountAlias || undefined, modelId: modelId || undefined });
      return;
    }
    if (pathname === '/admin/quota' && req.method === 'GET') {
      try {
        const force = url.searchParams.get('force') === '1';
        const quota = await withDynamicProxyRetry(() => fetchAccountQuota({ force }));
        if (quota.accountAlias && Array.isArray(quota.catalogModels) && quota.catalogModels.length) {
          const entry = {
            catalogModels: quota.catalogModels,
            discoveredModels: quota.discoveredModels || [],
            fetchedAt: Date.now(),
          };
          cachedCatalogByAlias.set(quota.accountAlias, entry);
          writeAccountCache(quota.accountAlias, entry);
        }
        sendJson(res, 200, { ok: true, quota });
      } catch (error) {
        const status = error instanceof AuthError ? (error.status || 401)
          : error instanceof AntigravityHttpError && error.status >= 400 ? error.status : 502;
        const category = error?.category || 'upstream_error';
        const message = error instanceof Error ? error.message : String(error);
        gwLogError(category, `quota error (${status}): ${message}`);
        sendJson(res, status, { ok: false, error: message, category });
      }
      return;
    }
    if (pathname === '/admin/models' && (req.method === 'GET' || req.method === 'POST')) {
      const alias = activeAlias();
      const force = url.searchParams.get('force') === '1';
      let catalogError;
      let catalogErrorCategory;
      let hydratedEntry = null;
      const hydrateCatalogFromUpstream = async (forceRefresh = false) => {
        if (!readCredentials()) return null;
        try {
          const { context, catalog } = await withDynamicProxyRetry(async () => {
            const ctx = await ensureAccessContext({ accountAlias: alias || undefined });
            const cat = await fetchCatalog(ctx.token, ctx.projectId, {
              force: forceRefresh,
              accountAlias: ctx.accountAlias,
            });
            return { context: ctx, catalog: cat };
          });
          const entry = {
            catalogModels: catalog.models,
            discoveredModels: catalog.discoveredModels,
            fetchedAt: Date.now(),
          };
          cachedCatalogByAlias.set(context.accountAlias, entry);
          writeAccountCache(context.accountAlias, entry);
          hydratedEntry = entry;
          return entry;
        } catch (error) {
          catalogError = error instanceof Error ? error.message : String(error);
          catalogErrorCategory = error?.category || 'upstream_error';
          gwLogError(catalogErrorCategory, `catalog fetch failed account=${alias}: ${catalogError}`);
          return null;
        }
      };

      if (req.method === 'POST') {
        let body;
        try {
          body = parseJsonBody(await readBody(req, 1024 * 1024));
        } catch (error) {
          sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
          return;
        }
        if (!Array.isArray(body.enabledModels)) {
          sendJson(res, 400, { ok: false, error: 'enabledModels 必须是数组' });
          return;
        }
        let discovered = getActiveDiscoveredModels();
        const currentEnabled = new Set(currentEnabledModels());
        const requestedIds = [];
        for (const raw of body.enabledModels) {
          const id = String(raw || '').trim();
          if (id && !requestedIds.includes(id)) requestedIds.push(id);
        }
        const hasUnknown = requestedIds.some((id) => !getModel(id, discovered) && !currentEnabled.has(id));
        if (hasUnknown && readCredentials()) {
          // 遇到本地未知模型时强制绕过 30 分钟目录缓存拉取一次上游，避免新发布模型被旧缓存拒认
          const fresh = await hydrateCatalogFromUpstream(true);
          if (fresh) discovered = fresh.discoveredModels || [];
        }
        const currentAlias = activeAlias();
        if (alias && currentAlias !== alias) {
          sendJson(res, 409, { ok: false, error: '操作期间激活账号已变更，请重试' });
          return;
        }
        for (const id of requestedIds) {
          if (!getModel(id, discovered) && !currentEnabled.has(id)) {
            sendJson(res, 400, { ok: false, error: `未知模型：${id}` });
            return;
          }
        }
        let savedEnabled;
        try {
          savedEnabled = updateAccountEnabledModels(currentAlias, requestedIds);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
          return;
        }
        config = { ...refreshConfigFromDisk(), enabledModels: savedEnabled };
      }

      const finalAlias = activeAlias();
      const cached = hydratedEntry || getCachedCatalogForAlias(finalAlias);
      let catalogModels = cached?.catalogModels || null;
      const shouldFetchUpstream = readCredentials() && (
        req.method === 'GET'
        || force
        || (!hydratedEntry && !isCatalogFresh(cached))
      );
      if (shouldFetchUpstream) {
        const fresh = await hydrateCatalogFromUpstream(force);
        if (fresh) catalogModels = fresh.catalogModels;
      }
      const enabledModels = currentEnabledModels();
      sendJson(res, 200, {
        ok: true,
        accountAlias: finalAlias || undefined,
        models: buildModelList(enabledModels, catalogModels),
        enabledModels,
        ...(catalogError ? { catalogError, catalogErrorCategory } : {}),
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  async function handleMessages(req, res) {
    let body;
    try {
      body = parseJsonBody(await readBody(req, MAX_BODY_BYTES));
    } catch (error) {
      sendError(res, error.statusCode || 400, 'invalid_request_error', error.message);
      return;
    }
    const modelId = String(body.model || '').trim();
    if (!modelId) {
      sendError(res, 400, 'invalid_request_error', '缺少 model');
      return;
    }
    const resolvedModel = resolveKnownModel(modelId);
    if (!resolvedModel) {
      sendError(res, 400, 'invalid_request_error', `未知模型：${modelId}`);
      return;
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      sendError(res, 400, 'invalid_request_error', 'messages 不能为空');
      return;
    }
    const stream = body.stream === true;
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    req.on('aborted', onClose);
    res.on('close', onClose);

    let upstream;
    try {
      const discovered = getActiveDiscoveredModels();
      const extraModels = resolvedModel.source === 'discovered' && !discovered.some((m) => m.id === resolvedModel.id)
        ? [...discovered, resolvedModel]
        : discovered;
      upstream = await withDynamicProxyRetry(
        () => streamAntigravityMessages({ body, modelId, abortSignal: abort.signal, discoveredModels: extraModels }),
        abort.signal,
      );
    } catch (error) {
      const status = error instanceof AuthError ? (error.status || 401)
        : error instanceof AntigravityHttpError ? (error.status >= 400 && error.status <= 599 ? error.status : 502)
          : 500;
      const type = anthropicErrorTypeForStatus(status);
      const category = error?.category || 'messages_error';
      const message = error instanceof Error ? error.message : String(error);
      gwLogError(category, `messages model=${modelId} status=${status}: ${message}`);
      sendError(res, status, type, message);
      req.off('aborted', onClose);
      res.off('close', onClose);
      return;
    }

    let reader = null;
    let streamCompleted = false;
    try {
      if (!stream) {
        const text = await upstream.response.text();
        const events = antigravityTextToEvents(text, { modelId, toolNameMap: upstream.toolNameMap });
        const message = eventsToAnthropicMessage(events, { fallbackModel: modelId });
        streamCompleted = true;
        sendJson(res, 200, message);
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const writeEvent = (event, data) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const emitter = createAnthropicEmitter({
        modelId,
        toolNameMap: upstream.toolNameMap,
        onEvent: writeEvent,
      });
      reader = upstream.response.body?.getReader() || null;
      if (!reader) {
        emitter.finish();
        streamCompleted = true;
        res.end();
        return;
      }
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!(value instanceof Uint8Array)) continue;
          buffer += decoder.decode(value, { stream: true });
          let newline;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            emitter.feedLine(line);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) emitter.feedLine(buffer.trimEnd());
        emitter.finish();
        streamCompleted = true;
      } catch (error) {
        if (!abort.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          gwLogError('stream_error', `messages stream model=${modelId}: ${message}`);
          const status = Number(error?.status);
          const event = {
            type: 'error',
            error: {
              type: anthropicErrorTypeForStatus(status >= 400 && status <= 599 ? status : 500),
              message,
            },
          };
          writeEvent('error', event);
        }
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch (error) {
      if (!abort.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        gwLogError('response_error', `messages response model=${modelId}: ${message}`);
        const status = Number(error?.status);
        const finalStatus = status >= 400 && status <= 599 ? status : 502;
        if (!res.headersSent) sendError(res, finalStatus, anthropicErrorTypeForStatus(finalStatus), message);
        else if (!res.writableEnded && !res.destroyed) {
          res.write(`event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: anthropicErrorTypeForStatus(finalStatus), message },
          })}\n\n`);
          res.end();
        }
      }
    } finally {
      if (!streamCompleted) {
        try { reader?.cancel()?.catch(() => {}); } catch { /* ignore */ }
        if (!abort.signal.aborted) abort.abort();
      }
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  }

  async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendError(res, 400, 'invalid_request_error', '无效 URL');
      return;
    }
    const cfg = refreshConfigFromDisk();
    if (req.method === 'GET' && url.pathname === '/health') {
      const challenge = url.searchParams.get('challenge') || '';
      const body = { ok: true, service: 'zcode-antigravity-gateway', version: VERSION, pid: process.pid, port: cfg.port };
      if (challenge) body.proof = healthProof(cfg.apiKey, challenge);
      sendJson(res, 200, body);
      return;
    }
    if (!apiKeyMatches(req, cfg.apiKey, url)) {
      const googlePath = /^\/(?:v1beta\/)?models(?:\/|$)/.test(url.pathname);
      if (googlePath) sendGoogleError(res, 401, '本地网关密钥无效');
      else sendError(res, 401, 'authentication_error', '本地网关密钥无效');
      return;
    }
    try {
      const geminiMatch = /^\/(?:v1beta\/)?models\/(.+):(streamGenerateContent|generateContent)$/.exec(url.pathname);
      if (geminiMatch) {
        let modelId;
        try { modelId = decodeURIComponent(geminiMatch[1]); } catch { modelId = geminiMatch[1]; }
        if (modelId.startsWith('models/')) modelId = modelId.slice('models/'.length);
        await handleGemini(req, res, url, modelId, geminiMatch[2]);
        return;
      }
      if ((url.pathname === '/v1beta/models' || url.pathname === '/v1beta/models/') && req.method === 'GET') {
        const enabledModels = currentEnabledModels();
        const cached = getCachedCatalogForAlias(activeAlias());
        const list = buildModelList(enabledModels, cached?.catalogModels || null);
        const models = list.filter((m) => m.enabled).map((m) => ({
          name: `models/${m.id}`,
          displayName: m.name,
          description: m.name,
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        }));
        sendJson(res, 200, { models });
        return;
      }
      if (url.pathname.startsWith('/admin/')) {
        await handleAdmin(req, res, url);
        return;
      }
      if (url.pathname === '/v1/messages' && req.method === 'POST') {
        await handleMessages(req, res);
        return;
      }
      if (url.pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
        let body;
        try {
          body = parseJsonBody(await readBody(req, 16 * 1024 * 1024));
        } catch (error) {
          sendError(res, error.statusCode || 400, 'invalid_request_error', error.message);
          return;
        }
        sendJson(res, 200, { input_tokens: estimateInputTokens(body) });
        return;
      }
      if (url.pathname === '/v1/models' && req.method === 'GET') {
        const enabledModels = currentEnabledModels();
        const cached = getCachedCatalogForAlias(activeAlias());
        const list = buildModelList(enabledModels, cached?.catalogModels || null);
        const data = list.filter((m) => m.enabled).map((m) => ({
          id: m.id,
          type: 'model',
          display_name: m.name,
          owned_by: 'antigravity',
          context_length: m.contextWindow,
          max_completion_tokens: m.maxTokens,
        }));
        sendJson(res, 200, { object: 'list', data });
        return;
      }
      sendError(res, 404, 'not_found_error', `未找到路由：${req.method} ${url.pathname}`);
    } catch (error) {
      gwLogError('unhandled', error?.stack || String(error));
      if (!res.headersSent) sendError(res, 500, 'api_error', error instanceof Error ? error.message : String(error));
      else if (!res.writableEnded) res.end();
    }
  }

  return {
    handler,
    getConfig: () => refreshConfigFromDisk(),
    getLoginFlow: () => loginFlow,
    syncProxy: syncGatewayProxy,
    close: () => closeCurrentLogin({ reset: true }),
  };
}

export async function runGateway({ port } = {}) {
  const config = loadPluginConfig() || ensurePluginConfig();
  if (!config.apiKey) throw new Error('插件配置缺少 apiKey');
  const listenPort = Number(port) || config.port;
  const gateway = createGateway({ config: { ...config, port: listenPort }, reloadFromDisk: true, dynamicProxy: true });
  const server = http.createServer(gateway.handler);
  await new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, '127.0.0.1');
  });
  const startedAt = new Date().toISOString();
  writeJsonAtomic(statePath(), { pid: process.pid, port: listenPort, startedAt, version: VERSION }, 0o600);
  logInfo('gateway', `listening on http://127.0.0.1:${listenPort} (pid ${process.pid}, version ${VERSION})`);

  const shutdown = async () => {
    try {
      server.close();
      gateway.close();
      const state = readJsonSafe(statePath(), null);
      if (state && Number(state.pid) === process.pid) {
        try { fs.unlinkSync(statePath()); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGHUP', shutdown);
  return { server, gateway, port: listenPort };
}
