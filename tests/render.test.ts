import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDefaultConfig } from '../src/config/defaults.ts';
import { setLanguage, t } from '../src/i18n/index.ts';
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
      cwd: '/workspace/pi-hub',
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
      remoteUrl: 'https://github.com/example/pi-hub.git',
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
        { key: 'pi-hub', text: 'internal-should-be-filtered' },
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
    assert.match(parts[0], /5h:\s+[█░]{6}\s+74\.57%\s+~4h38m/);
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

  it('renderExtensionStatusesLine forwards external extension statuses and filters out pi-hub', () => {
    const f = makeBaseFrame();
    const extLine = stripAnsi(renderExtensionStatusesLine(f) ?? '');
    assert.match(extLine, /rtk: active/);
    assert.match(extLine, /mcp: 6 connected/);
    assert.match(extLine, /plan-guard: ready/);
    assert.doesNotMatch(extLine, /pi-hub/);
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
      remoteUrl: 'https://ghp_secretToken123@github.com/org/pi-hub.git',
    };
    const tokenProject = renderProjectPart(tokenFrame) ?? '';
    assert.equal(tokenProject.includes('ghp_secretToken123'), false);
    assert.ok(tokenProject.includes('\x1b]8;;https://github.com/org/pi-hub\x07'));

    const userPassFrame = makeBaseFrame();
    userPassFrame.git = {
      ...userPassFrame.git!,
      remoteUrl: 'https://alice:s3cr3t@github.com/org/pi-hub.git',
    };
    const userPassProject = renderProjectPart(userPassFrame) ?? '';
    assert.equal(userPassProject.includes('alice:s3cr3t'), false);
    assert.ok(userPassProject.includes('\x1b]8;;https://github.com/org/pi-hub\x07'));

    const sshFrame = makeBaseFrame();
    sshFrame.git = {
      ...sshFrame.git!,
      remoteUrl: 'ssh://git@github.com:2222/org/pi-hub.git',
    };
    const sshProject = renderProjectPart(sshFrame) ?? '';
    assert.equal(sshProject.includes('ssh://'), false);
    assert.ok(sshProject.includes('\x1b]8;;https://github.com/org/pi-hub\x07'));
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
    assert.equal(abs24Part.includes('~4h38m'), false);

    fmtFrame.config.display.timeFormat = 'both';
    fmtFrame.config.display.hourCycle = 'h12';
    const both12Part = stripAnsi(renderActiveUsageParts(fmtFrame, 'compact')[0] ?? '');
    assert.ok(both12Part.includes('~4h38m'));
    assert.ok(both12Part.includes(expected12));

    fmtFrame.config.display.showResetLabel = false;
    const noResetPart = stripAnsi(renderActiveUsageParts(fmtFrame, 'compact')[0] ?? '');
    assert.equal(noResetPart.includes('~4h38m'), false);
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
    const makeAgents = (count: number): HudRenderFrame['metrics']['agents'] =>
      Array.from({ length: count }, (_, i) => ({
        id: `a${i + 1}`,
        name: `subagent-${i + 1}`,
        model: 'Gemini 4 Argon',
        effort: 'high',
        description: 'task',
        status: statuses[i % statuses.length]!,
        elapsedMs: 12_000,
      }));

    for (const layout of ['expanded', 'compact'] as const) {
      it(`renderHud (${layout}) puts every sub-agent on its own line`, () => {
        const f = makeBaseFrame();
        f.config.lineLayout = layout;
        f.config.showSeparators = true;
        f.sep = ` ${f.unicode ? '│' : '|'} `;
        f.metrics.agents = makeAgents(3);

        const lines = renderHud(f).map(stripAnsi);
        for (let i = 1; i <= 3; i += 1) {
          const name = `subagent-${i}`;
          assert.equal(
            lines.filter((line) => line.includes(name)).length,
            1,
            `${name} must appear on exactly one line in ${layout} layout`
          );
        }
        for (const line of lines) {
          const namesOnLine = (line.match(/subagent-\d/g) ?? []).length;
          assert.ok(namesOnLine <= 1, `Multiple sub-agents joined on one line: ${line}`);
          assert.equal(/[│|] [◐✓✗]/.test(line) && line.includes('subagent-'), false, line);
        }
        assert.equal(lines.filter((line) => /^\+\d+$/.test(line)).length, 0);
      });

      it(`renderHud (${layout}) shows a standalone +N line when more than 4 sub-agents`, () => {
        const f = makeBaseFrame();
        f.config.lineLayout = layout;
        f.metrics.agents = makeAgents(6);

        const lines = renderHud(f).map(stripAnsi);
        for (let i = 1; i <= 4; i += 1) {
          assert.equal(lines.filter((line) => line.includes(`subagent-${i}`)).length, 1);
        }
        assert.equal(lines.filter((line) => line.includes('subagent-5')).length, 0);
        assert.equal(lines.filter((line) => line.includes('subagent-6')).length, 0);
        assert.equal(lines.filter((line) => line.trim() === '+2').length, 1);
      });
    }

    it('renderAgentLines returns [] when showAgents is off or there are no agents', () => {
      const f = makeBaseFrame();
      f.metrics.agents = makeAgents(2);
      assert.equal(renderAgentLines(f).length, 2);
      f.config.display.showAgents = false;
      assert.deepEqual(renderAgentLines(f), []);
      f.config.display.showAgents = true;
      f.metrics.agents = [];
      assert.deepEqual(renderAgentLines(f), []);
    });
  });
});
