import { randomUUID } from 'node:crypto';
import { redact } from '../config.js';
import { upstreamFetch, readResponseText } from '../upstream-fetch.js';
import { ssePayloads } from '../sse.js';
import { forwardEndToEndHeaders } from './client-headers.js';

const encoder = new TextEncoder();

// Official Google Gemini API sentinel for replaying synthetic/cross-provider function calls
// when a genuine encrypted thoughtSignature is unavailable (Gemini 3+ enforces signature presence).
export const DUMMY_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

const GEMINI_3_PLUS_RE = /(?:^|[/.])gemini-(?:[3-9]|\d{2,})(?:[.-]|$)/i;
const VALID_GEMINI_FORMATS = new Set(['float', 'double', 'int32', 'int64', 'enum', 'date-time']);
const ALLOWED_SCHEMA_KEYS = new Set([
  'type', 'format', 'description', 'nullable', 'enum',
  'items', 'maxItems', 'minItems', 'properties', 'required',
  'anyOf', 'minimum', 'maximum',
]);
const THIRD_PARTY_PASSTHROUGH_PREFIXES = [
  'anthropic-', 'x-deepseek-harness', 'x-dsh-', 'x-claude-', 'x-codex-', 'x-stainless-',
];

export function isGemini3PlusModel(model) {
  return GEMINI_3_PLUS_RE.test(String(model ?? ''));
}

// Gemini native REST API uses `${base}/models/${model}:${action}` where base ends in /v1beta (or /v1).
// If the configured baseUrl has no version segment (e.g. https://generativelanguage.googleapis.com or
// https://anyrouter.top), default to /v1beta; if it already ends in /v1, /v1beta, /v1alpha,
// /v1beta/openai, or Vertex-style /publishers/google, normalize appropriately.
export function normalizeGeminiNativeBaseUrl(baseUrl) {
  let clean = String(baseUrl ?? '').replace(/\/+$/, '');
  if (!clean) return clean;
  clean = clean.replace(/\/openai(?:\/chat\/completions)?$/i, '');
  clean = clean.replace(/\/models$/i, '');
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(clean) || /\/publishers\/google$/i.test(clean)) return clean;
  return `${clean}/v1beta`;
}

export function buildGeminiNativeUrl(provider, upstreamModel, action, { stream = false, query = '' } = {}) {
  const base = normalizeGeminiNativeBaseUrl(provider.baseUrl);
  const encodedModel = encodeURIComponent(String(upstreamModel ?? ''));
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  // Strip client-supplied API keys from query string before forwarding upstream.
  params.delete('key');
  params.delete('api_key');
  if (stream && !params.has('alt')) params.set('alt', 'sse');
  const qs = params.toString();
  return `${base}/models/${encodedModel}:${action}${qs ? `?${qs}` : ''}`;
}

