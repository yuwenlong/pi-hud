import {
  createQuotaWindow,
  normalizeTimestampMs,
  sanitizeQuotaError,
  truncateTwoDecimals,
  type ModelScopedQuota,
  type ProviderQuotaSnapshot,
  type QuotaBalance,
  type QuotaFetchCredential,
  type QuotaFetchOptions,
  type QuotaWindow,
} from './types.ts';

export interface QuotaAdapterContext {
  provider: string;
  adapterId: string;
  displayName: string;
  token: string;
  credential: QuotaFetchCredential;
  fetchImpl: typeof globalThis.fetch;
  timeoutMs: number;
  nowMs: number;
}

export interface QuotaAdapterSpec {
  id: string;
  displayName: string;
  matchProviders: string[];
  envKeys: string[];
  fetchSnapshot: (ctx: QuotaAdapterContext) => Promise<ProviderQuotaSnapshot>;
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

function buildBearerAuth(token: string): string {
  const trimmed = token.trim();
  return /^Bearer\s+/i.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

export function mergeHeaders(
  ...sources: Array<HeadersInit | Record<string, string | undefined> | undefined>
): Record<string, string> {
  const result: Record<string, string> = {};
  const keyByLower = new Map<string, string>();

  const setHeader = (rawKey: string, rawVal: string | undefined): void => {
    if (typeof rawVal !== 'string') return;
    const key = rawKey.trim();
    if (!key) return;
    const lower = key.toLowerCase();
    const prevKey = keyByLower.get(lower);
    if (prevKey !== undefined && prevKey !== key) {
      delete result[prevKey];
    }
    keyByLower.set(lower, key);
    result[key] = rawVal;
  };

  for (const src of sources) {
    if (!src) continue;
    if (typeof Headers !== 'undefined' && src instanceof Headers) {
      src.forEach((val, key) => setHeader(key, val));
    } else if (Array.isArray(src)) {
      for (const entry of src) {
        if (Array.isArray(entry) && entry.length >= 2) {
          setHeader(String(entry[0]), String(entry[1]));
        }
      }
    } else if (typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        setHeader(k, v);
      }
    }
  }

  return result;
}

function collectCredentialSecrets(
  credential: QuotaFetchCredential,
  extra: Array<string | undefined> = []
): string[] {
  const secrets = new Set<string>();
  const add = (val: unknown): void => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    secrets.add(trimmed);
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmed);
    if (bearerMatch && bearerMatch[1]?.trim()) {
      secrets.add(bearerMatch[1].trim());
    }
  };
  for (const item of extra) add(item);
  add(credential.apiKey);
  add(credential.accessToken);
  if (credential.headers) {
    for (const val of Object.values(credential.headers)) {
      add(val);
    }
  }
  return Array.from(secrets);
}

const OFFICIAL_PROVIDER_HOSTS = new Set<string>([
  'api.kimi.com',
  'api.moonshot.cn',
  'api.moonshot.ai',
  'open.bigmodel.cn',
  'api.z.ai',
  'api.minimaxi.com',
  'api.minimax.io',
  'api.deepseek.com',
  'api.commandcode.ai',
  'opencode.ai',
  'api.anthropic.com',
  'chatgpt.com',
  'api.openai.com',
  'api.github.com',
  'api.githubcopilot.com',
]);

const INFERENCE_PATH_PATTERN =
  /(?:^|\/)(?:v\d+(?:beta)?|coding|api\/paas|api\/coding|anthropic|backend-api|zen|compatible-mode|openai|chat\/completions|messages|responses)(?:\/|$)/i;

function parseHttpBaseUrl(baseUrl: string | undefined): URL | null {
  if (!baseUrl || !baseUrl.trim()) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  return parsed;
}

function isMoonshotOpenPlatformTarget(
  provider: string,
  baseUrl: string | undefined
): boolean {
  const providerLower = provider.trim().toLowerCase();
  const parsed = parseHttpBaseUrl(baseUrl);
  const hostLower = parsed ? parsed.hostname.toLowerCase() : '';
  const pathLower = parsed ? parsed.pathname.toLowerCase() : '';
  const hasCodingPath = pathLower.includes('/coding');
  const isMoonshotHost =
    hostLower === 'api.moonshot.cn' || hostLower === 'api.moonshot.ai';

  if (isMoonshotHost && !hasCodingPath) {
    return true;
  }

  const isKimiHost = hostLower === 'api.kimi.com';
  return providerLower.startsWith('moonshot') && !isKimiHost && !hasCodingPath;
}

