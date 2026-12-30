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

t('默认启用模型含 Gemini Helium 与三个 Gemini 4 主力模型，运行时 ID 映射正确', () => {
  assert.deepEqual(configMod.DEFAULT_ENABLED_MODELS, [
    'gemini-helium',
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-4-hydrogen',
  ]);
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-helium'), 'high'), 'gemini-helium-xhigh');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-carbon'), 'high'), 'gemini-4-carbon-high');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-neon'), 'high'), 'gemini-4-neon-xhigh');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-hydrogen'), 'low'), 'gemini-4-hydrogen-xhigh');
  assert.equal(catalog.resolveStaticRuntimeModel(catalog.getModel('gemini-4-argon'), 'xhigh'), 'gemini-4-argon-high');
  const helium = catalog.getModel('gemini-helium');
  assert.equal(helium.contextWindow, 1048576);
  assert.equal(helium.maxTokens, 65536);
  assert.deepEqual(helium.reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
  const carbon = catalog.getModel('gemini-4-carbon');
  assert.equal(carbon.contextWindow, 1048576);
  assert.equal(carbon.maxTokens, 65536);
  assert.deepEqual(carbon.reasoningEfforts, ['low', 'medium', 'high']);
  assert.deepEqual(catalog.getModel('gemini-4-neon').reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
});

t('账号模型目录匹配 Gemini Helium 与 Gemini 4 运行时模型', () => {
  const models = {
    'gemini-helium-xhigh': { displayName: 'Gemini Helium (XHigh)' },
    'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)' },
    'gemini-4-neon-xhigh': { displayName: 'Gemini 4 Neon (XHigh)' },
    'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)' },
    'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)' },
  };
  for (const model of catalog.CLIENT_MODELS.filter((m) => m.id === 'gemini-helium' || m.id.startsWith('gemini-4-'))) {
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
  // 函数响应必须保持 role=user（Antigravity 拒绝 role=function），空函数名从调用补回，签名被去掉
  assert.equal(p.request.contents.some((c) => c.role === 'function'), false);
  const fnContent = p.request.contents.find((c) => c.role === 'user' && c.parts.some((part) => part.functionResponse));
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
    tools: [{ functionDeclarations: [{ name: 'f', parameters: { type: 'object' } }, { name: 'g', parameters: { type: 'object' } }] }],
    system_instruction: 'be nice',
    tool_config: { function_calling_config: { mode: 'ANY', allowed_function_names: ['f'] } },
  };
  const { request } = gemini.normalizeGeminiRequest(body, 'claude-sonnet-4-6');
  assert.deepEqual(request.systemInstruction, { parts: [{ text: 'be nice' }] });
  assert.equal(request.toolConfig.functionCallingConfig.mode, 'VALIDATED', 'Claude 降级 ANY 为 VALIDATED 避免后端 400');
  assert.equal(request.toolConfig.functionCallingConfig.allowedFunctionNames, undefined);
  assert.deepEqual(request.tools[0].functionDeclarations.map((d) => d.name), ['f'], 'allowedFunctionNames 收窄函数声明');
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
  assert.equal(cli.request.contents.length, 2, '同轮函数响应与追加文本合并在同一 user 轮次内，不产生相邻 user');
  assert.equal(cli.request.contents[0].role, 'model');
  assert.equal(cli.request.contents[1].role, 'user');
  assert.equal(cli.request.contents[1].parts[0].functionResponse.name, 'f');
  assert.equal(cli.request.contents[1].parts[1].text, 'keep me');
  const orphan = gemini.normalizeGeminiRequest({
    contents: [{ role: 'function', parts: [{ functionResponse: { name: 'f', response: { result: 'x' } } }] }],
  }, 'gemini-4-carbon');
  assert.equal(orphan.request.contents.length, 1);
  assert.equal(orphan.request.contents[0].role, 'user');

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
  assert.ok(modelIndex >= 0 && responseIndex > modelIndex && afterIndex === responseIndex, '同一 user 消息的 tool_result 与 text 合并在同一 user 轮次内');
  const userTurnParts = contents[responseIndex].parts;
  assert.ok(userTurnParts.findIndex((p) => p.functionResponse) < userTurnParts.findIndex((p) => p.text === 'after'));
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

  // 自动探测包含常见端口且按优先级并行返回首个可达端口
  assert.ok(daemon.AUTO_PROXY_CANDIDATES.includes('http://127.0.0.1:7897'));
  assert.ok(daemon.AUTO_PROXY_CANDIDATES.includes('http://127.0.0.1:10808'));
  assert.ok(daemon.AUTO_PROXY_CANDIDATES.includes('http://127.0.0.1:6152'));
  assert.ok(daemon.AUTO_PROXY_CANDIDATES.includes('http://127.0.0.1:1080'));
  const net = await import('node:net');
  const s1 = net.createServer();
  const s2 = net.createServer();
  await Promise.all([
    new Promise((resolve) => s1.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => s2.listen(0, '127.0.0.1', resolve)),
  ]);
  const savedProxyEnv = {};
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    savedProxyEnv[k] = process.env[k];
    delete process.env[k];
  }
  try {
    const p1 = s1.address().port;
    const p2 = s2.address().port;
    const hit = await daemon.describeAntigravityProxy({ proxy: '', proxyMode: 'auto' }, [
      'http://127.0.0.1:1',
      `http://127.0.0.1:${p1}`,
      `http://127.0.0.1:${p2}`,
    ]);
    assert.deepEqual(hit, { url: `http://127.0.0.1:${p1}`, source: 'auto' });
    const miss = await daemon.describeAntigravityProxy({ proxy: '', proxyMode: 'auto' }, ['http://127.0.0.1:1']);
    assert.deepEqual(miss, { url: '', source: 'direct' });
  } finally {
    for (const [k, v] of Object.entries(savedProxyEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await Promise.all([
      new Promise((resolve) => s1.close(resolve)),
      new Promise((resolve) => s2.close(resolve)),
    ]);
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
      apiKey: 'super-secret-local-key',
      proxy: 'http://user:secret-pass@127.0.0.1:7897',
      oauthClient: { clientId: 'my-client-id', clientSecret: 'my-oauth-secret' },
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
    assert.ok(!out.includes('super-secret-local-key'), 'apiKey 必须脱敏');
    assert.ok(!out.includes('my-oauth-secret'), 'oauthClient.clientSecret 必须脱敏');
    assert.equal(json.config.apiKey, '***');
    assert.equal(json.config.oauthClient.clientId, 'my-client-id');
    assert.equal(json.config.oauthClient.clientSecret, '***');
    assert.equal(json.oauth.source, 'config');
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

// —— 新增 v1.1.0 回归测试：并行工具回传、Claude 预算映射、混合目录、多账号隔离、分层冷却、BYO OAuth 与分层体检 ——

const extraTests = [];
function t2(name, fn) {
  extraTests.push(Promise.resolve().then(fn).then(
    () => { passed += 1; console.log(`✓ ${name}`); },
    (e) => { failed += 1; console.log(`✗ ${name}\n  ${e.stack || e.message}`); },
  ));
}

t2('并行工具调用回传保留 functionResponse.id 且绝不产生 role=function', () => {
  const { request } = gemini.normalizeGeminiRequest({
    contents: [
      { role: 'user', parts: [{ text: '查两个文件' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'call_a', name: 'Read', args: { p: 'a' } }, thoughtSignature: 'A'.repeat(32) },
          { functionCall: { id: 'call_b', name: 'Read', args: { p: 'b' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'call_a', name: 'Read', response: { result: 'A' } } },
          { functionResponse: { id: 'call_b', name: 'Read', response: { result: 'B' } } },
        ],
      },
    ],
  }, 'gemini-4-neon');
  assert.equal(request.contents.length, 3);
  assert.equal(request.contents.some((c) => c.role === 'function'), false);
  assert.equal(request.contents[2].role, 'user');
  assert.deepEqual(
    request.contents[2].parts.map((p) => p.functionResponse.id),
    ['call_a', 'call_b'],
  );
});

t2('Claude 在 google-generative-ai 路径下思考档位映射为 thinkingBudget 且写入 provider_config', () => {
  const lowReq = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { maxOutputTokens: 16384, thinkingConfig: { thinkingLevel: 'low' } },
  }, 'claude-opus-5-5');
  assert.equal(lowReq.request.generationConfig.thinkingConfig.thinkingLevel, undefined);
  assert.equal(lowReq.request.generationConfig.thinkingConfig.thinkingBudget, 2048);
  assert.equal(lowReq.request.generationConfig.thinkingConfig.includeThoughts, true);

  const clampedReq = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: 'high' } },
  }, 'claude-sonnet-5-5');
  assert.equal(clampedReq.request.generationConfig.thinkingConfig.thinkingBudget, 4095);

  const tinyReq = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { maxOutputTokens: 512, thinkingConfig: { thinkingLevel: 'high' } },
  }, 'claude-opus-5-5');
  assert.equal(tinyReq.request.generationConfig.thinkingConfig, undefined);

  const { result, dir } = inFakeHome(baseSyncSetup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['claude-opus-5-5', 'gemini-helium'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
providerSync.syncZCodeProvider({ config, models });
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
const claudeRule = modern.config.modelConfigRules.providerModelRules.find((x) => x.modelId === 'claude-opus-5-5');
const heliumRule = modern.config.modelConfigRules.providerModelRules.find((x) => x.modelId === 'gemini-helium');
return { claudeRule, heliumRule };
`);
  try {
    assert.deepEqual(result.claudeRule.config.optionSpecs.reasoningLevel.values, ['low', 'medium', 'high']);
    assert.deepEqual(result.heliumRule.config.optionSpecs.reasoningLevel.values, ['low', 'medium', 'high', 'xhigh']);
  } finally { cleanupDir(dir); }
});

t2('混合模型目录：自动发现上游未知模型并过滤内部/禁用条目，支持同步进 ZCode', async () => {
  const client = await import('../lib/antigravity-client.mjs');
  const built = client.buildCatalogFromAvailable({
    endpoint: 'https://daily-cloudcode-pa.googleapis.com',
    models: {
      'gemini-helium-xhigh': { displayName: 'Gemini Helium (XHigh)', quotaInfo: { remainingFraction: 0.9 } },
      'gemini-5-lithium-xhigh': { displayName: 'Gemini 5 Lithium', supportsThinking: true, supportsImages: true, quotaInfo: { remainingFraction: 0.8 } },
      'chat_internal_1': { displayName: 'Internal Chat' },
      'tab_autocomplete': { displayName: 'Tab' },
      'secret-internal': { displayName: 'Secret', isInternal: true },
      'deprecated-disabled': { displayName: 'Disabled', disabled: true },
    },
  });
  const helium = built.models.find((m) => m.id === 'gemini-helium');
  assert.equal(helium.available, true);
  assert.equal(helium.source, 'builtin');
  assert.equal(helium.remainingFraction, 0.9);
  assert.equal(built.discoveredModels.length, 1);
  assert.equal(built.discoveredModels[0].id, 'gemini-5-lithium-xhigh');
  assert.equal(built.discoveredModels[0].source, 'discovered');
  assert.deepEqual(built.discoveredModels[0].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.ok(catalog.getModel('gemini-5-lithium-xhigh', built.discoveredModels));
  assert.equal(catalog.getModel('nope', built.discoveredModels), undefined);

  const { result, dir } = inFakeHome(baseSyncSetup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-5-lithium-xhigh'] };
const dyn = catalog.buildDiscoveredModel('gemini-5-lithium-xhigh', { displayName: 'Gemini 5 Lithium', supportsThinking: true, supportsImages: true });
providerSync.syncZCodeProvider({ config, models: [dyn] });
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
return {
  rule: modern.config.providerConfigRules.providerRules.find((x) => x.providerId === 'zcode-antigravity-plugin'),
  modelRule: modern.config.modelConfigRules.providerModelRules.find((x) => x.modelId === 'gemini-5-lithium-xhigh'),
};
`);
  try {
    assert.deepEqual(result.rule.config.personalModelIds, ['gemini-5-lithium-xhigh']);
    assert.equal(result.modelRule.config.properties.contextWindow, 1048576);
    assert.deepEqual(result.modelRule.config.optionSpecs.reasoningLevel.values, ['low', 'medium', 'high', 'xhigh']);
  } finally { cleanupDir(dir); }
});

