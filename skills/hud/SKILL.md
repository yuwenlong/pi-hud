---
name: hud
description: Diagnose, configure, preview, and manage pi-hub HUD statusline in pi and omp via /hud subcommands and pi-hub CLI.
---

# pi-hub HUD Skill (`/hud`)

Use this skill when the user wants to inspect, toggle, refresh, switch presets/layouts, or troubleshoot the `pi-hub` statusline and multi-provider quota HUD inside `pi` (`@earendil-works/pi-coding-agent`) or `omp` (`Oh My Pi`).

## Slash Command Reference (`/hud`)

Inside an active `pi` or `omp` interactive session, use `/hud` with the following subcommands (implemented in `src/commands/hud.ts`):

| Subcommand | Description |
| :--- | :--- |
| `/hud` or `/hud status` | Show current HUD configuration, active placement, runtime host (`pi` vs `omp`), and provider quota summary. |
| `/hud minimal` \| `/hud essential` \| `/hud full` | Apply a display preset controlling which telemetry elements are visible (`minimal`, `essential`, or `full`). |
| `/hud compact` \| `/hud expanded` | Switch `lineLayout` between `compact` and `expanded`. |
| `/hud quota active` | Focus HUD on the currently active model's quota & telemetry (`display.quotaStyle = "active"`). |
| `/hud quota table` \| `/hud quota all` | Expand the two-column multi-provider quota comparison table below the main statuslines (`display.quotaStyle = "table"`). |
| `/hud quota compact` | Show single-line condensed quota bar pills for configured providers (`display.quotaStyle = "compact"`). |
| `/hud quota minimal` | Show minimal quota display for the active model (`display.quotaStyle = "minimal"`). |
| `/hud quota refresh` | Force an immediate background refresh of all configured provider usage/quota endpoints. |
| `/hud placement auto` \| `/hud placement footer` \| `/hud placement widget` | Switch HUD mounting mode (`footer`: replace/enhance bottom footer while preserving `footerData.getExtensionStatuses()`; `widget`: mount as a `belowEditor` widget to coexist alongside custom footers like `@liziy/token-stats`). |
| `/hud lang auto` \| `/hud lang zh-Hans` \| `/hud lang zh-Hant` \| `/hud lang en` | Switch HUD display language. |
| `/hud hide` \| `/hud show` \| `/hud toggle` | Hide, show, or toggle HUD visibility in the current session. |
| `/hud reload` | Reload `config.json` from disk and refresh VCS and quota probes. |
| `/hud doctor` | Force-refresh configured quotas and report host capabilities (`setFooter`/`setHeader`/`ompUsage`), effective placement, config/cache paths, active model `detectInputScope` & cache hit rate, per-provider quota statuses/sources, and `pi` footer coexistence tips. |
| `/hud help` | Display `/hud` subcommand help. |

## CLI Management (`node ~/.pi-hub/bin/pi-hub.mjs`)

When operating from a shell outside `pi` or `omp`, use the standalone Node.js CLI (`node ~/.pi-hub/bin/pi-hub.mjs`, or `pi-hub` if you have run `npm link` or added `bin/` to `PATH`):

```bash
# Link extension into ~/.pi/agent/extensions/pi-hub and/or ~/.omp/agent/extensions/pi-hub
# (respects PI_CODING_AGENT_DIR, OMP_AGENT_DIR, and OMP_HOME)
node ~/.pi-hub/bin/pi-hub.mjs install [--target=auto|pi|omp|both] [--placement=auto|footer|widget] [--quota=active|table|compact|minimal]

# Inspect Node version (>=22.18.0), symlink health, coexistence (@liziy/token-stats, rtk.ts), and credential metadata
node ~/.pi-hub/bin/pi-hub.mjs doctor [--json]

# Read or update configuration from terminal
node ~/.pi-hub/bin/pi-hub.mjs config get
node ~/.pi-hub/bin/pi-hub.mjs config set display.quotaStyle table
node ~/.pi-hub/bin/pi-hub.mjs config set placement widget
node ~/.pi-hub/bin/pi-hub.mjs config set language zh-Hans
node ~/.pi-hub/bin/pi-hub.mjs config preset full
node ~/.pi-hub/bin/pi-hub.mjs config reset

# Remove extension symlinks (add --purge to remove config/cache directories)
node ~/.pi-hub/bin/pi-hub.mjs uninstall [--target=auto|pi|omp|both] [--purge]
```

## Troubleshooting Guide

1. **Coexistence with `@liziy/token-stats` in `pi`**:
   - Both `pi-hub` (in `footer` mode) and `@liziy/token-stats` register `ctx.ui.setFooter(...)`.
   - To run both simultaneously without overriding each other's footer, run `/hud placement widget` (or `node ~/.pi-hub/bin/pi-hub.mjs config set placement widget`). Alternatively, `pi-hub` natively includes per-model TPS, cache hit rate (`detectInputScope`), and session cost so `@liziy/token-stats` can be disabled in `~/.pi/agent/settings.json`.
2. **Coexistence with `rtk.ts` / `plan-guard` / `pi-mcp-adapter`**:
   - Extensions that publish status via `ctx.ui.setStatus(id, text)` are automatically preserved and rendered by `pi-hub` through `footerData.getExtensionStatuses()` when `display.showExtensionStatuses` is `true`.
3. **Provider Quota Scope & Graceful Degradation to Session Telemetry**:
   - `pi-hub` includes **10 built-in HTTP quota/balance fetchers** (`kimi`, `glm`, `zai`, `minimax`, `deepseek`, `commandcode`, `opencode-go`, `anthropic` OAuth, `openai-codex` OAuth, `github-copilot`).
   - Under **`omp`**, additional providers such as **Google Antigravity** and **Gemini CLI** are supported via native `authStorage.usage.reports()` passthrough.
   - Under **`pi`** (or for pure API keys without a remote quota endpoint), unsupported providers automatically degrade gracefully to showing real-time Session Cost, Token I/O, TPS, and Cache Hit Rate (`detectInputScope`).
   - Run `node ~/.pi-hub/bin/pi-hub.mjs doctor` in shell or `/hud doctor` in session to verify detected credentials (`auth.json`, `models.json`, `agent.db`, or env vars) and quota adapter statuses.
