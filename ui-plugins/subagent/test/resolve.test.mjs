// resolve.mjs 的回归：模型清单解析、匹配规则、供应商顺序（含改名兜底）、
// 思考等级适配（照 zcode-pro 用例）、命名查重与复用、审计清理、要不要注入 AGENTS.md。零依赖：
// node test/resolve.test.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  adaptThinking, auditDefinitions, buildName, formatCatalog, generateDefinitions, isCompliantName, isVoiceModel, matchText, normalizeName, parseModelsText,
  planGeneration, pruneDefinitions, resolveSpec, splitProviderPrefix,
} from '../lib/resolve.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TMP_BASE = existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir();

// 本机 ListModels 实测输出，原样存下来当测试数据
const MODELS_TEXT = readFileSync(join(here, 'fixtures', 'listmodels.txt'), 'utf8');
const rows = parseModelsText(MODELS_TEXT);

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const tmpDirs = [];
const tmpDir = () => {
  const d = mkdtempSync(join(TMP_BASE, 'subagent-test-'));
  tmpDirs.push(d);
  return d;
};

// ---------- 模型清单解析 ----------
{
  assert(rows.length === 17, `解析出 17 行（实际 ${rows.length}）`);
  const withSlash = rows.find((r) => r.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash');
  assert(withSlash && withSlash.providerId === 'new-provider-5', 'modelId 含斜杠时按第一段切出 providerId');
  const cur = rows.find((r) => r.modelId === 'mimo-v2.6-pro-ultraspeed');
  assert(cur && cur.defaultLevel === 'enabled', '[current] 行照常解析且拿到默认档');
  assert(rows.some((r) => r.providerId === 'account:bigmodel-start-plan'), 'providerId 含冒号照常解析');
}

// ---------- 匹配规则 ----------
{
  assert(matchText('MiMo-v2.6-Pro', 'mimo-v2.6-pro', 'exact'), '精确匹配不分大小写');
  assert(!matchText('mimo-v2.6', 'mimo-v2.6-pro', 'exact'), '精确匹配不吃前缀');
  assert(matchText('V4.1-Flash', 'deepseek-ai/DeepSeek-V4.1-Flash', 'contains'), '包含匹配命中子串');
  assert(splitProviderPrefix('LithosAI/deepseek-ai/DeepSeek-V4.1-Flash', [...new Map(rows.map((r) => [r.providerId, { id: r.providerId, name: r.providerName }])).values()])?.rest
    === 'deepseek-ai/DeepSeek-V4.1-Flash', '供应商前缀拆分（显示名精确、不分大小写）');
  assert(splitProviderPrefix('open/x', [...new Map(rows.map((r) => [r.providerId, { id: r.providerId, name: r.providerName }])).values()]) === null,
    '前缀不是精确显示名时不拆分');
}

// ---------- 思考等级适配（对照 zcode-pro 的 test-translate 用例） ----------
{
  assert(adaptThinking('max', ['disabled', 'enabled']) === 'enabled', 'max 对开关二值 → enabled');
  assert(adaptThinking('xhigh', ['disabled', 'low', 'high', 'max']) === 'high', 'xhigh 对 low/high/max → high');
  assert(adaptThinking('medium', ['low', 'high']) === 'low', 'medium 对 low/high → low');
  assert(adaptThinking('minimal', ['high', 'max']) === 'high', 'minimal 对 high/max → 最弱的 high');
  assert(adaptThinking('disabled', ['enabled']) === 'enabled', '期望关闭但不支持 → 最弱档');
  assert(adaptThinking('max', ['low', 'high', 'max']) === 'max', '期望本身支持 → 不动');
  assert(adaptThinking('max', []) === null, '空列表 → 不支持思考');
}

// ---------- resolveSpec 主流程 ----------
const baseSpec = (over = {}) => ({ model: 'mimo-v2.6-pro', providers: ['OpenKodo', 'XiaomiMiMo'], rule: 'exact', thought: 'max', ...over });

{
  const dir = tmpDir();
  const plan = resolveSpec({ rows, config: {}, zcConfig: {}, spec: baseSpec(), agentsDir: dir });
  assert(plan.status === 'ok', '顺序跳过第一家、第二家精确命中');
  assert(plan.chosen.providerName === 'XiaomiMiMo' && plan.chosen.providerId === 'xiaomi-mimo', '命中的供应商正确');
  assert(plan.thoughtLevel === 'enabled' && plan.adapted === true, 'max 适配为 enabled');
  assert(plan.name === 'zsub-xiaomimimo-mimo-v2-6-pro-enabled', `命名 zsub-供应商-模型-等级（实际 ${plan.name}）`);
  assert(plan.fileAction === 'create', '首次生成标记 create');

  writeFileSync(plan.filePath, plan.content);
  const again = resolveSpec({ rows, config: {}, zcConfig: {}, spec: baseSpec(), agentsDir: dir });
  assert(again.fileAction === 'reuse' && again.name === plan.name, '同组合复用同名文件');

  // 供应商改名（frontmatter 里存的是 id）仍能复用旧文件
  const renamed = rows.map((r) => (r.providerId === 'xiaomi-mimo' ? { ...r, providerName: '小米MiMo' } : r));
  const after = resolveSpec({ rows: renamed, config: {}, zcConfig: {}, spec: baseSpec({ providers: ['OpenKodo', '小米MiMo'] }), agentsDir: dir });
  assert(after.fileAction === 'reuse' && after.name === plan.name, '供应商改名后按 frontmatter 复用，不重复生成');
}

{
  // 默认按顺序用、不停下来问：同一家里匹配到多个时名字一模一样的优先（清单里 -ultra 排在最前也不用它）
  const spec = { model: 'DeepSeek-V4.1-Flash', providers: ['LithosAI'], rule: 'contains', thought: 'max' };
  const plan = resolveSpec({ rows, config: {}, zcConfig: {}, spec, agentsDir: tmpDir() });
  assert(plan.status === 'ok' && plan.chosen.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash', '同一家匹配到多个时用名字一模一样的那个');
  assert(plan.warnings.some((w) => w.includes('匹配到 3 个模型（deepseek-ai/DeepSeek-V4.1-Flash-ultra、') && w.includes('），用了 deepseek-ai/DeepSeek-V4.1-Flash；想用另一个')), '提示匹配到几个、用了哪个');
  // 没有一模一样的就用排在最前的
  const first = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'Flash', providers: ['LithosAI'] }, agentsDir: tmpDir() });
  assert(first.status === 'ok' && first.chosen.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash-ultra', '没有一模一样的就用排在最前的');
  // pick 仍可指定第几个；超出范围报 bad_input
  const picked = resolveSpec({ rows, config: {}, zcConfig: {}, spec, agentsDir: tmpDir(), pick: 3 });
  assert(picked.status === 'ok' && picked.chosen.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash', 'pick 指定第 3 个');
  const over = resolveSpec({ rows, config: {}, zcConfig: {}, spec, agentsDir: tmpDir(), pick: 4 });
  assert(over.status === 'bad_input', 'pick 超出范围时报 bad_input');
  // 配置成“停下来”时才停下列出候选，用 pick 选定后不再附提示；配置值认不出时按“按顺序用”处理并提示
  const ask = resolveSpec({ rows, config: { multiMatch: 'ask' }, zcConfig: {}, spec, agentsDir: tmpDir() });
  assert(ask.status === 'need_choice' && ask.kind === 'model' && ask.candidates.length === 3, '配置成停下来时同一家里匹配到多个就停住并列出候选');
  const askPicked = resolveSpec({ rows, config: { multiMatch: 'ask' }, zcConfig: {}, spec, agentsDir: tmpDir(), pick: 2 });
  assert(askPicked.status === 'ok' && askPicked.chosen.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash-fast' && askPicked.warnings.length === 0, '停下来后用 pick 选第 2 个，不再附提示');
  const badMulti = resolveSpec({ rows, config: { multiMatch: 'stop' }, zcConfig: {}, spec, agentsDir: tmpDir() });
  assert(badMulti.status === 'ok' && badMulti.warnings.some((w) => w.includes('认不出来')), '配置值认不出时按“按顺序用”处理并提示');
  // 停下来时，多家供应商各有匹配也停下来，把各家匹配到的按供应商顺序全列出来；pick 可以选到别家
  const across = { model: 'deepseek-v4.1-flash', providers: ['OpenKodo', 'OpenCode1'] };
  const acrossAsk = resolveSpec({ rows, config: { multiMatch: 'ask' }, zcConfig: {}, spec: across, agentsDir: tmpDir() });
  assert(acrossAsk.status === 'need_choice' && acrossAsk.candidates.length === 2 && acrossAsk.candidates[1].providerName === 'OpenCode1', '停下来时多家供应商各有匹配也停住，全部列出来');
  const acrossPicked = resolveSpec({ rows, config: { multiMatch: 'ask' }, zcConfig: {}, spec: across, agentsDir: tmpDir(), pick: 2 });
  assert(acrossPicked.status === 'ok' && acrossPicked.chosen.providerName === 'OpenCode1' && acrossPicked.chosen.modelId === 'deepseek-v4.1-flash', '停下来后 pick 选到第二家的模型');
  const acrossOrder = resolveSpec({ rows, config: {}, zcConfig: {}, spec: across, agentsDir: tmpDir() });
  assert(acrossOrder.status === 'ok' && acrossOrder.chosen.providerName === 'OpenKodo' && acrossOrder.warnings.length === 0, '按顺序用时多家各有匹配也直接用第一家，不附提示');
  const nanPick = resolveSpec({ rows, config: {}, zcConfig: {}, spec, agentsDir: tmpDir(), pick: NaN });
  assert(nanPick.status === 'bad_input' && nanPick.message.includes('--pick'), 'pick 不是正整数时报 bad_input（直接调用函数也拦）');
}

{
  // 带供应商前缀：锁定供应商、模型名按精确，不吃 contains 的多命中
  const plan = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'LithosAI/deepseek-ai/DeepSeek-V4.1-Flash', rule: 'contains' }, agentsDir: tmpDir() });
  assert(plan.status === 'ok' && plan.chosen.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash', '前缀形式精确命中单个模型');
}

