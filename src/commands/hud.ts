import { applyPreset, CONFIG_PRESETS } from '../config/presets.ts';
import type {
  Language,
  LineLayoutType,
  PlacementMode,
  PresetName,
  QuotaStyleMode,
} from '../config/types.ts';
import type { HudSessionAdapter } from '../host/adapter.ts';
import type {
  HudCommandContext,
  HudExtensionAPI,
} from '../host/sdk-types.ts';
import type { HudUIController } from '../host/ui-controller.ts';

export interface ArgumentCompletionItem {
  value: string;
  label: string;
  description?: string;
}

const SUBCOMMAND_COMPLETIONS: readonly ArgumentCompletionItem[] = [
  { value: 'status', label: 'status', description: 'Show HUD status summary' },
  { value: 'minimal', label: 'minimal', description: 'Apply minimal 1-line preset' },
  { value: 'essential', label: 'essential', description: 'Apply essential 2-line preset' },
  { value: 'full', label: 'full', description: 'Apply full observability preset' },
  { value: 'compact', label: 'compact', description: 'Switch to compact single-line layout' },
  { value: 'expanded', label: 'expanded', description: 'Switch to expanded multi-line layout' },
  { value: 'quota active', label: 'quota active', description: 'Focus quota on current active model' },
  { value: 'quota table', label: 'quota table', description: 'Show multi-provider quota table' },
  { value: 'quota all', label: 'quota all', description: 'Alias for quota table (all providers)' },
  { value: 'quota compact', label: 'quota compact', description: 'Show compact quota pills' },
  { value: 'quota minimal', label: 'quota minimal', description: 'Show minimal quota percentages' },
  { value: 'quota refresh', label: 'quota refresh', description: 'Force refresh all provider quotas now' },
  { value: 'placement auto', label: 'placement auto', description: 'Auto placement (footer on pi, widget on omp)' },
  { value: 'placement footer', label: 'placement footer', description: 'Mount HUD in footer (pi)' },
  { value: 'placement widget', label: 'placement widget', description: 'Mount HUD as belowEditor widget (coexist with other footers)' },
  { value: 'lang auto', label: 'lang auto', description: 'Auto-detect language from locale' },
  { value: 'lang zh-Hans', label: 'lang zh-Hans', description: '切换界面语言为简体中文' },
  { value: 'lang zh-Hant', label: 'lang zh-Hant', description: '切換介面語言為繁體中文' },
  { value: 'lang en', label: 'lang en', description: 'Switch interface language to English' },
  { value: 'hide', label: 'hide', description: 'Hide the HUD panel' },
  { value: 'show', label: 'show', description: 'Show the HUD panel' },
  { value: 'toggle', label: 'toggle', description: 'Toggle HUD visibility' },
  { value: 'reload', label: 'reload', description: 'Reload config.json and refresh probes' },
  { value: 'doctor', label: 'doctor', description: 'Run HUD diagnostics & quota check' },
  { value: 'help', label: 'help', description: 'Show /hud command help' },
];

export function getHudArgumentCompletions(prefix: string): ArgumentCompletionItem[] {
  const clean = prefix.trim().toLowerCase();
  if (!clean) {
    return [...SUBCOMMAND_COMPLETIONS];
  }
  return SUBCOMMAND_COMPLETIONS.filter(
    (item) =>
      item.value.toLowerCase().startsWith(clean) ||
      item.label.toLowerCase().includes(clean)
  );
}

function sendFeedback(
  ctx: HudCommandContext,
  message: string,
  level: 'info' | 'warning' | 'error' = 'info'
): void {
  if (typeof ctx.ui?.notify === 'function') {
    ctx.ui.notify(message, level);
    return;
  }
  if (typeof ctx.ui?.setStatus === 'function') {
    const firstLine = message.split('\n')[0] ?? message;
    ctx.ui.setStatus('pi-hub-cmd', firstLine);
  }
}

