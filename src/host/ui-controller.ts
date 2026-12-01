import { hasExpiredWindowSinceLastFetch } from '../quota/engine.ts';
import type { ProviderQuotaSnapshot, QuotaWindow } from '../quota/types.ts';
import type { HudRenderFrame } from '../render/frame.ts';
import { renderHud, renderOmpStatusSummary } from '../render/index.ts';
import type { HudSessionAdapter } from './adapter.ts';
import type {
  HudComponent,
  HudExtensionAPI,
  HudExtensionContext,
  HudFooterDataProvider,
  HudTheme,
  HudTUI,
} from './sdk-types.ts';

export const HUD_WIDGET_KEY = 'pi-hud-hud';
export const HUD_STATUS_KEY = 'pi-hud';

export function collectQuotaResetTimestamps(
  snapshots: ReadonlyArray<ProviderQuotaSnapshot | null | undefined>
): number[] {
  const resets: number[] = [];
  const pushWindow = (win: QuotaWindow | null | undefined): void => {
    if (
      win &&
      win.resetsAtMs !== null &&
      typeof win.resetsAtMs === 'number' &&
      Number.isFinite(win.resetsAtMs) &&
      win.resetsAtMs > 0
    ) {
      resets.push(win.resetsAtMs);
    }
  };

  for (const snap of snapshots) {
    if (!snap) continue;
    pushWindow(snap.fiveHour);
    pushWindow(snap.weekly);
    pushWindow(snap.monthly);
    if (Array.isArray(snap.models)) {
      for (const m of snap.models) {
        pushWindow(m.fiveHour);
        pushWindow(m.weekly);
        pushWindow(m.primaryWindow);
        pushWindow(m.secondaryWindow);
      }
    }
  }
  return resets;
}

export function hasQuotaWindowJustExpired(
  snapshots: ReadonlyArray<ProviderQuotaSnapshot | null | undefined>,
  prevTickMs: number,
  nowMs: number
): boolean {
  if (prevTickMs <= 0 || nowMs < prevTickMs) return false;
  for (const resetsAtMs of collectQuotaResetTimestamps(snapshots)) {
    if (resetsAtMs > prevTickMs && resetsAtMs <= nowMs) {
      return true;
    }
  }
  return false;
}

const ONE_HOUR_MS = 3_600_000;

export function computeIdleMinuteSignature(params: {
  snapshots: ReadonlyArray<ProviderQuotaSnapshot | null | undefined>;
  nowMs: number;
  showDuration?: boolean;
  sessionStartedAtMs?: number;
}): string {
  const { snapshots, nowMs, showDuration, sessionStartedAtMs } = params;
  // 三级精度：剩余 <=1h 用秒（倒计时按秒展示），>1h 用分钟；会话耗时 <1h 用秒，>=1h 用分钟
  const resetParts = collectQuotaResetTimestamps(snapshots).map((resetsAtMs) => {
    const remainingMs = Math.max(0, resetsAtMs - nowMs);
    return remainingMs <= ONE_HOUR_MS
      ? `${Math.ceil(remainingMs / 1_000)}s`
      : `${Math.ceil(remainingMs / 60_000)}m`;
  });
  let durationPart = '';
  if (
    showDuration &&
    typeof sessionStartedAtMs === 'number' &&
    Number.isFinite(sessionStartedAtMs)
  ) {
    const elapsedMs = Math.max(0, nowMs - sessionStartedAtMs);
    durationPart =
      elapsedMs < ONE_HOUR_MS
        ? `|dur:${Math.floor(elapsedMs / 1_000)}s`
        : `|dur:${Math.floor(elapsedMs / 60_000)}m`;
  }
  return `${resetParts.join(',')}${durationPart}`;
}

