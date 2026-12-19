# Changelog

All notable changes to `chrome-mcp-hub` are documented here (managed with [`changelogen`](https://github.com/unjs/changelogen)).

## v1.2.0

### Features
- Profile scoping: bind an MCP session to one or several Chrome profiles via `/mcp?profile=a,b`, `/mcp/a+b` or `X-Chrome-Profile`; `list_pages` is filtered and annotated, foreign tabs are blocked, `new_page` is verified and closed if it lands elsewhere
- `chrome-mcp-hub profiles [add <name> <anchor> | remove <name>]` CLI, `GET /api/profiles` and a dashboard panel
- `new_page` for bound sessions opens the tab inside the chosen profile via `Target.createTarget` (optional `profile` argument; falls back to `window.open` from the profile's own tab when Chrome refuses `createTarget`); `npm run test:live` checks it against a real Chrome
- One shared, lazily opened Chrome websocket (multiplexed, reconnects once, `getTargets` cached ~300 ms) so Chrome's remote-debugging prompt is not triggered repeatedly
- Config `defaultProfile` and `requireProfile`
- Requires Node >= 22 (global WebSocket)

## [v1.1.2](https://github.com/saman-taghavi/chrome-mcp-hub/compare/v1.1.1...v1.1.2) (2026-11-28)

### Documentation
- Point npm `homepage` directly to the GitHub Pages docs site (`https://saman-taghavi.github.io/chrome-mcp-hub/`)
- Highlight single-line AI-agent Quick Start prompt at the top of README and docs site

## [v1.1.1](https://github.com/saman-taghavi/chrome-mcp-hub/compare/v1.1.0...v1.1.1) (2026-11-28)

### Documentation
- Add CI, npm, MIT, and GitHub Pages badges to README
- Add one-command setup (`npx -y chrome-mcp-hub install && npx -y chrome-mcp-hub`), copyable AI-agent setup prompt, and `llms.txt`

## [v1.1.0](https://github.com/saman-taghavi/chrome-mcp-hub/compare/v1.0.0...v1.1.0) (2026-11-28)

### Features
- Persistent config in `~/.config/chrome-mcp-hub/config.json` (Protected Domains & Read-Only mode survive restarts)
- `chrome-mcp-hub install [--dry-run]` auto-configures Claude Code, Antigravity, Cursor, OpenCode, Codex, Gemini CLI, and Pi
- `chrome-mcp-hub status` terminal health check
- Live SSE glassmorphism dashboard with 1-click tab domain protection, Chrome remote-debug preflight banner, Reconnect button, Clear Logs, toasts, and `R`/`P` keyboard shortcuts
- Automated CI release workflow (`npm publish --provenance` + GitHub Release on `v*` tags) and GitHub Pages landing site

## [v1.0.0](https://github.com/saman-taghavi/chrome-mcp-hub/releases/tag/v1.0.0) (2026-11-28)

### Features
- Initial release: persistent multi-agent Streamable HTTP + `--stdio` MCP bridge for `chrome-devtools-mcp --autoConnect`
- Per-session tab isolation, FIFO tool-call queue, Pause/Resume kill-switch, Read-Only mode, per-agent Mute/Drop, Protected Domains, and structured debug logging
- Loopback-only binding with browser CSRF `Origin` and DNS-rebinding `Host` guards