{
  const plan = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'mimo', providers: ['OpenKodo'], rule: 'exact' }, agentsDir: tmpDir() });
  assert(plan.status === 'not_found' && plan.suggestions.length > 0, '全落空报错并给候选');
  // 供应商名写得不清楚、对应几家：默认按顺序用（按 ZCode 供应商顺序排好依次找），配置成“停下来”才停
  const ambSpec = { model: 'deepseek-v4.1-flash', providers: ['Open'] };
  const ambDefault = resolveSpec({ rows, config: {}, zcConfig: { config: { providerOrder: ['new-provider', 'new-provider-4'] } }, spec: ambSpec, agentsDir: tmpDir() });
  assert(ambDefault.status === 'ok' && ambDefault.chosen.providerId === 'new-provider', '供应商对应多家时默认按顺序用，先试 ZCode 供应商顺序里排在前的那家');
  assert(ambDefault.warnings.some((w) => w.includes('“Open”对应 OpenCode1、OpenKodo 2 家，按供应商顺序用')), '提示这家供应商名对应了几家');
  const ambOther = resolveSpec({ rows, config: {}, zcConfig: { config: { providerOrder: ['new-provider-4', 'new-provider'] } }, spec: ambSpec, agentsDir: tmpDir() });
  assert(ambOther.status === 'ok' && ambOther.chosen.providerId === 'new-provider-4', 'ZCode 供应商顺序反过来时先试另一家');
  const ambAsk = resolveSpec({ rows, config: { multiMatch: 'ask' }, zcConfig: {}, spec: ambSpec, agentsDir: tmpDir() });
  assert(ambAsk.status === 'need_choice' && ambAsk.kind === 'provider' && ambAsk.selectable === true && ambAsk.candidates.length === 2, '配置成停下来时供应商对应多家就停住并列出，可以挑一家');
  const ambCfg = resolveSpec({ rows, config: { providerOrder: [{ name: 'OpenCode1', id: 'new-provider' }] }, zcConfig: { config: { providerOrder: ['new-provider-4', 'new-provider'] } }, spec: ambSpec, agentsDir: tmpDir() });
  assert(ambCfg.status === 'ok' && ambCfg.chosen.providerId === 'new-provider', 'setup 配了默认顺序时，对应几家按它排，优先于 ZCode 供应商设置');
  const none = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'mimo-v2.6-pro', providers: ['NoSuch'], rule: 'exact' }, agentsDir: tmpDir() });
  assert(none.status === 'need_choice' && none.kind === 'provider' && none.selectable === false, '供应商认不出停住并列出现有显示名，这一种挑不了只能重说');
}

{
  // 配置默认顺序：显示名过期按 id 兜底并提示改名
  const plan = resolveSpec({
    rows,
    config: { providerOrder: [{ name: '旧显示名', id: 'xiaomi-mimo' }] },
    zcConfig: {},
    spec: { model: 'mimo-v2.6-pro', rule: 'exact', thought: 'disabled' },
    agentsDir: tmpDir(),
  });
  assert(plan.status === 'ok' && plan.chosen.providerId === 'xiaomi-mimo', '配置里显示名认不出时按 id 兜底');
  assert(plan.warnings.some((w) => w.includes('已改名')), '兜底时提示已改名');
  assert(plan.thoughtLevel === 'disabled' && plan.adapted === false, 'thought=disabled 正常通过词表校验');
}

{
  // ZCode providerOrder 兜底（id 对回当前显示名）
  const plan = resolveSpec({
    rows,
    config: {},
    zcConfig: { config: { providerOrder: ['new-provider-4', 'xiaomi-mimo'] } },
    spec: { model: 'mimo-v2.6-pro', rule: 'exact' },
    agentsDir: tmpDir(),
  });
  assert(plan.status === 'ok' && plan.chosen.providerId === 'xiaomi-mimo', '没配默认顺序时用 ZCode 的 providerOrder');
  assert(plan.thoughtLevel === 'enabled', '没给 thought 时用模型默认档');
}

