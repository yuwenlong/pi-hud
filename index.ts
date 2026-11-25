import {
  getHudArgumentCompletions,
  handleHudCommand,
  registerHudCommand,
} from './src/commands/hud.ts';
import { createDefaultConfig, DEFAULT_CONFIG } from './src/config/defaults.ts';
import { applyPreset, CONFIG_PRESETS } from './src/config/presets.ts';
import {
  loadHudConfig,
  resolveHudPaths,
  saveHudConfig,
  type HudPaths,
} from './src/config/reader.ts';
import type {
  DeepPartial,
  HudConfig,
  Language,
  LineLayoutType,
  PlacementMode,
  PresetName,
  QuotaStyleMode,
} from './src/config/types.ts';
import { HudSessionAdapter } from './src/host/adapter.ts';
import { detectCapabilities, detectHostKind } from './src/host/detect.ts';
import type {
  HostCapabilities,
  HostKind,
  HudCommandContext,
  HudComponent,
  HudContextUsage,
  HudExtensionAPI,
  HudExtensionContext,
  HudFooterDataProvider,
  HudModelInfo,
  HudModelRegistry,
  HudSessionManager,
  HudTheme,
  HudTUI,
  HudUIContext,
} from './src/host/sdk-types.ts';
import { HudUIController } from './src/host/ui-controller.ts';
import { setLanguage, t } from './src/i18n/index.ts';
import {
  getSystemMemoryUsage,
  MetricsCollector,
  parseProcMeminfo,
} from './src/metrics/collector.ts';
import {
  buildModelBucketKey,
  calcCacheHitRate,
  createEmptyTokenBucket,
  detectInputScope,
  INPUT_SCOPE_EXCLUSIVE_RATIO,
  ModelTokenBucketStore,
} from './src/metrics/input-scope.ts';
import { SpeedTracker } from './src/metrics/speed.ts';
import { QuotaEngine } from './src/quota/engine.ts';
import { convertOmpUsageReports } from './src/quota/omp-bridge.ts';
import {
  fetchProviderQuota,
  matchModelQuotaForActiveModel,
  QUOTA_ADAPTERS,
  resolveQuotaAdapter,
} from './src/quota/providers.ts';
import { createRenderFrame, type HudRenderFrame } from './src/render/frame.ts';
import { renderHud, renderOmpStatusSummary } from './src/render/index.ts';
import { GitProbe, normalizeGitRemoteUrl, parseGitPorcelainV2 } from './src/vcs/git.ts';
import { findJjRoot, JjProbe, parseJjTemplateOutput } from './src/vcs/jj.ts';

/**
 * pi-hud 统一主入口：原生同时兼容 @earendil-works/pi-coding-agent (pi) 与 Oh My Pi (omp)
 */
export default function piHudExtension(api: HudExtensionAPI): void {
  const adapter = new HudSessionAdapter({ api });
  const uiController = new HudUIController(adapter);

  adapter.registerEvents(api, (ctx?: HudExtensionContext) => {
    if (ctx && !uiController.getLatestContext()) {
      uiController.mount(ctx);
    } else {
      uiController.requestRender(ctx);
    }
  });

  uiController.registerLifecycleCleanup(api);
  registerHudCommand(api, adapter, uiController);
}

export {
  applyPreset,
  buildModelBucketKey,
  calcCacheHitRate,
  CONFIG_PRESETS,
  convertOmpUsageReports,
  createDefaultConfig,
  createEmptyTokenBucket,
  createRenderFrame,
  DEFAULT_CONFIG,
  detectCapabilities,
  detectHostKind,
  detectInputScope,
  fetchProviderQuota,
  findJjRoot,
  getHudArgumentCompletions,
  getSystemMemoryUsage,
  GitProbe,
  handleHudCommand,
  HudSessionAdapter,
  HudUIController,
  INPUT_SCOPE_EXCLUSIVE_RATIO,
  JjProbe,
  loadHudConfig,
  matchModelQuotaForActiveModel,
  MetricsCollector,
  ModelTokenBucketStore,
  normalizeGitRemoteUrl,
  parseGitPorcelainV2,
  parseJjTemplateOutput,
  parseProcMeminfo,
  piHudExtension,
  piHudExtension as piHubExtension,
  QUOTA_ADAPTERS,
  QuotaEngine,
  registerHudCommand,
  renderHud,
  renderOmpStatusSummary,
  resolveHudPaths,
  resolveQuotaAdapter,
  saveHudConfig,
  setLanguage,
  SpeedTracker,
  t,
};

export type {
  DeepPartial,
  HostCapabilities,
  HostKind,
  HudCommandContext,
  HudComponent,
  HudConfig,
  HudContextUsage,
  HudExtensionAPI,
  HudExtensionContext,
  HudFooterDataProvider,
  HudModelInfo,
  HudModelRegistry,
  HudPaths,
  HudRenderFrame,
  HudSessionManager,
  HudTheme,
  HudTUI,
  HudUIContext,
  Language,
  LineLayoutType,
  PlacementMode,
  PresetName,
  QuotaStyleMode,
};
