#!/usr/bin/env node
/**
 * chrome-mcp-daemon — Persistent multi-agent Streamable HTTP MCP bridge for chrome-devtools-mcp.
 * Author: Saman Taghavi Sani (https://github.com/saman-taghavi/chrome-mcp-daemon)
 * License: MIT
 */
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_PATH = path.join(__dirname, 'dashboard.html');
const PKG_PATH = path.join(__dirname, 'package.json');
const VERSION = fs.existsSync(PKG_PATH) ? JSON.parse(fs.readFileSync(PKG_PATH, 'utf-8')).version : '1.0.0';

function parseCli(argv) {
  const opts = {
    port: Number(process.env.CHROME_MCP_PORT || 9333),
    channel: process.env.CHROME_MCP_CHANNEL || 'stable',
    readOnly: process.env.CHROME_MCP_READ_ONLY === '1',
    debug: process.env.CHROME_MCP_DEBUG === '1',
    logFile: process.env.CHROME_MCP_LOG_FILE || '',
    stdio: false,
    client: '',
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '--read-only') opts.readOnly = true;
    else if (a === '--debug') opts.debug = true;
    else if (a === '--stdio') opts.stdio = true;
    else if (a === '--client' && argv[i + 1]) opts.client = argv[++i];
    else if (a.startsWith('--client=')) opts.client = a.split('=')[1];
    else if (a === '--log-file' && argv[i + 1]) opts.logFile = argv[++i];
    else if (a.startsWith('--log-file=')) opts.logFile = a.split('=')[1];
    else if ((a === '-p' || a === '--port') && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) opts.port = Number(a.split('=')[1]);
    else if (a === '--channel' && argv[i + 1]) opts.channel = argv[++i];
    else if (a.startsWith('--channel=')) opts.channel = a.split('=')[1];
  }
  return opts;
}

