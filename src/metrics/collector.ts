import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildModelBucketKey,
  createEmptyTokenBucket,
  ModelTokenBucketStore,
} from './input-scope.ts';
import { SpeedTracker } from './speed.ts';
import type {
  ActivityStatus,
  ActivitySymbol,
  AgentActivityItem,
  CacheWarmthSnapshot,
  ContextUsageSnapshot,
  EnvironmentCounts,
  MetricsSnapshot,
  ModelInfoSnapshot,
  SystemMemorySnapshot,
  ThinkingLevel,
  TodoSnapshot,
  TokenBucket,
  ToolActivityItem,
} from './types.ts';

const PROMPT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟温热倒计时
const MAX_RECENT_TOOLS = 8;
const MAX_RECENT_AGENTS = 6;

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

function statusToSymbol(status: ActivityStatus): ActivitySymbol {
  if (status === 'running') return '◐';
  if (status === 'error') return '✗';
  return '✓';
}

function formatBytesGiB(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024);
  return gib >= 10 ? `${gib.toFixed(1)}G` : `${gib.toFixed(2)}G`;
}

/**
 * 解析 Linux /proc/meminfo 的 MemTotal 与 MemAvailable（避免把 page cache 误算为已用内存）
 */
export function parseProcMeminfo(
  content: string
): { totalBytes: number; availableBytes: number } | null {
  let memTotalKb: number | null = null;
  let memAvailableKb: number | null = null;
  let memFreeKb: number | null = null;
  let buffersKb = 0;
  let cachedKb = 0;

  for (const line of content.split('\n')) {
    const match = /^([A-Za-z_()]+):\s+(\d+)/.exec(line.trim());
    if (!match) continue;
    const key = match[1];
    const val = Number(match[2]);
    if (!Number.isFinite(val)) continue;

    if (key === 'MemTotal') memTotalKb = val;
    else if (key === 'MemAvailable') memAvailableKb = val;
    else if (key === 'MemFree') memFreeKb = val;
    else if (key === 'Buffers') buffersKb = val;
    else if (key === 'Cached') cachedKb = val;
  }

  if (memTotalKb === null || memTotalKb <= 0) return null;
  const availableKb =
    memAvailableKb !== null
      ? memAvailableKb
      : memFreeKb !== null
        ? memFreeKb + buffersKb + cachedKb
        : null;

  if (availableKb === null) return null;
  return {
    totalBytes: memTotalKb * 1024,
    availableBytes: Math.min(memTotalKb * 1024, Math.max(0, availableKb * 1024)),
  };
}

/**
 * 获取系统内存占用（Linux/WSL 优先读取 /proc/meminfo MemAvailable，macOS/Windows 降级至 os.totalmem/freemem）
 */
export function getSystemMemoryUsage(
  procMeminfoPath = '/proc/meminfo'
): SystemMemorySnapshot {
  let totalBytes = os.totalmem();
  let availableBytes = os.freemem();

  try {
    if (fs.existsSync(procMeminfoPath)) {
      const raw = fs.readFileSync(procMeminfoPath, 'utf8');
      const parsed = parseProcMeminfo(raw);
      if (parsed && parsed.totalBytes > 0) {
        totalBytes = parsed.totalBytes;
        availableBytes = parsed.availableBytes;
      }
    }
  } catch {
    // fallback to os.totalmem() and os.freemem()
  }

  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent =
    totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;

  return {
    usedBytes,
    totalBytes,
    availableBytes,
    usedPercent,
    usedFormatted: formatBytesGiB(usedBytes),
    totalFormatted: formatBytesGiB(totalBytes),
  };
}

function normalizeThinkingLevel(raw: unknown): ThinkingLevel | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  const valid: ThinkingLevel[] = [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'auto',
    'off',
  ];
  return valid.includes(clean as ThinkingLevel) ? (clean as ThinkingLevel) : null;
}

