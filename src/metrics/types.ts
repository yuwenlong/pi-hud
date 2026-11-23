export type InputScope = 'exclusive' | 'inclusive';

export type ThinkingLevel =
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'auto'
  | 'off';

export interface TokenBucket {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  turns: number;
  costUsd: number;
}

export interface ModelInfoSnapshot {
  provider: string;
  modelId: string;
  modelKey: string; // "${provider}/${modelId}"
  displayName: string;
  reasoning: boolean;
  thinkingLevel: ThinkingLevel | null;
}

export interface ContextUsageSnapshot {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
}

export interface CacheWarmthSnapshot {
  lastCacheReplyAtMs: number | null;
  expiresAtMs: number | null;
  remainingSeconds: number | null;
  isWarm: boolean;
}

export type ActivityStatus = 'running' | 'completed' | 'error';

export type ActivitySymbol = '◐' | '✓' | '✗';

export interface ToolActivityItem {
  id: string;
  name: string;
  targetSummary?: string;
  status: ActivityStatus;
  symbol: ActivitySymbol;
  count: number;
  startedAtMs: number;
  endedAtMs?: number;
  elapsedMs?: number;
}

export interface AgentActivityItem {
  id: string;
  name: string;
  role?: string;
  model?: string;
  thinkingLevel?: string;
  taskSummary?: string;
  status: ActivityStatus;
  symbol: ActivitySymbol;
  startedAtMs: number;
  endedAtMs?: number;
  elapsedMs: number;
}

export interface TodoSnapshot {
  completed: number;
  total: number;
  currentTask: string | null;
}

export interface EnvironmentCounts {
  rulesCount: number;        // AGENTS.md / CLAUDE.md / GEMINI.md 数量
  mcpServersCount: number;   // MCP server 数量
  mcpErrorCount: number;     // MCP 错误数量
  extensionsCount: number;   // Extensions 数量
}

export interface SystemMemorySnapshot {
  usedBytes: number;
  totalBytes: number;
  availableBytes: number;
  usedPercent: number;
  usedFormatted: string;
  totalFormatted: string;
}

export interface SpeedSnapshot {
  isStreaming: boolean;
  currentTokPerSec: number | null;
  lastTurnTokPerSec: number | null;
  rollingTokPerSec: number | null;
}

export interface MetricsSnapshot {
  model: ModelInfoSnapshot;
  context: ContextUsageSnapshot;
  sessionTokens: TokenBucket;
  activeModelTokens: TokenBucket;
  activeModelInputScope: InputScope | undefined;
  activeModelCacheHitRate: number | null;
  cacheWarmth: CacheWarmthSnapshot;
  speed: SpeedSnapshot;
  activeTools: ToolActivityItem[];
  recentTools: ToolActivityItem[];
  toolCounts: Record<string, number>;
  activeAgents: AgentActivityItem[];
  recentAgents: AgentActivityItem[];
  todos: TodoSnapshot;
  skills: string[];
  compactions: number;
  environment: EnvironmentCounts;
  memory: SystemMemorySnapshot;
  sessionStartedAtMs: number;
}
