// antigravity 插件回归测试：node ui-plugins/antigravity/test/run.mjs
// 纯转换测试直接跑；涉及 ~/.zcode 读写与网关请求的测试放进假 HOME 子进程，不碰本机真实配置。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as catalog from '../lib/catalog.mjs';
import * as configMod from '../lib/config.mjs';
import * as gemini from '../lib/gemini-native.mjs';
import * as anthropic from '../lib/anthropic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB_URL = (name) => new URL(`../lib/${name}`, import.meta.url).href;

let passed = 0;
let failed = 0;
const asyncTests = [];

function t(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      asyncTests.push(r.then(
        () => { passed += 1; console.log(`✓ ${name}`); },
        (e) => { failed += 1; console.log(`✗ ${name}\n  ${e.message}`); },
      ));
      return;
    }
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`✗ ${name}\n  ${e.stack || e.message}`);
  }
}

function makeFakeHome(setup) {
  const base = process.platform === 'win32' ? os.tmpdir() : (fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'ag-test-'));
  fs.mkdirSync(path.join(dir, '.zcode', 'v2'), { recursive: true });
  setup?.(dir);
  return dir;
}

function fakeHomeEnv(dir) {
  return { ...process.env, HOME: dir, USERPROFILE: dir, ZCODE_DATA_BASE_DIR: '' };
}

function inFakeHome(setup, body) {
  const dir = makeFakeHome(setup);
  const script = `
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import * as catalog from ${JSON.stringify(LIB_URL('catalog.mjs'))};
import * as providerSync from ${JSON.stringify(LIB_URL('provider-sync.mjs'))};
import * as gatewayMod from ${JSON.stringify(LIB_URL('gateway.mjs'))};
import * as configMod from ${JSON.stringify(LIB_URL('config.mjs'))};
import * as paths from ${JSON.stringify(LIB_URL('paths.mjs'))};
Promise.resolve().then(async () => { ${body} }).then(
  (r) => console.log('__RESULT__' + JSON.stringify({ ok: true, r })),
  (e) => console.log('__RESULT__' + JSON.stringify({ ok: false, e: String((e && e.message) || e) })),
);
`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: fakeHomeEnv(dir),
    encoding: 'utf8',
    timeout: 30000,
  });
  const line = out.split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) throw new Error(`子进程没有返回结果：${out.slice(0, 500)}`);
  const res = JSON.parse(line.slice('__RESULT__'.length));
  if (!res.ok) throw new Error(res.e);
  return { result: res.r, dir };
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

// —— 模型目录 ——

t('默认启用模型是四个 Gemini 4 模型，运行时 ID 映射正确', () => {
  assert.deepEqual(configMod.DEFAULT_ENABLED_MODELS, [
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'gemini-4-argon',
  ]);
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-carbon'), 'high'), 'gemini-4-carbon-high');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-neon'), 'high'), 'gemini-4-neon-xhigh');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-hydrogen'), 'low'), 'gemini-4-hydrogen-xhigh');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-argon'), 'xhigh'), 'gemini-4-argon-high');
  const carbon = catalog.getModel('gemini-4-carbon');
  assert.equal(carbon.contextWindow, 1048576);
  assert.equal(carbon.maxTokens, 65536);
  assert.deepEqual(carbon.reasoningEfforts, ['low', 'medium', 'high']);
  assert.deepEqual(catalog.getModel('gemini-4-neon').reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
});

t('账号模型目录匹配 Gemini 4 运行时模型', () => {
  const models = {
    'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)' },
    'gemini-4-neon-xhigh': { displayName: 'Gemini 4 Neon (XHigh)' },
    'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)' },
    'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)' },
  };
  for (const model of catalog.CLIENT_MODELS.filter((m) => m.id.startsWith('gemini-4-'))) {
    const hits = catalog.availableModelMatches(models, model);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].runtimeId, catalog.resolveStaticRuntimeModel(model, 'high'));
  }
  const disabled = catalog.availableModelMatches({
    'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon' },
    'gemini-4-hydrogen-sonar': { displayName: 'Gemini 4 Hydrogen Sonar' },
  }, catalog.getModel('gemini-4-carbon'));
  assert.equal(disabled.length, 0);
  assert.equal(catalog.availableModelMatches({
    'gemini-4-hydrogen-sonar': { displayName: 'Gemini 4 Hydrogen Sonar' },
  }, catalog.getModel('gemini-4-hydrogen'))[0].runtimeId, 'gemini-4-hydrogen-sonar');
});

// —— Gemini 原生协议转换 ——

t('Gemini 请求转换：包装、角色、工具名、schema、签名、函数响应分组', () => {
  const sig = 'abc123validSignature1234567890123456789012345678901234567890';
  const body = {
    model: 'gemini-4-carbon',
    systemInstruction: { parts: [{ text: 'sys prompt' }] },
    contents: [
      { role: 'user', parts: [{ text: '你好' }] },
      {
        role: 'model',
        parts: [
          { text: '旧回答', thoughtSignature: 'short' },
          { thought: true, text: '思考', thoughtSignature: sig },
          { functionCall: { name: 'read_file', args: { path: '/a' } } },
        ],
      },
      { role: 'user', parts: [{ functionResponse: { name: '', response: { result: 'ok' }, thoughtSignature: 'bad' } }] },
    ],
    tools: [{ functionDeclarations: [
      { name: 'read_file', parameters: { type: 'object', title: 'Read', additionalProperties: false, properties: { path: { type: ['string', 'null'], title: 'Path' } }, required: ['path', 'ghost'] } },
      { name: 'read_file', parameters: { type: 'object' } },
    ] }],
    generationConfig: { thinking_config: { thinking_level: 'high' }, max_output_tokens: 2048 },
  };
  const built = gemini.buildAntigravityGeminiRequest({
    body,
    modelId: 'gemini-4-carbon',
    projectId: 'proj-1',
    runtimeModel: 'gemini-4-carbon-high',
  });
  const p = built.payload;
  assert.equal(p.project, 'proj-1');
  assert.equal(p.model, 'gemini-4-carbon-high');
  assert.equal(p.requestType, 'agent');
  assert.equal(p.userAgent, 'antigravity');
  assert.match(p.requestId, /^agent-/);
  assert.match(p.request.sessionId, /^-\d+$/);
  assert.equal(p.request.model, undefined);
  assert.equal(p.request.safetySettings, undefined);
  assert.deepEqual(p.request.generationConfig, { thinkingConfig: { thinkingLevel: 'high' }, maxOutputTokens: 2048 });
  assert.equal(p.request.tools[0].functionDeclarations.length, 1, '重复工具声明去重');
  const decl = p.request.tools[0].functionDeclarations[0];
  assert.equal(decl.parameters, undefined);
  assert.equal(decl.parametersJsonSchema.additionalProperties, undefined);
  assert.equal(decl.parametersJsonSchema.title, undefined);
  assert.equal(decl.parametersJsonSchema.properties.path.type, 'string');
  assert.deepEqual(decl.parametersJsonSchema.required, ['path']);
  // 旧文本 part 的过短签名被去掉；思考 part 的合法签名保留
  const modelParts = p.request.contents[1].parts;
  assert.equal(modelParts[0].thoughtSignature, undefined);
  assert.equal(modelParts[1].thoughtSignature, sig);
  // 第一个 functionCall 缺签名时补 skip 哨兵
  assert.equal(modelParts[2].thoughtSignature, 'skip_thought_signature_validator');
  // 函数响应被归入 role=function，空函数名从调用补回，签名被去掉
  const fnContent = p.request.contents.find((c) => c.role === 'function');
  assert.ok(fnContent);
  const fr = fnContent.parts[0].functionResponse;
  assert.equal(fr.name, decl.name);
  assert.equal(fr.thoughtSignature, undefined);
});