export function buildGeminiNativeHeaders(provider, incomingHeaders = {}, { cleanHeaders = false } = {}) {
  const headers = cleanHeaders
    ? {}
    : forwardEndToEndHeaders(incomingHeaders, { stripProxyHeaders: true });
  if (!cleanHeaders) {
    for (const key of Object.keys(headers)) {
      if (THIRD_PARTY_PASSTHROUGH_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        delete headers[key];
      }
    }
  }
  headers['content-type'] = 'application/json';
  if (!headers.accept) headers.accept = 'application/json';
  delete headers['x-goog-api-key'];
  delete headers['x-api-key'];
  delete headers.authorization;
  if (provider.apiKey) {
    const style = provider.authStyle ?? 'auto';
    if (style === 'bearer') {
      headers.authorization = `Bearer ${provider.apiKey}`;
    } else if (style === 'x-api-key') {
      headers['x-api-key'] = provider.apiKey;
    } else {
      headers['x-goog-api-key'] = provider.apiKey;
    }
  }
  for (const [k, v] of Object.entries(provider.extraHeaders ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  return headers;
}

function safeTokenCount(value) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

const GEMINI_USAGE_FIELDS = [
  'promptTokenCount',
  'cachedContentTokenCount',
  'candidatesTokenCount',
  'thoughtsTokenCount',
  'toolUsePromptTokenCount',
  'totalTokenCount',
];

// Merge incremental usageMetadata chunks before converting to Anthropic ledger semantics
// so partial chunks never overwrite earlier prompt/cache counts or double-count cached tokens.
export function mergeGeminiUsageMetadata(prev, next) {
  const merged = { ...(prev ?? {}) };
  if (!next || typeof next !== 'object') return merged;
  for (const field of GEMINI_USAGE_FIELDS) {
    const n = safeTokenCount(next[field]);
    if (n !== undefined) merged[field] = n;
  }
  return merged;
}

export function geminiUsageToAnthropic(usageMetadata) {
  if (!usageMetadata || typeof usageMetadata !== 'object') return undefined;
  const prompt = safeTokenCount(usageMetadata.promptTokenCount);
  const cached = safeTokenCount(usageMetadata.cachedContentTokenCount);
  const candidates = safeTokenCount(usageMetadata.candidatesTokenCount);
  const thoughts = safeTokenCount(usageMetadata.thoughtsTokenCount);
  if (prompt === undefined && cached === undefined && candidates === undefined && thoughts === undefined) {
    return undefined;
  }
  const out = {};
  if (prompt !== undefined) {
    const cachedClamped = Math.min(prompt, cached ?? 0);
    out.input_tokens = Math.max(0, prompt - cachedClamped);
    if (cachedClamped > 0) out.cache_read_input_tokens = cachedClamped;
  } else if (cached !== undefined && cached > 0) {
    out.cache_read_input_tokens = cached;
  }
  if (candidates !== undefined || thoughts !== undefined) {
    out.output_tokens = Math.max(0, (candidates ?? 0) + (thoughts ?? 0));
  }
  return Object.keys(out).length ? out : undefined;
}

function textFromAnthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function resolveJsonRef(ref, rootDefs) {
  if (typeof ref !== 'string') return null;
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  if (!match) return null;
  const name = match[1].replace(/~1/g, '/').replace(/~0/g, '~');
  return rootDefs && Object.hasOwn(rootDefs, name) ? rootDefs[name] : null;
}

function cleanSchemaNode(schema, rootDefs, seenRefs) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.map((item) => cleanSchemaNode(item, rootDefs, seenRefs));

  // Inline local $ref before stripping $defs / definitions.
  if (typeof schema.$ref === 'string') {
    if (seenRefs.has(schema.$ref)) {
      return schema.description ? { type: 'object', description: schema.description } : { type: 'object' };
    }
    const target = resolveJsonRef(schema.$ref, rootDefs);
    if (target && typeof target === 'object') {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(schema.$ref);
      const { $ref: _ignored, ...siblings } = schema;
      const merged = { ...target, ...siblings };
      return cleanSchemaNode(merged, rootDefs, nextSeen);
    }
    return { type: 'object', ...(schema.description ? { description: schema.description } : {}) };
  }

  // Merge allOf into a single schema node (Gemini OpenAPI Schema proto does not support allOf).
  let source = schema;
  if (Array.isArray(schema.allOf) && schema.allOf.length) {
    const merged = { ...schema };
    delete merged.allOf;
    const props = { ...(merged.properties ?? {}) };
    const req = new Set(Array.isArray(merged.required) ? merged.required : []);
    for (const sub of schema.allOf) {
      const cleanedSub = cleanSchemaNode(sub, rootDefs, seenRefs);
      if (cleanedSub.type && !merged.type) merged.type = cleanedSub.type;
      if (cleanedSub.description && !merged.description) merged.description = cleanedSub.description;
      if (cleanedSub.properties && typeof cleanedSub.properties === 'object') {
        Object.assign(props, cleanedSub.properties);
      }
      if (Array.isArray(cleanedSub.required)) {
        for (const r of cleanedSub.required) req.add(r);
      }
    }
    if (Object.keys(props).length) merged.properties = props;
    if (req.size) merged.required = [...req];
    source = merged;
  }

  // Flatten nullable anyOf / oneOf patterns like [{ type: "string" }, { type: "null" }].
  const unionKey = Array.isArray(source.anyOf) ? 'anyOf' : Array.isArray(source.oneOf) ? 'oneOf' : null;
  if (unionKey && source[unionKey].length) {
    const branches = source[unionKey];
    const nonNull = branches.filter((b) => !(b && typeof b === 'object' && b.type === 'null'));
    const hasNull = nonNull.length < branches.length;
    if (nonNull.length === 1) {
      const { anyOf: _a, oneOf: _o, ...rest } = source;
      const flattened = cleanSchemaNode({ ...nonNull[0], ...rest }, rootDefs, seenRefs);
      if (hasNull) flattened.nullable = true;
      return flattened;
    }
  }

  const out = {};
  let nullable = source.nullable === true;

  // Handle JSON Schema union type arrays such as ["string", "null"].
  if (Array.isArray(source.type)) {
    const nonNullTypes = source.type.filter((t) => typeof t === 'string' && t !== 'null');
    if (source.type.includes('null')) nullable = true;
    if (nonNullTypes.length) out.type = nonNullTypes[0];
  } else if (typeof source.type === 'string' && source.type !== 'null') {
    out.type = source.type;
  } else if (source.type === 'null') {
    out.type = 'string';
    nullable = true;
  }

  // Convert JSON Schema const into single-value string enum.
  if (Object.hasOwn(source, 'const') && source.const !== undefined) {
    out.enum = [String(source.const)];
    out.type = 'string';
  }

  for (const [k, v] of Object.entries(source)) {
    if (k === 'type' || k === 'nullable' || k === 'const') continue;
    if (k === 'oneOf' && Array.isArray(v)) {
      const cleaned = v
        .filter((item) => !(item && typeof item === 'object' && item.type === 'null'))
        .map((item) => cleanSchemaNode(item, rootDefs, seenRefs));
      if (cleaned.length < v.length) nullable = true;
      if (cleaned.length === 1) Object.assign(out, cleaned[0]);
      else if (cleaned.length > 1) out.anyOf = cleaned;
      continue;
    }
    if (!ALLOWED_SCHEMA_KEYS.has(k)) continue;
    if (k === 'format') {
      if (typeof v === 'string' && VALID_GEMINI_FORMATS.has(v)) out.format = v;
      continue;
    }
    if (k === 'enum' && Array.isArray(v)) {
      const values = v.filter((item) => item !== null && item !== undefined).map((item) => String(item));
      if (v.some((item) => item === null)) nullable = true;
      if (values.length) {
        out.enum = values;
        out.type = 'string';
      }
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = cleanSchemaNode(pv, rootDefs, seenRefs);
      }
      out.properties = props;
      continue;
    }
    if (k === 'items' && v && typeof v === 'object') {
      // Only attach items when type is array (Gemini rejects items on non-array schemas).
      out.items = cleanSchemaNode(v, rootDefs, seenRefs);
      continue;
    }
    if (k === 'anyOf' && Array.isArray(v)) {
      const cleaned = v
        .filter((item) => !(item && typeof item === 'object' && item.type === 'null'))
        .map((item) => cleanSchemaNode(item, rootDefs, seenRefs));
      if (cleaned.length < v.length) nullable = true;
      if (cleaned.length === 1) Object.assign(out, cleaned[0]);
      else if (cleaned.length > 1) out.anyOf = cleaned;
      continue;
    }
    if (k === 'required' && Array.isArray(v)) {
      out.required = v.filter((r) => typeof r === 'string');
      continue;
    }
    out[k] = v;
  }

  if (out.properties && !out.type) out.type = 'object';
  if (out.type !== 'array') delete out.items;
  if (out.type === 'array' && !out.items) out.items = { type: 'string' };
  if (Array.isArray(out.required)) {
    if (out.properties) {
      out.required = out.required.filter((r) => Object.hasOwn(out.properties, r));
    }
    if (!out.required.length) delete out.required;
  }
  if (nullable) out.nullable = true;
  if (!out.type && !out.anyOf) out.type = 'object';
  return out;
}

