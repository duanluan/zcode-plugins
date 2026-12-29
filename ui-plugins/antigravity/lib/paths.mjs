// 路径、跨进程文件锁、日志脱敏与原子写入工具。
// 插件配置与凭据固定在 ~/.zcode，ZCode 宿主配置跟随 ZCODE_DATA_BASE_DIR（与 zcode-vision 一致）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const HOME = os.homedir();
export const hostDataRoot = () => path.join((process.env.ZCODE_DATA_BASE_DIR || '').trim() || HOME, '.zcode');
export const pluginConfigPath = () => path.join(HOME, '.zcode', 'antigravity.json');
export const credentialPath = () => path.join(HOME, '.zcode', 'antigravity-oauth.json');
export const accountsPath = () => path.join(HOME, '.zcode', 'antigravity-accounts.json');
export const accountCacheDir = () => path.join(HOME, '.zcode', 'antigravity-caches');
export const cooldownPath = () => path.join(HOME, '.zcode', 'antigravity-cooldowns.json');
export const statePath = () => path.join(HOME, '.zcode', 'antigravity-gateway.json');
export const cachePath = () => path.join(HOME, '.zcode', 'antigravity-cache.json');
export const logPath = () => path.join(HOME, '.zcode', 'antigravity-gateway.log');
export const backupDir = () => path.join(HOME, '.zcode', 'antigravity-backups');
export const lockDir = (name = 'lifecycle') => path.join(HOME, '.zcode', `antigravity-${name}.lock`);
export const zcodeConfigPath = () => path.join(hostDataRoot(), 'v2', 'config.json');
export const zcodeProviderConfigPath = () => path.join(hostDataRoot(), 'v2', 'provider_config.json');

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function isWindowsReservedName(name) {
  return WINDOWS_RESERVED_RE.test(String(name || '').trim());
}

export function sanitizeFilenamePart(value, fallback = 'default') {
  let cleaned = String(value || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!cleaned) cleaned = fallback;
  if (WINDOWS_RESERVED_RE.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned.slice(0, 64);
}

export function accountCachePath(alias) {
  return path.join(accountCacheDir(), `${sanitizeFilenamePart(alias, 'account')}.json`);
}

export function readJsonFile(file, fallback = undefined) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function readJsonSafe(file, fallback = undefined) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeFileAtomic(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    try { fs.chmodSync(tmp, mode); } catch { /* Windows 无 chmod */ }
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export function jsonString(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function writeJsonAtomic(file, value, mode = 0o600) {
  writeFileAtomic(file, jsonString(value), mode);
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

// 轻量跨进程同步目录锁，保护网关与 CLI 并发读写 accounts / cooldowns 文件。
export function withFileLockSync(name, fn, { staleMs = 15000, waitMs = 3000 } = {}) {
  const dir = lockDir(name);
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
      } catch { /* 锁可能已被释放 */ }
      if (Date.now() >= deadline) {
        throw new Error(`等待 Antigravity 文件锁（${name}）超时`);
      }
      sleepSyncMs(25);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function redactSecrets(text, extraSecrets = []) {
  let out = String(text ?? '');
  for (const secret of Array.isArray(extraSecrets) ? extraSecrets : []) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('***');
    }
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(/\bya29\.[A-Za-z0-9._~+/=-]{12,}/g, 'ya29.***')
    .replace(/\b1\/\/[A-Za-z0-9._~+/=-]{12,}/g, '1//***')
    .replace(/\bGOCSPX-[A-Za-z0-9._~+/=-]{6,}/g, 'GOCSPX-***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***:***@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@')
    .replace(/("(?:apiKey|clientSecret|client_secret|access_token|refresh_token|access|refresh)"\s*:\s*")([^"]+)(")/gi, '$1***$3');
  return out;
}

export function formatLogLine(level, category, message, extraSecrets = []) {
  const ts = new Date().toISOString();
  const lvl = String(level || 'INFO').toUpperCase();
  const cat = String(category || 'gateway').trim();
  const text = redactSecrets(String(message || '').replace(/[\r\n]+/g, ' ').trim(), extraSecrets).slice(0, 600);
  return `[${ts}] [${lvl}] [${cat}] ${text}`;
}
