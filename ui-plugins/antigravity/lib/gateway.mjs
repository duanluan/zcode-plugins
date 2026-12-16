// 本地 Anthropic 兼容网关（默认 127.0.0.1:18080）：给 ZCode 提供 /v1/messages，
// 同时暴露仅本机可用的管理接口（OAuth 登录、额度、模型目录）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  OAUTH_CALLBACK_PATH,
  OAUTH_SCOPES,
  AUTH_URL as GOOGLE_AUTH_URL,
  AuthError,
  clearAuthCache,
  credentialSummary,
  deleteCredentials,
  exchangeAuthorizationCode,
  ensureAccessContext,
  generatePKCE,
  oauthClient,
  readCredentials,
} from './auth.mjs';
import {
  AntigravityHttpError,
  anthropicErrorTypeForStatus,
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
import { CLIENT_MODELS, getModel } from './catalog.mjs';
import {
  mergeGeminiChunks,
  parseAntigravitySseLine,
  unwrapAntigravityGeminiChunk,
} from './gemini-native.mjs';
import {
  CALLBACK_SCAN_END,
  DEFAULT_CALLBACK_PORT,
  ensurePluginConfig,
  loadPluginConfig,
  savePluginConfig,
  updatePluginConfig,
} from './config.mjs';
import {
  cachePath,
  credentialPath,
  statePath,
  writeJsonAtomic,
  readJsonSafe,
  isRecord,
  safeJsonParse,
} from './paths.mjs';

const VERSION = '1.0.0';
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const LOGIN_TIMEOUT_MS = 30 * 60 * 1000;

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, type, message) {
  sendJson(res, status, { type: 'error', error: { type, message } });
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

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    try { server.close(() => resolve()); } catch { resolve(); }
    setTimeout(resolve, 500);
  });
}

function buildModelList(config, catalogModels) {
  const catById = new Map((catalogModels || []).map((m) => [m.id, m]));
  const enabled = new Set(config.enabledModels || []);
  return CLIENT_MODELS.map((model) => {
    const found = catById.get(model.id);
    return {
      id: model.id,
      name: model.name,
      enabled: enabled.has(model.id),
      available: found ? found.available : null,
      runtimeId: found?.runtimeId || undefined,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities,
      reasoningEfforts: model.reasoningEfforts,
      ...(found?.remainingFraction !== undefined ? { remainingFraction: found.remainingFraction } : {}),
      ...(found?.resetTime ? { resetTime: found.resetTime } : {}),
    };
  });
}

export function healthProof(apiKey, challenge) {
  return createHmac('sha256', String(apiKey || '')).update(String(challenge || '')).digest('hex');
}

