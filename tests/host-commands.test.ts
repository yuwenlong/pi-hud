import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import piHudExtension, {
  getHudArgumentCompletions,
  handleHudCommand,
  HudSessionAdapter,
  HudUIController,
  loadHudConfig,
  resolveHudPaths,
  saveHudConfig,
  type HudCommandContext,
  type HudComponent,
  type HudExtensionAPI,
  type HudExtensionContext,
  type HudFooterDataProvider,
} from '../index.ts';
import { detectCapabilities, detectHostKind } from '../src/host/detect.ts';
import type { HudCommandDefinition } from '../src/host/sdk-types.ts';
import { safeHyperlink } from '../src/utils/hyperlinks.ts';
import { sanitizeDisplayText } from '../src/utils/sanitize.ts';

interface TempEnv {
  tmpDir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

function createTempEnv(): TempEnv {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-host-test-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: tmpDir,
  };
  return {
    tmpDir,
    env,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    },
  };
}

interface MockApiRig {
  api: HudExtensionAPI;
  commands: Map<string, HudCommandDefinition>;
  emit: (eventName: string, event: unknown, ctx?: HudExtensionContext) => void;
}

function createMockApi(): MockApiRig {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, HudCommandDefinition>();

  const api: HudExtensionAPI = {
    on(event: string, handler: (event: any, ctx: HudExtensionContext) => any): void {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, definition: HudCommandDefinition): void {
      commands.set(name, definition);
    },
  };

  return {
    api,
    commands,
    emit(eventName: string, event: unknown, ctx?: HudExtensionContext): void {
      const list = handlers.get(eventName) ?? [];
      for (const fn of list) {
        fn(event, ctx);
      }
    },
  };
}

