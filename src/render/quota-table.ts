import { t } from '../i18n/index.ts';
import { resolveQuotaAdapter } from '../quota/providers.ts';
import { isQuotaWindowExpired, isQuotaWindowLimitActive } from '../quota/types.ts';
import {
  formatResetTime,
  formatTokens,
  formatUsd,
  truncateTwoDecimals,
} from '../utils/format.ts';
import { sanitizeDisplayText } from '../utils/sanitize.ts';
import { padToWidth, truncateToWidth, visibleWidth } from './ansi.ts';
import {
  critical,
  cyan,
  dim,
  formatQuotaPercent,
  getQuotaColor,
  green,
  label,
  remainingQuotaBar,
  RESET,
  warning,
  yellow,
} from './colors.ts';
import type {
  HudRenderFrame,
  RenderModelScopedQuota,
  RenderProviderQuota,
  RenderQuotaWindow,
} from './frame.ts';

export type ActiveModelWindows = {
  matchedModel: RenderModelScopedQuota | null;
  primaryWindow?: RenderQuotaWindow | null;
  fiveHour: RenderQuotaWindow | null;
  weekly: RenderQuotaWindow | null;
  monthly: RenderQuotaWindow | null;
};

function classifyWindowSlot(win: RenderQuotaWindow): 'fiveHour' | 'weekly' | 'monthly' {
  const id = (win.id ?? '').trim().toLowerCase();
  const lbl = (win.label ?? '').trim().toLowerCase();

  if (
    id === 'monthly' ||
    id === '30d' ||
    id.includes('month') ||
    id.includes('30d') ||
    lbl === '30d' ||
    lbl.includes('month') ||
    lbl.includes('月')
  ) {
    return 'monthly';
  }

  if (
    id === 'weekly' ||
    id === '7d' ||
    id.includes('week') ||
    id.includes('7d') ||
    lbl === 'wk' ||
    lbl.includes('7d') ||
    lbl.includes('week') ||
    lbl.includes('周') ||
    lbl.includes('週')
  ) {
    return 'weekly';
  }

  return 'fiveHour';
}

/**
 * 过期窗口视觉复位：按 100% 剩余显示并清空倒计时，避免展示已失效周期的 0% 与过期重置时间
 */
function displayWindow(win: RenderQuotaWindow, nowMs: number): RenderQuotaWindow {
  if (!isQuotaWindowExpired(win, nowMs)) return win;
  return { ...win, remainingPercent: 100, usedPercent: 0, resetsAtMs: null, limitReached: false };
}

function stripProviderPrefix(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed.includes('/')) {
    return trimmed;
  }
  const tail = trimmed.split('/').pop()?.trim() ?? '';
  return tail || trimmed;
}

