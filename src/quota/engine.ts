import * as fs from 'node:fs';
import * as path from 'node:path';
import { convertOmpUsageReports } from './omp-bridge.ts';
import { resolveHomeDir } from '../config/reader.ts';
import {
  fetchProviderQuota,
  formatProviderDisplayName,
  isJwtToken,
  matchModelQuotaForActiveModel,
  QUOTA_ADAPTERS,
  resolveQuotaAdapter,
} from './providers.ts';
import {
  type ModelScopedQuota,
  type ProviderQuotaSnapshot,
  type QuotaBalance,
  type QuotaFetchCredential,
  type QuotaFetchOptions,
  type QuotaWindow,
  isQuotaWindowExpired,
} from './types.ts';

const CONFIG_FILE_CACHE_TTL_MS = 5_000;

export interface HostModelRegistryLike {
  authStorage?: {
    usage?: {
      reports?: () => unknown;
    };
    getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
    get?: (provider: string) => unknown;
  };
  getApiKeyAndHeaders?: (
    model: unknown
  ) =>
    | Promise<{ apiKey?: string; headers?: Record<string, string> } | undefined>
    | { apiKey?: string; headers?: Record<string, string> }
    | undefined;
  getApiKeyForProvider?: (
    provider: string
  ) => Promise<string | undefined> | string | undefined;
  find?: (provider: string, modelId?: string) => unknown;
}

export interface QuotaEngineOptions {
  cacheFilePath?: string;
  agentDir?: string;
  ttlMs?: number;
  debounceMs?: number;
  timeoutMs?: number;
  providerOverrides?: Record<string, string>;
  disabledProviders?: string[];
  modelRegistry?: HostModelRegistryLike;
  fetchImpl?: typeof globalThis.fetch;
  onUpdate?: (snapshot: ProviderQuotaSnapshot) => void;
  env?: Record<string, string | undefined>;
}

interface DiskCacheFormat {
  version: 1;
  updatedAtMs: number;
  snapshots: Record<string, ProviderQuotaSnapshot>;
}