export class HudUIController {
  private readonly adapter: HudSessionAdapter;
  private latestCtx: HudExtensionContext | undefined;
  private activeTui: HudTUI | undefined;
  private mountedPlacement: 'footer' | 'widget' | null = null;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private quotaTimer: ReturnType<typeof setTimeout> | null = null;
  private currentQuotaIntervalMs = 30_000;
  private wasCacheWarm = false;
  private lastIdleMinuteSignature = '';
  private lastTickAtMs = 0;
  private disposed = false;
  private readonly lifecycleUnsubscribers: Array<() => void> = [];
  private lastWidgetWidth: number | null = null;
  private pendingOmpFrame: {
    frame: HudRenderFrame;
    width: number | null;
    builtAtMs: number;
  } | null = null;

  constructor(adapter: HudSessionAdapter) {
    this.adapter = adapter;
    this.adapter.setOnAsyncUpdate(() => {
      this.requestRender();
    });
  }

  public getLatestContext(): HudExtensionContext | undefined {
    return this.latestCtx;
  }

  public getEffectivePlacement(): 'footer' | 'widget' {
    if (
      this.adapter.capabilities.hostKind === 'omp' ||
      !this.adapter.capabilities.supportsSetFooter
    ) {
      return 'widget';
    }
    if (this.adapter.config.placement === 'widget') {
      return 'widget';
    }
    return 'footer';
  }

  /**
   * 智能双端挂载策略：
   * - pi 默认挂载至 setFooter（当 placement === 'widget' 时挂载至 setWidget belowEditor 以支持与第三方 footer 扩展共存）
   * - omp 自动挂载至 setWidget(key, componentFactory, { placement: 'belowEditor' }) 并同步 setStatus('pi-hud', summary)
   */
  public mount(ctx?: HudExtensionContext): void {
    if (this.disposed) return;
    if (ctx?.agent?.kind === 'sub') return;
    if (ctx) {
      this.latestCtx = ctx;
      this.adapter.syncFromContext(ctx);
    }

    const targetCtx = ctx ?? this.latestCtx;
    if (!targetCtx?.ui || targetCtx.hasUI === false) {
      return;
    }

    if (this.adapter.hidden) {
      this.unmountUI(targetCtx);
      return;
    }

    this.pendingOmpFrame = null;
    const effectivePlacement = this.getEffectivePlacement();

    if (effectivePlacement === 'footer') {
      this.mountAsFooter(targetCtx);
    } else {
      this.mountAsWidget(targetCtx);
    }

    this.ensureTimers();
    this.requestRender(targetCtx);
  }

  private mountAsFooter(targetCtx: HudExtensionContext): void {
    if (this.disposed || !targetCtx.ui) return;

    if (typeof targetCtx.ui.setFooter !== 'function') {
      this.mountAsWidget(targetCtx);
      return;
    }

    // 清除可能存在的 widget
    try {
      targetCtx.ui.setWidget?.(HUD_WIDGET_KEY, undefined);
    } catch {
      // ignore
    }

    try {
      targetCtx.ui.setFooter(
        (tui: HudTUI, _theme: HudTheme, footerData: HudFooterDataProvider): HudComponent => {
          this.activeTui = tui;
          const unsubBranch = footerData?.onBranchChange?.(() => {
            if (this.disposed) return;
            void this.adapter.gitProbe.refresh();
            tui?.requestRender?.();
          });

          return {
            render: (width: number): string[] => {
              if (this.disposed || this.adapter.hidden) return [];
              this.adapter.syncLightweightFromContext(this.latestCtx);
              const frame = this.adapter.buildRenderFrame(width, footerData);
              const lines = renderHud(frame);
              return lines.length > 0 ? lines : [''];
            },
            invalidate: (): void => {},
            dispose: (): void => {
              if (typeof unsubBranch === 'function') {
                unsubBranch();
              }
            },
          };
        }
      );
      this.mountedPlacement = 'footer';
    } catch {
      // 若 setFooter 调用异常，自动降级至 widget
      this.mountAsWidget(targetCtx);
    }
  }

