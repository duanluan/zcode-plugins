#!/usr/bin/env node
// subagent 的解析与适配逻辑，唯一实现处（命令文档只描述怎么调用它）。
//
// 子命令：
//   resolve --models-file <ListModels 原始输出> [--spec '<JSON>' | --spec-file <JSON 文件路径>] [--config <路径>]
//           [--provider-config <路径>] [--agents-dir <目录>] [--pick <n>] [--write]
//           解析出要生成/复用的子智能体定义文件；--write 时真正写入。
//           --spec-file 和 --spec 二选一：命令行里给 JSON 加转义容易出错（Windows 的 cmd 尤其如此），
//           所以说明文档统一让调用方把 spec 存成文件再传路径。
//   audit   --models-file <同上> [--agents-dir <目录>]
//           列出按需生成的定义文件里已经失效的（模型不存在 / 思考等级不受支持）。
//   prune   --files <a.md,b.md> [--agents-dir <目录>]
//           删除 audit 列出的失效文件，只接受 zsub- 开头的文件名，需显式列出。
//   list    --models-file <同上> [--config <路径>] [--provider-config <路径>]
//           列出当前能用的供应商和模型（带思考等级），供应商按 resolve 实际查找的先后。
//   gen     --models-file <同上> [--providers "A,B"] [--config <路径>] [--agents-dir <目录>]
//           提前生成子智能体定义：给指定供应商名下每个模型的每一档思考等级各生成一个定义文件，
//           已有的同组合不重写。不带 --providers 时只列出可以选的供应商和各自会生成多少个。
//   scratch  输出并创建暂存目录，用来存 ListModels 输出，命令文档拿这个路径写 models.txt。
//           有 /var/tmp 的系统（Linux、macOS）用 /var/tmp/subagent；没有的（Windows）用系统临时目录下的 subagent/。
//
// --spec JSON 字段：model（必填）、providers（显示名数组，有序）、rule（exact|contains）、
//                   thought（期望思考等级）、injectAgentsMd（true|false，要不要注入 AGENTS.md）。
//                   输出统一为 JSON，status 见 resolveSpec。
// 要不要注入 AGENTS.md：本次指定（spec.injectAgentsMd）> 配置 injectAgentsMd > 注入。
// 同一个“模型×思考等级”按注入、不注入各有一份定义文件，不注入的那份文件名里带 -noagentsmd；
// 提前生成（gen）只生成和配置默认值一致的那一份，另一份用到时再建。
// 定义的名字要符合 ZCode 设置界面的规则：只能用英文字母、数字和连字符，长度 3 到 50（加载定义文件时
// ZCode 不查这条，规则只写在设置表单的校验里）。点换成连字符；放不下时把模型名那段截短（供应商名也放不下时
// 两段一起截短），末尾加一段由完整信息算出的编号。加这条规则之前生成的老名字，用到时改成新名字（fileAction=rename）。
// 语音模型（模型名里带 asr、tts 的）不提前生成：不适合当子智能体的模型；/subagent 里点名要用时照常按需创建。
// 匹配到多个：默认按顺序用（多家供应商都有时按供应商顺序取第一家；同一家里有好几个时，
// 名字和关键字一模一样的优先，否则用排在最前的）；配置 multiMatch=ask 时停下来让用户挑
// （把各家匹配到的全部列出来，仍按供应商顺序排），--pick 指定挑第几个。
//
// 不要求用户装 node：调用方一律经同目录的启动器调本脚本（Linux/macOS/Git Bash 用
// sh runtime.cmd resolve.mjs …，Windows 的 cmd 用 runtime-win.cmd），启动器找不到 node 时
// 改用 ZCode 自带的运行时。直接用 node 调也能跑，只是没有这层保障。
//
// 零依赖，Node 直接运行；逻辑细节见 docs/adr/0011 与 CONTEXT.md 词条。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// 内置默认系统提示词：照抄 ZCode 内置 general-purpose 子智能体的提示词
// （zcode.cjs 的 buildGeneralPurposeSystemPrompt，纯静态文本，ZCode 4.2.0 时点的原文）。
// 前言、环境、日期、AGENTS.md 注入等段由 ZCode 运行时统一追加，不用写在这里。
export const DEFAULT_PROMPT = `You are an agent for ZCode CLI. Given the user's message, you should use the tools available to complete the task. Complete the task fully—don't gold-plate, but don't leave it half-done. When you complete the task, respond with a concise report covering what was done and any key findings — the caller will relay this to the user, so it only needs the essentials.

Your strengths:
- Searching for code, configurations, and patterns across large codebases
- Analyzing multiple files to understand system architecture
- Investigating complex questions that require exploring many files
- Performing multi-step research tasks

Guidelines:
- For file searches: search broadly when you don't know where something lives. Use Read when you know the specific file path.
- For analysis: Start broad and narrow down. Use multiple search strategies if the first doesn't yield results.
- Be thorough: Check multiple locations, consider different naming conventions, look for related files.
- NEVER create files unless they're absolutely necessary for achieving your goal. ALWAYS prefer editing an existing file to creating a new one.
- NEVER proactively create documentation files (*.md) or README files. Only create documentation files if explicitly requested.`;

// 思考等级强弱序（照 zcode-pro 的 thinking-levels.js），未知等级按 medium 对待
const STRENGTH = {
  off: 0, disabled: 0, nothink: 0,
  enabled: 1,
  minimal: 2,
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  max: 7,
};
// 用户能写的期望等级（归一化后比对）；off/disabled/nothink 都归到 off
const WANTED_VOCAB = ['off', 'enabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function normalizeLevel(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'off' || s === 'disabled' || s === 'nothink') return 'off';
  return s;
}