interface RefreshTrackState {
  inFlight: Promise<ProviderQuotaSnapshot> | null;
  lastAttemptAtMs: number;
  consecutiveFailures: number;
  nextAllowedAtMs: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 检查快照中是否存在自上次拉取 (fetchedAtMs) 后已跨过到期时间 (resetsAtMs <= nowMs) 的配额窗口
 */
export function hasExpiredWindowSinceLastFetch(
  snap: ProviderQuotaSnapshot | undefined | null,
  nowMs = Date.now()
): boolean {
  if (!snap || snap.status !== 'ok') return false;
  const fetchedAtMs = snap.fetchedAtMs;
  const isWinExpired = (win: QuotaWindow | null | undefined): boolean =>
    Boolean(
      win &&
        win.resetsAtMs !== null &&
        Number.isFinite(win.resetsAtMs) &&
        win.resetsAtMs <= nowMs &&
        fetchedAtMs < win.resetsAtMs
    );

  if (
    isWinExpired(snap.fiveHour) ||
    isWinExpired(snap.weekly) ||
    isWinExpired(snap.monthly)
  ) {
    return true;
  }

  for (const m of snap.models) {
    if (
      isWinExpired(m.fiveHour) ||
      isWinExpired(m.weekly) ||
      isWinExpired(m.primaryWindow) ||
      isWinExpired(m.secondaryWindow)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 跨进程防额度倒退合并逻辑：
 * - 若旧窗口已在新快照拉取时过期，直接采用新拉取的 incoming，绝不用已过期的旧周期 0% 压制新周期配额
 * - incoming 缺失时，已过期的旧窗口返回 null（绝不复活过期窗口），未过期则保留
 * - 满配额锚定：双方 remainingPercent >= 100 且重置时间均在未来时保留更早的重置时间，避免服务端逐次前移导致倒计时永不收敛
 * - 同重置周期（resetsAtMs 相差 60s 以内或均为空且时间接近）取更低的 remainingPercent
 * - 新重置周期（resetsAtMs 显著延后）取最新 fetchedAtMs 的窗口
 */
export function mergeQuotaWindowMonotonic(
  existing: QuotaWindow | null,
  incoming: QuotaWindow | null,
  existingFetchedAtMs: number,
  incomingFetchedAtMs: number
): QuotaWindow | null {
  if (!existing) return incoming;
  if (!incoming) {
    return isQuotaWindowExpired(existing, incomingFetchedAtMs) ? null : existing;
  }

  const eReset = existing.resetsAtMs;
  const iReset = incoming.resetsAtMs;

  if (
    isQuotaWindowExpired(existing, incomingFetchedAtMs) &&
    incomingFetchedAtMs >= existingFetchedAtMs
  ) {
    return incoming;
  }

  // 满配额锚定：保留更早的合法未来重置时间，防止重置时间逐次前移
  if (
    existing.remainingPercent >= 100 &&
    incoming.remainingPercent >= 100 &&
    eReset !== null &&
    iReset !== null &&
    eReset > incomingFetchedAtMs &&
    iReset > incomingFetchedAtMs
  ) {
    const anchoredReset = Math.min(eReset, iReset);
    return anchoredReset === iReset ? incoming : { ...incoming, resetsAtMs: anchoredReset };
  }

  if (eReset !== null && iReset !== null) {
    // incoming 进入了新的重置周期
    if (iReset - eReset > 60_000) {
      return incoming;
    }
    // existing 已经是更新的重置周期
    if (eReset - iReset > 60_000) {
      return existing;
    }
    // 同一重置周期：取更低的 remainingPercent 防倒退
    return incoming.remainingPercent <= existing.remainingPercent ? incoming : existing;
  }

  return incomingFetchedAtMs >= existingFetchedAtMs ? incoming : existing;
}

/**
 * 合并两个快照（防止跨进程旧缓存覆盖更低配额，同时确保移除任何敏感字段）
 */
export function mergeQuotaSnapshotMonotonic(
  existing: ProviderQuotaSnapshot | undefined,
  incoming: ProviderQuotaSnapshot
): ProviderQuotaSnapshot {
  if (!existing || existing.status !== 'ok') {
    return incoming;
  }
  if (incoming.status === 'unconfigured') {
    return existing;
  }
  if (incoming.status !== 'ok') {
    return incoming.fetchedAtMs >= existing.fetchedAtMs ? incoming : existing;
  }

  return {
    ...incoming,
    fiveHour: mergeQuotaWindowMonotonic(
      existing.fiveHour,
      incoming.fiveHour,
      existing.fetchedAtMs,
      incoming.fetchedAtMs
    ),
    weekly: mergeQuotaWindowMonotonic(
      existing.weekly,
      incoming.weekly,
      existing.fetchedAtMs,
      incoming.fetchedAtMs
    ),
    monthly: mergeQuotaWindowMonotonic(
      existing.monthly,
      incoming.monthly,
      existing.fetchedAtMs,
      incoming.fetchedAtMs
    ),
    fetchedAtMs: Math.max(existing.fetchedAtMs, incoming.fetchedAtMs),
  };
}

function areQuotaWindowsEqual(
  a: QuotaWindow | null | undefined,
  b: QuotaWindow | null | undefined
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.label === b.label &&
    a.remainingPercent === b.remainingPercent &&
    a.usedPercent === b.usedPercent &&
    a.resetsAtMs === b.resetsAtMs &&
    Boolean(a.limitReached) === Boolean(b.limitReached)
  );
}

function areQuotaBalancesEqual(
  a: QuotaBalance | null | undefined,
  b: QuotaBalance | null | undefined
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.amount === b.amount &&
    a.currency === b.currency &&
    a.symbol === b.symbol &&
    a.formatted === b.formatted &&
    a.lowBalanceWarning === b.lowBalanceWarning
  );
}

function areModelScopedQuotasEqual(
  a: ModelScopedQuota[],
  b: ModelScopedQuota[]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ma = a[i]!;
    const mb = b[i]!;
    if (
      ma.modelId !== mb.modelId ||
      ma.displayName !== mb.displayName ||
      (ma.groupKey ?? '') !== (mb.groupKey ?? '') ||
      !areQuotaWindowsEqual(ma.fiveHour, mb.fiveHour) ||
      !areQuotaWindowsEqual(ma.weekly, mb.weekly) ||
      !areQuotaWindowsEqual(ma.primaryWindow, mb.primaryWindow) ||
      !areQuotaWindowsEqual(ma.secondaryWindow, mb.secondaryWindow)
    ) {
      return false;
    }
  }
  return true;
}

function areQuotaSnapshotsMeaningfullyEqual(
  a: ProviderQuotaSnapshot | undefined,
  b: ProviderQuotaSnapshot
): boolean {
  if (!a) return false;
  return (
    a.provider === b.provider &&
    a.adapterId === b.adapterId &&
    a.displayName === b.displayName &&
    (a.planLabel ?? '') === (b.planLabel ?? '') &&
    a.kind === b.kind &&
    a.status === b.status &&
    (a.errorReason ?? '') === (b.errorReason ?? '') &&
    a.source === b.source &&
    areQuotaWindowsEqual(a.fiveHour, b.fiveHour) &&
    areQuotaWindowsEqual(a.weekly, b.weekly) &&
    areQuotaWindowsEqual(a.monthly, b.monthly) &&
    areQuotaBalancesEqual(a.balance, b.balance) &&
    areModelScopedQuotasEqual(a.models, b.models)
  );
}

function getSnapshotStatusPriority(status: ProviderQuotaSnapshot['status']): number {
  if (status === 'ok') return 2;
  if (status !== 'unconfigured') return 1;
  return 0;
}

function isPreferredCachedSnapshot(
  candidate: ProviderQuotaSnapshot,
  currentBest: ProviderQuotaSnapshot
): boolean {
  const candidatePriority = getSnapshotStatusPriority(candidate.status);
  const bestPriority = getSnapshotStatusPriority(currentBest.status);
  if (candidatePriority !== bestPriority) {
    return candidatePriority > bestPriority;
  }

  const candidateIsOmp = candidate.source === 'omp-native' ? 1 : 0;
  const bestIsOmp = currentBest.source === 'omp-native' ? 1 : 0;
  if (candidateIsOmp !== bestIsOmp) {
    return candidateIsOmp > bestIsOmp;
  }

  return candidate.fetchedAtMs > currentBest.fetchedAtMs;
}

function findCaseInsensitiveRecord(
  entries: Record<string, Record<string, unknown>>,
  provider: string
): Record<string, unknown> | undefined {
  if (entries[provider]) return entries[provider];
  const lower = provider.toLowerCase();
  if (entries[lower]) return entries[lower];
  for (const [k, v] of Object.entries(entries)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

interface CachedJsonFileEntry {
  filePath: string;
  checkedAtMs: number;
  mtimeMs: number | null;
  data: Record<string, Record<string, unknown>>;
}

interface CachedDiscoveredProviders {
  checkedAtMs: number;
  authMtimeMs: number | null;
  modelsMtimeMs: number | null;
  providers: string[];
}

export class QuotaEngine {
  private readonly memoryCache = new Map<string, ProviderQuotaSnapshot>();
  private readonly refreshStates = new Map<string, RefreshTrackState>();
  private readonly rawDisabledProviders: string[] = [];
  private readonly disabledProviders = new Set<string>();
  private cacheFilePath: string;
  private agentDir: string;
  private ttlMs: number;
  private readonly debounceMs: number;
  private readonly timeoutMs: number;
  private providerOverrides: Record<string, string>;
  private modelRegistry: HostModelRegistryLike | undefined;
  private readonly fetchImpl: typeof globalThis.fetch | undefined;
  private onUpdate: ((snapshot: ProviderQuotaSnapshot) => void) | undefined;
  private readonly env: Record<string, string | undefined>;
  private ompReportsInFlight: Promise<void> | null = null;
  private lastOmpIngestAtMs = 0;
  private authJsonCache: CachedJsonFileEntry | null = null;
  private modelsJsonCache: CachedJsonFileEntry | null = null;
  private discoveredProvidersCache: CachedDiscoveredProviders | null = null;

  constructor(options: QuotaEngineOptions = {}) {
    this.agentDir =
      options.agentDir ??
      options.env?.PI_CODING_AGENT_DIR ??
      process.env.PI_CODING_AGENT_DIR ??
      path.join(resolveHomeDir(options.env ?? process.env), '.pi', 'agent');
    this.cacheFilePath =
      options.cacheFilePath ?? path.join(this.agentDir, 'pi-hud-quota-cache.json');
    this.ttlMs = options.ttlMs ?? 30_000;
    this.debounceMs = options.debounceMs ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.providerOverrides = {
      ...this.loadLegacyTokenStatsProviderPlans(),
      ...(options.providerOverrides ?? {}),
    };
    if (options.disabledProviders) {
      this.setDisabledProviders(options.disabledProviders);
    }
    this.modelRegistry = options.modelRegistry;
    this.fetchImpl = options.fetchImpl;
    this.onUpdate = options.onUpdate;
    this.env = options.env ?? process.env;

    this.loadDiskCache();
    this.ingestOmpNativeReports(false);
  }

  private normalizeProviderKey(provider: string): string {
    return provider.trim().toLowerCase() || 'unknown';
  }

  private invalidateDiscoveryCaches(): void {
    this.authJsonCache = null;
    this.modelsJsonCache = null;
    this.discoveredProvidersCache = null;
  }

  public setPaths(params: { agentDir?: string; cacheFilePath?: string }): void {
    if (params.agentDir && params.agentDir !== this.agentDir) {
      this.agentDir = params.agentDir;
      this.providerOverrides = {
        ...this.loadLegacyTokenStatsProviderPlans(),
        ...this.providerOverrides,
      };
      this.rebuildDisabledProvidersSet();
    }
    if (params.cacheFilePath && params.cacheFilePath !== this.cacheFilePath) {
      this.cacheFilePath = params.cacheFilePath;
    }
    this.invalidateDiscoveryCaches();
    this.loadDiskCache();
  }

  public setDisabledProviders(list: string[] | undefined): void {
    this.rawDisabledProviders.length = 0;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          this.rawDisabledProviders.push(item.trim().toLowerCase());
        }
      }
    }
    this.rebuildDisabledProvidersSet();
    this.discoveredProvidersCache = null;
  }