t('systemInstruction 429 回退：合并进首条 user 内容', () => {
  const payload = {
    project: 'p',
    model: 'gemini-4-hydrogen-xhigh',
    request: {
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    },
  };
  const next = gemini.moveSystemInstructionToContents(payload);
  assert.equal(next.request.systemInstruction, undefined);
  assert.equal(next.request.contents[0].role, 'user');
  const texts = next.request.contents[0].parts.map((part) => part.text).join('');
  assert.ok(texts.includes('sys'));
  assert.ok(texts.includes('hello'));
  assert.ok(payload.request.systemInstruction);
});

t('Gemini 响应转换：拆 response、恢复工具名与 usageMetadata、合并文本块', () => {
  const map = new Map([['read_file_2', 'read/file']]);
  const chunk1 = gemini.unwrapAntigravityGeminiChunk({
    response: {
      responseId: 'r1',
      modelVersion: 'gemini-4-carbon-high',
      candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'read_file_2', args: { a: 1 } } }] } }],
      cpaUsageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
    },
  }, map);
  assert.equal(chunk1.candidates[0].content.parts[0].functionCall.name, 'read/file');
  assert.deepEqual(chunk1.usageMetadata, { promptTokenCount: 5, candidatesTokenCount: 2 });
  assert.equal(chunk1.cpaUsageMetadata, undefined);

  const merged = gemini.mergeGeminiChunks([
    { candidates: [{ content: { role: 'model', parts: [{ text: 'A' }] } }], modelVersion: 'm' },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'B' }] }, finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 3 } },
  ]);
  assert.equal(merged.candidates[0].content.parts[0].text, 'AB');
  assert.equal(merged.candidates[0].finishReason, 'STOP');
  assert.equal(merged.usageMetadata.totalTokenCount, 3);
  assert.equal(merged.modelVersion, 'm');
});

t('Gemini 请求转换：snake_case 输入与 Claude 签名规则', () => {
  const body = {
    contents: [
      { role: 'model', parts: [{ text: '', thought: true, thoughtSignature: 'sig' }, { function_call: { name: 'f', args: {} }, thought_signature: 'sig' }] },
      { role: 'user', parts: [{ text: 'hi' }] },
    ],
    system_instruction: 'be nice',
    tool_config: { function_calling_config: { mode: 'ANY', allowed_function_names: ['f'] } },
  };
  const { request } = gemini.normalizeGeminiRequest(body, 'claude-sonnet-4-6');
  assert.deepEqual(request.systemInstruction, { parts: [{ text: 'be nice' }] });
  assert.equal(request.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.equal(request.toolConfig.functionCallingConfig.allowedFunctionNames[0], 'f');
  const parts = request.contents[0].parts;
  assert.equal(parts.length, 1, 'Claude 目标是空思考块被丢掉，functionCall 签名被移除');
  assert.ok(parts[0].functionCall);
  assert.equal(parts[0].thoughtSignature, undefined);
});

// —— Anthropic 兼容协议（legacy） ——

t('Anthropic 请求转换与 SSE 输出仍可用', () => {
  const body = {
    model: 'gemini-4-carbon',
    max_tokens: 256,
    system: 'sys',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 'sig' }, { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }] },
    ],
    tools: [{ name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
  };
  const built = anthropic.buildAntigravityRequest({ body, modelId: 'gemini-4-carbon', projectId: 'p', runtimeModel: 'gemini-4-carbon-high' });
  assert.equal(built.payload.model, 'gemini-4-carbon-high');
  assert.equal(built.payload.request.contents[1].parts[0].thought, true);
  assert.ok(built.payload.request.tools[0].functionDeclarations[0].parametersJsonSchema);
  const upstream = `data: ${JSON.stringify({
    response: {
      responseId: 'r1',
      modelVersion: 'gemini-4-carbon-high',
      candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
    },
  })}\n\ndata: [DONE]\n`;
  const events = anthropic.antigravityTextToEvents(upstream, { modelId: 'gemini-4-carbon', toolNameMap: built.toolNameMap });
  const message = anthropic.eventsToAnthropicMessage(events, { fallbackModel: 'gemini-4-carbon' });
  assert.equal(message.content[0].text, 'OK');
  assert.equal(message.stop_reason, 'end_turn');
  assert.equal(events[0].event, 'message_start');
  assert.equal(events[events.length - 1].event, 'message_stop');
});

// —— 供应商配置同步（假 HOME） ——

