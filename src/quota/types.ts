export interface QuotaWindow {
  id: '5h' | '7d' | 'monthly' | string;
  label: string;
  remainingPercent: number; // 0..100 (使用 truncateTwoDecimals 精度)
  usedPercent: number;      // 0..100
  resetsAtMs: number | null;
  limitReached?: boolean;
}

export interface QuotaBalance {
  amount: number;
  currency: 'CNY' | 'USD' | 'credits' | (string & {});
  symbol: '¥' | '$' | '';
  formatted: string;
  lowBalanceWarning: boolean;
}

export interface ModelScopedQuota {
  modelId: string;
  displayName: string;
  groupKey?: string; // e.g., 'Google' | 'Claude' | 'Argon' | 'Sonnet' | 'Opus' | 'General'
  fiveHour?: QuotaWindow | null;
  weekly?: QuotaWindow | null;
  primaryWindow: QuotaWindow;
  secondaryWindow?: QuotaWindow | null;
}

export type QuotaSnapshotKind = 'windows' | 'balance' | 'hybrid' | 'api-key-only';
export type QuotaSnapshotStatus =
  | 'ok'
  | 'loading'
  | 'unavailable'
  | 'unconfigured'
  | 'api-key-only'
  | 'error';

export interface ProviderQuotaSnapshot {
  provider: string;          // 原始或归一化 provider key, e.g., 'kimi-coding', 'anthropic', 'deepseek'
  adapterId: string;         // 匹配的适配器 id, e.g., 'kimi', 'claude-oauth', 'deepseek', 'api-key-fallback'
  displayName: string;       // 显示名, e.g., 'Kimi', 'Claude', 'DeepSeek', 'GLM', 'MiniMax', 'Codex'
  planLabel?: string;        // 套餐名, e.g., 'Pro', 'Max', 'GO', 'Coding'
  kind: QuotaSnapshotKind;
  status: QuotaSnapshotStatus;
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
  monthly: QuotaWindow | null;
  balance: QuotaBalance | null;
  models: ModelScopedQuota[];
  fetchedAtMs: number;
  errorReason?: string;      // 脱敏后的简短错误原因
  source: 'omp-native' | 'direct-api' | 'cache' | 'fallback';
}

export interface QuotaFetchCredential {
  provider: string;
  modelId?: string;
  apiKey?: string;
  accessToken?: string;
  accountId?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
  isOAuth?: boolean;
}

export interface QuotaFetchOptions {
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
  nowMs?: number;
  providerOverrides?: Record<string, string>;
  env?: Record<string, string | undefined>;
}

/**
 * 截断保留两位小数（不四舍五入，确保 99.999% 不会虚标为 100%），并限制在 [0, 100] 区间
 */
export function truncateTwoDecimals(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(0, Math.min(100, value));
  return Math.trunc(clamped * 100 + 1e-9) / 100;
}

/**
 * 判断配额窗口是否已过期（无 resetsAtMs 视为永不过期）。
 * 显式传入 nowMs 而非内部取 Date.now()，便于渲染与合并逻辑注入统一时钟并保持可测试。
 */
export function isQuotaWindowExpired(
  win: { resetsAtMs?: number | null } | null | undefined,
  nowMs: number
): boolean {
  if (!win) return true;
  return (
    typeof win.resetsAtMs === 'number' &&
    Number.isFinite(win.resetsAtMs) &&
    win.resetsAtMs <= nowMs
  );
}

/**
 * 窗口存在且未过期
 */
export function isQuotaWindowActive(
  win: { resetsAtMs?: number | null } | null | undefined,
  nowMs: number
): boolean {
  return !isQuotaWindowExpired(win, nowMs);
}

/**
 * 窗口是否处于活跃限流状态：未过期且（limitReached 或剩余为 0）
 */
export function isQuotaWindowLimitActive(
  win:
    | { remainingPercent: number; limitReached?: boolean; resetsAtMs?: number | null }
    | null
    | undefined,
  nowMs: number
): boolean {
  if (!win || isQuotaWindowExpired(win, nowMs)) return false;
  return Boolean(win.limitReached) || win.remainingPercent <= 0;
}

/**
 * 将任意时间戳（秒、毫秒或 ISO 日期字符串）归一化为毫秒时间戳
 */
export function normalizeTimestampMs(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // 小于 10^11 视为秒级时间戳
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return null;
      return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * 根据剩余百分比构造标准 QuotaWindow
 */
export function createQuotaWindow(params: {
  id: QuotaWindow['id'];
  label: string;
  remainingPercent: number;
  resetsAtMs?: number | null;
  limitReached?: boolean;
}): QuotaWindow {
  const remainingPercent = truncateTwoDecimals(params.remainingPercent);
  const usedPercent = truncateTwoDecimals(100 - remainingPercent);
  const windowObj: QuotaWindow = {
    id: params.id,
    label: params.label,
    remainingPercent,
    usedPercent,
    resetsAtMs: params.resetsAtMs ?? null,
  };
  if (params.limitReached !== undefined) {
    windowObj.limitReached = params.limitReached;
  } else if (remainingPercent <= 0) {
    windowObj.limitReached = true;
  }
  return windowObj;
}

/**
 * 对错误消息或响应文本进行密钥脱敏
 */
export function sanitizeQuotaError(
  raw: unknown,
  secrets: Array<string | undefined> = []
): string {
  let text =
    raw instanceof Error
      ? raw.message
      : typeof raw === 'string'
        ? raw
        : String(raw ?? 'Unknown error');

  const normalizedSecrets = Array.from(
    new Set(
      secrets
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter((s) => s.length >= 6)
    )
  ).sort((a, b) => b.length - a.length);

  for (const secret of normalizedSecrets) {
    text = text.split(secret).join('***');
  }

  // URL Query 敏感参数脱敏
  text = text.replace(
    /([?&](?:api_?key|key|token|access_?token|secret|auth)=)[^&#\s]+/gi,
    '$1***'
  );

  // HTTP 鉴权头脱敏（优先保留 scheme，避免 Bearer 漏掉裸 token）
  text = text.replace(
    /(Authorization\s*:\s*(?:(?:Bearer|Basic|Token)\s+)?)[^\s,;]+/gi,
    '$1***'
  );
  text = text.replace(/(x-api-key\s*:\s*)[^\s,;]+/gi, '$1***');

  // 通用 Bearer / sk- / JWT / GitHub / Google / GLM 裸密钥模式脱敏
  text = text.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer ***');
  text = text.replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9._\-]{6,}/g, 'sk-***');
  text = text.replace(
    /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g,
    'jwt-***'
  );
  text = text.replace(/(?<![A-Za-z0-9])(gh[pousr]_)[A-Za-z0-9_]+/g, '$1***');
  text = text.replace(/(?<![A-Za-z0-9])(github_pat_)[A-Za-z0-9_]+/g, '$1***');
  text = text.replace(/(?<![A-Za-z0-9])AIza[A-Za-z0-9_\-]+/g, 'AIza***');
  text = text.replace(
    /(?<![A-Za-z0-9./-])(?=[A-Za-z0-9.]*\d)[A-Za-z0-9]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9./-])/g,
    'glm-***'
  );

  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
}
