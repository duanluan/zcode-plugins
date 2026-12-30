// Google Antigravity（Cloud Code Assist）API 客户端：
// - 混合模型目录（内置元数据表 + 上游未知模型动态发现）
// - 主备顺序端点回退（不再双端点并发齐发）
// - 分层落盘冷却熔断（429 按账号×模型、账号级 403/invalid_grant 按账号）
// - 显式错误分类，不再静默吞掉代理或上游错误

import { createHash, randomUUID } from 'node:crypto';
import {
  AuthError,
  ENDPOINT_FALLBACKS,
  ensureAccessContext,
  discoverProjectId,
  antigravityHeaders,
} from './auth.mjs';
import { googleRequest, proxyUrlFor } from './http-client.mjs';
import {
  CLIENT_MODELS,
  discoverUnknownModels,
  getModel,
  isClaudeModel,
  availableModelMatches,
  resolveStaticRuntimeModel,
  resolveReasoningEffort,
} from './catalog.mjs';
import {
  checkCooldown,
  classifyErrorForCooldown,
  clearCooldown,
  formatRemainingDuration,
  hasRecordedModelCooldown,
  isExplicitQuotaExhausted,
  parseRetryAfterMs,
  recordCooldown,
} from './cooldown.mjs';
import { buildAntigravityRequest, parseEffortFromBody } from './anthropic.mjs';
import {
  buildAntigravityGeminiRequest,
  moveSystemInstructionToContents,
  parseAntigravitySseLine,
  unwrapAntigravityGeminiChunk,
  mergeGeminiChunks,
} from './gemini-native.mjs';
import { isRecord, asString, safeJsonParse } from './paths.mjs';
import { maskProxyUrl } from './config.mjs';

const DISCOVERY_TIMEOUT_MS = 15000;
const PROJECT_CACHE_TTL_MS = 30 * 60 * 1000;
const MODEL_CACHE_TTL_MS = 30 * 60 * 1000;
const NETWORK_RETRY_ATTEMPTS = 2;
const NETWORK_RETRY_DELAY_MS = 300;
const GENERATION_TIMEOUT_MS = 10 * 60 * 1000;
const MODEL_FAILURE_TTL_MS = 30 * 1000;
const QUOTA_SUMMARY_CACHE_TTL_MS = 60 * 1000;

const projectCache = new Map();
const availableModelsCache = new Map();
const availableModelsFailures = new Map();
const availableModelsInFlight = new Map();
const quotaSummaryCache = new Map();

function tokenCacheScope(token, accountAlias = '') {
  const alias = String(accountAlias || '').trim();
  if (alias) return `alias:${alias}`;
  return `tok:${createHash('sha256').update(String(token || '')).digest('hex').slice(0, 16)}`;
}

export class AntigravityHttpError extends Error {
  constructor(status, message, bodyText = '', options = {}) {
    super(message);
    this.name = 'AntigravityHttpError';
    this.status = status;
    this.bodyText = bodyText;
    this.category = options.category || classifyHttpCategory(status, bodyText || message);
    if (options.cooldown) this.cooldown = options.cooldown;
  }
}

export function clearClientCaches() {
  projectCache.clear();
  availableModelsCache.clear();
  availableModelsFailures.clear();
  availableModelsInFlight.clear();
  quotaSummaryCache.clear();
}

function isAbortOrTimeout(error) {
  return error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
    || error?.code === 'ETIMEDOUT'
    || /超时/.test(String(error?.message || ''));
}

export function classifyHttpCategory(status, text = '') {
  const s = String(text || '');
  if (/This version of Antigravity is no longer supported/i.test(s)) return 'version_unsupported';
  if (status === 400 || status === 422) return 'invalid_request';
  if (status === 401) return 'auth_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found';
  if (status === 429) return isExplicitQuotaExhausted(s) ? 'quota_exhausted' : 'rate_limit';
  if (status === 504 || status === 408) return 'timeout';
  if (status >= 500) return 'upstream_error';
  return 'network_error';
}

