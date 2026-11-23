import type { SpeedSnapshot } from './types.ts';

interface TurnSpeedSample {
  tokens: number;
  durationMs: number;
  tokPerSec: number;
  endedAtMs: number;
}

/**
 * 追踪流式输出（message_update / assistant_message）和 message_end / turn_end 的输出 token 与耗时，
 * 计算实时滚动输出速率（tok/s）与最近一轮平均输出速率。
 */
export class SpeedTracker {
  private streamStartedAtMs: number | null = null;
  private streamFirstDeltaAtMs: number | null = null;
  private streamLastUpdateAtMs: number | null = null;
  private streamOutputTokens = 0;
  private streamCharCount = 0;
  private lastTurnTokPerSec: number | null = null;
  private readonly recentSamples: TurnSpeedSample[] = [];
  private readonly maxSamples: number;

  constructor(maxSamples = 5) {
    this.maxSamples = Math.max(1, maxSamples);
  }

  /**
   * 标记一轮回复或流式生成的开始
   */
  public onStreamStart(nowMs = Date.now()): void {
    this.streamStartedAtMs = nowMs;
    this.streamFirstDeltaAtMs = null;
    this.streamLastUpdateAtMs = nowMs;
    this.streamOutputTokens = 0;
    this.streamCharCount = 0;
  }

  /**
   * 在 message_update / assistant_message 时更新当前流式输出 token 或增量字符
   */
  public onStreamUpdate(
    params: {
      outputTokens?: number;
      deltaTokens?: number;
      deltaText?: string;
      totalTextLength?: number;
    },
    nowMs = Date.now()
  ): void {
    if (this.streamStartedAtMs === null) {
      this.streamStartedAtMs = nowMs;
    }
    if (this.streamFirstDeltaAtMs === null) {
      this.streamFirstDeltaAtMs = nowMs;
    }
    this.streamLastUpdateAtMs = nowMs;

    if (typeof params.outputTokens === 'number' && params.outputTokens > 0) {
      this.streamOutputTokens = Math.max(this.streamOutputTokens, params.outputTokens);
    } else if (typeof params.deltaTokens === 'number' && params.deltaTokens > 0) {
      this.streamOutputTokens += params.deltaTokens;
    }

    if (typeof params.totalTextLength === 'number' && params.totalTextLength > 0) {
      this.streamCharCount = Math.max(this.streamCharCount, params.totalTextLength);
    } else if (typeof params.deltaText === 'string' && params.deltaText.length > 0) {
      this.streamCharCount += params.deltaText.length;
    }
  }

  /**
   * 在 message_end / turn_end 时结算本轮输出速率
   */
  public onTurnEnd(
    params: {
      outputTokens?: number;
      durationMs?: number;
    } = {},
    nowMs = Date.now()
  ): number | null {
    const finalTokens =
      typeof params.outputTokens === 'number' && params.outputTokens > 0
        ? params.outputTokens
        : this.getEstimatedStreamTokens();

    const startAnchor = this.streamFirstDeltaAtMs ?? this.streamStartedAtMs;
    const elapsedMs =
      typeof params.durationMs === 'number' && params.durationMs > 0
        ? params.durationMs
        : startAnchor !== null
          ? nowMs - startAnchor
          : 0;

    this.streamStartedAtMs = null;
    this.streamFirstDeltaAtMs = null;
    this.streamLastUpdateAtMs = null;
    this.streamOutputTokens = 0;
    this.streamCharCount = 0;

    if (finalTokens <= 0 || elapsedMs < 50) {
      return this.lastTurnTokPerSec;
    }

    const tokPerSec = Math.round(((finalTokens * 1000) / elapsedMs) * 10) / 10;
    if (!Number.isFinite(tokPerSec) || tokPerSec <= 0 || tokPerSec > 5000) {
      return this.lastTurnTokPerSec;
    }

    this.lastTurnTokPerSec = tokPerSec;
    this.recentSamples.push({
      tokens: finalTokens,
      durationMs: elapsedMs,
      tokPerSec,
      endedAtMs: nowMs,
    });
    if (this.recentSamples.length > this.maxSamples) {
      this.recentSamples.shift();
    }

    return tokPerSec;
  }

  public getSnapshot(nowMs = Date.now()): SpeedSnapshot {
    const isStreaming = this.streamStartedAtMs !== null;
    let currentTokPerSec: number | null = null;

    if (isStreaming) {
      const anchor = this.streamFirstDeltaAtMs ?? this.streamStartedAtMs!;
      const elapsedMs = nowMs - anchor;
      const tokens = this.getEstimatedStreamTokens();
      if (elapsedMs >= 150 && tokens > 0) {
        const rate = Math.round(((tokens * 1000) / elapsedMs) * 10) / 10;
        if (Number.isFinite(rate) && rate > 0 && rate <= 5000) {
          currentTokPerSec = rate;
        }
      }
    }

    let rollingTokPerSec: number | null = null;
    if (this.recentSamples.length > 0) {
      let totalTokens = 0;
      let totalDurationMs = 0;
      for (const s of this.recentSamples) {
        totalTokens += s.tokens;
        totalDurationMs += s.durationMs;
      }
      if (totalDurationMs > 0) {
        rollingTokPerSec =
          Math.round(((totalTokens * 1000) / totalDurationMs) * 10) / 10;
      }
    }

    return {
      isStreaming,
      currentTokPerSec,
      lastTurnTokPerSec: this.lastTurnTokPerSec,
      rollingTokPerSec: currentTokPerSec ?? this.lastTurnTokPerSec ?? rollingTokPerSec,
    };
  }

  public reset(): void {
    this.streamStartedAtMs = null;
    this.streamFirstDeltaAtMs = null;
    this.streamLastUpdateAtMs = null;
    this.streamOutputTokens = 0;
    this.streamCharCount = 0;
    this.lastTurnTokPerSec = null;
    this.recentSamples.length = 0;
  }

  private getEstimatedStreamTokens(): number {
    if (this.streamOutputTokens > 0) {
      return this.streamOutputTokens;
    }
    // 当流式 delta 仅提供文本未提供实时 usage 时，按约 4 字符 ≈ 1 token 进行估算
    if (this.streamCharCount > 0) {
      return Math.max(1, Math.round(this.streamCharCount / 4));
    }
    return 0;
  }
}
