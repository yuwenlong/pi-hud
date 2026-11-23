import { DEFAULT_COLORS } from '../config/defaults.ts';
import type {
  HudColorName,
  HudColorOverrides,
  HudColorValue,
  UsageValueMode,
} from '../config/types.ts';
import { truncateTwoDecimals } from '../utils/format.ts';

export const RESET = '\x1b[0m';

const NAMED_ANSI_MAP: Record<HudColorName, string> = {
  dim: '\x1b[2m',
  gray: '\x1b[90m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
};

const HEX_COLOR_RE = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/;
const SGR_ANSI_RE = /^\x1b\[[0-9;]*m$/;

export function resolveAnsi(color: HudColorValue | undefined, fallback: HudColorValue = 'dim'): string {
  const val = color !== undefined && color !== '' ? color : fallback;

  if (typeof val === 'number' && Number.isFinite(val)) {
    const idx = Math.max(0, Math.min(255, Math.floor(val)));
    return `\x1b[38;5;${idx}m`;
  }

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed in NAMED_ANSI_MAP) {
      return NAMED_ANSI_MAP[trimmed as HudColorName];
    }
    if (/^\d{1,3}$/.test(trimmed)) {
      const idx = Math.max(0, Math.min(255, Number.parseInt(trimmed, 10)));
      return `\x1b[38;5;${idx}m`;
    }
    const hexMatch = HEX_COLOR_RE.exec(trimmed);
    if (hexMatch) {
      let hex = hexMatch[1];
      if (hex.length === 3) {
        hex = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
      }
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return `\x1b[38;2;${r};${g};${b}m`;
    }
    if (SGR_ANSI_RE.test(trimmed)) {
      return trimmed;
    }
  }

  if (typeof fallback === 'string' && fallback in NAMED_ANSI_MAP) {
    return NAMED_ANSI_MAP[fallback as HudColorName];
  }
  return NAMED_ANSI_MAP.dim;
}

function wrapColor(ansi: string, text: string): string {
  if (!text) {
    return '';
  }
  return `${ansi}${text}${RESET}`;
}

export function green(text: string): string {
  return wrapColor(NAMED_ANSI_MAP.green, text);
}

export function yellow(text: string): string {
  return wrapColor(NAMED_ANSI_MAP.yellow, text);
}

export function red(text: string): string {
  return wrapColor(NAMED_ANSI_MAP.red, text);
}

export function cyan(text: string): string {
  return wrapColor(NAMED_ANSI_MAP.cyan, text);
}

export function magenta(text: string): string {
  return wrapColor(NAMED_ANSI_MAP.magenta, text);
}

export function dim(text: string): string {
  return wrapColor(NAMED_ANSI_MAP.dim, text);
}

export function model(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.model, DEFAULT_COLORS.model), text);
}

export function project(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.project, DEFAULT_COLORS.project), text);
}

export function git(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.git, DEFAULT_COLORS.git), text);
}

export function gitBranch(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.gitBranch, DEFAULT_COLORS.gitBranch), text);
}

export function label(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.label, DEFAULT_COLORS.label), text);
}

export function custom(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.custom, DEFAULT_COLORS.custom), text);
}

export function warning(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.warning, DEFAULT_COLORS.warning), text);
}

export function critical(text: string, colors?: Partial<HudColorOverrides>): string {
  return wrapColor(resolveAnsi(colors?.critical, DEFAULT_COLORS.critical), text);
}

export function getContextColor(
  usedPercent: number,
  colors?: Partial<HudColorOverrides>,
  warningThreshold = 70,
  criticalThreshold = 85
): string {
  if (usedPercent >= criticalThreshold) {
    return resolveAnsi(colors?.critical, DEFAULT_COLORS.critical);
  }
  if (usedPercent >= warningThreshold) {
    return resolveAnsi(colors?.warning, DEFAULT_COLORS.warning);
  }
  return resolveAnsi(colors?.context, DEFAULT_COLORS.context);
}

export function getQuotaColor(
  remainingPercent: number,
  colors?: Partial<HudColorOverrides>
): string {
  if (remainingPercent <= 10) {
    return resolveAnsi(colors?.critical, DEFAULT_COLORS.critical);
  }
  if (remainingPercent <= 25) {
    return resolveAnsi(colors?.usageWarning, DEFAULT_COLORS.usageWarning);
  }
  return resolveAnsi(colors?.usage, DEFAULT_COLORS.usage);
}

export { truncateTwoDecimals };