t2('多账号档案：旧单账号自动迁移、邮箱匹配防误覆盖、独立 enabledModels、切换与重命名删除', () => {
  const setup = (dir) => {
    fs.writeFileSync(path.join(dir, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 18080,
      apiKey: 'local-key',
      enabledModels: ['gemini-4-neon', 'claude-opus-5-5'],
    }));
    fs.writeFileSync(path.join(dir, '.zcode', 'antigravity-oauth.json'), JSON.stringify({
      refresh: 'ref-a',
      access: 'acc-a',
      expires: Date.now() + 3600000,
      projectId: 'proj-a',
      email: 'alice@gmail.com',
    }));
    fs.writeFileSync(path.join(dir, '.zcode', 'antigravity-cache.json'), JSON.stringify({
      catalogModels: [{ id: 'gemini-4-neon', available: true }],
      fetchedAt: 123,
    }));
  };
  const { result, dir } = inFakeHome(setup, `
const accounts = await import(${JSON.stringify(LIB_URL('accounts.mjs'))});
const first = accounts.getActiveAccount();
const migratedCache = accounts.readAccountCache(first.alias);
// 同邮箱再登录：更新现有档案，不新建重复档案
const updatedSame = accounts.upsertAccountLogin({
  refresh: 'ref-a-2', access: 'acc-a-2', expires: Date.now() + 3600000, projectId: 'proj-a', email: 'alice@gmail.com',
});
// 不同邮箱登录：自动新建第二个档案并激活，不覆盖 alice
const addedBob = accounts.upsertAccountLogin({
  refresh: 'ref-b', access: 'acc-b', expires: Date.now() + 3600000, projectId: 'proj-b', email: 'bob@gmail.com',
});
accounts.updateAccountEnabledModels('bob', ['gemini-helium']);
const afterBob = accounts.listAccounts();
const switched = accounts.switchActiveAccount('alice');
const renamed = accounts.renameAccount('bob', 'work');
const removed = accounts.removeAccount('work');
return {
  firstAlias: first.alias,
  firstModels: first.enabledModels,
  migratedCacheCount: migratedCache?.catalogModels?.length,
  updatedSameAction: updatedSame.action,
  updatedSameAlias: updatedSame.alias,
  addedBobAction: addedBob.action,
  addedBobAlias: addedBob.alias,
  bobModels: afterBob.find((a) => a.alias === 'bob').enabledModels,
  aliceModels: afterBob.find((a) => a.alias === 'alice').enabledModels,
  switchedActive: switched.active,
  renamedTo: renamed.to,
  removedAlias: removed.alias,
  remaining: removed.remaining,
  backups: fs.readdirSync(paths.backupDir()),
};
`);
  try {
    assert.equal(result.firstAlias, 'alice');
    assert.deepEqual(result.firstModels, ['gemini-4-neon', 'claude-opus-5-5']);
    assert.equal(result.migratedCacheCount, 1);
    assert.equal(result.updatedSameAction, 'updated');
    assert.equal(result.updatedSameAlias, 'alice');
    assert.equal(result.addedBobAction, 'created');
    assert.equal(result.addedBobAlias, 'bob');
    assert.deepEqual(result.bobModels, ['gemini-helium']);
    assert.deepEqual(result.aliceModels, ['gemini-4-neon', 'claude-opus-5-5']);
    assert.equal(result.switchedActive, 'alice');
    assert.equal(result.renamedTo, 'work');
    assert.equal(result.removedAlias, 'work');
    assert.deepEqual(result.remaining, ['alice']);
    assert.ok(result.backups.some((b) => b.includes('before-accounts-migration')));
  } finally { cleanupDir(dir); }
});

t2('分层冷却熔断：429 按账号×模型隔离、403 账号停用按账号熔断、落盘与清除', () => {
  const { result, dir } = inFakeHome(undefined, `
const cd = await import(${JSON.stringify(LIB_URL('cooldown.mjs'))});
const parsed1 = cd.parseRetryAfterMs({}, 'Individual quota reached. Resets in 2h 15m.');
const parsed2 = cd.parseRetryAfterMs({ 'retry-after': '90' }, '');
const parsed3 = cd.parseRetryAfterMs({}, '{"retryDelay":"45s"}');
const cls429 = cd.classifyErrorForCooldown(429, 'Individual quota reached. Resets in 5m.');
const cls403Acc = cd.classifyErrorForCooldown(403, 'Your account has been suspended for violation of terms of service');
const cls403Model = cd.classifyErrorForCooldown(403, 'Model not eligible for current tier');

cd.recordCooldown('alice', { scope: 'model', modelId: 'claude-opus-5-5', status: 429, category: 'quota_exhausted', retryAfterMs: 120000 });
const hitClaude = cd.checkCooldown('alice', 'claude-opus-5-5');
const missHelium = cd.checkCooldown('alice', 'gemini-helium');
const missBob = cd.checkCooldown('bob', 'claude-opus-5-5');

cd.recordCooldown('bob', { scope: 'account', status: 403, category: 'account_restricted', retryAfterMs: 180000 });
const hitBobAny = cd.checkCooldown('bob', 'gemini-helium');

const clearedOne = cd.clearCooldown({ accountAlias: 'alice', modelId: 'claude-opus-5-5' });
const afterClearAlice = cd.checkCooldown('alice', 'claude-opus-5-5');
const bobStillLocked = cd.checkCooldown('bob', 'gemini-helium');
return { parsed1, parsed2, parsed3, cls429, cls403Acc, cls403Model, hitClaude, missHelium, missBob, hitBobAny, clearedOne, afterClearAlice, bobStillLocked };
`);
  try {
    assert.equal(result.parsed1, (2 * 60 + 15) * 60 * 1000);
    assert.equal(result.parsed2, 90 * 1000);
    assert.equal(result.parsed3, 45 * 1000);
    assert.equal(result.cls429.scope, 'model');
    assert.equal(result.cls403Acc.scope, 'account');
    assert.equal(result.cls403Model.scope, 'model');
    assert.equal(result.hitClaude.active, true);
    assert.equal(result.missHelium.active, false);
    assert.equal(result.missBob.active, false);
    assert.equal(result.hitBobAny.active, true);
    assert.equal(result.hitBobAny.scope, 'account');
    assert.equal(result.clearedOne.cleared, 1);
    assert.equal(result.afterClearAlice.active, false);
    assert.equal(result.bobStillLocked.active, true);
  } finally { cleanupDir(dir); }
});

t2('自备 OAuth 与客户端标识优先级：同层原子解析（不跨层拼接）、环境变量 > 配置文件 > 内置默认', () => {
  const { result, dir } = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 18080,
      apiKey: 'k',
      oauthClient: { clientId: 'cfg-id', clientSecret: 'cfg-secret' },
      clientIdentity: { cliVersion: '2.0.0', buildCl: '999999999' },
    }));
  }, `
const auth = await import(${JSON.stringify(LIB_URL('auth.mjs'))});
delete process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
delete process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
delete process.env.ANTIGRAVITY_USER_AGENT;
delete process.env.ANTIGRAVITY_CLI_VERSION;
const fromCfg = { oauth: auth.oauthClient(), ua: auth.antigravityUserAgent() };
process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = 'env-id';
process.env.ANTIGRAVITY_USER_AGENT = 'custom-ua/1.0';
const fromEnvIdOnly = { oauth: auth.oauthClient(), ua: auth.antigravityUserAgent() };
process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = 'env-secret';
const fromEnvPair = auth.oauthClient();
delete process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
let secretOnlyErr = '';
try { auth.oauthClient(); } catch (e) { secretOnlyErr = e.message; }
return { fromCfg, fromEnvIdOnly, fromEnvPair, secretOnlyErr };
`);
  try {
    assert.equal(result.fromCfg.oauth.id, 'cfg-id');
    assert.equal(result.fromCfg.oauth.secret, 'cfg-secret');
    assert.equal(result.fromCfg.oauth.source, 'config');
    assert.match(result.fromCfg.ua, /^antigravity\/cli\/2\.0\.0 .*cl=999999999/);
    assert.equal(result.fromEnvIdOnly.oauth.id, 'env-id');
    assert.equal(result.fromEnvIdOnly.oauth.secret, '', '仅设环境变量 clientId 时绝不拼接配置文件或默认的 clientSecret');
    assert.equal(result.fromEnvIdOnly.oauth.source, 'env');
    assert.equal(result.fromEnvIdOnly.ua, 'custom-ua/1.0');
    assert.equal(result.fromEnvPair.id, 'env-id');
    assert.equal(result.fromEnvPair.secret, 'env-secret');
    assert.match(result.secretOnlyErr, /缺少 clientId|ANTIGRAVITY_OAUTH_CLIENT_ID/);
  } finally { cleanupDir(dir); }
});

t2('CLI doctor --offline 输出分层体检，且在线模式下明确报代理连接失败', () => {
  const dir = makeFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 49182,
      apiKey: 'k',
      proxy: 'http://127.0.0.1:1',
      enabledModels: ['gemini-helium'],
    }));
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-accounts.json'), JSON.stringify({
      schemaVersion: 1,
      active: 'alice',
      accounts: {
        alice: {
          alias: 'alice',
          email: 'alice@gmail.com',
          projectId: 'proj-a',
          refresh: 'r',
          access: 'a',
          expires: Date.now() + 3600000,
          enabledModels: ['gemini-helium'],
        },
      },
    }));
  });
  const cli = path.join(HERE, '..', 'lib', 'cli.mjs');
  try {
    const offOut = execFileSync(process.execPath, [cli, 'doctor', '--offline'], {
      env: fakeHomeEnv(dir),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.match(offOut, /\[PASS\] 插件配置/);
    assert.match(offOut, /--offline 已跳过/);
    assert.match(offOut, /体检汇总：PASS=/);

    let failedOnline = false;
    let onlineOut = '';
    try {
      execFileSync(process.execPath, [cli, 'doctor'], {
        env: fakeHomeEnv(dir),
        encoding: 'utf8',
        timeout: 20000,
      });
    } catch (error) {
      failedOnline = true;
      onlineOut = String(error.stdout || '') + String(error.stderr || '');
    }
    assert.equal(failedOnline, true);
    assert.match(onlineOut, /\[FAIL\] 网络代理.*无法连接/);
    assert.match(onlineOut, /体检汇总：.*FAIL=[1-9]/);
  } finally { cleanupDir(dir); }
});

