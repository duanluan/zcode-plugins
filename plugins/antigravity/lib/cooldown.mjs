// 落盘分层冷却熔断（~/.zcode/antigravity-cooldowns.json）：
// - 429 额度耗尽 / 限流：按“账号 × 模型”冷却，优先尊重上游 resetTime / Retry-After，解析不到时指数退避（60s 起，上限 15m）
// - 账号级 403 停用 / OAuth invalid_grant：按“整个账号”熔断，停止无效重试
// - 模型级 403 权限不足：仅冷却该模型，不影响同账号下其他模型
// - 读路径纯只读不写盘；写路径加跨进程文件锁并保留短期退避记忆（30 分钟）以支持真正的指数退避

import { cooldownPath, isRecord, readJsonSafe, withFileLockSync, writeJsonAtomic } from './paths.mjs';

const MIN_BACKOFF_MS = 60 * 1000;
const MAX_BACKOFF_MS = 15 * 60 * 1000;
const TRANSIENT_MIN_BACKOFF_MS = 10 * 1000;
const TRANSIENT_MAX_BACKOFF_MS = 60 * 1000;
const BACKOFF_MEMORY_MS = 30 * 60 * 1000;
const MAX_RESET_CLAMP_MS = 7 * 24 * 60 * 60 * 1000;
const ACCOUNT_LOCK_MS = 30 * 60 * 1000;
const MODEL_FORBIDDEN_MS = 10 * 60 * 1000;

function emptyCooldowns() {
  return { schemaVersion: 1, accounts: {} };
}

// 垃圾回收仅删除超过退避记忆窗口（until + BACKOFF_MEMORY_MS <= now）的陈旧条目，
// 让刚过期的冷却还能记住 hits 以完成 60s -> 120s -> 240s -> 15m 指数退避。
function gcStore(store, now = Date.now()) {
  if (!isRecord(store.accounts)) {
    store.accounts = {};
    return;
  }
  for (const [alias, bucket] of Object.entries(store.accounts)) {
    if (!isRecord(bucket)) {
      delete store.accounts[alias];
      continue;
    }
    if (bucket.account && (!Number.isFinite(bucket.account.until) || bucket.account.until + BACKOFF_MEMORY_MS <= now)) {
      delete bucket.account;
    }
    if (isRecord(bucket.models)) {
      for (const [modelId, entry] of Object.entries(bucket.models)) {
        if (!isRecord(entry) || !Number.isFinite(entry.until) || entry.until + BACKOFF_MEMORY_MS <= now) {
          delete bucket.models[modelId];
        }
      }
      if (Object.keys(bucket.models).length === 0) {
        delete bucket.models;
      }
    }
    if (!bucket.account && !bucket.models) {
      delete store.accounts[alias];
    }
  }
}

export function readCooldownStore() {
  const raw = readJsonSafe(cooldownPath(), null);
  return isRecord(raw) && isRecord(raw.accounts)
    ? { schemaVersion: 1, accounts: structuredClone(raw.accounts) }
    : emptyCooldowns();
}

function saveCooldownStoreUnlocked(store) {
  gcStore(store);
  writeJsonAtomic(cooldownPath(), store, 0o600);
  return store;
}

// 从起点连续解析显式时长串，支持 "2h 15m"、"2h15m30s"、"2 hours, 15 minutes"、"6 days, 22 hours"；
// 遇非时长正文立即停止，绝不扫描尾随追踪 ID / 错误码（如 traceId: agent-8f3c421d、E500s）或 "1M tokens"。
export function parseDurationTextMs(durationStr) {
  if (!durationStr) return undefined;
  let s = String(durationStr).trim().replace(/^(?:about|approximately|around|~)\s+/i, '');
  if (!s) return undefined;
  let totalMs = 0;
  let matched = false;
  const headRe = /^(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=$|[\s,.;)!]|(?=\d))/i;
  while (s.length > 0) {
    const match = headRe.exec(s);
    if (!match) break;
    const unitRaw = match[2];
    // 排除大写单字母 M（如 "1M tokens" 代表一百万）
    if (unitRaw === 'M') break;
    const n = Number(match[1]);
    if (!Number.isFinite(n) || n < 0) break;
    const u = unitRaw.toLowerCase();
    if (u === 'd' || u.startsWith('day')) totalMs += n * 24 * 60 * 60 * 1000;
    else if (u === 'h' || u.startsWith('hr') || u.startsWith('hour')) totalMs += n * 60 * 60 * 1000;
    else if (u === 'm' || u.startsWith('min')) totalMs += n * 60 * 1000;
    else if (u === 's' || u.startsWith('sec')) totalMs += n * 1000;
    matched = true;
    s = s.slice(match[0].length);
    const sep = /^(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s+)/i.exec(s);
    if (sep) s = s.slice(sep[0].length);
    else if (!/^\d/.test(s)) break;
  }
  if (matched && totalMs > 0) return Math.min(Math.round(totalMs), MAX_RESET_CLAMP_MS);
  return undefined;
}