const baseSyncSetup = (dir) => {
  const v2 = path.join(dir, '.zcode', 'v2');
  fs.writeFileSync(path.join(v2, 'config.json'), JSON.stringify({
    provider: {
      other: { name: 'Other', kind: 'anthropic', options: { baseURL: 'http://other' }, models: {} },
    },
  }, null, 2));
  fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify({
    schemaVersion: 1,
    config: {
      providerOrder: ['other'],
      providerConfigRules: {
        providerRules: [{ providerId: 'other', providerName: 'Other', enabled: true, config: { api: { type: 'anthropic-messages', baseUrl: 'http://other' }, personalModelIds: [], modelOrder: [] } }],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  }, null, 2));
};

const syncBody = `
const config = { port: 18080, apiKey: 'local-key', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-argon'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
const r = providerSync.syncZCodeProvider({ config, models });
const legacy = JSON.parse(fs.readFileSync(paths.zcodeConfigPath(), 'utf8'));
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
const provider = legacy.provider['zcode-antigravity-plugin'];
const rule = modern.config.providerConfigRules.providerRules.find((x) => x.providerId === 'zcode-antigravity-plugin');
const modelRule = modern.config.modelConfigRules.providerModelRules.find((x) => x.providerId === 'zcode-antigravity-plugin' && x.modelId === 'gemini-4-carbon');
const backups = fs.readdirSync(paths.backupDir());
const removed = providerSync.removeZCodeProvider({ config });
const legacy2 = JSON.parse(fs.readFileSync(paths.zcodeConfigPath(), 'utf8'));
const modern2 = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
return { r, provider, rule, modelRule, backups, removed, legacy2Keys: Object.keys(legacy2.provider), rules2: modern2.config.providerConfigRules.providerRules.map((x) => x.providerId), modelRules2: modern2.config.modelConfigRules.providerModelRules.length, otherRule: modern.config.providerConfigRules.providerRules.find((x) => x.providerId === 'other'), selection: modern.config.defaultModelSelection };
`;

t('协议转换边界：schema、合并、工具响应顺序、thinking 与流式字段', () => {
  const { request } = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{
      functionDeclarations: [{
        name: 'f',
        parameters: {
          type: 'object',
          $defs: { Foo: { type: 'string', enum: ['a', 'b'] } },
          properties: { x: { $ref: '#/$defs/Foo' }, user_name: { type: 'string' } },
          required: ['user_name'],
        },
      }],
    }],
    generationConfig: {
      response_schema: {
        type: 'object',
        properties: { user_name: { type: 'string' } },
        required: ['user_name'],
      },
    },
  }, 'gemini-4-carbon');
  assert.deepEqual(Object.keys(request.generationConfig.responseSchema.properties), ['user_name']);
  const declSchema = request.tools[0].functionDeclarations[0].parametersJsonSchema;
  assert.deepEqual(declSchema.properties.x, { enum: ['a', 'b'], type: 'string' });
  assert.deepEqual(Object.keys(declSchema.properties), ['x', 'user_name']);

  const merged = gemini.mergeGeminiChunks([
    { candidates: [{ index: 0, safetyRatings: [] }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'A', thoughtSignature: 'sig1' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'B', thoughtSignature: 'sig2' }] }, finishReason: 'STOP' }] },
  ]);
  const mergedParts = merged.candidates[0].content.parts;
  assert.equal(mergedParts.map((p) => p.text).join(''), 'AB');
  assert.deepEqual(mergedParts.map((p) => p.thoughtSignature), ['sig1', 'sig2']);

  const cli = gemini.normalizeGeminiRequest({
    contents: [
      { role: 'model', parts: [{ functionCall: { name: 'f', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: '', response: {} } }, { text: 'keep me' }] },
    ],
  }, 'gemini-4-carbon');
  assert.equal(cli.request.contents[0].role, 'model');
  assert.equal(cli.request.contents[1].role, 'function');
  assert.ok(cli.request.contents.some((c) => c.role === 'user' && c.parts[0].text === 'keep me'));
  const orphan = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ functionResponse: { name: 'f', response: { result: 'x' } } }] }],
  }, 'gemini-4-carbon');
  assert.equal(orphan.request.contents.length, 1);
  assert.equal(orphan.request.contents[0].role, 'function');

  const body = {
    model: 'gemini-4-carbon',
    max_tokens: 256,
    messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }, { type: 'text', text: '看图' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'f', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'done' }, { type: 'text', text: 'after' }] },
    ],
    tools: [{
      name: 'f',
      input_schema: {
        type: 'object',
        $defs: { Choice: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
        properties: { choice: { $ref: '#/$defs/Choice' } },
      },
    }],
  };
  const built = anthropic.buildAntigravityRequest({ body, modelId: 'gemini-4-carbon', projectId: 'p', runtimeModel: 'gemini-4-carbon-high' });
  const contents = built.payload.request.contents;
  assert.ok(contents[0].parts.some((p) => p.fileData?.fileUri === 'https://example.com/a.png'));
  const modelIndex = contents.findIndex((c) => c.role === 'model');
  const responseIndex = contents.findIndex((c) => c.parts.some((p) => p.functionResponse));
  const afterIndex = contents.findIndex((c) => c.parts.some((p) => p.text === 'after'));
  assert.ok(modelIndex >= 0 && responseIndex > modelIndex && afterIndex > responseIndex);
  const toolSchema = built.payload.request.tools[0].functionDeclarations[0].parametersJsonSchema
    || built.payload.request.tools[0].functionDeclarations[0].parameters;
  assert.ok(toolSchema.$defs?.Choice?.anyOf?.length === 2);
  assert.equal(toolSchema.properties.choice.$ref, '#/$defs/Choice');

  const claudeBody = {
    model: 'claude-opus-4-6',
    max_tokens: 100,
    thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [{ role: 'user', content: 'hi' }],
    tools: body.tools,
  };
  const claudeBuilt = anthropic.buildAntigravityRequest({ body: claudeBody, modelId: 'claude-opus-4-6', projectId: 'p', runtimeModel: 'claude-opus-4-6-thinking' });
  assert.equal(claudeBuilt.payload.request.generationConfig.maxOutputTokens, 100);
  assert.equal(claudeBuilt.payload.request.generationConfig.thinkingConfig, undefined);
  const legacySchema = claudeBuilt.payload.request.tools[0].functionDeclarations[0].parameters;
  assert.ok(legacySchema.$defs?.Choice?.anyOf?.length === 2);
  assert.equal(legacySchema.properties.choice.$ref, '#/$defs/Choice');

  const events = anthropic.antigravityTextToEvents(`data: ${JSON.stringify({
    response: {
      responseId: 'r1',
      modelVersion: 'gemini-4-carbon-high',
      candidates: [{ content: { parts: [{ function_call: { name: 'f', args: '{"x":1}' }, thought_signature: 'sig' }] }, finish_reason: 'STOP' }],
      usage_metadata: { promptTokenCount: 6, candidatesTokenCount: 2 },
    },
  })}\n\ndata: [DONE]\n`, { modelId: 'gemini-4-carbon' });
  assert.deepEqual(events[0].data.message.usage, { input_tokens: 6, output_tokens: 2 });
  const streamed = anthropic.eventsToAnthropicMessage(events, { fallbackModel: 'gemini-4-carbon' });
  assert.equal(streamed.model, 'gemini-4-carbon');
  const toolBlock = streamed.content.find((b) => b.type === 'tool_use');
  assert.equal(toolBlock.name, 'f');
  assert.deepEqual(toolBlock.input, { x: 1 });
  assert.equal(streamed.stop_reason, 'tool_use');
  const safetyEvents = anthropic.antigravityTextToEvents(`data: ${JSON.stringify({
    response: { candidates: [{ content: { parts: [{ text: 'blocked' }] }, finishReason: 'SAFETY' }] },
  })}\n`, { modelId: 'gemini-4-carbon' });
  assert.equal(anthropic.eventsToAnthropicMessage(safetyEvents, { fallbackModel: 'gemini-4-carbon' }).stop_reason, 'refusal');
});

t('模型目录精确匹配与思考档位', () => {
  const models = {
    'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)' },
    'claude-sonnet-5-5-high': { displayName: 'Claude Sonnet 5.5 (High)' },
    'gpt-oss-20b-medium': { displayName: 'GPT-OSS 20B' },
    'gpt-4-5': { displayName: 'Other' },
    'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B' },
  };
  assert.equal(catalog.availableModelMatches(models, catalog.getModel('claude-opus-4-6')).length, 0);
  assert.equal(catalog.availableModelMatches(models, catalog.getModel('claude-sonnet-4-6')).length, 0);
  assert.equal(catalog.availableModelMatches(models, catalog.getModel('claude-opus-5-5'))[0].runtimeId, 'claude-opus-5-5-high');
  assert.deepEqual(catalog.availableModelMatches(models, catalog.getModel('gpt-oss-120b')).map((x) => x.runtimeId), ['gpt-oss-120b-medium']);
  assert.equal(catalog.normalizeEffort('xhigh'), 'xhigh');
  assert.equal(catalog.resolveReasoningEffort(catalog.getModel('gemini-4-neon'), 'xhigh'), 'xhigh');
  assert.equal(catalog.resolveReasoningEffort(catalog.getModel('gemini-4-neon'), 'minimal'), 'low');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-argon'), 'xhigh'), 'gemini-4-argon-high');
});

