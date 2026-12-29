// Anthropic Messages ↔ Google Antigravity（Cloud Code Assist）协议转换：
// 请求转成 v1internal:streamGenerateContent 的包装体，响应流转成 Anthropic SSE 事件。

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isRecord, asString, safeJsonParse } from './paths.mjs';
import {
  getModel,
  isClaudeModel,
  needsToolIds,
  normalizeEffort,
  resolveReasoningEffort,
  resolveStaticRuntimeModel,
} from './catalog.mjs';

export const ANTIGRAVITY_SYSTEM_INSTRUCTION =
  'You are Antigravity, a powerful agentic AI coding assistant designed by Google DeepMind. ' +
  'You are pair programming with a user to solve coding tasks. Be concise, practical, and tool-aware.';
export const ANTIGRAVITY_NO_PREAMBLE_INSTRUCTION =
  'CRITICAL: NEVER output rule checks, formatting guidelines, constraint checklists, or thinking/personality preambles in the final response. Output only the final response.';
export const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

const GEMINI_ROLE = { user: 'user', model: 'model' };
const TOOL_CALLING_MODE = { none: 'NONE', any: 'ANY', auto: 'AUTO', validated: 'VALIDATED' };

export function sanitizeText(text) {
  const s = String(text ?? '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      } else {
        out += '\uFFFD';
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += s[i];
    }
  }
  return out;
}

export function parseEffortFromBody(body, model) {
  const outEffort = body?.output_config?.effort || body?.reasoning_effort;
  const th = body?.thinking;
  if (isRecord(th) && th.type === 'disabled') return 'off';
  if (outEffort) return normalizeEffort(outEffort);
  if (isRecord(th) && (th.type === 'enabled' || th.type === 'adaptive')) {
    if (typeof th.budget_tokens === 'number' && th.budget_tokens > 0) {
      return th.budget_tokens <= 2048 ? 'low' : th.budget_tokens <= 8192 ? 'medium' : 'high';
    }
    return 'high';
  }
  return model?.defaultEffort || 'high';
}