  private rebuildDisabledProvidersSet(): void {
    this.disabledProviders.clear();
    for (const clean of this.rawDisabledProviders) {
      this.disabledProviders.add(clean);
      const adapter = resolveQuotaAdapter(clean, this.providerOverrides);
      if (adapter) {
        this.disabledProviders.add(adapter.id.toLowerCase());
      }
    }
  }

  public isProviderDisabled(provider: string): boolean {
    const clean = provider.trim().toLowerCase();
    if (!clean) return false;
    if (this.disabledProviders.has(clean)) return true;
    const adapter = resolveQuotaAdapter(clean, this.providerOverrides);
    if (adapter && this.disabledProviders.has(adapter.id.toLowerCase())) {
      return true;
    }
    return false;
  }

  public setModelRegistry(registry: HostModelRegistryLike | undefined): void {
    if (this.modelRegistry === registry) {
      return;
    }
    this.modelRegistry = registry;
    this.ingestOmpNativeReports(false);
  }

  public setOnUpdate(cb: ((snapshot: ProviderQuotaSnapshot) => void) | undefined): void {
    this.onUpdate = cb;
  }

  public setTtlMs(ttlMs: number): void {
    if (Number.isFinite(ttlMs) && ttlMs >= 5_000) {
      this.ttlMs = ttlMs;
    }
  }

  public setProviderOverrides(overrides: Record<string, string>): void {
    this.providerOverrides = {
      ...this.loadLegacyTokenStatsProviderPlans(),
      ...overrides,
    };
    this.rebuildDisabledProvidersSet();
    this.discoveredProvidersCache = null;
  }