export function selectActiveModelWindows(
  quota: RenderProviderQuota,
  activeModelId: string
): ActiveModelWindows {
  const normFull = activeModelId.trim().toLowerCase();
  const normShort = stripProviderPrefix(activeModelId);

  if (quota.models && quota.models.length > 0 && normShort) {
    const matchExact = (m: RenderModelScopedQuota): boolean => {
      const mIdRaw = (m.modelId ?? '').trim().toLowerCase();
      const mIdShort = stripProviderPrefix(m.modelId ?? '');
      const mName = (m.displayName ?? '').trim().toLowerCase();
      const mGroup = (m.groupKey ?? '').trim().toLowerCase();

      return (
        (mIdRaw.length > 0 && (mIdRaw === normFull || mIdRaw === normShort)) ||
        (mIdShort.length > 0 && (mIdShort === normFull || mIdShort === normShort)) ||
        (mName.length > 0 && (mName === normFull || mName === normShort)) ||
        (mGroup.length > 0 && (mGroup === normFull || mGroup === normShort))
      );
    };

    const matchPartial = (m: RenderModelScopedQuota): boolean => {
      const mIdShort = stripProviderPrefix(m.modelId ?? '');
      const mName = (m.displayName ?? '').trim().toLowerCase();
      const mGroup = (m.groupKey ?? '').trim().toLowerCase();

      const idMatch =
        mIdShort.length > 0 &&
        (normShort.includes(mIdShort) || mIdShort.includes(normShort));
      const nameMatch =
        mName.length > 0 &&
        (normShort.includes(mName) || mName.includes(normShort));
      const groupMatch = mGroup.length > 0 && normShort.includes(mGroup);

      return idMatch || nameMatch || groupMatch;
    };

    const matched = quota.models.find(matchExact) ?? quota.models.find(matchPartial);

    if (matched) {
      let modelFiveHour = matched.fiveHour ?? null;
      let modelWeekly = matched.weekly ?? null;
      let modelMonthly =
        'monthly' in matched
          ? ((matched as { monthly?: RenderQuotaWindow | null }).monthly ?? null)
          : null;

      if (matched.primaryWindow) {
        const slot = classifyWindowSlot(matched.primaryWindow);
        if (slot === 'weekly') {
          modelWeekly = modelWeekly ?? matched.primaryWindow;
        } else if (slot === 'monthly') {
          modelMonthly = modelMonthly ?? matched.primaryWindow;
        } else {
          modelFiveHour = modelFiveHour ?? matched.primaryWindow;
        }
      }

      return {
        matchedModel: matched,
        primaryWindow: matched.primaryWindow ?? null,
        fiveHour: modelFiveHour ?? quota.fiveHour,
        weekly: modelWeekly ?? quota.weekly,
        monthly: modelMonthly ?? quota.monthly,
      };
    }
  }

  return {
    matchedModel: null,
    primaryWindow: null,
    fiveHour: quota.fiveHour,
    weekly: quota.weekly,
    monthly: quota.monthly,
  };
}

function formatWindowInline(
  winInput: RenderQuotaWindow,
  f: HudRenderFrame,
  barWidth = 6
): string {
  const win = displayWindow(winInput, f.now);
  const colors = f.config.colors;
  const compact = f.config.display.usageCompact;
  const winLabel = sanitizeDisplayText(win.label || win.id);
  const showBar = f.config.display.usageBarEnabled && !compact;
  const bar = showBar
    ? `${remainingQuotaBar(win.remainingPercent, win.usedPercent, barWidth, colors, f.unicode)} `
    : '';
  const pct = formatQuotaPercent(
    win.usedPercent,
    colors,
    f.config.display.usageValue,
    win.remainingPercent,
    f.config.display.usageDecimals
  );
  const resetStr =
    f.config.display.showResetLabel && win.resetsAtMs !== null
      ? formatResetTime(win.resetsAtMs, {
          nowMs: f.now,
          timeFormat: f.config.display.timeFormat,
          hourCycle: f.config.display.hourCycle,
          prefixRelative: true,
        })
      : '';
  const resetPart = resetStr ? ` ${dim(resetStr)}` : '';
  const labelSep = compact ? '' : ' ';
  return `${label(`${winLabel}:`, colors)}${labelSep}${bar}${pct}${resetPart}`;
}

