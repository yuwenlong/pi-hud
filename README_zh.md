# pi-hud

> 面向 **`pi`** (`@earendil-works/pi-coding-agent`) 与 **`omp`** (`Oh My Pi`) 的实时 HUD 状态栏、多提供商配额监控与精准性能遥测扩展。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-339933)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-success)](#核心特性)

**简体中文** | [English](./README.md)

---

## 效果预览

### 1. 默认展开模式（`lineLayout = "expanded"`，`display.quotaStyle = "active"`）

```text
[kimi-coding | Kimi K3 ● max]  pi-hud git:(main *↑1)  pi  费用 $0.05  64.2 tok/s  3m20s
上下文 ████░░░░░░ 38% (入: 12k, 缓: 48k, 出: 3k)  5h: ██████ 100.00% ~2h1m  7d: █████░ 89.00% ~3d2h  内存 ██████░░░░ 63% (14.2GB / 22.5GB)  缓存命中 █████████░ 89.2%
2 AGENTS.md  6 MCP  2 扩展
Token: 63k (入:12k 出:3k 缓:48k)
✓ bash ×3
▸ [2/3] 实现多模型配额表
rtk: active
```

### 2. 展开多提供商双栏配额对照表（`display.quotaStyle = "table"` 或 `/hud quota all`）

```text
[kimi-coding | Kimi K3 ● max]  pi-hud git:(main)  pi  费用 $0.06  78.5 tok/s  5m12s
上下文 ████░░░░░░ 37% (入: 10k, 缓: 42k, 出: 2.5k)  内存 ██████░░░░ 63% (14.2GB / 22.5GB)  缓存命中 █████████░ 92.1%
  ───────────────────────────────────────────────────────────────────────────────
  ▸Kimi 5h        █████░  81.00% ~1h42m │  Claude 5h      ████░░  72.00% ~2h14m
   Kimi 7d        ██████  95.00%  ~5d2h │  Claude 7d      █████░  84.00%  ~4d8h
   GLM 5h         █████░  90.00% ~3h05m │  DeepSeek 余额                  ¥42.80
  ───────────────────────────────────────────────────────────────────────────────
```

### 3. `omp` (`Oh My Pi`) 下 `belowEditor` Widget（`lineLayout = "compact"`，`display.quotaStyle = "compact"`）+ 原生状态栏效果

```text
╭─ Editor (omp) ───────────────────────────────────────────────────────────────────────────────────╮
│ > /hud compact                                                                                   │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
[openai-codex | GPT-5.3 Codex ◕ xhigh]  pi-hud git:(main)  上下文 ████░░░░░░ 41%  5h: ███░░░ 54.00% ~58m  缓存命中 █████████░ 86.4%  费用 $0.09  71.0 tok/s  4m05s  omp
▸Codex: 5h██░ 7d██░  Kimi: 5h██░ 7d███  Claude: 5h██░ 7d██░  DeepSeek: ¥42.80
[GPT-5.3 Codex ◕] │ ctx:41% │ 5h:54.0% │ CH:86% │ $0.09
```

---

## 核心特性

- **`pi` 与 `omp` 双引擎原生兼容**：
  - **零外部运行时依赖**（`"dependencies": {}`），仅使用 Node.js 内置模块与宿主注入的 TUI API。
  - 自动识别运行宿主：在 **`pi`**（`@earendil-works/pi-coding-agent`）下默认通过 `setFooter` / `setWidget` 渲染高密度专业状态栏；在 **`omp`**（`Oh My Pi`）下原生支持 `belowEditor` Widget 挂载并直通 `ctx.modelRegistry.authStorage.usage.reports()`。
- **智能多模型 / 多提供商实时配额与余额**：
  - **10 个内置 HTTP 配额与余额抓取器**（`src/quota/providers.ts`）：**Kimi Code**、**GLM / 智谱**、**Z.ai**、**MiniMax**、**DeepSeek**、**Command Code**、**OpenCode Go**、**Anthropic Claude OAuth**、**OpenAI Codex (OAuth)**、**GitHub Copilot** 实时配额窗口、重置倒计时与账户余额查询。
  - **`omp` 原生使用量报告透传**：**Google Antigravity**、**Gemini CLI** 等提供商在 **`omp` 宿主下通过原生 `authStorage.usage.reports()` 透传支持**（`src/quota/omp-bridge.ts`），并兼容 `omp` 的 `~/.omp/agent/agent.db` 凭据库；在 **`pi`** 下对无内置远程抓取器的提供商自动优雅退化为会话遥测。
  - **纯 API-Key 模型优雅退化**：当模型使用标准 API Key（如 `sk-ant-api...`、`OPENAI_API_KEY`、OpenRouter 等）且无远程配额接口时，自动隐藏无意义的配额报错，聚焦展示当前会话累计费用（Cost）、输入/输出 Tokens、实时生成速度（TPS）与缓存命中率。
- **基于 `detectInputScope` 的分模型精准缓存命中率计算**：
  - 不同提供商对 `usage.input` 的统计口径不同（部分仅含未命中缓存的输入，部分已包含 `cacheRead`）。`pi-hud` 采用 `detectInputScope`（基于 `cacheRead / totalInput > 1.25` 启发式校准）按模型独立归集，彻底杜绝跨模型切换时缓存命中率失真或超过 100%。
- **与生态插件和谐共存**：
  - 在 `footer` 模式下自动读取并渲染 `footerData.getExtensionStatuses()`，完美保留 **`rtk.ts`**、**`plan-guard`**、**`pi-mcp-adapter`**、**`ponytail`** 等扩展注册的状态文本。
  - 支持随时切换为 **`widget` 模式**（`/hud placement widget`），与 **`@liziy/token-stats`** 同屏并存、互不覆盖。

---

## 一键安装

安装脚本默认将仓库克隆至 `~/.pi-hud`（可通过 `PI_HUD_INSTALL_DIR` 自定义），并在所选宿主目录建立 `extensions/pi-hud`、`skills/pi-hud` 和 `skills/pi-hud-config` 链接。默认宿主目录为 `~/.pi/agent` 和 `~/.omp/agent`，可通过 `PI_CODING_AGENT_DIR`、`OMP_AGENT_DIR` 与 `OMP_HOME` 自定义。脚本也支持 Oh My Pi 的 `PI_CONFIG_DIR`、`OMP_PROFILE` 及其旧别名 `PI_PROFILE`。运行环境要求 **Node.js >= 22.18.0**。

### Linux / macOS / WSL

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/yuwenlong/pi-hud/main/scripts/install.sh)
```

或从本地克隆的仓库直接安装（自动复用本地目录，不重复下载）：

```bash
git clone https://github.com/yuwenlong/pi-hud.git ~/.pi-hud
bash ~/.pi-hud/scripts/install.sh
```

### Windows (PowerShell)

```powershell
# 无参默认安装
irm https://raw.githubusercontent.com/yuwenlong/pi-hud/main/scripts/install.ps1 | iex
```

如需传入 `--target=both` 等安装参数，请先克隆或下载仓库至本地后再调用脚本：

```powershell
git clone https://github.com/yuwenlong/pi-hud.git "$HOME\.pi-hud"
& "$HOME\.pi-hud\scripts\install.ps1" --target=both
```

### 安装参数

支持向 `scripts/install.sh`、`scripts/install.ps1` 或 `node ~/.pi-hud/bin/pi-hud.mjs install` 传入以下参数：

```bash
# 指定安装目标引擎 (auto | pi | omp | both)
bash ~/.pi-hud/scripts/install.sh --target=both

