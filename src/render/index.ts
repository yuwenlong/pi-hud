import { setLanguage } from '../i18n/index.ts';
import {
  formatEffortGlyph,
  formatUsd,
  truncateTwoDecimals,
} from '../utils/format.ts';
import { sanitizeDisplayText } from '../utils/sanitize.ts';
import { truncateToWidth } from './ansi.ts';
import { custom } from './colors.ts';
import { renderCompact } from './compact.ts';
import { renderExpanded } from './expanded.ts';
import type { HudRenderFrame } from './frame.ts';
import { isProviderDisabled, selectActiveModelWindows } from './quota-table.ts';

function resolveEffectiveMaxWidth(f: HudRenderFrame): number | null {
  const termWidth = f.width && f.width > 0 ? f.width : null;
  const cfgWidth = f.config.maxWidth && f.config.maxWidth > 0 ? f.config.maxWidth : null;

  if (f.config.forceMaxWidth && cfgWidth !== null) {
    return termWidth !== null ? Math.min(termWidth, cfgWidth) : cfgWidth;
  }
  if (termWidth !== null && cfgWidth !== null) {
    return Math.min(termWidth, cfgWidth);
  }
  return termWidth ?? cfgWidth;
}

export function renderHud(f: HudRenderFrame): string[] {
  setLanguage(f.config.language);

  const rawLines =
    f.config.lineLayout === 'compact' ? renderCompact(f) : renderExpanded(f);

  const customText = sanitizeDisplayText(f.config.display.customLine ?? '');
  if (customText) {
    const coloredCustom = custom(customText, f.config.colors);
    if (f.config.display.customLinePosition === 'first') {
      rawLines.unshift(coloredCustom);
    } else {
      rawLines.push(coloredCustom);
    }
  }

  const maxWidth = resolveEffectiveMaxWidth(f);
  if (maxWidth === null || maxWidth <= 0) {
    return rawLines;
  }

  return rawLines.map((line) => truncateToWidth(line, maxWidth, '…'));
}

export function renderOmpStatusSummary(f: HudRenderFrame): string {
  setLanguage(f.config.language);

  const parts: string[] = [];
  const modelName = sanitizeDisplayText(
    f.config.display.modelOverride || f.model.displayName || f.model.id || 'Model'
  );
  const effort = sanitizeDisplayText(f.model.effortLevel ?? '');
  const effortGlyph = effort ? formatEffortGlyph(effort) : '';
  parts.push(`[${modelName}${effortGlyph ? ` ${effortGlyph}` : ''}]`);

  if (f.context.percent !== null && Number.isFinite(f.context.percent)) {
    parts.push(`ctx:${Math.round(f.context.percent)}%`);
  }

  const active = f.quota.active;
  if (active && active.status === 'ok' && !isProviderDisabled(active, f)) {
    if (active.kind === 'balance' && active.balance) {
      parts.push(`bal:${sanitizeDisplayText(active.balance.formatted)}`);
    } else {
      const { fiveHour, weekly, monthly } = selectActiveModelWindows(active, f.model.id);
      if (fiveHour) {
        const val = truncateTwoDecimals(fiveHour.remainingPercent).toFixed(1);
        const winLabel = sanitizeDisplayText(fiveHour.label || fiveHour.id) || '5h';
        parts.push(`${winLabel}:${val}%`);
      }
      if (weekly && (!fiveHour || weekly.id !== fiveHour.id)) {
        const val = truncateTwoDecimals(weekly.remainingPercent).toFixed(1);
        const winLabel = sanitizeDisplayText(weekly.label || weekly.id) || '7d';
        parts.push(`${winLabel}:${val}%`);
      }
      if (
        monthly &&
        (!fiveHour || monthly.id !== fiveHour.id) &&
        (!weekly || monthly.id !== weekly.id)
      ) {
        const val = truncateTwoDecimals(monthly.remainingPercent).toFixed(1);
        const winLabel = sanitizeDisplayText(monthly.label || monthly.id) || '30d';
        parts.push(`${winLabel}:${val}%`);
      }
    }
  }

  if (f.metrics.cacheHitRate !== null && Number.isFinite(f.metrics.cacheHitRate)) {
    parts.push(`CH:${Math.round(f.metrics.cacheHitRate)}%`);
  }

  if (f.metrics.totalCostUsd > 0) {
    parts.push(formatUsd(f.metrics.totalCostUsd));
  }

  const sep = f.unicode ? ' │ ' : ' | ';
  return parts.join(sep);
}

export {
  graphemeWidth,
  padToWidth,
  separatorLine,
  stripAnsi,
  truncateToWidth,
  visibleWidth,
} from './ansi.ts';
export * from './colors.ts';
export { renderCompact } from './compact.ts';
export { renderExpanded } from './expanded.ts';
export * from './frame.ts';
export * from './lines.ts';
export * from './parts.ts';
export * from './quota-table.ts';
