---
name: hud-config
description: 当用户想要配置或自定义 pi-hub 的显示设置（预设布局、多模型配额模式、位置、语言、颜色等）时触发。
---

# pi-hub 配置指南 (`hud-config`)

当用户希望自定义 `pi-hub` 在 `pi`（`@earendil-works/pi-coding-agent`）或 `omp`（`Oh My Pi`）中的状态栏布局、多提供商配额面板模式、挂载位置、语言、元素显隐或 ANSI 配色时，使用本技能。

## 配置文件路径

- **`pi` (`@earendil-works/pi-coding-agent`)**：`~/.pi/agent/pi-hub/config.json`（或 `$PI_CODING_AGENT_DIR/pi-hub/config.json`）
- **`omp` (`Oh My Pi`)**：`~/.omp/agent/pi-hub/config.json`（或 `$OMP_AGENT_DIR/pi-hub/config.json`、`$OMP_HOME/agent/pi-hub/config.json`）
- **项目级覆盖配置（可选）**：`<cwd>/.pi-hub.json`

可通过会话内 `/hud` 子命令、终端 CLI 命令 `node ~/.pi-hub/bin/pi-hub.mjs config set <key> <value>`（若已通过 `npm link` 或配置 `PATH` 也可直接使用 `pi-hub`），或直接编辑 `config.json` 后执行 `/hud reload` 生效。

## 完整配置字段参考 (`HudConfig`)

以下 JSON 与 `src/config/defaults.ts` 中的 `DEFAULT_CONFIG` 完全一致：

```json
{
  "language": "auto",
  "preset": "full",
  "lineLayout": "expanded",
  "placement": "auto",
  "showSeparators": false,
  "pathLevels": 1,
  "maxWidth": 0,
  "forceMaxWidth": false,
  "elementOrder": [
    "project",
    "context",
    "usage",
    "promptCache",
    "cacheHitRate",
    "memory",
    "environment",
    "tools",
    "skills",
    "mcp",
    "agents",
    "todos",
    "sessionTokens",
    "cost",
    "extensionStatuses"
  ],
  "gitStatus": {
    "enabled": true,
    "showDirty": true,
    "showAheadBehind": true,
    "showFileStats": true,
    "pushWarningThreshold": 5,
    "pushCriticalThreshold": 15
  },
  "jjStatus": {
    "enabled": true,
    "showChangeId": true,
    "showBookmarks": true,
    "showEmpty": true,
    "showConflict": true
  },
  "quotaProviderOverrides": {},
  "disabledQuotaProviders": [],
  "quotaRefreshIntervalMs": 30000,
  "display": {
    "showModel": true,
    "showProvider": true,
    "providerName": "",
    "modelFormat": "full",
    "modelOverride": "",
    "showEffortLevel": true,
    "effortFormat": "both",
    "showProject": true,
    "showContextBar": true,
    "contextValue": "percent",
    "showTokenBreakdown": true,
    "showCost": true,
    "showDailyCost": true,
    "showDuration": true,
    "showSpeed": true,
    "showUsage": true,
    "usageValue": "remaining",
    "usageBarEnabled": true,
    "usageDecimals": true,
    "usageCompact": false,
    "quotaStyle": "active",
    "columnWidth": 38,
    "timeFormat": "relative",
    "hourCycle": "auto",
    "showResetLabel": true,
    "showPromptCache": true,
    "showCacheHitRate": true,
    "cacheHitExcellentThreshold": 80,
    "cacheHitPartialThreshold": 50,
    "showMemoryUsage": true,
    "showConfigCounts": true,
    "showTools": true,
    "showSkills": true,
    "showMcp": true,
    "showAgents": true,
    "showTodos": true,
    "showSessionTokens": true,
    "showSessionName": true,
    "showCompactions": true,
    "showExtensionStatuses": true,
    "showRuntimeVersion": true,
    "toolNameMaxLength": 24,
    "toolsMaxVisible": 4,
    "skillsMaxVisible": 4,
    "useNerdFonts": false,
    "unicode": "auto",
    "contextWarningThreshold": 70,
    "contextCriticalThreshold": 85,
    "customLine": "",
    "customLinePosition": "last"
  },
  "colors": {
    "context": "green",
    "usage": "brightBlue",
    "warning": "yellow",
    "usageWarning": "brightMagenta",
    "critical": "red",
    "model": "cyan",
    "project": "yellow",
    "git": "magenta",
    "gitBranch": "cyan",
    "label": "dim",
    "custom": "cyan",
    "barFilled": "",
    "barEmpty": "dim"
  }
}
```