function formatStatusReport(
  adapter: HudSessionAdapter,
  uiController: HudUIController
): string {
  const snap = adapter.metrics.getSnapshot();
  const placement = uiController.getEffectivePlacement();
  const placementDesc =
    placement === 'widget' ? 'widget (belowEditor)' : 'footer';
  const activeQuota = adapter.quotaEngine.getSnapshot(
    snap.model.provider,
    snap.model.modelId
  );
  const allQuotas = adapter.quotaEngine.getAllConfiguredSnapshots();

  const quotaParts: string[] = [`status=${activeQuota.status}`];
  if (activeQuota.fiveHour) {
    quotaParts.push(`5h=${activeQuota.fiveHour.remainingPercent}%`);
  }
  if (activeQuota.weekly) {
    quotaParts.push(`7d=${activeQuota.weekly.remainingPercent}%`);
  }
  if (activeQuota.balance) {
    quotaParts.push(`bal=${activeQuota.balance.formatted}`);
  }

  const quotaStyle = adapter.config.display?.quotaStyle ?? 'active';

  return [
    `[pi-hub] Host: ${adapter.hostKind} | Mount: ${placementDesc}${adapter.hidden ? ' (hidden)' : ''}`,
    `Layout: preset=${adapter.config.preset} | lineLayout=${adapter.config.lineLayout} | quotaStyle=${quotaStyle} | lang=${adapter.config.language}`,
    `Active Model: ${snap.model.provider}/${snap.model.modelId}${snap.model.thinkingLevel ? ` (${snap.model.thinkingLevel})` : ''}`,
    `Active Quota: ${activeQuota.displayName} [${quotaParts.join(', ')}] | Configured Providers: ${allQuotas.length}`,
  ].join('\n');
}

function formatDoctorReport(
  adapter: HudSessionAdapter,
  uiController: HudUIController
): string {
  const caps = adapter.capabilities;
  const snap = adapter.metrics.getSnapshot();
  const allQuotas = adapter.quotaEngine.getAllConfiguredSnapshots();
  const cacheRateStr =
    snap.activeModelCacheHitRate !== null
      ? `${Math.round(snap.activeModelCacheHitRate)}%`
      : 'n/a';
  const scopeDetails =
    snap.activeModelTokens.turns > 0
      ? `${snap.activeModelInputScope} (model=${snap.model.modelKey}, turns=${snap.activeModelTokens.turns}, cacheHit=${cacheRateStr})`
      : `${snap.activeModelInputScope} (model=${snap.model.modelKey}, no usage turns yet)`;

  const lines: string[] = [
    `[pi-hub doctor]`,
    `1. Host: ${caps.hostKind} (setFooter=${caps.supportsSetFooter}, setHeader=${caps.supportsSetHeader}, ompUsage=${caps.hasNativeUsageReports})`,
    `2. Effective Mount: ${uiController.getEffectivePlacement()} (configured placement=${adapter.config.placement})`,
    `3. Config Path: ${adapter.paths.configFile}`,
    `4. Quota Cache: ${adapter.paths.quotaCacheFile}`,
    `5. Input Scope: ${scopeDetails}`,
  ];

  if (allQuotas.length === 0) {
    lines.push(`6. Quotas: No providers configured yet`);
  } else {
    lines.push(`6. Quotas (${allQuotas.length} providers):`);
    for (const q of allQuotas) {
      const five = q.fiveHour ? `5h=${q.fiveHour.remainingPercent}%` : '';
      const week = q.weekly ? `7d=${q.weekly.remainingPercent}%` : '';
      const bal = q.balance ? `bal=${q.balance.formatted}` : '';
      const err = q.errorReason ? `err="${q.errorReason}"` : '';
      const details = [q.status, q.source, five, week, bal, err]
        .filter(Boolean)
        .join(' | ');
      lines.push(`   - ${q.displayName} (${q.provider} -> ${q.adapterId}): ${details}`);
    }
  }

  if (caps.hostKind === 'pi') {
    lines.push(
      `7. Coexistence Tip: To run alongside @liziy/token-stats or other footer extensions, run "/hud placement widget".`
    );
  }

  return lines.join('\n');
}