  /**
   * SWR 非阻塞读取：永远同步立即返回当前缓存快照（若无缓存则返回 loading 或 api-key-only），
   * 并在后台按 TTL / 防抖 / 指数退避触发异步刷新。
   */
  public getSnapshot(
    provider: string,
    activeModelId?: string,
    nowMs = Date.now()
  ): ProviderQuotaSnapshot {
    const normalized = this.normalizeProviderKey(provider);

    if (this.isProviderDisabled(normalized)) {
      const adapter = resolveQuotaAdapter(normalized, this.providerOverrides);
      return {
        provider: normalized,
        adapterId: adapter?.id ?? 'disabled',
        displayName: adapter?.displayName ?? formatProviderDisplayName(normalized),
        kind: 'windows',
        status: 'unconfigured',
        fiveHour: null,
        weekly: null,
        monthly: null,
        balance: null,
        models: [],
        fetchedAtMs: nowMs,
        source: 'fallback',
      };
    }

    this.ingestOmpNativeReports();

    const cached = this.memoryCache.get(normalized);

    if (this.shouldTriggerBackgroundRefresh(normalized, cached, nowMs)) {
      void this.triggerBackgroundRefresh(normalized, activeModelId, false, nowMs);
    }

    if (cached) {
      return this.applyActiveModelScope(cached, activeModelId);
    }

    const adapter = resolveQuotaAdapter(normalized, this.providerOverrides);
    if (!adapter) {
      const fallback: ProviderQuotaSnapshot = {
        provider: normalized,
        adapterId: 'api-key-fallback',
        displayName: formatProviderDisplayName(normalized),
        kind: 'api-key-only',
        status: 'api-key-only',
        fiveHour: null,
        weekly: null,
        monthly: null,
        balance: null,
        models: [],
        fetchedAtMs: nowMs,
        source: 'fallback',
      };
      this.memoryCache.set(normalized, fallback);
      return fallback;
    }

    const loadingSnapshot: ProviderQuotaSnapshot = {
      provider: normalized,
      adapterId: adapter.id,
      displayName: adapter.displayName,
      kind: 'windows',
      status: 'loading',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: null,
      models: [],
      fetchedAtMs: nowMs,
      source: 'fallback',
    };
    return loadingSnapshot;
  }

  /**
   * 纯内存无副作用查看当前已缓存的配额快照（供 UI 1s 空闲倒计时签名与到期检测使用）
   */
  public peekCachedSnapshots(
    activeProvider?: string,
    activeModelId?: string
  ): ProviderQuotaSnapshot[] {
    const results: ProviderQuotaSnapshot[] = [];
    const seen = new Set<string>();

    if (activeProvider && activeProvider.trim() && activeProvider !== 'unknown') {
      const activeKey = this.normalizeProviderKey(activeProvider);
      if (!this.isProviderDisabled(activeKey)) {
        const activeSnap = this.memoryCache.get(activeKey);
        if (activeSnap && activeSnap.status !== 'unconfigured') {
          results.push(this.applyActiveModelScope(activeSnap, activeModelId));
          seen.add(activeKey);
        }
      }
    }

    for (const [rawKey, snap] of this.memoryCache.entries()) {
      const key = this.normalizeProviderKey(rawKey);
      if (seen.has(key) || this.isProviderDisabled(key)) continue;
      if (snap.status !== 'unconfigured') {
        results.push(snap);
        seen.add(key);
      }
    }

    return results;
  }

  /**
   * 返回所有已配置/已获取提供商的快照列表，供 quotaStyle: 'table' 多提供商汇总表渲染
   */
  public getAllConfiguredSnapshots(): ProviderQuotaSnapshot[] {
    this.ingestOmpNativeReports();

    const results: ProviderQuotaSnapshot[] = [];
    for (const provider of this.collectProviderTargets()) {
      const snap = this.getSnapshot(provider);
      if (snap.status !== 'unconfigured') {
        results.push(snap);
      }
    }
    return results;
  }

  /**
   * 立即强制刷新（供 /hud quota refresh 与 /hud doctor 使用）
   */
  public async forceRefresh(provider?: string): Promise<ProviderQuotaSnapshot[]> {
    this.invalidateDiscoveryCaches();
    const ompPromise = this.ingestOmpNativeReports(true);
    if (ompPromise) {
      await ompPromise;
    }

    if (provider && provider.trim()) {
      const target = this.normalizeProviderKey(provider);
      if (this.isProviderDisabled(target)) {
        return [this.getSnapshot(target)];
      }
      const state = this.getOrCreateRefreshState(target);
      state.nextAllowedAtMs = 0;
      state.lastAttemptAtMs = 0;
      const snap = await this.triggerBackgroundRefresh(target, undefined, true);
      return [snap];
    }

    const promises: Array<Promise<ProviderQuotaSnapshot>> = [];
    for (const target of this.collectProviderTargets()) {
      const state = this.getOrCreateRefreshState(target);
      state.nextAllowedAtMs = 0;
      state.lastAttemptAtMs = 0;
      promises.push(this.triggerBackgroundRefresh(target, undefined, true));
    }

    return Promise.all(promises);
  }

  /**
   * 汇总 memoryCache 历史键与配置发现项，并按 adapter.id 去重：
   * 发现项持有凭据来源别名（优先）；若某 adapter.id 无发现项，则从 memoryCache 同 adapter
   * 候选键中按状态优先级（ok > 非 unconfigured 活跃状态 > unconfigured，同级优先 omp-native / 最新 fetchedAtMs）
   * 择优保留 1 个，避免同 adapter 出现重复快照或错留 unconfigured 丢失有效快照。
   */
  private collectProviderTargets(): string[] {
    const discovered: string[] = [];
    const owners = new Map<string, string>();
    for (const p of this.discoverConfiguredProviders()) {
      const key = this.normalizeProviderKey(p);
      if (this.isProviderDisabled(key) || discovered.includes(key)) continue;
      discovered.push(key);
      const adapter = resolveQuotaAdapter(key, this.providerOverrides);
      if (adapter && !owners.has(adapter.id)) {
        owners.set(adapter.id, key);
      }
    }

    const cachedEntries: Array<{ key: string; adapterId: string | null }> = [];
    const bestCachedByAdapterId = new Map<
      string,
      { key: string; snap: ProviderQuotaSnapshot }
    >();
    for (const [rawKey, snap] of this.memoryCache.entries()) {
      const key = this.normalizeProviderKey(rawKey);
      if (this.isProviderDisabled(key)) continue;
      const adapterId = resolveQuotaAdapter(key, this.providerOverrides)?.id ?? null;
      cachedEntries.push({ key, adapterId });

      if (adapterId && !owners.has(adapterId)) {
        const current = bestCachedByAdapterId.get(adapterId);
        if (!current || isPreferredCachedSnapshot(snap, current.snap)) {
          bestCachedByAdapterId.set(adapterId, { key, snap });
        }
      }
    }

    const result = new Set<string>();
    for (const entry of cachedEntries) {
      if (entry.adapterId) {
        const owner = owners.get(entry.adapterId);
        if (owner !== undefined) {
          if (owner !== entry.key) continue;
        } else if (bestCachedByAdapterId.get(entry.adapterId)?.key !== entry.key) {
          continue;
        }
      }
      result.add(entry.key);
    }
    for (const key of discovered) {
      result.add(key);
    }
    return Array.from(result);
  }