export function parseRetryAfterMs(headers, bodyText = '') {
  const retryAfter = headers?.['retry-after'] ?? headers?.['Retry-After'];
  if (retryAfter !== undefined && retryAfter !== null) {
    const raw = String(retryAfter).trim();
    const asSeconds = Number(raw);
    if (Number.isFinite(asSeconds) && asSeconds > 0) {
      return Math.min(Math.round(asSeconds * 1000), MAX_RESET_CLAMP_MS);
    }
    const asDate = Date.parse(raw);
    if (Number.isFinite(asDate) && asDate > Date.now()) {
      return Math.min(asDate - Date.now(), MAX_RESET_CLAMP_MS);
    }
  }
  const text = String(bodyText || '');
  // 1. JSON 字段 retryDelay / quotaResetDelay（如 "120s" 或 "2h15m30s"）
  for (const fieldRe of [/"retryDelay"\s*:\s*"([^"]+)"/i, /"quotaResetDelay"\s*:\s*"([^"]+)"/i]) {
    const m = text.match(fieldRe);
    if (m?.[1]) {
      const parsed = parseDurationTextMs(m[1]);
      if (parsed) return parsed;
    }
  }
  // 2. JSON 字段 resetTime / quotaResetTimeStamp（ISO 时间戳）
  for (const tsRe of [/"resetTime"\s*:\s*"([^"]+)"/i, /"quotaResetTimeStamp"\s*:\s*"([^"]+)"/i]) {
    const m = text.match(tsRe);
    if (m?.[1]) {
      const ts = Date.parse(m[1]);
      if (Number.isFinite(ts) && ts > Date.now()) {
        return Math.min(ts - Date.now(), MAX_RESET_CLAMP_MS);
      }
    }
  }
  // 3. 仅在明确出现 "Resets in/after ..." / "try again in/after ..." / "retry in/after ..." 短语时解析时长（保留小数点以支持 "1.5 hours"）
  const phraseMatch = text.match(/(?:Resets?|refresh(?:es)?|try\s+again|retry)\s+(?:in|after)\s+([^\n;"]+)/i);
  if (phraseMatch?.[1]) {
    const parsed = parseDurationTextMs(phraseMatch[1]);
    if (parsed) return parsed;
  }
  return undefined;
}

// 识别明确的额度耗尽（排除 Google 通用 gRPC 临时 429 文案 "Resource has been exhausted (e.g. check quota)."）
export function isExplicitQuotaExhausted(text = '') {
  const s = String(text || '');
  if (/Individual quota reached|quota exceeded|exceeded your (?:current )?quota|out of quota|\bQUOTA_EXHAUSTED\b|quotaResetDelay|quotaResetTimeStamp/i.test(s)) {
    return true;
  }
  return /\bquota\b/i.test(s) && !/check quota/i.test(s);
}

export function classifyErrorForCooldown(status, bodyText = '', headers = {}) {
  const text = String(bodyText || '');
  if (status === 429) {
    const isQuota = isExplicitQuotaExhausted(text);
    const retryAfterMs = parseRetryAfterMs(headers, text);
    const transient = !isQuota
      && !retryAfterMs
      && /resource has been exhausted|\b(?:RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|MODEL_CAPACITY_EXHAUSTED)\b/i.test(text);
    return {
      shouldCooldown: true,
      scope: 'model',
      status: 429,
      category: isQuota ? 'quota_exhausted' : 'rate_limit',
      transient,
      retryAfterMs,
    };
  }
  if (status === 403) {
    // 地区不支持由代理节点/账号地区触发，用户切换节点即可恢复，不写入本地冷却
    if (/User location is not supported|LOCATION_NOT_ELIGIBLE/i.test(text)) {
      return { shouldCooldown: false };
    }
    // 先识别明确针对单个模型/套餐档位的拒绝，避免误锁整个账号
    const modelScoped = /(?:not eligible|ineligible)\s+for\s+(?:this\s+)?model|model\b.{0,40}\b(?:not eligible|ineligible|disabled|not available|forbidden|not allowed|tier|plan)/i.test(text);
    if (modelScoped) {
      return {
        shouldCooldown: true,
        scope: 'model',
        status: 403,
        category: 'model_forbidden',
        retryAfterMs: MODEL_FORBIDDEN_MS,
      };
    }
    const accountRestricted = /(?:account|user)\b(?!.{0,40}\bmodel\b).{0,40}\b(?:suspended|disabled|banned|restricted|terminated|revoked)|not eligible for antigravity|terms of service\s+violation|account.{0,30}violation|access.{0,20}revoked/i.test(text);
    if (accountRestricted) {
      return {
        shouldCooldown: true,
        scope: 'account',
        status: 403,
        category: 'account_restricted',
        retryAfterMs: ACCOUNT_LOCK_MS,
      };
    }
    return {
      shouldCooldown: true,
      scope: 'model',
      status: 403,
      category: 'model_forbidden',
      retryAfterMs: MODEL_FORBIDDEN_MS,
    };
  }
  return { shouldCooldown: false };
}

export function formatRemainingDuration(ms) {
  const sec = Math.max(1, Math.ceil(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  if (hours < 24) return remMin ? `${hours}h ${remMin}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

function findBucketKey(accounts, alias) {
  const key = String(alias || '').trim();
  if (!key || !isRecord(accounts)) return undefined;
  if (Object.hasOwn(accounts, key)) return key;
  const lower = key.toLowerCase();
  return Object.keys(accounts).find((existing) => existing.toLowerCase() === lower);
}

export function checkCooldown(accountAlias, modelId) {
  const alias = String(accountAlias || '').trim();
  if (!alias) return { active: false };
  const store = readCooldownStore();
  const bucketKey = findBucketKey(store.accounts, alias);
  const bucket = bucketKey ? store.accounts[bucketKey] : undefined;
  if (!bucket) return { active: false };
  const now = Date.now();
  if (bucket.account && bucket.account.until > now) {
    return {
      active: true,
      scope: 'account',
      accountAlias: bucketKey,
      ...bucket.account,
      remainingMs: bucket.account.until - now,
    };
  }
  const mid = String(modelId || '').trim();
  const modelEntry = mid && isRecord(bucket.models) && Object.hasOwn(bucket.models, mid)
    ? bucket.models[mid]
    : undefined;
  if (modelEntry && modelEntry.until > now) {
    return {
      active: true,
      scope: 'model',
      accountAlias: bucketKey,
      modelId: mid,
      ...modelEntry,
      remainingMs: modelEntry.until - now,
    };
  }
  return { active: false };
}

export function recordCooldown(accountAlias, { scope = 'model', modelId = '', status = 429, reason = '', category = 'rate_limit', retryAfterMs, transient = false } = {}) {
  const alias = String(accountAlias || '').trim();
  if (!alias) return null;
  return withFileLockSync('cooldowns', () => {
    const store = readCooldownStore();
    const now = Date.now();
    gcStore(store, now);
    const bucketKey = findBucketKey(store.accounts, alias) || alias;
    if (!Object.hasOwn(store.accounts, bucketKey) || !isRecord(store.accounts[bucketKey])) {
      store.accounts[bucketKey] = {};
    }
    const bucket = store.accounts[bucketKey];

    if (scope === 'account') {
      const prevHits = Number(bucket.account?.hits || 0);
      const hits = prevHits + 1;
      const durationMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : ACCOUNT_LOCK_MS;
      const entry = {
        until: now + durationMs,
        status,
        category,
        reason: String(reason || '').slice(0, 300),
        hits,
        updatedAt: new Date(now).toISOString(),
      };
      bucket.account = entry;
      saveCooldownStoreUnlocked(store);
      return { scope: 'account', accountAlias: bucketKey, ...entry, remainingMs: durationMs };
    }

    const mid = String(modelId || '').trim();
    if (!mid) return null;
    if (!isRecord(bucket.models)) bucket.models = {};
    const prevEntry = Object.hasOwn(bucket.models, mid) ? bucket.models[mid] : undefined;
    const prevHits = prevEntry && Number.isFinite(prevEntry.until) && prevEntry.until + BACKOFF_MEMORY_MS > now
      ? Number(prevEntry.hits || 0)
      : 0;
    const hits = prevHits + 1;
    const minBackoff = transient ? TRANSIENT_MIN_BACKOFF_MS : MIN_BACKOFF_MS;
    const maxBackoff = transient ? TRANSIENT_MAX_BACKOFF_MS : MAX_BACKOFF_MS;
    const durationMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? retryAfterMs
      : Math.min(minBackoff * (2 ** (hits - 1)), maxBackoff);
    const entry = {
      until: now + durationMs,
      status,
      category,
      reason: String(reason || '').slice(0, 300),
      hits,
      updatedAt: new Date(now).toISOString(),
    };
    bucket.models[mid] = entry;
    saveCooldownStoreUnlocked(store);
    return { scope: 'model', accountAlias: bucketKey, modelId: mid, ...entry, remainingMs: durationMs };
  });
}

export function clearCooldown({ accountAlias, modelId, all = false } = {}) {
  const alias = String(accountAlias || '').trim();
  const mid = String(modelId || '').trim();
  if (!all && !alias) return { cleared: 0 };

  return withFileLockSync('cooldowns', () => {
    const store = readCooldownStore();
    let cleared = 0;
    const now = Date.now();

    if (all) {
      if (mid) {
        for (const bucket of Object.values(store.accounts)) {
          if (isRecord(bucket?.models) && Object.hasOwn(bucket.models, mid)) {
            if (bucket.models[mid].until > now) cleared += 1;
            delete bucket.models[mid];
          }
        }
      } else {
        for (const bucket of Object.values(store.accounts)) {
          if (bucket?.account && bucket.account.until > now) cleared += 1;
          if (isRecord(bucket?.models)) {
            for (const entry of Object.values(bucket.models)) {
              if (entry?.until > now) cleared += 1;
            }
          }
        }
        store.accounts = {};
      }
      saveCooldownStoreUnlocked(store);
      return { cleared };
    }

    const bucketKey = findBucketKey(store.accounts, alias);
    const bucket = bucketKey ? store.accounts[bucketKey] : undefined;
    if (!bucket) return { cleared: 0 };
    if (mid) {
      if (isRecord(bucket.models) && Object.hasOwn(bucket.models, mid)) {
        if (bucket.models[mid].until > now) cleared += 1;
        delete bucket.models[mid];
      }
    } else {
      if (bucket.account && bucket.account.until > now) cleared += 1;
      if (isRecord(bucket.models)) {
        for (const entry of Object.values(bucket.models)) {
          if (entry?.until > now) cleared += 1;
        }
      }
      delete store.accounts[bucketKey];
    }
    saveCooldownStoreUnlocked(store);
    return { cleared };
  });
}

export function hasRecordedModelCooldown(accountAlias, modelId) {
  const alias = String(accountAlias || '').trim();
  const mid = String(modelId || '').trim();
  if (!alias || !mid) return false;
  const store = readCooldownStore();
  const bucketKey = findBucketKey(store.accounts, alias);
  const models = bucketKey ? store.accounts[bucketKey]?.models : undefined;
  return Boolean(isRecord(models) && Object.hasOwn(models, mid));
}

export function renameCooldownAccount(fromAlias, toAlias) {
  const target = String(toAlias || '').trim();
  if (!target) return;
  return withFileLockSync('cooldowns', () => {
    const store = readCooldownStore();
    const fromKey = findBucketKey(store.accounts, fromAlias);
    if (!fromKey || fromKey === target) return;
    const existingTarget = findBucketKey(store.accounts, target);
    if (existingTarget && existingTarget !== fromKey) delete store.accounts[existingTarget];
    store.accounts[target] = store.accounts[fromKey];
    delete store.accounts[fromKey];
    saveCooldownStoreUnlocked(store);
  });
}

export function getCooldownSummary(accountAlias) {
  const store = readCooldownStore();
  const now = Date.now();
  const formatBucket = (alias, bucket) => {
    const models = {};
    if (isRecord(bucket?.models)) {
      for (const [mid, entry] of Object.entries(bucket.models)) {
        if (entry.until > now) {
          models[mid] = {
            ...entry,
            remainingMs: entry.until - now,
            remainingText: formatRemainingDuration(entry.until - now),
          };
        }
      }
    }
    const account = bucket?.account && bucket.account.until > now
      ? {
        ...bucket.account,
        remainingMs: bucket.account.until - now,
        remainingText: formatRemainingDuration(bucket.account.until - now),
      }
      : null;
    return { alias, account, models };
  };

  if (accountAlias) {
    const bucketKey = findBucketKey(store.accounts, accountAlias);
    return formatBucket(bucketKey || accountAlias, bucketKey ? store.accounts[bucketKey] : undefined);
  }
  const accounts = {};
  for (const [alias, bucket] of Object.entries(store.accounts)) {
    const formatted = formatBucket(alias, bucket);
    if (formatted.account || Object.keys(formatted.models).length > 0) {
      accounts[alias] = formatted;
    }
  }
  return { accounts };
}
