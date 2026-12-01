import { truncateTwoDecimals } from '../quota/types.ts';

export { truncateTwoDecimals };

export type ResetTimeFormatMode = 'relative' | 'absolute' | 'both';
export type ResetHourCycleMode = 'auto' | 'h12' | 'h24';

const EFFORT_GLYPH_MAP: Record<string, string> = {
  minimal: '·',
  low: '○',
  medium: '◔',
  high: '◑',
  xhigh: '◕',
  max: '●',
  auto: '◔',
};

export function formatEffortGlyph(level?: string | null): string {
  if (!level) {
    return '';
  }
  const key = level.trim().toLowerCase();
  return EFFORT_GLYPH_MAP[key] ?? '◔';
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens < 0) {
    return '0';
  }
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${val >= 10 ? val.toFixed(1) : val.toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(tokens));
}

export function formatTokensCompact(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens < 0) {
    return '0';
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return '0B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let unitIdx = 0;
  while (val >= 1024 && unitIdx < units.length - 1) {
    val /= 1024;
    unitIdx++;
  }
  if (unitIdx === 0) {
    return `${Math.round(val)}B`;
  }
  return `${val >= 10 ? val.toFixed(1).replace(/\.0$/, '') : val.toFixed(1)}${units[unitIdx]}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) {
    return '0s';
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 ? `${totalMinutes}m${seconds}s` : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function formatResetCountdown(
  resetAt: string | number | Date | null | undefined,
  nowMs = Date.now()
): string {
  if (resetAt === null || resetAt === undefined) {
    return '';
  }
  const targetMs =
    typeof resetAt === 'number'
      ? resetAt
      : resetAt instanceof Date
        ? resetAt.getTime()
        : Date.parse(resetAt);

  if (!Number.isFinite(targetMs)) {
    return '';
  }

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return '';
  }

  // 三级动态精度（对齐 agy-hud）：<1h 秒级、1h~24h 小时+分钟、>=24h 天+小时+分钟；统一 Math.ceil 保证单调向上不跳回
  const totalSeconds = Math.ceil(diffMs / 1000);
  if (totalSeconds < 3600) {
    if (totalSeconds < 60) {
      return `${totalSeconds}s`;
    }
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins}m ${secs}s`;
  }

  const totalMinutes = Math.ceil(diffMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (remHours === 0) {
    return minutes > 0 ? `${days}d 0h ${minutes}m` : `${days}d`;
  }
  return minutes > 0 ? `${days}d ${remHours}h ${minutes}m` : `${days}d ${remHours}h`;
}

export function formatClockTime(
  targetMs: number,
  hourCycle: ResetHourCycleMode = 'auto'
): string {
  if (!Number.isFinite(targetMs)) {
    return '';
  }
  const dt = new Date(targetMs);
  if (!Number.isFinite(dt.getTime())) {
    return '';
  }

  let use12Hour = false;
  if (hourCycle === 'h12') {
    use12Hour = true;
  } else if (hourCycle === 'h24') {
    use12Hour = false;
  } else {
    try {
      const resolved = new Intl.DateTimeFormat(undefined, {
        hour: 'numeric',
        minute: '2-digit',
      }).resolvedOptions().hourCycle;
      use12Hour = resolved === 'h11' || resolved === 'h12';
    } catch {
      use12Hour = false;
    }
  }

  const h = dt.getHours();
  const m = String(dt.getMinutes()).padStart(2, '0');
  if (use12Hour) {
    const period = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${m}${period}`;
  }
  return `${String(h).padStart(2, '0')}:${m}`;
}

export function formatResetTime(
  resetAt: string | number | Date | null | undefined,
  options: {
    nowMs?: number;
    timeFormat?: ResetTimeFormatMode;
    hourCycle?: ResetHourCycleMode;
    prefixRelative?: boolean;
  } = {}
): string {
  if (resetAt === null || resetAt === undefined) {
    return '';
  }
  const targetMs =
    typeof resetAt === 'number'
      ? resetAt
      : resetAt instanceof Date
        ? resetAt.getTime()
        : Date.parse(resetAt);

  if (!Number.isFinite(targetMs)) {
    return '';
  }

  const nowMs = options.nowMs ?? Date.now();
  const timeFormat = options.timeFormat ?? 'relative';
  const hourCycle = options.hourCycle ?? 'auto';
  const prefix = options.prefixRelative ? '~' : '';

  const rel = formatResetCountdown(targetMs, nowMs);
  if (timeFormat === 'relative') {
    return rel ? `${prefix}${rel}` : '';
  }

  const abs = formatClockTime(targetMs, hourCycle);
  if (timeFormat === 'absolute') {
    return abs;
  }

  if (rel && abs) {
    return `${prefix}${rel} (${abs})`;
  }
  return rel ? `${prefix}${rel}` : abs;
}

export function formatUsd(amount: number | null | undefined): string {
  return formatCurrency(amount, 'USD');
}

export function formatCurrency(
  amount: number | null | undefined,
  currency: 'USD' | 'CNY' | 'EUR' | string = 'USD'
): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return '$0.00';
  }
  const upper = currency.trim().toUpperCase();
  const symbol = upper === 'CNY' || upper === 'RMB' ? '¥' : upper === 'EUR' ? '€' : '$';
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';
  if (abs === 0) {
    return `${symbol}0.00`;
  }
  if (abs < 0.01) {
    return `${sign}${symbol}${abs.toFixed(4)}`;
  }
  if (abs < 1) {
    return `${sign}${symbol}${abs.toFixed(2)}`;
  }
  return `${sign}${symbol}${abs.toFixed(2)}`;
}
