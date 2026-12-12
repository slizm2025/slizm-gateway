import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { adaptGeminiNativeBodyForModelSeries } from '../src/model-series.js';
import { detectClient } from '../src/providers/client-headers.js';
import {
  DUMMY_THOUGHT_SIGNATURE,
  normalizeGeminiNativeBaseUrl,
  buildGeminiNativeUrl,
  buildGeminiNativeHeaders,
  mergeGeminiUsageMetadata,
  geminiUsageToAnthropic,
  sanitizeJsonSchemaForGemini,
  buildGeminiBodyFromAnthropic,
  geminiToAnthropicResponse,
  geminiToAnthropicStream,
  parseGeminiResponse,
} from '../src/providers/gemini-native.js';
import { configuredSwitchboard } from '../src/admin/data.js';
import { getSanitizedSettings, saveSettings } from '../src/admin/settings.js';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startGateway(config) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-gemini-native-'));
  const cfgPath = join(dir, 'providers.json');
  writeFileSync(cfgPath, JSON.stringify(config, null, 2));
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GATEWAY_CONFIG: cfgPath,
      GATEWAY_PORT: '0',
      GATEWAY_HOST: '127.0.0.1',
      GATEWAY_REQUIRE_STRONG_TOKEN: '0',
      GATEWAY_USAGE_DIR: 'off',
      GATEWAY_LIVE_LOG: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c.toString(); });
  child.stderr.on('data', (c) => { logs += c.toString(); });
  let port;
  for (let i = 0; i < 120; i++) {
    const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(logs);
    if (match) {
      port = Number(match[1]);
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  if (!port) {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`gateway did not start:\n${logs}`);
  }
  return {
    port,
    cfgPath,
    dir,
    logs: () => logs,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('normalizeGeminiNativeBaseUrl & buildGeminiNativeUrl normalize base paths and strip client keys', () => {
  assert.equal(normalizeGeminiNativeBaseUrl('https://anyrouter.top'), 'https://anyrouter.top/v1beta');
  assert.equal(normalizeGeminiNativeBaseUrl('https://anyrouter.top/'), 'https://anyrouter.top/v1beta');
  assert.equal(normalizeGeminiNativeBaseUrl('https://anyrouter.top/v1beta'), 'https://anyrouter.top/v1beta');
  assert.equal(normalizeGeminiNativeBaseUrl('https://anyrouter.top/v1beta/'), 'https://anyrouter.top/v1beta');
  assert.equal(normalizeGeminiNativeBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(normalizeGeminiNativeBaseUrl('https://example.com/v1'), 'https://example.com/v1');
  assert.equal(
    normalizeGeminiNativeBaseUrl('https://aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google'),
    'https://aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google',
  );

  assert.equal(
    buildGeminiNativeUrl({ baseUrl: 'https://anyrouter.top/v1beta' }, 'gemini-4-neon', 'streamGenerateContent', { stream: true, query: '?key=client-secret&alt=sse' }),
    'https://anyrouter.top/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
  );
  assert.equal(
    buildGeminiNativeUrl({ baseUrl: 'https://anyrouter.top' }, 'gemini-4-neon', 'streamGenerateContent', { stream: true }),
    'https://anyrouter.top/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
  );
  assert.equal(
    buildGeminiNativeUrl({ baseUrl: 'https://anyrouter.top/v1beta' }, 'gemini-4-neon', 'generateContent', { stream: false, query: '?api_key=leak&foo=bar' }),
    'https://anyrouter.top/v1beta/models/gemini-4-neon:generateContent?foo=bar',
  );
});

test('buildGeminiNativeHeaders injects upstream auth and strips all client credential headers', () => {
  const incoming = {
    'x-goog-api-key': 'client-gemini-key',
    'x-api-key': 'client-anth-key',
    'x-dsh-auth-token': 'client-dsh-key',
    authorization: 'Bearer client-bearer',
    'user-agent': 'google-genai-sdk/1.0',
  };
  const autoHeaders = buildGeminiNativeHeaders({ apiKey: 'up-key', authStyle: 'auto', extraHeaders: {} }, incoming);
  assert.equal(autoHeaders['x-goog-api-key'], 'up-key');
  assert.equal(autoHeaders['x-api-key'], undefined);
  assert.equal(autoHeaders.authorization, undefined);
  assert.equal(autoHeaders['x-dsh-auth-token'], undefined);
  assert.equal(autoHeaders['user-agent'], 'google-genai-sdk/1.0');

  const bearerHeaders = buildGeminiNativeHeaders({ apiKey: 'up-key', authStyle: 'bearer', extraHeaders: {} }, incoming);
  assert.equal(bearerHeaders.authorization, 'Bearer up-key');
  assert.equal(bearerHeaders['x-goog-api-key'], undefined);

  const apiKeyHeaders = buildGeminiNativeHeaders({ apiKey: 'up-key', authStyle: 'x-api-key', extraHeaders: {} }, incoming);
  assert.equal(apiKeyHeaders['x-api-key'], 'up-key');
  assert.equal(apiKeyHeaders['x-goog-api-key'], undefined);

  // Passthrough strips third-party Anthropic / DSH headers while keeping Gemini SDK headers
  const mixedIncoming = {
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'interleaved-thinking-2025-05-14',
    'x-deepseek-harness-user-id': 'u-1',
    'x-goog-api-client': 'genai-js/0.21.0',
    'user-agent': 'google-genai-sdk/1.0',
  };
  const passHeaders = buildGeminiNativeHeaders({ apiKey: 'up-key', authStyle: 'auto', extraHeaders: {} }, mixedIncoming);
  assert.equal(passHeaders['anthropic-version'], undefined);
  assert.equal(passHeaders['anthropic-beta'], undefined);
  assert.equal(passHeaders['x-deepseek-harness-user-id'], undefined);
  assert.equal(passHeaders['x-goog-api-client'], 'genai-js/0.21.0');
  assert.equal(passHeaders['user-agent'], 'google-genai-sdk/1.0');

  // Cross-protocol cleanHeaders omits client UA and all incoming headers
  const cleanHeaders = buildGeminiNativeHeaders({ apiKey: 'up-key', authStyle: 'auto', extraHeaders: { 'X-Custom': '1' } }, mixedIncoming, { cleanHeaders: true });
  assert.equal(cleanHeaders['user-agent'], undefined);
  assert.equal(cleanHeaders['x-goog-api-client'], undefined);
  assert.equal(cleanHeaders['x-custom'], '1');
  assert.equal(cleanHeaders['x-goog-api-key'], 'up-key');
});

test('detectClient recognizes native Gemini SDK / CLI without overriding DeepSeek Harness', () => {
  assert.equal(detectClient({ 'user-agent': 'google-genai-sdk/1.0' }), 'gemini');
  assert.equal(detectClient({ 'user-agent': 'gemini-cli/0.5.0' }), 'gemini');
  assert.equal(detectClient({ 'x-goog-api-client': 'gl-node/22.0.0 genai-js/1.0' }), 'gemini');
  assert.equal(detectClient({ 'user-agent': 'deepseek-harness/0.2.0', 'x-goog-api-client': 'genai-js/1.0' }), 'deepseek-harness');
});

test('mergeGeminiUsageMetadata & geminiUsageToAnthropic avoid partial-chunk clobbering and cache double-counting', () => {
  const c1 = mergeGeminiUsageMetadata({}, { promptTokenCount: 1000, cachedContentTokenCount: 250 });
  assert.deepEqual(geminiUsageToAnthropic(c1), { input_tokens: 750, cache_read_input_tokens: 250 });
  const c2 = mergeGeminiUsageMetadata(c1, { promptTokenCount: 1000, candidatesTokenCount: 50, thoughtsTokenCount: 10 });
  assert.deepEqual(geminiUsageToAnthropic(c2), {
    input_tokens: 750,
    cache_read_input_tokens: 250,
    output_tokens: 60,
  });
});

test('sanitizeJsonSchemaForGemini cleans $ref, union types, allOf, const, enum, invalid format, and non-array items', () => {
  const cleaned = sanitizeJsonSchemaForGemini({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    $defs: {
      Filter: {
        type: 'object',
        properties: {
          tag: { const: 'v1' },
          limit: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }], default: 10 },
          recursive: { $ref: '#/$defs/Filter' },
        },
        required: ['tag', 'missing_field'],
      },
    },
    properties: {
      query: { type: ['string', 'null'], format: 'uri', minLength: 1 },
      createdAt: { type: 'string', format: 'date-time', items: { type: 'string' } },
      level: { enum: [1, 2, 3] },
      filter: { $ref: '#/$defs/Filter' },
      combined: {
        allOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'number' } }, required: ['b'] },
        ],
      },
      tags: { type: 'array' },
    },
    required: ['query', 'ghost'],
  });
  assert.equal(cleaned.$schema, undefined);
  assert.equal(cleaned.$defs, undefined);
  assert.equal(cleaned.additionalProperties, undefined);
  assert.deepEqual(cleaned.required, ['query']);
  assert.deepEqual(cleaned.properties.query, { type: 'string', nullable: true });
  assert.deepEqual(cleaned.properties.createdAt, { type: 'string', format: 'date-time' });
  assert.deepEqual(cleaned.properties.level, { type: 'string', enum: ['1', '2', '3'] });
  assert.deepEqual(cleaned.properties.filter.properties.tag, { type: 'string', enum: ['v1'] });
  assert.deepEqual(cleaned.properties.filter.properties.limit, { type: 'integer', minimum: 1, nullable: true });
  assert.equal(cleaned.properties.filter.properties.recursive.type, 'object');
  assert.deepEqual(cleaned.properties.filter.required, ['tag']);
  assert.deepEqual(cleaned.properties.combined.required, ['a', 'b']);
  assert.deepEqual(cleaned.properties.tags, { type: 'array', items: { type: 'string' } });
});

