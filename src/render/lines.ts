import { DEFAULT_COLORS } from '../config/defaults.ts';
import { t } from '../i18n/index.ts';
import {
  formatBytes,
  formatClockTime,
  formatDuration,
  formatTokens,
  formatUsd,
} from '../utils/format.ts';
import { sanitizeDisplayText } from '../utils/sanitize.ts';
import { truncateString } from '../utils/truncate.ts';
import {
  coloredBar,
  critical,
  cyan,
  dim,
  getContextColor,
  green,
  label,
  magenta,
  quotaBar,
  red,
  RESET,
  resolveAnsi,
  warning,
  yellow,
} from './colors.ts';
import type { HudRenderFrame } from './frame.ts';
import { renderCostPart } from './parts.ts';

export function renderContextLine(f: HudRenderFrame): string | null {
  const colors = f.config.colors;
  const pct = f.context.percent;
  const tokens = f.context.tokens;
  const windowSize = f.context.contextWindow;
  const barW = f.barWidth || 10;

  if (pct === null || !Number.isFinite(pct)) {
    const emptyAnsi = resolveAnsi(colors?.barEmpty, DEFAULT_COLORS.barEmpty);
    const emptyBar = f.config.display.showContextBar
      ? `${coloredBar(0, barW, undefined, emptyAnsi, f.unicode)} `
      : '';
    return `${label(t('label.context'), colors)} ${emptyBar}${dim('--')}`;
  }

  const clampedPct = Math.max(0, Math.min(100, pct));
  const warnThresh = f.config.display.contextWarningThreshold ?? 70;
  const critThresh = f.config.display.contextCriticalThreshold ?? 85;

  const barPart = f.config.display.showContextBar
    ? `${quotaBar(clampedPct, barW, colors, warnThresh, critThresh, f.unicode)} `
    : '';

  const colorAnsi = getContextColor(clampedPct, colors, warnThresh, critThresh);
  const valMode = f.config.display.contextValue;
  let valueStr: string;

  if (valMode === 'tokens' && tokens !== null) {
    valueStr = `${formatTokens(tokens)}/${formatTokens(windowSize)}`;
  } else if (valMode === 'remaining') {
    const remPct = Math.max(0, 100 - Math.round(clampedPct));
    valueStr = `${remPct}%`;
  } else if (valMode === 'both' && tokens !== null) {
    valueStr = `${Math.round(clampedPct)}% (${formatTokens(tokens)}/${formatTokens(windowSize)})`;
  } else {
    valueStr = `${Math.round(clampedPct)}%`;
  }

  let breakdownStr = '';
  if (f.config.display.showTokenBreakdown && f.metrics.sessionTokens.total > 0) {
    const st = f.metrics.sessionTokens;
    const parts: string[] = [];
    if (st.input > 0) parts.push(`${t('format.in')}: ${formatTokens(st.input)}`);
    if (st.cacheRead > 0 || st.cacheWrite > 0) {
      parts.push(`${t('format.cache')}: ${formatTokens(st.cacheRead + st.cacheWrite)}`);
    }
    if (st.output > 0) parts.push(`${t('format.out')}: ${formatTokens(st.output)}`);
    if (parts.length > 0) {
      breakdownStr = ` ${dim(`(${parts.join(', ')})`)}`;
    }
  }

  return `${label(t('label.context'), colors)} ${barPart}${colorAnsi}${valueStr}${RESET}${breakdownStr}`;
}

export function renderPromptCacheLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showPromptCache || !f.metrics.promptCache) {
    return null;
  }
  const colors = f.config.colors;
  const pc = f.metrics.promptCache;
  const timerIcon = f.config.display.useNerdFonts && f.unicode ? '\uf017' : '⏱';

  if (!pc.warm || (pc.expiresAtMs !== undefined && pc.expiresAtMs <= f.now)) {
    return `${label(t('label.promptCache'), colors)} ${dim(`${timerIcon} ${t('status.expired')}`)}`;
  }

  let timePart = '';
  if (pc.ttl) {
    timePart = `${sanitizeDisplayText(pc.ttl)} `;
  } else if (pc.expiresAtMs) {
    const formattedClock = formatClockTime(pc.expiresAtMs, f.config.display.hourCycle);
    if (formattedClock) {
      timePart = `${t('format.untilTime', { time: formattedClock })} `;
    }
  }

  return `${label(t('label.promptCache'), colors)} ${timerIcon} ${timePart}${green(`(${t('status.warm')})`)}`;
}

