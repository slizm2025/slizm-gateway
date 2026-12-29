// 上游并发闸门 + 故障退避。
//
// 为什么需要它：
// 部分中转站（尤其 sub2api 这类账号池）给单个用户的并发额度很小。当 Claude Code
// 并行派发多个子 agent 时，请求一拥而上，上游会回 429 / 503 "no available accounts"。
// 此时上游通常**明确给出 `retry-after`**，意思是"等 N 秒再来"。
//
// 网关如果把这个 429 原样甩回 Claude Code，Claude Code 会立即重试（它的默认行为），
// 于是在上游冷却期内反复撞击账号池，把一次几秒的可恢复抖动放大成一分钟的连续失败。
// 但建议时长本身可能远超客户端耐心（如 503 + retry-after: 1799）：此时内联等待只会
// 等来客户端断开，所以超过内联预算就立刻把 429/503 交还，由客户端自行退避。
//
// 这里做两件事：
//   1. 信号量：限制同一 provider 的在途请求数，从源头避免打满。
//   2. 退避重试：429 / 503 / 529，或显式启用的早期 Responses 流内过载。
//      一旦已经写过响应头，就绝不能重试（会破坏已发出的流），只能如实报错。
//
// 重试绝不能造成重复计费：POST /v1/messages 不是幂等的，请求一旦送到上游，上游就可能已在生成并计费。
// 因此仅重试明确拒绝、没有输出的失败：
//   - 连接阶段就失败的网络错误（连接被拒、DNS、连接超时）——请求根本没发出去；
//   - 429 / 503 / 529 —— 上游明确表示"没处理，稍后再来"。
//   - Responses 流包装的过载拒绝 —— 上游明确给出等待时间、尚未输出且未上报用量。
// 请求发出后才断连、等响应头超时、502 / 504 一律不重试，如实报给 Claude Code。

import { summarizeError } from './usage.js';

const DEFAULT_MAX_CONCURRENCY = 3;
const DEFAULT_MAX_ATTEMPTS = 4;
const BASE_DELAY_MS = 800;
const MAX_DELAY_MS = 20_000;
export const RETRY_AFTER_PADDING_MS = 250;
// 上游建议的冷却期可能是几十分钟（例如 CPA 凭据失效时回 503 + retry-after: 1799）。
// 网关是同步代理：内联睡这么久，客户端只会先断开（实测 Codex 2 分钟就 499），
// 等待本身毫无意义还会占着闸门。这里给一次请求的内联等待设总预算，超预算就不再等，
// 把上游的 503 连同 retry-after 原样交还客户端，由它自己安排重试。
// 不修改 retryDelayMs 对上游建议的采纳，也不缩短上游给出的冷却时间。
const MAX_INLINE_WAIT_MS = 15_000;
const LONG_CAPACITY_ADVICE_MS = 60_000;
const CAPACITY_PROBE_KEYS = 256;

/** 每个 provider 一个信号量，key = provider.name */
const gates = new Map();

class Gate {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
    this.capacityCooldowns = new Map();
  }

  async acquire(signal) {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(signal.reason);
      };
      const waiter = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  release() {
    this.active--;
    this.drain();
  }

  drain() {
    while (this.active < this.limit && this.waiters.length) {
      this.active++;
      this.waiters.shift()();
    }
  }

  capacityCooldown(key, delayMs, reserve = false) {
    const now = performance.now();
    for (const [model, entry] of this.capacityCooldowns) {
      if (!entry.active && entry.until <= now) this.capacityCooldowns.delete(model);
    }
    const current = this.capacityCooldowns.get(key);
    if (current) {
      current.until = Math.max(current.until, now + delayMs);
      return;
    }
    // A provider may have wildcard routes. Bound the state and fail closed when full.
    if (this.capacityCooldowns.size >= CAPACITY_PROBE_KEYS) return;
    const entry = { until: now + delayMs, active: reserve };
    this.capacityCooldowns.set(key, entry);
    if (reserve) return () => { entry.active = false; };
  }
}

// Retain gates across reloads so old requests cannot reset current admission limits.
export function configureProviderLimits(providers) {
  for (const provider of providers.values()) {
    const gate = gateFor(provider);
    gate.limit = provider.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    gate.drain();
  }
  for (const [name, gate] of gates) {
    if (!providers.has(name) && !gate.active && !gate.waiters.length) gates.delete(name);
  }
}