export function sanitizeJsonSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const rootDefs = {
    ...(schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {}),
    ...(schema.$defs && typeof schema.$defs === 'object' ? schema.$defs : {}),
  };
  return cleanSchemaNode(schema, rootDefs, new Set());
}

function parseDataUrl(url) {
  if (typeof url !== 'string') return null;
  const match = /^data:([^;,]+)?;base64,(.+)$/is.exec(url.trim());
  if (!match) return null;
  return {
    mimeType: (match[1] || 'image/png').trim(),
    data: match[2].replace(/\s+/g, ''),
  };
}

function imagePartFromAnthropic(block) {
  const src = block?.source;
  if (!src) return null;
  if (src.type === 'base64' && src.data) {
    return {
      inlineData: {
        mimeType: src.media_type || 'image/png',
        data: src.data,
      },
    };
  }
  if (src.type === 'url' && src.url) {
    const inline = parseDataUrl(src.url);
    if (inline) return { inlineData: inline };
    return {
      fileData: {
        mimeType: src.media_type || 'image/png',
        fileUri: src.url,
      },
    };
  }
  return null;
}

function parseToolResult(content, isError = false) {
  if (isError) {
    if (typeof content === 'string') return { response: { error: content || 'error' }, mediaParts: [] };
    if (Array.isArray(content)) {
      const texts = [];
      const mediaParts = [];
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
        else if (part?.type === 'image') {
          const img = imagePartFromAnthropic(part);
          if (img) mediaParts.push(img);
        }
      }
      return { response: { error: texts.join('\n') || 'error' }, mediaParts };
    }
    if (content && typeof content === 'object') {
      return { response: { error: JSON.stringify(content) }, mediaParts: [] };
    }
    return { response: { error: String(content ?? 'error') }, mediaParts: [] };
  }

  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { response: parsed, mediaParts: [] };
        }
      } catch {
        // Non-JSON tool output is wrapped in { output } below.
      }
    }
    return { response: { output: content }, mediaParts: [] };
  }
  if (Array.isArray(content)) {
    const texts = [];
    const mediaParts = [];
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
      else if (part?.type === 'image') {
        const img = imagePartFromAnthropic(part);
        if (img) mediaParts.push(img);
      }
    }
    return { response: { output: texts.join('\n') }, mediaParts };
  }
  if (content && typeof content === 'object') return { response: content, mediaParts: [] };
  return { response: { output: String(content ?? '') }, mediaParts: [] };
}

