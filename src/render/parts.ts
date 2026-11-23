import { t } from '../i18n/index.ts';
import {
  formatDuration,
  formatEffortGlyph,
  formatUsd,
} from '../utils/format.ts';
import { getFileHref, safeHyperlink } from '../utils/hyperlinks.ts';
import { sanitizeDisplayText } from '../utils/sanitize.ts';
import { normalizeGitRemoteUrl } from '../vcs/git.ts';
import {
  critical,
  cyan,
  dim,
  git,
  gitBranch,
  green,
  label,
  model,
  project,
  red,
  warning,
  yellow,
} from './colors.ts';
import type { HudRenderFrame } from './frame.ts';

function formatModelName(rawName: string, mode: 'full' | 'compact' | 'short'): string {
  const clean = sanitizeDisplayText(rawName);
  if (!clean) {
    return 'Unknown';
  }
  if (mode === 'full') {
    return clean;
  }
  // Remove vendor prefix like "anthropic/" or "google/"
  const withoutSlash = clean.includes('/') ? (clean.split('/').pop() ?? clean) : clean;
  if (mode === 'compact') {
    return withoutSlash.replace(/-\d{8}$/, '');
  }
  // 'short': shorten common prefixes
  return withoutSlash
    .replace(/-\d{8}$/, '')
    .replace(/^claude-\d+(?:-\d+)?-/i, 'claude-')
    .replace(/^gemini-(\d+(?:\.\d+)?)-/i, 'gemini-$1-');
}

function stripDuplicateEffortSuffix(name: string, effortLevel: string | null): string {
  if (!effortLevel) {
    return name;
  }
  const escaped = effortLevel.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!escaped) {
    return name;
  }
  const trailingRe = new RegExp(`(?:\\s*\\(${escaped}\\)|\\s*\\[${escaped}\\]|:${escaped})$`, 'i');
  return name.replace(trailingRe, '').trim();
}

export function renderModelBadge(f: HudRenderFrame): string {
  if (!f.config.display.showModel) {
    return '';
  }

  const colors = f.config.colors;
  const rawModelName =
    f.config.display.modelOverride?.trim() ||
    f.model.displayName?.trim() ||
    f.model.id?.trim() ||
    'Unknown';

  const formattedModel = stripDuplicateEffortSuffix(
    formatModelName(rawModelName, f.config.display.modelFormat),
    f.model.effortLevel
  );

  let effortSuffix = '';
  const effort = sanitizeDisplayText(f.model.effortLevel ?? '');
  if (f.config.display.showEffortLevel && effort && effort.toLowerCase() !== 'none' && effort.toLowerCase() !== 'off') {
    const glyph = formatEffortGlyph(effort);
    const fmt = f.config.display.effortFormat;
    if (fmt === 'symbol') {
      effortSuffix = glyph ? ` ${glyph}` : '';
    } else if (fmt === 'text') {
      effortSuffix = ` ${effort}`;
    } else {
      effortSuffix = glyph ? ` ${glyph} ${effort}` : ` ${effort}`;
    }
  }

  const customProvider = sanitizeDisplayText(f.config.display.providerName ?? '').trim();
  const modelProvider = sanitizeDisplayText(f.model.provider ?? '').trim();
  const providerRaw = customProvider || modelProvider;
  const showProvider =
    f.config.display.showProvider &&
    Boolean(providerRaw) &&
    providerRaw.toLowerCase() !== formattedModel.toLowerCase();

  const inner = showProvider
    ? `${providerRaw} | ${formattedModel}${effortSuffix}`
    : `${formattedModel}${effortSuffix}`;

  return model(`[${inner}]`, colors);
}

function formatCwdByLevels(cwd: string, levels: 1 | 2 | 3 | 'full'): string {
  const clean = sanitizeDisplayText(cwd);
  if (!clean) {
    return '';
  }
  if (levels === 'full') {
    return clean;
  }
  const normalized = clean.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || normalized === '/') {
    return '/';
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= levels) {
    return parts.join('/');
  }
  return parts.slice(-levels).join('/');
}