export function createGateway({ config: initialConfig }) {
  let config = initialConfig;
  let loginFlow = null;
  let loginStartPromise = null;
  let cachedCatalog = null;

  function loginStatusPublic() {
    if (!loginFlow) return { status: 'idle' };
    return {
      status: loginFlow.status,
      authUrl: loginFlow.status === 'pending' ? loginFlow.authUrl : undefined,
      redirectUri: loginFlow.status === 'pending' ? loginFlow.redirectUri : undefined,
      email: loginFlow.email,
      projectId: loginFlow.projectId,
      error: loginFlow.error,
    };
  }

  function closeCurrentLogin({ reset = true } = {}) {
    const flow = loginFlow;
    if (!flow) return;
    if (flow.timer) clearTimeout(flow.timer);
    if (flow.server) {
      try { flow.server.close(); } catch { /* ignore */ }
    }
    if (reset) loginFlow = null;
  }

  async function startLoginFlow() {
    if (loginFlow?.status === 'pending') {
      return {
        status: 'pending',
        authUrl: loginFlow.authUrl,
        redirectUri: loginFlow.redirectUri,
      };
    }
    if (loginStartPromise) return loginStartPromise;
    loginStartPromise = (async () => {
      if (loginFlow) closeCurrentLogin({ reset: true });
      return doStartLoginFlow();
    })().finally(() => { loginStartPromise = null; });
    return loginStartPromise;
  }

  async function doStartLoginFlow() {
    const { verifier, challenge } = generatePKCE();
    const state = randomBytes(24).toString('base64url');
    const flow = {
      status: 'pending',
      exchanging: false,
      state,
      verifier,
      redirectUri: '',
      authUrl: '',
      email: undefined,
      projectId: undefined,
      error: undefined,
      startedAt: Date.now(),
      timer: null,
      server: null,
    };

    const handler = async (req, res) => {
      let url;
      try { url = new URL(req.url || '/', 'http://localhost'); } catch { sendJson(res, 400, { error: 'bad request' }); return; }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      if (url.pathname !== OAUTH_CALLBACK_PATH) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(htmlPage('未找到', '这不是 Antigravity OAuth 回调地址。'));
        return;
      }
      const providerError = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      if (providerError) {
        if (!returnedState || returnedState !== flow.state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(htmlPage('登录失败', 'OAuth 回调 state 不匹配'));
          return;
        }
        const message = `OAuth 错误：${providerError.slice(0, 200)}`;
        flow.status = 'failed';
        flow.error = message;
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(htmlPage('登录失败', message));
        closeCurrentLogin({ reset: false });
        return;
      }
      if (!code || !returnedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(htmlPage('登录失败', 'OAuth 回调缺少 code 或 state'));
        return;
      }
      if (returnedState !== flow.state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(htmlPage('登录失败', 'OAuth state 不匹配'));
        return;
      }
      if (flow.exchanging || flow.status !== 'pending') {
        res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(htmlPage('登录已处理', '这个登录回调已经处理过了，请回到 ZCode 查看状态。'));
        return;
      }
      flow.exchanging = true;
      try {
        const credentials = await exchangeAuthorizationCode({ code, verifier: flow.verifier, redirectUri: flow.redirectUri });
        if (loginFlow !== flow || flow.status !== 'pending') {
          throw new Error('登录已取消');
        }
        writeJsonAtomic(credentialPath(), credentials, 0o600);
        clearAuthCache();
        flow.status = 'completed';
        flow.email = credentials.email;
        flow.projectId = credentials.projectId;
        flow.error = undefined;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(htmlPage('登录完成', 'Google 账号授权已完成，可以关闭此页面并回到 ZCode。'));
      } catch (error) {
        if (flow.status === 'pending') {
          flow.status = 'failed';
          flow.error = error instanceof Error ? error.message : String(error);
        }
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(htmlPage('登录失败', error instanceof Error ? error.message : String(error)));
      } finally {
        flow.exchanging = false;
        if (flow.timer) clearTimeout(flow.timer);
        if (flow.server) {
          try { flow.server.close(); } catch { /* ignore */ }
        }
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
    const client = oauthClient();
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
      closeCurrentLogin({ reset: false });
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
    if (!getModel(modelId)) {
      sendGoogleError(res, 404, `未知模型：${modelId}`);
      return;
    }
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    req.on('aborted', onClose);
    res.on('close', onClose);
    let upstream;
    try {
      upstream = await streamAntigravityGemini({ body, modelId, abortSignal: abort.signal });
    } catch (error) {
      const status = error instanceof AuthError ? 401
        : error instanceof AntigravityHttpError ? (error.status >= 400 && error.status <= 599 ? error.status : 502)
          : 500;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[gateway] gemini error (${status}): ${message}`);
      sendGoogleError(res, status, message);
      req.off('aborted', onClose);
      res.off('close', onClose);
      return;
    }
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
        sendJson(res, 200, message);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const reader = upstream.response.body?.getReader();
      if (!reader) {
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
            if (chunk && !res.writableEnded) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          const parsed = parseAntigravitySseLine(buffer.trimEnd());
          if (parsed && !parsed._done) {
            const chunk = unwrapAntigravityGeminiChunk(parsed, upstream.toolNameMap);
            if (chunk && !res.writableEnded) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[gateway] gemini stream error: ${message}`);
        if (!res.writableEnded) {
          const status = Number(error?.status);
          const code = status >= 400 && status <= 599 ? status : 500;
          res.write(`data: ${JSON.stringify({ error: { code, message, status: googleStatusName(code) } })}\n\n`);
        }
      }
      if (!res.writableEnded) res.end();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[gateway] gemini response error: ${message}`);
      const status = Number(error?.status);
      const finalStatus = status >= 400 && status <= 599 ? status : 502;
      if (!res.headersSent) sendGoogleError(res, finalStatus, message);
      else if (!res.writableEnded) res.end();
    } finally {
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  }

  async function handleAdmin(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/admin/status' && req.method === 'GET') {
      const credentials = readCredentials();
      sendJson(res, 200, {
        ok: true,
        credentials: credentialSummary(credentials),
        login: loginStatusPublic(),
        config: {
          providerId: config.providerId,
          providerName: config.providerName,
          port: config.port,
          enabledModels: config.enabledModels,
        },
        gateway: { pid: process.pid, port: config.port, version: VERSION },
      });
      return;
    }
    if (pathname === '/admin/login/start' && req.method === 'POST') {
      const info = await startLoginFlow();
      sendJson(res, 200, { ok: true, ...info });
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
      deleteCredentials();
      clearAuthCache();
      cachedCatalog = null;
      if (loginFlow) {
        closeCurrentLogin({ reset: true });
      }
      sendJson(res, 200, { ok: true, ...loginStatusPublic() });
      return;
    }
    if (pathname === '/admin/quota' && req.method === 'GET') {
      try {
        const quota = await fetchAccountQuota();
        cachedCatalog = quota.catalogModels || cachedCatalog;
        sendJson(res, 200, { ok: true, quota });
      } catch (error) {
        const status = error instanceof AuthError ? 401 : error instanceof AntigravityHttpError && error.status >= 400 ? error.status : 502;
        sendJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (pathname === '/admin/models' && (req.method === 'GET' || req.method === 'POST')) {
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
        const ids = [];
        for (const raw of body.enabledModels) {
          const id = String(raw || '').trim();
          if (!id) continue;
          if (!getModel(id)) {
            sendJson(res, 400, { ok: false, error: `未知模型：${id}` });
            return;
          }
          if (!ids.includes(id)) ids.push(id);
        }
        const saved = updatePluginConfig({ enabledModels: ids });
        config = { ...config, enabledModels: saved.enabledModels };
      }
      let catalogModels = cachedCatalog;
      let catalogError;
      if (readCredentials()) {
        try {
          const context = await ensureAccessContext();
          const catalog = await fetchCatalog(context.token, context.projectId, { force: false });
          catalogModels = catalog.models;
          cachedCatalog = catalog.models;
          writeJsonAtomic(cachePath(), { catalogModels, fetchedAt: Date.now() }, 0o600);
        } catch (error) {
          catalogError = error instanceof Error ? error.message : String(error);
          if (!catalogModels) {
            const disk = readJsonSafe(cachePath(), null);
            if (Array.isArray(disk?.catalogModels)) catalogModels = disk.catalogModels;
          }
        }
      }
      sendJson(res, 200, {
        ok: true,
        models: buildModelList(config, catalogModels),
        enabledModels: config.enabledModels,
        ...(catalogError ? { catalogError } : {}),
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
    if (!getModel(modelId)) {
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
      upstream = await streamAntigravityMessages({ body, modelId, abortSignal: abort.signal });
    } catch (error) {
      const status = error instanceof AuthError ? 401
        : error instanceof AntigravityHttpError ? (error.status >= 400 && error.status <= 599 ? error.status : 502)
          : 500;
      const type = anthropicErrorTypeForStatus(status);
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[gateway] messages error (${status}): ${message}`);
      sendError(res, status, type, message);
      req.off('aborted', onClose);
      res.off('close', onClose);
      return;
    }

    try {
      if (!stream) {
        const text = await upstream.response.text();
        const events = antigravityTextToEvents(text, { modelId, toolNameMap: upstream.toolNameMap });
        const message = eventsToAnthropicMessage(events, { fallbackModel: modelId });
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
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const emitter = createAnthropicEmitter({
        modelId,
        toolNameMap: upstream.toolNameMap,
        onEvent: writeEvent,
      });
      const reader = upstream.response.body?.getReader();
      if (!reader) {
        emitter.finish();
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
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[gateway] stream error: ${message}`);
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
      if (!res.writableEnded) res.end();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[gateway] response error: ${message}`);
      const status = Number(error?.status);
      const finalStatus = status >= 400 && status <= 599 ? status : 502;
      if (!res.headersSent) sendError(res, finalStatus, anthropicErrorTypeForStatus(finalStatus), message);
      else if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({
          type: 'error',
          error: { type: anthropicErrorTypeForStatus(finalStatus), message },
        })}\n\n`);
        res.end();
      }
    } finally {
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
    if (req.method === 'GET' && url.pathname === '/health') {
      const challenge = url.searchParams.get('challenge') || '';
      const body = { ok: true, service: 'zcode-antigravity-gateway', version: VERSION, pid: process.pid, port: config.port };
      if (challenge) body.proof = healthProof(config.apiKey, challenge);
      sendJson(res, 200, body);
      return;
    }
    if (!apiKeyMatches(req, config.apiKey, url)) {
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
        const enabled = new Set(config.enabledModels || []);
        const models = CLIENT_MODELS.filter((m) => enabled.has(m.id)).map((m) => ({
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
        const enabled = new Set(config.enabledModels || []);
        const data = CLIENT_MODELS.filter((m) => enabled.has(m.id)).map((m) => ({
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
      console.error(`[gateway] unhandled error: ${error?.stack || error}`);
      if (!res.headersSent) sendError(res, 500, 'api_error', error instanceof Error ? error.message : String(error));
      else if (!res.writableEnded) res.end();
    }
  }

  return {
    handler,
    getConfig: () => config,
    getLoginFlow: () => loginFlow,
    close: () => closeCurrentLogin({ reset: true }),
  };
}

export async function runGateway({ port, callbackPort } = {}) {
  const config = loadPluginConfig() || ensurePluginConfig();
  if (!config.apiKey) throw new Error('插件配置缺少 apiKey');
  const listenPort = Number(port) || config.port;
  const gateway = createGateway({ config: { ...config, port: listenPort } });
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
  console.log(`[gateway] listening on http://127.0.0.1:${listenPort} (pid ${process.pid})`);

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
