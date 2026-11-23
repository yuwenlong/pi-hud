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
const PENDING_SUBAGENT_TTL_MS = 15_000;
const MAX_TODO_MARKDOWN_BYTES = 256 * 1024;
const TODO_MARKDOWN_PATH_RE = /(?:^|[\\/])(?:todos?|tasks?|plan)\.md$/i;
const FILE_MUTATION_TOOLS = new Set([
  'write',
  'write_file',
  'write_to_file',
  'edit',
  'edit_file',
  'replace',
  'replace_file_content',
  'multi_replace_file_content',
  'ast_edit',
]);

interface InternalTodoItem {
  id: string;
  phase?: string;
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

interface PendingSubagentMeta {
  name?: string;
  role?: string;
  model?: string;
  thinkingLevel?: string;
  taskSummary?: string;
  args?: Record<string, unknown> | null;
  createdAtMs: number;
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

function extractToolFilePath(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  const candidate =
    args.path ??
    args.Path ??
    args.file_path ??
    args.filePath ??
    args.TargetFile ??
    args.target_file ??
    (Array.isArray(args.paths) ? args.paths[0] : undefined);
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}

function summarizeToolTarget(toolName: string, args: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined;
  const pathCandidate =
    extractToolFilePath(args) ??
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

/**
 * 从 Markdown 文本（如 todo.md / tasks.md / plan.md）提取 Todo 快照：
 * - 忽略 fenced 代码块 (``` / ~~~)
 * - 按 # / ## 标题或 --- 分割线分节
 * - 章节选取优先级：hint 命中章节 -> 最后一个含未完成项章节 -> 最后一个有效章节
 * - currentTask 选取优先级：首个 in_progress (含 [/] / [~]) -> 首个 pending ([ ])
 */
export function extractMarkdownTodos(
  markdown: string,
  hint?: string
): TodoSnapshot | null {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return null;
  }

  interface MarkdownSection {
    lines: string[];
    items: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }>;
  }

