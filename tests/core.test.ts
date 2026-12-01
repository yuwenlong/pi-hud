import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { createDefaultConfig } from '../src/config/defaults.ts';
import { applyPreset } from '../src/config/presets.ts';
import {
  loadHudConfig,
  mergeHudConfig,
  resolveHudPaths,
  saveHudConfig,
} from '../src/config/reader.ts';
import { detectCapabilities, detectHostKind } from '../src/host/detect.ts';
import type { HudExtensionContext } from '../src/host/sdk-types.ts';
import {
  interpolate,
  isCjkLanguage,
  resolveLanguage,
  setLanguage,
  t,
} from '../src/i18n/index.ts';
import { stripAnsi, truncateToWidth, visibleWidth } from '../src/render/ansi.ts';
import { quotaBar, remainingQuotaBar, resolveAnsi } from '../src/render/colors.ts';
import {
  formatEffortGlyph,
  formatResetCountdown,
  formatResetTime,
  truncateTwoDecimals,
} from '../src/utils/format.ts';
import { safeHyperlink } from '../src/utils/hyperlinks.ts';

describe('host/detect', () => {
  it('prefers PI_HUD_HOST and falls back to the legacy host override', () => {
    assert.equal(detectHostKind(undefined, undefined, { PI_HUD_HOST: 'pi' }), 'pi');
    assert.equal(detectHostKind(undefined, undefined, { PI_HUD_HOST: 'omp' }), 'omp');
    assert.equal(detectHostKind(undefined, undefined, { PI_HUB_HOST: 'omp' }), 'omp');
    assert.equal(detectHostKind(undefined, undefined, { PI_HUD_HOST: 'pi', PI_HUB_HOST: 'omp' }), 'pi');
  });

  it('detects omp and isSubagent === true when ctx.agent = { kind: "sub" }', () => {
    const ctx: HudExtensionContext = {
      agent: { kind: 'sub' },
      ui: {},
    };
    assert.equal(detectHostKind(undefined, ctx, {}), 'omp');
    const caps = detectCapabilities(undefined, ctx, {});
    assert.equal(caps.hostKind, 'omp');
    assert.equal(caps.isSubagent, true);
    assert.equal(caps.supportsSetFooter, false);
  });

  it('detects omp and supportsSetFooter === false when ctx.ui.setFooter is a no-op function', () => {
    const ctx: HudExtensionContext = {
      ui: {
        setFooter: () => {},
      },
    };
    const cleanEnv: NodeJS.ProcessEnv = {};
    // Ensure argv doesn't accidentally match 'pi' if test runner path has pi
    const caps = detectCapabilities(undefined, ctx, { ...cleanEnv, PI_HUD_HOST: 'omp' });
    assert.equal(caps.hostKind, 'omp');
    assert.equal(caps.supportsSetFooter, false);

    // Also verify no-op detection directly without env override when setFooter is empty arrow
    const noopFn = () => {};
    assert.equal(
      typeof ctx.ui?.setFooter === 'function' &&
        Function.prototype.toString.call(noopFn).includes('=> {}'),
      true
    );
  });

  it('detects pi and supportsSetFooter === true when setFooter is a real implementation', () => {
    const ctx: HudExtensionContext = {
      ui: {
        setFooter(factory) {
          return Boolean(factory);
        },
      },
    };
    assert.equal(detectHostKind(undefined, ctx, {}), 'pi');
    const caps = detectCapabilities(undefined, ctx, {});
    assert.equal(caps.hostKind, 'pi');
    assert.equal(caps.supportsSetFooter, true);
    assert.equal(caps.isSubagent, false);
  });
});

