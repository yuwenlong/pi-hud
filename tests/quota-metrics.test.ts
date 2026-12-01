import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import {
  MetricsCollector,
  parseProcMeminfo,
} from '../src/metrics/collector.ts';
import {
  ModelTokenBucketStore,
  buildModelBucketKey,
  calcCacheHitRate,
  detectInputScope,
} from '../src/metrics/input-scope.ts';
import {
  QuotaEngine,
  mergeQuotaWindowMonotonic,
} from '../src/quota/engine.ts';
import { convertOmpUsageReports } from '../src/quota/omp-bridge.ts';
import {
  extractConciseHttpError,
  fetchProviderQuota,
  matchModelQuotaForActiveModel,
  mergeHeaders,
  resolveQuotaEndpointUrl,
} from '../src/quota/providers.ts';
import {
  createQuotaWindow,
  isQuotaWindowActive,
  isQuotaWindowExpired,
  isQuotaWindowLimitActive,
  sanitizeQuotaError,
  type ModelScopedQuota,
  type ProviderQuotaSnapshot,
} from '../src/quota/types.ts';
import {
  normalizeGitRemoteUrl,
  parseGitPorcelainV2,
} from '../src/vcs/git.ts';
import { parseJjTemplateOutput } from '../src/vcs/jj.ts';

describe('metrics/input-scope', () => {
  it('detects exclusive vs inclusive input scope and calculates accurate cache hit rate', () => {
    // cacheRead / totalInput = 5000 / 1000 = 5.0 > 1.25 -> exclusive
    assert.equal(detectInputScope(1000, 5000), 'exclusive');
    const exclusiveRate = calcCacheHitRate({
      input: 1000,
      cacheRead: 5000,
      cacheWrite: 0,
    });
    assert.ok(exclusiveRate !== null);
    assert.equal(Math.round(exclusiveRate ?? 0), 83); // 5000 / 6000 = 83.33%

    // Anthropic passthrough / OpenAI style where input=10000 already includes cacheRead=9500
    // cacheRead / totalInput = 9500 / 10000 = 0.95 <= 1.25 -> inclusive
    assert.equal(detectInputScope(10_000, 9_500), 'inclusive');
    const inclusiveRate = calcCacheHitRate({
      input: 10_000,
      cacheRead: 9_500,
      cacheWrite: 0,
    });
    assert.equal(inclusiveRate, 95); // 95% instead of erroneous ~48.7%
  });

  it('isolates token buckets per provider/modelId in ModelTokenBucketStore', () => {
    const store = new ModelTokenBucketStore();
    const claudeKey = buildModelBucketKey('anthropic', 'claude-sonnet-4-5');
    const gptKey = buildModelBucketKey('openai', 'gpt-5');

    store.addUsage(claudeKey, {
      input: 500,
      cacheRead: 4500,
      cacheWrite: 0,
      output: 200,
    });
    store.addUsage(gptKey, {
      input: 10_000,
      cacheRead: 9_500,
      cacheWrite: 0,
      output: 400,
    });

    assert.equal(store.getInputScope(claudeKey), 'exclusive');
    assert.equal(store.getCacheHitRate(claudeKey), 90); // 4500 / (500 + 4500) = 90%

    assert.equal(store.getInputScope(gptKey), 'inclusive');
    assert.equal(store.getCacheHitRate(gptKey), 95); // 9500 / 10000 = 95%
  });
});

