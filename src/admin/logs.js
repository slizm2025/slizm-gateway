import { execFile } from 'node:child_process';
import { existsSync, statSync, truncateSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { redact } from '../config.js';
import { readLogTail, stripAnsi } from './data.js';

const execFileAsync = promisify(execFile);

export const JOURNAL_UNIT = 'slizm-gateway.service';
export const JOURNALCTL_PATH = '/usr/bin/journalctl';
export const JOURNAL_SCAN_ENTRIES = 500;
export const JOURNAL_MAX_BUFFER = 1024 * 1024;
export const JOURNAL_TIMEOUT_MS = 3000;

const ERROR_LINE_RE = /[✗⚠]|\b(?:error|failed|failure|exception)\b|·\s*[45]\d{2}\s*·|失败|错误|异常/i;

export function resolveAdminLogSource(value = 'file') {
  const source = String(value || 'file').trim().toLowerCase();
  if (source === 'file') return 'file';
  if (source === 'journald') return 'journald';
  throw new Error('GATEWAY_ADMIN_LOG_SOURCE 只能是 file 或 journald');
}

function normalizeRequest(options = {}) {
  const source = options.source === 'err' ? 'err' : 'out';
  const limit = Math.min(200, Math.max(1, Number.parseInt(options.limit, 10) || 200));
  const q = String(options.q || '').toLowerCase();
  return { source, limit, q, errorsOnly: options.errorsOnly === true };
}

function filterLines(lines, { limit, q, errorsOnly }) {
  let filtered = lines;
  if (q) filtered = filtered.filter((line) => line.toLowerCase().includes(q));
  if (errorsOnly) filtered = filtered.filter((line) => ERROR_LINE_RE.test(line));
  return filtered.slice(-limit);
}

function journalPriority(entry) {
  const priority = Number.parseInt(entry?.PRIORITY, 10);
  return Number.isFinite(priority) ? priority : 6;
}

function journalMessage(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (Array.isArray(value)) return Buffer.from(value).toString('utf8');
  return String(value ?? '');
}

function isJournalError(entry) {
  if (journalPriority(entry) <= 3) return true;
  const message = redact(stripAnsi(journalMessage(entry?.MESSAGE)));
  return ERROR_LINE_RE.test(message);
}

function journalEntryLines(entry) {
  return journalMessage(entry?.MESSAGE)
    .split(/\r?\n/)
    .map((line) => redact(stripAnsi(line)))
    .filter((line, index, all) => line || (all.length === 1 && index === 0));
}

function journalCommand(maxEntries) {
  const args = [
    '--no-pager',
    '--quiet',
    `--unit=${JOURNAL_UNIT}`,
    '--output=json',
    '--output-fields=MESSAGE,PRIORITY',
    `--lines=${maxEntries + 1}`,
  ];
  return { file: JOURNALCTL_PATH, args };
}

function isMaxBufferError(error) {
  return error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(String(error?.message || ''));
}

function journalReadError(error) {
  const timedOut = !isMaxBufferError(error) && (error?.killed || error?.code === 'ETIMEDOUT');
  const reason = timedOut ? 'timeout' : redact(String(error?.code || error?.message || error));
  const wrapped = new Error(`读取 journald 失败 (${JOURNAL_UNIT}: ${reason})`);
  wrapped.statusCode = timedOut ? 504 : 502;
  wrapped.cause = error;
  return wrapped;
}

export async function readJournaldTail(options = {}) {
  let maxEntries = Math.min(JOURNAL_SCAN_ENTRIES, Math.max(1, Number(options.maxEntries) || JOURNAL_SCAN_ENTRIES));
  const runCommand = options.runCommand || execFileAsync;
  const execOptions = {
    encoding: 'utf8',
    timeout: Math.min(10000, Math.max(250, Number(options.timeoutMs) || JOURNAL_TIMEOUT_MS)),
    maxBuffer: Math.min(8 * 1024 * 1024, Math.max(64 * 1024, Number(options.maxBuffer) || JOURNAL_MAX_BUFFER)),
    killSignal: 'SIGKILL',
    windowsHide: true,
  };

  let stdout;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { file, args } = journalCommand(maxEntries);
    try {
      const result = await runCommand(file, args, execOptions);
      stdout = Buffer.isBuffer(result) ? result.toString('utf8') : String(result?.stdout ?? result ?? '');
      break;
    } catch (error) {
      if (attempt === 0 && isMaxBufferError(error) && maxEntries > 1) {
        maxEntries = Math.max(1, Math.floor(maxEntries / 2));
        continue;
      }
      throw journalReadError(error);
    }
  }

  const entries = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {}
  }

  const truncated = entries.length > maxEntries;
  const recentEntries = entries.slice(-maxEntries);
  const selectedEntries = options.errorsOnly === true
    ? recentEntries.filter(isJournalError)
    : recentEntries;
  const lines = selectedEntries.flatMap(journalEntryLines);
  return { lines, truncated };
}

export async function readAdminLogs(options = {}) {
  const request = normalizeRequest(options);
  const logSource = resolveAdminLogSource(options.logSource);
  const tail = logSource === 'journald'
    ? await readJournaldTail({ ...options.journald, errorsOnly: request.errorsOnly })
    : readLogTail(join(options.logDir, `gateway.${request.source}.log`), 512 * 1024);
  const filterRequest = logSource === 'journald' ? { ...request, errorsOnly: false } : request;
  return {
    lines: filterLines(tail.lines, filterRequest),
    truncated: tail.truncated,
    logSource,
  };
}

export function clearAdminLogs(options = {}) {
  if (resolveAdminLogSource(options.logSource) === 'journald') {
    const error = new Error('journald 日志由 systemd 管理，管理台不会清空系统日志');
    error.statusCode = 409;
    throw error;
  }

  const files = ['gateway.out.log', 'gateway.err.log'].map((name) => join(options.logDir, name));
  const cleared = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const bytes = statSync(file).size;
    truncateSync(file, 0);
    cleared.push({ file: basename(file), bytes });
  }
  return { ok: true, cleared };
}
