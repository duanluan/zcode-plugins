// Google Antigravity（Cloud Code Assist）API 客户端：模型目录、额度、流式生成。

import {
  AuthError,
  ENDPOINT_FALLBACKS,
  ensureAccessContext,
  discoverProjectId,
  antigravityHeaders,
} from './auth.mjs';
import { googleRequest } from './http-client.mjs';
import { CLIENT_MODELS, getModel, availableModelMatches, resolveStaticRuntimeModel, resolveReasoningEffort } from './catalog.mjs';
import { buildAntigravityRequest, parseEffortFromBody } from './anthropic.mjs';
import { buildAntigravityGeminiRequest, moveSystemInstructionToContents, parseAntigravitySseLine, unwrapAntigravityGeminiChunk, mergeGeminiChunks } from './gemini-native.mjs';
import { isRecord, asString, safeJsonParse } from './paths.mjs';

const DISCOVERY_TIMEOUT_MS = 15000;
const PROJECT_CACHE_TTL_MS = 30 * 60 * 1000;
const MODEL_CACHE_TTL_MS = 30 * 60 * 1000;
const NETWORK_RETRY_ATTEMPTS = 2;
const NETWORK_RETRY_DELAY_MS = 300;
const GENERATION_TIMEOUT_MS = 10 * 60 * 1000;
const MODEL_FAILURE_TTL_MS = 60 * 1000;

const projectCache = new Map();
const availableModelsCache = new Map();
const availableModelsFailures = new Map();
let availableModelsInFlight = new Map();

export class AntigravityHttpError extends Error {
  constructor(status, message, bodyText = '') {
    super(message);
    this.name = 'AntigravityHttpError';
    this.status = status;
    this.bodyText = bodyText;
  }
}

function isAbortOrTimeout(error) {
  return error?.name === 'AbortError'
    || error?.code === 'ETIMEDOUT'
    || /超时/.test(String(error?.message || ''));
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
        if (error instanceof AntigravityHttpError) throw error;
        throw new AntigravityHttpError(504, `Antigravity 请求超时${error?.code ? ` (${error.code})` : ''}`);
      }
      lastError = error;
      if (attempt < NETWORK_RETRY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, NETWORK_RETRY_DELAY_MS));
      }
    }
  }
  const cause = lastError?.cause;
  const detail = cause?.code || cause?.message || lastError?.code || '';
  const raw = lastError instanceof Error ? lastError.message : String(lastError);
  throw new AntigravityHttpError(502, `Antigravity 网络请求失败：${raw}${detail ? ` (${detail})` : ''}`);
}

function errorMessageFromBody(text) {
  const parsed = safeJsonParse(text);
  if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
    return parsed.error.message;
  }
  return String(text || '');
}

