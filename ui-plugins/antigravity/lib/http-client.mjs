// 访问 Google API 的 HTTP 客户端。
// 目的：
// - 请求头只使用官方 Antigravity CLI 实际发送的字段，不追加 fetch 默认的 accept / sec-fetch-mode 等；
// - 请求体超过 1024 字节时按官方客户端行为 gzip 压缩并带 Content-Encoding；
// - 响应带 Content-Encoding 时边收边解压，保持 SSE 流式读取；
// - 支持 HTTPS_PROXY / HTTP_PROXY 环境变量，经 CONNECT 隧道访问上游。

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { URL } from 'node:url';

const GZIP_MIN_BYTES = 1024;
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

function hostBypassesProxy(hostname, env) {
  const raw = env.NO_PROXY || env.no_proxy || '';
  if (!raw) return false;
  const host = hostname.toLowerCase();
  for (const part of raw.split(',')) {
    const item = part.trim().toLowerCase();
    if (!item) continue;
    if (item === '*') return true;
    const clean = item.replace(/^\./, '');
    if (host === clean || host.endsWith(`.${clean}`)) return true;
  }
  return false;
}

export function proxyUrlFor(targetUrl, env = process.env) {
  const host = targetUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostBypassesProxy(host, env)) return null;
  for (const key of PROXY_ENV_KEYS) {
    const raw = String(env[key] || '').trim();
    if (!raw) continue;
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url;
    } catch { /* 非法代理地址继续找下一个 */ }
  }
  return null;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username) return {};
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password || '');
  return { 'Proxy-Authorization': `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}

function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

// 通过代理建立到目标的 TCP / TLS 连接；支持多级代理只需要第一级由环境变量提供
function openTunnel(proxyUrl, targetHost, targetPort, targetSecure, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxySecure = proxyUrl.protocol === 'https:';
    const proxyMod = proxySecure ? https : http;
    const proxyPort = Number(proxyUrl.port) || (proxySecure ? 443 : 80);
    const headers = {
      Host: `${targetHost}:${targetPort}`,
      ...proxyAuthHeader(proxyUrl),
    };
    const req = proxyMod.request({
      host: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
    });
    let settled = false;
    let tlsSocket = null;
    let timer = null;
    const cleanup = () => {
      signal?.removeEventListener?.('abort', onAbort);
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const fail = (error) => {
      try { req.destroy(); } catch { /* ignore */ }
      try { tlsSocket?.destroy(); } catch { /* ignore */ }
      finish(reject, error);
    };
    const onAbort = () => fail(abortReason(signal));
    req.once('error', (err) => finish(reject, err));
    req.once('response', (res) => {
      res.resume();
      finish(reject, new Error(`代理 CONNECT ${targetHost}:${targetPort} 返回 ${res.statusCode || 0}`));
    });
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(reject, new Error(`代理 CONNECT ${targetHost}:${targetPort} 返回 ${res.statusCode || 0}`));
        return;
      }
      if (head && head.length) socket.unshift(head);
      if (!targetSecure) {
        finish(resolve, socket);
        return;
      }
      tlsSocket = tls.connect({ socket, servername: targetHost });
      tlsSocket.once('error', (err) => {
        fail(err);
      });
      tlsSocket.once('secureConnect', () => {
        finish(resolve, tlsSocket);
      });
    });
    if (signal) {
      if (signal.aborted) { fail(abortReason(signal)); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(Object.assign(new Error('连接代理超时'), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
    }
    req.end();
  });
}

function headerEntries(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function decodeResponseStream(res) {
  const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
  let stream;
  if (encoding.includes('gzip')) stream = zlib.createGunzip();
  else if (encoding.includes('br')) stream = zlib.createBrotliDecompress();
  else if (encoding.includes('deflate')) stream = zlib.createInflate();
  else return res;

  const fail = (error) => {
    if (!stream.destroyed) stream.destroy(error);
  };
  const onError = (error) => fail(error);
  const onAborted = () => fail(Object.assign(new Error('上游连接中断'), { code: 'ECONNRESET' }));
  const onClose = () => {
    if (!res.complete) fail(Object.assign(new Error('上游连接中断'), { code: 'ECONNRESET' }));
  };
  const cleanup = () => {
    res.off('error', onError);
    res.off('aborted', onAborted);
    res.off('close', onClose);
  };
  res.on('error', onError);
  res.on('aborted', onAborted);
  res.on('close', onClose);
  stream.once('close', cleanup);
  res.pipe(stream);
  return stream;
}

function gzipAsync(buffer) {
  return new Promise((resolve, reject) => {
    zlib.gzip(buffer, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

export async function googleRequest(url, init = {}) {
  const targetUrl = new URL(String(url));
  const targetSecure = targetUrl.protocol === 'https:';
  if (!targetSecure && targetUrl.protocol !== 'http:') {
    throw new Error(`不支持的协议：${targetUrl.protocol}`);
  }
  const host = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const port = Number(targetUrl.port) || (targetSecure ? 443 : 80);
  const path = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`;
  const method = String(init.method || 'GET').toUpperCase();
  const signal = init.signal;
  const timeoutMs = Number(init.timeoutMs) > 0 ? Number(init.timeoutMs) : 120000;

  const headers = headerEntries(init.headers);
  if (!hasHeader(headers, 'accept-encoding')) headers['Accept-Encoding'] = 'gzip';

  let bodyBuffer = null;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') bodyBuffer = Buffer.from(init.body, 'utf8');
    else if (Buffer.isBuffer(init.body)) bodyBuffer = init.body;
    else if (init.body instanceof Uint8Array) bodyBuffer = Buffer.from(init.body);
    else bodyBuffer = Buffer.from(String(init.body), 'utf8');
    if (bodyBuffer.length >= GZIP_MIN_BYTES && !hasHeader(headers, 'content-encoding')) {
      bodyBuffer = await gzipAsync(bodyBuffer);
      headers['Content-Encoding'] = 'gzip';
    }
    if (!hasHeader(headers, 'content-length')) headers['Content-Length'] = String(bodyBuffer.length);
  }

  const proxyUrl = proxyUrlFor(targetUrl);
  let agent;
  let tunnel = null;
  if (proxyUrl) {
    tunnel = await openTunnel(proxyUrl, host, port, targetSecure, signal, timeoutMs);
    const mod = targetSecure ? https : http;
    agent = new mod.Agent({ keepAlive: false });
    agent.createConnection = () => tunnel;
  }

  const mod = targetSecure ? https : http;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      try { tunnel?.destroy(); } catch { /* ignore */ }
      reject(abortReason(signal));
      return;
    }
    let activeRes = null;
    let activeStream = null;
    const onAbort = () => {
      const error = abortReason(signal);
      try { req.destroy(error); } catch { /* ignore */ }
      try { activeRes?.destroy?.(error); } catch { /* ignore */ }
      try { activeStream?.destroy?.(error); } catch { /* ignore */ }
      reject(error);
    };
    const req = mod.request({
      host,
      port,
      path,
      method,
      headers,
      agent,
    }, (res) => {
      activeRes = res;
      const stream = decodeResponseStream(res);
      activeStream = stream;
      const webBody = Readable.toWeb(stream);
      let textPromise = null;
      const response = {
        ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
        status: res.statusCode || 0,
        statusText: res.statusMessage || '',
        headers: res.headers,
        url: String(targetUrl),
        body: webBody,
        text() {
          if (!textPromise) {
            textPromise = (async () => {
              const chunks = [];
              const reader = webBody.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) chunks.push(Buffer.from(value));
              }
              return Buffer.concat(chunks).toString('utf8');
            })();
          }
          return textPromise;
        },
        async json() {
          return JSON.parse(await response.text());
        },
      };
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
        try { req.setTimeout(0); } catch { /* ignore */ }
      };
      res.once('close', cleanup);
      res.once('end', cleanup);
      resolve(response);
    });
    // 官方 Go 客户端在 HTTP/1.1 下不发送 Connection 头；去掉 Node 自动补的 connection: close/keep-alive。
    req.removeHeader('connection');
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('Antigravity 请求超时'), { code: 'ETIMEDOUT' }));
    });
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.once('error', (error) => {
      signal?.removeEventListener?.('abort', onAbort);
      reject(error);
    });
    if (bodyBuffer) req.end(bodyBuffer);
    else req.end();
  });
}

export default { googleRequest, proxyUrlFor };
