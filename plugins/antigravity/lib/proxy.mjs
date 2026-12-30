// 访问 Google 的代理解析、连通探测与环境变量写入，供守护进程生命周期、网关动态刷新与 CLI 共用。

import net from 'node:net';
import { normalizeProxyUrl } from './config.mjs';

export const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

export const AUTO_PROXY_CANDIDATES = [
  'http://127.0.0.1:7897',
  'http://127.0.0.1:7890',
  'http://127.0.0.1:10809',
  'http://127.0.0.1:10808',
  'http://127.0.0.1:1087',
  'http://127.0.0.1:6152',
  'http://127.0.0.1:2080',
  'http://127.0.0.1:1080',
];

export function envProxyUrl(env = process.env) {
  if (!env || typeof env !== 'object') return '';
  for (const key of PROXY_ENV_KEYS) {
    const value = normalizeProxyUrl(env[key]);
    if (value) return value;
  }
  return '';
}

function parseHttpProxyEndpoint(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`不支持的代理协议：${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('代理地址缺少主机名');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`代理端口无效：${url.port || port}`);
  }
  return { host, port };
}

function canConnectPort(host, port, timeoutMs = 350, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let socket;
    try {
      socket = net.connect({ port, host });
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    const onAbort = () => finish(false);
    const finish = (ok) => {
      if (done) return;
      done = true;
      signal?.removeEventListener?.('abort', onAbort);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export async function probeProxyConnectivity(proxyUrl, timeoutMs = 1500) {
  if (!proxyUrl) return { ok: true, skipped: true };
  try {
    const { host, port } = parseHttpProxyEndpoint(proxyUrl);
    const started = Date.now();
    const ok = await canConnectPort(host, port, timeoutMs);
    return { ok, host, port, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// 并行探测候选代理，同时严格保持优先级顺序；最高优先级命中的立刻中止其余未决探测，避免 Windows 上为关闭端口白等满超时。
function probeFirstReachableCandidate(candidates, timeoutMs = 350) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length) return Promise.resolve('');
  return new Promise((resolve) => {
    const results = new Array(list.length).fill(undefined);
    const abort = new AbortController();
    let settled = false;
    const finish = (hit) => {
      if (settled) return;
      settled = true;
      abort.abort();
      resolve(hit);
    };
    const checkWinner = () => {
      if (settled) return;
      for (let i = 0; i < list.length; i++) {
        if (results[i] === undefined) return;
        if (results[i] === true) {
          finish(list[i]);
          return;
        }
      }
      finish('');
    };
    list.forEach((candidate, index) => {
      let endpoint;
      try {
        endpoint = parseHttpProxyEndpoint(candidate);
      } catch {
        results[index] = false;
        return;
      }
      canConnectPort(endpoint.host, endpoint.port, timeoutMs, abort.signal).then(
        (ok) => {
          results[index] = ok;
          checkWinner();
        },
        () => {
          results[index] = false;
          checkWinner();
        },
      );
    });
    checkWinner();
  });
}

export async function describeAntigravityProxy(config, candidates = AUTO_PROXY_CANDIDATES, options = {}) {
  const configured = normalizeProxyUrl(config?.proxy);
  if (configured) return { url: configured, source: 'config' };
  if (config?.proxyMode === 'direct') return { url: '', source: 'disabled' };
  const fromEnv = envProxyUrl(options.env ?? process.env);
  if (fromEnv) return { url: fromEnv, source: 'env' };
  const hit = await probeFirstReachableCandidate(candidates, options.timeoutMs ?? 350);
  if (hit) return { url: hit, source: 'auto' };
  return { url: '', source: 'direct' };
}

export async function resolveAntigravityProxy(config, candidates = AUTO_PROXY_CANDIDATES, options = {}) {
  const info = await describeAntigravityProxy(config, candidates, options);
  return info.url;
}

export function applyProxyToEnv(targetEnv, proxyUrl) {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (normalized) {
    for (const key of PROXY_ENV_KEYS) targetEnv[key] = normalized;
    const bypass = new Set(
      String(targetEnv.NO_PROXY || targetEnv.no_proxy || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    );
    for (const host of ['127.0.0.1', 'localhost', '::1']) bypass.add(host);
    targetEnv.NO_PROXY = [...bypass].join(',');
    targetEnv.no_proxy = targetEnv.NO_PROXY;
  } else {
    for (const key of PROXY_ENV_KEYS) delete targetEnv[key];
  }
  return normalized;
}