test('thoughtSignature propagation, Gemini 3+ fallback, multimodal tool_result, data URL images, thinkingConfig, and stream cancellation/errors', async () => {
  // 1. Anthropic -> Gemini: thinking signature propagates to first functionCall; Gemini 3+ falls back to sentinel;
  //    data: URL becomes inlineData; tool_result images preserved in functionResponse.parts; null params ignored.
  const req = buildGeminiBodyFromAnthropic({
    max_tokens: null,
    temperature: null,
    top_p: null,
    top_k: null,
    output_config: { effort: 'max' },
    tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'url', url: 'data:image/jpeg;base64,QUJD' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig-from-thinking' },
          { type: 'tool_use', id: 'tu_a', name: 'snap', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'snap', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_a',
            content: [
              { type: 'text', text: 'screenshot captured' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
            ],
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_nosig', name: 'snap', input: {} },
        ],
      },
    ],
  }, { upstreamModel: 'gemini-4-neon' });

  assert.deepEqual(req.generationConfig, { thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } });
  assert.deepEqual(req.tools, [{ googleSearch: {} }]);
  assert.deepEqual(req.contents[0].parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } });
  assert.equal(req.contents[1].parts[0].functionCall.id, 'tu_a');
  assert.equal(req.contents[1].parts[0].thoughtSignature, 'sig-from-thinking');
  assert.equal(req.contents[1].parts[1].thoughtSignature, undefined);
  assert.deepEqual(req.contents[2].parts[0].functionResponse, {
    id: 'tu_a',
    name: 'snap',
    response: { output: 'screenshot captured' },
    parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBOR' } }],
  });
  assert.equal(req.contents[3].parts[0].thoughtSignature, DUMMY_THOUGHT_SIGNATURE);

  // Thinking budget mapping: Gemini 3+ maps to thinkingLevel, Gemini 2.5 keeps thinkingBudget
  const g4Budget = buildGeminiBodyFromAnthropic({
    thinking: { type: 'enabled', budget_tokens: 16000 },
    messages: [{ role: 'user', content: 'hi' }],
  }, { upstreamModel: 'gemini-4-neon' });
  assert.deepEqual(g4Budget.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: 'HIGH' });

  const g25Budget = buildGeminiBodyFromAnthropic({
    thinking: { type: 'enabled', budget_tokens: 4096 },
    messages: [{ role: 'user', content: 'hi' }],
  }, { upstreamModel: 'gemini-2.5-pro' });
  assert.deepEqual(g25Budget.generationConfig.thinkingConfig, { includeThoughts: true, thinkingBudget: 4096 });

  const g4Disabled = buildGeminiBodyFromAnthropic({
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: 'hi' }],
  }, { upstreamModel: 'gemini-4-neon' });
  assert.deepEqual(g4Disabled.generationConfig.thinkingConfig, { includeThoughts: false });

  // 2. Gemini -> Anthropic response preserves signature attached to functionCall and throws on embedded error
  const respWithFcSig = geminiToAnthropicResponse({
    candidates: [{
      content: {
        parts: [
          { functionCall: { id: 'fc_sig', name: 'run', args: { x: 1 } }, thoughtSignature: 'sig-on-fc' },
        ],
      },
      finishReason: 'STOP',
    }],
  }, 'neon');
  assert.equal(respWithFcSig.content[0].type, 'thinking');
  assert.equal(respWithFcSig.content[0].signature, 'sig-on-fc');
  assert.equal(respWithFcSig.content[1].type, 'tool_use');
  assert.equal(respWithFcSig.content[1].thoughtSignature, 'sig-on-fc');

  assert.throws(() => geminiToAnthropicResponse({ error: { code: 429, message: 'quota exceeded' } }, 'neon'), /quota exceeded/);

  // 3. Stream: signature on functionCall, abrupt truncation without finishReason, malformed JSON, secret redaction, cancel()
  const fcSigStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { id: 'fc_2', name: 'go', args: {} }, thoughtSignature: 'sig-fc-stream' }] }, finishReason: 'STOP' }] })}\n\n`,
      ));
      controller.close();
    },
  });
  const fcSseText = await new Response(geminiToAnthropicStream(fcSigStream, 'neon')).text();
  assert.match(fcSseText, /"type":"signature_delta","signature":"sig-fc-stream"/);
  assert.match(fcSseText, /"type":"tool_use","id":"fc_2"/);

  let truncatedErr;
  const truncatedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] })}\n\n`,
      ));
      controller.close();
    },
  });
  const truncOut = await new Response(geminiToAnthropicStream(truncatedStream, 'neon', { onError: (e) => { truncatedErr = e; } })).text();
  assert.ok(truncatedErr, 'truncated stream without finishReason must trigger onError');
  assert.match(truncOut, /event: error/);
  assert.doesNotMatch(truncOut, /event: message_stop/);

  let secretErr;
  const secretErrStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        `data: ${JSON.stringify({ error: { message: 'bad key sk-secret1234567890' } })}\n\n`,
      ));
      controller.close();
    },
  });
  const secretErrText = await new Response(geminiToAnthropicStream(secretErrStream, 'neon', { onError: (e) => { secretErr = e; } })).text();
  assert.ok(secretErr);
  assert.doesNotMatch(secretErrText, /sk-secret1234567890/);
  assert.match(secretErrText, /\[已隐藏\]/);

  // Downstream cancel must cancel upstream reader cleanly without calling onError
  let upstreamCancelled = false;
  let cancelErr = null;
  const infiniteUpstream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'tick' }] } }] })}\n\n`,
      ));
    },
    cancel() { upstreamCancelled = true; },
  });
  const outCancelStream = geminiToAnthropicStream(infiniteUpstream, 'neon', { onError: (e) => { cancelErr = e; } });
  const r = outCancelStream.getReader();
  await r.read();
  await r.cancel('client gone');
  assert.equal(upstreamCancelled, true, 'cancelling converted stream must cancel upstream reader');
  assert.equal(cancelErr, null, 'client cancel must not trigger onError');

  // parseGeminiResponse assembles SSE when upstream streams a non-streaming request
  const sseNonStreamRes = new Response(
    `data: ${JSON.stringify({ responseId: 'r_sse', candidates: [{ content: { parts: [{ text: 'hel' }] } }] })}\n\n`
    + `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const assembled = await parseGeminiResponse(sseNonStreamRes);
  assert.equal(assembled.responseId, 'r_sse');
  assert.equal(assembled.candidates[0].content.parts[0].text, 'hello');
  assert.equal(assembled.usageMetadata.candidatesTokenCount, 2);
});