t('供应商配置同步与删除：新版 google-generative-ai、模型规则、备份、只删自己', () => {
  const { result, dir } = inFakeHome(baseSyncSetup, syncBody);
  try {
    assert.equal(result.r.changed, true);
    assert.equal(result.provider.kind, 'anthropic');
    assert.equal(result.provider.options.baseURL, 'http://127.0.0.1:18080');
    assert.equal(result.provider.options.apiKey, 'local-key');
    assert.deepEqual(Object.keys(result.provider.models), ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-argon']);
    assert.equal(result.rule.config.api.type, 'google-generative-ai');
    assert.equal(result.rule.config.api.baseUrl, 'http://127.0.0.1:18080/v1beta');
    assert.deepEqual(result.rule.config.personalModelIds, ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-argon']);
    assert.equal(result.modelRule.config.properties.contextWindow, 1048576);
    assert.equal(result.modelRule.config.properties.inputFormat.supportsPdf, true);
    assert.deepEqual(result.modelRule.config.optionSpecs.reasoningLevel.values, ['low', 'medium', 'high']);
    assert.match(result.modelRule.config.optionSpecs.reasoningLevel.map, /thinkingLevel.*reasoningLevel/);
    assert.ok(result.backups.some((n) => n.startsWith('config.json-')));
    assert.ok(result.backups.some((n) => n.startsWith('provider_config.json-')));
    assert.ok(result.otherRule, '其他供应商规则保留');
    assert.equal(result.selection.providerId, 'zcode-antigravity-plugin');
    assert.equal(result.removed.removed, true);
    assert.deepEqual(result.legacy2Keys, ['other']);
    assert.deepEqual(result.rules2, ['other']);
    assert.equal(result.modelRules2, 0);
  } finally { cleanupDir(dir); }
});

t('供应商配置同步：同名 Provider 非本插件创建时拒绝覆盖', () => {
  const setup = (dir) => {
    baseSyncSetup(dir);
    const v2 = path.join(dir, '.zcode', 'v2');
    const pc = JSON.parse(fs.readFileSync(path.join(v2, 'provider_config.json'), 'utf8'));
    pc.config.providerConfigRules.providerRules.push({ providerId: 'zcode-antigravity-plugin', providerName: 'Manual', config: { api: { type: 'anthropic-messages', baseUrl: 'http://manual' } } });
    fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify(pc, null, 2));
  };
  const { result, dir } = inFakeHome(setup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
try { providerSync.syncZCodeProvider({ config, models }); return 'no-throw'; }
catch (e) { return { message: e.message, legacy: JSON.parse(fs.readFileSync(paths.zcodeConfigPath(), 'utf8')), modern: JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8')) }; }
`);
  try {
    assert.notEqual(result, 'no-throw');
    assert.match(result.message, /不是本插件创建|无法确认归属|拒绝覆盖/);
    assert.equal(result.legacy.provider['zcode-antigravity-plugin'], undefined);
    assert.equal(result.modern.config.providerConfigRules.providerRules.find((r) => r.providerId === 'zcode-antigravity-plugin').providerName, 'Manual');
  } finally { cleanupDir(dir); }
});

t('网关端口变化时同步更新已写入的供应商地址', () => {
  const { result, dir } = inFakeHome(baseSyncSetup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
providerSync.syncZCodeProvider({ config, models });
const r = providerSync.updateManagedBaseURLIfNeeded({ config, port: 18081 });
const legacy = JSON.parse(fs.readFileSync(paths.zcodeConfigPath(), 'utf8'));
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
return { r, legacyUrl: legacy.provider['zcode-antigravity-plugin'].options.baseURL, modernUrl: modern.config.providerConfigRules.providerRules.find((x) => x.providerId === 'zcode-antigravity-plugin').config.api.baseUrl };
`);
  try {
    assert.equal(result.r.changed, true);
    assert.equal(result.legacyUrl, 'http://127.0.0.1:18081');
    assert.equal(result.modernUrl, 'http://127.0.0.1:18081/v1beta');
  } finally { cleanupDir(dir); }
});

t('供应商配置同步：旧版归属不能覆盖新版手工条目，更新端口只改本插件条目', () => {
  const setup = (dir) => {
    const v2 = path.join(dir, '.zcode', 'v2');
    fs.writeFileSync(path.join(v2, 'config.json'), JSON.stringify({
      provider: {
        'zcode-antigravity-plugin': {
          name: 'Google Antigravity',
          kind: 'anthropic',
          options: { apiKey: 'k', baseURL: 'http://127.0.0.1:18080' },
          models: {},
          'x-zcode-antigravity-plugin-managed': 1,
        },
      },
    }, null, 2));
    fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [{
            providerId: 'zcode-antigravity-plugin',
            providerName: 'Manual',
            enabled: true,
            config: { api: { type: 'google-generative-ai', baseUrl: 'http://manual' }, access: { type: 'api-key', apiKey: 'manual-key' } },
          }],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    }, null, 2));
  };
  const { result, dir } = inFakeHome(setup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
let syncError = '';
try { providerSync.syncZCodeProvider({ config, models }); } catch (e) { syncError = e.message; }
const update = providerSync.updateManagedBaseURLIfNeeded({ config, port: 18081 });
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
const rule = modern.config.providerConfigRules.providerRules[0];
const legacy = JSON.parse(fs.readFileSync(paths.zcodeConfigPath(), 'utf8'));
return { syncError, update, manualUrl: rule.config.api.baseUrl, manualName: rule.providerName, legacyUrl: legacy.provider['zcode-antigravity-plugin'].options.baseURL };
`);
  try {
    assert.match(result.syncError, /不是本插件创建|拒绝覆盖/);
    assert.equal(result.update.changed, true);
    assert.equal(result.manualUrl, 'http://manual');
    assert.equal(result.manualName, 'Manual');
    assert.equal(result.legacyUrl, 'http://127.0.0.1:18081');
  } finally { cleanupDir(dir); }
});

t('供应商配置同步：重复同步无变化时不重写也不新增备份', () => {
  const setup = (dir) => {
    const v2 = path.join(dir, '.zcode', 'v2');
    fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ['other'],
        providerConfigRules: {
          providerRules: [{ providerId: 'other', providerName: 'Other', enabled: true, config: { api: { type: 'anthropic-messages', baseUrl: 'http://other' }, personalModelIds: [], modelOrder: [] } }],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    }, null, 2));
  };
  const { result, dir } = inFakeHome(setup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
const first = providerSync.syncZCodeProvider({ config, models });
const backupsAfterFirst = fs.readdirSync(paths.backupDir()).length;
const second = providerSync.syncZCodeProvider({ config, models });
const backupsAfterSecond = fs.readdirSync(paths.backupDir()).length;
return { first: first.changed, second: second.changed, secondBackup: second.backup, backupsAfterFirst, backupsAfterSecond };
`);
  try {
    assert.equal(result.first, true);
    assert.equal(result.second, false);
    assert.equal(result.secondBackup, '');
    assert.equal(result.backupsAfterFirst, result.backupsAfterSecond);
  } finally { cleanupDir(dir); }
});

