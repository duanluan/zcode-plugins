// ZCode google-generative-ai 协议（Gemini generateContent）与 Antigravity 内部请求的互转。

import { createHash, randomUUID } from 'node:crypto';
import { isRecord, asString, safeJsonParse } from './paths.mjs';
import { sanitizeFunctionName, SKIP_THOUGHT_SIGNATURE, normalizeCustomToolSchema, stripMetaSchema } from './anthropic.mjs';
import { getModel, isClaudeModel, resolveReasoningEffort } from './catalog.mjs';

const SIGNATURE_FIELDS = [
  'thoughtSignature',
  'thought_signature',
  'functionCall.thoughtSignature',
  'functionCall.thought_signature',
  'functionResponse.thoughtSignature',
  'functionResponse.thought_signature',
  'extra_content.google.thought_signature',
];

function camelizeKey(key) {
  return String(key).replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function camelizeObjectKeys(value) {
  if (Array.isArray(value)) return value.map(camelizeObjectKeys);
  if (!isRecord(value)) return value;
  const out = {};
  for (const [key, raw] of Object.entries(value)) out[camelizeKey(key)] = camelizeObjectKeys(raw);
  return out;
}

const SCHEMA_DATA_KEYS = new Set(['enum', 'const', 'default', 'examples', 'example']);

function camelizeSchemaKeys(value) {
  if (Array.isArray(value)) return value.map(camelizeSchemaKeys);
  if (!isRecord(value)) return value;
  const out = {};
  for (const [rawKey, raw] of Object.entries(value)) {
    const key = camelizeKey(rawKey);
    if (SCHEMA_DATA_KEYS.has(key)) {
      out[key] = structuredClone(raw);
      continue;
    }
    if (key === 'properties' && isRecord(raw)) {
      const props = {};
      for (const [propName, propSchema] of Object.entries(raw)) props[propName] = camelizeSchemaKeys(propSchema);
      out.properties = props;
    } else if ((key === '$defs' || key === 'definitions' || key === 'patternProperties' || key === 'dependentSchemas') && isRecord(raw)) {
      const map = {};
      for (const [name, sub] of Object.entries(raw)) map[name] = camelizeSchemaKeys(sub);
      out[key] = map;
    } else {
      out[key] = camelizeSchemaKeys(raw);
    }
  }
  return out;
}

function getAtPath(obj, path) {
  let cur = obj;
  for (const key of path.split('.')) {
    if (!isRecord(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

function deleteAtPath(obj, path) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!isRecord(cur)) return;
    cur = cur[keys[i]];
  }
  if (isRecord(cur)) delete cur[keys[keys.length - 1]];
}

function hasFunctionResponse(part) {
  return isRecord(part) && (isRecord(part.functionResponse) || isRecord(part.function_response));
}

function hasFunctionCall(part) {
  return isRecord(part) && (isRecord(part.functionCall) || isRecord(part.function_call));
}

function getFunctionResponse(part) {
  return part.functionResponse || part.function_response;
}

function getFunctionCall(part) {
  return part.functionCall || part.function_call;
}

function getPartSignature(part) {
  for (const path of SIGNATURE_FIELDS) {
    const value = getAtPath(part, path);
    if (value !== undefined) return { value: typeof value === 'string' ? value : String(value), found: true };
  }
  return { value: '', found: false };
}

function deleteAllPartSignatures(part) {
  for (const path of SIGNATURE_FIELDS) deleteAtPath(part, path);
}

function likelyGeminiSignature(signature) {
  if (typeof signature !== 'string') return false;
  const s = signature.trim();
  if (!s || s === SKIP_THOUGHT_SIGNATURE) return false;
  // Gemini 原生 thoughtSignature 是较长的 base64 串；明显过短或带空白的视为不可回放
  return /^[A-Za-z0-9+/_=-]+$/.test(s) && s.length >= 24;
}

function resolveLocalSchemaRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  const parts = ref.slice(2).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const part of parts) {
    if (!isRecord(cur) && !Array.isArray(cur)) return undefined;
    cur = cur[part];
    if (cur === undefined) return undefined;
  }
  return cur;
}