{
  // ZCode 那份顺序里没列的供应商也带着找，按模型清单里的先后排在最后
  // （清单顺序：Start Plan、BigModelMax2、LithosAI、XiaomiMiMo、OpenKodo、OpenCode1）
  const zcConfig = { config: { providerOrder: ['new-provider'] } };
  const plan = resolveSpec({ rows, config: {}, zcConfig, spec: { model: 'GLM-5.4', rule: 'exact' }, agentsDir: tmpDir() });
  assert(plan.status === 'ok' && plan.chosen.providerId === 'account:bigmodel-start-plan', 'ZCode 顺序里没列的供应商排在最后一起找');
  const miss = resolveSpec({ rows, config: {}, zcConfig, spec: { model: 'no-such-model', rule: 'exact' }, agentsDir: tmpDir() });
  assert(
    miss.status === 'not_found' && miss.message.includes('OpenCode1 → Start Plan → BigModelMax2 → LithosAI → XiaomiMiMo → OpenKodo'),
    `没列的供应商排在 ZCode 顺序的后面（实际：${miss.message}）`,
  );
  // ZCode 那份顺序里没有可用模型的供应商（比如已停用的）悄悄跳过，不提示
  const quiet = resolveSpec({ rows, config: {}, zcConfig: { config: { providerOrder: ['gone-id', 'new-provider'] } }, spec: { model: 'claude-haiku-5-5', rule: 'exact' }, agentsDir: tmpDir() });
  assert(quiet.status === 'ok' && quiet.warnings.length === 0, 'ZCode 顺序里没有可用模型的供应商悄悄跳过，不提示');
}

{
  // 不成功的结果也带提示：配置里有一家已经不在了、模型又没找到时，看得到跳过了谁
  const miss = resolveSpec({
    rows,
    config: { providerOrder: [{ name: '已被删除', id: 'gone-id' }, { name: 'OpenCode1', id: 'new-provider' }] },
    zcConfig: {},
    spec: { model: 'no-such-model', rule: 'exact' },
    agentsDir: tmpDir(),
  });
  assert(miss.status === 'not_found' && miss.warnings.some((w) => w.includes('已被删除')), '找不到模型时也带上“配置里的供应商找不到”的提示');
  const bad = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'mimo-v2.6-pro', rule: 'exact', thought: 'mediun' }, agentsDir: tmpDir() });
  assert(bad.status === 'bad_input' && Array.isArray(bad.warnings), '参数写错的结果里也有 warnings');
  const choice = resolveSpec({ rows, config: { multiMatch: 'ask' }, zcConfig: {}, spec: { model: 'Flash', providers: ['LithosAI'] }, agentsDir: tmpDir() });
  assert(choice.status === 'need_choice' && Array.isArray(choice.warnings), '需要用户挑的结果里也有 warnings');
}

{
  // 列表：供应商按实际查找顺序，ZCode 顺序里没列的按清单先后排在最后；一行一个模型，带思考等级和默认档
  const names = (text) => text.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^\d+\. /, ''));
  const openCode = ['1. OpenCode1', '   deepseek-v4.1-flash  思考等级 disabled,low,high,max，默认 max', '   glm-5.3  思考等级 low,high,max，默认 max', '   claude-haiku-5-5  思考等级 disabled,enabled，默认 enabled'];
  assert(rows.filter((r) => r.current).map((r) => r.modelId).join() === 'mimo-v2.6-pro-ultraspeed', '清单里标 [current] 的那一行记下来');
  const text = formatCatalog({ rows, config: {}, zcConfig: { config: { providerOrder: ['new-provider'] } } });
  assert(names(text).join('>') === 'OpenCode1>Start Plan>BigModelMax2>LithosAI>XiaomiMiMo>OpenKodo', '列表按实际查找顺序排，没列的排在最后');
  assert(text.split('\n').slice(0, 4).join('\n') === openCode.join('\n'), '一家一个编号，下面一行一个模型，带思考等级和默认档，模型按清单先后');
  assert(text.includes('   mimo-v2.6-pro-ultraspeed  思考等级 disabled,enabled，默认 enabled（当前会话在用）'), '标出当前会话在用的模型');
  const stored = formatCatalog({ rows, config: { providerOrder: [{ name: 'OpenCode1', id: 'new-provider' }] }, zcConfig: {} });
  assert(stored === openCode.join('\n'), '写了顺序时只列顺序里的供应商');
  const withDisabled = parseModelsText(MODELS_TEXT.replace('deepseek-v4.1-flash-1017 — OpenKodo; levels: disabled,low,high,max (default max)', 'deepseek-v4.1-flash-1017 — OpenKodo; levels: disabled,low,high,max (default max) [disabled: no API key]'));
  const noDisabled = formatCatalog({ rows: withDisabled, config: {}, zcConfig: {} });
  assert(!noDisabled.includes('OpenKodo') && names(noDisabled).length === 5, '被标成不可用的模型不列，整家都没有可用模型时这家也不列');
  // 命令行入口：成功时直接输出列表文字，清单读不到时给友好 JSON
  const lib = join(here, '..', 'lib', 'resolve.mjs');
  const modelsFile = join(here, 'fixtures', 'listmodels.txt');
  const cfg = join(tmpDir(), 'subagent.json');
  const zc = join(tmpDir(), 'provider_config.json');
  writeFileSync(cfg, '{}');
  writeFileSync(zc, JSON.stringify({ config: { providerOrder: ['new-provider'] } }));
  const cli = execFileSync(process.execPath, [lib, 'list', '--models-file', modelsFile, '--config', cfg, '--provider-config', zc], { encoding: 'utf8' }).trim();
  assert(cli.split('\n').slice(0, 4).join('\n') === openCode.join('\n') && names(cli).length === 6, '命令行 list 输出 6 家，第一家是 ZCode 顺序里排最前的');
  const cliMiss = JSON.parse(execFileSync(process.execPath, [lib, 'list', '--models-file', join(tmpDir(), 'nope.txt')], { encoding: 'utf8' }));
  assert(cliMiss.status === 'bad_input' && cliMiss.message.includes('读不到模型清单文件'), 'list 遇到读不到的清单时给友好提示');
}

{
  const bad = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'mimo-v2.6-pro', rule: 'exact', thought: 'mediun' }, agentsDir: tmpDir() });
  assert(bad.status === 'bad_input', 'thought 词表外的值报 bad_input');
  const typoLevel = resolveSpec({ rows, config: { thoughtLevel: 'hgh' }, zcConfig: {}, spec: { model: 'mimo-v2.6-pro', rule: 'exact' }, agentsDir: tmpDir() });
  assert(typoLevel.status === 'ok' && typoLevel.thoughtLevel === 'enabled' && typoLevel.warnings.some((w) => w.includes('默认思考等级') && w.includes('认不出来')), '配置里的默认思考等级写错时按模型默认档处理并提示');
  // 不写 rule 时默认 contains（子串匹配能直接命中，旧默认 exact 会落空）
  const dflt = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'DeepSeek-V4.1-Flash-ultra', providers: ['LithosAI'] }, agentsDir: tmpDir() });
  assert(dflt.status === 'ok' && dflt.chosen.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash-ultra', '不写 rule 默认 contains');
  const noModel = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { thought: 'max' }, agentsDir: tmpDir() });
  assert(noModel.status === 'bad_input', '缺 model 报 bad_input');
  const synthetic = [{ providerId: 'p', modelId: 'm', providerName: 'P', levels: [], defaultLevel: null }];
  const noThink = resolveSpec({ rows: synthetic, config: {}, zcConfig: {}, spec: { model: 'm' }, agentsDir: tmpDir() });
  assert(noThink.status === 'no_thinking', '模型没有可配等级时停住');
}

{
  // 命名查重：不同供应商显示名 slug 后撞名 → 加后缀
  const dir = tmpDir();
  const mk = (providerName) => resolveSpec({
    rows: [{ providerId: providerName.toLowerCase(), modelId: 'm', providerName, levels: ['low'], defaultLevel: 'low' }],
    config: {}, zcConfig: {}, spec: { model: 'm', thought: 'low' }, agentsDir: dir,
  });
  const a = mk('A-B');
  writeFileSync(a.filePath, a.content);
  const b = mk('AB');
  assert(b.status === 'ok' && b.name === 'zsub-ab-m-low-2', `撞名加后缀（实际 ${b.name}）`);
}

