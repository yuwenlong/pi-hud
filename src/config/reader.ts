import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HostKind } from '../host/sdk-types.ts';
import { createDefaultConfig } from './defaults.ts';
import { CONFIG_PRESETS } from './presets.ts';
import type { DeepPartial, HudConfig, HudElement, PresetName } from './types.ts';

export type HudPaths = {
  agentDir: string;
  dataDir: string;
  configFile: string;
  quotaCacheFile: string;
  fallbackConfigFile: string;
  legacyConfigFile?: string;
  legacyFallbackConfigFile?: string;
  projectConfigFile?: string;
  legacyProjectConfigFile?: string;
};

const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 8;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const VALID_ELEMENTS = new Set<HudElement>([
  'project',
  'context',
  'usage',
  'promptCache',
  'cacheHitRate',
  'memory',
  'environment',
  'tools',
  'skills',
  'mcp',
  'agents',
  'todos',
  'sessionTokens',
  'cost',
  'extensionStatuses',
]);

export function resolveHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const preferred = platform === 'win32'
    ? env.USERPROFILE?.trim() || env.HOME?.trim()
    : env.HOME?.trim() || env.USERPROFILE?.trim();
  return preferred || os.homedir();
}

function resolvePiAgentDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  if (env.PI_CODING_AGENT_DIR?.trim()) {
    return path.resolve(env.PI_CODING_AGENT_DIR.trim());
  }
  return path.join(homeDir, '.pi', 'agent');
}

function ompProfile(value: string | undefined): string | undefined {
  const profile = value?.trim();
  if (profile && profile !== 'default' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) &&
      !/(?:\.$|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$))/.test(profile)) {
    return profile;
  }
}

export function resolveOmpPaths(env: NodeJS.ProcessEnv = process.env) {
  const homeDir = resolveHomeDir(env);
  const configName = env.PI_CONFIG_DIR?.trim() || '.omp';
  const ompHome = path.join(homeDir, configName);
  const profile = ompProfile(env.OMP_PROFILE ?? env.PI_PROFILE);
  const legacyProfile = ompProfile(env.PI_PROFILE);
  const configRoot = profile ? path.join(ompHome, 'profiles', profile) : ompHome;
  const defaultAgent = path.join(configRoot, 'agent');
  const legacyAgent = legacyProfile && path.join(ompHome, 'profiles', legacyProfile, 'agent');
  const nativeOverride = env.PI_CODING_AGENT_DIR?.trim();
  const nativeAgent = !profile && nativeOverride &&
    (!legacyAgent || path.resolve(nativeOverride) !== path.resolve(legacyAgent))
    ? path.resolve(nativeOverride) : defaultAgent;

  const xdgRoot = env.XDG_DATA_HOME && path.join(env.XDG_DATA_HOME, 'omp');
  const xdgProfileRoot = xdgRoot && (profile ? path.join(xdgRoot, 'profiles', profile) : xdgRoot);
  // OMP only uses XDG data after the selected profile root has been created.
  const dataRoot = nativeAgent === defaultAgent && xdgProfileRoot && fs.existsSync(xdgProfileRoot)
    ? xdgProfileRoot : configRoot;

  const customHome = env.OMP_HOME?.trim();
  const customAgent = env.OMP_AGENT_DIR?.trim();
  const agentDir = customAgent ? path.resolve(customAgent)
    : customHome ? path.resolve(customHome, 'agent') : nativeAgent;
  const customRoot = customHome ? path.resolve(customHome) : customAgent ? path.dirname(agentDir) : undefined;
  return {
    configName, configRoot, nativeAgent, agentDir,
    pluginsDir: path.join(dataRoot, 'plugins'),
    customPluginsDir: customRoot && path.join(customRoot, 'plugins'),
  };
}

