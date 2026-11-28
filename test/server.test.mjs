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
  3: 'https://github.com/saman-taghavi/chrome-mcp-daemon',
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

function req(p, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

describe('chrome-mcp-daemon', () => {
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
    assert.match(html.body, /Chrome MCP Daemon/);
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
    assert.match(statusOut, /chrome-mcp-daemon v1\.1\.0/);

    const restart = await req('/api/restart-child', { method: 'POST', headers: { 'X-Dashboard-Action': '1' } });
    assert.equal(restart.status, 200);
    assert.equal(JSON.parse(restart.body).ok, true);

    const clr = await req('/api/logs/clear', { method: 'POST', headers: { 'X-Dashboard-Action': '1' } });
    assert.equal(clr.status, 200);
    const h = JSON.parse((await req('/health')).body);
    assert.equal(h.recentCalls.length, 0);
  });
});