t2('网关管理接口：多账号切换、冷却查询清除与混合目录动态模型启用', () => {
  const setup = (dir) => {
    fs.writeFileSync(path.join(dir, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 0,
      apiKey: 'gw-secret',
      providerId: 'zcode-antigravity-plugin',
      providerName: 'Google Antigravity',
      enabledModels: ['gemini-helium'],
    }));
    fs.writeFileSync(path.join(dir, '.zcode', 'antigravity-accounts.json'), JSON.stringify({
      schemaVersion: 1,
      active: 'acc1',
      accounts: {
        acc1: { alias: 'acc1', email: 'a@test.com', projectId: 'p1', refresh: 'r1', access: 'a1', expires: Date.now() + 3600000, enabledModels: ['gemini-helium'] },
        acc2: { alias: 'acc2', email: 'b@test.com', projectId: 'p2', refresh: 'r2', access: 'a2', expires: Date.now() + 3600000, enabledModels: ['gemini-4-neon'] },
      },
    }));
    fs.mkdirSync(path.join(dir, '.zcode', 'antigravity-caches'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.zcode', 'antigravity-caches', 'acc1.json'), JSON.stringify({
      catalogModels: [{ id: 'gemini-5-new', name: 'Gemini 5 New', source: 'discovered', available: true, runtimeId: 'gemini-5-new' }],
      discoveredModels: [{ id: 'gemini-5-new', name: 'Gemini 5 New', source: 'discovered', available: true, runtimeId: 'gemini-5-new' }],
      fetchedAt: Date.now(),
    }));
  };
  const { result, dir } = inFakeHome(setup, `
const cd = await import(${JSON.stringify(LIB_URL('cooldown.mjs'))});
cd.recordCooldown('acc1', { scope: 'model', modelId: 'gemini-helium', status: 429, retryAfterMs: 120000 });
const gw = gatewayMod.createGateway({ config: configMod.loadPluginConfig(), reloadFromDisk: true });
const server = http.createServer(gw.handler);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const call = (method, p, body) => new Promise((resolve, reject) => {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const req = http.request({
    host: '127.0.0.1', port, path: p, method,
    headers: { 'x-api-key': 'gw-secret', ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  });
  req.on('error', reject);
  if (payload) req.write(payload);
  req.end();
});
const status = await call('GET', '/admin/status');
const accounts = await call('GET', '/admin/accounts');
const cdQueryCase = await call('GET', '/admin/cooldown?account=ACC1');
const cdHit = await call('POST', '/v1beta/models/gemini-helium:generateContent', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
const cdClear = await call('POST', '/admin/cooldown/clear', { accountAlias: 'ACC1', modelId: 'gemini-helium' });
const enableDiscovered = await call('POST', '/admin/models', { enabledModels: ['gemini-helium', 'gemini-5-new'] });
const v1betaDiscovered = await call('GET', '/v1beta/models');
const switched = await call('POST', '/admin/accounts/use', { alias: 'acc2' });
const v1betaAfterSwitch = await call('GET', '/v1beta/models');
const renamed = await call('POST', '/admin/accounts/rename', { from: 'acc1', to: 'primary' });
const removedPrimary = await call('POST', '/admin/accounts/remove', { alias: 'primary' });
const loggedOutAcc2 = await call('POST', '/admin/logout', {});
await new Promise((resolve) => server.close(resolve));
gw.close();
return { status, accounts, cdQueryCase, cdHit, cdClear, enableDiscovered, v1betaDiscovered, switched, v1betaAfterSwitch, renamed, removedPrimary, loggedOutAcc2 };
`);
  try {
    assert.equal(result.status.body.config.apiKey, '***');
    assert.equal(result.accounts.body.accounts.length, 2);
    assert.equal(result.accounts.body.active, 'acc1');
    assert.ok(result.cdQueryCase.body.cooldown.models['gemini-helium'], '冷却查询大小写不敏感');
    assert.equal(result.cdHit.status, 429);
    assert.match(result.cdHit.body.error.message, /冷却熔断/);
    assert.equal(result.cdClear.body.cleared, 1);
    assert.equal(result.enableDiscovered.status, 200);
    assert.deepEqual(result.enableDiscovered.body.enabledModels, ['gemini-helium', 'gemini-5-new']);
    assert.deepEqual(result.v1betaDiscovered.body.models.map((m) => m.name), ['models/gemini-helium', 'models/gemini-5-new']);
    assert.equal(result.switched.body.active, 'acc2');
    assert.deepEqual(result.v1betaAfterSwitch.body.models.map((m) => m.name), ['models/gemini-4-neon']);
    assert.equal(result.renamed.body.to, 'primary');
    assert.equal(result.removedPrimary.body.removed, true);
    assert.equal(result.removedPrimary.body.activeChanged, false);
    assert.equal(result.loggedOutAcc2.body.removed, true);
    assert.equal(result.loggedOutAcc2.body.alias, 'acc2');
  } finally { cleanupDir(dir); }
});

t2('混合模型目录：5小时额度与周额度按分组映射到 Gemini / Claude 模型，且无 summary 时按重置时长兜底', async () => {
  const client = await import('../lib/antigravity-client.mjs');
  const summary = client.parseQuotaSummary({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.88, resetTime: '2027-01-05T11:00:00Z' },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.95, resetTime: '2026-12-29T16:00:00Z' },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.72, resetTime: '2027-01-05T12:00:00Z' },
          { bucketId: '3p-5h', window: '5h', remainingFraction: 0.99, resetTime: '2026-12-29T17:00:00Z' },
        ],
      },
    ],
  });
  const built = client.buildCatalogFromAvailable({
    models: {
      'gemini-helium-xhigh': { displayName: 'Gemini Helium (XHigh)', quotaInfo: { remainingFraction: 0.94 } },
      'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 1 } },
      'gemini-5-new': { displayName: 'Gemini 5 New', quotaInfo: { remainingFraction: 0.94 } },
    },
  }, summary);
  const helium = built.models.find((m) => m.id === 'gemini-helium');
  const claude = built.models.find((m) => m.id === 'claude-opus-5-5');
  const dyn = built.models.find((m) => m.id === 'gemini-5-new');
  assert.equal(helium.fiveHourRemainingFraction, 0.95);
  assert.equal(helium.weeklyRemainingFraction, 0.88);
  assert.equal(claude.fiveHourRemainingFraction, 0.99);
  assert.equal(claude.weeklyRemainingFraction, 0.72);
  assert.equal(dyn.fiveHourRemainingFraction, 0.95);
  assert.equal(dyn.weeklyRemainingFraction, 0.88);

  // 无 quotaSummary 时：>12h 重置时间归入周额度，<=12h 归入 5 小时额度
  const weeklyOnly = client.buildCatalogFromAvailable({
    models: {
      'gemini-helium-xhigh': {
        displayName: 'Gemini Helium',
        quotaInfo: { remainingFraction: 0.6, resetTime: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString() },
      },
      'claude-opus-5-5-high': {
        displayName: 'Claude Opus 5.5',
        quotaInfo: { remainingFraction: 0.8, resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString() },
      },
    },
  }, null);
  const h2 = weeklyOnly.models.find((m) => m.id === 'gemini-helium');
  const c2 = weeklyOnly.models.find((m) => m.id === 'claude-opus-5-5');
  assert.equal(h2.fiveHourRemainingFraction, undefined);
  assert.equal(h2.weeklyRemainingFraction, 0.6);
  assert.equal(c2.fiveHourRemainingFraction, 0.8);
  assert.equal(c2.weeklyRemainingFraction, undefined);

  // proto3 省略 0.0 且带 resetTime 视为 0%；无 resetTime 且无 summary 时不误标为 5小时额度；单分组兜底生效
  const edge = client.buildCatalogFromAvailable({
    models: {
      'gemini-helium-xhigh': {
        displayName: 'Gemini Helium (XHigh)',
        quotaInfo: { resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString() },
      },
      'gemini-4-neon-xhigh': {
        displayName: 'Gemini 4 Neon (XHigh)',
        quotaInfo: { remainingFraction: 0.77 },
      },
    },
  }, null);
  const edgeHelium = edge.models.find((m) => m.id === 'gemini-helium');
  const edgeNeon = edge.models.find((m) => m.id === 'gemini-4-neon');
  assert.equal(edgeHelium.fiveHourRemainingFraction, 0);
  assert.equal(edgeNeon.remainingFraction, 0.77);
  assert.equal(edgeNeon.fiveHourRemainingFraction, undefined);
  assert.equal(edgeNeon.weeklyRemainingFraction, undefined);

  const singleGroupSummary = client.parseQuotaSummary({
    groups: [{
      displayName: 'All Models',
      buckets: [
        { bucketId: 'all-5_hour', window: '5_hour', remainingFraction: 0.5 },
        { bucketId: 'all-7d', window: '7d', remainingFraction: 0.4 },
      ],
    }],
  });
  const singleGroupCatalog = client.buildCatalogFromAvailable({
    models: { 'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)' } },
  }, singleGroupSummary);
  const sgClaude = singleGroupCatalog.models.find((m) => m.id === 'claude-opus-5-5');
  assert.equal(sgClaude.fiveHourRemainingFraction, 0.5);
  assert.equal(sgClaude.weeklyRemainingFraction, 0.4);
});