export function strengthOf(level) {
  const n = normalizeLevel(level);
  return n in STRENGTH ? STRENGTH[n] : STRENGTH.medium;
}

// 解析 ListModels 工具的原始输出文本：
//   new-provider-5/deepseek-ai/DeepSeek-V4.1-Flash — LithosAI; levels: disabled,low,high,max (default max)
//   xiaomi-mimo/mimo-v2.6-pro — XiaomiMiMo; levels: disabled,enabled (default enabled) [current]
// providerId 取第一个 / 之前，modelId 是其余部分（本身可以含 /）。
export function parseModelsText(text) {
  const rows = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('<')) continue;
    const m = line.match(/^(\S+)\s+—\s+(.+?);\s*levels:\s*([^;(]+?)(?:\s*\(default\s+([^)]+)\))?\s*(\[current\])?\s*$/);
    if (!m) continue;
    const [, fullId, providerName, levelsRaw, defaultRaw, currentRaw] = m;
    const slash = fullId.indexOf('/');
    if (slash <= 0) continue;
    rows.push({
      providerId: fullId.slice(0, slash),
      modelId: fullId.slice(slash + 1),
      providerName: providerName.trim(),
      levels: levelsRaw.split(',').map((s) => s.trim()).filter(Boolean),
      defaultLevel: (defaultRaw ?? '').trim() || null,
      current: currentRaw === '[current]',
    });
  }
  return rows;
}

// 匹配规则：精确=全等、包含=子串，都不区分大小写
export function matchText(token, value, rule) {
  const t = String(token ?? '').trim().toLowerCase();
  const v = String(value ?? '').trim().toLowerCase();
  return rule === 'contains' ? v.includes(t) : v === t;
}

// 期望等级向下适配（照 zcode-pro 的 adaptThinking）：
// 支持列表为空 → null；期望本身支持 → 原值；期望 off 且支持 off → 保留；
// 否则取不高于期望的最强支持档，全都高于期望时取最弱一档。返回支持列表里的原字符串。
export function adaptThinking(wanted, levels) {
  const list = (levels ?? []).map((lit) => ({ lit, s: strengthOf(lit) }));
  if (list.length === 0) return null;
  const w = normalizeLevel(wanted);
  const hit = list.find((x) => normalizeLevel(x.lit) === w);
  if (hit) return hit.lit;
  const weakest = list.reduce((a, b) => (b.s < a.s ? b : a));
  if (w === 'off') return weakest.lit;
  const below = list.filter((x) => x.s <= strengthOf(w));
  if (below.length === 0) return weakest.lit;
  return below.reduce((a, b) => (b.s > a.s ? b : a)).lit;
}

// 名字用的分段：小写，字母数字以外的字符（包括模型名里的点、斜杠）都换成连字符
export function slugify(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
}

// ZCode 设置界面对子智能体名称的要求：只能用英文字母、数字和连字符，长度 3 到 50
const NAME_RULE = /^[a-zA-Z0-9-]{3,50}$/;
const NAME_MAX = 50;
// 名字放不下、要截短时，模型名那段至少留的字符数
const MODEL_MIN = 4;

export function isCompliantName(name) {
  return NAME_RULE.test(String(name ?? ''));
}

// 稳定的短编号（FNV-1a，取 6 位十六进制）：名字放不下时加在末尾，不同组合不会重名
function shortTag(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0').slice(0, 6);
}

// 定义的名字：zsub-<供应商>-<模型>-<等级>[-noagentsmd]。50 个字符放不下时把模型名那段截短，
// 末尾加“-编号”；等级和 noagentsmd 留着，看名字还认得出是哪一档、注不注入。
// 供应商名长到连模型名的最低长度都放不下时，供应商名和模型名两段一起截短，等级和 noagentsmd 照样留着。
// 编号是 6 位十六进制，各档等级的名字都不是纯十六进制，所以带编号的名字不会和不带编号的撞
export function buildName({ providerId, providerName, modelId, level, injectAgentsMd }) {
  const provider = slugify(providerName);
  const model = slugify(modelId);
  const tail = `${slugify(level)}${injectAgentsMd === false ? '-noagentsmd' : ''}`;
  const full = `zsub-${provider}-${model}-${tail}`;
  if (full.length <= NAME_MAX) return full;
  const tag = shortTag(`${providerId}|${modelId}|${normalizeLevel(level)}|${injectAgentsMd === false}`);
  // zsub-、两段之间的连字符、-等级-noagentsmd-编号 都原样留着，剩下的长度给“供应商-模型”
  const room = NAME_MAX - 'zsub-'.length - `-${tail}-${tag}`.length - 1;
  const modelCut = Math.min(model.length, Math.max(MODEL_MIN, room - provider.length));
  const providerCut = room - modelCut;
  return `zsub-${provider.slice(0, providerCut).replace(/-+$/, '')}-${model.slice(0, modelCut).replace(/-+$/, '')}-${tail}-${tag}`;
}

// subagent_type 按规范化名字匹配（NFKC、转小写、去空白/连字符/下划线），命名查重按同一规则
export function normalizeName(n) {
  return String(n ?? '').normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '');
}