// ---------- 审计与清理 ----------
{
  const dir = tmpDir();
  writeFileSync(join(dir, 'zsub-dead.md'), '---\nname: zsub-dead\nmodel: nope/nope\nthoughtLevel: max\n---\n\nx\n');
  writeFileSync(join(dir, 'zsub-badlevel.md'), '---\nname: zsub-badlevel\nmodel: xiaomi-mimo/mimo-v2.6-pro\nthoughtLevel: max\n---\n\nx\n');
  writeFileSync(join(dir, 'zsub-ok.md'), '---\nname: zsub-ok\nmodel: xiaomi-mimo/mimo-v2.6-pro\nthoughtLevel: enabled\n---\n\nx\n');
  writeFileSync(join(dir, 'users-own.md'), '---\nname: users-own\nmodel: nope/nope\nthoughtLevel: max\n---\n\nx\n');
  const stale = auditDefinitions({ rows, agentsDir: dir });
  assert(stale.length === 2, `审计只报 zsub- 里失效的两个（实际 ${stale.length}）`);
  assert(stale.some((s) => s.file === 'zsub-dead.md' && s.problems.includes('model-not-found')), '模型不存在报 model-not-found');
  assert(stale.some((s) => s.file === 'zsub-badlevel.md' && s.problems.includes('level-unsupported')), '等级不受支持报 level-unsupported');
  assert(stale.find((s) => s.file === 'zsub-badlevel.md')?.providerName === 'XiaomiMiMo' && !('providerName' in stale.find((s) => s.file === 'zsub-dead.md')),
    '审计结果里供应商还在清单的带显示名，已不在清单的不带');

  const pruned = pruneDefinitions({ agentsDir: dir, files: ['zsub-dead.md', 'users-own.md', '../escape.md'] });
  assert(pruned.deleted.length === 1 && pruned.deleted[0] === 'zsub-dead.md', '只删显式列出的 zsub- 文件');
  assert(pruned.skipped.length === 2, '非 zsub- 与带路径的文件名被拒');
  assert(existsSync(join(dir, 'users-own.md')), '用户自己的定义文件没被动');
}

// ---------- 提前生成 ----------
{
  const dir = tmpDir();
  const plan = planGeneration({ rows, config: {}, zcConfig: {}, agentsDir: dir });
  const byName = Object.fromEntries(plan.providers.map((p) => [p.name, p]));
  assert(plan.status === 'ok' && plan.providers.length === 6, `提前生成前能列出 6 家供应商（实际 ${plan.providers.length}）`);
  assert(byName.BigModelMax2.models === 3 && byName.BigModelMax2.definitions === 9 && byName.BigModelMax2.missing === 9,
    `每家的模型数、定义数、未生成数算得对（BigModelMax2 实际 ${JSON.stringify(byName.BigModelMax2)}）`);
  assert(byName.XiaomiMiMo.models === 3 && byName.XiaomiMiMo.definitions === 6 && byName['Start Plan'].definitions === 3,
    `每档各一个定义，语音模型不计入：XiaomiMiMo 3 个模型 6 个，Start Plan 1 个模型 3 个（实际 ${JSON.stringify(byName.XiaomiMiMo)}）`);

  const none = generateDefinitions({ rows, config: {}, providers: [], agentsDir: dir });
  assert(none.status === 'bad_input' && none.message.includes('至少'), '一家都没给时报错并说明原因');
  const bad = generateDefinitions({ rows, config: {}, providers: ['BigModelMax2', 'Nope'], agentsDir: dir });
  assert(bad.status === 'bad_input' && bad.message.includes('Nope') && bad.message.includes('OpenKodo'), '名称有认不出的时报错并列出现有供应商');
  assert(!existsSync(dir) || readdirSync(dir).length === 0, '名称有认不出的时一个定义都不写');
  const partial = generateDefinitions({ rows, config: {}, providers: ['Kodo'], agentsDir: dir });
  assert(partial.status === 'ok' && partial.created.length === 4, `名称只写一部分且只对应一家时也认（Kodo → OpenKodo，实际新建 ${partial.created?.length}）`);

  const custom = tmpDir();
  const tpl = 'You are a custom test agent.';
  const first = generateDefinitions({ rows, config: { promptTemplate: tpl }, providers: ['BigModelMax2', 'BigModelMax2', 'lithosai'], agentsDir: custom });
  assert(first.status === 'ok' && first.created.length === 21 && first.existing.length === 0 && first.failed.length === 0,
    `给两家的每个模型每一档各生成一个定义（新建 ${first.created.length}）`);
  assert(readdirSync(custom).length === 21, `目录里正好 21 个文件（实际 ${readdirSync(custom).length}）`);
  assert(first.created.includes('zsub-bigmodelmax2-glm-5-3-high') && first.created.includes('zsub-lithosai-deepseek-ai-deepseek-v4-1-flash-max'),
    '命名和 /subagent 按需生成的一致（含模型名带斜杠的）');
  assert(first.providers.map((p) => p.name).join(',') === 'BigModelMax2,LithosAI', '重复给的供应商只算一次');
  const body = readFileSync(join(custom, 'zsub-bigmodelmax2-glm-5-3-high.md'), 'utf8');
  assert(body.includes(tpl) && /^thoughtLevel: high$/m.test(body) && /^model: 95e62afc-bd79-40ce-b772-7fbf7df9c04f\/glm-5.3$/m.test(body),
    '定义用配置里的系统提示词，模型和等级成对写对');
  const snapshot = () => readdirSync(custom).map((f) => `${f}:${readFileSync(join(custom, f), 'utf8')}`).join('|');
  const before = snapshot();
  const again = generateDefinitions({ rows, config: { promptTemplate: '换了的模板' }, providers: ['BigModelMax2'], agentsDir: custom });
  assert(again.created.length === 0 && again.existing.length === 9 && before === snapshot(), '已有的同组合不重写，内容一个字不变');
  const reuse = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'glm-5.3', providers: ['BigModelMax2'], rule: 'exact', thought: 'high' }, agentsDir: custom });
  assert(reuse.status === 'ok' && reuse.fileAction === 'reuse' && reuse.name === 'zsub-bigmodelmax2-glm-5-3-high', '提前生成后 /subagent 解析同一组合是复用，本回合就能启动');
  const slash = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'DeepSeek-V4.1-Flash', providers: ['LithosAI'], rule: 'contains', thought: 'max' }, agentsDir: custom });
  assert(slash.fileAction === 'reuse' && slash.name === 'zsub-lithosai-deepseek-ai-deepseek-v4-1-flash-max', '模型名带斜杠的组合也能对上提前生成的定义');
}