t2('Pass 1 审查回归：worker/orchestrator 隔离、连续 function 角色、部分工具中断与 Claude 思考约束', () => {
  // 1. gemini-flash-worker-agy（displayName 含 Gemini Helium (Orchestrator)）不得劫持 gemini-helium
  const workerModels = {
    'gemini-flash-worker-agy': { displayName: 'Gemini Helium (Orchestrator)' },
    'gemini-helium-internal': { displayName: 'Gemini Helium', isInternal: true },
    'chat_helium': { displayName: 'Gemini Helium' },
    '': { displayName: 'Blank' },
  };
  assert.equal(catalog.availableModelMatches(workerModels, catalog.getModel('gemini-helium')).length, 0);
  assert.equal(catalog.discoverUnknownModels({ '   ': { displayName: 'Blank' } }).length, 0);

  // 2. 连续两条 role: 'function' 轮次绝不能交替翻成 role: 'model'
  const parallelFn = gemini.normalizeGeminiRequest({
    contents: [
      { role: 'user', parts: [{ text: 'call two' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'a', args: {} } },
          { functionCall: { name: 'b', args: {} } },
        ],
      },
      { role: 'function', parts: [{ functionResponse: { name: 'a', response: { ok: 1 } } }] },
      { role: 'function', parts: [{ functionResponse: { name: 'b', response: { ok: 2 } } }] },
    ],
  }, 'gemini-helium');
  assert.equal(parallelFn.request.contents.length, 3);
  assert.equal(parallelFn.request.contents[2].role, 'user');
  assert.equal(parallelFn.request.contents[2].parts.length, 2);

  // 3. 中断的部分工具调用（2 个 call 只回 1 个 response 后直接下一轮 model）不串行错配后续响应
  const aborted = gemini.normalizeGeminiRequest({
    contents: [
      { role: 'user', parts: [{ text: 'start' }] },
      { role: 'model', parts: [{ functionCall: { name: 'call1', args: {} } }, { functionCall: { name: 'call2', args: {} } }] },
      { role: 'function', parts: [{ functionResponse: { name: '', response: { ok: 1 } } }] },
      { role: 'model', parts: [{ functionCall: { name: 'call3', args: {} } }] },
      { role: 'function', parts: [{ functionResponse: { name: '', response: { ok: 3 } } }] },
    ],
  }, 'gemini-helium');
  assert.equal(aborted.request.contents.length, 5);
  assert.equal(aborted.request.contents[2].parts[0].functionResponse.name, 'call1');
  assert.equal(aborted.request.contents[4].parts[0].functionResponse.name, 'call3');

  // 4. Claude 强制工具调用（mode: 'ANY'）降级为 VALIDATED 并收窄函数声明、保留思考；未传 maxOutputTokens 时自动补足安全上限；拒绝 skip 哨兵签名
  const claudeForced = gemini.normalizeGeminiRequest({
    contents: [
      { role: 'user', parts: [{ text: 'go' }] },
      { role: 'model', parts: [{ thought: true, text: 'secret', thoughtSignature: 'skip_thought_signature_validator' }] },
      { role: 'user', parts: [{ text: 'continue' }] },
    ],
    tools: [{ functionDeclarations: [{ name: 'echo', parameters: { type: 'object' } }, { name: 'other', parameters: { type: 'object' } }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['echo'] } },
    generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
  }, 'claude-opus-5-5');
  assert.equal(claudeForced.request.toolConfig.functionCallingConfig.mode, 'VALIDATED');
  assert.equal(claudeForced.request.toolConfig.functionCallingConfig.allowedFunctionNames, undefined);
  assert.deepEqual(claudeForced.request.tools[0].functionDeclarations.map((d) => d.name), ['echo']);
  assert.equal(claudeForced.request.generationConfig.thinkingConfig.thinkingBudget, 24576);
  assert.equal(claudeForced.request.contents.length, 1, '空 model 轮次被移除后相邻 user 轮次合并');
  assert.equal(claudeForced.request.contents[0].parts.length, 2);

  const claudeNoMax = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'think' }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
  }, 'claude-opus-5-5');
  assert.equal(claudeNoMax.request.generationConfig.thinkingConfig.thinkingBudget, 24576);
  assert.ok(claudeNoMax.request.generationConfig.maxOutputTokens > 24576);

  const claudeBare = gemini.normalizeGeminiRequest({
    contents: [
      { role: 'user', parts: [{ text: 'bare' }, { text: '' }] },
      { role: 'model', parts: [{ text: '' }, { functionCall: { name: 'echo_probe', args: { token: 'ping' } } }, { text: '' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'echo_probe', response: { result: 'pong' } } }] },
    ],
    generationConfig: { thinkingConfig: { includeThoughts: true } },
  }, 'claude-opus-5-5');
  assert.equal(claudeBare.request.generationConfig.thinkingConfig, undefined);
  assert.equal(claudeBare.request.contents[0].parts.length, 1, 'Claude 过滤空 text part 避免 Field required');
  assert.equal(claudeBare.request.contents[1].parts.length, 1);
  assert.ok(claudeBare.request.contents[1].parts[0].functionCall);

  const gptOss = gemini.normalizeGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
  }, 'gpt-oss-120b');
  assert.equal(gptOss.request.generationConfig.thinkingConfig, undefined);
});

t2('Pass 1 审查回归：冷却解析防误匹配、跨过期指数退避、clearCooldown 安全与日志脱敏', async () => {
  const pathsMod = await import('../lib/paths.mjs');
  const redacted = pathsMod.redactSecrets(
    'Authorization: Bearer ya29.abcdefghijklmnop token=1//09abcdefghijklm secret=my-local-api-key http://alice:topsecret@127.0.0.1:7897',
    ['my-local-api-key'],
  );
  assert.ok(!redacted.includes('ya29.abcdef'));
  assert.ok(!redacted.includes('1//09abcdef'));
  assert.ok(!redacted.includes('my-local-api-key'));
  assert.ok(!redacted.includes('topsecret'));

  const { result, dir } = inFakeHome(undefined, `
const cd = await import(${JSON.stringify(LIB_URL('cooldown.mjs'))});
const uuidFalse = cd.parseRetryAfterMs({}, 'Error on request agent-8f3c421d exceeded 1M tokens');
const compact = cd.parseRetryAfterMs({}, 'Resets in 2h15m30s');
const comma = cd.parseRetryAfterMs({}, 'Try again in 2 hours, 15 minutes');
const clsContent = cd.classifyErrorForCooldown(403, 'Request blocked due to content policy violation');
const clsNotEligible = cd.classifyErrorForCooldown(403, 'User is not eligible for model claude-opus-5-5');

// 模拟上次冷却已过期但仍在 30m 退避记忆窗口内，验证二次 429 真正升级到 120s
const first = cd.recordCooldown('alice', { scope: 'model', modelId: 'gemini-helium', status: 429 });
const file = paths.cooldownPath();
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
raw.accounts.alice.models['gemini-helium'].until = Date.now() - 1000;
fs.writeFileSync(file, JSON.stringify(raw, null, 2));
const second = cd.recordCooldown('alice', { scope: 'model', modelId: 'gemini-helium', status: 429 });
cd.recordCooldown('bob', { scope: 'model', modelId: 'gemini-helium', status: 429, retryAfterMs: 120000 });
cd.recordCooldown('bob', { scope: 'model', modelId: 'gemini-4-neon', status: 429, retryAfterMs: 120000 });

// 空 accountAlias 且未传 all: true 必须是安全空操作
const noop = cd.clearCooldown({ accountAlias: '' });
// all: true + modelId 只清该模型，不清 bob 的其他模型
const clearModelAll = cd.clearCooldown({ all: true, modelId: 'gemini-helium' });
const bobNeonStill = cd.checkCooldown('bob', 'gemini-4-neon');
const bobHeliumAfter = cd.checkCooldown('bob', 'gemini-helium');
return { uuidFalse, compact, comma, clsContent, clsNotEligible, first, second, noop, clearModelAll, bobNeonStill, bobHeliumAfter };
`);
  try {
    assert.equal(result.uuidFalse, undefined, 'UUID 十六进制与 1M tokens 不得被误解析成冷却时长');
    assert.equal(result.compact, (2 * 3600 + 15 * 60 + 30) * 1000);
    assert.equal(result.comma, (2 * 3600 + 15 * 60) * 1000);
    assert.equal(result.clsContent.scope, 'model');
    assert.equal(result.clsNotEligible.scope, 'model');
    assert.equal(result.first.remainingMs, 60000);
    assert.equal(result.second.hits, 2);
    assert.equal(result.second.remainingMs, 120000);
    assert.equal(result.noop.cleared, 0);
    assert.equal(result.clearModelAll.cleared, 2);
    assert.equal(result.bobNeonStill.active, true);
    assert.equal(result.bobHeliumAfter.active, false);
  } finally { cleanupDir(dir); }
});