# 以 widget 模式安装（适合希望保留 @liziy/token-stats 底部栏的用户）
bash ~/.pi-hud/scripts/install.sh --placement=widget

# 默认开启多提供商双栏配额对照表
bash ~/.pi-hud/scripts/install.sh --quota=table
```

安装器会保留其他应用拥有的配置，以及位于链接目录中的已有配置。若要在安装时写入设置，请使用默认数据目录，或者为 pi-hud 指定专用目录。

### 从 `pi-hub`（v0.1.1 及更早版本）升级

1. 退出 Pi 和 Oh My Pi，按原安装方式移除各宿主中的旧扩展入口。对于软链接或 Junction，先确认其目标，再移除 `extensions/` 下的链接。旧安装脚本使用 `~/.pi/agent/extensions/pi-hub` 和 `~/.omp/agent/extensions/pi-hub`。如曾使用自定义宿主目录或手工命名链接，也请检查对应位置。如果旧扩展是复制进去的，将该目录移出 `extensions/`。
2. 若使用 Pi 包管理器，先用 `pi list` 查看原安装来源，再执行 `pi remove <来源>`。项目级安装请在项目中加 `--local`。若曾在 Pi 的 `settings.json` 中填写 `extensions` 路径，仅移除对应条目。Oh My Pi 的扩展路径可登记在用户或项目的 `config.yml`、`config.yaml`，也可能在旧版 `settings.json` 中。用 `omp config path` 查看当前用户配置目录，在项目根用 `omp config list --scope=global --json` 或 `omp config list --scope=project --json` 查找 YAML 条目。找到后仅移除 HUD 的路径。
3. 若使用过 `omp plugin link` 或 `omp plugin install`，请在原安装作用域中执行 `omp plugin uninstall pi-hub`。插件目录可能位于 `~/.omp`、项目上级的 `.omp` 或 `$XDG_DATA_HOME/omp`。若在移动或更新仓库后找不到旧插件名，请先确认插件目录中的 `node_modules/pi-hub` 指向原 HUD 仓库，再移除这个链接。
4. 按上方说明安装 `pi-hud`，然后重启宿主。每个宿主选一种安装方式。继续通过宿主管理时，可执行 `pi install git:github.com/yuwenlong/pi-hud` 或 `omp plugin link <pi-hud 仓库路径>`。若曾用 `npm link` 注册旧 CLI，可执行 `npm unlink -g pi-hub`，再从新版仓库执行 `npm link`。

新版无法读取对应的新文件时，会回退到旧的 `pi-hub/config.json` 或项目级 `.pi-hub.json`。修改设置时写入 `pi-hud/config.json` 或自定义数据目录。旧 CLI 在自定义目录生成的完整 HUD 配置可以原位更新，也可在新路径尚无配置时手工复制旧文件。`/hud` 用法照旧。

如有自定义环境变量，可将 `PI_HUB_` 前缀改为 `PI_HUD_`，适用于 `INSTALL_DIR`、`REPO_URL`、`DIR`、`HOST`、`LANG` 和 `ASCII`。旧变量仍可作为回退。运行 `node ~/.pi-hud/bin/pi-hud.mjs config path --target=both` 可查看当前配置的写入路径。

---

## 一键卸载

### Linux / macOS / WSL

```bash
# 移除扩展和 Skills 软链接（保留配置文件）
bash ~/.pi-hud/uninstall.sh

