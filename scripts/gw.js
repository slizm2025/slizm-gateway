#!/usr/bin/env node
// 网关统一管理入口：start / stop / restart / status / logs / clean-logs / test / health
// 目的：把"起一个后台 node 进程"封装成一条命令，并管住 PID、日志、端口占用。
// 用法:  node scripts/gw.js <命令>
import { spawn, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
  statSync,
  closeSync,
  renameSync,
  readSync,
} from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { homedir } from 'node:os';
import { env, loadConfig } from '../src/config.js';
import { createConnection } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LOGS = join(ROOT, 'logs');
const PID_FILE = join(LOGS, 'gateway.pid');
const OUT_LOG = join(LOGS, 'gateway.out.log');
const ERR_LOG = join(LOGS, 'gateway.err.log');

mkdirSync(LOGS, { recursive: true });

const C = {
  reset: '\u001b[0m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
  bold: '\u001b[1m',
};
const paint = (c, s) => colorsEnabled() ? `${c}${s}${C.reset}` : String(s);
// Compact logs use one-line mascots. Legacy aliases keep old log files readable.
const CLIENT_MASCOTS = Object.freeze({
  'claude-code': Object.freeze({ name: 'Claude', badge: '▗[•.•]▖', color: '\x1b[38;2;215;119;87m', aliases: ['▗[•.•]▖', '▗[•..•]▖', '✦'] }),
  codex: Object.freeze({ name: 'Codex', badge: '◖⚆ᴥ⚆◗', color: '\x1b[38;2;14;165;233m', aliases: ['◖⚆ᴥ⚆◗', '◈'] }),
  deepseek: Object.freeze({ name: 'DeepSeek', badge: '~(·)><', color: '\x1b[38;2;30;136;229m', aliases: ['~(·)><', '~(· )><', '◆'] }),
  'deepseek-harness': Object.freeze({ name: 'DeepSeek Harness', badge: '⬢[DSH]⬢', color: '\x1b[38;2;30;136;229m', aliases: ['⬢[DSH]⬢', '⬢'] }),
  gemini: Object.freeze({ name: 'Gemini', badge: '▼(ᴥ)▼', color: '\x1b[38;2;168;85;247m', aliases: ['▼(ᴥ)▼', '▼(´ᴥ`)▼'] }),
  unknown: Object.freeze({ name: 'Unknown', badge: '◇', color: '\x1b[38;2;148;163;184m', aliases: ['◇[client]◇', '·?·', '◇'] }),
});
const CLIENT_BADGE_ALIASES = Object.entries(CLIENT_MASCOTS)
  .flatMap(([key, mascot]) => mascot.aliases.map((alias) => ({ key, alias })))
  .sort((a, b) => b.alias.length - a.alias.length);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CLIENT_BADGE_RE = new RegExp(`(?:^|\\s)(${CLIENT_BADGE_ALIASES.map(({ alias }) => escapeRegExp(alias)).join('|')})(?=\\s|$)`, 'u');
const CLIENT_BADGE_KEYS = new Map(CLIENT_BADGE_ALIASES.map(({ key, alias }) => [alias, key]));
function colorsEnabled() {
  if (Object.hasOwn(process.env, "NO_COLOR") && process.env.NO_COLOR !== "0" && process.env.NO_COLOR !== "false") return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(process.stdout.isTTY);
}

const readEnvValue = env;