function normalizeThinkingLevel(raw) {
  const value = String(raw ?? '').trim().toUpperCase();
  if (value === 'MINIMAL' || value === 'LOW' || value === 'MEDIUM' || value === 'HIGH') return value;
  if (value === 'MAX' || value === 'XHIGH') return 'HIGH';
  return undefined;
}

function budgetToThinkingLevel(budget) {
  if (budget <= 2048) return 'LOW';
  if (budget <= 10000) return 'MEDIUM';
  return 'HIGH';
}

function mapThinkingConfig(body, upstreamModel) {
  const thinking = body?.thinking;
  const outputEffort = normalizeThinkingLevel(body?.output_config?.effort);
  const gemini3Plus = isGemini3PlusModel(upstreamModel);

  if (!thinking || typeof thinking !== 'object') {
    if (outputEffort) return { includeThoughts: true, thinkingLevel: outputEffort };
    return undefined;
  }
  if (thinking.type === 'disabled') {
    // Gemini 3+ thinking models reject thinkingBudget: 0; only send thinkingBudget: 0 for legacy/2.5 models.
    return gemini3Plus ? { includeThoughts: false } : { includeThoughts: false, thinkingBudget: 0 };
  }
  const cfg = { includeThoughts: true };
  const explicitLevel = normalizeThinkingLevel(thinking.level ?? thinking.effort) ?? outputEffort;
  const budget = Number(thinking.budget_tokens);
  if (explicitLevel) {
    cfg.thinkingLevel = explicitLevel;
  } else if (Number.isFinite(budget) && budget > 0) {
    if (gemini3Plus) cfg.thinkingLevel = budgetToThinkingLevel(budget);
    else cfg.thinkingBudget = budget;
  }
  return cfg;
}

function mapToolConfig(toolChoice) {
  if (!toolChoice || typeof toolChoice !== 'object') return undefined;
  if (toolChoice.type === 'auto') return { functionCallingConfig: { mode: 'AUTO' } };
  if (toolChoice.type === 'any') return { functionCallingConfig: { mode: 'ANY' } };
  if (toolChoice.type === 'none') return { functionCallingConfig: { mode: 'NONE' } };
  if (toolChoice.type === 'tool' && toolChoice.name) {
    return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [toolChoice.name] } };
  }
  return undefined;
}

const finiteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