const CLI = parseCli(process.argv.slice(2));
if (CLI.help) {
  process.stdout.write(`chrome-mcp-daemon v${VERSION}
Persistent multi-agent MCP bridge for Chrome remote debugging (--autoConnect).

Usage:
  chrome-mcp-daemon [options]

Options:
  -p, --port <port>       Loopback port to listen on (default: 9333)
      --channel <name>    Chrome channel: stable|canary|dev|beta (default: stable)
      --read-only         Start in read-only mode (block mutating browser actions)
      --debug             Enable verbose debug logging
      --log-file <path>   Append structured NDJSON logs to file
      --stdio             Run as a lightweight stdio proxy to the running daemon
                          (for stdio-only harnesses like Pi, OMP, Zed, Cline)
      --client <name>     Client label to send in --stdio mode
  -v, --version           Print version
  -h, --help              Show this help

Dashboard: http://127.0.0.1:<port>/
MCP URL:   http://127.0.0.1:<port>/mcp
Repo:      https://github.com/saman-taghavi/chrome-mcp-daemon
`);
  process.exit(0);
}
if (CLI.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

// --stdio mode: lightweight stdio -> Streamable HTTP bridge for stdio-only harnesses (Pi, OMP, Zed, Cline, etc.)
if (CLI.stdio) {
  const targetPort = CLI.port;
  const query = CLI.client ? `?client=${encodeURIComponent(CLI.client)}` : '';
  const targetPath = `/mcp${query}`;
  let sessionId = null;

  const forward = (line) =>
    new Promise((resolve) => {
      const headers = { 'Content-Type': 'application/json' };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      const r = http.request(
        { host: '127.0.0.1', port: targetPort, path: targetPath, method: 'POST', headers },
        (res) => {
          if (res.headers['mcp-session-id']) sessionId = res.headers['mcp-session-id'];
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            if (res.statusCode === 200 && data.trim()) process.stdout.write(data.trim() + '\n');
            resolve();
          });
        },
      );
      r.on('error', (err) => {
        try {
          const parsed = JSON.parse(line);
          if (parsed.id !== undefined) {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32000, message: `chrome-mcp-daemon not reachable on 127.0.0.1:${targetPort}: ${err.message}` },
            }) + '\n');
          }
        } catch { /* ignore */ }
        resolve();
      });
      r.write(line);
      r.end();
    });

  let chain = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(() => forward(trimmed));
  });
  rl.on('close', () => {
    chain.finally(() => {
      if (!sessionId) process.exit(0);
      const r = http.request({ host: '127.0.0.1', port: targetPort, path: '/mcp', method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId } }, () => process.exit(0));
      r.on('error', () => process.exit(0));
      r.end();
    });
  });
} else {

const HOST = '127.0.0.1';
const PORT = CLI.port;
const SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const IS_WIN = process.platform === 'win32';
const CHILD_CMD = process.env.CHROME_MCP_CHILD_CMD || (IS_WIN ? 'npx.cmd' : 'npx');
const CHILD_ARGS = process.env.CHROME_MCP_CHILD_ARGS
  ? JSON.parse(process.env.CHROME_MCP_CHILD_ARGS)
  : [
      '-y',
      'chrome-devtools-mcp@latest',
      '--autoConnect',
      `--channel=${CLI.channel}`,
      '--backgroundNewPages',
      '--no-usage-statistics',
      '--no-performance-crux',
      '--allow-unrestricted-paths',
    ];

const PAGE_SCOPED_TOOLS = new Set([
  'click', 'close_page', 'drag', 'emulate', 'evaluate_script', 'fill', 'fill_form',
  'get_console_message', 'get_css_styles', 'get_network_request', 'handle_dialog',
  'hover', 'lighthouse_audit', 'list_console_messages', 'list_network_requests',
  'navigate_page', 'performance_analyze_insight', 'performance_start_trace',
  'performance_stop_trace', 'press_key', 'resize_page', 'screencast_start',
  'screencast_stop', 'set_logpoints', 'take_heapsnapshot', 'take_screenshot',
  'take_snapshot', 'type_text', 'upload_file', 'wait_for',
]);

const READ_ONLY_TOOLS = new Set([
  'list_pages', 'select_page', 'take_snapshot', 'take_screenshot',
  'list_console_messages', 'get_console_message', 'list_network_requests',
  'get_network_request', 'get_css_styles', 'performance_analyze_insight',
]);

let child = null;
let initResult = null;
let initPromise = null;
let nextId = 1;
let paused = false;
let readOnly = CLI.readOnly;
let totalCalls = 0;

const pending = new Map();       // internalId -> { resolve, reject, timer }
const sessions = new Map();      // sessionId -> { clientName, selectedPageId, paused, lastSeen }
const pageUrls = new Map();      // pageId -> url (cached from list_pages / navigate_page)
const blockedDomains = new Set(); // lowercase hostnames (e.g. "mail.google.com")
const recentCalls = [];          // max 40 entries
const debugLogs = [];            // max 100 structured log entries
const sseClients = new Set();    // active SSE response streams
const startedAt = Date.now();

function log(level, msg, meta = {}) {
  if (level === 'debug' && !CLI.debug) return;
  const entry = {
    ts: new Date().toISOString(),
    time: new Date().toTimeString().slice(0, 8),
    level,
    msg,
    ...meta,
  };
  debugLogs.unshift(entry);
  if (debugLogs.length > 100) debugLogs.length = 100;
  const metaStr = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
  process.stderr.write(`[${entry.time}] [${level.toUpperCase()}] ${msg}${metaStr}\n`);
  if (CLI.logFile) {
    try { fs.appendFileSync(CLI.logFile, JSON.stringify(entry) + '\n'); } catch { /* ignore */ }
  }
}

let callChain = Promise.resolve();
let queueDepth = 0;

function enqueueToolCall(fn) {
  queueDepth++;
  broadcastState();
  const run = callChain.then(fn, fn);
  callChain = run.finally(() => {
    queueDepth--;
    broadcastState();
  });
  return run;
}

function getStateSnapshot() {
  const now = Date.now();
  return {
    ok: true,
    version: VERSION,
    port: PORT,
    paused,
    readOnly,
    childPid: child?.pid ?? null,
    initialized: Boolean(initResult),
    uptimeSec: Math.round((now - startedAt) / 1000),
    activeSessions: sessions.size,
    queueDepth,
    totalCalls,
    blockedDomains: [...blockedDomains].sort(),
    sessions: [...sessions.entries()].map(([id, s]) => ({
      id: id.slice(0, 8),
      fullId: id,
      client: s.clientName,
      selectedPageId: s.selectedPageId,
      paused: Boolean(s.paused),
      idleSec: Math.round((now - s.lastSeen) / 1000),
    })),
    recentCalls,
    logs: debugLogs.slice(0, 40),
  };
}

function broadcastState() {
  if (sseClients.size === 0) return;
  const payload = `event: state\ndata: ${JSON.stringify(getStateSnapshot())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function recordCall(entry) {
  totalCalls++;
  recentCalls.unshift(entry);
  if (recentCalls.length > 40) recentCalls.length = 40;
  broadcastState();
}

function summarizeArgs(tool, args) {
  if (!args || typeof args !== 'object') return '';
  if (args.url) return String(args.url).slice(0, 72);
  if (args.uid) return `uid=${String(args.uid).slice(0, 32)}`;
  if (args.key) return `key=${String(args.key).slice(0, 24)}`;
  if (args.filePath) return `file=${path.basename(String(args.filePath))}`;
  if (tool === 'fill' || tool === 'fill_form' || tool === 'type_text') return '[redacted input]';
  if (tool === 'evaluate_script') return 'script()';
  return '';
}

function touchSession(sessionId, clientName) {
  const now = Date.now();
  let s = sessions.get(sessionId);
  if (!s) {
    s = { clientName: clientName || 'unknown', selectedPageId: null, paused: false, lastSeen: now };
    sessions.set(sessionId, s);
  } else {
    s.lastSeen = now;
    if (clientName && (s.clientName === 'unknown' || clientName !== 'unknown')) {
      s.clientName = clientName;
    }
  }
  for (const [id, info] of sessions) {
    if (now - info.lastSeen > SESSION_TTL_MS) sessions.delete(id);
  }
  broadcastState();
  return s;
}

function updatePageCacheFromText(text) {
  if (typeof text !== 'string') return;
  for (const line of text.split('\n')) {
    const m = line.match(/^(\d+):.*\((https?:\/\/[^)]+)\)/);
    if (m) pageUrls.set(Number(m[1]), m[2]);
  }
}

function parseSelectedPageId(toolResult) {
  const text = toolResult?.content?.[0]?.text;
  if (typeof text !== 'string') return null;
  updatePageCacheFromText(text);
  const m = text.match(/^(\d+):.*\[selected\]/m);
  return m ? Number(m[1]) : null;
}

function matchBlockedDomain(urlStr) {
  if (!urlStr || blockedDomains.size === 0) return null;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    for (const d of blockedDomains) {
      if (host === d || host.endsWith('.' + d)) return d;
    }
  } catch {
    // ignore malformed URLs
  }
  return null;
}

function startChild() {
  if (child && !child.killed) return initPromise;

  initResult = null;
  const proc = spawn(CHILD_CMD, CHILD_ARGS, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
    shell: IS_WIN && CHILD_CMD === 'npx.cmd',
  });
  child = proc;
  log('info', 'spawned child mcp process', { cmd: CHILD_CMD, pid: proc.pid });

  proc.stderr.on('data', (chunk) => {
    process.stderr.write(`[chrome-devtools-mcp] ${chunk}`);
  });

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });

  proc.on('exit', (code, signal) => {
    process.stderr.write(`[daemon] child exited (code=${code}, signal=${signal})\n`);
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`chrome-devtools-mcp exited (code=${code})`));
    }
    pending.clear();
    if (child === proc) {
      child = null;
      initResult = null;
      initPromise = null;
      broadcastState();
    }
  });

  initPromise = sendToChild('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'chrome-mcp-daemon', version: VERSION },
  }).then((resp) => {
    if (resp.error) throw new Error(resp.error.message || 'initialize failed');
    initResult = resp.result;
    writeChild({ jsonrpc: '2.0', method: 'notifications/initialized' });
    process.stderr.write(`[daemon] initialized chrome-devtools-mcp (pid=${proc.pid})\n`);
    broadcastState();
    return initResult;
  });

  return initPromise;
}

function writeChild(obj) {
  if (!child || child.killed) throw new Error('chrome-devtools-mcp is not running');
  child.stdin.write(JSON.stringify(obj) + '\n');
}

function sendToChild(method, params, timeoutMs = 120000) {
  const internalId = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(internalId);
      reject(new Error(`Timed out waiting for ${method}`));
    }, timeoutMs);
    pending.set(internalId, { resolve, reject, timer });
    try {
      writeChild({ jsonrpc: '2.0', id: internalId, method, params });
    } catch (err) {
      pending.delete(internalId);
      clearTimeout(timer);
      reject(err);
    }
  });
}

function blockedResponse(message) {
  return {
    jsonrpc: '2.0',
    result: { isError: true, content: [{ type: 'text', text: message }] },
  };
}

async function handleToolCall(session, params) {
  const name = params?.name || 'unknown';
  const args = { ...(params?.arguments || {}) };
  const t0 = Date.now();
  const timeStr = new Date().toTimeString().slice(0, 8);

  if (PAGE_SCOPED_TOOLS.has(name) && args.pageId === undefined && session.selectedPageId !== null) {
    args.pageId = session.selectedPageId;
  }

  const targetPageId = args.pageId ?? session.selectedPageId;
  const argSummary = summarizeArgs(name, args);

  if (paused) {
    recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
    return blockedResponse(`Chrome MCP access is paused by the user in http://127.0.0.1:${PORT}/`);
  }

  if (session.paused) {
    recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
    return blockedResponse(`This agent session (${session.clientName}) is muted by the user in http://127.0.0.1:${PORT}/`);
  }

  if (readOnly && !READ_ONLY_TOOLS.has(name)) {
    recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
    return blockedResponse(`Read-only mode is enabled in http://127.0.0.1:${PORT}/ — mutating tool "${name}" is blocked.`);
  }

  // Protected domain guard (checks explicit url arg AND cached URL for target pageId).
  const blockedArg = matchBlockedDomain(args.url);
  const blockedTab = targetPageId != null ? matchBlockedDomain(pageUrls.get(targetPageId)) : null;
  if (blockedArg || blockedTab) {
    const dom = blockedArg || blockedTab;
    recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
    return blockedResponse(`Blocked by protected domain rule (${dom}) in http://127.0.0.1:${PORT}/`);
  }

  if (name === 'new_page' && args.background === undefined) {
    args.background = true;
  }

  const resp = await sendToChild('tools/call', { ...params, arguments: args });
  const ok = !resp.error && !resp.result?.isError;

  if (ok && resp.result) {
    const text = resp.result?.content?.[0]?.text;
    updatePageCacheFromText(text);
    if (name === 'select_page' && typeof args.pageId === 'number') {
      session.selectedPageId = args.pageId;
    } else if (name === 'new_page') {
      const created = parseSelectedPageId(resp.result);
      if (created !== null) {
        session.selectedPageId = created;
        if (args.url) pageUrls.set(created, args.url);
      }
    } else if (name === 'navigate_page' && typeof targetPageId === 'number' && args.url) {
      pageUrls.set(targetPageId, args.url);
    } else if (name === 'close_page' && typeof args.pageId === 'number') {
      pageUrls.delete(args.pageId);
      for (const s of sessions.values()) {
        if (s.selectedPageId === args.pageId) s.selectedPageId = null;
      }
    } else if (typeof args.pageId === 'number') {
      session.selectedPageId = args.pageId;
    }
  }

  recordCall({
    time: timeStr,
    client: session.clientName,
    tool: name,
    pageId: args.pageId ?? session.selectedPageId,
    args: argSummary,
    ms: Date.now() - t0,
    ok,
  });

  return resp;
}