export function resolveHudPaths(
  hostKind: HostKind = 'pi',
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string
): HudPaths {
  const homeDir = resolveHomeDir(env);
  const piAgentDir = resolvePiAgentDir(homeDir, env);
  const ompAgentDir = resolveOmpPaths(env).agentDir;
  const agentDir = hostKind === 'omp' ? ompAgentDir : piAgentDir;
  const fallbackAgentDir = hostKind === 'omp' ? piAgentDir : ompAgentDir;
  const customDir = env.PI_HUD_DIR?.trim() || env.PI_HUB_DIR?.trim();
  const dataDir = customDir ? path.resolve(customDir) : path.join(agentDir, 'pi-hud');

  return {
    agentDir,
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    quotaCacheFile: path.join(dataDir, 'quota-cache.json'),
    fallbackConfigFile: path.join(fallbackAgentDir, 'pi-hud', 'config.json'),
    legacyConfigFile: customDir ? undefined : path.join(agentDir, 'pi-hub', 'config.json'),
    legacyFallbackConfigFile: path.join(fallbackAgentDir, 'pi-hub', 'config.json'),
    projectConfigFile: cwd ? path.resolve(cwd, '.pi-hud.json') : undefined,
    legacyProjectConfigFile: cwd ? path.resolve(cwd, '.pi-hub.json') : undefined,
  };
}

function sanitizeJsonObject(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    return undefined;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 128)
      .map((item) => sanitizeJsonObject(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  const clean: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) {
      continue;
    }
    const sanitizedVal = sanitizeJsonObject(v, depth + 1);
    if (sanitizedVal !== undefined) {
      clean[k] = sanitizedVal;
    }
  }
  return clean;
}

function readConfigObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_CONFIG_FILE_BYTES) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function safeParseJsonFile(filePath: string): Record<string, unknown> | null {
  return sanitizeJsonObject(readConfigObject(filePath), 0) as Record<string, unknown> | null;
}

function mergePlainObject<T extends Record<string, any>>(target: T, source: unknown): T {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return target;
  }
  const result: Record<string, any> = { ...target };
  const srcObj = source as Record<string, unknown>;
  for (const key of Object.keys(target)) {
    if (FORBIDDEN_KEYS.has(key) || !(key in srcObj)) {
      continue;
    }
    const incoming = srcObj[key];
    const current = target[key];
    if (incoming === undefined || incoming === null) {
      continue;
    }
    if (Array.isArray(current)) {
      if (Array.isArray(incoming)) {
        result[key] = [...incoming];
      }
    } else if (typeof current === 'object' && current !== null) {
      if (typeof incoming === 'object' && !Array.isArray(incoming)) {
        result[key] = { ...current, ...(incoming as Record<string, unknown>) };
      }
    } else if (
      typeof current === typeof incoming ||
      key === 'unicode' ||
      key === 'pathLevels'
    ) {
      if (typeof incoming === 'number' && !Number.isFinite(incoming)) {
        continue;
      }
      result[key] = incoming;
    }
  }
  return result as T;
}