export function gateFor(provider) {
  const limit = Number(provider.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY) || DEFAULT_MAX_CONCURRENCY;
  let g = gates.get(provider.name);
  if (!g) {
    g = new Gate(limit);
    gates.set(provider.name, g);
  }
  return g;
}

/** 上游是否明确表示"没处理、稍后再来"。502/504 可能发生在上游已开始生成之后，重试会重复计费。 */
export function isRetryableStatus(status) {
  return status === 429 || status === 503 || status === 529;
}

// 连接阶段的失败：请求根本没发到上游，重试不会重复计费。
const SAFE_RETRY_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** 逐层或遍历 AggregateError 提取错误码与错误信息，循环安全且有深度/数量上限 */
export function extractCauseDetails(e, maxDepth = 5) {
  const codes = [];
  const messages = [];
  const seen = new Set();
  const queue = [{ node: e, depth: 0 }];
  while (queue.length > 0 && messages.length < 10) {
    const { node, depth } = queue.shift();
    if (!node || (typeof node !== 'object' && typeof node !== 'function')) continue;
    if (seen.has(node) || depth > maxDepth) continue;
    seen.add(node);
    if (typeof node.code === 'string' && node.code && !codes.includes(node.code)) {
      codes.push(node.code);
    }
    if (typeof node.message === 'string') {
      const msg = node.message.trim();
      if (msg && !messages.includes(msg)) {
        messages.push(msg);
      }
    }
    if (depth < maxDepth) {
      if (node.cause) queue.push({ node: node.cause, depth: depth + 1 });
      if (Array.isArray(node.errors)) {
        for (const sub of node.errors) queue.push({ node: sub, depth: depth + 1 });
      }
    }
  }
  return { codes, messages };
}

/** 提取格式化错误原因，包含外层与内层 cause/AggregateError 信息 */
export function formatErrorMessage(e) {
  if (!e) return '';
  if (typeof e === 'string') return e;
  const { messages } = extractCauseDetails(e);
  if (!messages.length) return typeof e.message === 'string' ? e.message : String(e);
  return messages.join(': ');
}

function causeCodes(e) {
  return extractCauseDetails(e).codes;
}

/** 网络错误的底层错误码，供日志使用；没有时返回 undefined */
export function networkErrorCode(e) {
  return causeCodes(e)[0];
}

/** 网络错误是否发生在连接阶段（请求确定没送到上游） */
export function isSafeToRetryNetworkError(e) {
  // upstream-fetch 标了阶段：代理 CONNECT / TCP 连接 / TLS 握手失败时请求体还没发出
  if (typeof e?.beforeSend === 'boolean') return e.beforeSend;
  const codes = causeCodes(e);
  return codes.length > 0 && codes.every((c) => SAFE_RETRY_CODES.has(c));
}

/**
 * 先读取毫秒提示，再读取 retry-after（秒数或 HTTP 日期）。
 */
export function retryAfterMs(headers) {
  const ms = headers?.get('retry-after-ms');
  if (ms != null && /^(?:\d+\.?\d*|\.\d+)$/.test(String(ms).trim()) && Number.isFinite(Number(ms))) return Number(ms);
  const advice = headers?.get('retry-after');
  if (advice == null) return;
  const value = String(advice).trim();
  if (/^(?:\d+\.?\d*|\.\d+)$/.test(value) && Number.isFinite(Number(value) * 1000)) return Number(value) * 1000;
  if (!/[a-z]{3}/i.test(value)) return;
  const when = Date.parse(value);
  if (Number.isFinite(when)) return Math.max(when - Date.now(), 0);
}

export function retryDelayMs(res, attempt) {
  const advice = retryAfterMs(res?.headers);
  if (advice !== undefined) return Math.min(Math.ceil(advice) + RETRY_AFTER_PADDING_MS, 2_147_483_647);
  // 没有上游提示时抖动退避，避免多个子 agent 同时醒来再次撞车。
  const exp = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  const jitter = Math.random() * exp * 0.3;
  return Math.round(exp + jitter);
}

/**
 * 在并发闸门 + 退避重试下发起一次上游调用。
 *
 * `attemptFn` 必须自己重建请求体并返回一个 Response —— 因为重试时上一条 body
 * 可能已被消费，不能复用。
 *
 * 返回值 { res, release }：调用方消费完响应体后**必须**调 release()，否则会漏令牌，
 * 后续请求会被永久卡在闸门外。
 *
 * `opts.signal`：客户端断开或整体超时时触发。触发后不再排队、不再等待、不再重试。
 * `opts.probeResponse`：可选的成功响应检查，必须返回可读响应及可选的重试建议。
 * `opts.retryWindowMs` limits scheduling after the first retryable failure, not an attempt already sent.
 * `opts.capacityProbeKey` opts a model into one early SSE probe per advised cooldown.
 * `opts.onWaitGiveUp`：可选回调 (attempt, why, ms)。上游建议的等待超出内联预算、
 * 决定不等待而是直接返回时调用，参数里的 ms 是上游建议的时长，不是实际等待时长。
 */
