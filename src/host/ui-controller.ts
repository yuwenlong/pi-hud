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

export const HUD_WIDGET_KEY = 'pi-hub-hud';
export const HUD_STATUS_KEY = 'pi-hub';

export class HudUIController {
  private readonly adapter: HudSessionAdapter;
  private latestCtx: HudExtensionContext | undefined;
  private activeTui: HudTUI | undefined;
  private mountedPlacement: 'footer' | 'widget' | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private quotaTimer: ReturnType<typeof setInterval> | null = null;
  private currentQuotaIntervalMs = 30_000;
  private wasCacheWarm = false;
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
   * - omp 自动挂载至 setWidget(key, componentFactory, { placement: 'belowEditor' }) 并同步 setStatus('pi-hub', summary)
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
  public requestRender(ctx?: HudExtensionContext): void {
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
    this.updateOmpStatusLine(targetCtx);
    this.activeTui?.requestRender?.();
  }

  private updateOmpStatusLine(ctx?: HudExtensionContext): void {
    if (this.disposed) return;
    const targetCtx = ctx ?? this.latestCtx;
    if (!targetCtx?.ui?.setStatus) return;

    if (this.adapter.capabilities.hostKind !== 'omp') {
      return;
    }

    try {
      const nowMs = Date.now();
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

  private ensureTimers(): void {
    if (this.disposed) return;

    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => {
        if (this.disposed || this.adapter.hidden) return;
        const snap = this.adapter.metrics.getSnapshot();
        const hasActiveWork =
          snap.speed.isStreaming ||
          snap.activeTools.length > 0 ||
          snap.activeAgents.length > 0 ||
          snap.cacheWarmth.isWarm;
        const cacheJustExpired = this.wasCacheWarm && !snap.cacheWarmth.isWarm;
        this.wasCacheWarm = snap.cacheWarmth.isWarm;

        if (hasActiveWork || cacheJustExpired) {
          this.requestRender();
        }
      }, 1_000);
      this.tickTimer.unref?.();
    }

    const rawInterval = Number(this.adapter.config.quotaRefreshIntervalMs) || 30_000;
    const desiredIntervalMs = Math.max(5_000, rawInterval);

    if (!this.quotaTimer || this.currentQuotaIntervalMs !== desiredIntervalMs) {
      if (this.quotaTimer) {
        clearInterval(this.quotaTimer);
      }
      this.currentQuotaIntervalMs = desiredIntervalMs;
      this.quotaTimer = setInterval(() => {
        if (this.disposed || this.adapter.hidden) return;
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
      }, desiredIntervalMs);
      this.quotaTimer.unref?.();
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.quotaTimer) {
      clearInterval(this.quotaTimer);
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
