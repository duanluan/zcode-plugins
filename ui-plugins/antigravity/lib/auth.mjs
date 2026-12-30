// Google Antigravity OAuth 与多账号凭据管理：
// - OAuth 客户端参数按层原子解析（环境变量 > ~/.zcode/antigravity.json > 内置默认），绝不跨层混拼 clientId / clientSecret
// - 客户端版本标识优先级：环境变量 > ~/.zcode/antigravity.json (clientIdentity) > 内置默认
// - 凭据经 accounts.mjs 按账号档案隔离存储（自动平滑迁移旧 ~/.zcode/antigravity-oauth.json）

import { createHash, randomBytes } from 'node:crypto';
import { isRecord, asString, safeJsonParse } from './paths.mjs';
import { loadPluginConfig, maskProxyUrl } from './config.mjs';
import {
  getAccount,
  getActiveAccount,
  removeAccount,
  updateAccountCredentials,
  upsertAccountLogin,
} from './accounts.mjs';
import { checkCooldown, formatRemainingDuration, recordCooldown } from './cooldown.mjs';
import { googleRequest, proxyUrlFor } from './http-client.mjs';

export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const USERINFO_URL = 'https://www.googleapis.com/oauth2/v1/userinfo?alt=json';
export const DEFAULT_ENDPOINT = 'https://cloudcode-pa.googleapis.com';
export const DAILY_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
export const ENDPOINT_FALLBACKS = [DAILY_ENDPOINT, DEFAULT_ENDPOINT];
export const OAUTH_CALLBACK_PATH = '/oauth-callback';
export const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/aicode',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
];

const DEFAULT_CLIENT_ID = Buffer.from(
  'MTA3MTAwNjA2MDU5MS10bWhzc2luMmgyMWxjcmUyMzV2dG9sb2poNGc0MDNlcC5hcHBzLmdvb2dsZXVzZXJjb250ZW50LmNvbQ==',
  'base64',
).toString('utf8');
const DEFAULT_CLIENT_SECRET = Buffer.from(
  'R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY=',
  'base64',
).toString('utf8');

export class AuthError extends Error {
  constructor(message, code = 'AUTH', category = 'auth_error', status = 401) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.category = category;
    this.status = status;
  }
}

function safePluginConfig(configOverride) {
  if (isRecord(configOverride)) return configOverride;
  try {
    return loadPluginConfig();
  } catch {
    return null;
  }
}

// 按层原子解析 OAuth 客户端参数：任一层配置了自定义参数时，绝不从更低层拼接另一半。
export function oauthClient(configOverride) {
  const envId = (process.env.ANTIGRAVITY_OAUTH_CLIENT_ID || process.env.ANTIGRAVITY_CLIENT_ID || '').trim();
  const envSecret = (process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET || process.env.ANTIGRAVITY_CLIENT_SECRET || '').trim();
  if (envId || envSecret) {
    if (!envId) throw new AuthError('环境变量配置了 OAuth clientSecret，但缺少 ANTIGRAVITY_OAUTH_CLIENT_ID', 'AUTH_CONFIG', 'auth_error');
    return { id: envId, secret: envSecret, source: 'env' };
  }
  const cfg = safePluginConfig(configOverride);
  const cfgId = (cfg?.oauthClient?.clientId || '').trim();
  const cfgSecret = (cfg?.oauthClient?.clientSecret || '').trim();
  if (cfgId || cfgSecret) {
    if (!cfgId) throw new AuthError('配置文件设置了 oauthClient.clientSecret，但缺少 oauthClient.clientId', 'AUTH_CONFIG', 'auth_error');
    return { id: cfgId, secret: cfgSecret, source: 'config' };
  }
  return { id: DEFAULT_CLIENT_ID, secret: DEFAULT_CLIENT_SECRET, source: 'default' };
}

