#!/usr/bin/env node
/**
 * chrome-mcp-hub — Persistent multi-agent Streamable HTTP & stdio MCP bridge
 * for chrome-devtools-mcp (--autoConnect) with a live glass control dashboard.
 *
 * Author: Saman Taghavi Sani (https://github.com/saman-taghavi/chrome-mcp-hub)
 * License: MIT
 */
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  devToolsActivePortCandidates, getTargets, createTargetInContext, closeTarget, readConfig, writeConfig, listContexts,
  parseProfileList, resolveProfiles, closeBrowserConnection, parsePageLines, pageContext, filterListPages,
} from './profiles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_PATH = path.join(__dirname, 'dashboard.html');
const PKG_PATH = path.join(__dirname, 'package.json');
const VERSION = fs.existsSync(PKG_PATH) ? JSON.parse(fs.readFileSync(PKG_PATH, 'utf-8')).version : '1.1.0';
const CONFIG_DIR = process.env.CHROME_MCP_CONFIG_DIR || path.join(os.homedir(), '.config', 'chrome-mcp-hub');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

function parseCli(argv) {
  const opts = {
    cmd: 'serve',
    port: Number(process.env.CHROME_MCP_PORT || 9333),
    channel: process.env.CHROME_MCP_CHANNEL || 'stable',
    readOnly: process.env.CHROME_MCP_READ_ONLY === '1',
    debug: process.env.CHROME_MCP_DEBUG === '1',
    logFile: process.env.CHROME_MCP_LOG_FILE || '',
    stdio: false,
    dryRun: false,
    client: '',
    help: false,
    version: false,
    args: [],
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '--read-only') opts.readOnly = true;
    else if (a === '--debug') opts.debug = true;
    else if (a === '--stdio') opts.stdio = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--client' && argv[i + 1]) opts.client = argv[++i];
    else if (a.startsWith('--client=')) opts.client = a.split('=')[1];
    else if (a === '--log-file' && argv[i + 1]) opts.logFile = argv[++i];
    else if (a.startsWith('--log-file=')) opts.logFile = a.split('=')[1];
    else if ((a === '-p' || a === '--port') && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) opts.port = Number(a.split('=')[1]);
    else if (a === '--channel' && argv[i + 1]) opts.channel = argv[++i];
    else if (a.startsWith('--channel=')) opts.channel = a.split('=')[1];
    else if (!a.startsWith('-')) positional.push(a);
  }
  if (['install', 'status', 'profiles'].includes(positional[0])) {
    opts.cmd = positional[0];
    opts.args = positional.slice(1);
  }
  return opts;
}

const CLI = parseCli(process.argv.slice(2));

if (CLI.help) {
  process.stdout.write(`chrome-mcp-hub v${VERSION}
Persistent multi-agent MCP bridge for Chrome remote debugging (--autoConnect).

Usage:
  chrome-mcp-hub [options]            Start the persistent daemon + dashboard
  chrome-mcp-hub status               Print live daemon health & active agents
  chrome-mcp-hub install [--dry-run]  Auto-wire detected AI coding harnesses
  chrome-mcp-hub profiles             List Chrome profiles (tabs, e-mails seen, configured name)
  chrome-mcp-hub profiles add <name> <anchor>   Name a profile by text in one of its tabs
  chrome-mcp-hub profiles remove <name>
  chrome-mcp-hub --stdio              Stdio bridge for Pi, OMP, Zed, Cline, etc.

Options:
  -p, --port <port>       Loopback port (default: 9333)
      --channel <name>    Chrome channel: stable|canary|dev|beta (default: stable)
      --read-only         Start with mutating browser actions blocked
      --debug             Enable verbose structured debug logging
      --log-file <path>   Append structured NDJSON logs to file
      --client <name>     Client label to send in --stdio mode
      --dry-run           Preview changes for 'install' without writing files
  -v, --version           Print version
  -h, --help              Show this help

Dashboard: http://127.0.0.1:<port>/
MCP URL:   http://127.0.0.1:<port>/mcp
Profiles:  /mcp?profile=work  |  /mcp?profile=work,personal  |  /mcp/work+personal
Repo:      https://github.com/saman-taghavi/chrome-mcp-hub
`);
  process.exit(0);
}