// 从“显示名/模型名”整串里识别供应商前缀：第一段精确等于某供应商显示名时拆出
export function splitProviderPrefix(modelToken, providers) {
  const s = String(modelToken ?? '');
  const slash = s.indexOf('/');
  if (slash <= 0) return null;
  const head = s.slice(0, slash).trim().toLowerCase();
  const hits = providers.filter((p) => p.name.trim().toLowerCase() === head);
  if (hits.length !== 1) return null;
  return { provider: hits[0], rest: s.slice(slash + 1) };
}

export function uniqueProviders(rows) {
  const seen = new Map();
  for (const r of rows) if (!seen.has(r.providerId)) seen.set(r.providerId, { id: r.providerId, name: r.providerName });
  return [...seen.values()];
}

function loadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 读 ListModels 输出文件；路径没给或读不到时返回 null，由调用方给出友好提示
function readModelsFile(file) {
  if (typeof file !== 'string' || !file) return null;
  try {
    return parseModelsText(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 按供应商顺序排序：setup 配的默认顺序优先，其次 ZCode 供应商设置里的先后；
// 两处都没有的排在后面，彼此保持原有先后
function bySettingsOrder(list, config, zcConfig) {
  const configured = Array.isArray(config?.providerOrder) ? config.providerOrder : [];
  const fromConfig = configured.map((item) => (typeof item === 'string' ? '' : String(item?.id ?? '').trim())).filter(Boolean);
  const fromSettings = Array.isArray(zcConfig?.config?.providerOrder) ? zcConfig.config.providerOrder.map((x) => String(x).trim()) : [];
  const ids = [...new Set([...fromConfig, ...fromSettings])];
  const rank = (p) => {
    const i = ids.indexOf(p.id);
    return i < 0 ? ids.length : i;
  };
  return [...list].sort((a, b) => rank(a) - rank(b));
}

// 匹配到多个时怎么办：order=按顺序用（默认），ask=停下来让用户挑；写认不出的值时按默认处理并提示
function resolveMultiMatch(config, warnings) {
  const raw = String(config?.multiMatch ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'order') return 'order';
  if (raw === 'ask') return 'ask';
  warnings.push(`配置里“匹配到多个时怎么办”写的是“${raw}”，认不出来，先按“按顺序用”处理`);
  return 'order';
}

// 供应商顺序：本次请求 providers（显示名，按 rule 匹配）→ 配置 providerOrder（显示名优先、
// 认不出按 id 兜底，用于供应商改名）→ ZCode 的 providerOrder（按 id 对回当前显示名；那份顺序里
// 没列的供应商按模型清单顺序排在最后）
function buildProviderOrder(rows, config, zcConfig, spec, rule, multiMatch, warnings) {
  const providers = uniqueProviders(rows);
  const out = [];
  const push = (p) => {
    if (p && !out.some((x) => x.id === p.id)) out.push(p);
  };

  const tokens = (spec.providers ?? []).filter((x) => typeof x === 'string' && x.trim());
  if (tokens.length > 0) {
    for (const token of tokens) {
      const hits = providers.filter((p) => matchText(token, p.name, rule));
      if (hits.length === 0) {
        return { error: 'provider_not_found', token, available: providers.map((p) => p.name) };
      }
      if (hits.length === 1) {
        push(hits[0]);
        continue;
      }
      // 供应商名对应几家：配置成“停下来”就停下；按顺序用时几家都留着，
      // 按供应商顺序（setup 配的默认顺序优先）排在这一档
      if (multiMatch === 'ask') return { error: 'provider_ambiguous', token, candidates: hits };
      const sorted = bySettingsOrder(hits, config, zcConfig);
      for (const p of sorted) push(p);
      warnings.push(`供应商“${token}”对应 ${sorted.map((p) => p.name).join('、')} ${sorted.length} 家，按供应商顺序用`);
    }
    return { order: out };
  }

  // 配置是用户可手改的文件：格式不对（不是数组、项写成纯字符串）时按能认的部分继续，不抛异常
  const configured = Array.isArray(config?.providerOrder) ? config.providerOrder : [];
  if (configured.length > 0) {
    for (const item of configured) {
      const entry = typeof item === 'string' ? { name: item } : item;
      const name = entry?.name ?? '';
      const id = entry?.id ?? '';
      let p = providers.find((x) => x.name.trim().toLowerCase() === String(name).trim().toLowerCase());
      if (!p && id) {
        p = providers.find((x) => x.id === String(id).trim());
        if (p) warnings.push(`配置里的供应商“${name}”已改名为“${p.name}”，建议跑 /subagent-setup 更新默认顺序`);
      }
      if (!p) warnings.push(`配置里的供应商“${name}”在当前模型清单里找不到，已跳过`);
      else push(p);
    }
  }

  if (out.length === 0) {
    const zcOrder = Array.isArray(zcConfig?.config?.providerOrder) ? zcConfig.config.providerOrder : [];
    // ZCode 那份顺序里常带着已停用、没有可用模型的供应商：悄悄跳过，不提示
    for (const id of zcOrder) push(providers.find((x) => x.id === String(id).trim()));
    // ZCode 那份顺序里没列的供应商也带着找（比如新加的），按模型清单里的先后排在最后；
    // push 按 id 去重，前面已经排进去的不会重复
    for (const p of providers) push(p);
  }
  return { order: out };
}

// 列出当前能用的供应商和模型：供应商按 resolve 实际查找的先后（配置里写了顺序按配置，没写按 ZCode 的
// 供应商设置，那份顺序里没列的按模型清单先后排在最后），每家的模型按清单里的先后，一行一个并带上
// 支持的思考等级和默认档；直接给人看
export function formatCatalog({ rows, config, zcConfig }) {
  const { order } = buildProviderOrder(rows, config, zcConfig, {}, 'contains', 'order', []);
  return order.flatMap((p, i) => [
    `${i + 1}. ${p.name}`,
    ...rows.filter((r) => r.providerId === p.id).map((r) => `   ${r.modelId}  思考等级 ${r.levels.join(',')}${r.defaultLevel ? `，默认 ${r.defaultLevel}` : ''}${r.current ? '（当前会话在用）' : ''}`),
  ]).join('\n');
}

// 定义文件里现在的开关：没写 injectAgentsMd 这一行按“注入”算（ZCode 不写就注入），
// 这个开关加进来之前生成的老文件也是这样
function readsAgentsMd(fm) {
  return String(fm.injectAgentsMd ?? '').trim().toLowerCase() !== 'false';
}

// 文件名在名字的基础上查重：规范化后（转小写、去掉空白和连字符下划线）已经被占用时加 -2、-3 后缀，
// 加了后缀也不能超过 50 个字符
function pickFileName(agentsDir, base) {
  const existing = fs.existsSync(agentsDir)
    ? fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3))
    : [];
  const taken = new Set(existing.map(normalizeName));
  let name = base;
  for (let i = 2; taken.has(normalizeName(name)); i += 1) {
    const suffix = `-${i}`;
    name = base.length + suffix.length <= NAME_MAX ? base + suffix : `${base.slice(0, NAME_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
  }
  return name;
}

// 读本插件自己生成的定义文件 frontmatter（宽松 key: value）；
// 先把 CRLF 换行统一成 LF，Windows 上被编辑器改过换行的文件也要认得出来
function readDefinitionFrontmatter(text) {
  const out = {};
  const m = String(text ?? '').replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (kv) out[kv[1].trim()] = kv[2].trim();
  }
  return out;
}

// 同一“模型×思考等级×注不注入 AGENTS.md”已有定义文件就复用（按 frontmatter 判定，不看文件名，
// 这样供应商改名导致文件名变化也不会重复生成）
function findReusable(agentsDir, providerId, modelId, level, injectAgentsMd) {
  if (!fs.existsSync(agentsDir)) return null;
  const wantModel = `${providerId}/${modelId}`.toLowerCase();
  for (const f of fs.readdirSync(agentsDir).filter((x) => x.startsWith('zsub-') && x.endsWith('.md')).sort()) {
    const fm = readDefinitionFrontmatter(fs.readFileSync(path.join(agentsDir, f), 'utf8'));
    if (
      String(fm.model ?? '').toLowerCase() === wantModel
      && normalizeLevel(fm.thoughtLevel) === normalizeLevel(level)
      && readsAgentsMd(fm) === (injectAgentsMd !== false)
    ) {
      return f.slice(0, -3);
    }
  }
  return null;
}

// injectAgentsMd：子智能体要不要读 AGENTS.md。ZCode 的定义文件里不写这一行等于注入，
// 这里总是写明白，之后在 setup 里改了设置才好逐个文件对齐
export function buildDefinitionContent({ name, providerName, modelId, providerId, level, promptTemplate, injectAgentsMd }) {
  const body = String(promptTemplate ?? '').trim() || DEFAULT_PROMPT;
  return [
    '---',
    `name: ${name}`,
    // 不注入的那份在描述里注明：同一个组合的两份会并排出现在可用子智能体列表里，靠这一句区分
    `description: ${providerName} / ${modelId}，思考等级 ${level}${injectAgentsMd === false ? '，不注入 AGENTS.md' : ''}`,
    `model: ${providerId}/${modelId}`,
    `thoughtLevel: ${level}`,
    `injectAgentsMd: ${injectAgentsMd === false ? 'false' : 'true'}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

// 每种结果都带上 warnings：之前只有成功时带，“按顺序都没找到”这类结果里就看不到跳过了谁、
// 配置里的默认等级写错之类的提示
export function resolveSpec(input) {
  const warnings = [];
  const result = resolveSpecWith({ ...input, warnings });
  return Array.isArray(result.warnings) ? result : { ...result, warnings };
}

function resolveSpecWith({ rows, config, zcConfig, spec, agentsDir, pick, warnings }) {
  const multiMatch = resolveMultiMatch(config, warnings);
  const hasPick = pick !== null && pick !== undefined;
  if (hasPick && (!Number.isInteger(pick) || pick < 1)) {
    return { status: 'bad_input', message: '--pick 要填候选的序号（从 1 开始的整数）' };
  }
  const rule = spec?.rule ?? config?.rule ?? 'contains';
  if (rule !== 'exact' && rule !== 'contains') {
    return { status: 'bad_input', message: `rule 只支持 exact 或 contains，收到“${rule}”` };
  }
  const modelToken = String(spec?.model ?? '').trim();
  if (!modelToken) return { status: 'bad_input', message: '缺少 model 参数' };
  if (spec?.providers !== undefined && !Array.isArray(spec.providers)) {
    return { status: 'bad_input', message: 'providers 要写成数组，例如 ["OpenKodo","LithosAI"]' };
  }
  if (spec?.injectAgentsMd != null && typeof spec.injectAgentsMd !== 'boolean') {
    return { status: 'bad_input', message: 'injectAgentsMd 要写 true（注入 AGENTS.md）或 false（不注入）' };
  }

  const providers = uniqueProviders(rows);
  if (providers.length === 0) return { status: 'bad_input', message: '模型清单是空的，先调 ListModels' };

  let order;
  let matchRule = rule;
  let modelRest = modelToken;
  const prefixed = splitProviderPrefix(modelToken, providers);
  if (prefixed) {
    // 带供应商前缀：锁定该供应商，模型名按精确处理，不走顺序
    order = [prefixed.provider];
    modelRest = prefixed.rest;
    matchRule = 'exact';
  } else {
    const built = buildProviderOrder(rows, config, zcConfig, spec, rule, multiMatch, warnings);
    if (built.error) {
      return {
        status: 'need_choice',
        kind: 'provider',
        // false=供应商名完全认不出（只能重说名称）；true=对应几家，用户挑一家即可
        selectable: built.error !== 'provider_not_found',
        message: built.error === 'provider_ambiguous'
          ? `供应商“${built.token}”匹配到多家，请挑一家`
          : `没有叫“${built.token}”的供应商`,
        candidates: (built.candidates ?? built.available ?? []).map((x) => (typeof x === 'string' ? { name: x } : { name: x.name, id: x.id })),
      };
    }
    order = built.order;
  }

  // 按供应商顺序找模型。按顺序用：第一家有匹配的供应商就用它，后面的不再看；
  // 停下来：把各家匹配到的全部收集起来（仍按供应商顺序排好），超过一个就列出来让用户挑
  const matched = [];
  for (const p of order) {
    const found = rows.filter((r) => r.providerId === p.id && matchText(modelRest, r.modelId, matchRule));
    for (const hit of found) matched.push({ provider: p, row: hit });
    if (found.length > 0 && multiMatch !== 'ask') break;
  }
  let chosen = matched.length > 0 ? matched[0].provider : null;
  const hits = matched.map((x) => x.row);
  if (!chosen) {
    return {
      status: 'not_found',
      message: `按顺序（${order.map((p) => p.name).join(' → ')}）都没找到匹配“${modelToken}”的模型`,
      suggestions: order.flatMap((p) => rows.filter((r) => r.providerId === p.id).map((r) => r.modelId)).slice(0, 20),
    };
  }
  // 匹配到多个：配置成“停下来”就把全部匹配列出来让用户挑（--pick 指定挑第几个）；
  // 默认按顺序用——名字和关键字一模一样的优先，都只是包含关键字就用排在最前的
  if (hits.length > 1 && multiMatch === 'ask' && !hasPick) {
    return {
      status: 'need_choice',
      kind: 'model',
      selectable: true,
      message: `“${modelToken}”匹配到 ${hits.length} 个模型，请挑一个`,
      candidates: hits.map((r, i) => ({ index: i + 1, providerName: r.providerName, providerId: r.providerId, modelId: r.modelId, levels: r.levels })),
    };
  }
  let row = hits[0];
  if (hasPick) {
    if (pick > hits.length) {
      return { status: 'bad_input', message: `--pick 超出范围：“${modelToken}”只匹配到 ${hits.length} 个模型` };
    }
    row = hits[pick - 1];
    chosen = matched[pick - 1].provider;
  } else {
    if (matchRule !== 'exact') {
      // 模型 id 前面可能带厂商目录（deepseek-ai/DeepSeek-V4.1-Flash），用户只写后面那段也算一模一样
      const key = modelRest.trim().toLowerCase();
      row = hits.find((r) => {
        const id = r.modelId.trim().toLowerCase();
        return id === key || id.endsWith(`/${key}`);
      }) ?? hits[0];
    }
    if (hits.length > 1) {
      warnings.push(`“${modelToken}”在 ${chosen.name} 匹配到 ${hits.length} 个模型（${hits.map((r) => r.modelId).join('、')}），用了 ${row.modelId}；想用另一个就写它的完整模型名`);
    }
  }

  // 思考等级：本次指定 > 配置默认 > 该模型自己的默认档
  const specThought = String(spec?.thought ?? '').trim();
  const configThought = String(config?.thoughtLevel ?? '').trim();
  if (specThought && !WANTED_VOCAB.includes(normalizeLevel(specThought))) {
    return { status: 'bad_input', message: `thought 只支持 disabled / enabled / minimal / low / medium / high / xhigh / max，收到“${specThought}”` };
  }
  let wanted = specThought;
  if (!wanted && configThought) {
    // 配置可手改：写认不出的等级时按“没配”处理并提示，不悄悄当成中间档
    if (WANTED_VOCAB.includes(normalizeLevel(configThought))) wanted = configThought;
    else warnings.push(`配置里“默认思考等级”写的是“${configThought}”，认不出来，先按模型的默认档处理`);
  }
  wanted = wanted || row.defaultLevel || row.levels[0] || '';
  if (!wanted) return { status: 'no_thinking', message: `模型 ${row.modelId} 没有可配的思考等级，不能当子智能体模型` };
  const level = adaptThinking(wanted, row.levels);
  if (!level) {
    return { status: 'no_thinking', message: `模型 ${row.modelId} 没有可配的思考等级，不能当子智能体模型` };
  }
  const adapted = normalizeLevel(level) !== normalizeLevel(wanted);
  const adaptedNote = adapted
    ? `期望 ${wanted}，该模型支持 ${row.levels.join(',')}，已适配为 ${level}`
    : `思考等级 ${level}`;

  // 要不要注入 AGENTS.md：本次指定 > 配置默认 > 注入。同一个“模型×思考等级”按注入、不注入各有一份定义，
  // 这里按取值找对应的那一份，找不到才新建
  const injectAgentsMd = (spec?.injectAgentsMd ?? config?.injectAgentsMd) !== false;

  // 命名与复用。已有的那份名字不符合规则（加规则之前生成的，带点或太长）时改成新名字：fileAction=rename
  const reusable = findReusable(agentsDir, row.providerId, row.modelId, level, injectAgentsMd);
  const name = reusable && isCompliantName(reusable)
    ? reusable
    : pickFileName(agentsDir, buildName({ providerId: row.providerId, providerName: chosen.name, modelId: row.modelId, level, injectAgentsMd }));
  const fileAction = reusable ? (name === reusable ? 'reuse' : 'rename') : 'create';
  let content = buildDefinitionContent({
    name,
    providerName: chosen.name,
    modelId: row.modelId,
    providerId: row.providerId,
    level,
    promptTemplate: config?.promptTemplate,
    injectAgentsMd,
  });
  let renamedFrom;
  if (fileAction === 'rename') {
    // 改名字不动别的内容：老文件里的系统提示词可能和现在的模板不一样，照原样留着，只换 name 那一行
    renamedFrom = reusable;
    content = fs.readFileSync(path.join(agentsDir, `${reusable}.md`), 'utf8').replace(/^name:[^\r\n]*/m, `name: ${name}`);
  }
  const actionNote = fileAction === 'reuse'
    ? `复用已有定义 ${name}`
    : fileAction === 'rename' ? `把老定义 ${renamedFrom} 改名为 ${name}` : `生成定义 ${name}`;

  return {
    status: 'ok',
    warnings,
    chosen: { providerName: chosen.name, providerId: row.providerId, modelId: row.modelId, levels: row.levels, defaultLevel: row.defaultLevel },
    wantedThought: wanted,
    thoughtLevel: level,
    adapted,
    adaptedNote,
    injectAgentsMd,
    name,
    fileName: `${name}.md`,
    filePath: path.join(agentsDir, `${name}.md`),
    fileAction,
    ...(renamedFrom ? { renamedFrom } : {}),
    content,
    summary: `${chosen.name} / ${row.modelId}，${adaptedNote}${injectAgentsMd ? '' : '，不注入 AGENTS.md'}，${actionNote}`,
  };
}

// 审计：只看本插件生成的 zsub- 定义文件，找模型不存在 / 思考等级不受支持的
export function auditDefinitions({ rows, agentsDir }) {
  const out = [];
  if (!fs.existsSync(agentsDir)) return out;
  for (const f of fs.readdirSync(agentsDir).filter((x) => x.startsWith('zsub-') && x.endsWith('.md')).sort()) {
    const fm = readDefinitionFrontmatter(fs.readFileSync(path.join(agentsDir, f), 'utf8'));
    const problems = [];
    const model = String(fm.model ?? '').trim();
    const slash = model.indexOf('/');
    const row = slash > 0 ? rows.find((r) => r.providerId === model.slice(0, slash) && r.modelId === model.slice(slash + 1)) : null;
    if (!row) problems.push('model-not-found');
    else if (row.levels.length === 0) problems.push('model-no-thinking');
    else if (!row.levels.some((l) => normalizeLevel(l) === normalizeLevel(fm.thoughtLevel))) problems.push('level-unsupported');
    if (problems.length > 0) {
      // 供应商还在当前清单里的带上显示名，清理时列给用户看；已不在清单里的（停用、删除）就没有这一项
      const provider = slash > 0 ? uniqueProviders(rows).find((p) => p.id === model.slice(0, slash)) : null;
      out.push({ file: f, name: fm.name ?? '', model, ...(provider ? { providerName: provider.name } : {}), thoughtLevel: fm.thoughtLevel ?? '', problems });
    }
  }
  return out;
}

// 删除失效文件：只接受显式列出的 zsub-*.md 文件名（不带路径）
export function pruneDefinitions({ agentsDir, files }) {
  const deleted = [];
  const skipped = [];
  for (const f of files) {
    const base = path.basename(String(f ?? '').trim());
    if (!/^zsub-[A-Za-z0-9.-]+\.md$/.test(base)) {
      skipped.push({ file: f, reason: '只允许删除 zsub- 开头的定义文件' });
      continue;
    }
    const target = path.join(agentsDir, base);
    if (!fs.existsSync(target)) {
      skipped.push({ file: base, reason: '文件不存在' });
      continue;
    }
    try {
      fs.unlinkSync(target);
      deleted.push(base);
    } catch (e) {
      skipped.push({ file: base, reason: `删除失败：${e.message}` });
    }
  }
  return { deleted, skipped };
}

// 把定义文件写进 agents 目录：先写临时文件再改名，写到一半出错时不会留下不完整的定义文件。
// 改名字（rename）时先写好新文件、再删老文件：中途出错时老的那份还在
function writeDefinition(plan, agentsDir) {
  fs.mkdirSync(agentsDir, { recursive: true });
  const tmp = `${plan.filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, plan.content);
  fs.renameSync(tmp, plan.filePath);
  if (plan.fileAction === 'rename' && plan.renamedFrom) {
    const old = path.join(agentsDir, `${plan.renamedFrom}.md`);
    if (old !== plan.filePath && fs.existsSync(old)) fs.unlinkSync(old);
  }
}

// 语音模型：模型名里带 asr、tts 这些段的（mimo-v2.5-asr、mimo-v2.5-tts-voiceclone）。
// 不适合当子智能体的模型，提前生成时跳过；用户在 /subagent 里点名要用时照常按需创建
export function isVoiceModel(modelId) {
  return /(?:^|[^a-z])(?:asr|tts)(?=$|[^a-z])/i.test(String(modelId ?? ''));
}

// 提前生成之前先看一眼：每家供应商有几个模型、一共会生成多少个定义、其中还没生成的有多少个。
// 供应商的先后和 list 一致（resolve 实际查找的先后）；语音模型不计入
export function planGeneration({ rows, config, zcConfig, agentsDir }) {
  const { order } = buildProviderOrder(rows, config, zcConfig, {}, 'contains', 'order', []);
  return {
    status: 'ok',
    providers: order.map((p) => {
      const out = { name: p.name, models: 0, definitions: 0, missing: 0 };
      for (const row of rows.filter((r) => r.providerId === p.id && !isVoiceModel(r.modelId))) {
        out.models += 1;
        for (const level of row.levels) {
          out.definitions += 1;
          const plan = resolveSpec({ rows, config, zcConfig, spec: { model: `${p.name}/${row.modelId}`, rule: 'exact', thought: level }, agentsDir });
          if (plan.status === 'ok' && plan.fileAction !== 'reuse') out.missing += 1;
        }
      }
      return out;
    }),
  };
}

// 提前生成：给指定供应商名下每个模型的每一档思考等级各生成一个定义文件。ZCode 只在每个回合
// 开始时加载一次子智能体定义，提前生成好的组合，/subagent 用到时文件已经存在，本回合就能启动。
// 已有同组合定义的（按 frontmatter 认）不重写。名称先全部核对，有认不出的就一个都不写
export function generateDefinitions({ rows, config, providers, agentsDir }) {
  const all = uniqueProviders(rows);
  const available = `现有供应商：${all.map((p) => p.name).join('、')}`;
  const wanted = [];
  const unknown = [];
  const ambiguous = [];
  for (const raw of providers) {
    const token = String(raw ?? '').trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    const exact = all.find((p) => p.name.trim().toLowerCase() === lower);
    if (exact) {
      if (!wanted.includes(exact)) wanted.push(exact);
      continue;
    }
    const partial = all.filter((p) => p.name.trim().toLowerCase().includes(lower));
    if (partial.length === 1) {
      if (!wanted.includes(partial[0])) wanted.push(partial[0]);
    } else if (partial.length > 1) {
      ambiguous.push({ name: token, candidates: partial.map((p) => p.name) });
    } else {
      unknown.push(token);
    }
  }
  const problems = [];
  if (unknown.length > 0) problems.push(`没有叫“${unknown.join('”、“')}”的供应商`);
  if (ambiguous.length > 0) problems.push(ambiguous.map((x) => `供应商“${x.name}”对应多家（${x.candidates.join('、')}）`).join('；'));
  if (problems.length > 0) return { status: 'bad_input', message: `${problems.join('；')}。${available}` };
  if (wanted.length === 0) return { status: 'bad_input', message: `--providers 至少要给一个供应商名称。${available}` };

  const created = [];
  const existing = [];
  const renamed = [];
  const voiceSkipped = [];
  const failed = [];
  const summary = wanted.map((p) => {
    const out = { name: p.name, models: 0, definitions: 0 };
    for (const row of rows.filter((r) => r.providerId === p.id)) {
      if (isVoiceModel(row.modelId)) {
        voiceSkipped.push({ providerName: p.name, modelId: row.modelId });
        continue;
      }
      out.models += 1;
      for (const level of row.levels) {
        out.definitions += 1;
        const plan = resolveSpec({
          rows,
          config,
          zcConfig: {},
          spec: { model: `${p.name}/${row.modelId}`, rule: 'exact', thought: level },
          agentsDir,
        });
        if (plan.status !== 'ok') {
          failed.push({ providerName: p.name, modelId: row.modelId, level, message: plan.message });
          continue;
        }
        if (plan.fileAction === 'reuse') {
          existing.push(plan.name);
          continue;
        }
        try {
          writeDefinition(plan, agentsDir);
          (plan.fileAction === 'rename' ? renamed : created).push(plan.name);
        } catch (e) {
          failed.push({ providerName: p.name, modelId: row.modelId, level, message: `写入失败：${e.message}` });
        }
      }
    }
    return out;
  });
  return { status: 'ok', providers: summary, created, existing, renamed, voiceSkipped, failed };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const agentsDir = args['agents-dir'] ?? path.join(os.homedir(), '.zcode', 'agents');

  if (sub === 'resolve') {
    const rows = readModelsFile(args['models-file']);
    if (!rows) {
      console.log(JSON.stringify({ status: 'bad_input', message: '读不到模型清单文件：--models-file 没给，或文件不存在、读不了。先把 ListModels 的输出存成文件再试' }));
      return;
    }
    let spec = {};
    let specFlag = '--spec';
    try {
      if (args['spec-file']) {
        specFlag = '--spec-file';
        // 带 BOM 的文件也认：Windows 上有些编辑器保存时会加
        spec = JSON.parse(fs.readFileSync(args['spec-file'], 'utf8').replace(/^\uFEFF/, ''));
      } else if (args.spec) {
        spec = JSON.parse(args.spec);
      }
    } catch (e) {
      console.log(JSON.stringify({ status: 'bad_input', message: `${specFlag} 读不到，或内容不是合法 JSON：${e.message}` }));
      return;
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      console.log(JSON.stringify({ status: 'bad_input', message: '--spec 要写成一个 JSON 对象，例如 {"model":"mimo-v2.6-pro"}' }));
      return;
    }
    // 值是否合法由 resolveSpec 统一校验（漏值时 args.pick 是 true，按 NaN 传进去）
    let pick = null;
    if (args.pick === true) pick = NaN;
    else if (args.pick !== undefined) pick = Number(args.pick);
    const plan = resolveSpec({
      rows,
      config: loadJson(args.config ?? path.join(os.homedir(), '.zcode', 'subagent.json')),
      zcConfig: loadJson(args['provider-config'] ?? path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json')),
      spec,
      agentsDir,
      pick,
    });
    if (plan.status === 'ok' && args.write) {
      if (plan.fileAction === 'create' || plan.fileAction === 'rename') {
        writeDefinition(plan, agentsDir);
        plan.written = true;
      } else {
        plan.written = false;
      }
    }
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (sub === 'gen') {
    const rows = readModelsFile(args['models-file']);
    if (!rows) {
      console.log(JSON.stringify({ status: 'bad_input', message: '读不到模型清单文件：--models-file 没给，或文件不存在、读不了。先把 ListModels 的输出存成文件再试' }));
      return;
    }
    if (rows.length === 0) {
      console.log(JSON.stringify({ status: 'bad_input', message: '模型清单里一条模型都没解析出来，先确认 ListModels 的输出是否原样保存' }));
      return;
    }
    const config = loadJson(args.config ?? path.join(os.homedir(), '.zcode', 'subagent.json'));
    const zcConfig = loadJson(args['provider-config'] ?? path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json'));
    // 没给 --providers：只列出可以选的供应商和各自会生成多少个定义，用来出提问的选项
    if (args.providers === undefined) {
      console.log(JSON.stringify(planGeneration({ rows, config, zcConfig, agentsDir }), null, 2));
      return;
    }
    const names = String(args.providers).split(',').map((s) => s.trim()).filter(Boolean);
    console.log(JSON.stringify(generateDefinitions({ rows, config, providers: names, agentsDir }), null, 2));
    return;
  }

  if (sub === 'audit') {
    const rows = readModelsFile(args['models-file']);
    if (!rows) {
      console.log(JSON.stringify({ stale: [], error: '读不到模型清单文件：--models-file 没给，或文件不存在、读不了' }));
      return;
    }
    if (rows.length === 0) {
      // 一条都没解析出来多半是 ListModels 输出没存对；这时逐个文件都会被判成失效，所以不清理
      console.log(JSON.stringify({ stale: [], error: '模型清单里一条模型都没解析出来，先确认 ListModels 的输出是否原样保存；这次不清理' }));
      return;
    }
    console.log(JSON.stringify({ stale: auditDefinitions({ rows, agentsDir }) }, null, 2));
    return;
  }

  if (sub === 'prune') {
    const files = String(args.files ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    console.log(JSON.stringify(pruneDefinitions({ agentsDir, files }), null, 2));
    return;
  }

  if (sub === 'list') {
    const rows = readModelsFile(args['models-file']);
    if (!rows) {
      console.log(JSON.stringify({ status: 'bad_input', message: '读不到模型清单文件：--models-file 没给，或文件不存在、读不了。先把 ListModels 的输出存成文件再试' }));
      return;
    }
    if (rows.length === 0) {
      console.log(JSON.stringify({ status: 'bad_input', message: '模型清单里一条模型都没解析出来，先确认 ListModels 的输出是否原样保存' }));
      return;
    }
    console.log(formatCatalog({
      rows,
      config: loadJson(args.config ?? path.join(os.homedir(), '.zcode', 'subagent.json')),
      zcConfig: loadJson(args['provider-config'] ?? path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json')),
    }));
    return;
  }

  if (sub === 'scratch') {
    const dir = scratchDir();
    fs.mkdirSync(dir, { recursive: true });
    console.log(dir);
    return;
  }

  console.log(JSON.stringify({ status: 'bad_input', message: '用法：resolve | audit | prune | list | gen | scratch（见文件头注释）' }));
}

// 暂存目录：有 /var/tmp 的系统（Linux、macOS）放那里，它在磁盘上，而 Linux 的 /tmp 是内存盘；
// 没有这个目录的系统（Windows）用系统临时目录。里面存 ListModels 的输出 models.txt
function scratchDir() {
  const base = fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir();
  return path.join(base, 'subagent');
}

// 是否被当作命令直接运行。比较时要经过 file URL 转换：Windows 的盘符路径直接拼
// “file://” 永远对不上；符号链接下入口路径和模块真实路径也会不一致，两种都比一遍
function isCliEntry() {
  if (!process.argv[1]) return false;
  const urls = new Set();
  try {
    urls.add(pathToFileURL(path.resolve(process.argv[1])).href);
    urls.add(pathToFileURL(fs.realpathSync(process.argv[1])).href);
  } catch {
    return false;
  }
  return urls.has(import.meta.url);
}

if (isCliEntry()) {
  try {
    main();
  } catch (e) {
    console.log(JSON.stringify({ status: 'error', message: `运行出错：${e.message}` }));
  }
}