// Convert Anthropic Messages body into a native Gemini generateContent request body.
export function buildGeminiBodyFromAnthropic(body, { upstreamModel = '' } = {}) {
  const gemini3Plus = isGemini3PlusModel(upstreamModel);
  const systemParts = [];
  if (body?.system !== undefined) {
    const sysText = textFromAnthropicContent(body.system);
    if (sysText) systemParts.push({ text: sysText });
  }

  const toolNamesById = new Map();
  const contents = [];
  const pushContent = (role, parts) => {
    if (!parts.length) return;
    const prev = contents.at(-1);
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };

  for (const msg of body?.messages ?? []) {
    if (!msg) continue;
    if (msg.role === 'system') {
      const text = textFromAnthropicContent(msg.content);
      if (text) systemParts.push({ text });
      continue;
    }
    const role = msg.role === 'assistant' ? 'model' : 'user';
    if (typeof msg.content === 'string') {
      if (msg.content) pushContent(role, [{ text: msg.content }]);
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    const parts = [];
    let turnThoughtSignature;
    let firstFunctionCallInTurn = true;

    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        if (typeof block.text === 'string' && block.text.length > 0) {
          parts.push({ text: block.text });
        }
      } else if (block.type === 'image') {
        const img = imagePartFromAnthropic(block);
        if (img) parts.push(img);
      } else if (block.type === 'thinking') {
        const sig = typeof block.signature === 'string' && block.signature ? block.signature : undefined;
        if (sig) turnThoughtSignature = sig;
        if (typeof block.thinking === 'string' && block.thinking.length > 0) {
          const part = { text: block.thinking, thought: true };
          if (sig) part.thoughtSignature = sig;
          parts.push(part);
        }
      } else if (block.type === 'tool_use') {
        const id = block.id || `call_${randomUUID().slice(0, 12)}`;
        const name = block.name || 'tool';
        toolNamesById.set(id, name);
        const args = block.input && typeof block.input === 'object' ? block.input : {};
        const part = { functionCall: { id, name, args } };
        const explicitSig = typeof block.thoughtSignature === 'string' && block.thoughtSignature
          ? block.thoughtSignature
          : undefined;
        if (explicitSig) {
          part.thoughtSignature = explicitSig;
        } else if (firstFunctionCallInTurn) {
          if (turnThoughtSignature) part.thoughtSignature = turnThoughtSignature;
          else if (gemini3Plus) part.thoughtSignature = DUMMY_THOUGHT_SIGNATURE;
        }
        firstFunctionCallInTurn = false;
        parts.push(part);
      } else if (block.type === 'tool_result') {
        const id = block.tool_use_id;
        const name = toolNamesById.get(id) || block.name || 'tool';
        const { response: responseObj, mediaParts } = parseToolResult(block.content, Boolean(block.is_error));
        const fnResp = { name, response: responseObj };
        if (id) fnResp.id = id;
        if (mediaParts.length) fnResp.parts = mediaParts;
        parts.push({ functionResponse: fnResp });
      }
    }
    pushContent(role, parts);
  }

  const out = { contents };
  if (systemParts.length) out.systemInstruction = { parts: systemParts };

  const generationConfig = {};
  if (finiteNumber(body?.max_tokens) && body.max_tokens > 0) generationConfig.maxOutputTokens = body.max_tokens;
  if (finiteNumber(body?.temperature)) generationConfig.temperature = body.temperature;
  if (finiteNumber(body?.top_p)) generationConfig.topP = body.top_p;
  if (finiteNumber(body?.top_k) && body.top_k > 0) generationConfig.topK = body.top_k;
  if (Array.isArray(body?.stop_sequences) && body.stop_sequences.length) {
    generationConfig.stopSequences = body.stop_sequences;
  }
  const thinkingConfig = mapThinkingConfig(body, upstreamModel);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
  if (Object.keys(generationConfig).length) out.generationConfig = generationConfig;

  if (Array.isArray(body?.tools) && body.tools.length) {
    const functionDeclarations = [];
    let hasGoogleSearch = false;
    for (const tool of body.tools) {
      if (!tool || typeof tool !== 'object') continue;
      if (typeof tool.type === 'string' && tool.type.startsWith('web_search_')) {
        hasGoogleSearch = true;
        continue;
      }
      if (!tool.name) continue;
      const decl = { name: tool.name };
      if (tool.description) decl.description = tool.description;
      if (tool.input_schema) decl.parameters = sanitizeJsonSchemaForGemini(tool.input_schema);
      functionDeclarations.push(decl);
    }
    const tools = [];
    if (functionDeclarations.length) tools.push({ functionDeclarations });
    if (hasGoogleSearch) tools.push({ googleSearch: {} });
    if (tools.length) out.tools = tools;
  }

  const toolConfig = mapToolConfig(body?.tool_choice);
  if (toolConfig) out.toolConfig = toolConfig;

  return out;
}

export function mapGeminiFinishReasonToAnthropic(finishReason, hasToolUse = false) {
  if (hasToolUse) return 'tool_use';
  switch (String(finishReason ?? '').toUpperCase()) {
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'STOP':
    case 'SAFETY':
    case 'RECITATION':
    case 'OTHER':
    default:
      return 'end_turn';
  }
}