export async function withUpstream(provider, attemptFn, opts = {}) {
  const reservation = {};
  try { return await runAttempts(provider, attemptFn, opts, reservation); }
  finally { reservation.release?.(); }
}

async function runAttempts(provider, attemptFn, opts, reservation) {
  const maxAttempts = Number(provider.maxAttempts ?? opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const onRetry = opts.onRetry ?? (() => {});
  const onWaitGiveUp = opts.onWaitGiveUp ?? (() => {});
  const signal = opts.signal;
  const gate = gateFor(provider);
  let inlineWaitMs = 0;
  let retryDeadline = Infinity;
  let retrySignal = signal;
  let pending;

  const beginRetryWindow = () => {
    if (opts.retryWindowMs === undefined || retryDeadline !== Infinity) return;
    retryDeadline = performance.now() + opts.retryWindowMs;
    const deadline = AbortSignal.timeout(opts.retryWindowMs);
    retrySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  };
  const outOfTime = (wait = 0) => performance.now() + wait >= retryDeadline;
  const giveUp = (res, attempt, why, wait) => {
    onWaitGiveUp(attempt, why, wait);
    return keepSlot(gate, res);
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (pending) {
        signal?.throwIfAborted();
        if (outOfTime(pending.wait)) return pending.giveUp();
        onRetry(attempt - 1, pending.why, pending.wait);
        await sleep(pending.wait, retrySignal);
        if (outOfTime()) return pending.giveUp();
      }
      await gate.acquire(retrySignal);
    } catch (error) {
      signal?.throwIfAborted();
      if (pending && (outOfTime() || retrySignal?.aborted)) return pending.giveUp();
      throw error;
    }
    if (signal?.aborted || (pending && (outOfTime() || retrySignal?.aborted))) {
      gate.release();
      signal?.throwIfAborted();
      return pending.giveUp();
    }
    pending = undefined;

    let res;
    try {
      res = await attemptFn();
    } catch (e) {
      gate.release();
      if (e.name === 'AbortError' || e.name === 'TimeoutError') throw e;
      // 请求可能已送达上游的网络错误（发出后断连、等响应头超时等）不重试，否则会重复计费
      if (!isSafeToRetryNetworkError(e) || attempt === maxAttempts) throw e;
      beginRetryWindow();
      pending = { wait: retryDelayMs(undefined, attempt), why: `网络错误 ${e.name} (${networkErrorCode(e)})`, giveUp: () => { throw e; } };
      continue;
    }

    const capacityKey = opts.capacityProbeKey;
    const httpAdvice = res.status === 503 && capacityKey !== undefined ? retryAfterMs(res.headers) : undefined;
    if (httpAdvice !== undefined && Math.ceil(httpAdvice) + RETRY_AFTER_PADDING_MS > MAX_INLINE_WAIT_MS) {
      gate.capacityCooldown(capacityKey, httpAdvice);
    }
    const canRetry = attempt < maxAttempts && !outOfTime() && res.headers.get('x-should-retry') !== 'false';
    let streamRetry;
    if (canRetry && res.ok && opts.probeResponse) {
      try {
        ({ res, retry: streamRetry } = await opts.probeResponse(res, retryDeadline - performance.now()));
      } catch (error) {
        await res.body?.cancel().catch(() => {});
        gate.release();
        throw error;
      }
    }
    if (streamRetry) {
      beginRetryWindow();
      const { delayMs: advice, reason } = streamRetry;
      let wait = advice;
      let why = reason;
      if (outOfTime(wait)) {
        const earlyWait = 1500 + Math.floor(Math.random() * 501);
        if (capacityKey === undefined || advice < LONG_CAPACITY_ADVICE_MS + RETRY_AFTER_PADDING_MS
          || outOfTime(earlyWait)) return giveUp(res, attempt, reason, advice);
        const release = gate.capacityCooldown(capacityKey, advice, !reservation.release);
        if (!release) return giveUp(res, attempt, reason, advice);
        reservation.release = release;
        wait = earlyWait;
        why = `${reason} (Retry-After ${Math.round(advice / 1000)}s; early capacity probe)`;
      }
      const fallback = streamRetry.bufferedResponse();
      await res.body?.cancel().catch(() => {});
      gate.release();
      pending = { wait, why, giveUp: () => {
        onWaitGiveUp(attempt, `${reason} (retry deadline)`, advice);
        return { res: fallback, release() {} };
      } };
      continue;
    }

    if (!isRetryableStatus(res.status)) return keepSlot(gate, res);
    // An HTTP error can still carry a live generation stream. Don't buffer or replay it.
    if (res.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
      return keepSlot(gate, withoutReplay(new Response(res.body, res)));
    }
    if (!canRetry) return keepSlot(gate, res);
    beginRetryWindow();
    const wait = retryDelayMs(res, attempt);
    const reason = `HTTP ${res.status}`;
    // Decide before consuming the body so the original response can be relayed intact.
    if (inlineWaitMs + wait > MAX_INLINE_WAIT_MS || outOfTime(wait)) return giveUp(res, attempt, reason, wait);

    let body;
    try {
      body = await (res.body ? probeErrorBody(res.body) : res.text());
    } catch (error) {
      // A truncated refusal is not proof that the upstream did no work.
      gate.release();
      signal?.throwIfAborted();
      throw Object.assign(new Error('上游错误响应体读取失败', { cause: error }), {
        beforeSend: false, upstreamPhase: 'response-body',
      });
    }
    if (body instanceof ReadableStream) {
      if (signal?.aborted) {
        gate.release();
        void body.cancel(signal.reason).catch(() => {});
        signal.throwIfAborted();
      }
      return giveUp(new Response(body, res), attempt, `${reason} (body exceeds 64 KiB)`, wait);
    }
    gate.release();
    signal?.throwIfAborted();
    const bodyText = body.toString();
    let refusal;
    try { refusal = JSON.parse(bodyText); } catch { /* Plain-text refusals are common. */ }
    if (reportsWork(refusal) || reportsWork(refusal?.response)) {
      return { res: withoutReplay(replayErrorResponse(res, body)), release() {} };
    }
    const why = `${reason} ${summarizeError(bodyText, 160)}`.trimEnd();
    const fallback = () => ({ res: replayErrorResponse(res, body), release() {} });
    const error = refusal?.error ?? refusal;
    if (opts.retryWindowMs !== undefined && res.status === 503 && (error?.type === 'auth_unavailable' || error?.code === 'auth_unavailable')) {
      if (capacityKey !== undefined) gate.capacityCooldown(capacityKey, httpAdvice ?? MAX_INLINE_WAIT_MS);
      onWaitGiveUp(attempt, why, wait);
      return fallback();
    }
    inlineWaitMs += wait;
    pending = { wait, why, giveUp: () => {
      onWaitGiveUp(attempt, `${why} (retry deadline)`, wait);
      return fallback();
    } };
  }

  throw new Error('上游调用失败');
}

