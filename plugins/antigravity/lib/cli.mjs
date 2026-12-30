#!/usr/bin/env node
// Antigravity 插件命令行入口（命令文档通过 node lib/cli.mjs <子命令> 调用）。

import fs from 'node:fs';
import {
  DEFAULT_ENABLED_MODELS,
  DEFAULT_PROVIDER_ID,
  MANAGED_MARKER,
  ensurePluginConfig,
  loadPluginConfig,
  maskProxyUrl,
  normalizeConfig,
  normalizeProxyUrl,
  sanitizeConfigForDisplay,
  updatePluginConfig,
} from './config.mjs';
import { CLIENT_MODELS, buildDiscoveredModel, getModel, isClaudeModel } from './catalog.mjs';
import {
  getActiveAccount,
  getActiveEnabledModels,
  listAccounts,
  readAccountCache,
  removeAccount,
  renameAccount,
  switchActiveAccount,
  updateAccountEnabledModels,
  validateAlias,
} from './accounts.mjs';
import {
  clearCooldown,
  formatRemainingDuration,
  getCooldownSummary,
  renameCooldownAccount,
} from './cooldown.mjs';
import { clientIdentitySummary, oauthClient } from './auth.mjs';
import {
  adminRequest,
  describeAntigravityProxy,
  ensureGateway,
  gatewayStatus,
  localRequest,
  openBrowser,
  probeProxyConnectivity,
  stopGateway,
  waitForLogin,
} from './daemon.mjs';
import { formatReset, probeUpstreamHealth, remainingPercent } from './antigravity-client.mjs';
import { VERSION, runGateway } from './gateway.mjs';
import {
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

const VALUE_FLAGS = new Set(['account', 'wait', 'port']);

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = args[i + 1];
      if (VALUE_FLAGS.has(key) && next !== undefined && (!next.startsWith('-') || /^-\d/.test(next))) {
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

function parseAccountFlag(flags) {
  if (flags.account === undefined) return '';
  if (flags.account === true || typeof flags.account !== 'string' || !flags.account.trim()) {
    throw new Error('--account 需要一个有效的账号别名，例如 --account work');
  }
  return validateAlias(flags.account);
}

const PROXY_SOURCE_LABELS = {
  config: '配置',
  env: '环境变量',
  auto: '自动探测到本地代理',
  disabled: '已关闭代理',
  direct: '直连',
};

const SOURCE_LABELS = {
  env: '环境变量',
  config: '配置文件',
  default: '内置默认',
};

function formatProxySummary(info) {
  if (info?.source === 'disabled') return '直连（已关闭代理）';
  if (!info?.url) return '直连（未配置、环境变量为空、未探测到本地代理）';
  return `${maskProxyUrl(info.url)}（${PROXY_SOURCE_LABELS[info.source] || info.source}）`;
}

function providerUrlMatches(url, port) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:') return false;
    const hostOk = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const portOk = Number(parsed.port || 80) === Number(port);
    const pathOk = parsed.pathname === '/' || parsed.pathname === '' || parsed.pathname === '/v1beta' || parsed.pathname === '/v1beta/';
    return hostOk && portOk && pathOk;
  } catch {
    return false;
  }
}

function readProviderSyncStatus(configOverride) {
  let config = configOverride;
  if (config === undefined) {
    try { config = loadPluginConfig(); } catch { config = null; }
  }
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

function formatCooldownLines(summary) {
  const lines = [];
  if (!summary) return lines;
  if (summary.account) {
    lines.push(`  [账号级] 剩余 ${summary.account.remainingText || formatRemainingDuration(summary.account.remainingMs)}（${summary.account.category}：${summary.account.reason || '已熔断'}）`);
  }
  const models = summary.models || {};
  for (const [modelId, entry] of Object.entries(models)) {
    lines.push(`  [模型 ${modelId}] 剩余 ${entry.remainingText || formatRemainingDuration(entry.remainingMs)}（${entry.category}：${entry.reason || '限流/额度冷却'}）`);
  }
  return lines;
}

function formatModelQuotaColumns(model) {
  const pct5h = remainingPercent(model.fiveHourRemainingFraction);
  const pctWeekly = remainingPercent(model.weeklyRemainingFraction);
  if (pct5h !== undefined || pctWeekly !== undefined) {
    return `  5小时额度 ${pct5h === undefined ? '—' : `${pct5h}%`}  周额度 ${pctWeekly === undefined ? '—' : `${pctWeekly}%`}`;
  }
  const pctFallback = remainingPercent(model.remainingFraction);
  if (pctFallback !== undefined) return `  剩余额度 ${pctFallback}%`;
  return '';
}

function formatQuotaText(quota) {
  const lines = [];
  if (quota.accountAlias) lines.push(`账号档案：${quota.accountAlias}${quota.email ? `（${quota.email}）` : ''}`);
  if (quota.projectId) lines.push(`项目：${quota.projectId}`);
  if (quota.planLabel) lines.push(`订阅：${quota.planLabel}`);
  if (quota.errors && Object.keys(quota.errors).length) {
    lines.push('');
    lines.push('部分上游查询警告：');
    for (const [name, err] of Object.entries(quota.errors)) {
      lines.push(`  - ${name}（${err.category || 'error'}）：${err.message}`);
    }
  }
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
      const tag = model.source === 'discovered' ? ' [上游发现]' : '';
      lines.push(`  ${model.id}${tag}  ${model.available === false ? '不可用' : '可用'}${formatModelQuotaColumns(model)}`);
    }
  }
  return lines.join('\n');
}