export function classifyNetworkError(error, url) {
  const cause = error?.cause;
  const code = cause?.code || error?.code || '';
  const detail = code || cause?.message || '';
  const raw = error instanceof Error ? error.message : String(error);
  let activeProxy = null;
  try {
    activeProxy = proxyUrlFor(new URL(String(url)));
  } catch { /* ignore */ }
  const isProxyFailure = /代理 CONNECT|连接代理超时/i.test(raw)
    || (activeProxy && (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND'));
  if (isProxyFailure) {
    const proxyLabel = activeProxy ? maskProxyUrl(activeProxy.toString()) : '已配置代理';
    return new AntigravityHttpError(
      502,
      `Antigravity 代理连接失败（${proxyLabel}）：${raw}${detail && !raw.includes(detail) ? ` (${detail})` : ''}；请确认本地代理已启动，或运行 /agy-proxy 调整代理`,
      '',
      { category: 'proxy_error' },
    );
  }
  const channel = activeProxy ? `经代理 ${maskProxyUrl(activeProxy.toString())}` : '当前直连';
  const codeLabel = typeof code === 'string' && code ? code : '';
  if (isAbortOrTimeout(error)) {
    if (error instanceof AntigravityHttpError) return error;
    return new AntigravityHttpError(504, `Antigravity 请求超时（${channel}${codeLabel ? `，${codeLabel}` : ''}）`, '', { category: 'timeout' });
  }
  return new AntigravityHttpError(
    502,
    `Antigravity 网络请求失败（${channel}）：${raw}${detail && !raw.includes(detail) ? ` (${detail})` : ''}`,
    '',
    { category: 'network_error' },
  );
}

export function friendlyCooldownMessage(cd) {
  const rem = formatRemainingDuration(cd.remainingMs);
  if (cd.scope === 'account') {
    if (cd.category === 'auth_revoked') {
      return `账号 ${cd.accountAlias} 登录授权已失效（冷却剩余 ${rem}），请重新运行 /agy-login。`;
    }
    return `账号 ${cd.accountAlias} 处于冷却熔断中（剩余 ${rem}，原因：${cd.reason || cd.category}）；可等待恢复、切换其他账号（/agy-account use）或运行 /agy cooldown clear 手动解除。`;
  }
  return `模型 ${cd.modelId} 在账号 ${cd.accountAlias} 处于冷却熔断中（剩余 ${rem}，原因：${cd.reason || cd.category}）；可改用其他模型、等待重置或运行 /agy cooldown clear 手动解除。`;
}

export function endpointCandidates() {
  const raw = (process.env.ANTIGRAVITY_BASE_URL || '').trim();
  if (!raw) return ENDPOINT_FALLBACKS;
  let url;
  try { url = new URL(raw); } catch { throw new Error(`ANTIGRAVITY_BASE_URL 无效：${raw}`); }
  if (url.protocol !== 'https:') throw new Error('ANTIGRAVITY_BASE_URL 必须使用 https');
  const host = url.hostname.toLowerCase();
  if (!(host === 'googleapis.com' || host.endsWith('.googleapis.com'))) {
    throw new Error(`ANTIGRAVITY_BASE_URL 只允许 *.googleapis.com 主机（收到 ${host}）`);
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  return [base];
}

export async function fetchAntigravity(url, init = {}) {
  let lastError;
  for (let attempt = 1; attempt <= NETWORK_RETRY_ATTEMPTS; attempt++) {
    if (init.signal?.aborted) {
      const reason = init.signal.reason;
      throw reason instanceof Error ? reason : Object.assign(new Error('请求已取消'), { name: 'AbortError' });
    }
    try {
      return await googleRequest(url, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      if (isAbortOrTimeout(error)) {
        throw classifyNetworkError(error, url);
      }
      lastError = error;
      const classified = classifyNetworkError(error, url);
      // 代理端口直接 ECONNREFUSED 时无需重复撞击，直接抛明确代理错误
      if (classified.category === 'proxy_error') throw classified;
      if (attempt < NETWORK_RETRY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, NETWORK_RETRY_DELAY_MS));
      }
    }
  }
  throw classifyNetworkError(lastError, url);
}

function errorMessageFromBody(text) {
  const parsed = safeJsonParse(text);
  if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
    return parsed.error.message;
  }
  return String(text || '');
}

const LOCATION_UNSUPPORTED_RE = /User location is not supported|LOCATION_NOT_ELIGIBLE/i;

function friendlyLocationError(message) {
  return `Antigravity 拒绝了请求（地区不受支持：${message}）。常见原因：1) 代理规则把 daily-cloudcode-pa.googleapis.com / cloudcode-pa.googleapis.com 分流到了香港等不支持地区；2) 当前出口 IP 被 Google 判为不支持地区（即使第三方查询显示美/日/台，换一个干净的美/日/新节点通常可解决）；3) Google 账号服务条款关联国家不在支持列表（可在 https://policies.google.com/terms 查看）。若已启用 Claude 模型，可运行 /agy test claude-sonnet-5-5 交叉验证是否仅 Gemini 受地区校验影响。`;
}

export function friendlyAntigravityError(status, text) {
  const message = errorMessageFromBody(text).slice(0, 500);
  if (/This version of Antigravity is no longer supported/i.test(message)) {
    return `Antigravity 客户端版本已过期（${message}）；请升级插件或在 ~/.zcode/antigravity.json 的 clientIdentity 中覆盖版本号。`;
  }
  if ((status === 400 || status === 403) && LOCATION_UNSUPPORTED_RE.test(String(text || message))) {
    return friendlyLocationError(message);
  }
  if (status === 400) {
    if (/API key not valid|API_KEY_INVALID/i.test(message)) return 'Antigravity 登录已过期或凭据无效，请重新运行 /agy-login。';
    if (/Invalid JSON payload|Unknown name/i.test(message)) return `Antigravity 拒绝了请求格式：${message}`;
    return `Antigravity 请求无效：${message}`;
  }
  if (status === 401) return 'Antigravity 认证失败，请重新运行 /agy-login。';
  if (status === 403) return `Antigravity 拒绝了此次请求：${message}`;
  if (status === 404) return `Antigravity 找不到请求的模型或资源：${message}`;
  if (status === 408) return 'Antigravity 请求超时，请重试。';
  if (status === 409) return 'Antigravity 报告冲突，请重试或新开会话。';
  if (status === 429) {
    const rawText = String(text || message);
    const phraseWait = message.match(/resets?\s+(?:in|after)\s+([^.\n]+)/i)?.[1]?.trim();
    const parsedWaitMs = parseRetryAfterMs({}, rawText);
    const wait = phraseWait || (parsedWaitMs ? formatRemainingDuration(parsedWaitMs) : '');
    if (isExplicitQuotaExhausted(rawText)) return `Antigravity 额度已用尽${wait ? `，请在 ${wait} 后重试` : ''}。`;
    return `Antigravity 临时限流或容量紧张${wait ? `，重置于 ${wait}` : ''}，请稍后重试。`;
  }
  if (status === 500) return 'Antigravity 内部错误，请重试或换模型。';
  if (status === 502) return 'Antigravity 网关错误，请重试。';
  if (status === 503) return /No capacity available/i.test(message) ? '该模型当前无可用容量，请稍后重试或换模型。' : 'Antigravity 暂时不可用，请稍后重试或换模型。';
  if (status === 504) return 'Antigravity 上游超时，请重试。';
  return message || 'Antigravity 请求失败';
}

export function anthropicErrorTypeForStatus(status) {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 503 || status === 529) return 'overloaded_error';
  if (status === 400 || status === 422) return 'invalid_request_error';
  return 'api_error';
}

function shouldFallbackEndpoint(status, text, headers) {
  if (status === 429) return false;
  if (status === 403) {
    if (LOCATION_UNSUPPORTED_RE.test(String(text || ''))) return false;
    const cls = classifyErrorForCooldown(403, text, headers);
    if (cls.scope === 'account') return false;
    return true;
  }
  return [404, 500, 502, 503, 504].includes(status);
}