### 顶层字段说明

| 字段 | 类型 | 可选值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `language` | `Language` | `"auto"` \| `"en"` \| `"zh"` \| `"zh-Hans"` \| `"zh-Hant"` \| `"zh-TW"` | `"auto"` | 界面显示语言 |
| `preset` | `PresetName` | `"minimal"` \| `"essential"` \| `"full"` \| `"custom"` | `"full"` | 预设布局模板（对应 `/hud minimal`、`/hud essential`、`/hud full`） |
| `lineLayout` | `LineLayoutType` | `"compact"` \| `"expanded"` | `"expanded"` | 行布局模式（对应 `/hud compact`、`/hud expanded`） |
| `placement` | `PlacementMode` | `"auto"` \| `"footer"` \| `"widget"` | `"auto"` | 挂载位置：`auto`（`pi` 下默认 `footer`，`omp` 下默认 `widget`）、`footer`（接管底部状态栏并透传其他扩展状态）、`widget`（编辑器下方独立组件，可与 `@liziy/token-stats` 并存） |
| `showSeparators` | `boolean` | `true` \| `false` | `false` | 是否在展开模式活动行上方渲染水平分隔线及分段 `│` 分隔符 |
| `pathLevels` | `PathLevelsMode` | `1` \| `2` \| `3` \| `"full"` | `1` | 工作目录路径展示层级 |
| `maxWidth` / `forceMaxWidth` | `number` / `boolean` | `0`（不限制）或正整数 / `true`\|`false` | `0` / `false` | 最大渲染列宽限制（`0` 使用终端真实宽度） |
| `elementOrder` | `HudElement[]` | 15 种元素标识符数组 | 默认全量顺序 | 控制各遥测分段渲染先后顺序 |
| `gitStatus` | `GitStatusConfig` | `{ enabled, showDirty, showAheadBehind, showFileStats, pushWarningThreshold, pushCriticalThreshold }` | `enabled: true, showDirty: true, showAheadBehind: true, showFileStats: true, pushWarningThreshold: 5, pushCriticalThreshold: 15` | Git 分支、工作区状态、文件变更统计与未推送提交阈值 |
| `jjStatus` | `JjStatusConfig` | `{ enabled, showChangeId, showBookmarks, showEmpty, showConflict }` | 均为 `true` | Jujutsu (`jj`) 状态展示控制 |
| `quotaProviderOverrides` | `Record<string, string>` | `{ "custom-prov": "kimi" }` | `{}` | 自定义提供商名称到内置配额适配器的映射 |
| `disabledQuotaProviders` | `string[]` | 提供商 ID 数组 | `[]` | 禁用配额查询的提供商列表 |
| `quotaRefreshIntervalMs` | `number` | `>= 5000` | `30000` | 远程提供商配额与余额后台轮询间隔（毫秒） |

### `display.*` 关键字段说明