export function mergeHudConfig(
  base: HudConfig,
  rawOverlay: Record<string, unknown> | null,
  applyPresetOverlay = true
): HudConfig {
  if (!rawOverlay) {
    return base;
  }

  let working = {
    ...base,
    elementOrder: [...base.elementOrder],
    gitStatus: { ...base.gitStatus },
    jjStatus: { ...base.jjStatus },
    quotaProviderOverrides: { ...base.quotaProviderOverrides },
    disabledQuotaProviders: [...base.disabledQuotaProviders],
    display: { ...base.display },
    colors: { ...base.colors },
  };

  const presetName = rawOverlay.preset as PresetName | undefined;
  if (applyPresetOverlay && presetName && presetName !== 'custom' && presetName in CONFIG_PRESETS) {
    const presetOverlay = CONFIG_PRESETS[presetName as Exclude<PresetName, 'custom'>];
    working = mergeHudConfig(working, presetOverlay as unknown as Record<string, unknown>, false);
    working.preset = presetName;
  } else if (presetName === 'custom') {
    working.preset = 'custom';
  }

  if (typeof rawOverlay.language === 'string') {
    working.language = rawOverlay.language as HudConfig['language'];
  }
  if (rawOverlay.lineLayout === 'compact' || rawOverlay.lineLayout === 'expanded') {
    working.lineLayout = rawOverlay.lineLayout;
  }
  if (
    rawOverlay.placement === 'auto' ||
    rawOverlay.placement === 'footer' ||
    rawOverlay.placement === 'widget'
  ) {
    working.placement = rawOverlay.placement;
  }
  if (typeof rawOverlay.showSeparators === 'boolean') {
    working.showSeparators = rawOverlay.showSeparators;
  }
  if (
    rawOverlay.pathLevels === 1 ||
    rawOverlay.pathLevels === 2 ||
    rawOverlay.pathLevels === 3 ||
    rawOverlay.pathLevels === 'full'
  ) {
    working.pathLevels = rawOverlay.pathLevels;
  }
  if (typeof rawOverlay.maxWidth === 'number' && Number.isFinite(rawOverlay.maxWidth)) {
    working.maxWidth = Math.max(0, Math.floor(rawOverlay.maxWidth));
  }
  if (typeof rawOverlay.forceMaxWidth === 'boolean') {
    working.forceMaxWidth = rawOverlay.forceMaxWidth;
  }
  if (
    typeof rawOverlay.quotaRefreshIntervalMs === 'number' &&
    Number.isFinite(rawOverlay.quotaRefreshIntervalMs)
  ) {
    working.quotaRefreshIntervalMs = Math.max(5000, Math.floor(rawOverlay.quotaRefreshIntervalMs));
  }

  if (Array.isArray(rawOverlay.elementOrder)) {
    const valid = rawOverlay.elementOrder.filter(
      (item): item is HudElement => typeof item === 'string' && VALID_ELEMENTS.has(item as HudElement)
    );
    if (valid.length > 0) {
      working.elementOrder = valid;
    }
  }

  if (Array.isArray(rawOverlay.disabledQuotaProviders)) {
    working.disabledQuotaProviders = rawOverlay.disabledQuotaProviders.filter(
      (item): item is string => typeof item === 'string'
    );
  }

  if (
    rawOverlay.quotaProviderOverrides &&
    typeof rawOverlay.quotaProviderOverrides === 'object' &&
    !Array.isArray(rawOverlay.quotaProviderOverrides)
  ) {
    const overrides: Record<string, string> = { ...working.quotaProviderOverrides };
    for (const [k, v] of Object.entries(rawOverlay.quotaProviderOverrides as Record<string, unknown>)) {
      if (!FORBIDDEN_KEYS.has(k) && typeof v === 'string') {
        overrides[k] = v;
      }
    }
    working.quotaProviderOverrides = overrides;
  }

  working.gitStatus = mergePlainObject(working.gitStatus, rawOverlay.gitStatus);
  working.jjStatus = mergePlainObject(working.jjStatus, rawOverlay.jjStatus);
  working.display = mergePlainObject(working.display, rawOverlay.display);

  if (rawOverlay.colors && typeof rawOverlay.colors === 'object' && !Array.isArray(rawOverlay.colors)) {
    const colors: Record<string, any> = { ...working.colors };
    for (const [k, v] of Object.entries(rawOverlay.colors as Record<string, unknown>)) {
      if (
        !FORBIDDEN_KEYS.has(k) &&
        (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))
      ) {
        colors[k] = v;
      }
    }
    working.colors = colors;
  }

  return working;
}

export function loadHudConfig(paths: HudPaths): HudConfig {
  let config = createDefaultConfig();

  for (const file of new Set([
    paths.configFile, paths.legacyConfigFile, paths.fallbackConfigFile, paths.legacyFallbackConfigFile,
  ])) {
    const globalRaw = file ? safeParseJsonFile(file) : null;
    if (globalRaw) {
      config = mergeHudConfig(config, globalRaw);
      break;
    }
  }

  const projectRaw =
    (paths.projectConfigFile && safeParseJsonFile(paths.projectConfigFile)) ||
    (paths.legacyProjectConfigFile && safeParseJsonFile(paths.legacyProjectConfigFile));
  if (projectRaw) {
    config = mergeHudConfig(config, projectRaw);
  }

  return config;
}

export function managedHudDataMarker(paths: HudPaths): string {
  return path.join(paths.dataDir, '.pi-hud-managed');
}

