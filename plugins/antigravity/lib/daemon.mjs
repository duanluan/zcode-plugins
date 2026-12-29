// 本地网关守护进程生命周期：ensure/start/stop/status，供 SessionStart 钩子与 CLI 共用。

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, healthProof } from './gateway.mjs';
import {
  loadPluginConfig,
  ensurePluginConfig,
  normalizeProxyUrl,
  updatePluginConfig,
} from './config.mjs';
import {
  logPath,
  lockDir,
  readJsonSafe,
  statePath,
  writeJsonAtomic,
} from './paths.mjs';
import { hasAnyAccount } from './accounts.mjs';
import { updateManagedBaseURLIfNeeded } from './provider-sync.mjs';

const CLI_PATH = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const GATEWAY_SERVICE = 'zcode-antigravity-gateway';

export function localRequest(port, requestPath, { method = 'GET', body, apiKey, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (apiKey) headers['x-api-key'] = apiKey;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers,
      agent: false,
    }, (res) => {
      const chunks = [];
      let ended = false;
      const cleanup = () => {
        res.off('data', onData);
        res.off('end', onEnd);
        res.off('error', onError);
        res.off('aborted', onAborted);
        res.off('close', onClose);
      };
      const onData = (chunk) => chunks.push(chunk);
      const onEnd = () => {
        if (ended) return;
        ended = true;
        cleanup();
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        finish(null, { status: res.statusCode || 0, body: parsed, text });
      };
      const onError = (error) => {
        cleanup();
        finish(error);
      };
      const onAborted = () => {
        cleanup();
        finish(Object.assign(new Error(`请求 127.0.0.1:${port}${requestPath} 响应中断`), { code: 'ECONNRESET' }));
      };
      const onClose = () => {
        if (ended) return;
        cleanup();
        finish(Object.assign(new Error(`请求 127.0.0.1:${port}${requestPath} 响应连接提前关闭`), { code: 'ECONNRESET' }));
      };
      res.on('data', onData);
      res.on('end', onEnd);
      res.on('error', onError);
      res.on('aborted', onAborted);
      res.on('close', onClose);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求 127.0.0.1:${port}${requestPath} 超时`));
    });
    req.on('error', (error) => finish(error));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export async function checkHealth(port, options = 800) {
  const opts = typeof options === 'number' ? { timeoutMs: options } : (options || {});
  const timeoutMs = opts.timeoutMs || 800;
  try {
    const challenge = opts.apiKey ? randomBytes(16).toString('hex') : '';
    const requestPath = challenge ? `/health?challenge=${challenge}` : '/health';
    const res = await localRequest(port, requestPath, { timeoutMs });
    if (res.status !== 200 || !res.body || !res.body.ok || res.body.service !== GATEWAY_SERVICE) return null;
    if (opts.apiKey) {
      const expected = healthProof(opts.apiKey, challenge);
      if (typeof res.body.proof !== 'string' || res.body.proof.length !== expected.length
        || !timingSafeStringEqual(res.body.proof, expected)) return null;
    }
    return res.body;
  } catch {
    return null;
  }
}

function timingSafeStringEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function isPortOccupied(port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    let done = false;
    const finish = (occupied) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(occupied);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function envProxyUrl() {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = normalizeProxyUrl(process.env[key]);
    if (value) return value;
  }
  return '';
}

function canConnectPort(host, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export async function probeProxyConnectivity(proxyUrl, timeoutMs = 1500) {
  if (!proxyUrl) return { ok: true, skipped: true };
  try {
    const parsed = new URL(proxyUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    const started = Date.now();
    const ok = await canConnectPort(host, port, timeoutMs);
    return { ok, host, port, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function describeAntigravityProxy(config) {
  const configured = normalizeProxyUrl(config?.proxy);
  if (configured) return { url: configured, source: 'config' };
  if (config?.proxyMode === 'direct') return { url: '', source: 'disabled' };
  const fromEnv = envProxyUrl();
  if (fromEnv) return { url: fromEnv, source: 'env' };
  for (const candidate of ['http://127.0.0.1:7897', 'http://127.0.0.1:7890', 'http://127.0.0.1:10809']) {
    const url = new URL(candidate);
    if (await canConnectPort(url.hostname, Number(url.port || 80))) {
      return { url: candidate, source: 'auto' };
    }
  }
  return { url: '', source: 'direct' };
}

export async function resolveAntigravityProxy(config) {
  const info = await describeAntigravityProxy(config);
  return info.url;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withLock(fn, { staleMs = 20000, waitMs = 5000 } = {}) {
  const dir = lockDir('lifecycle');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const deadline = Date.now() + waitMs;
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(dir);
      acquired = true;
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(dir);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(dir, { recursive: true, force: true });
          continue;
        }
      } catch { /* 可能刚被释放 */ }
      if (Date.now() >= deadline) throw new Error('等待 Antigravity 网关启动锁超时');
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function tailLog(maxBytes = 1200) {
  try {
    const text = fs.readFileSync(logPath(), 'utf8');
    return text.slice(-maxBytes).trim();
  } catch {
    return '';
  }
}

function appendLogFileReady() {
  const file = logPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      const stat = fs.statSync(file);
      if (stat.size > 5 * 1024 * 1024) fs.truncateSync(file, 0);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } else {
      fs.writeFileSync(file, '', { mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    }
  } catch { /* 日志文件失败不阻塞启动 */ }
}

async function terminateStaleDaemon(port, health, apiKey) {
  const pid = Number(health?.pid);
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await sleep(100);
      if (!(await checkHealth(port, { apiKey }))) break;
    }
    if (await checkHealth(port, { apiKey })) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      await sleep(150);
    }
  }
  try { fs.unlinkSync(statePath()); } catch { /* ignore */ }
}

async function chooseAndStart(config) {
  const existingState = readJsonSafe(statePath(), null);
  if (existingState && Number.isInteger(existingState.port)) {
    const health = await checkHealth(existingState.port, { apiKey: config.apiKey });
    if (health) {
      if (!health.version || health.version === VERSION) {
        return { port: existingState.port, pid: health.pid || existingState.pid, reused: true };
      }
      // 升级后旧版守护进程仍在运行时，先停旧进程再原地拉起新版，避免 v1.1.0 命令打到 v1.0.0 网关
      await terminateStaleDaemon(existingState.port, health, config.apiKey);
    }
  }
  const configuredPort = config.port;
  const configuredHealth = await checkHealth(configuredPort, { apiKey: config.apiKey });
  if (configuredHealth) {
    if (!configuredHealth.version || configuredHealth.version === VERSION) {
      writeJsonAtomic(statePath(), {
        pid: configuredHealth.pid || process.pid,
        port: configuredPort,
        startedAt: new Date().toISOString(),
        version: configuredHealth.version,
      }, 0o600);
      return { port: configuredPort, pid: configuredHealth.pid, reused: true };
    }
    await terminateStaleDaemon(configuredPort, configuredHealth, config.apiKey);
  }

  let port = configuredPort;
  if (await isPortOccupied(port)) {
    let found = 0;
    for (let candidate = configuredPort + 1; candidate <= Math.min(65535, configuredPort + 100); candidate++) {
      if (!(await isPortOccupied(candidate))) { found = candidate; break; }
    }
    if (!found) throw new Error(`本地网关端口 ${configuredPort} 被占用，且在后续 100 个端口中找不到可用端口`);
    port = found;
  }

  appendLogFileReady();
  const logFd = fs.openSync(logPath(), 'a');
  const proxyUrl = await resolveAntigravityProxy(config);
  const proxyEnvKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  const gatewayEnv = { ...process.env, ANTIGRAVITY_GATEWAY_CHILD: '1' };
  if (proxyUrl) {
    for (const key of proxyEnvKeys) gatewayEnv[key] = proxyUrl;
    const bypass = new Set(
      String(gatewayEnv.NO_PROXY || gatewayEnv.no_proxy || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    );
    for (const host of ['127.0.0.1', 'localhost', '::1']) bypass.add(host);
    gatewayEnv.NO_PROXY = [...bypass].join(',');
    gatewayEnv.no_proxy = gatewayEnv.NO_PROXY;
  } else {
    for (const key of proxyEnvKeys) delete gatewayEnv[key];
  }
  let child;
  let spawnError = null;
  try {
    child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', String(port), '--daemon-child'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: gatewayEnv,
      windowsHide: true,
    });
    child.once('error', (error) => { spawnError = error; });
    child.unref();
  } finally {
    try { fs.closeSync(logFd); } catch { /* ignore */ }
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(150);
    if (spawnError) break;
    const health = await checkHealth(port, { apiKey: config.apiKey });
    if (health) {
      if (port !== config.port) {
        try {
          updateManagedBaseURLIfNeeded({ config, port });
        } catch (error) {
          console.error(`[antigravity] 更新 ZCode 供应商端口失败（继续启动网关）：${error?.message || error}`);
        }
        config = updatePluginConfig({ port });
      }
      return { port, pid: health.pid || child.pid, reused: false };
    }
  }
  try { child?.kill(); } catch { /* ignore */ }
  const log = tailLog();
  const spawnMessage = spawnError ? `：${spawnError.message}` : '';
  throw new Error(`Antigravity 网关启动失败（端口 ${port}）${spawnMessage}${log ? `\n最近日志：\n${log}` : ''}`);
}

export async function ensureGateway({ createConfig = false } = {}) {
  let config = loadPluginConfig();
  if (!config) {
    if (!createConfig) return { configured: false, running: false };
    config = ensurePluginConfig();
  }
  if (!config.apiKey) {
    if (!createConfig) return { configured: false, running: false };
    config = ensurePluginConfig();
  }
  if (!createConfig && !hasAnyAccount()) {
    // 还没登录过：不起网关（避免安装后无意义常驻）
    return { configured: true, running: false, reason: 'not-logged-in' };
  }
  return withLock(async () => {
    const freshConfig = loadPluginConfig() || config;
    const started = await chooseAndStart(freshConfig);
    return {
      configured: true,
      running: true,
      port: started.port,
      pid: started.pid,
      reused: started.reused,
      baseURL: `http://127.0.0.1:${started.port}`,
    };
  });
}