// ---------- 要不要注入 AGENTS.md ----------
{
  const spec = { model: 'glm-5.3', providers: ['BigModelMax2'], rule: 'exact' };
  const on = resolveSpec({ rows, config: {}, zcConfig: {}, spec, agentsDir: tmpDir() });
  assert(on.status === 'ok' && on.injectAgentsMd === true && on.name === 'zsub-bigmodelmax2-glm-5-3-max' && /^injectAgentsMd: true$/m.test(on.content),
    '没指定、没配置时用注入的那份：名字和加这个开关之前一样，文件里写明注入');
  const off = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { ...spec, injectAgentsMd: false }, agentsDir: tmpDir() });
  assert(off.status === 'ok' && off.injectAgentsMd === false && off.name === 'zsub-bigmodelmax2-glm-5-3-max-noagentsmd' && /^injectAgentsMd: false$/m.test(off.content),
    `指定不注入时名字末尾加 noagentsmd，文件里写 injectAgentsMd: false（实际 ${off.name}）`);
  assert(off.content.includes('，不注入 AGENTS.md') && !on.content.includes('不注入 AGENTS.md') && off.summary.includes('不注入 AGENTS.md'),
    '不注入的那份在描述和摘要里注明，可用列表里好区分两行');
  const junk = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { ...spec, injectAgentsMd: 'off' }, agentsDir: tmpDir() });
  assert(junk.status === 'bad_input' && junk.message.includes('true'), 'injectAgentsMd 写成字符串时提示要写 true 或 false');
  const cfgOff = resolveSpec({ rows, config: { injectAgentsMd: false }, zcConfig: {}, spec, agentsDir: tmpDir() });
  assert(cfgOff.status === 'ok' && cfgOff.injectAgentsMd === false && cfgOff.name.endsWith('-noagentsmd'), '没指定时按配置的默认值选');
  const cfgJunk = resolveSpec({ rows, config: { injectAgentsMd: '随手的字符串' }, zcConfig: {}, spec, agentsDir: tmpDir() });
  assert(cfgJunk.status === 'ok' && cfgJunk.injectAgentsMd === true, '配置里这一项写得认不出时按注入（ZCode 的默认）');
  const override = resolveSpec({ rows, config: { injectAgentsMd: false }, zcConfig: {}, spec: { ...spec, injectAgentsMd: true }, agentsDir: tmpDir() });
  assert(override.status === 'ok' && override.injectAgentsMd === true && !override.name.endsWith('-noagentsmd'), '本次指定优先于配置默认');

  // 两份并存：同一个“模型×思考等级”注入、不注入各一份，解析时各找各的
  const dir = tmpDir();
  const planOn = resolveSpec({ rows, config: {}, zcConfig: {}, spec, agentsDir: dir });
  writeFileSync(join(dir, `${planOn.name}.md`), planOn.content);
  const planOff = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { ...spec, injectAgentsMd: false }, agentsDir: dir });
  assert(planOff.fileAction === 'create' && planOff.name === `${planOn.name}-noagentsmd`, '注入的那份已经在，不注入的那份照样新建，不抢它的');
  writeFileSync(join(dir, `${planOff.name}.md`), planOff.content);
  assert(readdirSync(dir).length === 2, '同一个组合的两份定义同时存在');
  const backOn = resolveSpec({ rows, config: { injectAgentsMd: false }, zcConfig: {}, spec: { ...spec, injectAgentsMd: true }, agentsDir: dir });
  assert(backOn.fileAction === 'reuse' && backOn.name === planOn.name, '指定注入时复用注入的那份，不会拿成不注入的');
  const backOff = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { ...spec, injectAgentsMd: false }, agentsDir: dir });
  assert(backOff.fileAction === 'reuse' && backOff.name === planOff.name, '指定不注入时复用不注入的那份');
  const cfgReuse = resolveSpec({ rows, config: { injectAgentsMd: false }, zcConfig: {}, spec, agentsDir: dir });
  assert(cfgReuse.fileAction === 'reuse' && cfgReuse.name === planOff.name, '没指定时复用配置默认的那一份');

  // 加这个开关之前生成的老文件没写这一行：算注入的那份，照常复用；不注入的那份在它旁边另建
  const old = '---\nname: zsub-old\nmodel: xiaomi-mimo/mimo-v2.6-pro\nthoughtLevel: enabled\n---\n\nx\n';
  writeFileSync(join(dir, 'zsub-old.md'), old);
  const pro = { model: 'mimo-v2.6-pro', providers: ['XiaomiMiMo'], rule: 'exact', thought: 'enabled' };
  const useOld = resolveSpec({ rows, config: {}, zcConfig: {}, spec: pro, agentsDir: dir });
  assert(useOld.fileAction === 'reuse' && useOld.name === 'zsub-old' && useOld.injectAgentsMd === true, '老文件（没写这一行）算注入的那份，照常复用');
  const besideOld = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { ...pro, injectAgentsMd: false }, agentsDir: dir });
  assert(besideOld.fileAction === 'create' && besideOld.name === 'zsub-xiaomimimo-mimo-v2-6-pro-enabled-noagentsmd', '老文件旁边新建不注入的那份');
  assert(readFileSync(join(dir, 'zsub-old.md'), 'utf8') === old && readdirSync(dir).length === 3, '老文件一个字没变，目录里现在是三份');

  // 提前生成只生成和配置默认值一致的那一份
  const genDir = tmpDir();
  generateDefinitions({ rows, config: {}, providers: ['OpenKodo'], agentsDir: genDir });
  const names = readdirSync(genDir).sort();
  assert(names.length === 4 && names.every((f) => !f.includes('noagentsmd') && /^injectAgentsMd: true$/m.test(readFileSync(join(genDir, f), 'utf8'))),
    '默认注入时提前生成的四份都是注入的那份');
  const genOffDir = tmpDir();
  generateDefinitions({ rows, config: { injectAgentsMd: false }, providers: ['OpenKodo'], agentsDir: genOffDir });
  const offNames = readdirSync(genOffDir).sort();
  assert(offNames.length === 4 && offNames.every((f) => isCompliantName(f.slice(0, -3)) && /^injectAgentsMd: false$/m.test(readFileSync(join(genOffDir, f), 'utf8'))),
    '配置成不注入时提前生成的四份都是不注入的那份');
  const planAgain = planGeneration({ rows, config: {}, zcConfig: {}, agentsDir: genOffDir });
  assert(planAgain.providers.find((p) => p.name === 'OpenKodo').missing === 4, '默认值改回注入后，这家算出来还差四份（注入的那几份）');
  const then = generateDefinitions({ rows, config: {}, providers: ['OpenKodo'], agentsDir: genOffDir });
  assert(then.created.length === 4 && then.existing.length === 0 && readdirSync(genOffDir).length === 8, '再提前生成时补上注入的四份，不注入的四份留着');
}

