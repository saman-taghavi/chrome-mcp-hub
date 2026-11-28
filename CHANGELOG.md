# Changelog

All notable changes to `chrome-mcp-daemon` are documented here (managed with [`changelogen`](https://github.com/unjs/changelogen)).

## [v1.1.0](https://github.com/saman-taghavi/chrome-mcp-daemon/compare/v1.0.0...v1.1.0) (2026-11-28)

### Features
- Persistent config in `~/.config/chrome-mcp-daemon/config.json` (Protected Domains & Read-Only mode survive restarts)
- `chrome-mcp-daemon install [--dry-run]` auto-configures Claude Code, Antigravity, Cursor, OpenCode, Codex, Gemini CLI, and Pi
- `chrome-mcp-daemon status` terminal health check
- Live SSE glassmorphism dashboard with 1-click tab domain protection, Chrome remote-debug preflight banner, Reconnect button, Clear Logs, toasts, and `R`/`P` keyboard shortcuts
- Automated CI release workflow (`npm publish --provenance` + GitHub Release on `v*` tags) and GitHub Pages landing site

## [v1.0.0](https://github.com/saman-taghavi/chrome-mcp-daemon/releases/tag/v1.0.0) (2026-11-28)

### Features
- Initial release: persistent multi-agent Streamable HTTP + `--stdio` MCP bridge for `chrome-devtools-mcp --autoConnect`
- Per-session tab isolation, FIFO tool-call queue, Pause/Resume kill-switch, Read-Only mode, per-agent Mute/Drop, Protected Domains, and structured debug logging
- Loopback-only binding with browser CSRF `Origin` and DNS-rebinding `Host` guards
