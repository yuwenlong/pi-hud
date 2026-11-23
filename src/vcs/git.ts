import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface GitStatusSnapshot {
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
  worktree: boolean;
  fetchedAtMs: number;
}

export interface GitProbeOptions {
  cwd?: string;
  ttlMs?: number;
  timeoutMs?: number;
  onUpdate?: (snapshot: GitStatusSnapshot) => void;
  execGitImpl?: (args: string[], cwd: string, timeoutMs: number) => Promise<string>;
}

/**
 * 将 git remote.origin.url 归一化为 https://... URL 供 OSC 8 超链接使用
 */
export function normalizeGitRemoteUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  let trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // git@github.com:owner/repo.git
  const scpMatch = /^git@([^:]+):(.+?)(?:\.git)?$/i.exec(trimmed);
  if (scpMatch && scpMatch[1] && scpMatch[2]) {
    return `https://${scpMatch[1]}/${scpMatch[2]}`;
  }

  // ssh://git@github.com/owner/repo.git
  const sshMatch = /^ssh:\/\/(?:[^@]+@)?([^/]+)\/(.+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch && sshMatch[1] && sshMatch[2]) {
    const host = sshMatch[1].replace(/:\d+$/, '');
    return `https://${host}/${sshMatch[2]}`;
  }

  // https://github.com/owner/repo.git
  if (/^https?:\/\//i.test(trimmed)) {
    trimmed = trimmed.replace(/\/\/[^@]+@/, '//');
    trimmed = trimmed.replace(/\.git$/i, '');
    return trimmed;
  }

  return null;
}

/**
 * 解析 git status --porcelain=v2 --branch 输出
 */
export function parseGitPorcelainV2(
  output: string,
  remoteUrl: string | null = null,
  worktree = false,
  nowMs = Date.now()
): GitStatusSnapshot {
  let branch: string | null = null;
  let oid: string | null = null;
  let ahead = 0;
  let behind = 0;
  let modified = 0;
  let added = 0;
  let deleted = 0;
  let untracked = 0;

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;

    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.head ')) {
        const head = line.slice('# branch.head '.length).trim();
        branch = head === '(detached)' ? null : head;
      } else if (line.startsWith('# branch.oid ')) {
        const rawOid = line.slice('# branch.oid '.length).trim();
        if (rawOid && rawOid !== '(initial)') {
          oid = rawOid.slice(0, 7);
        }
      } else if (line.startsWith('# branch.ab ')) {
        const abMatch = /\+(\d+)\s+-(\d+)/.exec(line);
        if (abMatch) {
          ahead = Number(abMatch[1]) || 0;
          behind = Number(abMatch[2]) || 0;
        }
      }
      continue;
    }

    if (line.startsWith('? ')) {
      untracked += 1;
      continue;
    }

    if (line.startsWith('u ')) {
      modified += 1;
      continue;
    }

    if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4);
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';

      if (x === 'A' || y === 'A') {
        added += 1;
      } else if (x === 'D' || y === 'D') {
        deleted += 1;
      } else if (x !== '.' || y !== '.') {
        modified += 1;
      }
    }
  }

  if (!branch && oid) {
    branch = `@${oid}`;
  }

  const dirty = modified > 0 || added > 0 || deleted > 0 || untracked > 0;

  return {
    isRepo: true,
    branch,
    dirty,
    ahead,
    behind,
    modified,
    added,
    deleted,
    untracked,
    remoteUrl,
    worktree,
    fetchedAtMs: nowMs,
  };
}