export async function stopGateway() {
  const config = loadPluginConfig();
  const state = readJsonSafe(statePath(), null);
  let port = state?.port || config?.port;
  let health = port ? await checkHealth(port, { apiKey: config?.apiKey }) : null;
  if (!health && config?.port && config.port !== port) {
    const configuredHealth = await checkHealth(config.port, { apiKey: config.apiKey });
    if (configuredHealth) {
      port = config.port;
      health = configuredHealth;
    }
  }
  let stopped = false;
  if (health) {
    const pid = Number(health.pid || state?.pid);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 'SIGTERM'); stopped = true; } catch { /* ignore */ }
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await sleep(100);
        if (!(await checkHealth(port, { apiKey: config?.apiKey }))) break;
      }
      if (await checkHealth(port, { apiKey: config?.apiKey })) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
  }
  try { fs.unlinkSync(statePath()); } catch { /* ignore */ }
  return { stopped, port, pid: health?.pid || state?.pid };
}

export async function gatewayStatus() {
  let config = null;
  let configError = '';
  try {
    config = loadPluginConfig();
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error);
  }
  const state = readJsonSafe(statePath(), null);
  const firstPort = state?.port || config?.port;
  let port = firstPort;
  let health = port ? await checkHealth(port, { apiKey: config?.apiKey }) : null;
  if (!health && config?.port && config.port !== port) {
    const configuredHealth = await checkHealth(config.port, { apiKey: config.apiKey });
    if (configuredHealth) {
      port = config.port;
      health = configuredHealth;
    }
  }
  return {
    configured: Boolean(config && config.apiKey),
    running: Boolean(health),
    port: port || null,
    pid: health?.pid || state?.pid || null,
    state,
    health,
    ...(configError ? { configError } : {}),
  };
}