# 移除软链接，并清理安装器创建且已停用的文件
bash ~/.pi-hud/uninstall.sh --purge
```

### Windows (PowerShell)

```powershell
# 移除扩展和 Skills 的软链接或 Junction
& "$HOME\.pi-hud\uninstall.ps1"

# 同时清理安装器创建且已停用的文件
& "$HOME\.pi-hud\uninstall.ps1" --purge
```

若通过宿主安装，请执行 `pi remove <来源>` 或 `omp plugin uninstall pi-hud`。

`--purge` 会在相关宿主链接均已移除后，清理可核实为安装器创建的配置、缓存和无本地修改的仓库。其他宿主仍在使用的文件、归属不明的已有文件、数据目录链接和手工克隆都会保留。缺少受支持的 Node.js CLI 时，脚本只移除能识别的扩展和 Skills 链接，保留数据和仓库。

---

## `/hud` 斜杠命令速查表

在 `pi` 或 `omp` 会话中直接输入：

| 命令 | 说明 |
| :--- | :--- |
| `/hud` 或 `/hud status` | 查看当前 HUD 状态、宿主引擎、挂载位置与活跃配额概览 |
| `/hud minimal` \| `/hud essential` \| `/hud full` | 切换显示预设：`minimal`（极简）、`essential`（核心）、`full`（全量） |
| `/hud compact` \| `/hud expanded` | 切换行布局模式：`compact`（紧凑）或 `expanded`（展开） |
| `/hud quota active` | 仅在主状态栏聚焦显示当前活跃模型的配额与性能指标（默认） |
| `/hud quota table` \| `/hud quota all` | 在状态栏下方展开多提供商双栏配额对照表 |
| `/hud quota compact` | 使用单行紧凑方块格式展示所有已配置提供商的配额 |
| `/hud quota minimal` | 极简活跃模型配额显示模式 |
| `/hud quota refresh` | 立即强制刷新所有提供商的远程配额与余额数据 |
| `/hud placement auto` | 自动选择最佳挂载位置（`pi` 下默认 `footer`，`omp` 下默认 `widget`） |
| `/hud placement footer` | 挂载为底部状态栏（自动透传 `rtk.ts` 等扩展的 `setStatus` 信息） |
| `/hud placement widget` | 挂载为编辑器下方独立 Widget（可与 `@liziy/token-stats` 并存） |
| `/hud lang auto` \| `/hud lang zh-Hans` \| `/hud lang zh-Hant` \| `/hud lang en` | 切换 HUD 界面显示语言（自动 / 简体中文 / 繁體中文 / English） |
| `/hud hide` \| `/hud show` \| `/hud toggle` | 隐藏、显示或切换 HUD 状态栏显隐 |
| `/hud reload` | 从磁盘重新加载 `config.json` 并刷新 VCS 与配额探测器 |
| `/hud doctor` | 强制刷新配额并输出宿主能力、实际挂载位置、配置/缓存路径、当前模型输入口径（`detectInputScope`）与缓存命中率、各提供商配额状态及 `pi` 扩展共存提示（绝不输出密钥明文） |
| `/hud help` | 显示 `/hud` 子命令帮助说明 |

---

## 配置项说明

配置文件路径：
- **`pi`**：`~/.pi/agent/pi-hud/config.json`（或 `$PI_CODING_AGENT_DIR/pi-hud/config.json`）
- **`omp`**：`~/.omp/agent/pi-hud/config.json`（或 `$OMP_AGENT_DIR/pi-hud/config.json`、`$OMP_HOME/agent/pi-hud/config.json`）
- **项目级覆盖配置（可选）**：`<cwd>/.pi-hud.json`

可在终端通过 `node ~/.pi-hud/bin/pi-hud.mjs` 直接查看或修改（若在仓库内执行过 `npm link`，也可直接使用 `pi-hud`）：

```bash
node ~/.pi-hud/bin/pi-hud.mjs doctor
node ~/.pi-hud/bin/pi-hud.mjs config get
node ~/.pi-hud/bin/pi-hud.mjs config set display.quotaStyle table
node ~/.pi-hud/bin/pi-hud.mjs config set placement widget
node ~/.pi-hud/bin/pi-hud.mjs config set language zh-Hans
node ~/.pi-hud/bin/pi-hud.mjs config preset full
node ~/.pi-hud/bin/pi-hud.mjs config reset
```

### 顶层配置项

| 配置项 | 可选值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `language` | `"auto"` \| `"en"` \| `"zh"` \| `"zh-Hans"` \| `"zh-Hant"` \| `"zh-TW"` | `"auto"` | 界面显示语言（`auto` 自动检测系统 Locale） |
| `preset` | `"minimal"` \| `"essential"` \| `"full"` \| `"custom"` | `"full"` | 预设布局模板，一键控制各指标段显隐 |
| `lineLayout` | `"compact"` \| `"expanded"` | `"expanded"` | 紧凑布局或展开多行布局 |
| `placement` | `"auto"` \| `"footer"` \| `"widget"` | `"auto"` | HUD 挂载模式（`pi` 下默认 `footer`，`omp` 下默认 `widget`） |
| `showSeparators` | `true` \| `false` | `false` | 是否在展开模式活动行上方渲染水平分隔线及分段间 `│` 分隔符 |
| `pathLevels` | `1` \| `2` \| `3` \| `"full"` | `1` | 项目工作目录路径显示层级数 |
| `maxWidth` | `number`（`0` 表示不限制） | `0` | 最大渲染列宽上限（`0` 时使用终端真实宽度） |
| `forceMaxWidth` | `true` \| `false` | `false` | 在未获取到终端宽度时是否强制使用 `maxWidth` |
| `elementOrder` | `HudElement[]` | `["project", "context", "usage", ...]` | 自定义 15 种 HUD 指标元素的渲染顺序 |
| `gitStatus` | `{ enabled, showDirty, showAheadBehind, showFileStats, pushWarningThreshold, pushCriticalThreshold }` | `enabled: true`, `showDirty: true`, `showAheadBehind: true`, `showFileStats: true`, `pushWarningThreshold: 5`, `pushCriticalThreshold: 15` | Git 分支、脏状态、文件变更统计及未推送提交警告/危险阈值 |
| `jjStatus` | `{ enabled, showChangeId, showBookmarks, showEmpty, showConflict }` | 均为 `true` | Jujutsu (`jj`) 仓库状态展示开关 |
| `quotaProviderOverrides` | `Record<string, string>` | `{}` | 自定义提供商名称到内置配额适配器的映射 |
| `disabledQuotaProviders` | `string[]` | `[]` | 禁用后台配额轮询的提供商列表 |
| `quotaRefreshIntervalMs` | `number`（`>= 5000`） | `30000` | 远程配额接口后台轮询间隔（毫秒） |

### `display.*` 显示控制项

| 配置项 | 可选值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `display.quotaStyle` | `"active"` \| `"table"` \| `"compact"` \| `"minimal"` | `"active"` | 多提供商配额与余额展示模式（`table` 在下方展开双栏对照表） |
| `display.usageValue` | `"remaining"` \| `"used"` | `"remaining"` | 配额百分比显示为“剩余额度”还是“已用额度” |
| `display.usageBarEnabled` | `true` \| `false` | `true` | 是否渲染配额窗口进度条 |
| `display.usageDecimals` | `true` \| `false` | `true` | 配额百分比是否保留两位小数（如 `81.00%`） |
| `display.usageCompact` | `true` \| `false` | `false` | 是否使用紧凑配额格式 |
| `display.columnWidth` | `number`（表格模式下钳位为 `30`..`60`） | `38` | `table` 配额对照表模式下的单列对齐宽度 |
| `display.timeFormat` | `"relative"` \| `"absolute"` \| `"both"` | `"relative"` | 配额重置时间格式（相对倒计时 `~2h14m` 或绝对时间） |
| `display.hourCycle` | `"auto"` \| `"h12"` \| `"h24"` | `"auto"` | 绝对时间的小时制式 |
| `display.showResetLabel` | `true` \| `false` | `true` | 是否显示配额重置时间标签 |
| `display.showModel` / `showProvider` | `true` \| `false` | `true` / `true` | 是否显示当前模型名称与提供商标识 |
| `display.providerName` / `modelOverride` | `string` | `""` / `""` | 自定义覆盖显示的提供商名称或模型名称 |
| `display.modelFormat` | `"full"` \| `"compact"` \| `"short"` | `"full"` | 模型名称简化格式 |
| `display.showEffortLevel` / `effortFormat` | `boolean` / `"symbol"` \| `"text"` \| `"both"` | `true` / `"both"` | 思考强度徽章显示方式（如 `● max`、`◑ high`） |
| `display.showContextBar` / `contextValue` | `boolean` / `"percent"` \| `"tokens"` \| `"both"` \| `"remaining"` | `true` / `"percent"` | 上下文进度条与数值显示格式 |
| `display.contextWarningThreshold` / `contextCriticalThreshold` | `number` | `70` / `85` | 上下文占用的警告与危险变色百分比阈值 |
| `display.showTokenBreakdown` | `true` \| `false` | `true` | 当 `sessionTokens.total > 0` 时展示 `(入, 缓, 出)` Token 明细 |
| `display.showCost` / `showDailyCost` | `true` \| `false` | `true` / `true` | 显示当前会话累计费用（并在 `dailyCostUsd > totalCostUsd` 时显示今日累计） |
| `display.showSpeed` / `showDuration` | `true` \| `false` | `true` / `true` | 显示实时生成速度（`tok/s`）与会话累计耗时 |
| `display.showUsage` | `true` \| `false` | `true` | 显示提供商实时配额窗口或账户余额 |
| `display.showCacheHitRate` / `showPromptCache` | `true` \| `false` | `true` / `true` | 显示分模型精准缓存命中率与 5 分钟缓存温热倒计时 |
| `display.cacheHitExcellentThreshold` / `cacheHitPartialThreshold` | `number` | `80` / `50` | 缓存命中率绿色/黄色/红色分级阈值 |
| `display.showMemoryUsage` | `true` \| `false` | `true` | 显示系统内存占用（Linux 下优先按 `MemAvailable` 计算真实占用） |
| `display.showConfigCounts` / `showTools` / `showSkills` / `showMcp` / `showAgents` / `showTodos` | `true` \| `false` | 均为 `true` | 环境计数、最近工具、技能、MCP、子代理与 Todo 进度展示开关 |
| `display.showSessionTokens` / `showSessionName` / `showCompactions` | `true` \| `false` | 均为 `true` | 是否展示会话总 Token 行、会话名称及压缩次数 |
| `display.showExtensionStatuses` / `showRuntimeVersion` | `true` \| `false` | `true` / `true` | 是否透传渲染 `rtk.ts` 等扩展状态文本及宿主版本标识 |
| `display.toolNameMaxLength` / `toolsMaxVisible` / `skillsMaxVisible` | `number` | `24` / `4` / `4` | 工具名截断长度及工具/技能最大展示数量 |
| `display.unicode` / `useNerdFonts` | `"auto"` \| `boolean` / `boolean` | `"auto"` / `false` | 是否使用 Unicode 方块进度条（`█░`）或 Nerd Fonts 图标 |
| `display.customLine` / `customLinePosition` | `string` / `"first"` \| `"last"` | `""` / `"last"` | 可选自定义状态行文本及渲染位置（首行或末行） |

### `colors.*` 配色覆盖项

支持对语义槽位指定具名 ANSI 颜色（`"green"`、`"cyan"`、`"brightBlue"`、`"brightMagenta"`、`"yellow"`、`"red"`、`"blue"`、`"magenta"`、`"dim"`、`"gray"`）、256 色编号（`0`..`255`）或 24 位十六进制颜色（`"#89b4fa"`）。默认值：

- `context`: `"green"` | `usage`: `"brightBlue"` | `warning`: `"yellow"` | `usageWarning`: `"brightMagenta"` | `critical`: `"red"`
- `model`: `"cyan"` | `project`: `"yellow"` | `git`: `"magenta"` | `gitBranch`: `"cyan"` | `label`: `"dim"` | `custom`: `"cyan"`
- `barFilled`: `""` | `barEmpty`: `"dim"`
  - 空串表示沿用语义色：上下文进度条按上下文阈值色（默认绿色），配额条按 `colors.usage` / 剩余额度阈值色。设为非空值（颜色名 / 256 色编号 / `#hex`）时，仅覆盖未触发警告/危险阈值的正常态填充色，警告/危险阈值色仍优先。

---

## 开源协议

[MIT](./LICENSE) © 2026 yuwenlong