function schemaTypeOf(value) {
  if (Array.isArray(value)) return value.find((t) => typeof t === 'string' && t !== 'null') || 'string';
  return typeof value === 'string' ? value : undefined;
}

function sanitizeJsonSchema(schema, root = schema, seenRefs = new Set()) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map((item) => sanitizeJsonSchema(item, root, seenRefs));
  const allowed = new Set([
    'type', 'description', 'properties', 'required', 'items', 'enum',
    'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength',
    'pattern', 'propertyOrdering',
  ]);
  const out = {};
  let source = schema;
  // anyOf/oneOf：优先取非 null 分支并合并描述
  if (Array.isArray(source.anyOf) || Array.isArray(source.oneOf)) {
    const branches = source.anyOf || source.oneOf;
    const picked = branches.find((b) => isRecord(b) && String(b.type || '').toLowerCase() !== 'null') || branches[0];
    if (isRecord(picked)) {
      const merged = { ...picked };
      if (source.description && !merged.description) merged.description = source.description;
      source = merged;
    }
  }
  if (source.$ref) {
    const ref = String(source.$ref);
    const target = resolveLocalSchemaRef(ref, root);
    if (target !== undefined && !seenRefs.has(ref) && seenRefs.size < 32) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(ref);
      const merged = isRecord(target)
        ? { ...target, ...(source.description && !target.description ? { description: source.description } : {}) }
        : target;
      return sanitizeJsonSchema(merged, root, nextSeen);
    }
    const name = ref.split('/').pop() || ref;
    out.type = 'object';
    out.description = `${source.description ? `${source.description} ` : ''}See: ${name}`;
    return out;
  }
  if (source.const !== undefined && source.enum === undefined) source = { ...source, enum: [source.const] };
  const explicitType = schemaTypeOf(source.type)?.toLowerCase();
  for (const [key, value] of Object.entries(source)) {
    if (!allowed.has(key)) continue;
    if (key === 'type') continue;
    if (key === 'properties' && isRecord(value)) {
      const props = {};
      for (const [propName, propSchema] of Object.entries(value)) props[propName] = sanitizeJsonSchema(propSchema, root, seenRefs);
      out.properties = props;
      continue;
    }
    if (key === 'items') {
      out.items = sanitizeJsonSchema(value, root, seenRefs);
      continue;
    }
    if (key === 'enum' && Array.isArray(value)) {
      if (explicitType === 'integer' || explicitType === 'number') {
        out.enum = value.map((v) => {
          if (typeof v === 'number') return v;
          const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
          return Number.isFinite(n) ? n : v;
        });
        out.type = explicitType;
      } else if (explicitType === 'boolean') {
        out.enum = value.map((v) => {
          if (typeof v === 'boolean') return v;
          const s = String(v).trim().toLowerCase();
          if (s === 'true') return true;
          if (s === 'false') return false;
          return v;
        });
        out.type = 'boolean';
      } else if (explicitType && explicitType !== 'string') {
        out.enum = structuredClone(value);
        out.type = explicitType;
      } else if (!explicitType && value.length && value.every((v) => typeof v === 'boolean')) {
        out.enum = value.slice();
        out.type = 'boolean';
      } else if (!explicitType && value.length && value.every((v) => typeof v === 'number')) {
        out.enum = value.slice();
        out.type = 'number';
      } else {
        out.enum = value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
        out.type = explicitType || 'string';
      }
      continue;
    }
    if (key === 'required' && Array.isArray(value)) {
      out.required = value.map(String);
      continue;
    }
    out[key] = value;
  }
  if (explicitType) out.type = explicitType;
  if (!out.type) {
    if (out.properties) out.type = 'object';
    else if (out.items) out.type = 'array';
  }
  if (out.required && out.properties) {
    const keys = new Set(Object.keys(out.properties));
    out.required = out.required.filter((name) => keys.has(name));
    if (!out.required.length) delete out.required;
  }
  return out;
}