describe('quota/providers, quota/omp-bridge & quota/engine', () => {
  it('parses kimi 5h + weekly quota windows', async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            limits: [
              {
                detail: {
                  limit: 100,
                  remaining: 75,
                  resetTime: 1_760_000_000_000,
                },
              },
            ],
            usage: {
              limit: 1000,
              remaining: 820,
              resetTime: 1_760_500_000_000,
            },
          },
        }),
        { status: 200 }
      );

    const snap = await fetchProviderQuota(
      { provider: 'kimi-code', apiKey: 'test-kimi-token' },
      { fetchImpl: mockFetch, nowMs: 1_759_000_000_000 }
    );

    assert.equal(snap.status, 'ok');
    assert.equal(snap.fiveHour?.remainingPercent, 75);
    assert.equal(snap.weekly?.remainingPercent, 82);
  });

  it('parses glm / zai tokens_limit with unit=6 weekly and 5h windows', async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            level: 'Pro',
            limits: [
              {
                type: 'tokens_limit',
                unit: 3,
                percentage: 20, // 20% used -> 80% remaining
                nextResetTime: 1_760_000_000_000,
              },
              {
                type: 'tokens_limit',
                unit: 6,
                percentage: 35, // 35% used -> 65% remaining
                nextResetTime: 1_760_500_000_000,
              },
            ],
          },
        }),
        { status: 200 }
      );

    const glmSnap = await fetchProviderQuota(
      { provider: 'glm', apiKey: 'test-glm-token' },
      { fetchImpl: mockFetch }
    );
    assert.equal(glmSnap.status, 'ok');
    assert.equal(glmSnap.planLabel, 'Pro');
    assert.equal(glmSnap.fiveHour?.remainingPercent, 80);
    assert.equal(glmSnap.weekly?.remainingPercent, 65);

    const zaiSnap = await fetchProviderQuota(
      { provider: 'zai', apiKey: 'test-zai-token' },
      { fetchImpl: mockFetch }
    );
    assert.equal(zaiSnap.status, 'ok');
    assert.equal(zaiSnap.fiveHour?.remainingPercent, 80);
    assert.equal(zaiSnap.weekly?.remainingPercent, 65);
  });

  it('parses minimax model_remains prioritizing general and building per-model list', async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            model_remains: [
              {
                model_name: 'MiniMax-M2.5',
                current_interval_remaining_percent: 60,
                current_weekly_remaining_percent: 70,
              },
              {
                model_name: 'general',
                current_interval_remaining_percent: 88,
                current_weekly_remaining_percent: 92,
              },
            ],
          },
        }),
        { status: 200 }
      );

    const snap = await fetchProviderQuota(
      { provider: 'minimax', apiKey: 'test-mm-token' },
      { fetchImpl: mockFetch }
    );
    assert.equal(snap.status, 'ok');
    assert.equal(snap.fiveHour?.remainingPercent, 88);
    assert.equal(snap.weekly?.remainingPercent, 92);
    assert.equal(snap.models.length, 2);
  });

  it('parses deepseek CNY balance and lowBalanceWarning', async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          balance_infos: [
            { currency: 'USD', total_balance: '10.00' },
            { currency: 'CNY', total_balance: '3.50' },
          ],
        }),
        { status: 200 }
      );

    const snap = await fetchProviderQuota(
      { provider: 'deepseek', apiKey: 'test-ds-key' },
      { fetchImpl: mockFetch }
    );
    assert.equal(snap.kind, 'balance');
    assert.equal(snap.status, 'ok');
    assert.equal(snap.balance?.currency, 'CNY');
    assert.equal(snap.balance?.symbol, '¥');
    assert.equal(snap.balance?.formatted, '¥3.50');
    assert.equal(snap.balance?.lowBalanceWarning, true);
  });

  it('parses commandcode mixed fiveHour, weekly, and credits balance', async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          windowLimits: {
            fiveHour: { used: 25, cap: 100, resetAt: 1_760_000_000_000 },
            weekly: { used: 200, cap: 500, resetAt: 1_760_500_000_000 },
          },
          credits: {
            monthlyCredits: 10,
            purchasedCredits: 5.5,
            freeCredits: 2,
          },
        }),
        { status: 200 }
      );

    const snap = await fetchProviderQuota(
      { provider: 'commandcode', apiKey: 'test-cc-key' },
      { fetchImpl: mockFetch }
    );
    assert.equal(snap.status, 'ok');
    assert.equal(snap.fiveHour?.remainingPercent, 75);
    assert.equal(snap.weekly?.remainingPercent, 60);
    assert.equal(snap.balance?.formatted, '$17.50');
  });

  it('handles anthropic standard API key without HTTP call and OAuth token via /api/oauth/usage', async () => {
    let called = false;
    const failIfCalledFetch: typeof globalThis.fetch = async () => {
      called = true;
      throw new Error('Should not be called for api-key-only');
    };

    const apiKeySnap = await fetchProviderQuota(
      { provider: 'anthropic', apiKey: 'sk-ant-api03-secret-key-value' },
      { fetchImpl: failIfCalledFetch }
    );
    assert.equal(called, false);
    assert.equal(apiKeySnap.kind, 'api-key-only');
    assert.equal(apiKeySnap.status, 'api-key-only');

    let requestedUrl = '';
    const oauthFetch: typeof globalThis.fetch = async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          five_hour: { utilization: 28, resets_at: '2026-11-19T16:00:00Z' },
          seven_day: { utilization: 16, resets_at: '2026-11-25T00:00:00Z' },
        }),
        { status: 200 }
      );
    };

    const oauthSnap = await fetchProviderQuota(
      { provider: 'anthropic', accessToken: 'sk-ant-oat01-oauth-secret-token' },
      { fetchImpl: oauthFetch }
    );
    assert.ok(requestedUrl.endsWith('/api/oauth/usage'));
    assert.equal(oauthSnap.status, 'ok');
    assert.equal(oauthSnap.fiveHour?.remainingPercent, 72);
    assert.equal(oauthSnap.weekly?.remainingPercent, 84);
  });

  it('sanitizes Bearer and secret tokens from error messages via sanitizeQuotaError', async () => {
    const secret = 'sk-secret-token-1234567890';
    const cleaned = sanitizeQuotaError(
      `Request failed with Authorization: Bearer ${secret} and token=${secret}`,
      [secret]
    );
    assert.equal(cleaned.includes(secret), false);
  });

  it('converts omp native UsageReport[] into ProviderQuotaSnapshot[] via convertOmpUsageReports', () => {
    const reports = [
      {
        provider: 'anthropic',
        plan: 'Max',
        limits: [
          {
            id: '5h',
            label: '5-Hour',
            window: { id: '5h', durationMs: 5 * 3600 * 1000 },
            amount: { remainingFraction: 0.65 },
          },
          {
            id: '7d',
            label: 'Weekly',
            window: { id: '7d', durationMs: 7 * 86400 * 1000 },
            amount: { usedPercent: 20 },
          },
        ],
      },
    ];

    const snapshots = convertOmpUsageReports(reports);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]?.provider, 'anthropic');
    assert.equal(snapshots[0]?.source, 'omp-native');
    assert.equal(snapshots[0]?.fiveHour?.remainingPercent, 65);
    assert.equal(snapshots[0]?.weekly?.remainingPercent, 80);
  });

  it('never resurrects expired windows and anchors full-quota reset time', () => {
    const now = 1_760_000_000_000;
    const resetAt = now + 5 * 3600_000;

    const expiredZero = createQuotaWindow({
      id: '5h',
      label: '5h',
      remainingPercent: 0,
      resetsAtMs: now - 1_000,
    });
    const livePartial = createQuotaWindow({
      id: '5h',
      label: '5h',
      remainingPercent: 40,
      resetsAtMs: resetAt,
    });

    // Missing incoming must not resurrect an expired 0% window
    assert.equal(mergeQuotaWindowMonotonic(expiredZero, null, now - 10_000, now), null);
    // Live existing window is kept when incoming is missing
    assert.equal(mergeQuotaWindowMonotonic(livePartial, null, now - 10_000, now), livePartial);
    // Existing expired at incoming fetch time => adopt incoming
    assert.equal(
      mergeQuotaWindowMonotonic(expiredZero, livePartial, now - 10_000, now)?.remainingPercent,
      40
    );

    // Full-quota anchor: keep the earlier legal future reset time regardless of arrival order
    const earlyFull = createQuotaWindow({
      id: '5h',
      label: '5h',
      remainingPercent: 100,
      resetsAtMs: resetAt,
    });
    const laterFull = createQuotaWindow({
      id: '5h',
      label: '5h',
      remainingPercent: 100,
      resetsAtMs: resetAt + 10 * 60_000,
    });
    const forward = mergeQuotaWindowMonotonic(earlyFull, laterFull, now - 1_000, now);
    assert.equal(forward?.remainingPercent, 100);
    assert.equal(forward?.resetsAtMs, resetAt);
    const backward = mergeQuotaWindowMonotonic(laterFull, earlyFull, now - 1_000, now);
    assert.equal(backward?.resetsAtMs, resetAt);
  });

  it('classifies expired / active / limit-active quota windows consistently', () => {
    const now = 1_760_000_000_000;
    assert.equal(isQuotaWindowExpired({ resetsAtMs: null }, now), false);
    assert.equal(isQuotaWindowExpired({ resetsAtMs: now + 1 }, now), false);
    assert.equal(isQuotaWindowExpired({ resetsAtMs: now }, now), true);
    assert.equal(isQuotaWindowExpired({}, now), false);

    assert.equal(isQuotaWindowActive(null, now), false);
    assert.equal(isQuotaWindowActive({ resetsAtMs: now + 1 }, now), true);
    assert.equal(isQuotaWindowActive({ resetsAtMs: now - 1 }, now), false);

    assert.equal(
      isQuotaWindowLimitActive({ remainingPercent: 0, resetsAtMs: now - 1 }, now),
      false
    );
    assert.equal(
      isQuotaWindowLimitActive({ remainingPercent: 0, resetsAtMs: now + 1 }, now),
      true
    );
    assert.equal(
      isQuotaWindowLimitActive(
        { remainingPercent: 55, limitReached: true, resetsAtMs: null },
        now
      ),
      true
    );
    assert.equal(isQuotaWindowLimitActive({ remainingPercent: 55 }, now), false);
  });

  it('enforces monotonic quota window merging and writes zero secrets to disk cache', async () => {
    const reset1 = 1_760_000_000_000;
    const winHigh = createQuotaWindow({
      id: '5h',
      label: '5h',
      remainingPercent: 80,
      resetsAtMs: reset1,
    });
    const winLow = createQuotaWindow({
      id: '5h',
      label: '5h',
      remainingPercent: 72,
      resetsAtMs: reset1 + 5_000, // same reset cycle (<60s diff)
    });

    // Same cycle: never regress from 72% back to 80%
    const sameCycleMerged = mergeQuotaWindowMonotonic(winLow, winHigh, 1000, 2000);
    assert.equal(sameCycleMerged?.remainingPercent, 72);

    // New reset cycle (>60s later): accept replenished 100% quota
    const winNewCycle = createQuotaWindow({
      id: '5h',
      label: '5h',
      remainingPercent: 100,
      resetsAtMs: reset1 + 5 * 3600 * 1000,
    });
    const newCycleMerged = mergeQuotaWindowMonotonic(winLow, winNewCycle, 1000, 3000);
    assert.equal(newCycleMerged?.remainingPercent, 100);

    // Verify QuotaEngine disk cache contains zero secret tokens
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-quota-test-'));
    try {
      const cacheFile = path.join(tmpDir, 'quota-cache.json');
      const secretKey = 'sk-super-secret-kimi-key-99999';
      const authFile = path.join(tmpDir, 'auth.json');
      fs.writeFileSync(
        authFile,
        JSON.stringify({
          'kimi-code': { type: 'api_key', key: secretKey },
        }),
        'utf8'
      );

      const engine = new QuotaEngine({
        cacheFilePath: cacheFile,
        agentDir: tmpDir,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: {
                limits: [{ detail: { limit: 100, remaining: 64 } }],
              },
            }),
            { status: 200 }
          ),
      });

      await engine.forceRefresh('kimi-code');
      assert.equal(fs.existsSync(cacheFile), true);
      const rawCache = fs.readFileSync(cacheFile, 'utf8');
      assert.equal(rawCache.includes(secretKey), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('consumes async Promise<UsageReport[]> and handles Promise.reject safely in QuotaEngine, plus respects disabledProviders and models.json/env discovery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-async-omp-'));
    try {
      const cacheFile = path.join(tmpDir, 'quota-cache.json');
      const updatedSnapshots: string[] = [];

      // Write models.json to verify models.json provider discovery
      fs.writeFileSync(
        path.join(tmpDir, 'models.json'),
        JSON.stringify({
          providers: {
            deepseek: { apiKey: 'sk-deepseek-from-models-json' },
          },
        }),
        'utf8'
      );

      let shouldReject = false;
      const mockRegistry = {
        authStorage: {
          usage: {
            reports: () => {
              if (shouldReject) {
                return Promise.reject(new Error('omp usage service offline'));
              }
              return Promise.resolve([
                {
                  provider: 'anthropic',
                  plan: 'Pro',
                  limits: [
                    {
                      id: '5h',
                      label: '5h',
                      window: { id: '5h', durationMs: 5 * 3600 * 1000 },
                      amount: { remainingFraction: 0.77 },
                    },
                  ],
                },
              ]);
            },
          },
        },
      };

      const engine = new QuotaEngine({
        cacheFilePath: cacheFile,
        agentDir: tmpDir,
        modelRegistry: mockRegistry,
        disabledProviders: ['zai'],
        env: {
          ZAI_API_KEY: 'sk-disabled-zai-env',
          GLM_API_KEY: 'sk-glm-from-env',
        },
        onUpdate: (snap) => {
          updatedSnapshots.push(`${snap.provider}:${snap.fiveHour?.remainingPercent}`);
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              balance_infos: [{ currency: 'CNY', total_balance: '42.00' }],
            }),
            { status: 200 }
          ),
      });

      // Wait for async omp reports Promise to settle via forceRefresh
      await engine.forceRefresh('anthropic');
      const claudeSnap = engine.getSnapshot('anthropic');
      assert.equal(claudeSnap.status, 'ok');
      assert.equal(claudeSnap.fiveHour?.remainingPercent, 77);
      assert.ok(updatedSnapshots.includes('anthropic:77'));

      // Verify Promise.reject in omp reports does not throw UnhandledPromiseRejection
      shouldReject = true;
      await engine.forceRefresh('deepseek');
      const dsSnap = engine.getSnapshot('deepseek');
      assert.equal(dsSnap.status, 'ok');
      assert.equal(dsSnap.balance?.amount, 42);

      // Verify disabled provider returns unconfigured and is excluded from getAllConfiguredSnapshots
      const zaiSnap = engine.getSnapshot('zai');
      assert.equal(zaiSnap.status, 'unconfigured');

      const allConfigured = engine.getAllConfiguredSnapshots();
      const allProviders = allConfigured.map((s) => s.provider);
      assert.ok(allProviders.includes('anthropic'));
      assert.ok(allProviders.includes('deepseek'));
      assert.ok(allProviders.includes('glm'));
      assert.equal(allProviders.includes('zai'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('metrics/collector & vcs/git & vcs/jj', () => {
  it('parses /proc/meminfo prioritizing MemAvailable', () => {
    const sample = [
      'MemTotal:       16384000 kB',
      'MemFree:         1024000 kB',
      'MemAvailable:   12288000 kB',
      'Buffers:          512000 kB',
      'Cached:          8192000 kB',
    ].join('\n');

    const parsed = parseProcMeminfo(sample);
    assert.ok(parsed !== null);
    assert.equal(parsed!.totalBytes, 16_384_000 * 1024);
    assert.equal(parsed!.availableBytes, 12_288_000 * 1024);
  });

  it('tracks compaction tokens:null, tool start/end, subagents, todos, and session reconstruction in MetricsCollector', () => {
    const collector = new MetricsCollector();
    collector.setModel({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' });
    collector.setContextUsage({ tokens: 50_000, contextWindow: 200_000 });
    assert.equal(collector.getSnapshot().context.percent, 25);

    // Compaction clears stale context tokens to null
    collector.onCompaction();
    const afterCompaction = collector.getSnapshot();
    assert.equal(afterCompaction.compactions, 1);
    assert.equal(afterCompaction.context.tokens, null);

    // Tool start & end + Todo extraction
    collector.onToolStart({
      toolCallId: 'call-1',
      toolName: 'todowrite',
      args: {
        todos: [
          { content: 'Write core tests', status: 'completed' },
          { content: 'Write quota tests', status: 'in_progress' },
        ],
      },
      nowMs: 1000,
    });
    assert.equal(collector.getSnapshot().activeTools.length, 1);
    assert.deepEqual(collector.getSnapshot().todos, {
      completed: 1,
      total: 2,
      currentTask: 'Write quota tests',
    });

    collector.onToolEnd({
      toolCallId: 'call-1',
      toolName: 'todowrite',
      nowMs: 1250,
    });
    assert.equal(collector.getSnapshot().activeTools.length, 0);
    assert.equal(collector.getSnapshot().recentTools[0]?.symbol, '✓');

    // Subagent recognition via tool call
    collector.onToolStart({
      toolCallId: 'sub-1',
      toolName: 'task',
      args: {
        subagent_type: 'coder',
        description: 'Implement tests',
      },
      nowMs: 2000,
    });
    assert.equal(collector.getSnapshot().activeAgents.length, 1);
    assert.equal(collector.getSnapshot().activeAgents[0]?.role, 'coder');

    collector.onToolEnd({
      toolCallId: 'sub-1',
      nowMs: 2500,
    });
    assert.equal(collector.getSnapshot().activeAgents.length, 0);
    assert.equal(collector.getSnapshot().recentAgents[0]?.status, 'completed');

    // Reconstruct from session entries
    collector.reconstructFromSessionEntries([
      { type: 'model_change', provider: 'openai', modelId: 'gpt-5' },
      { type: 'thinking_level_change', thinkingLevel: 'high' },
      { type: 'compaction' },
      {
        type: 'message',
        message: {
          role: 'assistant',
          provider: 'openai',
          model: 'gpt-5',
          usage: {
            input: 2000,
            output: 500,
            cacheRead: 1500,
            cost: { total: 0.05 },
          },
          content: [
            {
              type: 'toolCall',
              name: 'todowrite',
              arguments: {
                todos: [{ content: 'Reconstructed task', status: 'pending' }],
              },
            },
          ],
        },
      },
    ]);

    const snap = collector.getSnapshot();
    assert.equal(snap.model.provider, 'openai');
    assert.equal(snap.model.modelId, 'gpt-5');
    assert.equal(snap.model.thinkingLevel, 'high');
    assert.equal(snap.compactions, 1);
    assert.equal(snap.sessionTokens.input, 2000);
    assert.equal(snap.sessionTokens.output, 500);
    assert.equal(snap.sessionTokens.cacheRead, 1500);
    assert.equal(snap.sessionTokens.costUsd, 0.05);
    assert.equal(snap.todos?.currentTask, 'Reconstructed task');
  });

  it('parses git porcelain v2, normalizes remote URL, and parses jj template output', () => {
    assert.equal(
      normalizeGitRemoteUrl('git@github.com:yuwenlong/pi-hud.git'),
      'https://github.com/yuwenlong/pi-hud'
    );
    assert.equal(
      normalizeGitRemoteUrl('ssh://git@github.com/yuwenlong/pi-hud.git'),
      'https://github.com/yuwenlong/pi-hud'
    );

    const porcelain = [
      '# branch.oid 1234567890abcdef',
      '# branch.head main',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 abc def src/index.ts',
      '1 A. N... 100644 100644 100644 abc def src/new.ts',
      '? untracked.txt',
    ].join('\n');

    const gitSnap = parseGitPorcelainV2(
      porcelain,
      'https://github.com/yuwenlong/pi-hud',
      false,
      1000
    );
    assert.equal(gitSnap.isRepo, true);
    assert.equal(gitSnap.branch, 'main');
    assert.equal(gitSnap.dirty, true);
    assert.equal(gitSnap.ahead, 2);
    assert.equal(gitSnap.behind, 1);
    assert.equal(gitSnap.modified, 1);
    assert.equal(gitSnap.added, 1);
    assert.equal(gitSnap.untracked, 1);

    const jjOut = 'qpvuntsm\tmain feature\tfalse\tfalse\tRefactor HUD renderer\n';
    const jjSnap = parseJjTemplateOutput(jjOut);
    assert.equal(jjSnap.isRepo, true);
    assert.equal(jjSnap.changeId, 'qpvuntsm');
    assert.deepEqual(jjSnap.bookmarks, ['main', 'feature']);
    assert.equal(jjSnap.dirty, true);
    assert.equal(jjSnap.conflict, false);
    assert.equal(jjSnap.description, 'Refactor HUD renderer');
  });
});

describe('regression: Batch A quota/metrics fixes', () => {
  it('fixes GLM, Anthropic, DeepSeek, CommandCode, and OpenAI Codex edge cases', async () => {
    // 1. GLM: missing percentage & currentValue must NOT fall back to entry.usage (would yield 0%)
    const glmNoCurrentFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            limits: [{ type: 'tokens_limit', unit: 3, usage: 1_000_000 }],
          },
        }),
        { status: 200 }
      );
    const glmUnavailable = await fetchProviderQuota(
      { provider: 'glm', apiKey: 'id123456.secret' },
      { fetchImpl: glmNoCurrentFetch }
    );
    assert.equal(glmUnavailable.status, 'unavailable');
    assert.equal(glmUnavailable.fiveHour, null);

    // 2. Anthropic: utilization is already 0..100 (1% -> 99% remaining), clamping >100, and per-model primaryWindow
    const anthropicFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          five_hour: { utilization: 1, resets_at: '2026-11-19T16:00:00Z' },
          seven_day: { utilization: 0.5, resets_at: '2026-11-25T00:00:00Z' },
          seven_day_sonnet: { utilization: 40, resets_at: '2026-11-25T00:00:00Z' },
          seven_day_opus: { utilization: 120, resets_at: '2026-11-25T00:00:00Z' },
        }),
        { status: 200 }
      );
    const anthropicSnap = await fetchProviderQuota(
      { provider: 'anthropic', accessToken: 'sk-ant-oat01-regression-token' },
      { fetchImpl: anthropicFetch }
    );
    assert.equal(anthropicSnap.status, 'ok');
    assert.equal(anthropicSnap.fiveHour?.remainingPercent, 99);
    assert.equal(anthropicSnap.weekly?.remainingPercent, 99.5);
    const sonnetModel = anthropicSnap.models.find((m) => m.modelId === 'claude-sonnet');
    const opusModel = anthropicSnap.models.find((m) => m.modelId === 'claude-opus');
    assert.equal(sonnetModel?.primaryWindow.remainingPercent, 60);
    assert.equal(sonnetModel?.secondaryWindow?.remainingPercent, 99);
    assert.equal(opusModel?.primaryWindow.remainingPercent, 0);
    assert.equal(opusModel?.primaryWindow.limitReached, true);

    // 3. DeepSeek: null total_balance yields unavailable; unknown currency preserves currency code without ¥
    const dsNullFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: null }] }),
        { status: 200 }
      );
    const dsNullSnap = await fetchProviderQuota(
      { provider: 'deepseek', apiKey: 'sk-ds-null-test' },
      { fetchImpl: dsNullFetch }
    );
    assert.equal(dsNullSnap.status, 'unavailable');
    assert.equal(dsNullSnap.balance, null);

    const dsEurFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ balance_infos: [{ currency: 'EUR', total_balance: '12.50' }] }),
        { status: 200 }
      );
    const dsEurSnap = await fetchProviderQuota(
      { provider: 'deepseek', apiKey: 'sk-ds-eur-test' },
      { fetchImpl: dsEurFetch }
    );
    assert.equal(dsEurSnap.status, 'ok');
    assert.equal(dsEurSnap.balance?.currency, 'EUR');
    assert.equal(dsEurSnap.balance?.symbol, '');
    assert.equal(dsEurSnap.balance?.formatted, '12.50 EUR');

    // 4. CommandCode: missing used must NOT default to 0 (100% remaining); empty credits must NOT emit $0.00
    const ccMissingFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          windowLimits: { fiveHour: { cap: 100 } },
          credits: {},
        }),
        { status: 200 }
      );
    const ccSnap = await fetchProviderQuota(
      { provider: 'commandcode', apiKey: 'cc-test-key' },
      { fetchImpl: ccMissingFetch }
    );
    assert.equal(ccSnap.status, 'unavailable');
    assert.equal(ccSnap.fiveHour, null);
    assert.equal(ccSnap.balance, null);

    // 5. OpenAI Codex: has_credits === false or unlimited === true suppresses bogus $0.00 lowBalanceWarning
    const codexJwtPayload = Buffer.from(
      JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_test_1' } })
    ).toString('base64url');
    const codexJwt = `eyJhbGciOiJSUzI1NiJ9.${codexJwtPayload}.sig`;

    const codexNoCreditsFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          plan_type: 'plus',
          rate_limit: { primary_window: { used_percent: 25 } },
          credits: { has_credits: false, unlimited: false, balance: '0' },
        }),
        { status: 200 }
      );
    const codexNoCredits = await fetchProviderQuota(
      { provider: 'openai-codex', accessToken: codexJwt },
      { fetchImpl: codexNoCreditsFetch }
    );
    assert.equal(codexNoCredits.status, 'ok');
    assert.equal(codexNoCredits.fiveHour?.remainingPercent, 75);
    assert.equal(codexNoCredits.balance, null);

    const codexUnlimitedFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          plan_type: 'pro',
          rate_limit: { primary_window: { used_percent: 10 } },
          credits: { has_credits: true, unlimited: true, balance: '0' },
        }),
        { status: 200 }
      );
    const codexUnlimited = await fetchProviderQuota(
      { provider: 'openai-codex', accessToken: codexJwt },
      { fetchImpl: codexUnlimitedFetch }
    );
    assert.equal(codexUnlimited.balance, null);
  });

  it('extracts quota origin cleanly from inference baseUrl (/v1, /api/paas/v4, /backend-api/codex, Copilot fallback & private proxy)', async () => {
    assert.equal(
      resolveQuotaEndpointUrl(
        'https://api.deepseek.com/v1',
        'https://api.deepseek.com',
        '/user/balance'
      ),
      'https://api.deepseek.com/user/balance'
    );
    assert.equal(
      resolveQuotaEndpointUrl(
        'https://open.bigmodel.cn/api/paas/v4',
        'https://open.bigmodel.cn',
        '/api/monitor/usage/quota/limit'
      ),
      'https://open.bigmodel.cn/api/monitor/usage/quota/limit'
    );
    assert.equal(
      resolveQuotaEndpointUrl(
        'https://api.kimi.com/coding/v1',
        'https://api.kimi.com',
        '/coding/v1/usages'
      ),
      'https://api.kimi.com/coding/v1/usages'
    );
    assert.equal(
      resolveQuotaEndpointUrl(
        'https://chatgpt.com/backend-api/codex',
        'https://chatgpt.com',
        '/backend-api/wham/usage',
        { openaiCodexFallback: true }
      ),
      'https://chatgpt.com/backend-api/wham/usage'
    );
    assert.equal(
      resolveQuotaEndpointUrl(
        'https://api.githubcopilot.com/v1',
        'https://api.github.com',
        '/copilot_internal/user',
        { copilotFallback: true }
      ),
      'https://api.github.com/copilot_internal/user'
    );
    assert.equal(
      resolveQuotaEndpointUrl(
        'https://proxy.corp.local/quota-gateway',
        'https://api.deepseek.com',
        '/user/balance'
      ),
      'https://proxy.corp.local/quota-gateway/user/balance'
    );

    let seenCopilotUrl = '';
    await fetchProviderQuota(
      {
        provider: 'github-copilot',
        apiKey: 'ghu_copilot_test_token',
        baseUrl: 'https://api.githubcopilot.com',
      },
      {
        fetchImpl: async (input) => {
          seenCopilotUrl = String(input);
          return new Response(
            JSON.stringify({ quota_snapshots: { premium_interactions: { percent_remaining: 88 } } }),
            { status: 200 }
          );
        },
      }
    );
    assert.equal(seenCopilotUrl, 'https://api.github.com/copilot_internal/user');
  });

  it('merges headers case-insensitively, extracts JSON array/OAuth errors, and sanitizes URL/header/GLM/GitHub/AIza secrets', async () => {
    const merged = mergeHeaders(
      { Accept: 'application/json' },
      { authorization: 'Bearer old-secret', 'x-custom': 'one' },
      { Authorization: 'Bearer new-secret' }
    );
    assert.equal(merged.Authorization, 'Bearer new-secret');
    assert.equal('authorization' in merged, false);
    assert.equal(merged['x-custom'], 'one');

    // Header secret redaction in fetchProviderQuota error
    const headerSecret = 'header_super_secret_token_987';
    const errSnap = await fetchProviderQuota(
      {
        provider: 'deepseek',
        apiKey: 'sk-primary-key-123456',
        headers: { 'x-api-key': `  ${headerSecret}  ` },
      },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify([{ error_description: `Invalid key ${headerSecret}` }]),
            { status: 401 }
          ),
      }
    );
    assert.equal(errSnap.status, 'error');
    assert.equal(errSnap.errorReason?.includes(headerSecret), false);

    // JSON array + detail extraction
    assert.equal(
      extractConciseHttpError(400, JSON.stringify([{ error_description: 'Token expired' }])),
      'HTTP 400 (Token expired)'
    );
    assert.equal(
      extractConciseHttpError(429, JSON.stringify({ detail: 'Rate limit exceeded' })),
      'HTTP 429 (Rate limit exceeded)'
    );

    // Sanitization patterns without word boundary, raw headers, query params, GLM, GitHub, AIza
    const rawMsg = [
      'key_sk-abcdefgh123456',
      'Authorization: raw-opaque-token-xyz',
      'x-api-key: another-secret-val',
      'https://api.example.com/u?api_key=myapikey99&token=mytok88&keep=1',
      '9f8e7d6c5b4a3210.SecretValueAbc123',
      'ghp_SecretGitHubToken123456',
      'github_pat_11AABBCCDD_Secret999',
      'AIzaSyDummyGoogleApiKey12345',
    ].join(' ');
    const sanitized = sanitizeQuotaError(rawMsg);
    for (const leaked of [
      'sk-abcdefgh123456',
      'raw-opaque-token-xyz',
      'another-secret-val',
      'myapikey99',
      'mytok88',
      'SecretValueAbc123',
      'ghp_SecretGitHubToken123456',
      'github_pat_11AABBCCDD_Secret999',
      'AIzaSyDummyGoogleApiKey12345',
    ]) {
      assert.equal(sanitized.includes(leaked), false, `Expected "${leaked}" to be redacted in: ${sanitized}`);
    }
  });

  it('keeps omp-bridge negative balance formatted >= 0 and avoids cross-mixing different scoped models', () => {
    const reports = [
      {
        provider: 'deepseek',
        limits: [
          {
            id: 'bal',
            amount: { unit: 'usd', remaining: -3.5 },
          },
        ],
      },
      {
        provider: 'custom-multi',
        limits: [
          {
            id: 'a-5h',
            label: 'Model A 5h',
            scope: { modelId: 'model-a' },
            window: { id: '5h', durationMs: 5 * 3600 * 1000 },
            amount: { remainingPercent: 80 },
          },
          {
            id: 'b-7d',
            label: 'Model B 7d',
            scope: { modelId: 'model-b' },
            window: { id: '7d', durationMs: 7 * 86400 * 1000 },
            amount: { remainingPercent: 25 },
          },
        ],
      },
    ];
    const snaps = convertOmpUsageReports(reports);
    assert.equal(snaps[0]?.balance?.amount, 0);
    assert.equal(snaps[0]?.balance?.formatted, '$0.00');
    assert.equal(snaps[1]?.fiveHour?.remainingPercent, 80);
    assert.equal(snaps[1]?.weekly, null);
  });

  it('enforces QuotaEngine throttling, in-flight reuse, auth/models cache, alias disabling, and excludes GITHUB_TOKEN from Copilot', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-engine-reg-'));
    try {
      const cacheFile = path.join(tmpDir, 'quota-cache.json');
      let reportCallCount = 0;
      let updateCallCount = 0;
      let resolvePendingReport: ((v: unknown[]) => void) | null = null;

      const reportsPayload = [
        {
          provider: 'anthropic',
          fetchedAt: 1_760_000_000_000,
          limits: [
            {
              id: '5h',
              window: { id: '5h', durationMs: 5 * 3600 * 1000 },
              amount: { remainingFraction: 0.85 },
            },
          ],
        },
      ];

      const registry1 = {
        authStorage: {
          usage: {
            reports: () => {
              reportCallCount += 1;
              if (reportCallCount === 1) {
                return new Promise<unknown[]>((resolve) => {
                  resolvePendingReport = resolve;
                });
              }
              return Promise.resolve(reportsPayload);
            },
          },
        },
      };

      const engine = new QuotaEngine({
        cacheFilePath: cacheFile,
        agentDir: tmpDir,
        modelRegistry: registry1,
        disabledProviders: ['zhipu', 'moonshot'],
        env: {
          GITHUB_TOKEN: 'ghp_everyday_dev_token_should_not_trigger_copilot',
          GLM_API_KEY: 'disabled-via-zhipu-alias',
          KIMI_API_KEY: 'disabled-via-moonshot-alias',
        },
        onUpdate: () => {
          updateCallCount += 1;
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] }),
            { status: 200 }
          ),
      });

      // Same registry reference must be a no-op
      engine.setModelRegistry(registry1);
      engine.setModelRegistry(registry1);
      assert.equal(reportCallCount, 1);

      // Concurrent forceRefresh reuses in-flight ompReportsInFlight without starting a second call
      const refreshPromise = engine.forceRefresh();
      assert.equal(reportCallCount, 1);
      resolvePendingReport!(reportsPayload);
      await refreshPromise;
      assert.equal(updateCallCount, 1);

      // New registry instance within 5000ms throttle does NOT bypass throttle
      const registry2 = {
        authStorage: {
          usage: {
            reports: () => {
              reportCallCount += 1;
              return Promise.resolve(reportsPayload);
            },
          },
        },
      };
      engine.setModelRegistry(registry2);
      assert.equal(reportCallCount, 1);

      // Identical report payload via forceRefresh must NOT trigger duplicate onUpdate
      await engine.forceRefresh();
      assert.equal(reportCallCount, 2);
      assert.equal(updateCallCount, 1);

      // Alias-normalized disabledQuotaProviders + GITHUB_TOKEN must NOT discover github-copilot
      assert.equal(engine.isProviderDisabled('glm'), true);
      assert.equal(engine.isProviderDisabled('kimi-coding'), true);
      assert.equal(engine.getSnapshot('glm').status, 'unconfigured');
      assert.equal(engine.getSnapshot('Anthropic').fiveHour?.remainingPercent, 85);

      const discovered = engine.getAllConfiguredSnapshots().map((s) => s.provider);
      assert.equal(discovered.includes('github-copilot'), false);
      assert.equal(discovered.includes('glm'), false);
      assert.equal(discovered.includes('kimi'), false);

      // Writing auth.json later is cached until forceRefresh() clears discovery cache
      fs.writeFileSync(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify({ DeepSeek: { key: 'sk-ds-cached-test' } }),
        'utf8'
      );
      const beforeForce = engine.getAllConfiguredSnapshots().map((s) => s.provider);
      assert.equal(beforeForce.includes('deepseek'), false);

      // Set fetchImpl via new engine or test forceRefresh clears discovery cache
      await engine.forceRefresh();
      const afterForce = engine.getAllConfiguredSnapshots().map((s) => s.provider);
      assert.equal(afterForce.includes('deepseek'), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents duplicate recentTools on double onToolEnd and falls back by toolName when toolCallId is empty', () => {
    const collector = new MetricsCollector();
    collector.onToolStart({ toolCallId: 'c1', toolName: 'read_file', nowMs: 100 });
    collector.onToolEnd({ toolCallId: 'c1', toolName: 'read_file', nowMs: 150 });
    collector.onToolEnd({ toolCallId: 'c1', toolName: 'read_file', nowMs: 160 });
    collector.onToolEnd({ toolCallId: 'never-started', toolName: 'bash', nowMs: 170 });

    assert.equal(collector.getSnapshot().recentTools.length, 1);
    assert.equal(collector.getSnapshot().recentTools[0]?.id, 'c1');

    collector.onToolStart({ toolCallId: 'anon-edit', toolName: 'edit_file', nowMs: 200 });
    collector.onToolEnd({ toolCallId: '', toolName: 'edit_file', nowMs: 250 });
    assert.equal(collector.getSnapshot().activeTools.length, 0);
    assert.equal(collector.getSnapshot().recentTools.length, 2);
    assert.equal(collector.getSnapshot().recentTools[0]?.id, 'anon-edit');
  });
});

