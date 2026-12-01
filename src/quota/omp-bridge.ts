import { formatProviderDisplayName, resolveQuotaAdapter } from './providers.ts';
import {
  createQuotaWindow,
  normalizeTimestampMs,
  truncateTwoDecimals,
  type ModelScopedQuota,
  type ProviderQuotaSnapshot,
  type QuotaBalance,
  type QuotaWindow,
} from './types.ts';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;

function classifyWindowKind(
  windowNode: Record<string, unknown> | null,
  limitId: string,
  limitLabel: string
): '5h' | '7d' | 'monthly' {
  const winId = typeof windowNode?.id === 'string' ? windowNode.id.toLowerCase() : '';
  const winLabel = typeof windowNode?.label === 'string' ? windowNode.label.toLowerCase() : '';
  const durationMs = toNumber(windowNode?.durationMs);
  const combined = `${winId} ${winLabel} ${limitId.toLowerCase()} ${limitLabel.toLowerCase()}`;

  if (
    winId === '5h' ||
    winId === 'rolling' ||
    combined.includes('5h') ||
    combined.includes('5-hour') ||
    combined.includes('five_hour') ||
    (durationMs !== null && durationMs > 0 && durationMs <= TWELVE_HOURS_MS)
  ) {
    return '5h';
  }

  if (
    winId === 'monthly' ||
    winId === '30d' ||
    combined.includes('month') ||
    combined.includes('30d') ||
    (durationMs !== null && durationMs > TEN_DAYS_MS)
  ) {
    return 'monthly';
  }

  return '7d';
}

function extractRemainingPercent(amountNode: Record<string, unknown> | null): number | null {
  if (!amountNode) return null;

  const remFrac = toNumber(amountNode.remainingFraction);
  if (remFrac !== null) {
    return remFrac <= 1 && remFrac >= 0 ? remFrac * 100 : remFrac;
  }

  const usedFrac = toNumber(amountNode.usedFraction);
  if (usedFrac !== null) {
    const usedPct = usedFrac <= 1 && usedFrac >= 0 ? usedFrac * 100 : usedFrac;
    return 100 - usedPct;
  }

  const remPct = toNumber(amountNode.remainingPercent ?? amountNode.percentRemaining);
  if (remPct !== null) return remPct;

  const usedPct = toNumber(amountNode.usedPercent ?? amountNode.percentage);
  if (usedPct !== null) return 100 - usedPct;

  const limit = toNumber(amountNode.limit);
  const remaining = toNumber(amountNode.remaining);
  const used = toNumber(amountNode.used);

  if (limit !== null && limit > 0) {
    if (remaining !== null) return (remaining / limit) * 100;
    if (used !== null) return ((limit - used) / limit) * 100;
  }

  return null;
}

/**
 * 将 omp 原生 authStorage.usage.reports() 返回的 UsageReport[] 无损转换为 ProviderQuotaSnapshot[]
 */