export function geminiToAnthropicResponse(data, model) {
  if (!data || typeof data !== 'object') throw new Error('上游 Gemini 响应不是合法对象');
  if (data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message ?? JSON.stringify(data.error));
    throw new Error(redact(msg));
  }
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const content = [];
  let hasToolUse = false;
  let lastThinkingBlock = null;

  const attachSignatureToThinking = (sig) => {
    if (!sig) return;
    if (lastThinkingBlock && !lastThinkingBlock.signature) {
      lastThinkingBlock.signature = sig;
    } else if (!lastThinkingBlock) {
      const block = { type: 'thinking', thinking: '', signature: sig };
      content.push(block);
      lastThinkingBlock = block;
    }
  };

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.thought) {
      const text = typeof part.text === 'string' ? part.text : '';
      if (text.length > 0 || part.thoughtSignature) {
        if (lastThinkingBlock && !lastThinkingBlock.signature && text.length === 0 && part.thoughtSignature) {
          lastThinkingBlock.signature = part.thoughtSignature;
        } else {
          const block = { type: 'thinking', thinking: text };
          if (part.thoughtSignature) block.signature = part.thoughtSignature;
          content.push(block);
          lastThinkingBlock = block;
        }
      }
      continue;
    }
    if (part.functionCall) {
      hasToolUse = true;
      if (part.thoughtSignature) attachSignatureToThinking(part.thoughtSignature);
      const block = {
        type: 'tool_use',
        id: part.functionCall.id || `call_${randomUUID().slice(0, 12)}`,
        name: part.functionCall.name || 'tool',
        input: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {},
      };
      if (part.thoughtSignature) block.thoughtSignature = part.thoughtSignature;
      content.push(block);
      continue;
    }
    if (typeof part.text === 'string') {
      if (part.thoughtSignature) attachSignatureToThinking(part.thoughtSignature);
      if (part.text.length > 0) {
        content.push({ type: 'text', text: part.text });
      }
      continue;
    }
    if (part.thoughtSignature) {
      attachSignatureToThinking(part.thoughtSignature);
    }
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  const usage = geminiUsageToAnthropic(data?.usageMetadata);
  return {
    id: data?.responseId || `msg_${randomUUID().slice(0, 12)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: mapGeminiFinishReasonToAnthropic(candidate?.finishReason, hasToolUse),
    stop_sequence: null,
    ...(usage ? { usage } : {}),
  };
}

function sse(event, data) {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Convert a Gemini native SSE stream (:streamGenerateContent?alt=sse) into Anthropic Messages SSE,
// pulled lazily with backpressure and upstream reader cancellation on downstream disconnect.
export function geminiToAnthropicStream(body, model, { onError, onUsage } = {}) {
  const reader = body?.getReader();
  let cancelled = false;
  const input = {
    async *[Symbol.asyncIterator]() {
      if (!reader) throw new Error('上游缺少响应体');
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
  };

  async function* frames() {
    let started = false;
    let index = 0;
    let openType = null; // 'thinking' | 'text' | null
    let thinkingSigned = false;
    let blockCount = 0;
    let hasToolUse = false;
    let seenCandidate = false;
    let finishReason = null;
    let rawUsage = {};
    let usage = undefined;

    function* closeOpen() {
      if (!openType) return;
      yield sse('content_block_stop', { type: 'content_block_stop', index });
      index += 1;
      openType = null;
    }

    function* ensureStarted(chunk) {
      if (started) return;
      started = true;
      const msgId = chunk?.responseId || `msg_${randomUUID().slice(0, 12)}`;
      yield sse('message_start', {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: usage?.input_tokens ?? 0,
            output_tokens: 0,
            ...(usage?.cache_read_input_tokens !== undefined
              ? { cache_read_input_tokens: usage.cache_read_input_tokens }
              : {}),
          },
        },
      });
    }

    function* openThinking() {
      if (openType === 'thinking') return;
      yield* closeOpen();
      openType = 'thinking';
      thinkingSigned = false;
      blockCount += 1;
      yield sse('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'thinking', thinking: '' },
      });
    }

    function* emitSignature(sig) {
      if (!sig) return;
      if (openType === 'thinking') {
        thinkingSigned = true;
        yield sse('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'signature_delta', signature: sig },
        });
        return;
      }
      if (!thinkingSigned) {
        yield* openThinking();
        thinkingSigned = true;
        yield sse('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'signature_delta', signature: sig },
        });
      }
    }

    try {
      for await (const raw of ssePayloads(input)) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed === '[DONE]') continue;
        let chunk;
        try {
          chunk = JSON.parse(trimmed);
        } catch {
          throw new Error('上游 Gemini SSE data 不是合法 JSON');
        }
        if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
          throw new Error('上游 Gemini SSE 格式错误');
        }
        if (chunk.error) {
          const errMsg = typeof chunk.error === 'string'
            ? chunk.error
            : (chunk.error.message ?? JSON.stringify(chunk.error));
          throw new Error(errMsg);
        }

        if (chunk.usageMetadata) {
          rawUsage = mergeGeminiUsageMetadata(rawUsage, chunk.usageMetadata);
          const u = geminiUsageToAnthropic(rawUsage);
          if (u) {
            usage = u;
            try { onUsage?.(usage); } catch { /* Usage reporting must not affect the stream. */ }
          }
        }

        const candidate = chunk.candidates?.[0];
        if (candidate) seenCandidate = true;
        if (candidate?.finishReason) finishReason = candidate.finishReason;
        const parts = candidate?.content?.parts ?? [];

        yield* ensureStarted(chunk);

        for (const part of parts) {
          if (!part || typeof part !== 'object') continue;

          if (part.thought) {
            const text = typeof part.text === 'string' ? part.text : '';
            if (text.length > 0 || part.thoughtSignature) {
              yield* openThinking();
              if (text.length > 0) {
                yield sse('content_block_delta', {
                  type: 'content_block_delta',
                  index,
                  delta: { type: 'thinking_delta', thinking: text },
                });
              }
              if (part.thoughtSignature) {
                yield* emitSignature(part.thoughtSignature);
              }
            }
            continue;
          }

          if (part.functionCall) {
            if (part.thoughtSignature) yield* emitSignature(part.thoughtSignature);
            yield* closeOpen();
            hasToolUse = true;
            blockCount += 1;
            const callId = part.functionCall.id || `call_${randomUUID().slice(0, 12)}`;
            const name = part.functionCall.name || 'tool';
            const argsJson = JSON.stringify(part.functionCall.args ?? {});
            yield sse('content_block_start', {
              type: 'content_block_start',
              index,
              content_block: { type: 'tool_use', id: callId, name, input: {} },
            });
            yield sse('content_block_delta', {
              type: 'content_block_delta',
              index,
              delta: { type: 'input_json_delta', partial_json: argsJson },
            });
            yield sse('content_block_stop', { type: 'content_block_stop', index });
            index += 1;
            continue;
          }

          if (typeof part.text === 'string') {
            if (part.thoughtSignature) yield* emitSignature(part.thoughtSignature);
            if (part.text.length > 0) {
              if (openType !== 'text') {
                yield* closeOpen();
                openType = 'text';
                blockCount += 1;
                yield sse('content_block_start', {
                  type: 'content_block_start',
                  index,
                  content_block: { type: 'text', text: '' },
                });
              }
              yield sse('content_block_delta', {
                type: 'content_block_delta',
                index,
                delta: { type: 'text_delta', text: part.text },
              });
            }
            continue;
          }

          if (part.thoughtSignature) {
            yield* emitSignature(part.thoughtSignature);
          }
        }
      }

      if (!seenCandidate || (!finishReason && !hasToolUse)) {
        throw new Error('上游 Gemini SSE 提前结束，缺少有效完成标记');
      }

      yield* ensureStarted(null);
      yield* closeOpen();
      if (blockCount === 0) {
        yield sse('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: { type: 'text', text: '' },
        });
        yield sse('content_block_stop', { type: 'content_block_stop', index });
      }

      yield sse('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: mapGeminiFinishReasonToAnthropic(finishReason, hasToolUse),
          stop_sequence: null,
        },
        usage: {
          input_tokens: usage?.input_tokens ?? 0,
          output_tokens: usage?.output_tokens ?? 0,
          ...(usage?.cache_read_input_tokens !== undefined
            ? { cache_read_input_tokens: usage.cache_read_input_tokens }
            : {}),
        },
      });
      yield sse('message_stop', { type: 'message_stop' });
    } catch (error) {
      if (!cancelled) {
        try { onError?.(error); } catch { /* Logging must not prevent the error response. */ }
      }
      yield sse('error', {
        type: 'error',
        error: { type: 'api_error', message: redact(error?.message ?? '上游流式响应中断或格式错误') },
      });
    }
  }

  const iterator = frames();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (cancelled) return;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      cancelled = true;
      await reader?.cancel(reason).catch(() => {});
      await iterator.return();
    },
  });
}

// Parse a Gemini native JSON response, or assemble SSE frames if a relay streams even for non-streaming calls.
export async function parseGeminiResponse(upstreamRes) {
  const ct = upstreamRes.headers.get('content-type') ?? '';
  if (!ct.includes('event-stream')) {
    const parsed = JSON.parse(await readResponseText(upstreamRes));
    if (!Array.isArray(parsed)) return parsed;
    return mergeGeminiChunks(parsed);
  }
  const chunks = [];
  let bufferedChars = 0;
  for await (const raw of ssePayloads(upstreamRes.body)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[DONE]') continue;
    bufferedChars += trimmed.length;
    if (bufferedChars > 64 * 1024 * 1024) throw new Error('上游 Gemini SSE 累计响应超过缓冲上限');
    const chunk = JSON.parse(trimmed);
    if (chunk?.error) return chunk;
    chunks.push(chunk);
  }
  if (!chunks.length) throw new Error('上游 Gemini SSE 响应为空');
  return mergeGeminiChunks(chunks);
}

function mergeGeminiChunks(chunks) {
  const parts = [];
  let finishReason;
  let responseId;
  let usageMetadata = {};
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.error) return chunk;
    if (chunk.responseId) responseId = chunk.responseId;
    if (chunk.usageMetadata) usageMetadata = mergeGeminiUsageMetadata(usageMetadata, chunk.usageMetadata);
    const candidate = chunk.candidates?.[0];
    if (candidate?.finishReason) finishReason = candidate.finishReason;
    for (const part of candidate?.content?.parts ?? []) {
      if (!part || typeof part !== 'object') continue;
      const prev = parts.at(-1);
      if (part.thought && typeof part.text === 'string' && prev?.thought && typeof prev.text === 'string' && !prev.thoughtSignature) {
        prev.text += part.text;
        if (part.thoughtSignature) prev.thoughtSignature = part.thoughtSignature;
      } else if (!part.thought && typeof part.text === 'string' && !part.functionCall && prev && !prev.thought && typeof prev.text === 'string' && !prev.functionCall && !prev.thoughtSignature && !part.thoughtSignature) {
        prev.text += part.text;
      } else {
        parts.push({ ...part });
      }
    }
  }
  return {
    ...(responseId ? { responseId } : {}),
    candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }],
    ...(Object.keys(usageMetadata).length ? { usageMetadata } : {}),
  };
}

// Direct passthrough call to a Gemini native endpoint (:generateContent, :streamGenerateContent, :countTokens).
export async function callGeminiNativeRaw(provider, upstreamModel, action, rawOrBody, incomingHeaders, signal, { stream = false, query = '', cleanHeaders = false } = {}) {
  const url = buildGeminiNativeUrl(provider, upstreamModel, action, { stream, query });
  const headers = buildGeminiNativeHeaders(provider, incomingHeaders, { cleanHeaders });
  if (stream) headers.accept = 'text/event-stream';
  const payload = typeof rawOrBody === 'string' || Buffer.isBuffer(rawOrBody)
    ? rawOrBody
    : JSON.stringify(rawOrBody);
  return upstreamFetch(provider, url, {
    method: 'POST',
    headers,
    body: payload,
    signal,
  });
}

// Adapter call: accepts an Anthropic Messages body and dispatches to Gemini native generateContent / streamGenerateContent.
export async function callGeminiFromAnthropic(provider, anthropicBody, upstreamModel, signal, incomingHeaders) {
  const stream = Boolean(anthropicBody?.stream);
  const action = stream ? 'streamGenerateContent' : 'generateContent';
  const geminiBody = buildGeminiBodyFromAnthropic(anthropicBody, { upstreamModel });
  return callGeminiNativeRaw(provider, upstreamModel, action, geminiBody, incomingHeaders, signal, {
    stream,
    cleanHeaders: true,
  });
}

export async function listGeminiNativeModels(provider, signal) {
  const base = normalizeGeminiNativeBaseUrl(provider.baseUrl);
  const url = `${base}/models`;
  const headers = buildGeminiNativeHeaders(provider, {}, { cleanHeaders: true });
  delete headers['content-type'];
  const res = await upstreamFetch(provider, url, { method: 'GET', headers, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return (data.models ?? data.data ?? [])
    .map((m) => String(m.name ?? m.id ?? '').replace(/^models\//, ''))
    .filter(Boolean);
}