t2('Pass 1 审查回归：provider_config 默认思考选项/manual 碰撞防护/jsonSchema 显式 false、多账号安全与 CLI 参数', () => {
  // 1. provider-sync: manualProviderModelRules 不碰撞、supportsJsonSchemaOutput 显式 false、defaultModelSelection 始终带 reasoningLevel
  const setup = (dir) => {
    const v2 = path.join(dir, '.zcode', 'v2');
    fs.writeFileSync(path.join(v2, 'provider_config.json'), JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [] },
        modelConfigRules: {
          providerModelRules: [],
          manualProviderModelRules: [{ providerId: 'zcode-antigravity-plugin', modelId: 'gemini-helium', config: { enabled: true } }],
        },
      },
    }, null, 2));
  };
  const syncRes = inFakeHome(setup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-helium', 'claude-opus-5-5', 'gpt-oss-120b'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
providerSync.syncZCodeProvider({ config, models });
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
return {
  smartIds: modern.config.modelConfigRules.providerModelRules.map((r) => r.modelId),
  claudeRule: modern.config.modelConfigRules.providerModelRules.find((r) => r.modelId === 'claude-opus-5-5'),
  gptRule: modern.config.modelConfigRules.providerModelRules.find((r) => r.modelId === 'gpt-oss-120b'),
  selection: modern.config.defaultModelSelection,
};
`);
  try {
    assert.deepEqual(syncRes.result.smartIds, ['claude-opus-5-5', 'gpt-oss-120b'], '已在 manualProviderModelRules 中的模型不重复写入 providerModelRules');
    assert.equal(syncRes.result.claudeRule.config.properties.supportsJsonSchemaOutput, false);
    assert.deepEqual(syncRes.result.gptRule.config.optionSpecs.reasoningLevel, { values: ['disabled'], map: '{}' });
    assert.deepEqual(syncRes.result.selection, {
      providerId: 'zcode-antigravity-plugin',
      modelId: 'gemini-helium',
      options: { reasoningLevel: 'high' },
    });
  } finally { cleanupDir(syncRes.dir); }

  // 2. 别名大小写不敏感唯一、拒绝 Windows 保留名、网关管理接口校验与 CLI logout --help / logout <alias>
  const gwDir = makeFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 49188,
      apiKey: 'gw-key',
      enabledModels: ['gemini-helium'],
    }));
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-accounts.json'), JSON.stringify({
      schemaVersion: 1,
      active: 'Main',
      accounts: {
        Main: { alias: 'Main', email: 'main@test.com', projectId: 'p1', refresh: 'r1', access: 'a1', expires: Date.now() + 3600000, enabledModels: ['gemini-helium'] },
        work: { alias: 'work', email: 'work@test.com', projectId: 'p2', refresh: 'r2', access: 'a2', expires: Date.now() + 3600000, enabledModels: ['gemini-4-neon'] },
      },
    }));
  });
  const cli = path.join(HERE, '..', 'lib', 'cli.mjs');
  try {
    // logout --help 必须只打印帮助，不删除任何账号
    const helpOut = execFileSync(process.execPath, [cli, 'logout', '--help'], {
      env: fakeHomeEnv(gwDir),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.match(helpOut, /用法：\/agy/);
    const afterHelp = JSON.parse(fs.readFileSync(path.join(gwDir, '.zcode', 'antigravity-accounts.json'), 'utf8'));
    assert.equal(Object.keys(afterHelp.accounts).length, 2);

    // logout work（位置参数）应只删 work，不动激活账号 Main，也不误报“已切换”
    const logoutWork = execFileSync(process.execPath, [cli, 'logout', 'work'], {
      env: fakeHomeEnv(gwDir),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.match(logoutWork, /已退出 Antigravity 账号档案：work/);
    assert.match(logoutWork, /当前激活账号仍为：Main/);
    assert.doesNotMatch(logoutWork, /当前激活账号已切换为/);
    const afterLogoutWork = JSON.parse(fs.readFileSync(path.join(gwDir, '.zcode', 'antigravity-accounts.json'), 'utf8'));
    assert.deepEqual(Object.keys(afterLogoutWork.accounts), ['Main']);
    assert.equal(afterLogoutWork.active, 'Main');
  } finally { cleanupDir(gwDir); }

  const apiCheck = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 0,
      apiKey: 'gw-key',
      enabledModels: ['gemini-helium'],
    }));
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-accounts.json'), JSON.stringify({
      schemaVersion: 1,
      active: 'Main',
      accounts: {
        Main: { alias: 'Main', email: 'main@test.com', projectId: 'p1', refresh: 'r1', access: 'a1', expires: Date.now() + 3600000, enabledModels: ['gemini-helium'] },
      },
    }));
  }, `
const accounts = await import(${JSON.stringify(LIB_URL('accounts.mjs'))});
let winErr = '';
try { accounts.validateAlias('CON'); } catch (e) { winErr = e.message; }
let caseErr = '';
try { accounts.upsertAccountLogin({ refresh: 'r2', access: 'a2', email: 'other@test.com' }, { requestedAlias: 'main' }); } catch (e) { caseErr = e.message; }

const gw = gatewayMod.createGateway({ config: configMod.loadPluginConfig(), reloadFromDisk: true });
const server = http.createServer(gw.handler);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const call = (method, p, body) => new Promise((resolve, reject) => {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const req = http.request({
    host: '127.0.0.1', port, path: p, method,
    headers: { 'x-api-key': 'gw-key', ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  });
  req.on('error', reject);
  if (payload) req.write(payload);
  req.end();
});
const badLogin = await call('POST', '/admin/login/start', { accountAlias: '../evil' });
const emptyRemove = await call('POST', '/admin/accounts/remove', {});
const stillThere = accounts.listAccounts().map((a) => a.alias);
await new Promise((resolve) => server.close(resolve));
gw.close();
return { winErr, caseErr, badLogin, emptyRemove, stillThere };
`);
  try {
    assert.match(apiCheck.result.winErr, /Windows/);
    assert.match(apiCheck.result.caseErr, /已被另一个邮箱/);
    assert.equal(apiCheck.result.badLogin.status, 400);
    assert.equal(apiCheck.result.emptyRemove.status, 400);
    assert.deepEqual(apiCheck.result.stillThere, ['Main']);
  } finally { cleanupDir(apiCheck.dir); }
});

t2('Pass 2 审查回归：时长短语防 traceId 误锁、worker 不漏入动态发现、UA 优先级与 TimeoutError 504', async () => {
  // 1. discoverUnknownModels 过滤 worker/orchestrator，且对小数上下文取整
  const leaked = catalog.discoverUnknownModels({
    'gemini-flash-worker-agy': { displayName: 'Gemini Helium (Orchestrator)' },
    'gemini-5-real': { displayName: 'Gemini 5 Real', contextWindow: 524288.7, maxTokens: 32768.9 },
  });
  assert.deepEqual(leaked.map((m) => m.id), ['gemini-5-real']);
  assert.equal(leaked[0].contextWindow, 524288);
  assert.equal(leaked[0].maxTokens, 32768);

  // 2. TimeoutError (AbortSignal.timeout) 分类为 504 timeout
  const client = await import('../lib/antigravity-client.mjs');
  const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError', code: 23 });
  const classifiedTimeout = client.classifyNetworkError(timeoutErr, 'https://daily-cloudcode-pa.googleapis.com/test');
  assert.equal(classifiedTimeout.status, 504);
  assert.equal(classifiedTimeout.category, 'timeout');

  // 3. parseRetryAfterMs 防 traceId/错误码误锁 + 冷却大小写不敏感 + renameCooldownAccount(x, x) 自保护
  const cdRes = inFakeHome(undefined, `
const cd = await import(${JSON.stringify(LIB_URL('cooldown.mjs'))});
const traceTrap = cd.parseRetryAfterMs({}, 'Quota exceeded, please retry in a moment (traceId: agent-8f3c421d)');
const codeTrap = cd.parseRetryAfterMs({}, 'Please try again in a few moments (code E500s)');
const validWithTrailingId = cd.parseRetryAfterMs({}, 'Resets in 30 seconds (req abc10d)');
cd.recordCooldown('Main', { scope: 'model', modelId: 'gemini-helium', status: 429, retryAfterMs: 120000 });
const caseCheck = cd.checkCooldown('main', 'gemini-helium');
cd.renameCooldownAccount('Main', 'Main');
const afterSelfRename = cd.checkCooldown('Main', 'gemini-helium');
return { traceTrap, codeTrap, validWithTrailingId, caseCheck, afterSelfRename };
`);
  try {
    assert.equal(cdRes.result.traceTrap, undefined);
    assert.equal(cdRes.result.codeTrap, undefined);
    assert.equal(cdRes.result.validWithTrailingId, 30000);
    assert.equal(cdRes.result.caseCheck.active, true);
    assert.equal(cdRes.result.afterSelfRename.active, true);
  } finally { cleanupDir(cdRes.dir); }

  // 4. antigravityUserAgent 严格遵循 env > config > default
  const uaRes = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 18080,
      apiKey: 'k',
      clientIdentity: { userAgent: 'config-ua/1.0' },
    }));
  }, `
const auth = await import(${JSON.stringify(LIB_URL('auth.mjs'))});
delete process.env.ANTIGRAVITY_USER_AGENT;
delete process.env.ANTIGRAVITY_CLI_VERSION;
delete process.env.ANTIGRAVITY_CLI_BUILD_CL;
const fromCfg = auth.antigravityUserAgent();
process.env.ANTIGRAVITY_CLI_VERSION = '9.9.9';
const fromEnvVer = auth.antigravityUserAgent();
return { fromCfg, fromEnvVer };
`);
  try {
    assert.equal(uaRes.result.fromCfg, 'config-ua/1.0');
    assert.match(uaRes.result.fromEnvVer, /^antigravity\/cli\/9\.9\.9 /);
  } finally { cleanupDir(uaRes.dir); }
});

t2('Pass 2 审查回归：CLI 损坏配置体检不崩溃、unsync 不落盘、参数边界、OAuth 拒 HEAD、IPv6 代理与钩子无账号放行', async () => {
  const cli = path.join(HERE, '..', 'lib', 'cli.mjs');
  const hook = path.join(HERE, '..', 'hooks', 'ensure-gateway.mjs');

  // 1. doctor --offline 在 antigravity.json 和 antigravity-accounts.json 损坏时都不崩溃并输出体检汇总
  const brokenDir = makeFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), '{broken');
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-accounts.json'), '{broken');
  });
  try {
    let out = '';
    let exitedNonZero = false;
    try {
      execFileSync(process.execPath, [cli, 'doctor', '--offline'], { env: fakeHomeEnv(brokenDir), encoding: 'utf8', timeout: 20000 });
    } catch (error) {
      exitedNonZero = true;
      out = String(error.stdout || '') + String(error.stderr || '');
    }
    assert.equal(exitedNonZero, true);
    assert.match(out, /\[FAIL\] 插件配置/);
    assert.match(out, /\[FAIL\] 账号档案/);
    assert.match(out, /体检汇总：/);
    // 钩子在损坏配置下静默退出 0 不阻塞会话
    const hookOut = execFileSync(process.execPath, [hook], { env: fakeHomeEnv(brokenDir), encoding: 'utf8', timeout: 10000 });
    assert.equal(hookOut.trim(), '');
  } finally { cleanupDir(brokenDir); }

  // 2. unsync 在干净目录不创建 antigravity.json；status 在非法 oauthClient 下不崩溃；参数边界快速拒绝
  const cleanDir = makeFakeHome();
  try {
    execFileSync(process.execPath, [cli, 'unsync'], { env: fakeHomeEnv(cleanDir), encoding: 'utf8', timeout: 20000 });
    assert.equal(fs.existsSync(path.join(cleanDir, '.zcode', 'antigravity.json')), false, 'unsync 不得创建插件配置文件');

    const badEnv = { ...fakeHomeEnv(cleanDir), ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'only-secret' };
    delete badEnv.ANTIGRAVITY_OAUTH_CLIENT_ID;
    const statusJson = JSON.parse(execFileSync(process.execPath, [cli, 'status', '--json'], { env: badEnv, encoding: 'utf8', timeout: 20000 }));
    assert.equal(statusJson.oauth.source, 'invalid');
    assert.ok(statusJson.oauth.error);

    for (const [args, pattern] of [
      [['login', '--wait='], /--wait 需要一个秒数/],
      [['login', '--wait', '-5'], /--wait 必须是大于或等于 0/],
      [['serve', '--port', '-1'], /--port 必须是 1-65535/],
      [['models', 'bogus'], /未知操作：bogus/],
      [['models', 'set'], /用法：\/agy-models set/],
    ]) {
      let msg = '';
      try {
        execFileSync(process.execPath, [cli, ...args], { env: fakeHomeEnv(cleanDir), encoding: 'utf8', timeout: 10000 });
      } catch (error) {
        msg = String(error.stderr || error.message);
      }
      assert.match(msg, pattern, `参数 ${args.join(' ')} 应快速报明确错误`);
    }
  } finally { cleanupDir(cleanDir); }

  // 3. logout logout（账号别名为 logout）不会误删激活账号
  const logoutAliasDir = makeFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({ port: 49189, apiKey: 'k', enabledModels: ['gemini-helium'] }));
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-accounts.json'), JSON.stringify({
      schemaVersion: 1,
      active: 'main',
      accounts: {
        main: { alias: 'main', email: 'm@test.com', projectId: 'p1', refresh: 'r1', access: 'a1', expires: Date.now() + 3600000, enabledModels: ['gemini-helium'] },
        logout: { alias: 'logout', email: 'l@test.com', projectId: 'p2', refresh: 'r2', access: 'a2', expires: Date.now() + 3600000, enabledModels: ['gemini-helium'] },
      },
    }));
  });
  try {
    const out = execFileSync(process.execPath, [cli, 'logout', 'logout'], { env: fakeHomeEnv(logoutAliasDir), encoding: 'utf8', timeout: 20000 });
    assert.match(out, /已退出 Antigravity 账号档案：logout/);
    const after = JSON.parse(fs.readFileSync(path.join(logoutAliasDir, '.zcode', 'antigravity-accounts.json'), 'utf8'));
    assert.deepEqual(Object.keys(after.accounts), ['main']);
  } finally { cleanupDir(logoutAliasDir); }

  // 4. OAuth 回调拒绝 HEAD 请求（405）
  const oauthCheck = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({ port: 0, apiKey: 'k' }));
  }, `
const gw = gatewayMod.createGateway({ config: configMod.loadPluginConfig(), reloadFromDisk: true });
const server = http.createServer(gw.handler);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const started = await new Promise((resolve, reject) => {
  const payload = JSON.stringify({});
  const req = http.request({
    host: '127.0.0.1', port, path: '/admin/login/start', method: 'POST',
    headers: { 'x-api-key': 'k', 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
  });
  req.on('error', reject);
  req.end(payload);
});
const cbUrl = new URL(started.redirectUri);
const headStatus = await new Promise((resolve, reject) => {
  const req = http.request({ host: cbUrl.hostname, port: Number(cbUrl.port), path: cbUrl.pathname + '?code=fake&state=fake', method: 'HEAD' }, (res) => {
    res.resume();
    res.on('end', () => resolve(res.statusCode));
  });
  req.on('error', reject);
  req.end();
});
const flowStatus = gw.getLoginFlow()?.status;
gw.close();
await new Promise((resolve) => server.close(resolve));
return { headStatus, flowStatus };
`);
  try {
    assert.equal(oauthCheck.result.headStatus, 405);
    assert.equal(oauthCheck.result.flowStatus, 'pending');
  } finally { cleanupDir(oauthCheck.dir); }

  // 5. IPv6 代理连通探测（剥离 [ ] 后正常连接 ::1）
  const net = await import('node:net');
  const daemon = await import('../lib/daemon.mjs');
  let ipv6Server = null;
  try {
    ipv6Server = net.createServer();
    await new Promise((resolve, reject) => {
      ipv6Server.once('error', reject);
      ipv6Server.listen(0, '::1', resolve);
    });
    const { port } = ipv6Server.address();
    const probe = await daemon.probeProxyConnectivity(`http://[::1]:${port}`, 1500);
    assert.equal(probe.ok, true);
    assert.equal(probe.host, '::1');
  } catch (error) {
    // 少数容器环境可能禁用 IPv6 回环
    if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EACCES'].includes(error?.code)) throw error;
  } finally {
    if (ipv6Server) await new Promise((resolve) => ipv6Server.close(resolve));
  }
});