export function resolveQuotaEndpointUrl(
  baseUrl: string | undefined,
  defaultOrigin: string,
  quotaPath: string,
  options?: { copilotFallback?: boolean; openaiCodexFallback?: boolean }
): string {
  const cleanDefault = `${defaultOrigin.replace(/\/+$/, '')}${quotaPath}`;
  const parsed = parseHttpBaseUrl(baseUrl);
  if (!parsed) {
    return cleanDefault;
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (
    options?.copilotFallback &&
    (hostLower === 'api.githubcopilot.com' || hostLower.endsWith('.githubcopilot.com'))
  ) {
    return `https://api.github.com${quotaPath}`;
  }
  if (options?.openaiCodexFallback && hostLower === 'api.openai.com') {
    return `https://chatgpt.com${quotaPath}`;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith(quotaPath)) {
    return `${parsed.origin}${cleanPath}`;
  }
  if (
    !cleanPath ||
    cleanPath === '/' ||
    OFFICIAL_PROVIDER_HOSTS.has(hostLower) ||
    INFERENCE_PATH_PATTERN.test(cleanPath)
  ) {
    return `${parsed.origin}${quotaPath}`;
  }

  return `${parsed.origin}${cleanPath}${quotaPath}`;
}

export function extractConciseHttpError(
  status: number,
  bodyText: string,
  secrets: Array<string | undefined> = []
): string {
  let extracted = '';
  const trimmed = bodyText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const jsonVal = JSON.parse(trimmed) as unknown;
      const firstObj = Array.isArray(jsonVal)
        ? asRecord(jsonVal[0])
        : asRecord(jsonVal);
      const errNode = asRecord(firstObj?.error);
      const baseResp = asRecord(firstObj?.base_resp);
      const detailNode = asRecord(firstObj?.detail);
      const msgCandidate =
        firstObj?.error_description ??
        errNode?.message ??
        detailNode?.message ??
        (typeof firstObj?.detail === 'string' ? firstObj.detail : undefined) ??
        firstObj?.message ??
        firstObj?.msg ??
        baseResp?.status_msg ??
        firstObj?.error;
      if (typeof msgCandidate === 'string' && msgCandidate.trim()) {
        extracted = msgCandidate.trim();
      } else if (
        Array.isArray(jsonVal) &&
        typeof jsonVal[0] === 'string' &&
        jsonVal[0].trim()
      ) {
        extracted = jsonVal[0].trim();
      }
    } catch {
      extracted = '';
    }
  } else if (trimmed && !trimmed.startsWith('<')) {
    extracted = trimmed;
  }

  let cleanMsg = extracted ? sanitizeQuotaError(extracted, secrets) : '';
  if (cleanMsg.length > 44) {
    cleanMsg = `${cleanMsg.slice(0, 41)}...`;
  }

  if (status === 401 || status === 403) {
    return `HTTP ${status} (${cleanMsg || 'Auth failed'})`;
  }
  return cleanMsg ? `HTTP ${status} (${cleanMsg})` : `HTTP ${status}`;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  ctx: QuotaAdapterContext
): Promise<Record<string, unknown>> {
  const signal = AbortSignal.timeout(Math.max(500, ctx.timeoutMs));
  const mergedHeaders = mergeHeaders(
    { Accept: 'application/json' },
    ctx.credential.headers,
    init.headers
  );

  const response = await ctx.fetchImpl(url, {
    ...init,
    headers: mergedHeaders,
    signal,
  });

  if (!response.ok) {
    let detail = '';
    try {
      detail = await response.text();
    } catch {
      detail = '';
    }
    throw new Error(
      extractConciseHttpError(
        response.status,
        detail,
        collectCredentialSecrets(ctx.credential, [ctx.token])
      )
    );
  }

  const json = (await response.json()) as unknown;
  return asRecord(json) ?? { data: json };
}