export function renderCacheHitRateLine(f: HudRenderFrame): string | null {
  if (
    !f.config.display.showCacheHitRate ||
    f.metrics.cacheHitRate === null ||
    !Number.isFinite(f.metrics.cacheHitRate)
  ) {
    return null;
  }

  const colors = f.config.colors;
  const rate = Math.max(0, Math.min(100, f.metrics.cacheHitRate));
  const exc = f.config.display.cacheHitExcellentThreshold ?? 80;
  const part = f.config.display.cacheHitPartialThreshold ?? 50;

  const fillAnsi =
    rate >= exc ? '\x1b[32m' : rate >= part ? '\x1b[33m' : '\x1b[31m';
  const emptyAnsi = resolveAnsi(colors?.barEmpty, DEFAULT_COLORS.barEmpty);
  const bar = coloredBar(rate, f.barWidth || 10, fillAnsi, emptyAnsi, f.unicode);
  const pctStr = `${fillAnsi}${rate.toFixed(1)}%${RESET}`;

  return `${label(t('label.cacheHitRate'), colors)} ${bar} ${pctStr}`;
}

export function renderMemoryLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showMemoryUsage || !f.metrics.ram) {
    return null;
  }
  const colors = f.config.colors;
  const ram = f.metrics.ram;
  const pct = Math.max(0, Math.min(100, ram.percent));
  const bar = quotaBar(pct, f.barWidth || 10, colors, 75, 90, f.unicode);
  const pctColor = getContextColor(pct, colors, 75, 90);
  const details = dim(`(${formatBytes(ram.usedBytes)} / ${formatBytes(ram.totalBytes)})`);

  return `${label(t('label.approxRam'), colors)} ${bar} ${pctColor}${Math.round(pct)}%${RESET} ${details}`;
}

export function renderEnvironmentLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showConfigCounts) {
    return null;
  }
  const env = f.metrics.envCounts;
  const colors = f.config.colors;
  const items: string[] = [];

  if (env.rules > 0) {
    const rulesLabel = sanitizeDisplayText(env.rulesLabel || 'AGENTS.md');
    items.push(`${cyan(String(env.rules))} ${label(rulesLabel, colors)}`);
  }
  if (f.config.display.showMcp && env.mcp > 0) {
    let mcpPart = `${cyan(String(env.mcp))} ${label(t('label.mcp'), colors)}`;
    if (env.mcpErrors && env.mcpErrors.length > 0) {
      mcpPart += ` ${critical(`(!${env.mcpErrors.length})`, colors)}`;
    }
    items.push(mcpPart);
  }
  if (env.extensions > 0) {
    items.push(`${cyan(String(env.extensions))} ${label(t('label.extensions'), colors)}`);
  }
  if (f.config.display.showSkills && env.skills > 0) {
    items.push(`${cyan(String(env.skills))} ${label(t('label.skills'), colors)}`);
  }

  return items.length > 0 ? items.join(f.sep) : null;
}

export function renderMcpLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showMcp) {
    return null;
  }
  const env = f.metrics.envCounts;
  if (env.mcp <= 0 && (!env.mcpErrors || env.mcpErrors.length === 0)) {
    return null;
  }
  const colors = f.config.colors;
  let text = `${label(`${t('label.mcp')}:`, colors)} ${cyan(String(env.mcp))}`;
  if (env.mcpErrors && env.mcpErrors.length > 0) {
    const errNames = env.mcpErrors.map((e) => sanitizeDisplayText(e)).join(', ');
    text += ` ${critical(`✗ ${errNames}`, colors)}`;
  }
  return text;
}

export function renderSessionTokensLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showSessionTokens) {
    return null;
  }
  const st = f.metrics.sessionTokens;
  if (st.total <= 0 && f.metrics.compactions <= 0) {
    return null;
  }
  const colors = f.config.colors;
  const parts: string[] = [];

  if (st.total > 0) {
    parts.push(
      `${label(`${t('label.tokens')}:`, colors)} ${cyan(formatTokens(st.total))} ${dim(`(${t('format.in')}:${formatTokens(st.input)} ${t('format.out')}:${formatTokens(st.output)} ${t('format.cache')}:${formatTokens(st.cacheRead + st.cacheWrite)})`)}`
    );
  }

  if (f.config.display.showCompactions && f.metrics.compactions > 0) {
    parts.push(
      `${label(`${t('label.compactions')}:`, colors)} ${yellow(String(f.metrics.compactions))}`
    );
  }

  return parts.length > 0 ? parts.join(f.sep) : null;
}

export function renderCostLine(f: HudRenderFrame): string | null {
  const costPart = renderCostPart(f);
  if (!costPart) {
    return null;
  }
  if (f.metrics.totalCostUsd <= 0 && (!f.metrics.dailyCostUsd || f.metrics.dailyCostUsd <= 0)) {
    return null;
  }
  return `${label(`${t('label.cost')}:`, f.config.colors)} ${yellow(formatUsd(f.metrics.totalCostUsd))}${
    f.config.display.showDailyCost && f.metrics.dailyCostUsd && f.metrics.dailyCostUsd > f.metrics.totalCostUsd
      ? ` ${dim(`(${t('label.today')}: ${formatUsd(f.metrics.dailyCostUsd)})`)}`
      : ''
  }`;
}

