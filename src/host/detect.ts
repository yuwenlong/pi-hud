import type {
  HostCapabilities,
  HostKind,
  HudExtensionAPI,
  HudExtensionContext,
} from './sdk-types.ts';

function isNoopFunction(fn: unknown): boolean {
  if (typeof fn !== 'function') {
    return true;
  }
  // 去掉全部空白后，空体只可能是 `...(){}` / `...=>{}`（含对象/类简写方法与 async 箭头）
  const src = Function.prototype.toString.call(fn).replace(/\s+/g, '');
  return /(?:[)>])\{\}$/.test(src);
}

export function detectHostKind(
  _api?: HudExtensionAPI,
  ctx?: HudExtensionContext,
  env: NodeJS.ProcessEnv = process.env
): HostKind {
  const override = (env.PI_HUD_HOST?.trim() || env.PI_HUB_HOST?.trim())?.toLowerCase();
  if (override === 'pi' || override === 'omp') {
    return override;
  }

  if (ctx?.agent !== undefined || ctx?.modelRegistry?.authStorage !== undefined) {
    return 'omp';
  }

  // 真实 setFooter 是宿主能力，优先于 OMP_AGENT_DIR/OMP_HOME 这类环境变量猜测
  const setFooter = ctx?.ui?.setFooter;
  const hasSetFooter = typeof setFooter === 'function';
  if (hasSetFooter && !isNoopFunction(setFooter)) {
    return 'pi';
  }

  if (env.OMP_AGENT_DIR?.trim() || env.OMP_HOME?.trim()) {
    return 'omp';
  }

  const argvJoined = (process.argv ?? []).join(' ').toLowerCase();
  const isBun = Boolean((process.versions as Record<string, string | undefined>)?.bun);
  if ((isBun && /\bomp\b/.test(argvJoined)) || /\boh-my-pi\b|\bomp\b/.test(argvJoined)) {
    return 'omp';
  }

  if (env.PI_CODING_AGENT_DIR?.trim()) {
    return 'pi';
  }

  if (/\bpi-coding-agent\b|(?:^|[\\/ ])pi(?:$|\s|\.)/.test(argvJoined)) {
    return 'pi';
  }

  if (hasSetFooter) {
    return 'omp';
  }

  return 'unknown';
}

export function detectCapabilities(
  api?: HudExtensionAPI,
  ctx?: HudExtensionContext,
  env: NodeJS.ProcessEnv = process.env
): HostCapabilities {
  const hostKind = detectHostKind(api, ctx, env);
  const isSubagent = ctx?.agent?.kind === 'sub';
  const hasUI = ctx?.hasUI !== false && Boolean(ctx?.ui);
  const hasSetFooterFn = typeof ctx?.ui?.setFooter === 'function' && !isNoopFunction(ctx.ui.setFooter);
  const hasSetHeaderFn = typeof ctx?.ui?.setHeader === 'function' && !isNoopFunction(ctx.ui.setHeader);

  const supportsSetFooter = hostKind !== 'omp' && hasSetFooterFn;
  const supportsSetHeader = hostKind !== 'omp' && hasSetHeaderFn;

  const hasNativeUsageReports =
    typeof ctx?.modelRegistry?.authStorage?.usage?.reports === 'function';

  return {
    hostKind,
    hasUI,
    isSubagent,
    supportsSetFooter,
    supportsSetHeader,
    widgetArrayMaxLines: 10,
    hasModelSelectEvent: hostKind === 'pi',
    hasThinkingLevelSelectEvent: hostKind === 'pi',
    hasNativeUsageReports,
  };
}
