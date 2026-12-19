import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 19333;
const TMP_CFG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-mcp-test-'));

// Tiny inline mock stdio MCP server (no Chrome needed in CI)
const MOCK_CHILD_CODE = `
import readline from 'node:readline';
const pages = {
  1: 'https://example.com/',
  2: 'https://mail.google.com/mail/u/0/',
  3: 'https://github.com/saman-taghavi/chrome-mcp-hub',
};
let selected = 1;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: m.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-chrome', version: '1.0' } }
    }) + '\\n');
    return;
  }
  if (m.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'list_pages' }, { name: 'select_page' }, { name: 'evaluate_script' }, { name: 'click' }] } }) + '\\n');
    return;
  }
  if (m.method === 'tools/call') {
    const { name, arguments: args = {} } = m.params;
    if (name === 'list_pages') {
      const text = '## Pages\\n' + Object.entries(pages).map(([id, u]) => id + ': Page ' + id + ' (' + u + ')' + (Number(id) === selected ? ' [selected]' : '')).join('\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } }) + '\\n');
      return;
    }
    if (name === 'select_page') {
      selected = args.pageId;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'Selected ' + selected }] } }) + '\\n');
      return;
    }
    if (name === 'evaluate_script' || name === 'click') {
      const pid = args.pageId ?? selected;
      const u = pages[pid] || 'unknown';
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: name + '@' + pid + ':' + u }] } }) + '\\n');
      return;
    }
  }
});
`;

function req(p, { method = 'GET', body, headers = {} } = {}, port = PORT) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