function summarizeToolTarget(toolName: string, args: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined;
  const pathCandidate =
    args.path ??
    args.file_path ??
    args.filePath ??
    args.Path ??
    args.target_file ??
    args.pattern ??
    args.command ??
    args.CommandLine ??
    args.url ??
    args.query;

  if (typeof pathCandidate === 'string' && pathCandidate.trim()) {
    const trimmed = pathCandidate.trim();
    if (toolName.toLowerCase().includes('bash') || toolName.toLowerCase().includes('command')) {
      return trimmed.length > 36 ? `${trimmed.slice(0, 33)}...` : trimmed;
    }
    return path.basename(trimmed) || trimmed;
  }
  return undefined;
}

function extractSkillNameFromPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  const match = /\/skills\/([^/]+)\/SKILL\.md$/i.exec(normalized);
  if (match && match[1]) {
    return match[1];
  }
  return null;
}

export class MetricsCollector {
  private model: ModelInfoSnapshot = {
    provider: 'unknown',
    modelId: 'unknown',
    modelKey: 'unknown/unknown',
    displayName: 'Unknown',
    reasoning: false,
    thinkingLevel: null,
  };

  private context: ContextUsageSnapshot = {
    tokens: null,
    contextWindow: null,
    percent: null,
  };

  private sessionTokens: TokenBucket = createEmptyTokenBucket();
  private readonly modelBuckets = new ModelTokenBucketStore();
  private readonly speedTracker = new SpeedTracker();
  private lastCacheReplyAtMs: number | null = null;

  private readonly activeTools = new Map<string, ToolActivityItem>();
  private readonly recentTools: ToolActivityItem[] = [];
  private readonly toolCounts = new Map<string, number>();

  private readonly activeAgents = new Map<string, AgentActivityItem>();
  private readonly recentAgents: AgentActivityItem[] = [];

  private todos: TodoSnapshot = {
    completed: 0,
    total: 0,
    currentTask: null,
  };

  private readonly skills = new Set<string>();
  private compactions = 0;

  private environment: EnvironmentCounts = {
    rulesCount: 0,
    mcpServersCount: 0,
    mcpErrorCount: 0,
    extensionsCount: 0,
  };

  private sessionStartedAtMs = Date.now();
  private lastMemSnapshot: { atMs: number; snapshot: SystemMemorySnapshot } | null = null;

  /**
   * 更新当前活跃模型与 Thinking/Effort Level
   */
  public setModel(params: {
    provider?: string;
    modelId?: string;
    displayName?: string;
    reasoning?: boolean;
    thinkingLevel?: ThinkingLevel | string | null;
  }): void {
    const provider = (params.provider ?? this.model.provider).trim() || 'unknown';
    const modelId = (params.modelId ?? this.model.modelId).trim() || 'unknown';
    const modelKey = buildModelBucketKey(provider, modelId);
    const displayName =
      params.displayName?.trim() ||
      (modelId !== 'unknown' ? modelId : this.model.displayName);
    const reasoning =
      params.reasoning !== undefined ? Boolean(params.reasoning) : this.model.reasoning;
    const thinkingLevel =
      params.thinkingLevel !== undefined
        ? normalizeThinkingLevel(params.thinkingLevel)
        : this.model.thinkingLevel;

    this.model = {
      provider,
      modelId,
      modelKey,
      displayName,
      reasoning,
      thinkingLevel,
    };
  }

  public setThinkingLevel(level: ThinkingLevel | string | null): void {
    this.model = {
      ...this.model,
      thinkingLevel: normalizeThinkingLevel(level),
    };
  }

  /**
   * 更新 Context 占用（安全处理 pi compaction 后 tokens: null, percent: null 的情况）
   */
  public setContextUsage(
    usage:
      | {
          tokens?: number | null;
          contextWindow?: number | null;
          percent?: number | null;
        }
      | null
      | undefined
  ): void {
    if (!usage) {
      this.context = {
        tokens: null,
        contextWindow: this.context.contextWindow,
        percent: null,
      };
      return;
    }

    const tokens =
      typeof usage.tokens === 'number' && Number.isFinite(usage.tokens)
        ? usage.tokens
        : null;
    const contextWindow =
      typeof usage.contextWindow === 'number' && Number.isFinite(usage.contextWindow)
        ? usage.contextWindow
        : this.context.contextWindow;

    let percent: number | null =
      typeof usage.percent === 'number' && Number.isFinite(usage.percent)
        ? usage.percent
        : null;

    if (percent === null && tokens !== null && contextWindow !== null && contextWindow > 0) {
      percent = Math.min(100, Math.max(0, (tokens / contextWindow) * 100));
    }

    this.context = {
      tokens,
      contextWindow,
      percent,
    };
  }