describe('regression: model quota matching & provider alias dedup', () => {
  const win = (id: string, label: string, remainingPercent: number) =>
    createQuotaWindow({ id, label, remainingPercent });

  const makeSnapshot = (models: ModelScopedQuota[]): ProviderQuotaSnapshot => ({
    provider: 'multi',
    adapterId: 'minimax',
    displayName: 'Multi',
    kind: 'windows',
    status: 'ok',
    fiveHour: win('5h', '5h', 90),
    weekly: win('7d', '7d', 80),
    monthly: null,
    balance: null,
    models,
    fetchedAtMs: 1_760_000_000_000,
    source: 'direct-api',
  });

  it('does not false-match buckets with empty modelId / displayName / groupKey', () => {
    const emptyBucket: ModelScopedQuota = {
      modelId: '',
      displayName: '',
      groupKey: '',
      fiveHour: win('5h', '5h', 10),
      weekly: win('7d', '7d', 5),
      primaryWindow: win('5h', '5h', 10),
    };
    const blankBucket: ModelScopedQuota = {
      modelId: '   ',
      displayName: ' ',
      groupKey: '  ',
      fiveHour: win('5h', '5h', 11),
      weekly: win('7d', '7d', 6),
      primaryWindow: win('5h', '5h', 11),
    };
    const snapshot = makeSnapshot([emptyBucket, blankBucket]);

    const result = matchModelQuotaForActiveModel(snapshot, 'claude-sonnet-4-5');
    assert.equal(result.fiveHour?.remainingPercent, 90);
    assert.equal(result.weekly?.remainingPercent, 80);
    assert.equal(result.scopedLabel, undefined);

    // 空白 / 仅 provider 前缀的 activeModelId 直接回退全局窗口
    for (const active of ['   ', '/', 'openai/']) {
      const fallback = matchModelQuotaForActiveModel(snapshot, active);
      assert.equal(fallback.fiveHour?.remainingPercent, 90);
      assert.equal(fallback.weekly?.remainingPercent, 80);
      assert.equal(fallback.scopedLabel, undefined);
    }

    // 空桶在前时，后面真实匹配的桶仍然可被命中
    const realBucket: ModelScopedQuota = {
      modelId: 'claude-sonnet-4-5',
      displayName: 'Sonnet',
      fiveHour: win('5h', '5h', 33),
      weekly: win('7d', '7d', 44),
      primaryWindow: win('5h', '5h', 33),
    };
    const matched = matchModelQuotaForActiveModel(
      makeSnapshot([emptyBucket, blankBucket, realBucket]),
      'claude-sonnet-4-5'
    );
    assert.equal(matched.fiveHour?.remainingPercent, 33);
    assert.equal(matched.weekly?.remainingPercent, 44);
    assert.equal(matched.scopedLabel, 'Sonnet');
  });

  it('matches buckets whose own modelId carries a provider/ prefix (exact beats substring)', () => {
    const mini: ModelScopedQuota = {
      modelId: 'vendor/gpt-5-mini',
      displayName: 'Mini',
      fiveHour: win('5h', '5h', 11),
      weekly: win('7d', '7d', 12),
      primaryWindow: win('5h', '5h', 11),
    };
    const full: ModelScopedQuota = {
      modelId: 'Vendor/GPT-5',
      displayName: 'Full',
      fiveHour: win('5h', '5h', 22),
      weekly: win('7d', '7d', 23),
      primaryWindow: win('5h', '5h', 22),
    };
    const result = matchModelQuotaForActiveModel(
      makeSnapshot([mini, full]),
      'openai/gpt-5'
    );
    assert.equal(result.fiveHour?.remainingPercent, 22);
    assert.equal(result.weekly?.remainingPercent, 23);
    assert.equal(result.scopedLabel, 'Full');
  });

  it('backfills fiveHour/weekly from primaryWindow/secondaryWindow by id/label semantics', () => {
    // id 语义，顺序无关
    const byId = matchModelQuotaForActiveModel(
      makeSnapshot([
        {
          modelId: 'm1',
          displayName: 'M1',
          primaryWindow: win('7d', '7d', 40),
          secondaryWindow: win('5h', '5h', 15),
        },
      ]),
      'm1'
    );
    assert.equal(byId.fiveHour?.remainingPercent, 15);
    assert.equal(byId.weekly?.remainingPercent, 40);
    assert.equal(byId.scopedLabel, 'M1');

    // label 语义
    const byLabel = matchModelQuotaForActiveModel(
      makeSnapshot([
        {
          modelId: 'm2',
          displayName: 'M2',
          primaryWindow: win('w-a', 'Weekly quota', 33),
          secondaryWindow: win('w-b', '5-Hour', 44),
        },
      ]),
      'm2'
    );
    assert.equal(byLabel.fiveHour?.remainingPercent, 44);
    assert.equal(byLabel.weekly?.remainingPercent, 33);

    // 已有槽位不被覆盖，仅回填缺失槽位
    const partial = matchModelQuotaForActiveModel(
      makeSnapshot([
        {
          modelId: 'm3',
          displayName: 'M3',
          fiveHour: win('5h', '5h', 12),
          primaryWindow: win('7d', 'week', 55),
        },
      ]),
      'm3'
    );
    assert.equal(partial.fiveHour?.remainingPercent, 12);
    assert.equal(partial.weekly?.remainingPercent, 55);

    // 仅 monthly 窗口无法归入 5h/weekly 槽位 -> 回退 snapshot 全局窗口
    const monthlyOnly = matchModelQuotaForActiveModel(
      makeSnapshot([
        {
          modelId: 'm4',
          displayName: 'M4',
          primaryWindow: win('monthly', '30d', 70),
        },
      ]),
      'm4'
    );
    assert.equal(monthlyOnly.fiveHour?.remainingPercent, 90);
    assert.equal(monthlyOnly.weekly?.remainingPercent, 80);
    assert.equal(monthlyOnly.scopedLabel, 'M4');
  });

  it('dedups kimi-coding (auth.json) and KIMI_API_KEY (env) into a single discovered provider', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-alias-dedup-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify({ 'kimi-coding': { type: 'api_key', key: 'sk-kimi-alias-dedup-1' } }),
        'utf8'
      );
      // 历史磁盘缓存中残留规范 id 'kimi' 的旧快照，不得与别名 'kimi-coding' 并存
      const cacheFile = path.join(tmpDir, 'quota-cache.json');
      fs.writeFileSync(
        cacheFile,
        JSON.stringify({
          version: 1,
          updatedAtMs: Date.now(),
          snapshots: {
            kimi: {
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
              fetchedAtMs: Date.now(),
              source: 'direct-api',
            },
          },
        }),
        'utf8'
      );

      let fetchCount = 0;
      const engine = new QuotaEngine({
        cacheFilePath: cacheFile,
        agentDir: tmpDir,
        env: { KIMI_API_KEY: 'sk-kimi-env-dedup-2' },
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response(
            JSON.stringify({ data: { limits: [{ detail: { limit: 100, remaining: 64 } }] } }),
            { status: 200 }
          );
        },
      });

      const refreshed = await engine.forceRefresh();
      assert.equal(refreshed.length, 1);
      assert.equal(refreshed[0]?.provider, 'kimi-coding');
      assert.equal(fetchCount, 1);

      const all = engine.getAllConfiguredSnapshots().map((s) => s.provider);
      assert.deepEqual(all, ['kimi-coding']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('backfills fiveHour/weekly from underscore-delimited window ids such as five_hour/seven_day', () => {
    const byUnderscore = matchModelQuotaForActiveModel(
      makeSnapshot([
        {
          modelId: 'm-underscore',
          displayName: 'Underscore',
          primaryWindow: win('seven_day', 'Quota', 38),
          secondaryWindow: win('five_hour', 'Quota', 76),
        },
      ]),
      'm-underscore'
    );
    assert.equal(byUnderscore.fiveHour?.remainingPercent, 76);
    assert.equal(byUnderscore.weekly?.remainingPercent, 38);
    assert.equal(byUnderscore.scopedLabel, 'Underscore');

    const byShortUnderscore = matchModelQuotaForActiveModel(
      makeSnapshot([
        {
          modelId: 'm-short-underscore',
          displayName: 'ShortUnderscore',
          primaryWindow: win('7_d', 'Quota', 41),
          secondaryWindow: win('5_h', 'Quota', 82),
        },
      ]),
      'm-short-underscore'
    );
    assert.equal(byShortUnderscore.fiveHour?.remainingPercent, 82);
    assert.equal(byShortUnderscore.weekly?.remainingPercent, 41);

    const byMonthlyUnderscore = matchModelQuotaForActiveModel(
      makeSnapshot([
        {
          modelId: 'm-monthly-underscore',
          displayName: 'MonthlyUnderscore',
          primaryWindow: win('30_d', 'Quota', 70),
        },
      ]),
      'm-monthly-underscore'
    );
    assert.equal(byMonthlyUnderscore.fiveHour?.remainingPercent, 90);
    assert.equal(byMonthlyUnderscore.weekly?.remainingPercent, 80);
  });

  it('prefers ok omp-native snapshot over cached unconfigured canonical key when owners is empty', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-omp-priority-'));
    try {
      const cacheFile = path.join(tmpDir, 'quota-cache.json');
      const reportsPayload = [
        {
          provider: 'kimi-coding',
          plan: 'Coding',
          limits: [
            {
              id: '5h',
              label: '5h',
              window: { id: '5h', durationMs: 5 * 3600 * 1000 },
              amount: { remainingFraction: 0.75 },
            },
          ],
        },
      ];

      let reportCallCount = 0;
      let resolvePendingReport!: (v: unknown[]) => void;
      const pendingReportPromise = new Promise<unknown[]>((resolve) => {
        resolvePendingReport = resolve;
      });
      let resolveKimiUnconfigured!: () => void;
      const kimiUnconfiguredWritten = new Promise<void>((resolve) => {
        resolveKimiUnconfigured = resolve;
      });
      let resolveKimiCodingOk!: () => void;
      const kimiCodingOkWritten = new Promise<void>((resolve) => {
        resolveKimiCodingOk = resolve;
      });

      const engine = new QuotaEngine({
        cacheFilePath: cacheFile,
        agentDir: tmpDir,
        env: {},
        modelRegistry: {
          authStorage: {
            usage: {
              reports: () => {
                reportCallCount += 1;
                if (reportCallCount === 1) {
                  return pendingReportPromise;
                }
                return Promise.resolve(reportsPayload);
              },
            },
          },
        },
        onUpdate: (snap) => {
          if (snap.provider === 'kimi' && snap.status === 'unconfigured') {
            resolveKimiUnconfigured();
          }
          if (snap.provider === 'kimi-coding' && snap.status === 'ok') {
            resolveKimiCodingOk();
          }
        },
      });

      // 先对规范键 'kimi' 触发后台刷新，在无本地凭据时写入 status: 'unconfigured' 到 memoryCache
      const initialSnap = engine.getSnapshot('kimi');
      assert.equal(initialSnap.status, 'loading');
      await kimiUnconfiguredWritten;
      assert.equal(engine.getSnapshot('kimi').status, 'unconfigured');

      // 随后 omp 异步 reports() 注入 'kimi-coding' (status: 'ok', source: 'omp-native')
      resolvePendingReport(reportsPayload);
      await kimiCodingOkWritten;

      const all = engine.getAllConfiguredSnapshots();
      assert.equal(all.length, 1);
      assert.equal(all[0]?.provider, 'kimi-coding');
      assert.equal(all[0]?.status, 'ok');
      assert.equal(all[0]?.source, 'omp-native');
      assert.equal(all[0]?.fiveHour?.remainingPercent, 75);
      assert.equal(all.some((s) => s.provider === 'kimi'), false);

      const refreshed = await engine.forceRefresh();
      assert.equal(refreshed.length, 1);
      assert.equal(refreshed[0]?.provider, 'kimi-coding');
      assert.equal(refreshed[0]?.status, 'ok');

      // 验证 isProviderDisabled 对择优后的缓存键同样生效
      engine.setDisabledProviders(['moonshot']);
      assert.deepEqual(engine.getAllConfiguredSnapshots(), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('regression: moonshot open-platform vs kimi-coding', () => {
  it('returns api-key-only without HTTP fetch for moonshot open platform', async () => {
    let fetchCalled = false;
    const failIfCalledFetch: typeof globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error('Should not perform HTTP fetch for Moonshot open platform');
    };

    const moonshotAiSnap = await fetchProviderQuota(
      {
        provider: 'moonshot',
        apiKey: 'sk-moonshot-open-key',
        baseUrl: 'https://api.moonshot.ai/v1',
      },
      { fetchImpl: failIfCalledFetch, nowMs: 1_760_000_000_000 }
    );
    assert.equal(fetchCalled, false);
    assert.equal(moonshotAiSnap.status, 'api-key-only');
    assert.equal(moonshotAiSnap.kind, 'api-key-only');
    assert.equal(moonshotAiSnap.adapterId, 'kimi');
    assert.equal(moonshotAiSnap.displayName, 'Moonshot');
    assert.equal(moonshotAiSnap.source, 'fallback');

    const moonshotNoBaseUrlSnap = await fetchProviderQuota(
      {
        provider: 'moonshot',
        apiKey: 'sk-moonshot-open-key',
      },
      { fetchImpl: failIfCalledFetch, nowMs: 1_760_000_000_000 }
    );
    assert.equal(fetchCalled, false);
    assert.equal(moonshotNoBaseUrlSnap.status, 'api-key-only');
    assert.equal(moonshotNoBaseUrlSnap.kind, 'api-key-only');
    assert.equal(moonshotNoBaseUrlSnap.displayName, 'Moonshot');

    const moonshotCnSnap = await fetchProviderQuota(
      {
        provider: 'moonshot-cn',
        apiKey: 'sk-moonshot-cn-key',
        baseUrl: 'https://api.moonshot.cn/v1',
      },
      { fetchImpl: failIfCalledFetch, nowMs: 1_760_000_000_000 }
    );
    assert.equal(fetchCalled, false);
    assert.equal(moonshotCnSnap.status, 'api-key-only');
    assert.equal(moonshotCnSnap.displayName, 'Moonshot');

    const kimiOnMoonshotHostSnap = await fetchProviderQuota(
      {
        provider: 'kimi-code',
        apiKey: 'sk-kimi-misconfigured-key',
        baseUrl: 'https://api.moonshot.ai/v1',
      },
      { fetchImpl: failIfCalledFetch, nowMs: 1_760_000_000_000 }
    );
    assert.equal(fetchCalled, false);
    assert.equal(kimiOnMoonshotHostSnap.status, 'api-key-only');
    assert.equal(kimiOnMoonshotHostSnap.displayName, 'Kimi');

    const moonshotEnvOnlySnap = await fetchProviderQuota(
      { provider: 'moonshot' },
      {
        env: { MOONSHOT_API_KEY: 'sk-moonshot-env-key' },
        fetchImpl: failIfCalledFetch,
        nowMs: 1_760_000_000_000,
      }
    );
    assert.equal(fetchCalled, false);
    assert.equal(moonshotEnvOnlySnap.status, 'unconfigured');

    assert.equal(
      resolveQuotaEndpointUrl(
        'https://api.moonshot.ai/v1',
        'https://api.kimi.com',
        '/coding/v1/usages'
      ),
      'https://api.moonshot.ai/coding/v1/usages'
    );
    assert.equal(
      resolveQuotaEndpointUrl(
        'https://api.moonshot.ai/coding/v1',
        'https://api.kimi.com',
        '/coding/v1/usages'
      ),
      'https://api.moonshot.ai/coding/v1/usages'
    );
  });

  it('requests /coding/v1/usages for kimi-code, kimi-for-coding, and moonshot with explicit Kimi Coding baseUrl', async () => {
    const requestedUrls: string[] = [];
    const mockFetch: typeof globalThis.fetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          data: {
            limits: [
              {
                detail: {
                  limit: 100,
                  remaining: 80,
                  resetTime: 1_760_000_000_000,
                },
              },
            ],
            usage: {
              limit: 1000,
              remaining: 900,
              resetTime: 1_760_500_000_000,
            },
          },
        }),
        { status: 200 }
      );
    };

    const kimiCodeSnap = await fetchProviderQuota(
      { provider: 'kimi-code', apiKey: 'sk-kimi-code-key' },
      { fetchImpl: mockFetch }
    );
    const kimiForCodingSnap = await fetchProviderQuota(
      { provider: 'kimi-for-coding', apiKey: 'sk-kimi-for-coding-key' },
      { fetchImpl: mockFetch }
    );
    const moonshotKimiCodingSnap = await fetchProviderQuota(
      {
        provider: 'moonshot',
        apiKey: 'sk-kimi-coding-key',
        baseUrl: 'https://api.kimi.com/coding/v1',
      },
      { fetchImpl: mockFetch }
    );
    const moonshotCnCodingPathSnap = await fetchProviderQuota(
      {
        provider: 'moonshot',
        apiKey: 'sk-moonshot-coding-key',
        baseUrl: 'https://api.moonshot.cn/coding/v1',
      },
      { fetchImpl: mockFetch }
    );

    assert.deepEqual(requestedUrls, [
      'https://api.kimi.com/coding/v1/usages',
      'https://api.kimi.com/coding/v1/usages',
      'https://api.kimi.com/coding/v1/usages',
      'https://api.moonshot.cn/coding/v1/usages',
    ]);
    assert.equal(kimiCodeSnap.status, 'ok');
    assert.equal(kimiCodeSnap.fiveHour?.remainingPercent, 80);
    assert.equal(kimiCodeSnap.weekly?.remainingPercent, 90);
    assert.equal(kimiForCodingSnap.status, 'ok');
    assert.equal(moonshotKimiCodingSnap.status, 'ok');
    assert.equal(moonshotCnCodingPathSnap.status, 'ok');
  });

  it('preserves disabledQuotaProviders moonshot alias filtering and avoids MOONSHOT_API_KEY discovery in QuotaEngine', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-moonshot-engine-'));
    try {
      let fetchCalled = false;
      const failIfCalledFetch: typeof globalThis.fetch = async () => {
        fetchCalled = true;
        throw new Error('Should not perform HTTP fetch');
      };

      // 1. MOONSHOT_API_KEY 不得触发 kimi 适配器自动发现
      const envEngine = new QuotaEngine({
        cacheFilePath: path.join(tmpDir, 'env-cache.json'),
        agentDir: tmpDir,
        env: { MOONSHOT_API_KEY: 'sk-moonshot-env-only' },
        fetchImpl: failIfCalledFetch,
      });
      assert.deepEqual(envEngine.getAllConfiguredSnapshots(), []);

      // 2. 模拟 omp 默认模型 moonshot/kimi-k2.7-code (baseUrl: https://api.moonshot.ai/v1)
      let resolveUpdated!: (snap: ProviderQuotaSnapshot) => void;
      const updatedPromise = new Promise<ProviderQuotaSnapshot>((resolve) => {
        resolveUpdated = resolve;
      });
      const ompEngine = new QuotaEngine({
        cacheFilePath: path.join(tmpDir, 'omp-cache.json'),
        agentDir: tmpDir,
        env: {},
        fetchImpl: failIfCalledFetch,
        modelRegistry: {
          find: (provider, modelId) =>
            provider === 'moonshot' && modelId === 'kimi-k2.7-code'
              ? { baseUrl: 'https://api.moonshot.ai/v1' }
              : undefined,
          getApiKeyAndHeaders: async () => ({ apiKey: 'sk-moonshot-omp-key' }),
        },
        onUpdate: (snap) => {
          if (snap.provider === 'moonshot') {
            resolveUpdated(snap);
          }
        },
      });

      const initial = ompEngine.getSnapshot('moonshot', 'kimi-k2.7-code');
      assert.equal(initial.status, 'loading');
      const settled = await updatedPromise;
      assert.equal(fetchCalled, false);
      assert.equal(settled.status, 'api-key-only');
      assert.equal(settled.displayName, 'Moonshot');
      assert.equal(ompEngine.getSnapshot('moonshot', 'kimi-k2.7-code').status, 'api-key-only');

      // 3. disabledQuotaProviders: ['moonshot'] 别名屏蔽对所有 kimi/moonshot 别名生效
      const disabledEngine = new QuotaEngine({
        cacheFilePath: path.join(tmpDir, 'disabled-cache.json'),
        agentDir: tmpDir,
        disabledProviders: ['moonshot'],
        env: { KIMI_API_KEY: 'sk-kimi-should-stay-disabled' },
        fetchImpl: failIfCalledFetch,
      });
      for (const alias of [
        'moonshot',
        'moonshot-cn',
        'kimi',
        'kimi-coding',
        'kimi-code',
        'kimi-for-coding',
      ]) {
        assert.equal(disabledEngine.isProviderDisabled(alias), true);
        assert.equal(disabledEngine.getSnapshot(alias).status, 'unconfigured');
      }
      assert.deepEqual(disabledEngine.getAllConfiguredSnapshots(), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