export function isProviderDisabled(
  quotaOrProvider: RenderProviderQuota | string | null | undefined,
  f: HudRenderFrame
): boolean {
  if (!quotaOrProvider) {
    return false;
  }
  const disabledList = f.config.disabledQuotaProviders;
  if (!Array.isArray(disabledList) || disabledList.length === 0) {
    return false;
  }

  const overrides = f.config.quotaProviderOverrides;
  const disabledKeys = new Set<string>();
  const disabledAdapterIds = new Set<string>();

  for (const item of disabledList) {
    const key = String(item).trim().toLowerCase();
    if (!key) continue;
    disabledKeys.add(key);
    const adapter = resolveQuotaAdapter(key, overrides);
    if (adapter) {
      disabledAdapterIds.add(adapter.id.toLowerCase());
      disabledKeys.add(adapter.id.toLowerCase());
      disabledKeys.add(adapter.displayName.toLowerCase());
      for (const alias of adapter.matchProviders) {
        disabledKeys.add(alias.toLowerCase());
      }
    }
  }

  const checkCandidate = (raw: string | undefined | null): boolean => {
    if (typeof raw !== 'string') return false;
    const key = raw.trim().toLowerCase();
    if (!key) return false;
    if (disabledKeys.has(key)) return true;
    const adapter = resolveQuotaAdapter(key, overrides);
    return Boolean(adapter && disabledAdapterIds.has(adapter.id.toLowerCase()));
  };

  if (typeof quotaOrProvider === 'string') {
    return checkCandidate(quotaOrProvider);
  }

  return (
    checkCandidate(quotaOrProvider.provider) ||
    checkCandidate(quotaOrProvider.adapterId) ||
    checkCandidate(quotaOrProvider.displayName)
  );
}

function hasRenderableQuotaData(q: RenderProviderQuota): boolean {
  if (q.status !== 'ok' || q.kind === 'api-key-only') {
    return false;
  }
  return Boolean(
    q.fiveHour ||
      q.weekly ||
      q.monthly ||
      q.balance ||
      (q.models && q.models.length > 0)
  );
}

function isQuotaActiveForFrame(q: RenderProviderQuota, f: HudRenderFrame): boolean {
  const overrides = f.config.quotaProviderOverrides;
  const activeProviderLower = (f.model.provider || '').trim().toLowerCase();
  const activeAdapterFromModel = activeProviderLower
    ? resolveQuotaAdapter(activeProviderLower, overrides)?.id.toLowerCase() ?? ''
    : '';
  const activeQuotaAdapterId = (f.quota.active?.adapterId || f.quota.active?.provider || '')
    .trim()
    .toLowerCase();

  const qIdLower = (q.adapterId || q.provider).trim().toLowerCase();
  const qResolvedId =
    resolveQuotaAdapter(q.provider || q.adapterId || '', overrides)?.id.toLowerCase() ?? '';

  return (
    (Boolean(activeProviderLower) &&
      (qIdLower === activeProviderLower ||
        q.provider.toLowerCase() === activeProviderLower ||
        q.displayName.toLowerCase() === activeProviderLower ||
        (Boolean(activeAdapterFromModel) && qResolvedId === activeAdapterFromModel))) ||
    (Boolean(activeQuotaAdapterId) && qIdLower === activeQuotaAdapterId)
  );
}