  private applyActiveModelScope(
    snapshot: ProviderQuotaSnapshot,
    activeModelId?: string
  ): ProviderQuotaSnapshot {
    if (!activeModelId || snapshot.models.length === 0) {
      return snapshot;
    }
    const matched = matchModelQuotaForActiveModel(snapshot, activeModelId);
    return {
      ...snapshot,
      fiveHour: matched.fiveHour,
      weekly: matched.weekly,
    };
  }

  private getOrCreateRefreshState(provider: string): RefreshTrackState {
    const key = this.normalizeProviderKey(provider);
    let state = this.refreshStates.get(key);
    if (!state) {
      state = {
        inFlight: null,
        lastAttemptAtMs: 0,
        consecutiveFailures: 0,
        nextAllowedAtMs: 0,
      };
      this.refreshStates.set(key, state);
    }
    return state;
  }

  private shouldTriggerBackgroundRefresh(
    provider: string,
    cached: ProviderQuotaSnapshot | undefined,
    nowMs: number
  ): boolean {
    const key = this.normalizeProviderKey(provider);
    const adapter = resolveQuotaAdapter(key, this.providerOverrides);
    if (!adapter) return false;

    const state = this.getOrCreateRefreshState(key);
    if (state.inFlight) return false;
    if (state.consecutiveFailures > 0 && nowMs < state.nextAllowedAtMs) {
      return false;
    }

    if (cached && hasExpiredWindowSinceLastFetch(cached, nowMs)) {
      const minExpiryDebounceMs = Math.min(this.debounceMs, 2_000);
      return nowMs - state.lastAttemptAtMs >= minExpiryDebounceMs;
    }

    if (nowMs - state.lastAttemptAtMs < this.debounceMs) return false;
    if (nowMs < state.nextAllowedAtMs) return false;

    if (!cached) return true;
    if (cached.status === 'api-key-only' || cached.status === 'unconfigured') {
      return nowMs - cached.fetchedAtMs >= this.ttlMs * 2;
    }
    return nowMs - cached.fetchedAtMs >= this.ttlMs;
  }

  private async triggerBackgroundRefresh(
    provider: string,
    activeModelId?: string,
    _bypassDebounce = false,
    triggerNowMs = Date.now()
  ): Promise<ProviderQuotaSnapshot> {
    const key = this.normalizeProviderKey(provider);
    const state = this.getOrCreateRefreshState(key);
    if (state.inFlight) {
      return state.inFlight;
    }

    state.lastAttemptAtMs = triggerNowMs;

    const task = (async (): Promise<ProviderQuotaSnapshot> => {
      try {
        const credential = await this.extractCredential(key, activeModelId);
        const fetchNowMs = triggerNowMs;
        const fetchOpts: QuotaFetchOptions = {
          timeoutMs: this.timeoutMs,
          nowMs: fetchNowMs,
          providerOverrides: this.providerOverrides,
          env: this.env,
        };
        if (this.fetchImpl) {
          fetchOpts.fetchImpl = this.fetchImpl;
        }

        const fresh = await fetchProviderQuota(credential, fetchOpts);
        const finishNowMs = Math.max(fetchNowMs, fresh.fetchedAtMs);

        if (fresh.status === 'error') {
          state.consecutiveFailures += 1;
          const backoffIdx = Math.min(state.consecutiveFailures - 1, 2);
          const backoffMs = 30_000 * Math.pow(2, Math.max(0, backoffIdx)); // 30s -> 60s -> 120s
          state.nextAllowedAtMs = finishNowMs + backoffMs;
        } else {
          state.consecutiveFailures = 0;
          state.nextAllowedAtMs = finishNowMs + this.ttlMs;
        }

        const prevInMemory = this.memoryCache.get(key);
        this.loadDiskCache();
        const existing = this.memoryCache.get(key);
        // 若刷新返回 unconfigured 或 error 且之前已有成功的缓存快照（如 omp-native 快照），保留已有 ok 快照
        const merged =
          fresh.status === 'unconfigured' && existing && existing.status === 'ok'
            ? existing
            : fresh.status === 'error' && existing && existing.status === 'ok'
              ? {
                  ...existing,
                  errorReason: fresh.errorReason ?? 'Refresh failed',
                }
              : mergeQuotaSnapshotMonotonic(existing, fresh);

        this.memoryCache.set(key, merged);
        if (!areQuotaSnapshotsMeaningfullyEqual(existing, merged)) {
          this.saveDiskCache();
        }

        const prevHadExpiredWindow = hasExpiredWindowSinceLastFetch(prevInMemory, finishNowMs);
        const nextHasExpiredWindow = hasExpiredWindowSinceLastFetch(merged, finishNowMs);
        const snapshotChanged = !areQuotaSnapshotsMeaningfullyEqual(prevInMemory, merged);

        if (
          this.onUpdate &&
          (snapshotChanged || prevHadExpiredWindow !== nextHasExpiredWindow)
        ) {
          this.onUpdate(merged);
        }
        return merged;
      } finally {
        state.inFlight = null;
      }
    })();

    state.inFlight = task;
    return task;
  }