  const sections: MarkdownSection[] = [{ lines: [], items: [] }];
  let currentSection = sections[0]!;
  let inCodeBlock = false;
  let fenceMarker = '';

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inCodeBlock = false;
        fenceMarker = '';
      }
      continue;
    }

    if (inCodeBlock) continue;

    if (/^#{1,6}\s+\S/.test(trimmed) || /^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      currentSection = { lines: [trimmed], items: [] };
      sections.push(currentSection);
      continue;
    }

    currentSection.lines.push(rawLine);

    const taskMatch = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX~/-])\]\s+(.+)$/.exec(rawLine);
    if (!taskMatch) continue;

    const boxChar = taskMatch[1]!;
    let taskText = taskMatch[2]!.trim();
    if (taskText.startsWith('~~') && taskText.endsWith('~~') && taskText.length > 4) {
      taskText = taskText.slice(2, -2).trim();
    }
    if (!taskText) continue;

    let status: 'pending' | 'in_progress' | 'completed';
    if (boxChar === 'x' || boxChar === 'X' || boxChar === '-') {
      status = 'completed';
    } else if (boxChar === '/' || boxChar === '~') {
      status = 'in_progress';
    } else if (
      /\((?:in[\s_-]?progress|running|doing|active)\)|\[(?:in[\s_-]?progress|running|doing|active)\]/i.test(
        taskText
      )
    ) {
      status = 'in_progress';
    } else {
      status = 'pending';
    }

    currentSection.items.push({ text: taskText, status });
  }

  const validSections = sections.filter((s) => s.items.length > 0);
  if (validSections.length === 0) {
    return null;
  }

  let chosen: MarkdownSection | undefined;

  if (typeof hint === 'string' && hint.trim()) {
    const hintLines = hint
      .split(/\r?\n/)
      .map((l) => {
        const m = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX~/-]\]\s+(.+)$/.exec(l);
        return (m ? m[1]! : l).trim();
      })
      .filter((l) => l.length > 0);

    if (hintLines.length > 0) {
      for (let i = validSections.length - 1; i >= 0; i -= 1) {
        const sec = validSections[i]!;
        const secJoined = sec.lines.join('\n');
        const matched = hintLines.some(
          (hl) =>
            secJoined.includes(hl) ||
            sec.items.some((it) => it.text.includes(hl) || hl.includes(it.text))
        );
        if (matched) {
          chosen = sec;
          break;
        }
      }
    }
  }

  if (!chosen) {
    for (let i = validSections.length - 1; i >= 0; i -= 1) {
      const sec = validSections[i]!;
      if (sec.items.some((it) => it.status !== 'completed')) {
        chosen = sec;
        break;
      }
    }
  }

  if (!chosen) {
    chosen = validSections[validSections.length - 1]!;
  }

  const total = chosen.items.length;
  const completed = chosen.items.filter((it) => it.status === 'completed').length;
  const inProgress = chosen.items.find((it) => it.status === 'in_progress');
  const pending = chosen.items.find((it) => it.status === 'pending');
  const currentTask =
    completed >= total ? null : (inProgress?.text ?? pending?.text ?? null);

  return {
    completed,
    total,
    currentTask,
  };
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
  private readonly activeToolMeta = new Map<
    string,
    { toolName: string; args: Record<string, unknown> | null }
  >();
  private readonly recentTools: ToolActivityItem[] = [];
  private readonly toolCounts = new Map<string, number>();

  private readonly activeAgents = new Map<string, AgentActivityItem>();
  private readonly pendingBindAgentIds = new Set<string>();
  private readonly pendingSubagentSpawns: PendingSubagentMeta[] = [];
  private readonly recentAgents: AgentActivityItem[] = [];

  private todos: TodoSnapshot = {
    completed: 0,
    total: 0,
    currentTask: null,
  };
  private todoItems: InternalTodoItem[] = [];
  private todoSeq = 0;
  private readonly preToolTodos = new Map<
    string,
    {
      todos: TodoSnapshot;
      items: InternalTodoItem[];
      markdownCache: Map<string, string>;
    }
  >();
  private readonly markdownFileCache = new Map<string, string>();
  private cwd: string = process.cwd();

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

  public setCwd(cwd: string): void {
    if (cwd && cwd.trim()) {
      this.cwd = cwd.trim();
    }
  }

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

  private savePreToolTodoState(toolCallId: string): void {
    if (!toolCallId || this.preToolTodos.has(toolCallId)) return;
    this.preToolTodos.set(toolCallId, {
      todos: { ...this.todos },
      items: this.todoItems.map((it) => ({ ...it })),
      markdownCache: new Map(this.markdownFileCache),
    });
  }

  private restorePreToolTodoState(toolCallId: string): boolean {
    if (!toolCallId) return false;
    const saved = this.preToolTodos.get(toolCallId);
    if (!saved) return false;
    this.todos = { ...saved.todos };
    this.todoItems = saved.items.map((it) => ({ ...it }));
    this.markdownFileCache.clear();
    for (const [k, v] of saved.markdownCache.entries()) {
      this.markdownFileCache.set(k, v);
    }
    return true;
  }

  /**
   * 记录工具调用开始（自动识别 subagent / todo 乐观提取 / skill 激活；
   * 若在 onToolEnd 时 isError === true，自动回滚至调用前快照）
   */
  public onToolStart(params: {
    toolCallId: string;
    toolName: string;
    args?: unknown;
    parentToolCallId?: string;
    deferTodoUntilEnd?: boolean;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const cleanId = params.toolCallId.trim();
    const stateKey = cleanId || params.toolCallId;
    const toolName = params.toolName.trim() || 'tool';
    const argsRec = asRecord(params.args);

    // 若该 toolCallId 已在 tool_call 阶段注册，后续 tool_execution_start 允许刷新改写后的 args，但不重复累加调用计数
    if (cleanId && this.activeTools.has(cleanId)) {
      const prevMeta = this.activeToolMeta.get(cleanId);
      const nextArgs = argsRec ?? prevMeta?.args ?? null;
      this.activeToolMeta.set(cleanId, { toolName, args: nextArgs });
      this.inspectSkillArgs(toolName, nextArgs);
      if (!params.deferTodoUntilEnd && nextArgs) {
        this.savePreToolTodoState(cleanId);
        this.restorePreToolTodoState(cleanId);
        this.applyTodoUpdateFromTool({
          toolName,
          args: nextArgs,
          cwd: this.cwd,
        });
      }
      const existingTool = this.activeTools.get(cleanId)!;
      const updatedTarget = summarizeToolTarget(toolName, nextArgs);
      if (updatedTarget) {
        existingTool.targetSummary = updatedTarget;
      }
      return;
    }

    if (cleanId && this.activeAgents.has(cleanId)) {
      if (argsRec) {
        this.inspectSkillArgs(toolName, argsRec);
      }
      this.onSubagentStart({
        id: cleanId,
        toolName,
        args: argsRec,
        nowMs,
      });
      return;
    }

    // 累计工具调用次数
    this.toolCounts.set(toolName, (this.toolCounts.get(toolName) ?? 0) + 1);

    if (stateKey) {
      this.activeToolMeta.set(stateKey, { toolName, args: argsRec });
      this.savePreToolTodoState(stateKey);
    }

    if (!params.deferTodoUntilEnd && argsRec) {
      this.applyTodoUpdateFromTool({
        toolName,
        args: argsRec,
        cwd: this.cwd,
      });
    }

    // 检测是否为 Skill 读取或调用
    this.inspectSkillArgs(toolName, argsRec);

    // 检测是否为 Subagent / Task 派生调用
    if (this.isSubagentTool(toolName, argsRec)) {
      this.onSubagentStart({
        id: stateKey,
        toolName,
        args: argsRec,
        nowMs,
      });
      return;
    }

    const targetSummary = summarizeToolTarget(toolName, argsRec);
    const item: ToolActivityItem = {
      id: stateKey,
      name: toolName,
      status: 'running',
      symbol: '◐',
      count: this.toolCounts.get(toolName) ?? 1,
      startedAtMs: nowMs,
    };
    if (targetSummary) item.targetSummary = targetSummary;

    this.activeTools.set(stateKey, item);
  }

  /**
   * 记录工具调用结束（仅当存在对应活跃工具/子代理时移入最近记录，防止双事件重复计数；
   * 若 isError === true 则回滚 onToolStart 的乐观 Todo 修改；若 !isError 则应用权威 details / 磁盘文件 / 入参）
   */
  public onToolEnd(params: {
    toolCallId: string;
    toolName?: string;
    args?: unknown;
    result?: unknown;
    details?: unknown;
    cwd?: string;
    isError?: boolean;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const isError = Boolean(params.isError);
    const status: ActivityStatus = isError ? 'error' : 'completed';
    const cleanId = params.toolCallId.trim();

    if (cleanId && this.activeAgents.has(cleanId)) {
      this.activeToolMeta.delete(cleanId);
      this.preToolTodos.delete(cleanId);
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

    const stateKey = matchedId ?? cleanId;
    const storedMeta =
      (matchedId ? this.activeToolMeta.get(matchedId) : undefined) ??
      (cleanId ? this.activeToolMeta.get(cleanId) : undefined);

    if (matchedId) {
      this.activeToolMeta.delete(matchedId);
    }
    if (cleanId) {
      this.activeToolMeta.delete(cleanId);
    }

    const existingTool = matchedId ? this.activeTools.get(matchedId) : undefined;
    const effectiveToolName = (
      params.toolName?.trim() ||
      storedMeta?.toolName ||
      existingTool?.name ||
      ''
    ).trim();
    const effectiveArgs = asRecord(params.args) ?? storedMeta?.args ?? null;

    if (isError) {
      if (stateKey) {
        this.restorePreToolTodoState(stateKey);
        this.preToolTodos.delete(stateKey);
      }
    } else {
      if (effectiveToolName || params.details !== undefined || params.result !== undefined) {
        if (stateKey) {
          this.restorePreToolTodoState(stateKey);
        }
        this.applyTodoUpdateFromTool({
          toolName: effectiveToolName,
          args: effectiveArgs,
          result: params.result,
          details: params.details,
          cwd: params.cwd ?? this.cwd,
        });
      }
      if (stateKey) {
        this.preToolTodos.delete(stateKey);
      }
    }

    if (!matchedId || !existingTool) {
      return;
    }

    this.activeTools.delete(matchedId);

    const completedItem: ToolActivityItem = {
      id: matchedId,
      name: existingTool.name,
      ...(existingTool.targetSummary ? { targetSummary: existingTool.targetSummary } : {}),
      status,
      symbol: statusToSymbol(status),
      count: this.toolCounts.get(existingTool.name) ?? existingTool.count,
      startedAtMs: existingTool.startedAtMs,
      endedAtMs: nowMs,
      elapsedMs: Math.max(0, nowMs - existingTool.startedAtMs),
    };

    this.recentTools.unshift(completedItem);
    if (this.recentTools.length > MAX_RECENT_TOOLS) {
      this.recentTools.length = MAX_RECENT_TOOLS;
    }
  }

  /**
   * 暂存无显式 id/toolCallId 的 before_subagent_spawn 元数据（带 TTL），
   * 待紧随其后的 task/subagent 工具 tool_execution_start 时合入真实 toolCallId，避免幽灵子代理滞留
   */
  public enqueuePendingSubagent(params: {
    name?: string;
    role?: string;
    model?: string;
    thinkingLevel?: string;
    taskSummary?: string;
    args?: Record<string, unknown> | null;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    this.pruneExpiredPendingSubagents(nowMs);
    this.pendingSubagentSpawns.push({
      ...(params.name ? { name: params.name } : {}),
      ...(params.role ? { role: params.role } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
      ...(params.taskSummary ? { taskSummary: params.taskSummary } : {}),
      ...(params.args ? { args: params.args } : {}),
      createdAtMs: nowMs,
    });
  }

  private pruneExpiredPendingSubagents(nowMs: number): void {
    for (let i = this.pendingSubagentSpawns.length - 1; i >= 0; i -= 1) {
      const item = this.pendingSubagentSpawns[i]!;
      if (nowMs - item.createdAtMs > PENDING_SUBAGENT_TTL_MS) {
        this.pendingSubagentSpawns.splice(i, 1);
      }
    }
  }

  private consumeMatchingPendingSubagent(
    candidateRole: string | undefined,
    candidateName: string | undefined,
    nowMs: number
  ): PendingSubagentMeta | undefined {
    this.pruneExpiredPendingSubagents(nowMs);
    if (this.pendingSubagentSpawns.length === 0) return undefined;

    if (candidateRole || candidateName) {
      const idx = this.pendingSubagentSpawns.findIndex(
        (p) =>
          (candidateRole && (p.role === candidateRole || p.name === candidateRole)) ||
          (candidateName && (p.name === candidateName || p.role === candidateName))
      );
      if (idx >= 0) {
        return this.pendingSubagentSpawns.splice(idx, 1)[0];
      }
    }
    return this.pendingSubagentSpawns.shift();
  }

  private consumePendingBindActiveAgent(
    candidateRole: string | undefined,
    candidateName: string | undefined,
    nowMs: number
  ): AgentActivityItem | undefined {
    if (this.pendingBindAgentIds.size === 0) return undefined;

    let fallbackId: string | undefined;
    for (const anonId of Array.from(this.pendingBindAgentIds)) {
      const item = this.activeAgents.get(anonId);
      if (!item) {
        this.pendingBindAgentIds.delete(anonId);
        continue;
      }
      if (nowMs - item.startedAtMs > PENDING_SUBAGENT_TTL_MS) {
        continue;
      }
      if (!fallbackId) {
        fallbackId = anonId;
      }
      if (
        (candidateRole && (item.role === candidateRole || item.name === candidateRole)) ||
        (candidateName && (item.name === candidateName || item.role === candidateName))
      ) {
        this.activeAgents.delete(anonId);
        this.pendingBindAgentIds.delete(anonId);
        return item;
      }
    }

    if (fallbackId) {
      const item = this.activeAgents.get(fallbackId);
      this.activeAgents.delete(fallbackId);
      this.pendingBindAgentIds.delete(fallbackId);
      return item;
    }
    return undefined;
  }

  /**
   * 记录 Subagent 启动（兼容 pi subagent 工具与 omp before_subagent_spawn / task 工具）
   */
  public onSubagentStart(params: {
    id: string;
    pendingBind?: boolean;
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
    const cleanId = params.id.trim();
    if (!cleanId) {
      this.enqueuePendingSubagent({
        ...(params.name ? { name: params.name } : {}),
        ...(params.role ? { role: params.role } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
        ...(params.taskSummary ? { taskSummary: params.taskSummary } : {}),
        ...(params.args ? { args: params.args } : {}),
        nowMs,
      });
      return;
    }

    const isPendingBind =
      params.pendingBind === true || cleanId.startsWith('subagent-anon-');
    const rawArgs = params.args ?? null;

    const directRole =
      params.role ??
      (typeof rawArgs?.role === 'string'
        ? rawArgs.role
        : typeof rawArgs?.agent === 'string'
          ? rawArgs.agent
          : typeof rawArgs?.subagent_type === 'string'
            ? rawArgs.subagent_type
            : undefined);

    const directName =
      params.name ??
      directRole ??
      (typeof rawArgs?.name === 'string' ? rawArgs.name : undefined);

    // 若当前是带真实 toolCallId 的 task/subagent 启动，优先原地升级 activeAgents 中待绑定的 before_subagent_spawn 条目
    const upgradedFromPendingBind =
      !isPendingBind && !this.activeAgents.has(cleanId)
        ? this.consumePendingBindActiveAgent(directRole, directName, nowMs)
        : undefined;

    const existing = this.activeAgents.get(cleanId) ?? upgradedFromPendingBind;

    const pendingMeta = existing
      ? undefined
      : this.consumeMatchingPendingSubagent(directRole, directName, nowMs);

    const args = rawArgs ?? pendingMeta?.args ?? null;

    const role =
      directRole ??
      pendingMeta?.role ??
      existing?.role ??
      (typeof args?.role === 'string'
        ? args.role
        : typeof args?.agent === 'string'
          ? args.agent
          : typeof args?.subagent_type === 'string'
            ? args.subagent_type
            : undefined);

    const name =
      directName ??
      role ??
      pendingMeta?.name ??
      existing?.name ??
      (typeof args?.name === 'string' ? args.name : params.toolName ?? 'subagent');

    const model =
      params.model ??
      (typeof rawArgs?.model === 'string' ? rawArgs.model : undefined) ??
      pendingMeta?.model ??
      existing?.model ??
      (typeof args?.model === 'string' ? args.model : undefined);

    const thinkingLevel =
      params.thinkingLevel ??
      (typeof rawArgs?.thinkingLevel === 'string'
        ? rawArgs.thinkingLevel
        : typeof rawArgs?.effort === 'string'
          ? rawArgs.effort
          : undefined) ??
      pendingMeta?.thinkingLevel ??
      existing?.thinkingLevel ??
      (typeof args?.thinkingLevel === 'string'
        ? args.thinkingLevel
        : typeof args?.effort === 'string'
          ? args.effort
          : undefined);

    const rawTask =
      params.taskSummary ??
      (typeof rawArgs?.description === 'string'
        ? rawArgs.description
        : typeof rawArgs?.task === 'string'
          ? rawArgs.task
          : typeof rawArgs?.prompt === 'string'
            ? rawArgs.prompt
            : undefined) ??
      pendingMeta?.taskSummary ??
      existing?.taskSummary ??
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
      id: cleanId,
      name,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(taskSummary ? { taskSummary } : {}),
      status: 'running',
      symbol: '◐',
      startedAtMs: existing ? existing.startedAtMs : nowMs,
      elapsedMs: existing ? Math.max(0, nowMs - existing.startedAtMs) : 0,
    };

    this.activeAgents.set(cleanId, agentItem);
    if (isPendingBind) {
      this.pendingBindAgentIds.add(cleanId);
    } else {
      this.pendingBindAgentIds.delete(cleanId);
    }
  }

  public onSubagentEnd(params: {
    id: string;
    name?: string;
    role?: string;
    status?: ActivityStatus;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    this.pruneExpiredPendingSubagents(nowMs);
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

    if (!targetId) {
      // 若无活跃子代理但有未消费的匹配 pending spawn，一并清理
      if (!cleanId && this.pendingSubagentSpawns.length > 0) {
        this.consumeMatchingPendingSubagent(params.role, params.name, nowMs);
      }
      return;
    }
    const existing = this.activeAgents.get(targetId);
    if (!existing) return;

    this.activeAgents.delete(targetId);
    this.pendingBindAgentIds.delete(targetId);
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
   * 在 session_start / session_switch / session_tree 时从宿主 sessionManager.getBranch() / getEntries()
   * 恢复历史轮次的 token、cost、compactions、model、thinkingLevel 和 todos
   */
  public reconstructFromSessionEntries(entries: readonly unknown[]): void {
    this.reset();
    if (!Array.isArray(entries)) return;

    // 1. 从最后一个 type === 'reset_boundary' 之后开始重放
    let lastResetIdx = -1;
    for (let i = 0; i < entries.length; i += 1) {
      const rec = asRecord(entries[i]);
      if (rec && rec.type === 'reset_boundary') {
        lastResetIdx = i;
      }
    }
    const effectiveEntries =
      lastResetIdx >= 0 ? entries.slice(lastResetIdx + 1) : entries;

    // 2. 预扫描 toolResult 的 toolCallId，以便将 assistant 中的 toolCall 与随后的 toolResult 关联（并跳过 isError: true 的失败调用）
    const toolResultCallIds = new Set<string>();
    for (const rawEntry of effectiveEntries) {
      const entry = asRecord(rawEntry);
      if (!entry) continue;
      const entryType = typeof entry.type === 'string' ? entry.type : '';
      const msg = asRecord(entry.message) ?? entry;
      const role = typeof msg.role === 'string' ? msg.role : entryType;
      if (
        role === 'toolResult' ||
        role === 'tool_result' ||
        role === 'tool' ||
        entryType === 'toolResult' ||
        entryType === 'tool_result'
      ) {
        const callId =
          typeof msg.toolCallId === 'string' && msg.toolCallId.trim()
            ? msg.toolCallId.trim()
            : typeof entry.toolCallId === 'string' && entry.toolCallId.trim()
              ? entry.toolCallId.trim()
              : typeof msg.id === 'string' && msg.id.trim()
                ? msg.id.trim()
                : typeof entry.id === 'string' && entry.id.trim()
                  ? entry.id.trim()
                  : '';
        if (callId) {
          toolResultCallIds.add(callId);
        }
      }
    }

    const toolCallsById = new Map<
      string,
      { toolName: string; args: Record<string, unknown> | null }
    >();

    for (const rawEntry of effectiveEntries) {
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

      if (entryType === 'custom') {
        const customType =
          typeof entry.customType === 'string'
            ? entry.customType
            : typeof entry.name === 'string'
              ? entry.name
              : '';
        const dataRec = asRecord(entry.data) ?? asRecord(entry.details);
        if (customType === 'user_todo_edit' && dataRec) {
          this.applyAuthoritativeTodoDetails(dataRec);
        }
        continue;
      }

      // 处理 message entry (可能是 { type: 'message', message: {...} } 或直接是 message 对象)
      const msg = asRecord(entry.message) ?? entry;
      const role = typeof msg.role === 'string' ? msg.role : entryType;

      if (
        role === 'toolResult' ||
        role === 'tool_result' ||
        role === 'tool' ||
        entryType === 'toolResult' ||
        entryType === 'tool_result'
      ) {
        const isError = Boolean(
          msg.isError ?? entry.isError ?? msg.error ?? entry.error
        );
        if (isError) {
          continue;
        }

        const callId =
          typeof msg.toolCallId === 'string' && msg.toolCallId.trim()
            ? msg.toolCallId.trim()
            : typeof entry.toolCallId === 'string' && entry.toolCallId.trim()
              ? entry.toolCallId.trim()
              : typeof msg.id === 'string' && msg.id.trim()
                ? msg.id.trim()
                : typeof entry.id === 'string' && entry.id.trim()
                  ? entry.id.trim()
                  : '';

        const pairedCall = callId ? toolCallsById.get(callId) : undefined;
        const tName =
          (typeof msg.toolName === 'string' && msg.toolName.trim()
            ? msg.toolName.trim()
            : typeof entry.toolName === 'string' && entry.toolName.trim()
              ? entry.toolName.trim()
              : typeof msg.name === 'string' && msg.name.trim()
                ? msg.name.trim()
                : pairedCall?.toolName) ?? '';
        const tArgs =
          asRecord(msg.args ?? msg.input ?? msg.arguments ?? entry.args) ??
          pairedCall?.args ??
          null;
        const details = msg.details ?? entry.details ?? msg.data ?? entry.data;
        const result = msg.result ?? msg.content ?? entry.result;

        this.applyTodoUpdateFromTool({
          toolName: tName,
          args: tArgs,
          details,
          result,
          cwd: this.cwd,
        });
        continue;
      }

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
              const callId =
                typeof b.id === 'string' && b.id.trim()
                  ? b.id.trim()
                  : typeof b.toolCallId === 'string' && b.toolCallId.trim()
                    ? b.toolCallId.trim()
                    : '';
              if (tName) {
                this.toolCounts.set(tName, (this.toolCounts.get(tName) ?? 0) + 1);
                this.inspectSkillArgs(tName, tArgs);
                if (callId && toolResultCallIds.has(callId)) {
                  toolCallsById.set(callId, { toolName: tName, args: tArgs });
                } else if (!b.isError) {
                  this.applyTodoUpdateFromTool({
                    toolName: tName,
                    args: tArgs,
                    cwd: this.cwd,
                  });
                }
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
    this.activeToolMeta.clear();
    this.recentTools.length = 0;
    this.toolCounts.clear();
    this.activeAgents.clear();
    this.pendingBindAgentIds.clear();
    this.pendingSubagentSpawns.length = 0;
    this.recentAgents.length = 0;
    this.todos = { completed: 0, total: 0, currentTask: null };
    this.todoItems = [];
    this.todoSeq = 0;
    this.preToolTodos.clear();
    this.markdownFileCache.clear();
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

  private normalizeTodoStatus(
    rawStatus: unknown,
    doneFlag?: boolean,
    inProgressFlag?: boolean
  ): 'pending' | 'in_progress' | 'completed' | 'deleted' {
    const s = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
    if (s === 'deleted' || s === 'removed') {
      return 'deleted';
    }
    if (
      doneFlag ||
      s === 'completed' ||
      s === 'complete' ||
      s === 'done' ||
      s === 'cancelled' ||
      s === 'canceled' ||
      s === 'abandoned'
    ) {
      return 'completed';
    }
    if (
      inProgressFlag ||
      s === 'in_progress' ||
      s === 'in-progress' ||
      s === 'inprogress' ||
      s === 'running' ||
      s === 'active' ||
      s === 'doing' ||
      s === 'started'
    ) {
      return 'in_progress';
    }
    return 'pending';
  }

  private extractTodoItemText(item: Record<string, unknown>): string {
    const candidate =
      item.content ??
      item.title ??
      item.task ??
      item.text ??
      item.subject ??
      item.name ??
      item.description ??
      item.label;
    return typeof candidate === 'string' ? candidate.trim() : '';
  }

  private parseRawTodoNode(
    rawNode: unknown,
    defaultPhase?: string
  ): InternalTodoItem | null {
    if (typeof rawNode === 'string') {
      const clean = rawNode.trim();
      if (!clean) return null;
      return {
        id: String(++this.todoSeq),
        ...(defaultPhase ? { phase: defaultPhase } : {}),
        text: clean,
        status: 'pending',
      };
    }

    const rec = asRecord(rawNode);
    if (!rec) return null;

    const status = this.normalizeTodoStatus(
      rec.status ?? rec.state,
      Boolean(rec.completed) || Boolean(rec.done),
      Boolean(rec.inProgress) || Boolean(rec.active)
    );
    if (status === 'deleted') {
      return null;
    }

    const text = this.extractTodoItemText(rec);
    const id =
      rec.id !== undefined && rec.id !== null && String(rec.id).trim() !== ''
        ? String(rec.id).trim()
        : rec.taskId !== undefined && rec.taskId !== null && String(rec.taskId).trim() !== ''
          ? String(rec.taskId).trim()
          : String(++this.todoSeq);
    const phase =
      typeof rec.phase === 'string' && rec.phase.trim()
        ? rec.phase.trim()
        : defaultPhase;

    return {
      id,
      ...(phase ? { phase } : {}),
      text,
      status,
    };
  }

  private recomputeTodoSnapshot(): void {
    const total = this.todoItems.length;
    if (total === 0) {
      this.todos = { completed: 0, total: 0, currentTask: null };
      return;
    }

    let completed = 0;
    let firstInProgress: string | null = null;
    let firstPending: string | null = null;

    for (const item of this.todoItems) {
      if (item.status === 'completed') {
        completed += 1;
      } else if (item.status === 'in_progress') {
        if (firstInProgress === null && item.text) {
          firstInProgress = item.text;
        }
      } else if (item.status === 'pending') {
        if (firstPending === null && item.text) {
          firstPending = item.text;
        }
      }
    }

    const currentTask =
      completed >= total ? null : (firstInProgress ?? firstPending ?? null);

    this.todos = {
      completed,
      total,
      currentTask,
    };
  }

  private parsePhasesList(phases: unknown[]): InternalTodoItem[] {
    const parsed: InternalTodoItem[] = [];
    for (const rawPhase of phases) {
      const phaseRec = asRecord(rawPhase);
      if (!phaseRec) continue;
      const phaseName =
        typeof phaseRec.phase === 'string'
          ? phaseRec.phase.trim()
          : typeof phaseRec.name === 'string'
            ? phaseRec.name.trim()
            : typeof phaseRec.title === 'string'
              ? phaseRec.title.trim()
              : undefined;
      const rawItems = Array.isArray(phaseRec.items)
        ? phaseRec.items
        : Array.isArray(phaseRec.tasks)
          ? phaseRec.tasks
          : Array.isArray(phaseRec.todos)
            ? phaseRec.todos
            : null;
      if (rawItems) {
        for (const rawItem of rawItems) {
          const item = this.parseRawTodoNode(rawItem, phaseName);
          if (item) {
            parsed.push(item);
          }
        }
      } else {
        const directItem = this.parseRawTodoNode(phaseRec, phaseName);
        if (directItem && directItem.text) {
          parsed.push(directItem);
        }
      }
    }
    return parsed;
  }

  private applyAuthoritativeTodoDetails(
    detailsRec: Record<string, unknown> | null
  ): boolean {
    if (!detailsRec) return false;

    if (Array.isArray(detailsRec.phases)) {
      this.todoItems = this.parsePhasesList(detailsRec.phases);
      this.recomputeTodoSnapshot();
      return true;
    }

    const rawTasks = Array.isArray(detailsRec.tasks)
      ? detailsRec.tasks
      : Array.isArray(detailsRec.todos)
        ? detailsRec.todos
        : null;

    if (rawTasks) {
      const parsed: InternalTodoItem[] = [];
      for (const rawNode of rawTasks) {
        const item = this.parseRawTodoNode(rawNode);
        if (item) {
          parsed.push(item);
        }
      }
      this.todoItems = parsed;
      this.recomputeTodoSnapshot();
      return true;
    }

    return false;
  }

  private findTodoIndicesByTarget(args: Record<string, unknown>): number[] {
    const indices = new Set<number>();

    const matchSingleKey = (val: unknown): void => {
      if (val === undefined || val === null) return;
      if (typeof val === 'number' && Number.isFinite(val)) {
        // 优先匹配 id === String(val)，否则按 1-based 或 0-based 索引匹配
        const byId = this.todoItems.findIndex((it) => it.id === String(val));
        if (byId >= 0) {
          indices.add(byId);
          return;
        }
        const oneBased = val - 1;
        if (oneBased >= 0 && oneBased < this.todoItems.length) {
          indices.add(oneBased);
          return;
        }
        if (val >= 0 && val < this.todoItems.length) {
          indices.add(val);
        }
        return;
      }

      if (typeof val === 'string') {
        const clean = val.trim();
        if (!clean) return;
        const byId = this.todoItems.findIndex((it) => it.id === clean);
        if (byId >= 0) {
          indices.add(byId);
          return;
        }
        if (/^\d+$/.test(clean)) {
          const num = Number(clean);
          const oneBased = num - 1;
          if (oneBased >= 0 && oneBased < this.todoItems.length) {
            indices.add(oneBased);
            return;
          }
        }
        const byText = this.todoItems.findIndex(
          (it) =>
            it.text === clean ||
            it.text.toLowerCase().includes(clean.toLowerCase())
        );
        if (byText >= 0) {
          indices.add(byText);
        }
      }
    };

    for (const k of ['id', 'taskId', 'index', 'idx', 'item', 'target', 'match', 'text']) {
      if (args[k] !== undefined) {
        matchSingleKey(args[k]);
      }
    }
    for (const arrKey of ['ids', 'indices', 'items', 'targets']) {
      if (Array.isArray(args[arrKey])) {
        for (const elem of args[arrKey] as unknown[]) {
          matchSingleKey(elem);
        }
      }
    }

    return Array.from(indices).sort((a, b) => a - b);
  }

  private applyOmpTodoOpArgs(args: Record<string, unknown>, rawOp: string): void {
    const op = rawOp.trim().toLowerCase();

    if (op === 'clear' || op === 'reset') {
      this.todoItems = [];
      this.recomputeTodoSnapshot();
      return;
    }

    if (op === 'init') {
      if (Array.isArray(args.list)) {
        this.todoItems = this.parsePhasesList(args.list);
      } else if (Array.isArray(args.phases)) {
        this.todoItems = this.parsePhasesList(args.phases);
      } else if (Array.isArray(args.items) || Array.isArray(args.todos) || Array.isArray(args.tasks)) {
        const arr = (args.items ?? args.todos ?? args.tasks) as unknown[];
        const phase = typeof args.phase === 'string' ? args.phase.trim() : undefined;
        const parsed: InternalTodoItem[] = [];
        for (const elem of arr) {
          const item = this.parseRawTodoNode(elem, phase);
          if (item) parsed.push(item);
        }
        this.todoItems = parsed;
      } else {
        this.todoItems = [];
      }
      this.recomputeTodoSnapshot();
      return;
    }

    if (op === 'append' || op === 'add') {
      const phase = typeof args.phase === 'string' ? args.phase.trim() : undefined;
      if (Array.isArray(args.list)) {
        this.todoItems.push(...this.parsePhasesList(args.list));
      } else if (Array.isArray(args.items) || Array.isArray(args.todos) || Array.isArray(args.tasks)) {
        const arr = (args.items ?? args.todos ?? args.tasks) as unknown[];
        for (const elem of arr) {
          const item = this.parseRawTodoNode(elem, phase);
          if (item) this.todoItems.push(item);
        }
      } else {
        const single = this.parseRawTodoNode(
          args.item ?? args.text ?? args.content ?? args.title ?? args,
          phase
        );
        if (single && single.text) {
          this.todoItems.push(single);
        }
      }
      this.recomputeTodoSnapshot();
      return;
    }

    if (op === 'start') {
      const matched = this.findTodoIndicesByTarget(args);
      if (matched.length > 0) {
        for (const idx of matched) {
          const target = this.todoItems[idx];
          if (target) target.status = 'in_progress';
        }
      } else {
        const firstPending = this.todoItems.find((it) => it.status === 'pending');
        if (firstPending) {
          firstPending.status = 'in_progress';
        }
      }
      this.recomputeTodoSnapshot();
      return;
    }

    if (
      op === 'done' ||
      op === 'complete' ||
      op === 'completed' ||
      op === 'finish' ||
      op === 'abandon' ||
      op === 'abandoned'
    ) {
      const matched = this.findTodoIndicesByTarget(args);
      if (matched.length > 0) {
        for (const idx of matched) {
          const target = this.todoItems[idx];
          if (target) target.status = 'completed';
        }
      } else {
        const active =
          this.todoItems.find((it) => it.status === 'in_progress') ??
          this.todoItems.find((it) => it.status === 'pending');
        if (active) {
          active.status = 'completed';
        }
      }
      this.recomputeTodoSnapshot();
      return;
    }

    if (op === 'rm' || op === 'remove' || op === 'delete' || op === 'drop') {
      const hasEmptyListArg =
        (Array.isArray(args.list) && args.list.length === 0) ||
        (Array.isArray(args.items) && args.items.length === 0) ||
        (Array.isArray(args.todos) && args.todos.length === 0) ||
        (Array.isArray(args.tasks) && args.tasks.length === 0);

      if (args.all === true || (op === 'drop' && hasEmptyListArg)) {
        this.todoItems = [];
        this.recomputeTodoSnapshot();
        return;
      }

      if (typeof args.phase === 'string' && args.phase.trim()) {
        const targetPhase = args.phase.trim().toLowerCase();
        this.todoItems = this.todoItems.filter(
          (it) => (it.phase ?? '').toLowerCase() !== targetPhase
        );
        this.recomputeTodoSnapshot();
        return;
      }

      const matched = this.findTodoIndicesByTarget(args);
      if (matched.length > 0) {
        for (let i = matched.length - 1; i >= 0; i -= 1) {
          this.todoItems.splice(matched[i]!, 1);
        }
      } else if (op === 'drop') {
        this.todoItems = [];
      }
      this.recomputeTodoSnapshot();
    }
  }

  private applyPlanGuardActionArgs(
    args: Record<string, unknown>,
    rawAction: string
  ): void {
    const action = rawAction.trim().toLowerCase();

    if (action === 'clear' || action === 'reset') {
      this.todoItems = [];
      this.recomputeTodoSnapshot();
      return;
    }

    const listArg = Array.isArray(args.tasks)
      ? args.tasks
      : Array.isArray(args.todos)
        ? args.todos
        : Array.isArray(args.items)
          ? args.items
          : null;

    if (action === 'create') {
      if (listArg) {
        if (listArg.length === 0) {
          this.todoItems = [];
        } else {
          const parsed: InternalTodoItem[] = [];
          for (const rawNode of listArg) {
            const item = this.parseRawTodoNode(rawNode);
            if (item) parsed.push(item);
          }
          this.todoItems = parsed;
        }
      } else {
        const single = this.parseRawTodoNode(args);
        if (single && single.text) {
          this.todoItems.push(single);
        }
      }
      this.recomputeTodoSnapshot();
      return;
    }

    if (action === 'update') {
      if (listArg) {
        if (listArg.length === 0) {
          this.todoItems = [];
        } else {
          for (const rawNode of listArg) {
            const rec = asRecord(rawNode);
            if (!rec) continue;
            this.upsertSingleTodoFromRecord(rec);
          }
        }
      } else {
        this.upsertSingleTodoFromRecord(args);
      }
      this.recomputeTodoSnapshot();
      return;
    }

    if (action === 'delete' || action === 'remove') {
      if (args.all === true || (listArg && listArg.length === 0)) {
        this.todoItems = [];
        this.recomputeTodoSnapshot();
        return;
      }
      const matched = this.findTodoIndicesByTarget(args);
      if (matched.length > 0) {
        for (let i = matched.length - 1; i >= 0; i -= 1) {
          this.todoItems.splice(matched[i]!, 1);
        }
      } else if (this.todoItems.length === 1) {
        this.todoItems = [];
      }
      this.recomputeTodoSnapshot();
    }
  }

  private upsertSingleTodoFromRecord(rec: Record<string, unknown>): void {
    const status = this.normalizeTodoStatus(
      rec.status ?? rec.state,
      Boolean(rec.completed) || Boolean(rec.done),
      Boolean(rec.inProgress) || Boolean(rec.active)
    );
    const matched = this.findTodoIndicesByTarget(rec);

    if (status === 'deleted') {
      for (let i = matched.length - 1; i >= 0; i -= 1) {
        this.todoItems.splice(matched[i]!, 1);
      }
      return;
    }

    const newText = this.extractTodoItemText(rec);
    if (matched.length > 0) {
      for (const idx of matched) {
        const existing = this.todoItems[idx];
        if (!existing) continue;
        if (
          rec.status !== undefined ||
          rec.state !== undefined ||
          rec.completed !== undefined ||
          rec.done !== undefined ||
          rec.inProgress !== undefined ||
          rec.active !== undefined
        ) {
          existing.status = status;
        }
        if (newText) {
          existing.text = newText;
        }
      }
    } else if (newText) {
      const created = this.parseRawTodoNode(rec);
      if (created) {
        this.todoItems.push(created);
      }
    }
  }

  private applyMarkdownFileTodoUpdate(
    rawFilePath: string,
    args: Record<string, unknown> | null,
    cwd: string
  ): void {
    const resolvedPath = path.isAbsolute(rawFilePath)
      ? path.normalize(rawFilePath)
      : path.resolve(cwd || this.cwd, rawFilePath);
    const cacheKey = resolvedPath.replace(/\\/g, '/');

    let diskMarkdown: string | null = null;
    try {
      if (fs.existsSync(resolvedPath)) {
        const st = fs.statSync(resolvedPath);
        if (st.isFile() && st.size <= MAX_TODO_MARKDOWN_BYTES) {
          diskMarkdown = fs.readFileSync(resolvedPath, 'utf8');
        }
      }
    } catch {
      diskMarkdown = null;
    }

    // 提取本次编辑的局部替换对与 hint
    const edits: Array<{ oldStr: string; newStr: string }> = [];
    const pushPair = (oldVal: unknown, newVal: unknown): void => {
      if (typeof oldVal === 'string' && typeof newVal === 'string') {
        edits.push({ oldStr: oldVal, newStr: newVal });
      }
    };

    if (args) {
      pushPair(args.oldText, args.newText);
      pushPair(args.old_string, args.new_string);
      pushPair(args.Target, args.Replacement);
      pushPair(args.target, args.replacement);
      pushPair(args.TargetContent, args.ReplacementContent);

      const editLists = [args.edits, args.replacements, args.ReplacementChunks];
      for (const listCandidate of editLists) {
        if (Array.isArray(listCandidate)) {
          for (const elem of listCandidate) {
            const rec = asRecord(elem);
            if (!rec) continue;
            pushPair(rec.oldText, rec.newText);
            pushPair(rec.old_string, rec.new_string);
            pushPair(rec.Target, rec.Replacement);
            pushPair(rec.target, rec.replacement);
            pushPair(rec.TargetContent, rec.ReplacementContent);
          }
        }
      }
    }

    const lastHint =
      edits.length > 0 ? edits[edits.length - 1]!.newStr : undefined;

    let finalMarkdown: string | null = diskMarkdown;

    if (finalMarkdown === null && args) {
      const fullContent =
        typeof args.content === 'string'
          ? args.content
          : typeof args.Content === 'string'
            ? args.Content
            : typeof args.new_content === 'string'
              ? args.new_content
              : null;

      if (fullContent !== null) {
        finalMarkdown = fullContent;
      } else if (edits.length > 0) {
        let base = this.markdownFileCache.get(cacheKey) ?? '';
        if (!base) {
          base = edits.map((e) => e.oldStr).join('\n');
        }
        for (const { oldStr, newStr } of edits) {
          if (oldStr && base.includes(oldStr)) {
            base = base.replace(oldStr, newStr);
          } else if (newStr) {
            base = base ? `${base}\n${newStr}` : newStr;
          }
        }
        finalMarkdown = base;
      }
    }

    if (finalMarkdown === null) return;

    this.markdownFileCache.set(cacheKey, finalMarkdown);
    const snapshot = extractMarkdownTodos(finalMarkdown, lastHint);
    if (snapshot) {
      this.todos = snapshot;
    } else if (!finalMarkdown.trim()) {
      this.todoItems = [];
      this.todos = { completed: 0, total: 0, currentTask: null };
    }
  }

  private applyTodoUpdateFromTool(params: {
    toolName: string;
    args: Record<string, unknown> | null;
    result?: unknown;
    details?: unknown;
    cwd?: string;
  }): void {
    const lower = params.toolName.trim().toLowerCase();
    const args = params.args;
    const resultRec = asRecord(params.result);
    const detailsRec =
      asRecord(params.details) ??
      asRecord(resultRec?.details) ??
      asRecord(resultRec?.data);

    // 1. 权威 details 优先（omp todo details.phases 或 pi @liziy/plan-guard details.tasks）
    if (this.applyAuthoritativeTodoDetails(detailsRec)) {
      return;
    }

    // 2. 文件型 Markdown Todo 监听 (write / edit / replace / ast_edit 命中 todo.md / tasks.md / plan.md)
    if (FILE_MUTATION_TOOLS.has(lower)) {
      const targetPath = extractToolFilePath(args);
      if (targetPath && TODO_MARKDOWN_PATH_RE.test(targetPath)) {
        this.applyMarkdownFileTodoUpdate(
          targetPath,
          args,
          params.cwd ?? this.cwd
        );
      }
      return;
    }

    if (!args) return;

    // 3. omp todo 的 op 操作 ("init"|"start"|"done"|"rm"|"drop"|"append"|"clear"|"abandon")
    const rawOp =
      typeof args.op === 'string'
        ? args.op
        : typeof args.operation === 'string'
          ? args.operation
          : null;
    if (rawOp && (lower.includes('todo') || lower === 'plan')) {
      this.applyOmpTodoOpArgs(args, rawOp);
      return;
    }

    // 4. pi @liziy/plan-guard 的 action 操作 ("create"|"update"|"delete"|"clear")
    const rawAction = typeof args.action === 'string' ? args.action : null;
    if (
      rawAction &&
      (lower.includes('plan') || lower.includes('todo') || lower.includes('task'))
    ) {
      this.applyPlanGuardActionArgs(args, rawAction);
      return;
    }

    // 5. TaskCreate / TaskUpdate
    if (lower === 'taskcreate' || lower === 'task_create') {
      const created = this.parseRawTodoNode(args);
      if (created && created.text) {
        this.todoItems.push(created);
        this.recomputeTodoSnapshot();
      }
      return;
    }

    if (lower === 'taskupdate' || lower === 'task_update') {
      this.upsertSingleTodoFromRecord(args);
      this.recomputeTodoSnapshot();
      return;
    }

    // 6. TodoWrite 或通用 args.todos / args.items / args.tasks / args.phases
    if (
      !lower.includes('todo') &&
      !lower.includes('plan') &&
      !Array.isArray(args.todos)
    ) {
      return;
    }

    if (Array.isArray(args.phases)) {
      this.todoItems = this.parsePhasesList(args.phases);
      this.recomputeTodoSnapshot();
      return;
    }

    if (Array.isArray(args.list) && (lower.includes('todo') || lower === 'plan')) {
      this.todoItems = this.parsePhasesList(args.list);
      this.recomputeTodoSnapshot();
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

    const parsed: InternalTodoItem[] = [];
    for (const rawItem of rawList) {
      const item = this.parseRawTodoNode(rawItem);
      if (item) {
        parsed.push(item);
      }
    }

    this.todoItems = parsed;
    this.recomputeTodoSnapshot();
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

    const pathVal = extractToolFilePath(args);
    if (pathVal) {
      const skillName = extractSkillNameFromPath(pathVal);
      if (skillName) {
        this.addSkill(skillName);
      }
    }
  }
}