test('geminiUsageToAnthropic maps prompt, cached, candidates, and thoughts tokens', () => {
  assert.equal(geminiUsageToAnthropic(undefined), undefined);
  assert.equal(geminiUsageToAnthropic({}), undefined);
  assert.deepEqual(geminiUsageToAnthropic({
    promptTokenCount: 1000,
    cachedContentTokenCount: 250,
    candidatesTokenCount: 120,
    thoughtsTokenCount: 80,
  }), {
    input_tokens: 750,
    output_tokens: 200,
    cache_read_input_tokens: 250,
  });
});

test('adaptGeminiNativeBodyForModelSeries rewrites DeepSeek Harness & vendor identity in systemInstruction only when needed', () => {
  const clean = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], systemInstruction: { parts: [{ text: 'Be helpful.' }] } };
  assert.equal(adaptGeminiNativeBodyForModelSeries(clean, 'gemini-4-neon'), clean);

  const dirty = {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    systemInstruction: {
      parts: [{
        text: 'You are an AI agent powered by DeepSeek Harness.\nThe browser provides no implicit DOM, route, or screenshot context.\nCheck DeepSeek Harness docs.',
      }],
    },
  };
  const adapted = adaptGeminiNativeBodyForModelSeries(dirty, 'gemini-4-neon');
  assert.notEqual(adapted, dirty);
  assert.doesNotMatch(adapted.systemInstruction.parts[0].text, /DeepSeek Harness/);
  assert.doesNotMatch(adapted.systemInstruction.parts[0].text, /The browser provides no implicit DOM/);
  assert.match(adapted.systemInstruction.parts[0].text, /You are an AI coding agent\./);
  assert.match(adapted.systemInstruction.parts[0].text, /Agent Harness docs\./);

  // Non-gemini models are left untouched
  assert.equal(adaptGeminiNativeBodyForModelSeries(dirty, 'claude-opus-4-6'), dirty);
});