async function postJson(path, token, body, { timeoutMs = DISCOVERY_TIMEOUT_MS } = {}) {
  let lastHttpError = null;
  let lastNetworkError = null;
  for (const endpoint of endpointCandidates()) {
    const targetUrl = `${endpoint}${path}`;
    try {
      const response = await googleRequest(targetUrl, {
        method: 'POST',
        headers: antigravityHeaders(token),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        timeoutMs,
      });
      const text = await response.text();
      const data = safeJsonParse(text);
      if (!response.ok) {
        const msg = friendlyAntigravityError(response.status, text);
        lastHttpError = new AntigravityHttpError(response.status, msg, text);
        if (!shouldFallbackEndpoint(response.status, text, response.headers)) {
          throw lastHttpError;
        }
        continue;
      }
      return { endpoint, status: response.status, data: data ?? {} };
    } catch (error) {
      if (error instanceof AntigravityHttpError) throw error;
      lastNetworkError = classifyNetworkError(error, targetUrl);
      if (lastNetworkError.category === 'proxy_error') throw lastNetworkError;
    }
  }
  if (lastHttpError) throw lastHttpError;
  if (lastNetworkError) throw lastNetworkError;
  throw new AntigravityHttpError(502, `${path} 失败：没有可用端点`, '', { category: 'network_error' });
}

