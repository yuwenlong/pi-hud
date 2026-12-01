import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { createDefaultConfig } from '../src/config/defaults.ts';
import { applyPreset, CONFIG_PRESETS } from '../src/config/presets.ts';
import { HudSessionAdapter } from '../src/host/adapter.ts';
import type { HudExtensionAPI, HudExtensionContext } from '../src/host/sdk-types.ts';
import {
  computeIdleMinuteSignature,
  hasQuotaWindowJustExpired,
  HudUIController,
} from '../src/host/ui-controller.ts';
import { setLanguage, t } from '../src/i18n/index.ts';
import { extractMarkdownTodos, MetricsCollector } from '../src/metrics/collector.ts';
import {
  hasExpiredWindowSinceLastFetch,
  mergeQuotaWindowMonotonic,
  QuotaEngine,
} from '../src/quota/engine.ts';
import {
  isQuotaWindowActive,
  isQuotaWindowExpired,
  isQuotaWindowLimitActive,
} from '../src/quota/types.ts';
import type { ProviderQuotaSnapshot } from '../src/quota/types.ts';
import {
  createRenderFrame,
  getQuotaColor,
  isProviderDisabled,
  renderActiveUsageParts,
  renderAgentLines,
  renderContextLine,
  renderExtensionStatusesLine,
  renderHud,
  renderModelBadge,
  renderOmpStatusSummary,
  renderProjectPart,
  renderQuotaExtraLines,
  renderTodosLine,
  renderToolsLine,
  selectActiveModelWindows,
  stripAnsi,
  visibleWidth,
} from '../src/render/index.ts';
import type {
  HudRenderFrame,
  RenderProviderQuota,
} from '../src/render/index.ts';

function makeBaseFrame(overrides?: Partial<HudRenderFrame>): HudRenderFrame {
  const config = createDefaultConfig();
  config.language = 'en';
  const base = createRenderFrame({
    now: 1_760_000_000_000,
    width: 120,
    hostKind: 'pi',
    runtimeVersion: '1.5.2',
    config,
    model: {
      id: 'claude-3-7-sonnet-20250219',
      displayName: 'Claude 3.7 Sonnet',
      provider: 'Anthropic',
      effortLevel: 'xhigh',
    },
    project: {
      cwd: '/workspace/pi-hud',
      sessionName: 'feat-hud',
      durationMs: 125_000,
    },
    git: {
      isRepo: true,
      branch: 'main',
      dirty: true,
      ahead: 2,
      behind: 0,
      modified: 3,
      added: 1,
      deleted: 0,
      untracked: 1,
      remoteUrl: 'https://github.com/example/pi-hud.git',
    },
    jj: null,
    context: {
      tokens: 76_000,
      contextWindow: 200_000,
      percent: 38,
    },
    quota: {
      active: {
        provider: 'anthropic',
        adapterId: 'anthropic',
        displayName: 'Claude',
        kind: 'windows',
        status: 'ok',
        fiveHour: {
          id: '5h',
          label: '5h',
          remainingPercent: 74.57,
          usedPercent: 25.43,
          resetsAtMs: 1_760_000_000_000 + 4 * 3600_000 + 38 * 60_000,
        },
        weekly: {
          id: '7d',
          label: 'Wk',
          remainingPercent: 61.2,
          usedPercent: 38.8,
          resetsAtMs: 1_760_000_000_000 + 3 * 86400_000,
        },
        monthly: null,
        balance: null,
        models: [],
        fetchedAtMs: 1_760_000_000_000,
      },
      all: [],
    },
    metrics: {
      totalCostUsd: 0.0523,
      dailyCostUsd: 0.42,
      speedTokPerSec: 45.2,
      cacheHitRate: 86.4,
      promptCache: {
        warm: true,
        expiresAtMs: 1_760_000_000_000 + 240_000,
      },
      sessionTokens: {
        input: 12_000,
        output: 3_000,
        cacheRead: 45_000,
        cacheWrite: 3_000,
        total: 63_000,
        turns: 6,
      },
      compactions: 1,
      ram: {
        usedBytes: 12.3 * 1024 ** 3,
        totalBytes: 63.5 * 1024 ** 3,
        percent: 19,
      },
      envCounts: {
        rules: 2,
        rulesLabel: 'AGENTS.md',
        mcp: 6,
        mcpErrors: [],
        extensions: 3,
        skills: 4,
      },
      tools: [
        { id: 't1', name: 'bash', target: 'npm test', status: 'running', count: 1 },
        { id: 't2', name: 'read', status: 'completed', count: 4 },
        { id: 't3', name: 'edit', status: 'completed', count: 2 },
      ],
      agents: [
        {
          id: 'a1',
          name: 'coder',
          model: 'Gemini 4 Argon',
          effort: 'high',
          description: '编码任务',
          status: 'running',
          elapsedMs: 12_000,
        },
      ],
      todos: {
        completed: 2,
        total: 5,
        currentTask: 'Implement render engine',
      },
      activeSkills: ['hud', 'hud-config'],
      extensionStatuses: [
        { key: 'pi-hud', text: 'internal-should-be-filtered' },
        { key: 'rtk', text: 'active' },
        { key: 'mcp', text: '6 connected' },
        { key: 'plan-guard', text: 'ready' },
      ],
    },
  });

  return {
    ...base,
    ...overrides,
  };
}