t('新版 ZCode 没有旧版 config.json 时也能同步、更新端口、删除供应商', () => {
  const modernOnlySetup = (dir) => {
    const v2 = path.join(dir, '.zcode', 'v2');
    fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ['other'],
        providerConfigRules: {
          providerRules: [{ providerId: 'other', providerName: 'Other', enabled: true, config: { api: { type: 'anthropic-messages', baseUrl: 'http://other' }, personalModelIds: [], modelOrder: [] } }],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    }, null, 2));
  };
  const { result, dir } = inFakeHome(modernOnlySetup, `
const config = { port: 18080, apiKey: 'local-key', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-hydrogen'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
const first = providerSync.syncZCodeProvider({ config, models });
providerSync.syncZCodeProvider({ config, models });
const afterSecond = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
const secondRuleCount = afterSecond.config.providerConfigRules.providerRules.filter((x) => x.providerId === 'zcode-antigravity-plugin').length;
const rule = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8')).config.providerConfigRules.providerRules.find((x) => x.providerId === 'zcode-antigravity-plugin');
const legacyExistsAfterSync = fs.existsSync(paths.zcodeConfigPath());
const portUpdate = providerSync.updateManagedBaseURLIfNeeded({ config, port: 18081 });
const modernAfterPort = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
const modernUrl = modernAfterPort.config.providerConfigRules.providerRules.find((x) => x.providerId === 'zcode-antigravity-plugin').config.api.baseUrl;
const removed = providerSync.removeZCodeProvider({ config });
const modernAfterRemove = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
const legacyExistsAfterRemove = fs.existsSync(paths.zcodeConfigPath());
return {
  firstChanged: first.changed,
  secondRuleCount,
  legacyExistsAfterSync,
  ruleName: rule.providerName,
  ruleApi: rule.config.api.type,
  ruleUrl: rule.config.api.baseUrl,
  portUpdateChanged: portUpdate.changed,
  modernUrl,
  removed: removed.removed,
  remainingRules: modernAfterRemove.config.providerConfigRules.providerRules.map((x) => x.providerId),
  legacyExistsAfterRemove,
};
`);
  try {
    assert.equal(result.firstChanged, true);
    assert.equal(result.secondRuleCount, 1);
    assert.equal(result.legacyExistsAfterSync, false);
    assert.equal(result.ruleName, 'Google Antigravity');
    assert.equal(result.ruleApi, 'google-generative-ai');
    assert.equal(result.ruleUrl, 'http://127.0.0.1:18080/v1beta');
    assert.equal(result.portUpdateChanged, true);
    assert.equal(result.modernUrl, 'http://127.0.0.1:18081/v1beta');
    assert.equal(result.removed, true);
    assert.deepEqual(result.remainingRules, ['other']);
    assert.equal(result.legacyExistsAfterRemove, false);
  } finally { cleanupDir(dir); }
});

// —— 网关路由（假 HOME，无凭据，不发外网） ——

t('网关：health 免鉴权、Google 端点需要密钥、未知模型 404、未登录返回 401', () => {
  const { result: r, dir } = inFakeHome(undefined, `
const config = { port: 0, apiKey: 'secret-key', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-argon'] };
const gw = gatewayMod.createGateway({ config });
const server = http.createServer(gw.handler);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const call = async (method, p, headers = {}, body) => {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
};
const health = await call('GET', '/health');
const noKey = await call('GET', '/v1beta/models');
const models = await call('GET', '/v1beta/models', { 'x-goog-api-key': 'secret-key' });
const unknown = await call('POST', '/v1beta/models/nope:generateContent', { 'x-goog-api-key': 'secret-key' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
const unauth = await call('POST', '/v1beta/models/gemini-4-carbon:generateContent', { 'x-goog-api-key': 'secret-key' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
const admin = await call('GET', '/admin/status', { 'x-api-key': 'secret-key' });
await new Promise((resolve) => server.close(resolve));
gw.close();
return {
  health: { status: health.status, ok: health.body.ok },
  noKey: { status: noKey.status, statusText: noKey.body?.error?.status },
  modelIds: models.body.models.map((m) => m.name),
  unknown: { status: unknown.status, statusText: unknown.body?.error?.status, message: unknown.body?.error?.message },
  unauth: { status: unauth.status, statusText: unauth.body?.error?.status, message: unauth.body?.error?.message },
  admin: { status: admin.status, ok: admin.body.ok, authenticated: admin.body.credentials.authenticated },
};
`);
  try {
    assert.equal(r.health.status, 200);
    assert.equal(r.noKey.status, 401);
    assert.equal(r.noKey.statusText, 'UNAUTHENTICATED');
    assert.deepEqual(r.modelIds, [
      'models/gemini-4-carbon',
      'models/gemini-4-neon',
      'models/gemini-4-hydrogen',
      'models/gemini-4-argon',
    ]);
    assert.equal(r.unknown.status, 404);
    assert.equal(r.unknown.statusText, 'NOT_FOUND');
    assert.equal(r.unauth.status, 401);
    assert.equal(r.unauth.statusText, 'UNAUTHENTICATED');
    assert.equal(r.admin.status, 200);
    assert.equal(r.admin.authenticated, false);
  } finally { cleanupDir(dir); }
});

t('Antigravity 端点顺序与 User-Agent 版本', async () => {
  const auth = await import('../lib/auth.mjs');
  assert.equal(auth.DAILY_ENDPOINT, 'https://daily-cloudcode-pa.googleapis.com');
  assert.equal(auth.ENDPOINT_FALLBACKS[0], auth.DAILY_ENDPOINT);
  assert.equal(auth.DEFAULT_ENDPOINT, 'https://cloudcode-pa.googleapis.com');
  assert.match(auth.antigravityUserAgent(), /^antigravity\/cli\/1\.5\.32 \(aidev_client; os_type=(linux|darwin|windows); arch=(amd64|arm64|386|arm); cl=1045645575; auth_method=consumer\)$/);
  const headers = auth.antigravityHeaders('test-token');
  assert.equal(headers.Authorization, 'Bearer test-token');
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers['x-aicode-account-track'], 'consumer');
  assert.equal(headers['X-Goog-Api-Client'], undefined);
  assert.equal(headers['Client-Metadata'], undefined);
  assert.equal(headers.Accept, undefined);
});