export function renderActiveUsageParts(
  f: HudRenderFrame,
  layout: 'compact' | 'expanded'
): string[] {
  if (!f.config.display.showUsage) {
    return [];
  }

  const colors = f.config.colors;
  const quotaStyle = f.config.display.quotaStyle;
  const active = f.quota.active;

  if (isProviderDisabled(active ?? f.model.provider, f)) {
    return [];
  }

  const enabledAll = f.quota.all.filter(
    (q) => q.status !== 'unconfigured' && !isProviderDisabled(q, f)
  );
  const renderableAll = enabledAll.filter(hasRenderableQuotaData);
  const activeHasExtraRenderable = Boolean(
    active && !isProviderDisabled(active, f) && hasRenderableQuotaData(active)
  );

  // When table mode is active in expanded layout and the active provider actually renders in the table below,
  // avoid duplicating the active quota inline unless a limit is reached.
  if (
    layout === 'expanded' &&
    quotaStyle === 'table' &&
    activeHasExtraRenderable &&
    (renderableAll.length > 0 || f.quota.all.length === 0)
  ) {
    if (active) {
      const { fiveHour, weekly, monthly } = selectActiveModelWindows(active, f.model.id);
      const anyLimitReached = [fiveHour, weekly, monthly].some((w) =>
        isQuotaWindowLimitActive(w, f.now)
      );
      if (anyLimitReached) {
        return [`${critical(`⚠ ${t('status.limitReached')}`, colors)}`];
      }
    }
    return [];
  }

  if (
    layout === 'expanded' &&
    quotaStyle === 'compact' &&
    activeHasExtraRenderable &&
    renderableAll.length > 1
  ) {
    return [];
  }

  // Fallback for pure API-Key models or missing quota adapter
  if (!active || active.kind === 'api-key-only' || active.status === 'api-key-only') {
    if (quotaStyle === 'minimal') {
      return [];
    }
    const cleanCandidate = (val?: string | null): string => {
      const cleaned = sanitizeDisplayText(val ?? '').trim();
      return cleaned && cleaned.toLowerCase() !== 'unknown' ? cleaned : '';
    };
    const providerTitle =
      cleanCandidate(active?.displayName) ||
      cleanCandidate(f.model.provider) ||
      cleanCandidate(f.model.displayName) ||
      'API';
    const costStr = formatUsd(f.metrics.totalCostUsd);
    const tokStr = `${formatTokens(f.metrics.sessionTokens.total)} tok`;
    return [
      `${label(`${t('label.apiKeyFallback')}:`, colors)} ${cyan(providerTitle)} ${dim('·')} ${yellow(costStr)} ${dim('·')} ${dim(tokStr)}`,
    ];
  }

  if (active.status === 'loading') {
    return [`${label(`${t('label.quota')}:`, colors)} ${dim(t('quota.loading'))}`];
  }

  if (active.status === 'error' || active.status === 'unavailable') {
    const cleanErr = active.errorReason ? sanitizeDisplayText(active.errorReason) : '';
    let reason: string;
    if (!cleanErr) {
      reason = t('quota.unavailable');
    } else {
      const statusMatch = /\b(401|403)\b/.exec(cleanErr);
      const isAuthContext =
        /unauthorized|forbidden|auth\s*failed|invalid[_\s-]*(api[_\s-]*key|token|auth|credential)|bad[_\s-]*credentials/i.test(
          cleanErr
        );
      if (statusMatch || isAuthContext) {
        reason = statusMatch
          ? `${t('quota.authFailed')} (${statusMatch[1]})`
          : t('quota.authFailed');
      } else {
        reason = truncateToWidth(cleanErr, 24);
      }
    }
    return [`${label(`${t('label.quota')}:`, colors)} ${warning(reason, colors)}`];
  }

  if (active.kind === 'balance' && active.balance) {
    const balText = sanitizeDisplayText(active.balance.formatted);
    const balColored = active.balance.lowBalanceWarning
      ? warning(balText, colors)
      : green(balText);
    return [
      `${label(`${t('label.balance')}:`, colors)} ${cyan(sanitizeDisplayText(active.displayName))} ${balColored}`,
    ];
  }

  const { fiveHour, weekly, monthly } = selectActiveModelWindows(active, f.model.id);
  const parts: string[] = [];
  const barW = quotaStyle === 'minimal' ? 4 : 6;

  if (fiveHour) {
    parts.push(formatWindowInline(fiveHour, f, barW));
  }
  if (weekly && (!fiveHour || weekly.id !== fiveHour.id)) {
    parts.push(formatWindowInline(weekly, f, barW));
  }
  if (
    monthly &&
    (!fiveHour || monthly.id !== fiveHour.id) &&
    (!weekly || monthly.id !== weekly.id)
  ) {
    parts.push(formatWindowInline(monthly, f, barW));
  }

  if (active.balance) {
    const balText = sanitizeDisplayText(active.balance.formatted);
    const balColored = active.balance.lowBalanceWarning
      ? warning(balText, colors)
      : green(balText);
    parts.push(`${label(`${t('label.balance')}:`, colors)} ${balColored}`);
  }

  return parts;
}