// ---------- 命名规则（ZCode 设置界面：字母、数字、连字符，3 到 50 个字符） ----------
{
  assert(isCompliantName('abc-12') && !isCompliantName('a.b') && !isCompliantName('a_b') && !isCompliantName('ab') && !isCompliantName('a'.repeat(51)),
    '规则本身：点、下划线、太短、太长都不合格');
  const flash = { providerId: 'xiaomi-mimo', providerName: 'XiaomiMiMo', modelId: 'mimo-v2.6-flash', level: 'enabled' };
  assert(buildName({ ...flash, injectAgentsMd: true }) === 'zsub-xiaomimimo-mimo-v2-6-flash-enabled', '模型名里的点换成连字符');
  const longest = buildName({ ...flash, injectAgentsMd: false });
  assert(longest === 'zsub-xiaomimimo-mimo-v2-6-flash-enabled-noagentsmd' && longest.length === 50, '刚好 50 个字符的不截短');
  const all = [];
  for (const r of rows) {
    for (const level of r.levels) {
      for (const inject of [true, false]) all.push({ name: buildName({ providerId: r.providerId, providerName: r.providerName, modelId: r.modelId, level, injectAgentsMd: inject }), r, level, inject });
    }
  }
  assert(all.every((x) => isCompliantName(x.name)), `清单里 ${all.length} 个组合（注入、不注入各一份）的名字全部合格`);
  assert(new Set(all.map((x) => normalizeName(x.name))).size === all.length, '名字规范化之后互不重复');
  const truncated = all.filter((x) => /-[0-9a-f]{6}$/.test(x.name));
  assert(truncated.length > 0 && truncated.every((x) => x.name.includes(`-${x.level}${x.inject ? '' : '-noagentsmd'}-`)),
    `放不下的名字：模型名那段截短，末尾加 6 位编号，等级和 noagentsmd 留着（共 ${truncated.length} 个，例如 ${truncated[0]?.name}）`);
  const twice = all.filter((x) => truncated.some((t) => t.r === x.r && t.level === x.level && t.inject === x.inject)).length;
  assert(twice === truncated.length, '同一个组合每次算出的名字一样');

  // 供应商显示名很长、连模型名的最低长度都放不下时：供应商名和模型名两段一起截短，
  // 等级和 noagentsmd 照样留着（以前这种情况下整条名字硬截，等级和 noagentsmd 会被截掉）
  const long = { providerId: 'pv-long', providerName: 'Alibaba Cloud Bailian', modelId: 'qwen3-235b-a22b-2507', injectAgentsMd: false };
  const longHigh = buildName({ ...long, level: 'high' });
  const longLow = buildName({ ...long, level: 'low' });
  assert(longHigh === 'zsub-alibaba-cloud-bai-qwen-high-noagentsmd-3da630' && longLow === 'zsub-alibaba-cloud-bail-qwen-low-noagentsmd-d2a1b2',
    `长供应商名时两段一起截短（实际 ${longHigh} / ${longLow}）`);
  const longNames = [];
  for (const providerName of ['Alibaba Cloud Bailian', 'Very Long Provider Display Name Inc', 'Google Vertex AI US', 'x'.repeat(60)])
    for (const modelId of ['glm-5.3', 'qwen3-235b-a22b-2507', 'gpt', 'm'.repeat(80)])
      for (const level of ['disabled', 'enabled', 'minimal', 'xhigh'])
        for (const inject of [true, false]) longNames.push({ name: buildName({ providerId: `pv/${providerName}`, providerName, modelId, level, injectAgentsMd: inject }), level, inject });
  assert(longNames.some((x) => /-[0-9a-f]{6}$/.test(x.name))
    && longNames.every((x) => isCompliantName(x.name) && x.name.includes(`-${x.level}${x.inject ? '' : '-noagentsmd'}`)),
    `长供应商名的 ${longNames.length} 个组合：名字合格，截短的也留着等级和 noagentsmd（例如 ${longHigh}）`);
  assert(new Set(longNames.map((x) => normalizeName(x.name))).size === longNames.length, '长供应商名截短之后名字规范化仍互不重复');

  // 加规则之前生成的老名字（带点）：用到时改成新名字，别的内容不动
  const dir = tmpDir();
  const oldName = 'zsub-xiaomimimo-mimo-v2.6-pro-enabled';
  const oldText = `---\nname: ${oldName}\ndescription: XiaomiMiMo / mimo-v2.6-pro，思考等级 enabled\nmodel: xiaomi-mimo/mimo-v2.6-pro\nthoughtLevel: enabled\n---\n\nMy own prompt for this one.\n`;
  writeFileSync(join(dir, `${oldName}.md`), oldText);
  const pro = { model: 'mimo-v2.6-pro', providers: ['XiaomiMiMo'], rule: 'exact', thought: 'enabled' };
  const plan = resolveSpec({ rows, config: { promptTemplate: '现在配置里的模板' }, zcConfig: {}, spec: pro, agentsDir: dir });
  assert(plan.fileAction === 'rename' && plan.renamedFrom === oldName && plan.name === 'zsub-xiaomimimo-mimo-v2-6-pro-enabled', `老名字的解析结果是改名（实际 ${plan.fileAction} ${plan.name}）`);
  assert(plan.content === oldText.replace(`name: ${oldName}`, 'name: zsub-xiaomimimo-mimo-v2-6-pro-enabled'), '改名字只换 name 那一行，老文件里自己的系统提示词照原样留着');
  assert(plan.summary.includes('改名为'), '摘要里写明是改名');
  assert(readdirSync(dir).join() === `${oldName}.md`, '只解析不写入时老文件不动');
  const beside = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { ...pro, injectAgentsMd: false }, agentsDir: dir });
  assert(beside.fileAction === 'create' && beside.name === 'zsub-xiaomimimo-mimo-v2-6-pro-enabled-noagentsmd', '老名字旁边建不注入的那份，用的还是新名字');
}

// ---------- 语音模型不提前生成 ----------
{
  assert(isVoiceModel('mimo-v2.5-asr') && isVoiceModel('mimo-v2.5-tts-voiceclone') && isVoiceModel('mimo-v2.5-tts-voicedesign'), '名字里带 asr、tts 的是语音模型');
  assert(!isVoiceModel('mimo-v2.6-flash') && !isVoiceModel('deepseek-v4.1-flash') && !isVoiceModel('glm-5.3') && !isVoiceModel('claude-haiku-5-5')
    && !isVoiceModel('ttsomething') && !isVoiceModel('nasr-x'), '别的模型不会被当成语音模型');
  const dir = tmpDir();
  const out = generateDefinitions({ rows, config: {}, providers: ['XiaomiMiMo'], agentsDir: dir });
  assert(out.created.length === 6 && out.providers[0].models === 3 && out.providers[0].definitions === 6 && readdirSync(dir).length === 6,
    `提前生成 XiaomiMiMo 只有 3 个模型 6 份（实际新建 ${out.created.length}）`);
  assert(out.voiceSkipped.length === 3 && out.voiceSkipped.every((v) => v.providerName === 'XiaomiMiMo' && isVoiceModel(v.modelId)), `跳过的语音模型列在 voiceSkipped 里（实际 ${JSON.stringify(out.voiceSkipped)}）`);
  const onDemand = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'mimo-v2.5-asr', providers: ['XiaomiMiMo'], rule: 'exact' }, agentsDir: dir });
  assert(onDemand.status === 'ok' && onDemand.fileAction === 'create', '用户点名要用语音模型时照常按需创建');
  // 提前生成遇到老名字的定义：顺手改成新名字
  const oldDir = tmpDir();
  writeFileSync(join(oldDir, 'zsub-openkodo-deepseek-v4.1-flash-1017-low.md'), '---\nname: zsub-openkodo-deepseek-v4.1-flash-1017-low\ndescription: x\nmodel: new-provider-4/deepseek-v4.1-flash-1017\nthoughtLevel: low\n---\n\nx\n');
  const migrated = generateDefinitions({ rows, config: {}, providers: ['OpenKodo'], agentsDir: oldDir });
  assert(migrated.renamed.length === 1 && migrated.created.length === 3 && migrated.existing.length === 0 && readdirSync(oldDir).length === 4
    && !existsSync(join(oldDir, 'zsub-openkodo-deepseek-v4.1-flash-1017-low.md')), '提前生成时把老名字的那份改成新名字，再补上其余的');
}