describe('src/render/**', () => {
  it('getQuotaColor matches agy-hud / claude-hud color thresholds (<=10 red, <=25 brightMagenta, >25 brightBlue)', () => {
    assert.equal(getQuotaColor(10), '\x1b[31m');
    assert.equal(getQuotaColor(5), '\x1b[31m');
    assert.equal(getQuotaColor(25), '\x1b[95m');
    assert.equal(getQuotaColor(15), '\x1b[95m');
    assert.equal(getQuotaColor(26), '\x1b[94m');
    assert.equal(getQuotaColor(80), '\x1b[94m');
  });

  it('renderModelBadge handles provider, effort formats, model formats, and strips duplicate effort suffixes', () => {
    const f = makeBaseFrame();
    const badgeFull = stripAnsi(renderModelBadge(f));
    assert.equal(badgeFull, '[Anthropic | Claude 3.7 Sonnet ◕ xhigh]');

    // Strip duplicate (xhigh) or :xhigh from model display name
    f.model.displayName = 'Claude 3.7 Sonnet (xhigh)';
    assert.equal(stripAnsi(renderModelBadge(f)), '[Anthropic | Claude 3.7 Sonnet ◕ xhigh]');

    f.model.displayName = 'Claude 3.7 Sonnet:xhigh';
    assert.equal(stripAnsi(renderModelBadge(f)), '[Anthropic | Claude 3.7 Sonnet ◕ xhigh]');

    // effortFormat: symbol / text
    f.config.display.effortFormat = 'symbol';
    assert.equal(stripAnsi(renderModelBadge(f)), '[Anthropic | Claude 3.7 Sonnet ◕]');

    f.config.display.effortFormat = 'text';
    assert.equal(stripAnsi(renderModelBadge(f)), '[Anthropic | Claude 3.7 Sonnet xhigh]');

    // modelFormat: compact / short
    f.config.display.effortFormat = 'both';
    f.config.display.showProvider = false;
    f.model.displayName = 'anthropic/claude-3-7-sonnet-20250219';
    f.config.display.modelFormat = 'compact';
    assert.equal(stripAnsi(renderModelBadge(f)), '[claude-3-7-sonnet ◕ xhigh]');

    f.config.display.modelFormat = 'short';
    assert.equal(stripAnsi(renderModelBadge(f)), '[claude-sonnet ◕ xhigh]');
  });

  it('renderContextLine renders percentage + token breakdown and safely renders "--" when percent is null', () => {
    const f = makeBaseFrame();
    const normalLine = stripAnsi(renderContextLine(f) ?? '');
    assert.match(normalLine, /Context\s+[█░]{10}\s+38%\s+\(in: 12k, cache: 48k, out: 3k\)/);

    const compactedFrame = makeBaseFrame({
      context: {
        tokens: null,
        contextWindow: 200_000,
        percent: null,
      },
    });
    const nullLine = stripAnsi(renderContextLine(compactedFrame) ?? '');
    assert.match(nullLine, /Context\s+░{10}\s+--/);
  });

  it('renderActiveUsageParts supports active windows, model-scoped buckets, DeepSeek balance, and api-key-only graceful fallback', () => {
    // 1. Active windows (5h + 7d)
    const f = makeBaseFrame();
    const parts = renderActiveUsageParts(f, 'compact').map(stripAnsi);
    assert.equal(parts.length, 2);
    assert.match(parts[0], /5h:\s+[█░]{6}\s+74\.57%\s+~4h 38m/);
    assert.match(parts[1], /Wk:\s+[█░]{6}\s+61\.20%\s+~3d/);

    // 2. Model-scoped quota bucket matching (e.g. Antigravity Argon vs Hydrogen)
    const agyQuota: RenderProviderQuota = {
      provider: 'google-antigravity',
      adapterId: 'antigravity',
      displayName: 'Antigravity',
      kind: 'windows',
      status: 'ok',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAtMs: f.now,
      models: [
        {
          modelId: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          groupKey: 'argon',
          primaryWindow: {
            id: 'argon-5h',
            label: 'Argon',
            remainingPercent: 82.5,
            usedPercent: 17.5,
            resetsAtMs: f.now + 7200_000,
          },
        },
        {
          modelId: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          groupKey: 'hydrogen',
          primaryWindow: {
            id: 'hydrogen-5h',
            label: 'Hydrogen',
            remainingPercent: 45,
            usedPercent: 55,
            resetsAtMs: f.now + 3600_000,
          },
        },
      ],
    };
    const matched = selectActiveModelWindows(agyQuota, 'google/gemini-4-argon');
    assert.equal(matched.matchedModel?.modelId, 'gemini-4-argon');
    assert.equal(matched.fiveHour?.remainingPercent, 82.5);

    // 3. DeepSeek balance mode
    const dsFrame = makeBaseFrame({
      quota: {
        active: {
          provider: 'deepseek',
          adapterId: 'deepseek',
          displayName: 'DeepSeek',
          kind: 'balance',
          status: 'ok',
          fiveHour: null,
          weekly: null,
          monthly: null,
          balance: {
            amount: 42.5,
            currency: 'CNY',
            symbol: '¥',
            formatted: '¥42.50',
          },
          models: [],
          fetchedAtMs: 1_760_000_000_000,
        },
        all: [],
      },
    });
    const dsParts = renderActiveUsageParts(dsFrame, 'compact').map(stripAnsi);
    assert.equal(dsParts.length, 1);
    assert.match(dsParts[0], /Balance:\s+DeepSeek\s+¥42\.50/);

    // 4. Pure API-Key model fallback (no fake 0% or error)
    const apiKeyFrame = makeBaseFrame({
      model: {
        id: 'gpt-4.1',
        displayName: 'GPT-4.1',
        provider: 'OpenAI',
        effortLevel: 'high',
      },
      quota: {
        active: {
          provider: 'openai',
          displayName: 'OpenAI',
          kind: 'api-key-only',
          status: 'api-key-only',
          fiveHour: null,
          weekly: null,
          monthly: null,
          balance: null,
          models: [],
          fetchedAtMs: 1_760_000_000_000,
        },
        all: [],
      },
    });
    const fallbackParts = renderActiveUsageParts(apiKeyFrame, 'compact').map(stripAnsi);
    assert.equal(fallbackParts.length, 1);
    assert.match(fallbackParts[0], /API Key:\s+OpenAI\s+·\s+\$0\.05\s+·\s+63k tok/);
    assert.doesNotMatch(fallbackParts[0], /0%|error|failed/i);
  });

  it('renders expired quota windows reset to 100% without countdown and only flags limits for live windows', () => {
    const f = makeBaseFrame();
    const expiredAt = f.now - 1_000;

    // Active mode: expired 0% window renders as full quota with no reset countdown
    f.quota.active = {
      ...f.quota.active!,
      fiveHour: {
        id: '5h',
        label: '5h',
        remainingPercent: 0,
        usedPercent: 100,
        resetsAtMs: expiredAt,
        limitReached: true,
      },
      weekly: null,
    };
    const activeParts = renderActiveUsageParts(f, 'compact').map(stripAnsi);
    assert.equal(activeParts.length, 1);
    assert.match(activeParts[0], /5h:\s+[█░]{6}\s+100\.00%/);
    assert.equal(activeParts[0].includes('~'), false);

    // Expired window must not surface the limit warning in expanded table layout
    f.config.display.quotaStyle = 'table';
    f.quota.all = [f.quota.active!];
    const expiredTable = renderHud(f).map(stripAnsi).join('\n');
    assert.equal(expiredTable.includes(t('status.limitReached')), false);
    assert.match(expiredTable, /5h\s+[█░]+\s+100\.00%/);

    // Live 0% window still warns
    f.quota.active = {
      ...f.quota.active!,
      fiveHour: {
        id: '5h',
        label: '5h',
        remainingPercent: 0,
        usedPercent: 100,
        resetsAtMs: f.now + 3_600_000,
        limitReached: true,
      },
    };
    f.quota.all = [f.quota.active!];
    const liveTable = renderHud(f).map(stripAnsi).join('\n');
    assert.ok(liveTable.includes(t('status.limitReached')));

    // Compact style also resets expired windows to 100%
    f.config.display.quotaStyle = 'compact';
    f.quota.active = {
      ...f.quota.active!,
      fiveHour: { ...f.quota.active!.fiveHour!, resetsAtMs: expiredAt },
    };
    f.quota.all = [f.quota.active!];
    const compactLine = renderQuotaExtraLines(f).map(stripAnsi).join(' ');
    assert.match(compactLine, /5h███/); // expired window resets to a full bar
    assert.equal(compactLine.includes('░'), false);

    // Helper semantics stay aligned with the renderer
    assert.equal(isQuotaWindowExpired({ resetsAtMs: expiredAt }, f.now), true);
    assert.equal(isQuotaWindowActive({ resetsAtMs: expiredAt }, f.now), false);
    assert.equal(
      isQuotaWindowLimitActive(
        { remainingPercent: 0, limitReached: true, resetsAtMs: expiredAt },
        f.now
      ),
      false
    );
  });

  it('renderQuotaExtraLines renders aligned 2-column multi-provider table with CJK names and active pointer ▸', () => {
    const f = makeBaseFrame();
    f.config.display.quotaStyle = 'table';
    f.config.display.columnWidth = 38;
    f.model.provider = 'kimi';

    const kimiQuota: RenderProviderQuota = {
      provider: 'kimi',
      adapterId: 'kimi',
      displayName: 'Kimi月之暗面',
      kind: 'windows',
      status: 'ok',
      fiveHour: {
        id: '5h',
        label: '5小时',
        remainingPercent: 74.57,
        usedPercent: 25.43,
        resetsAtMs: f.now + 4 * 3600_000 + 38 * 60_000,
      },
      weekly: {
        id: '7d',
        label: '周配额',
        remainingPercent: 52.1,
        usedPercent: 47.9,
        resetsAtMs: f.now + 3 * 86400_000,
      },
      monthly: null,
      balance: null,
      models: [],
      fetchedAtMs: f.now,
    };

    const deepseekQuota: RenderProviderQuota = {
      provider: 'deepseek',
      adapterId: 'deepseek',
      displayName: 'DeepSeek',
      kind: 'balance',
      status: 'ok',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: {
        amount: 42.5,
        currency: 'CNY',
        symbol: '¥',
        formatted: '¥42.50',
      },
      models: [],
      fetchedAtMs: f.now,
    };

    const claudeQuota = f.quota.active!;
    f.quota.active = kimiQuota;
    f.quota.all = [kimiQuota, deepseekQuota, claudeQuota];

    const tableLines = renderQuotaExtraLines(f);
    assert.ok(tableLines.length >= 4);

    // Verify active provider pointer ▸ is present on Kimi cells
    const plainTable = tableLines.map(stripAnsi).join('\n');
    assert.match(plainTable, /▸Kimi月之暗面/);
    assert.match(plainTable, /DeepSeek Balance\s+¥42\.50/);

    // Verify 2-column vertical separator "│" is strictly aligned across rows
    const dataRows = tableLines.slice(1, -1);
    const pipeIndices = dataRows
      .filter((row) => stripAnsi(row).includes('│'))
      .map((row) => {
        const leftPart = stripAnsi(row).split('│')[0];
        return visibleWidth(leftPart);
      });
    assert.ok(pipeIndices.length >= 2);
    for (const idx of pipeIndices) {
      assert.equal(idx, pipeIndices[0], 'Two-column separator │ must align across CJK and ASCII rows');
    }
  });

  it('renderExtensionStatusesLine forwards external extension statuses and filters out pi-hud', () => {
    const f = makeBaseFrame();
    const extLine = stripAnsi(renderExtensionStatusesLine(f) ?? '');
    assert.match(extLine, /rtk: active/);
    assert.match(extLine, /mcp: 6 connected/);
    assert.match(extLine, /plan-guard: ready/);
    assert.doesNotMatch(extLine, /pi-hud/);
  });

  it('renderHud enforces strict maxWidth / terminal width truncation and renderOmpStatusSummary produces compact output', () => {
    const f = makeBaseFrame({ width: 60 });
    f.config.lineLayout = 'expanded';
    const expandedLines = renderHud(f);
    assert.ok(expandedLines.length >= 3);
    for (const line of expandedLines) {
      const w = visibleWidth(line);
      assert.ok(w <= 60, `Line visibleWidth (${w}) exceeded terminal width 60: ${stripAnsi(line)}`);
    }

    f.config.lineLayout = 'compact';
    const compactLines = renderHud(f);
    assert.ok(compactLines.length >= 1);
    for (const line of compactLines) {
      const w = visibleWidth(line);
      assert.ok(w <= 60, `Compact line visibleWidth (${w}) exceeded terminal width 60: ${stripAnsi(line)}`);
    }

    const ompSummary = renderOmpStatusSummary(f);
    assert.match(ompSummary, /\[Claude 3\.7 Sonnet ◕\]/);
    assert.match(ompSummary, /ctx:38%/);
    assert.match(ompSummary, /5h:74\.6%/);
    assert.match(ompSummary, /CH:86%/);
    assert.match(ompSummary, /\$0\.05/);
  });

  it('prevents OSC 8 terminal escape injection via malicious git.remoteUrl and filters disabledQuotaProviders', () => {
    const f = makeBaseFrame();
    f.git = {
      ...f.git!,
      remoteUrl: 'https://github.com/evil/repo\x07\x1b[31mINJECTED',
    };
    const lines = renderHud(f);
    const header = lines[0];
    // Control chars (\x07 and \x1b) inside remoteUrl must be stripped before building OSC 8 hyperlink
    assert.equal(header.includes('\x07\x1b[31mINJECTED'), false);
    assert.equal(header.includes('https://github.com/evil/repo[31mINJECTED'), true);

    // Filter disabledQuotaProviders in active and table modes
    f.config.disabledQuotaProviders = ['anthropic'];
    assert.deepEqual(renderActiveUsageParts(f, 'compact'), []);

    f.config.display.quotaStyle = 'table';
    f.quota.all = [f.quota.active!];
    assert.deepEqual(renderQuotaExtraLines(f), []);

    // Compact auth failure formatting in zh-Hans (e.g. "配额: 鉴权失败 (401)")
    const errFrame = makeBaseFrame();
    errFrame.config.language = 'zh-Hans';
    errFrame.quota.active = {
      ...errFrame.quota.active!,
      status: 'error',
      errorReason: 'HTTP 401 (The API Key appears to be invalid or revoked by provider)',
    };
    renderHud(errFrame);
    const errParts = renderActiveUsageParts(errFrame, 'expanded').map(stripAnsi);
    assert.deepEqual(errParts, ['配额: 鉴权失败 (401)']);
  });

  it('sanitizes providerName, blocks colors CSI injection, and strips credentials from git.remoteUrl in OSC 8 links', () => {
    const f = makeBaseFrame();
    f.config.colors.model = '\x1b[2J\x1b[H';
    f.config.display.providerName = '\x1b[2J\x07Evil\nProvider';
    const badge = renderModelBadge(f);
    assert.equal(badge.includes('\x1b[2J'), false);
    assert.equal(badge.includes('\x1b[H'), false);
    assert.equal(badge.includes('\x07'), false);
    assert.equal(badge.includes('\n'), false);
    assert.ok(badge.includes('\x1b[36m')); // Fallback to default cyan
    assert.match(stripAnsi(badge), /Evil\s*Provider|\[.*Evil/);

    // Strip token/user:pass credentials and convert ssh:// in OSC 8 remote links
    const tokenFrame = makeBaseFrame();
    tokenFrame.git = {
      ...tokenFrame.git!,
      remoteUrl: 'https://ghp_secretToken123@github.com/org/pi-hud.git',
    };
    const tokenProject = renderProjectPart(tokenFrame) ?? '';
    assert.equal(tokenProject.includes('ghp_secretToken123'), false);
    assert.ok(tokenProject.includes('\x1b]8;;https://github.com/org/pi-hud\x07'));

    const userPassFrame = makeBaseFrame();
    userPassFrame.git = {
      ...userPassFrame.git!,
      remoteUrl: 'https://alice:s3cr3t@github.com/org/pi-hud.git',
    };
    const userPassProject = renderProjectPart(userPassFrame) ?? '';
    assert.equal(userPassProject.includes('alice:s3cr3t'), false);
    assert.ok(userPassProject.includes('\x1b]8;;https://github.com/org/pi-hud\x07'));

    const sshFrame = makeBaseFrame();
    sshFrame.git = {
      ...sshFrame.git!,
      remoteUrl: 'ssh://git@github.com:2222/org/pi-hud.git',
    };
    const sshProject = renderProjectPart(sshFrame) ?? '';
    assert.equal(sshProject.includes('ssh://'), false);
    assert.ok(sshProject.includes('\x1b]8;;https://github.com/org/pi-hud\x07'));
  });

  it('handles loading/unavailable/403/auth keywords accurately, avoids false positive on Invalid parameter, truncates CJK errors by width, and filters unknown provider', () => {
    setLanguage('en');

    // loading
    const loadFrame = makeBaseFrame();
    loadFrame.quota.active = {
      ...loadFrame.quota.active!,
      status: 'loading',
      fiveHour: null,
      weekly: null,
    };
    assert.deepEqual(renderActiveUsageParts(loadFrame, 'expanded').map(stripAnsi), [
      `${t('label.quota')}: ${t('quota.loading')}`,
    ]);

    // unavailable without reason
    const unavailFrame = makeBaseFrame();
    unavailFrame.quota.active = {
      ...unavailFrame.quota.active!,
      status: 'unavailable',
      errorReason: undefined,
      fiveHour: null,
      weekly: null,
    };
    assert.deepEqual(renderActiveUsageParts(unavailFrame, 'expanded').map(stripAnsi), [
      `${t('label.quota')}: ${t('quota.unavailable')}`,
    ]);

    // 403 Forbidden
    const f403 = makeBaseFrame();
    f403.quota.active = {
      ...f403.quota.active!,
      status: 'error',
      errorReason: 'HTTP 403 (Forbidden)',
    };
    assert.deepEqual(renderActiveUsageParts(f403, 'expanded').map(stripAnsi), [
      `${t('label.quota')}: ${t('quota.authFailed')} (403)`,
    ]);

    // Pure auth keyword without status code
    const fUnauth = makeBaseFrame();
    fUnauth.quota.active = {
      ...fUnauth.quota.active!,
      status: 'error',
      errorReason: 'unauthorized request',
    };
    assert.deepEqual(renderActiveUsageParts(fUnauth, 'expanded').map(stripAnsi), [
      `${t('label.quota')}: ${t('quota.authFailed')}`,
    ]);

    const fBadCred = makeBaseFrame();
    fBadCred.quota.active = {
      ...fBadCred.quota.active!,
      status: 'error',
      errorReason: 'bad_credentials returned',
    };
    assert.deepEqual(renderActiveUsageParts(fBadCred, 'expanded').map(stripAnsi), [
      `${t('label.quota')}: ${t('quota.authFailed')}`,
    ]);

    // Non-auth "Invalid parameter" must NOT trigger Auth failed
    const fInvalidParam = makeBaseFrame();
    fInvalidParam.quota.active = {
      ...fInvalidParam.quota.active!,
      status: 'error',
      errorReason: 'HTTP 400 (Invalid parameter)',
    };
    const invalidParamText = stripAnsi(renderActiveUsageParts(fInvalidParam, 'expanded')[0] ?? '');
    assert.doesNotMatch(invalidParamText, /Auth failed/i);
    assert.match(invalidParamText, /HTTP 400/);

    // Long CJK error truncated by terminal display width <= 24
    const fLongCjk = makeBaseFrame();
    fLongCjk.quota.active = {
      ...fLongCjk.quota.active!,
      status: 'error',
      errorReason: '配额查询接口返回了非常长的中文异常说明需要按照二十四列宽度严格截断',
    };
    const longCjkText = stripAnsi(renderActiveUsageParts(fLongCjk, 'expanded')[0] ?? '');
    const errReasonPart = longCjkText.split(': ')[1] ?? '';
    assert.ok(errReasonPart.length > 0);
    assert.ok(
      visibleWidth(errReasonPart) <= 24,
      `Expected error reason visibleWidth <= 24, got ${visibleWidth(errReasonPart)}`
    );

    // Unknown provider fallback -> model displayName or 'API'
    const fUnknownNamed = makeBaseFrame({
      model: {
        id: 'local-qwen',
        displayName: 'Qwen Local',
        provider: 'unknown',
        effortLevel: null,
      },
      quota: {
        active: null,
        all: [],
      },
    });
    const unknownNamedPart = stripAnsi(renderActiveUsageParts(fUnknownNamed, 'expanded')[0] ?? '');
    assert.match(unknownNamedPart, /API Key:\s+Qwen Local/);
    assert.doesNotMatch(unknownNamedPart, /\bunknown\b/i);

    const fUnknownBare = makeBaseFrame({
      model: {
        id: '',
        displayName: '',
        provider: 'unknown',
        effortLevel: null,
      },
      quota: {
        active: null,
        all: [],
      },
    });
    const unknownBarePart = stripAnsi(renderActiveUsageParts(fUnknownBare, 'expanded')[0] ?? '');
    assert.match(unknownBarePart, /API Key:\s+API\b/);
    assert.doesNotMatch(unknownBarePart, /\bunknown\b/i);
  });

  it('prevents empty displayName false match in selectActiveModelWindows, maps 7d primaryWindow to weekly, and uses actual window label in renderOmpStatusSummary', () => {
    const quota: RenderProviderQuota = {
      provider: 'anthropic',
      adapterId: 'claude-oauth',
      displayName: 'Claude',
      kind: 'windows',
      status: 'ok',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: null,
      fetchedAtMs: 1_760_000_000_000,
      models: [
        {
          modelId: '   ',
          displayName: '',
          groupKey: '',
          primaryWindow: {
            id: '5h',
            label: 'EmptyBucket',
            remainingPercent: 1,
            usedPercent: 99,
            resetsAtMs: null,
          },
        },
        {
          modelId: 'claude-sonnet',
          displayName: 'Sonnet',
          groupKey: 'Sonnet',
          fiveHour: null,
          weekly: {
            id: '7d',
            label: '7d',
            remainingPercent: 55.4,
            usedPercent: 44.6,
            resetsAtMs: null,
          },
          primaryWindow: {
            id: '7d',
            label: '7d',
            remainingPercent: 55.4,
            usedPercent: 44.6,
            resetsAtMs: null,
          },
        },
      ],
    };

    // Unmatched model must NOT match the empty displayName bucket
    const unmatched = selectActiveModelWindows(quota, 'gpt-4o');
    assert.equal(unmatched.matchedModel, null);

    // Stripped prefix 'anthropic/claude-sonnet-4-5' matches 'claude-sonnet' and assigns 7d to weekly, NOT fiveHour
    const matched = selectActiveModelWindows(quota, 'anthropic/claude-sonnet-4-5');
    assert.equal(matched.matchedModel?.modelId, 'claude-sonnet');
    assert.equal(matched.fiveHour, null);
    assert.equal(matched.weekly?.remainingPercent, 55.4);

    // renderOmpStatusSummary outputs '7d:55.4%' instead of hardcoded '5h:'
    const f = makeBaseFrame({
      model: {
        id: 'anthropic/claude-sonnet-4-5',
        displayName: 'Claude Sonnet 4.5',
        provider: 'anthropic',
        effortLevel: 'high',
      },
    });
    f.quota.active = quota;
    const summary = renderOmpStatusSummary(f);
    assert.ok(summary.includes('7d:55.4%'));
    assert.equal(summary.includes('5h:'), false);
  });

  it('preserves active error and api-key-only telemetry in table and compact quotaStyle modes', () => {
    // 1. table mode with 401 active error (all = [active]) must NOT swallow the error
    const errTableFrame = makeBaseFrame();
    errTableFrame.config.display.quotaStyle = 'table';
    errTableFrame.quota.active = {
      ...errTableFrame.quota.active!,
      status: 'error',
      errorReason: 'HTTP 401 (Invalid key)',
      fiveHour: null,
      weekly: null,
    };
    errTableFrame.quota.all = [errTableFrame.quota.active];
    const errTableHud = renderHud(errTableFrame).map(stripAnsi).join('\n');
    assert.match(errTableHud, /Quota:\s+Auth failed \(401\)/);

    // 2. table mode with api-key-only active provider while another provider renders a table below
    const apiKeyWithOtherTable = makeBaseFrame({
      model: {
        id: 'gpt-4.1',
        displayName: 'GPT-4.1',
        provider: 'openai',
        effortLevel: null,
      },
    });
    apiKeyWithOtherTable.config.display.quotaStyle = 'table';
    const otherOk = makeBaseFrame().quota.active!;
    apiKeyWithOtherTable.quota.active = {
      provider: 'openai',
      adapterId: 'openai-api-key',
      displayName: 'OpenAI',
      kind: 'api-key-only',
      status: 'api-key-only',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: null,
      models: [],
      fetchedAtMs: apiKeyWithOtherTable.now,
    };
    apiKeyWithOtherTable.quota.all = [apiKeyWithOtherTable.quota.active, otherOk];
    const apiKeyTableHud = renderHud(apiKeyWithOtherTable).map(stripAnsi).join('\n');
    assert.match(apiKeyTableHud, /API Key:\s+OpenAI/);
    assert.match(apiKeyTableHud, /Claude 5h/);

    // 3. compact mode with 403 active error and multiple non-renderable providers
    const errCompactFrame = makeBaseFrame();
    errCompactFrame.config.display.quotaStyle = 'compact';
    errCompactFrame.quota.active = {
      ...errCompactFrame.quota.active!,
      status: 'error',
      errorReason: 'HTTP 403 (Forbidden)',
      fiveHour: null,
      weekly: null,
    };
    errCompactFrame.quota.all = [
      errCompactFrame.quota.active,
      {
        ...errCompactFrame.quota.active,
        provider: 'kimi',
        adapterId: 'kimi',
        displayName: 'Kimi',
        status: 'unavailable',
      },
    ];
    const errCompactHud = renderHud(errCompactFrame).map(stripAnsi).join('\n');
    assert.match(errCompactHud, /Quota:\s+Auth failed \(403\)/);
  });

  it('aligns narrow 2-column table (colWidth=30) without overflowing borders or truncating balance', () => {
    const f = makeBaseFrame({ width: 100 });
    f.config.display.quotaStyle = 'table';
    f.config.display.columnWidth = 30;
    f.model.provider = 'kimi';

    const kimiQuota: RenderProviderQuota = {
      provider: 'kimi',
      adapterId: 'kimi',
      displayName: 'Kimi月之暗面',
      kind: 'windows',
      status: 'ok',
      fiveHour: {
        id: '5h',
        label: '5小时',
        remainingPercent: 74.57,
        usedPercent: 25.43,
        resetsAtMs: f.now + 4 * 3600_000 + 38 * 60_000,
      },
      weekly: {
        id: '7d',
        label: '周配额',
        remainingPercent: 52.1,
        usedPercent: 47.9,
        resetsAtMs: f.now + 3 * 86400_000,
      },
      monthly: null,
      balance: null,
      models: [],
      fetchedAtMs: f.now,
    };

    const deepseekQuota: RenderProviderQuota = {
      provider: 'deepseek',
      adapterId: 'deepseek',
      displayName: 'DeepSeek',
      kind: 'balance',
      status: 'ok',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: {
        amount: 1234567.89,
        currency: 'USD',
        symbol: '$',
        formatted: '$1234567.89',
      },
      models: [],
      fetchedAtMs: f.now,
    };

    const cjkUnitBalanceQuota: RenderProviderQuota = {
      provider: 'siliconflow',
      adapterId: 'siliconflow',
      displayName: '硅基流动',
      kind: 'balance',
      status: 'ok',
      fiveHour: null,
      weekly: null,
      monthly: null,
      balance: {
        amount: 42.5,
        currency: 'CNY',
        symbol: '¥',
        formatted: '42.50元',
      },
      models: [],
      fetchedAtMs: f.now,
    };

    f.quota.active = kimiQuota;
    f.quota.all = [kimiQuota, deepseekQuota, cjkUnitBalanceQuota];

    const tableLines = renderQuotaExtraLines(f);
    assert.ok(tableLines.length >= 4);
    const plainLines = tableLines.map(stripAnsi);
    const plainJoined = plainLines.join('\n');

    // Balances must not be truncated even in narrow 30-column mode
    assert.ok(plainJoined.includes('$1234567.89'));
    assert.ok(plainJoined.includes('42.50元'));

    const ruleWidth = visibleWidth(plainLines[0]!);
    assert.equal(ruleWidth, 2 + 30 * 2 + 3);
    for (const row of plainLines) {
      assert.ok(
        visibleWidth(row) <= ruleWidth,
        `Table row exceeded border width ${ruleWidth}: (${visibleWidth(row)}) "${row}"`
      );
    }

    const pipeOffsets = plainLines
      .slice(1, -1)
      .filter((r) => r.includes('│'))
      .map((r) => visibleWidth(r.split('│')[0]!));
    assert.ok(pipeOffsets.length >= 2);
    for (const offset of pipeOffsets) {
      assert.equal(offset, 2 + 30 + 1);
    }
  });

  it('supports disabledQuotaProviders aliases, zh-Hant i18n, hybrid snapshots, showSeparators, customLine, and display options', () => {
    // 1. Alias matching in disabledQuotaProviders (zhipu -> glm, moonshot -> kimi)
    const glmFrame = makeBaseFrame();
    glmFrame.model.provider = 'glm';
    glmFrame.config.disabledQuotaProviders = ['zhipu'];
    glmFrame.quota.active = {
      provider: 'glm',
      adapterId: 'glm',
      displayName: 'GLM',
      kind: 'windows',
      status: 'ok',
      fiveHour: {
        id: '5h',
        label: '5h',
        remainingPercent: 90,
        usedPercent: 10,
        resetsAtMs: null,
      },
      weekly: null,
      monthly: null,
      balance: null,
      models: [],
      fetchedAtMs: glmFrame.now,
    };
    glmFrame.quota.all = [glmFrame.quota.active];
    assert.equal(isProviderDisabled(glmFrame.quota.active, glmFrame), true);
    assert.deepEqual(renderActiveUsageParts(glmFrame, 'expanded'), []);
    glmFrame.config.display.quotaStyle = 'table';
    assert.deepEqual(renderQuotaExtraLines(glmFrame), []);

    const kimiFrame = makeBaseFrame();
    kimiFrame.config.disabledQuotaProviders = ['moonshot'];
    assert.equal(
      isProviderDisabled(
        {
          provider: 'kimi',
          adapterId: 'kimi',
          displayName: 'Kimi',
          kind: 'windows',
          status: 'ok',
          fiveHour: null,
          weekly: null,
          monthly: null,
          balance: null,
          models: [],
          fetchedAtMs: kimiFrame.now,
        },
        kimiFrame
      ),
      true
    );

    // 2. zh-Hant rendering
    const hantFrame = makeBaseFrame();
    hantFrame.config.language = 'zh-Hant';
    hantFrame.quota.active = {
      ...hantFrame.quota.active!,
      status: 'error',
      errorReason: 'HTTP 401',
    };
    const hantLines = renderHud(hantFrame).map(stripAnsi).join('\n');
    setLanguage('zh-Hant');
    assert.ok(hantLines.includes(t('label.context')));
    assert.ok(hantLines.includes(`${t('label.quota')}: ${t('quota.authFailed')} (401)`));
    setLanguage('en');

    // 3. Hybrid snapshot (windows + balance) in active & compact modes
    const hybridFrame = makeBaseFrame();
    hybridFrame.quota.active = {
      provider: 'commandcode',
      adapterId: 'commandcode',
      displayName: 'CommandCode',
      kind: 'hybrid',
      status: 'ok',
      fiveHour: {
        id: '5h',
        label: '5h',
        remainingPercent: 80,
        usedPercent: 20,
        resetsAtMs: null,
      },
      weekly: {
        id: '7d',
        label: '7d',
        remainingPercent: 60,
        usedPercent: 40,
        resetsAtMs: null,
      },
      monthly: null,
      balance: {
        amount: 18.5,
        currency: 'USD',
        symbol: '$',
        formatted: '$18.50',
      },
      models: [],
      fetchedAtMs: hybridFrame.now,
    };
    hybridFrame.quota.all = [hybridFrame.quota.active];
    const hybridActive = renderActiveUsageParts(hybridFrame, 'expanded').map(stripAnsi).join(' ');
    assert.match(hybridActive, /5h:.*80\.00%/);
    assert.match(hybridActive, /7d:.*60\.00%/);
    assert.match(hybridActive, /Balance:\s+\$18\.50/);

    hybridFrame.config.display.quotaStyle = 'compact';
    const hybridCompact = renderQuotaExtraLines(hybridFrame).map(stripAnsi).join(' ');
    assert.match(hybridCompact, /CommandCode:\s+5h[█░]{3}\s+7d[█░]{3}\s+\$18\.50/);

    // 4. showSeparators & customLine (first / last)
    const sepFrame = makeBaseFrame();
    sepFrame.config.showSeparators = true;
    sepFrame.config.display.customLine = 'HUD Custom Banner';
    sepFrame.config.display.customLinePosition = 'first';
    const firstLines = renderHud(sepFrame).map(stripAnsi);
    assert.equal(firstLines[0], 'HUD Custom Banner');
    assert.ok(firstLines.some((line) => /^─{10,}$/.test(line)));

    sepFrame.config.display.customLinePosition = 'last';
    const lastLines = renderHud(sepFrame).map(stripAnsi);
    assert.equal(lastLines[lastLines.length - 1], 'HUD Custom Banner');

    // 5. timeFormat, hourCycle, showResetLabel, usageCompact, useNerdFonts, colors.barFilled/barEmpty
    const fmtFrame = makeBaseFrame();
    const resetMs = fmtFrame.quota.active!.fiveHour!.resetsAtMs!;
    const dt = new Date(resetMs);
    const expected24 = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
    const expected12 = `${dt.getHours() % 12 === 0 ? 12 : dt.getHours() % 12}:${String(dt.getMinutes()).padStart(2, '0')}${dt.getHours() >= 12 ? 'PM' : 'AM'}`;

    fmtFrame.config.display.timeFormat = 'absolute';
    fmtFrame.config.display.hourCycle = 'h24';
    const abs24Part = stripAnsi(renderActiveUsageParts(fmtFrame, 'compact')[0] ?? '');
    assert.ok(abs24Part.includes(expected24));
    assert.equal(abs24Part.includes('~4h 38m'), false);

    fmtFrame.config.display.timeFormat = 'both';
    fmtFrame.config.display.hourCycle = 'h12';
    const both12Part = stripAnsi(renderActiveUsageParts(fmtFrame, 'compact')[0] ?? '');
    assert.ok(both12Part.includes('~4h 38m'));
    assert.ok(both12Part.includes(expected12));

    fmtFrame.config.display.showResetLabel = false;
    const noResetPart = stripAnsi(renderActiveUsageParts(fmtFrame, 'compact')[0] ?? '');
    assert.equal(noResetPart.includes('~4h 38m'), false);
    assert.equal(noResetPart.includes(expected12), false);

    fmtFrame.config.display.usageCompact = true;
    const compactPart = stripAnsi(renderActiveUsageParts(fmtFrame, 'compact')[0] ?? '');
    assert.equal(compactPart, '5h:74.57%');

    fmtFrame.config.display.usageCompact = false;
    fmtFrame.config.colors.barFilled = 'green';
    fmtFrame.config.colors.barEmpty = 'gray';
    const customBarPart = renderActiveUsageParts(fmtFrame, 'compact')[0] ?? '';
    assert.ok(customBarPart.includes('\x1b[32m'));
    assert.ok(customBarPart.includes('\x1b[90m'));

    fmtFrame.config.display.useNerdFonts = true;
    const nerdProject = renderProjectPart(fmtFrame) ?? '';
    assert.ok(nerdProject.includes('\ue0a0'));
  });

  describe('agents render one sub-agent per line', () => {
    const statuses = ['running', 'completed', 'error', 'running', 'completed', 'running'] as const;
    const makeMixedAgents = (count: number): HudRenderFrame['metrics']['agents'] =>
      Array.from({ length: count }, (_, i) => ({
        id: `a${i + 1}`,
        name: `subagent-${i + 1}`,
        model: 'Gemini 4 Argon',
        effort: 'high',
        description: 'task',
        status: statuses[i % statuses.length]!,
        elapsedMs: 12_000,
      }));

    const makeRunningAgents = (count: number): HudRenderFrame['metrics']['agents'] =>
      Array.from({ length: count }, (_, i) => ({
        id: `r${i + 1}`,
        name: `subagent-${i + 1}`,
        model: 'Gemini 4 Argon',
        effort: 'high',
        description: 'task',
        status: 'running',
        elapsedMs: 12_000,
      }));

    for (const layout of ['expanded', 'compact'] as const) {
      it(`renderHud (${layout}) shows only running sub-agents one per line and hides completed/error`, () => {
        const f = makeBaseFrame();
        f.config.lineLayout = layout;
        f.config.showSeparators = true;
        f.sep = ` ${f.unicode ? '│' : '|'} `;
        f.metrics.agents = makeMixedAgents(6);

        const lines = renderHud(f).map(stripAnsi);
        const runningNames = ['subagent-1', 'subagent-4', 'subagent-6'];
        const finishedNames = ['subagent-2', 'subagent-3', 'subagent-5'];

        for (const name of runningNames) {
          const matched = lines.filter((line) => line.includes(name));
          assert.equal(
            matched.length,
            1,
            `${name} must appear on exactly one line in ${layout} layout`
          );
          assert.ok(matched[0]!.startsWith(`◐ ${name}`), matched[0]);
        }

        for (const name of finishedNames) {
          assert.equal(
            lines.filter((line) => line.includes(name)).length,
            0,
            `Finished sub-agent ${name} must not appear in ${layout} layout`
          );
        }

        for (const line of lines) {
          const namesOnLine = (line.match(/subagent-\d+/g) ?? []).length;
          assert.ok(namesOnLine <= 1, `Multiple sub-agents joined on one line: ${line}`);
          assert.equal(/[│|] [◐✓✗]/.test(line) && line.includes('subagent-'), false, line);
        }
        assert.equal(lines.filter((line) => /^\+\d+$/.test(line.trim())).length, 0);
      });

      it(`renderHud (${layout}) renders all 6 running sub-agents one per line without truncation or +N`, () => {
        const f = makeBaseFrame();
        f.config.lineLayout = layout;
        f.config.showSeparators = true;
        f.sep = ` ${f.unicode ? '│' : '|'} `;
        f.metrics.agents = makeRunningAgents(6);

        const rawAgentLines = renderAgentLines(f);
        assert.equal(rawAgentLines.length, 6);
        for (const rawLine of rawAgentLines) {
          assert.ok(rawLine.startsWith('\x1b[33m◐\x1b[0m'));
        }

        const lines = renderHud(f).map(stripAnsi);
        for (let i = 1; i <= 6; i += 1) {
          const name = `subagent-${i}`;
          const matched = lines.filter((line) => line.includes(name));
          assert.equal(
            matched.length,
            1,
            `${name} must appear on exactly one line in ${layout} layout`
          );
          assert.ok(matched[0]!.startsWith(`◐ ${name}`), matched[0]);
        }
        for (const line of lines) {
          const namesOnLine = (line.match(/subagent-\d+/g) ?? []).length;
          assert.ok(namesOnLine <= 1, `Multiple sub-agents joined on one line: ${line}`);
          assert.equal(/[│|] [◐✓✗]/.test(line) && line.includes('subagent-'), false, line);
        }
        assert.equal(lines.filter((line) => /^\+\d+$/.test(line.trim())).length, 0);
      });
    }

    it('renderAgentLines returns [] for completed/error-only lists, showAgents = false, or empty agents', () => {
      const f = makeBaseFrame();
      f.metrics.agents = makeMixedAgents(6);
      const mixedLines = renderAgentLines(f).map(stripAnsi);
      assert.equal(mixedLines.length, 3);
      assert.ok(mixedLines[0]!.startsWith('◐ subagent-1'));
      assert.ok(mixedLines[1]!.startsWith('◐ subagent-4'));
      assert.ok(mixedLines[2]!.startsWith('◐ subagent-6'));

      f.metrics.agents = [
        {
          id: 'c1',
          name: 'subagent-done',
          model: 'Gemini 4 Argon',
          effort: 'high',
          description: 'finished',
          status: 'completed',
          elapsedMs: 8_000,
        },
        {
          id: 'e1',
          name: 'subagent-fail',
          model: 'Gemini 4 Argon',
          effort: 'high',
          description: 'failed',
          status: 'error',
          elapsedMs: 4_000,
        },
      ];
      assert.deepEqual(renderAgentLines(f), []);
      for (const layout of ['expanded', 'compact'] as const) {
        f.config.lineLayout = layout;
        const hudLines = renderHud(f).map(stripAnsi);
        assert.equal(hudLines.some((line) => line.includes('subagent-done')), false);
        assert.equal(hudLines.some((line) => line.includes('subagent-fail')), false);
      }

      f.metrics.agents = makeRunningAgents(2);
      f.config.display.showAgents = false;
      assert.deepEqual(renderAgentLines(f), []);

      f.config.display.showAgents = true;
      f.metrics.agents = [];
      assert.deepEqual(renderAgentLines(f), []);
    });

    it('essential preset includes agents in elementOrder and renders running sub-agents', () => {
      assert.ok(CONFIG_PRESETS.essential.elementOrder?.includes('agents'));
      const essentialCfg = applyPreset(createDefaultConfig(), 'essential');
      assert.ok(essentialCfg.elementOrder.includes('agents'));
      assert.equal(essentialCfg.display.showAgents, true);

      const f = makeBaseFrame({ config: essentialCfg });
      const lines = renderHud(f).map(stripAnsi);
      assert.ok(
        lines.some((line) => line.startsWith('◐ coder')),
        `Expected essential preset to render running sub-agent line, got:\n${lines.join('\n')}`
      );
    });
  });

  it('renderTodosLine and renderToolsLine render active/completed/error states and truncation counts directly', () => {
    setLanguage('en');
    const f = makeBaseFrame();

    // 1. renderTodosLine in-progress vs all complete vs empty/disabled
    const activeTodoLine = stripAnsi(renderTodosLine(f) ?? '');
    assert.equal(activeTodoLine, '▸ [2/5] Implement render engine');

    f.metrics.todos = {
      completed: 5,
      total: 5,
      currentTask: undefined,
    };
    const completedTodoLine = stripAnsi(renderTodosLine(f) ?? '');
    assert.equal(completedTodoLine, '✓ All todos complete (5/5)');

    f.metrics.todos = { completed: 0, total: 0, currentTask: undefined };
    assert.equal(renderTodosLine(f), null);

    f.metrics.todos = { completed: 1, total: 2, currentTask: 'Task' };
    f.config.display.showTodos = false;
    assert.equal(renderTodosLine(f), null);
    f.config.display.showTodos = true;

    // 2. renderToolsLine icons, targets, counts, and +N overflow
    f.config.display.toolsMaxVisible = 2;
    f.metrics.tools = [
      { id: 't1', name: 'bash', target: 'npm test', status: 'running', count: 1 },
      { id: 't2', name: 'read', target: 'collector.ts', status: 'completed', count: 3 },
      { id: 't3', name: 'edit', target: 'adapter.ts', status: 'error', count: 2 },
    ];
    const toolsLine = stripAnsi(renderToolsLine(f) ?? '');
    assert.match(toolsLine, /◐ bash \(npm test\)/);
    assert.match(toolsLine, /✓ read \(collector\.ts\) ×3/);
    assert.match(toolsLine, /\+1$/);

    f.config.display.toolsMaxVisible = 4;
    const allToolsLine = stripAnsi(renderToolsLine(f) ?? '');
    assert.match(allToolsLine, /✗ edit \(adapter\.ts\) ×2/);

    f.config.display.showTools = false;
    assert.equal(renderToolsLine(f), null);
  });

  describe('idle countdown minute signature & quota window expiry immediate refresh', () => {
    it('computeIdleMinuteSignature and hasQuotaWindowJustExpired detect minute boundary & expiry accurately', () => {
      const t0 = 1_760_000_000_000;
      const snap: ProviderQuotaSnapshot = {
        provider: 'anthropic',
        adapterId: 'anthropic',
        displayName: 'Claude',
        kind: 'windows',
        status: 'ok',
        fiveHour: {
          id: '5h',
          label: '5h',
          remainingPercent: 0,
          usedPercent: 100,
          resetsAtMs: t0 + 120_000, // 2 minutes from t0
        },
        weekly: null,
        monthly: null,
        balance: null,
        models: [],
        fetchedAtMs: t0,
        source: 'direct-api',
      };

      const sigAt0 = computeIdleMinuteSignature({
        snapshots: [snap],
        nowMs: t0,
        showDuration: true,
        sessionStartedAtMs: t0,
      });
      // Window remaining <= 1h uses seconds; session elapsed < 1h also uses seconds
      assert.equal(sigAt0, '120s|dur:0s');
      const sigAt30s = computeIdleMinuteSignature({
        snapshots: [snap],
        nowMs: t0 + 30_000,
        showDuration: true,
        sessionStartedAtMs: t0,
      });
      assert.equal(sigAt30s, '90s|dur:30s');
      assert.notEqual(sigAt30s, sigAt0);

      const sigAt61s = computeIdleMinuteSignature({
        snapshots: [snap],
        nowMs: t0 + 61_000,
        showDuration: true,
        sessionStartedAtMs: t0,
      });
      assert.equal(sigAt61s, '59s|dur:61s');

      // Window remaining > 1h uses minutes; session elapsed >= 1h also uses minutes
      const weeklySnap: ProviderQuotaSnapshot = {
        ...snap,
        fiveHour: null,
        weekly: {
          id: '7d',
          label: 'Wk',
          remainingPercent: 50,
          usedPercent: 50,
          resetsAtMs: t0 + 2 * 3_600_000,
        },
      };
      assert.equal(
        computeIdleMinuteSignature({
          snapshots: [weeklySnap],
          nowMs: t0,
          showDuration: true,
          sessionStartedAtMs: t0 - 3_600_000,
        }),
        '120m|dur:60m'
      );

      // Window expiry boundary check
      assert.equal(hasQuotaWindowJustExpired([snap], t0 + 118_000, t0 + 119_000), false);
      assert.equal(hasQuotaWindowJustExpired([snap], t0 + 119_000, t0 + 120_000), true);
      assert.equal(hasQuotaWindowJustExpired([snap], t0 + 120_000, t0 + 121_000), false);
    });

    it('HudUIController.tick re-renders on countdown boundary when idle and immediately refreshes quota when window expires', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-ui-tick-'));
      try {
        const t0 = Date.now();
        const adapter = new HudSessionAdapter({
          cwd: tmpDir,
          env: { HOME: tmpDir, PI_CODING_AGENT_DIR: tmpDir },
        });
        adapter.metrics.setModel({ provider: 'anthropic', modelId: 'claude-3-7-sonnet' });
        // Disable duration so the signature only depends on the quota window
        adapter.config.display.showDuration = false;

        // Seed memoryCache with a 2h window so the signature uses the minute tier
        const cachedSnap: ProviderQuotaSnapshot = {
          provider: 'anthropic',
          adapterId: 'anthropic',
          displayName: 'Claude',
          kind: 'windows',
          status: 'ok',
          fiveHour: {
            id: '5h',
            label: '5h',
            remainingPercent: 0,
            usedPercent: 100,
            resetsAtMs: t0 + 2 * 3_600_000,
          },
          weekly: null,
          monthly: null,
          balance: null,
          models: [],
          fetchedAtMs: t0,
          source: 'direct-api',
        };
        (
          adapter.quotaEngine as unknown as {
            memoryCache: Map<string, ProviderQuotaSnapshot>;
          }
        ).memoryCache.set('anthropic', cachedSnap);

        let refreshCalls = 0;
        adapter.refreshQuotaNow = (): void => {
          refreshCalls += 1;
        };

        let renderCalls = 0;
        const controller = new HudUIController(adapter);
        const origRequestRender = controller.requestRender.bind(controller);
        controller.requestRender = (ctx?: HudExtensionContext, nowMs?: number): void => {
          renderCalls += 1;
          origRequestRender(ctx, nowMs);
        };

        // Initialize baseline signature at t0
        controller.requestRender(undefined, t0);
        const baselineRenders = renderCalls;

        // Minute tier: ticks within the same minute must NOT re-render
        controller.tick(t0 + 1_000);
        controller.tick(t0 + 2_000);
        assert.equal(renderCalls, baselineRenders);
        assert.equal(refreshCalls, 0);

        // Tick at t0 + 60_000 -> remaining drops 120m -> 119m -> triggers 1 render
        controller.tick(t0 + 60_000);
        assert.equal(renderCalls, baselineRenders + 1);
        assert.equal(refreshCalls, 0);

        // Still 119m within the next seconds -> NO extra render
        controller.tick(t0 + 61_000);
        assert.equal(renderCalls, baselineRenders + 1);

        // Swap in a window that expires between the previous tick and the next one
        cachedSnap.fiveHour!.resetsAtMs = t0 + 130_000;
        const beforeExpiryRenders = renderCalls;
        controller.tick(t0 + 120_000);
        controller.tick(t0 + 131_000);
        assert.ok(refreshCalls >= 1, 'Expected refreshQuotaNow to be called when window expires');
        assert.ok(renderCalls > beforeExpiryRenders);

        controller.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('mergeQuotaWindowMonotonic and QuotaEngine bypass remaining TTL when an active window expires', async () => {
      const t0 = Date.now();
      const expiredWin = {
        id: '5h',
        label: '5h',
        remainingPercent: 0,
        usedPercent: 100,
        resetsAtMs: t0 + 5_000,
      };
      const freshWinSameOrNullReset = {
        id: '5h',
        label: '5h',
        remainingPercent: 100,
        usedPercent: 0,
        resetsAtMs: null,
      };

      // Old expired 0% window must NEVER suppress newly fetched 100% quota after expiry
      const mergedWin = mergeQuotaWindowMonotonic(
        expiredWin,
        freshWinSameOrNullReset,
        t0,
        t0 + 6_000
      );
      assert.equal(mergedWin?.remainingPercent, 100);

      // QuotaEngine background refresh bypasses 300s TTL as soon as window expires (after 2s min debounce)
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-quota-expiry-'));
      try {
        fs.writeFileSync(
          path.join(tmpDir, 'auth.json'),
          JSON.stringify({
            anthropic: { type: 'oauth', access: 'sk-ant-oat-test-token' },
          }),
          'utf8'
        );

        let fetchCount = 0;
        const updates: ProviderQuotaSnapshot[] = [];
        const engine = new QuotaEngine({
          agentDir: tmpDir,
          cacheFilePath: path.join(tmpDir, 'quota-cache.json'),
          ttlMs: 300_000, // 5 minutes TTL
          debounceMs: 10_000,
          onUpdate: (snap) => {
            updates.push(snap);
          },
          fetchImpl: (async () => {
            fetchCount += 1;
            const isFirst = fetchCount === 1;
            return new Response(
              JSON.stringify({
                five_hour: {
                  utilization: isFirst ? 100 : 12,
                  resets_at: new Date(
                    isFirst ? t0 + 5_000 : t0 + 5 * 3600_000
                  ).toISOString(),
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }
            );
          }) as typeof globalThis.fetch,
        });

        // 1st call at t0 triggers initial fetch
        engine.getSnapshot('anthropic', undefined, t0);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(fetchCount, 1);

        const snapBeforeExpiry = engine.getSnapshot('anthropic', undefined, t0 + 3_000);
        assert.equal(snapBeforeExpiry.fiveHour?.remainingPercent, 0);
        assert.equal(hasExpiredWindowSinceLastFetch(snapBeforeExpiry, t0 + 3_000), false);
        assert.equal(hasExpiredWindowSinceLastFetch(snapBeforeExpiry, t0 + 5_001), true);

        // Before expiry (t0 + 3_000), TTL (300s) blocks background refresh
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(fetchCount, 1);

        // At t0 + 5_001, window has expired! Even though only 5s elapsed (< 300s TTL and < 10s debounce),
        // it exceeds the 2s expiry debounce and immediately triggers background refresh!
        engine.getSnapshot('anthropic', undefined, t0 + 5_001);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(fetchCount, 2);

        const refreshedSnap = engine.getSnapshot('anthropic', undefined, t0 + 6_000);
        assert.equal(refreshedSnap.fiveHour?.remainingPercent, 88);
        assert.ok(updates.length >= 2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // When an expired window triggers a refresh that fails (HTTP 500), error exponential backoff (30s) must be respected
      const backoffDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-quota-backoff-'));
      try {
        fs.writeFileSync(
          path.join(backoffDir, 'auth.json'),
          JSON.stringify({
            anthropic: { type: 'oauth', access: 'sk-ant-oat-test-token' },
          }),
          'utf8'
        );

        let errFetchCount = 0;
        const backoffEngine = new QuotaEngine({
          agentDir: backoffDir,
          cacheFilePath: path.join(backoffDir, 'quota-cache.json'),
          ttlMs: 300_000,
          debounceMs: 10_000,
          fetchImpl: (async () => {
            errFetchCount += 1;
            if (errFetchCount === 1) {
              return new Response(
                JSON.stringify({
                  five_hour: {
                    utilization: 100,
                    resets_at: new Date(t0 + 5_000).toISOString(),
                  },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            return new Response('Internal Server Error', { status: 500 });
          }) as typeof globalThis.fetch,
        });

        backoffEngine.getSnapshot('anthropic', undefined, t0);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(errFetchCount, 1);

        // At t0 + 5_001, window expires -> triggers refresh #2 which returns HTTP 500 (sets 30s error backoff)
        backoffEngine.getSnapshot('anthropic', undefined, t0 + 5_001);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(errFetchCount, 2);

        // At t0 + 8_000 (+3s) and t0 + 10_500 (+5.5s), still within 30s error backoff -> must NOT retry every 2s!
        backoffEngine.getSnapshot('anthropic', undefined, t0 + 8_000);
        backoffEngine.getSnapshot('anthropic', undefined, t0 + 10_500);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(errFetchCount, 2);
      } finally {
        fs.rmSync(backoffDir, { recursive: true, force: true });
      }
    });
  });

  describe('Todo state machine, tool end details, markdown todo.md, session reconstruction & subagent spawn', () => {
    it('prioritizes in_progress over pending for currentTask, treats abandoned as terminal, and clears on empty list', () => {
      const collector = new MetricsCollector();

      // 1. First item is pending, second item is in_progress -> currentTask MUST be the in_progress task
      collector.onToolStart({
        toolCallId: 'c1',
        toolName: 'TodoWrite',
        args: {
          todos: [
            { id: '1', content: 'Backlog pending item', status: 'pending' },
            { id: '2', content: 'Active running item', status: 'in_progress' },
            { id: '3', content: 'Abandoned item', status: 'abandoned' },
          ],
        },
      });
      // Optimistically extracted on onToolStart
      assert.equal(collector.getSnapshot().todos.total, 3);
      assert.equal(collector.getSnapshot().todos.currentTask, 'Active running item');

      collector.onToolEnd({ toolCallId: 'c1', isError: false });
      const snap1 = collector.getSnapshot().todos;
      assert.equal(snap1.total, 3);
      assert.equal(snap1.completed, 1); // abandoned counts as completed/terminal
      assert.equal(snap1.currentTask, 'Active running item');

      // 2. Empty list must explicitly reset todos to 0/0 instead of retaining old (1/3)
      collector.onToolStart({
        toolCallId: 'c2',
        toolName: 'TodoWrite',
        args: { todos: [] },
      });
      collector.onToolEnd({ toolCallId: 'c2', isError: false });
      assert.deepEqual(collector.getSnapshot().todos, {
        completed: 0,
        total: 0,
        currentTask: null,
      });
    });

    it('supports omp todo details.phases and op fallback (init/start/done/rm/drop/clear), plus plan-guard details.tasks and tombstone filtering', () => {
      const collector = new MetricsCollector();

      // 1. omp todo authoritative details.phases
      collector.onToolStart({
        toolCallId: 'omp-1',
        toolName: 'todo',
        args: { op: 'init' },
      });
      collector.onToolEnd({
        toolCallId: 'omp-1',
        toolName: 'todo',
        details: {
          phases: [
            {
              phase: 'Phase 1',
              items: [
                { id: '1', text: 'Task 1', status: 'completed' },
                { id: '2', text: 'Task 2', status: 'abandoned' },
              ],
            },
            {
              phase: 'Phase 2',
              items: [
                { id: '3', text: 'Task 3 pending', status: 'pending' },
                { id: '4', text: 'Task 4 active', status: 'in_progress' },
              ],
            },
          ],
        },
      });
      assert.deepEqual(collector.getSnapshot().todos, {
        completed: 2,
        total: 4,
        currentTask: 'Task 4 active',
      });

      // 2. omp todo fallback via args.op without details
      const collectorFallback = new MetricsCollector();
      collectorFallback.onToolEnd({
        toolCallId: 'op-1',
        toolName: 'todo',
        args: {
          op: 'init',
          list: [{ phase: 'Dev', items: ['Step A', 'Step B', 'Step C'] }],
        },
      });
      assert.deepEqual(collectorFallback.getSnapshot().todos, {
        completed: 0,
        total: 3,
        currentTask: 'Step A',
      });

      collectorFallback.onToolEnd({
        toolCallId: 'op-2',
        toolName: 'todo',
        args: { op: 'start', index: 2 },
      });
      assert.equal(collectorFallback.getSnapshot().todos.currentTask, 'Step B');

      collectorFallback.onToolEnd({
        toolCallId: 'op-3',
        toolName: 'todo',
        args: { op: 'done', index: 2 },
      });
      assert.equal(collectorFallback.getSnapshot().todos.completed, 1);
      assert.equal(collectorFallback.getSnapshot().todos.currentTask, 'Step A');

      collectorFallback.onToolEnd({
        toolCallId: 'op-4',
        toolName: 'todo',
        args: { op: 'rm', index: 3 },
      });
      assert.equal(collectorFallback.getSnapshot().todos.total, 2);

      collectorFallback.onToolEnd({
        toolCallId: 'op-5',
        toolName: 'todo',
        args: { op: 'drop' },
      });
      assert.deepEqual(collectorFallback.getSnapshot().todos, {
        completed: 0,
        total: 0,
        currentTask: null,
      });

      // 3. pi @liziy/plan-guard details.tasks filtering status === 'deleted' tombstones
      collector.onToolEnd({
        toolCallId: 'pg-1',
        toolName: 'plan',
        details: {
          tasks: [
            { id: '1', title: 'Deleted task', status: 'deleted' },
            { id: '2', title: 'Pending task', status: 'pending' },
            { id: '3', title: 'Running task', status: 'in_progress' },
          ],
        },
      });
      assert.deepEqual(collector.getSnapshot().todos, {
        completed: 0,
        total: 2,
        currentTask: 'Running task',
      });

      // All deleted tombstones -> resets to 0/0
      collector.onToolEnd({
        toolCallId: 'pg-2',
        toolName: 'plan',
        details: {
          tasks: [{ id: '1', title: 'Deleted task', status: 'deleted' }],
        },
      });
      assert.deepEqual(collector.getSnapshot().todos, {
        completed: 0,
        total: 0,
        currentTask: null,
      });
    });

    it('never pollutes todos when isError is true and updates active tool args on tool_execution_start after tool_call', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-err-guard-'));
      try {
        const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
        const api: HudExtensionAPI = {
          on(event, handler) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          },
        };
        const emit = (event: string, ev: Record<string, unknown>): void => {
          for (const h of handlers.get(event) ?? []) {
            h(ev, {});
          }
        };

        const adapter = new HudSessionAdapter({
          api,
          cwd: tmpDir,
          env: { HOME: tmpDir, PI_CODING_AGENT_DIR: tmpDir },
        });
        adapter.registerEvents(api, () => {});

        // Seed valid initial todo state
        emit('tool_execution_start', {
          toolCallId: 'valid-1',
          toolName: 'todo',
          args: {
            todos: [
              { id: '1', content: 'Valid task 1', status: 'completed' },
              { id: '2', content: 'Valid task 2', status: 'in_progress' },
            ],
          },
        });
        emit('tool_execution_end', {
          toolCallId: 'valid-1',
          toolName: 'todo',
          isError: false,
        });
        assert.deepEqual(adapter.metrics.getSnapshot().todos, {
          completed: 1,
          total: 2,
          currentTask: 'Valid task 2',
        });

        // Failed tool call (isError: true) must NOT overwrite or clear todos
        emit('tool_call', {
          toolCallId: 'fail-1',
          toolName: 'todo',
          args: {
            todos: [{ id: '99', content: 'Corrupted by failed call', status: 'pending' }],
          },
        });
        // Still unchanged during tool_call before completion
        assert.equal(adapter.metrics.getSnapshot().todos.currentTask, 'Valid task 2');

        emit('tool_execution_end', {
          toolCallId: 'fail-1',
          toolName: 'todo',
          isError: true,
        });
        assert.deepEqual(adapter.metrics.getSnapshot().todos, {
          completed: 1,
          total: 2,
          currentTask: 'Valid task 2',
        });

        // tool_call followed by tool_execution_start with rewritten input updates args without double-counting toolCounts
        emit('tool_call', {
          toolCallId: 'rewrite-1',
          toolName: 'todo',
          args: {
            todos: [{ id: '1', content: 'Original unrewritten', status: 'pending' }],
          },
        });
        emit('tool_execution_start', {
          toolCallId: 'rewrite-1',
          toolName: 'todo',
          input: {
            todos: [{ id: '1', content: 'Rewritten by hook', status: 'in_progress' }],
          },
        });
        emit('tool_execution_end', {
          toolCallId: 'rewrite-1',
          toolName: 'todo',
          isError: false,
        });
        assert.equal(adapter.metrics.getSnapshot().todos.currentTask, 'Rewritten by hook');
        assert.equal(adapter.metrics.getSnapshot().toolCounts.todo, 3);

        adapter.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('extractMarkdownTodos and write/edit/ast_edit todo.md listener track file-based Markdown todos accurately', () => {
      // 1. Pure function extractMarkdownTodos: ignores code blocks, splits by #/##/---, prioritizes hint -> last incomplete section -> last valid section
      const md = [
        '# Phase 1 (Done)',
        '- [x] Setup repo',
        '- [x] Init config',
        '```markdown',
        '- [ ] Ignored inside fenced code block',
        '```',
        '## Phase 2 (Active)',
        '- [x] Implement parser',
        '- [ ] Add unit tests',
        '- [/] Fix edge cases',
        '---',
        '## Phase 3 (All Done)',
        '- [x] Docs',
      ].join('\n');

      // Without hint, picks the last section containing incomplete items (Phase 2), and picks [/] (in_progress) over [ ] (pending)
      const extracted = extractMarkdownTodos(md);
      assert.deepEqual(extracted, {
        completed: 1,
        total: 3,
        currentTask: 'Fix edge cases',
      });

      // With hint matching Phase 3, picks Phase 3
      const extractedWithHint = extractMarkdownTodos(md, '- [x] Docs');
      assert.deepEqual(extractedWithHint, {
        completed: 1,
        total: 1,
        currentTask: null,
      });

      // 2. Real disk file write + edit on ai-tasks/todo.md and in-memory fallback
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-md-todo-'));
      try {
        const collector = new MetricsCollector();
        collector.setCwd(tmpDir);

        const todoRelPath = 'ai-tasks/todo.md';
        const todoAbsPath = path.join(tmpDir, todoRelPath);
        fs.mkdirSync(path.dirname(todoAbsPath), { recursive: true });
        fs.writeFileSync(
          todoAbsPath,
          '# Plan\n- [ ] Task Alpha\n- [ ] Task Beta\n',
          'utf8'
        );

        collector.onToolStart({
          toolCallId: 'w1',
          toolName: 'write',
          args: { path: todoRelPath, content: '# Plan\n- [ ] Task Alpha\n- [ ] Task Beta\n' },
        });
        collector.onToolEnd({ toolCallId: 'w1', isError: false });
        assert.deepEqual(collector.getSnapshot().todos, {
          completed: 0,
          total: 2,
          currentTask: 'Task Alpha',
        });

        // Edit on disk marking Task Alpha complete
        fs.writeFileSync(
          todoAbsPath,
          '# Plan\n- [x] Task Alpha\n- [ ] Task Beta\n',
          'utf8'
        );
        collector.onToolStart({
          toolCallId: 'e1',
          toolName: 'edit',
          args: {
            path: todoRelPath,
            oldText: '- [ ] Task Alpha',
            newText: '- [x] Task Alpha',
          },
        });
        collector.onToolEnd({ toolCallId: 'e1', isError: false });
        assert.deepEqual(collector.getSnapshot().todos, {
          completed: 1,
          total: 2,
          currentTask: 'Task Beta',
        });

        // In-memory fallback (when file does not exist on disk) via write_file + ast_edit
        collector.onToolEnd({
          toolCallId: 'mem-w',
          toolName: 'write_file',
          args: {
            Path: 'virtual/plan.md',
            Content: '## Sprint\n- [ ] Virtual 1\n- [ ] Virtual 2\n',
          },
        });
        assert.deepEqual(collector.getSnapshot().todos, {
          completed: 0,
          total: 2,
          currentTask: 'Virtual 1',
        });

        collector.onToolEnd({
          toolCallId: 'mem-e',
          toolName: 'ast_edit',
          args: {
            TargetFile: 'virtual/plan.md',
            old_string: '- [ ] Virtual 1',
            new_string: '- [x] Virtual 1',
          },
        });
        assert.deepEqual(collector.getSnapshot().todos, {
          completed: 1,
          total: 2,
          currentTask: 'Virtual 2',
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('reconstructs from sessionManager.getBranch(), respects reset_boundary, skips failed toolResult, and handles user_todo_edit', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-branch-'));
      try {
        const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
        const api: HudExtensionAPI = {
          on(event, handler) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          },
        };

        const adapter = new HudSessionAdapter({
          api,
          cwd: tmpDir,
          env: { HOME: tmpDir, PI_CODING_AGENT_DIR: tmpDir },
        });
        adapter.registerEvents(api, () => {});

        const branchEntries = [
          // Before reset_boundary: must be ignored
          {
            type: 'message',
            message: {
              role: 'assistant',
              provider: 'anthropic',
              model: 'claude-3-7-sonnet',
              usage: { input: 50_000, output: 10_000, cost: { total: 1.25 } },
              content: [
                {
                  type: 'toolCall',
                  id: 'old-call',
                  name: 'TodoWrite',
                  arguments: {
                    todos: [{ id: '1', content: 'Old before reset', status: 'pending' }],
                  },
                },
              ],
            },
          },
          { type: 'compaction' },
          { type: 'reset_boundary' },
          // After reset_boundary: should be replayed
          {
            type: 'message',
            message: {
              role: 'assistant',
              provider: 'anthropic',
              model: 'claude-3-7-sonnet',
              usage: { input: 2_000, output: 500, cost: { total: 0.02 } },
              content: [
                {
                  type: 'toolCall',
                  id: 'ok-call',
                  name: 'todo',
                  arguments: { op: 'init' },
                },
                {
                  type: 'toolCall',
                  id: 'err-call',
                  name: 'todo',
                  arguments: {
                    todos: [{ id: 'bad', content: 'Failed call todo', status: 'pending' }],
                  },
                },
              ],
            },
          },
          {
            type: 'message',
            message: {
              role: 'toolResult',
              toolCallId: 'ok-call',
              toolName: 'todo',
              isError: false,
              details: {
                phases: [
                  {
                    phase: 'Main',
                    items: [
                      { id: '1', text: 'From toolResult details', status: 'in_progress' },
                    ],
                  },
                ],
              },
            },
          },
          {
            type: 'message',
            message: {
              role: 'toolResult',
              toolCallId: 'err-call',
              toolName: 'todo',
              isError: true,
              details: {
                phases: [
                  {
                    phase: 'Main',
                    items: [{ id: 'bad', text: 'Should be skipped', status: 'pending' }],
                  },
                ],
              },
            },
          },
          {
            type: 'custom',
            customType: 'user_todo_edit',
            data: {
              phases: [
                {
                  phase: 'Main',
                  items: [
                    { id: '1', text: 'From toolResult details', status: 'completed' },
                    { id: '2', text: 'Edited by user_todo_edit', status: 'in_progress' },
                  ],
                },
              ],
            },
          },
        ];

        let getBranchCalled = false;
        const ctx: HudExtensionContext = {
          sessionManager: {
            getBranch: () => {
              getBranchCalled = true;
              return branchEntries;
            },
            getEntries: () => {
              throw new Error('getEntries should not be called when getBranch is available');
            },
          },
        };

        for (const h of handlers.get('session_tree') ?? []) {
          h({}, ctx);
        }

        assert.equal(getBranchCalled, true);
        const snap = adapter.metrics.getSnapshot();
        assert.equal(snap.compactions, 0);
        assert.equal(snap.sessionTokens.input, 2_000);
        assert.equal(snap.sessionTokens.output, 500);
        assert.deepEqual(snap.todos, {
          completed: 1,
          total: 2,
          currentTask: 'Edited by user_todo_edit',
        });

        adapter.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('merges anonymous omp before_subagent_spawn metadata into real task toolCallId and leaves zero ghost sub-agents after tool_execution_end', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-subagent-'));
      try {
        const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
        const api: HudExtensionAPI = {
          on(event, handler) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          },
        };
        const emit = (event: string, ev: Record<string, unknown>): void => {
          for (const h of handlers.get(event) ?? []) {
            h(ev, {});
          }
        };

        const adapter = new HudSessionAdapter({
          api,
          cwd: tmpDir,
          env: { HOME: tmpDir, PI_CODING_AGENT_DIR: tmpDir },
        });
        adapter.registerEvents(api, () => {});

        // 1. omp fires before_subagent_spawn WITHOUT id/toolCallId -> enters activeAgents as pendingBind entry
        emit('before_subagent_spawn', {
          role: 'coder',
          model: 'Gemini 4 Argon',
          thinkingLevel: 'xhigh',
          task: 'Fix subagent ghost bug',
        });

        assert.equal(adapter.metrics.getSnapshot().activeAgents.length, 1);

        // 2. Immediately followed by tool_execution_start for 'task' tool with real toolCallId -> upgrades in-place without adding a 2nd ghost entry
        emit('tool_execution_start', {
          toolCallId: 'call-task-1',
          toolName: 'task',
          args: {
            agent: 'coder',
            description: 'Fix subagent ghost bug',
          },
        });

        const runningAgents = adapter.metrics.getSnapshot().activeAgents;
        assert.equal(runningAgents.length, 1);
        assert.equal(runningAgents[0]?.id, 'call-task-1');
        assert.equal(runningAgents[0]?.role, 'coder');
        assert.equal(runningAgents[0]?.model, 'Gemini 4 Argon');
        assert.equal(runningAgents[0]?.thinkingLevel, 'xhigh');
        assert.equal(runningAgents[0]?.taskSummary, 'Fix subagent ghost bug');

        // 3. When tool_execution_end fires for 'call-task-1', the sub-agent closes cleanly with 0 ghost agents remaining
        emit('tool_execution_end', {
          toolCallId: 'call-task-1',
          toolName: 'task',
          isError: false,
        });

        const afterEndSnap = adapter.metrics.getSnapshot();
        assert.equal(afterEndSnap.activeAgents.length, 0);
        assert.equal(afterEndSnap.recentAgents.length, 1);
        assert.equal(afterEndSnap.recentAgents[0]?.id, 'call-task-1');
        assert.equal(afterEndSnap.recentAgents[0]?.status, 'completed');

        adapter.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