function createToolNameMap(body) {
  const originalToSanitized = new Map();
  const sanitizedToOriginal = new Map();
  const used = new Map();
  const register = (name) => {
    const original = String(name || '').trim();
    if (!original) return '';
    if (originalToSanitized.has(original)) return originalToSanitized.get(original);
    let base = sanitizeFunctionName(original);
    let sanitized = base;
    let n = 1;
    while (used.has(sanitized) && used.get(sanitized) !== original) {
      n += 1;
      sanitized = `${base.slice(0, 54)}_${n}`;
    }
    used.set(sanitized, original);
    originalToSanitized.set(original, sanitized);
    sanitizedToOriginal.set(sanitized, original);
    return sanitized;
  };
  const collectParts = (contents) => {
    for (const content of Array.isArray(contents) ? contents : []) {
      if (!isRecord(content) || !Array.isArray(content.parts)) continue;
      for (const part of content.parts) {
        if (!isRecord(part)) continue;
        const fc = getFunctionCall(part);
        const fr = getFunctionResponse(part);
        if (isRecord(fc) && fc.name) register(fc.name);
        if (isRecord(fr) && fr.name) register(fr.name);
      }
    }
  };
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!isRecord(tool)) continue;
      const decls = tool.functionDeclarations || tool.function_declarations;
      if (Array.isArray(decls)) {
        for (const decl of decls) if (isRecord(decl) && decl.name) register(decl.name);
      }
    }
  }
  collectParts(body.contents);
  return { register, originalToSanitized, sanitizedToOriginal };
}

function normalizePart(part) {
  if (!isRecord(part)) return part;
  if (part.function_call && !part.functionCall) { part.functionCall = part.function_call; delete part.function_call; }
  if (part.functionCall) {
    const fc = part.functionCall;
    if (isRecord(fc)) {
      if (fc.thought_signature !== undefined && fc.thoughtSignature === undefined) fc.thoughtSignature = fc.thought_signature;
      delete fc.thought_signature;
    }
  }
  if (part.function_response && !part.functionResponse) { part.functionResponse = part.function_response; delete part.function_response; }
  if (part.executable_code && !part.executableCode) { part.executableCode = part.executable_code; delete part.executable_code; }
  if (part.code_execution_result && !part.codeExecutionResult) { part.codeExecutionResult = part.code_execution_result; delete part.code_execution_result; }
  if (part.video_metadata && !part.videoMetadata) { part.videoMetadata = part.video_metadata; delete part.video_metadata; }
  if (part.inline_data && !part.inlineData) { part.inlineData = part.inline_data; delete part.inline_data; }
  if (isRecord(part.inlineData)) {
    if (part.inlineData.mime_type !== undefined && part.inlineData.mimeType === undefined) {
      part.inlineData.mimeType = part.inlineData.mime_type;
      delete part.inlineData.mime_type;
    }
  }
  if (part.file_data && !part.fileData) { part.fileData = part.file_data; delete part.file_data; }
  if (isRecord(part.fileData)) {
    if (part.fileData.mime_type !== undefined && part.fileData.mimeType === undefined) {
      part.fileData.mimeType = part.fileData.mime_type;
      delete part.fileData.mime_type;
    }
    if (part.fileData.file_uri !== undefined && part.fileData.fileUri === undefined) {
      part.fileData.fileUri = part.fileData.file_uri;
      delete part.fileData.file_uri;
    }
  }
  if (part.thought_signature !== undefined && part.thoughtSignature === undefined) {
    part.thoughtSignature = part.thought_signature;
    delete part.thought_signature;
  }
  return part;
}

const GEMINI_RESPONSE_TOP_ALIASES = {
  model_version: 'modelVersion',
  response_id: 'responseId',
  usage_metadata: 'usageMetadata',
  cpa_usage_metadata: 'cpaUsageMetadata',
  prompt_feedback: 'promptFeedback',
};