export function formatQuotaPercent(percent: number, decimals?: boolean): string;
export function formatQuotaPercent(
  usedPercent: number,
  colors?: Partial<HudColorOverrides>,
  usageValue?: UsageValueMode,
  remainingPercent?: number,
  decimals?: boolean
): string;
export function formatQuotaPercent(
  percentOrUsed: number,
  decimalsOrColors?: boolean | Partial<HudColorOverrides>,
  usageValue: UsageValueMode = 'remaining',
  remainingPercentArg?: number,
  decimalsArg = true
): string {
  if (typeof decimalsOrColors === 'boolean' || decimalsOrColors === undefined) {
    const decimals = decimalsOrColors ?? true;
    const truncated = truncateTwoDecimals(percentOrUsed);
    return decimals ? `${truncated.toFixed(2)}%` : `${Math.floor(truncated)}%`;
  }

  const colors = decimalsOrColors;
  const rem =
    remainingPercentArg !== undefined
      ? remainingPercentArg
      : Math.max(0, Math.min(100, 100 - percentOrUsed));
  const displayPercent = usageValue === 'used' ? percentOrUsed : rem;
  const truncated = truncateTwoDecimals(displayPercent);
  const text = decimalsArg ? `${truncated.toFixed(2)}%` : `${Math.floor(truncated)}%`;
  const ansi = getQuotaColor(rem, colors);
  return `${ansi}${text}${RESET}`;
}

export function coloredBar(
  percent: number,
  width = 8,
  fillAnsi = NAMED_ANSI_MAP.green,
  emptyAnsi = NAMED_ANSI_MAP.dim,
  unicode = true
): string {
  const safeWidth = Math.max(1, Math.min(32, Math.floor(width)));
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const filledCount = Math.max(0, Math.min(safeWidth, Math.round((clamped / 100) * safeWidth)));
  const emptyCount = safeWidth - filledCount;
  const fillChar = unicode ? '█' : '#';
  const emptyChar = unicode ? '░' : '-';

  const filledPart =
    filledCount > 0 ? `${fillAnsi}${fillChar.repeat(filledCount)}${RESET}` : '';
  const emptyPart =
    emptyCount > 0 ? `${emptyAnsi}${emptyChar.repeat(emptyCount)}${RESET}` : '';
  return `${filledPart}${emptyPart}`;
}

/**
 * 用户是否显式配置了 colors.barFilled：空串/纯空白/undefined 表示沿用语义色。
 * 仅用于覆盖"正常态"填充色，warning/critical/usageWarning 阈值色仍优先。
 */
function hasBarFilled(
  colors: Partial<HudColorOverrides> | undefined
): colors is Partial<HudColorOverrides> & { barFilled: HudColorValue } {
  const value = colors?.barFilled;
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  return typeof value === 'string' && value.trim() !== '';
}

export function quotaBar(
  usedPercent: number,
  width = 8,
  colors?: Partial<HudColorOverrides>,
  warningThreshold = 70,
  criticalThreshold = 85,
  unicode = true
): string {
  let fillAnsi = getContextColor(usedPercent, colors, warningThreshold, criticalThreshold);
  if (usedPercent < warningThreshold && hasBarFilled(colors)) {
    fillAnsi = resolveAnsi(colors.barFilled, DEFAULT_COLORS.context);
  }
  const emptyAnsi = resolveAnsi(colors?.barEmpty, DEFAULT_COLORS.barEmpty);
  return coloredBar(usedPercent, width, fillAnsi, emptyAnsi, unicode);
}

export function remainingQuotaBar(
  remainingPercent: number,
  width?: number,
  colors?: Partial<HudColorOverrides>,
  unicode?: boolean
): string;
export function remainingQuotaBar(
  remainingPercent: number,
  usedPercent: number,
  width?: number,
  colors?: Partial<HudColorOverrides>,
  unicode?: boolean
): string;
export function remainingQuotaBar(
  remainingPercent: number,
  widthOrUsed: number = 8,
  colorsOrWidth?: Partial<HudColorOverrides> | number,
  unicodeOrColors?: boolean | Partial<HudColorOverrides>,
  unicodeArg = true
): string {
  let width = 8;
  let colors: Partial<HudColorOverrides> | undefined;
  let unicode = true;

  if (typeof colorsOrWidth === 'number') {
    // 5-arg signature: (remainingPercent, usedPercent, width, colors, unicode)
    width = colorsOrWidth;
    colors = typeof unicodeOrColors === 'object' ? unicodeOrColors : undefined;
    unicode = unicodeArg;
  } else {
    // 4-arg signature: (remainingPercent, width, colors, unicode)
    width = widthOrUsed;
    colors = colorsOrWidth;
    unicode = typeof unicodeOrColors === 'boolean' ? unicodeOrColors : true;
  }

  let fillAnsi: string;
  if (remainingPercent <= 10) {
    fillAnsi = resolveAnsi(colors?.critical, DEFAULT_COLORS.critical);
  } else if (remainingPercent <= 25) {
    fillAnsi = resolveAnsi(colors?.usageWarning, DEFAULT_COLORS.usageWarning);
  } else {
    fillAnsi = hasBarFilled(colors)
      ? resolveAnsi(colors.barFilled, DEFAULT_COLORS.usage)
      : resolveAnsi(colors?.usage, DEFAULT_COLORS.usage);
  }
  const emptyAnsi = resolveAnsi(colors?.barEmpty, DEFAULT_COLORS.barEmpty);
  return coloredBar(remainingPercent, width, fillAnsi, emptyAnsi, unicode);
}