describe('Stage 2B: HudSessionAdapter, HudUIController, /hud Command & Entrypoint', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn?.();
    }
  });

  it('detectHostKind prefers a real setFooter over OMP env vars and treats shorthand no-op methods as noop', () => {
    const ompEnv: NodeJS.ProcessEnv = { OMP_AGENT_DIR: '/tmp/omp-agent' };
    const realFooterCtx: HudExtensionContext = {
      ui: {
        setFooter(_factory) {
          if (typeof _factory === 'function') return;
        },
      },
    };
    const shorthandNoopCtx: HudExtensionContext = { ui: { setFooter() {} } };
    const classNoopCtx: HudExtensionContext = {
      ui: { setFooter: new (class { setFooter() {} })().setFooter },
    };

    assert.equal(detectHostKind(undefined, realFooterCtx, ompEnv), 'pi');
    assert.equal(detectHostKind(undefined, realFooterCtx, { ...ompEnv, OMP_HOME: '/tmp/omp-home' }), 'pi');
    assert.equal(detectHostKind(undefined, shorthandNoopCtx, ompEnv), 'omp');
    assert.equal(detectHostKind(undefined, classNoopCtx, ompEnv), 'omp');
    // 显式覆盖仍保持最高优先级
    assert.equal(detectHostKind(undefined, realFooterCtx, { ...ompEnv, PI_HUD_HOST: 'omp' }), 'omp');
    assert.equal(detectHostKind(undefined, shorthandNoopCtx, { PI_HUD_HOST: 'pi' }), 'pi');
    // 无 setFooter 时环境变量猜测仍生效
    assert.equal(detectHostKind(undefined, undefined, ompEnv), 'omp');
  });

  it('sanitizeDisplayText strips bidi/invisible marks while preserving emoji ZWJ sequences', () => {
    assert.equal(sanitizeDisplayText('a\u{061c}b'), 'ab');
    assert.equal(sanitizeDisplayText('a\u{200e}b\u{200f}c'), 'abc');
    assert.equal(sanitizeDisplayText('a\u{202e}b\u{202c}'), 'ab');
    assert.equal(sanitizeDisplayText('a\u{2066}b\u{2069}c'), 'abc');
    assert.equal(sanitizeDisplayText('a\u{200b}b\u{feff}c'), 'abc');
    assert.equal(sanitizeDisplayText('a\x1b]8;;https://x\x07b'), 'ab');
    assert.equal(sanitizeDisplayText('👨\u{200d}👩\u{200d}👧'), '👨\u{200d}👩\u{200d}👧');
  });

  it('safeHyperlink rejects non-whitelisted protocols and scheme smuggling via control/Bidi chars', () => {
    for (const uri of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ftp://example.com/x',
      'vbscript:msgbox(1)',
      'java\u{200b}script:alert(1)',
      'java\nscript:alert(1)',
      'not a url',
    ]) {
      const out = safeHyperlink(uri, 'click', true);
      assert.equal(out, 'click');
      assert.equal(out.includes('\x1b]8;;'), false);
    }

    const fileLink = safeHyperlink('file:///tmp/a.txt', 'a.txt', true);
    assert.equal(fileLink, '\x1b]8;;file:///tmp/a.txt\x07a.txt\x1b]8;;\x07');
  });

  it('exports piHubExtension and piHudExtension as aliases of the default extension', async () => {
    const entry = await import('../index.ts');
    assert.equal(entry.piHubExtension, entry.default);
    assert.equal(entry.piHudExtension, entry.default);
  });

  for (const [command, quotaStyle] of [
    ['minimal', 'minimal'],
    ['quota table', 'table'],
    ['quota active', 'active'],
    ['quota compact', 'compact'],
  ]) {
    it(`persists /hud ${command} without copying legacy project overrides`, async () => {
      const temp = createTempEnv();
      cleanups.push(temp.cleanup);
      const env = { HOME: temp.tmpDir, PI_HUD_HOST: 'pi' };
      const cwd = path.join(temp.tmpDir, 'project');
      fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(cwd, '.pi-hub.json'), JSON.stringify({
        language: 'zh-Hant',
        display: { customLine: 'project line', quotaStyle: 'minimal' },
      }));

      const paths = resolveHudPaths('pi', env);
      saveHudConfig(paths, { language: 'en', display: { customLine: 'global line' } });
      const adapter = new HudSessionAdapter({ cwd, env });
      const uiController = new HudUIController(adapter);
      cleanups.push(() => uiController.dispose());

      await handleHudCommand(command, { cwd }, adapter, uiController);

      const globalConfig = loadHudConfig(paths);
      assert.equal(globalConfig.language, 'en');
      assert.equal(globalConfig.display.customLine, 'global line');
      assert.equal(globalConfig.display.quotaStyle, quotaStyle);
      assert.equal(adapter.config.language, 'zh-Hant');
      assert.equal(adapter.config.display.customLine, 'project line');
      assert.equal(adapter.config.display.quotaStyle, 'minimal');
    });
  }

  it('1. pi host mount mode (setFooter): mounts footer, passes external extensionStatuses, filters self', () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const rig = createMockApi();
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: temp.tmpDir,
      env: temp.env,
    });
    const uiController = new HudUIController(adapter);
    cleanups.push(() => uiController.dispose());

    adapter.registerEvents(rig.api, (ctx) => {
      uiController.mount(ctx);
    });

    let capturedFooterFactory:
      | ((tui: any, theme: any, footerData: HudFooterDataProvider) => HudComponent)
      | undefined;
    const widgetCalls: Array<{ key: string; content: unknown }> = [];

    const piCtx: HudExtensionContext = {
      hasUI: true,
      cwd: temp.tmpDir,
      model: {
        id: 'claude-sonnet-4-5',
        provider: 'anthropic',
        name: 'Claude Sonnet 4.5',
        reasoning: true,
        contextWindow: 200_000,
      },
      getThinkingLevel: () => 'high',
      getContextUsage: () => ({
        tokens: 45_000,
        contextWindow: 200_000,
        percent: 22.5,
      }),
      ui: {
        setFooter(factory) {
          // Real implementation body so detectCapabilities identifies pi setFooter support
          capturedFooterFactory = factory;
        },
        setWidget(key, content) {
          widgetCalls.push({ key, content });
        },
        setStatus() {},
        notify() {},
      },
    };

    let unsubscribedBranch = false;
    const footerData: HudFooterDataProvider = {
      getGitBranch: () => 'main',
      getExtensionStatuses: () =>
        new Map<string, string>([
          ['rtk', 'rtk: active'],
          ['pi-hud', 'self-should-be-filtered'],
        ]),
      onBranchChange: () => {
        return () => {
          unsubscribedBranch = true;
        };
      },
    };

    rig.emit('session_start', {}, piCtx);

    assert.equal(adapter.hostKind, 'pi');
    assert.equal(uiController.getEffectivePlacement(), 'footer');
    assert.equal(typeof capturedFooterFactory, 'function');

    const component = capturedFooterFactory!(
      { requestRender: () => {} },
      { fg: (_c: string, t: string) => t },
      footerData
    );

    const lines = component.render(110);
    assert.ok(Array.isArray(lines));
    assert.ok(lines.length >= 1);
    const joined = lines.join('\n');
    assert.ok(
      joined.includes('Claude Sonnet 4.5') || joined.includes('claude-sonnet-4-5'),
      `Expected model name in rendered HUD, got:\n${joined}`
    );

    // Check extensionStatuses filtering on the built render frame
    const frame = adapter.buildRenderFrame(110, footerData);
    const extStatusesStr = JSON.stringify(frame.metrics.extensionStatuses ?? []);
    assert.ok(
      extStatusesStr.includes('rtk: active'),
      `Expected 'rtk: active' in frame.metrics.extensionStatuses, got: ${extStatusesStr}`
    );
    assert.ok(
      !extStatusesStr.includes('self-should-be-filtered'),
      `Expected 'pi-hud' self status to be filtered out, got: ${extStatusesStr}`
    );

    component.dispose?.();
    assert.equal(unsubscribedBranch, true);
  });

  it('2. omp host mount mode (setWidget belowEditor + setStatus), subagent filtering & active model sync', () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const rig = createMockApi();
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: temp.tmpDir,
      env: temp.env,
    });
    const uiController = new HudUIController(adapter);
    cleanups.push(() => uiController.dispose());

    adapter.registerEvents(rig.api, (ctx) => {
      if (ctx && !uiController.getLatestContext()) {
        uiController.mount(ctx);
      } else {
        uiController.requestRender(ctx);
      }
    });

    let capturedWidget:
      | {
          key: string;
          content: unknown;
          options?: { placement?: 'aboveEditor' | 'belowEditor' };
        }
      | undefined;
    const statusMap = new Map<string, string | undefined>();

    const ompCtx: HudExtensionContext = {
      hasUI: true,
      cwd: temp.tmpDir,
      agent: { kind: 'main', id: 'main-agent' },
      model: {
        id: 'kimi-k2.5',
        provider: 'kimi-coding',
        name: 'Kimi K2.5',
        reasoning: true,
        contextWindow: 128_000,
      },
      getThinkingLevel: () => 'medium',
      getContextUsage: () => ({
        tokens: 16_000,
        contextWindow: 128_000,
        percent: 12.5,
      }),
      ui: {
        // omp no-op setFooter
        setFooter: () => {},
        setWidget(key, content, options) {
          capturedWidget = { key, content, options };
        },
        setStatus(key, text) {
          statusMap.set(key, text);
        },
      },
    };

    rig.emit('session_start', {}, ompCtx);

    assert.equal(adapter.hostKind, 'omp');
    assert.equal(uiController.getEffectivePlacement(), 'widget');
    assert.ok(capturedWidget, 'Expected setWidget to be called on omp');
    assert.equal(capturedWidget!.key, 'pi-hud-hud');
    assert.equal(typeof capturedWidget!.content, 'function');
    assert.equal(capturedWidget!.options?.placement, 'belowEditor');

    const ompStatusText = statusMap.get('pi-hud');
    assert.ok(
      typeof ompStatusText === 'string' && ompStatusText.length > 0,
      `Expected setStatus('pi-hud', summary) to be called with non-empty summary`
    );

    const widgetFactory = capturedWidget!.content as (
      tui: any,
      theme: any
    ) => HudComponent;
    const component = widgetFactory({ requestRender: () => {} }, {});
    const initialLines = component.render(100);
    assert.ok(initialLines.join('\n').includes('Kimi'));

    // 2b. Simulate omp subagent re-binding: must be strictly ignored!
    const subAgentCtx: HudExtensionContext = {
      ...ompCtx,
      agent: { kind: 'sub', id: 'sub-1', name: 'scout' },
      model: {
        id: 'sub-haiku',
        provider: 'anthropic',
        name: 'Sub Haiku',
      },
    };

    rig.emit('session_start', {}, subAgentCtx);
    rig.emit(
      'message_end',
      {
        message: {
          id: 'sub-msg-1',
          role: 'assistant',
          usage: { input: 88_888, output: 11_111 },
        },
      },
      subAgentCtx
    );

    assert.equal(adapter.metrics.getSnapshot().model.modelId, 'kimi-k2.5');
    assert.equal(adapter.metrics.getSnapshot().sessionTokens.input, 0);

    // 2c. Simulate omp model switch without model_select event: syncFromContext during render() detects it
    ompCtx.model = {
      id: 'deepseek-chat',
      provider: 'deepseek',
      name: 'DeepSeek V3',
      reasoning: false,
      contextWindow: 64_000,
    };

    const updatedLines = component.render(100);
    assert.equal(adapter.metrics.getSnapshot().model.provider, 'deepseek');
    assert.equal(adapter.metrics.getSnapshot().model.modelId, 'deepseek-chat');
    assert.ok(
      updatedLines.join('\n').includes('DeepSeek'),
      `Expected updated render to show DeepSeek V3, got:\n${updatedLines.join('\n')}`
    );
  });

  it('3. message accounting deduplication & lifecycle events (tools, todos, skills, compaction)', () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const rig = createMockApi();
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: temp.tmpDir,
      env: temp.env,
    });
    const uiController = new HudUIController(adapter);
    cleanups.push(() => uiController.dispose());

    adapter.registerEvents(rig.api, (ctx) => {
      uiController.requestRender(ctx);
    });

    const ctx: HudExtensionContext = {
      hasUI: false,
      cwd: temp.tmpDir,
      model: {
        id: 'claude-sonnet-4-5',
        provider: 'anthropic',
        name: 'Claude Sonnet 4.5',
        contextWindow: 200_000,
      },
      getContextUsage: () => ({
        tokens: 50_000,
        contextWindow: 200_000,
        percent: 25,
      }),
    };

    rig.emit('session_start', {}, ctx);

    const assistantMsg = {
      id: 'msg-101',
      role: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      usage: {
        input: 1_200,
        output: 300,
        cacheRead: 2_400,
        cacheWrite: 600,
        cost: { total: 0.025 },
      },
    };

    // Emit both message_end and turn_end with the same message id='msg-101'
    rig.emit('message_end', { message: assistantMsg }, ctx);
    rig.emit('turn_end', { message: assistantMsg }, ctx);

    const snapAfterMsg = adapter.metrics.getSnapshot();
    assert.equal(snapAfterMsg.sessionTokens.turns, 1);
    assert.equal(snapAfterMsg.sessionTokens.input, 1_200);
    assert.equal(snapAfterMsg.sessionTokens.output, 300);
    assert.equal(snapAfterMsg.sessionTokens.cacheRead, 2_400);
    assert.equal(snapAfterMsg.sessionTokens.cacheWrite, 600);
    assert.ok(Math.abs(snapAfterMsg.sessionTokens.costUsd - 0.025) < 1e-6);

    // Emit anonymous message (no id / responseId / timestamp) across message_end & turn_end within the same turn
    rig.emit('turn_start', {}, ctx);
    const anonymousMsg = {
      role: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      usage: {
        input: 800,
        output: 200,
        cacheRead: 1_000,
        cacheWrite: 0,
        cost: { total: 0.01 },
      },
    };
    rig.emit('message_end', { message: anonymousMsg }, ctx);
    rig.emit('turn_end', { message: anonymousMsg }, ctx);

    const snapAfterAnon = adapter.metrics.getSnapshot();
    assert.equal(snapAfterAnon.sessionTokens.turns, 2);
    assert.equal(snapAfterAnon.sessionTokens.input, 2_000);
    assert.equal(snapAfterAnon.sessionTokens.output, 500);
    assert.equal(snapAfterAnon.sessionTokens.cacheRead, 3_400);
    assert.ok(Math.abs(snapAfterAnon.sessionTokens.costUsd - 0.035) < 1e-6);

    // Emit tool execution start & end, todo_write, and SKILL.md read
    rig.emit(
      'tool_execution_start',
      {
        toolCallId: 'call-read-1',
        toolName: 'read_file',
        args: { path: '/home/user/.pi/skills/brainstorming/SKILL.md' },
      },
      ctx
    );
    assert.equal(adapter.metrics.getSnapshot().activeTools.length, 1);
    assert.ok(adapter.metrics.getSnapshot().skills.includes('brainstorming'));

    rig.emit(
      'tool_execution_end',
      {
        toolCallId: 'call-read-1',
        toolName: 'read_file',
        isError: false,
      },
      ctx
    );
    assert.equal(adapter.metrics.getSnapshot().activeTools.length, 0);
    assert.equal(adapter.metrics.getSnapshot().recentTools.length, 1);

    rig.emit(
      'tool_execution_start',
      {
        toolCallId: 'call-todo-1',
        toolName: 'todo_write',
        args: {
          todos: [
            { content: 'Design architecture', status: 'completed' },
            { content: 'Write host unit tests', status: 'in_progress' },
          ],
        },
      },
      ctx
    );
    rig.emit(
      'tool_execution_end',
      {
        toolCallId: 'call-todo-1',
        toolName: 'todo_write',
        isError: false,
      },
      ctx
    );

    const snapAfterTodo = adapter.metrics.getSnapshot();
    assert.equal(snapAfterTodo.todos.completed, 1);
    assert.equal(snapAfterTodo.todos.total, 2);
    assert.equal(snapAfterTodo.todos.currentTask, 'Write host unit tests');

    // Verify agentDir (not dataDir) is scanned for extensions & mcp.json
    const extDir = path.join(temp.tmpDir, 'extensions');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'custom-ext.ts'), 'export default () => {};', 'utf8');
    fs.writeFileSync(
      path.join(temp.tmpDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { github: {}, filesystem: {} } }),
      'utf8'
    );
    adapter.reloadConfig();
    const envSnap = adapter.metrics.getSnapshot().environment;
    assert.ok(envSnap.extensionsCount >= 1, 'Expected extensions in agentDir/extensions to be counted');
    assert.ok(envSnap.mcpServersCount >= 2, 'Expected mcpServers in agentDir/mcp.json to be counted');

    // Emit session_compact
    rig.emit('session_compact', {}, ctx);
    assert.equal(adapter.metrics.getSnapshot().compactions, 1);
  });

  it('4. /hud slash commands: status, presets, layout, quota table/active, placement hot-swap, lang, hide/show, doctor, help & completions', async () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const rig = createMockApi();
    piHudExtension(rig.api);

    const hudCmd = rig.commands.get('hud');
    assert.ok(hudCmd, 'Expected /hud command to be registered by piHudExtension');

    // Verify argument completions
    const allCompletions = getHudArgumentCompletions('');
    assert.ok(allCompletions.length >= 15);
    const quotaCompletions = getHudArgumentCompletions('quota');
    assert.ok(quotaCompletions.some((c) => c.value === 'quota all'));
    assert.ok(quotaCompletions.some((c) => c.value === 'quota table'));

    // Create dedicated adapter & uiController using temp.env for isolated command verification
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: temp.tmpDir,
      env: temp.env,
    });
    const uiController = new HudUIController(adapter);
    cleanups.push(() => uiController.dispose());

    const notifications: string[] = [];
    const footerCalls: Array<unknown> = [];
    const widgetCalls: Array<{ key: string; content: unknown; opts?: unknown }> = [];

    const cmdCtx: HudCommandContext = {
      hasUI: true,
      cwd: temp.tmpDir,
      model: {
        id: 'claude-sonnet-4-5',
        provider: 'anthropic',
        name: 'Claude Sonnet 4.5',
      },
      ui: {
        setFooter(factory) {
          footerCalls.push(factory);
        },
        setWidget(key, content, opts) {
          widgetCalls.push({ key, content, opts });
        },
        setStatus() {},
        notify(msg) {
          notifications.push(msg);
        },
      },
    };

    uiController.mount(cmdCtx);
    assert.equal(uiController.getEffectivePlacement(), 'footer');

    // /hud status
    await handleHudCommand('status', cmdCtx, adapter, uiController);
    assert.ok(notifications.at(-1)?.includes('Host: pi'));

    // /hud minimal | essential | full
    await handleHudCommand('minimal', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.preset, 'minimal');

    await handleHudCommand('essential', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.preset, 'essential');

    await handleHudCommand('full', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.preset, 'full');

    // /hud compact | expanded
    await handleHudCommand('compact', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.lineLayout, 'compact');

    await handleHudCommand('expanded', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.lineLayout, 'expanded');

    // /hud quota all -> display.quotaStyle === 'table'
    await handleHudCommand('quota all', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.display.quotaStyle, 'table');

    // /hud quota active -> display.quotaStyle === 'active'
    await handleHudCommand('quota active', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.display.quotaStyle, 'active');

    // /hud placement widget -> hot-swaps from setFooter to setWidget and calls setFooter(undefined)
    const footerCallsBeforeSwap = footerCalls.length;
    await handleHudCommand('placement widget', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.placement, 'widget');
    assert.equal(uiController.getEffectivePlacement(), 'widget');
    assert.ok(
      footerCalls.length > footerCallsBeforeSwap &&
        footerCalls.at(-1) === undefined,
      'Expected setFooter(undefined) to be called when hot-swapping from footer to widget'
    );
    assert.ok(
      widgetCalls.some((w) => w.key === 'pi-hud-hud' && typeof w.content === 'function'),
      'Expected setWidget("pi-hud-hud", factory) to be called after switching to widget placement'
    );

    // /hud lang zh-Hans
    await handleHudCommand('lang zh-Hans', cmdCtx, adapter, uiController);
    assert.equal(adapter.config.language, 'zh-Hans');

    // /hud hide & /hud show
    await handleHudCommand('hide', cmdCtx, adapter, uiController);
    assert.equal(adapter.hidden, true);

    await handleHudCommand('show', cmdCtx, adapter, uiController);
    assert.equal(adapter.hidden, false);

    // /hud doctor & /hud help
    await handleHudCommand('doctor', cmdCtx, adapter, uiController);
    assert.ok(notifications.at(-1)?.includes('[pi-hud doctor]'));

    await handleHudCommand('help', cmdCtx, adapter, uiController);
    assert.ok(notifications.at(-1)?.includes('[pi-hud /hud commands]'));
  });

  it('5. omp render(width) prevents setModelRegistry/reports infinite loop and avoids duplicate buildRenderFrame per requestRender', async () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    let reportsCalls = 0;
    let tuiRenderRequests = 0;
    let capturedComponent: HudComponent | undefined;
    const setCaptured = (comp: HudComponent): void => {
      capturedComponent = comp;
    };

    const rig = createMockApi();
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: temp.tmpDir,
      env: temp.env,
    });
    const uiController = new HudUIController(adapter);
    cleanups.push(() => uiController.dispose());

    const ompCtx: HudExtensionContext = {
      hasUI: true,
      cwd: temp.tmpDir,
      agent: { kind: 'main', id: 'main' },
      model: {
        id: 'claude-sonnet-4-5',
        provider: 'anthropic',
        name: 'Claude Sonnet 4.5',
      },
      modelRegistry: {
        authStorage: {
          usage: {
            reports: () => {
              reportsCalls += 1;
              return Promise.resolve([
                {
                  provider: 'anthropic',
                  fetchedAt: 1_760_000_000_000,
                  limits: [
                    {
                      id: '5h',
                      window: { id: '5h', durationMs: 5 * 3600 * 1000 },
                      amount: { remainingFraction: 0.72 },
                    },
                  ],
                },
              ]);
            },
          },
        },
      },
      ui: {
        setFooter: () => {},
        setWidget: (_key, content) => {
          if (typeof content === 'function') {
            setCaptured(
              content(
                {
                  requestRender: () => {
                    tuiRenderRequests += 1;
                  },
                },
                {}
              )
            );
          }
        },
        setStatus: () => {},
      },
    };

    uiController.mount(ompCtx);
    assert.ok(capturedComponent, 'Expected omp widget component to be mounted');
    // Wait for initial async reports() promise to settle
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reportsAfterMount = reportsCalls;
    assert.equal(reportsAfterMount, 1);

    const widgetComp = capturedComponent as HudComponent;
    const tuiRequestsBeforeRender = tuiRenderRequests;
    for (let i = 0; i < 15; i += 1) {
      const lines: string[] = widgetComp.render(100);
      assert.ok(lines.length > 0);
    }
    // render(width) must NEVER trigger setModelRegistry/reports() or requestRender() loop
    assert.equal(reportsCalls, reportsAfterMount);
    assert.equal(tuiRenderRequests, tuiRequestsBeforeRender);

    // Measure buildRenderFrame calls across requestRender + widget render(100)
    let buildFrameCalls = 0;
    const origBuild = adapter.buildRenderFrame.bind(adapter);
    adapter.buildRenderFrame = ((...args: Parameters<typeof adapter.buildRenderFrame>) => {
      buildFrameCalls += 1;
      return origBuild(...args);
    }) as typeof adapter.buildRenderFrame;

    uiController.requestRender(ompCtx);
    widgetComp.render(100);
    assert.equal(
      buildFrameCalls,
      1,
      'Expected requestRender + widget render(100) in omp to reuse frame instead of building twice'
    );
  });

  it('6. dispose() blocks zombie remount/requestRender, unsubscribes api.on handlers, and mutes async callbacks', () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    let unsubscribedCount = 0;
    let activeHandlers = 0;
    const handlers = new Map<string, Array<(ev: any, ctx: any) => void>>();
    const disposableApi: HudExtensionAPI = {
      on(event: string, handler: (event: any, ctx: HudExtensionContext) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        activeHandlers += 1;
        return () => {
          unsubscribedCount += 1;
          activeHandlers -= 1;
        };
      },
    };

    const adapter = new HudSessionAdapter({
      api: disposableApi,
      cwd: temp.tmpDir,
      env: temp.env,
    });
    const uiController = new HudUIController(adapter);

    let uiCallCountAfterDispose = 0;
    let disposedPhase = false;
    const ctx: HudExtensionContext = {
      hasUI: true,
      cwd: temp.tmpDir,
      ui: {
        setFooter(factory) {
          if (disposedPhase && factory !== undefined) uiCallCountAfterDispose += 1;
        },
        setWidget(_key, content) {
          if (disposedPhase && content !== undefined) uiCallCountAfterDispose += 1;
        },
        setStatus(_key, text) {
          if (disposedPhase && text !== undefined) uiCallCountAfterDispose += 1;
        },
      },
    };

    let stateChanges = 0;
    adapter.registerEvents(disposableApi, () => {
      stateChanges += 1;
    });
    uiController.registerLifecycleCleanup(disposableApi);
    uiController.mount(ctx);
    assert.ok(activeHandlers > 0);

    disposedPhase = true;
    uiController.dispose();

    assert.equal(activeHandlers, 0);
    assert.ok(unsubscribedCount > 0);
    assert.equal(uiController.getLatestContext(), undefined);

    // Zombie mount / requestRender / quota onUpdate / events after dispose must do nothing
    uiController.mount(ctx);
    uiController.requestRender(ctx);
    for (const fn of handlers.get('turn_start') ?? []) {
      fn({}, ctx);
    }
    assert.equal(uiCallCountAfterDispose, 0);
    assert.equal(stateChanges, 0);
  });

  it('7. detectCapabilities requires ui.setFooter function and mountAsFooter falls back to widget when missing', () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const piEnvNoFooterCtx: HudExtensionContext = {
      hasUI: true,
      cwd: temp.tmpDir,
      ui: {
        setWidget() {},
        setStatus() {},
      },
    };

    const caps = detectCapabilities(undefined, piEnvNoFooterCtx, {
      ...temp.env,
      PI_HUD_HOST: 'pi',
    });
    assert.equal(caps.hostKind, 'pi');
    assert.equal(caps.supportsSetFooter, false);

    const rig = createMockApi();
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: temp.tmpDir,
      env: { ...temp.env, PI_HUD_HOST: 'pi' },
    });
    const uiController = new HudUIController(adapter);
    cleanups.push(() => uiController.dispose());

    let widgetMounted = false;
    const noFooterCtx: HudExtensionContext = {
      hasUI: true,
      cwd: temp.tmpDir,
      ui: {
        setWidget(_key, content) {
          if (typeof content === 'function') widgetMounted = true;
        },
      },
    };

    // Even if supportsSetFooter were forced true, mountAsFooter falls back to widget when setFooter is missing
    adapter.capabilities.supportsSetFooter = true;
    uiController.mount(noFooterCtx);
    assert.equal(widgetMounted, true);
  });

  it('8. scanEnvironmentIfNeeded counts valid symlinks, skips dangling links & disabled/non-ext packages, deduplicates MCP & sets rulesLabel', () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-proj-'));
    const sharedExtTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-shared-ext-'));
    cleanups.push(() => {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(sharedExtTarget, { recursive: true, force: true });
    });

    // Shared external extension directory with package.json
    fs.writeFileSync(path.join(sharedExtTarget, 'package.json'), '{"name":"shared-ext"}', 'utf8');

    const extDir = path.join(temp.tmpDir, 'extensions');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'local-ext.ts'), 'export default () => {};', 'utf8');
    fs.symlinkSync(sharedExtTarget, path.join(extDir, 'link-one'));
    fs.symlinkSync(sharedExtTarget, path.join(extDir, 'link-duplicate')); // duplicate target -> dedupe
    fs.symlinkSync(path.join(temp.tmpDir, 'does-not-exist-target'), path.join(extDir, 'dangling-link'));

    fs.writeFileSync(
      path.join(temp.tmpDir, 'settings.json'),
      JSON.stringify({
        packages: [
          'npm:pkg-active',
          'npm:pkg-active', // duplicate
          'npm:pkg-excluded',
          '-npm:pkg-excluded', // excluded via - prefix
          { source: 'npm:pkg-disabled-enabled-false', enabled: false },
          { source: 'npm:pkg-disabled-flag', disabled: true },
          { source: 'npm:theme-only-pkg', extensions: [] },
          { source: sharedExtTarget }, // already counted via symlink -> dedupe
          { name: 'pkg-by-name', extensions: ['./index.ts'] },
        ],
      }),
      'utf8'
    );

    // MCP deduplication & override disable
    fs.writeFileSync(
      path.join(temp.tmpDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { github: {}, filesystem: {} } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(projectDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          github: {},
          filesystem: { disabled: true },
          slack: { enabled: false },
        },
      }),
      'utf8'
    );

    // Only CLAUDE.md present -> rulesLabel === 'CLAUDE.md'
    fs.writeFileSync(path.join(projectDir, 'CLAUDE.md'), '# Claude Rules', 'utf8');

    const adapter = new HudSessionAdapter({
      cwd: projectDir,
      env: temp.env,
    });
    cleanups.push(() => adapter.dispose());

    const snap = adapter.metrics.getSnapshot();
    // Extensions: local-ext.ts (1) + link-one/sharedExtTarget (1) + npm:pkg-active (1) + pkg-by-name (1) = 4
    assert.equal(snap.environment.extensionsCount, 4);
    assert.equal(snap.environment.mcpServersCount, 1); // only github active
    assert.equal(snap.environment.rulesCount, 1);

    const frame = adapter.buildRenderFrame(100);
    assert.equal(frame.metrics.envCounts.rulesLabel, 'CLAUDE.md');
  });

  it('9. double tool events (tool_execution_end + tool_result) do not duplicate recentTools and subagent_end/after_subagent_spawn clean up activeAgents', () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const rig = createMockApi();
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: temp.tmpDir,
      env: temp.env,
    });
    cleanups.push(() => adapter.dispose());
    adapter.registerEvents(rig.api, () => {});

    const ctx: HudExtensionContext = { hasUI: false, cwd: temp.tmpDir };
    rig.emit('session_start', {}, ctx);

    // Double tool end events with same toolCallId
    rig.emit('tool_execution_start', { toolCallId: 'call-dup-1', toolName: 'read_file' }, ctx);
    rig.emit('tool_execution_end', { toolCallId: 'call-dup-1', toolName: 'read_file' }, ctx);
    rig.emit('tool_result', { toolCallId: 'call-dup-1', toolName: 'read_file' }, ctx);

    assert.equal(adapter.metrics.getSnapshot().activeTools.length, 0);
    assert.equal(adapter.metrics.getSnapshot().recentTools.length, 1);

    // Missing id on start + missing id on tool_result fallback by toolName
    rig.emit('tool_execution_start', { toolName: 'bash' }, ctx);
    assert.equal(adapter.metrics.getSnapshot().activeTools.length, 1);
    rig.emit('tool_result', { toolName: 'bash' }, ctx);
    assert.equal(adapter.metrics.getSnapshot().activeTools.length, 0);
    assert.equal(adapter.metrics.getSnapshot().recentTools.length, 2);

    // Subagent spawn + after_subagent_spawn without id
    rig.emit('before_subagent_spawn', { role: 'scout', task: 'Search files' }, ctx);
    assert.equal(adapter.metrics.getSnapshot().activeAgents.length, 1);
    rig.emit('after_subagent_spawn', { role: 'scout' }, ctx);
    assert.equal(adapter.metrics.getSnapshot().activeAgents.length, 0);
    assert.equal(adapter.metrics.getSnapshot().recentAgents.length, 1);

    // ProcessedMessageIds eviction > 2000 does not fail or double-count latest
    for (let i = 0; i < 2050; i += 1) {
      rig.emit(
        'message_end',
        { message: { id: `m-${i}`, role: 'assistant', usage: { input: 10, output: 5 } } },
        ctx
      );
    }
    assert.equal(adapter.metrics.getSnapshot().sessionTokens.turns, 2050);
  });

  it('10. updateConfig preserves .pi-hud.json override and /hud doctor includes real inputScope without secrets', async () => {
    const temp = createTempEnv();
    cleanups.push(temp.cleanup);

    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hud-dotcfg-'));
    cleanups.push(() => fs.rmSync(projectDir, { recursive: true, force: true }));

    // Project override forces preset='minimal'
    fs.writeFileSync(
      path.join(projectDir, '.pi-hud.json'),
      JSON.stringify({ preset: 'minimal' }),
      'utf8'
    );

    const rig = createMockApi();
    const adapter = new HudSessionAdapter({
      api: rig.api,
      cwd: projectDir,
      env: temp.env,
    });
    const uiController = new HudUIController(adapter);
    cleanups.push(() => uiController.dispose());

    assert.equal(adapter.config.preset, 'minimal');
    adapter.updateConfig({ lineLayout: 'compact' });
    assert.equal(adapter.config.lineLayout, 'compact');
    assert.equal(adapter.config.preset, 'minimal');

    const secretKey = 'sk-doctor-secret-never-print-99999';
    fs.writeFileSync(
      path.join(temp.tmpDir, 'auth.json'),
      JSON.stringify({ deepseek: { type: 'api_key', key: secretKey } }),
      'utf8'
    );

    adapter.metrics.setModel({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' });
    adapter.metrics.recordUsage({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      input: 1_000,
      cacheRead: 5_000,
      output: 200,
    });

    const notifications: string[] = [];
    const cmdCtx: HudCommandContext = {
      hasUI: true,
      cwd: projectDir,
      model: { id: 'claude-sonnet-4-5', provider: 'anthropic' },
      ui: {
        setFooter() {},
        setWidget() {},
        notify(msg) {
          notifications.push(msg);
        },
      },
    };

    await handleHudCommand('doctor', cmdCtx, adapter, uiController);
    const doctorOut = notifications.at(-1) ?? '';
    assert.ok(doctorOut.includes('[pi-hud doctor]'));
    assert.ok(doctorOut.includes('Input Scope:'));
    assert.ok(doctorOut.includes('exclusive'));
    assert.equal(doctorOut.includes(secretKey), false);
  });
});