type TableCellItem = {
  isActive: boolean;
  name: string;
  kind: 'window' | 'balance';
  window?: RenderQuotaWindow;
  balanceText?: string;
  lowBalance?: boolean;
};

function collectTableCells(f: HudRenderFrame): TableCellItem[] {
  const providers =
    f.quota.all.length > 0
      ? f.quota.all.filter((q) => q.status !== 'unconfigured' && !isProviderDisabled(q, f))
      : f.quota.active &&
          f.quota.active.status !== 'unconfigured' &&
          !isProviderDisabled(f.quota.active, f)
        ? [f.quota.active]
        : [];

  const cells: TableCellItem[] = [];

  for (const q of providers) {
    if (q.status !== 'ok' || q.kind === 'api-key-only') {
      continue;
    }

    const isActive = isQuotaActiveForFrame(q, f);
    const pName = sanitizeDisplayText(q.displayName || q.provider);

    if (q.models && q.models.length > 0) {
      for (const m of q.models) {
        const mLabel = sanitizeDisplayText(m.displayName || m.modelId);
        cells.push({
          isActive,
          name: `${pName} ${mLabel}`,
          kind: 'window',
          window: m.primaryWindow,
        });
      }
      continue;
    }

    if (q.fiveHour) {
      cells.push({
        isActive,
        name: `${pName} ${sanitizeDisplayText(q.fiveHour.label || t('label.fiveHour'))}`,
        kind: 'window',
        window: q.fiveHour,
      });
    }
    if (q.weekly) {
      cells.push({
        isActive,
        name: `${pName} ${sanitizeDisplayText(q.weekly.label || t('label.weekly'))}`,
        kind: 'window',
        window: q.weekly,
      });
    }
    if (q.monthly) {
      cells.push({
        isActive,
        name: `${pName} ${sanitizeDisplayText(q.monthly.label || t('label.monthly'))}`,
        kind: 'window',
        window: q.monthly,
      });
    }
    if (q.balance) {
      cells.push({
        isActive,
        name: `${pName} ${t('label.balance')}`,
        kind: 'balance',
        balanceText: sanitizeDisplayText(q.balance.formatted),
        lowBalance: q.balance.lowBalanceWarning,
      });
    }
  }

  return cells;
}

function padLeftToWidth(str: string, targetWidth: number): string {
  if (targetWidth <= 0) {
    return '';
  }
  const truncated = truncateToWidth(str, targetWidth, '…');
  const w = visibleWidth(truncated);
  if (w >= targetWidth) {
    return truncated;
  }
  return `${' '.repeat(targetWidth - w)}${truncated}`;
}