async function cmdStatus(flags) {
  const config = loadPluginConfig();
  let gw = await gatewayStatus();
  const provider = readProviderSyncStatus();
  const active = getActiveAccount();
  const accounts = listAccounts();
  const proxyInfo = await describeAntigravityProxy(config);
  let oauth;
  try {
    oauth = { source: oauthClient(config).source };
  } catch (error) {
    oauth = { source: 'invalid', error: error instanceof Error ? error.message : String(error) };
  }
  const identity = clientIdentitySummary(config);
  const cooldown = active ? getCooldownSummary(active.alias) : { alias: '', account: null, models: {} };
  const enabledModels = getActiveEnabledModels(config);
  let quota;
  let quotaError;
  if (active && gw.running && !flags['no-quota']) {
    try {
      quota = await adminRequest('/admin/quota', { timeoutMs: 15000 });
    } catch (error) {
      quotaError = error.message;
    }
    // quota 期间可能触发旧版网关升级或代理不一致自动重启，统一回读最新网关状态
    gw = await gatewayStatus();
  }
  let daemonProxy = null;
  if (gw.running && config?.apiKey) {
    const rawAdmin = await localRequest(gw.port, '/admin/status', { apiKey: config.apiKey, timeoutMs: 4000 }).catch(() => null);
    daemonProxy = rawAdmin?.status === 200 ? (rawAdmin.body?.gateway?.proxy || null) : null;
  }
  const expectedProxyMasked = maskProxyUrl(proxyInfo.url);
  const proxyMismatch = Boolean(daemonProxy && String(daemonProxy.url || '') !== expectedProxyMasked);
  if (flags.json) {
    console.log(JSON.stringify({
      config: config ? sanitizeConfigForDisplay({ ...config, enabledModels }) : null,
      loggedIn: Boolean(active),
      activeAccount: active?.alias || null,
      credentials: active ? {
        alias: active.alias,
        email: active.email || undefined,
        projectId: active.projectId || undefined,
        expires: active.expires,
      } : null,
      accounts: accounts.map((acc) => ({
        alias: acc.alias,
        active: acc.active,
        email: acc.email,
        projectId: acc.projectId,
        expires: acc.expires,
        enabledModels: acc.enabledModels,
      })),
      oauth,
      clientIdentity: identity,
      cooldown,
      gateway: daemonProxy ? { ...gw, proxy: daemonProxy } : gw,
      proxy: {
        configured: Boolean(config?.proxy),
        source: proxyInfo.source,
        url: expectedProxyMasked,
        ...(daemonProxy ? { gatewayUrl: daemonProxy.url || '', mismatch: proxyMismatch } : {}),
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
    console.log(`  启用模型：${enabledModels.length ? enabledModels.join('、') : '无'}`);
    const oauthLabel = oauth.source === 'invalid' ? `配置无效（${oauth.error}）` : (SOURCE_LABELS[oauth.source] || oauth.source);
    console.log(`  OAuth 来源：${oauthLabel}；客户端标识来源：${SOURCE_LABELS[identity.source] || identity.source}`);
  }
  console.log(`- 代理：${formatProxySummary(proxyInfo)}`);
  if (proxyMismatch) {
    const hint = daemonProxy.dynamic ? '（下次请求会自动刷新，也可运行 /agy restart 立即重载）' : '，请运行 /agy restart 重载';
    console.log(`  注意：运行中网关生效代理（${daemonProxy.url || '直连'}）与当前配置/探测（${expectedProxyMasked || '直连'}）不一致${hint}。`);
  }
  console.log(`- 激活账号：${active ? `${active.alias}（${active.email || '未知邮箱'}，项目 ${active.projectId || '未知'}）` : '未登录'}${accounts.length > 1 ? `（共 ${accounts.length} 个档案，/agy-account list 查看）` : ''}`);
  console.log(`- 本地网关：${gw.running ? `运行中（http://127.0.0.1:${gw.port}，pid ${gw.pid}，v${gw.health?.version || '未知'}）` : '未运行'}`);
  console.log(`- ZCode 供应商配置：${provider.configured ? `已写入（${provider.baseURL || '无地址'}，${provider.modelCount} 个模型）` : '未写入'}`);
  if (provider.configured && gw.port && provider.baseURL && !providerUrlMatches(provider.baseURL, gw.port)) {
    console.log('  注意：供应商地址与当前网关端口不一致，请运行 /agy-sync 更新。');
  }
  const cdLines = formatCooldownLines(cooldown);
  if (cdLines.length) {
    console.log('- 冷却熔断：');
    for (const line of cdLines) console.log(line);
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
      throw new Error(`代理地址无效：${maskProxyUrl(raw)}（只支持 http:// 或 https:// 代理，例如 http://127.0.0.1:7897）`);
    }
  }
  if (!current) ensurePluginConfig();
  const nextConfig = updatePluginConfig({ proxy: nextProxy, proxyMode: nextProxyMode });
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
    const posAlias = (!flags.logout && positional[0] === 'logout') ? positional[1] : positional[0];
    let targetAlias = '';
    if (flags.account !== undefined) {
      targetAlias = parseAccountFlag(flags);
    } else if (posAlias) {
      targetAlias = validateAlias(posAlias);
    }
    const gw = await gatewayStatus();
    let res;
    if (gw.running) {
      try {
        const remote = await adminRequest('/admin/logout', { method: 'POST', body: targetAlias ? { alias: targetAlias } : {} });
        if (!remote || typeof remote.removed !== 'boolean') {
          throw new Error('网关返回了旧版退出响应，未确认账号档案已删除');
        }
        res = remote;
      } catch (error) {
        res = removeAccount(targetAlias, { allowActiveFallback: !targetAlias });
        if (res.removed && res.alias) clearCooldown({ accountAlias: res.alias });
        if (res.removed) {
          console.log(`注意：通知运行中的网关退出失败（${error instanceof Error ? error.message : String(error)}），已更新本地档案，请运行 /agy restart 刷新网关缓存。`);
        }
      }
    } else {
      res = removeAccount(targetAlias, { allowActiveFallback: !targetAlias });
      if (res.removed && res.alias) clearCooldown({ accountAlias: res.alias });
    }
    if (!res?.removed) {
      console.log(targetAlias ? `账号档案 "${targetAlias}" 不存在` : '当前未登录任何 Antigravity 账号');
      return;
    }
    console.log(`已退出 Antigravity 账号档案：${res.alias}${res.email ? `（${res.email}）` : ''}`);
    if (res.active && res.activeChanged) {
      console.log(`当前激活账号已切换为：${res.active}（建议运行 /agy-sync 同步模型列表）`);
    } else if (res.active) {
      console.log(`当前激活账号仍为：${res.active}`);
    }
    return;
  }
  const accountAlias = parseAccountFlag(flags);
  let waitSec = 90;
  if (flags.wait !== undefined) {
    if (flags.wait === true || typeof flags.wait !== 'string' || !flags.wait.trim()) {
      throw new Error('--wait 需要一个秒数，例如 --wait 90');
    }
    waitSec = Number(flags.wait);
    if (!Number.isFinite(waitSec) || waitSec < 0) throw new Error('--wait 必须是大于或等于 0 的秒数');
  }
  ensurePluginConfig();
  const started = await adminRequest('/admin/login/start', {
    method: 'POST',
    body: accountAlias ? { accountAlias } : {},
    timeoutMs: 15000,
  });
  const authUrl = started.authUrl;
  console.log('请在浏览器完成 Google 账号授权：');
  console.log(authUrl);
  if (!flags['no-browser']) {
    const opened = await openBrowser(authUrl);
    if (!opened) console.log('（未能自动打开浏览器，请手动复制上面的链接）');
  }
  const timeoutMs = waitSec > 0 ? waitSec * 1000 : 0;
  if (!timeoutMs) {
    console.log('登录流程已启动，完成授权后运行 /agy-status 或 /agy-sync。');
    return;
  }
  const result = await waitForLogin({ timeoutMs });
  if (result.status === 'completed') {
    const verb = result.action === 'updated' ? '已更新并激活' : '已新建并激活';
    console.log(`登录成功：档案 ${result.alias || '默认'}（${result.email || 'Google 账号'}，项目 ${result.projectId || '未知'}，${verb}）`);
    const provider = readProviderSyncStatus();
    if (!provider.configured) {
      console.log('下一步：运行 /agy-sync 写入 ZCode 供应商配置（或 /agy-setup 一次完成）。');
    } else {
      console.log('下一步：运行 /agy-sync 更新模型列表，然后按需重启 ZCode 使用新配置。');
    }
    return;
  }
  if (result.status === 'failed') throw new Error(result.error || '登录失败');
  console.log('等待授权超时：请在浏览器完成授权；完成后运行 /agy-status 查看结果，再运行 /agy-sync。');
}

async function cmdAccount(flags, positional) {
  const action = positional[0] || 'list';
  if (action === 'list' || action === 'ls') {
    const accounts = listAccounts();
    if (!accounts.length) {
      console.log('当前尚未登录任何 Antigravity 账号档案；运行 /agy-login 或 /agy-account add <别名> 登录。');
      return;
    }
    console.log('Antigravity 账号档案（仅手动切换，不做自动轮换）：');
    for (const acc of accounts) {
      const mark = acc.active ? '* ' : '  ';
      const cd = getCooldownSummary(acc.alias);
      const cdCount = (cd.account ? 1 : 0) + Object.keys(cd.models || {}).length;
      const cdTag = cdCount > 0 ? `  [冷却中: ${cdCount} 项]` : '';
      console.log(`${mark}${acc.alias}  ${acc.email || '未知邮箱'}  项目 ${acc.projectId || '未知'}  启用模型 ${acc.enabledModels.length} 个${cdTag}`);
    }
    console.log('');
    console.log('管理：/agy-account add [别名] | use <别名> | rename <旧> <新> | remove <别名>');
    return;
  }
  if (action === 'add') {
    const alias = positional[1] ? validateAlias(positional[1]) : parseAccountFlag(flags);
    await cmdLogin({ ...flags, ...(alias ? { account: alias } : {}) }, []);
    return;
  }
  if (action === 'use' || action === 'switch') {
    const alias = positional[1];
    if (!alias) throw new Error('用法：/agy-account use <别名>');
    const gw = await gatewayStatus();
    let switched;
    if (gw.running) {
      switched = await adminRequest('/admin/accounts/use', { method: 'POST', body: { alias }, timeoutMs: 10000 });
    } else {
      switched = switchActiveAccount(alias);
    }
    console.log(`已切换激活账号为：${switched.active}${switched.account?.email ? `（${switched.account.email}）` : ''}`);
    // 单供应商跟随激活账号：切号后自动重同步 ZCode 供应商配置
    try {
      await cmdSync({ autoAfterSwitch: true });
    } catch (error) {
      console.log(`注意：账号已切换，但自动同步 ZCode 供应商配置未完成：${error instanceof Error ? error.message : String(error)}`);
      console.log('请排查网络/模型后手动运行 /agy-sync。');
    }
    return;
  }
  if (action === 'rename') {
    const from = positional[1];
    const to = positional[2];
    if (!from || !to) throw new Error('用法：/agy-account rename <旧别名> <新别名>');
    const gw = await gatewayStatus();
    if (gw.running) {
      await adminRequest('/admin/accounts/rename', { method: 'POST', body: { from, to }, timeoutMs: 10000 });
    } else {
      const renamed = renameAccount(from, to);
      renameCooldownAccount(renamed.from, renamed.to);
    }
    console.log(`已将账号档案 "${from}" 重命名为 "${to}"`);
    return;
  }
  if (action === 'remove' || action === 'rm' || action === 'delete') {
    const alias = positional[1];
    if (!alias) throw new Error('用法：/agy-account remove <别名>');
    const gw = await gatewayStatus();
    let removed;
    if (gw.running) {
      removed = await adminRequest('/admin/accounts/remove', { method: 'POST', body: { alias }, timeoutMs: 10000 });
    } else {
      removed = removeAccount(alias, { allowActiveFallback: false });
      if (removed.removed) clearCooldown({ accountAlias: removed.alias });
    }
    if (!removed?.removed) throw new Error(`账号档案 "${alias}" 不存在`);
    console.log(`已删除账号档案：${removed.alias}${removed.email ? `（${removed.email}）` : ''}`);
    if (removed.active && removed.activeChanged) {
      console.log(`当前激活账号已切换为：${removed.active}`);
      try {
        await cmdSync({ autoAfterSwitch: true });
      } catch (error) {
        console.log(`注意：自动同步新激活账号配置失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (removed.active) {
      console.log(`当前激活账号仍为：${removed.active}`);
    } else {
      console.log('当前已无已登录账号（ZCode 供应商配置未删除；如需删除请运行 /agy unsync）。');
    }
    return;
  }
  throw new Error(`未知 account 子操作：${action}（支持 list | add | use | rename | remove）`);
}

async function cmdCooldown(flags, positional) {
  const knownActions = new Set(['status', 'list', 'show', 'clear', 'reset']);
  const firstPos = positional[0];
  let action;
  let modelId = '';
  if (flags.clear) {
    action = 'clear';
    modelId = firstPos && !knownActions.has(firstPos) ? firstPos : (positional[1] || '');
  } else {
    action = firstPos || 'status';
    modelId = positional[1] || '';
  }
  const active = getActiveAccount();
  if (action === 'status' || action === 'list' || action === 'show') {
    const all = Boolean(flags.all) || !active;
    const summary = all ? getCooldownSummary() : getCooldownSummary(active.alias);
    if (all) {
      const entries = Object.values(summary.accounts || {});
      if (!entries.length) {
        console.log('当前所有账号均无活跃冷却熔断。');
        return;
      }
      console.log('当前活跃冷却熔断：');
      for (const item of entries) {
        console.log(`账号 ${item.alias}：`);
        for (const line of formatCooldownLines(item)) console.log(line);
      }
      return;
    }
    const lines = formatCooldownLines(summary);
    if (!lines.length) {
      console.log(`当前激活账号 ${active.alias} 无活跃冷却熔断。`);
      return;
    }
    console.log(`账号 ${active.alias} 冷却熔断：`);
    for (const line of lines) console.log(line);
    console.log('清除：/agy cooldown clear [模型id] [--all]');
    return;
  }
  if (action === 'clear' || action === 'reset') {
    const clearAll = Boolean(flags.all);
    const gw = await gatewayStatus();
    let res;
    if (gw.running) {
      res = await adminRequest('/admin/cooldown/clear', {
        method: 'POST',
        body: { all: clearAll, modelId },
        timeoutMs: 10000,
      });
    } else {
      res = clearCooldown({ accountAlias: clearAll ? '' : (active?.alias || ''), modelId, all: clearAll });
    }
    console.log(`已清除 ${res.cleared || 0} 条冷却熔断记录。`);
    return;
  }
  throw new Error(`未知 cooldown 操作：${action}（用法：/agy cooldown [status|clear [模型id]] [--all]）`);
}

async function cmdModels(flags, positional) {
  const action = positional[0] || 'list';
  const validActions = new Set(['list', 'available', 'set', 'enable', 'disable', 'all', 'gemini']);
  if (!validActions.has(action)) {
    throw new Error(`未知操作：${action}（支持 list | available | set | enable | disable | all | gemini）`);
  }
  if (action === 'set' && positional.length < 2) {
    throw new Error('用法：/agy-models set <模型id...>');
  }
  if ((action === 'enable' || action === 'disable') && !positional[1]) {
    throw new Error(`用法：/agy-models ${action} <模型id>`);
  }
  const query = flags.force ? '?force=1' : '';
  const current = await adminRequest(`/admin/models${query}`, { timeoutMs: 20000 });
  const allCatalog = Array.isArray(current.models) ? current.models : [];
  if (action === 'list' || action === 'available') {
    const onlyAvailable = action === 'available';
    const models = onlyAvailable ? allCatalog.filter((model) => model.available === true) : allCatalog;
    const headerAccount = current.accountAlias ? `（账号 ${current.accountAlias}）` : '';
    console.log(onlyAvailable ? `Antigravity 当前账号可用模型${headerAccount}：` : `Antigravity 模型${headerAccount}：`);
    if (!models.length) console.log('  （没有符合条件的模型）');
    for (const model of models) {
      const status = [
        model.enabled ? '启用' : '停用',
        model.available === false ? '账号不可用' : model.available === true ? '可用' : '可用性未知',
        model.source === 'discovered' ? '上游发现' : '内置',
      ];
      const efforts = model.reasoningEfforts?.length ? ` 思考档位: ${model.reasoningEfforts.join('/')}` : '';
      console.log(`  ${model.id}  [${status.join('，')}]  上下文 ${model.contextWindow}${efforts}${formatModelQuotaColumns(model)}`);
    }
    if (onlyAvailable) {
      const enabledAvailable = models.filter((model) => model.enabled).map((model) => model.id);
      console.log('');
      console.log(`当前已启用的可用模型：${enabledAvailable.join('、') || '无'}`);
    }
    if (current.catalogError) {
      console.log('');
      console.log(`模型目录拉取失败（${current.catalogErrorCategory || 'error'}）：${current.catalogError}`);
    }
    console.log('');
    console.log('修改：/agy-models set <模型id...> | enable <id> | disable <id> | all | gemini');
    return;
  }

  let nextIds;
  const known = new Set(allCatalog.map((m) => m.id));
  for (const m of CLIENT_MODELS) known.add(m.id);
  if (action === 'set') {
    nextIds = positional.slice(1);
    if (!nextIds.length) throw new Error('用法：/agy-models set <模型id...>');
  } else if (action === 'enable' || action === 'disable') {
    const id = positional[1];
    if (!id) throw new Error(`用法：/agy-models ${action} <模型id>`);
    const enabled = new Set(current.enabledModels || []);
    if (action === 'disable' && !known.has(id) && !enabled.has(id)) {
      throw new Error(`未知模型：${id}（运行 /agy-models list 查看当前可用及上游发现的模型 id）`);
    }
    if (action === 'enable') enabled.add(id); else enabled.delete(id);
    nextIds = [...enabled];
  } else if (action === 'all') {
    nextIds = allCatalog.map((m) => m.id);
  } else if (action === 'gemini') {
    nextIds = DEFAULT_ENABLED_MODELS.slice();
  } else {
    throw new Error(`未知操作：${action}`);
  }
  // set / enable 把未知模型校验交由 POST /admin/models 执行，以便网关先绕过 30 分钟缓存强制拉取最新上游目录
  const updated = await adminRequest('/admin/models', { method: 'POST', body: { enabledModels: nextIds }, timeoutMs: 20000 });
  console.log(`已更新启用模型：${updated.enabledModels.join('、') || '（空）'}`);
  console.log('下一步：运行 /agy-sync 把模型列表写入 ZCode。');
}

async function cmdSync(flags = {}) {
  ensurePluginConfig();
  const current = await adminRequest('/admin/models', { timeoutMs: 20000 });
  const config = ensurePluginConfig();
  const allCatalog = Array.isArray(current.models) ? current.models : [];
  const byId = new Map(allCatalog.map((m) => [m.id, m]));
  const activeEnabled = Array.isArray(current.enabledModels) ? current.enabledModels : getActiveEnabledModels(config);
  const warnings = [];
  const selected = [];
  if (current.catalogError) {
    warnings.push(`上游模型目录实时拉取失败（${current.catalogErrorCategory || 'error'}）：${current.catalogError}；暂按本地缓存/已启用列表同步`);
  }
  for (const id of activeEnabled) {
    const info = byId.get(id);
    if (!info) {
      const builtin = getModel(id);
      if (builtin) {
        selected.push(builtin);
      } else {
        warnings.push(`未识别的模型 ${id}，已跳过`);
      }
      continue;
    }
    if (info.available === false) {
      warnings.push(`当前账号没有模型 ${id}，已跳过`);
      continue;
    }
    const meta = getModel(id, allCatalog) || buildDiscoveredModel(id, info);
    selected.push(meta);
  }
  // 切号自动同步时，若新号原勾选列表全不可用，回退到新号实际可用的默认模型并落盘保存
  if (!selected.length && flags.autoAfterSwitch) {
    const availableModels = allCatalog.filter((m) => m.available === true);
    const defaultAvail = DEFAULT_ENABLED_MODELS.filter((id) => availableModels.some((m) => m.id === id));
    const fallbackIds = defaultAvail.length ? defaultAvail : availableModels.slice(0, 4).map((m) => m.id);
    for (const id of fallbackIds) {
      const info = byId.get(id);
      const meta = getModel(id, allCatalog) || (info ? buildDiscoveredModel(id, info) : undefined);
      if (meta) selected.push(meta);
    }
    if (selected.length) {
      const persistedIds = selected.map((m) => m.id);
      try {
        await adminRequest('/admin/models', { method: 'POST', body: { enabledModels: persistedIds }, timeoutMs: 10000 });
      } catch {
        try { updateAccountEnabledModels(current.accountAlias || '', persistedIds); } catch { /* ignore */ }
      }
      warnings.push(`新激活账号原启用模型均不可用，已自动更新为可用模型：${persistedIds.join('、')}`);
    }
  }
  if (!selected.length) {
    throw new Error(`没有可写入的启用模型（${activeEnabled.join('、') || '空'}）。先运行 /agy-models available 查看可用模型，再 /agy-models set 选择。`);
  }
  const result = syncZCodeProvider({ config, models: selected });
  if (config.managedProviderId !== config.providerId) {
    updatePluginConfig({ managedProviderId: config.providerId });
  }
  for (const warning of warnings) console.log(`注意：${warning}`);
  console.log(`已写入 ZCode 供应商：${result.providerName}（${result.providerId}）`);
  if (current.accountAlias) console.log(`绑定激活账号：${current.accountAlias}`);
  console.log(`接口地址：${result.apiBaseURL || result.baseURL}`);
  console.log(`模型：${result.models.join('、')}`);
  if (result.backup) console.log(`配置备份：${result.backup}`);
  if (!result.changed) console.log('配置无变化。');
  console.log('提示：完全退出并重新打开 ZCode 后，在模型选择里选择 Google Antigravity 下的模型；若模型列表已自动刷新则无需重启。');
}

async function cmdUnsync() {
  const config = loadPluginConfig() || normalizeConfig({});
  const result = removeZCodeProvider({ config });
  if (!result.removed) {
    console.log(result.message || '没有可删除的供应商配置');
    return;
  }
  console.log(`已从 ZCode 配置中删除 ${result.providerId}`);
  if (result.backup) console.log(`配置备份：${result.backup}`);
}

async function cmdQuota(flags = {}) {
  const query = flags.force ? '?force=1' : '';
  const res = await adminRequest(`/admin/quota${query}`, { timeoutMs: 20000 });
  console.log(formatQuotaText(res.quota));
}

async function cmdTest(positional, flags = {}) {
  const config = ensurePluginConfig();
  let modelId = positional[0];
  let catalogModels = [];
  try {
    const listing = await adminRequest('/admin/models', { timeoutMs: 20000 });
    catalogModels = listing.models || [];
    if (!modelId) {
      const enabled = catalogModels.filter((item) => item.enabled);
      modelId = (enabled.find((item) => item.available !== false) || enabled[0])?.id;
    }
  } catch { /* 模型列表读取失败时退回配置里的第一个模型 */ }
  const activeEnabled = getActiveEnabledModels(config);
  modelId = modelId || activeEnabled[0] || DEFAULT_ENABLED_MODELS[0];
  const active = getActiveAccount();
  const cached = active ? readAccountCache(active.alias) : null;
  const discovered = [...catalogModels, ...(cached?.discoveredModels || [])];
  const model = getModel(modelId, discovered) || (activeEnabled.includes(modelId) ? buildDiscoveredModel(modelId, {}) : undefined);
  if (!model) throw new Error(`未知模型：${modelId}`);

  const isBudgetThinking = model.thinkingStyle === 'budget';
  const generationConfig = { maxOutputTokens: isBudgetThinking ? 8192 : 2048 };
  if (isBudgetThinking) {
    // 显式指定低预算 2048，避免仅支持 high 档位的 Claude 4.6 把预算钳制到 8191 只剩 1 个输出 token
    generationConfig.thinkingConfig = { thinkingBudget: 2048 };
  } else if (model.thinkingStyle === 'level') {
    generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  }

  const started = Date.now();
  const callTestGenerate = async (body) => {
    try {
      return await adminRequest(`/v1beta/models/${encodeURIComponent(modelId)}:generateContent`, {
        method: 'POST',
        body,
        timeoutMs: 60000,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`测试模型 ${modelId} 失败：${msg}`);
    }
  };
  if (!flags.tools) {
    const res = await callTestGenerate({
      contents: [{ role: 'user', parts: [{ text: '只回复 OK 两个字母。' }] }],
      generationConfig,
    });
    const parts = res?.candidates?.[0]?.content?.parts || [];
    const texts = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
    const tools = parts.map((p) => p.functionCall?.name).filter(Boolean);
    if (/This version of Antigravity is no longer supported/i.test(texts)) {
      throw new Error(`测试模型 ${modelId} 失败：Antigravity 返回了版本不受支持的提示：${texts.slice(0, 300)}`);
    }
    console.log(`模型 ${modelId} 调用成功（${Date.now() - started}ms，finishReason=${res?.candidates?.[0]?.finishReason || '未知'}）`);
    if (texts) console.log(`回复：${texts.slice(0, 300)}`);
    if (tools.length) console.log(`工具调用：${tools.join('、')}`);
    return;
  }

  // --tools：真实两轮工具调用 + functionResponse 回环验证（防 Role 'function' 等多轮协议回归）
  const toolsDef = [{
    functionDeclarations: [{
      name: 'echo_probe',
      description: 'Return the provided probe token to verify tool roundtrip.',
      parameters: {
        type: 'object',
        properties: { token: { type: 'string', description: 'Token string to echo back' } },
        required: ['token'],
      },
    }],
  }];
  const isClaude = isClaudeModel(modelId);
  const firstTurnContents = [
    {
      role: 'user',
      parts: [{
        text: isClaude
          ? '必须立即调用 echo_probe 工具，参数 token 传 "ping"，不要直接输出文本回答。'
          : '请调用 echo_probe 工具，参数 token 传 "ping"。',
      }],
    },
  ];
  // Antigravity 上的 Claude 思考模型（如 claude-opus-5-5-high）拒绝 tool_choice=any/tool，改用 VALIDATED 模式测试真实思考+工具回环
  const turn1ToolConfig = isClaude
    ? { functionCallingConfig: { mode: 'VALIDATED' } }
    : { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['echo_probe'] } };
  const turn1 = await callTestGenerate({
    contents: firstTurnContents,
    tools: toolsDef,
    toolConfig: turn1ToolConfig,
    generationConfig,
  });
  const turn1Parts = turn1?.candidates?.[0]?.content?.parts || [];
  const turn1Texts = turn1Parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
  if (/This version of Antigravity is no longer supported/i.test(turn1Texts)) {
    throw new Error(`测试模型 ${modelId} 失败：Antigravity 返回了版本不受支持的提示：${turn1Texts.slice(0, 300)}`);
  }
  const fcParts = turn1Parts.filter((p) => isRecord(p?.functionCall));
  if (!fcParts.length) {
    throw new Error(`测试模型 ${modelId} 失败：工具回环第 1 轮未返回 functionCall（finishReason=${turn1?.candidates?.[0]?.finishReason || '未知'}）`);
  }
  const responseParts = fcParts.map((part) => {
    const fc = part.functionCall;
    return {
      functionResponse: {
        ...(fc.id ? { id: fc.id } : {}),
        name: fc.name || 'echo_probe',
        response: { result: 'pong' },
      },
    };
  });
  const secondTurnContents = [
    ...firstTurnContents,
    { role: 'model', parts: turn1Parts },
    { role: 'user', parts: responseParts },
  ];
  // 若 Claude 在 Turn 1 未产生带合法签名的非空 thinking 块，Turn 2 不强开 thinkingConfig
  const hasSignedClaudeThought = turn1Parts.some((p) => {
    if (p?.thought !== true) return false;
    if (typeof p.text !== 'string' || !p.text.trim()) return false;
    const sig = String(p.thoughtSignature || p.thought_signature || '').trim();
    return Boolean(sig) && sig !== 'skip_thought_signature_validator';
  });
  const turn2GenConfig = (isClaude && !hasSignedClaudeThought)
    ? { maxOutputTokens: generationConfig.maxOutputTokens }
    : generationConfig;
  const turn2 = await callTestGenerate({
    contents: secondTurnContents,
    tools: toolsDef,
    generationConfig: turn2GenConfig,
  });
  const turn2Parts = turn2?.candidates?.[0]?.content?.parts || [];
  const texts = turn2Parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
  if (/This version of Antigravity is no longer supported/i.test(texts)) {
    throw new Error(`测试模型 ${modelId} 失败：Antigravity 返回了版本不受支持的提示：${texts.slice(0, 300)}`);
  }
  const calledNames = fcParts.map((p) => p.functionCall.name).filter(Boolean).join('、');
  console.log(`模型 ${modelId} 工具调用两轮回环成功（${Date.now() - started}ms，调用=${calledNames}，finishReason=${turn2?.candidates?.[0]?.finishReason || '未知'}）`);
  if (texts) console.log(`最终回复：${texts.slice(0, 300)}`);
}

async function cmdDoctor(flags = {}) {
  const offline = Boolean(flags.offline);
  const checks = [];
  const add = (status, name, detail) => checks.push({ status, name, detail });

  // 1. 插件配置
  let config = null;
  try {
    config = loadPluginConfig();
    if (!config) {
      add('FAIL', '插件配置', '~/.zcode/antigravity.json 不存在：运行 /agy-setup 或 /agy-login');
    } else {
      const oauth = oauthClient(config);
      const id = clientIdentitySummary(config);
      add('PASS', '插件配置', `端口 ${config.port}，OAuth=${SOURCE_LABELS[oauth.source]}，客户端标识=${SOURCE_LABELS[id.source]}`);
    }
  } catch (error) {
    add('FAIL', '插件配置', error instanceof Error ? error.message : String(error));
  }

  // 2. 代理配置与连通性
  const proxyInfo = await describeAntigravityProxy(config);
  if (offline) {
    add('PASS', '网络代理', `${formatProxySummary(proxyInfo)}（--offline 已跳过连通探测）`);
  } else if (!proxyInfo.url) {
    add('PASS', '网络代理', formatProxySummary(proxyInfo));
  } else {
    const probe = await probeProxyConnectivity(proxyInfo.url, 1500);
    if (probe.ok) {
      add('PASS', '网络代理', `${formatProxySummary(proxyInfo)} 可达（${probe.ms}ms）`);
    } else {
      add('FAIL', '网络代理', `${formatProxySummary(proxyInfo)} 无法连接（${probe.error || '端口拒绝/超时'}）；请启动代理或运行 /agy-proxy 调整`);
    }
  }

  // 3. 账号档案与凭据
  let active = null;
  let accounts = [];
  try {
    active = getActiveAccount();
    accounts = listAccounts();
    if (!active) {
      add('FAIL', '账号档案', '尚未登录任何账号：运行 /agy-login');
    } else if (active.expires && active.expires < Date.now()) {
      add('WARN', '账号档案', `激活档案 ${active.alias}（${active.email || '未知邮箱'}，共 ${accounts.length} 个档案）访问令牌已过期，将在下次请求自动刷新`);
    } else {
      add('PASS', '账号档案', `激活档案 ${active.alias}（${active.email || '未知邮箱'}，项目 ${active.projectId || '未知'}，共 ${accounts.length} 个档案）`);
    }
  } catch (error) {
    add('FAIL', '账号档案', error instanceof Error ? error.message : String(error));
  }

  // 4. 冷却熔断状态
  if (active) {
    const cd = getCooldownSummary(active.alias);
    const cdLines = formatCooldownLines(cd);
    if (cdLines.length) {
      add('WARN', '冷却熔断', `存在 ${cdLines.length} 项活跃冷却（运行 /agy cooldown status 查看，/agy cooldown clear 清除）`);
    } else {
      add('PASS', '冷却熔断', '无活跃冷却记录');
    }
  }

  // 5. 本地网关
  const gw = await gatewayStatus();
  let daemonProxy = null;
  if (!config) {
    add('WARN', '本地网关', '配置未初始化或损坏，跳过');
  } else if (!gw.running) {
    add('WARN', '本地网关', '未运行：运行 /agy start 或 /agy-sync 自动拉起');
  } else if (gw.port !== config.port) {
    add('FAIL', '本地网关', `网关端口 ${gw.port} 与配置端口 ${config.port} 不一致，请运行 /agy restart`);
  } else if (gw.health?.version && gw.health.version !== VERSION) {
    add('WARN', '本地网关', `运行中（http://127.0.0.1:${gw.port}，pid ${gw.pid}），但运行版本 v${gw.health.version} 与当前版本 v${VERSION} 不一致，建议运行 /agy restart`);
  } else {
    add('PASS', '本地网关', `运行中（http://127.0.0.1:${gw.port}，pid ${gw.pid}，v${gw.health?.version || VERSION}）`);
  }
  if (gw.running && config?.apiKey) {
    // 体检保持只读，直接查询运行中网关，不触发自动重启副作用
    const rawAdmin = await localRequest(gw.port, '/admin/status', { apiKey: config.apiKey, timeoutMs: 4000 }).catch(() => null);
    daemonProxy = rawAdmin?.status === 200 ? (rawAdmin.body?.gateway?.proxy || null) : null;
    if (daemonProxy) {
      const expectedMasked = maskProxyUrl(proxyInfo.url);
      if (daemonProxy.url !== expectedMasked) {
        add('WARN', '网关生效代理', `运行中网关代理（${daemonProxy.url || '直连'}）与当前配置（${expectedMasked || '直连'}）不一致，建议运行 /agy restart`);
      }
    }
  }

  // 6. 上游端到端连通（非 --offline 且代理正常且已登录）
  const proxyFailed = checks.some((c) => c.name === '网络代理' && c.status === 'FAIL');
  if (offline) {
    add('PASS', '上游连通', '已通过 --offline 跳过');
  } else if (!active) {
    add('WARN', '上游连通', '未登录账号，跳过');
  } else if (proxyFailed) {
    add('FAIL', '上游连通', '已跳过（请先修复代理连接失败）');
  } else {
    // 将插件生效代理临时注入当前进程环境，与守护进程保持一致
    const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
    const savedEnv = Object.fromEntries(proxyKeys.map((k) => [k, process.env[k]]));
    if (proxyInfo.url) {
      for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
        process.env[k] = proxyInfo.url;
      }
      process.env.NO_PROXY = '127.0.0.1,localhost,::1';
      process.env.no_proxy = '127.0.0.1,localhost,::1';
    } else {
      for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
        delete process.env[k];
      }
    }
    try {
      const probe = await probeUpstreamHealth({ accountAlias: active.alias });
      if (!probe.auth.ok) {
        add('FAIL', '上游认证', `${probe.auth.error}（${probe.auth.category || 'auth_error'}）`);
      } else {
        add('PASS', '上游认证', `令牌可用（${probe.auth.ms}ms，项目 ${probe.auth.projectId}）`);
        if (probe.loadCodeAssist.ok) {
          add('PASS', '上游 loadCodeAssist', `可达（${probe.loadCodeAssist.ms}ms${probe.loadCodeAssist.planLabel ? `，订阅 ${probe.loadCodeAssist.planLabel}` : ''}）`);
        } else {
          add('WARN', '上游 loadCodeAssist', `${probe.loadCodeAssist.error}（${probe.loadCodeAssist.category || 'error'}）`);
        }
        if (probe.availableModels.ok) {
          add('PASS', '上游模型目录', `可达（${probe.availableModels.ms}ms，可用 ${probe.availableModels.availableCount} 个，上游新发现 ${probe.availableModels.discoveredCount} 个）`);
        } else {
          add('FAIL', '上游模型目录', `${probe.availableModels.error}（${probe.availableModels.category || 'error'}）`);
        }
      }
    } finally {
      for (const k of proxyKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  }

  // 7. ZCode 供应商配置一致性
  const provider = readProviderSyncStatus(config);
  const expectedPort = gw.running && gw.port ? gw.port : config?.port;
  if (config && !fs.existsSync(zcodeConfigPath()) && !fs.existsSync(zcodeProviderConfigPath())) {
    add('WARN', 'ZCode 供应商', `找不到 ${zcodeProviderConfigPath()}（或旧版 ${zcodeConfigPath()}）：先安装并运行一次 ZCode`);
  } else if (config && !provider.configured) {
    add('WARN', 'ZCode 供应商', '尚未写入：运行 /agy-sync');
  } else if (!config && provider.configured) {
    add('WARN', 'ZCode 供应商', `插件配置未初始化，但 ZCode 已存在同名供应商（${provider.providerId}）`);
  } else if (config && provider.configured && !provider.managed) {
    add('WARN', 'ZCode 供应商', `ZCode 存在同名供应商（${provider.providerId}），但无法确认归属本插件`);
  } else if (config && provider.configured && expectedPort && provider.baseURL && !providerUrlMatches(provider.baseURL, expectedPort)) {
    add('FAIL', 'ZCode 供应商', `供应商地址 ${provider.baseURL} 与期望端口 ${expectedPort} 不一致：运行 /agy-sync`);
  } else if (config && provider.configured && !provider.apiKeyMatches) {
    add('FAIL', 'ZCode 供应商', '供应商配置里的 apiKey 与插件配置不一致：运行 /agy-sync');
  } else if (config && provider.configured) {
    add('PASS', 'ZCode 供应商', `已同步（${provider.baseURL}，${provider.modelCount} 个模型）`);
  }

  let passCount = 0;
  let warnCount = 0;
  let failCount = 0;
  for (const item of checks) {
    if (item.status === 'PASS') passCount += 1;
    else if (item.status === 'WARN') warnCount += 1;
    else failCount += 1;
    console.log(`[${item.status}] ${item.name}：${item.detail}`);
  }
  console.log('');
  console.log(`体检汇总：PASS=${passCount} WARN=${warnCount} FAIL=${failCount}`);
  if (failCount > 0) process.exitCode = 1;
}

function printHelp() {
  console.log(`用法：/agy <子命令> [参数]

斜杠命令：
  /agy-setup         首次向导：登录、选择可用模型、同步供应商配置、测试调用
  /agy-login         登录 / 重新登录（--account <别名> 指定档案，--logout 退出）
  /agy-account       多账号档案管理（list / add / use / rename / remove，手动切换不自动轮换）
  /agy-status        查看激活账号、本地网关、冷却状态、供应商配置与额度
  /agy-sync          把当前账号启用模型写入 ZCode 供应商配置
  /agy-models        查看或修改启用模型（支持内置模型与上游动态发现模型）
  /agy-proxy         查看或设置访问 Google 的 HTTP 代理
  /agy-help          显示本帮助
  /agy               通用入口：直接执行下面的子命令

子命令：
  status [--json] [--no-quota]   查看状态与额度（--json 已强制脱敏密钥）
  login [--account <别名>] [--no-browser] [--wait 秒] [--logout]
                                 Google OAuth 登录（按邮箱自动匹配档案，不误覆盖其他号）
  logout [--account <别名>]      退出激活账号（或指定档案）
  account [list|add|use|rename|remove]
                                 管理多账号档案（切号自动重同步 ZCode 供应商）
  cooldown [status|clear [模型id]] [--all]
                                 查看或手动清除冷却熔断记录
  sync                           把当前激活账号的启用模型写入 ZCode 供应商配置
  unsync                         从 ZCode 配置中删除本插件的供应商
  models [list|available|set|enable|disable|all|gemini] [--force]
                                 查看或修改启用模型（混合目录）
  quota [--force]                查看账号额度
  proxy [status|<url>|off]       查看或设置访问 Google 的 HTTP 代理
  test [模型id] [--tools]        发小请求验证（--tools 测两轮工具调用回环）
  doctor [--offline]             分层端到端体检（--offline 跳过代理与上游探测）
  start | stop | restart         启动/停止/重启本地网关
  serve --port <端口>            前台运行网关（内部使用）
`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] || 'help';
  const { positional, flags } = parseFlags(args.slice(1));
  if (flags.help) {
    printHelp();
    return;
  }
  switch (command) {
    case 'serve': {
      let port;
      if (flags.port !== undefined) {
        if (flags.port === true || typeof flags.port !== 'string' || !flags.port.trim()) {
          throw new Error('--port 需要一个 1-65535 的整数');
        }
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
    case 'account': case 'accounts':
      await cmdAccount(flags, positional);
      return;
    case 'cooldown':
      await cmdCooldown(flags, positional);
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
      await cmdQuota(flags);
      return;
    case 'proxy':
      await cmdProxy(positional, flags);
      return;
    case 'test':
      await cmdTest(positional, flags);
      return;
    case 'doctor':
      await cmdDoctor(flags);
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
