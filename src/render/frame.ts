import type { HudConfig } from '../config/types.ts';
import type { HostKind } from '../host/sdk-types.ts';
import { dim } from './colors.ts';

export interface RenderQuotaWindow {
  id: string;
  label: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAtMs: number | null;
  limitReached?: boolean;
}

export interface RenderQuotaBalance {
  amount: number;
  currency: 'CNY' | 'USD' | 'credits' | string;
  symbol: string;
  formatted: string;
  lowBalanceWarning?: boolean;
}

export interface RenderModelScopedQuota {
  modelId: string;
  displayName: string;
  groupKey?: string;
  fiveHour?: RenderQuotaWindow | null;
  weekly?: RenderQuotaWindow | null;
  primaryWindow: RenderQuotaWindow;
}

export interface RenderProviderQuota {
  provider: string;
  adapterId?: string;
  displayName: string;
  planLabel?: string;
  kind: 'windows' | 'balance' | 'hybrid' | 'api-key-only';
  status: 'ok' | 'loading' | 'unavailable' | 'unconfigured' | 'api-key-only' | 'error';
  fiveHour: RenderQuotaWindow | null;
  weekly: RenderQuotaWindow | null;
  monthly: RenderQuotaWindow | null;
  balance: RenderQuotaBalance | null;
  models: RenderModelScopedQuota[];
  fetchedAtMs: number;
  errorReason?: string;
}

export interface RenderGitStatus {
  isRepo: boolean;
  branch: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  modified: number;
  added: number;
  deleted: number;
  untracked: number;
  remoteUrl: string | null;
  worktree?: boolean;
}

export interface RenderJjStatus {
  isRepo: boolean;
  changeId: string | null;
  bookmarks: string[];
  dirty: boolean;
  conflict: boolean;
}

export interface RenderToolItem {
  id: string;
  name: string;
  target?: string;
  status: 'running' | 'completed' | 'error';
  count: number;
}

export interface RenderAgentItem {
  id: string;
  name: string;
  model?: string;
  effort?: string;
  description?: string;
  status: 'running' | 'completed' | 'error';
  elapsedMs: number;
}

export interface HudRenderFrame {
  now: number;
  width: number | null;
  unicode: boolean;
  sep: string;
  barWidth: number;
  hostKind: HostKind;
  runtimeVersion?: string;
  config: HudConfig;
  model: {
    id: string;
    displayName: string;
    provider: string;
    effortLevel: string | null;
  };
  project: {
    cwd: string;
    sessionName: string | null;
    durationMs: number;
  };
  git: RenderGitStatus | null;
  jj: RenderJjStatus | null;
  context: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
  quota: {
    active: RenderProviderQuota | null;
    all: RenderProviderQuota[];
  };
  metrics: {
    totalCostUsd: number;
    dailyCostUsd?: number;
    speedTokPerSec: number | null;
    cacheHitRate: number | null;
    promptCache: { warm: boolean; expiresAtMs?: number; ttl?: string } | null;
    sessionTokens: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
      turns: number;
    };
    compactions: number;
    ram: { usedBytes: number; totalBytes: number; percent: number } | null;
    envCounts: {
      rules: number;
      rulesLabel?: string;
      mcp: number;
      mcpErrors: string[];
      extensions: number;
      skills: number;
    };
    tools: RenderToolItem[];
    agents: RenderAgentItem[];
    todos: { completed: number; total: number; currentTask?: string } | null;
    activeSkills: string[];
    extensionStatuses: Array<{ key: string; text: string }>;
  };
}

export type CreateRenderFrameInput = Omit<HudRenderFrame, 'unicode' | 'sep' | 'barWidth'> &
  Partial<Pick<HudRenderFrame, 'unicode' | 'sep' | 'barWidth'>>;

export function resolveUnicodeSupport(mode: 'auto' | boolean): boolean {
  if (typeof mode === 'boolean') {
    return mode;
  }
  if ((process.env.PI_HUD_ASCII ?? process.env.PI_HUB_ASCII) === '1') {
    return false;
  }
  const locale = (
    process.env.LC_ALL ||
    process.env.LC_CTYPE ||
    process.env.LANG ||
    ''
  )
    .trim()
    .toUpperCase();
  if (locale === 'C' || locale === 'POSIX') {
    return false;
  }
  const term = (process.env.TERM ?? '').toLowerCase();
  if (term === 'linux') {
    return false;
  }
  return true;
}

export function createRenderFrame(input: CreateRenderFrameInput): HudRenderFrame {
  const unicode = input.unicode ?? resolveUnicodeSupport(input.config.display.unicode);
  const sepChar = unicode ? '│' : '|';
  const sep = input.sep ?? (input.config.showSeparators ? ` ${dim(sepChar)} ` : '  ');
  const barWidth = input.barWidth ?? 10;

  return {
    ...input,
    unicode,
    sep,
    barWidth,
  };
}