export function convertOmpUsageReports(
  reports: unknown[],
  nowMs: number = Date.now()
): ProviderQuotaSnapshot[] {
  if (!Array.isArray(reports)) return [];

  const snapshots: ProviderQuotaSnapshot[] = [];

  for (const rawReport of reports) {
    const report = asRecord(rawReport);
    if (!report) continue;

    const provider =
      typeof report.provider === 'string' && report.provider.trim()
        ? report.provider.trim()
        : 'unknown';
    const adapter = resolveQuotaAdapter(provider);
    const adapterId = adapter?.id ?? 'omp-native';
    const displayName = adapter?.displayName ?? formatProviderDisplayName(provider);
    const fetchedAtMs = normalizeTimestampMs(report.fetchedAt) ?? nowMs;

    const metadata = asRecord(report.metadata);
    const planRaw =
      metadata?.plan ??
      metadata?.planLabel ??
      metadata?.plan_type ??
      metadata?.tier ??
      report.plan;
    const planLabel =
      typeof planRaw === 'string' && planRaw.trim() ? planRaw.trim() : undefined;

    let fiveHour: QuotaWindow | null = null;
    let weekly: QuotaWindow | null = null;
    let monthly: QuotaWindow | null = null;
    let balance: QuotaBalance | null = null;
    const modelMap = new Map<string, ModelScopedQuota>();

    const limits = Array.isArray(report.limits) ? report.limits : [];
    for (const rawLimit of limits) {
      const limitEntry = asRecord(rawLimit);
      if (!limitEntry) continue;

      const limitId = typeof limitEntry.id === 'string' ? limitEntry.id : '';
      const limitLabel = typeof limitEntry.label === 'string' ? limitEntry.label : limitId;
      const scope = asRecord(limitEntry.scope);
      const windowNode = asRecord(limitEntry.window);
      const amountNode = asRecord(limitEntry.amount);
      const statusStr =
        typeof limitEntry.status === 'string' ? limitEntry.status.toLowerCase() : '';

      const unitRaw =
        typeof amountNode?.unit === 'string' ? amountNode.unit.toLowerCase() : '';

      // 1. 识别余额类型 (usd / credits / cny)
      if (unitRaw === 'usd' || unitRaw === 'credits' || unitRaw === 'cny') {
        const remainingAmount =
          toNumber(amountNode?.remaining) ??
          toNumber(amountNode?.balance) ??
          (toNumber(amountNode?.limit) !== null && toNumber(amountNode?.used) !== null
            ? (toNumber(amountNode?.limit) ?? 0) - (toNumber(amountNode?.used) ?? 0)
            : null);

        if (remainingAmount !== null) {
          const clampedAmount = Math.max(0, remainingAmount);
          const currency: 'CNY' | 'USD' | 'credits' =
            unitRaw === 'cny' ? 'CNY' : unitRaw === 'usd' ? 'USD' : 'credits';
          const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : '';
          balance = {
            amount: truncateTwoDecimals(clampedAmount),
            currency,
            symbol,
            formatted: symbol
              ? `${symbol}${clampedAmount.toFixed(2)}`
              : `${clampedAmount.toFixed(2)} credits`,
            lowBalanceWarning: clampedAmount < 5,
          };
        }
        continue;
      }

      // 2. 识别窗口配额类型
      const remainingPercent = extractRemainingPercent(amountNode);
      if (remainingPercent === null) continue;

      const kind = classifyWindowKind(windowNode, limitId, limitLabel);
      const resetsAtMs = normalizeTimestampMs(
        windowNode?.resetsAt ?? windowNode?.resetAt ?? limitEntry.resetsAt
      );
      const limitReached =
        statusStr === 'exhausted' ||
        statusStr === 'limit_reached' ||
        remainingPercent <= 0;

      const quotaWindow = createQuotaWindow({
        id: kind,
        label: kind === 'monthly' ? '30d' : kind,
        remainingPercent,
        resetsAtMs,
        limitReached,
      });

      const scopedModelId =
        typeof scope?.modelId === 'string' && scope.modelId.trim()
          ? scope.modelId.trim()
          : typeof scope?.model === 'string' && scope.model.trim()
            ? scope.model.trim()
            : undefined;

      if (scopedModelId) {
        const existing = modelMap.get(scopedModelId);
        if (existing) {
          if (kind === '5h') existing.fiveHour = quotaWindow;
          else if (kind === '7d') existing.weekly = quotaWindow;
          existing.primaryWindow = existing.fiveHour ?? existing.weekly ?? quotaWindow;
        } else {
          const scoped: ModelScopedQuota = {
            modelId: scopedModelId,
            displayName: limitLabel || scopedModelId,
            fiveHour: kind === '5h' ? quotaWindow : null,
            weekly: kind === '7d' ? quotaWindow : null,
            primaryWindow: quotaWindow,
          };
          if (typeof scope?.tier === 'string' && scope.tier.trim()) {
            scoped.groupKey = scope.tier.trim();
          }
          modelMap.set(scopedModelId, scoped);
        }
      } else {
        // 仅由全局（无 model scope）条目填充顶层窗口，避免跨模型交叉拼接
        if (kind === '5h') {
          fiveHour = quotaWindow;
        } else if (kind === '7d') {
          weekly = quotaWindow;
        } else if (kind === 'monthly') {
          monthly = quotaWindow;
        }
      }
    }

    const models = Array.from(modelMap.values());
    if (!fiveHour && !weekly && !monthly && models.length > 0) {
      const preferred =
        models.find((m) => m.modelId.toLowerCase() === 'general') ?? models[0]!;
      fiveHour = preferred.fiveHour ?? null;
      weekly = preferred.weekly ?? null;
    }
    const hasWindows = Boolean(fiveHour || weekly || monthly || models.length > 0);
    const kind =
      hasWindows && balance
        ? 'hybrid'
        : balance
          ? 'balance'
          : 'windows';

    const snapshot: ProviderQuotaSnapshot = {
      provider,
      adapterId,
      displayName,
      kind,
      status: hasWindows || balance ? 'ok' : 'unavailable',
      fiveHour,
      weekly,
      monthly,
      balance,
      models,
      fetchedAtMs,
      source: 'omp-native',
    };
    if (planLabel) snapshot.planLabel = planLabel;
    snapshots.push(snapshot);
  }

  return snapshots;
}