t('官方请求头与 gzip 请求体', async () => {
  const client = await import('../lib/antigravity-client.mjs');
  const auth = await import('../lib/auth.mjs');
  const http = await import('node:http');
  const zlib = await import('node:zlib');
  let seen;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen = { headers: req.headers, raw: Buffer.concat(chunks) };
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      });
      res.end(zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true }))));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const bigBody = JSON.stringify({ data: 'x'.repeat(4096) });
    const response = await client.fetchAntigravity(`http://127.0.0.1:${port}/prefixed/path?q=1`, {
      method: 'POST',
      headers: auth.antigravityHeaders('test-token'),
      body: bigBody,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const headers = seen.headers;
    assert.match(headers['user-agent'], /^antigravity\/cli\/1\.5\.32 \(aidev_client; os_type=(linux|darwin|windows); arch=(amd64|arm64|386|arm); cl=1045645575; auth_method=consumer\)$/);
    assert.equal(headers.authorization, 'Bearer test-token');
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(headers['x-aicode-account-track'], 'consumer');
    assert.equal(headers['accept-encoding'], 'gzip');
    assert.equal(headers['content-encoding'], 'gzip');
    assert.equal(headers.connection, undefined);
    assert.equal(headers.accept, undefined);
    assert.equal(headers['accept-language'], undefined);
    assert.equal(headers['sec-fetch-mode'], undefined);
    assert.equal(headers['x-goog-api-client'], undefined);
    assert.equal(headers['client-metadata'], undefined);
    assert.ok(seen.raw.length < Buffer.byteLength(bigBody), '请求体应被压缩');
    assert.equal(zlib.gunzipSync(seen.raw).toString('utf8'), bigBody);

    const smallBody = '{"a":1}';
    const smallResponse = await client.fetchAntigravity(`http://127.0.0.1:${port}/small`, {
      method: 'POST',
      headers: auth.antigravityHeaders('test-token'),
      body: smallBody,
    });
    assert.equal(smallResponse.status, 200);
    assert.equal(seen.headers['content-encoding'], undefined);
    assert.equal(seen.headers['content-length'], String(Buffer.byteLength(smallBody)));
    assert.equal(seen.raw.toString('utf8'), smallBody);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

t('代理环境变量经 CONNECT 隧道转发请求', () => {
  const script = `
import http from 'node:http';
import net from 'node:net';
const { googleRequest, proxyUrlFor } = await import(${JSON.stringify(LIB_URL('http-client.mjs'))});
const target = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, body }));
  });
});
await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
const targetPort = target.address().port;
let connects = 0;
const sockets = new Set();
const proxy = http.createServer();
proxy.on('connect', (req, client, head) => {
  connects += 1;
  const idx = req.url.lastIndexOf(':');
  const host = req.url.slice(0, idx);
  const port = Number(req.url.slice(idx + 1));
  const upstream = net.connect(port, host, () => {
    client.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
    if (head?.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  sockets.add(client);
  sockets.add(upstream);
  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyPort = proxy.address().port;
for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) {
  delete process.env[key];
}
process.env.HTTPS_PROXY = 'http://127.0.0.1:' + proxyPort;
const response = await googleRequest('http://127.0.0.1:' + targetPort + '/via-tunnel', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ a: 1 }),
});
console.log(JSON.stringify({
  status: response.status,
  body: await response.json(),
  connects,
  bypass: proxyUrlFor(new URL('http://x.test'), { NO_PROXY: 'x.test' }),
}));
for (const socket of sockets) socket.destroy();
target.close();
proxy.close();
process.exit(0);
`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  const result = JSON.parse(out);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { url: '/via-tunnel', body: '{"a":1}' });
  assert.equal(result.connects, 1);
  assert.equal(result.bypass, null);
});

t('网关健康证明与请求体超限返回 413', async () => {
  const http = await import('node:http');
  const gatewayMod = await import('../lib/gateway.mjs');
  const daemon = await import('../lib/daemon.mjs');
  const gw = gatewayMod.createGateway({
    config: { port: 0, apiKey: 'secret-key', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon'] },
  });
  const server = http.createServer(gw.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const call = (method, p, headers = {}, body) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    if (body !== undefined) req.end(body);
    else req.end();
  });
  try {
    const health = await call('GET', '/health?challenge=abc');
    assert.equal(health.status, 200);
    assert.equal(health.body.proof, gatewayMod.healthProof('secret-key', 'abc'));
    const verified = await daemon.checkHealth(port, { apiKey: 'secret-key', timeoutMs: 1500 });
    assert.equal(verified.pid, process.pid);
    const badKey = await daemon.checkHealth(port, { apiKey: 'wrong-key', timeoutMs: 1500 });
    assert.equal(badKey, null);
    const body = 'x'.repeat(1024 * 1024 + 100);
    const oversized = await call('POST', '/admin/models', {
      'x-api-key': 'secret-key',
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    }, body);
    assert.equal(oversized.status, 413);
    assert.match(oversized.body.error, /请求体过大/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

t('HTTP 解压流断流会拒绝读取而不是挂起', async () => {
  const { googleRequest } = await import('../lib/http-client.mjs');
  const http = await import('node:http');
  const zlib = await import('node:zlib');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
    res.write(zlib.gzipSync(Buffer.from('hello world')).subarray(0, 5));
    setTimeout(() => req.socket.destroy(), 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const response = await googleRequest(`http://127.0.0.1:${port}/`, { timeoutMs: 3000 });
    await assert.rejects(
      Promise.race([
        response.text(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('读取超时挂起')), 1500)),
      ]),
      /ECONNRESET|上游连接中断/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

t('Antigravity 网络请求失败时重试并返回明确错误', async () => {
  const client = await import('../lib/antigravity-client.mjs');
  const http = await import('node:http');
  let calls = 0;
  const server = http.createServer((req) => {
    calls += 1;
    req.socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      () => client.fetchAntigravity(`http://127.0.0.1:${port}/test`, {}),
      (error) => {
        assert.equal(error.status, 502);
        assert.match(error.message, /Antigravity 网络请求失败/);
        assert.match(error.message, /ECONNRESET|socket hang up/);
        return true;
      },
    );
    assert.equal(calls, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

t('代理地址规范化与来源判断', async () => {
  assert.equal(configMod.normalizeProxyUrl('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(configMod.normalizeProxyUrl('https://proxy.example:8443/'), 'https://proxy.example:8443');
  assert.equal(configMod.normalizeProxyUrl('socks5://127.0.0.1:7897'), '');
  assert.equal(configMod.normalizeProxyUrl('http://'), '');
  assert.equal(configMod.normalizeConfig({ proxy: '', proxyMode: 'direct' }).proxyMode, 'direct');
  assert.equal(configMod.normalizeConfig({ proxy: '127.0.0.1:7897', proxyMode: 'direct' }).proxyMode, 'auto');
  const daemon = await import('../lib/daemon.mjs');
  assert.deepEqual(await daemon.describeAntigravityProxy({ proxy: 'http://127.0.0.1:7897' }), {
    url: 'http://127.0.0.1:7897',
    source: 'config',
  });
  const originalHttpsProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  try {
    assert.deepEqual(await daemon.describeAntigravityProxy({ proxy: '', proxyMode: 'direct' }), {
      url: '',
      source: 'disabled',
    });
  } finally {
    if (originalHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = originalHttpsProxy;
  }
});

t('CLI proxy 设置、查看与关闭代理', () => {
  const dir = makeFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 49180,
      apiKey: 'test-key',
      providerId: 'zcode-antigravity-plugin',
      providerName: 'Google Antigravity',
      enabledModels: ['gemini-4-hydrogen'],
      proxy: '',
    }, null, 2));
  });
  const env = fakeHomeEnv(dir);
  const cli = path.join(HERE, '..', 'lib', 'cli.mjs');
  try {
    const setOut = execFileSync(process.execPath, [cli, 'proxy', '127.0.0.1:7897'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(setOut, /已保存代理：http:\/\/127\.0\.0\.1:7897/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, '.zcode', 'antigravity.json'), 'utf8'));
    assert.equal(saved.proxy, 'http://127.0.0.1:7897');
    assert.equal(saved.proxyMode, 'auto');
    const statusOut = execFileSync(process.execPath, [cli, 'proxy', 'status'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(statusOut, /Antigravity 代理：http:\/\/127\.0\.0\.1:7897（配置）/);
    const offOut = execFileSync(process.execPath, [cli, 'proxy', 'off'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(offOut, /已关闭代理，后续请求直连/);
    assert.match(offOut, /当前生效代理：直连（已关闭代理）/);
    const cleared = JSON.parse(fs.readFileSync(path.join(dir, '.zcode', 'antigravity.json'), 'utf8'));
    assert.equal(cleared.proxy, '');
    assert.equal(cleared.proxyMode, 'direct');
    const statusAfterOff = execFileSync(process.execPath, [cli, 'proxy', 'status'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(statusAfterOff, /Antigravity 代理：直连（已关闭代理）/);
    assert.match(statusAfterOff, /已保存配置：已关闭代理（直连）/);
    const reEnableOut = execFileSync(process.execPath, [cli, 'proxy', '127.0.0.1:7890'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(reEnableOut, /已保存代理：http:\/\/127\.0\.0\.1:7890/);
    const reEnabled = JSON.parse(fs.readFileSync(path.join(dir, '.zcode', 'antigravity.json'), 'utf8'));
    assert.equal(reEnabled.proxy, 'http://127.0.0.1:7890');
    assert.equal(reEnabled.proxyMode, 'auto');
    const clearFlagOut = execFileSync(process.execPath, [cli, 'proxy', '--clear'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(clearFlagOut, /已关闭代理，后续请求直连/);
    const clearedByFlag = JSON.parse(fs.readFileSync(path.join(dir, '.zcode', 'antigravity.json'), 'utf8'));
    assert.equal(clearedByFlag.proxy, '');
    assert.equal(clearedByFlag.proxyMode, 'direct');
    execFileSync(process.execPath, [cli, 'proxy', '127.0.0.1:7890'], { env, encoding: 'utf8', timeout: 20000 });
    const noneFlagOut = execFileSync(process.execPath, [cli, 'proxy', '--none'], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(noneFlagOut, /已关闭代理，后续请求直连/);
    const clearedByNone = JSON.parse(fs.readFileSync(path.join(dir, '.zcode', 'antigravity.json'), 'utf8'));
    assert.equal(clearedByNone.proxy, '');
    assert.equal(clearedByNone.proxyMode, 'direct');
  } finally {
    cleanupDir(dir);
  }
});

t('配置 JSON 损坏时不覆盖原文件，状态 JSON 脱敏代理密码', () => {
  const dir = makeFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), '{broken');
  });
  const cli = path.join(HERE, '..', 'lib', 'cli.mjs');
  try {
    let failed = false;
    try {
      execFileSync(process.execPath, [cli, 'status'], { env: fakeHomeEnv(dir), encoding: 'utf8', timeout: 20000 });
    } catch (error) {
      failed = true;
      assert.match(String(error.stderr || error.message), /未修改原文件/);
    }
    assert.equal(failed, true);
    assert.equal(fs.readFileSync(path.join(dir, '.zcode', 'antigravity.json'), 'utf8'), '{broken');
  } finally { cleanupDir(dir); }
  const maskedDir = makeFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 49181,
      apiKey: 'test-key',
      proxy: 'http://user:secret-pass@127.0.0.1:7897',
      enabledModels: ['gemini-4-carbon'],
    }));
  });
  try {
    const out = execFileSync(process.execPath, [cli, 'status', '--json'], {
      env: fakeHomeEnv(maskedDir),
      encoding: 'utf8',
      timeout: 20000,
    });
    const json = JSON.parse(out);
    assert.ok(!out.includes('secret-pass'));
    assert.ok(!out.includes('user:secret'));
    assert.match(json.config.proxy, /\*\*\*/);
  } finally { cleanupDir(maskedDir); }
});

t('CLI status --json 在未初始化环境可运行', () => {
  const dir = makeFakeHome();
  try {
    const out = execFileSync(process.execPath, [path.join(HERE, '..', 'lib', 'cli.mjs'), 'status', '--json'], {
      env: fakeHomeEnv(dir),
      encoding: 'utf8',
      timeout: 20000,
    });
    const json = JSON.parse(out);
    assert.equal(json.loggedIn, false);
    assert.equal(json.config, null);
    assert.equal(json.provider.configured, false);
  } finally { cleanupDir(dir); }
});


t('协议修复：布尔枚举、responseSchema、legacy 工具参数、思考签名与 snake_case 响应', () => {
  const { request } = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: {
      thinking_config: { thinking_level: 'enabled' },
      response_schema: {
        type: 'object',
        title: 'Root',
        additionalProperties: true,
        $defs: { Name: { type: 'string' } },
        properties: {
          flag: { type: 'boolean', enum: [true, false] },
          choice: { type: 'object', enum: [{ user_id: 1 }] },
          name: { $ref: '#/$defs/Name' },
          maybe: { type: ['string', 'null'] },
        },
        required: ['flag', 'name'],
      },
    },
    tools: [{
      functionDeclarations: [{
        name: 'f',
        parameters: {
          type: 'object',
          properties: {
            flag: { type: 'boolean', enum: [true, false] },
            other: { type: 'boolean', const: true },
          },
        },
      }],
    }],
  }, 'gemini-4-carbon');
  const responseSchema = request.generationConfig.responseSchema;
  assert.equal(responseSchema.additionalProperties, undefined);
  assert.equal(responseSchema.title, undefined);
  assert.equal(responseSchema.$defs, undefined);
  assert.equal(responseSchema.properties.name.type, 'string');
  assert.equal(responseSchema.properties.maybe.type, 'string');
  assert.equal(responseSchema.properties.flag.type, 'boolean');
  assert.deepEqual(responseSchema.properties.flag.enum, [true, false]);
  assert.deepEqual(responseSchema.properties.choice.enum, [{ user_id: 1 }]);
  assert.equal(request.generationConfig.thinkingConfig.thinkingLevel, 'high');
  const toolSchema = request.tools[0].functionDeclarations[0].parametersJsonSchema;
  assert.equal(toolSchema.properties.flag.type, 'boolean');
  assert.deepEqual(toolSchema.properties.flag.enum, [true, false]);
  assert.deepEqual(toolSchema.properties.other.enum, [true]);

  const claude = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{
      function_declarations: [{
        name: 'f',
        parameters: {
          type: 'object',
          $defs: { Choice: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
          properties: { choice: { $ref: '#/$defs/Choice' } },
        },
      }],
    }],
  }, 'claude-opus-4-6');
  const cdecl = claude.request.tools[0].functionDeclarations[0];
  assert.ok(cdecl.parameters, 'Claude 原生入口使用 parameters');
  assert.equal(cdecl.parametersJsonSchema, undefined);
  assert.equal(cdecl.parameters.$defs.Choice.anyOf.length, 2);
  assert.equal(cdecl.parameters.properties.choice.$ref, '#/$defs/Choice');

  const signature = 'A'.repeat(32);
  const built = anthropic.buildAntigravityRequest({
    body: {
      model: 'gemini-4-carbon',
      max_tokens: 256,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature }, { type: 'text', text: 'answer' }] },
      ],
    },
    modelId: 'gemini-4-carbon',
    projectId: 'p',
    runtimeModel: 'gemini-4-carbon-high',
  });
  const thoughtParts = built.payload.request.contents[1].parts;
  assert.equal(thoughtParts[0].thought, true);
  assert.equal(thoughtParts[0].thoughtSignature, signature);
  assert.equal(thoughtParts[1].text, 'answer');
  assert.equal(thoughtParts[1].thoughtSignature, undefined);
  const carrier = anthropic.buildAntigravityRequest({
    body: {
      model: 'gemini-4-carbon',
      max_tokens: 256,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature }, { type: 'tool_use', id: 'c1', name: 'f', input: {} }] },
      ],
    },
    modelId: 'gemini-4-carbon',
    projectId: 'p',
    runtimeModel: 'gemini-4-carbon-high',
  });
  const fcPart = carrier.payload.request.contents[1].parts.find((part) => part.functionCall);
  assert.equal(fcPart.thoughtSignature, signature);

  const unwrapped = gemini.unwrapAntigravityGeminiChunk({
    response: {
      response_id: 'r1',
      model_version: 'gemini-4-carbon-high',
      usage_metadata: { prompt_token_count: 5, candidates_token_count: 2 },
      candidates: [{
        finish_reason: 'STOP',
        safety_ratings: [{ category: 'HARM' }],
        content: { parts: [{ function_call: { name: 'f', args: { x: 1 } }, thought_signature: 'sig' }] },
      }],
    },
  }, new Map([['f', 'orig']]));
  assert.equal(unwrapped.responseId, 'r1');
  assert.equal(unwrapped.modelVersion, 'gemini-4-carbon-high');
  assert.equal(unwrapped.usageMetadata.promptTokenCount, 5);
  assert.equal(unwrapped.candidates[0].finishReason, 'STOP');
  assert.equal(unwrapped.candidates[0].safetyRatings[0].category, 'HARM');
  assert.equal(unwrapped.candidates[0].content.parts[0].functionCall.name, 'orig');
  assert.equal(unwrapped.candidates[0].content.parts[0].thoughtSignature, 'sig');
  assert.equal(unwrapped.candidates[0].content.parts[0].function_call, undefined);
});