describe('chrome-mcp-hub', () => {
  let proc;

  before(async () => {
    proc = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), `--port=${PORT}`, '--debug'], {
      env: {
        ...process.env,
        CHROME_MCP_CONFIG_DIR: TMP_CFG_DIR,
        CHROME_MCP_CHILD_CMD: process.execPath,
        CHROME_MCP_CHILD_ARGS: JSON.stringify(['--input-type=module', '-e', MOCK_CHILD_CODE]),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (let i = 0; i < 30; i++) {
      try {
        const res = await req('/health');
        if (res.status === 200 && JSON.parse(res.body).initialized) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Daemon failed to initialize');
  });

  after(() => {
    if (proc && !proc.killed) proc.kill('SIGTERM');
    fs.rmSync(TMP_CFG_DIR, { recursive: true, force: true });
  });

  test('serves dashboard HTML and health JSON', async () => {
    const html = await req('/');
    assert.equal(html.status, 200);
    assert.match(html.body, /Chrome MCP Hub/);
    const health = await req('/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);
  });

  test('blocks browser CSRF Origin on /mcp and external Origin on /api', async () => {
    const mcp = await req('/mcp', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.com' } });
    assert.equal(mcp.status, 403);
    const api = await req('/api/pause', { method: 'POST', headers: { Origin: 'https://evil.com', 'X-Dashboard-Action': '1' } });
    assert.equal(api.status, 403);
  });

  test('blocks DNS rebinding non-local Host headers', async () => {
    const res = await req('/mcp', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Host: 'evil.com:' + PORT } });
    assert.equal(res.status, 403);
  });

  test('isolates concurrent multi-agent sessions per tab', async () => {
    const init = async (name) => {
      const r = await req(`/mcp?client=${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name, version: '1' } } }),
      });
      return r.headers['mcp-session-id'];
    };
    const [sidA, sidB] = await Promise.all([init('claude-code'), init('antigravity')]);
    await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidA }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'select_page', arguments: { pageId: 1 } } }) });
    await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidB }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'select_page', arguments: { pageId: 3 } } }) });

    const [resA, resB] = await Promise.all([
      req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidA }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'evaluate_script', arguments: {} } }) }),
      req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidB }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'evaluate_script', arguments: {} } }) }),
    ]);
    assert.match(JSON.parse(resA.body).result.content[0].text, /example\.com/);
    assert.match(JSON.parse(resB.body).result.content[0].text, /github\.com/);
  });

  test('enforces pause, read-only mode, and protected domains', async () => {
    // Populate page URL cache
    await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_pages', arguments: {} } }) });

    // Protected domain blocks tab #2 (mail.google.com)
    await req('/api/blocked-domains', { method: 'POST', headers: { 'X-Dashboard-Action': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ domains: ['mail.google.com'] }) });
    const blocked = await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'click', arguments: { pageId: 2 } } }) });
    assert.match(JSON.parse(blocked.body).result.content[0].text, /protected domain rule/);

    // Read-only blocks click on tab #1 but allows list_pages
    await req('/api/read-only', { method: 'POST', headers: { 'X-Dashboard-Action': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    const roBlocked = await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'click', arguments: { pageId: 1 } } }) });
    assert.match(JSON.parse(roBlocked.body).result.content[0].text, /Read-only mode/);
    const roAllowed = await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'list_pages', arguments: {} } }) });
    assert.match(JSON.parse(roAllowed.body).result.content[0].text, /## Pages/);
    await req('/api/read-only', { method: 'POST', headers: { 'X-Dashboard-Action': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) });

    // Global pause blocks all calls
    await req('/api/pause', { method: 'POST', headers: { 'X-Dashboard-Action': '1' } });
    const pausedRes = await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'list_pages', arguments: {} } }) });
    assert.match(JSON.parse(pausedRes.body).result.content[0].text, /paused by the user/);
    await req('/api/resume', { method: 'POST', headers: { 'X-Dashboard-Action': '1' } });
  });

  test('--stdio bridge proxies stdio-only harnesses (Pi/OMP) to the running daemon', async () => {
    const bridge = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--stdio', `--port=${PORT}`, '--client=pi'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = [];
    bridge.stdout.setEncoding('utf-8');
    const done = new Promise((resolve) => {
      bridge.stdout.on('data', (chunk) => {
        for (const l of chunk.split('\n').filter(Boolean)) lines.push(JSON.parse(l));
        if (lines.length >= 2) resolve();
      });
    });
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pi', version: '1' } } }) + '\n');
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_pages', arguments: {} } }) + '\n');
    await done;
    bridge.stdin.end();
    assert.equal(lines[0].id, 1);
    assert.match(lines[1].result.content[0].text, /## Pages/);
  });

  test('persists config, supports status CLI, restart-child, and logs/clear', async () => {
    const saved = JSON.parse(fs.readFileSync(path.join(TMP_CFG_DIR, 'config.json'), 'utf-8'));
    assert.deepEqual(saved.blockedDomains, ['mail.google.com']);

    const statusOut = execFileSync(process.execPath, [path.join(ROOT, 'server.mjs'), 'status', `--port=${PORT}`], { encoding: 'utf-8' });
    assert.match(statusOut, /chrome-mcp-hub v\d+\.\d+\.\d+/);

    const restart = await req('/api/restart-child', { method: 'POST', headers: { 'X-Dashboard-Action': '1' } });
    assert.equal(restart.status, 200);
    assert.equal(JSON.parse(restart.body).ok, true);

    const clr = await req('/api/logs/clear', { method: 'POST', headers: { 'X-Dashboard-Action': '1' } });
    assert.equal(clr.status, 200);
    const h = JSON.parse((await req('/health')).body);
    assert.equal(h.recentCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Profile scoping: mock child derives pages from the CHROME_MCP_TARGETS_FILE
// fixture (each target carries a mockPageId), like Chrome would.
// ---------------------------------------------------------------------------
const PORT2 = 19334;
const MOCK_PROFILE_CHILD = `
import readline from 'node:readline';
import fs from 'node:fs';
const F = process.env.CHROME_MCP_TARGETS_FILE;
const load = () => JSON.parse(fs.readFileSync(F, 'utf-8'));
const save = (t) => fs.writeFileSync(F, JSON.stringify(t));
let selected = 1;
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
const text = (s) => ({ content: [{ type: 'text', text: s }] });
const pagesText = () => '## Pages\\n' + load().map((t) => t.mockPageId + ': ' + t.title + ' (' + t.url + ')' + (t.mockPageId === selected ? ' [selected]' : '')).join('\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') return send(m.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } });
  if (m.method !== 'tools/call') return send(m.id, {});
  const { name, arguments: a = {} } = m.params;
  const t = load();
  if (name === 'list_pages') return send(m.id, text(pagesText()));
  if (name === 'select_page') { selected = a.pageId; return send(m.id, text('Selected ' + selected)); }
  if (name === 'new_page') {
    const ctx = fs.readFileSync(F + '.newctx', 'utf-8').trim();
    const id = Math.max(...t.map((x) => x.mockPageId)) + 1;
    t.push({ targetId: 'N' + id, type: 'page', url: a.url, title: '', browserContextId: ctx, mockPageId: id });
    save(t); selected = id; return send(m.id, text(pagesText()));
  }
  if (name === 'navigate_page') { t.find((x) => x.mockPageId === a.pageId).url = a.url; save(t); return send(m.id, text('navigated')); }
  if (name === 'close_page') { save(t.filter((x) => x.mockPageId !== a.pageId)); return send(m.id, text('closed')); }
  const pid = a.pageId ?? selected;
  return send(m.id, text(name + '@' + pid));
});
`;

const FIXTURE = () => [
  { targetId: 'T1', type: 'page', mockPageId: 1, browserContextId: 'ctxA', title: 'Inbox - me@work.com - Mail', url: 'https://mail.example/work' },
  { targetId: 'T2', type: 'page', mockPageId: 2, browserContextId: 'ctxB', title: 'Inbox - me@gmail.com - Gmail', url: 'https://mail.google.com/personal' },
  { targetId: 'T3', type: 'page', mockPageId: 3, browserContextId: 'ctxA', title: 'Docs', url: 'https://docs.example/a' },
  { targetId: 'T4', type: 'page', mockPageId: 4, browserContextId: 'ctxB', title: 'Docs', url: 'https://docs.example/a' },
  { targetId: 'T5', type: 'page', mockPageId: 5, browserContextId: 'ctxA', title: 'Wiki', url: 'https://wiki.example/' },
  { targetId: 'T6', type: 'page', mockPageId: 6, browserContextId: 'ctxC', title: 'Other', url: 'https://other.example/' },
];

describe('chrome-mcp-hub profile scoping', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-mcp-prof-'));
  const targetsFile = path.join(dir, 'targets.json');
  const cfgFile = path.join(dir, 'config.json');
  const env = { ...process.env, CHROME_MCP_CONFIG_DIR: dir, CHROME_MCP_TARGETS_FILE: targetsFile };
  const writeCfg = (extra = {}) => fs.writeFileSync(cfgFile, JSON.stringify({
    profiles: { work: { anchor: 'me@work.com' }, personal: { anchor: 'ME@gmail.com' }, ghost: { anchor: 'nobody@nowhere.com' } },
    ...extra,
  }));
  const call = async (mcpPath, name, args = {}, headers = {}) => {
    const r = await req(mcpPath, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }, PORT2);
    return JSON.parse(r.body).result.content[0].text;
  };
  let proc;

  before(async () => {
    fs.writeFileSync(targetsFile, JSON.stringify(FIXTURE()));
    fs.writeFileSync(targetsFile + '.newctx', 'ctxA');
    writeCfg();
    proc = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), `--port=${PORT2}`], {
      env: { ...env, CHROME_MCP_CHILD_CMD: process.execPath, CHROME_MCP_CHILD_ARGS: JSON.stringify(['--input-type=module', '-e', MOCK_PROFILE_CHILD]) },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    for (let i = 0; i < 30; i++) {
      try { if (JSON.parse((await req('/health', {}, PORT2)).body).initialized) return; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Daemon failed to initialize');
  });

  after(() => {
    if (proc && !proc.killed) proc.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('query-bound session sees only its profile, annotated; ambiguous pages dropped', async () => {
    const t = await call('/mcp?profile=work', 'list_pages');
    assert.match(t, /## Pages/);
    assert.match(t, /1: Inbox - me@work.com - Mail .*\[profile: work\]/);
    assert.match(t, /5: Wiki .*\[profile: work\]/);
    assert.doesNotMatch(t, /^2:/m);
    assert.doesNotMatch(t, /^[34]: Docs/m);
    assert.doesNotMatch(t, /^6:/m);
  });

  test('blocks foreign and ambiguous pages, allows own pages', async () => {
    assert.match(await call('/mcp?profile=work', 'click', { pageId: 2 }), /not in this profile/);
    assert.match(await call('/mcp?profile=work', 'click', { pageId: 3 }), /not in this profile/);
    assert.match(await call('/mcp?profile=work', 'select_page', { pageId: 6 }), /not in this profile/);
    assert.equal(await call('/mcp?profile=work', 'click', { pageId: 1 }), 'click@1');
    assert.match(await call('/mcp?profile=work', 'click'), /no page selected/);
  });

  test('multi-profile union via query list, header and path form', async () => {
    for (const [p, h] of [['/mcp?profile=work,personal', {}], ['/mcp', { 'X-Chrome-Profile': 'work, personal' }], ['/mcp/work+personal', {}]]) {
      const t = await call(p, 'list_pages', {}, h);
      assert.match(t, /1: .*\[profile: work\]/);
      assert.match(t, /2: .*\[profile: personal\]/);
      assert.doesNotMatch(t, /^6:/m);
      assert.equal(await call(p, 'click', { pageId: 2 }, h), 'click@2');
      assert.match(await call(p, 'click', { pageId: 6 }, h), /not in this profile/);
    }
  });

  test('unbound session is unchanged', async () => {
    const t = await call('/mcp', 'list_pages');
    assert.match(t, /^6: Other/m);
    assert.doesNotMatch(t, /\[profile:/);
    assert.equal(await call('/mcp', 'click', { pageId: 2 }), 'click@2');
  });

  test('unknown profile and unmatched anchor fail closed', async () => {
    assert.match(await call('/mcp?profile=nope', 'list_pages'), /Unknown profile "nope"/);
    assert.match(await call('/mcp?profile=ghost', 'click', { pageId: 1 }), /no open tab contains its anchor/);
    assert.match(await call('/mcp?profile=work,nope', 'list_pages'), /Unknown profile "nope"/);
  });

  test('new_page opens inside the bound profile (profile arg, default first, unbound arg blocked)', async () => {
    const targets = () => JSON.parse(fs.readFileSync(targetsFile, 'utf-8'));
    const last = () => targets().at(-1);

    const single = await call('/mcp?profile=work', 'new_page', { url: 'https://real.example/' });
    assert.match(single, /Opened in profile: work/);
    assert.doesNotMatch(single, /first bound profile/);
    assert.deepEqual([last().browserContextId, last().url], ['ctxA', 'https://real.example/']);

    const missing = await call('/mcp?profile=work,personal', 'new_page', { url: 'https://real.example/b' });
    assert.match(missing, /Opened in profile: work.*first bound profile was used/s);
    assert.equal(last().browserContextId, 'ctxA');

    const chosen = await call('/mcp?profile=work,personal', 'new_page', { url: 'https://real.example/c', profile: 'personal' });
    assert.match(chosen, /Opened in profile: personal/);
    assert.deepEqual([last().browserContextId, last().url], ['ctxB', 'https://real.example/c']);

    const blank = await call('/mcp?profile=personal', 'new_page', { url: 'about:blank' });
    assert.match(blank, /Opened in profile: personal/);
    assert.equal(last().url, 'about:blank');

    assert.match(await call('/mcp?profile=work', 'new_page', { url: 'https://x.example/', profile: 'personal' }), /not bound to this session/);

    // createTarget refused for a context: the window.open fallback branch is used instead
    const fx = FIXTURE();
    fx.find((x) => x.browserContextId === 'ctxB').createTargetFails = true;
    fs.writeFileSync(targetsFile, JSON.stringify(fx));
    assert.match(await call('/mcp?profile=personal', 'new_page', { url: 'https://real.example/d' }), /Opened in profile: personal/);
    assert.deepEqual([last().targetId[0], last().browserContextId, last().url], ['W', 'ctxB', 'https://real.example/d']);
    fs.writeFileSync(targetsFile, JSON.stringify(FIXTURE()));
  });

  test('defaultProfile applies to unbound sessions; requireProfile fails them closed; config is re-read live', async () => {
    writeCfg({ defaultProfile: 'work' });
    const t = await call('/mcp', 'list_pages');
    assert.match(t, /\[profile: work\]/);
    assert.doesNotMatch(t, /^2:/m);
    assert.match(await call('/mcp?profile=personal', 'list_pages'), /^2: .*\[profile: personal\]/m);

    writeCfg({ requireProfile: true });
    assert.match(await call('/mcp', 'list_pages'), /requires a profile/);
    assert.match(await call('/mcp?profile=work', 'list_pages'), /\[profile: work\]/);
    writeCfg();
  });

  test('GET /api/profiles lists contexts with emails and names; sessions report their profiles', async () => {
    const r = await req('/api/profiles', { headers: { 'X-Dashboard-Action': '1' } }, PORT2);
    const d = JSON.parse(r.body);
    assert.equal(d.contexts.length, 3);
    const a = d.contexts.find((c) => c.id === 'ctxA');
    assert.deepEqual(a.emails, ['me@work.com']);
    assert.deepEqual(a.profiles, ['work']);
    assert.equal(a.tabs, 3);
    const h = JSON.parse((await req('/health', {}, PORT2)).body);
    assert.ok(h.sessions.some((s) => s.profiles.includes('work')));
  });

  test('profiles CLI lists, adds and removes; the running daemon picks changes up', async () => {
    const cli = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'server.mjs'), 'profiles', ...a], { encoding: 'utf-8', env });
    assert.match(cli(), /me@gmail.com/);
    assert.match(cli(), /name: work/);
    cli('add', 'late', 'wiki');
    assert.match(await call('/mcp?profile=late', 'list_pages'), /5: Wiki .*\[profile: late\]/);
    cli('remove', 'late');
    assert.match(await call('/mcp?profile=late', 'list_pages'), /Unknown profile "late"/);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(cfgFile, 'utf-8')).profiles).sort(), ['ghost', 'personal', 'work']);
  });
});

describe('profiles.pageContext', () => {
  test('matches tabs whose title list_pages shortened with "..."; stays ambiguity-safe', async () => {
    const { pageContext } = await import('../profiles.mjs');
    const targets = [
      { url: 'https://a.test/', title: 'A very long page title that list_pages will certainly cut short', browserContextId: 'ctx1' },
      { url: 'https://b.test/', title: 'Same', browserContextId: 'ctx1' },
      { url: 'https://b.test/', title: 'Same', browserContextId: 'ctx2' },
    ];
    assert.equal(pageContext({ url: 'https://a.test/', title: 'A very long page title that list_pages will cert...' }, targets), 'ctx1');
    assert.equal(pageContext({ url: 'https://a.test/', title: 'Another title...' }, targets), null);
    assert.equal(pageContext({ url: 'https://b.test/', title: 'Same' }, targets), null);
  });
});

describe('profiles.parsePageLines', () => {
  test('reads untitled tabs that list_pages prints without parentheses', async () => {
    const { parsePageLines } = await import('../profiles.mjs');
    const pages = parsePageLines('## Pages\n4: Title (https://a.test/) [selected]\n33: about:blank');
    assert.deepEqual(pages.map((p) => [p.id, p.url]), [[4, 'https://a.test/'], [33, 'about:blank']]);
  });
});