  private mountAsWidget(targetCtx: HudExtensionContext): void {
    if (this.disposed || !targetCtx.ui) return;

    // 若在 pi 从 footer 切到 widget，先恢复内置 footer
    if (
      this.mountedPlacement === 'footer' ||
      (this.adapter.capabilities.hostKind === 'pi' &&
        this.adapter.capabilities.supportsSetFooter)
    ) {
      try {
        targetCtx.ui.setFooter?.(undefined);
      } catch {
        // ignore
      }
    }

    try {
      targetCtx.ui.setWidget?.(
        HUD_WIDGET_KEY,
        (tui: HudTUI, _theme: HudTheme): HudComponent => {
          this.activeTui = tui;
          return {
            render: (width: number): string[] => {
              if (this.disposed || this.adapter.hidden) return [];
              this.lastWidgetWidth = width;
              const stateChanged = this.adapter.syncLightweightFromContext(this.latestCtx);
              const nowMs = Date.now();
              let frame: HudRenderFrame;
              if (
                !stateChanged &&
                this.pendingOmpFrame &&
                this.pendingOmpFrame.width === width &&
                nowMs - this.pendingOmpFrame.builtAtMs <= 100
              ) {
                frame = this.pendingOmpFrame.frame;
                this.pendingOmpFrame = null;
              } else {
                this.pendingOmpFrame = null;
                frame = this.adapter.buildRenderFrame(width, undefined, nowMs);
              }
              return renderHud(frame);
            },
            invalidate: (): void => {},
            dispose: (): void => {},
          };
        },
        { placement: 'belowEditor' }
      );
      this.mountedPlacement = 'widget';
    } catch {
      // fallback if factory signature is not accepted in an older build
      try {
        const frame = this.adapter.buildRenderFrame(100);
        targetCtx.ui.setWidget?.(HUD_WIDGET_KEY, renderHud(frame), {
          placement: 'belowEditor',
        });
        this.mountedPlacement = 'widget';
      } catch {
        // ignore
      }
    }
  }

  public unmountUI(ctx?: HudExtensionContext): void {
    const targetCtx = ctx ?? this.latestCtx;
    if (!targetCtx?.ui) return;

    try {
      targetCtx.ui.setWidget?.(HUD_WIDGET_KEY, undefined);
    } catch {
      // ignore
    }

    if (this.adapter.capabilities.supportsSetFooter) {
      try {
        targetCtx.ui.setFooter?.(undefined);
      } catch {
        // ignore
      }
    }

    try {
      targetCtx.ui.setStatus?.(HUD_STATUS_KEY, undefined);
    } catch {
      // ignore
    }

    this.mountedPlacement = null;
  }

  /**
   * 触发 UI 重绘，并在 omp 下同步更新单行 statusline 摘要
   */
  public requestRender(ctx?: HudExtensionContext, nowMs = Date.now()): void {
    if (this.disposed) return;

    if (ctx && ctx.agent?.kind !== 'sub') {
      this.latestCtx = ctx;
    }

    const targetCtx = this.latestCtx;
    if (targetCtx && !this.mountedPlacement && !this.adapter.hidden) {
      this.mount(targetCtx);
      return;
    }

    if (this.adapter.hidden) {
      return;
    }

    this.pendingOmpFrame = null;
    this.syncIdleSignature(nowMs);
    this.updateOmpStatusLine(targetCtx, nowMs);
    this.activeTui?.requestRender?.();
  }

  private collectVisibleQuotaSnapshots(
    activeProvider?: string,
    activeModelId?: string
  ): ProviderQuotaSnapshot[] {
    if (typeof this.adapter.quotaEngine.peekCachedSnapshots === 'function') {
      return this.adapter.quotaEngine.peekCachedSnapshots(activeProvider, activeModelId);
    }
    const results: ProviderQuotaSnapshot[] = [];
    if (activeProvider && activeProvider !== 'unknown') {
      results.push(this.adapter.quotaEngine.getSnapshot(activeProvider, activeModelId));
    }
    const quotaStyle = this.adapter.config.display?.quotaStyle;
    if (quotaStyle === 'table' || quotaStyle === 'compact') {
      for (const s of this.adapter.quotaEngine.getAllConfiguredSnapshots()) {
        results.push(s);
      }
    }
    return results;
  }

