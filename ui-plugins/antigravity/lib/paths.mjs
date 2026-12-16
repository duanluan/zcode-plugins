// 路径与 JSON/文件写入工具。插件配置与凭据固定在 ~/.zcode，ZCode 宿主配置跟随
// ZCODE_DATA_BASE_DIR（与 zcode-vision 一致）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const HOME = os.homedir();
export const hostDataRoot = () => path.join((process.env.ZCODE_DATA_BASE_DIR || '').trim() || HOME, '.zcode');
export const pluginConfigPath = () => path.join(HOME, '.zcode', 'antigravity.json');
export const credentialPath = () => path.join(HOME, '.zcode', 'antigravity-oauth.json');
export const statePath = () => path.join(HOME, '.zcode', 'antigravity-gateway.json');
export const cachePath = () => path.join(HOME, '.zcode', 'antigravity-cache.json');
export const logPath = () => path.join(HOME, '.zcode', 'antigravity-gateway.log');
export const backupDir = () => path.join(HOME, '.zcode', 'antigravity-backups');
export const lockDir = (name = 'lifecycle') => path.join(HOME, '.zcode', `antigravity-${name}.lock`);
export const zcodeConfigPath = () => path.join(hostDataRoot(), 'v2', 'config.json');
export const zcodeProviderConfigPath = () => path.join(hostDataRoot(), 'v2', 'provider_config.json');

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