if (CLI.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

function runStatus(port) {
  const r = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET' }, (res) => {
    let data = '';
    res.on('data', (c) => (data += c));
    res.on('end', () => {
      try {
        const d = JSON.parse(data);
        const mode = d.paused ? 'PAUSED' : (d.readOnly ? 'READ-ONLY' : (d.initialized ? 'LIVE' : 'INIT'));
        console.log(`chrome-mcp-hub v${d.version} [${mode}] on http://127.0.0.1:${d.port}/`);
        console.log(`  chrome-devtools-mcp pid: ${d.childPid ?? 'stopped'} | remote-debug port: ${d.chromeDebugReady ? 'ready' : 'not detected'}`);
        console.log(`  sessions: ${d.activeSessions} | queue: ${d.queueDepth} | calls: ${d.totalCalls} | uptime: ${d.uptimeSec}s`);
        if (d.blockedDomains?.length) console.log(`  protected domains: ${d.blockedDomains.join(', ')}`);
        for (const s of d.sessions || []) {
          console.log(`  - ${s.client} (${s.id}) tab=${s.selectedPageId ?? '-'} ${s.paused ? '[MUTED]' : ''} idle=${s.idleSec}s`);
        }
      } catch {
        console.error('Unexpected response:', data);
        process.exit(1);
      }
    });
  });
  r.on('error', () => {
    console.error(`chrome-mcp-hub is not running on http://127.0.0.1:${port}/`);
    process.exit(1);
  });
  r.end();
}

async function runProfiles(args) {
  const [sub, name, anchor] = args;
  const cfg = readConfig(CONFIG_PATH);
  cfg.profiles = cfg.profiles || {};
  if (sub === 'add') {
    if (!name || !anchor) { console.error('Usage: chrome-mcp-hub profiles add <name> <anchor>'); process.exit(1); }
    cfg.profiles[name] = { anchor };
    writeConfig(CONFIG_PATH, cfg);
    console.log(`Profile "${name}" -> anchor "${anchor}". Use http://127.0.0.1:${CLI.port}/mcp?profile=${encodeURIComponent(name)}`);
    return;
  }
  if (sub === 'remove') {
    if (!name || !cfg.profiles[name]) { console.error(`No profile named "${name ?? ''}".`); process.exit(1); }
    delete cfg.profiles[name];
    writeConfig(CONFIG_PATH, cfg);
    console.log(`Removed profile "${name}".`);
    return;
  }
  if (sub) { console.error('Usage: chrome-mcp-hub profiles [add <name> <anchor> | remove <name>]'); process.exit(1); }
  try {
    const ctxs = listContexts(await getTargets(), cfg.profiles);
    if (!ctxs.length) console.log('No open tabs found.');
    ctxs.forEach((c, i) => {
      console.log(`Profile #${i + 1}  ${c.tabs} tab(s)  name: ${c.profiles.join(', ') || '(unnamed)'}`);
      console.log(`  e-mails seen in titles: ${c.emails.join(', ') || '(none)'}`);
    });
    console.log('\nName one with: chrome-mcp-hub profiles add <name> <anchor>   (anchor = an e-mail above or any text in a tab title/url)');
    const names = Object.entries(cfg.profiles).map(([n, p]) => `${n} (${p.anchor})`);
    if (names.length) console.log(`Configured: ${names.join(', ')}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  } finally {
    closeBrowserConnection();
  }
}

function runInstall(port, dryRun) {
  const home = os.homedir();
  const base = `http://127.0.0.1:${port}/mcp`;
  const targets = [
    { name: 'Claude Code', file: path.join(home, '.claude.json'), kind: 'json', key: 'mcpServers', val: { type: 'http', url: `${base}?client=claude-code` } },
    { name: 'Antigravity', file: path.join(home, '.gemini', 'config', 'mcp_config.json'), kind: 'json', key: 'mcpServers', val: { url: `${base}?client=antigravity` } },
    { name: 'Cursor', file: path.join(home, '.cursor', 'mcp.json'), kind: 'json', key: 'mcpServers', val: { url: `${base}?client=cursor` } },
    { name: 'OpenCode', file: path.join(home, '.config', 'opencode', 'opencode.json'), kind: 'json', key: 'mcp', val: { type: 'remote', url: `${base}?client=opencode`, enabled: true } },
    { name: 'Gemini CLI', file: path.join(home, '.gemini', 'settings.json'), kind: 'json', key: 'mcpServers', val: { httpUrl: `${base}?client=gemini-cli` } },
    { name: 'Pi (stdio)', file: path.join(home, '.pi', 'agent', 'mcp.json'), kind: 'json', key: 'mcpServers', val: { command: 'npx', args: ['-y', 'chrome-mcp-hub', '--stdio', `--port=${port}`, '--client=pi'] } },
    { name: 'Codex CLI', file: path.join(home, '.codex', 'config.toml'), kind: 'toml', url: `${base}?client=codex` },
  ];

  let found = 0;
  for (const t of targets) {
    if (!fs.existsSync(t.file)) continue;
    found++;
    if (dryRun) {
      console.log(`[dry-run] would update ${t.name}: ${t.file}`);
      continue;
    }
    if (t.kind === 'json') {
      const data = JSON.parse(fs.readFileSync(t.file, 'utf-8'));
      data[t.key] = data[t.key] || {};
      data[t.key]['chrome-devtools'] = t.val;
      const tmp = t.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
      fs.renameSync(tmp, t.file);
    } else if (t.kind === 'toml') {
      const txt = fs.readFileSync(t.file, 'utf-8');
      if (!txt.includes('[mcp_servers.chrome-devtools]')) {
        fs.appendFileSync(t.file, `${txt && !txt.endsWith('\n') ? '\n' : ''}\n[mcp_servers.chrome-devtools]\nurl = "${t.url}"\nenabled = true\n`, 'utf-8');
      }
    }
    console.log(`✓ updated ${t.name}: ${t.file}`);
  }
  if (!found) console.log('No supported harness configs found. Copy snippets from http://127.0.0.1:' + port + '/');
}

function runStdioBridge(port, client) {
  const query = client ? `?client=${encodeURIComponent(client)}` : '';
  const targetPath = `/mcp${query}`;
  let sessionId = null;

  const forward = (line) =>
    new Promise((resolve) => {
      const headers = { 'Content-Type': 'application/json' };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      const r = http.request(
        { host: '127.0.0.1', port, path: targetPath, method: 'POST', headers },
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
              error: { code: -32000, message: `chrome-mcp-hub not reachable on 127.0.0.1:${port}: ${err.message}` },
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
      const r = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId } }, () => process.exit(0));
      r.on('error', () => process.exit(0));
      r.end();
    });
  });
}