test('buildGeminiBodyFromAnthropic & geminiToAnthropicResponse/Stream handle thinking, tools, images, and usage', async () => {
  const geminiReq = buildGeminiBodyFromAnthropic({
    system: [{ type: 'text', text: 'System prompt' }],
    max_tokens: 1024,
    temperature: 0.4,
    thinking: { type: 'enabled', effort: 'high' },
    tools: [{
      name: 'get_weather',
      description: 'Get weather',
      input_schema: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        additionalProperties: false,
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
    }],
    tool_choice: { type: 'auto' },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Weather in Tokyo?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Need tool', signature: 'sig-1' },
          { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'Tokyo' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: '{"temp":22}' },
        ],
      },
    ],
  });

  assert.deepEqual(geminiReq.systemInstruction, { parts: [{ text: 'System prompt' }] });
  assert.deepEqual(geminiReq.generationConfig, {
    maxOutputTokens: 1024,
    temperature: 0.4,
    thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
  });
  assert.equal(geminiReq.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
  assert.equal(geminiReq.tools[0].functionDeclarations[0].parameters.$schema, undefined);
  assert.deepEqual(geminiReq.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });
  assert.equal(geminiReq.contents[0].parts[1].inlineData.data, 'AAAA');
  assert.equal(geminiReq.contents[1].parts[0].thought, true);
  assert.equal(geminiReq.contents[1].parts[0].thoughtSignature, 'sig-1');
  assert.equal(geminiReq.contents[1].parts[1].functionCall.name, 'get_weather');
  assert.deepEqual(geminiReq.contents[2].parts[0].functionResponse, { id: 'tu_1', name: 'get_weather', response: { temp: 22 } });

  const resp = geminiToAnthropicResponse({
    responseId: 'resp_1',
    candidates: [{
      content: {
        parts: [
          { text: 'Thinking...', thought: true, thoughtSignature: 'sig-2' },
          { text: 'It is 22C in Tokyo.' },
        ],
      },
      finishReason: 'STOP',
    }],
    usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
  }, 'neon');

  assert.equal(resp.stop_reason, 'end_turn');
  assert.deepEqual(resp.content, [
    { type: 'thinking', thinking: 'Thinking...', signature: 'sig-2' },
    { type: 'text', text: 'It is 22C in Tokyo.' },
  ]);
  assert.deepEqual(resp.usage, { input_tokens: 50, output_tokens: 15 });

  // Stream conversion
  const sseChunks = [
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Plan', thought: true, thoughtSignature: 'sig-s' }] } }] })}\n\n`,
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hello ' }] } }] })}\n\n`,
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { id: 'fc_1', name: 'ping', args: { ok: true } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, thoughtsTokenCount: 2 } })}\n\n`,
  ];
  const upstreamStream = new ReadableStream({
    start(controller) {
      for (const c of sseChunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
  let seenUsage;
  const outStream = geminiToAnthropicStream(upstreamStream, 'neon', { onUsage: (u) => { seenUsage = u; } });
  const text = await new Response(outStream).text();
  assert.match(text, /"type":"thinking_delta","thinking":"Plan"/);
  assert.match(text, /"type":"signature_delta","signature":"sig-s"/);
  assert.match(text, /"type":"text_delta","text":"Hello "/);
  assert.match(text, /"type":"tool_use","id":"fc_1","name":"ping"/);
  assert.match(text, /"stop_reason":"tool_use"/);
  assert.match(text, /event: message_stop/);
  assert.deepEqual(seenUsage, { input_tokens: 20, output_tokens: 10 });
});

test('config, settings save, and switchboard support apiType gemini-native', () => {
  const cfg = loadConfig({
    raw: {
      clientToken: 'tok-1234567890',
      providers: [{ name: 'any', apiType: 'gemini-native', baseUrl: 'https://anyrouter.top/v1beta', apiKey: 'sk-up' }],
      routes: { neon: { provider: 'any', model: 'gemini-4-neon' } },
    },
  });
  assert.equal(cfg.providers.get('any').apiType, 'gemini-native');
  assert.throws(() => loadConfig({
    raw: {
      clientToken: 'tok-1234567890',
      providers: [{ name: 'any', apiType: 'gemini-native', messagesTransport: 'responses', baseUrl: 'https://anyrouter.top/v1beta', apiKey: 'sk-up' }],
      routes: {},
    },
  }), /openai/);

  const plans = configuredSwitchboard(cfg);
  assert.deepEqual(plans.map((p) => `${p.inputProtocol}->${p.upstreamProtocol}:${p.adapter}`), [
    'messages->gemini-native:messages-to-gemini-native',
    'responses->gemini-native:responses-to-gemini-native',
    'gemini-native->gemini-native:direct',
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'gw-settings-gn-'));
  try {
    const p = join(dir, 'providers.json');
    writeFileSync(p, JSON.stringify({ clientToken: 'tok-1234567890', providers: [], routes: {} }));
    const initial = getSanitizedSettings(p);
    saveSettings({
      revision: initial.revision,
      providers: [{ name: 'any', apiType: 'gemini-native', baseUrl: 'https://anyrouter.top/v1beta', apiKey: 'sk-up' }],
      routes: [{ alias: 'neon', provider: 'any', model: 'gemini-4-neon' }],
    }, { configPath: p, backupDir: join(dir, 'backups') });
    const saved = loadConfig({ configPath: p });
    assert.equal(saved.providers.get('any').apiType, 'gemini-native');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E: native /v1beta passthrough (stream & JSON & identity rewrite & errors), /v1/messages & /v1/responses -> gemini-native', async () => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, bodyText });

    if (req.url.includes('fail-model')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: 'model not found' } }));
      return;
    }
    if (req.url.includes(':countTokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ totalTokens: 42 }));
      return;
    }
    if (req.url.includes('trunc-model')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'cut off' }] } }],
      })}\n\n`);
      res.end();
      return;
    }
    if (req.url.includes('no-usage-model')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'no-usage-ok' }] }, finishReason: 'STOP' }],
      })}\n\n`);
      res.end();
      return;
    }
    if (req.url.includes(':streamGenerateContent') && !req.url.includes('alt=sse')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([
        { candidates: [{ content: { role: 'model', parts: [{ text: 'arr-1 ' }] } }] },
        {
          candidates: [{ content: { role: 'model', parts: [{ text: 'arr-2' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
        },
      ]));
      return;
    }
    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'step1', thought: true, thoughtSignature: 'sig-e2e' }] } }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'pong-native' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 20, candidatesTokenCount: 12, thoughtsTokenCount: 8 },
      })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      responseId: 'resp_json_1',
      candidates: [{
        content: { role: 'model', parts: [{ text: 'json-ok' }] },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 6 },
    }));
  });
  const upPort = await listen(upstream);
  let gw;
  try {
    gw = await startGateway({
      clientToken: 'gw-secret-token-1234',
      providers: [
        {
          name: 'any',
          apiType: 'gemini-native',
          baseUrl: `http://127.0.0.1:${upPort}/v1beta`,
          apiKey: 'upstream-gemini-secret-xyz',
        },
        {
          name: 'oai',
          apiType: 'openai',
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          apiKey: 'upstream-oai-key',
        },
      ],
      routes: {
        neon: { provider: 'any', model: 'gemini-4-neon' },
        'fail-model': { provider: 'any', model: 'fail-model' },
        'trunc-model': { provider: 'any', model: 'trunc-model' },
        'no-usage-model': { provider: 'any', model: 'no-usage-model' },
        'wrong-proto': { provider: 'oai', model: 'gpt-6-sol' },
      },
    });
    // 1. Native Gemini SSE passthrough with x-goog-api-key auth + identity adaptation
    const rawDirtyPayload = JSON.stringify({
      systemInstruction: { parts: [{ text: 'You are an AI agent powered by DeepSeek Harness.' }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } },
    });
    const r1 = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/neon:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': 'gw-secret-token-1234',
      },
      body: rawDirtyPayload,
    });
    assert.equal(r1.status, 200);
    const r1Text = await r1.text();
    assert.match(r1Text, /"thoughtSignature":"sig-e2e"/);
    assert.match(r1Text, /"text":"pong-native"/);

    const up1 = seen.at(-1);
    assert.equal(up1.url, '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse');
    assert.equal(up1.headers['x-goog-api-key'], 'upstream-gemini-secret-xyz');
    const up1Body = JSON.parse(up1.bodyText);
    assert.equal(up1Body.systemInstruction.parts[0].text, 'You are an AI coding agent.');
    assert.deepEqual(up1Body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: 'HIGH' });

    // 2. Native Gemini JSON passthrough with ?key= auth preserves raw bytes when clean
    const exactRaw = '{"contents":[{"role":"user","parts":[{"text":"exact  spacing"}]}]}';
    const r2 = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/neon:generateContent?key=gw-secret-token-1234`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: exactRaw,
    });
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).candidates[0].content.parts[0].text, 'json-ok');
    const up2 = seen.at(-1);
    assert.equal(up2.url, '/v1beta/models/gemini-4-neon:generateContent');
    assert.equal(up2.bodyText, exactRaw, 'clean native Gemini request must preserve raw bytes');

    // 3. Native countTokens passthrough
    const rCount = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/neon:countTokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'gw-secret-token-1234' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'count me' }] }] }),
    });
    assert.equal(rCount.status, 200);
    assert.deepEqual(await rCount.json(), { totalTokens: 42 });

    // 4. Native GET /v1beta/models and GET /v1beta/models/{model}
    const rModels = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models`, {
      headers: { 'x-goog-api-key': 'gw-secret-token-1234' },
    });
    assert.equal(rModels.status, 200);
    const modelsJson = await rModels.json();
    assert.ok(modelsJson.models.some((m) => m.name === 'models/neon'));

    const rModelGet = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/neon`, {
      headers: { 'x-goog-api-key': 'gw-secret-token-1234' },
    });
    assert.equal(rModelGet.status, 200);
    assert.equal((await rModelGet.json()).name, 'models/neon');

    // 4b. Native :streamGenerateContent WITHOUT ?alt=sse preserves JSON array streaming (does NOT inject alt=sse)
    const rJsonStream = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/neon:streamGenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'gw-secret-token-1234' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'array stream' }] }] }),
    });
    assert.equal(rJsonStream.status, 200);
    const arrPayload = await rJsonStream.json();
    assert.ok(Array.isArray(arrPayload));
    assert.equal(arrPayload[1].candidates[0].content.parts[0].text, 'arr-2');
    assert.equal(seen.at(-1).url, '/v1beta/models/gemini-4-neon:streamGenerateContent');

    // 4c. URL-encoded colon %3A works on native Gemini route
    const rEncodedColon = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/neon%3AgenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'gw-secret-token-1234' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'encoded colon' }] }] }),
    });
    assert.equal(rEncodedColon.status, 200);

    // 5. Upstream error passthrough (status & body preserved)
    const rErr = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/fail-model:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'gw-secret-token-1234' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    assert.equal(rErr.status, 404);
    assert.match(await rErr.text(), /model not found/);

    // 6. Routing native Gemini inbound to non-gemini-native provider & 401 auth fail in Google error JSON format
    const rWrong = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/wrong-proto:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'gw-secret-token-1234' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    assert.equal(rWrong.status, 400);
    const wrongJson = await rWrong.json();
    assert.equal(wrongJson.error.code, 400);
    assert.equal(wrongJson.error.status, 'INVALID_ARGUMENT');

    const rUnauth = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/neon:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'wrong-token' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    assert.equal(rUnauth.status, 401);
    const unauthJson = await rUnauth.json();
    assert.equal(unauthJson.error.code, 401);
    assert.equal(unauthJson.error.status, 'UNAUTHENTICATED');

    // 6b. Truncated native SSE stream (missing finishReason) is flagged as 502 in usage ledger
    const rTrunc = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/trunc-model:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'gw-secret-token-1234' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    assert.equal(rTrunc.status, 200);
    await rTrunc.text();

    // 7. Anthropic /v1/messages (streaming & non-streaming) -> gemini-native adapter strips Anthropic/DSH headers
    const rMsgStream = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'gw-secret-token-1234',
        'anthropic-version': '2023-06-01',
        'x-deepseek-harness-user-id': 'dsh-u1',
      },
      body: JSON.stringify({
        model: 'neon',
        stream: true,
        max_tokens: 256,
        system: 'You are an AI agent powered by DeepSeek Harness.',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(rMsgStream.status, 200);
    const msgSse = await rMsgStream.text();
    assert.match(msgSse, /"type":"thinking_delta","thinking":"step1"/);
    assert.match(msgSse, /"type":"text_delta","text":"pong-native"/);
    assert.match(msgSse, /event: message_stop/);
    assert.equal(seen.at(-1).headers['anthropic-version'], undefined);
    assert.equal(seen.at(-1).headers['x-deepseek-harness-user-id'], undefined);

    const rMsgJson = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'gw-secret-token-1234' },
      body: JSON.stringify({
        model: 'neon',
        stream: false,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(rMsgJson.status, 200);
    const msgJson = await rMsgJson.json();
    assert.equal(msgJson.content[0].text, 'json-ok');
    assert.equal(msgJson.usage.input_tokens, 30);

    // 8. OpenAI /v1/responses (streaming, reasoning effort, error handling, unreported usage, & non-streaming) -> gemini-native
    const rRespStream = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer gw-secret-token-1234' },
      body: JSON.stringify({
        model: 'neon',
        stream: true,
        reasoning: { effort: 'high' },
        input: 'hi',
      }),
    });
    assert.equal(rRespStream.status, 200);
    const respSse = await rRespStream.text();
    assert.match(respSse, /pong-native/);
    assert.match(respSse, /response\.completed/);
    assert.deepEqual(JSON.parse(seen.at(-1).bodyText).generationConfig.thinkingConfig, {
      includeThoughts: true,
      thinkingLevel: 'HIGH',
    });

    const rRespNoUsage = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer gw-secret-token-1234' },
      body: JSON.stringify({ model: 'no-usage-model', stream: true, input: 'hi' }),
    });
    assert.equal(rRespNoUsage.status, 200);
    assert.match(await rRespNoUsage.text(), /no-usage-ok/);

    const rRespTrunc = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer gw-secret-token-1234' },
      body: JSON.stringify({ model: 'trunc-model', stream: true, input: 'hi' }),
    });
    assert.equal(rRespTrunc.status, 200);
    const respTruncSse = await rRespTrunc.text();
    assert.match(respTruncSse, /event: error/);
    assert.doesNotMatch(respTruncSse, /event: response\.completed/);

    const rRespJson = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer gw-secret-token-1234' },
      body: JSON.stringify({
        model: 'neon',
        stream: false,
        input: 'hi',
      }),
    });
    assert.equal(rRespJson.status, 200);
    const respJson = await rRespJson.json();
    assert.equal(respJson.output[0].content[0].text, 'json-ok');

    // 9. Usage ledger recorded native gemini-native protocol, array stream usage, truncation 502, and responses unreported/error
    const rUsage = await fetch(`http://127.0.0.1:${gw.port}/v1/usage`, {
      headers: { authorization: 'Bearer gw-secret-token-1234' },
    });
    assert.equal(rUsage.status, 200);
    const usageJson = await rUsage.json();
    const nativeEntries = (usageJson.recent ?? []).filter((e) => e.inputProtocol === 'gemini-native');
    assert.ok(nativeEntries.length >= 4, 'native gemini requests should be recorded in usage');
    const streamEntry = nativeEntries.find((e) => e.cacheReadTokens === 20);
    assert.ok(streamEntry, 'usageMetadata should map input=80, cacheRead=20, output=20');
    assert.equal(streamEntry.inputTokens, 80);
    assert.equal(streamEntry.outputTokens, 20);
    assert.equal(streamEntry.upstreamProtocol, 'gemini-native');
    assert.equal(streamEntry.adapter, 'direct');

    const arrEntry = nativeEntries.find((e) => e.inputTokens === 40 && e.outputTokens === 10);
    assert.ok(arrEntry, 'non-SSE JSON array :streamGenerateContent usage should be recorded');

    const truncNative = nativeEntries.find((e) => e.route === 'trunc-model');
    assert.equal(truncNative?.status, 502, 'truncated native Gemini SSE must be recorded as 502');

    const respNoUsageEntry = (usageJson.recent ?? []).find((e) => e.inputProtocol === 'responses' && e.route === 'no-usage-model');
    assert.equal(respNoUsageEntry?.usageSource, 'none', 'responses -> gemini-native without usageMetadata must stay unreported');

    const respTruncEntry = (usageJson.recent ?? []).find((e) => e.inputProtocol === 'responses' && e.route === 'trunc-model');
    assert.equal(respTruncEntry?.status, 502, 'responses -> gemini-native stream error must be recorded as 502');
  } finally {
    await gw?.stop();
    await close(upstream);
  }
});