  /**
   * 记录一轮 assistant 回复的 Token 与 Cost 消耗
   */
  public recordUsage(
    params: {
      provider?: string;
      modelId?: string;
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
      costUsd?: number;
      timestampMs?: number;
      incrementTurn?: boolean;
    }
  ): void {
    const provider = params.provider?.trim() || this.model.provider;
    const modelId = params.modelId?.trim() || this.model.modelId;
    const modelKey = buildModelBucketKey(provider, modelId);

    const input = Math.max(0, params.input ?? 0);
    const output = Math.max(0, params.output ?? 0);
    const cacheRead = Math.max(0, params.cacheRead ?? 0);
    const cacheWrite = Math.max(0, params.cacheWrite ?? 0);
    const total =
      params.total !== undefined && params.total > 0
        ? params.total
        : input + output + cacheRead + cacheWrite;
    const costUsd = Math.max(0, params.costUsd ?? 0);

    this.sessionTokens.input += input;
    this.sessionTokens.output += output;
    this.sessionTokens.cacheRead += cacheRead;
    this.sessionTokens.cacheWrite += cacheWrite;
    this.sessionTokens.total += total;
    this.sessionTokens.costUsd += costUsd;
    if (params.incrementTurn !== false) {
      this.sessionTokens.turns += 1;
    }

    const bucketParams: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
      costUsd: number;
      incrementTurn?: boolean;
    } = {
      input,
      output,
      cacheRead,
      cacheWrite,
      total,
      costUsd,
    };
    if (params.incrementTurn !== undefined) {
      bucketParams.incrementTurn = params.incrementTurn;
    }
    this.modelBuckets.addUsage(modelKey, bucketParams);

