/**
 * Chrome profile scoping helpers for chrome-mcp-hub.
 *
 * Chrome exposes one anonymous `browserContextId` per profile over CDP
 * (`Target.getTargets`, read-only, no permission prompt). Contexts are named
 * through config anchors: `profiles: { work: { anchor: "me@work.com" } }`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
const PAGE_LINE_RE = /^(\d+):\s(.*)\s\((\S*)\)(\s\[selected\])?\s*$/;

export function devToolsActivePortCandidates() {
  const override = process.env.CHROME_MCP_USER_DATA_DIR;
  if (override) return [path.join(override, 'DevToolsActivePort')];
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort')];
  }
  if (process.platform === 'win32') {
    return [path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'DevToolsActivePort')];
  }
  return [
    path.join(home, '.config', 'google-chrome', 'DevToolsActivePort'),
    path.join(home, '.config', 'chromium', 'DevToolsActivePort'),
  ];
}

function readActivePort() {
  for (const p of devToolsActivePortCandidates()) {
    try {
      const [port, wsPath] = fs.readFileSync(p, 'utf-8').split('\n').map((l) => l.trim());
      if (port && wsPath) return { port, wsPath };
    } catch { /* try next */ }
  }
  throw new Error('Chrome remote debugging is off: enable it at chrome://inspect/#remote-debugging (DevToolsActivePort not found).');
}

// One shared browser websocket for the daemon's lifetime: every new connection can make Chrome
// show an "Allow remote debugging?" dialog, so connect lazily, once, and multiplex requests.
let link = null; // { ws, open: Promise<link>, waiting: Map }
let nextId = 1;
const CONNECT_TIMEOUT_MS = 30000;
const CALL_TIMEOUT_MS = 5000;

function openLink() {
  if (typeof WebSocket === 'undefined') {
    throw new Error(`Profile scoping needs Node >= 22 (global WebSocket); running ${process.version}.`);
  }
  const { port, wsPath } = readActivePort();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  const l = { ws, waiting: new Map() };
  l.open = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out connecting to Chrome (is a remote-debugging prompt waiting for approval?).')), CONNECT_TIMEOUT_MS);
    ws.onopen = () => { clearTimeout(timer); resolve(l); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('Could not connect to Chrome remote debugging port.')); };
  });
  l.open.catch(() => { if (link === l) link = null; try { ws.close(); } catch { /* ignore */ } });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    const w = l.waiting.get(msg.id);
    if (!w) return;
    l.waiting.delete(msg.id);
    clearTimeout(w.timer);
    if (msg.error) w.reject(new Error(`${w.method} failed: ${msg.error.message}`));
    else w.resolve(msg.result || {});
  };
  ws.onclose = () => {
    if (link === l) link = null;
    for (const w of l.waiting.values()) {
      clearTimeout(w.timer);
      w.reject(Object.assign(new Error('Chrome connection closed.'), { closed: true }));
    }
    l.waiting.clear();
  };
  return l;
}