function makeApiKeyOnlySnapshot(
  provider: string,
  adapterId: string,
  displayName: string,
  nowMs: number
): ProviderQuotaSnapshot {
  return {
    provider,
    adapterId,
    displayName,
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
}

function parseLimitRemainingWindow(
  raw: Record<string, unknown> | null,
  id: '5h' | '7d' | 'monthly',
  label: string
): QuotaWindow | null {
  if (!raw) return null;
  const limit = toNumber(raw.limit ?? raw.cap ?? raw.total);
  const remaining = toNumber(raw.remaining ?? raw.left);
  const used = toNumber(raw.used ?? raw.usage);
  const resetTime = normalizeTimestampMs(
    raw.resetTime ?? raw.reset_time ?? raw.resetsAt ?? raw.resets_at ?? raw.nextResetTime
  );

  let remainingPercent: number | null = null;
  if (limit !== null && limit > 0 && remaining !== null) {
    remainingPercent = (remaining / limit) * 100;
  } else if (limit !== null && limit > 0 && used !== null) {
    remainingPercent = ((limit - used) / limit) * 100;
  } else {
    const pct = toNumber(raw.remainingPercent ?? raw.percent_remaining);
    if (pct !== null) remainingPercent = pct;
  }

  if (remainingPercent === null) return null;
  return createQuotaWindow({
    id,
    label,
    remainingPercent,
    resetsAtMs: resetTime,
  });
}

function parseGlmStyleLimits(
  payload: Record<string, unknown>,
  ctx: QuotaAdapterContext
): ProviderQuotaSnapshot {
  const dataNode = asRecord(payload.data) ?? payload;
  const rawLimits = Array.isArray(dataNode.limits)
    ? dataNode.limits
    : Array.isArray(payload.limits)
      ? payload.limits
      : [];

  let fiveHour: QuotaWindow | null = null;
  let weekly: QuotaWindow | null = null;

  for (const item of rawLimits) {
    const entry = asRecord(item);
    if (!entry) continue;
    const typeStr = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
    if (typeStr && typeStr !== 'tokens_limit') continue;

    const percentage = toNumber(entry.percentage);
    const currentValue = toNumber(entry.currentValue ?? entry.used);
    const total = toNumber(entry.usage ?? entry.number ?? entry.total);
    let remainingPercent: number | null = null;
    if (percentage !== null) {
      remainingPercent = Math.max(0, 100 - percentage);
    } else if (currentValue !== null && total !== null && total > 0) {
      remainingPercent = Math.max(0, 100 - (currentValue / total) * 100);
    }
    if (remainingPercent === null) continue;

    const resetsAtMs = normalizeTimestampMs(
      entry.nextResetTime ?? entry.resetTime ?? entry.reset_time
    );
    const unit = toNumber(entry.unit);
    if (unit === 6) {
      weekly = createQuotaWindow({
        id: '7d',
        label: '7d',
        remainingPercent,
        resetsAtMs,
      });
    } else {
      fiveHour = createQuotaWindow({
        id: '5h',
        label: '5h',
        remainingPercent,
        resetsAtMs,
      });
    }
  }

  const levelRaw = dataNode.level ?? payload.level;
  const planLabel =
    typeof levelRaw === 'string' && levelRaw.trim() ? levelRaw.trim() : undefined;

  const snapshot: ProviderQuotaSnapshot = {
    provider: ctx.provider,
    adapterId: ctx.adapterId,
    displayName: ctx.displayName,
    kind: 'windows',
    status: fiveHour || weekly ? 'ok' : 'unavailable',
    fiveHour,
    weekly,
    monthly: null,
    balance: null,
    models: [],
    fetchedAtMs: ctx.nowMs,
    source: 'direct-api',
  };
  if (planLabel) {
    snapshot.planLabel = planLabel;
  }
  return snapshot;
}

/**
 * 解码 JWT payload 并尝试提取 ChatGPT Account ID
 */
export function extractJwtChatGptAccountId(token: string): string | undefined {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const jsonStr = Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(jsonStr) as Record<string, unknown>;
    const authClaim = asRecord(payload['https://api.openai.com/auth']);
    if (authClaim && typeof authClaim.chatgpt_account_id === 'string') {
      return authClaim.chatgpt_account_id;
    }
    if (typeof payload.chatgpt_account_id === 'string') {
      return payload.chatgpt_account_id;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function isJwtToken(token: string): boolean {
  const parts = token.trim().split('.');
  return parts.length === 3 && parts[0]!.startsWith('eyJ');
}

function inferModelGroupKey(modelId: string, label?: string): string | undefined {
  const combined = `${modelId} ${label ?? ''}`.toLowerCase();
  if (combined.includes('sonnet')) return 'Sonnet';
  if (combined.includes('opus')) return 'Opus';
  if (combined.includes('haiku')) return 'Haiku';
  if (combined.includes('argon')) return 'Argon';
  if (combined.includes('hydrogen')) return 'Hydrogen';
  if (combined.includes('claude')) return 'Claude';
  if (combined.includes('gemini') || combined.includes('google')) return 'Google';
  if (combined.includes('general')) return 'General';
  return undefined;
}

export const QUOTA_ADAPTERS: readonly QuotaAdapterSpec[] = [
  // 1. Kimi
  {
    id: 'kimi',
    displayName: 'Kimi',
    matchProviders: [
      'kimi',
      'kimi-coding',
      'kimi-code',
      'kimi-for-coding',
      'moonshot',
      'moonshot-cn',
    ],
    envKeys: ['KIMI_API_KEY'],
    async fetchSnapshot(ctx) {
      if (isMoonshotOpenPlatformTarget(ctx.provider, ctx.credential.baseUrl)) {
        const displayName = ctx.provider.trim().toLowerCase().startsWith('moonshot')
          ? 'Moonshot'
          : ctx.displayName;
        return makeApiKeyOnlySnapshot(
          ctx.provider,
          ctx.adapterId,
          displayName,
          ctx.nowMs
        );
      }

      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://api.kimi.com',
        '/coding/v1/usages'
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: buildBearerAuth(ctx.token) },
        },
        ctx
      );

      const data = asRecord(raw.data) ?? raw;
      const limitsArr = Array.isArray(data.limits) ? data.limits : [];
      const firstLimit = limitsArr.length > 0 ? asRecord(limitsArr[0]) : null;
      const firstDetail = firstLimit ? asRecord(firstLimit.detail) ?? firstLimit : null;
      const usageNode = asRecord(data.usage);

      const fiveHour = parseLimitRemainingWindow(firstDetail, '5h', '5h');
      const weekly = parseLimitRemainingWindow(usageNode, '7d', '7d');

      return {
        provider: ctx.provider,
        adapterId: ctx.adapterId,
        displayName: ctx.displayName,
        planLabel: 'Coding',
        kind: 'windows',
        status: fiveHour || weekly ? 'ok' : 'unavailable',
        fiveHour,
        weekly,
        monthly: null,
        balance: null,
        models: [],
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
    },
  },

  // 2. GLM
  {
    id: 'glm',
    displayName: 'GLM',
    matchProviders: ['glm', 'zhipu', 'zhipu-cn', 'bigmodel'],
    envKeys: ['GLM_API_KEY', 'ZHIPU_API_KEY'],
    async fetchSnapshot(ctx) {
      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://open.bigmodel.cn',
        '/api/monitor/usage/quota/limit'
      );
      const authHeader = ctx.token.trim();
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: authHeader },
        },
        ctx
      );
      return parseGlmStyleLimits(raw, ctx);
    },
  },

  // 3. Z.AI
  {
    id: 'zai',
    displayName: 'Z.AI',
    matchProviders: ['zai', 'z-ai'],
    envKeys: ['ZAI_API_KEY'],
    async fetchSnapshot(ctx) {
      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://api.z.ai',
        '/api/monitor/usage/quota/limit'
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: buildBearerAuth(ctx.token) },
        },
        ctx
      );
      return parseGlmStyleLimits(raw, ctx);
    },
  },

  // 4. MiniMax
  {
    id: 'minimax',
    displayName: 'MiniMax',
    matchProviders: ['minimax', 'minimax-cn', 'minimax_local', 'minimax-code'],
    envKeys: ['MINIMAX_API_KEY'],
    async fetchSnapshot(ctx) {
      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://api.minimaxi.com',
        '/v1/api/openplatform/coding_plan/remains'
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: buildBearerAuth(ctx.token) },
        },
        ctx
      );

      const data = asRecord(raw.data) ?? raw;
      const modelRemainsRaw = Array.isArray(data.model_remains)
        ? data.model_remains
        : Array.isArray(raw.model_remains)
          ? raw.model_remains
          : [];

      const models: ModelScopedQuota[] = [];
      let primaryFiveHour: QuotaWindow | null = null;
      let primaryWeekly: QuotaWindow | null = null;

      const parseModelItem = (item: Record<string, unknown>): ModelScopedQuota | null => {
        const modelName =
          typeof item.model_name === 'string' && item.model_name.trim()
            ? item.model_name.trim()
            : 'general';

        let fivePct = toNumber(item.current_interval_remaining_percent);
        if (fivePct === null) {
          const total = toNumber(item.current_interval_total_count);
          const remaining = toNumber(item.current_interval_usage_count);
          if (total !== null && total > 0 && remaining !== null) {
            fivePct = (remaining / total) * 100;
          }
        }

        let weeklyPct = toNumber(item.current_weekly_remaining_percent);
        if (weeklyPct === null) {
          const wTotal = toNumber(item.current_weekly_total_count);
          const wRem = toNumber(item.current_weekly_usage_count);
          if (wTotal !== null && wTotal > 0 && wRem !== null) {
            weeklyPct = (wRem / wTotal) * 100;
          }
        }

        const fiveWindow =
          fivePct !== null
            ? createQuotaWindow({
                id: '5h',
                label: '5h',
                remainingPercent: fivePct,
                resetsAtMs: normalizeTimestampMs(item.end_time),
              })
            : null;

        const weeklyWindow =
          weeklyPct !== null
            ? createQuotaWindow({
                id: '7d',
                label: '7d',
                remainingPercent: weeklyPct,
                resetsAtMs: normalizeTimestampMs(item.weekly_end_time),
              })
            : null;

        const primaryWindow = fiveWindow ?? weeklyWindow;
        if (!primaryWindow) return null;

        const groupKey = inferModelGroupKey(modelName);
        const scoped: ModelScopedQuota = {
          modelId: modelName,
          displayName: modelName,
          fiveHour: fiveWindow,
          weekly: weeklyWindow,
          primaryWindow,
        };
        if (groupKey) scoped.groupKey = groupKey;
        return scoped;
      };

      for (const rawItem of modelRemainsRaw) {
        const item = asRecord(rawItem);
        if (!item) continue;
        const parsed = parseModelItem(item);
        if (parsed) models.push(parsed);
      }

      const preferred =
        models.find((m) => m.modelId.toLowerCase() === 'general') ??
        models.find((m) => m.modelId.toUpperCase().includes('M2')) ??
        models[0];

      if (preferred) {
        primaryFiveHour = preferred.fiveHour ?? null;
        primaryWeekly = preferred.weekly ?? null;
      }

      return {
        provider: ctx.provider,
        adapterId: ctx.adapterId,
        displayName: ctx.displayName,
        planLabel: 'Coding',
        kind: 'windows',
        status: primaryFiveHour || primaryWeekly ? 'ok' : 'unavailable',
        fiveHour: primaryFiveHour,
        weekly: primaryWeekly,
        monthly: null,
        balance: null,
        models,
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
    },
  },

  // 5. DeepSeek
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    matchProviders: ['deepseek', 'deepseek-cn'],
    envKeys: ['DEEPSEEK_API_KEY'],
    async fetchSnapshot(ctx) {
      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://api.deepseek.com',
        '/user/balance'
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: buildBearerAuth(ctx.token) },
        },
        ctx
      );

      const data = asRecord(raw.data) ?? raw;
      const infosRaw = Array.isArray(data.balance_infos) ? data.balance_infos : [];
      const infos = infosRaw
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null);

      const validInfos = infos.filter(
        (i) => toNumber(i.total_balance ?? i.balance) !== null
      );
      const chosen =
        validInfos.find((i) => String(i.currency ?? '').toUpperCase() === 'CNY') ??
        validInfos.find((i) => String(i.currency ?? '').toUpperCase() === 'USD') ??
        validInfos[0] ??
        null;

      let balance: QuotaBalance | null = null;
      if (chosen) {
        const amount = toNumber(chosen.total_balance ?? chosen.balance)!;
        const rawCurrency =
          typeof chosen.currency === 'string' && chosen.currency.trim()
            ? chosen.currency.trim().toUpperCase()
            : 'CNY';
        const currency = rawCurrency;
        const symbol: '¥' | '$' | '' =
          currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : '';
        const formatted = symbol
          ? `${symbol}${amount.toFixed(2)}`
          : `${amount.toFixed(2)} ${currency}`;
        balance = {
          amount,
          currency,
          symbol,
          formatted,
          lowBalanceWarning: amount < 5,
        };
      }

      return {
        provider: ctx.provider,
        adapterId: ctx.adapterId,
        displayName: ctx.displayName,
        kind: 'balance',
        status: balance ? 'ok' : 'unavailable',
        fiveHour: null,
        weekly: null,
        monthly: null,
        balance,
        models: [],
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
    },
  },

  // 6. CommandCode
  {
    id: 'commandcode',
    displayName: 'CommandCode',
    matchProviders: ['commandcode', 'commandcodego'],
    envKeys: ['COMMANDCODE_API_KEY'],
    async fetchSnapshot(ctx) {
      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://api.commandcode.ai',
        '/alpha/billing/credits'
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: buildBearerAuth(ctx.token) },
        },
        ctx
      );

      const data = asRecord(raw.data) ?? raw;
      const windowLimits = asRecord(data.windowLimits);
      const parseWindow = (
        node: Record<string, unknown> | null,
        id: '5h' | '7d',
        label: string
      ): QuotaWindow | null => {
        if (!node) return null;
        const cap = toNumber(node.cap);
        if (cap === null || cap <= 0) return null;
        const used = toNumber(node.used);
        const remaining = toNumber(node.remaining);
        const remainingPercent =
          used !== null
            ? (1 - used / cap) * 100
            : remaining !== null
              ? (remaining / cap) * 100
              : null;
        if (remainingPercent === null) return null;
        return createQuotaWindow({
          id,
          label,
          remainingPercent,
          resetsAtMs: normalizeTimestampMs(node.resetAt),
        });
      };

      const fiveHour = parseWindow(
        windowLimits ? asRecord(windowLimits.fiveHour) : null,
        '5h',
        '5h'
      );
      const weekly = parseWindow(
        windowLimits ? asRecord(windowLimits.weekly) : null,
        '7d',
        '7d'
      );

      const creditsNode = asRecord(data.credits);
      let balance: QuotaBalance | null = null;
      if (creditsNode) {
        const monthlyCredits = toNumber(creditsNode.monthlyCredits);
        const purchasedCredits = toNumber(creditsNode.purchasedCredits);
        const freeCredits = toNumber(creditsNode.freeCredits);
        const hasComponent =
          monthlyCredits !== null ||
          purchasedCredits !== null ||
          freeCredits !== null;
        const total = hasComponent
          ? (monthlyCredits ?? 0) + (purchasedCredits ?? 0) + (freeCredits ?? 0)
          : toNumber(creditsNode.total ?? creditsNode.balance ?? creditsNode.remaining);
        if (total !== null) {
          balance = {
            amount: total,
            currency: 'USD',
            symbol: '$',
            formatted: `$${total.toFixed(2)}`,
            lowBalanceWarning: total < 5,
          };
        }
      }

      return {
        provider: ctx.provider,
        adapterId: ctx.adapterId,
        displayName: ctx.displayName,
        kind: 'hybrid',
        status: fiveHour || weekly || balance ? 'ok' : 'unavailable',
        fiveHour,
        weekly,
        monthly: null,
        balance,
        models: [],
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
    },
  },

  // 7. OpenCode GO
  {
    id: 'opencode-go',
    displayName: 'OpenCode',
    matchProviders: ['opencode-go', 'opencode', 'opencode-zen'],
    envKeys: ['OPENCODE_API_KEY'],
    async fetchSnapshot(ctx) {
      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://opencode.ai',
        '/zen/go/v1/usage'
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: buildBearerAuth(ctx.token) },
        },
        ctx
      );

      const data = asRecord(raw.data) ?? raw;
      const parseZenWindow = (
        node: Record<string, unknown> | null,
        id: '5h' | '7d' | 'monthly',
        label: string
      ): QuotaWindow | null => {
        if (!node) return null;
        const percent = toNumber(node.percent);
        if (percent === null) return null;
        const statusStr = typeof node.status === 'string' ? node.status.toLowerCase() : '';
        return createQuotaWindow({
          id,
          label,
          remainingPercent: 100 - percent,
          resetsAtMs: normalizeTimestampMs(node.resetsAt ?? node.resetAt),
          limitReached: statusStr === 'exhausted' || statusStr === 'limit_reached' || percent >= 100,
        });
      };

      const fiveHour = parseZenWindow(asRecord(data.rolling), '5h', '5h');
      const weekly = parseZenWindow(asRecord(data.weekly), '7d', '7d');
      const monthly = parseZenWindow(asRecord(data.monthly), 'monthly', '30d');

      return {
        provider: ctx.provider,
        adapterId: ctx.adapterId,
        displayName: ctx.displayName,
        planLabel: 'GO',
        kind: 'windows',
        status: fiveHour || weekly || monthly ? 'ok' : 'unavailable',
        fiveHour,
        weekly,
        monthly,
        balance: null,
        models: [],
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
    },
  },

  // 8. Anthropic (Claude OAuth vs API Key)
  {
    id: 'anthropic',
    displayName: 'Claude',
    matchProviders: ['anthropic', 'claude'],
    envKeys: ['ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
    async fetchSnapshot(ctx) {
      const token = ctx.token.trim();
      const isOAuthToken =
        Boolean(ctx.credential.isOAuth) || token.startsWith('sk-ant-oat');

      // 普通 sk-ant-api... API Key 不请求 /api/oauth/usage，直接优雅返回 api-key-only
      if (!isOAuthToken) {
        return makeApiKeyOnlySnapshot(
          ctx.provider,
          'anthropic-api-key',
          ctx.displayName,
          ctx.nowMs
        );
      }

      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://api.anthropic.com',
        '/api/oauth/usage'
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: {
            Authorization: buildBearerAuth(token),
            'anthropic-beta': 'oauth-2025-04-20',
          },
        },
        ctx
      );

      const parseUtilWindow = (
        node: Record<string, unknown> | null,
        id: '5h' | '7d',
        label: string
      ): QuotaWindow | null => {
        if (!node) return null;
        const util = toNumber(node.utilization);
        if (util === null) return null;
        const usedPct = Math.max(0, Math.min(100, util));
        return createQuotaWindow({
          id,
          label,
          remainingPercent: 100 - usedPct,
          resetsAtMs: normalizeTimestampMs(node.resets_at ?? node.resetsAt),
        });
      };

      const fiveHour = parseUtilWindow(asRecord(raw.five_hour), '5h', '5h');
      const weekly = parseUtilWindow(asRecord(raw.seven_day), '7d', '7d');
      const models: ModelScopedQuota[] = [];

      // 解析 seven_day_sonnet / seven_day_opus 等特定模型窗口
      const sonnetWeekly = parseUtilWindow(asRecord(raw.seven_day_sonnet), '7d', '7d');
      if (sonnetWeekly) {
        models.push({
          modelId: 'claude-sonnet',
          displayName: 'Sonnet',
          groupKey: 'Sonnet',
          fiveHour,
          weekly: sonnetWeekly,
          primaryWindow: sonnetWeekly,
          secondaryWindow: fiveHour,
        });
      }
      const opusWeekly = parseUtilWindow(asRecord(raw.seven_day_opus), '7d', '7d');
      if (opusWeekly) {
        models.push({
          modelId: 'claude-opus',
          displayName: 'Opus',
          groupKey: 'Opus',
          fiveHour,
          weekly: opusWeekly,
          primaryWindow: opusWeekly,
          secondaryWindow: fiveHour,
        });
      }

      // 解析 limits[] 分模型配额
      if (Array.isArray(raw.limits)) {
        for (const item of raw.limits) {
          const entry = asRecord(item);
          if (!entry) continue;
          const modelId =
            typeof entry.model === 'string'
              ? entry.model
              : typeof entry.modelId === 'string'
                ? entry.modelId
                : typeof entry.id === 'string'
                  ? entry.id
                  : '';
          if (!modelId) continue;
          const mFive = parseUtilWindow(asRecord(entry.five_hour), '5h', '5h');
          const mWeek =
            parseUtilWindow(asRecord(entry.seven_day), '7d', '7d') ??
            parseUtilWindow(entry, '7d', '7d');
          const primary = mFive ?? mWeek;
          if (!primary) continue;
          const groupKey = inferModelGroupKey(modelId, typeof entry.label === 'string' ? entry.label : undefined);
          const scoped: ModelScopedQuota = {
            modelId,
            displayName: typeof entry.label === 'string' ? entry.label : modelId,
            fiveHour: mFive ?? fiveHour,
            weekly: mWeek ?? weekly,
            primaryWindow: primary,
          };
          if (groupKey) scoped.groupKey = groupKey;
          models.push(scoped);
        }
      }

      return {
        provider: ctx.provider,
        adapterId: 'claude-oauth',
        displayName: ctx.displayName,
        kind: 'windows',
        status: fiveHour || weekly || models.length > 0 ? 'ok' : 'unavailable',
        fiveHour,
        weekly,
        monthly: null,
        balance: null,
        models,
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
    },
  },

  // 9. OpenAI Codex (JWT OAuth vs API Key)
  {
    id: 'openai-codex',
    displayName: 'Codex',
    matchProviders: ['openai-codex', 'codex', 'chatgpt'],
    envKeys: ['OPENAI_OAUTH_TOKEN', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY'],
    async fetchSnapshot(ctx) {
      const token = ctx.token.trim();
      const jwtAccountId = extractJwtChatGptAccountId(token);
      const accountId = ctx.credential.accountId || jwtAccountId;
      const isOAuth = Boolean(ctx.credential.isOAuth) || isJwtToken(token) || Boolean(jwtAccountId);

      if (!isOAuth) {
        return makeApiKeyOnlySnapshot(
          ctx.provider,
          'openai-api-key',
          ctx.displayName,
          ctx.nowMs
        );
      }

      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://chatgpt.com',
        '/backend-api/wham/usage',
        { openaiCodexFallback: true }
      );
      const headers: Record<string, string> = {
        Authorization: buildBearerAuth(token),
      };
      if (accountId) {
        headers['ChatGPT-Account-Id'] = accountId;
      }

      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers,
        },
        ctx
      );

      const rateLimit = asRecord(raw.rate_limit);
      const parseWhamWindow = (
        node: Record<string, unknown> | null,
        id: '5h' | '7d',
        label: string
      ): QuotaWindow | null => {
        if (!node) return null;
        const usedPct = toNumber(node.used_percent ?? node.usedPercent);
        const remPct = toNumber(node.remaining_percent ?? node.remainingPercent);
        const remainingPercent =
          remPct !== null ? remPct : usedPct !== null ? 100 - usedPct : null;
        if (remainingPercent === null) return null;
        return createQuotaWindow({
          id,
          label,
          remainingPercent,
          resetsAtMs: normalizeTimestampMs(node.reset_at ?? node.resets_at ?? node.resetAt),
          limitReached: Boolean(node.limit_reached ?? rateLimit?.limit_reached),
        });
      };

      const fiveHour = parseWhamWindow(
        rateLimit ? asRecord(rateLimit.primary_window) : null,
        '5h',
        '5h'
      );
      const weekly = parseWhamWindow(
        rateLimit ? asRecord(rateLimit.secondary_window) : null,
        '7d',
        '7d'
      );

      const creditsNode = asRecord(raw.credits);
      let balance: QuotaBalance | null = null;
      if (
        creditsNode &&
        creditsNode.has_credits !== false &&
        creditsNode.unlimited !== true
      ) {
        const amount = toNumber(creditsNode.balance);
        if (amount !== null && (creditsNode.has_credits === true || amount > 0)) {
          balance = {
            amount,
            currency: 'USD',
            symbol: '$',
            formatted: `$${amount.toFixed(2)}`,
            lowBalanceWarning: amount < 5,
          };
        }
      }

      const planType =
        typeof raw.plan_type === 'string' && raw.plan_type.trim()
          ? raw.plan_type.trim()
          : undefined;

      const snapshot: ProviderQuotaSnapshot = {
        provider: ctx.provider,
        adapterId: ctx.adapterId,
        displayName: ctx.displayName,
        kind: balance && (fiveHour || weekly) ? 'hybrid' : balance ? 'balance' : 'windows',
        status: fiveHour || weekly || balance ? 'ok' : 'unavailable',
        fiveHour,
        weekly,
        monthly: null,
        balance,
        models: [],
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
      if (planType) snapshot.planLabel = planType;
      return snapshot;
    },
  },

  // 10. GitHub Copilot
  {
    id: 'github-copilot',
    displayName: 'Copilot',
    matchProviders: ['github-copilot', 'copilot'],
    envKeys: ['GITHUB_COPILOT_TOKEN', 'COPILOT_GITHUB_TOKEN'],
    async fetchSnapshot(ctx) {
      const url = resolveQuotaEndpointUrl(
        ctx.credential.baseUrl,
        'https://api.github.com',
        '/copilot_internal/user',
        { copilotFallback: true }
      );
      const raw = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Authorization: buildBearerAuth(ctx.token) },
        },
        ctx
      );

      const resetMs = normalizeTimestampMs(raw.quota_reset_date ?? raw.quota_reset_date_utc);
      const snapshotsNode = asRecord(raw.quota_snapshots);
      const premiumNode = snapshotsNode ? asRecord(snapshotsNode.premium_interactions) : null;
      const pctRemaining = premiumNode
        ? toNumber(premiumNode.percent_remaining ?? premiumNode.remainingPercent)
        : toNumber(raw.percent_remaining);

      const monthly =
        pctRemaining !== null
          ? createQuotaWindow({
              id: 'monthly',
              label: '30d',
              remainingPercent: pctRemaining,
              resetsAtMs: resetMs,
            })
          : null;

      const planLabel =
        typeof raw.copilot_plan === 'string' && raw.copilot_plan.trim()
          ? raw.copilot_plan.trim()
          : undefined;

      const snapshot: ProviderQuotaSnapshot = {
        provider: ctx.provider,
        adapterId: ctx.adapterId,
        displayName: ctx.displayName,
        kind: 'windows',
        status: monthly ? 'ok' : 'unavailable',
        fiveHour: null,
        weekly: null,
        monthly,
        balance: null,
        models: [],
        fetchedAtMs: ctx.nowMs,
        source: 'direct-api',
      };
      if (planLabel) snapshot.planLabel = planLabel;
      return snapshot;
    },
  },
];