t2('Pass 3 审查回归：OAuth 回调完整刷回 HTML、Object.prototype 键防护与小数时长解析', () => {
  // 1. OAuth GET 回调（error 分支）必须完整返回 HTML 页面而非被 closeAllConnections 中断连接
  const cbCheck = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({ port: 0, apiKey: 'k' }));
  }, `
const gw = gatewayMod.createGateway({ config: configMod.loadPluginConfig(), reloadFromDisk: true });
const server = http.createServer(gw.handler);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const started = await new Promise((resolve, reject) => {
  const payload = JSON.stringify({});
  const req = http.request({
    host: '127.0.0.1', port, path: '/admin/login/start', method: 'POST',
    headers: { 'x-api-key': 'k', 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
  });
  req.on('error', reject);
  req.end(payload);
});
const authUrl = new URL(started.authUrl);
const state = authUrl.searchParams.get('state');
const cbUrl = new URL(started.redirectUri);
const cbResp = await new Promise((resolve, reject) => {
  const req = http.request({
    host: cbUrl.hostname,
    port: Number(cbUrl.port),
    path: cbUrl.pathname + '?error=access_denied&state=' + encodeURIComponent(state),
    method: 'GET',
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end();
});
const finalStatus = gw.getLoginFlow()?.status;
gw.close();
await new Promise((resolve) => server.close(resolve));
return { cbResp, finalStatus };
`);
  try {
    assert.equal(cbCheck.result.cbResp.status, 400);
    assert.match(cbCheck.result.cbResp.body, /access_denied/);
    assert.match(cbCheck.result.cbResp.body, /<\/html>/);
    assert.equal(cbCheck.result.finalStatus, 'failed');
  } finally { cleanupDir(cbCheck.dir); }

  // 2. Object.prototype 键（constructor / toString / hasOwnProperty）不得误命中账号或冷却桶，且小数时长解析正确
  const protoCheck = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-accounts.json'), JSON.stringify({
      schemaVersion: 1,
      active: 'alice',
      accounts: {
        alice: { alias: 'alice', email: 'a@test.com', projectId: 'p1', refresh: 'r1', access: 'a1', expires: Date.now() + 3600000, enabledModels: ['gemini-helium'] },
      },
    }));
  }, `
const accounts = await import(${JSON.stringify(LIB_URL('accounts.mjs'))});
const cd = await import(${JSON.stringify(LIB_URL('cooldown.mjs'))});
let switchErr = '';
try { accounts.switchActiveAccount('constructor'); } catch (e) { switchErr = e.message; }
const getCtor = accounts.getAccount('constructor');
const rmToStr = accounts.removeAccount('toString');
const activeAfter = accounts.getActiveAccount();
cd.recordCooldown('alice', { scope: 'model', modelId: 'gemini-helium', status: 429, retryAfterMs: 60000 });
const hasProtoModel = cd.hasRecordedModelCooldown('alice', 'toString');
const checkProtoAcc = cd.checkCooldown('constructor', 'gemini-helium');
const decHours = cd.parseRetryAfterMs({}, 'Resets in 1.5 hours.');
const decSec = cd.parseRetryAfterMs({}, 'Please retry in 2.5s. Next 10s');
return { switchErr, getCtor, rmToStr, activeAfterAlias: activeAfter?.alias, hasProtoModel, checkProtoAcc, decHours, decSec };
`);
  try {
    assert.match(protoCheck.result.switchErr, /不存在/);
    assert.equal(protoCheck.result.getCtor, undefined);
    assert.equal(protoCheck.result.rmToStr.removed, false);
    assert.equal(protoCheck.result.activeAfterAlias, 'alice');
    assert.equal(protoCheck.result.hasProtoModel, false);
    assert.equal(protoCheck.result.checkProtoAcc.active, false);
    assert.equal(protoCheck.result.decHours, 90 * 60 * 1000);
    assert.equal(protoCheck.result.decSec, 2500);
  } finally { cleanupDir(protoCheck.dir); }

  // 3. Google 通用临时 429 ("Resource has been exhausted (e.g. check quota).") 不得误判为额度耗尽，走短冷却退避
  const transientCheck = inFakeHome(undefined, `
const cd = await import(${JSON.stringify(LIB_URL('cooldown.mjs'))});
const client = await import(${JSON.stringify(LIB_URL('antigravity-client.mjs'))});
const rawGeneric = '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}';
const rawQuota = '{"error":{"code":429,"message":"Individual quota reached. Resets in 2h 15m."}}';
const clsGeneric = cd.classifyErrorForCooldown(429, rawGeneric, {});
const clsQuota = cd.classifyErrorForCooldown(429, rawQuota, {});
const recTransient = cd.recordCooldown('alice', { scope: 'model', modelId: 'gemini-4-neon', status: 429, category: clsGeneric.category, transient: clsGeneric.transient });
return {
  genericExplicitQuota: cd.isExplicitQuotaExhausted(rawGeneric),
  quotaExplicitQuota: cd.isExplicitQuotaExhausted(rawQuota),
  clsGeneric,
  clsQuota,
  recTransientMs: recTransient.remainingMs,
  friendlyGeneric: client.friendlyAntigravityError(429, rawGeneric),
  friendlyQuota: client.friendlyAntigravityError(429, rawQuota),
};
`);
  try {
    assert.equal(transientCheck.result.genericExplicitQuota, false);
    assert.equal(transientCheck.result.quotaExplicitQuota, true);
    assert.equal(transientCheck.result.clsGeneric.category, 'rate_limit');
    assert.equal(transientCheck.result.clsGeneric.transient, true);
    assert.equal(transientCheck.result.clsQuota.category, 'quota_exhausted');
    assert.equal(transientCheck.result.clsQuota.transient, false);
    assert.equal(transientCheck.result.recTransientMs, 10000);
    assert.match(transientCheck.result.friendlyGeneric, /临时限流/);
    assert.match(transientCheck.result.friendlyQuota, /额度已用尽/);
  } finally { cleanupDir(transientCheck.dir); }
});

t2('发布前专项回归：/v1/messages 去 [ignore] 前缀、429 ErrorInfo/reset after、moveSystemInstruction 安全合并、Claude 空白清理与 v1.0→v1.1 原地升级', async () => {
  // 1. /v1/messages 不再注入旧版 [ignore] 前缀，且对 Claude tool_choice=tool 收窄函数并降级 VALIDATED
  const legacyNoSys = anthropic.buildAntigravityRequest({
    body: {
      model: 'claude-sonnet-5-5',
      max_tokens: 4096,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
        { role: 'user', content: 'again' },
      ],
      tools: [
        { name: 'alpha', input_schema: { type: 'object', properties: {} } },
        { name: 'beta', input_schema: { type: 'object', properties: {} } },
      ],
      tool_choice: { type: 'tool', name: 'alpha' },
    },
    modelId: 'claude-sonnet-5-5',
    projectId: 'p',
    runtimeModel: 'claude-sonnet-5-5-high',
  });
  assert.equal(legacyNoSys.payload.request.systemInstruction, undefined);
  assert.equal(legacyNoSys.payload.request.toolConfig.functionCallingConfig.mode, 'VALIDATED');
  assert.deepEqual(legacyNoSys.payload.request.tools[0].functionDeclarations.map((d) => d.name), ['alpha']);
  assert.equal(legacyNoSys.payload.request.contents.length, 1, '空 assistant 被过滤后相邻 user 合并');

  const legacyWithSys = anthropic.buildAntigravityRequest({
    body: { model: 'gemini-4-carbon', max_tokens: 256, system: 'my system', messages: [{ role: 'user', content: 'hi' }] },
    modelId: 'gemini-4-carbon',
    projectId: 'p',
    runtimeModel: 'gemini-4-carbon-high',
  });
  assert.deepEqual(legacyWithSys.payload.request.systemInstruction.parts, [{ text: 'my system' }]);

  // 2. 429 ErrorInfo (QUOTA_EXHAUSTED / quotaResetDelay / reset after / RATE_LIMIT_EXCEEDED)
  const cdMod = await import('../lib/cooldown.mjs');
  const clientMod = await import('../lib/antigravity-client.mjs');
  assert.equal(cdMod.parseRetryAfterMs({}, 'You have exhausted your capacity on this model. Your quota will reset after 2h15m.'), (2 * 60 + 15) * 60 * 1000);
  const rpcQuotaNoDelay = JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', details: [{ reason: 'QUOTA_EXHAUSTED' }] } });
  const rpcQuotaDelay = JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', details: [{ reason: 'QUOTA_EXHAUSTED', metadata: { quotaResetDelay: '3600s' } }] } });
  const rpcRateLimit = JSON.stringify({ error: { code: 429, message: 'Too busy', details: [{ reason: 'RATE_LIMIT_EXCEEDED' }] } });
  assert.equal(cdMod.classifyErrorForCooldown(429, rpcQuotaNoDelay).category, 'quota_exhausted');
  assert.equal(cdMod.classifyErrorForCooldown(429, rpcQuotaNoDelay).transient, false);
  assert.equal(cdMod.classifyErrorForCooldown(429, rpcQuotaDelay).retryAfterMs, 3600 * 1000);
  assert.match(clientMod.friendlyAntigravityError(429, rpcQuotaDelay), /额度已用尽.*1h/);
  assert.equal(cdMod.classifyErrorForCooldown(429, rpcRateLimit).transient, true);

  // 3. moveSystemInstructionToContents 不注入纯空白 { text: "\n\n" }，不破坏 functionResponse 顺序，也不误塞进非首轮 user
  const movedNormal = gemini.moveSystemInstructionToContents({
    request: {
      systemInstruction: { parts: [{ text: 'SYS' }] },
      contents: [{ role: 'user', parts: [{ text: 'USER' }] }],
    },
  });
  assert.equal(movedNormal.request.contents[0].parts.length, 1);
  assert.equal(movedNormal.request.contents[0].parts[0].text, 'SYS\n\nUSER');

  const movedFnFirst = gemini.moveSystemInstructionToContents({
    request: {
      systemInstruction: { parts: [{ text: 'SYS' }] },
      contents: [{ role: 'user', parts: [{ functionResponse: { name: 'f', response: {} } }, { text: 'USER' }] }],
    },
  });
  assert.ok(movedFnFirst.request.contents[0].parts[0].functionResponse, 'functionResponse 保持在最前');
  assert.equal(movedFnFirst.request.contents[0].parts[1].text, 'SYS\n\nUSER');

  const movedModelFirst = gemini.moveSystemInstructionToContents({
    request: {
      systemInstruction: { parts: [{ text: 'SYS' }] },
      contents: [{ role: 'model', parts: [{ text: 'M' }] }, { role: 'user', parts: [{ text: 'U' }] }],
    },
  });
  assert.equal(movedModelFirst.request.contents[0].role, 'user');
  assert.equal(movedModelFirst.request.contents[0].parts[0].text, 'SYS');

  // 4. Claude 过滤纯空白 text、删除签名后的空对象 {}，并合并相邻 model 轮次；mergeGeminiChunks 合并无 text 思考签名并丢弃尾随空文本
  const claudeEdge = gemini.normalizeGeminiRequest({
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'a' }, { text: '   ' }, { thoughtSignature: 'stray' }] },
      { role: 'user', parts: [{ text: '\n\n' }] },
      { role: 'model', parts: [{ text: 'b' }] },
      { role: 'user', parts: [{ text: 'next' }] },
    ],
  }, 'claude-opus-5-5');
  assert.equal(claudeEdge.request.contents.length, 3, '中间纯空白 user 被丢弃后相邻 model 轮次合并');
  assert.deepEqual(claudeEdge.request.contents[1].parts, [{ text: 'a' }, { text: 'b' }]);

  const mergedThoughtSig = gemini.mergeGeminiChunks([
    { candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'ponder' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ thought: true, thoughtSignature: 'sig_abc' }] } }], usageMetadata: { promptTokenCount: 10 } },
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'echo', args: {} } }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }], usageMetadata: {} },
  ]);
  assert.equal(mergedThoughtSig.candidates[0].content.parts.length, 2);
  assert.equal(mergedThoughtSig.candidates[0].content.parts[0].thoughtSignature, 'sig_abc');
  assert.ok(mergedThoughtSig.candidates[0].content.parts[1].functionCall);
  assert.equal(mergedThoughtSig.usageMetadata.promptTokenCount, 10, '空 usageMetadata 不覆盖已有计数');

  // 5. v1.0.0 -> v1.1.0 原地升级仿真：旧版 v1.0.0 守护进程被自动替换且旧 OAuth 凭据平滑迁移
  const upgradeCheck = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 49210,
      apiKey: 'upgrade-secret-key',
      providerId: 'zcode-antigravity-plugin',
      providerName: 'Google Antigravity',
      enabledModels: ['gemini-4-neon', 'claude-opus-5-5'],
    }));
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-oauth.json'), JSON.stringify({
      refresh: 'legacy-refresh',
      access: 'legacy-access',
      expires: Date.now() + 3600000,
      projectId: 'legacy-proj',
      email: 'legacy@gmail.com',
    }));
  }, `
const { spawn } = await import('node:child_process');
const daemon = await import(${JSON.stringify(LIB_URL('daemon.mjs'))});
const accounts = await import(${JSON.stringify(LIB_URL('accounts.mjs'))});
const mockCode = \`
import http from 'node:http';
import { createHmac } from 'node:crypto';
const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/health') {
    const ch = u.searchParams.get('challenge') || '';
    const body = { ok: true, service: 'zcode-antigravity-gateway', version: '1.0.0', pid: process.pid, port: server.address().port };
    if (ch) body.proof = createHmac('sha256', 'upgrade-secret-key').update(ch).digest('hex');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(0, '127.0.0.1', () => {
  console.log('READY:' + server.address().port);
});
\`;
const mockChild = spawn(process.execPath, ['--input-type=module', '-e', mockCode], { stdio: ['ignore', 'pipe', 'pipe'] });
const mockPort = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('mock v1.0.0 timeout')), 5000);
  mockChild.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const m = buf.match(/READY:(\\d+)/);
    if (m) { clearTimeout(timer); resolve(Number(m[1])); }
  });
  mockChild.once('exit', (code) => { clearTimeout(timer); reject(new Error('mock exited ' + code)); });
});
try {
  configMod.updatePluginConfig({ port: mockPort });
  paths.writeJsonAtomic(paths.statePath(), { pid: mockChild.pid, port: mockPort, startedAt: new Date().toISOString(), version: '1.0.0' }, 0o600);
  const ensured = await daemon.ensureGateway({ createConfig: false });
  const healthAfter = await daemon.checkHealth(ensured.port, { apiKey: 'upgrade-secret-key', timeoutMs: 2000 });
  const migrated = accounts.getActiveAccount();
  let mockStillAlive = true;
  try { process.kill(mockChild.pid, 0); } catch { mockStillAlive = false; }
  return {
    mockPort,
    ensuredPort: ensured.port,
    ensuredPid: ensured.pid,
    mockPid: mockChild.pid,
    mockStillAlive,
    versionAfter: healthAfter?.version,
    migratedAlias: migrated?.alias,
    migratedModels: migrated?.enabledModels,
  };
} finally {
  try { await daemon.stopGateway(); } catch {}
  try { process.kill(mockChild.pid, 'SIGKILL'); } catch {}
}
`);
  const { VERSION: currentGatewayVersion } = await import('../lib/gateway.mjs');
  try {
    assert.equal(upgradeCheck.result.ensuredPort, upgradeCheck.result.mockPort, '新网关原地接管同端口');
    assert.notEqual(upgradeCheck.result.ensuredPid, upgradeCheck.result.mockPid);
    assert.equal(upgradeCheck.result.mockStillAlive, false, '旧版 v1.0.0 守护进程已被终止');
    assert.equal(upgradeCheck.result.versionAfter, currentGatewayVersion);
    assert.equal(upgradeCheck.result.migratedAlias, 'legacy');
    assert.deepEqual(upgradeCheck.result.migratedModels, ['gemini-4-neon', 'claude-opus-5-5']);
  } finally { cleanupDir(upgradeCheck.dir); }
});