export async function adminRequest(requestPath, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const config = loadPluginConfig();
  if (!config) throw new Error('Antigravity 插件尚未初始化，请先运行 /agy-setup 或 /agy-login');
  const gw = await ensureGateway({ createConfig: true });
  const port = gw.port || config.port;
  const freshConfig = loadPluginConfig() || config;
  const res = await localRequest(port, requestPath, {
    method,
    body,
    apiKey: freshConfig.apiKey,
    timeoutMs,
  });
  if (res.status >= 400 || (res.body && res.body.ok === false)) {
    let message;
    if (res.body && typeof res.body === 'object') {
      const err = res.body.error;
      if (err && typeof err === 'object') message = err.message || res.text;
      else message = err || res.body.message || res.text;
    } else {
      message = res.body || res.text;
    }
    const error = new Error(String(message || `HTTP ${res.status}`));
    error.status = res.status;
    error.body = res.body;
    throw error;
  }
  return res.body;
}

export function openBrowser(url) {
  return new Promise((resolve) => {
    try {
      let child;
      if (process.platform === 'darwin') {
        child = spawn('open', [url], { stdio: 'ignore', detached: true });
      } else if (process.platform === 'win32') {
        child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', detached: true, windowsHide: true });
      } else {
        child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
      }
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

export async function waitForLogin({ timeoutMs = 90000, onPending } = {}) {
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  while (Date.now() < deadline) {
    const status = await adminRequest('/admin/login/status', { timeoutMs: 4000 }).catch(() => null);
    if (status) {
      if (status.status === 'completed') return status;
      if (status.status === 'failed') throw new Error(status.error || 'Antigravity 登录失败');
      if (status.status === 'cancelled' || status.status === 'idle') throw new Error('登录已取消');
      if (!announced) { announced = true; onPending?.(status); }
    }
    await sleep(600);
  }
  return await adminRequest('/admin/login/status', { timeoutMs: 4000 }).catch(() => ({ status: 'pending' }));
}