const ADAPTER_BY_PROVIDER = new Map<string, QuotaAdapterSpec>();
const ADAPTER_BY_ID = new Map<string, QuotaAdapterSpec>();

for (const adapter of QUOTA_ADAPTERS) {
  ADAPTER_BY_ID.set(adapter.id.toLowerCase(), adapter);
  for (const alias of adapter.matchProviders) {
    ADAPTER_BY_PROVIDER.set(alias.toLowerCase(), adapter);
  }
}

export function formatProviderDisplayName(provider: string): string {
  const clean = provider.trim().toLowerCase();
  const matched = ADAPTER_BY_PROVIDER.get(clean) ?? ADAPTER_BY_ID.get(clean);
  if (matched) return matched.displayName;
  const knownNames: Record<string, string> = {
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
    ollama: 'Ollama',
    vllm: 'vLLM',
    xai: 'xAI',
    siliconflow: 'SiliconFlow',
    google: 'Google',
    gemini: 'Gemini',
  };
  if (knownNames[clean]) return knownNames[clean]!;
  return provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : 'Unknown';
}

export function resolveQuotaAdapter(
  provider: string,
  providerOverrides?: Record<string, string>
): QuotaAdapterSpec | null {
  const key = provider.trim().toLowerCase();
  if (!key) return null;

  const overrideTarget =
    providerOverrides?.[provider] ??
    providerOverrides?.[key];

  if (overrideTarget) {
    const targetKey = overrideTarget.trim().toLowerCase();
    const byId = ADAPTER_BY_ID.get(targetKey) ?? ADAPTER_BY_PROVIDER.get(targetKey);
    if (byId) return byId;
  }

  return ADAPTER_BY_PROVIDER.get(key) ?? ADAPTER_BY_ID.get(key) ?? null;
}