export function renderToolsLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showTools || f.metrics.tools.length === 0) {
    return null;
  }
  const maxVisible = Math.max(1, f.config.display.toolsMaxVisible || 4);
  const maxNameLen = Math.max(8, f.config.display.toolNameMaxLength || 24);
  const visible = f.metrics.tools.slice(0, maxVisible);

  const items = visible.map((tool) => {
    const icon =
      tool.status === 'running'
        ? yellow('◐')
        : tool.status === 'error'
          ? red('✗')
          : green('✓');
    const name = truncateString(sanitizeDisplayText(tool.name), maxNameLen);
    const target = tool.target
      ? ` ${dim(`(${truncateString(sanitizeDisplayText(tool.target), maxNameLen)})`)}`
      : '';
    const count = tool.count > 1 ? ` ${dim(`×${tool.count}`)}` : '';
    return `${icon} ${name}${target}${count}`;
  });

  if (f.metrics.tools.length > maxVisible) {
    items.push(dim(`+${f.metrics.tools.length - maxVisible}`));
  }

  return items.join(f.sep);
}

/** 每个子代理单独一行；超过 4 个时追加单独一行 `+N`。 */
export function renderAgentLines(f: HudRenderFrame): string[] {
  if (!f.config.display.showAgents || f.metrics.agents.length === 0) {
    return [];
  }
  const maxVisible = 4;
  const items = f.metrics.agents.slice(0, maxVisible).map((ag) => {
    const icon =
      ag.status === 'running'
        ? yellow('◐')
        : ag.status === 'error'
          ? red('✗')
          : green('✓');
    const name = magenta(sanitizeDisplayText(ag.name));
    const modelTag = ag.model
      ? ` ${cyan(`[${sanitizeDisplayText(ag.model)}${ag.effort ? `:${sanitizeDisplayText(ag.effort)}` : ''}]`)}`
      : '';
    const desc = ag.description
      ? ` ${dim(`(${truncateString(sanitizeDisplayText(ag.description), 24)})`)}`
      : '';
    const elapsed = ag.elapsedMs > 0 ? ` ${dim(formatDuration(ag.elapsedMs))}` : '';
    return `${icon} ${name}${modelTag}${desc}${elapsed}`;
  });

  if (f.metrics.agents.length > maxVisible) {
    items.push(dim(`+${f.metrics.agents.length - maxVisible}`));
  }

  return items;
}

export function renderTodosLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showTodos || !f.metrics.todos || f.metrics.todos.total <= 0) {
    return null;
  }
  const { completed, total, currentTask } = f.metrics.todos;
  if (completed >= total) {
    return `${green('✓')} ${green(t('status.allTodosComplete'))} ${dim(`(${completed}/${total})`)}`;
  }
  const taskStr = currentTask ? ` ${sanitizeDisplayText(currentTask)}` : '';
  return `${cyan('▸')} ${yellow(`[${completed}/${total}]`)}${taskStr}`;
}

export function renderSkillsLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showSkills || f.metrics.activeSkills.length === 0) {
    return null;
  }
  const colors = f.config.colors;
  const maxVisible = Math.max(1, f.config.display.skillsMaxVisible || 4);
  const visible = f.metrics.activeSkills
    .slice(0, maxVisible)
    .map((s) => cyan(sanitizeDisplayText(s)));
  const extra =
    f.metrics.activeSkills.length > maxVisible
      ? ` ${dim(`+${f.metrics.activeSkills.length - maxVisible}`)}`
      : '';

  return `${label(`${t('label.skills')}:`, colors)} ${visible.join(', ')}${extra}`;
}

export function renderExtensionStatusesLine(f: HudRenderFrame): string | null {
  if (!f.config.display.showExtensionStatuses || f.metrics.extensionStatuses.length === 0) {
    return null;
  }
  const colors = f.config.colors;
  const filtered = f.metrics.extensionStatuses.filter(
    (entry) => entry.key !== 'pi-hub' && entry.text && entry.text.trim().length > 0
  );
  if (filtered.length === 0) {
    return null;
  }

  const parts = filtered.map((entry) => {
    const k = sanitizeDisplayText(entry.key);
    const v = sanitizeDisplayText(entry.text);
    if (!k || v.toLowerCase().startsWith(`${k.toLowerCase()}:`)) {
      return dim(v);
    }
    return `${label(`${k}:`, colors)} ${dim(v)}`;
  });

  return parts.join(f.sep);
}