export async function resolveProjectIdForToken(token, credentials, { force = false, accountAlias = '' } = {}) {
  const existing = asString(credentials?.projectId);
  if (existing && !force) return existing;
  const cacheKey = tokenCacheScope(token, accountAlias || credentials?.alias);
  const cached = projectCache.get(cacheKey);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.projectId;
  const projectId = (process.env.ANTIGRAVITY_PROJECT_ID || '').trim()
    || await discoverProjectId(token, asString(credentials?.email));
  projectCache.set(cacheKey, { projectId, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
  if (projectCache.size > 32) projectCache.delete(projectCache.keys().next().value);
  return projectId;
}

// 顺序主备回退：优先主端点，成功即停，不再 Promise.all 并发双打两个端点。
export async function fetchAvailableModelsUncached(token, projectId) {
  let lastHttpError = null;
  let lastNetworkError = null;
  for (const endpoint of endpointCandidates()) {
    const targetUrl = `${endpoint}/v1internal:fetchAvailableModels`;
    try {
      const response = await googleRequest(targetUrl, {
        method: 'POST',
        headers: antigravityHeaders(token),
        body: JSON.stringify({ project: projectId }),
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        timeoutMs: DISCOVERY_TIMEOUT_MS,
      });
      const text = await response.text();
      if (!response.ok) {
        const msg = friendlyAntigravityError(response.status, text);
        lastHttpError = new AntigravityHttpError(response.status, msg, text);
        if (!shouldFallbackEndpoint(response.status, text, response.headers)) {
          throw lastHttpError;
        }
        continue;
      }
      const data = safeJsonParse(text) ?? {};
      const models = isRecord(data?.models) ? data.models : {};
      const defaultAgentModelId = typeof data?.defaultAgentModelId === 'string' ? data.defaultAgentModelId : undefined;
      return { endpoint, models, defaultAgentModelId };
    } catch (error) {
      if (error instanceof AntigravityHttpError) throw error;
      lastNetworkError = classifyNetworkError(error, targetUrl);
      if (lastNetworkError.category === 'proxy_error') throw lastNetworkError;
    }
  }
  if (lastHttpError) throw lastHttpError;
  if (lastNetworkError) throw lastNetworkError;
  throw new AntigravityHttpError(502, '获取 Antigravity 模型目录失败：没有可用端点', '', { category: 'network_error' });
}

export async function fetchAvailableModels(token, projectId, { force = false, accountAlias = '' } = {}) {
  const key = `${tokenCacheScope(token, accountAlias)}::${projectId}`;
  const failure = availableModelsFailures.get(key);
  if (!force && failure && failure.expiresAt > Date.now()) throw failure.error;
  const cached = availableModelsCache.get(key);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.data;
  const inFlight = availableModelsInFlight.get(key);
  if (!force && inFlight && inFlight.token === token) return inFlight.promise;
  const promise = fetchAvailableModelsUncached(token, projectId).then((data) => {
    availableModelsFailures.delete(key);
    availableModelsCache.set(key, { data, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
    if (availableModelsCache.size > 32) availableModelsCache.delete(availableModelsCache.keys().next().value);
    return data;
  }).catch((error) => {
    // 401 鉴权失败或代理连接失败不写入短期失败缓存，避免刷新令牌或切换代理后 30 秒内持续失败
    if (error?.status !== 401 && error?.category !== 'auth_error' && error?.category !== 'proxy_error') {
      availableModelsFailures.set(key, { error, expiresAt: Date.now() + MODEL_FAILURE_TTL_MS });
      if (availableModelsFailures.size > 32) availableModelsFailures.delete(availableModelsFailures.keys().next().value);
    }
    throw error;
  });
  availableModelsInFlight.set(key, { token, promise });
  try {
    return await promise;
  } finally {
    if (availableModelsInFlight.get(key)?.promise === promise) availableModelsInFlight.delete(key);
  }
}

async function fetchQuotaSummaryCached(token, { force = false, accountAlias = '' } = {}) {
  const key = tokenCacheScope(token, accountAlias);
  const cached = quotaSummaryCache.get(key);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.data;
  const res = await postJson('/v1internal:retrieveUserQuotaSummary', token, {});
  const summary = parseQuotaSummary(res.data);
  quotaSummaryCache.set(key, { data: summary, expiresAt: Date.now() + QUOTA_SUMMARY_CACHE_TTL_MS });
  if (quotaSummaryCache.size > 32) quotaSummaryCache.delete(quotaSummaryCache.keys().next().value);
  return summary;
}

function clampFraction(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

export function parseQuotaSummary(data) {
  const summary = isRecord(data) ? data : {};
  const groups = [];
  for (const group of Array.isArray(summary.groups) ? summary.groups : []) {
    if (!isRecord(group)) continue;
    const buckets = [];
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!isRecord(bucket)) continue;
      const remaining = clampFraction(bucket.remainingFraction);
      if (remaining === undefined && !bucket.bucketId && !bucket.resetTime) continue;
      buckets.push({
        bucketId: String(bucket.bucketId || bucket.displayName || 'unknown'),
        displayName: String(bucket.displayName || bucket.bucketId || 'Limit'),
        window: bucket.window ? String(bucket.window) : undefined,
        resetTime: bucket.resetTime ? String(bucket.resetTime) : undefined,
        description: bucket.description ? String(bucket.description) : undefined,
        remainingFraction: remaining ?? 0,
      });
    }
    if (!buckets.length && !group.displayName) continue;
    groups.push({
      displayName: String(group.displayName || 'Quota group'),
      description: group.description ? String(group.description) : undefined,
      buckets,
    });
  }
  return { groups, description: summary.description ? String(summary.description) : undefined };
}

function parseModelsForQuota(data) {
  const raw = isRecord(data) ? data : {};
  const modelsObj = isRecord(raw.models) ? raw.models : {};
  const models = [];
  for (const [modelId, info] of Object.entries(modelsObj)) {
    if (!isRecord(info)) continue;
    if (info.isInternal || String(modelId).startsWith('chat_') || String(modelId).startsWith('tab_')) continue;
    const quotaInfo = isRecord(info.quotaInfo) ? info.quotaInfo : {};
    models.push({
      modelId,
      displayName: asString(info.displayName) || asString(info.label) || asString(info.name),
      remainingFraction: clampFraction(quotaInfo.remainingFraction),
      resetTime: quotaInfo.resetTime ? String(quotaInfo.resetTime) : undefined,
      modelProvider: asString(info.modelProvider) || asString(info.apiProvider),
      supportsThinking: !!info.supportsThinking,
      supportsImages: !!info.supportsImages,
      recommended: !!info.recommended,
    });
  }
  return models;
}

function parseTier(value) {
  if (!isRecord(value)) return undefined;
  if (!value.id && !value.name) return undefined;
  return { id: asString(value.id), name: asString(value.name) };
}

function isThirdPartyModel(model) {
  const id = String(model?.id || '').toLowerCase();
  const provider = String(model?.modelProvider || model?.apiProvider || '').toLowerCase();
  return id.startsWith('claude-') || id.startsWith('gpt-') || provider.includes('anthropic') || provider.includes('openai');
}

function findQuotaGroupForModel(model, quotaSummary) {
  const groups = Array.isArray(quotaSummary?.groups) ? quotaSummary.groups : [];
  if (!groups.length) return undefined;
  const thirdParty = isThirdPartyModel(model);
  const byBucketPrefix = groups.find((group) => {
    const ids = (group.buckets || []).map((b) => String(b.bucketId || '').toLowerCase());
    return thirdParty
      ? ids.some((id) => id.startsWith('3p-') || id.includes('claude') || id.includes('gpt'))
      : ids.some((id) => id.startsWith('gemini-'));
  });
  if (byBucketPrefix) return byBucketPrefix;
  const byText = groups.find((group) => {
    const text = `${group.displayName || ''} ${group.description || ''}`.toLowerCase();
    return thirdParty
      ? (text.includes('claude') || text.includes('gpt') || text.includes('third'))
      : text.includes('gemini');
  });
  if (byText) return byText;
  return groups.length === 1 ? groups[0] : undefined;
}

function resolveModelQuotaWindows(model, quotaInfo, quotaSummary) {
  const group = findQuotaGroupForModel(model, quotaSummary);
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const fiveHourBucket = buckets.find((b) => {
    const win = String(b.window || '').toLowerCase();
    return ['5h', '5_hour', '5hr', 'five_hour'].includes(win)
      || /(?:^|[-_ ])5h(?:$|[-_ ])|5[_ ]?hour|five.?hour/i.test(`${b.bucketId || ''} ${b.displayName || ''}`);
  });
  const weeklyBucket = buckets.find((b) => {
    const win = String(b.window || '').toLowerCase();
    return ['weekly', 'week', '7d', '7_day', '1w'].includes(win)
      || /week|(?:^|[-_ ])7d(?:$|[-_ ])/i.test(`${b.bucketId || ''} ${b.displayName || ''}`);
  });

  let fiveHourRemainingFraction = clampFraction(fiveHourBucket?.remainingFraction);
  let fiveHourResetTime = fiveHourBucket?.resetTime ? String(fiveHourBucket.resetTime) : undefined;
  let weeklyRemainingFraction = clampFraction(weeklyBucket?.remainingFraction);
  let weeklyResetTime = weeklyBucket?.resetTime ? String(weeklyBucket.resetTime) : undefined;

  const infoReset = quotaInfo?.resetTime ? String(quotaInfo.resetTime) : undefined;
  // proto3 中 0.0 默认省略；若有 resetTime 但省略 remainingFraction，表示该窗口已耗尽（0%）
  const rawInfoFraction = clampFraction(quotaInfo?.remainingFraction);
  const infoFraction = rawInfoFraction !== undefined ? rawInfoFraction : (infoReset ? 0 : undefined);
  if (infoFraction !== undefined && infoReset) {
    const resetTs = Date.parse(infoReset);
    if (Number.isFinite(resetTs)) {
      const isLongWindow = resetTs - Date.now() > 12 * 60 * 60 * 1000;
      if (isLongWindow) {
        if (weeklyRemainingFraction === undefined) {
          weeklyRemainingFraction = infoFraction;
          weeklyResetTime = weeklyResetTime || infoReset;
        }
      } else if (fiveHourRemainingFraction === undefined) {
        fiveHourRemainingFraction = infoFraction;
        fiveHourResetTime = fiveHourResetTime || infoReset;
      }
    }
  }

  return {
    remainingFraction: fiveHourRemainingFraction ?? infoFraction ?? weeklyRemainingFraction,
    resetTime: fiveHourResetTime || infoReset || weeklyResetTime,
    fiveHourRemainingFraction,
    fiveHourResetTime,
    weeklyRemainingFraction,
    weeklyResetTime,
  };
}

export function buildCatalogFromAvailable(available, quotaSummary = null) {
  const modelsObj = isRecord(available?.models) ? available.models : {};
  const builtinModels = CLIENT_MODELS.map((model) => {
    const matches = availableModelMatches(modelsObj, model);
    const hit = matches.find((m) => m.runtimeId === resolveStaticRuntimeModel(model, model.defaultEffort)) || matches[0];
    const quotaInfo = isRecord(hit?.info?.quotaInfo) ? hit.info.quotaInfo : {};
    const quota = matches.length > 0 ? resolveModelQuotaWindows(model, quotaInfo, quotaSummary) : {};
    return {
      id: model.id,
      name: model.name,
      source: 'builtin',
      available: matches.length > 0,
      runtimeId: hit?.runtimeId || resolveStaticRuntimeModel(model, model.defaultEffort),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities,
      reasoningEfforts: model.reasoningEfforts,
      thinkingStyle: model.thinkingStyle,
      defaultEffort: model.defaultEffort,
      ...(model.modelProvider ? { modelProvider: model.modelProvider } : {}),
      ...(model.apiProvider ? { apiProvider: model.apiProvider } : {}),
      supportsPdf: Boolean(model.supportsPdf),
      supportsJsonSchemaOutput: Boolean(model.supportsJsonSchemaOutput),
      ...(quota.remainingFraction !== undefined ? { remainingFraction: quota.remainingFraction } : {}),
      ...(quota.resetTime ? { resetTime: quota.resetTime } : {}),
      ...(quota.fiveHourRemainingFraction !== undefined ? { fiveHourRemainingFraction: quota.fiveHourRemainingFraction } : {}),
      ...(quota.fiveHourResetTime ? { fiveHourResetTime: quota.fiveHourResetTime } : {}),
      ...(quota.weeklyRemainingFraction !== undefined ? { weeklyRemainingFraction: quota.weeklyRemainingFraction } : {}),
      ...(quota.weeklyResetTime ? { weeklyResetTime: quota.weeklyResetTime } : {}),
    };
  });
  const discoveredModels = discoverUnknownModels(modelsObj).map((model) => {
    const quotaInfo = { remainingFraction: model.remainingFraction, resetTime: model.resetTime };
    const quota = resolveModelQuotaWindows(model, quotaInfo, quotaSummary);
    return {
      id: model.id,
      name: model.name,
      source: 'discovered',
      available: true,
      runtimeId: model.runtimeId,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities,
      reasoningEfforts: model.reasoningEfforts,
      thinkingStyle: model.thinkingStyle,
      defaultEffort: model.defaultEffort,
      ...(model.modelProvider ? { modelProvider: model.modelProvider } : {}),
      ...(model.apiProvider ? { apiProvider: model.apiProvider } : {}),
      supportsPdf: Boolean(model.supportsPdf),
      supportsJsonSchemaOutput: Boolean(model.supportsJsonSchemaOutput),
      ...(quota.remainingFraction !== undefined ? { remainingFraction: quota.remainingFraction } : {}),
      ...(quota.resetTime ? { resetTime: quota.resetTime } : {}),
      ...(quota.fiveHourRemainingFraction !== undefined ? { fiveHourRemainingFraction: quota.fiveHourRemainingFraction } : {}),
      ...(quota.fiveHourResetTime ? { fiveHourResetTime: quota.fiveHourResetTime } : {}),
      ...(quota.weeklyRemainingFraction !== undefined ? { weeklyRemainingFraction: quota.weeklyRemainingFraction } : {}),
      ...(quota.weeklyResetTime ? { weeklyResetTime: quota.weeklyResetTime } : {}),
    };
  });
  return {
    models: [...builtinModels, ...discoveredModels],
    discoveredModels,
    defaultAgentModelId: available?.defaultAgentModelId,
    endpoint: available?.endpoint,
  };
}

export async function fetchCatalog(token, projectId, { force = false, accountAlias = '' } = {}) {
  const run = async (tk, pid) => {
    const [available, quotaSummary] = await Promise.all([
      fetchAvailableModels(tk, pid, { force, accountAlias }),
      fetchQuotaSummaryCached(tk, { force, accountAlias }).catch(() => null),
    ]);
    return buildCatalogFromAvailable(available, quotaSummary);
  };
  try {
    return await run(token, projectId);
  } catch (error) {
    if (accountAlias && error instanceof AntigravityHttpError && error.status === 401) {
      const refreshed = await ensureAccessContext({ accountAlias, forceRefresh: true, failedToken: token });
      return run(refreshed.token, refreshed.projectId || projectId);
    }
    throw error;
  }
}

export async function fetchAccountQuota({ force = false, accountAlias } = {}) {
  let context = await ensureAccessContext({ accountAlias });
  const runOnce = (ctx) => Promise.allSettled([
    postJson('/v1internal:loadCodeAssist', ctx.token, {
      metadata: { ideType: 'ANTIGRAVITY' },
    }),
    fetchQuotaSummaryCached(ctx.token, { force, accountAlias: ctx.accountAlias }),
    fetchAvailableModels(ctx.token, ctx.projectId, { force, accountAlias: ctx.accountAlias }),
  ]);

  let [assistRes, summaryRes, availableRes] = await runOnce(context);
  const any401 = [assistRes, summaryRes, availableRes].some(
    (res) => res.status === 'rejected' && res.reason?.status === 401,
  );
  if (any401) {
    context = await ensureAccessContext({
      accountAlias: context.accountAlias,
      forceRefresh: true,
      failedToken: context.token,
    });
    [assistRes, summaryRes, availableRes] = await runOnce(context);
  }

  const errors = {};
  if (assistRes.status === 'rejected') {
    errors.loadCodeAssist = {
      message: assistRes.reason?.message || String(assistRes.reason),
      category: assistRes.reason?.category || 'upstream_error',
      status: assistRes.reason?.status || 0,
    };
  }
  if (summaryRes.status === 'rejected') {
    errors.quotaSummary = {
      message: summaryRes.reason?.message || String(summaryRes.reason),
      category: summaryRes.reason?.category || 'upstream_error',
      status: summaryRes.reason?.status || 0,
    };
  }
  if (availableRes.status === 'rejected') {
    errors.availableModels = {
      message: availableRes.reason?.message || String(availableRes.reason),
      category: availableRes.reason?.category || 'upstream_error',
      status: availableRes.reason?.status || 0,
    };
  }

  // 核心上游接口全失败时不再静默返回空列表，直接抛出具体错误（如代理未启动 / 鉴权失败）。
  if (availableRes.status === 'rejected' && assistRes.status === 'rejected') {
    throw availableRes.reason instanceof Error ? availableRes.reason : assistRes.reason;
  }

  const projectAssist = assistRes.status === 'fulfilled' ? (assistRes.value?.data || {}) : {};
  const currentTier = parseTier(projectAssist.currentTier);
  const paidTier = parseTier(projectAssist.paidTier);
  const planLabel = paidTier?.name ? `${paidTier.name}${paidTier.id ? ` (${paidTier.id})` : ''}`
    : currentTier?.name ? `${currentTier.name}${currentTier.id ? ` (${currentTier.id})` : ''}` : undefined;
  const quotaSummary = summaryRes.status === 'fulfilled' ? summaryRes.value : { groups: [], description: undefined };
  const available = availableRes.status === 'fulfilled' ? availableRes.value : { models: {}, defaultAgentModelId: undefined };
  const catalog = availableRes.status === 'fulfilled'
    ? buildCatalogFromAvailable(available, quotaSummary)
    : { models: [], discoveredModels: [], defaultAgentModelId: undefined };

  return {
    accountAlias: context.accountAlias,
    email: context.email,
    projectId: context.projectId,
    planLabel,
    fetchedAt: Date.now(),
    groups: quotaSummary.groups,
    description: quotaSummary.description,
    models: parseModelsForQuota(available),
    catalogModels: catalog.models,
    discoveredModels: catalog.discoveredModels,
    defaultAgentModelId: catalog.defaultAgentModelId || available.defaultAgentModelId,
    ...(Object.keys(errors).length ? { errors } : {}),
  };
}

export async function probeUpstreamHealth({ accountAlias } = {}) {
  const result = {
    auth: { ok: false },
    loadCodeAssist: { ok: false },
    availableModels: { ok: false },
  };
  let context;
  const authStarted = Date.now();
  try {
    context = await ensureAccessContext({ accountAlias });
    result.auth = {
      ok: true,
      ms: Date.now() - authStarted,
      accountAlias: context.accountAlias,
      email: context.email,
      projectId: context.projectId,
    };
  } catch (error) {
    result.auth = {
      ok: false,
      ms: Date.now() - authStarted,
      category: error?.category || 'auth_error',
      error: error instanceof Error ? error.message : String(error),
    };
    return result;
  }

  let refreshedOnce = false;
  const refreshIf401 = async (error) => {
    if (refreshedOnce || error?.status !== 401) return false;
    refreshedOnce = true;
    context = await ensureAccessContext({
      accountAlias: context.accountAlias,
      forceRefresh: true,
      failedToken: context.token,
    });
    result.auth.projectId = context.projectId;
    return true;
  };

  const assistStarted = Date.now();
  try {
    let assist;
    try {
      assist = await postJson('/v1internal:loadCodeAssist', context.token, {
        metadata: { ideType: 'ANTIGRAVITY' },
      });
    } catch (error) {
      if (!(await refreshIf401(error))) throw error;
      assist = await postJson('/v1internal:loadCodeAssist', context.token, {
        metadata: { ideType: 'ANTIGRAVITY' },
      });
    }
    const tier = parseTier(assist.data?.paidTier) || parseTier(assist.data?.currentTier);
    result.loadCodeAssist = {
      ok: true,
      ms: Date.now() - assistStarted,
      endpoint: assist.endpoint,
      planLabel: tier?.name || tier?.id || undefined,
    };
  } catch (error) {
    result.loadCodeAssist = {
      ok: false,
      ms: Date.now() - assistStarted,
      status: error?.status || 0,
      category: error?.category || 'upstream_error',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const modelsStarted = Date.now();
  try {
    let available;
    try {
      available = await fetchAvailableModels(context.token, context.projectId, { force: true, accountAlias: context.accountAlias });
    } catch (error) {
      if (!(await refreshIf401(error))) throw error;
      available = await fetchAvailableModels(context.token, context.projectId, { force: true, accountAlias: context.accountAlias });
    }
    const catalog = buildCatalogFromAvailable(available);
    const availableCount = catalog.models.filter((m) => m.available).length;
    result.availableModels = {
      ok: true,
      ms: Date.now() - modelsStarted,
      endpoint: available.endpoint,
      availableCount,
      discoveredCount: catalog.discoveredModels.length,
    };
  } catch (error) {
    result.availableModels = {
      ok: false,
      ms: Date.now() - modelsStarted,
      status: error?.status || 0,
      category: error?.category || 'upstream_error',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return result;
}

export function remainingPercent(fraction) {
  if (typeof fraction !== 'number') return undefined;
  return Math.round(fraction * 1000) / 10;
}

export function formatReset(resetTime) {
  if (!resetTime) return 'n/a';
  const timestamp = Date.parse(resetTime);
  if (!Number.isFinite(timestamp)) return resetTime;
  const delta = timestamp - Date.now();
  if (delta <= 0) return 'now';
  const totalMinutes = Math.round(delta / 60000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export async function resolveRuntimeModelForRequest(model, effort, token, projectId, { accountAlias = '' } = {}) {
  const base = resolveStaticRuntimeModel(model, effort);
  if (model.source === 'discovered') return model.runtimeId || base;
  try {
    const available = await fetchAvailableModels(token, projectId, { accountAlias });
    const matches = availableModelMatches(available.models, model);
    if (!matches.length) return base;
    const exact = matches.find((m) => m.runtimeId === base);
    if (exact) return exact.runtimeId;
    const e = String(effort || '').toLowerCase();
    if (e && e !== 'off') {
      const re = new RegExp(`(?:^|[-_ (])${e}(?:$|[-_ )])`, 'i');
      const byEffort = matches.find((m) => re.test(m.runtimeId))
        || matches.find((m) => re.test(String(m.info?.displayName || '')));
      if (byEffort) return byEffort.runtimeId;
    }
    return matches[0].runtimeId;
  } catch {
    return base;
  }
}

function isTransient429(status, text, headers) {
  return Boolean(classifyErrorForCooldown(status, text, headers).transient);
}

function recordCooldownFromUpstream(accountAlias, modelId, status, text, headers) {
  const classified = classifyErrorForCooldown(status, text, headers);
  if (!classified.shouldCooldown) return null;
  try {
    return recordCooldown(accountAlias, {
      scope: classified.scope,
      modelId,
      status: classified.status,
      category: classified.category,
      transient: Boolean(classified.transient),
      reason: friendlyAntigravityError(status, text),
      retryAfterMs: classified.retryAfterMs,
    });
  } catch {
    return null;
  }
}

function clearModelCooldownIfPresent(accountAlias, modelId) {
  if (!accountAlias || !modelId) return;
  try {
    if (hasRecordedModelCooldown(accountAlias, modelId)) {
      clearCooldown({ accountAlias, modelId });
    }
  } catch { /* 冷却清理失败不应中断已成功的 200 响应流 */ }
}

export async function streamAntigravityMessages({ body, modelId, abortSignal, discoveredModels }) {
  let context = await ensureAccessContext();
  const model = getModel(modelId, discoveredModels);
  if (!model) throw new AntigravityHttpError(400, `不支持的 Antigravity 模型：${modelId}`);
  const cd = checkCooldown(context.accountAlias, model.id);
  if (cd.active) {
    throw new AntigravityHttpError(cd.status || 429, friendlyCooldownMessage(cd), '', { category: 'cooldown', cooldown: cd });
  }
  const effort = resolveReasoningEffort(model, parseEffortFromBody(body, model));
  let projectId = context.projectId || await resolveProjectIdForToken(context.token, context, { accountAlias: context.accountAlias });
  let runtimeModel = await resolveRuntimeModelForRequest(model, effort, context.token, projectId, { accountAlias: context.accountAlias });
  const buildRequest = () => buildAntigravityRequest({
    body,
    modelId: model.id,
    projectId,
    runtimeModel,
    effort,
    extraModels: discoveredModels,
  });
  const tryFetch = async (token, initialPayload) => {
    const headers = {
      ...antigravityHeaders(token),
      ...(isClaudeModel(model.id) ? { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } : {}),
    };
    let lastResponse;
    let lastText = '';
    let lastNetworkError;
    let endpointIndex = 0;
    endpointLoop:
    for (const endpoint of endpointCandidates()) {
      let payload = endpointIndex === 0
        ? initialPayload
        : { ...initialPayload, requestId: `agent-${randomUUID()}` };
      endpointIndex += 1;
      let movedSystem = false;
      let transientRetries = 0;
      while (true) {
        let response;
        try {
          response = await fetchAntigravity(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: abortSignal,
            timeoutMs: GENERATION_TIMEOUT_MS,
          });
        } catch (error) {
          if (abortSignal?.aborted || isAbortOrTimeout(error) || error?.category === 'proxy_error') throw error;
          lastNetworkError = error;
          lastResponse = undefined;
          lastText = '';
          continue endpointLoop;
        }
        if (response.ok) {
          clearModelCooldownIfPresent(context.accountAlias, model.id);
          return response;
        }
        lastText = await response.text().catch(() => '');
        lastResponse = response;
        if (response.status === 401) break endpointLoop;
        const transient429 = isTransient429(response.status, lastText, response.headers);
        if (transient429 && !movedSystem && payload?.request?.systemInstruction) {
          payload = { ...moveSystemInstructionToContents(payload), requestId: `agent-${randomUUID()}` };
          movedSystem = true;
          continue;
        }
        if (transient429 && transientRetries < 1) {
          transientRetries += 1;
          await new Promise((resolve) => setTimeout(resolve, 600));
          continue;
        }
        if (response.status === 429) {
          if (transient429) {
            // 临时容量/突发 429 在单端点重试后仍失败时允许顺序回退备用端点，全部端点失败后再记录短冷却
            continue endpointLoop;
          }
          break endpointLoop;
        }
        if (response.status === 403) {
          if (LOCATION_UNSUPPORTED_RE.test(lastText)) {
            break endpointLoop;
          }
          const cls403 = classifyErrorForCooldown(403, lastText, response.headers);
          if (cls403.scope === 'account') {
            // 账号级 403 不必回退备用端点，由循环后的统一分支记录一次冷却
            break endpointLoop;
          }
          // 非账号级 403 允许继续回退到备用端点；全部端点都 403 后再记录模型冷却
          continue endpointLoop;
        }
        if (![404, 500, 502, 503, 504].includes(response.status)) break endpointLoop;
        continue endpointLoop;
      }
    }
    if (!lastResponse && lastNetworkError) throw lastNetworkError;
    if (lastResponse?.status === 429 || lastResponse?.status === 403) {
      recordCooldownFromUpstream(context.accountAlias, model.id, lastResponse.status, lastText, lastResponse.headers);
    }
    throw new AntigravityHttpError(
      lastResponse?.status || 0,
      friendlyAntigravityError(lastResponse?.status, lastText),
      lastText,
    );
  };
  try {
    const built = buildRequest();
    const response = await tryFetch(context.token, built.payload);
    return {
      response,
      model,
      effort,
      runtimeModel: built.runtimeModel,
      toolNameMap: built.toolNameMap,
      projectId,
      accountAlias: context.accountAlias,
    };
  } catch (error) {
    if (error instanceof AntigravityHttpError && error.status === 401) {
      context = await ensureAccessContext({ accountAlias: context.accountAlias, forceRefresh: true, failedToken: context.token });
      projectId = context.projectId || projectId;
      runtimeModel = await resolveRuntimeModelForRequest(model, effort, context.token, projectId, { accountAlias: context.accountAlias });
      const refreshed = buildRequest();
      const retry = await tryFetch(context.token, refreshed.payload);
      return {
        response: retry,
        model,
        effort,
        runtimeModel: refreshed.runtimeModel,
        toolNameMap: refreshed.toolNameMap,
        projectId,
        accountAlias: context.accountAlias,
      };
    }
    throw error;
  }
}

export async function smokeTestModel({ modelId, prompt = 'Reply with OK.', discoveredModels } = {}) {
  const body = {
    model: modelId,
    max_tokens: 64,
    stream: false,
    messages: [{ role: 'user', content: prompt }],
  };
  const result = await streamAntigravityMessages({
    body,
    modelId,
    discoveredModels,
    abortSignal: AbortSignal.timeout(120000),
  });
  const text = await result.response.text();
  const { antigravityTextToEvents, eventsToAnthropicMessage } = await import('./anthropic.mjs');
  const events = antigravityTextToEvents(text, { modelId, toolNameMap: result.toolNameMap });
  const message = eventsToAnthropicMessage(events, { fallbackModel: modelId });
  return { message, runtimeModel: result.runtimeModel };
}

export async function streamAntigravityGemini({ body, modelId, abortSignal, discoveredModels }) {
  let context = await ensureAccessContext();
  const model = getModel(modelId, discoveredModels);
  if (!model) throw new AntigravityHttpError(404, `不支持的 Antigravity 模型：${modelId}`);
  const cd = checkCooldown(context.accountAlias, model.id);
  if (cd.active) {
    throw new AntigravityHttpError(cd.status || 429, friendlyCooldownMessage(cd), '', { category: 'cooldown', cooldown: cd });
  }
  const thinkingLevel = body?.generationConfig?.thinkingConfig?.thinkingLevel
    || body?.generation_config?.thinking_config?.thinking_level
    || model.defaultEffort;
  const effort = resolveReasoningEffort(model, thinkingLevel);
  let projectId = context.projectId || await resolveProjectIdForToken(context.token, context, { accountAlias: context.accountAlias });
  let runtimeModel = await resolveRuntimeModelForRequest(model, effort, context.token, projectId, { accountAlias: context.accountAlias });
  const buildRequest = () => buildAntigravityGeminiRequest({
    body,
    modelId: model.id,
    projectId,
    runtimeModel,
    extraModels: discoveredModels,
  });

  const fetchOnce = async (token, initialPayload) => {
    const headers = {
      ...antigravityHeaders(token),
      ...(isClaudeModel(model.id) ? { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } : {}),
    };
    let lastResponse;
    let lastText = '';
    let lastNetworkError;
    let endpointIndex = 0;
    endpointLoop:
    for (const endpoint of endpointCandidates()) {
      let payload = endpointIndex === 0
        ? initialPayload
        : { ...initialPayload, requestId: `agent-${randomUUID()}` };
      endpointIndex += 1;
      let movedSystem = false;
      let transientRetries = 0;
      while (true) {
        let response;
        try {
          response = await fetchAntigravity(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: abortSignal,
            timeoutMs: GENERATION_TIMEOUT_MS,
          });
        } catch (error) {
          if (abortSignal?.aborted || isAbortOrTimeout(error) || error?.category === 'proxy_error') throw error;
          lastNetworkError = error;
          lastResponse = undefined;
          lastText = '';
          continue endpointLoop;
        }
        if (response.ok) {
          clearModelCooldownIfPresent(context.accountAlias, model.id);
          return response;
        }
        lastText = await response.text().catch(() => '');
        lastResponse = response;
        if (response.status === 401) {
          throw new AntigravityHttpError(401, friendlyAntigravityError(401, lastText), lastText);
        }
        const transient429 = isTransient429(response.status, lastText, response.headers);
        if (transient429 && !movedSystem && payload?.request?.systemInstruction) {
          payload = { ...moveSystemInstructionToContents(payload), requestId: `agent-${randomUUID()}` };
          movedSystem = true;
          continue;
        }
        if (transient429 && transientRetries < 1) {
          transientRetries += 1;
          await new Promise((resolve) => setTimeout(resolve, 600));
          continue;
        }
        if (response.status === 429) {
          if (transient429) {
            // 临时容量/突发 429 在单端点重试后仍失败时允许顺序回退备用端点，全部端点失败后再记录短冷却
            continue endpointLoop;
          }
          break endpointLoop;
        }
        if (response.status === 403) {
          if (LOCATION_UNSUPPORTED_RE.test(lastText)) {
            break endpointLoop;
          }
          const cls403 = classifyErrorForCooldown(403, lastText, response.headers);
          if (cls403.scope === 'account') {
            // 账号级 403 不必回退备用端点，由循环后的统一分支记录一次冷却
            break endpointLoop;
          }
          // 非账号级 403 允许继续回退到备用端点；全部端点都 403 后再记录模型冷却
          continue endpointLoop;
        }
        if (![404, 500, 502, 503, 504].includes(response.status)) break endpointLoop;
        continue endpointLoop;
      }
    }
    if (!lastResponse && lastNetworkError) throw lastNetworkError;
    if (lastResponse?.status === 429 || lastResponse?.status === 403) {
      recordCooldownFromUpstream(context.accountAlias, model.id, lastResponse.status, lastText, lastResponse.headers);
    }
    throw new AntigravityHttpError(
      lastResponse?.status || 0,
      friendlyAntigravityError(lastResponse?.status, lastText),
      lastText,
    );
  };

  try {
    const built = buildRequest();
    const response = await fetchOnce(context.token, built.payload);
    return {
      response,
      model,
      effort,
      runtimeModel: built.runtimeModel,
      toolNameMap: built.toolNameMap,
      projectId,
      accountAlias: context.accountAlias,
    };
  } catch (error) {
    if (error instanceof AntigravityHttpError && error.status === 401) {
      context = await ensureAccessContext({ accountAlias: context.accountAlias, forceRefresh: true, failedToken: context.token });
      projectId = context.projectId || projectId;
      runtimeModel = await resolveRuntimeModelForRequest(model, effort, context.token, projectId, { accountAlias: context.accountAlias });
      const refreshed = buildRequest();
      const response = await fetchOnce(context.token, refreshed.payload);
      return {
        response,
        model,
        effort,
        runtimeModel: refreshed.runtimeModel,
        toolNameMap: refreshed.toolNameMap,
        projectId,
        accountAlias: context.accountAlias,
      };
    }
    throw error;
  }
}

export async function geminiSmokeTest({ modelId, prompt = '只回复 OK 两个字母。', discoveredModels } = {}) {
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: 64 },
  };
  const result = await streamAntigravityGemini({
    body,
    modelId,
    discoveredModels,
    abortSignal: AbortSignal.timeout(120000),
  });
  const text = await result.response.text();
  const chunks = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseAntigravitySseLine(line);
    if (!parsed || parsed._done) continue;
    const chunk = unwrapAntigravityGeminiChunk(parsed, result.toolNameMap);
    if (chunk) chunks.push(chunk);
  }
  return { message: mergeGeminiChunks(chunks), runtimeModel: result.runtimeModel };
}