function wrapOAuthNetworkError(error, targetUrl) {
  const code = error?.cause?.code || error?.code || '';
  const raw = error instanceof Error ? error.message : String(error);
  let activeProxy = null;
  try { activeProxy = proxyUrlFor(new URL(targetUrl)); } catch { /* ignore */ }
  const isProxyFailure = /代理 CONNECT|连接代理超时/i.test(raw)
    || (activeProxy && (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND'));
  if (isProxyFailure) {
    const label = activeProxy ? maskProxyUrl(activeProxy.toString()) : '已配置代理';
    return new AuthError(
      `OAuth 代理连接失败（${label}）：${raw}；请确认本地代理已启动，或运行 /agy-proxy 调整代理`,
      'AUTH_PROXY_ERROR',
      'proxy_error',
      502,
    );
  }
  const isTimeout = error?.name === 'TimeoutError' || code === 'ETIMEDOUT' || /超时/.test(raw);
  const category = isTimeout ? 'timeout' : 'network_error';
  const status = isTimeout ? 504 : 502;
  if (activeProxy) {
    const label = maskProxyUrl(activeProxy.toString());
    return new AuthError(
      `Google OAuth 网络请求失败（经代理 ${label}）：${raw}；请检查代理节点是否能访问 Google，或运行 /agy-proxy 调整`,
      'AUTH_NETWORK_ERROR',
      category,
      status,
    );
  }
  return new AuthError(
    `Google OAuth 网络请求失败（当前直连）：${raw}；若访问 Google 需要代理，请确认本机代理已启动后运行 /agy-proxy <地址> 或 /agy restart`,
    'AUTH_NETWORK_ERROR',
    category,
    status,
  );
}

export function base64Url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

export function generatePKCE() {
  const verifier = base64Url(randomBytes(48));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function stableProjectId(seed = 'antigravity-default') {
  const bytes = createHash('sha1').update(`antigravity:${seed}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function defaultProjectId(seed = 'antigravity-default') {
  return (process.env.ANTIGRAVITY_PROJECT_ID || '').trim() || stableProjectId(seed);
}

export function extractProjectId(data) {
  if (!isRecord(data)) return undefined;
  const direct = data.antigravityProjectId ?? data.projectId ?? data.backendProjectId
    ?? data.userDefinedCloudaicompanionProject ?? data.cloudaicompanionProject ?? data.project;
  const directId = asString(direct);
  if (directId) return directId;
  if (isRecord(direct)) {
    const nestedId = asString(direct.id);
    if (nestedId) return nestedId;
  }
  for (const key of ['projects', 'projectIds', 'cloudaicompanionProjects']) {
    const value = data[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        const nested = extractProjectId(item);
        if (nested) return nested;
        const itemId = asString(item);
        if (itemId) return itemId;
      }
    }
  }
  return undefined;
}

export const ANTIGRAVITY_CLI_VERSION = '1.5.32';
export const ANTIGRAVITY_CLI_BUILD_CL = '1045645575';
export const ANTIGRAVITY_ACCOUNT_TRACK = 'consumer';

function goArch() {
  if (process.arch === 'x64') return 'amd64';
  if (process.arch === 'ia32') return '386';
  return process.arch;
}

export function antigravityUserAgent(configOverride) {
  const envOverride = (process.env.ANTIGRAVITY_USER_AGENT || '').trim();
  if (envOverride) return envOverride;
  const envVer = (process.env.ANTIGRAVITY_CLI_VERSION || '').trim();
  const envCl = (process.env.ANTIGRAVITY_CLI_BUILD_CL || '').trim();
  const cfg = safePluginConfig(configOverride);
  const cfgUa = (cfg?.clientIdentity?.userAgent || '').trim();
  // 严格遵循 环境变量 > 配置文件 > 内置默认：只有未设环境变量版本/CL 时才使用配置文件中的整段 userAgent
  if (cfgUa && !envVer && !envCl) return cfgUa;
  const cliVersion = (envVer || cfg?.clientIdentity?.cliVersion || ANTIGRAVITY_CLI_VERSION).trim();
  const buildCl = (envCl || cfg?.clientIdentity?.buildCl || ANTIGRAVITY_CLI_BUILD_CL).trim();
  const osName = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : 'linux';
  const arch = goArch();
  return `antigravity/cli/${cliVersion} (aidev_client; os_type=${osName}; arch=${arch}; cl=${buildCl}; auth_method=${ANTIGRAVITY_ACCOUNT_TRACK})`;
}

export function clientIdentitySummary(configOverride) {
  const envUa = (process.env.ANTIGRAVITY_USER_AGENT || '').trim();
  const envVer = (process.env.ANTIGRAVITY_CLI_VERSION || '').trim();
  const envCl = (process.env.ANTIGRAVITY_CLI_BUILD_CL || '').trim();
  const cfg = safePluginConfig(configOverride);
  const hasCfg = Boolean(cfg?.clientIdentity?.userAgent || cfg?.clientIdentity?.cliVersion || cfg?.clientIdentity?.buildCl);
  const source = (envUa || envVer || envCl) ? 'env' : hasCfg ? 'config' : 'default';
  return {
    source,
    userAgent: antigravityUserAgent(configOverride),
  };
}

export function antigravityPlatformName() {
  return process.platform === 'darwin' ? 'MACOS' : process.platform === 'win32' ? 'WINDOWS' : 'LINUX';
}

export function antigravityHeaders(token, configOverride) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': antigravityUserAgent(configOverride),
    'x-aicode-account-track': ANTIGRAVITY_ACCOUNT_TRACK,
  };
}

function goClientHeaders(extra = {}) {
  return { 'User-Agent': 'Go-http-client/1.1', ...extra };
}

export async function getUserEmail(token) {
  try {
    const response = await googleRequest(USERINFO_URL, {
      headers: goClientHeaders({ Authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      await response.text().catch(() => {});
      return undefined;
    }
    const data = await response.json();
    return isRecord(data) ? asString(data.email) : undefined;
  } catch {
    return undefined;
  }
}

async function listCloudAICompanionProjects(token) {
  for (const endpoint of ENDPOINT_FALLBACKS) {
    try {
      const response = await googleRequest(`${endpoint}/v1internal:listCloudAICompanionProjects`, {
        method: 'POST',
        headers: antigravityHeaders(token),
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        await response.text().catch(() => {});
        continue;
      }
      const project = extractProjectId(await response.json());
      if (project) return project;
    } catch { /* 尝试下一个端点 */ }
  }
  return undefined;
}

async function onboardUser(token, tierId) {
  for (const endpoint of ENDPOINT_FALLBACKS) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const response = await googleRequest(`${endpoint}/v1internal:onboardUser`, {
          method: 'POST',
          headers: antigravityHeaders(token),
          body: JSON.stringify({
            tier_id: tierId || 'free-tier',
            metadata: { ide_type: 'ANTIGRAVITY', ide_name: 'antigravity' },
          }),
          signal: AbortSignal.timeout(30000),
        });
        if (!response.ok) {
          await response.text().catch(() => {});
          break;
        }
        const data = await response.json();
        if (isRecord(data) && data.done === true) {
          const project = extractProjectId(isRecord(data.response) ? data.response : data);
          if (project) return project;
          if (attempt === 5) break;
          await new Promise((resolve) => setTimeout(resolve, 2000));
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      } catch {
        break;
      }
    }
  }
  return undefined;
}

export async function loadCodeAssistProject(token) {
  for (const endpoint of ENDPOINT_FALLBACKS) {
    try {
      const response = await googleRequest(`${endpoint}/v1internal:loadCodeAssist`, {
        method: 'POST',
        headers: antigravityHeaders(token),
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        await response.text().catch(() => {});
        continue;
      }
      const data = await response.json();
      const project = extractProjectId(data);
      if (project) return project;
      const companion = await listCloudAICompanionProjects(token);
      if (companion) return companion;
      const tiers = Array.isArray(data?.allowedTiers) ? data.allowedTiers : [];
      const defaultTier = tiers.find((tier) => tier && tier.isDefault && tier.id) || data?.currentTier;
      const tierId = asString(defaultTier?.id) || 'free-tier';
      const onboarded = await onboardUser(token, tierId);
      if (onboarded) return onboarded;
      return undefined;
    } catch { /* 尝试下一个端点 */ }
  }
  return undefined;
}

export async function discoverProjectIdDetailed(token, email) {
  const envProject = (process.env.ANTIGRAVITY_PROJECT_ID || '').trim();
  if (envProject) return { projectId: envProject, synthetic: false };
  const project = await loadCodeAssistProject(token);
  if (project) return { projectId: project, synthetic: false };
  return { projectId: defaultProjectId(email || 'antigravity-default'), synthetic: true };
}

export async function discoverProjectId(token, email) {
  const result = await discoverProjectIdDetailed(token, email);
  return result.projectId;
}

export function credentialSummary(credentials) {
  if (!credentials) return { authenticated: false };
  return {
    authenticated: true,
    alias: asString(credentials.alias),
    email: asString(credentials.email),
    projectId: asString(credentials.projectId),
    expires: credentials.expires,
  };
}

export function readCredentials(accountAlias) {
  if (accountAlias) return getAccount(accountAlias);
  return getActiveAccount();
}

export function saveCredentials(credentials, options = {}) {
  if (options.alias) {
    const updated = updateAccountCredentials(options.alias, credentials);
    if (updated) return updated;
  }
  return upsertAccountLogin(credentials, options).account;
}

export function deleteCredentials(accountAlias, options = {}) {
  return removeAccount(accountAlias, options);
}

export function needsRefresh(credentials, marginMs = 60000) {
  return !credentials?.access || !credentials?.expires || credentials.expires <= Date.now() + marginMs;
}

export async function refreshToken(credentials) {
  if (!credentials?.refresh) throw new AuthError('缺少 Antigravity refresh token，请重新运行 /agy-login', 'AUTH_NO_REFRESH', 'auth_error');
  const client = oauthClient();
  const form = new URLSearchParams({
    client_id: client.id,
    refresh_token: credentials.refresh,
    grant_type: 'refresh_token',
  });
  if (client.secret) form.set('client_secret', client.secret);

  let response;
  try {
    response = await googleRequest(TOKEN_URL, {
      method: 'POST',
      headers: goClientHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: form.toString(),
      signal: AbortSignal.timeout(30000),
      timeoutMs: 30000,
    });
  } catch (error) {
    throw wrapOAuthNetworkError(error, TOKEN_URL);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const parsed = safeJsonParse(text);
    const errCode = isRecord(parsed) ? asString(parsed.error) : undefined;
    const isAuthStatus = response.status === 400 || response.status === 401;
    const revoked = isAuthStatus && (errCode === 'invalid_grant' || /invalid_grant|token has been expired or revoked/i.test(text));
    if (revoked) {
      if (credentials.alias) {
        try {
          recordCooldown(credentials.alias, {
            scope: 'account',
            status: response.status,
            category: 'auth_revoked',
            reason: 'OAuth 刷新令牌已失效（invalid_grant），请重新运行 /agy-login',
          });
        } catch { /* 冷却落盘失败不应掩盖 AUTH_REVOKED */ }
      }
      throw new AuthError(
        `账号 ${credentials.alias || '当前账号'} 的登录授权已失效（invalid_grant），已暂停自动刷新，请重新运行 /agy-login`,
        'AUTH_REVOKED',
        'auth_revoked',
        401,
      );
    }
    const status = response.status >= 500 ? 502 : 401;
    throw new AuthError(
      `刷新 Antigravity 令牌失败（HTTP ${response.status}）：${(asString(parsed?.error_description) || errCode || text).slice(0, 200)}`,
      'AUTH_REFRESH_FAILED',
      response.status >= 500 ? 'upstream_error' : 'auth_error',
      status,
    );
  }
  const data = safeJsonParse(await response.text());
  const accessToken = isRecord(data) ? asString(data.access_token) : undefined;
  if (!accessToken) {
    throw new AuthError('刷新 Antigravity 令牌返回缺少 access_token，请检查代理或重新登录', 'AUTH_MALFORMED', 'auth_error', 502);
  }
  const existingProjectId = asString(credentials.projectId);
  const email = asString(credentials.email);
  let discoveredProject;
  if (!existingProjectId) {
    const res = await discoverProjectIdDetailed(accessToken, email);
    if (!res.synthetic) discoveredProject = res.projectId;
  }
  return {
    ...credentials,
    refresh: asString(data.refresh_token) || credentials.refresh,
    access: accessToken,
    expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 5 * 60 * 1000,
    ...(existingProjectId || discoveredProject ? { projectId: existingProjectId || discoveredProject } : {}),
  };
}

export async function exchangeAuthorizationCode({ code, verifier, redirectUri, client: clientOverride }) {
  const client = isRecord(clientOverride) && asString(clientOverride.id)
    ? { id: clientOverride.id, secret: String(clientOverride.secret || '') }
    : oauthClient();
  const form = new URLSearchParams({
    client_id: client.id,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  if (client.secret) form.set('client_secret', client.secret);

  let response;
  try {
    response = await googleRequest(TOKEN_URL, {
      method: 'POST',
      headers: goClientHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: form.toString(),
      signal: AbortSignal.timeout(30000),
      timeoutMs: 30000,
    });
  } catch (error) {
    throw wrapOAuthNetworkError(error, TOKEN_URL);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const parsed = safeJsonParse(text);
    const detail = isRecord(parsed) ? (asString(parsed.error_description) || asString(parsed.error) || text) : text;
    throw new Error(`Google 令牌交换失败（HTTP ${response.status}）：${detail.slice(0, 200)}`);
  }
  const data = safeJsonParse(await response.text());
  const accessToken = isRecord(data) ? asString(data.access_token) : undefined;
  const refresh = isRecord(data) ? asString(data.refresh_token) : undefined;
  if (!accessToken) {
    throw new Error('Google 令牌交换返回缺少 access_token，请重试');
  }
  if (!refresh) {
    throw new Error('未收到 refresh token：请重新登录并允许离线访问');
  }
  const [email, realProjectId] = await Promise.all([
    getUserEmail(accessToken),
    loadCodeAssistProject(accessToken),
  ]);
  // 临时发现失败时不把合成 UUID 写死进磁盘，让后续刷新/请求自动重试真实发现
  return {
    refresh,
    access: accessToken,
    expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 5 * 60 * 1000,
    ...(realProjectId ? { projectId: realProjectId } : {}),
    ...(email ? { email } : {}),
  };
}

const refreshInFlightByAlias = new Map();
const cachedContextByAlias = new Map();
const authEpochByAlias = new Map();
let globalAuthEpoch = 0;

function epochForAlias(alias) {
  return `${globalAuthEpoch}:${authEpochByAlias.get(alias) || 0}`;
}

export async function ensureAccessContext({ accountAlias, forceRefresh = false, failedToken } = {}) {
  const account = readCredentials(accountAlias);
  if (!account) {
    if (accountAlias) throw new AuthError(`账号档案 "${accountAlias}" 不存在，请运行 /agy-account list 查看`, 'AUTH_ACCOUNT_MISSING', 'auth_error');
    throw new AuthError('尚未登录 Antigravity，请运行 /agy-login', 'AUTH_NOT_LOGGED_IN', 'auth_error');
  }
  const alias = account.alias;
  const cd = checkCooldown(alias);
  if (cd.active && cd.scope === 'account' && cd.category === 'auth_revoked') {
    throw new AuthError(
      `账号 ${alias} 授权已失效（冷却剩余 ${formatRemainingDuration(cd.remainingMs)}），请重新运行 /agy-login`,
      'AUTH_REVOKED',
      'auth_revoked',
    );
  }

  const fresh = (ctx) => Boolean(
    ctx
    && ctx.expires > Date.now() + 60000
    && (!account.access || ctx.token === account.access)
    && (!account.projectId || ctx.projectId === account.projectId)
    && (!ctx.syntheticProject || !account.projectId),
  );
  const existing = cachedContextByAlias.get(alias);
  if (!forceRefresh && fresh(existing) && !existing.syntheticProject) return existing;
  if (forceRefresh && failedToken && fresh(existing) && existing.token !== failedToken) {
    return existing;
  }

  const epoch = epochForAlias(alias);
  const pendingEntry = refreshInFlightByAlias.get(alias);
  if (pendingEntry && pendingEntry.epoch === epoch) {
    const result = await pendingEntry.task;
    if (epoch !== epochForAlias(alias)) throw new AuthError('登录状态已变更，请重新运行 /agy-login');
    if (!forceRefresh || !failedToken || result.token !== failedToken) return result;
  }

  const task = (async () => {
    let credentials = readCredentials(alias);
    if (!credentials) throw new AuthError('尚未登录 Antigravity，请运行 /agy-login');
    if (forceRefresh || needsRefresh(credentials)) {
      credentials = await refreshToken(credentials);
      if (epoch !== epochForAlias(alias)) throw new AuthError('登录状态已变更，请重新运行 /agy-login');
      updateAccountCredentials(alias, credentials);
    }
    let projectId = asString(credentials.projectId);
    let syntheticProject = false;
    if (!projectId) {
      const discovered = await discoverProjectIdDetailed(credentials.access, asString(credentials.email));
      if (epoch !== epochForAlias(alias)) throw new AuthError('登录状态已变更，请重新运行 /agy-login');
      projectId = discovered.projectId;
      syntheticProject = discovered.synthetic;
      if (!syntheticProject) {
        credentials = { ...credentials, projectId };
        updateAccountCredentials(alias, credentials);
      }
    }
    const ctx = {
      accountAlias: alias,
      token: credentials.access,
      projectId,
      syntheticProject,
      email: asString(credentials.email),
      expires: credentials.expires,
    };
    cachedContextByAlias.set(alias, ctx);
    return ctx;
  })();

  refreshInFlightByAlias.set(alias, { epoch, task });
  try {
    return await task;
  } finally {
    if (refreshInFlightByAlias.get(alias)?.task === task) {
      refreshInFlightByAlias.delete(alias);
    }
  }
}

export function getCachedAccessContext(accountAlias) {
  const alias = accountAlias || getActiveAccount()?.alias;
  if (!alias) return null;
  const ctx = cachedContextByAlias.get(alias);
  if (ctx && ctx.expires > Date.now() + 60000) return ctx;
  return null;
}

export function clearAuthCache(accountAlias) {
  if (accountAlias) {
    cachedContextByAlias.delete(accountAlias);
    refreshInFlightByAlias.delete(accountAlias);
    authEpochByAlias.set(accountAlias, (authEpochByAlias.get(accountAlias) || 0) + 1);
  } else {
    cachedContextByAlias.clear();
    refreshInFlightByAlias.clear();
    globalAuthEpoch += 1;
  }
}
