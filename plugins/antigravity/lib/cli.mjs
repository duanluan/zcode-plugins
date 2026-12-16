#!/usr/bin/env node
// Antigravity 插件命令行入口（命令文档通过 node lib/cli.mjs <子命令> 调用）。

import fs from 'node:fs';
import {
  DEFAULT_ENABLED_MODELS,
  DEFAULT_PROVIDER_ID,
  MANAGED_MARKER,
  ensurePluginConfig,
  loadPluginConfig,
  normalizeProxyUrl,
  savePluginConfig,
} from './config.mjs';
import { CLIENT_MODELS, getModel } from './catalog.mjs';
import {
  adminRequest,
  describeAntigravityProxy,
  ensureGateway,
  gatewayStatus,
  openBrowser,
  stopGateway,
  waitForLogin,
} from './daemon.mjs';
import { formatReset, remainingPercent } from './antigravity-client.mjs';
import { runGateway } from './gateway.mjs';
import {
  credentialPath,
  isRecord,
  readJsonSafe,
  zcodeConfigPath,
  zcodeProviderConfigPath,
} from './paths.mjs';
import {
  isOwnedModernProviderRule,
  removeZCodeProvider,
  syncZCodeProvider,
} from './provider-sync.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'no-quota', 'logout', 'no-browser', 'off', 'clear', 'none', 'help', 'daemon-child']);

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = args[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const PROXY_SOURCE_LABELS = {
  config: '配置',
  env: '环境变量',
  auto: '自动探测到本地代理',
  disabled: '已关闭代理',
  direct: '直连',
};

function maskProxyUrl(raw) {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString().replace(/\/$/, '');
  } catch {
    return raw;
  }
}

function formatProxySummary(info) {
  if (info?.source === 'disabled') return '直连（已关闭代理）';
  if (!info?.url) return '直连（未配置、环境变量为空、未探测到本地代理）';
  return `${maskProxyUrl(info.url)}（${PROXY_SOURCE_LABELS[info.source] || info.source}）`;
}

function providerUrlMatches(url, port) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const hostOk = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const portOk = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === Number(port);
    const pathOk = parsed.pathname === '/' || parsed.pathname === '' || parsed.pathname === '/v1beta' || parsed.pathname === '/v1beta/';
    return hostOk && portOk && pathOk;
  } catch {
    return false;
  }
}

function readProviderSyncStatus() {
  const config = loadPluginConfig();
  const legacy = readJsonSafe(zcodeConfigPath(), null);
  const modern = readJsonSafe(zcodeProviderConfigPath(), null);
  const providerId = config?.providerId || DEFAULT_PROVIDER_ID;
  const legacyProvider = legacy?.provider?.[providerId];
  const rules = modern?.config?.providerConfigRules?.providerRules;
  const rule = Array.isArray(rules) ? rules.find((r) => r?.providerId === providerId) : undefined;
  const modelRules = modern?.config?.modelConfigRules?.providerModelRules;
  const modernModelCount = Array.isArray(modelRules)
    ? modelRules.filter((r) => r?.providerId === providerId).length
    : 0;
  const legacyModelCount = isRecord(legacyProvider?.models) ? Object.keys(legacyProvider.models).length : 0;
  const modernManaged = Boolean(rule && isOwnedModernProviderRule(rule, { ...config, providerId }));
  const legacyManaged = Boolean(legacyProvider && legacyProvider[MANAGED_MARKER] === 1);
  const configured = Boolean(legacyProvider || rule);
  const providerApiKey = rule?.config?.access?.apiKey ?? legacyProvider?.options?.apiKey;
  return {
    providerId,
    configured,
    managed: modernManaged || legacyManaged,
    baseURL: rule?.config?.api?.baseUrl || legacyProvider?.options?.baseURL || '',
    modernRule: Boolean(rule),
    legacyProvider: Boolean(legacyProvider),
    modelCount: modernModelCount || legacyModelCount,
    apiKeyMatches: !configured ? true : providerApiKey === config?.apiKey,
    defaultSelection: modern?.config?.defaultModelSelection,
  };
}

