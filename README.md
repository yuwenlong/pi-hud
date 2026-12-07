# pi-hud

> Real-time HUD Statusline, Multi-Provider Quota Monitor & Precision Telemetry Extension for **`pi`** (`@earendil-works/pi-coding-agent`) and **`omp`** (`Oh My Pi`).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-339933)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-success)](#key-features)

[简体中文](./README_zh.md) | **English**

Community link · [LINUX DO](https://linux.do/)

---

## Preview

### 1. Default Expanded Mode (`lineLayout = "expanded"`, `display.quotaStyle = "active"`)

```text
[kimi-coding | Kimi K3 ● max]  pi-hud git:(main *↑1)  pi  Cost $0.05  64.2 tok/s  3m20s
Context ████░░░░░░ 38% (in: 12k, cache: 48k, out: 3k)  5h: ██████ 100.00% ~2h1m  7d: █████░ 89.00% ~3d2h  RAM ██████░░░░ 63% (14.2GB / 22.5GB)  Cache Hit █████████░ 89.2%
2 AGENTS.md  6 MCP  2 Ext
Tokens: 63k (in:12k out:3k cache:48k)
✓ bash ×3
▸ [2/3] Implement multi-model quota table
rtk: active
```

### 2. Multi-Provider Quota Table (`display.quotaStyle = "table"` or `/hud quota all`)

```text
[kimi-coding | Kimi K3 ● max]  pi-hud git:(main)  pi  Cost $0.06  78.5 tok/s  5m12s
Context ████░░░░░░ 37% (in: 10k, cache: 42k, out: 2.5k)  RAM ██████░░░░ 63% (14.2GB / 22.5GB)  Cache Hit █████████░ 92.1%
  ───────────────────────────────────────────────────────────────────────────────
  ▸Kimi 5h        █████░  81.00% ~1h42m │  Claude 5h      ████░░  72.00% ~2h14m
   Kimi 7d        ██████  95.00%  ~5d2h │  Claude 7d      █████░  84.00%  ~4d8h
   GLM 5h         █████░  90.00% ~3h05m │  DeepSeek Balance               $42.80
  ───────────────────────────────────────────────────────────────────────────────
```

### 3. `omp` (`Oh My Pi`) `belowEditor` Widget (`lineLayout = "compact"`, `display.quotaStyle = "compact"`) + Native Statusline

```text
╭─ Editor (omp) ───────────────────────────────────────────────────────────────────────────────────╮
│ > /hud compact                                                                                   │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
[openai-codex | GPT-5.3 Codex ◕ xhigh]  pi-hud git:(main)  Context ████░░░░░░ 41%  5h: ███░░░ 54.00% ~58m  Cache Hit █████████░ 86.4%  Cost $0.09  71.0 tok/s  4m05s  omp
▸Codex: 5h██░ 7d██░  Kimi: 5h██░ 7d███  Claude: 5h██░ 7d██░  DeepSeek: ¥42.80
[GPT-5.3 Codex ◕] │ ctx:41% │ 5h:54.0% │ CH:86% │ $0.09
```

---

## Key Features

- **Dual-Engine Native Architecture (`pi` & `omp`)**:
  - Zero external runtime dependencies (`"dependencies": {}`), built exclusively on Node.js built-in modules and host TUI APIs.
  - Auto-adapts to **`pi`** (`@earendil-works/pi-coding-agent` via `ctx.ui.setFooter` / `ctx.ui.setWidget`) and **`omp`** (`Oh My Pi` via `belowEditor` widget + native `ctx.modelRegistry.authStorage.usage.reports()` passthrough).
- **Intelligent Multi-Model & Multi-Provider Real-Time Quota / Balance**:
  - **10 Built-in HTTP Quota & Balance Fetchers** (`src/quota/providers.ts`): **Kimi Code**, **GLM / Zhipu**, **Z.ai**, **MiniMax**, **DeepSeek**, **Command Code**, **OpenCode Go**, **Anthropic Claude OAuth**, **OpenAI Codex (OAuth)**, and **GitHub Copilot**.
  - **`omp` Native Usage Passthrough**: **Google Antigravity**, **Gemini CLI**, and other `omp`-managed providers are supported under `omp` via `authStorage.usage.reports()` (`src/quota/omp-bridge.ts`) alongside `omp`'s SQLite `agent.db` credentials. Under `pi`, providers without a built-in HTTP fetcher gracefully fall back to session telemetry.
  - **Graceful Degradation for Pure API-Key Models**: Standard API keys (such as `sk-ant-api...`, `OPENAI_API_KEY`, or OpenRouter) automatically display clean session telemetry (Session Cost, Input/Output Tokens, live TPS, and Cache Hit Rate) without noisy quota errors.
- **Precision Per-Model Cache Hit Calculation (`detectInputScope`)**:
  - Automatically detects whether a provider reports `input` tokens as *total input* or *un-cached input only* via heuristic calibration (`cacheRead / totalInput > 1.25`), preventing >100% or skewed cache hit percentages across mixed-model sessions.
- **Harmonious Extension Coexistence**:
  - In `footer` mode, `pi-hud` automatically reads and renders `footerData.getExtensionStatuses()`, preserving status badges from **`rtk.ts`**, **`plan-guard`**, **`pi-mcp-adapter`**, and **`ponytail`**.
  - Supports one-command switching to **`widget` mode** (`/hud placement widget`) to run side-by-side with **`@liziy/token-stats`** without footer conflicts.

---

## One-Line Installation

The install scripts clone the repository to `~/.pi-hud` (customizable via `PI_HUD_INSTALL_DIR`). They link `extensions/pi-hud`, `skills/pi-hud`, and `skills/pi-hud-config` in the chosen agent directory. The default directories are `~/.pi/agent` and `~/.omp/agent`. The scripts honor `PI_CODING_AGENT_DIR`, `OMP_AGENT_DIR`, and `OMP_HOME`, as well as Oh My Pi's `PI_CONFIG_DIR` and `OMP_PROFILE` with `PI_PROFILE` as its legacy alias. Requires **Node.js >= 22.18.0**.

### Linux / macOS / WSL

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/yuwenlong/pi-hud/main/scripts/install.sh)
```

Or install from a local git clone:

```bash
git clone https://github.com/yuwenlong/pi-hud.git ~/.pi-hud
bash ~/.pi-hud/scripts/install.sh
```

### Windows (PowerShell)

```powershell
# Default installation (no arguments)
irm https://raw.githubusercontent.com/yuwenlong/pi-hud/main/scripts/install.ps1 | iex
```

To pass installation flags (such as `--target=both`), clone or download the repository first and invoke the local script:

```powershell
git clone https://github.com/yuwenlong/pi-hud.git "$HOME\.pi-hud"
& "$HOME\.pi-hud\scripts\install.ps1" --target=both
```

### Install Options

You can pass flags to `scripts/install.sh`, `scripts/install.ps1`, or `node ~/.pi-hud/bin/pi-hud.mjs install`:

```bash
# Target a specific engine (auto | pi | omp | both)
bash ~/.pi-hud/scripts/install.sh --target=both

# Start in widget mode (ideal if you want to keep @liziy/token-stats footer)
bash ~/.pi-hud/scripts/install.sh --placement=widget

# Enable the multi-provider quota comparison table by default
bash ~/.pi-hud/scripts/install.sh --quota=table
```

When an existing configuration belongs to another application or lives in a linked directory, the installer preserves it. Use the default data directory or choose a directory for pi-hud before asking the installer to write configuration changes.

### Upgrading from `pi-hub` (v0.1.1 and earlier)

1. Close Pi and Oh My Pi. Remove the old extension entry from each host where you installed it. For a symlink or junction, check its target and unlink only the entry in `extensions/`. The old installer used `~/.pi/agent/extensions/pi-hub` and `~/.omp/agent/extensions/pi-hub`. Include any custom agent directories or manually chosen link names. Move any old copied extension directory outside `extensions/`.
2. If you used Pi's package manager, run `pi remove <source>` with the source shown by `pi list`. Add `--local` from the project for a project package. If you configured an `extensions` path in Pi's `settings.json`, remove that entry. For Oh My Pi, remove the matching path from `extensions` in the user or project `config.yml` or `config.yaml`, or from the older `settings.json`. Use `omp config path` to locate the active user directory. Use `omp config list --scope=global --json` or `omp config list --scope=project --json` from the project root to find YAML entries.
3. If you ran `omp plugin link` or `omp plugin install`, run `omp plugin uninstall pi-hub` with the scope you used to install it. The plugin directory can be under `~/.omp`, a project ancestor's `.omp`, or `$XDG_DATA_HOME/omp`. If the old name is already absent after moving or updating the checkout, verify the target of the `node_modules/pi-hub` link in that plugin directory before unlinking it.
4. Install `pi-hud` using the instructions above and restart your host. Choose one installation method per host. For host-managed installations, use `pi install git:github.com/yuwenlong/pi-hud` or `omp plugin link <path-to-pi-hud>`. If you previously ran `npm link` for the old CLI, run `npm unlink -g pi-hub` and rerun `npm link` from the new checkout.

The new release reads your old `pi-hub/config.json` and project `.pi-hub.json` when it cannot load the corresponding new files. Configuration changes are saved to `pi-hud/config.json` or your custom data directory. An existing complete HUD configuration generated by the old CLI can be updated in place in a custom data directory. You can also copy your old configuration to the new path if that path is still empty. `/hud` works as before.

If you customized environment variables, rename the `PI_HUB_` prefix to `PI_HUD_`. This applies to `INSTALL_DIR`, `REPO_URL`, `DIR`, `HOST`, `LANG`, and `ASCII`. Existing names still work as fallbacks. Use `node ~/.pi-hud/bin/pi-hud.mjs config path --target=both` to show the new write paths.

---

## Uninstallation

### Linux / macOS / WSL

```bash
# Remove extension and skill symlinks (keeps config)
bash ~/.pi-hud/uninstall.sh

# Remove symlinks and purge unused, installer-owned files
bash ~/.pi-hud/uninstall.sh --purge
```

### Windows (PowerShell)

```powershell
# Remove extension and skill junctions
& "$HOME\.pi-hud\uninstall.ps1"

# Also purge unused, installer-owned files
& "$HOME\.pi-hud\uninstall.ps1" --purge
```

For a host-managed installation, use `pi remove <source>` or `omp plugin uninstall pi-hud`.

`--purge` removes verified installer-owned config and cache files and a clean checkout created by the installer once their host links are gone. It preserves resources still used by another host, pre-existing files without a receipt, linked data directories, and manual checkouts. Without a supported Node.js CLI, the scripts can unlink recognized extensions and skills and keep the data and checkout.

---

## `/hud` Slash Command Cheat Sheet

Run these commands directly inside `pi` or `omp`:

| Command | Description |
| :--- | :--- |
| `/hud` or `/hud status` | Display current HUD status, runtime host, active placement, and quota summary |
| `/hud minimal` \| `/hud essential` \| `/hud full` | Switch display preset (`minimal`, `essential`, or `full`) |
| `/hud compact` \| `/hud expanded` | Switch line layout mode (`compact` or `expanded`) |
| `/hud quota active` | Focus HUD on the currently active model's quota & telemetry (default) |
| `/hud quota table` \| `/hud quota all` | Expand the two-column multi-provider quota comparison table |
| `/hud quota compact` | Show condensed single-line quota pills for configured providers |
| `/hud quota minimal` | Show minimal quota indicator for the active model |
| `/hud quota refresh` | Force immediate refresh of all configured provider usage/quota data |
| `/hud placement auto` | Auto-select best placement (`footer` on `pi`, `widget` on `omp`) |
| `/hud placement footer` | Mount as custom footer (passes through `rtk.ts` & other extension statuses) |
| `/hud placement widget` | Mount as `belowEditor` widget (coexists with `@liziy/token-stats`) |
| `/hud lang auto` \| `/hud lang zh-Hans` \| `/hud lang zh-Hant` \| `/hud lang en` | Switch HUD display language |
| `/hud hide` \| `/hud show` \| `/hud toggle` | Hide, show, or toggle HUD visibility |
| `/hud reload` | Reload `config.json` and refresh VCS/Quota probes |
| `/hud doctor` | Refresh quotas and report host capabilities, effective mount, config/cache paths, active model input scope (`detectInputScope`) & cache hit rate, provider quota statuses, and `pi` footer coexistence tips |
| `/hud help` | Show `/hud` subcommand help |

---

## Configuration Reference

Configuration is stored in:
- **`pi`**: `~/.pi/agent/pi-hud/config.json` (or `$PI_CODING_AGENT_DIR/pi-hud/config.json`)
- **`omp`**: `~/.omp/agent/pi-hud/config.json` (or `$OMP_AGENT_DIR/pi-hud/config.json`, `$OMP_HOME/agent/pi-hud/config.json`)
- **Project override (optional)**: `<cwd>/.pi-hud.json`

Inspect or modify settings from your terminal via `node ~/.pi-hud/bin/pi-hud.mjs` (or `pi-hud` if you ran `npm link`):

```bash
node ~/.pi-hud/bin/pi-hud.mjs doctor
node ~/.pi-hud/bin/pi-hud.mjs config get
node ~/.pi-hud/bin/pi-hud.mjs config set display.quotaStyle table
node ~/.pi-hud/bin/pi-hud.mjs config set placement widget
node ~/.pi-hud/bin/pi-hud.mjs config set language zh-Hans
node ~/.pi-hud/bin/pi-hud.mjs config preset full
node ~/.pi-hud/bin/pi-hud.mjs config reset
```

### Top-Level Options

| Option | Values | Default | Description |
| :--- | :--- | :--- | :--- |
| `language` | `"auto"` \| `"en"` \| `"zh"` \| `"zh-Hans"` \| `"zh-Hant"` \| `"zh-TW"` | `"auto"` | Display language (`auto` detects from environment locale) |
| `preset` | `"minimal"` \| `"essential"` \| `"full"` \| `"custom"` | `"full"` | Telemetry segment visibility preset |
| `lineLayout` | `"compact"` \| `"expanded"` | `"expanded"` | Condensed lines vs multi-line expanded layout |
| `placement` | `"auto"` \| `"footer"` \| `"widget"` | `"auto"` | UI mounting location (`footer` on `pi`, `widget` on `omp`) |
| `showSeparators` | `true` \| `false` | `false` | Show horizontal separator line above activity lines in expanded layout and `│` separators between inline segments |
| `pathLevels` | `1` \| `2` \| `3` \| `"full"` | `1` | Number of directory levels shown for project path |
| `maxWidth` | `number` (`0` = unlimited) | `0` | Optional maximum column width cap (`0` uses full terminal width) |
| `forceMaxWidth` | `true` \| `false` | `false` | Force `maxWidth` even when no terminal width is reported |
| `elementOrder` | `HudElement[]` | `["project", "context", "usage", ...]` | Custom ordering of 15 HUD telemetry elements |
| `gitStatus` | `{ enabled, showDirty, showAheadBehind, showFileStats, pushWarningThreshold, pushCriticalThreshold }` | `enabled: true`, `showDirty: true`, `showAheadBehind: true`, `showFileStats: true`, `pushWarningThreshold: 5`, `pushCriticalThreshold: 15` | Git branch, working tree status, file stats, and push ahead thresholds |
| `jjStatus` | `{ enabled, showChangeId, showBookmarks, showEmpty, showConflict }` | all `true` | Jujutsu (`jj`) repository status options |
| `quotaProviderOverrides` | `Record<string, string>` | `{}` | Map custom provider aliases to built-in quota adapters |
| `disabledQuotaProviders` | `string[]` | `[]` | Providers excluded from background quota polling |
| `quotaRefreshIntervalMs` | `number` (`>= 5000`) | `30000` | Background provider quota polling interval (ms) |

### `display.*` Options

| Option | Values | Default | Description |
| :--- | :--- | :--- | :--- |
| `display.quotaStyle` | `"active"` \| `"table"` \| `"compact"` \| `"minimal"` | `"active"` | Quota & balance display layout (`table` expands two-column table) |
| `display.usageValue` | `"remaining"` \| `"used"` | `"remaining"` | Show remaining percentage or used percentage for quotas |
| `display.usageBarEnabled` | `true` \| `false` | `true` | Render block progress bars for quota windows |
| `display.usageDecimals` | `true` \| `false` | `true` | Show 2 decimal places (`81.00%`) vs integer (`81%`) |
| `display.usageCompact` | `true` \| `false` | `false` | Condensed quota window formatting |
| `display.columnWidth` | `number` (`30`..`60` in table layout) | `38` | Column alignment width in `table` quota mode |
| `display.timeFormat` | `"relative"` \| `"absolute"` \| `"both"` | `"relative"` | Quota reset countdown format (`~2h14m` vs clock time) |
| `display.hourCycle` | `"auto"` \| `"h12"` \| `"h24"` | `"auto"` | Clock format when `timeFormat` includes absolute time |
| `display.showResetLabel` | `true` \| `false` | `true` | Show reset countdown label on quota windows |
| `display.showModel` / `showProvider` | `true` \| `false` | `true` / `true` | Show active model name and provider badge |
| `display.providerName` / `modelOverride` | `string` | `""` / `""` | Custom override labels for provider or model display |
| `display.modelFormat` | `"full"` \| `"compact"` \| `"short"` | `"full"` | Model display name verbosity |
| `display.showEffortLevel` / `effortFormat` | `boolean` / `"symbol"` \| `"text"` \| `"both"` | `true` / `"both"` | Thinking effort badge (`● max`, `◑ high`) |
| `display.showContextBar` / `contextValue` | `boolean` / `"percent"` \| `"tokens"` \| `"both"` \| `"remaining"` | `true` / `"percent"` | Context window bar and value mode |
| `display.contextWarningThreshold` / `contextCriticalThreshold` | `number` | `70` / `85` | Context percentage thresholds for warning/critical colors |
| `display.showTokenBreakdown` | `true` \| `false` | `true` | Show `(in, cache, out)` token breakdown when `sessionTokens.total > 0` |
| `display.showCost` / `showDailyCost` | `true` \| `false` | `true` / `true` | Show session API cost (and today's total when `dailyCostUsd > totalCostUsd`) |
| `display.showSpeed` / `showDuration` | `true` \| `false` | `true` / `true` | Show live generation speed (`tok/s`) and session duration |
| `display.showUsage` | `true` \| `false` | `true` | Show provider quota windows or balance |
| `display.showCacheHitRate` / `showPromptCache` | `true` \| `false` | `true` / `true` | Show per-model cache hit rate and 5m cache warmth TTL |
| `display.cacheHitExcellentThreshold` / `cacheHitPartialThreshold` | `number` | `80` / `50` | Cache hit rate percentage thresholds for green/yellow/red coloring |
| `display.showMemoryUsage` | `true` \| `false` | `true` | Show system RAM usage (`MemAvailable` calibrated on Linux) |
| `display.showConfigCounts` / `showTools` / `showSkills` / `showMcp` / `showAgents` / `showTodos` | `true` \| `false` | all `true` | Activity & environment line segments |
| `display.showSessionTokens` / `showSessionName` / `showCompactions` | `true` \| `false` | all `true` | Show session token summary line, session name, and compaction count |
| `display.showExtensionStatuses` / `showRuntimeVersion` | `true` \| `false` | `true` / `true` | Pass through statuses from `rtk.ts`, `plan-guard`, etc. and show host version |
| `display.toolNameMaxLength` / `toolsMaxVisible` / `skillsMaxVisible` | `number` | `24` / `4` / `4` | Truncation length and maximum visible item counts for tools and skills |
| `display.unicode` / `useNerdFonts` | `"auto"` \| `boolean` / `boolean` | `"auto"` / `false` | Unicode block bars (`█░`) or Nerd Font glyphs |
| `display.customLine` / `customLinePosition` | `string` / `"first"` \| `"last"` | `""` / `"last"` | Optional user-defined custom status line and position |

### `colors.*` Options

Customize any semantic slot using named ANSI colors (`"green"`, `"cyan"`, `"brightBlue"`, `"brightMagenta"`, `"yellow"`, `"red"`, `"blue"`, `"magenta"`, `"dim"`, `"gray"`), 256-color palette index (`0`..`255`), or 24-bit hex (`"#89b4fa"`). Defaults:

- `context`: `"green"` | `usage`: `"brightBlue"` | `warning`: `"yellow"` | `usageWarning`: `"brightMagenta"` | `critical`: `"red"`
- `model`: `"cyan"` | `project`: `"yellow"` | `git`: `"magenta"` | `gitBranch`: `"cyan"` | `label`: `"dim"` | `custom`: `"cyan"`
- `barFilled`: `""` | `barEmpty`: `"dim"`
  - An empty string means "use semantic colors": the context bar follows the context threshold colors (green by default) and quota bars follow `colors.usage` / remaining-quota threshold colors. Set a non-empty value (color name / 256-color index / `#hex`) to override the normal-state fill color; warning/critical threshold colors still take precedence.

---

## License

[MIT](./LICENSE) © 2026 yuwenlong