function keepSlot(gate, res) {
  let released = false;
  return { res, release() {
    if (released) return;
    released = true;
    gate.release();
  } };
}

function withoutReplay(res) {
  res.headers.set('x-should-retry', 'false');
  return res;
}

function reportsWork(value) {
  return value?.usage != null || value?.usageMetadata != null || value?.output_text?.length > 0
    || ['output', 'choices', 'content', 'candidates'].some(key => Array.isArray(value?.[key]) && value[key].length > 0);
}

async function probeErrorBody(body) {
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  let overflow = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      if (!value.byteLength) continue;
      chunks.push(value);
      size += value.byteLength;
      if (size > 64 * 1024) {
        overflow = true;
        break;
      }
    }
  } finally {
    if (!overflow) reader.releaseLock();
  }

  // Replay the complete crossing chunk before pulling any more upstream bytes.
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      chunks.length = 0;
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      reader.releaseLock();
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  });
}

function replayErrorResponse(res, body) {
  const headers = new Headers(res.headers instanceof Headers ? res.headers : undefined);
  headers.delete('content-length');
  return new Response(body, { status: res.status, statusText: res.statusText ?? '', headers });
}

/** 可被 signal 打断的等待：客户端断开后不必把退避时间等完 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 供 /health 观测 */
export function gateStats() {
  return Object.fromEntries(
    [...gates.entries()].map(([name, g]) => [name, { active: g.active, waiting: g.waiters.length, limit: g.limit }]),
  );
}