export function readManagedHudData(paths: HudPaths): { links: string[]; ownsCache: boolean } | null {
  const marker = managedHudDataMarker(paths);
  try {
    if (!fs.lstatSync(paths.dataDir).isDirectory() || !fs.lstatSync(marker).isFile()) return null;
    const [owner, ...records] = fs.readFileSync(marker, 'utf8').trimEnd().split(/\r?\n/);
    if (owner !== 'pi-hud' && owner !== 'pi-hud:config') return null;
    const links: unknown[] = records.map((record) => JSON.parse(record));
    if (!links.every((link): link is string => typeof link === 'string' && path.isAbsolute(link))) return null;
    return { links, ownsCache: owner === 'pi-hud' };
  } catch {
    return null;
  }
}

function ensureManagedHudData(paths: HudPaths): void {
  const marker = managedHudDataMarker(paths);
  if (fs.lstatSync(marker, { throwIfNoEntry: false })) return;
  const hasExistingCache = fs.lstatSync(paths.quotaCacheFile, { throwIfNoEntry: false });
  // Claim the validated configuration without taking ownership of a pre-existing cache.
  const owner = hasExistingCache ? 'pi-hud:config' : 'pi-hud';
  try {
    fs.writeFileSync(marker, `${owner}\n`, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

function isConfigSubset(raw: unknown, normalized: unknown): boolean {
  if (isDeepStrictEqual(raw, normalized)) return true;
  if (!raw || !normalized || typeof raw !== 'object' || typeof normalized !== 'object' ||
      Array.isArray(raw) || Array.isArray(normalized)) return false;
  const fields = normalized as Record<string, unknown>;
  return Object.entries(raw).every(([key, value]) => Object.hasOwn(fields, key) && isConfigSubset(value, fields[key]));
}

export function findHudConfigWriteConflict(paths: HudPaths): string | undefined {
  const directory = fs.lstatSync(paths.dataDir, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) return paths.dataDir;
  const file = fs.lstatSync(paths.configFile, { throwIfNoEntry: false });
  if (!file) return;
  if (file.isFile() && paths.configFile === path.join(paths.dataDir, 'config.json')) {
    const raw = readConfigObject(paths.configFile);
    if (raw) {
      const normalized = mergeHudConfig(createDefaultConfig(), sanitizeJsonObject(raw, 0) as Record<string, unknown>);
      // Older saves wrote the complete HUD configuration, including our nested display and quota settings.
      if (isDeepStrictEqual(raw, normalized)) return;
      const managed = paths.dataDir === path.join(paths.agentDir, 'pi-hud') || readManagedHudData(paths) !== null;
      if (managed && isConfigSubset(raw, normalized)) return;
    }
  }
  return paths.configFile;
}

export function recordManagedHudDataLinks(paths: HudPaths, links: string[]): void {
  if (findHudConfigWriteConflict(paths)) return;
  fs.mkdirSync(paths.dataDir, { recursive: true });
  ensureManagedHudData(paths);
  const receipt = readManagedHudData(paths);
  if (receipt === null) return;
  const missing = links.filter((link) => !receipt.links.includes(link));
  if (missing.length) {
    fs.appendFileSync(managedHudDataMarker(paths), missing.map((link) => `${JSON.stringify(link)}\n`).join(''));
  }
}

export function saveHudConfig(
  paths: HudPaths,
  partialOrFull: DeepPartial<HudConfig> | HudConfig,
  { reset = false } = {},
): HudConfig {
  const conflict = findHudConfigWriteConflict(paths);
  if (conflict) throw new Error(`Cannot write to an unmanaged configuration path: ${conflict}`);
  const existing = reset ? createDefaultConfig() : loadHudConfig({
    ...paths,
    projectConfigFile: undefined,
    legacyProjectConfigFile: undefined,
  });
  const merged = mergeHudConfig(
    existing,
    sanitizeJsonObject(partialOrFull, 0) as Record<string, unknown> | null
  );

  fs.mkdirSync(paths.dataDir, { recursive: true });
  const tmpFile = `${paths.configFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify(merged, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpFile, paths.configFile);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) {
        fs.unlinkSync(tmpFile);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
  ensureManagedHudData(paths);

  return merged;
}
