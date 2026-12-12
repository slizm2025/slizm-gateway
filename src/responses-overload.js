import { createSseDecoder } from './sse.js';
import { retryAfterMs, RETRY_AFTER_PADDING_MS } from './limiter.js';

// Codex 的 response.created 回显整段对话，实测单帧就有 300–500KB；64KB 的窗口会在这帧
// 就放弃探测，后面的 overload 事件永远看不到。
const MAX_PREFIX_BYTES = 2 * 1024 * 1024;
export const RESPONSES_PROBE_WINDOW_MS = 15_000;
export const RESPONSES_RETRY_WINDOW_MS = 45_000;
const START_EVENTS = new Set(['response.created', 'response.in_progress']);
// CPA 在 overload 之前会先发 response.metadata；它不是输出，不能让探测在这里收工。
const META_EVENTS = new Set(['response.metadata']);

export function isResponsesErrorEvent(frame) {
  // CPA may send the error code in data without a JSON type field.
  return frame?.type === 'error' || frame?.type === 'response.failed'
    || (frame?.type == null && frame?.error?.code === 'server_is_overloaded');
}

function hasReportedWork(frame) {
  return frame?.usage != null || frame?.response?.usage != null
    || (frame?.output?.length ?? 0) > 0 || (frame?.response?.output?.length ?? 0) > 0;
}

function retryAdvice(payload, httpHeaders) {
  const response = payload.response;
  const error = payload.error ?? response?.error ?? payload;
  if (error?.code !== 'server_is_overloaded') return;
  const headers = [error.headers, payload.headers].filter((value) => value && typeof value === 'object')
    .map((value) => {
      const fields = Object.fromEntries(Object.entries(value).map(([key, val]) => [key.toLowerCase(), val]));
      return { get: (key) => fields[key] };
    });
  headers.push(httpHeaders);
  if (headers.some((item) => item.get('x-should-retry') === 'false')) return;
  for (const item of headers) {
    const advice = retryAfterMs(item);
    if (advice !== undefined) return Math.ceil(advice) + RETRY_AFTER_PADDING_MS;
  }
}

// Preserve the exact prefix, and leave at most one read pending when the probe times out.
function replayResponse(upstream, reader, chunks, pending, done) {
  let index = 0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const body = new ReadableStream({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]);
        chunks[index++] = undefined;
        return;
      }
      try {
        const next = done ? { done: true } : await (pending ?? reader.read());
        pending = undefined;
        if (next.done) {
          release();
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { release(); }
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
}

function responseFromChunks({ status, statusText, headers }, chunks) {
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index++]);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status, statusText, headers });
}

export async function probeResponsesOverload(upstream, windowMs = RESPONSES_PROBE_WINDOW_MS) {
  if (!upstream.body || !upstream.headers.get('content-type')?.toLowerCase().includes('text/event-stream') || windowMs <= 0) {
    return { res: upstream };
  }

  const reader = upstream.body.getReader();
  const chunks = [];
  const snapshotChunks = [];
  let pending, timer, retryMs;
  let probedBytes = 0;
  let decided = false;
  let done = false;
  const probeTimeout = new Promise((resolve) => { timer = setTimeout(resolve, windowMs); });
  const decoder = createSseDecoder((data) => {
    if (decided) return;
    const frame = JSON.parse(data);
    const reportedWork = hasReportedWork(frame);
    const prelude = START_EVENTS.has(frame?.type) || META_EVENTS.has(frame?.type);
    if (!reportedWork && prelude && frame?.response?.status !== 'failed') return;
    decided = true;
    if (!reportedWork && isResponsesErrorEvent(frame)) {
      retryMs = retryAdvice(frame, upstream.headers);
    }
  });

  try {
    while (!decided) {
      pending = reader.read();
      const next = await Promise.race([pending, probeTimeout]);
      if (!next) break;
      pending = undefined;
      if (next.done) { done = true; break; }
      chunks.push(next.value);
      const remaining = MAX_PREFIX_BYTES - probedBytes;
      if (remaining > 0) {
        let sample = next.value;
        if (sample.byteLength > remaining) {
          const bounded = new Uint8Array(remaining);
          bounded.set(sample.subarray(0, remaining));
          sample = bounded;
        }
        snapshotChunks.push(sample);
        probedBytes += sample.byteLength;
        decoder.push(sample);
      }
      if (probedBytes >= MAX_PREFIX_BYTES) break;
    }
  } catch {
    // Pass parser/transport failures through unchanged; they are not overload advice.
  } finally {
    clearTimeout(timer);
  }

  const res = replayResponse(upstream, reader, chunks, pending, done);
  if (retryMs === undefined) return { res };
  const headers = new Headers(upstream.headers);
  // The snapshot is deliberately bounded, so the upstream full-body length is no longer valid.
  headers.delete('content-length');
  const snapshot = { status: upstream.status, statusText: upstream.statusText, headers };
  return {
    res,
    retry: {
      delayMs: retryMs,
      reason: 'Responses SSE server_is_overloaded',
      bufferedResponse: () => responseFromChunks(snapshot, snapshotChunks),
    },
  };
}