function formatTableCell(
  cell: TableCellItem,
  colWidth: number,
  f: HudRenderFrame
): string {
  const colors = f.config.colors;
  const prefix = cell.isActive ? `${cyan('▸')}` : ' ';

  if (cell.kind === 'balance') {
    const balRaw = cell.balanceText ?? '$0.00';
    const innerAvail = Math.max(2, colWidth - 2);
    const minNameWidth = Math.min(8, Math.floor(innerAvail / 3));
    const maxBalSlot = Math.max(1, innerAvail - minNameWidth);
    const rawBalW = visibleWidth(balRaw);
    const balDisplay = rawBalW > maxBalSlot ? truncateToWidth(balRaw, maxBalSlot) : balRaw;
    const balDisplayW = visibleWidth(balDisplay);
    const balNameWidth = Math.max(0, innerAvail - balDisplayW);
    const paddedBalName = padToWidth(cell.name, balNameWidth);
    const coloredBalName = cell.isActive ? cyan(paddedBalName) : paddedBalName;
    const balSlotWidth = Math.max(0, colWidth - 1 - balNameWidth - 1);
    const balPadded = padLeftToWidth(balDisplay, balSlotWidth);
    const balColored = cell.lowBalance ? warning(balPadded, colors) : green(balPadded);
    const content = `${prefix}${coloredBalName} ${balColored}`;
    return padToWidth(content, colWidth);
  }

  const compact = f.config.display.usageCompact;
  const showBar = f.config.display.usageBarEnabled && !compact;
  const showReset = f.config.display.showResetLabel;
  const timeFormat = f.config.display.timeFormat;
  const hourCycle = f.config.display.hourCycle;

  const pctWidth = f.config.display.usageDecimals ? 7 : 4;
  let barCells = showBar ? (colWidth <= 32 ? 4 : 6) : 0;
  let resetWidth = !showReset
    ? 0
    : timeFormat === 'both'
      ? colWidth <= 34
        ? 8
        : 15
      : 7;

  const calcRightWidth = (b: number, r: number): number =>
    (b > 0 ? 1 + b : 0) + (1 + pctWidth) + (r > 0 ? 1 + r : 0);

  while (colWidth - 1 - calcRightWidth(barCells, resetWidth) < 8 && resetWidth > 6) {
    resetWidth = 6;
  }
  while (colWidth - 1 - calcRightWidth(barCells, resetWidth) < 6 && barCells > 2) {
    barCells -= 1;
  }

  const fixedRightWidth = calcRightWidth(barCells, resetWidth);
  const nameTargetWidth = Math.max(0, colWidth - 1 - fixedRightWidth);
  const paddedName = padToWidth(cell.name, nameTargetWidth);
  const coloredName = cell.isActive ? cyan(paddedName) : paddedName;

  const win = displayWindow(cell.window!, f.now);
  const barPart =
    barCells > 0
      ? ` ${remainingQuotaBar(win.remainingPercent, win.usedPercent, barCells, colors, f.unicode)}`
      : '';

  const rem = truncateTwoDecimals(win.remainingPercent);
  const displayVal =
    f.config.display.usageValue === 'used' ? truncateTwoDecimals(win.usedPercent) : rem;
  const pctNum = f.config.display.usageDecimals
    ? `${displayVal.toFixed(2)}%`
    : `${Math.floor(displayVal)}%`;
  const pctPadded = padLeftToWidth(pctNum, pctWidth);
  const pctAnsi = getQuotaColor(rem, colors);
  const pctColored = `${pctAnsi}${pctPadded}${RESET}`;

  let resetPart = '';
  if (resetWidth > 0) {
    const resetStr =
      win.resetsAtMs !== null
        ? formatResetTime(win.resetsAtMs, {
            nowMs: f.now,
            timeFormat,
            hourCycle,
            prefixRelative: true,
          })
        : '';
    const resetPadded = padLeftToWidth(resetStr, resetWidth);
    resetPart = ` ${dim(resetPadded)}`;
  }

  const content = `${prefix}${coloredName}${barPart} ${pctColored}${resetPart}`;
  return padToWidth(content, colWidth);
}