function formatQuotaText(quota) {
  const lines = [];
  if (quota.projectId) lines.push(`项目：${quota.projectId}`);
  if (quota.planLabel) lines.push(`订阅：${quota.planLabel}`);
  if (!quota.groups?.length) {
    lines.push('账号没有返回额度分组（可能未提供额度信息）。');
  } else {
    for (const group of quota.groups) {
      lines.push('');
      lines.push(group.displayName + (group.description ? `：${group.description}` : ''));
      for (const bucket of group.buckets || []) {
        const pct = remainingPercent(bucket.remainingFraction);
        lines.push(`  ${bucket.displayName}: 剩余 ${pct === undefined ? '?' : `${pct}%`} · 重置 ${formatReset(bucket.resetTime)}`);
      }
    }
  }
  const catalog = quota.catalogModels || [];
  if (catalog.length) {
    lines.push('');
    lines.push('模型：');
    for (const model of catalog) {
      const pct = remainingPercent(model.remainingFraction);
      lines.push(`  ${model.id}  ${model.available === false ? '不可用' : '可用'}${pct !== undefined ? `  额度剩余 ${pct}%` : ''}`);
    }
  }
  return lines.join('\n');
}

async function cmdStatus(flags) {
  const config = loadPluginConfig();
  const gw = await gatewayStatus();
  const provider = readProviderSyncStatus();
  const credentials = readJsonSafe(credentialPath(), null);
  const proxyInfo = await describeAntigravityProxy(config);
  let quota;
  let quotaError;
  if (credentials && gw.running && !flags['no-quota']) {
    try {
      quota = await adminRequest('/admin/quota', { timeoutMs: 15000 });
    } catch (error) {
      quotaError = error.message;
    }
  }
  if (flags.json) {
    console.log(JSON.stringify({
      config: config ? { ...config, proxy: config.proxy ? maskProxyUrl(config.proxy) : '' } : null,
      loggedIn: Boolean(credentials),
      credentials: credentials ? { email: credentials.email, projectId: credentials.projectId, expires: credentials.expires } : null,
      gateway: gw,
      proxy: {
        configured: Boolean(config?.proxy),
        source: proxyInfo.source,
        url: maskProxyUrl(proxyInfo.url),
      },
      provider,
      quota: quota?.quota || null,
      quotaError,
    }, null, 2));
    return;
  }
  console.log('Antigravity 插件状态');
  console.log(`- 配置：${config ? '已初始化' : '未初始化（运行 /agy-setup）'}`);
  if (config) {
    console.log(`  供应商：${config.providerName}（${config.providerId}）`);
    console.log(`  本地端口：${config.port}`);
    console.log(`  启用模型：${config.enabledModels.length ? config.enabledModels.join('、') : '无'}`);
  }
  console.log(`- 代理：${formatProxySummary(proxyInfo)}`);
  console.log(`- 登录账号：${credentials ? `${credentials.email || '未知邮箱'}（项目 ${credentials.projectId || '未知'}）` : '未登录'}`);
  console.log(`- 本地网关：${gw.running ? `运行中（http://127.0.0.1:${gw.port}，pid ${gw.pid}）` : '未运行'}`);
  console.log(`- ZCode 供应商配置：${provider.configured ? `已写入（${provider.baseURL || '无地址'}，${provider.modelCount} 个模型）` : '未写入'}`);
  if (provider.configured && gw.port && provider.baseURL && !providerUrlMatches(provider.baseURL, gw.port)) {
    console.log(`  注意：供应商地址与当前网关端口不一致，请运行 /agy-sync 更新。`);
  }
  if (quota) {
    console.log('');
    console.log('额度：');
    console.log(formatQuotaText(quota.quota));
  } else if (quotaError) {
    console.log(`额度读取失败：${quotaError}`);
  }
}

async function cmdProxy(positional, flags = {}) {
  const action = positional[0] || (flags.off ? 'off' : flags.clear ? 'clear' : flags.none ? 'none' : 'status');
  const current = loadPluginConfig();
  if (action === 'status' || action === 'show') {
    const info = await describeAntigravityProxy(current);
    console.log(`Antigravity 代理：${formatProxySummary(info)}`);
    if (current?.proxy) console.log(`已保存配置：${maskProxyUrl(current.proxy)}`);
    else if (current?.proxyMode === 'direct') console.log('已保存配置：已关闭代理（直连）');
    else console.log('已保存配置：未设置（设置示例：/agy-proxy http://127.0.0.1:7897）');
    return;
  }
  let nextProxy;
  let nextProxyMode = 'auto';
  const disableProxy = action === 'off' || action === 'clear' || action === 'none';
  if (disableProxy) {
    nextProxy = '';
    nextProxyMode = 'direct';
  } else {
    const raw = action === 'set' ? positional[1] : action;
    if (!raw) throw new Error('用法：/agy-proxy <http://127.0.0.1:端口> | status | off');
    nextProxy = normalizeProxyUrl(raw);
    if (!nextProxy) {
      throw new Error(`代理地址无效：${raw}（只支持 http:// 或 https:// 代理，例如 http://127.0.0.1:7897）`);
    }
  }
  const base = current || ensurePluginConfig();
  const nextConfig = savePluginConfig({ ...base, proxy: nextProxy, proxyMode: nextProxyMode });
  console.log(disableProxy ? '已关闭代理，后续请求直连（已清除保存的代理配置）' : `已保存代理：${maskProxyUrl(nextProxy)}`);
  const gw = await gatewayStatus();
  if (gw.running) {
    await stopGateway();
    const res = await ensureGateway({ createConfig: true });
    console.log(`已重启本地网关：http://127.0.0.1:${res.port}（pid ${res.pid}）`);
  }
  const effective = await describeAntigravityProxy(nextConfig);
  console.log(`当前生效代理：${formatProxySummary(effective)}`);
}

async function cmdLogin(flags, positional) {
  if (flags.logout || positional[0] === 'logout') {
    const config = loadPluginConfig();
    const gw = await gatewayStatus();
    if (gw.running) {
      await adminRequest('/admin/logout', { method: 'POST' }).catch(() => {});
    }
    try { fs.unlinkSync(credentialPath()); } catch { /* ignore */ }
    console.log('已退出 Antigravity 账号');
    return;
  }
  ensurePluginConfig();
  const started = await adminRequest('/admin/login/start', { method: 'POST', body: {}, timeoutMs: 15000 });
  const authUrl = started.authUrl;
  console.log('请在浏览器完成 Google 账号授权：');
  console.log(authUrl);
  if (!flags['no-browser']) {
    const opened = await openBrowser(authUrl);
    if (!opened) console.log('（未能自动打开浏览器，请手动复制上面的链接）');
  }
  let waitSec = 90;
  if (flags.wait !== undefined) {
    if (flags.wait === true) throw new Error('--wait 需要一个秒数，例如 --wait 90');
    waitSec = Number(flags.wait);
    if (!Number.isFinite(waitSec) || waitSec < 0) throw new Error('--wait 必须是大于或等于 0 的秒数');
  }
  const timeoutMs = waitSec > 0 ? waitSec * 1000 : 0;
  if (!timeoutMs) {
    console.log('登录流程已启动，完成授权后运行 /agy-status 或 /agy-sync。');
    return;
  }
  const result = await waitForLogin({ timeoutMs });
  if (result.status === 'completed') {
    console.log(`登录成功：${result.email || 'Google 账号'}（项目 ${result.projectId || '未知'}）`);
    const provider = readProviderSyncStatus();
    if (!provider.configured) {
      console.log('下一步：运行 /agy-sync 写入 ZCode 供应商配置（或 /agy-setup 一次完成）。');
    } else {
      console.log('下一步：运行 /agy-sync 更新模型列表，然后重启 ZCode 使用新供应商。');
    }
    return;
  }
  if (result.status === 'failed') throw new Error(result.error || '登录失败');
  console.log('等待授权超时：请在浏览器完成授权；完成后运行 /agy-status 查看结果，再运行 /agy-sync。');
}

async function cmdModels(flags, positional) {
  const action = positional[0] || 'list';
  const current = await adminRequest('/admin/models', { timeoutMs: 20000 });
  if (action === 'list' || action === 'available') {
    const onlyAvailable = action === 'available';
    const models = onlyAvailable ? current.models.filter((model) => model.available === true) : current.models;
    console.log(onlyAvailable ? 'Antigravity 当前账号可用模型：' : 'Antigravity 模型：');
    if (!models.length) console.log('  （没有符合条件的模型）');
    for (const model of models) {
      const status = [model.enabled ? '启用' : '停用', model.available === false ? '账号不可用' : model.available === true ? '可用' : '可用性未知'];
      const efforts = model.reasoningEfforts?.length ? ` 思考档位: ${model.reasoningEfforts.join('/')}` : '';
      const pct = remainingPercent(model.remainingFraction);
      console.log(`  ${model.id}  [${status.join('，')}]  上下文 ${model.contextWindow}${efforts}${pct !== undefined ? `  额度剩余 ${pct}%` : ''}`);
    }
    if (onlyAvailable) {
      const enabledAvailable = models.filter((model) => model.enabled).map((model) => model.id);
      console.log('');
      console.log(`当前已启用的可用模型：${enabledAvailable.join('、') || '无'}`);
    }
    if (current.catalogError) console.log(`模型目录读取问题：${current.catalogError}`);
    console.log('');
    console.log('修改：/agy-models set <模型id...> | enable <id> | disable <id> | all | gemini');
    return;
  }
  let nextIds;
  const known = new Set(CLIENT_MODELS.map((m) => m.id));
  if (action === 'set') {
    nextIds = positional.slice(1);
    if (!nextIds.length) throw new Error('用法：/agy-models set <模型id...>');
  } else if (action === 'enable' || action === 'disable') {
    const id = positional[1];
    if (!id) throw new Error(`用法：/agy-models ${action} <模型id>`);
    if (!known.has(id)) throw new Error(`未知模型：${id}`);
    const enabled = new Set(current.enabledModels || []);
    if (action === 'enable') enabled.add(id); else enabled.delete(id);
    nextIds = [...enabled];
  } else if (action === 'all') {
    nextIds = CLIENT_MODELS.map((m) => m.id);
  } else if (action === 'gemini') {
    nextIds = DEFAULT_ENABLED_MODELS.slice();
  } else {
    throw new Error(`未知操作：${action}`);
  }
  for (const id of nextIds) if (!known.has(id)) throw new Error(`未知模型：${id}`);
  const updated = await adminRequest('/admin/models', { method: 'POST', body: { enabledModels: nextIds }, timeoutMs: 10000 });
  console.log(`已更新启用模型：${updated.enabledModels.join('、') || '（空）'}`);
  console.log('下一步：运行 /agy-sync 把模型列表写入 ZCode。');
}

async function cmdSync(flags) {
  ensurePluginConfig();
  const current = await adminRequest('/admin/models', { timeoutMs: 20000 });
  // adminRequest 可能刚启动网关并把端口写入配置，这里重新读取，避免把旧端口写进 ZCode 供应商配置。
  const config = ensurePluginConfig();
  const byId = new Map((current.models || []).map((m) => [m.id, m]));
  const warnings = [];
  const selected = [];
  for (const id of config.enabledModels) {
    const info = byId.get(id);
    if (!info) {
      warnings.push(`未识别的模型 ${id}，已跳过`);
      continue;
    }
    if (info.available === false) {
      warnings.push(`当前账号没有模型 ${id}，已跳过`);
      continue;
    }
    const meta = getModel(id);
    selected.push(meta);
  }
  if (!selected.length) {
    throw new Error(`没有可写入的启用模型（${config.enabledModels.join('、') || '空'}）。先运行 /agy-models list 查看可用模型，再 /agy-models set 选择。`);
  }
  const result = syncZCodeProvider({ config, models: selected });
  if (config.managedProviderId !== config.providerId) {
    savePluginConfig({ ...config, managedProviderId: config.providerId });
  }
  for (const warning of warnings) console.log(`注意：${warning}`);
  console.log(`已写入 ZCode 供应商：${result.providerName}（${result.providerId}）`);
  console.log(`接口地址：${result.apiBaseURL || result.baseURL}`);
  console.log(`模型：${result.models.join('、')}`);
  if (result.backup) console.log(`配置备份：${result.backup}`);
  if (!result.changed) console.log('配置无变化。');
  console.log('提示：完全退出并重新打开 ZCode 后，在模型选择里选择 Google Antigravity 下的模型；若模型列表已自动刷新则无需重启。');
}

async function cmdUnsync() {
  const config = ensurePluginConfig();
  const result = removeZCodeProvider({ config });
  if (!result.removed) {
    console.log(result.message || '没有可删除的供应商配置');
    return;
  }
  console.log(`已从 ZCode 配置中删除 ${result.providerId}`);
  if (result.backup) console.log(`配置备份：${result.backup}`);
}

async function cmdQuota() {
  const res = await adminRequest('/admin/quota', { timeoutMs: 20000 });
  console.log(formatQuotaText(res.quota));
}

async function cmdTest(positional) {
  const config = ensurePluginConfig();
  let modelId = positional[0];
  if (!modelId) {
    try {
      const listing = await adminRequest('/admin/models', { timeoutMs: 20000 });
      const enabled = (listing.models || []).filter((item) => item.enabled);
      modelId = (enabled.find((item) => item.available !== false) || enabled[0])?.id;
    } catch { /* 模型列表读取失败时退回配置里的第一个模型 */ }
    modelId = modelId || config.enabledModels[0] || DEFAULT_ENABLED_MODELS[0];
  }
  const model = getModel(modelId);
  if (!model) throw new Error(`未知模型：${modelId}`);
  const generationConfig = { maxOutputTokens: 1024 };
  if (model.thinkingStyle === 'level') generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  const started = Date.now();
  const res = await adminRequest(`/v1beta/models/${encodeURIComponent(modelId)}:generateContent`, {
    method: 'POST',
    body: {
      contents: [{ role: 'user', parts: [{ text: '只回复 OK 两个字母。' }] }],
      generationConfig,
    },
    timeoutMs: 60000,
  });
  const parts = res?.candidates?.[0]?.content?.parts || [];
  const texts = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
  const tools = parts.map((p) => p.functionCall?.name).filter(Boolean);
  if (/This version of Antigravity is no longer supported/i.test(texts)) {
    throw new Error(`Antigravity 返回了版本不受支持的提示：${texts.slice(0, 300)}`);
  }
  console.log(`模型 ${modelId} 调用成功（${Date.now() - started}ms，finishReason=${res?.candidates?.[0]?.finishReason || '未知'}）`);
  if (texts) console.log(`回复：${texts.slice(0, 300)}`);
  if (tools.length) console.log(`工具调用：${tools.join('、')}`);
}

async function cmdDoctor() {
  const issues = [];
  const config = loadPluginConfig();
  if (!config) issues.push('插件配置 ~/.zcode/antigravity.json 不存在：运行 /agy-login 或 /agy-setup');
  const creds = readJsonSafe(credentialPath(), null);
  if (!creds) issues.push('尚未登录（~/.zcode/antigravity-oauth.json 不存在）：运行 /agy-login');
  else if (creds.expires && creds.expires < Date.now()) issues.push('登录令牌已过期：网关会在下次请求时自动刷新；若刷新失败重新运行 /agy-login');
  const gw = await gatewayStatus();
  if (config && !gw.running) issues.push('本地网关未运行：运行 /agy-status 查看，或 /agy-sync 会自动拉起');
  if (config && gw.running && gw.port !== config.port) issues.push(`网关端口 ${gw.port} 与配置端口 ${config.port} 不一致`);
  const provider = readProviderSyncStatus();
  if (config && !provider.configured) issues.push('ZCode 供应商配置未写入：运行 /agy-sync');
  if (provider.configured && gw.port && provider.baseURL && !providerUrlMatches(provider.baseURL, gw.port)) {
    issues.push(`ZCode 供应商地址 ${provider.baseURL} 与网关端口 ${gw.port} 不一致：运行 /agy-sync`);
  }
  if (config && provider.configured && !provider.apiKeyMatches) {
    issues.push('ZCode 供应商配置里的 apiKey 与插件配置不一致：运行 /agy-sync');
  }
  if (config && !fs.existsSync(zcodeConfigPath()) && !fs.existsSync(zcodeProviderConfigPath())) {
    issues.push('找不到 ZCode 的 v2/provider_config.json（或旧版 config.json）：先安装并运行一次 ZCode');
  }
  if (!issues.length) {
    console.log('检查通过：配置、登录、网关与 ZCode 供应商配置都正常。');
    return;
  }
  console.log('发现以下问题：');
  for (const issue of issues) console.log(`- ${issue}`);
}

function printHelp() {
  console.log(`用法：/agy <子命令> [参数]

斜杠命令：
  /agy-setup         首次向导：登录、选择可用模型、同步供应商配置、测试调用
  /agy-login         登录 / 重新登录（--logout 退出）
  /agy-status        查看登录、网关、供应商配置与额度
  /agy-sync          把启用模型写入 ZCode 供应商配置
  /agy-models        查看或修改启用模型
  /agy-proxy         查看或设置访问 Google 的 HTTP 代理
  /agy-help          显示本帮助
  /agy               通用入口：直接执行下面的子命令

子命令：
  status [--json] [--no-quota]   查看登录、网关、供应商配置与额度
  login [--no-browser] [--wait 秒] [--logout]
                                 Google OAuth 登录（--logout 退出登录）
  sync                           把启用模型写入 ZCode 供应商配置
  unsync                         从 ZCode 配置中删除本插件的供应商
  models [list|available|set|enable|disable|all|gemini]
                                 查看或修改启用模型
  quota                          查看账号额度
  proxy [status|<url>|off]       查看或设置访问 Google 的 HTTP 代理
  test [模型id]                  发一条小请求验证整条调用路径
  doctor                         检查配置与运行状态
  start | stop | restart         启动/停止/重启本地网关
  serve --port <端口>            前台运行网关（内部使用）
`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] || 'help';
  const { positional, flags } = parseFlags(args.slice(1));
  switch (command) {
    case 'serve': {
      let port;
      if (flags.port !== undefined) {
        if (flags.port === true) throw new Error('--port 需要一个 1-65535 的整数');
        const parsed = Number(flags.port);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error('--port 必须是 1-65535 的整数');
        port = parsed;
      } else {
        port = loadPluginConfig()?.port;
      }
      await runGateway({ port });
      return;
    }
    case 'help': case '--help': case '-h':
      printHelp();
      return;
    case 'status':
      await cmdStatus(flags);
      return;
    case 'login':
      await cmdLogin(flags, positional);
      return;
    case 'logout':
      await cmdLogin({ ...flags, logout: true }, positional);
      return;
    case 'models':
      await cmdModels(flags, positional);
      return;
    case 'sync':
      await cmdSync(flags);
      return;
    case 'unsync': case 'remove':
      await cmdUnsync();
      return;
    case 'quota':
      await cmdQuota();
      return;
    case 'proxy':
      await cmdProxy(positional, flags);
      return;
    case 'test':
      await cmdTest(positional);
      return;
    case 'doctor':
      await cmdDoctor();
      return;
    case 'start': case 'ensure': {
      ensurePluginConfig();
      const res = await ensureGateway({ createConfig: true });
      console.log(res.running ? `Antigravity 网关已运行：http://127.0.0.1:${res.port}（pid ${res.pid}）` : 'Antigravity 网关未启动');
      return;
    }
    case 'stop': {
      const res = await stopGateway();
      console.log(res.stopped ? `Antigravity 网关已停止（端口 ${res.port || '未知'}）` : 'Antigravity 网关没有在运行');
      return;
    }
    case 'restart': {
      await stopGateway();
      ensurePluginConfig();
      const res = await ensureGateway({ createConfig: true });
      console.log(`Antigravity 网关已重启：http://127.0.0.1:${res.port}（pid ${res.pid}）`);
      return;
    }
    default:
      throw new Error(`未知命令：${command}（运行 /agy 查看用法）`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
