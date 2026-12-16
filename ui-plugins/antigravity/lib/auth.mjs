// Google Antigravity OAuth 与凭据存储（~/.zcode/antigravity-oauth.json）。
// OAuth 客户端参数优先读环境变量，未配置时使用 dsh-antigravity（MIT）公开的默认桌面端参数。

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { credentialPath, isRecord, readJsonSafe, writeJsonAtomic, asString } from './paths.mjs';
import { googleRequest } from './http-client.mjs';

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
  constructor(message, code = 'AUTH') {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

export function oauthClient() {
  const id = (process.env.ANTIGRAVITY_OAUTH_CLIENT_ID || process.env.ANTIGRAVITY_CLIENT_ID || '').trim();
  const secret = (process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET || process.env.ANTIGRAVITY_CLIENT_SECRET || '').trim();
  return {
    id: id || DEFAULT_CLIENT_ID,
    secret: secret || DEFAULT_CLIENT_SECRET,
  };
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

// 与官方 Antigravity CLI 1.5.32 的请求特征保持一致。
// User-Agent 由官方客户端按“产品/子客户端/版本 (用途; os_type; arch; cl; auth_method)”生成。
export const ANTIGRAVITY_CLI_VERSION = '1.5.32';
export const ANTIGRAVITY_CLI_BUILD_CL = '1045645575';
export const ANTIGRAVITY_ACCOUNT_TRACK = 'consumer';

function goArch() {
  if (process.arch === 'x64') return 'amd64';
  if (process.arch === 'ia32') return '386';
  return process.arch;
}

export function antigravityUserAgent() {
  const override = (process.env.ANTIGRAVITY_USER_AGENT || '').trim();
  if (override) return override;
  const osName = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : 'linux';
  const arch = goArch();
  return `antigravity/cli/${ANTIGRAVITY_CLI_VERSION} (aidev_client; os_type=${osName}; arch=${arch}; cl=${ANTIGRAVITY_CLI_BUILD_CL}; auth_method=${ANTIGRAVITY_ACCOUNT_TRACK})`;
}

export function antigravityPlatformName() {
  return process.platform === 'darwin' ? 'MACOS' : process.platform === 'win32' ? 'WINDOWS' : 'LINUX';
}

// 官方 Antigravity CLI 访问 Cloud Code Assist 时实际发送的请求头：
// Authorization、Content-Type、User-Agent、x-aicode-account-track、Accept-Encoding。
// 不再发送 X-Goog-Api-Client、Client-Metadata 和 Accept，也不附加 fetch 默认头。
export function antigravityHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': antigravityUserAgent(),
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

export async function discoverProjectId(token, email) {
  const project = await loadCodeAssistProject(token);
  return project || defaultProjectId(email || 'antigravity-default');
}

function credentialSummary(credentials) {
  if (!credentials) return { authenticated: false };
  return {
    authenticated: true,
    email: asString(credentials.email),
    projectId: asString(credentials.projectId),
    expires: credentials.expires,
  };
}

export { credentialSummary };

export function readCredentials() {
  const raw = readJsonSafe(credentialPath(), null);
  return isRecord(raw) ? raw : undefined;
}

export function saveCredentials(credentials) {
  writeJsonAtomic(credentialPath(), credentials, 0o600);
  return credentials;
}

export function deleteCredentials() {
  try {
    fs.unlinkSync(credentialPath());
  } catch { /* 已不存在 */ }
}

export function needsRefresh(credentials, marginMs = 60000) {
  return !credentials?.access || !credentials?.expires || credentials.expires <= Date.now() + marginMs;
}

export async function refreshToken(credentials) {
  if (!credentials?.refresh) throw new AuthError('缺少 Antigravity refresh token，请重新运行 /agy-login');
  const client = oauthClient();
  const response = await googleRequest(TOKEN_URL, {
    method: 'POST',
    headers: goClientHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      refresh_token: credentials.refresh,
      grant_type: 'refresh_token',
    }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new AuthError(`刷新 Antigravity 令牌失败（HTTP ${response.status}）：${text.slice(0, 300)}`);
  }
  const data = await response.json();
  const existingProjectId = asString(credentials.projectId);
  const email = asString(credentials.email);
  const discoveredProject = existingProjectId ? undefined : await discoverProjectId(data.access_token, email);
  return {
    ...credentials,
    refresh: data.refresh_token || credentials.refresh,
    access: data.access_token,
    expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 5 * 60 * 1000,
    projectId: existingProjectId || discoveredProject || defaultProjectId(email || 'antigravity-default'),
  };
}

export async function exchangeAuthorizationCode({ code, verifier, redirectUri }) {
  const client = oauthClient();
  const response = await googleRequest(TOKEN_URL, {
    method: 'POST',
    headers: goClientHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Google 令牌交换失败（HTTP ${response.status}）：${text.slice(0, 300)}`);
  }
  const data = await response.json();
  if (!data.refresh_token) {
    throw new Error('未收到 refresh token：请重新登录并允许离线访问');
  }
  const [email, projectId] = await Promise.all([
    getUserEmail(data.access_token),
    discoverProjectId(data.access_token, undefined),
  ]);
  return {
    refresh: data.refresh_token,
    access: data.access_token,
    expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 5 * 60 * 1000,
    projectId,
    email,
  };
}

let refreshInFlight = null;
let refreshInFlightEpoch = -1;
let cachedContext = null;
let authEpoch = 0;

export async function ensureAccessContext({ forceRefresh = false, failedToken } = {}) {
  const fresh = (ctx) => Boolean(ctx && ctx.expires > Date.now() + 60000);
  if (!forceRefresh && fresh(cachedContext)) return cachedContext;
  if (forceRefresh && failedToken && fresh(cachedContext) && cachedContext.token !== failedToken) {
    return cachedContext;
  }
  const epoch = authEpoch;
  if (refreshInFlight && refreshInFlightEpoch === epoch) {
    const pending = refreshInFlight;
    const result = await pending;
    if (epoch !== authEpoch) throw new AuthError('登录状态已变更，请重新运行 /agy-login');
    if (!forceRefresh || !failedToken || result.token !== failedToken) return result;
  }
  const task = (async () => {
    let credentials = readCredentials();
    if (!credentials) throw new AuthError('尚未登录 Antigravity，请运行 /agy-login');
    if (forceRefresh || needsRefresh(credentials)) {
      credentials = await refreshToken(credentials);
      if (epoch !== authEpoch) throw new AuthError('登录状态已变更，请重新运行 /agy-login');
      saveCredentials(credentials);
    }
    let projectId = asString(credentials.projectId);
    if (!projectId) {
      projectId = await discoverProjectId(credentials.access, asString(credentials.email));
      if (epoch !== authEpoch) throw new AuthError('登录状态已变更，请重新运行 /agy-login');
      credentials = { ...credentials, projectId };
      saveCredentials(credentials);
    }
    cachedContext = {
      token: credentials.access,
      projectId,
      email: asString(credentials.email),
      expires: credentials.expires,
    };
    return cachedContext;
  })();
  refreshInFlight = task;
  refreshInFlightEpoch = epoch;
  try {
    return await task;
  } finally {
    if (refreshInFlight === task) {
      refreshInFlight = null;
      refreshInFlightEpoch = -1;
    }
  }
}

export function getCachedAccessContext() {
  if (cachedContext && cachedContext.expires > Date.now() + 60000) return cachedContext;
  return null;
}

export function clearAuthCache() {
  cachedContext = null;
  refreshInFlight = null;
  refreshInFlightEpoch = -1;
  authEpoch += 1;
}