function renderCompactSummaryLine(f: HudRenderFrame): string | null {
  const providers =
    f.quota.all.length > 0
      ? f.quota.all.filter(
          (q) =>
            q.status === 'ok' &&
            q.kind !== 'api-key-only' &&
            !isProviderDisabled(q, f)
        )
      : f.quota.active &&
          f.quota.active.status === 'ok' &&
          f.quota.active.kind !== 'api-key-only' &&
          !isProviderDisabled(f.quota.active, f)
        ? [f.quota.active]
        : [];

  if (providers.length === 0) {
    return null;
  }

  const colors = f.config.colors;
  const chunks: string[] = [];

  for (const q of providers) {
    const isActive = isQuotaActiveForFrame(q, f);
    const marker = isActive ? cyan('▸') : '';
    const title = sanitizeDisplayText(q.displayName || q.provider);
    const titleColored = isActive ? cyan(title) : label(title, colors);

    const sub: string[] = [];
    const renderCompactBar = (winInput: RenderQuotaWindow, fallbackTag: string): string => {
      const win = displayWindow(winInput, f.now);
      const tag = sanitizeDisplayText(win.label || fallbackTag);
      if (f.config.display.usageCompact || !f.config.display.usageBarEnabled) {
        const val = truncateTwoDecimals(
          f.config.display.usageValue === 'used' ? win.usedPercent : win.remainingPercent
        );
        return `${tag}:${Math.floor(val)}%`;
      }
      const bar = remainingQuotaBar(
        win.remainingPercent,
        win.usedPercent,
        3,
        colors,
        f.unicode
      );
      return `${tag}${bar}`;
    };

    if (q.fiveHour) {
      sub.push(renderCompactBar(q.fiveHour, '5h'));
    }
    if (q.weekly) {
      sub.push(renderCompactBar(q.weekly, '7d'));
    }
    if (q.monthly) {
      sub.push(renderCompactBar(q.monthly, '30d'));
    }
    if (sub.length === 0 && q.models && q.models.length > 0) {
      const selected = selectActiveModelWindows(q, f.model.id);
      const modelWin =
        selected.primaryWindow ??
        selected.fiveHour ??
        selected.weekly ??
        selected.monthly ??
        q.models[0]!.primaryWindow;
      if (modelWin) {
        sub.push(renderCompactBar(modelWin, modelWin.id || '5h'));
      }
    }
    if (q.balance) {
      const bal = sanitizeDisplayText(q.balance.formatted);
      sub.push(q.balance.lowBalanceWarning ? warning(bal, colors) : green(bal));
    }

    if (sub.length > 0) {
      chunks.push(`${marker}${titleColored}: ${sub.join(' ')}`);
    }
  }

  return chunks.length > 0 ? chunks.join(f.sep) : null;
}

export function renderQuotaExtraLines(f: HudRenderFrame): string[] {
  if (!f.config.display.showUsage) {
    return [];
  }

  const style = f.config.display.quotaStyle;
  if (style === 'compact') {
    const line = renderCompactSummaryLine(f);
    return line ? [line] : [];
  }

  if (style !== 'table') {
    return [];
  }

  const cells = collectTableCells(f);
  if (cells.length === 0) {
    return [];
  }

  const rawColWidth = Number.isFinite(f.config.display.columnWidth)
    ? f.config.display.columnWidth
    : 38;
  const configuredColWidth = Math.max(30, Math.min(60, Math.floor(rawColWidth) || 38));
  const availableWidth = f.width && f.width > 0 ? f.width : configuredColWidth * 2 + 7;

  // Determine whether terminal width can fit 2 columns: "  " + col1 + " │ " + col2
  const twoColNeeded = configuredColWidth * 2 + 5;
  const singleColumn = availableWidth < 68;
  const colWidth = singleColumn
    ? Math.max(30, Math.min(configuredColWidth, availableWidth - 4))
    : availableWidth < twoColNeeded
      ? Math.max(30, Math.floor((availableWidth - 5) / 2))
      : configuredColWidth;

  const vbar = f.unicode ? '│' : '|';
  const hchar = f.unicode ? '─' : '-';
  const tableInnerWidth = singleColumn ? colWidth : colWidth * 2 + 3;
  const ruleBar = `  ${dim(hchar.repeat(Math.max(10, tableInnerWidth)))}`;

  const lines: string[] = [ruleBar];

  if (singleColumn) {
    for (const cell of cells) {
      lines.push(`  ${formatTableCell(cell, colWidth, f)}`);
    }
  } else {
    for (let i = 0; i < cells.length; i += 2) {
      const left = formatTableCell(cells[i], colWidth, f);
      const rightCell = cells[i + 1];
      if (rightCell) {
        const right = formatTableCell(rightCell, colWidth, f);
        lines.push(`  ${left} ${dim(vbar)} ${right}`);
      } else {
        lines.push(`  ${left}`);
      }
    }
  }

  lines.push(ruleBar);
  return lines;
}