function inferClientName(req, url, reqObj) {
  const fromInit = reqObj?.method === 'initialize' ? reqObj.params?.clientInfo?.name : null;
  if (fromInit) return fromInit;
  const fromQuery = url?.searchParams?.get('client');
  if (fromQuery) return fromQuery;
  const ua = req?.headers?.['user-agent'] || '';
  if (/claude/i.test(ua)) return 'claude-code';
  if (/antigravity|gemini/i.test(ua)) return 'antigravity';
  if (/opencode/i.test(ua)) return 'opencode';
  if (/codex/i.test(ua)) return 'codex';
  if (/cursor/i.test(ua)) return 'cursor';
  if (/windsurf/i.test(ua)) return 'windsurf';
  if (/oh-my-pi|\bomp\b|\bpi\b/i.test(ua)) return 'pi';
  if (ua) return ua.split(/[\s/]/)[0].slice(0, 24);
  return undefined;
}

async function handleRpc(reqObj, sessionId, req, url) {
  await startChild();
  const clientName = inferClientName(req, url, reqObj);
  const session = touchSession(sessionId, clientName);

  if (reqObj.id === undefined || reqObj.id === null) {
    if (reqObj.method !== 'notifications/initialized') {
      try {
        writeChild(reqObj);
      } catch {
        // ignore notification errors
      }
    }
    return null;
  }

  if (reqObj.method === 'initialize') {
    return { jsonrpc: '2.0', id: reqObj.id, result: initResult };
  }

  if (reqObj.method === 'ping') {
    return { jsonrpc: '2.0', id: reqObj.id, result: {} };
  }

  if (reqObj.method === 'tools/call') {
    const resp = await enqueueToolCall(() => handleToolCall(session, reqObj.params));
    return { ...resp, id: reqObj.id };
  }

  const resp = await sendToChild(reqObj.method, reqObj.params);
  return { ...resp, id: reqObj.id };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let bytes = 0;
    req.on('data', (c) => {
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      data += c;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function isSameOriginDashboard(req) {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return false;
  return req.headers['x-dashboard-action'] === '1';
}

const server = http.createServer(async (req, res) => {
  if (req.headers.host && !ALLOWED_HOSTS.has(req.headers.host.toLowerCase())) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden: non-local Host rejected' }));
    return;
  }

  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/') {
    const html = fs.readFileSync(DASHBOARD_PATH, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    if (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(getStateSnapshot()));
    return;
  }

  // Live SSE feed for the dashboard
  if (req.method === 'GET' && url.pathname === '/api/events') {
    if (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) {
      res.writeHead(403);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    sseClients.add(res);
    res.write(`event: state\ndata: ${JSON.stringify(getStateSnapshot())}\n\n`);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    if (!isSameOriginDashboard(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/pause') {
      paused = true;
      broadcastState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ paused }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/resume') {
      paused = false;
      broadcastState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ paused }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/read-only') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { /* toggle */ }
      readOnly = typeof body.enabled === 'boolean' ? body.enabled : !readOnly;
      broadcastState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ readOnly }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/blocked-domains') {
      try {
        const body = JSON.parse(await readBody(req));
        const list = Array.isArray(body.domains) ? body.domains : [];
        blockedDomains.clear();
        for (const d of list) {
          const clean = String(d).trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
          if (clean) blockedDomains.add(clean);
        }
        broadcastState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ blockedDomains: [...blockedDomains].sort() }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }
      return;
    }

    const sessMatch = req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/([^/]+)\/(drop|pause|resume)$/);
    if (sessMatch) {
      const sid = decodeURIComponent(sessMatch[1]);
      const action = sessMatch[2];
      if (action === 'drop') sessions.delete(sid);
      else if (sessions.has(sid)) sessions.get(sid).paused = action === 'pause';
      broadcastState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/pages') {
      try {
        await startChild();
        const resp = await enqueueToolCall(() => sendToChild('tools/call', { name: 'list_pages', arguments: {} }));
        const text = resp?.result?.content?.[0]?.text || '';
        updatePageCacheFromText(text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown API route' }));
    return;
  }

  if (url.pathname !== '/mcp') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Not found. Open http://127.0.0.1:${PORT}/ or POST /mcp` }));
    return;
  }

  if (req.headers.origin) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden: browser Origin rejected on /mcp' }));
    return;
  }

  if (req.method === 'DELETE') {
    const sid = req.headers['mcp-session-id'];
    if (sid) {
      sessions.delete(sid);
      broadcastState();
    }
    res.writeHead(200);
    res.end();
    return;
  }

  if (req.method === 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Use POST /mcp (Streamable HTTP JSON responses)' }));
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405);
    res.end();
    return;
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
    return;
  }

  const sessionId = req.headers['mcp-session-id'] || crypto.randomUUID();
  const headers = {
    'Content-Type': 'application/json',
    'Mcp-Session-Id': sessionId,
  };

  try {
    if (Array.isArray(body)) {
      const results = (await Promise.all(body.map((item) => handleRpc(item, sessionId, req, url)))).filter(Boolean);
      if (results.length === 0) {
        res.writeHead(202, { 'Mcp-Session-Id': sessionId });
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(results));
      return;
    }

    const result = await handleRpc(body, sessionId, req, url);
    if (result === null) {
      res.writeHead(202, { 'Mcp-Session-Id': sessionId });
      res.end();
      return;
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify(result));
  } catch (err) {
    res.writeHead(500, headers);
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: body?.id ?? null,
      error: { code: -32603, message: err.message },
    }));
  }
});

// Keep uptime ticker fresh for SSE viewers
setInterval(() => {
  if (sseClients.size > 0) broadcastState();
}, 3000);

server.listen(PORT, HOST, () => {
  process.stderr.write(`[daemon] v${VERSION} dashboard: http://${HOST}:${PORT}/ | mcp: http://${HOST}:${PORT}/mcp\n`);
  startChild().catch((err) => {
    process.stderr.write(`[daemon] startup init failed: ${err.message}\n`);
  });
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const res of sseClients) res.end();
    if (child && !child.killed) child.kill('SIGTERM');
    server.close(() => process.exit(0));
  });
}
}