export function resolveCredentialToken(
  credential: QuotaFetchCredential,
  adapter: QuotaAdapterSpec | null,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  if (credential.accessToken && credential.accessToken.trim()) {
    return credential.accessToken.trim();
  }
  if (credential.apiKey && credential.apiKey.trim()) {
    return credential.apiKey.trim();
  }
  if (credential.headers) {
    for (const [k, v] of Object.entries(credential.headers)) {
      if (k.toLowerCase() === 'authorization' && typeof v === 'string' && v.trim()) {
        return v.replace(/^Bearer\s+/i, '').trim();
      }
    }
  }
  if (adapter) {
    for (const envKey of adapter.envKeys) {
      const val = env[envKey];
      if (val && val.trim()) return val.trim();
    }
  }
  return undefined;
}

/**
 * 统一查询指定提供商的实时配额或余额快照
 */
export async function fetchProviderQuota(
  credential: QuotaFetchCredential,
  options: QuotaFetchOptions = {}
): Promise<ProviderQuotaSnapshot> {
  const nowMs = options.nowMs ?? Date.now();
  const timeoutMs = options.timeoutMs ?? 8000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const provider = credential.provider.trim() || 'unknown';
  const adapter = resolveQuotaAdapter(provider, options.providerOverrides);

  if (!adapter) {
    return makeApiKeyOnlySnapshot(
      provider,
      'api-key-fallback',
      formatProviderDisplayName(provider),
      nowMs
    );
  }

  const token = resolveCredentialToken(credential, adapter, options.env);
  if (!token) {
    return {
      provider,
      adapterId: adapter.id,
      displayName: adapter.displayName,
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

  try {
    return await adapter.fetchSnapshot({
      provider,
      adapterId: adapter.id,
      displayName: adapter.displayName,
      token,
      credential,
      fetchImpl,
      timeoutMs,
      nowMs,
    });
  } catch (err) {
    return {
      provider,
      adapterId: adapter.id,
      displayName: adapter.displayName,
      kind: 'windows',
      status: 'error',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: null,
      models: [],
      fetchedAtMs: nowMs,
      errorReason: sanitizeQuotaError(
        err,
        collectCredentialSecrets(credential, [token])
      ),
      source: 'direct-api',
    };
  }
}

function normalizeModelToken(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** 剥离 `provider/` 前缀（取最后一段）；输入需已 trim + lowercase */
function stripProviderPrefix(value: string): string {
  return value.includes('/') ? value.slice(value.lastIndexOf('/') + 1).trim() : value;
}

type ScopedWindowSlot = 'fiveHour' | 'weekly' | 'monthly';

function classifyWindowText(raw: unknown): ScopedWindowSlot | null {
  const text = normalizeModelToken(raw);
  if (!text) return null;
  if (
    /(?<![a-z0-9])5[\s_-]*h(?:ours?|rs?)?(?![a-z])|five[\s_-]?hours?/.test(text)
  ) {
    return 'fiveHour';
  }
  if (
    /week|(?<![a-z0-9])7[\s_-]*d(?:ays?)?(?![a-z])|seven[\s_-]?days?/.test(text)
  ) {
    return 'weekly';
  }
  if (/month|(?<![a-z0-9])30[\s_-]*d(?:ays?)?(?![a-z])/.test(text)) {
    return 'monthly';
  }
  return null;
}

/** 按窗口 id 优先、label 次之的语义，把 primary/secondary 窗口归入 5h / weekly 槽位 */
function classifyScopedWindows(model: ModelScopedQuota): {
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
} {
  const out: { fiveHour: QuotaWindow | null; weekly: QuotaWindow | null } = {
    fiveHour: null,
    weekly: null,
  };
  for (const win of [model.primaryWindow, model.secondaryWindow]) {
    if (!win || typeof win !== 'object') continue;
    const slot = classifyWindowText(win.id) ?? classifyWindowText(win.label);
    if ((slot === 'fiveHour' || slot === 'weekly') && !out[slot]) {
      out[slot] = win;
    }
  }
  return out;
}

/**
 * 当快照中有 models 分桶（如 Argon vs Hydrogen、Sonnet vs Opus、MiniMax 具体模型）时，
 * 优先匹配当前 activeModelId 对应的窗口
 */
export function matchModelQuotaForActiveModel(
  snapshot: ProviderQuotaSnapshot,
  activeModelId?: string
): {
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
  scopedLabel?: string;
} {
  const globalWindows = {
    fiveHour: snapshot.fiveHour,
    weekly: snapshot.weekly,
  };
  if (!activeModelId || snapshot.models.length === 0) {
    return globalWindows;
  }

  const cleanActive = activeModelId.trim().toLowerCase();
  const activeShort = stripProviderPrefix(cleanActive);
  // 空串会让 'any'.includes('') 恒真，必须直接回退全局窗口
  if (!cleanActive || !activeShort) {
    return globalWindows;
  }

  const normalized = snapshot.models.map((m) => {
    const id = normalizeModelToken(m.modelId);
    return {
      m,
      id,
      idShort: stripProviderPrefix(id),
      name: normalizeModelToken(m.displayName),
      group: normalizeModelToken(m.groupKey),
    };
  });

  // 1. 精确匹配 modelId（含剥离 provider/ 前缀后）或 displayName
  let matched = normalized.find(
    (n) =>
      (n.id.length > 0 && (n.id === cleanActive || n.id === activeShort)) ||
      (n.idShort.length > 0 && n.idShort === activeShort) ||
      (n.name.length > 0 && (n.name === cleanActive || n.name === activeShort))
  )?.m;

  // 2. 子串包含匹配（如 claude-sonnet-4-5 匹配 sonnet / MiniMax-M2.5 匹配 M2.5）
  if (!matched) {
    matched = normalized.find((n) => {
      for (const candidate of [n.id, n.idShort]) {
        if (
          candidate.length > 0 &&
          (activeShort.includes(candidate) || candidate.includes(activeShort))
        ) {
          return true;
        }
      }
      return n.group.length > 0 && activeShort.includes(n.group);
    })?.m;
  }

  // 3. 家族关键字匹配（Sonnet / Opus / Haiku / Argon / Hydrogen / General）
  if (!matched) {
    const activeGroup = inferModelGroupKey(activeShort)?.toLowerCase();
    if (activeGroup) {
      matched = normalized.find((n) => n.group === activeGroup)?.m;
    }
  }

  if (!matched) {
    return globalWindows;
  }

  // 桶缺 fiveHour / weekly 时，按 primaryWindow / secondaryWindow 的 id/label 语义回填
  const backfilled = classifyScopedWindows(matched);
  const result: {
    fiveHour: QuotaWindow | null;
    weekly: QuotaWindow | null;
    scopedLabel?: string;
  } = {
    fiveHour: matched.fiveHour ?? backfilled.fiveHour ?? snapshot.fiveHour,
    weekly: matched.weekly ?? backfilled.weekly ?? snapshot.weekly,
  };
  const label = matched.groupKey?.trim() || matched.displayName?.trim();
  if (label) {
    result.scopedLabel = label;
  }
  return result;
}
