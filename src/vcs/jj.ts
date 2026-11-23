import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface JjStatusSnapshot {
  isRepo: boolean;
  changeId: string | null;
  bookmarks: string[];
  dirty: boolean;
  conflict: boolean;
  description: string | null;
}

export interface JjProbeOptions {
  cwd?: string;
  ttlMs?: number;
  timeoutMs?: number;
  onUpdate?: (snapshot: JjStatusSnapshot) => void;
  execJjImpl?: (args: string[], cwd: string, timeoutMs: number) => Promise<string>;
}

const EMPTY_JJ_SNAPSHOT: JjStatusSnapshot = {
  isRepo: false,
  changeId: null,
  bookmarks: [],
  dirty: false,
  conflict: false,
  description: null,
};

/**
 * 向上查找父目录是否存在 .jj 目录（不存在则 0 开销直接跳过，绝不盲目 spawn jj 进程）
 */
export function findJjRoot(startCwd: string): string | null {
  let current = path.resolve(startCwd);
  for (let i = 0; i < 32; i++) {
    const candidate = path.join(current, '.jj');
    try {
      const stat = fs.statSync(candidate);
      if (stat.isDirectory()) {
        return current;
      }
    } catch {
      // not found at this level
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * 解析 jj log -r @ --no-graph -T 模板输出
 * 模板格式: change_id.short(8) \t bookmarks \t empty \t conflict \t description.first_line()
 */
export function parseJjTemplateOutput(output: string): JjStatusSnapshot {
  const line = output.trim().split('\n')[0]?.trim() ?? '';
  if (!line) {
    return { ...EMPTY_JJ_SNAPSHOT };
  }

  const parts = line.split('\t');
  const changeId = parts[0]?.trim() || null;
  const rawBookmarks = parts[1]?.trim() || '';
  const emptyFlag = parts[2]?.trim().toLowerCase() ?? 'true';
  const conflictFlag = parts[3]?.trim().toLowerCase() ?? 'false';
  const rawDesc = parts[4]?.trim() || null;

  const bookmarks = rawBookmarks
    ? rawBookmarks
        .split(/\s+/)
        .map((b) => b.trim())
        .filter(Boolean)
    : [];

  return {
    isRepo: Boolean(changeId),
    changeId,
    bookmarks,
    dirty: emptyFlag === 'false',
    conflict: conflictFlag === 'true',
    description: rawDesc,
  };
}

function defaultExecJj(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'jj',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

const JJ_LOG_TEMPLATE =
  'change_id.short(8) ++ "\\t" ++ bookmarks ++ "\\t" ++ empty ++ "\\t" ++ conflict ++ "\\t" ++ description.first_line()';

export class JjProbe {
  private cwd: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private onUpdate: ((snapshot: JjStatusSnapshot) => void) | undefined;
  private readonly execJj: (args: string[], cwd: string, timeoutMs: number) => Promise<string>;

  private cachedSnapshot: JjStatusSnapshot = { ...EMPTY_JJ_SNAPSHOT };
  private lastCheckedAtMs = 0;
  private inFlight: Promise<JjStatusSnapshot> | null = null;

  constructor(options: JjProbeOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.ttlMs = options.ttlMs ?? 3_000;
    this.timeoutMs = options.timeoutMs ?? 1_500;
    this.onUpdate = options.onUpdate;
    this.execJj = options.execJjImpl ?? defaultExecJj;
  }

  public setCwd(cwd: string): void {
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      this.cachedSnapshot = { ...EMPTY_JJ_SNAPSHOT };
      this.lastCheckedAtMs = 0;
    }
  }

  public setOnUpdate(cb: ((snapshot: JjStatusSnapshot) => void) | undefined): void {
    this.onUpdate = cb;
  }

  /**
   * 同步非阻塞读取 Jujutsu 状态；若向上父目录不存在 .jj，0 开销直接返回 isRepo: false
   */
  public getSnapshot(): JjStatusSnapshot {
    const nowMs = Date.now();
    if (nowMs - this.lastCheckedAtMs >= this.ttlMs) {
      const root = findJjRoot(this.cwd);
      if (!root) {
        this.lastCheckedAtMs = nowMs;
        this.cachedSnapshot = { ...EMPTY_JJ_SNAPSHOT };
        return this.cachedSnapshot;
      }
      void this.refresh();
    }
    return this.cachedSnapshot;
  }

  public async refresh(): Promise<JjStatusSnapshot> {
    const root = findJjRoot(this.cwd);
    if (!root) {
      this.lastCheckedAtMs = Date.now();
      this.cachedSnapshot = { ...EMPTY_JJ_SNAPSHOT };
      return this.cachedSnapshot;
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const task = (async (): Promise<JjStatusSnapshot> => {
      try {
        const out = await this.execJj(
          ['log', '-r', '@', '--no-graph', '--ignore-working-copy', '-T', JJ_LOG_TEMPLATE],
          root,
          this.timeoutMs
        );
        const parsed = parseJjTemplateOutput(out);
        this.cachedSnapshot = parsed;
        this.lastCheckedAtMs = Date.now();
        if (this.onUpdate) {
          this.onUpdate(parsed);
        }
        return parsed;
      } catch {
        this.cachedSnapshot = { ...EMPTY_JJ_SNAPSHOT };
        this.lastCheckedAtMs = Date.now();
        return this.cachedSnapshot;
      } finally {
        this.inFlight = null;
      }
    })();

    this.inFlight = task;
    return task;
  }
}