if (CLI.cmd === 'status') {
  runStatus(CLI.port);
} else if (CLI.cmd === 'profiles') {
  runProfiles(CLI.args);
} else if (CLI.cmd === 'install') {
  runInstall(CLI.port, CLI.dryRun);
} else if (CLI.stdio) {
  runStdioBridge(CLI.port, CLI.client);
} else {
  const HOST = '127.0.0.1';
  const PORT = CLI.port;
  const IS_WIN = process.platform === 'win32';
  const SESSION_TTL_MS = 60 * 60 * 1000;
  const MAX_BODY_BYTES = 10 * 1024 * 1024;
  const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
  const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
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

  function loadPersistedConfig() {
    try {
      if (fs.existsSync(CONFIG_PATH)) return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    } catch { /* ignore corrupted config */ }
    return {};
  }

  function savePersistedConfig() {
    try {
      writeConfig(CONFIG_PATH, { ...readConfig(CONFIG_PATH), readOnly, blockedDomains: [...blockedDomains].sort() });
    } catch (err) {
      log('warn', 'failed to save config', { err: err.message });
    }
  }

  function checkChromeDebugPort() {
    return devToolsActivePortCandidates().some((p) => {
      try { return fs.existsSync(p); } catch { return false; }
    });
  }

  const saved = loadPersistedConfig();
  let child = null;
  let initResult = null;
  let initPromise = null;
  let nextId = 1;
  let paused = false;
  let readOnly = CLI.readOnly || Boolean(saved.readOnly);
  let totalCalls = 0;

  const pending = new Map();
  const sessions = new Map();
  const pageUrls = new Map();
  const blockedDomains = new Set(Array.isArray(saved.blockedDomains) ? saved.blockedDomains : []);
  const recentCalls = [];
  const debugLogs = [];
  const sseClients = new Set();
  const startedAt = Date.now();

  let callChain = Promise.resolve();
  let queueDepth = 0;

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
      chromeDebugReady: checkChromeDebugPort(),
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
        profiles: effectiveProfiles(s).names || [],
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
      try { res.write(payload); } catch { sseClients.delete(res); }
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

  function touchSession(sessionId, clientName, profiles) {
    const now = Date.now();
    let s = sessions.get(sessionId);
    if (!s) {
      s = { clientName: clientName || 'unknown', selectedPageId: null, paused: false, lastSeen: now, profiles: [] };
      sessions.set(sessionId, s);
      log('info', 'agent session connected', { client: s.clientName, session: sessionId.slice(0, 8) });
    } else {
      s.lastSeen = now;
      if (clientName && clientName !== 'unknown') s.clientName = clientName;
    }
    if (profiles?.length && !s.profiles.length) s.profiles = profiles; // sticky: a session cannot rebind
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
    } catch { /* ignore */ }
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
      const txt = chunk.toString().trim();
      if (txt) log('debug', 'child stderr', { text: txt.slice(0, 160) });
    });

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    });

    proc.on('exit', (code, signal) => {
      log('warn', 'child exited', { code, signal });
      if (child === proc) {
        for (const [, entry] of pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`chrome-devtools-mcp exited (code=${code})`));
        }
        pending.clear();
        child = null;
        initResult = null;
        initPromise = null;
        broadcastState();
      }
    });

    initPromise = sendToChild('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'chrome-mcp-hub', version: VERSION },
    }).then((resp) => {
      if (resp.error) throw new Error(resp.error.message || 'initialize failed');
      initResult = resp.result;
      writeChild({ jsonrpc: '2.0', method: 'notifications/initialized' });
      log('info', 'chrome-devtools-mcp initialized', { pid: proc.pid });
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

  async function listPagesText() {
    const resp = await sendToChild('tools/call', { name: 'list_pages', arguments: {} });
    return resp?.result?.content?.[0]?.text || '';
  }

  /** Explicit binding, else config `defaultProfile`; `{names}` | `{error}` | `{names: []}` (unbound). */
  function effectiveProfiles(session) {
    if (session.profiles?.length) return { names: session.profiles };
    const cfg = readConfig(CONFIG_PATH);
    const names = parseProfileList(cfg.defaultProfile);
    if (names.length) return { names };
    if (cfg.requireProfile === true) return { error: 'This hub requires a profile: connect with /mcp?profile=<name> (see `chrome-mcp-hub profiles`).' };
    return { names: [] };
  }

  /** Profile gate for a bound session: `{error}` (fail closed), `{unbound: true}` or `{contexts, targets}`. */
  async function profileGate(session, name, targetPageId) {
    const eff = effectiveProfiles(session);
    if (eff.error) return eff;
    if (!eff.names.length) return { unbound: true };
    const label = eff.names.join(', ');
    let targets;
    try { targets = await getTargets(); } catch (err) { return { error: `Profile "${label}": ${err.message}` }; }
    const r = resolveProfiles(eff.names, readConfig(CONFIG_PATH).profiles, targets);
    if (r.error) return r;
    const gate = { contexts: r.contexts, targets, label };
    if (name === 'list_pages' || name === 'new_page') return gate;
    if (targetPageId == null) {
      return PAGE_SCOPED_TOOLS.has(name)
        ? { error: `Profile "${label}": no page selected; call select_page or pass pageId of a page in this profile.` }
        : gate;
    }
    const page = parsePageLines(await listPagesText()).find((x) => x.id === targetPageId);
    if (!page || !r.contexts.has(pageContext(page, targets))) {
      return { error: `Blocked: page ${targetPageId} is not in this profile ("${label}"). Use list_pages to see this profile's pages.` };
    }
    return gate;
  }

  /** Open a tab directly inside a bound profile (CDP Target.createTarget with browserContextId). */
  async function profileNewPage(session, params, args, gate) {
    const { profile: wanted, ...childArgs } = args;
    const names = [...gate.contexts.values()];
    if (wanted && !names.includes(wanted)) {
      return blockedResponse(`Blocked: profile "${wanted}" is not bound to this session (bound: ${names.join(', ')}).`);
    }
    const name = wanted || names[0];
    const note = !wanted && names.length > 1 ? ` No "profile" argument given, so the first bound profile was used (bound: ${names.join(', ')}).` : '';
    const contextId = [...gate.contexts].find(([, n]) => n === name)[0];
    const idsBefore = new Set(parsePageLines(await listPagesText()).map((x) => x.id));
    let targetId;
    try { targetId = await createTargetInContext(contextId); } catch (err) {
      log('warn', 'createTarget failed, falling back to verify-and-close', { err: err.message });
      return verifyNewPage(params, childArgs, gate);
    }
    let fresh = [];
    for (let i = 0; i < 28; i++) { // chrome-devtools-mcp learns about the new target a moment after Chrome creates it
      fresh = parsePageLines(await listPagesText()).filter((x) => !idsBefore.has(x.id) && x.url === 'about:blank');
      if (fresh.length >= 1) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (fresh.length !== 1) {
      log('warn', 'new_page: could not identify new tab', { fresh: fresh.length, newLines: parsePageLines(await listPagesText()).filter((x) => !idsBefore.has(x.id)).map((x) => x.line.slice(0, 80)) });
      try { await closeTarget(targetId); } catch { /* best effort */ }
      return blockedResponse(`Blocked: could not identify the new tab opened in profile "${name}"; it was closed. Use navigate_page on an existing tab of this profile instead.`);
    }
    const pageId = fresh[0].id;
    if (childArgs.url && childArgs.url !== 'about:blank') {
      const nav = await sendToChild('tools/call', { name: 'navigate_page', arguments: { pageId, url: childArgs.url } });
      if (nav.error || nav.result?.isError) return nav;
      pageUrls.set(pageId, childArgs.url);
    }
    await sendToChild('tools/call', { name: 'select_page', arguments: { pageId } });
    session.selectedPageId = pageId;
    return { jsonrpc: '2.0', result: { content: [{ type: 'text', text: `Opened new page ${pageId}${childArgs.url ? ` (${childArgs.url})` : ''}.\nOpened in profile: ${name}.${note}` }] } };
  }

  /** Fallback: let the child open about:blank, verify Chrome put it in a bound profile, then navigate; close and block otherwise. */
  async function verifyNewPage(params, args, gate) {
    const before = new Set(gate.targets.map((t) => t.targetId));
    const resp = await sendToChild('tools/call', { ...params, arguments: { ...args, url: 'about:blank' } });
    if (resp.error || resp.result?.isError) return resp;
    const created = parseSelectedPageId(resp.result);
    let fresh = [];
    try { fresh = (await getTargets({ fresh: true })).filter((t) => !before.has(t.targetId)); } catch { /* fail closed below */ }
    if (fresh.length > 1) fresh = fresh.filter((t) => t.url === 'about:blank');
    const landed = fresh.length === 1 ? gate.contexts.get(fresh[0].browserContextId) : null;
    if (landed && created !== null) {
      let out = resp;
      if (args.url && args.url !== 'about:blank') {
        const nav = await sendToChild('tools/call', { name: 'navigate_page', arguments: { pageId: created, url: args.url } });
        if (nav.error || nav.result?.isError) return nav;
      }
      const first = out.result?.content?.[0];
      if (first?.type === 'text') out = { ...out, result: { ...out.result, content: [{ ...first, text: `${first.text}\nOpened in profile: ${landed}` }, ...out.result.content.slice(1)] } };
      return out;
    }
    if (created !== null) await sendToChild('tools/call', { name: 'close_page', arguments: { pageId: created } });
    return blockedResponse(`Blocked: new_page did not open in profile "${gate.label}" (it landed in another Chrome profile or could not be verified) and was closed. Use navigate_page on an existing tab of this profile instead.`);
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
      log('warn', 'blocked call (paused)', { client: session.clientName, tool: name });
      recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
      return blockedResponse(`Chrome MCP access is paused by the user in http://127.0.0.1:${PORT}/`);
    }

    if (session.paused) {
      log('warn', 'blocked call (session muted)', { client: session.clientName, tool: name });
      recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
      return blockedResponse(`This agent session (${session.clientName}) is muted by the user in http://127.0.0.1:${PORT}/`);
    }

    if (readOnly && !READ_ONLY_TOOLS.has(name)) {
      log('warn', 'blocked call (read-only)', { client: session.clientName, tool: name });
      recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
      return blockedResponse(`Read-only mode is enabled in http://127.0.0.1:${PORT}/ — mutating tool "${name}" is blocked.`);
    }

    const blockedArg = matchBlockedDomain(args.url);
    const blockedTab = targetPageId != null ? matchBlockedDomain(pageUrls.get(targetPageId)) : null;
    if (blockedArg || blockedTab) {
      const dom = blockedArg || blockedTab;
      log('warn', 'blocked call (protected domain)', { client: session.clientName, tool: name, domain: dom });
      recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
      return blockedResponse(`Blocked by protected domain rule (${dom}) in http://127.0.0.1:${PORT}/`);
    }

    if (name === 'new_page' && args.background === undefined) {
      args.background = true;
    }

    const gate = await profileGate(session, name, targetPageId);
    if (gate.error) {
      log('warn', 'blocked call (profile)', { client: session.clientName, tool: name });
      recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: targetPageId, args: argSummary, ms: 0, ok: false });
      return blockedResponse(gate.error);
    }

    const resp = !gate.unbound && name === 'new_page'
      ? await profileNewPage(session, params, args, gate)
      : await sendToChild('tools/call', { ...params, arguments: args });
    if (!gate.unbound && name === 'list_pages' && !resp.error && resp.result?.content?.[0]?.type === 'text') {
      resp.result.content[0].text = filterListPages(resp.result.content[0].text, gate.targets, gate.contexts);
    }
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

    const ms = Date.now() - t0;
    log('debug', 'tool call', { client: session.clientName, tool: name, pageId: targetPageId, ms, ok });
    recordCall({ time: timeStr, client: session.clientName, tool: name, pageId: args.pageId ?? session.selectedPageId, args: argSummary, ms, ok });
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
    const bound = parseProfileList(req?.headers?.['x-chrome-profile'] || url?.searchParams?.get('profile') || url?.pathname?.replace(/^\/mcp\/?/, '').split('/')[0] && decodeURIComponent(url.pathname.replace(/^\/mcp\/?/, '').split('/')[0]));
    const session = touchSession(sessionId, clientName, bound);

    if (reqObj.id === undefined || reqObj.id === null) {
      if (reqObj.method !== 'notifications/initialized') {
        try { writeChild(reqObj); } catch { /* ignore */ }
      }
      return null;
    }

    if (reqObj.method === 'initialize') return { jsonrpc: '2.0', id: reqObj.id, result: initResult };
    if (reqObj.method === 'ping') return { jsonrpc: '2.0', id: reqObj.id, result: {} };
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

    if (req.method === 'GET' && url.pathname === '/api/events') {
      if (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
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
        log('info', 'access paused by user');
        broadcastState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ paused }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/resume') {
        paused = false;
        log('info', 'access resumed by user');
        broadcastState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ paused }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/read-only') {
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch { /* toggle */ }
        readOnly = typeof body.enabled === 'boolean' ? body.enabled : !readOnly;
        savePersistedConfig();
        log('info', 'read-only toggled', { readOnly });
        broadcastState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ readOnly }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/restart-child') {
        if (child && !child.killed) child.kill('SIGTERM');
        child = null;
        initResult = null;
        initPromise = null;
        try {
          await startChild();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, childPid: child?.pid ?? null }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/logs/clear') {
        debugLogs.length = 0;
        recentCalls.length = 0;
        broadcastState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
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
          savePersistedConfig();
          log('info', 'protected domains updated', { count: blockedDomains.size });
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
        log('info', `session ${action}`, { session: sid.slice(0, 8) });
        broadcastState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/profiles') {
        const profiles = readConfig(CONFIG_PATH).profiles || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        try {
          res.end(JSON.stringify({ configured: profiles, contexts: listContexts(await getTargets(), profiles) }));
        } catch (err) {
          res.end(JSON.stringify({ configured: profiles, contexts: [], error: err.message }));
        }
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

    if (url.pathname !== '/mcp' && !url.pathname.startsWith('/mcp/')) {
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
    const headers = { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId };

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
      log('error', 'rpc error', { method: body?.method, err: err.message });
      res.writeHead(500, headers);
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body?.id ?? null,
        error: { code: -32603, message: err.message },
      }));
    }
  });

  setInterval(() => {
    if (sseClients.size > 0) broadcastState();
  }, 3000);

  server.listen(PORT, HOST, () => {
    log('info', `chrome-mcp-hub v${VERSION} ready`, { dashboard: `http://${HOST}:${PORT}/`, mcp: `http://${HOST}:${PORT}/mcp` });
    startChild().catch((err) => log('error', 'startup init failed', { err: err.message }));
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      for (const res of sseClients) res.end();
      if (child && !child.killed) child.kill('SIGTERM');
      server.close(() => process.exit(0));
    });
  }
}