    if (cacheRead > 0 || cacheWrite > 0) {
      const ts = params.timestampMs ?? Date.now();
      if (this.lastCacheReplyAtMs === null || ts > this.lastCacheReplyAtMs) {
        this.lastCacheReplyAtMs = ts;
      }
    }
  }

  public onStreamStart(nowMs = Date.now()): void {
    this.speedTracker.onStreamStart(nowMs);
  }

  public onStreamUpdate(
    params: {
      outputTokens?: number;
      deltaTokens?: number;
      deltaText?: string;
      totalTextLength?: number;
    },
    nowMs = Date.now()
  ): void {
    this.speedTracker.onStreamUpdate(params, nowMs);
  }

  public onStreamEnd(
    params: { outputTokens?: number; durationMs?: number } = {},
    nowMs = Date.now()
  ): void {
    this.speedTracker.onTurnEnd(params, nowMs);
  }

  /**
   * 记录工具调用开始（自动识别 subagent / todo / skill 激活）
   */
  public onToolStart(params: {
    toolCallId: string;
    toolName: string;
    args?: unknown;
    parentToolCallId?: string;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const toolName = params.toolName.trim() || 'tool';
    const argsRec = asRecord(params.args);

    // 累计工具调用次数
    this.toolCounts.set(toolName, (this.toolCounts.get(toolName) ?? 0) + 1);

    // 检测是否为 Todo 更新工具
    this.inspectTodoArgs(toolName, argsRec);

    // 检测是否为 Skill 读取或调用
    this.inspectSkillArgs(toolName, argsRec);

    // 检测是否为 Subagent / Task 派生调用
    if (this.isSubagentTool(toolName, argsRec)) {
      this.onSubagentStart({
        id: params.toolCallId,
        toolName,
        args: argsRec,
        nowMs,
      });
      return;
    }

    const targetSummary = summarizeToolTarget(toolName, argsRec);
    const item: ToolActivityItem = {
      id: params.toolCallId,
      name: toolName,
      status: 'running',
      symbol: '◐',
      count: this.toolCounts.get(toolName) ?? 1,
      startedAtMs: nowMs,
    };
    if (targetSummary) item.targetSummary = targetSummary;

    this.activeTools.set(params.toolCallId, item);
  }

  /**
   * 记录工具调用结束（仅当存在对应活跃工具/子代理时移入最近记录，防止双事件重复计数）
   */
  public onToolEnd(params: {
    toolCallId: string;
    toolName?: string;
    isError?: boolean;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const status: ActivityStatus = params.isError ? 'error' : 'completed';
    const cleanId = params.toolCallId.trim();

    if (cleanId && this.activeAgents.has(cleanId)) {
      this.onSubagentEnd({
        id: cleanId,
        status,
        nowMs,
      });
      return;
    }

    let matchedId: string | undefined =
      cleanId && this.activeTools.has(cleanId) ? cleanId : undefined;

    if (!matchedId && !cleanId) {
      const cleanName = params.toolName?.trim();
      if (cleanName) {
        const toolEntries = Array.from(this.activeTools.entries());
        for (let i = toolEntries.length - 1; i >= 0; i -= 1) {
          const [id, item] = toolEntries[i]!;
          if (item.name === cleanName) {
            matchedId = id;
            break;
          }
        }
        if (!matchedId && this.activeAgents.size > 0) {
          const agentEntries = Array.from(this.activeAgents.entries());
          for (let i = agentEntries.length - 1; i >= 0; i -= 1) {
            const [id, agent] = agentEntries[i]!;
            if (
              agent.name === cleanName ||
              agent.role === cleanName ||
              this.isSubagentTool(cleanName, null)
            ) {
              this.onSubagentEnd({ id, status, nowMs });
              return;
            }
          }
        }
      } else if (this.activeTools.size === 1) {
        matchedId = this.activeTools.keys().next().value;
      }
    }

    if (!matchedId) {
      return;
    }

    const existing = this.activeTools.get(matchedId)!;
    this.activeTools.delete(matchedId);

    const completedItem: ToolActivityItem = {
      id: matchedId,
      name: existing.name,
      ...(existing.targetSummary ? { targetSummary: existing.targetSummary } : {}),
      status,
      symbol: statusToSymbol(status),
      count: this.toolCounts.get(existing.name) ?? existing.count,
      startedAtMs: existing.startedAtMs,
      endedAtMs: nowMs,
      elapsedMs: Math.max(0, nowMs - existing.startedAtMs),
    };

    this.recentTools.unshift(completedItem);
    if (this.recentTools.length > MAX_RECENT_TOOLS) {
      this.recentTools.length = MAX_RECENT_TOOLS;
    }
  }

  /**
   * 记录 Subagent 启动（兼容 pi subagent 工具与 omp before_subagent_spawn / task 工具）
   */
  public onSubagentStart(params: {
    id: string;
    name?: string;
    role?: string;
    model?: string;
    thinkingLevel?: string;
    taskSummary?: string;
    toolName?: string;
    args?: Record<string, unknown> | null;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const args = params.args ?? null;

    const role =
      params.role ??
      (typeof args?.role === 'string'
        ? args.role
        : typeof args?.agent === 'string'
          ? args.agent
          : typeof args?.subagent_type === 'string'
            ? args.subagent_type
            : undefined);

    const name =
      params.name ??
      role ??
      (typeof args?.name === 'string' ? args.name : params.toolName ?? 'subagent');

    const model =
      params.model ??
      (typeof args?.model === 'string' ? args.model : undefined);

    const thinkingLevel =
      params.thinkingLevel ??
      (typeof args?.thinkingLevel === 'string'
        ? args.thinkingLevel
        : typeof args?.effort === 'string'
          ? args.effort
          : undefined);

    const rawTask =
      params.taskSummary ??
      (typeof args?.description === 'string'
        ? args.description
        : typeof args?.task === 'string'
          ? args.task
          : typeof args?.prompt === 'string'
            ? args.prompt
            : undefined);

    const taskSummary =
      rawTask && rawTask.trim()
        ? rawTask.trim().length > 48
          ? `${rawTask.trim().slice(0, 45)}...`
          : rawTask.trim()
        : undefined;

    const agentItem: AgentActivityItem = {
      id: params.id,
      name,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(taskSummary ? { taskSummary } : {}),
      status: 'running',
      symbol: '◐',
      startedAtMs: nowMs,
      elapsedMs: 0,
    };

    this.activeAgents.set(params.id, agentItem);
  }

  public onSubagentEnd(params: {
    id: string;
    name?: string;
    role?: string;
    status?: ActivityStatus;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const cleanId = params.id.trim();
    let targetId: string | undefined =
      cleanId && this.activeAgents.has(cleanId) ? cleanId : undefined;

    if (!targetId && !cleanId && this.activeAgents.size > 0) {
      const matchKey = (params.role ?? params.name)?.trim();
      const entries = Array.from(this.activeAgents.entries());
      if (matchKey) {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const [id, item] = entries[i]!;
          if (item.name === matchKey || item.role === matchKey) {
            targetId = id;
            break;
          }
        }
      }
      if (!targetId && entries.length === 1) {
        targetId = entries[0]![0];
      }
    }

    if (!targetId) return;
    const existing = this.activeAgents.get(targetId);
    if (!existing) return;

    this.activeAgents.delete(targetId);
    const status = params.status ?? 'completed';
    const finished: AgentActivityItem = {
      ...existing,
      status,
      symbol: statusToSymbol(status),
      endedAtMs: nowMs,
      elapsedMs: Math.max(0, nowMs - existing.startedAtMs),
    };

    this.recentAgents.unshift(finished);
    if (this.recentAgents.length > MAX_RECENT_AGENTS) {
      this.recentAgents.length = MAX_RECENT_AGENTS;
    }
  }

  public onCompaction(): void {
    this.compactions += 1;
    // Compaction 后清理失效的上下文 token 计数，等待下一次更新
    this.context = {
      tokens: null,
      contextWindow: this.context.contextWindow,
      percent: null,
    };
  }

  public setEnvironmentCounts(counts: Partial<EnvironmentCounts>): void {
    this.environment = {
      rulesCount: counts.rulesCount ?? this.environment.rulesCount,
      mcpServersCount: counts.mcpServersCount ?? this.environment.mcpServersCount,
      mcpErrorCount: counts.mcpErrorCount ?? this.environment.mcpErrorCount,
      extensionsCount: counts.extensionsCount ?? this.environment.extensionsCount,
    };
  }

  public addSkill(skillName: string): void {
    const clean = skillName.trim();
    if (clean) {
      this.skills.add(clean);
    }
  }

  public setTodos(todos: TodoSnapshot): void {
    this.todos = { ...todos };
  }

  /**
   * 获取系统内存快照（带 2s 轻量缓存避免高频读取 /proc/meminfo）
   */
  public getMemoryUsage(nowMs = Date.now()): SystemMemorySnapshot {
    if (this.lastMemSnapshot && nowMs - this.lastMemSnapshot.atMs < 2_000) {
      return this.lastMemSnapshot.snapshot;
    }
    const snapshot = getSystemMemoryUsage();
    this.lastMemSnapshot = { atMs: nowMs, snapshot };
    return snapshot;
  }

  /**
   * 获取 Prompt Cache 5 分钟温热倒计时快照
   */
  public getCacheWarmth(nowMs = Date.now()): CacheWarmthSnapshot {
    if (this.lastCacheReplyAtMs === null) {
      return {
        lastCacheReplyAtMs: null,
        expiresAtMs: null,
        remainingSeconds: null,
        isWarm: false,
      };
    }

    const expiresAtMs = this.lastCacheReplyAtMs + PROMPT_CACHE_TTL_MS;
    const remainingMs = expiresAtMs - nowMs;
    if (remainingMs <= 0) {
      return {
        lastCacheReplyAtMs: this.lastCacheReplyAtMs,
        expiresAtMs,
        remainingSeconds: 0,
        isWarm: false,
      };
    }

    return {
      lastCacheReplyAtMs: this.lastCacheReplyAtMs,
      expiresAtMs,
      remainingSeconds: Math.ceil(remainingMs / 1000),
      isWarm: true,
    };
  }

  /**
   * 在 session_start / session_switch 时从宿主 sessionManager.getEntries()
   * 恢复历史轮次的 token、cost、compactions、model、thinkingLevel 和 todos
   */
  public reconstructFromSessionEntries(entries: unknown[]): void {
    this.reset();
    if (!Array.isArray(entries)) return;

    for (const rawEntry of entries) {
      const entry = asRecord(rawEntry);
      if (!entry) continue;

      const entryType = typeof entry.type === 'string' ? entry.type : '';
      const entryTs =
        toNumber(entry.timestamp) ??
        (typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : null);

      if (entryType === 'compaction') {
        this.compactions += 1;
        continue;
      }

      if (entryType === 'model_change') {
        const provider = typeof entry.provider === 'string' ? entry.provider : undefined;
        const modelId = typeof entry.modelId === 'string' ? entry.modelId : undefined;
        const payload: { provider?: string; modelId?: string } = {};
        if (provider) payload.provider = provider;
        if (modelId) payload.modelId = modelId;
        this.setModel(payload);
        continue;
      }

      if (entryType === 'thinking_level_change') {
        if (typeof entry.thinkingLevel === 'string') {
          this.setThinkingLevel(entry.thinkingLevel);
        }
        continue;
      }

      // 处理 message entry (可能是 { type: 'message', message: {...} } 或直接是 message 对象)
      const msg = asRecord(entry.message) ?? entry;
      const role = typeof msg.role === 'string' ? msg.role : entryType;

      if (role === 'assistant') {
        const provider =
          typeof msg.provider === 'string'
            ? msg.provider
            : typeof entry.provider === 'string'
              ? entry.provider
              : this.model.provider;
        const modelId =
          typeof msg.model === 'string'
            ? msg.model
            : typeof msg.modelId === 'string'
              ? msg.modelId
              : typeof entry.modelId === 'string'
                ? entry.modelId
                : this.model.modelId;

        if (provider && modelId && (provider !== 'unknown' || modelId !== 'unknown')) {
          this.setModel({ provider, modelId });
        }

        const usage = asRecord(msg.usage);
        if (usage) {
          const input = toNumber(usage.input ?? usage.inputTokens ?? usage.prompt_tokens) ?? 0;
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
          const total = toNumber(usage.totalTokens ?? usage.total ?? usage.total_tokens);

          const costNode = asRecord(usage.cost);
          const costUsd =
            toNumber(costNode?.total ?? usage.costUsd ?? usage.cost) ?? 0;

          const msgTs =
            toNumber(msg.timestamp) ??
            (Number.isFinite(entryTs) ? (entryTs as number) : undefined);

          const recordParams: {
            provider: string;
            modelId: string;
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
            total?: number;
            costUsd: number;
            timestampMs?: number;
          } = {
            provider,
            modelId,
            input,
            output,
            cacheRead,
            cacheWrite,
            costUsd,
          };
          if (total !== null) recordParams.total = total;
          if (msgTs !== undefined) recordParams.timestampMs = msgTs;
          this.recordUsage(recordParams);
        }

        // 检查 message.content 内部的工具调用以恢复 todos 与 skills
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            const b = asRecord(block);
            if (!b) continue;
            const bType = typeof b.type === 'string' ? b.type : '';
            if (bType === 'toolCall' || bType === 'tool_use') {
              const tName =
                typeof b.name === 'string'
                  ? b.name
                  : typeof b.toolName === 'string'
                    ? b.toolName
                    : '';
              const tArgs = asRecord(b.arguments ?? b.input ?? b.args);
              if (tName) {
                this.toolCounts.set(tName, (this.toolCounts.get(tName) ?? 0) + 1);
                this.inspectTodoArgs(tName, tArgs);
                this.inspectSkillArgs(tName, tArgs);
              }
            }
          }
        }
      }
    }
  }

  public getSnapshot(nowMs = Date.now()): MetricsSnapshot {
    const modelKey = this.model.modelKey;
    const activeModelTokens = this.modelBuckets.getBucket(modelKey);
    const activeModelInputScope = this.modelBuckets.getInputScope(modelKey);
    const activeModelCacheHitRate = this.modelBuckets.getCacheHitRate(modelKey);

    const activeAgentsList: AgentActivityItem[] = [];
    for (const agent of this.activeAgents.values()) {
      activeAgentsList.push({
        ...agent,
        elapsedMs: Math.max(0, nowMs - agent.startedAtMs),
      });
    }

    const activeToolsList: ToolActivityItem[] = [];
    for (const tool of this.activeTools.values()) {
      activeToolsList.push({
        ...tool,
        elapsedMs: Math.max(0, nowMs - tool.startedAtMs),
      });
    }

    const toolCountsObj: Record<string, number> = {};
    for (const [k, v] of this.toolCounts.entries()) {
      toolCountsObj[k] = v;
    }

    return {
      model: { ...this.model },
      context: { ...this.context },
      sessionTokens: { ...this.sessionTokens },
      activeModelTokens,
      activeModelInputScope,
      activeModelCacheHitRate,
      cacheWarmth: this.getCacheWarmth(nowMs),
      speed: this.speedTracker.getSnapshot(nowMs),
      activeTools: activeToolsList,
      recentTools: [...this.recentTools],
      toolCounts: toolCountsObj,
      activeAgents: activeAgentsList,
      recentAgents: [...this.recentAgents],
      todos: { ...this.todos },
      skills: Array.from(this.skills),
      compactions: this.compactions,
      environment: { ...this.environment },
      memory: this.getMemoryUsage(nowMs),
      sessionStartedAtMs: this.sessionStartedAtMs,
    };
  }

  public reset(): void {
    this.sessionTokens = createEmptyTokenBucket();
    this.modelBuckets.clear();
    this.speedTracker.reset();
    this.lastCacheReplyAtMs = null;
    this.activeTools.clear();
    this.recentTools.length = 0;
    this.toolCounts.clear();
    this.activeAgents.clear();
    this.recentAgents.length = 0;
    this.todos = { completed: 0, total: 0, currentTask: null };
    this.skills.clear();
    this.compactions = 0;
    this.sessionStartedAtMs = Date.now();
  }

  private isSubagentTool(toolName: string, args: Record<string, unknown> | null): boolean {
    const lower = toolName.toLowerCase();
    if (
      lower === 'subagent' ||
      lower === 'task' ||
      lower === 'dispatch_agent' ||
      lower === 'spawn_agent'
    ) {
      return true;
    }
    if (args && (typeof args.subagent_type === 'string' || typeof args.agent_role === 'string')) {
      return true;
    }
    return false;
  }

  private inspectTodoArgs(toolName: string, args: Record<string, unknown> | null): void {
    if (!args) return;
    const lower = toolName.toLowerCase();
    if (
      !lower.includes('todo') &&
      lower !== 'plan' &&
      !Array.isArray(args.todos)
    ) {
      return;
    }

    const rawList = Array.isArray(args.todos)
      ? args.todos
      : Array.isArray(args.items)
        ? args.items
        : Array.isArray(args.tasks)
          ? args.tasks
          : null;

    if (!rawList) return;

    let total = 0;
    let completed = 0;
    let currentTask: string | null = null;

    for (const rawItem of rawList) {
      const item = asRecord(rawItem);
      if (!item) continue;
      total += 1;
      const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
      const done =
        Boolean(item.completed) ||
        Boolean(item.done) ||
        status === 'completed' ||
        status === 'done' ||
        status === 'cancelled';

      if (done) {
        completed += 1;
      } else if (!currentTask) {
        const text =
          typeof item.content === 'string'
            ? item.content
            : typeof item.title === 'string'
              ? item.title
              : typeof item.task === 'string'
                ? item.task
                : typeof item.text === 'string'
                  ? item.text
                  : null;
        if (text && (status === 'in_progress' || status === 'running' || !currentTask)) {
          currentTask = text.trim();
        }
      }
    }

    if (total > 0) {
      this.todos = { completed, total, currentTask };
    }
  }

  private inspectSkillArgs(toolName: string, args: Record<string, unknown> | null): void {
    if (!args) return;
    const lower = toolName.toLowerCase();
    if (lower === 'skill' || lower === 'use_skill') {
      const name =
        typeof args.skill === 'string'
          ? args.skill
          : typeof args.name === 'string'
            ? args.name
            : null;
      if (name) this.addSkill(name);
      return;
    }

    const pathVal =
      typeof args.path === 'string'
        ? args.path
        : typeof args.file_path === 'string'
          ? args.file_path
          : typeof args.Path === 'string'
            ? args.Path
            : null;

    if (pathVal) {
      const skillName = extractSkillNameFromPath(pathVal);
      if (skillName) {
        this.addSkill(skillName);
      }
    }
  }
}