const GEMINI_CANDIDATE_ALIASES = {
  finish_reason: 'finishReason',
  safety_ratings: 'safetyRatings',
  citation_metadata: 'citationMetadata',
  grounding_metadata: 'groundingMetadata',
  token_count: 'tokenCount',
  avg_logprobs: 'avgLogprobs',
};

function moveKeys(obj, aliases) {
  for (const [snake, camel] of Object.entries(aliases)) {
    if (obj[snake] !== undefined && obj[camel] === undefined) obj[camel] = obj[snake];
    if (snake in obj) delete obj[snake];
  }
}

function normalizeGeminiResponseChunk(chunk) {
  const out = structuredClone(chunk);
  moveKeys(out, GEMINI_RESPONSE_TOP_ALIASES);
  if (isRecord(out.cpaUsageMetadata) && !out.usageMetadata) {
    out.usageMetadata = out.cpaUsageMetadata;
    delete out.cpaUsageMetadata;
  }
  if (isRecord(out.usageMetadata)) out.usageMetadata = camelizeObjectKeys(out.usageMetadata);
  if (isRecord(out.promptFeedback)) out.promptFeedback = camelizeObjectKeys(out.promptFeedback);
  if (Array.isArray(out.candidates)) {
    for (const candidate of out.candidates) {
      if (!isRecord(candidate)) continue;
      moveKeys(candidate, GEMINI_CANDIDATE_ALIASES);
      for (const key of ['safetyRatings', 'citationMetadata', 'groundingMetadata']) {
        if (isRecord(candidate[key])) candidate[key] = camelizeObjectKeys(candidate[key]);
      }
      if (isRecord(candidate.content) && Array.isArray(candidate.content.parts)) {
        candidate.content.parts = candidate.content.parts.map((part) => {
          if (!isRecord(part)) return part;
          const normalized = normalizePart(part);
          if (isRecord(normalized.executableCode)) {
            if (normalized.executableCode.code !== undefined) normalized.executableCode.code = String(normalized.executableCode.code);
            if (normalized.executableCode.language !== undefined) normalized.executableCode.language = String(normalized.executableCode.language);
          }
          return normalized;
        });
      }
    }
  }
  return out;
}

