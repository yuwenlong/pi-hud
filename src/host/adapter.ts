import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  loadHudConfig,
  resolveHudPaths,
  saveHudConfig,
  type HudPaths,
} from '../config/reader.ts';
import type { DeepPartial, HudConfig } from '../config/types.ts';
import { setLanguage } from '../i18n/index.ts';
import { MetricsCollector } from '../metrics/collector.ts';
import { QuotaEngine } from '../quota/engine.ts';
import { createRenderFrame, type HudRenderFrame } from '../render/frame.ts';
import { GitProbe } from '../vcs/git.ts';
import { JjProbe } from '../vcs/jj.ts';
import { detectCapabilities, detectHostKind } from './detect.ts';
import type {
  HostCapabilities,
  HostKind,
  HudExtensionAPI,
  HudExtensionContext,
  HudFooterDataProvider,
} from './sdk-types.ts';

export interface HudSessionAdapterOptions {
  api?: HudExtensionAPI;
  ctx?: HudExtensionContext;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onAsyncUpdate?: () => void;
}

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

export class HudSessionAdapter {
  public config: HudConfig;
  public paths: HudPaths;
  public hostKind: HostKind;
  public capabilities: HostCapabilities;
  public readonly metrics: MetricsCollector;
  public readonly quotaEngine: QuotaEngine;
  public readonly gitProbe: GitProbe;
  public readonly jjProbe: JjProbe;
  public hidden = false;

  private cwd: string;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private sessionName: string | null = null;
  private rulesLabel: string | undefined = undefined;
  private lastEnvScanAtMs = 0;
  private turnSeq = 0;
  private anonSeq = 0;
  private readonly processedMessageIds = new Set<string>();
  private readonly activeToolCallIds = new Set<string>();
  private readonly eventUnsubscribers: Array<() => void> = [];
  private lastStreamRenderAtMs = 0;
  private onAsyncUpdate: (() => void) | undefined;
  private disposed = false;

  constructor(options: HudSessionAdapterOptions = {}) {
    this.env = options.env;
    this.hostKind = detectHostKind(options.api, options.ctx, options.env);
    this.capabilities = detectCapabilities(options.api, options.ctx, options.env);
    this.cwd =
      options.cwd ??
      options.ctx?.sessionManager?.getCwd?.() ??
      options.ctx?.cwd ??
      process.cwd();
    this.paths = resolveHudPaths(this.hostKind, options.env, this.cwd);
    this.config = loadHudConfig(this.paths);
    this.onAsyncUpdate = options.onAsyncUpdate;

    setLanguage(this.config.language, options.env);

    this.metrics = new MetricsCollector();
    this.metrics.setCwd(this.cwd);

    const rawConfigRec = asRecord(this.config);
    const providerOverrides =
      (asRecord(
        rawConfigRec?.quotaProviderOverrides ?? rawConfigRec?.providerOverrides
      ) as Record<string, string> | null) ?? undefined;
    const ttlMs =
      toNumber(rawConfigRec?.quotaRefreshIntervalMs) ?? 30_000;
    const agentDir =
      (this.paths as { agentDir?: string }).agentDir ||
      path.dirname(this.paths.dataDir);

    this.quotaEngine = new QuotaEngine({
      cacheFilePath: this.paths.quotaCacheFile,
      agentDir,
      ttlMs,
      ...(providerOverrides ? { providerOverrides } : {}),
      ...(Array.isArray(this.config.disabledQuotaProviders)
        ? { disabledProviders: this.config.disabledQuotaProviders }
        : {}),
      onUpdate: () => {
        if (!this.disposed) {
          this.onAsyncUpdate?.();
        }
      },
      ...(options.env ? { env: options.env } : {}),
    });

    this.gitProbe = new GitProbe({
      cwd: this.cwd,
      onUpdate: () => {
        if (!this.disposed) {
          this.onAsyncUpdate?.();
        }
      },
    });

    this.jjProbe = new JjProbe({
      cwd: this.cwd,
      onUpdate: () => {
        if (!this.disposed) {
          this.onAsyncUpdate?.();
        }
      },
    });

    this.scanEnvironmentIfNeeded(true);
  }