  private syncIdleSignature(nowMs = Date.now()): void {
    try {
      const snap = this.adapter.metrics.getSnapshot(nowMs);
      const visibleSnapshots = this.collectVisibleQuotaSnapshots(
        snap.model.provider,
        snap.model.modelId
      );
      this.lastIdleMinuteSignature = computeIdleMinuteSignature({
        snapshots: visibleSnapshots,
        nowMs,
        showDuration: Boolean(this.adapter.config.display?.showDuration),
        sessionStartedAtMs: snap.sessionStartedAtMs,
      });
      if (this.lastTickAtMs <= 0) {
        this.lastTickAtMs = nowMs;
      }
    } catch {
      // ignore
    }
  }

  public tick(nowMs = Date.now()): void {
    if (this.disposed || this.adapter.hidden) return;
    const prevTickMs = this.lastTickAtMs > 0 ? this.lastTickAtMs : nowMs;
    this.lastTickAtMs = nowMs;

    const snap = this.adapter.metrics.getSnapshot(nowMs);
    const hasActiveWork =
      snap.speed.isStreaming ||
      snap.activeTools.length > 0 ||
      snap.activeAgents.length > 0 ||
      snap.cacheWarmth.isWarm;
    const cacheJustExpired = this.wasCacheWarm && !snap.cacheWarmth.isWarm;
    this.wasCacheWarm = snap.cacheWarmth.isWarm;

    const visibleSnapshots = this.collectVisibleQuotaSnapshots(
      snap.model.provider,
      snap.model.modelId
    );
    const windowJustExpired = hasQuotaWindowJustExpired(
      visibleSnapshots,
      prevTickMs,
      nowMs
    );
    const hasUnrefreshedExpired = visibleSnapshots.some((s) =>
      hasExpiredWindowSinceLastFetch(s, nowMs)
    );

    if (windowJustExpired || hasUnrefreshedExpired) {
      if (typeof this.adapter.refreshQuotaNow === 'function') {
        this.adapter.refreshQuotaNow(nowMs);
      } else {
        if (snap.model.provider && snap.model.provider !== 'unknown') {
          this.adapter.quotaEngine.getSnapshot(
            snap.model.provider,
            snap.model.modelId,
            nowMs
          );
        }
        const quotaStyle = this.adapter.config.display?.quotaStyle;
        if (quotaStyle === 'table' || quotaStyle === 'compact') {
          this.adapter.quotaEngine.getAllConfiguredSnapshots();
        }
      }
    }

    const nextSig = computeIdleMinuteSignature({
      snapshots: visibleSnapshots,
      nowMs,
      showDuration: Boolean(this.adapter.config.display?.showDuration),
      sessionStartedAtMs: snap.sessionStartedAtMs,
    });

    if (hasActiveWork || cacheJustExpired) {
      this.requestRender(undefined, nowMs);
      this.lastIdleMinuteSignature = nextSig;
      return;
    }

    if (windowJustExpired || nextSig !== this.lastIdleMinuteSignature) {
      this.requestRender(undefined, nowMs);
      this.lastIdleMinuteSignature = nextSig;
    }
  }

  private updateOmpStatusLine(ctx?: HudExtensionContext, nowMs = Date.now()): void {
    if (this.disposed) return;
    const targetCtx = ctx ?? this.latestCtx;
    if (!targetCtx?.ui?.setStatus) return;

    if (this.adapter.capabilities.hostKind !== 'omp') {
      return;
    }

    try {
      const widthForFrame = this.lastWidgetWidth;
      const frame = this.adapter.buildRenderFrame(widthForFrame, undefined, nowMs);
      this.pendingOmpFrame = {
        frame,
        width: widthForFrame,
        builtAtMs: nowMs,
      };
      const summary = renderOmpStatusSummary(frame);
      targetCtx.ui.setStatus(HUD_STATUS_KEY, summary || undefined);
    } catch {
      // ignore status update errors
    }
  }