function rewriteFunctionNames(contents, toolConfig, nameMap) {
  for (const content of Array.isArray(contents) ? contents : []) {
    if (!isRecord(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (!isRecord(part)) continue;
      for (const field of ['functionCall', 'functionResponse', 'function_call', 'function_response']) {
        const value = part[field];
        if (isRecord(value) && typeof value.name === 'string' && value.name) {
          const mapped = nameMap.originalToSanitized.get(value.name) || nameMap.register(value.name);
          if (mapped) value.name = mapped;
        }
      }
    }
  }
  if (isRecord(toolConfig) && isRecord(toolConfig.functionCallingConfig)) {
    const names = toolConfig.functionCallingConfig.allowedFunctionNames;
    if (Array.isArray(names)) {
      toolConfig.functionCallingConfig.allowedFunctionNames = names.map((name) => {
        const original = String(name ?? '');
        return nameMap.originalToSanitized.get(original) || nameMap.register(original);
      });
    }
  }
}

function normalizeFunctionResponsePart(part, fallbackName) {
  const fr = getFunctionResponse(part);
  if (!isRecord(fr)) return undefined;
  const copy = { ...part };
  delete copy.function_response;
  const response = structuredClone(fr);
  if (!response.name && fallbackName) response.name = fallbackName;
  copy.functionResponse = response;
  return copy;
}

function fixCliToolResponse(contents) {
  if (!Array.isArray(contents)) return contents;
  let needsGrouping = false;
  let allObjects = true;
  for (const content of contents) {
    if (!isRecord(content)) { allObjects = false; continue; }
    if (Array.isArray(content.parts) && content.parts.some((p) => hasFunctionResponse(p))) {
      needsGrouping = true;
      break;
    }
  }
  if (allObjects && !needsGrouping) return contents;

  const contentItems = [];
  const pendingGroups = [];
  let collectedResponses = [];
  const appendResponses = (responses, callNames) => {
    const parts = [];
    responses.forEach((response, index) => {
      const part = normalizeFunctionResponsePart(response, callNames[index]);
      if (part) parts.push(part);
    });
    if (parts.length) contentItems.push({ parts, role: 'function' });
  };
  const flushPending = () => {
    while (pendingGroups.length && collectedResponses.length >= pendingGroups[0].responsesNeeded) {
      const group = pendingGroups.shift();
      const groupResponses = collectedResponses.slice(0, group.responsesNeeded);
      collectedResponses = collectedResponses.slice(group.responsesNeeded);
      appendResponses(groupResponses, group.callNames);
    }
  };

  for (const value of contents) {
    if (!isRecord(value)) { contentItems.push(value); continue; }
    const role = value.role;
    const parts = Array.isArray(value.parts) ? value.parts : [];
    const responseParts = parts.filter((p) => hasFunctionResponse(p));
    const otherParts = parts.filter((p) => !hasFunctionResponse(p));
    if (role === 'model') {
      const callNames = [];
      for (const part of parts) {
        const fc = getFunctionCall(part);
        if (isRecord(fc)) callNames.push(String(fc.name || ''));
      }
      contentItems.push(value);
      if (callNames.length) pendingGroups.push({ responsesNeeded: callNames.length, callNames });
      continue;
    }
    if (responseParts.length) {
      collectedResponses.push(...responseParts);
      flushPending();
    }
    if (otherParts.length) contentItems.push({ ...value, parts: otherParts });
  }
  flushPending();
  if (collectedResponses.length) {
    appendResponses(collectedResponses, []);
    collectedResponses = [];
  }
  return contentItems;
}

function sanitizeGeminiPartSignatures(contents, modelId) {
  const claude = isClaudeModel(modelId);
  const nextContents = [];
  for (const content of Array.isArray(contents) ? contents : []) {
    if (!isRecord(content)) { nextContents.push(content); continue; }
    if (!Array.isArray(content.parts)) { nextContents.push(content); continue; }
    const isModelTurn = content.role === 'model';
    if (claude) {
      const parts = [];
      for (const rawPart of content.parts) {
        if (!isRecord(rawPart)) { parts.push(rawPart); continue; }
        const part = rawPart;
        const sig = getPartSignature(part);
        if (hasFunctionResponse(part)) {
          if (sig.found) deleteAllPartSignatures(part);
          parts.push(part);
          continue;
        }
        if (!isModelTurn) {
          if (sig.found) deleteAllPartSignatures(part);
          parts.push(part);
          continue;
        }
        if (part.thought === true) {
          const text = typeof part.text === 'string' ? part.text.trim() : '';
          if (!text || !sig.value) continue;
          deleteAllPartSignatures(part);
          part.thoughtSignature = sig.value;
          parts.push(part);
          continue;
        }
        if (sig.found) deleteAllPartSignatures(part);
        parts.push(part);
      }
      if (parts.length) {
        content.parts = parts;
        nextContents.push(content);
      }
      continue;
    }

    let firstFunctionCallSeen = false;
    const parts = [];
    for (const rawPart of content.parts) {
      if (!isRecord(rawPart)) { parts.push(rawPart); continue; }
      const part = rawPart;
      const sig = getPartSignature(part);
      if (hasFunctionResponse(part)) {
        if (sig.found) deleteAllPartSignatures(part);
        parts.push(part);
        continue;
      }
      if (!isModelTurn) {
        parts.push(part);
        continue;
      }
      const fc = hasFunctionCall(part);
      const isFirst = fc && !firstFunctionCallSeen;
      if (fc) firstFunctionCallSeen = true;
      if (!fc && !sig.found) {
        parts.push(part);
        continue;
      }
      let replaySignature = '';
      if (isFirst) {
        replaySignature = likelyGeminiSignature(sig.value) ? sig.value : SKIP_THOUGHT_SIGNATURE;
      } else if (sig.found && likelyGeminiSignature(sig.value)) {
        replaySignature = sig.value;
      }
      deleteAllPartSignatures(part);
      if (replaySignature) part.thoughtSignature = replaySignature;
      parts.push(part);
    }
    if (parts.length) {
      content.parts = parts;
      nextContents.push(content);
    }
  }
  return nextContents;
}

function sessionIdOf(contents) {
  let seed = '';
  for (const content of Array.isArray(contents) ? contents : []) {
    if (content?.role !== 'user' || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (typeof part?.text === 'string' && part.text) { seed = part.text.slice(0, 200); break; }
    }
    if (seed) break;
  }
  if (!seed) seed = randomUUID();
  const hash = createHash('sha256').update(seed).digest();
  const value = hash.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return `-${value.toString()}`;
}

export function normalizeGeminiRequest(body, modelId) {
  if (!isRecord(body)) throw new Error('请求体必须是 JSON 对象');
  const model = getModel(modelId);
  const req = structuredClone(body);
  delete req.model;
  for (const [snake, camel] of [
    ['system_instruction', 'systemInstruction'],
    ['generation_config', 'generationConfig'],
    ['tool_config', 'toolConfig'],
    ['safety_settings', 'safetySettings'],
  ]) {
    if (req[snake] !== undefined && req[camel] === undefined) {
      req[camel] = req[snake];
      delete req[snake];
    }
  }
  delete req.safetySettings;
  delete req.safety_settings;

  if (typeof req.systemInstruction === 'string') {
    req.systemInstruction = { parts: [{ text: req.systemInstruction }] };
  } else if (isRecord(req.systemInstruction) && !req.systemInstruction.parts && typeof req.systemInstruction.text === 'string') {
    req.systemInstruction = { parts: [{ text: req.systemInstruction.text }] };
  }
  if (isRecord(req.generationConfig)) {
    const nextConfig = {};
    for (const [rawKey, rawValue] of Object.entries(req.generationConfig)) {
      const key = camelizeKey(rawKey);
      if (key === 'responseSchema' || key === 'responseJsonSchema') {
        nextConfig[key] = sanitizeJsonSchema(camelizeSchemaKeys(rawValue));
      } else {
        nextConfig[key] = camelizeObjectKeys(rawValue);
      }
    }
    if (model?.thinkingStyle === 'level' && isRecord(nextConfig.thinkingConfig)
      && nextConfig.thinkingConfig.thinkingLevel !== undefined) {
      nextConfig.thinkingConfig.thinkingLevel = resolveReasoningEffort(model, nextConfig.thinkingConfig.thinkingLevel);
    }
    req.generationConfig = nextConfig;
  }
  if (isRecord(req.toolConfig)) req.toolConfig = camelizeObjectKeys(req.toolConfig);

  const toolNames = createToolNameMap(req);
  const contents = Array.isArray(req.contents) ? req.contents : [];
  let previousRole = '';
  for (const content of contents) {
    if (!isRecord(content)) continue;
    let role = content.role;
    if (role !== 'user' && role !== 'model') {
      role = (!previousRole || previousRole === 'model') ? 'user' : 'model';
      content.role = role;
    }
    previousRole = role;
    if (Array.isArray(content.parts)) content.parts = content.parts.map(normalizePart);
  }
  rewriteFunctionNames(contents, req.toolConfig, toolNames);
  req.contents = fixCliToolResponse(contents);

  if (Array.isArray(req.tools)) {
    const seen = new Set();
    const toolItems = [];
    for (const rawTool of req.tools) {
      if (!isRecord(rawTool)) continue;
      const tool = structuredClone(rawTool);
      if (tool.function_declarations && !tool.functionDeclarations) {
        tool.functionDeclarations = tool.function_declarations;
        delete tool.function_declarations;
      }
      if (Array.isArray(tool.functionDeclarations)) {
        const useLegacyParameters = isClaudeModel(modelId) || String(modelId || '').toLowerCase().startsWith('gpt-oss-');
        const kept = [];
        for (const rawDecl of tool.functionDeclarations) {
          if (!isRecord(rawDecl)) continue;
          const decl = structuredClone(rawDecl);
          const original = String(decl.name || '');
          const mapped = toolNames.originalToSanitized.get(original) || toolNames.register(original);
          if (mapped) {
            if (seen.has(mapped)) continue;
            seen.add(mapped);
            decl.name = mapped;
          }
          const params = decl.parameters ?? decl.parameters_json_schema ?? decl.parametersJsonSchema;
          if (params !== undefined) {
            if (useLegacyParameters) {
              decl.parameters = normalizeCustomToolSchema(stripMetaSchema(params));
              delete decl.parametersJsonSchema;
              delete decl.parameters_json_schema;
            } else {
              decl.parametersJsonSchema = sanitizeJsonSchema(params);
              delete decl.parameters;
              delete decl.parameters_json_schema;
            }
          }
          kept.push(decl);
        }
        if (kept.length) tool.functionDeclarations = kept;
        else delete tool.functionDeclarations;
      }
      if (Object.keys(tool).length) toolItems.push(tool);
    }
    if (toolItems.length) req.tools = toolItems;
    else delete req.tools;
  }

  req.contents = sanitizeGeminiPartSignatures(req.contents, modelId);
  if (!req.sessionId) req.sessionId = sessionIdOf(req.contents);
  return { request: req, toolNameMap: toolNames.sanitizedToOriginal };
}

export function buildAntigravityGeminiRequest({ body, modelId, projectId, runtimeModel }) {
  const { request, toolNameMap } = normalizeGeminiRequest(body, modelId);
  const payload = {
    project: projectId,
    model: runtimeModel,
    request,
    requestType: 'agent',
    userAgent: 'antigravity',
    requestId: `agent-${randomUUID()}`,
  };
  return { payload, toolNameMap, runtimeModel };
}

// 部分账号（免费层/新版后端）带 systemInstruction 请求会返回 429 Resource exhausted；
// 收到该响应时把系统指令合并进首条 user 内容再重试。
export function moveSystemInstructionToContents(payload) {
  if (!isRecord(payload) || !isRecord(payload.request)) return payload;
  const systemInstruction = payload.request.systemInstruction;
  if (!systemInstruction) return payload;
  let parts;
  if (typeof systemInstruction === 'string') parts = [{ text: systemInstruction }];
  else if (Array.isArray(systemInstruction.parts)) parts = structuredClone(systemInstruction.parts);
  else if (typeof systemInstruction.text === 'string') parts = [{ text: systemInstruction.text }];
  else return payload;
  if (!parts.length) return payload;
  const next = structuredClone(payload);
  delete next.request.systemInstruction;
  const contents = Array.isArray(next.request.contents) ? next.request.contents : [];
  const firstUser = contents.find((content) => isRecord(content) && content.role === 'user' && Array.isArray(content.parts));
  if (firstUser) {
    firstUser.parts = [...parts, { text: '\n\n' }, ...firstUser.parts];
  } else {
    contents.unshift({ role: 'user', parts });
  }
  next.request.contents = contents;
  return next;
}

export function restoreGeminiResponseNames(chunk, toolNameMap) {
  if (!toolNameMap || toolNameMap.size === 0) return chunk;
  const candidates = Array.isArray(chunk?.candidates) ? chunk.candidates : [];
  for (const candidate of candidates) {
    const parts = candidate?.content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!isRecord(part)) continue;
      for (const field of ['functionCall', 'functionResponse', 'function_call', 'function_response']) {
        const value = part[field];
        if (isRecord(value) && typeof value.name === 'string' && value.name) {
          const original = toolNameMap.get(value.name);
          if (original) value.name = original;
        }
      }
    }
  }
  return chunk;
}