export function renderProjectPart(f: HudRenderFrame): string | null {
  if (!f.config.display.showProject) {
    return null;
  }

  const colors = f.config.colors;
  const segments: string[] = [];

  if (f.project.cwd) {
    const pathText = formatCwdByLevels(f.project.cwd, f.config.pathLevels);
    const href = getFileHref(f.project.cwd);
    segments.push(project(safeHyperlink(href, pathText, f.unicode), colors));
  }

  if (f.config.gitStatus.enabled && f.git?.isRepo && f.git.branch) {
    const branchClean = sanitizeDisplayText(f.git.branch);
    const cleanRemote = f.git.remoteUrl
      ? f.git.remoteUrl.replace(/[\x00-\x1f\x7f-\x9f]/g, '')
      : null;
    const webUrl = normalizeGitRemoteUrl(cleanRemote) ?? '';
    const linkedBranch = gitBranch(safeHyperlink(webUrl, branchClean, f.unicode), colors);

    const flags: string[] = [];
    if (f.config.gitStatus.showDirty && f.git.dirty) {
      flags.push(yellow('*'));
    }

    if (f.config.gitStatus.showAheadBehind) {
      if (f.git.ahead > 0) {
        const aheadText = `↑${f.git.ahead}`;
        if (f.git.ahead >= f.config.gitStatus.pushCriticalThreshold) {
          flags.push(critical(aheadText, colors));
        } else if (f.git.ahead >= f.config.gitStatus.pushWarningThreshold) {
          flags.push(warning(aheadText, colors));
        } else {
          flags.push(green(aheadText));
        }
      }
      if (f.git.behind > 0) {
        flags.push(yellow(`↓${f.git.behind}`));
      }
    }

    if (f.config.gitStatus.showFileStats) {
      const stats: string[] = [];
      if (f.git.added > 0) stats.push(green(`+${f.git.added}`));
      if (f.git.modified > 0) stats.push(yellow(`~${f.git.modified}`));
      if (f.git.deleted > 0) stats.push(red(`-${f.git.deleted}`));
      if (f.git.untracked > 0) stats.push(dim(`?${f.git.untracked}`));
      if (stats.length > 0) {
        flags.push(stats.join(' '));
      }
    }

    const flagStr = flags.length > 0 ? ` ${flags.join('')}` : '';
    const gitPrefix = f.config.display.useNerdFonts && f.unicode ? '\ue0a0 git:(' : 'git:(';
    segments.push(`${git(gitPrefix, colors)}${linkedBranch}${flagStr}${git(')', colors)}`);
  }

  if (f.config.jjStatus.enabled && f.jj?.isRepo && f.jj.changeId) {
    const jjParts: string[] = [];
    if (f.config.jjStatus.showChangeId) {
      jjParts.push(cyan(sanitizeDisplayText(f.jj.changeId)));
    }
    if (f.config.jjStatus.showBookmarks && f.jj.bookmarks.length > 0) {
      jjParts.push(
        gitBranch(
          f.jj.bookmarks.map((b) => sanitizeDisplayText(b)).join(','),
          colors
        )
      );
    }
    if (f.jj.dirty) {
      jjParts.push(yellow('*'));
    }
    if (f.config.jjStatus.showConflict && f.jj.conflict) {
      jjParts.push(red('!conflict'));
    }
    if (jjParts.length > 0) {
      segments.push(`${git('jj:(', colors)}${jjParts.join(' ')}${git(')', colors)}`);
    }
  }

  return segments.length > 0 ? segments.join(' ') : null;
}

export function renderRuntimeVersionPart(f: HudRenderFrame): string | null {
  if (!f.config.display.showRuntimeVersion) {
    return null;
  }
  const hostName = f.hostKind === 'omp' ? 'omp' : f.hostKind === 'pi' ? 'pi' : 'agent';
  const ver = sanitizeDisplayText(f.runtimeVersion ?? '');
  const text = ver ? `${hostName} ${ver.startsWith('v') ? ver : `v${ver}`}` : hostName;
  return label(text, f.config.colors);
}

export function renderSessionNamePart(f: HudRenderFrame): string | null {
  if (!f.config.display.showSessionName || !f.project.sessionName) {
    return null;
  }
  const clean = sanitizeDisplayText(f.project.sessionName);
  if (!clean) {
    return null;
  }
  return cyan(`"${clean}"`);
}

export function renderDurationPart(f: HudRenderFrame): string | null {
  if (!f.config.display.showDuration || f.project.durationMs <= 0) {
    return null;
  }
  return dim(formatDuration(f.project.durationMs));
}

export function renderCostPart(f: HudRenderFrame): string | null {
  if (!f.config.display.showCost) {
    return null;
  }
  const total = f.metrics.totalCostUsd;
  const daily = f.metrics.dailyCostUsd;
  const colors = f.config.colors;

  if (total <= 0 && (!daily || daily <= 0)) {
    return null;
  }

  const totalFormatted = formatUsd(total);
  if (f.config.display.showDailyCost && daily !== undefined && daily > total) {
    return `${label(t('label.cost'), colors)} ${yellow(totalFormatted)} ${dim(`(${t('label.today')}: ${formatUsd(daily)})`)}`;
  }
  return `${label(t('label.cost'), colors)} ${yellow(totalFormatted)}`;
}

export function renderSpeedPart(f: HudRenderFrame): string | null {
  if (
    !f.config.display.showSpeed ||
    f.metrics.speedTokPerSec === null ||
    !Number.isFinite(f.metrics.speedTokPerSec) ||
    f.metrics.speedTokPerSec <= 0
  ) {
    return null;
  }
  const speedStr = f.metrics.speedTokPerSec >= 100
    ? `${Math.round(f.metrics.speedTokPerSec)}`
    : f.metrics.speedTokPerSec.toFixed(1);
  return `${cyan(speedStr)} ${dim(t('format.tokPerSec'))}`;
}