  /**
   * 绑定退出清理钩子
   */
  public registerLifecycleCleanup(api: HudExtensionAPI): void {
    const cleanup = (): void => {
      if (!this.disposed) {
        this.dispose();
      }
    };
    const safeRegister = (eventName: string): void => {
      try {
        const maybeUnsub = api.on(eventName, cleanup) as unknown;
        if (typeof maybeUnsub === 'function') {
          this.lifecycleUnsubscribers.push(maybeUnsub as () => void);
        }
      } catch {
        // ignore
      }
    };
    safeRegister('session_shutdown');
    safeRegister('session_stop');
  }

  /**
   * 对齐边界调度：整秒/整分边界 +20ms 余量，避免 setInterval 漂移导致秒级倒计时跳秒或卡顿
   */
  private scheduleAtBoundary(boundaryMs: number, task: () => void): ReturnType<typeof setTimeout> {
    const delay = Math.max(0, boundaryMs - (Date.now() % boundaryMs)) + 20;
    const timer = setTimeout(() => {
      task();
    }, delay);
    timer.unref?.();
    return timer;
  }

  private scheduleTick(): void {
    if (this.disposed) return;
    this.tickTimer = this.scheduleAtBoundary(1_000, () => {
      this.tickTimer = null;
      if (this.disposed) return;
      try {
        this.tick();
      } catch {
        // 单次渲染异常不能让秒级刷新永久停摆，吞掉后继续排下一轮
      }
      this.scheduleTick();
    });
  }

  private scheduleQuotaRefresh(intervalMs: number): void {
    if (this.disposed) return;
    this.quotaTimer = this.scheduleAtBoundary(intervalMs, () => {
      this.quotaTimer = null;
      if (this.disposed || this.adapter.hidden) {
        this.scheduleQuotaRefresh(intervalMs);
        return;
      }
      try {
        const snap = this.adapter.metrics.getSnapshot();
        if (snap.model.provider && snap.model.provider !== 'unknown') {
          this.adapter.quotaEngine.getSnapshot(
            snap.model.provider,
            snap.model.modelId
          );
        }
        const quotaStyle = this.adapter.config.display?.quotaStyle;
        if (quotaStyle === 'table' || quotaStyle === 'compact') {
          this.adapter.quotaEngine.getAllConfiguredSnapshots();
        }
      } catch {
        // 与 tick 同理：一次配额刷新失败不应终止后续调度
      }
      this.scheduleQuotaRefresh(intervalMs);
    });
  }

  private ensureTimers(): void {
    if (this.disposed) return;

    if (!this.tickTimer) {
      this.scheduleTick();
    }

    const rawInterval = Number(this.adapter.config.quotaRefreshIntervalMs) || 30_000;
    const desiredIntervalMs = Math.max(5_000, rawInterval);

    if (!this.quotaTimer || this.currentQuotaIntervalMs !== desiredIntervalMs) {
      if (this.quotaTimer) {
        clearTimeout(this.quotaTimer);
      }
      this.currentQuotaIntervalMs = desiredIntervalMs;
      this.scheduleQuotaRefresh(desiredIntervalMs);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.quotaTimer) {
      clearTimeout(this.quotaTimer);
      this.quotaTimer = null;
    }
    for (const unsub of this.lifecycleUnsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.lifecycleUnsubscribers.length = 0;
    this.pendingOmpFrame = null;
    this.adapter.setOnAsyncUpdate(undefined);
    this.unmountUI();
    this.latestCtx = undefined;
    this.activeTui = undefined;
    this.adapter.dispose();
  }
}