export function unwrapAntigravityGeminiChunk(rawChunk, toolNameMap) {
  if (!isRecord(rawChunk)) return undefined;
  if (isRecord(rawChunk.error)) {
    const message = String(rawChunk.error.message || JSON.stringify(rawChunk.error));
    const error = new Error(message);
    error.upstream = true;
    const status = Number(rawChunk.error.code);
    if (Number.isInteger(status) && status >= 400 && status <= 599) error.status = status;
    const googleStatus = asString(rawChunk.error.status);
    if (googleStatus) error.googleStatus = googleStatus;
    throw error;
  }
  const data = isRecord(rawChunk.response) ? rawChunk.response : rawChunk;
  if (!isRecord(data)) return undefined;
  const out = normalizeGeminiResponseChunk(data);
  restoreGeminiResponseNames(out, toolNameMap);
  return out;
}

export function parseAntigravitySseLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('data:')) {
    const payload = trimmed.slice(5).trim();
    if (!payload) return undefined;
    if (payload === '[DONE]') return { _done: true };
    const parsed = safeJsonParse(payload);
    return parsed === undefined ? undefined : parsed;
  }
  if (trimmed.startsWith('{')) {
    const parsed = safeJsonParse(trimmed);
    return parsed === undefined ? undefined : parsed;
  }
  return undefined;
}