  private applyOmpReportsArray(rawReports: unknown[], notify = false): void {
    const converted = convertOmpUsageReports(rawReports, Date.now());
    if (converted.length === 0) return;

    const prevSnapshots = new Map<string, ProviderQuotaSnapshot | undefined>();
    for (const rawSnap of converted) {
      const key = this.normalizeProviderKey(rawSnap.provider);
      if (!prevSnapshots.has(key)) {
        prevSnapshots.set(key, this.memoryCache.get(key));
      }
    }

    this.loadDiskCache();

    let diskChanged = false;
    const notifyList: ProviderQuotaSnapshot[] = [];
    for (const rawSnap of converted) {
      const key = this.normalizeProviderKey(rawSnap.provider);
      if (this.isProviderDisabled(key)) continue;
      const snap: ProviderQuotaSnapshot = { ...rawSnap, provider: key };
      const existing = this.memoryCache.get(key);
      const merged = mergeQuotaSnapshotMonotonic(existing, snap);
      this.memoryCache.set(key, merged);
      if (!areQuotaSnapshotsMeaningfullyEqual(existing, merged)) {
        diskChanged = true;
      }
      const prev = prevSnapshots.get(key);
      if (!areQuotaSnapshotsMeaningfullyEqual(prev, merged)) {
        notifyList.push(merged);
      }
    }

    if (diskChanged) {
      this.saveDiskCache();
    }
    if (notify && this.onUpdate && notifyList.length > 0) {
      for (const snap of notifyList) {
        this.onUpdate(snap);
      }
    }
  }

  private ingestOmpNativeReports(force = false): Promise<void> | undefined {
    if (this.ompReportsInFlight) {
      return this.ompReportsInFlight;
    }
    try {
      const usageObj = this.modelRegistry?.authStorage?.usage;
      const reportsFn = usageObj?.reports;
      if (typeof reportsFn !== 'function') return undefined;

      const nowMs = Date.now();
      if (
        !force &&
        this.lastOmpIngestAtMs > 0 &&
        nowMs - this.lastOmpIngestAtMs < 5_000
      ) {
        return undefined;
      }
      this.lastOmpIngestAtMs = nowMs;

      const rawReports = reportsFn.call(usageObj);
      if (Array.isArray(rawReports)) {
        if (rawReports.length > 0) {
          this.applyOmpReportsArray(rawReports, false);
        }
        return undefined;
      }

      if (
        rawReports !== null &&
        typeof rawReports === 'object' &&
        typeof (rawReports as Promise<unknown>).then === 'function'
      ) {
        const promise = (rawReports as Promise<unknown>)
          .then((resolved) => {
            if (Array.isArray(resolved) && resolved.length > 0) {
              this.applyOmpReportsArray(resolved, true);
            }
          })
          .catch(() => {
            // 忽略异步 omp usage report 读取异常，降级至 direct-api
          })
          .finally(() => {
            if (this.ompReportsInFlight === promise) {
              this.ompReportsInFlight = null;
            }
          });
        this.ompReportsInFlight = promise;
        return promise;
      }
    } catch {
      // 忽略宿主原生 usage report 读取异常，降级至 direct-api
    }
    return undefined;
  }

  /**
   * 提取指定提供商的鉴权凭据（只读，严禁写入磁盘缓存或日志）
   */
  private async extractCredential(
    provider: string,
    activeModelId?: string
  ): Promise<QuotaFetchCredential> {
    const key = this.normalizeProviderKey(provider);
    const credential: QuotaFetchCredential = { provider: key };
    if (activeModelId) {
      credential.modelId = activeModelId;
    }

    let modelObjBaseUrl: string | undefined;

    // 1. 尝试通过宿主 modelRegistry.getApiKeyAndHeaders(model) 或 getApiKeyForProvider 获取
    if (this.modelRegistry) {
      try {
        if (typeof this.modelRegistry.find === 'function' && activeModelId) {
          const modelObj = this.modelRegistry.find(key, activeModelId);
          const modelRec = asRecord(modelObj);
          if (typeof modelRec?.baseUrl === 'string' && modelRec.baseUrl.trim()) {
            modelObjBaseUrl = modelRec.baseUrl.trim();
          }
          if (modelObj && typeof this.modelRegistry.getApiKeyAndHeaders === 'function') {
            const authInfo = await this.modelRegistry.getApiKeyAndHeaders(modelObj);
            if (authInfo?.apiKey) credential.apiKey = authInfo.apiKey;
            if (authInfo?.headers) credential.headers = { ...authInfo.headers };
          }
        }
        if (!credential.apiKey && typeof this.modelRegistry.getApiKeyForProvider === 'function') {
          const apiKey = await this.modelRegistry.getApiKeyForProvider(key);
          if (apiKey) credential.apiKey = apiKey;
        }
        if (!credential.apiKey && typeof this.modelRegistry.authStorage?.getApiKey === 'function') {
          const apiKey = await this.modelRegistry.authStorage.getApiKey(key);
          if (apiKey) credential.apiKey = apiKey;
        }
      } catch {
        // 忽略宿主查询错误，继续读取 auth.json
      }
    }

    // 2. 读取 ~/.pi/agent/auth.json
    const authJsonEntries = this.readAuthJson();
    const entry = findCaseInsensitiveRecord(authJsonEntries, key);

    if (entry) {
      const typeStr = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
      if (typeStr === 'oauth' || Boolean(entry.access) || Boolean(entry.accessToken)) {
        credential.isOAuth = true;
      }
      const accessToken =
        typeof entry.access === 'string'
          ? entry.access
          : typeof entry.accessToken === 'string'
            ? entry.accessToken
            : typeof entry.token === 'string'
              ? entry.token
              : undefined;
      const apiKey =
        typeof entry.key === 'string'
          ? entry.key
          : typeof entry.apiKey === 'string'
            ? entry.apiKey
            : undefined;
      const accountId =
        typeof entry.accountId === 'string'
          ? entry.accountId
          : typeof entry.chatgpt_account_id === 'string'
            ? entry.chatgpt_account_id
            : undefined;

      if (accessToken && !credential.accessToken) {
        credential.accessToken = accessToken;
      }
      if (apiKey && !credential.apiKey) {
        credential.apiKey = apiKey;
      }
      if (accountId && !credential.accountId) {
        credential.accountId = accountId;
      }
      if (typeof entry.baseUrl === 'string' && !credential.baseUrl) {
        credential.baseUrl = entry.baseUrl;
      }
    }

    // 3. 读取 ~/.pi/agent/models.json
    const modelsJsonEntries = this.readModelsJson();
    const modelProviderEntry = findCaseInsensitiveRecord(modelsJsonEntries, key);
    if (modelProviderEntry) {
      const rawKey =
        typeof modelProviderEntry.apiKey === 'string'
          ? modelProviderEntry.apiKey.trim()
          : typeof modelProviderEntry.key === 'string'
            ? modelProviderEntry.key.trim()
            : undefined;
      if (rawKey && !credential.apiKey && !credential.accessToken) {
        const envLookupKey = rawKey.startsWith('$') ? rawKey.slice(1) : rawKey;
        const resolvedFromEnv = this.env[envLookupKey];
        credential.apiKey =
          resolvedFromEnv && resolvedFromEnv.trim()
            ? resolvedFromEnv.trim()
            : rawKey;
      }
      if (typeof modelProviderEntry.baseUrl === 'string' && !credential.baseUrl) {
        credential.baseUrl = modelProviderEntry.baseUrl;
      }
    }

    if (!credential.baseUrl && modelObjBaseUrl) {
      credential.baseUrl = modelObjBaseUrl;
    }

    const tokenCandidate = credential.accessToken ?? credential.apiKey ?? '';
    if (tokenCandidate.startsWith('sk-ant-oat') || isJwtToken(tokenCandidate)) {
      credential.isOAuth = true;
    }

    return credential;
  }