t2('v1.1.1 回归：内置图像模型、网关动态代理解析、代理不一致自动重启与 status/test/地区错误提示', async () => {
  // 1. 内置图像模型 gemini-3.1-flash-image 与 gemini-nano-banana-3（非默认启用、无思考档位、支持图文输入输出）
  const imgFlash = catalog.getModel('gemini-3.1-flash-image');
  const nanoBanana = catalog.getModel('gemini-nano-banana-3');
  assert.ok(imgFlash, 'gemini-3.1-flash-image 应在内置目录中');
  assert.ok(nanoBanana, 'gemini-nano-banana-3 应在内置目录中');
  assert.equal(configMod.DEFAULT_ENABLED_MODELS.includes('gemini-3.1-flash-image'), false);
  assert.equal(configMod.DEFAULT_ENABLED_MODELS.includes('gemini-nano-banana-3'), false);
  assert.equal(imgFlash.contextWindow, 65536);
  assert.equal(imgFlash.maxTokens, 65536);
  assert.equal(imgFlash.thinkingStyle, 'none');
  assert.deepEqual(imgFlash.reasoningEfforts, []);
  assert.deepEqual(imgFlash.inputModalities, ['text', 'image']);
  assert.deepEqual(imgFlash.outputModalities, ['text', 'image']);
  assert.equal(imgFlash.supportsPdf, false);
  assert.equal(nanoBanana.contextWindow, 131072);
  assert.equal(nanoBanana.maxTokens, 65536);
  assert.equal(nanoBanana.thinkingStyle, 'none');
  assert.deepEqual(nanoBanana.outputModalities, ['text', 'image']);

  const clientMod = await import('../lib/antigravity-client.mjs');
  const builtImg = clientMod.buildCatalogFromAvailable({
    endpoint: 'https://daily-cloudcode-pa.googleapis.com',
    models: {
      'gemini-3.1-flash-image': { displayName: 'Gemini 3.1 Flash Image', supportsImages: true, maxTokens: 65536, maxOutputTokens: 65536 },
      'gemini-nano-banana-3': { displayName: 'Nano Banana 3', supportsImages: true, maxTokens: 131072, maxOutputTokens: 65536 },
    },
  });
  const builtFlash = builtImg.models.find((m) => m.id === 'gemini-3.1-flash-image');
  const builtBanana = builtImg.models.find((m) => m.id === 'gemini-nano-banana-3');
  assert.equal(builtFlash?.source, 'builtin');
  assert.equal(builtFlash?.available, true);
  assert.equal(builtBanana?.source, 'builtin');
  assert.equal(builtBanana?.available, true);
  assert.equal(builtImg.discoveredModels.length, 0, '内置图像模型不应再归类到上游动态发现');

  const syncImg = inFakeHome(baseSyncSetup, `
const config = { port: 18080, apiKey: 'k', providerId: 'zcode-antigravity-plugin', providerName: 'Google Antigravity', enabledModels: ['gemini-3.1-flash-image', 'gemini-nano-banana-3'] };
const models = catalog.CLIENT_MODELS.filter((m) => config.enabledModels.includes(m.id));
providerSync.syncZCodeProvider({ config, models });
const modern = JSON.parse(fs.readFileSync(paths.zcodeProviderConfigPath(), 'utf8'));
return {
  flashRule: modern.config.modelConfigRules.providerModelRules.find((x) => x.modelId === 'gemini-3.1-flash-image'),
  bananaRule: modern.config.modelConfigRules.providerModelRules.find((x) => x.modelId === 'gemini-nano-banana-3'),
};
`);
  try {
    assert.deepEqual(syncImg.result.flashRule.config.optionSpecs.reasoningLevel.values, ['disabled']);
    assert.equal(syncImg.result.flashRule.config.properties.contextWindow, 65536);
    assert.equal(syncImg.result.flashRule.config.properties.inputFormat.supportsImage, true);
    assert.equal(syncImg.result.flashRule.config.properties.inputFormat.supportsPdf, false);
    assert.equal(syncImg.result.bananaRule.config.properties.contextWindow, 131072);
  } finally { cleanupDir(syncImg.dir); }

  // 2. 地区不受支持报错、403 地区限制不写冷却、以及网络/超时通道提示（隔离进程避免污染并行测试环境变量）
  const loc400 = clientMod.friendlyAntigravityError(400, JSON.stringify({
    error: { code: 400, status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' },
  }));
  assert.match(loc400, /地区不受支持/);
  assert.match(loc400, /daily-cloudcode-pa\.googleapis\.com/);
  assert.match(loc400, /policies\.google\.com\/terms/);
  assert.match(loc400, /claude-sonnet-5-5/);
  const loc403Body = JSON.stringify({
    error: { code: 403, status: 'PERMISSION_DENIED', message: 'Detected location: CN', details: [{ reason: 'LOCATION_NOT_ELIGIBLE' }] },
  });
  const loc403 = clientMod.friendlyAntigravityError(403, loc403Body);
  assert.match(loc403, /地区不受支持/);
  const cdMod = await import('../lib/cooldown.mjs');
  assert.deepEqual(cdMod.classifyErrorForCooldown(403, loc403Body, {}), { shouldCooldown: false });

  const envErrCheck = inFakeHome(undefined, `
const client = await import(${JSON.stringify(LIB_URL('antigravity-client.mjs'))});
const proxy = await import(${JSON.stringify(LIB_URL('proxy.mjs'))});
for (const k of proxy.PROXY_ENV_KEYS) delete process.env[k];
const directTimeout = client.classifyNetworkError(
  Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError', code: 23 }),
  'https://daily-cloudcode-pa.googleapis.com/test',
);
process.env.HTTPS_PROXY = 'http://user:secret@127.0.0.1:7890';
const proxiedTimeout = client.classifyNetworkError(
  Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError', code: 'ETIMEDOUT' }),
  'https://daily-cloudcode-pa.googleapis.com/test',
);
for (const k of proxy.PROXY_ENV_KEYS) delete process.env[k];
// 非法协议/端口 0/非法 URL 候选不得抛异常或挂起
const badCandidates = await proxy.describeAntigravityProxy(
  { proxy: '', proxyMode: 'auto' },
  ['socks5://127.0.0.1:1080', 'http://127.0.0.1:0', 'not-a-url'],
  { timeoutMs: 120 },
);
return {
  directTimeoutMsg: directTimeout.message,
  proxiedTimeoutMsg: proxiedTimeout.message,
  badCandidates,
};
`);
  try {
    assert.match(envErrCheck.result.directTimeoutMsg, /当前直连/);
    assert.doesNotMatch(envErrCheck.result.directTimeoutMsg, /，23/, '不应把 DOMException 数字错误码 23 暴露给用户');
    assert.match(envErrCheck.result.proxiedTimeoutMsg, /经代理 http:\/\/\*\*\*:\*\*\*@127\.0\.0\.1:7890，ETIMEDOUT/);
    assert.doesNotMatch(envErrCheck.result.proxiedTimeoutMsg, /secret/);
    assert.deepEqual(envErrCheck.result.badCandidates, { url: '', source: 'direct' });
  } finally { cleanupDir(envErrCheck.dir); }

  // 3. 网关动态代理解析：先直连启动 → 后续本地代理上线自动感知 → 探测中改写配置不被陈旧探测覆盖 → 改写 proxyMode=direct 切回直连
  const dynProxyCheck = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 0,
      apiKey: 'dyn-key',
      proxy: '',
      proxyMode: 'auto',
    }));
  }, `
const net = await import('node:net');
// 先抢占一个空闲端口再立刻关闭，确保初始未监听
const probeSock = net.createServer();
await new Promise((resolve) => probeSock.listen(0, '127.0.0.1', resolve));
const candidatePort = probeSock.address().port;
await new Promise((resolve) => probeSock.close(resolve));
const candidateUrl = 'http://127.0.0.1:' + candidatePort;

const gw = gatewayMod.createGateway({
  config: configMod.loadPluginConfig(),
  reloadFromDisk: true,
  dynamicProxy: true,
  proxyCandidates: [candidateUrl],
  inheritedProxy: '',
});
const before = await gw.syncProxy({ force: true });
const envBefore = process.env.HTTPS_PROXY || '';

const lateProxy = net.createServer();
await new Promise((resolve) => lateProxy.listen(candidatePort, '127.0.0.1', resolve));
let afterOpen;
let envAfterOpen;
let afterRace;
let envAfterRace;
let afterDisabled;
let envAfterDisabled;
try {
  afterOpen = await gw.syncProxy({ force: true });
  envAfterOpen = process.env.HTTPS_PROXY || '';
  // 探测进行中时修改磁盘为固定代理，验证探测返回后不会反向覆盖新配置
  const inFlight = gw.syncProxy({ force: true });
  configMod.updatePluginConfig({ proxy: 'http://127.0.0.1:7897', proxyMode: 'auto' });
  afterRace = await inFlight;
  envAfterRace = process.env.HTTPS_PROXY || '';
  configMod.updatePluginConfig({ proxy: '', proxyMode: 'direct' });
  afterDisabled = await gw.syncProxy();
  envAfterDisabled = process.env.HTTPS_PROXY || '';
} finally {
  await new Promise((resolve) => lateProxy.close(resolve));
  gw.close();
}
return { candidateUrl, before, envBefore, afterOpen, envAfterOpen, afterRace, envAfterRace, afterDisabled, envAfterDisabled };
`);
  try {
    assert.deepEqual(dynProxyCheck.result.before, { url: '', source: 'direct' });
    assert.equal(dynProxyCheck.result.envBefore, '');
    assert.deepEqual(dynProxyCheck.result.afterOpen, { url: dynProxyCheck.result.candidateUrl, source: 'auto' });
    assert.equal(dynProxyCheck.result.envAfterOpen, dynProxyCheck.result.candidateUrl);
    assert.deepEqual(dynProxyCheck.result.afterRace, { url: 'http://127.0.0.1:7897', source: 'config' });
    assert.equal(dynProxyCheck.result.envAfterRace, 'http://127.0.0.1:7897');
    assert.deepEqual(dynProxyCheck.result.afterDisabled, { url: '', source: 'disabled' });
    assert.equal(dynProxyCheck.result.envAfterDisabled, '');
  } finally { cleanupDir(dynProxyCheck.dir); }

  // 4. 运行中网关代理与配置不一致：status 显式告警、登录进行中不误杀、老网关自动重启、新版动态网关优先原地刷新不杀进程，且 test 失败带模型 id
  const { VERSION: currentGatewayVersion } = await import('../lib/gateway.mjs');
  const staleProxyCheck = inFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity.json'), JSON.stringify({
      port: 49230,
      apiKey: 'stale-proxy-key',
      providerId: 'zcode-antigravity-plugin',
      providerName: 'Google Antigravity',
      enabledModels: ['gemini-helium'],
      proxy: 'http://127.0.0.1:7897',
      proxyMode: 'auto',
    }));
    fs.writeFileSync(path.join(home, '.zcode', 'antigravity-accounts.json'), JSON.stringify({
      schemaVersion: 1,
      active: 'alice',
      accounts: {
        alice: { alias: 'alice', email: 'alice@test.com', projectId: 'p1', refresh: 'r1', access: 'a1', expires: Date.now() + 3600000, enabledModels: ['gemini-helium'] },
      },
    }));
  }, `
const { spawn, execFileSync } = await import('node:child_process');
const daemon = await import(${JSON.stringify(LIB_URL('daemon.mjs'))});
const cliPath = ${JSON.stringify(path.join(HERE, '..', 'lib', 'cli.mjs'))};
const mockCode = \`
import http from 'node:http';
import { createHmac } from 'node:crypto';
let loginStatus = 'pending';
const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/health') {
    const ch = u.searchParams.get('challenge') || '';
    const body = { ok: true, service: 'zcode-antigravity-gateway', version: ${JSON.stringify(currentGatewayVersion)}, pid: process.pid, port: server.address().port };
    if (ch) body.proof = createHmac('sha256', 'stale-proxy-key').update(ch).digest('hex');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
  if (u.pathname === '/admin/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      login: { status: loginStatus },
      gateway: { pid: process.pid, port: server.address().port, version: ${JSON.stringify(currentGatewayVersion)}, proxy: { active: false, url: '', dynamic: false } },
    }));
    return;
  }
  if (u.pathname === '/admin/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, models: [{ id: 'gemini-helium', enabled: true, available: true }], enabledModels: ['gemini-helium'] }));
    return;
  }
  if (u.pathname === '/__set_idle') {
    loginStatus = 'idle';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (u.pathname.includes(':generateContent')) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 400, message: 'User location is not supported for the API use.', status: 'INVALID_ARGUMENT' } }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(0, '127.0.0.1', () => console.log('READY:' + server.address().port));
\`;
const mockChild = spawn(process.execPath, ['--input-type=module', '-e', mockCode], { stdio: ['ignore', 'pipe', 'pipe'] });
const mockPort = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('mock timeout')), 5000);
  mockChild.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const m = buf.match(/READY:(\\d+)/);
    if (m) { clearTimeout(timer); resolve(Number(m[1])); }
  });
  mockChild.once('exit', (code) => { clearTimeout(timer); reject(new Error('mock exited ' + code)); });
});
try {
  configMod.updatePluginConfig({ port: mockPort });
  paths.writeJsonAtomic(paths.statePath(), { pid: mockChild.pid, port: mockPort, startedAt: new Date().toISOString(), version: ${JSON.stringify(currentGatewayVersion)} }, 0o600);

  // status 文本与 json 都能准确报告网关代理不一致
  const statusText = execFileSync(process.execPath, [cliPath, 'status', '--no-quota'], { env: process.env, encoding: 'utf8', timeout: 15000 });
  const statusJson = JSON.parse(execFileSync(process.execPath, [cliPath, 'status', '--no-quota', '--json'], { env: process.env, encoding: 'utf8', timeout: 15000 }));

  // test 失败时必须标明测试的模型 id（此处 login.status=pending，mock 不会被重启）
  let testErr = '';
  try {
    execFileSync(process.execPath, [cliPath, 'test'], { env: process.env, encoding: 'utf8', timeout: 15000 });
  } catch (e) {
    testErr = String(e.stderr || e.message);
  }

  // 登录进行中时 ensureGateway 不得杀掉正在等回调的网关
  const duringLogin = await daemon.ensureGateway({ createConfig: true });

  // 登录结束后 ensureGateway 检测到老网关（dynamic=false）代理不一致，自动原地重启并生效配置里的代理
  await daemon.localRequest(mockPort, '/__set_idle', { apiKey: 'stale-proxy-key' });
  const afterIdle = await daemon.ensureGateway({ createConfig: true });
  const afterStatus = await daemon.localRequest(afterIdle.port, '/admin/status', { apiKey: 'stale-proxy-key', timeoutMs: 4000 });

  // 对已支持动态代理的新版网关修改磁盘代理配置，ensureGateway 应通过 /admin/proxy/refresh 原地刷新而不重启进程
  configMod.updatePluginConfig({ proxy: 'http://127.0.0.1:7890', proxyMode: 'auto' });
  const afterInPlace = await daemon.ensureGateway({ createConfig: true });
  const inPlaceStatus = await daemon.localRequest(afterInPlace.port, '/admin/status', { apiKey: 'stale-proxy-key', timeoutMs: 4000 });

  let mockStillAlive = true;
  try { process.kill(mockChild.pid, 0); } catch { mockStillAlive = false; }
  return {
    mockPid: mockChild.pid,
    mockPort,
    statusText,
    statusJson,
    testErr,
    duringLoginPid: duringLogin.pid,
    duringLoginReused: duringLogin.reused,
    afterIdlePid: afterIdle.pid,
    afterIdlePort: afterIdle.port,
    afterIdleReused: afterIdle.reused,
    afterProxy: afterStatus.body?.gateway?.proxy,
    afterInPlacePid: afterInPlace.pid,
    afterInPlaceReused: afterInPlace.reused,
    inPlaceProxy: inPlaceStatus.body?.gateway?.proxy,
    mockStillAlive,
  };
} finally {
  try { await daemon.stopGateway(); } catch {}
  try { process.kill(mockChild.pid, 'SIGKILL'); } catch {}
}
`);
  try {
    assert.match(staleProxyCheck.result.statusText, /运行中网关生效代理（直连）与当前配置\/探测（http:\/\/127\.0\.0\.1:7897）不一致/);
    assert.equal(staleProxyCheck.result.statusJson.proxy.mismatch, true);
    assert.equal(staleProxyCheck.result.statusJson.proxy.gatewayUrl, '');
    assert.match(staleProxyCheck.result.testErr, /测试模型 gemini-helium 失败：/);
    assert.equal(staleProxyCheck.result.duringLoginReused, true, '登录回调进行中不得重启网关');
    assert.equal(staleProxyCheck.result.duringLoginPid, staleProxyCheck.result.mockPid);
    assert.equal(staleProxyCheck.result.afterIdleReused, false, '非动态老网关代理不一致时应自动重启');
    assert.equal(staleProxyCheck.result.afterIdlePort, staleProxyCheck.result.mockPort, '新网关原地接管同端口');
    assert.notEqual(staleProxyCheck.result.afterIdlePid, staleProxyCheck.result.mockPid);
    assert.equal(staleProxyCheck.result.mockStillAlive, false, '旧直连守护进程已被终止');
    assert.equal(staleProxyCheck.result.afterProxy?.url, 'http://127.0.0.1:7897');
    assert.equal(staleProxyCheck.result.afterProxy?.dynamic, true);
    assert.equal(staleProxyCheck.result.afterInPlaceReused, true, '新版动态代理网关应原地刷新而非重启进程');
    assert.equal(staleProxyCheck.result.afterInPlacePid, staleProxyCheck.result.afterIdlePid);
    assert.equal(staleProxyCheck.result.inPlaceProxy?.url, 'http://127.0.0.1:7890');
  } finally { cleanupDir(staleProxyCheck.dir); }
});

for (const pending of extraTests) await pending;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