export function mergeGeminiChunks(chunks) {
  const candidates = [];
  const top = {};
  let modelVersion;
  let responseId;
  let usageMetadata;
  let promptFeedback;
  for (const chunk of chunks) {
    if (!isRecord(chunk)) continue;
    if (chunk.modelVersion) modelVersion = chunk.modelVersion;
    if (chunk.responseId) responseId = chunk.responseId;
    if (isRecord(chunk.usageMetadata)) usageMetadata = chunk.usageMetadata;
    if (isRecord(chunk.promptFeedback)) promptFeedback = chunk.promptFeedback;
    for (const key of Object.keys(chunk)) {
      if (['candidates', 'modelVersion', 'responseId', 'usageMetadata', 'promptFeedback', 'cpaUsageMetadata'].includes(key)) continue;
      top[key] = chunk[key];
    }
    const list = Array.isArray(chunk.candidates) ? chunk.candidates : [];
    list.forEach((candidate, index) => {
      if (!isRecord(candidate)) return;
      if (!candidates[index]) {
        candidates[index] = { ...candidate };
        if (isRecord(candidate.content)) {
          const { parts, ...contentRest } = candidate.content;
          candidates[index].content = { role: contentRest.role || 'model', ...contentRest, parts: [] };
        }
      }
      const target = candidates[index];
      const srcParts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
      if (srcParts.length) {
        if (!isRecord(target.content)) target.content = { role: candidate.content?.role || 'model', parts: [] };
        if (!Array.isArray(target.content.parts)) target.content.parts = [];
        for (const part of srcParts) {
          const last = target.content.parts[target.content.parts.length - 1];
          const isPlainText = (p) => isRecord(p) && typeof p.text === 'string' && !isRecord(p.functionCall) && !isRecord(p.function_call) && !isRecord(p.function_response) && !isRecord(p.functionResponse);
          const canMerge = isPlainText(last) && isPlainText(part) && Boolean(last.thought) === Boolean(part.thought);
          if (canMerge) {
            const lastSig = getPartSignature(last).found;
            const partSig = getPartSignature(part).found;
            if (lastSig && partSig) {
              target.content.parts.push(structuredClone(part));
            } else {
              last.text += part.text;
              for (const [key, value] of Object.entries(part)) {
                if (key !== 'text') last[key] = value;
              }
            }
          } else {
            target.content.parts.push(structuredClone(part));
          }
        }
      }
      for (const [key, value] of Object.entries(candidate)) {
        if (key === 'content') continue;
        if (value === undefined || value === null || value === '') continue;
        target[key] = value;
      }
      if (candidate.content?.role && isRecord(target.content)) target.content.role = candidate.content.role;
    });
  }
  const result = { ...top };
  if (candidates.length) {
    result.candidates = candidates;
  }
  if (usageMetadata) result.usageMetadata = usageMetadata;
  if (modelVersion) result.modelVersion = modelVersion;
  if (responseId) result.responseId = responseId;
  if (promptFeedback) result.promptFeedback = promptFeedback;
  return result;
}