// ---------- 跨平台与命令行入口 ----------
{
  assert(normalizeName('Ａ-Ｂ') === normalizeName('a-b'), '命名查重的规范化含 NFKC（全角半角视为同名）');

  // Windows 换行（CRLF）的定义文件也要认得出来：复用判定与审计都不能出错
  const dir = tmpDir();
  writeFileSync(join(dir, 'zsub-crlf.md'), '---\r\nname: zsub-crlf\r\nmodel: xiaomi-mimo/mimo-v2.6-pro\r\nthoughtLevel: enabled\r\n---\r\n\r\nx\r\n');
  const plan = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'mimo-v2.6-pro', providers: ['XiaomiMiMo'], rule: 'exact', thought: 'enabled' }, agentsDir: dir });
  assert(plan.status === 'ok' && plan.fileAction === 'reuse' && plan.name === 'zsub-crlf', 'CRLF 定义文件照常复用，不重复生成');
  assert(auditDefinitions({ rows, agentsDir: dir }).length === 0, 'CRLF 定义文件审计不误报');
}

{
  // 命令行入口：清单读不到、--pick 不合法时给友好 JSON，不抛堆栈
  const lib = join(here, '..', 'lib', 'resolve.mjs');
  const run = (...a) => JSON.parse(execFileSync(process.execPath, [lib, ...a], { encoding: 'utf8' }));
  const miss = run('resolve', '--models-file', join(tmpDir(), 'nope.txt'), '--spec', '{"model":"x"}');
  assert(miss.status === 'bad_input' && miss.message.includes('读不到模型清单文件'), '清单文件读不到时给友好提示');
  const auditMiss = run('audit', '--models-file', join(tmpDir(), 'nope.txt'));
  assert(typeof auditMiss.error === 'string' && auditMiss.stale.length === 0, '审计时清单读不到也不抛堆栈');
  const modelsFile = join(here, 'fixtures', 'listmodels.txt');
  const spec = '{"model":"DeepSeek-V4.1-Flash","providers":["LithosAI"],"rule":"contains"}';
  const badPick = run('resolve', '--models-file', modelsFile, '--spec', spec, '--pick', 'abc');
  assert(badPick.status === 'bad_input' && badPick.message.includes('--pick'), '--pick 不合法时给友好提示');
  const noPickValue = run('resolve', '--models-file', modelsFile, '--spec', spec, '--pick');
  assert(noPickValue.status === 'bad_input', '--pick 漏值不会悄悄选中第一个候选');
  // 手改配置的几种常见写错：都不抛异常，给能看懂的提示或按能认的部分继续
  const strProviders = resolveSpec({ rows, config: {}, zcConfig: {}, spec: { model: 'mimo-v2.6-pro', providers: 'OpenKodo' }, agentsDir: tmpDir() });
  assert(strProviders.status === 'bad_input' && strProviders.message.includes('数组'), 'providers 写成字符串时提示要写成数组');
  const strConfig = resolveSpec({ rows, config: { providerOrder: ['XiaomiMiMo'] }, zcConfig: {}, spec: { model: 'mimo-v2.6-pro', rule: 'exact' }, agentsDir: tmpDir() });
  assert(strConfig.status === 'ok' && strConfig.chosen.providerId === 'xiaomi-mimo', '配置里的顺序项写成纯字符串也能认');
  const badZc = resolveSpec({ rows, config: {}, zcConfig: { config: { providerOrder: 'bad' } }, spec: { model: 'mimo-v2.6-pro', rule: 'exact' }, agentsDir: tmpDir() });
  assert(badZc.status === 'ok', 'ZCode 供应商顺序的格式不对时按清单顺序继续，不崩');
  const scratch = execFileSync(process.execPath, [lib, 'scratch'], { encoding: 'utf8' }).trim();
  assert(scratch === join(TMP_BASE, 'subagent') && existsSync(scratch), 'scratch 子命令输出并创建暂存目录（有 /var/tmp 就放那里）');
  // 没有 /var/tmp 的系统（Windows）：退回系统临时目录。用预加载脚本假装这个目录不存在来模拟
  const noVarTmp = join(tmpDir(), 'no-var-tmp.cjs');
  writeFileSync(noVarTmp, "const fs = require('node:fs');\nconst orig = fs.existsSync;\nfs.existsSync = (p) => (String(p) === '/var/tmp' ? false : orig(p));\n");
  const sysTmp = tmpDir();
  const fallback = execFileSync(process.execPath, ['-r', noVarTmp, lib, 'scratch'], { encoding: 'utf8', env: { ...process.env, TMPDIR: sysTmp, TEMP: sysTmp, TMP: sysTmp } }).trim();
  assert(fallback === join(sysTmp, 'subagent') && existsSync(fallback), '没有 /var/tmp 时暂存目录退回系统临时目录');
  // gen：不带 --providers 只列清单，带了就按供应商生成
  const genDir = tmpDir();
  const genPlan = run('gen', '--models-file', modelsFile, '--agents-dir', genDir);
  assert(genPlan.status === 'ok' && genPlan.providers.some((p) => p.name === 'OpenKodo' && p.definitions === 4), '命令行 gen 不带 --providers 时列出每家供应商和定义数');
  const genOut = run('gen', '--models-file', modelsFile, '--agents-dir', genDir, '--providers', 'OpenKodo');
  assert(genOut.status === 'ok' && genOut.created.length === 4 && readdirSync(genDir).length === 4, `命令行 gen 按供应商生成定义（目录里实际 ${readdirSync(genDir).length} 个文件）`);
  const genMiss = run('gen', '--models-file', join(tmpDir(), 'nope.txt'));
  assert(genMiss.status === 'bad_input' && genMiss.message.includes('读不到模型清单文件'), 'gen 遇到读不到的清单时给友好提示');
  // injectAgentsMd：经 --spec 传进去，注入和不注入给出两个不同的定义
  const cliDir = tmpDir();
  const injectSpec = (extra) => JSON.stringify({ model: 'claude-haiku-5-5', providers: ['OpenCode1'], rule: 'exact', ...extra });
  const cliOn = run('resolve', '--models-file', modelsFile, '--spec', injectSpec({}), '--agents-dir', cliDir);
  const cliOff = run('resolve', '--models-file', modelsFile, '--spec', injectSpec({ injectAgentsMd: false }), '--agents-dir', cliDir);
  assert(cliOn.name === 'zsub-opencode1-claude-haiku-5-5-enabled' && cliOff.name === 'zsub-opencode1-claude-haiku-5-5-enabled-noagentsmd',
    `命令行 resolve 按注入与否给出两个名字（实际 ${cliOn.name} / ${cliOff.name}）`);
  const cliJunk = run('resolve', '--models-file', modelsFile, '--spec', injectSpec({ injectAgentsMd: 'off' }), '--agents-dir', cliDir);
  assert(cliJunk.status === 'bad_input' && cliJunk.message.includes('injectAgentsMd'), 'injectAgentsMd 写错类型时给友好提示');
  const cliNull = run('resolve', '--models-file', modelsFile, '--spec', injectSpec({ injectAgentsMd: null }), '--agents-dir', cliDir);
  assert(cliNull.status === 'ok' && cliNull.injectAgentsMd === true, 'injectAgentsMd 写成 null 时当作没指定');
  // 模型清单一条都没解析出来时审计要报 error，不能把生成文件都判成失效
  const emptyFile = join(tmpDir(), 'empty.txt');
  writeFileSync(emptyFile, '<models count="0">\n</models>\n');
  const auditEmpty = run('audit', '--models-file', emptyFile);
  assert(typeof auditEmpty.error === 'string' && auditEmpty.stale.length === 0, '清单里一条模型都没有时审计报 error，不判失效');
  // --write：先写临时文件再改名，目录里只落下定义文件本身
  const agents = tmpDir();
  const written = JSON.parse(execFileSync(process.execPath, [lib, 'resolve', '--models-file', modelsFile, '--spec', '{"model":"claude-haiku-5-5","providers":["OpenCode1"],"rule":"exact"}', '--agents-dir', agents, '--write'], { encoding: 'utf8' }));
  const files = readdirSync(agents);
  assert(written.written === true && files.length === 1 && files[0] === written.fileName, `--write 只落下定义文件本身（实际 ${files.join(',')}）`);
  const writtenAgain = JSON.parse(execFileSync(process.execPath, [lib, 'resolve', '--models-file', modelsFile, '--spec', '{"model":"claude-haiku-5-5","providers":["OpenCode1"],"rule":"exact"}', '--agents-dir', agents, '--write'], { encoding: 'utf8' }));
  assert(writtenAgain.fileAction === 'reuse' && writtenAgain.written === false, '已有同名定义文件时不重复写');
  // --spec-file：把 spec 存成文件再传路径，命令行里就不用给 JSON 加转义（Windows 的 cmd 里尤其需要）
  const specFile = join(tmpDir(), 'spec.json');
  writeFileSync(specFile, '\uFEFF{"model":"claude-haiku-5-5","providers":["OpenCode1"],"rule":"exact"}');
  const viaFile = run('resolve', '--models-file', modelsFile, '--spec-file', specFile);
  assert(viaFile.status === 'ok' && viaFile.chosen.modelId === 'claude-haiku-5-5', '--spec-file 能代替 --spec，带 BOM 的文件也认');
  const badFile = run('resolve', '--models-file', modelsFile, '--spec-file', join(tmpDir(), 'nope.json'));
  assert(badFile.status === 'bad_input' && badFile.message.includes('--spec-file'), '--spec-file 读不到时给友好提示');
  const notObject = run('resolve', '--models-file', modelsFile, '--spec', '[1,2]');
  assert(notObject.status === 'bad_input' && notObject.message.includes('JSON 对象'), '--spec 不是 JSON 对象时报 bad_input');
  // 改名字（--write）：老文件换成新名字的，内容只变了 name 那一行
  const renameDir = tmpDir();
  const renameSpec = '{"model":"glm-5.3","providers":["BigModelMax2"],"rule":"exact","thought":"high"}';
  writeFileSync(join(renameDir, 'zsub-bigmodelmax2-glm-5.3-high.md'), '---\nname: zsub-bigmodelmax2-glm-5.3-high\ndescription: x\nmodel: 95e62afc-bd79-40ce-b772-7fbf7df9c04f/glm-5.3\nthoughtLevel: high\n---\n\nkeep me\n');
  const renamePlan = run('resolve', '--models-file', modelsFile, '--spec', renameSpec, '--agents-dir', renameDir);
  assert(renamePlan.fileAction === 'rename' && renamePlan.renamedFrom === 'zsub-bigmodelmax2-glm-5.3-high' && readdirSync(renameDir).join() === 'zsub-bigmodelmax2-glm-5.3-high.md',
    '命令行 resolve 不带 --write 时只报告要改名，不动文件');
  const renamed = JSON.parse(execFileSync(process.execPath, [lib, 'resolve', '--models-file', modelsFile, '--spec', renameSpec, '--agents-dir', renameDir, '--write'], { encoding: 'utf8' }));
  assert(renamed.written === true && readdirSync(renameDir).join() === 'zsub-bigmodelmax2-glm-5-3-high.md', `--write 之后老文件没了，只剩新名字的（实际 ${readdirSync(renameDir).join()}）`);
  assert(readFileSync(join(renameDir, 'zsub-bigmodelmax2-glm-5-3-high.md'), 'utf8') === renamed.content && readFileSync(join(renameDir, 'zsub-bigmodelmax2-glm-5-3-high.md'), 'utf8').endsWith('keep me\n'),
    '新文件就是解析结果里的内容，老文件里自己的提示词留着');
  const afterRename = run('resolve', '--models-file', modelsFile, '--spec', renameSpec, '--agents-dir', renameDir, '--write');
  assert(afterRename.fileAction === 'reuse' && afterRename.written === false, '改完之后同一组合是复用，不再写');
  // 启动器：先看 PATH 里有 node 时能不能直接用；再看 PATH 里没有 node 时能不能把脚本跑起来
  const libDir = join(here, '..', 'lib');
  const zcode = ['/opt/ZCode/zcode', '/usr/lib/zcode/zcode', '/usr/share/zcode/zcode', join(os.homedir(), '.local/share/ZCode/zcode'), '/Applications/ZCode.app/Contents/MacOS/ZCode'].find((p) => existsSync(p));
  if (process.platform === 'win32') {
    // 照命令说明里的写法调：整条命令交给 cmd 执行（ZCode 执行命令行的方式），不在外面再套 cmd /c。
    // 套了的话引号多于两个，cmd 会去掉首尾的引号，插件路径里有空格时就在空格处断开
    const quote = (p) => (/\s/.test(p) ? `"${p}"` : p);
    const out = spawnSync([quote(join(libDir, 'runtime-win.cmd')), quote(lib), 'scratch'].join(' '), { shell: true, encoding: 'utf8' });
    assert((out.status === 0 && out.stdout.trim().length > 0) || out.status === 127, `Windows 启动器要么跑起来、要么按 127 退出（退出码 ${out.status}，输出 ${out.stdout.trim()}${out.stderr.trim()}）`);
  } else {
    if (existsSync('/usr/bin/node') || existsSync('/bin/node')) {
      const out = spawnSync('/bin/sh', [join(libDir, 'runtime.cmd'), lib, 'scratch'], { encoding: 'utf8', env: { ...process.env, PATH: '/usr/bin:/bin' } });
      assert(out.status === 0 && out.stdout.trim().length > 0, `PATH 里有 node 时启动器直接用它（退出码 ${out.status}，输出 ${out.stdout.trim()}${out.stderr.trim()}）`);
    }
    // PATH 只留启动器要用的几个命令，HOME 指向空目录（nvm 的目录也就不存在了）。常见安装位置里的 node
    // （比如 /usr/bin/node）拦不住：机器上有它时启动器用的仍是它，“改用 ZCode 自带的运行时”这一步只有
    // 真没装 node 的机器才会走到
    const binDir = tmpDir();
    for (const tool of ['sort', 'tail', 'uname']) {
      const found = spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      if (found) symlinkSync(found, join(binDir, tool));
    }
    const out = spawnSync('/bin/sh', [join(libDir, 'runtime.cmd'), lib, 'scratch'], { encoding: 'utf8', env: { ...process.env, PATH: binDir, HOME: tmpDir() } });
    if (zcode) assert(out.status === 0 && out.stdout.trim().length > 0, `PATH 里没有 node 时启动器仍能把脚本跑起来，用常见位置的 node 或 ZCode 自带的运行时（退出码 ${out.status}，输出 ${out.stdout.trim()}${out.stderr.trim()}）`);
    else assert(out.status === 0 || out.status === 127, `PATH 里没有 node 也没有 ZCode 时，要么用常见位置的 node 跑起来、要么按 127 退出（退出码 ${out.status}）`);
  }
}

for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
console.log(failed ? '有失败用例' : '全部通过');
process.exit(failed ? 1 : 0);
