import type { InputScope, TokenBucket } from './types.ts';

export const INPUT_SCOPE_EXCLUSIVE_RATIO = 1.25;

export function createEmptyTokenBucket(): TokenBucket {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    turns: 0,
    costUsd: 0,
  };
}

/**
 * 自动识别提供商的 input 口径：
 * 当 totalInput > 0 && totalCacheRead > 0 时，
 * totalCacheRead / totalInput > 1.25 判定为 'exclusive'（Anthropic 等不含缓存的 input 口径），
 * 否则为 'inclusive'（OpenAI 等已含缓存的 input 口径）。
 */
export function detectInputScope(
  totalInput: number,
  totalCacheRead: number
): InputScope | undefined {
  if (totalInput > 0 && totalCacheRead > 0) {
    return totalCacheRead / totalInput > INPUT_SCOPE_EXCLUSIVE_RATIO
      ? 'exclusive'
      : 'inclusive';
  }
  return undefined;
}

/**
 * 计算缓存命中率（0..100）：
 * - inclusive: promptTokens = Math.max(bucket.input, bucket.cacheRead + bucket.cacheWrite)
 * - exclusive (或默认): promptTokens = bucket.input + bucket.cacheRead + bucket.cacheWrite
 * 若 cacheRead === 0 && input === 0 返回 null。
 */
export function calcCacheHitRate(
  bucket: Pick<TokenBucket, 'input' | 'cacheRead' | 'cacheWrite'>,
  scope?: InputScope
): number | null {
  if (bucket.cacheRead === 0 && bucket.input === 0) {
    return null;
  }

  const resolvedScope =
    scope ?? detectInputScope(bucket.input, bucket.cacheRead) ?? 'exclusive';

  const promptTokens =
    resolvedScope === 'inclusive'
      ? Math.max(bucket.input, bucket.cacheRead + bucket.cacheWrite)
      : bucket.input + bucket.cacheRead + bucket.cacheWrite;

  if (promptTokens <= 0) {
    return null;
  }

  const rate = (bucket.cacheRead / promptTokens) * 100;
  return Math.max(0, Math.min(100, rate));
}

export function buildModelBucketKey(provider: string, modelId: string): string {
  const p = provider.trim() || 'unknown';
  const m = modelId.trim() || 'unknown';
  return `${p}/${m}`;
}

/**
 * 按 modelKey = "${provider}/${modelId}" 分桶维护 TokenBucket，
 * 切换模型后直接读取对应模型桶的缓存命中率，绝不跨模型混算分母！
 */
export class ModelTokenBucketStore {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly scopeOverrides = new Map<string, InputScope>();

  public addUsage(
    modelKey: string,
    usage: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
      costUsd?: number;
      incrementTurn?: boolean;
    }
  ): TokenBucket {
    const existing = this.buckets.get(modelKey) ?? createEmptyTokenBucket();
    const input = Math.max(0, usage.input ?? 0);
    const output = Math.max(0, usage.output ?? 0);
    const cacheRead = Math.max(0, usage.cacheRead ?? 0);
    const cacheWrite = Math.max(0, usage.cacheWrite ?? 0);
    const total =
      usage.total !== undefined && usage.total > 0
        ? usage.total
        : input + output + cacheRead + cacheWrite;

    existing.input += input;
    existing.output += output;
    existing.cacheRead += cacheRead;
    existing.cacheWrite += cacheWrite;
    existing.total += total;
    existing.costUsd += Math.max(0, usage.costUsd ?? 0);
    if (usage.incrementTurn !== false) {
      existing.turns += 1;
    }

    this.buckets.set(modelKey, existing);
    return { ...existing };
  }

  public getBucket(modelKey: string): TokenBucket {
    const existing = this.buckets.get(modelKey);
    return existing ? { ...existing } : createEmptyTokenBucket();
  }

  public setScopeOverride(modelKey: string, scope: InputScope): void {
    this.scopeOverrides.set(modelKey, scope);
  }

  public getInputScope(modelKey: string): InputScope | undefined {
    const override = this.scopeOverrides.get(modelKey);
    if (override) return override;
    const bucket = this.buckets.get(modelKey);
    if (!bucket) return undefined;
    return detectInputScope(bucket.input, bucket.cacheRead);
  }

  public getCacheHitRate(modelKey: string): number | null {
    const bucket = this.buckets.get(modelKey);
    if (!bucket) return null;
    const scope = this.getInputScope(modelKey);
    return calcCacheHitRate(bucket, scope);
  }

  public clear(): void {
    this.buckets.clear();
  }
}