function defaultExecGit(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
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

function detectGitWorktreeSync(cwd: string): boolean {
  let current = path.resolve(cwd);
  for (let i = 0; i < 32; i++) {
    const dotGit = path.join(current, '.git');
    try {
      const stat = fs.statSync(dotGit);
      // .git 为文件而非目录时代表处于 git worktree 或 submodule
      return stat.isFile();
    } catch {
      // not found at this level
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

export class GitProbe {
  private cwd: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private onUpdate: ((snapshot: GitStatusSnapshot) => void) | undefined;
  private readonly execGit: (args: string[], cwd: string, timeoutMs: number) => Promise<string>;

  private cachedSnapshot: GitStatusSnapshot | null = null;
  private cachedRemoteUrl: string | null | undefined = undefined;
  private cachedWorktree: boolean | undefined = undefined;
  private inFlight: Promise<GitStatusSnapshot> | null = null;

  constructor(options: GitProbeOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.ttlMs = options.ttlMs ?? 3_000;
    this.timeoutMs = options.timeoutMs ?? 1_500;
    this.onUpdate = options.onUpdate;
    this.execGit = options.execGitImpl ?? defaultExecGit;
  }

  public setCwd(cwd: string): void {
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      this.cachedSnapshot = null;
      this.cachedRemoteUrl = undefined;
      this.cachedWorktree = undefined;
    }
  }

  public setOnUpdate(cb: ((snapshot: GitStatusSnapshot) => void) | undefined): void {
    this.onUpdate = cb;
  }

  /**
   * 同步非阻塞获取当前 Git 状态；
   * 若异步探测尚未返回，支持用宿主 footerData?.getGitBranch?.() 提供的 fallbackBranch 作为首帧即时分支名！
   */
  public getSnapshot(fallbackBranch?: string | null): GitStatusSnapshot {
    const nowMs = Date.now();
    if (!this.cachedSnapshot || nowMs - this.cachedSnapshot.fetchedAtMs >= this.ttlMs) {
      void this.refresh();
    }

    if (this.cachedSnapshot) {
      return this.cachedSnapshot;
    }

    if (fallbackBranch) {
      return {
        isRepo: true,
        branch: fallbackBranch,
        dirty: false,
        ahead: 0,
        behind: 0,
        modified: 0,
        added: 0,
        deleted: 0,
        untracked: 0,
        remoteUrl: this.cachedRemoteUrl ?? null,
        worktree: this.cachedWorktree ?? false,
        fetchedAtMs: 0,
      };
    }

    return {
      isRepo: false,
      branch: null,
      dirty: false,
      ahead: 0,
      behind: 0,
      modified: 0,
      added: 0,
      deleted: 0,
      untracked: 0,
      remoteUrl: null,
      worktree: false,
      fetchedAtMs: 0,
    };
  }

  public async refresh(): Promise<GitStatusSnapshot> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const cwd = this.cwd;
    const task = (async (): Promise<GitStatusSnapshot> => {
      try {
        if (this.cachedWorktree === undefined) {
          this.cachedWorktree = detectGitWorktreeSync(cwd);
        }

        const statusOut = await this.execGit(
          ['status', '--porcelain=v2', '--branch'],
          cwd,
          this.timeoutMs
        );

        if (this.cachedRemoteUrl === undefined) {
          try {
            const rawRemote = await this.execGit(
              ['config', '--get', 'remote.origin.url'],
              cwd,
              this.timeoutMs
            );
            this.cachedRemoteUrl = normalizeGitRemoteUrl(rawRemote);
          } catch {
            this.cachedRemoteUrl = null;
          }
        }

        const snapshot = parseGitPorcelainV2(
          statusOut,
          this.cachedRemoteUrl ?? null,
          this.cachedWorktree ?? false,
          Date.now()
        );
        this.cachedSnapshot = snapshot;
        if (this.onUpdate) {
          this.onUpdate(snapshot);
        }
        return snapshot;
      } catch {
        const empty: GitStatusSnapshot = {
          isRepo: false,
          branch: null,
          dirty: false,
          ahead: 0,
          behind: 0,
          modified: 0,
          added: 0,
          deleted: 0,
          untracked: 0,
          remoteUrl: null,
          worktree: false,
          fetchedAtMs: Date.now(),
        };
        this.cachedSnapshot = empty;
        return empty;
      } finally {
        this.inFlight = null;
      }
    })();

    this.inFlight = task;
    return task;
  }
}