| 字段 | 可选值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `display.quotaStyle` | `"active"` \| `"table"` \| `"compact"` \| `"minimal"` | `"active"` | `active`：聚焦当前活跃模型配额；`table`：下方展开多提供商双栏配额对照表；`compact`：单行紧凑方块配额；`minimal`：精简显示 |
| `display.usageValue` | `"remaining"` \| `"used"` | `"remaining"` | 配额百分比显示为剩余比例还是已用比例 |
| `display.usageBarEnabled` / `usageDecimals` | `boolean` | `true` / `true` | 是否显示配额进度条（`████░░`）以及是否保留两位小数（`81.00%`） |
| `display.usageCompact` | `boolean` | `false` | 是否使用紧凑配额格式化 |
| `display.columnWidth` | `number`（表格模式钳位 `30`..`60`） | `38` | `table` 配额表模式下单列对齐宽度 |
| `display.timeFormat` / `hourCycle` / `showResetLabel` | `"relative"`\|`"absolute"`\|`"both"` / `"auto"`\|`"h12"`\|`"h24"` / `boolean` | `"relative"` / `"auto"` / `true` | 配额重置倒计时格式与小时制式 |
| `display.showModel` / `showProvider` / `providerName` / `modelFormat` / `modelOverride` | `boolean` / `string` / `"full"`\|`"compact"`\|`"short"` | `true` / `true` / `""` / `"full"` / `""` | 模型名称、提供商标识及自定义覆盖文案 |
| `display.showEffortLevel` / `effortFormat` | `boolean` / `"symbol"`\|`"text"`\|`"both"` | `true` / `"both"` | 思考强度徽章（`● max`、`◑ high`） |
| `display.showContextBar` / `contextValue` / `showTokenBreakdown` | `boolean` / `"percent"`\|`"tokens"`\|`"both"`\|`"remaining"` / `boolean` | `true` / `"percent"` / `true` | 上下文进度条；`sessionTokens.total > 0` 时展示 `(入, 缓, 出)` 明细 |
| `display.contextWarningThreshold` / `contextCriticalThreshold` | `number` | `70` / `85` | 上下文占用警告（黄色）与危险（红色）百分比阈值 |
| `display.showCost` / `showDailyCost` / `showSpeed` / `showDuration` | `boolean` | 均为 `true` | 会话累计费用（`dailyCostUsd > totalCostUsd` 时显示今日费用）、实时 `tok/s` 速率与耗时 |
| `display.showCacheHitRate` / `showPromptCache` | `boolean` | `true` / `true` | 基于 `detectInputScope` 的分模型精准缓存命中率与 5 分钟缓存温热倒计时 |
| `display.cacheHitExcellentThreshold` / `cacheHitPartialThreshold` | `number` | `80` / `50` | 缓存命中率绿色/黄色/红色阈值 |
| `display.showMemoryUsage` | `boolean` | `true` | 系统内存使用率（Linux 下优先读取 `MemAvailable`） |
| `display.showConfigCounts` / `showTools` / `showSkills` / `showMcp` / `showAgents` / `showTodos` | `boolean` | 均为 `true` | 环境计数、最近工具、技能、MCP、子代理与 Todo 开关 |
| `display.showSessionTokens` / `showSessionName` / `showCompactions` | `boolean` | 均为 `true` | 会话总 Token 行、会话名称与压缩计数开关 |
| `display.showExtensionStatuses` / `showRuntimeVersion` | `boolean` | `true` / `true` | 透传 `rtk.ts`、`plan-guard` 等扩展 `setStatus` 状态及显示宿主版本 |
| `display.toolNameMaxLength` / `toolsMaxVisible` / `skillsMaxVisible` | `number` | `24` / `4` / `4` | 工具名截断长度及工具/技能最大展示数量 |
| `display.unicode` / `useNerdFonts` | `"auto"` \| `boolean` / `boolean` | `"auto"` / `false` | Unicode 方块进度条（`█░`）与 Nerd Fonts 图标控制 |
| `display.customLine` / `customLinePosition` | `string` / `"first"`\|`"last"` | `""` / `"last"` | 自定义附加状态行及所在行位置（首行或末行） |

### `colors.*` 配色自定义

`colors` 下的所有字段（`context`, `usage`, `warning`, `usageWarning`, `critical`, `model`, `project`, `git`, `gitBranch`, `label`, `custom`, `barFilled`, `barEmpty`）均支持：
- 具名 ANSI 颜色：`"dim"`, `"gray"`, `"red"`, `"green"`, `"yellow"`, `"blue"`, `"magenta"`, `"cyan"`, `"brightBlue"`, `"brightMagenta"`
- 256 色编号：`0` ~ `255`（数字或数字字符串）
- 24 位 Truecolor 十六进制字符串：如 `"#89b4fa"`

`barFilled` 默认为空串 `""`，表示沿用语义色（上下文条按上下文阈值色，配额条按 `colors.usage` / 剩余额度阈值色）；仅当设为非空值时，才覆盖未触发警告/危险阈值的正常态填充色。

## 常用配置命令示例

- **开启下方多提供商双栏配额对照表**：
  会话内输入 `/hud quota table`（或 `/hud quota all`），或终端执行 `node ~/.pi-hub/bin/pi-hub.mjs config set display.quotaStyle table`
- **切换为与 `@liziy/token-stats` 并存的 Widget 模式**：
  会话内输入 `/hud placement widget`，或终端执行 `node ~/.pi-hub/bin/pi-hub.mjs config set placement widget`
- **切换为简体中文 / 英文**：
  会话内输入 `/hud lang zh-Hans` 或 `/hud lang en`，或终端执行 `node ~/.pi-hub/bin/pi-hub.mjs config set language zh-Hans`
- **切换预设布局**：
  会话内输入 `/hud full` / `/hud essential` / `/hud minimal`，或终端执行 `node ~/.pi-hub/bin/pi-hub.mjs config preset full`