function atomicWrite(path, content) {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

const HOST = readEnvValue('GATEWAY_HOST', '127.0.0.1');
const PORT = Number(readEnvValue('GATEWAY_PORT', '4000'));
const CONNECT_HOST = HOST === '0.0.0.0' ? '127.0.0.1' : HOST === '::' ? '::1' : HOST;
const BASE = `http://${CONNECT_HOST.includes(':') && !CONNECT_HOST.startsWith('[') ? `[${CONNECT_HOST}]` : CONNECT_HOST}:${PORT}`;

function webEnabled() {
  return readEnvValue('GATEWAY_WEB_ENABLED', '1') !== '0';
}

/** 读取 pid 文件并确认进程还活着 */
function readPid() {
  if (!existsSync(PID_FILE)) return null;
  const pid = Number(readFileSync(PID_FILE, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0); // 信号 0 = 只探测存活，不真的杀
    return pid;
  } catch {
    return null;
  }
}

/** 端口是否已被监听（用于识别"非本管理器启动"的实例） */
function portInUse(host, port, timeout = 800) {
  return new Promise((resolve) => {
    const sock = createConnection({ host, port });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function health() {
  try {
    const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function statusSnapshot() {
  const pidFilePid = readPid();
  const info = await health();
  const running = info?.service === 'slizm-gateway';
  const startedAt = running && typeof info.startedAt === 'string' ? Date.parse(info.startedAt) : NaN;
  let sourceChanged = !Number.isFinite(startedAt);
  if (!sourceChanged) {
    const sourceFiles = readdirSync(join(ROOT, 'src'), { recursive: true }).filter((p) => p.endsWith('.js'));
    sourceChanged = sourceFiles.some((p) => statSync(join(ROOT, 'src', p)).mtimeMs > startedAt + 1000);
  }
  let web = { running: false, pid: null, port: null, url: null, stale: false };
  try {
    const { getWebStatus } = await import('../src/admin/lifecycle.js');
    web = await getWebStatus();
  } catch (error) {
    web.error = error.message;
  }
  return {
    gateway: {
      running,
      pid: running ? info.pid : null,
      pidFilePid,
      url: running ? BASE : null,
      activeRequests: running ? Number(info.activeRequests ?? 0) : 0,
      uptimeSec: running ? Number(info.uptimeSec ?? 0) : 0,
      startedAt: running ? info.startedAt ?? null : null,
      transport: running ? info.transport ?? null : null,
      sourceChanged: running ? sourceChanged : false,
    },
    web: {
      enabled: webEnabled(),
      running: Boolean(web.running),
      pid: web.pid ?? null,
      port: web.port ?? null,
      url: web.url ?? null,
      stale: Boolean(web.stale),
      ...(web.error ? { error: web.error } : {}),
    },
  };
}

const ARCHIVE = join(LOGS, 'archive');
const ROTATE_BYTES = 10 * 1024 * 1024;
const DEFAULT_LOG_RETENTION_DAYS = 30;
const DEFAULT_LOG_KEEP = 5;

/** 启动前轮转：超过 10MB 的日志移进 logs/archive/，每种只留最近 5 份 */
function rotateIfLarge(path) {
  try {
    if (!existsSync(path) || statSync(path).size < ROTATE_BYTES) return;
    mkdirSync(ARCHIVE, { recursive: true });
    const name = basename(path, '.log');
    renameSync(path, join(ARCHIVE, `${name}.${stamp()}.log`));
    const old = readdirSync(ARCHIVE).filter((f) => f.startsWith(`${name}.`)).sort().reverse().slice(5);
    for (const f of old) rmSync(join(ARCHIVE, f), { force: true });
    console.log(paint(C.dim, `  已轮转 ${basename(path)} → logs/archive/`));
  } catch (e) {
    console.log(paint(C.yellow, `日志轮转失败，不影响启动: ${e.message}`));
  }
}

function parseCleanupOptions(args) {
  const options = { days: DEFAULT_LOG_RETENTION_DAYS, keep: DEFAULT_LOG_KEEP, dryRun: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    const match = /^(--days|--keep)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`未知选项 ${cleanLogText(arg)}`);
    const key = match[1].slice(2);
    if (seen.has(key)) throw new Error(`${match[1]} 只能指定一次`);
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith('--') || !/^\d+$/.test(value)) {
      throw new Error(`${match[1]} 需要一个非负整数`);
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0 || number > 3650) {
      throw new Error(`${match[1]} 必须是 0..3650 的整数`);
    }
    options[key] = number;
    seen.add(key);
  }
  return options;
}

function cleanupLogFiles(args) {
  const options = parseCleanupOptions(args);
  const cutoff = Date.now() - options.days * 24 * 60 * 60 * 1000;
  const currentMonth = (() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  })();
  const candidates = [];

  if (existsSync(ARCHIVE)) {
    const archived = readdirSync(ARCHIVE)
      .filter((name) => /^gateway\.(?:out|err)\.\d{8}-\d{6}\.log$/.test(name))
      .map((name) => {
        const path = join(ARCHIVE, name);
        try {
          const info = statSync(path);
          return info.isFile() ? { name, path, mtimeMs: info.mtimeMs, kind: '归档日志' } : null;
        } catch { return null; }
      })
      .filter(Boolean);
    const byPrefix = new Map();
    for (const file of archived) {
      const prefix = file.name.startsWith('gateway.out.') ? 'gateway.out' : 'gateway.err';
      if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
      byPrefix.get(prefix).push(file);
    }
    for (const files of byPrefix.values()) {
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      candidates.push(...files.slice(options.keep).filter((file) => file.mtimeMs < cutoff));
    }
  }

  for (const name of readdirSync(LOGS)) {
    if (!/^usage-\d{4}-\d{2}\.jsonl$/.test(name) || name.includes(`-${currentMonth}.`)) continue;
    const path = join(LOGS, name);
    try {
      const info = statSync(path);
      if (info.isFile() && info.mtimeMs < cutoff) candidates.push({ name, path, mtimeMs: info.mtimeMs, kind: 'usage 账本' });
    } catch {}
  }

  const backupRoot = join(LOGS, 'config-backups');
  if (existsSync(backupRoot)) {
    const byBackupGroup = new Map();
    const walkBackups = (dir, prefix) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walkBackups(full, `${prefix}${entry.name}/`);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.bak')) continue;
        const m = /^(.+?)\.\d{4}-\d{2}-\d{2}T[^.]*(?:\.[a-f0-9]+)?\.bak$/i.exec(entry.name);
        if (!m) continue;
        try {
          const info = statSync(full);
          const groupKey = `${prefix}${m[1]}`;
          if (!byBackupGroup.has(groupKey)) byBackupGroup.set(groupKey, []);
          byBackupGroup.get(groupKey).push({ name: `config-backups/${prefix}${entry.name}`, path: full, mtimeMs: info.mtimeMs, kind: '配置备份' });
        } catch {}
      }
    };
    walkBackups(backupRoot, '');
    for (const files of byBackupGroup.values()) {
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      candidates.push(...files.slice(options.keep).filter((file) => file.mtimeMs < cutoff));
    }
  }

  let removedBytes = 0;
  for (const file of candidates) {
    const size = (() => { try { return statSync(file.path).size; } catch { return 0; } })();
    removedBytes += size;
    console.log(`${options.dryRun ? '将删除' : '已删除'} ${file.kind}: ${file.name} (${size} bytes)`);
    if (!options.dryRun) rmSync(file.path, { force: true });
  }
  console.log(options.dryRun
    ? `清理预览完成：${candidates.length} 个文件，${removedBytes} bytes；未修改磁盘。`
    : `日志清理完成：${candidates.length} 个文件，${removedBytes} bytes。`);
}

function cmdCleanLogs() {
  try { cleanupLogFiles(process.argv.slice(3)); }
  catch (error) { console.error(`日志清理参数错误：${error.message}`); process.exitCode = 1; }
}

async function cmdStart({ manageWeb = true, strictWeb = false } = {}) {
  const existing = readPid();
  if (existing) {
    const info = await health();
    if (info?.service === 'slizm-gateway' && info.pid === existing) {
      console.log(paint(C.yellow, `网关已在运行 (pid ${existing})`));
      await printStatus();
      if (!process.exitCode && manageWeb) await startManagementWeb({ strict: strictWeb });
      return;
    }
    if (info?.service === 'slizm-gateway') {
      console.log(paint(C.yellow, `网关已在运行 (pid ${info.pid})，但不是 pid 文件记录的进程。`));
      await printStatus();
      if (!process.exitCode && manageWeb) await startManagementWeb({ strict: strictWeb });
      return;
    }
    if (await portInUse(CONNECT_HOST, PORT)) {
      console.log(paint(C.red, `端口 ${PORT} 已被其他服务占用。`));
      process.exitCode = 1;
      return;
    }
    rmSync(PID_FILE, { force: true });
    console.log(paint(C.yellow, `已清理失效的 pid 文件 (${existing})，继续启动。`));
  }
  if (await portInUse(CONNECT_HOST, PORT)) {
    console.log(
      paint(C.red, `端口 ${PORT} 已被占用，但不是本管理器启动的进程。`),
    );
    const portLookup = process.platform === 'win32'
      ? `netstat -ano | findstr :${PORT}`
      : `lsof -nP -iTCP:${PORT} -sTCP:LISTEN`;
    console.log(paint(C.dim, `  先找出占用者: ${portLookup}`));
    process.exitCode = 1;
    return;
  }

  // 旧进程已经退出，没有人在写日志，这时轮转最安全
  rotateIfLarge(OUT_LOG);
  rotateIfLarge(ERR_LOG);
  const spawnedAt = Date.now();
  const out = openSync(OUT_LOG, 'a');
  const err = openSync(ERR_LOG, 'a');
  let child;
  try {
    child = spawn(process.execPath, [join(ROOT, 'src', 'server.js')], {
      cwd: ROOT, detached: true, stdio: ['ignore', out, err], windowsHide: true,
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  } finally {
    closeSync(out); closeSync(err);
  }
  child.unref();
  atomicWrite(PID_FILE, String(child.pid));

  // 等它真正开始监听，而不是盲目 sleep
  let up = null;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const info = await health();
    if (info?.service === 'slizm-gateway' && info.pid === child.pid) { up = info; break; }
    if (child.exitCode !== null) break;
  }

  if (!up) {
    if (child.exitCode === null) child.kill();
    if (readPid() === child.pid || child.exitCode !== null) rmSync(PID_FILE, { force: true });
    // 只展示这次启动产生的 stderr，别把 err.log 里以前的崩溃栈当成这次的失败原因
    const fresh = existsSync(ERR_LOG) && statSync(ERR_LOG).mtimeMs >= spawnedAt;
    console.log(paint(C.red, `启动失败，进程 ${child.pid} 没能就绪。${fresh ? '错误输出：' : 'err.log 没有新输出，out.log 末尾：'}`));
    console.log(paint(C.dim, tailLog(fresh ? ERR_LOG : OUT_LOG, 15)));
    process.exitCode = 1;
    return;
  }
  const cClaude = colorsEnabled() ? '\x1b[38;2;215;119;87m' : '';
  const cCodex = colorsEnabled() ? '\x1b[38;2;14;165;233m' : '';
  const cWhale = colorsEnabled() ? '\x1b[38;2;30;136;229m' : '';
  const cGemini = colorsEnabled() ? '\x1b[38;2;168;85;247m' : '';
  const cReset = colorsEnabled() ? '\x1b[0m' : '';
  // 启动横幅：橙色猫头（Claude 品牌色），耳朵/眼缝按列对齐，镜像轴在第 10.5 列；
  // 统一 padEnd(22) 后右侧信息列才对得齐
  const banner = [
    '    ▄█▄        ▄█▄',
    '   █████      █████',
    ' ▄██████████████████▄',
    ' ████  ████████  ████',
    ' █████████  █████████',
    ' ▀██████████████████▀',
  ].map((row) => `${cClaude}${row.padEnd(22)}${cReset}`);
  banner[0] += `  ${paint(C.green, `✓ 网关已启动 (pid ${child.pid})  ${BASE}`)}`;
  banner[1] += '  管理: node scripts/gw.js status · 日志: logs/gateway.out.log';
  banner[2] += `  Clients: ${cClaude}▗[•..•]▖${cReset} Claude · ${cCodex}◖⚆ᴥ⚆◗${cReset} Codex · ${cWhale}⬢[DSH]⬢${cReset} DeepSeek Harness · ${cWhale}~(· )><${cReset} DeepSeek · ${cGemini}▼(´ᴥ\`)▼${cReset} Gemini`;
  console.log(banner.join('\n'));
  if (manageWeb) await startManagementWeb({ strict: strictWeb });
}

async function startManagementWeb({ open = false, strict = false } = {}) {
  if (!webEnabled()) return null;
  try {
    const { ensureWeb } = await import('../src/admin/lifecycle.js');
    const web = await ensureWeb({ open });
    console.log(`  管理 Web: ${web.url}  ${web.started ? '已启动' : '运行中'}${open ? ' · 已打开浏览器' : ''}`);
    return web;
  } catch (error) {
    const message = `  网关已运行，但管理 Web 无法就绪：${error.message}`;
    console[strict ? 'error' : 'log'](paint(C.red, message));
    if (strict) process.exitCode = 1;
    return null;
  }
}

async function cmdUp() {
  const args = process.argv.slice(3);
  if (args.some((arg) => arg !== '--no-open') || args.length > 1) {
    console.error('用法: node scripts/gw.js up [--no-open]');
    process.exitCode = 1;
    return;
  }
  await cmdStart({ manageWeb: false });
  if (process.exitCode) return;
  if (!webEnabled()) {
    console.log(paint(C.yellow, 'GATEWAY_WEB_ENABLED=0，仅启动网关。'));
    return;
  }
  const web = await startManagementWeb({ open: !args.includes('--no-open'), strict: true });
  if (web) console.log(paint(C.green, `✓ 一键启动完成 · Web ${web.url}`));
}

async function cmdDown() {
  await cmdStop();
  if (process.exitCode) return;
  try {
    const { stopWeb } = await import('../src/admin/lifecycle.js');
    const stopped = await stopWeb();
    console.log(stopped ? '管理 Web 已停止。' : '管理 Web 本来就没在运行。');
  } catch (error) {
    console.error(`管理 Web 停止失败：${error.message}`);
    process.exitCode = 1;
  }
}

async function cmdWeb() {
  const args = process.argv.slice(3);
  if (args.some((arg) => !['--no-open', '--stop'].includes(arg)) || args.length > 1) {
    console.error('用法: node scripts/gw.js web [--no-open | --stop]');
    process.exitCode = 1;
    return;
  }
  try {
    const { ensureWeb, stopWeb } = await import('../src/admin/lifecycle.js');
    if (args.includes('--stop')) {
      console.log(await stopWeb() ? '管理 Web 已停止，网关不受影响。' : '管理 Web 未运行。');
      return;
    }
    const shouldOpen = !args.includes("--no-open");
    const web = await ensureWeb({ open: shouldOpen });
    const hint = shouldOpen
      ? "后台常驻运行，关闭网页不影响服务；可随时重新访问此地址"
      : "后台常驻运行，关闭终端或网页均不影响服务；可随时在浏览器打开访问";
    console.log("管理 Web: " + web.url + "（" + hint + "）");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function cmdOpen() {
  if (process.argv.length > 3) {
    console.error('用法: node scripts/gw.js open');
    process.exitCode = 1;
    return;
  }
  try {
    const { ensureWeb } = await import('../src/admin/lifecycle.js');
    const web = await ensureWeb({ open: true });
    console.log(`管理 Web 已打开：${web.url}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

function stopTree(pid) {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return false;
    }
  }
  return true;
}

async function cmdStop() {
  const pid = readPid();
  if (!pid) {
    if (existsSync(PID_FILE)) rmSync(PID_FILE, { force: true });
    if (await portInUse(CONNECT_HOST, PORT)) {
      console.log(
        paint(C.yellow, `没有记录在案的 pid，但端口 ${PORT} 仍在监听（可能是别的方式启动的）。`),
      );
      const stopLookup = process.platform === 'win32'
        ? `netstat -ano | findstr :${PORT}  然后 taskkill /PID <pid> /F`
        : `lsof -nP -iTCP:${PORT} -sTCP:LISTEN  然后 kill <pid>`;
      console.log(paint(C.dim, `  ${stopLookup}`));
      return;
    }
    console.log(paint(C.dim, '网关本来就没在运行。'));
    return;
  }
  const info = await health();
  if (info?.service !== 'slizm-gateway' || info.pid !== pid) {
    console.log(paint(C.red, `拒绝停止：无法验证 pid ${pid} 属于当前网关。请检查进程命令行，旧版进程需手动停止。`));
    process.exitCode = 1;
    return;
  }
  if (info.activeRequests > 0) {
    console.log(paint(C.red, `网关仍有 ${info.activeRequests} 个在途请求，请结束后再停止。`));
    process.exitCode = 1;
    return;
  }
  const ok = stopTree(pid);
  if (ok) {
    rmSync(PID_FILE, { force: true });
    console.log(paint(C.green, `✓ 已停止 (pid ${pid})`));
  } else {
    process.exitCode = 1;
    console.log(paint(C.red, `停止失败，保留 pid ${pid} 供后续排查`));
  }
}

async function cmdRestart() {
  const args = process.argv.slice(3);
  if (args.some((arg) => arg !== '--all') || args.length > 1) {
    console.error('用法: node scripts/gw.js restart [--all]');
    process.exitCode = 1;
    return;
  }
  const restartWeb = args.includes('--all');
  await cmdStop();
  if (process.exitCode) return;
  if (restartWeb) {
    try {
      const { stopWeb } = await import('../src/admin/lifecycle.js');
      await stopWeb();
    } catch (error) {
      console.error(`管理 Web 停止失败：${error.message}`);
      process.exitCode = 1;
      return;
    }
  }
  for (let n = 0; n < 40 && await portInUse(CONNECT_HOST, PORT); n++) await new Promise((r) => setTimeout(r, 100));
  await cmdStart({ strictWeb: restartWeb });
}

async function printStatus({ json = false } = {}) {
  const snapshot = await statusSnapshot();
  if (json) {
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }
  const info = snapshot.gateway.running ? await health() : null;
  const pid = snapshot.gateway.pidFilePid;
  const line = '─'.repeat(64);
  console.log(line);
  if (!info) {
    console.log(`  状态: ${paint(C.red, '未运行')}${pid ? paint(C.dim, ` (pid ${pid} 存在但 /health 不通)`) : ''}`);
    console.log(line);
    process.exitCode = 1;
    return;
  }
  console.log(`  状态: ${paint(C.green, '运行中')}  pid ${pid ?? '未知'}  已运行 ${info.uptimeSec}s`);
  console.log(`  地址: ${BASE}`);
  console.log(`  传输: ${info.transport ?? '旧版（无版本标记）'}`);
  if (snapshot.gateway.sourceChanged) console.log(paint(C.yellow, '  ⚠ 源码可能比运行进程更新，请在请求完成后重启网关。'));
  console.log(`  管理 Web: ${snapshot.web.running ? paint(C.green, '运行中') : paint(C.red, '未运行')}${snapshot.web.url ? `  ${snapshot.web.url}` : ''}${snapshot.web.stale ? paint(C.yellow, ' (状态文件已过期)') : ''}`);
  console.log(line);
  console.log('  模型路由:');
  for (const [alias, target] of Object.entries(info.routes ?? {})) {
    console.log(`    ${alias.padEnd(10)} -> ${target}`);
  }
  console.log(line);
  console.log('  provider:');
  for (const p of info.providers ?? []) {
    console.log(`    ${String(p.name).padEnd(12)} ${String(p.apiType).padEnd(10)} ${p.baseUrl}`);
  }
  console.log(line);
}

async function cmdStatus() {
  const args = process.argv.slice(3);
  if (args.some((arg) => arg !== '--json') || args.length > 1) {
    console.error('用法: node scripts/gw.js status [--json]');
    process.exitCode = 1;
    return;
  }
  await printStatus({ json: args.includes('--json') });
}

const PROBLEM = / ✗ | ⚠ | ↻ | 异常: | 上游错误 | 流式失败| 上游抖动/;
const LINE_COLORS = [
  [/ ✗ | 异常: | 上游错误 | 流式失败/, C.red],
  [/ ⚠ | ↻ | 上游抖动/, C.yellow],
  [/ ⊘ | 客户端已断开/, C.dim],
  [/ ← /, C.green],
  [/ → /, C.cyan],
];
const isProblemLine = (line) => PROBLEM.test(line);

/** 旧日志的时间是 UTC ISO（2026-09-24T19:56:51.981Z），显示时统一换成本地时间 */
function localTime(line) {
  const m = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]/.exec(line);
  if (!m) return line;
  const d = new Date(m[1]);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `[${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}]${line.slice(m[0].length)}`;
}

// 展示层不修改磁盘日志；原始模式明确跳过格式转换。
const cleanLogText = (text) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\t/g, '    ');
function logPaint(color, text) {
  return colorsEnabled() ? paint(color, text) : text;
}
function logStyle(styles, text) {
  return colorsEnabled() ? `${styles}${text}${C.reset}` : text;
}

function parseLogOptions(args) {
  const options = { n: 40, width: Math.max(40, Math.min(240, process.stdout.columns || 120)), mode: 'compact', follow: false, errors: false, history: false };
  let hasCount = false;
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^\d+$/.test(arg)) {
      if (hasCount || !Number.isSafeInteger(Number(arg)) || Number(arg) < 1 || Number(arg) > 10000) throw new Error('行数必须是 1..10000 的整数，且只能指定一次');
      options.n = Number(arg); hasCount = true; continue;
    }
    if (['-f', '--follow'].includes(arg)) { options.follow = true; continue; }
    if (['-e', '--errors'].includes(arg)) { options.errors = true; continue; }
    if (arg === '--history') { options.history = true; continue; }
    if (['--detail', '--raw'].includes(arg)) {
      if (options.mode !== 'compact' && options.mode !== arg.slice(2)) throw new Error('--detail 与 --raw 不能同时使用');
      options.mode = arg.slice(2); continue;
    }
    const match = /^(--id|--route|--width)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`未知选项 ${cleanLogText(arg)}`);
    const key = match[1].slice(2);
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith('--') || seen.has(key)) throw new Error(`${match[1]} 需要一个非空值，且只能指定一次`);
    seen.add(key);
    if (key === 'id') {
      if (!/^(?:gw_)?[a-f0-9]{8}$/i.test(value)) throw new Error('--id 需要 gw_ 加 8 位十六进制 ID，或其 8 位简写');
      options.id = 'gw_' + value.replace(/^gw_/i, '').toLowerCase();
    } else if (key === 'width') {
      if (!/^\d+$/.test(value) || Number(value) < 40 || Number(value) > 240) throw new Error('--width 必须是 40..240 的整数');
      options.width = Number(value);
    } else {
      if (/\s|[\x00-\x1f\x7f-\x9f]/.test(value)) throw new Error('--route 不允许空白或控制字符');
      options.route = value;
    }
  }
  if (options.mode === 'raw' && options.history) throw new Error('--raw 仅输出 stdout，不能与 --history 同用');
  return options;
}

function parseLogLine(raw) {
  const line = localTime(cleanLogText(raw));
  const match = /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3})\](?: \[(gw_[a-f0-9]{8})\])? (.*)$/i.exec(line);
  const body = match?.[4] ?? line;
  const event = /^([→←✗⚠↻⊘]) (\S+)(?: (.*))?$/.exec(body);
  const detail = (event?.[3] ?? '').replace(/^· /, '');
  const firstToken = /^\S+/.exec(detail)?.[0];
  const alias = ['messages', 'responses', 'gemini'].includes(event?.[2]) && firstToken && firstToken !== '⇒' ? firstToken : event?.[2];
  return { line, date: match?.[1], time: match?.[2], id: match?.[3]?.toLowerCase(), body, icon: event?.[1], route: event?.[2], alias, detail };
}
function splitClientIcon(detail) {
  const source = detail ?? '';
  const match = CLIENT_BADGE_RE.exec(source);
  if (!match) return { mascot: CLIENT_MASCOTS.unknown, detail: source };
  const key = CLIENT_BADGE_KEYS.get(match[1]) ?? 'unknown';
  return {
    mascot: CLIENT_MASCOTS[key],
    detail: source.slice(0, match.index) + source.slice(match.index + match[0].length),
  };
}
function matchesLog(raw, options) {
  const entry = parseLogLine(raw);
  return (!options.errors || isProblemLine(entry.line))
    && (!options.id || entry.id === options.id)
    && (!options.route || entry.route === options.route || entry.alias === options.route);
}

const logSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function charWidth(text) {
  if (/^\p{Mark}+$/u.test(text)) return 0;
  if (/\p{Extended_Pictographic}/u.test(text) && !/^[←→✓✗⚠↻⊘]$/u.test(text)) return 2;
  const cp = text.codePointAt(0);
  return cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || cp >= 0x20000) ? 2 : 1;
}
function logWidth(text) { return [...logSegments.segment(text)].reduce((n, { segment }) => n + charWidth(segment), 0); }
const MASCOT_COLUMN_WIDTH = Math.max(...Object.values(CLIENT_MASCOTS).map(({ badge }) => logWidth(badge)));
const API_COLUMN_WIDTH = 12;
function logPad(text, width) { return text + ' '.repeat(Math.max(0, width - logWidth(text))); }
function centerPad(text, width) {
  const extra = Math.max(0, width - logWidth(text));
  const left = Math.floor(extra / 2);
  return ' '.repeat(left) + text + ' '.repeat(extra - left);
}
function wrapLog(text, width) {
  const lines = []; let line = '';
  // 指标标签和数值保持在一起，避免“费用”与金额分到两行。
  for (const token of text.match(/(?:\S+\s+⇒\s+\S+|⇒\s+\S+)\s*|(?:首字节|共|输入|缓存读|缓存写|输出|费用)\s+\S+\s*|\S+\s*|\s+/gu) ?? []) {
    if (line && logWidth(line + token.trimEnd()) > width) {
      lines.push(line.trimEnd()); line = '';
    }
    for (const { segment } of logSegments.segment(token)) {
      if (logWidth(line) + charWidth(segment) > width) {
        lines.push(line.trimEnd()); line = '';
      }
      if (line || segment.trim()) line += segment;
    }
  }
  if (line || !lines.length) lines.push(line.trimEnd());
  return lines;
}
function formatLogLine(raw) {
  const { line } = parseLogLine(raw);
  const color = LINE_COLORS.find(([re]) => re.test(line))?.[1];
  const m = /^(\[[^\]]*\](?: \[gw_[^\]]*\])?)(.*)$/.exec(line);
  if (!m) return color ? logPaint(color, line) : line;
  return logPaint(C.dim, m[1]) + (color ? logPaint(color, m[2]) : m[2]);
}

function highlightModelIdentity(text) {
  const match = /^(?:(\S+)\s+⇒\s+)?(⇒\s+)?(\S+)(?=\s|$)/u.exec(text);
  if (!match || (!match[2] && !text.includes(' ⇒ '))) return { prefix: '', rest: text };
  const requested = match[1];
  const target = match[3];
  const prefix = requested
    ? `${logStyle(`${C.cyan}${C.bold}`, requested)} ${logPaint(C.dim, '⇒')} ${logStyle(`${C.magenta}${C.bold}`, target)}`
    : `${logPaint(C.dim, '⇒')} ${logStyle(`${C.magenta}${C.bold}`, target)}`;
  return { prefix, rest: text.slice(match[0].length) };
}

// 紧凑视图里把用户最常查的指标从长详情中提出来；不改变源日志文本。
function highlightLogDetail(text, stateColor, isFirstDetailLine) {
  if (!text) return text;
  const model = isFirstDetailLine ? highlightModelIdentity(text) : { prefix: '', rest: text };
  text = model.rest;
  const requested = isFirstDetailLine && !model.prefix ? /^(\S+)(?=\s|$)/u.exec(text) : null;
  const requestedPrefix = requested ? logStyle(`${C.cyan}${C.bold}`, requested[1]) : '';
  if (requested) text = text.slice(requested[0].length);
  if (stateColor === C.red || stateColor === C.yellow && /错误|未收尾|上游|HTTP \d{3}/.test(text)) {
    return model.prefix + requestedPrefix + logPaint(stateColor, text);
  }
  const metric = /(?:首字节|共)\s+[^ ·]+|(?:输入|缓存读|缓存写|输出)\s+[^ ·]+|费用\s+(?:\$|未配置)[^ ·]*/gu;
  let result = '';
  let last = 0;
  for (const match of text.matchAll(metric)) {
    result += text.slice(last, match.index);
    const color = /费用/.test(match[0])
      ? C.yellow
      : /(?:首字节|共)/.test(match[0])
        ? C.cyan
        : /输入/.test(match[0])
          ? C.blue
          : /缓存读|缓存写/.test(match[0])
            ? C.magenta
            : C.green;
    result += logPaint(color, match[0]);
    last = match.index + match[0].length;
  }
  return model.prefix + requestedPrefix + result + text.slice(last);
}
function createLogRenderer(options) {
  let date;
  const states = { '→': ['开始', C.cyan], '←': ['成功', C.green], '✗': ['失败', C.red], '⚠': ['警告', C.yellow], '↻': ['重试', C.yellow], '⊘': ['取消', C.dim] };
  return (raw) => {
    if (options.mode === 'raw') return raw;
    if (options.mode === 'detail') return formatLogLine(raw);
    const entry = parseLogLine(raw);
    // 旧格式、启动信息和未知记录保留正文，不强行推断请求结果。
    if (!entry.id || !states[entry.icon]) return wrapLog(entry.line, options.width).join('\n');
    const [name, color] = states[entry.icon];
    const prefix = entry.date !== date ? logPaint(C.dim, `── ${entry.date} ──`) + '\n' : '';
    date = entry.date;
    const state = entry.icon + ' ' + name;
    const client = splitClientIcon(entry.detail);
    if (options.width < 100) {
      const head = `${entry.time}  ${state}`;
      // Keep the compact layout stable while coloring the mascot independently:
      // API -> mascot -> request id. Long API names wrap before the fixed suffix.
      const suffixWidth = 3 + MASCOT_COLUMN_WIDTH + 2 + 8;
      const routeWidth = Math.max(1, options.width - 2 - suffixWidth);
      const routes = wrapLog(entry.route, routeWidth);
      const routeLines = routes.map((part, index) => {
        if (index > 0) return '  ' + logStyle(`${C.cyan}${C.bold}`, part);
        return '  '
          + logStyle(`${C.cyan}${C.bold}`, logPad(part, routeWidth))
          + '  '
           + logPaint(client.mascot.color, centerPad(client.mascot.badge, MASCOT_COLUMN_WIDTH))
          + '  '
          + logPaint(C.dim, entry.id.slice(3));
      });
      return prefix + logPaint(color, head) + '\n' + routeLines.join('\n') + (client.detail ? '\n' + wrapLog(client.detail, options.width - 2).map((part, idx) => '  ' + highlightLogDetail(part, color, idx === 0)).join('\n') : '');
    }
    const routes = wrapLog(entry.route, API_COLUMN_WIDTH);
    const details = wrapLog(client.detail, options.width - (36 + API_COLUMN_WIDTH + MASCOT_COLUMN_WIDTH));
    const rows = [];
    for (let i = 0; i < Math.max(routes.length, details.length); i++) {
      const detail = details[i] ?? '';
       const mascot = i ? '' : client.mascot.badge;
       rows.push(logPaint(C.dim, logPad(i ? '' : entry.time, 12)) + '  ' + logPaint(color, logPad(i ? '' : state, 6)) + '  ' + logStyle(`${C.cyan}${C.bold}`, logPad(routes[i] ?? '', API_COLUMN_WIDTH)) + '  ' + logPaint(client.mascot.color, centerPad(mascot, MASCOT_COLUMN_WIDTH)) + '  ' + logPaint(C.dim, logPad(i ? '' : entry.id.slice(3), 8)) + '  ' + highlightLogDetail(detail, color, i === 0));
    }
    return prefix + rows.join('\n');
  };
}

/** 只读文件末尾（默认 2MB）：日志再大，gw.js logs 也不用整份读进内存 */
function readTail(path, maxBytes = 2 * 1024 * 1024, end = statSync(path).size, decoder) {
  const start = Math.max(0, end - maxBytes);
  const buf = Buffer.alloc(end - start);
  const fd = openSync(path, 'r');
  let length = 0;
  try {
    while (length < buf.length) {
      const count = readSync(fd, buf, length, buf.length - length, start + length);
      if (!count) break;
      length += count;
    }
  } finally { closeSync(fd); }
  const bytes = buf.subarray(0, length);
  const text = decoder ? decoder.write(bytes) : bytes.toString('utf8');
  return start > 0 ? (text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '') : text;
}

function tailLog(path, n = 40, format = false, filter = undefined) {
  if (!existsSync(path)) return '(暂无日志)';
  let lines = readTail(path).split(/\r?\n/).filter(Boolean);
  if (filter) lines = lines.filter(filter);
  const selected = lines.slice(-n);
  return format ? selected.map(formatLogLine).join('\n') : selected.join('\n');
}

/** 持续输出新写入的行，Ctrl+C 退出。轮询文件大小，在 Windows 上比 fs.watch 可靠 */
async function followLog(path, options, render, offset, decoder, pending) {
  if (options.mode !== 'raw') console.log(logPaint(C.dim, '── 持续跟随新日志（stdout），Ctrl+C 退出 ──'));
  for (;;) {
    await new Promise((r) => setTimeout(r, 500));
    let size;
    try { size = statSync(path).size; } catch { continue; }
    if (size < offset) {
      offset = 0; pending = ''; decoder = new StringDecoder('utf8');
      if (options.mode !== 'raw') console.log(logPaint(C.dim, '── 日志已截短，从文件开头继续 ──'));
    }
    if (size === offset) continue;
    const buf = Buffer.alloc(Math.min(size - offset, 256 * 1024));
    let count;
    try {
      const fd = openSync(path, 'r');
      try { count = readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
    } catch { continue; }
    offset += count;
    const lines = (pending + decoder.write(buf.subarray(0, count))).split(/\r?\n/);
    pending = lines.pop() ?? '';
    for (const line of lines) if (line && matchesLog(line, options)) console.log(render(line));
  }
}

async function cmdLogs() {
  let options;
  try { options = parseLogOptions(process.argv.slice(3)); } catch (e) {
    console.error(`日志参数错误：${e.message}`);
    process.exitCode = 1; return;
  }
  const follow = options.follow;
  const filter = (line) => matchesLog(line, options);
  const render = createLogRenderer(options);
  const offset = existsSync(OUT_LOG) ? statSync(OUT_LOG).size : 0;
  const decoder = new StringDecoder('utf8');
  const initial = offset ? readTail(OUT_LOG, 2 * 1024 * 1024, offset, decoder) : '';
  const lines = initial.split(/\r?\n/);
  const pending = follow ? lines.pop() ?? '' : '';
  const selected = lines.filter((line) => line && filter(line)).slice(-options.n);
  if (options.mode !== 'raw') {
    const mode = options.mode === 'detail' ? '详细' : options.width < 100 ? '紧凑 · 窄屏' : '紧凑';
    console.log(logPaint(C.dim, wrapLog(`── 请求日志 · ${mode} · 最近 ${options.n} 条（末尾 2MB）──`, options.width).join('\n')));
    if (options.id || options.route || options.errors) console.log(logPaint(C.dim, wrapLog(`筛选：${[options.id, options.route, options.errors ? '异常 / 警告 / 重试' : ''].filter(Boolean).join(' · ')}`, options.width).join('\n')));
    if (options.mode === 'compact') console.log(logPaint(C.dim, options.width < 100
      ? wrapLog('时间 / 状态 / API / mascot / 请求 ID / 详情', options.width).join('\n')
      : `${logPad('时间', 12)}  ${logPad('状态', 6)}  ${logPad('API', API_COLUMN_WIDTH)}  ${centerPad('mascot', MASCOT_COLUMN_WIDTH)}  ${logPad('请求 ID', 8)}  详情`));
    if (!selected.length) console.log('(没有匹配的日志)');
  }
  for (const line of selected) console.log(render(line));
  if (options.mode !== 'raw' && existsSync(ERR_LOG) && statSync(ERR_LOG).size > 0) {
    const includeHistory = options.history;
    const info = await health();
    const startedMs = info?.service === 'slizm-gateway' && Number.isInteger(info.pid) && info.pid > 0 && typeof info.startedAt === 'string'
      ? Date.parse(info.startedAt) : NaN;
    const written = statSync(ERR_LOG).mtime;
    const lines = cleanLogText(readTail(ERR_LOG)).split(/\r?\n/).filter(Boolean);
    // 记录首行支持 UTC / 本地时间；后续无时间戳的栈行随整条记录保留。
    const firstCurrent = Number.isFinite(startedMs) ? lines.findIndex((line) => {
      const match = /^\[(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}\.\d{3}Z| \d{2}:\d{2}:\d{2}\.\d{3}))\]/.exec(line);
      return match !== null && Date.parse(match[1].replace(' ', 'T')) >= startedMs;
    }) : -1;
    const stale = Number.isFinite(startedMs) && firstCurrent < 0 && written.getTime() < startedMs;
    if (lines.length && stale && !includeHistory) {
      console.log(logPaint(C.dim, '── 已折叠历史错误日志；查看旧栈：node scripts/gw.js logs --history ──'));
    } else if (lines.length) {
      const selected = !includeHistory && firstCurrent >= 0 ? lines.slice(firstCurrent) : lines;
      const label = includeHistory
        ? (stale ? '历史记录' : '含历史记录')
        : firstCurrent >= 0 ? `当前进程 pid ${info.pid}` : '无法确认错误所属进程，保留错误线索';
      console.log(logPaint(stale ? C.dim : C.yellow, `\n── logs/gateway.err.log · 进程级（不参与请求筛选） · ${label}（最后写入 ${written.toLocaleString()}）──`));
      console.log(selected.slice(-20).map(localTime).join('\n'));
    }
  }
  if (follow) await followLog(OUT_LOG, options, render, offset, decoder, pending);
}

async function cmdTokens() {
  // 报表逻辑在 usage-report.js：读 logs/usage-YYYY-MM.jsonl 账本，网关没在跑也能看历史用量
  const { printUsageReport } = await import('./usage-report.js');
  let token = 'sk-local-gateway';
  let pricing;
  let providers;
  try {
    const cfg = loadConfig();
    token = cfg.server.clientToken;
    pricing = cfg.pricing;
    providers = cfg.providers;
  } catch {}
  await printUsageReport({ args: process.argv.slice(3), base: BASE, token, pricing, providers });
}

function cmdTest() {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'selftest.js')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

// ── settings.json 模式切换 ──────────────────────────────────────────────
// Claude Code 的 env 只在启动时读一次，所以"换配置"必须配合重启 Claude Code。
// 直接手改/手改名很容易留下一个半残的 settings.json，导致 Claude Code 起不来。
// 这里做成事务：先备份 → 校验两份 JSON → 原子替换 → 报告结果。
const CLAUDE_DIR = resolve(readEnvValue('CLAUDE_CONFIG_DIR', join(homedir(), '.claude')));
const SETTINGS_ACTIVE = join(CLAUDE_DIR, 'settings.json');
const SETTINGS_GATEWAY = join(CLAUDE_DIR, 'settings.json_gateway');

/** 从 settings.json 里读出 ANTHROPIC_BASE_URL，用来判断当前是哪种模式 */
function readMode(path) {
  if (!existsSync(path)) return { kind: 'missing' };
  let json;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return { kind: 'invalid', error: e.message };
  }
  const base = json.env?.ANTHROPIC_BASE_URL ?? '';
  if (base) {
    let url;
    try { url = new URL(base); } catch { return { kind: 'invalid', error: 'ANTHROPIC_BASE_URL 不是有效 URL' }; }
    if (!['http:', 'https:'].includes(url.protocol)) return { kind: 'invalid', error: '不支持的 URL 协议' };
    if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return { kind: 'gateway', base, json };
    return { kind: 'direct', base, json };
  }
  return { kind: 'unknown', base, json };
}

async function cmdMode() {
  const want = (process.argv[3] ?? '').toLowerCase();
  const active = readMode(SETTINGS_ACTIVE);
  const stashed = readMode(SETTINGS_GATEWAY);

  const label = (m) =>
    m.kind === 'gateway'
      ? paint(C.green, '网关模式')
      : m.kind === 'direct'
        ? paint(C.cyan, '直连模式')
        : paint(C.red, `无法识别 (${m.kind})`);

  if (!want || want === 'status') {
    const line = '─'.repeat(64);
    console.log(line);
    console.log(`  settings.json           ${label(active)}  ${paint(C.dim, active.base ?? '')}`);
    console.log(`  settings.json_gateway   ${label(stashed)}  ${paint(C.dim, stashed.base ?? '')}`);
    console.log(line);
    console.log(paint(C.dim, '  切换: node scripts/gw.js mode gateway'));
    console.log(paint(C.dim, '        node scripts/gw.js mode direct'));
    console.log(paint(C.dim, '  切换后必须重启 Claude Code —— env 只在启动时读一次。'));
    return;
  }

  if (want !== 'gateway' && want !== 'direct') {
    console.log(paint(C.red, `未知模式: ${want}（可选 gateway | direct）`));
    process.exitCode = 1;
    return;
  }

  if (active.kind === want) {
    console.log(paint(C.yellow, `已经是${want === 'gateway' ? '网关' : '直连'}模式，无需切换。`));
    return;
  }

  // 要切到的那份配置必须真实可用，否则切过去就是把自己锁在门外。
  if (!existsSync(SETTINGS_GATEWAY) && want === 'gateway') {
    console.log(paint(C.red, `找不到 ${SETTINGS_GATEWAY}，无法切到网关模式。`));
    process.exitCode = 1;
    return;
  }
  if (active.kind === 'invalid' || active.kind === 'missing' || (want === 'gateway' && stashed.kind !== 'gateway')) {
    console.log(paint(C.red, '拒绝切换：当前配置无效，或目标文件不是有效网关配置。'));
    process.exitCode = 1;
    return;
  }

  if (want === 'gateway') {
    // 当前 active 是直连版：把它留成备份，再用网关版覆盖。
    const backup = `${SETTINGS_ACTIVE}.direct-backup-${stamp()}`;
    writeFileSync(backup, readFileSync(SETTINGS_ACTIVE), { flag: 'wx', mode: 0o600 });
    atomicWrite(SETTINGS_ACTIVE, readFileSync(SETTINGS_GATEWAY));
    console.log(paint(C.green, '✓ 已切到网关模式'));
    console.log(paint(C.dim, `  原直连配置备份: ${basename(backup)}`));
  } else {
    // 切回直连：找最近一次直连备份；没有就把当前网关版另存，并明确告知。
    const backups = readdirSync(CLAUDE_DIR)
      .filter((f) => f.startsWith('settings.json.direct-backup-'))
      .sort()
      .reverse();
    if (!backups.length) {
      console.log(
        paint(C.red, '没有找到直连配置的备份。请手动把 settings.json 改回直连（API key 不在网关配置里）。'),
      );
      process.exitCode = 1;
      return;
    }
    const backup = backups.find((name) => readMode(join(CLAUDE_DIR, name)).kind === 'direct');
    if (!backup) {
      console.log(paint(C.red, '没有有效的直连备份，未修改当前配置。'));
      process.exitCode = 1;
      return;
    }
    if (active.kind === 'gateway') atomicWrite(SETTINGS_GATEWAY, readFileSync(SETTINGS_ACTIVE));
    atomicWrite(SETTINGS_ACTIVE, readFileSync(join(CLAUDE_DIR, backup)));
    console.log(paint(C.green, `✓ 已切回直连模式（用备份 ${backup}）`));
  }

  // 切完立刻校验，确保没有写出一个坏文件。
  const after = readMode(SETTINGS_ACTIVE);
  console.log(
    `  当前: ${label(after)}  ${paint(C.dim, after.base ?? '')}`,
  );
  console.log('');
  console.log(paint(C.yellow, '  ⚠ 必须重启 Claude Code 才会生效（env 只在启动时读取一次）。'));
  if (want === 'gateway') {
    const up = await health();
    console.log(
      up
        ? paint(C.green, `  ✓ 网关正在运行，重启后即可用 (${BASE})`)
        : paint(C.red, `  ✗ 网关没在运行！先执行: node scripts/gw.js start`),
    );
  }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function cmdHealth() {
  const info = await health();
  if (!info) {
    console.log(paint(C.red, '不可达'));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(info, null, 2));
}

const MACOS_LAUNCH_AGENT_LABEL = 'com.slizm.gateway';

function resolveAutostartTarget() {
  const override = env('GATEWAY_AUTOSTART_DIR');
  if (process.platform === 'darwin') {
    const dir = override ? resolve(override) : join(homedir(), 'Library', 'LaunchAgents');
    return { kind: 'darwin-launchd', dir, filePath: join(dir, `${MACOS_LAUNCH_AGENT_LABEL}.plist`) };
  }
  if (process.platform === 'win32' || override) {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    const dir = override ? resolve(override) : join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    return { kind: 'win32-vbs', dir, filePath: join(dir, 'SlizmGateway.vbs') };
  }
  return null;
}

function vbsEscape(value) {
  return String(value).replace(/"/g, '""');
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildAutostartVbs(rootDir, nodePath) {
  const safeRoot = vbsEscape(rootDir);
  const safeNode = vbsEscape(nodePath);
  return [
    "' Slizm Gateway background autostart (generated by scripts/gw.js autostart on).",
    "' Starts both gateway and management Web detached without opening a browser or console window.",
    'Option Explicit',
    'Dim shell, fso, root, logDir, logPath, nodeExe, inner',
    'Set shell = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `root = "${safeRoot}"`,
    `nodeExe = "${safeNode}"`,
    'If Not fso.FolderExists(root) Then WScript.Quit 0',
    'If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"',
    'logDir = fso.BuildPath(root, "logs")',
    'If Not fso.FolderExists(logDir) Then fso.CreateFolder logDir',
    'logPath = fso.BuildPath(logDir, "autostart.log")',
    'shell.CurrentDirectory = root',
    'inner = """" & nodeExe & """ """ & fso.BuildPath(root, "scripts\\gw.js") & """ up --no-open > """ & logPath & """ 2>&1"',
    'shell.Run """" & shell.ExpandEnvironmentStrings("%ComSpec%") & """ /d /s /c """ & inner & """", 0, True',
    '',
  ].join('\r\n');
}

function buildAutostartPlist(rootDir, nodePath) {
  const gwScript = join(rootDir, 'scripts', 'gw.js');
  const logPath = join(rootDir, 'logs', 'autostart.log');
  const pathParts = [...new Set([
    dirname(nodePath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter(Boolean))];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(MACOS_LAUNCH_AGENT_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(nodePath)}</string>`,
    `    <string>${xmlEscape(gwScript)}</string>`,
    '    <string>up</string>',
    '    <string>--no-open</string>',
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(rootDir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xmlEscape(pathParts.join(':'))}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>AbandonProcessGroup</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

async function cmdAutostart() {
  const args = process.argv.slice(3);
  const action = (args[0] ?? 'status').toLowerCase();
  if (args.length > 1 || !['on', 'off', 'status'].includes(action)) {
    console.error('用法: node scripts/gw.js autostart [on | off | status]');
    process.exitCode = 1;
    return;
  }
  const target = resolveAutostartTarget();
  if (!target) {
    console.error('当前平台暂不支持内置开机自启（可配合系统计划任务或 systemd 执行 `node scripts/gw.js up --no-open`）。');
    process.exitCode = 1;
    return;
  }
  const { kind, dir, filePath } = target;
  const label = kind === 'darwin-launchd' ? 'LaunchAgent 配置' : '启动脚本';
  if (action === 'status') {
    const enabled = existsSync(filePath);
    const content = enabled ? readFileSync(filePath, 'utf8') : '';
    const expectedMarker = kind === 'darwin-launchd'
      ? `<string>${xmlEscape(ROOT)}</string>`
      : `root = "${vbsEscape(ROOT)}"`;
    const matchesRoot = enabled && content.includes(expectedMarker);
    console.log(`  开机自启: ${enabled ? paint(C.green, '已开启') : paint(C.dim, '未开启')}`);
    console.log(`  ${label}: ${filePath}`);
    if (enabled && !matchesRoot) {
      console.log(paint(C.yellow, `  ⚠ ${label}指向其他目录，建议重新执行 \`node scripts/gw.js autostart on\` 更新。`));
    }
    return;
  }
  if (action === 'on') {
    mkdirSync(dir, { recursive: true });
    mkdirSync(LOGS, { recursive: true });
    const content = kind === 'darwin-launchd'
      ? buildAutostartPlist(ROOT, process.execPath)
      : buildAutostartVbs(ROOT, process.execPath);
    atomicWrite(filePath, content);
    console.log(paint(C.green, '✓ 已开启开机后台自启（登录后静默启动网关与管理 Web，不弹终端与浏览器）'));
    console.log(paint(C.dim, `  ${label}: ${filePath}`));
    return;
  }
  if (!existsSync(filePath)) {
    console.log(paint(C.dim, '开机自启本来就未开启。'));
    return;
  }
  rmSync(filePath, { force: true });
  console.log(paint(C.green, '✓ 已关闭开机自启'));
}

function cmdHelp() {
  const logHint = existsSync(OUT_LOG)
    ? ` (最后写入 ${statSync(OUT_LOG).mtime.toLocaleString()})`
    : '';
  console.log(`
  网关管理 — ${paint(C.cyan, BASE)}

    node scripts/gw.js up         一键启动网关 + Web（默认打开管理页）
    node scripts/gw.js up --no-open  一键启动但不打开浏览器
    node scripts/gw.js down       停止网关 + Web
    node scripts/gw.js open       打开（必要时启动）管理 Web
    node scripts/gw.js autostart [on|off|status]  开机静默后台自启（网关 + Web）
    node scripts/gw.js start      后台启动（幂等，已在跑则只报告）
    node scripts/gw.js stop       停止
    node scripts/gw.js restart    仅重启网关
    node scripts/gw.js restart --all  重启网关 + Web
    node scripts/gw.js status     状态 + 路由表
    node scripts/gw.js status --json  供控制面板读取的机器状态
    node scripts/gw.js web        打开本地管理 Web（自动登录）
    node scripts/gw.js web --no-open   仅启动管理 Web
    node scripts/gw.js web --stop      仅停止管理 Web
    node scripts/gw.js tokens [today|12h|7d|all]   各站点 tokens / USD 消耗，默认今天（别名 usage）
      --provider 名称 --by model|route|provider --table   筛选站点、分组与明细
    node scripts/gw.js health     原始 /health JSON
    node scripts/gw.js logs [n] [-e] [-f]   紧凑视图，默认 40 条匹配行；-e 异常，-f 跟随 stdout${logHint}
    node scripts/gw.js logs --id <ID>       精确筛选请求，支持 gw_ 前缀或 8 位简写
    node scripts/gw.js logs --route <别名>  精确筛选路由，可与 --id / -e / -f 组合
    node scripts/gw.js logs --detail        完整时间戳和正文，不使用紧凑列布局
    node scripts/gw.js logs --raw           仅输出 stdout 原始行，无标题；不可与 --detail / --history 同用
    node scripts/gw.js logs --width <列数>  展示宽度 40..240；不足 100 列使用窄屏布局
    node scripts/gw.js logs --history     同时查看历史 stderr（默认折叠已确认的旧进程错误）
    node scripts/gw.js clean-logs         清理 30 天前的归档日志和 usage 账本
      --days <天数>                       按文件最后修改时间清理，默认 30
      --keep <份数>                       每类归档日志至少保留最近几份，默认 5
      --dry-run                           仅预览，不删除文件
    node scripts/gw.js test       跑全路由自检
    node scripts/gw.js mode       查看当前是网关模式还是直连模式
    node scripts/gw.js mode gateway   切到网关模式（自动备份原配置）
    node scripts/gw.js mode direct    切回直连模式

  ${paint(C.dim, 'mode 切换后必须重启 Claude Code，env 只在启动时读取一次。')}
`);
}

const cmd = (process.argv[2] ?? 'help').toLowerCase();
const table = {
  up: cmdUp,
  down: cmdDown,
  open: cmdOpen,
  autostart: cmdAutostart,
  start: cmdStart,
  stop: cmdStop,
  restart: cmdRestart,
  status: cmdStatus,
  web: cmdWeb,
  tokens: cmdTokens,
  usage: cmdTokens,
  health: cmdHealth,
  logs: cmdLogs,
  'clean-logs': cmdCleanLogs,
  'logs-clean': cmdCleanLogs,
  cleanup: cmdCleanLogs,
  test: cmdTest,
  mode: cmdMode,
  help: cmdHelp,
  '': cmdHelp,
};

if (!table[cmd]) {
  console.log(paint(C.red, `未知命令: ${cmd}`));
  cmdHelp();
  process.exitCode = 1;
} else {
  await table[cmd]();
}