function formatHelpReport(): string {
  return [
    `[pi-hub /hud commands]`,
    `  /hud [status]                   Show current host, mount, model & quota status`,
    `  /hud minimal|essential|full     Apply HUD preset and persist to config.json`,
    `  /hud compact|expanded           Switch between single-line and multi-line layout`,
    `  /hud quota active|table|all     Focus on active model or show multi-provider table`,
    `  /hud quota compact|minimal      Switch quota bar style`,
    `  /hud quota refresh              Force refresh all configured provider quotas`,
    `  /hud placement auto|footer|widget  Switch HUD mount placement (hot-swappable)`,
    `  /hud lang auto|zh-Hans|zh-Hant|en  Switch interface language`,
    `  /hud hide|show|toggle           Control HUD visibility`,
    `  /hud reload                     Reload config.json and refresh VCS/Quota probes`,
    `  /hud doctor                     Run diagnostics on host capabilities & quota adapters`,
  ].join('\n');
}

export async function handleHudCommand(
  rawArgs: string,
  ctx: HudCommandContext,
  adapter: HudSessionAdapter,
  uiController: HudUIController
): Promise<void> {
  adapter.syncFromContext(ctx);
  const tokens = rawArgs
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const sub = (tokens[0] ?? 'status').toLowerCase();
  const arg1 = tokens[1] ?? '';

  if (sub === 'status') {
    sendFeedback(ctx, formatStatusReport(adapter, uiController), 'info');
    return;
  }

  if (sub === 'help' || sub === '-h' || sub === '--help') {
    sendFeedback(ctx, formatHelpReport(), 'info');
    return;
  }

  if (sub === 'minimal' || sub === 'essential' || sub === 'full') {
    const presetName = sub as PresetName;
    if (presetName in CONFIG_PRESETS) {
      const next = applyPreset(adapter.config, presetName);
      adapter.updateConfig(next);
      uiController.mount(ctx);
      sendFeedback(ctx, `[pi-hub] Applied preset: ${presetName}`, 'info');
      return;
    }
  }

  if (sub === 'compact' || sub === 'expanded') {
    const lineLayout = sub as LineLayoutType;
    adapter.updateConfig({ lineLayout });
    uiController.mount(ctx);
    sendFeedback(ctx, `[pi-hub] Switched lineLayout to: ${lineLayout}`, 'info');
    return;
  }

  if (sub === 'quota') {
    const mode = arg1.toLowerCase();
    if (mode === 'refresh') {
      sendFeedback(ctx, `[pi-hub] Refreshing provider quotas...`, 'info');
      const refreshed = await adapter.quotaEngine.forceRefresh();
      uiController.requestRender(ctx);
      sendFeedback(
        ctx,
        `[pi-hub] Refreshed ${refreshed.length} provider quota snapshot(s).`,
        'info'
      );
      return;
    }

    if (mode === 'all' || mode === 'table') {
      adapter.updateConfig({
        display: {
          ...adapter.config.display,
          quotaStyle: 'table' as QuotaStyleMode,
        },
      });
      uiController.mount(ctx);
      sendFeedback(
        ctx,
        `[pi-hub] Quota view switched to multi-provider table.`,
        'info'
      );
      return;
    }

    if (mode === 'active') {
      adapter.updateConfig({
        display: {
          ...adapter.config.display,
          quotaStyle: 'active' as QuotaStyleMode,
        },
      });
      uiController.mount(ctx);
      sendFeedback(
        ctx,
        `[pi-hub] Quota view focused on current active model (active).`,
        'info'
      );
      return;
    }

    if (mode === 'compact' || mode === 'minimal') {
      adapter.updateConfig({
        display: {
          ...adapter.config.display,
          quotaStyle: mode as QuotaStyleMode,
        },
      });
      uiController.mount(ctx);
      sendFeedback(ctx, `[pi-hub] Quota style set to: ${mode}`, 'info');
      return;
    }

    sendFeedback(
      ctx,
      `[pi-hub] Usage: /hud quota active|table|all|compact|minimal|refresh`,
      'warning'
    );
    return;
  }

  if (sub === 'placement') {
    const mode = arg1.toLowerCase();
    if (mode === 'auto' || mode === 'footer' || mode === 'widget') {
      adapter.updateConfig({ placement: mode as PlacementMode });
      uiController.mount(ctx);
      sendFeedback(
        ctx,
        `[pi-hub] Placement set to: ${mode} (effective: ${uiController.getEffectivePlacement()})`,
        'info'
      );
      return;
    }
    sendFeedback(
      ctx,
      `[pi-hub] Usage: /hud placement auto|footer|widget`,
      'warning'
    );
    return;
  }

  if (sub === 'lang' || sub === 'language') {
    const rawLang = arg1.trim();
    const validMap: Record<string, Language> = {
      auto: 'auto',
      'zh-hans': 'zh-Hans',
      zh: 'zh-Hans',
      'zh-cn': 'zh-Hans',
      'zh-hant': 'zh-Hant',
      'zh-tw': 'zh-Hant',
      en: 'en',
    };
    const matched = validMap[rawLang.toLowerCase()];
    if (matched) {
      adapter.updateConfig({ language: matched });
      uiController.mount(ctx);
      sendFeedback(ctx, `[pi-hub] Language set to: ${matched}`, 'info');
      return;
    }
    sendFeedback(
      ctx,
      `[pi-hub] Usage: /hud lang auto|zh-Hans|zh-Hant|en`,
      'warning'
    );
    return;
  }

  if (sub === 'hide') {
    adapter.hidden = true;
    uiController.unmountUI(ctx);
    sendFeedback(ctx, `[pi-hub] HUD hidden. Run "/hud show" to restore.`, 'info');
    return;
  }

  if (sub === 'show') {
    adapter.hidden = false;
    uiController.mount(ctx);
    sendFeedback(ctx, `[pi-hub] HUD shown.`, 'info');
    return;
  }

  if (sub === 'toggle') {
    adapter.hidden = !adapter.hidden;
    if (adapter.hidden) {
      uiController.unmountUI(ctx);
      sendFeedback(ctx, `[pi-hub] HUD hidden.`, 'info');
    } else {
      uiController.mount(ctx);
      sendFeedback(ctx, `[pi-hub] HUD shown.`, 'info');
    }
    return;
  }

  if (sub === 'reload') {
    adapter.reloadConfig();
    await Promise.all([
      adapter.gitProbe.refresh(),
      adapter.jjProbe.refresh(),
      adapter.quotaEngine.forceRefresh(),
    ]);
    uiController.mount(ctx);
    sendFeedback(ctx, `[pi-hub] Configuration and probes reloaded.`, 'info');
    return;
  }

  if (sub === 'doctor') {
    await adapter.quotaEngine.forceRefresh();
    uiController.requestRender(ctx);
    sendFeedback(ctx, formatDoctorReport(adapter, uiController), 'info');
    return;
  }

  sendFeedback(
    ctx,
    `[pi-hub] Unknown subcommand "${sub}". Run "/hud help" for available commands.`,
    'warning'
  );
}

export function registerHudCommand(
  api: HudExtensionAPI,
  adapter: HudSessionAdapter,
  uiController: HudUIController
): void {
  try {
    api.registerCommand?.('hud', {
      description:
        'Configure and inspect pi-hub HUD (presets, multi-provider quotas, placement, language, diagnostics)',
      getArgumentCompletions: (prefix: string) => getHudArgumentCompletions(prefix),
      handler: async (args: string, ctx: HudCommandContext) => {
        await handleHudCommand(args, ctx, adapter, uiController);
      },
    });
  } catch {
    // 防止在不支持 registerCommand 的极简宿主下报错
  }
}