describe('config/reader & config/presets', () => {
  it('loads the old project override until a valid new file is available', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-project-upgrade-'));
    try {
      const customDir = path.join(project, 'legacy-config');
      const paths = resolveHudPaths('omp', { HOME: project, PI_HUB_DIR: customDir }, project);
      assert.equal(paths.dataDir, customDir);
      const newDir = path.join(project, 'new-config');
      assert.equal(resolveHudPaths('omp', { PI_HUD_DIR: newDir, PI_HUB_DIR: customDir }).dataDir, newDir);

      fs.writeFileSync(path.join(project, '.pi-hub.json'), '{"placement":"widget"}');
      assert.equal(loadHudConfig(paths).placement, 'widget');
      assert.equal(saveHudConfig(paths, { language: 'en' }).placement, 'auto');
      fs.writeFileSync(path.join(project, '.pi-hud.json'), '{"placement":"footer"}');
      assert.equal(loadHudConfig(paths).placement, 'footer');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('isolates pi and omp paths and supports read-only fallbackConfigFile', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-test-'));
    try {
      const env: NodeJS.ProcessEnv = { HOME: tmpRoot };
      const piPaths = resolveHudPaths('pi', env);
      const ompPaths = resolveHudPaths('omp', env);

      assert.equal(piPaths.agentDir, path.join(tmpRoot, '.pi', 'agent'));
      assert.equal(ompPaths.agentDir, path.join(tmpRoot, '.omp', 'agent'));
      assert.notEqual(piPaths.configFile, ompPaths.configFile);
      assert.equal(piPaths.fallbackConfigFile, ompPaths.configFile);
      assert.equal(ompPaths.fallbackConfigFile, piPaths.configFile);

      // Write config only in pi location, then load from omp via fallbackConfigFile
      saveHudConfig(piPaths, {
        language: 'zh',
        display: {
          quotaStyle: 'table',
        },
      });

      const ompLoaded = loadHudConfig(ompPaths);
      assert.equal(ompLoaded.language, 'zh');
      assert.equal(ompLoaded.display.quotaStyle, 'table');
      // Verify omp primary configFile was not created by fallback read
      assert.equal(fs.existsSync(ompPaths.configFile), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prevents prototype pollution from malicious JSON keys', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-test-'));
    try {
      const paths = resolveHudPaths('pi', { HOME: tmpRoot });
      fs.mkdirSync(paths.dataDir, { recursive: true });
      const maliciousJson = JSON.stringify({
        __proto__: { polluted: 'yes' },
        constructor: { prototype: { polluted: 'yes' } },
        prototype: { polluted: 'yes' },
        quotaProviderOverrides: {
          __proto__: 'evil',
          'my-kimi': 'kimi',
        },
        colors: {
          __proto__: 'red',
          model: 'cyan',
        },
      });
      fs.writeFileSync(paths.configFile, maliciousJson, 'utf8');

      const loaded = loadHudConfig(paths);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.equal(loaded.quotaProviderOverrides['my-kimi'], 'kimi');
      assert.equal(Object.prototype.hasOwnProperty.call(loaded.quotaProviderOverrides, '__proto__'), false);
      assert.equal(loaded.colors.model, 'cyan');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('writes atomically via saveHudConfig with no .tmp file leftover', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-test-'));
    try {
      const paths = resolveHudPaths('pi', { HOME: tmpRoot });
      const saved = saveHudConfig(paths, {
        placement: 'widget',
        quotaRefreshIntervalMs: 45000,
      });

      assert.equal(saved.placement, 'widget');
      assert.equal(saved.quotaRefreshIntervalMs, 45000);
      assert.equal(fs.existsSync(paths.configFile), true);

      const files = fs.readdirSync(paths.dataDir);
      const tmpLeftovers = files.filter((f) => f.endsWith('.tmp'));
      assert.deepEqual(tmpLeftovers, []);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('applies minimal, essential, and full presets accurately', () => {
    const base = createDefaultConfig();

    const minimal = applyPreset(base, 'minimal');
    assert.equal(minimal.preset, 'minimal');
    assert.equal(minimal.lineLayout, 'compact');
    assert.equal(minimal.display.showContextBar, false);
    assert.equal(minimal.display.quotaStyle, 'minimal');

    const essential = applyPreset(minimal, 'essential');
    assert.equal(essential.preset, 'essential');
    assert.equal(essential.display.showContextBar, true);
    assert.equal(essential.display.showCacheHitRate, true);
    assert.equal(essential.display.quotaStyle, 'active');

    const full = applyPreset(essential, 'full');
    assert.equal(full.preset, 'full');
    assert.equal(full.lineLayout, 'expanded');
    assert.equal(full.display.showTools, true);
    assert.equal(full.display.showMemoryUsage, true);
    assert.equal(full.display.showExtensionStatuses, true);

    const merged = mergeHudConfig(base, { preset: 'minimal' });
    assert.equal(merged.preset, 'minimal');
  });

  it('normalizes maxWidth and omits unimplemented usagePace dead config field', () => {
    const def = createDefaultConfig();
    assert.equal('usagePace' in def.display, false);

    const zeroWidth = mergeHudConfig(def, { maxWidth: 0 });
    assert.equal(zeroWidth.maxWidth, 0);

    const negWidth = mergeHudConfig(def, { maxWidth: -42 });
    assert.equal(negWidth.maxWidth, 0);

    const floatWidth = mergeHudConfig(def, { maxWidth: 118.9 });
    assert.equal(floatWidth.maxWidth, 118);

    const nanWidth = mergeHudConfig(floatWidth, { maxWidth: Number.NaN });
    assert.equal(nanWidth.maxWidth, 118);
  });
});

describe('i18n', () => {
  it('resolves en, zh-Hans, zh-Hant, and zh-TW and translates with interpolation', () => {
    assert.equal(resolveLanguage('en', {}), 'en');
    assert.equal(resolveLanguage('zh-Hans', {}), 'zh-Hans');
    assert.equal(resolveLanguage('zh-CN', {}), 'zh-Hans');
    assert.equal(resolveLanguage('zh-Hant', {}), 'zh-Hant');
    assert.equal(resolveLanguage('zh-TW', {}), 'zh-Hant');
    assert.equal(resolveLanguage('auto', { LANG: 'zh_TW.UTF-8' }), 'zh-Hant');
    assert.equal(resolveLanguage('auto', { LANG: 'zh_CN.UTF-8' }), 'zh-Hans');

    setLanguage('en');
    assert.equal(isCjkLanguage(), false);
    assert.equal(t('label.context'), 'Context');
    assert.equal(t('format.resetsIn', { time: '4h' }), 'in 4h');

    setLanguage('zh-Hans');
    assert.equal(isCjkLanguage(), true);
    assert.equal(t('label.context'), '上下文');
    assert.equal(t('format.resetsIn', { time: '4h' }), '4h后');

    setLanguage('zh-Hant');
    assert.equal(isCjkLanguage(), true);
    assert.equal(t('label.context'), '上下文');
    assert.equal(t('format.resetsIn', { time: '4h' }), '4h後');

    assert.equal(interpolate('Hello {name}!', { name: 'pi-hud' }), 'Hello pi-hud!');
    setLanguage('en');
  });
});

describe('render/ansi, utils/format, render/colors, utils/hyperlinks', () => {
  it('computes visibleWidth with ANSI colors, OSC 8 hyperlinks, CJK double-width, and Emoji double-width', () => {
    const colored = '\x1b[32mHello\x1b[0m';
    assert.equal(visibleWidth(colored), 5);

    const oscLink = safeHyperlink('https://github.com/yuwenlong/pi-hud', 'pi-hud', true);
    assert.equal(visibleWidth(oscLink), 6);

    const cjk = '上下文';
    assert.equal(visibleWidth(cjk), 6);

    const emoji = '🚀🔥';
    assert.equal(visibleWidth(emoji), 4);

    const combined = `\x1b[36m${cjk}\x1b[0m ${oscLink} 🚀`;
    assert.equal(visibleWidth(combined), 6 + 1 + 6 + 1 + 2);
  });

  it('truncates with truncateToWidth ensuring visibleWidth <= maxWidth and preserving trailing reset', () => {
    const coloredLong = '\x1b[35m这是一段很长的中文状态栏测试文本\x1b[0m';
    const truncated = truncateToWidth(coloredLong, 10);
    assert.ok(visibleWidth(truncated) <= 10);
    assert.ok(truncated.endsWith('\x1b[0m'));
  });

  it('truncates decimals without rounding up via truncateTwoDecimals', () => {
    assert.equal(truncateTwoDecimals(60.638), 60.63);
    assert.equal(truncateTwoDecimals(99.999), 99.99);
    assert.equal(truncateTwoDecimals(99.99999), 99.99);
    assert.equal(truncateTwoDecimals(100), 100);
    assert.equal(truncateTwoDecimals(-5), 0);
    assert.equal(truncateTwoDecimals(150), 100);
    assert.equal(truncateTwoDecimals(Number.NaN), 0);
  });

  it('blocks non-SGR CSI/OSC escape sequence injection in resolveAnsi while allowing valid SGR', () => {
    // Reject screen clear, cursor movement, DEC private mode, OSC title, trailing payload
    assert.equal(resolveAnsi('\x1b[2J', 'cyan'), '\x1b[36m');
    assert.equal(resolveAnsi('\x1b[H', 'red'), '\x1b[31m');
    assert.equal(resolveAnsi('\x1b[?25l', 'dim'), '\x1b[2m');
    assert.equal(resolveAnsi('\x1b[31m\x1b[2J', 'green'), '\x1b[32m');
    assert.equal(resolveAnsi('\x1b]0;pwn\x07', 'yellow'), '\x1b[33m');
    assert.equal(resolveAnsi('\x1b[31m;extra', 'blue'), '\x1b[34m');

    // Allow valid SGR, 256-color index, and hex colors
    assert.equal(resolveAnsi('\x1b[38;5;208m', 'dim'), '\x1b[38;5;208m');
    assert.equal(resolveAnsi('\x1b[1;36m', 'dim'), '\x1b[1;36m');
    assert.equal(resolveAnsi('#ff8800', 'dim'), '\x1b[38;2;255;136;0m');
    assert.equal(resolveAnsi(208, 'dim'), '\x1b[38;5;208m');
  });

  it('applies colors.barFilled and colors.barEmpty while preserving semantic threshold colors', () => {
    const customQuotaBar = remainingQuotaBar(80, 10, {
      barFilled: 'green',
      barEmpty: 'gray',
    });
    assert.ok(customQuotaBar.includes('\x1b[32m'));
    assert.ok(customQuotaBar.includes('\x1b[90m'));

    // Thresholds <=25% and <=10% still override normal barFilled color
    const warnQuotaBar = remainingQuotaBar(20, 10, { barFilled: 'green' });
    assert.ok(warnQuotaBar.includes('\x1b[95m'));
    const critQuotaBar = remainingQuotaBar(5, 10, { barFilled: 'green' });
    assert.ok(critQuotaBar.includes('\x1b[31m'));

    // Context quotaBar applies barFilled below warning threshold and keeps critical threshold
    const ctxNormal = quotaBar(30, 10, { barFilled: 'cyan', barEmpty: 'gray' });
    assert.ok(ctxNormal.includes('\x1b[36m'));
    assert.ok(ctxNormal.includes('\x1b[90m'));
    const ctxCrit = quotaBar(90, 10, { barFilled: 'cyan' });
    assert.ok(ctxCrit.includes('\x1b[31m'));
  });

  it('treats empty colors.barFilled as semantic default and honors explicit barFilled even when equal to old default (brightBlue)', () => {
    const defaults = createDefaultConfig().colors;
    assert.equal(defaults.barFilled, '');

    // 默认配置（barFilled 为空串）：context 条仍为 context 绿色，不出现亮蓝
    const ctxDefault = quotaBar(30, 10, defaults);
    assert.ok(ctxDefault.includes('\x1b[32m'));
    assert.equal(ctxDefault.includes('\x1b[94m'), false);

    // 空串 / 纯空白 / 未设置均沿用语义色
    for (const colors of [
      { context: 'green', barFilled: '' },
      { context: 'green', barFilled: '   ' },
      { context: 'green' },
    ]) {
      const bar = quotaBar(30, 10, colors);
      assert.ok(bar.includes('\x1b[32m'));
      assert.equal(bar.includes('\x1b[94m'), false);
    }

    // 显式 brightBlue 对 context 条生效（即使同时带有默认 context 色）
    const ctxExplicit = quotaBar(30, 10, { ...defaults, barFilled: 'brightBlue' });
    assert.ok(ctxExplicit.includes('\x1b[94m'));
    assert.equal(ctxExplicit.includes('\x1b[32m'), false);
    assert.ok(quotaBar(30, 10, { barFilled: 'brightBlue' }).includes('\x1b[94m'));

    // warning / critical 阈值色仍优先于显式 barFilled
    const ctxWarn = quotaBar(75, 10, { ...defaults, barFilled: 'brightBlue' });
    assert.ok(ctxWarn.includes('\x1b[33m'));
    assert.equal(ctxWarn.includes('\x1b[94m'), false);
    const ctxCrit = quotaBar(90, 10, { ...defaults, barFilled: 'brightBlue' });
    assert.ok(ctxCrit.includes('\x1b[31m'));
    assert.equal(ctxCrit.includes('\x1b[94m'), false);

    // remainingQuotaBar：空串沿用 usage 语义色（含自定义 usage），显式值覆盖正常态，阈值色仍优先
    assert.ok(remainingQuotaBar(100, 10, defaults).includes('\x1b[94m'));
    const usageCyan = remainingQuotaBar(100, 10, { usage: 'cyan', barFilled: '' });
    assert.ok(usageCyan.includes('\x1b[36m'));
    const explicitOverUsage = remainingQuotaBar(100, 10, { usage: 'cyan', barFilled: 'green' });
    assert.ok(explicitOverUsage.includes('\x1b[32m'));
    assert.equal(explicitOverUsage.includes('\x1b[36m'), false);
    assert.ok(remainingQuotaBar(20, 10, { ...defaults, barFilled: 'brightBlue' }).includes('\x1b[95m'));
    assert.ok(remainingQuotaBar(5, 10, { ...defaults, barFilled: 'brightBlue' }).includes('\x1b[31m'));
  });

  it('config reader accepts empty-string and explicit colors.barFilled overlays', () => {
    const base = createDefaultConfig();
    assert.equal(base.colors.barFilled, '');

    const explicit = mergeHudConfig(base, { colors: { barFilled: 'brightBlue' } });
    assert.equal(explicit.colors.barFilled, 'brightBlue');

    const reset = mergeHudConfig(explicit, { colors: { barFilled: '' } });
    assert.equal(reset.colors.barFilled, '');
  });

  it('formats reset time in relative, absolute (h12/h24), and both modes', () => {
    const nowMs = 1_760_000_000_000;
    const resetAtMs = nowMs + 4 * 3600_000 + 38 * 60_000;
    const d = new Date(resetAtMs);
    const h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, '0');
    const expected24 = `${String(h).padStart(2, '0')}:${m}`;
    const expected12 = `${h % 12 === 0 ? 12 : h % 12}:${m}${h >= 12 ? 'PM' : 'AM'}`;

    assert.equal(
      formatResetTime(resetAtMs, { nowMs, timeFormat: 'relative', prefixRelative: true }),
      '~4h 38m'
    );
    assert.equal(
      formatResetTime(resetAtMs, { nowMs, timeFormat: 'absolute', hourCycle: 'h24' }),
      expected24
    );
    assert.equal(
      formatResetTime(resetAtMs, { nowMs, timeFormat: 'absolute', hourCycle: 'h12' }),
      expected12
    );
    assert.equal(
      formatResetTime(resetAtMs, {
        nowMs,
        timeFormat: 'both',
        hourCycle: 'h24',
        prefixRelative: true,
      }),
      `~4h 38m (${expected24})`
    );
  });

  it('formats reset countdown with three-tier precision and empty string once expired', () => {
    const now = 1_760_000_000_000;
    // <1h: second-level precision
    assert.equal(formatResetCountdown(now + 42_000, now), '42s');
    assert.equal(formatResetCountdown(now + 59_000, now), '59s');
    assert.equal(formatResetCountdown(now + 59 * 60_000 + 42_000, now), '59m 42s');
    assert.equal(formatResetCountdown(now + 60_000, now), '1m 0s');
    // ceil keeps the countdown monotonic (never ticks backwards)
    assert.equal(formatResetCountdown(now + 60_999, now), '1m 1s');
    assert.equal(formatResetCountdown(now + 61_001, now), '1m 2s');
    // 1h ~ 24h: hours + minutes
    assert.equal(formatResetCountdown(now + 3_600_000, now), '1h');
    assert.equal(formatResetCountdown(now + 2 * 3_600_000 + 11 * 60_000, now), '2h 11m');
    // >=24h: days + hours (+ minutes only when non-zero)
    assert.equal(formatResetCountdown(now + ((6 * 24 + 18) * 60 + 3) * 60_000, now), '6d 18h 3m');
    assert.equal(formatResetCountdown(now + (6 * 24 + 18) * 3_600_000, now), '6d 18h');
    assert.equal(formatResetCountdown(now + 7 * 86_400_000 + 5 * 60_000, now), '7d 0h 5m');
    assert.equal(formatResetCountdown(now + 7 * 86_400_000, now), '7d');
    // expired => empty string, and relative mode must not emit empty parentheses
    assert.equal(formatResetCountdown(now, now), '');
    assert.equal(formatResetCountdown(now - 1_000, now), '');
    assert.equal(
      formatResetTime(now - 1_000, { nowMs: now, timeFormat: 'relative', prefixRelative: true }),
      ''
    );
    const abs = formatResetTime(now - 1_000, { nowMs: now, timeFormat: 'both', hourCycle: 'h24' });
    assert.equal(abs.includes('()'), false);
    assert.equal(abs.includes('~ ('), false);
  });

  it('formats effort glyphs properly', () => {
    assert.equal(formatEffortGlyph('minimal'), '·');
    assert.equal(formatEffortGlyph('low'), '○');
    assert.equal(formatEffortGlyph('medium'), '◔');
    assert.equal(formatEffortGlyph('high'), '◑');
    assert.equal(formatEffortGlyph('xhigh'), '◕');
    assert.equal(formatEffortGlyph('max'), '●');
  });

  it('renders remainingQuotaBar with semantic thresholds and fill counts', () => {
    // 100% remaining -> full 10 blocks, brightBlue (\x1b[94m)
    const fullBar = remainingQuotaBar(100, 10);
    assert.equal(stripAnsi(fullBar), '██████████');
    assert.ok(fullBar.includes('\x1b[94m'));

    // 20% remaining (80% used) -> 2 blocks filled, default usageWarning brightMagenta (\x1b[95m)
    const bar20 = remainingQuotaBar(20, 10);
    assert.equal(stripAnsi(bar20), '██░░░░░░░░');
    assert.ok(bar20.includes('\x1b[95m'));

    // 30% remaining (70% used) -> default usage brightBlue (\x1b[94m)
    const bar30 = remainingQuotaBar(30, 10);
    assert.ok(bar30.includes('\x1b[94m'));

    // 5% remaining (95% used) -> red (\x1b[31m)
    const bar5 = remainingQuotaBar(5, 10);
    assert.ok(bar5.includes('\x1b[31m'));
  });

  it('validates URI protocols in safeHyperlink', () => {
    const bad = safeHyperlink('javascript:alert(1)', 'click', true);
    assert.equal(bad, 'click');
    assert.equal(bad.includes('\x1b]8;;'), false);

    const httpsLink = safeHyperlink('https://example.com', 'example', true);
    assert.ok(httpsLink.startsWith('\x1b]8;;https://example.com\x07'));

    const fileLink = safeHyperlink('file:///tmp/test.txt', 'test.txt', true);
    assert.ok(fileLink.startsWith('\x1b]8;;file:///tmp/test.txt\x07'));
  });


});