  private readAuthJson(): Record<string, Record<string, unknown>> {
    const authPath = path.join(this.agentDir, 'auth.json');
    const nowMs = Date.now();
    if (
      this.authJsonCache &&
      this.authJsonCache.filePath === authPath &&
      nowMs - this.authJsonCache.checkedAtMs < CONFIG_FILE_CACHE_TTL_MS
    ) {
      return this.authJsonCache.data;
    }

    let mtimeMs: number | null = null;
    try {
      mtimeMs = fs.statSync(authPath).mtimeMs;
    } catch {
      mtimeMs = null;
    }

    if (
      this.authJsonCache &&
      this.authJsonCache.filePath === authPath &&
      this.authJsonCache.mtimeMs === mtimeMs
    ) {
      this.authJsonCache.checkedAtMs = nowMs;
      return this.authJsonCache.data;
    }

    let result: Record<string, Record<string, unknown>> = {};
    if (mtimeMs !== null) {
      try {
        const content = fs.readFileSync(authPath, 'utf8');
        const parsed = JSON.parse(content) as unknown;
        const root = asRecord(parsed);
        if (root) {
          const parsedEntries: Record<string, Record<string, unknown>> = {};
          for (const [k, v] of Object.entries(root)) {
            const rec = asRecord(v);
            if (rec) {
              parsedEntries[k] = rec;
            } else if (typeof v === 'string' && v.trim()) {
              parsedEntries[k] = { key: v.trim() };
            }
          }
          result = parsedEntries;
        }
      } catch {
        result = {};
      }
    }

    this.authJsonCache = {
      filePath: authPath,
      checkedAtMs: nowMs,
      mtimeMs,
      data: result,
    };
    return result;
  }

  private readModelsJson(): Record<string, Record<string, unknown>> {
    const modelsPath = path.join(this.agentDir, 'models.json');
    const nowMs = Date.now();
    if (
      this.modelsJsonCache &&
      this.modelsJsonCache.filePath === modelsPath &&
      nowMs - this.modelsJsonCache.checkedAtMs < CONFIG_FILE_CACHE_TTL_MS
    ) {
      return this.modelsJsonCache.data;
    }

    let mtimeMs: number | null = null;
    try {
      mtimeMs = fs.statSync(modelsPath).mtimeMs;
    } catch {
      mtimeMs = null;
    }

    if (
      this.modelsJsonCache &&
      this.modelsJsonCache.filePath === modelsPath &&
      this.modelsJsonCache.mtimeMs === mtimeMs
    ) {
      this.modelsJsonCache.checkedAtMs = nowMs;
      return this.modelsJsonCache.data;
    }

    let result: Record<string, Record<string, unknown>> = {};
    if (mtimeMs !== null) {
      try {
        const content = fs.readFileSync(modelsPath, 'utf8');
        const parsed = asRecord(JSON.parse(content));
        if (parsed) {
          const providersNode = asRecord(parsed.providers) ?? parsed;
          const parsedEntries: Record<string, Record<string, unknown>> = {};
          for (const [k, v] of Object.entries(providersNode)) {
            const rec = asRecord(v);
            if (rec) {
              parsedEntries[k] = rec;
            }
          }
          result = parsedEntries;
        }
      } catch {
        result = {};
      }
    }

    this.modelsJsonCache = {
      filePath: modelsPath,
      checkedAtMs: nowMs,
      mtimeMs,
      data: result,
    };
    return result;
  }