export function parseToolUseId(rawId, fallbackName = 'tool') {
  const cleaned = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  if (cleaned) return cleaned;
  const safeFallback = sanitizeFunctionName(fallbackName || 'tool').slice(0, 24);
  return `toolu_${safeFallback}_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
}

function likelyGeminiSignature(signature) {
  if (typeof signature !== 'string') return false;
  const s = signature.trim();
  if (!s || s === SKIP_THOUGHT_SIGNATURE) return false;
  return /^[A-Za-z0-9+/_=-]+$/.test(s) && s.length >= 24;
}

function parseArguments(raw) {
  if (isRecord(raw)) return raw;
  if (raw === undefined || raw === null || raw === '') return {};
  const parsed = typeof raw === 'string' ? safeJsonParse(raw) : raw;
  return isRecord(parsed) ? parsed : {};
}

function imageBlockToPart(block) {
  if (!isRecord(block)) return undefined;
  const source = isRecord(block.source) ? block.source : undefined;
  let mimeType = asString(block.mimeType) || asString(block.mediaType)
    || (source ? asString(source.media_type) || asString(source.mimeType) || asString(source.mediaType) : undefined);
  if (block.type === 'image') mimeType = mimeType || 'image/png';
  else if (block.type === 'document') mimeType = mimeType || 'application/pdf';
  else if (block.type === 'audio') mimeType = mimeType || 'audio/wav';
  else if (block.type === 'video') mimeType = mimeType || 'video/mp4';
  if (block.type === 'document' && source?.type === 'text') {
    const text = asString(source.data);
    if (text !== undefined) return { text: sanitizeText(text) };
  }
  const url = asString(block.url) || (source?.type === 'url' ? asString(source.url) : undefined);
  if (url) {
    return { fileData: { fileUri: url, ...(mimeType ? { mimeType } : {}) } };
  }
  let data = asString(block.data) || asString(block.base64);
  if (!data && source) data = asString(source.data) || asString(source.base64);
  if (data?.startsWith('data:')) {
    const match = data.match(/^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s);
    if (!match) return undefined;
    mimeType = mimeType || match[1];
    data = match[2] || '';
  }
  if (!data) return undefined;
  return { inlineData: { mimeType: mimeType || 'application/octet-stream', data } };
}

function contentToUserParts(content, { trimEmpty = false } = {}) {
  if (typeof content === 'string') {
    const cleaned = sanitizeText(content);
    if (trimEmpty ? !cleaned.trim() : cleaned === '') return [];
    return [{ text: cleaned }];
  }
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text') {
      const cleaned = sanitizeText(block.text || '');
      if (trimEmpty ? cleaned.trim() !== '' : cleaned !== '') parts.push({ text: cleaned });
    } else if (block.type === 'image' || block.type === 'document' || block.type === 'audio' || block.type === 'video') {
      const media = imageBlockToPart(block);
      if (media) parts.push(media);
    }
  }
  return parts;
}

function toolResultTextAndParts(content) {
  if (typeof content === 'string') return { text: sanitizeText(content), parts: [] };
  if (!Array.isArray(content)) return { text: '', parts: [] };
  const texts = [];
  const parts = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text') texts.push(sanitizeText(block.text));
    else if (block.type === 'image' || block.type === 'document' || block.type === 'audio' || block.type === 'video') {
      const media = imageBlockToPart(block);
      if (media) parts.push(media);
    }
  }
  return { text: texts.join('\n'), parts };
}

export function sanitizeFunctionName(name) {
  let s = String(name || '').trim();
  if (!s) s = 'tool';
  const original = s;
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(s) || s.length > 64) {
    let cleaned = s.replace(/[^A-Za-z0-9_.-]/g, '_');
    if (!/^[A-Za-z_]/.test(cleaned)) cleaned = `_${cleaned}`;
    if (cleaned.length > 56) {
      const hash = createHash('sha1').update(original).digest('hex').slice(0, 6);
      cleaned = `${cleaned.slice(0, 48)}_${hash}`;
    }
    s = cleaned;
  }
  return s;
}

function buildToolNameMap(body) {
  const originalToSanitized = new Map();
  const sanitizedToOriginal = new Map();
  const register = (name) => {
    const original = String(name || '').trim();
    if (!original) return '';
    let sanitized = originalToSanitized.get(original);
    if (!sanitized) {
      sanitized = sanitizeFunctionName(original);
      let collision = 0;
      while ([...sanitizedToOriginal.entries()].some(([k, v]) => k === sanitized && v !== original)) {
        collision += 1;
        sanitized = sanitizeFunctionName(original).slice(0, 50) + `_${collision}`;
      }
      originalToSanitized.set(original, sanitized);
      sanitizedToOriginal.set(sanitized, original);
    }
    return sanitized;
  };
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) if (isRecord(tool)) register(tool.name);
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isRecord(message) || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (isRecord(block) && block.type === 'tool_use') register(block.name);
      }
    }
  }
  return { originalToSanitized, sanitizedToOriginal, register };
}

export function stripMetaSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const omit = new Set(['$schema', '$id', '$anchor', '$dynamicAnchor', '$vocabulary', '$comment']);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!omit.has(key)) out[key] = stripMetaSchema(value);
  }
  return out;
}

const CUSTOM_TOOL_SCHEMA_ALLOW = new Set([
  'type', 'description', 'properties', 'required', 'items', 'enum',
  'anyOf', 'oneOf', 'allOf', '$ref', '$defs', 'definitions',
  'additionalProperties', 'format', 'minimum', 'maximum', 'minItems',
  'maxItems', 'minLength', 'maxLength', 'pattern', 'nullable', 'default', 'const', 'title',
]);

function normalizeCustomToolType(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  return value.find((entry) => typeof entry === 'string' && entry !== 'null');
}

export function normalizeCustomToolSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(normalizeCustomToolSchema);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!CUSTOM_TOOL_SCHEMA_ALLOW.has(key)) continue;
    if (key === 'type') {
      const normalizedType = normalizeCustomToolType(value);
      if (normalizedType !== undefined) out.type = normalizedType;
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props = {};
      for (const [propName, propSchema] of Object.entries(value)) props[propName] = normalizeCustomToolSchema(propSchema);
      out.properties = props;
      continue;
    }
    if ((key === '$defs' || key === 'definitions') && value && typeof value === 'object' && !Array.isArray(value)) {
      const defs = {};
      for (const [defName, defSchema] of Object.entries(value)) defs[defName] = normalizeCustomToolSchema(defSchema);
      out[key] = defs;
      continue;
    }
    if (key === 'enum' && Array.isArray(value) && !value.every((entry) => typeof entry === 'string')) continue;
    out[key] = normalizeCustomToolSchema(value);
  }
  return out;
}

function convertTools(body, model, toolNames) {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return undefined;
  const claude = isClaudeModel(model.id);
  const useLegacyParameters = claude || String(model.id || '').toLowerCase().startsWith('gpt-oss-');
  let rawTools = body.tools.filter(isRecord);
  // Antigravity 上的 Claude 思考模型不支持 tool_choice="tool"，收窄函数声明代替 allowedFunctionNames
  const tc = body.tool_choice;
  if (claude && isRecord(tc) && tc.type === 'tool' && tc.name) {
    const narrowed = rawTools.filter((t) => String(t.name || '') === String(tc.name));
    if (narrowed.length) rawTools = narrowed;
  }
  return [{
    functionDeclarations: rawTools.map((tool) => {
      const originalName = String(tool.name || '');
      const name = toolNames.register(originalName) || originalName;
      const rawSchema = tool.input_schema || tool.parameters || { type: 'object', properties: {} };
      const schema = stripMetaSchema(rawSchema);
      return {
        name,
        description: sanitizeText(tool.description || ''),
        ...(useLegacyParameters
          ? { parameters: normalizeCustomToolSchema(schema) }
          : { parametersJsonSchema: schema }),
      };
    }),
  }];
}

function mapToolChoiceMode(toolChoice) {
  if (toolChoice === 'none') return TOOL_CALLING_MODE.none;
  if (toolChoice === 'any' || toolChoice === 'required') return TOOL_CALLING_MODE.any;
  return TOOL_CALLING_MODE.auto;
}

function buildToolConfig(body, model, toolNames) {
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  if (!hasTools) return undefined;
  const claude = isClaudeModel(model.id);
  const tc = body.tool_choice;
  if (!tc && claude) {
    return { functionCallingConfig: { mode: TOOL_CALLING_MODE.validated } };
  }
  if (!tc) return undefined;
  const type = typeof tc === 'string' ? tc : tc.type;
  if (type === 'none') return { functionCallingConfig: { mode: TOOL_CALLING_MODE.none } };
  if (type === 'any' || type === 'required') {
    return { functionCallingConfig: { mode: claude ? TOOL_CALLING_MODE.validated : TOOL_CALLING_MODE.any } };
  }
  if (type === 'tool' && isRecord(tc) && tc.name) {
    if (claude) return { functionCallingConfig: { mode: TOOL_CALLING_MODE.validated } };
    const name = toolNames.originalToSanitized.get(String(tc.name)) || toolNames.register(tc.name);
    return { functionCallingConfig: { mode: TOOL_CALLING_MODE.any, allowedFunctionNames: [name] } };
  }
  return { functionCallingConfig: { mode: claude ? TOOL_CALLING_MODE.validated : TOOL_CALLING_MODE.auto } };
}

function buildContents(body, model, toolNames) {
  const contents = [];
  const toolNameByOriginalId = new Map();
  const claude = isClaudeModel(model.id);
  const includeToolIds = needsToolIds(model.id);
  const pushTurn = (role, parts) => {
    if (!parts.length) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
      return prev;
    }
    const item = { role, parts };
    contents.push(item);
    return item;
  };

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isRecord(message)) continue;
    const role = message.role;
    if (role === 'assistant') {
      const parts = [];
      let pendingSignature = '';
      const flushPendingAsCarrier = () => {
        if (!pendingSignature) return;
        parts.push({ text: '', thoughtSignature: pendingSignature });
        pendingSignature = '';
      };
      const blocks = typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === 'thinking') {
          const text = sanitizeText(block.thinking ?? block.text ?? '');
          const rawSig = (asString(block.signature) || asString(block.thought_signature) || '').trim();
          const sig = claude
            ? (rawSig && rawSig !== SKIP_THOUGHT_SIGNATURE ? rawSig : '')
            : (likelyGeminiSignature(rawSig) ? rawSig : '');
          if (claude) {
            // Claude 严禁未签名或空白 thinking 块，也不能把 thinking 签名挂到非 thinking part 上
            if (text.trim() && sig) {
              parts.push({ thought: true, text, thoughtSignature: sig });
            }
          } else {
            if (text) {
              parts.push({ thought: true, text, ...(sig ? { thoughtSignature: sig } : {}) });
            } else if (sig) {
              // 空思考块是我方在 Anthropic 流里承载独立 functionCall 签名的载体，转回时仍需挂到下一个 part。
              if (pendingSignature && pendingSignature !== sig) flushPendingAsCarrier();
              pendingSignature = sig;
            }
          }
          continue;
        }
        if (block.type === 'text') {
          const text = sanitizeText(block.text || '');
          if (claude ? !text.trim() : !text) continue;
          const part = { text };
          if (!claude && pendingSignature) {
            part.thoughtSignature = pendingSignature;
            pendingSignature = '';
          }
          parts.push(part);
          continue;
        }
        if (block.type === 'tool_use') {
          const originalName = String(block.name || '');
          const sanitizedName = toolNames.register(originalName) || originalName;
          const toolId = String(block.id || '');
          if (toolId && originalName) toolNameByOriginalId.set(toolId, originalName);
          const fc = {
            name: sanitizedName,
            args: parseArguments(block.input ?? block.arguments),
          };
          if (includeToolIds && toolId) fc.id = parseToolUseId(toolId, originalName);
          const part = { functionCall: fc };
          if (!claude) {
            let sig = asString(block.signature) || asString(block.thought_signature) || '';
            if (pendingSignature) {
              if (!sig) sig = pendingSignature;
              else if (pendingSignature !== sig) flushPendingAsCarrier();
              pendingSignature = '';
            }
            part.thoughtSignature = likelyGeminiSignature(sig) ? sig : SKIP_THOUGHT_SIGNATURE;
          }
          parts.push(part);
          continue;
        }
        if (block.type === 'image' || block.type === 'document' || block.type === 'audio' || block.type === 'video') {
          const media = imageBlockToPart(block);
          if (media) parts.push(media);
        }
      }
      if (!claude && pendingSignature) parts.push({ text: '', thoughtSignature: pendingSignature });
      pushTurn(GEMINI_ROLE.model, parts);
      continue;
    }

    if (role === 'system') {
      const parts = contentToUserParts(message.content, { trimEmpty: claude });
      pushTurn(GEMINI_ROLE.user, parts);
      continue;
    }

    const blocks = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content) ? message.content : [];

    const turnParts = [];
    for (const block of blocks) {
      if (!isRecord(block) || block.type !== 'tool_result') continue;
      const toolCallId = String(block.tool_use_id || '');
      let originalName = toolNameByOriginalId.get(toolCallId);
      if (!originalName) {
        const parts = toolCallId.split('-');
        originalName = parts.length > 2 ? parts.slice(0, -2).join('-') : toolCallId;
      }
      if (!originalName) originalName = 'unknown';
      const sanitizedName = toolNames.originalToSanitized.get(originalName) || toolNames.register(originalName);
      const { text, parts: mediaParts } = toolResultTextAndParts(block.content);
      const responseText = text || (block.is_error ? 'Tool failed' : '');
      const functionResponse = {
        name: sanitizedName,
        response: block.is_error ? { error: responseText } : { result: responseText },
        ...(includeToolIds && toolCallId ? { id: parseToolUseId(toolCallId, originalName) } : {}),
        ...(mediaParts.length ? { parts: mediaParts } : {}),
      };
      turnParts.push({ functionResponse });
    }

    const userBlocks = blocks.filter((block) => !isRecord(block) || block.type !== 'tool_result');
    const userParts = contentToUserParts(userBlocks, { trimEmpty: claude });
    turnParts.push(...userParts);
    pushTurn(GEMINI_ROLE.user, turnParts);
  }
  return contents;
}

function sessionIdOf(body, contents) {
  const seed = body?.metadata?.session_id || body?.metadata?.user_id || (() => {
    for (const content of contents) {
      if (content.role === 'user') {
        const text = content.parts.find((p) => typeof p.text === 'string')?.text;
        if (text) return text.slice(0, 200);
      }
    }
    return randomUUID();
  })();
  const hash = createHash('sha256').update(String(seed)).digest();
  const value = hash.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return `-${value.toString()}`;
}

export function buildGenerationConfig(body, model, effort, maxTokens, { disableThinking = false } = {}) {
  const config = {};
  if (typeof body.temperature === 'number') config.temperature = body.temperature;
  if (typeof body.top_p === 'number') config.topP = body.top_p;
  if (typeof body.top_k === 'number') config.topK = body.top_k;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    config.stopSequences = body.stop_sequences.map((s) => String(s));
  }
  const maxOut = Math.max(1, Math.min(Math.floor(Number(maxTokens) || model.maxTokens), model.maxTokens));
  if (!disableThinking && model.thinkingStyle === 'budget' && effort !== 'off' && maxOut > 1024) {
    const requestedBudget = isRecord(body.thinking) && body.thinking.type === 'enabled'
      && Number(body.thinking.budget_tokens) > 0
      ? Math.floor(Number(body.thinking.budget_tokens))
      : ({ low: 2048, medium: 8192, high: 24576, xhigh: 32768 }[effort] || 16384);
    const budget = Math.max(1024, Math.min(requestedBudget, maxOut - 1));
    config.thinkingConfig = { thinkingBudget: budget, includeThoughts: true };
  } else if (!disableThinking && model.thinkingStyle === 'level' && effort !== 'off') {
    config.thinkingConfig = { thinkingLevel: effort, includeThoughts: true };
  }
  config.maxOutputTokens = maxOut;
  return config;
}

export function buildAntigravityRequest({ body, modelId, projectId, runtimeModel, effort, extraModels }) {
  const model = getModel(modelId, extraModels) || getModel(modelId || body?.model, extraModels) || { id: modelId || body?.model, maxTokens: 8192, thinkingStyle: 'none' };
  const resolvedEffort = effort ?? resolveReasoningEffort(model, parseEffortFromBody(body, model));
  const finalRuntimeModel = runtimeModel || resolveStaticRuntimeModel(model, resolvedEffort);
  const toolNames = buildToolNameMap(body);
  const contents = buildContents(body, model, toolNames);
  const systemTexts = [];
  if (typeof body.system === 'string' && body.system.trim()) systemTexts.push(body.system);
  else if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        systemTexts.push(block.text);
      }
    }
  }
  // 仅透传调用方自身的 systemInstruction，不再注入旧版 [ignore] 前缀（Google 后端已拦截该前缀并直接返 429）
  const request = {
    contents,
    ...(systemTexts.length
      ? {
        systemInstruction: {
          role: GEMINI_ROLE.user,
          parts: systemTexts.map((text) => ({ text: sanitizeText(text) })),
        },
      }
      : {}),
  };
  const tools = convertTools(body, model, toolNames);
  if (tools) request.tools = tools;
  const toolConfig = buildToolConfig(body, model, toolNames);
  if (toolConfig) request.toolConfig = toolConfig;
  const disableThinking = isClaudeModel(model.id) && toolConfig?.functionCallingConfig?.mode === TOOL_CALLING_MODE.any;
  const maxTokens = Number(body.max_tokens) > 0 ? Number(body.max_tokens) : model.maxTokens;
  request.generationConfig = buildGenerationConfig(body, model, resolvedEffort, maxTokens, { disableThinking });
  request.sessionId = sessionIdOf(body, contents);

  const payload = {
    project: projectId,
    model: finalRuntimeModel,
    request,
    requestType: 'agent',
    userAgent: 'antigravity',
    requestId: `agent-${randomUUID()}`,
  };
  return { payload, toolNameMap: toolNames.sanitizedToOriginal, model, effort: resolvedEffort, runtimeModel: finalRuntimeModel };
}

export function mapUsage(usage) {
  const raw = isRecord(usage) ? usage : {};
  const prompt = Number(raw.promptTokenCount || 0);
  const cached = Number(raw.cachedContentTokenCount || 0);
  let output = Number(raw.candidatesTokenCount || 0) + Number(raw.thoughtsTokenCount || 0);
  if (output === 0 && Number(raw.totalTokenCount || 0) > 0) {
    output = Math.max(0, Number(raw.totalTokenCount) - prompt);
  }
  return {
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: output,
    ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
  };
}

function safeSseJson(line) {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('data:')) {
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return payload === '[DONE]' ? { _done: true } : undefined;
    return safeJsonParse(payload);
  }
  if (trimmed.startsWith('{')) return safeJsonParse(trimmed);
  return undefined;
}

export function createAnthropicEmitter({ modelId, onEvent, toolNameMap }) {
  const messageId = `msg_${randomBytes(12).toString('hex')}`;
  let started = false;
  let current = null;
  let nextIndex = 0;
  let hasContent = false;
  let hasToolUse = false;
  let finishReason = null;
  let usageMeta = undefined;
  let finished = false;

  const emit = (event, data) => onEvent(event, data);

  function ensureStarted(meta = {}) {
    if (started) return;
    started = true;
    emit('message_start', {
      type: 'message_start',
      message: {
        id: meta.id || messageId,
        type: 'message',
        role: 'assistant',
        content: [],
        model: modelId,
        stop_reason: null,
        stop_sequence: null,
        usage: meta.usage || { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  function closeCurrent() {
    if (!current) return;
    emit('content_block_stop', { type: 'content_block_stop', index: current.index });
    current = null;
  }

  function openBlock(type, contentBlock) {
    ensureStarted();
    if (current) closeCurrent();
    const index = nextIndex++;
    current = { type, index, signed: false };
    emit('content_block_start', { type: 'content_block_start', index, content_block: contentBlock });
    hasContent = true;
    return current;
  }

  function emitDelta(delta) {
    if (!current) return;
    emit('content_block_delta', { type: 'content_block_delta', index: current.index, delta });
  }

  function emitDetachedSignature(signature) {
    if (!signature) return;
    ensureStarted();
    if (current) closeCurrent();
    const index = nextIndex++;
    emit('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } });
    emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature } });
    emit('content_block_stop', { type: 'content_block_stop', index });
    hasContent = true;
  }

  function appendThought(text, signature) {
    if (text) {
      if (!current || current.type !== 'thinking' || current.signed) {
        openBlock('thinking', { type: 'thinking', thinking: '' });
      }
      emitDelta({ type: 'thinking_delta', thinking: text });
    }
    if (signature) {
      if (current && current.type === 'thinking' && !current.signed) {
        emitDelta({ type: 'signature_delta', signature });
        current.signed = true;
      } else {
        emitDetachedSignature(signature);
      }
    }
  }

  function appendText(text, signature) {
    if (signature && !isClaudeModel(modelId)) emitDetachedSignature(signature);
    else if (signature) emitDetachedSignature(signature);
    if (!text) return;
    if (!current || current.type !== 'text') openBlock('text', { type: 'text', text: '' });
    emitDelta({ type: 'text_delta', text });
  }

  function appendToolCall(functionCall, signature) {
    if (signature && !isClaudeModel(modelId)) emitDetachedSignature(signature);
    if (current) closeCurrent();
    const sanitized = asString(functionCall.name) || '';
    const originalName = (toolNameMap && toolNameMap.get(sanitized)) || sanitized;
    const id = parseToolUseId(functionCall.id, originalName);
    openBlock('tool_use', { type: 'tool_use', id, name: originalName, input: {} });
    const args = parseArguments(functionCall.args ?? functionCall.input ?? functionCall.arguments);
    emitDelta({ type: 'input_json_delta', partial_json: JSON.stringify(args) });
    hasToolUse = true;
  }

  function processChunk(chunk) {
    if (!isRecord(chunk)) return;
    if (isRecord(chunk.error)) {
      const message = String(chunk.error.message || JSON.stringify(chunk.error));
      const err = new Error(message);
      err.upstream = true;
      const status = Number(chunk.error.code);
      if (Number.isInteger(status) && status >= 400 && status <= 599) err.status = status;
      const googleStatus = asString(chunk.error.status);
      if (googleStatus) err.googleStatus = googleStatus;
      throw err;
    }
    const responseData = isRecord(chunk.response) ? chunk.response : chunk;
    if (isRecord(responseData.usageMetadata)) usageMeta = responseData.usageMetadata;
    else if (isRecord(responseData.usage_metadata)) usageMeta = responseData.usage_metadata;
    else if (isRecord(responseData.cpaUsageMetadata) && !usageMeta) usageMeta = responseData.cpaUsageMetadata;
    else if (isRecord(responseData.cpa_usage_metadata) && !usageMeta) usageMeta = responseData.cpa_usage_metadata;
    ensureStarted({
      id: asString(responseData.responseId) || asString(responseData.response_id),
      usage: usageMeta ? mapUsage(usageMeta) : undefined,
    });
    const candidate = Array.isArray(responseData.candidates) ? responseData.candidates[0] : undefined;
    if (isRecord(responseData.promptFeedback)) {
      const blockReason = asString(responseData.promptFeedback.blockReason) || asString(responseData.promptFeedback.block_reason);
      if (blockReason) finishReason = blockReason;
    }
    const parts = isRecord(candidate?.content) && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const functionCall = isRecord(part.functionCall) ? part.functionCall : (isRecord(part.function_call) ? part.function_call : undefined);
      const signature = asString(part.thoughtSignature) || asString(part.thought_signature)
        || asString(functionCall?.thoughtSignature) || asString(functionCall?.thought_signature) || '';
      if (functionCall) {
        appendToolCall(functionCall, signature);
        continue;
      }
      if (part.thought === true) {
        const text = part.text !== undefined ? sanitizeText(part.text) : '';
        appendThought(text, signature);
        continue;
      }
      if (part.text !== undefined) {
        const text = sanitizeText(part.text);
        if (signature) emitDetachedSignature(signature);
        if (text) {
          if (!current || current.type !== 'text') openBlock('text', { type: 'text', text: '' });
          emitDelta({ type: 'text_delta', text });
        }
        continue;
      }
      if (signature) emitDetachedSignature(signature);
    }
    const reason = asString(candidate?.finishReason) || asString(candidate?.finish_reason);
    if (reason) finishReason = reason;
  }

  function feedLine(line) {
    const parsed = safeSseJson(line);
    if (!parsed || parsed._done) return;
    processChunk(parsed);
  }

  function finish() {
    if (finished) return;
    finished = true;
    ensureStarted();
    if (!hasContent) {
      openBlock('text', { type: 'text', text: '' });
    }
    if (current) closeCurrent();
    const usage = mapUsage(usageMeta);
    const reason = String(finishReason || '').toUpperCase();
    let stopReason = 'end_turn';
    if (hasToolUse) stopReason = 'tool_use';
    else if (reason === 'MAX_TOKENS') stopReason = 'max_tokens';
    else if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(reason)) stopReason = 'refusal';
    emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage,
    });
    emit('message_stop', { type: 'message_stop' });
  }

  return {
    feedLine,
    processChunk,
    finish,
    get started() { return started; },
    get finished() { return finished; },
  };
}

export function antigravityTextToEvents(text, { modelId, toolNameMap } = {}) {
  const events = [];
  const emitter = createAnthropicEmitter({ modelId, toolNameMap, onEvent: (event, data) => events.push({ event, data }) });
  for (const line of String(text || '').split(/\r?\n/)) {
    emitter.feedLine(line);
  }
  emitter.finish();
  return events;
}

export function eventsToAnthropicMessage(events, { fallbackModel } = {}) {
  let id = `msg_${randomBytes(12).toString('hex')}`;
  let model = fallbackModel || '';
  let stopReason = null;
  let usage = { input_tokens: 0, output_tokens: 0 };
  const blocks = new Map();
  const toolBuffers = new Map();
  for (const { event, data } of events) {
    if (!isRecord(data)) continue;
    if (event === 'message_start' && isRecord(data.message)) {
      id = data.message.id || id;
      model = data.message.model || model;
      if (isRecord(data.message.usage)) usage = { ...usage, ...data.message.usage };
    } else if (event === 'content_block_start') {
      const index = data.index ?? blocks.size;
      const cb = isRecord(data.content_block) ? { ...data.content_block } : { type: 'text', text: '' };
      if (cb.type === 'thinking' && typeof cb.thinking !== 'string') cb.thinking = '';
      if (cb.type === 'text' && typeof cb.text !== 'string') cb.text = '';
      if (cb.type === 'tool_use') {
        cb.input = isRecord(cb.input) ? cb.input : {};
        toolBuffers.set(index, '');
      }
      blocks.set(index, cb);
    } else if (event === 'content_block_delta') {
      const index = data.index ?? 0;
      const block = blocks.get(index);
      const delta = isRecord(data.delta) ? data.delta : {};
      if (!block) continue;
      if (delta.type === 'thinking_delta') block.thinking = (block.thinking || '') + String(delta.thinking || '');
      else if (delta.type === 'signature_delta') block.signature = (block.signature || '') + String(delta.signature || '');
      else if (delta.type === 'text_delta') block.text = (block.text || '') + String(delta.text || '');
      else if (delta.type === 'input_json_delta') toolBuffers.set(index, (toolBuffers.get(index) || '') + String(delta.partial_json || ''));
    } else if (event === 'content_block_stop') {
      const index = data.index ?? 0;
      const block = blocks.get(index);
      if (block && block.type === 'tool_use') {
        const raw = toolBuffers.get(index) || '';
        block.input = parseArguments(raw);
      }
    } else if (event === 'message_delta') {
      if (isRecord(data.delta) && data.delta.stop_reason) stopReason = data.delta.stop_reason;
      if (isRecord(data.usage)) usage = { ...usage, ...data.usage };
    }
  }
  const content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason || 'end_turn',
    stop_sequence: null,
    usage,
  };
}

export function estimateInputTokens(body) {
  let chars = 0;
  const add = (value) => { if (typeof value === 'string') chars += value.length; };
  add(body?.system);
  if (Array.isArray(body?.system)) for (const b of body.system) add(b?.text);
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (typeof m?.content === 'string') add(m.content);
    else if (Array.isArray(m?.content)) {
      for (const b of m.content) {
        add(b?.text);
        if (b?.type === 'tool_result') {
          if (typeof b.content === 'string') add(b.content);
          else if (Array.isArray(b.content)) for (const c of b.content) add(c?.text);
        }
      }
    }
  }
  for (const t of Array.isArray(body?.tools) ? body.tools : []) {
    add(t?.name); add(t?.description); add(t?.input_schema ? JSON.stringify(t.input_schema) : '');
  }
  return Math.max(1, Math.ceil(chars / 4));
}