function sendOn(l, method, params, sessionId) {
  return new Promise((resolve, reject) => {
    if (l.ws.readyState !== 1) return reject(Object.assign(new Error('Chrome connection closed.'), { closed: true }));
    const id = nextId++;
    const timer = setTimeout(() => { l.waiting.delete(id); reject(new Error(`Timed out on ${method}.`)); }, CALL_TIMEOUT_MS);
    l.waiting.set(id, { resolve, reject, timer, method });
    l.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

/** CDP command on the shared connection (reconnects once if it was closed). */
async function cdpCall(method, params = {}, sessionId) {
  for (let attempt = 0; ; attempt++) {
    if (!link) link = openLink(); // assigned synchronously: concurrent callers share one connect
    const l = link;
    try {
      return await sendOn(await l.open, method, params, sessionId);
    } catch (err) {
      if (!err.closed || attempt > 0) throw err;
    }
  }
}

/** Close the shared connection (one-shot CLI processes call this so Node can exit). */
export function closeBrowserConnection() {
  if (link) { try { link.ws.close(); } catch { /* ignore */ } link = null; }
}

function readFixture() {
  const data = JSON.parse(fs.readFileSync(process.env.CHROME_MCP_TARGETS_FILE, 'utf-8'));
  return Array.isArray(data) ? data : data.targetInfos;
}

let targetsCache = { at: 0, infos: null };
const TARGETS_TTL_MS = 300;

/** Page targets `{targetId, type, url, title, browserContextId}` straight from Chrome (cached ~300 ms; `fresh` skips the cache). */
export async function getTargets({ fresh = false } = {}) {
  if (process.env.CHROME_MCP_TARGETS_FILE) return readFixture().filter((t) => t.type === 'page');
  if (!fresh && targetsCache.infos && Date.now() - targetsCache.at < TARGETS_TTL_MS) return targetsCache.infos;
  const infos = ((await cdpCall('Target.getTargets')).targetInfos || []).filter((t) => t.type === 'page');
  targetsCache = { at: Date.now(), infos };
  return infos;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fallback when createTarget is refused: window.open('about:blank') from one of the profile's own tabs. */
async function openViaWindowOpen(contextId) {
  const inCtx = (await getTargets({ fresh: true })).filter((t) => t.browserContextId === contextId);
  const opener = inCtx.find((t) => /^https?:/.test(t.url)) || inCtx.find((t) => t.url !== 'about:blank') || inCtx[0];
  if (!opener) throw new Error(`No open tab in browser context ${contextId} to open a new tab from.`);
  const before = new Set(inCtx.map((t) => t.targetId));
  const { sessionId } = await cdpCall('Target.attachToTarget', { targetId: opener.targetId, flatten: true });
  try {
    await cdpCall('Runtime.evaluate', { expression: "window.open('about:blank','_blank','noopener'),1", userGesture: true }, sessionId);
  } finally {
    await cdpCall('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
  for (let i = 0; i < 15; i++) {
    await sleep(200);
    const fresh = (await getTargets({ fresh: true })).filter((t) => t.browserContextId === contextId && !before.has(t.targetId) && t.url === 'about:blank');
    if (fresh.length === 1) return fresh[0].targetId;
    if (fresh.length > 1) throw new Error('Several new tabs appeared in the profile; cannot tell which one is ours.');
  }
  throw new Error('window.open did not produce a new tab in the profile.');
}

/** Open an about:blank tab inside a browser context (profile); returns its targetId. */
export async function createTargetInContext(contextId) {
  if (process.env.CHROME_MCP_TARGETS_FILE) { // test hook: simulate Chrome by editing the fixture
    const t = readFixture();
    const id = Math.max(0, ...t.map((x) => x.mockPageId || 0)) + 1;
    const viaFallback = t.some((x) => x.browserContextId === contextId && x.createTargetFails);
    t.push({ targetId: `${viaFallback ? 'W' : 'C'}${id}`, type: 'page', url: 'about:blank', title: '', browserContextId: contextId, mockPageId: id });
    fs.writeFileSync(process.env.CHROME_MCP_TARGETS_FILE, JSON.stringify(t));
    return `${viaFallback ? 'W' : 'C'}${id}`;
  }
  targetsCache.infos = null;
  try {
    return (await cdpCall('Target.createTarget', { url: 'about:blank', browserContextId: contextId, background: true })).targetId;
  } catch {
    return openViaWindowOpen(contextId);
  }
}

export async function closeTarget(targetId) {
  if (process.env.CHROME_MCP_TARGETS_FILE) {
    fs.writeFileSync(process.env.CHROME_MCP_TARGETS_FILE, JSON.stringify(readFixture().filter((x) => x.targetId !== targetId)));
    return;
  }
  targetsCache.infos = null;
  await cdpCall('Target.closeTarget', { targetId });
}

export function readConfig(configPath) {
  try { return JSON.parse(fs.readFileSync(configPath, 'utf-8')); } catch { return {}; }
}

export function writeConfig(configPath, obj) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = configPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmp, configPath);
}

/** Browser contexts with tab count, e-mails seen in tab titles, and matching profile names. */
export function listContexts(targets, profiles = {}) {
  const byCtx = new Map();
  for (const t of targets) {
    const c = byCtx.get(t.browserContextId) || { id: t.browserContextId, tabs: 0, emails: new Set(), titles: [] };
    c.tabs++;
    for (const e of (t.title || '').match(EMAIL_RE) || []) c.emails.add(e.toLowerCase());
    c.titles.push(`${t.title || ''}\n${t.url || ''}`.toLowerCase());
    byCtx.set(t.browserContextId, c);
  }
  return [...byCtx.values()].map((c) => ({
    id: c.id,
    tabs: c.tabs,
    emails: [...c.emails].sort(),
    profiles: Object.entries(profiles)
      .filter(([, p]) => p?.anchor && c.titles.some((s) => s.includes(String(p.anchor).toLowerCase())))
      .map(([name]) => name),
  }));
}

/** Split a binding like `work,personal`, `work+personal` or `work personal` into unique names. */
export function parseProfileList(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(/[,+\s]+/);
  return [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
}

/** Resolve profile names to `Map<browserContextId, name>`, or `{error}` (fail closed). */
export function resolveProfiles(names, profiles, targets) {
  const contexts = new Map();
  for (const name of names) {
    const anchor = profiles?.[name]?.anchor;
    if (!anchor) return { error: `Unknown profile "${name}": add it with \`chrome-mcp-hub profiles add ${name} <anchor>\`.` };
    const ctxs = listContexts(targets, { [name]: { anchor } }).filter((c) => c.profiles.length);
    if (ctxs.length === 0) return { error: `Profile "${name}": no open tab contains its anchor "${anchor}"; open a tab of that profile showing the anchor.` };
    if (ctxs.length > 1) return { error: `Profile "${name}": anchor "${anchor}" matches ${ctxs.length} Chrome profiles; use a more specific anchor.` };
    contexts.set(ctxs[0].id, name);
  }
  return { contexts };
}

/** Parse `list_pages` text lines: `451: Title (https://url) [selected]`. */
export function parsePageLines(text) {
  const pages = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(PAGE_LINE_RE);
    if (m) { pages.push({ id: Number(m[1]), title: m[2], url: m[3], line }); continue; }
    const b = line.match(/^(\d+):\s(about:blank)(\s\[selected\])?\s*$/); // an untitled tab is listed as just its url, no parentheses
    if (b) pages.push({ id: Number(b[1]), title: '', url: b[2], line });
  }
  return pages;
}

/** list_pages shortens long titles to `prefix...`; compare exactly, or by prefix when shortened. */
function sameTitle(listed, actual) {
  const a = actual || '';
  if (listed === a) return true;
  if (!listed.endsWith('...')) return false;
  const prefix = listed.slice(0, -3).trimEnd();
  return prefix.length > 0 && a.startsWith(prefix);
}

/** Context of a page by url+title; null when unknown or ambiguous (same url+title in 2 contexts). */
export function pageContext(page, targets) {
  const ctxs = new Set(targets.filter((t) => t.url === page.url && (page.url === 'about:blank' || sameTitle(page.title, t.title))).map((t) => t.browserContextId)); // blank tabs: list_pages shows the url as title
  return ctxs.size === 1 ? [...ctxs][0] : null;
}

/** Keep only pages whose context is bound; annotate each kept line with ` [profile: name]`. */
export function filterListPages(text, targets, contexts) {
  const out = new Map(); // original line -> replacement or null
  for (const pg of parsePageLines(text)) {
    const name = contexts.get(pageContext(pg, targets));
    out.set(pg.line, name ? `${pg.line} [profile: ${name}]` : null);
  }
  return String(text).split('\n').map((l) => (out.has(l) ? out.get(l) : l)).filter((l) => l !== null).join('\n');
}