  private loadLegacyTokenStatsProviderPlans(): Record<string, string> {
    const legacyPath = path.join(
      this.agentDir,
      'extensions',
      'token-stats',
      'config.json'
    );
    try {
      if (!fs.existsSync(legacyPath)) return {};
      const raw = fs.readFileSync(legacyPath, 'utf8');
      const parsed = asRecord(JSON.parse(raw));
      const plans = parsed ? asRecord(parsed.providerPlans) : null;
      if (!plans) return {};
      const overrides: Record<string, string> = {};
      for (const [k, v] of Object.entries(plans)) {
        if (typeof v === 'string' && v.trim()) {
          overrides[k] = v.trim();
        }
      }
      return overrides;
    } catch {
      return {};
    }
  }

  private discoverConfiguredProviders(): string[] {
    const nowMs = Date.now();
    const authPath = path.join(this.agentDir, 'auth.json');
    const modelsPath = path.join(this.agentDir, 'models.json');

    if (
      this.discoveredProvidersCache &&
      nowMs - this.discoveredProvidersCache.checkedAtMs < CONFIG_FILE_CACHE_TTL_MS &&
      this.authJsonCache?.filePath === authPath &&
      this.modelsJsonCache?.filePath === modelsPath
    ) {
      return [...this.discoveredProvidersCache.providers];
    }

    const authEntries = this.readAuthJson();
    const modelsEntries = this.readModelsJson();
    const authMtimeMs = this.authJsonCache?.mtimeMs ?? null;
    const modelsMtimeMs = this.modelsJsonCache?.mtimeMs ?? null;

    if (
      this.discoveredProvidersCache &&
      this.discoveredProvidersCache.authMtimeMs === authMtimeMs &&
      this.discoveredProvidersCache.modelsMtimeMs === modelsMtimeMs
    ) {
      this.discoveredProvidersCache.checkedAtMs = nowMs;
      return [...this.discoveredProvidersCache.providers];
    }

    // 同一内置 adapter 只保留一个发现项：auth.json / models.json 的原始别名优先
    // （extractCredential 按精确 key 读取凭据），其次 env 规范 id，最后 providerOverrides
    const found = new Set<string>();
    const claimedAdapterIds = new Set<string>();
    const claim = (key: string): void => {
      if (this.isProviderDisabled(key)) return;
      const adapter = resolveQuotaAdapter(key, this.providerOverrides);
      if (!adapter || claimedAdapterIds.has(adapter.id)) return;
      claimedAdapterIds.add(adapter.id);
      found.add(key);
    };

    for (const rawKey of Object.keys(authEntries)) {
      claim(this.normalizeProviderKey(rawKey));
    }

    for (const [rawKey, rec] of Object.entries(modelsEntries)) {
      const hasKey =
        (typeof rec.apiKey === 'string' && rec.apiKey.trim() !== '') ||
        (typeof rec.key === 'string' && rec.key.trim() !== '');
      if (hasKey) {
        claim(this.normalizeProviderKey(rawKey));
      }
    }

    for (const adapter of QUOTA_ADAPTERS) {
      const hasEnv = adapter.envKeys.some((envKey) => {
        const val = this.env[envKey];
        return typeof val === 'string' && val.trim() !== '';
      });
      if (hasEnv) {
        claim(this.normalizeProviderKey(adapter.id));
      }
    }

    for (const rawKey of Object.keys(this.providerOverrides)) {
      claim(this.normalizeProviderKey(rawKey));
    }

    const result = Array.from(found);
    this.discoveredProvidersCache = {
      checkedAtMs: nowMs,
      authMtimeMs,
      modelsMtimeMs,
      providers: result,
    };
    return [...result];
  }

  private loadDiskCache(): void {
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const content = fs.readFileSync(this.cacheFilePath, 'utf8');
      const parsed = asRecord(JSON.parse(content)) as DiskCacheFormat | null;
      if (!parsed || parsed.version !== 1 || !asRecord(parsed.snapshots)) return;

      for (const [rawProvider, rawSnap] of Object.entries(parsed.snapshots)) {
        const snap = asRecord(rawSnap) as unknown as ProviderQuotaSnapshot | null;
        if (!snap || typeof snap.provider !== 'string') continue;
        const key = this.normalizeProviderKey(snap.provider || rawProvider);
        const existing = this.memoryCache.get(key);
        const merged = mergeQuotaSnapshotMonotonic(existing, {
          ...snap,
          provider: key,
          source: snap.source === 'omp-native' ? 'omp-native' : 'cache',
        });
        this.memoryCache.set(key, merged);
      }
    } catch {
      // 忽略损坏的磁盘缓存
    }
  }

  /**
   * 原子写入磁盘缓存 (.tmp + renameSync，异常必清理 .tmp，严禁写入任何 token/key)
   */
  private saveDiskCache(): void {
    const tmpPath = `${this.cacheFilePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      const dir = path.dirname(this.cacheFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const snapshots: Record<string, ProviderQuotaSnapshot> = {};
      for (const [provider, snap] of this.memoryCache.entries()) {
        if (snap.status === 'loading') continue;
        snapshots[provider] = {
          provider: snap.provider,
          adapterId: snap.adapterId,
          displayName: snap.displayName,
          ...(snap.planLabel ? { planLabel: snap.planLabel } : {}),
          kind: snap.kind,
          status: snap.status,
          fiveHour: snap.fiveHour,
          weekly: snap.weekly,
          monthly: snap.monthly,
          balance: snap.balance,
          models: snap.models,
          fetchedAtMs: snap.fetchedAtMs,
          ...(snap.errorReason ? { errorReason: snap.errorReason } : {}),
          source: snap.source,
        };
      }

      const payload: DiskCacheFormat = {
        version: 1,
        updatedAtMs: Date.now(),
        snapshots,
      };

      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, this.cacheFilePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore cleanup error
      }
    }
  }
}