  public setOnAsyncUpdate(cb: (() => void) | undefined): void {
    this.onAsyncUpdate = this.disposed ? undefined : cb;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onAsyncUpdate = undefined;
    this.quotaEngine.setOnUpdate(undefined);

    for (const unsub of this.eventUnsubscribers) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe error
      }
    }
    this.eventUnsubscribers.length = 0;

    (this.gitProbe as { setOnUpdate?: (cb: undefined) => void }).setOnUpdate?.(undefined);
    (this.jjProbe as { setOnUpdate?: (cb: undefined) => void }).setOnUpdate?.(undefined);
    (this.gitProbe as { dispose?: () => void }).dispose?.();
    (this.jjProbe as { dispose?: () => void }).dispose?.();
  }

  public updateConfig(partialOrFull: DeepPartial<HudConfig> | HudConfig): HudConfig {
    saveHudConfig(this.paths, partialOrFull);
    this.config = loadHudConfig(this.paths);
    setLanguage(this.config.language, this.env);
    this.applyConfigToEngines();
    return this.config;
  }

  public reloadConfig(): HudConfig {
    this.config = loadHudConfig(this.paths);
    setLanguage(this.config.language, this.env);
    this.applyConfigToEngines();
    this.scanEnvironmentIfNeeded(true);
    return this.config;
  }

  private applyConfigToEngines(): void {
    const rawConfigRec = asRecord(this.config);
    const ttlMs = toNumber(rawConfigRec?.quotaRefreshIntervalMs);
    if (ttlMs !== null && ttlMs >= 5_000) {
      this.quotaEngine.setTtlMs(ttlMs);
    }
    const overrides = asRecord(
      rawConfigRec?.quotaProviderOverrides ?? rawConfigRec?.providerOverrides
    ) as Record<string, string> | null;
    if (overrides) {
      this.quotaEngine.setProviderOverrides(overrides);
    }
    if (Array.isArray(this.config.disabledQuotaProviders)) {
      this.quotaEngine.setDisabledProviders(this.config.disabledQuotaProviders);
    }
  }

  /**
   * 仅同步纯内存中的轻量上下文状态（活跃模型、Thinking 级别、Context 占用、会话名），
   * 供 TUI 重绘 render(width) 热路径调用，绝不触发磁盘读写、环境扫描或全量配额刷新。
   */
  public syncLightweightFromContext(ctx?: HudExtensionContext): boolean {
    if (this.disposed || !ctx) return false;
    if (ctx.agent?.kind === 'sub') return false;

    let changed = false;
    const currentSnap = this.metrics.getSnapshot();
    const rawModel = ctx.model;
    const rawThinking =
      typeof ctx.getThinkingLevel === 'function' ? ctx.getThinkingLevel() : undefined;

    if (rawModel || rawThinking !== undefined) {
      const nextProvider =
        typeof rawModel?.provider === 'string' && rawModel.provider.trim()
          ? rawModel.provider.trim()
          : currentSnap.model.provider;
      const nextModelId =
        typeof rawModel?.id === 'string' && rawModel.id.trim()
          ? rawModel.id.trim()
          : currentSnap.model.modelId;
      const nextDisplayName =
        typeof rawModel?.name === 'string' && rawModel.name.trim()
          ? rawModel.name.trim()
          : nextModelId !== 'unknown'
            ? nextModelId
            : currentSnap.model.displayName;
      const nextReasoning =
        rawModel?.reasoning !== undefined
          ? Boolean(rawModel.reasoning)
          : currentSnap.model.reasoning;

      const modelChanged =
        nextProvider !== currentSnap.model.provider ||
        nextModelId !== currentSnap.model.modelId ||
        nextDisplayName !== currentSnap.model.displayName ||
        nextReasoning !== currentSnap.model.reasoning;

      const thinkingChanged =
        rawThinking !== undefined &&
        (rawThinking ?? null) !== currentSnap.model.thinkingLevel;

      if (modelChanged || thinkingChanged) {
        this.metrics.setModel({
          provider: nextProvider,
          modelId: nextModelId,
          displayName: nextDisplayName,
          reasoning: nextReasoning,
          ...(rawThinking !== undefined ? { thinkingLevel: rawThinking } : {}),
        });
        changed = true;
      }
    }

    const rawCtxUsage =
      typeof ctx.getContextUsage === 'function' ? ctx.getContextUsage() : undefined;
    const fallbackWindow =
      typeof rawModel?.contextWindow === 'number' && rawModel.contextWindow > 0
        ? rawModel.contextWindow
        : null;

    if (rawCtxUsage !== undefined || fallbackWindow !== null) {
      const nextTokens = rawCtxUsage?.tokens ?? currentSnap.context.tokens;
      const nextWindow =
        rawCtxUsage?.contextWindow ??
        fallbackWindow ??
        currentSnap.context.contextWindow;
      const nextPercent = rawCtxUsage?.percent ?? currentSnap.context.percent;
      if (
        nextTokens !== currentSnap.context.tokens ||
        nextWindow !== currentSnap.context.contextWindow ||
        nextPercent !== currentSnap.context.percent
      ) {
        this.metrics.setContextUsage({
          tokens: nextTokens,
          contextWindow: nextWindow,
          percent: nextPercent,
        });
        changed = true;
      }
    }

    if (typeof ctx.sessionManager?.getSessionName === 'function') {
      const nextName = ctx.sessionManager.getSessionName() ?? null;
      if (nextName !== this.sessionName) {
        this.sessionName = nextName;
        changed = true;
      }
    }

    return changed;
  }

  /**
   * 主动从宿主上下文同步当前模型、Thinking 级别、上下文占用、工作目录与环境计数。
   * 仅由事件回调或命令执行时调用。
   */
  public syncFromContext(ctx?: HudExtensionContext): void {
    if (this.disposed || !ctx) return;
    if (ctx.agent?.kind === 'sub') return;

    if (ctx.ui || ctx.agent) {
      const detected = detectCapabilities(undefined, ctx, this.env);
      if (detected.hostKind !== 'unknown') {
        const prevHostKind = this.hostKind;
        this.hostKind = detected.hostKind;
        this.capabilities = detected;
        if (prevHostKind !== this.hostKind) {
          this.paths = resolveHudPaths(this.hostKind, this.env, this.cwd);
          this.config = loadHudConfig(this.paths);
          setLanguage(this.config.language, this.env);
          const nextAgentDir =
            (this.paths as { agentDir?: string }).agentDir ||
            path.dirname(this.paths.dataDir);
          this.quotaEngine.setPaths({
            agentDir: nextAgentDir,
            cacheFilePath: this.paths.quotaCacheFile,
          });
          this.applyConfigToEngines();
          this.scanEnvironmentIfNeeded(true);
        }
      }
    }

    if (ctx.modelRegistry) {
      this.quotaEngine.setModelRegistry(ctx.modelRegistry as never);
    }

    this.syncLightweightFromContext(ctx);
    const snap = this.metrics.getSnapshot();
    if (snap.model.provider && snap.model.provider !== 'unknown') {
      this.quotaEngine.getSnapshot(snap.model.provider, snap.model.modelId);
    }

    const nextCwd =
      ctx.sessionManager?.getCwd?.() || ctx.cwd || this.cwd;
    if (nextCwd && nextCwd !== this.cwd) {
      this.cwd = nextCwd;
      this.metrics.setCwd(nextCwd);
      this.paths = resolveHudPaths(this.hostKind, this.env, nextCwd);
      this.config = loadHudConfig(this.paths);
      setLanguage(this.config.language, this.env);
      this.applyConfigToEngines();
      this.gitProbe.setCwd(nextCwd);
      this.jjProbe.setCwd(nextCwd);
      this.scanEnvironmentIfNeeded(true);
    } else {
      this.scanEnvironmentIfNeeded(false);
    }
  }

  /**
   * 立即触发当前可见提供商的配额刷新（供窗口到期边界即时刷新调用）
   */
  public refreshQuotaNow(nowMs = Date.now()): void {
    if (this.disposed) return;
    const snap = this.metrics.getSnapshot(nowMs);
    if (snap.model.provider && snap.model.provider !== 'unknown') {
      this.quotaEngine.getSnapshot(
        snap.model.provider,
        snap.model.modelId,
        nowMs
      );
    }
    const quotaStyle = this.config.display?.quotaStyle;
    if (quotaStyle === 'table' || quotaStyle === 'compact') {
      this.quotaEngine.getAllConfiguredSnapshots();
    }
  }

  /**
   * 组装完整的 HudRenderFrame 供渲染器消费
   */
  public buildRenderFrame(
    width: number | null,
    footerData?: HudFooterDataProvider,
    nowMs = Date.now()
  ): HudRenderFrame {
    this.scanEnvironmentIfNeeded(false, nowMs);

    const snap = this.metrics.getSnapshot(nowMs);
    const fallbackBranch = footerData?.getGitBranch?.() ?? null;
    const git = this.gitProbe.getSnapshot(fallbackBranch);
    const jj = this.jjProbe.getSnapshot();

    const activeProvider = snap.model.provider;
    const activeModelId = snap.model.modelId;
    const activeQuota =
      activeProvider && activeProvider !== 'unknown'
        ? this.quotaEngine.getSnapshot(activeProvider, activeModelId)
        : null;
    const allQuotas = this.quotaEngine.getAllConfiguredSnapshots();

    const tools = [...snap.activeTools, ...snap.recentTools].map((item) => ({
      id: item.id,
      name: item.name,
      ...(item.targetSummary ? { target: item.targetSummary } : {}),
      status: item.status,
      count: item.count,
      ...(item.elapsedMs !== undefined ? { elapsedMs: item.elapsedMs } : {}),
    }));

    const agents = [...snap.activeAgents, ...snap.recentAgents].map((item) => ({
      id: item.id,
      name: item.role || item.name,
      ...(item.model ? { model: item.model } : {}),
      ...(item.thinkingLevel ? { effort: item.thinkingLevel } : {}),
      ...(item.taskSummary ? { description: item.taskSummary } : {}),
      status: item.status,
      elapsedMs: item.elapsedMs,
    }));

    const extStatusList: Array<{ key: string; text: string }> = [];
    const rawExtStatuses = footerData?.getExtensionStatuses?.();
    if (rawExtStatuses instanceof Map) {
      for (const [k, v] of rawExtStatuses.entries()) {
        if (k !== 'pi-hud' && k !== 'pi-hud-hud' && typeof v === 'string' && v.trim()) {
          extStatusList.push({ key: k, text: v.trim() });
        }
      }
    } else if (rawExtStatuses && typeof rawExtStatuses === 'object') {
      for (const [k, v] of Object.entries(rawExtStatuses as unknown as Record<string, unknown>)) {
        if (k !== 'pi-hud' && k !== 'pi-hud-hud' && typeof v === 'string' && v.trim()) {
          extStatusList.push({ key: k, text: v.trim() });
        }
      }
    }

    const promptCache =
      snap.cacheWarmth.lastCacheReplyAtMs !== null
        ? {
            warm: snap.cacheWarmth.isWarm,
            ...(snap.cacheWarmth.expiresAtMs !== null
              ? { expiresAtMs: snap.cacheWarmth.expiresAtMs }
              : {}),
          }
        : null;

    return createRenderFrame({
      now: nowMs,
      width,
      hostKind: this.hostKind,
      config: this.config,
      model: {
        id: snap.model.modelId,
        displayName: snap.model.displayName,
        provider: snap.model.provider,
        effortLevel: snap.model.thinkingLevel,
      },
      project: {
        cwd: this.cwd,
        sessionName: this.sessionName,
        durationMs: Math.max(0, nowMs - snap.sessionStartedAtMs),
      },
      git,
      jj,
      context: {
        tokens: snap.context.tokens,
        contextWindow: snap.context.contextWindow ?? 200_000,
        percent: snap.context.percent,
      },
      quota: {
        active: activeQuota,
        all: allQuotas,
      },
      metrics: {
        totalCostUsd: snap.sessionTokens.costUsd,
        speedTokPerSec:
          snap.speed.currentTokPerSec ?? snap.speed.lastTurnTokPerSec,
        cacheHitRate: snap.activeModelCacheHitRate,
        promptCache,
        sessionTokens: {
          input: snap.sessionTokens.input,
          output: snap.sessionTokens.output,
          cacheRead: snap.sessionTokens.cacheRead,
          cacheWrite: snap.sessionTokens.cacheWrite,
          total: snap.sessionTokens.total,
          turns: snap.sessionTokens.turns,
        },
        compactions: snap.compactions,
        ram: {
          usedBytes: snap.memory.usedBytes,
          totalBytes: snap.memory.totalBytes,
          percent: snap.memory.usedPercent,
        },
        envCounts: {
          rules: snap.environment.rulesCount,
          ...(this.rulesLabel ? { rulesLabel: this.rulesLabel } : {}),
          mcp: snap.environment.mcpServersCount,
          mcpErrors: [],
          extensions: snap.environment.extensionsCount,
          skills: snap.skills.length,
        },
        tools,
        agents,
        todos:
          snap.todos.total > 0
            ? {
                completed: snap.todos.completed,
                total: snap.todos.total,
                ...(snap.todos.currentTask
                  ? { currentTask: snap.todos.currentTask }
                  : {}),
              }
            : null,
        activeSkills: snap.skills,
        extensionStatuses: extStatusList,
      },
    });
  }

  /**
   * 绑定双端宿主生命周期事件
   */
  public registerEvents(
    api: HudExtensionAPI,
    onStateChange: (ctx?: HudExtensionContext) => void
  ): void {
    if (this.disposed) return;

    const safeOn = (
      eventName: string,
      handler: (event: Record<string, unknown>, ctx?: HudExtensionContext) => void
    ): void => {
      try {
        const maybeUnsub = api.on(
          eventName,
          (rawEvent: unknown, rawCtx?: HudExtensionContext) => {
            if (this.disposed) return;
            try {
              const ev = asRecord(rawEvent) ?? {};
              handler(ev, rawCtx);
            } catch {
              // 防止异常冒泡破坏宿主主事件循环
            }
          }
        ) as unknown;
        if (typeof maybeUnsub === 'function') {
          this.eventUnsubscribers.push(maybeUnsub as () => void);
        }
      } catch {
        // 忽略某端不支持的事件名称
      }
    };

    const handleSessionInit = (
      _ev: Record<string, unknown>,
      ctx?: HudExtensionContext
    ): void => {
      // 关键防护：若为 omp 子代理重绑定，直接忽略，绝不覆盖主会话状态或重置指标
      if (ctx?.agent?.kind === 'sub') return;

      this.turnSeq = 0;
      this.processedMessageIds.clear();
      this.activeToolCallIds.clear();

      const entries =
        ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.();
      if (Array.isArray(entries)) {
        this.metrics.reconstructFromSessionEntries(entries);
      } else {
        this.metrics.reset();
      }

      this.syncFromContext(ctx);
      void this.gitProbe.refresh();
      void this.jjProbe.refresh();
      onStateChange(ctx);
    };

    safeOn('session_start', handleSessionInit);
    safeOn('session_switch', handleSessionInit);
    safeOn('session_tree', handleSessionInit);

    safeOn('model_select', (ev, ctx) => {
      if (ctx?.agent?.kind === 'sub') return;
      const modelNode = asRecord(ev.model) ?? ev;
      const provider =
        typeof modelNode.provider === 'string' ? modelNode.provider : undefined;
      const modelId =
        typeof modelNode.id === 'string'
          ? modelNode.id
          : typeof modelNode.modelId === 'string'
            ? modelNode.modelId
            : undefined;
      const displayName =
        typeof modelNode.name === 'string' ? modelNode.name : undefined;
      const reasoning =
        modelNode.reasoning !== undefined ? Boolean(modelNode.reasoning) : undefined;

      this.metrics.setModel({
        ...(provider ? { provider } : {}),
        ...(modelId ? { modelId } : {}),
        ...(displayName ? { displayName } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
      });
      this.syncFromContext(ctx);
      onStateChange(ctx);
    });

    safeOn('thinking_level_select', (ev, ctx) => {
      if (ctx?.agent?.kind === 'sub') return;
      const level =
        typeof ev.level === 'string'
          ? ev.level
          : typeof ev.thinkingLevel === 'string'
            ? ev.thinkingLevel
            : null;
      this.metrics.setThinkingLevel(level);
      this.syncFromContext(ctx);
      onStateChange(ctx);
    });

    const handleTurnStart = (_ev: Record<string, unknown>, ctx?: HudExtensionContext): void => {
      if (ctx?.agent?.kind === 'sub') return;
      this.turnSeq += 1;
      this.metrics.onStreamStart();
      this.syncFromContext(ctx);
      onStateChange(ctx);
    };

    safeOn('turn_start', handleTurnStart);
    safeOn('agent_start', handleTurnStart);
    safeOn('before_agent_start', handleTurnStart);

    const handleStreamUpdate = (
      ev: Record<string, unknown>,
      ctx?: HudExtensionContext
    ): void => {
      if (ctx?.agent?.kind === 'sub') return;
      const msg = asRecord(ev.message) ?? ev;
      const usage = asRecord(msg.usage ?? ev.usage);
      const outputTokens = toNumber(
        usage?.output ?? usage?.outputTokens ?? usage?.completion_tokens
      );

      const assistantEvent = asRecord(ev.assistantMessageEvent);
      const deltaText =
        typeof ev.delta === 'string'
          ? ev.delta
          : typeof assistantEvent?.delta === 'string'
            ? assistantEvent.delta
            : undefined;

      let totalTextLength: number | undefined;
      if (Array.isArray(msg.content)) {
        let len = 0;
        for (const block of msg.content) {
          const b = asRecord(block);
          if (b && typeof b.text === 'string') {
            len += b.text.length;
          } else if (b && typeof b.thinking === 'string') {
            len += b.thinking.length;
          }
        }
        if (len > 0) totalTextLength = len;
      }

      this.metrics.onStreamUpdate({
        ...(outputTokens !== null ? { outputTokens } : {}),
        ...(deltaText !== undefined ? { deltaText } : {}),
        ...(totalTextLength !== undefined ? { totalTextLength } : {}),
      });

      const nowMs = Date.now();
      if (nowMs - this.lastStreamRenderAtMs >= 200) {
        this.lastStreamRenderAtMs = nowMs;
        this.syncLightweightFromContext(ctx);
        onStateChange(ctx);
      }
    };

    safeOn('message_update', handleStreamUpdate);
    safeOn('assistant_message', handleStreamUpdate);

    const handleMessageOrTurnEnd = (
      ev: Record<string, unknown>,
      ctx?: HudExtensionContext
    ): void => {
      if (ctx?.agent?.kind === 'sub') return;

      const candidateMsg = asRecord(ev.message) ?? ev;
      const role = typeof candidateMsg.role === 'string' ? candidateMsg.role : '';
      const usage = asRecord(candidateMsg.usage ?? ev.usage);

      let recordedOutputTokens: number | undefined;

      if ((role === 'assistant' || usage) && usage) {
        const input =
          toNumber(usage.input ?? usage.inputTokens ?? usage.prompt_tokens) ?? 0;
        const output =
          toNumber(usage.output ?? usage.outputTokens ?? usage.completion_tokens) ?? 0;
        const cacheRead =
          toNumber(
            usage.cacheRead ??
              usage.cache_read_input_tokens ??
              usage.cacheReadInputTokens
          ) ?? 0;
        const cacheWrite =
          toNumber(
            usage.cacheWrite ??
              usage.cache_creation_input_tokens ??
              usage.cacheCreationInputTokens
          ) ?? 0;
        const total = toNumber(
          usage.totalTokens ?? usage.total ?? usage.total_tokens
        );
        const costNode = asRecord(usage.cost);
        const costUsd =
          toNumber(costNode?.total ?? usage.costUsd ?? usage.cost) ?? 0;

        recordedOutputTokens = output;

        // 按 message.id / responseId / timestamp+usage 去重，防止 message_end 与 turn_end 双重记账
        const rawMsgId =
          candidateMsg.id ??
          candidateMsg.responseId ??
          candidateMsg.timestamp ??
          ev.turnIndex;
        const dedupeKey =
          rawMsgId !== undefined && rawMsgId !== null
            ? `${String(rawMsgId)}:${input}:${output}:${cacheRead}:${cacheWrite}`
            : `anon:${this.turnSeq}:${input}:${output}:${cacheRead}:${cacheWrite}`;

        if (!this.processedMessageIds.has(dedupeKey) && (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0)) {
          this.processedMessageIds.add(dedupeKey);
          while (this.processedMessageIds.size > 2_000) {
            const oldest = this.processedMessageIds.values().next();
            if (oldest.done) break;
            this.processedMessageIds.delete(oldest.value);
          }

          const provider =
            typeof candidateMsg.provider === 'string'
              ? candidateMsg.provider
              : undefined;
          const modelId =
            typeof candidateMsg.model === 'string'
              ? candidateMsg.model
              : typeof candidateMsg.modelId === 'string'
                ? candidateMsg.modelId
                : undefined;

          this.metrics.recordUsage({
            ...(provider ? { provider } : {}),
            ...(modelId ? { modelId } : {}),
            input,
            output,
            cacheRead,
            cacheWrite,
            ...(total !== null ? { total } : {}),
            costUsd,
          });
        }
      }

      this.metrics.onStreamEnd(
        recordedOutputTokens !== undefined ? { outputTokens: recordedOutputTokens } : {}
      );
      this.syncFromContext(ctx);

      const snap = this.metrics.getSnapshot();
      if (snap.model.provider && snap.model.provider !== 'unknown') {
        this.quotaEngine.getSnapshot(snap.model.provider, snap.model.modelId);
      }

      onStateChange(ctx);
    };

    safeOn('message_end', handleMessageOrTurnEnd);
    safeOn('turn_end', handleMessageOrTurnEnd);
    safeOn('agent_end', handleMessageOrTurnEnd);

    const handleToolStart = (
      ev: Record<string, unknown>,
      ctx?: HudExtensionContext,
      isPreInterceptCall = false
    ): void => {
      if (ctx?.agent?.kind === 'sub') return;
      const toolCallId =
        typeof ev.toolCallId === 'string' && ev.toolCallId.trim()
          ? ev.toolCallId.trim()
          : typeof ev.id === 'string' && ev.id.trim()
            ? ev.id.trim()
            : `tool-anon-${++this.anonSeq}`;
      const toolName =
        typeof ev.toolName === 'string'
          ? ev.toolName
          : typeof ev.name === 'string'
            ? ev.name
            : 'tool';
      const args = ev.args ?? ev.input ?? ev.arguments;
      const parentToolCallId =
        typeof ev.parentToolCallId === 'string' ? ev.parentToolCallId : undefined;

      if (this.activeToolCallIds.has(toolCallId)) {
        // 若 tool_call 后 tool_execution_start 传入了改写后的 input，允许刷新该 toolCallId 的活跃工具入参
        if (args !== undefined) {
          this.metrics.onToolStart({
            toolCallId,
            toolName,
            args,
            deferTodoUntilEnd: isPreInterceptCall,
            ...(parentToolCallId ? { parentToolCallId } : {}),
          });
          onStateChange(ctx);
        }
        return;
      }

      this.activeToolCallIds.add(toolCallId);
      while (this.activeToolCallIds.size > 2_000) {
        const oldest = this.activeToolCallIds.values().next();
        if (oldest.done) break;
        this.activeToolCallIds.delete(oldest.value);
      }

      this.metrics.onToolStart({
        toolCallId,
        toolName,
        args,
        deferTodoUntilEnd: isPreInterceptCall,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      });
      this.syncFromContext(ctx);
      onStateChange(ctx);
    };

    safeOn('tool_execution_start', (ev, ctx) => handleToolStart(ev, ctx, false));
    safeOn('tool_call', (ev, ctx) => handleToolStart(ev, ctx, true));

    const handleToolEnd = (
      ev: Record<string, unknown>,
      ctx?: HudExtensionContext
    ): void => {
      if (ctx?.agent?.kind === 'sub') return;
      const toolCallId =
        typeof ev.toolCallId === 'string' && ev.toolCallId.trim()
          ? ev.toolCallId.trim()
          : typeof ev.id === 'string' && ev.id.trim()
            ? ev.id.trim()
            : '';
      if (toolCallId) {
        this.activeToolCallIds.delete(toolCallId);
      }
      const toolName =
        typeof ev.toolName === 'string'
          ? ev.toolName
          : typeof ev.name === 'string'
            ? ev.name
            : undefined;
      const isError = Boolean(ev.isError ?? ev.error);
      const args = ev.args ?? ev.input ?? ev.arguments;
      const resultRec = asRecord(ev.result);
      const details =
        ev.details ?? resultRec?.details ?? ev.data ?? resultRec?.data;
      const result = ev.result ?? ev.output ?? ev.content;

      this.metrics.onToolEnd({
        toolCallId,
        ...(toolName ? { toolName } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(result !== undefined ? { result } : {}),
        ...(details !== undefined ? { details } : {}),
        cwd: this.cwd,
        isError,
      });

      const lowerTool = toolName?.toLowerCase() ?? '';
      if (
        lowerTool &&
        (lowerTool.includes('write') ||
          lowerTool.includes('edit') ||
          lowerTool.includes('replace') ||
          lowerTool === 'ast_edit' ||
          lowerTool.includes('bash') ||
          lowerTool.includes('command'))
      ) {
        void this.gitProbe.refresh();
        void this.jjProbe.refresh();
      }

      this.syncFromContext(ctx);
      onStateChange(ctx);
    };

    safeOn('tool_execution_end', handleToolEnd);
    safeOn('tool_result', handleToolEnd);

    safeOn('before_subagent_spawn', (ev, ctx) => {
      if (ctx?.agent?.kind === 'sub') return;
      const explicitId =
        typeof ev.id === 'string' && ev.id.trim()
          ? ev.id.trim()
          : typeof ev.toolCallId === 'string' && ev.toolCallId.trim()
            ? ev.toolCallId.trim()
            : '';
      const role =
        typeof ev.role === 'string'
          ? ev.role
          : typeof ev.agent === 'string'
            ? ev.agent
            : undefined;
      const name = typeof ev.name === 'string' ? ev.name : role ?? 'subagent';
      const model = typeof ev.model === 'string' ? ev.model : undefined;
      const thinkingLevel =
        typeof ev.thinkingLevel === 'string'
          ? ev.thinkingLevel
          : typeof ev.effort === 'string'
            ? ev.effort
            : undefined;
      const taskSummary =
        typeof ev.task === 'string'
          ? ev.task
          : typeof ev.prompt === 'string'
            ? ev.prompt
            : typeof ev.description === 'string'
              ? ev.description
              : undefined;

      const id = explicitId || `subagent-anon-${++this.anonSeq}`;

      this.metrics.onSubagentStart({
        id,
        pendingBind: !explicitId,
        name,
        ...(role ? { role } : {}),
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(taskSummary ? { taskSummary } : {}),
        args: asRecord(ev.args),
      });
      onStateChange(ctx);
    });

    const handleSubagentEnd = (
      ev: Record<string, unknown>,
      ctx?: HudExtensionContext
    ): void => {
      if (ctx?.agent?.kind === 'sub') return;
      const id =
        typeof ev.id === 'string' && ev.id.trim()
          ? ev.id.trim()
          : typeof ev.toolCallId === 'string' && ev.toolCallId.trim()
            ? ev.toolCallId.trim()
            : '';
      if (id) {
        this.activeToolCallIds.delete(id);
      }
      const role =
        typeof ev.role === 'string'
          ? ev.role
          : typeof ev.agent === 'string'
            ? ev.agent
            : undefined;
      const name = typeof ev.name === 'string' ? ev.name : role;
      const isError = Boolean(ev.isError ?? ev.error ?? ev.failed);
      this.metrics.onSubagentEnd({
        id,
        ...(name ? { name } : {}),
        ...(role ? { role } : {}),
        status: isError ? 'error' : 'completed',
      });
      onStateChange(ctx);
    };

    safeOn('subagent_end', handleSubagentEnd);
    safeOn('after_subagent_spawn', handleSubagentEnd);

    const handleCompaction = (
      _ev: Record<string, unknown>,
      ctx?: HudExtensionContext
    ): void => {
      if (ctx?.agent?.kind === 'sub') return;
      this.metrics.onCompaction();
      this.syncFromContext(ctx);
      onStateChange(ctx);
    };

    safeOn('session_compact', handleCompaction);
    safeOn('auto_compaction_end', handleCompaction);
  }

  private scanEnvironmentIfNeeded(force: boolean, nowMs = Date.now()): void {
    if (!force && nowMs - this.lastEnvScanAtMs < 10_000) {
      return;
    }
    this.lastEnvScanAtMs = nowMs;

    try {
      const agentDir =
        (this.paths as { agentDir?: string }).agentDir ||
        path.dirname(this.paths.dataDir);
      const ruleFileNames = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
      const candidateDirs = new Set<string>([
        this.cwd,
        agentDir,
      ]);

      let rulesCount = 0;
      const foundRuleNames = new Set<string>();
      for (const dir of candidateDirs) {
        for (const ruleName of ruleFileNames) {
          try {
            if (fs.existsSync(path.join(dir, ruleName))) {
              rulesCount += 1;
              foundRuleNames.add(ruleName);
            }
          } catch {
            // ignore
          }
        }
      }
      if (foundRuleNames.size === 1) {
        this.rulesLabel = Array.from(foundRuleNames)[0];
      } else if (foundRuleNames.size > 1) {
        this.rulesLabel = foundRuleNames.has('AGENTS.md')
          ? 'AGENTS.md'
          : Array.from(foundRuleNames)[0];
      } else {
        this.rulesLabel = undefined;
      }

      // 按优先级从低到高扫描 MCP，支持按 server name 去重及项目级禁用覆盖
      const activeMcpNames = new Set<string>();
      const mcpCandidates = [
        path.join(agentDir, 'mcp.json'),
        path.join(this.cwd, 'mcp.json'),
        path.join(this.cwd, '.mcp.json'),
      ];
      for (const mcpPath of mcpCandidates) {
        try {
          if (fs.existsSync(mcpPath)) {
            const raw = fs.readFileSync(mcpPath, 'utf8');
            const parsed = asRecord(JSON.parse(raw));
            const servers = asRecord(parsed?.mcpServers ?? parsed?.servers);
            if (servers) {
              for (const [serverName, serverCfg] of Object.entries(servers)) {
                const cleanName = serverName.trim();
                if (!cleanName) continue;
                const cfgRec = asRecord(serverCfg);
                if (cfgRec && (cfgRec.disabled === true || cfgRec.enabled === false)) {
                  activeMcpNames.delete(cleanName);
                } else {
                  activeMcpNames.add(cleanName);
                }
              }
            }
          }
        } catch {
          // ignore
        }
      }
      const mcpServersCount = activeMcpNames.size;

      let extensionsCount = 0;
      const seenRealPaths = new Set<string>();
      const seenExtNames = new Set<string>();
      const extDir = path.join(agentDir, 'extensions');
      try {
        if (fs.existsSync(extDir)) {
          const entries = fs.readdirSync(extDir, { withFileTypes: true });
          for (const entry of entries) {
            const fullPath = path.join(extDir, entry.name);
            let isFile = false;
            let isDir = false;
            if (entry.isSymbolicLink()) {
              try {
                const st = fs.statSync(fullPath);
                isFile = st.isFile();
                isDir = st.isDirectory();
              } catch {
                // 悬空符号链接，安全忽略
                continue;
              }
            } else {
              isFile = entry.isFile();
              isDir = entry.isDirectory();
            }

            let realPath: string;
            try {
              realPath = fs.realpathSync(fullPath);
            } catch {
              realPath = path.resolve(fullPath);
            }

            if (
              isFile &&
              (entry.name.endsWith('.ts') ||
                entry.name.endsWith('.js') ||
                realPath.endsWith('.ts') ||
                realPath.endsWith('.js'))
            ) {
              if (!seenRealPaths.has(realPath)) {
                seenRealPaths.add(realPath);
                seenExtNames.add(entry.name);
                seenExtNames.add(path.basename(realPath));
                extensionsCount += 1;
              }
            } else if (isDir) {
              const isValidExtDir =
                fs.existsSync(path.join(fullPath, 'index.ts')) ||
                fs.existsSync(path.join(fullPath, 'index.js')) ||
                fs.existsSync(path.join(fullPath, 'package.json'));
              if (isValidExtDir && !seenRealPaths.has(realPath)) {
                seenRealPaths.add(realPath);
                seenExtNames.add(entry.name);
                seenExtNames.add(path.basename(realPath));
                extensionsCount += 1;
              }
            }
          }
        }
      } catch {
        // ignore
      }

      const resolvePkgKeys = (rawId: string): { keys: string[]; realPath?: string } => {
        const clean = rawId.trim();
        const keys = [clean];
        const looksLikePath =
          clean.startsWith('/') ||
          clean.startsWith('./') ||
          clean.startsWith('../') ||
          clean.includes(path.sep);
        if (looksLikePath) {
          const resolved = path.resolve(agentDir, clean);
          keys.push(resolved);
          try {
            const real = fs.realpathSync(resolved);
            keys.push(real);
            return { keys, realPath: real };
          } catch {
            return { keys, realPath: resolved };
          }
        }
        return { keys };
      };

      const settingsPath = path.join(agentDir, 'settings.json');
      try {
        if (fs.existsSync(settingsPath)) {
          const rawSettings = fs.readFileSync(settingsPath, 'utf8');
          const parsedSettings = asRecord(JSON.parse(rawSettings));
          if (Array.isArray(parsedSettings?.packages)) {
            const excludedKeys = new Set<string>();
            for (const pkg of parsedSettings.packages) {
              if (typeof pkg === 'string') {
                const trimmed = pkg.trim();
                if (trimmed.startsWith('-') && trimmed.length > 1) {
                  const target = trimmed.slice(1).trim();
                  if (target) {
                    const { keys } = resolvePkgKeys(target);
                    for (const k of keys) excludedKeys.add(k);
                  }
                }
              }
            }

            const seenPkgKeys = new Set<string>();
            for (const pkg of parsedSettings.packages) {
              let primaryId = '';
              let secondaryName = '';
              if (typeof pkg === 'string') {
                const trimmed = pkg.trim();
                if (!trimmed || trimmed.startsWith('-')) continue;
                primaryId = trimmed;
              } else if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
                const pkgRec = pkg as Record<string, unknown>;
                if (pkgRec.enabled === false || pkgRec.disabled === true) {
                  continue;
                }
                if (Array.isArray(pkgRec.extensions) && pkgRec.extensions.length === 0) {
                  continue;
                }
                const src =
                  typeof pkgRec.source === 'string' && pkgRec.source.trim()
                    ? pkgRec.source.trim()
                    : '';
                const nm =
                  typeof pkgRec.name === 'string' && pkgRec.name.trim()
                    ? pkgRec.name.trim()
                    : '';
                primaryId = src || nm;
                if (src && nm) secondaryName = nm;
              }

              if (!primaryId) continue;

              const { keys, realPath } = resolvePkgKeys(primaryId);
              if (secondaryName) keys.push(secondaryName);

              if (keys.some((k) => excludedKeys.has(k))) continue;
              if (realPath && seenRealPaths.has(realPath)) continue;
              if (keys.some((k) => seenExtNames.has(k) || seenPkgKeys.has(k))) continue;

              if (realPath) seenRealPaths.add(realPath);
              for (const k of keys) seenPkgKeys.add(k);
              extensionsCount += 1;
            }
          }
        }
      } catch {
        // ignore
      }

      this.metrics.setEnvironmentCounts({
        rulesCount,
        mcpServersCount,
        extensionsCount,
      });
    } catch {
      // ignore scan errors
    }
  }
}