export function friendlyAntigravityError(status, text) {
  const message = errorMessageFromBody(text).slice(0, 500);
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
    const wait = message.match(/Resets? in ([^.\n]+)/i)?.[1]?.trim();
    if (/quota/i.test(message)) return `Antigravity 额度已用尽${wait ? `，请在 ${wait} 后重试` : ''}。`;
    return `Antigravity 限流${wait ? `，重置于 ${wait}` : ''}。`;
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

async function postJson(path, token, body, { timeoutMs = DISCOVERY_TIMEOUT_MS } = {}) {
  let lastError = '';
  let lastStatus = 0;
  let lastText = '';
  for (const endpoint of endpointCandidates()) {
    try {
      const response = await googleRequest(`${endpoint}${path}`, {
        method: 'POST',
        headers: antigravityHeaders(token),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        timeoutMs,
      });
      const text = await response.text();
      const data = safeJsonParse(text);
      if (!response.ok) {
        lastError = `HTTP ${response.status}: ${friendlyAntigravityError(response.status, text)}`;
        lastStatus = response.status;
        lastText = text;
        if (![403, 404, 429, 500, 502, 503, 504].includes(response.status)) {
          throw new AntigravityHttpError(response.status, lastError, text);
        }
        continue;
      }
      return { endpoint, status: response.status, data: data ?? {} };
    } catch (error) {
      if (error instanceof AntigravityHttpError) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new AntigravityHttpError(lastStatus, `${path} 失败：${lastError || '没有可用端点'}`, lastText);
}

export async function resolveProjectIdForToken(token, credentials, { force = false } = {}) {
  const existing = asString(credentials?.projectId);
  if (existing && !force) return existing;
  const cacheKey = token;
  const cached = projectCache.get(cacheKey);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.projectId;
  const projectId = (process.env.ANTIGRAVITY_PROJECT_ID || '').trim()
    || await discoverProjectId(token, asString(credentials?.email));
  projectCache.set(cacheKey, { projectId, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
  if (projectCache.size > 32) projectCache.delete(projectCache.keys().next().value);
  return projectId;
}

async function fetchAvailableModelsUncached(token, projectId) {
  const results = await Promise.all(endpointCandidates().map(async (endpoint) => {
    try {
      const response = await googleRequest(`${endpoint}/v1internal:fetchAvailableModels`, {
        method: 'POST',
        headers: antigravityHeaders(token),
        body: JSON.stringify({ project: projectId }),
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        timeoutMs: DISCOVERY_TIMEOUT_MS,
      });
      if (!response.ok) {
        await response.text().catch(() => {});
        return null;
      }
      return { endpoint, data: await response.json() };
    } catch {
      return null;
    }
  }));
  const merged = {};
  let defaultAgentModelId;
  let found = false;
  for (const result of results) {
    if (!result) continue;
    found = true;
    if (isRecord(result.data?.models)) Object.assign(merged, result.data.models);
    if (typeof result.data?.defaultAgentModelId === 'string') defaultAgentModelId = result.data.defaultAgentModelId;
  }
  if (!found) throw new AntigravityHttpError(0, '获取 Antigravity 模型目录失败');
  return { models: merged, defaultAgentModelId };
}

export async function fetchAvailableModels(token, projectId, { force = false } = {}) {
  const key = `${token}::${projectId}`;
  const failure = availableModelsFailures.get(key);
  if (!force && failure && failure.expiresAt > Date.now()) throw failure.error;
  const cached = availableModelsCache.get(key);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.data;
  const inFlight = availableModelsInFlight.get(key);
  if (inFlight) return inFlight;
  const promise = fetchAvailableModelsUncached(token, projectId).then((data) => {
    availableModelsFailures.delete(key);
    availableModelsCache.set(key, { data, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
    if (availableModelsCache.size > 32) availableModelsCache.delete(availableModelsCache.keys().next().value);
    return data;
  }).catch((error) => {
    availableModelsFailures.set(key, { error, expiresAt: Date.now() + MODEL_FAILURE_TTL_MS });
    if (availableModelsFailures.size > 32) availableModelsFailures.delete(availableModelsFailures.keys().next().value);
    throw error;
  });
  availableModelsInFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (availableModelsInFlight.get(key) === promise) availableModelsInFlight.delete(key);
  }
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
      if (remaining === undefined && !bucket.bucketId) continue;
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

export async function fetchCatalog(token, projectId, { force = false } = {}) {
  const available = await fetchAvailableModels(token, projectId, { force });
  const models = CLIENT_MODELS.map((model) => {
    const matches = availableModelMatches(available.models, model);
    const hit = matches.find((m) => m.runtimeId === resolveStaticRuntimeModel(model, model.defaultEffort)) || matches[0];
    const quotaInfo = isRecord(hit?.info?.quotaInfo) ? hit.info.quotaInfo : {};
    return {
      id: model.id,
      name: model.name,
      available: matches.length > 0,
      runtimeId: hit?.runtimeId || resolveStaticRuntimeModel(model, model.defaultEffort),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities,
      reasoningEfforts: model.reasoningEfforts,
      remainingFraction: clampFraction(quotaInfo.remainingFraction),
      resetTime: quotaInfo.resetTime ? String(quotaInfo.resetTime) : undefined,
    };
  });
  return { models, defaultAgentModelId: available.defaultAgentModelId };
}

export async function fetchAccountQuota({ force = false } = {}) {
  const context = await ensureAccessContext();
  const [assist, summary, available] = await Promise.all([
    postJson('/v1internal:loadCodeAssist', context.token, {
      metadata: { ideType: 'ANTIGRAVITY' },
    }).catch(() => null),
    postJson('/v1internal:retrieveUserQuotaSummary', context.token, {}).catch(() => null),
    fetchAvailableModels(context.token, context.projectId, { force }).catch(() => ({ models: {}, defaultAgentModelId: undefined })),
  ]);
  const projectAssist = assist?.data || {};
  const currentTier = parseTier(projectAssist.currentTier);
  const paidTier = parseTier(projectAssist.paidTier);
  const planLabel = paidTier?.name ? `${paidTier.name}${paidTier.id ? ` (${paidTier.id})` : ''}`
    : currentTier?.name ? `${currentTier.name}${currentTier.id ? ` (${currentTier.id})` : ''}` : undefined;
  const quotaSummary = parseQuotaSummary(summary?.data);
  const catalog = await fetchCatalog(context.token, context.projectId, { force }).catch(() => ({ models: [], defaultAgentModelId: undefined }));
  return {
    projectId: context.projectId,
    planLabel,
    fetchedAt: Date.now(),
    groups: quotaSummary.groups,
    description: quotaSummary.description,
    models: parseModelsForQuota(available),
    catalogModels: catalog.models,
    defaultAgentModelId: catalog.defaultAgentModelId || available.defaultAgentModelId,
  };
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

export async function resolveRuntimeModelForRequest(model, effort, token, projectId) {
  const base = resolveStaticRuntimeModel(model, effort);
  try {
    const available = await fetchAvailableModels(token, projectId);
    const matches = availableModelMatches(available.models, model);
    if (!matches.length) return base;
    const exact = matches.find((m) => m.runtimeId === base);
    if (exact) return exact.runtimeId;
    // 同一客户端模型可能有多个运行时变体时，优先名称里带 effort 的那一个
    const e = String(effort || '').toLowerCase();
    if (e && e !== 'off') {
      const byEffort = matches.find((m) => new RegExp(`[-_ ]${e}(?:$|[-_ ])`, 'i').test(m.runtimeId))
        || matches.find((m) => new RegExp(`[-_ ]${e}(?:$|[-_ ])`, 'i').test(String(m.info?.displayName || '')));
      if (byEffort) return byEffort.runtimeId;
    }
    return matches[0].runtimeId;
  } catch {
    return base;
  }
}

export async function streamAntigravityMessages({ body, modelId, abortSignal }) {
  let context = await ensureAccessContext();
  const model = getModel(modelId);
  if (!model) throw new AntigravityHttpError(400, `不支持的 Antigravity 模型：${modelId}`);
  const effort = resolveReasoningEffort(model, parseEffortFromBody(body, model));
  let projectId = context.projectId || await resolveProjectIdForToken(context.token, null);
  let runtimeModel = await resolveRuntimeModelForRequest(model, effort, context.token, projectId);
  const buildRequest = () => buildAntigravityRequest({ body, modelId: model.id, projectId, runtimeModel, effort });
  const tryFetch = async (token, payload) => {
    const headers = {
      ...antigravityHeaders(token),
      ...(model.id.startsWith('claude-') ? { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } : {}),
    };
    const requestBody = JSON.stringify(payload);
    let lastResponse;
    let lastText = '';
    let lastNetworkError;
    for (const endpoint of endpointCandidates()) {
      let response;
      try {
        response = await fetchAntigravity(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
          method: 'POST',
          headers,
          body: requestBody,
          signal: abortSignal,
          timeoutMs: GENERATION_TIMEOUT_MS,
        });
      } catch (error) {
        if (abortSignal?.aborted || isAbortOrTimeout(error)) throw error;
        lastNetworkError = error;
        lastResponse = undefined;
        lastText = '';
        continue;
      }
      if (response.ok) return response;
      lastText = await response.text().catch(() => '');
      lastResponse = response;
      if (response.status === 401) break;
      if (response.status === 429 && /Individual quota reached/i.test(lastText)) break;
      if (![403, 404, 429, 500, 502, 503, 504].includes(response.status)) break;
    }
    if (!lastResponse && lastNetworkError) throw lastNetworkError;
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
    };
  } catch (error) {
    if (error instanceof AntigravityHttpError && error.status === 401) {
      context = await ensureAccessContext({ forceRefresh: true, failedToken: context.token });
      projectId = context.projectId || projectId;
      runtimeModel = await resolveRuntimeModelForRequest(model, effort, context.token, projectId);
      const refreshed = buildRequest();
      const retry = await tryFetch(context.token, refreshed.payload);
      return {
        response: retry,
        model,
        effort,
        runtimeModel: refreshed.runtimeModel,
        toolNameMap: refreshed.toolNameMap,
        projectId,
      };
    }
    throw error;
  }
}

export async function smokeTestModel({ modelId, prompt = 'Reply with OK.' } = {}) {
  const body = {
    model: modelId,
    max_tokens: 64,
    stream: false,
    messages: [{ role: 'user', content: prompt }],
  };
  const result = await streamAntigravityMessages({
    body,
    modelId,
    abortSignal: AbortSignal.timeout(120000),
  });
  const text = await result.response.text();
  const { antigravityTextToEvents, eventsToAnthropicMessage } = await import('./anthropic.mjs');
  const events = antigravityTextToEvents(text, { modelId, toolNameMap: result.toolNameMap });
  const message = eventsToAnthropicMessage(events, { fallbackModel: modelId });
  return { message, runtimeModel: result.runtimeModel };
}

export async function streamAntigravityGemini({ body, modelId, abortSignal }) {
  let context = await ensureAccessContext();
  const model = getModel(modelId);
  if (!model) throw new AntigravityHttpError(404, `不支持的 Antigravity 模型：${modelId}`);
  const thinkingLevel = body?.generationConfig?.thinkingConfig?.thinkingLevel
    || body?.generation_config?.thinking_config?.thinking_level
    || model.defaultEffort;
  const effort = resolveReasoningEffort(model, thinkingLevel);
  let projectId = context.projectId || await resolveProjectIdForToken(context.token, null);
  let runtimeModel = await resolveRuntimeModelForRequest(model, effort, context.token, projectId);
  const built = buildAntigravityGeminiRequest({ body, modelId: model.id, projectId, runtimeModel });

  const fetchOnce = async (token) => {
    const headers = {
      ...antigravityHeaders(token),
      ...(model.id.startsWith('claude-') ? { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } : {}),
    };
    let payload = built.payload;
    let movedSystem = false;
    let lastResponse;
    let lastText = '';
    let lastNetworkError;
    endpointLoop:
    for (const endpoint of endpointCandidates()) {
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
          if (abortSignal?.aborted || isAbortOrTimeout(error)) throw error;
          lastNetworkError = error;
          lastResponse = undefined;
          lastText = '';
          continue endpointLoop;
        }
        if (response.ok) return response;
        lastText = await response.text().catch(() => '');
        lastResponse = response;
        if (response.status === 401) {
          throw new AntigravityHttpError(401, friendlyAntigravityError(401, lastText), lastText);
        }
        const transient429 = response.status === 429 && /resource has been exhausted/i.test(lastText);
        if (transient429 && !movedSystem && payload?.request?.systemInstruction) {
          payload = moveSystemInstructionToContents(payload);
          movedSystem = true;
          continue;
        }
        if (transient429 && transientRetries < 2) {
          transientRetries += 1;
          await new Promise((resolve) => setTimeout(resolve, 400 * transientRetries));
          continue;
        }
        if (response.status === 429 && /Individual quota reached/i.test(lastText)) break endpointLoop;
        if (![403, 404, 429, 500, 502, 503, 504].includes(response.status)) break endpointLoop;
        continue endpointLoop;
      }
    }
    if (!lastResponse && lastNetworkError) throw lastNetworkError;
    throw new AntigravityHttpError(
      lastResponse?.status || 0,
      friendlyAntigravityError(lastResponse?.status, lastText),
      lastText,
    );
  };

  try {
    const response = await fetchOnce(context.token);
    return { response, model, effort, runtimeModel: built.runtimeModel, toolNameMap: built.toolNameMap, projectId };
  } catch (error) {
    if (error instanceof AntigravityHttpError && error.status === 401) {
      context = await ensureAccessContext({ forceRefresh: true, failedToken: context.token });
      const response = await fetchOnce(context.token);
      return { response, model, effort, runtimeModel: built.runtimeModel, toolNameMap: built.toolNameMap, projectId };
    }
    throw error;
  }
}

export async function geminiSmokeTest({ modelId, prompt = '只回复 OK 两个字母。' } = {}) {
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: 64 },
  };
  const result = await streamAntigravityGemini({
    body,
    modelId,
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