t('供应商配置同步：保留手工模型规则，默认思考档位合法，同名手工条目仍拒绝覆盖', () => {
  const setup = (dir) => {
    const v2 = path.join(dir, '.zcode', 'v2');
    fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ['other'],
        providerConfigRules: {
          providerRules: [{ providerId: 'other', providerName: 'Other', enabled: true, config: { api: { type: 'anthropic-messages', baseUrl: 'http://other' }, personalModelIds: [], modelOrder: [] } }],
        },
        modelConfigRules: {
          providerModelRules: [],
          manualProviderModelRules: [{ providerId: 'zcode-antigravity-plugin', modelId: 'manual-model' }],
        },
      },
    }, null, 2));
  };
  const { result, dir } = inFakeHome(setup, `
const config = { port: 18080, apiKey: 'local-key', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-3.8-flash'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
providerSync.syncZCodeProvider({ config, models });
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
const selection = modern.config.defaultModelSelection;
const manualAfterSync = modern.config.modelConfigRules.manualProviderModelRules;
const modelRule = modern.config.modelConfigRules.providerModelRules.find((x) => x.providerId === 'zcode-antigravity-plugin' && x.modelId === 'gemini-3.8-flash');
const removed = providerSync.removeZCodeProvider({ config });
const modernAfterRemove = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
return {
  selection,
  manualAfterSync,
  manualAfterRemove: modernAfterRemove.config.modelConfigRules.manualProviderModelRules,
  providerRules: modernAfterRemove.config.providerConfigRules.providerRules.map((x) => x.providerId),
  modelRules: modernAfterRemove.config.modelConfigRules.providerModelRules.filter((x) => x.providerId === 'zcode-antigravity-plugin').length,
  removed: removed.removed,
  ruleState: modelRule.config.optionSpecs.reasoningLevel.values,
};
`);
  try {
    assert.deepEqual(result.selection.options, { reasoningLevel: 'high' });
    assert.equal(result.manualAfterSync.length, 1);
    assert.equal(result.manualAfterSync[0].modelId, 'manual-model');
    assert.equal(result.manualAfterRemove.length, 1);
    assert.deepEqual(result.providerRules, ['other']);
    assert.equal(result.modelRules, 0);
    assert.equal(result.removed, true);
    assert.deepEqual(result.ruleState, ['low', 'medium', 'high']);
  } finally { cleanupDir(dir); }

  const manualSetup = (dir) => {
    baseSyncSetup(dir);
    const v2 = path.join(dir, '.zcode', 'v2');
    const pc = JSON.parse(fs.readFileSync(path.join(v2, 'provider_config.json'), 'utf8'));
    pc.config.providerConfigRules.providerRules.push({
      providerId: 'zcode-antigravity-plugin',
      providerName: 'Google Antigravity',
      enabled: true,
      config: {
        access: { type: 'api-key', apiKey: 'manual-key' },
        api: { type: 'google-generative-ai', baseUrl: 'http://manual' },
      },
    });
    fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify(pc, null, 2));
  };
  const manual = inFakeHome(manualSetup, `
const config = { port: 18080, apiKey: 'local-key', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-4-carbon'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
try { providerSync.syncZCodeProvider({ config, models }); return 'no-throw'; }
catch (e) { return e.message; }
`);
  try {
    assert.match(manual.result, /不是本插件创建|拒绝覆盖/);
  } finally { cleanupDir(manual.dir); }
});

t('daemon.localRequest 在响应头后断连会拒绝而不是挂起', async () => {
  const http = await import('node:http');
  const daemon = await import('../lib/daemon.mjs');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"ok":');
    setTimeout(() => req.socket.destroy(), 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      Promise.race([
        daemon.localRequest(port, '/test', { timeoutMs: 2000 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('读取超时挂起')), 1500)),
      ]),
      /中断|提前关闭|ECONNRESET|socket hang up/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

t('Antigravity 请求超时只尝试一次', async () => {
  const client = await import('../lib/antigravity-client.mjs');
  const http = await import('node:http');
  let calls = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    calls += 1;
    // 故意不响应，等待客户端超时。
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      () => client.fetchAntigravity(`http://127.0.0.1:${port}/test`, { timeoutMs: 120 }),
      /超时/,
    );
    assert.equal(calls, 1);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

for (const pending of asyncTests) await pending;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
