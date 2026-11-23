export type Language = 'auto' | 'en' | 'zh' | 'zh-Hans' | 'zh-Hant' | 'zh-TW';

export type PresetName = 'minimal' | 'essential' | 'full' | 'custom';

export type LineLayoutType = 'compact' | 'expanded';

export type PlacementMode = 'auto' | 'footer' | 'widget';

export type QuotaStyleMode = 'active' | 'table' | 'compact' | 'minimal';

export type HudElement =
  | 'project'
  | 'context'
  | 'usage'
  | 'promptCache'
  | 'cacheHitRate'
  | 'memory'
  | 'environment'
  | 'tools'
  | 'skills'
  | 'mcp'
  | 'agents'
  | 'todos'
  | 'sessionTokens'
  | 'cost'
  | 'extensionStatuses';

export type HudColorName =
  | 'dim'
  | 'gray'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'brightBlue'
  | 'brightMagenta';

export type HudColorValue = HudColorName | number | string;

export type HudColorOverrides = {
  context: HudColorValue;
  usage: HudColorValue;
  warning: HudColorValue;
  usageWarning: HudColorValue;
  critical: HudColorValue;
  model: HudColorValue;
  project: HudColorValue;
  git: HudColorValue;
  gitBranch: HudColorValue;
  label: HudColorValue;
  custom: HudColorValue;
  /** 进度条正常态填充色；空串表示使用语义默认色（context 条按 context 阈值色，配额条按配额阈值色）。 */
  barFilled: HudColorValue;
  barEmpty: HudColorValue;
};

export type GitStatusConfig = {
  enabled: boolean;
  showDirty: boolean;
  showAheadBehind: boolean;
  showFileStats: boolean;
  pushWarningThreshold: number;
  pushCriticalThreshold: number;
};

export type JjStatusConfig = {
  enabled: boolean;
  showChangeId: boolean;
  showBookmarks: boolean;
  showEmpty: boolean;
  showConflict: boolean;
};

export type ModelFormatMode = 'full' | 'compact' | 'short';
export type EffortFormatMode = 'symbol' | 'text' | 'both';
export type ContextValueMode = 'percent' | 'tokens' | 'remaining' | 'both';
export type UsageValueMode = 'remaining' | 'used';
export type TimeFormatMode = 'relative' | 'absolute' | 'both';
export type HourCycleMode = 'auto' | 'h12' | 'h24';
export type UnicodeMode = 'auto' | boolean;
export type CustomLinePosition = 'first' | 'last';

export type HudDisplayConfig = {
  showModel: boolean;
  showProvider: boolean;
  providerName: string;
  modelFormat: ModelFormatMode;
  modelOverride: string;
  showEffortLevel: boolean;
  effortFormat: EffortFormatMode;
  showProject: boolean;
  showContextBar: boolean;
  contextValue: ContextValueMode;
  showTokenBreakdown: boolean;
  showCost: boolean;
  showDailyCost: boolean;
  showDuration: boolean;
  showSpeed: boolean;
  showUsage: boolean;
  usageValue: UsageValueMode;
  usageBarEnabled: boolean;
  usageDecimals: boolean;
  usageCompact: boolean;
  quotaStyle: QuotaStyleMode;
  columnWidth: number;
  timeFormat: TimeFormatMode;
  hourCycle: HourCycleMode;
  showResetLabel: boolean;
  showPromptCache: boolean;
  showCacheHitRate: boolean;
  cacheHitExcellentThreshold: number;
  cacheHitPartialThreshold: number;
  showMemoryUsage: boolean;
  showConfigCounts: boolean;
  showTools: boolean;
  showSkills: boolean;
  showMcp: boolean;
  showAgents: boolean;
  showTodos: boolean;
  showSessionTokens: boolean;
  showSessionName: boolean;
  showCompactions: boolean;
  showExtensionStatuses: boolean;
  showRuntimeVersion: boolean;
  toolNameMaxLength: number;
  toolsMaxVisible: number;
  skillsMaxVisible: number;
  useNerdFonts: boolean;
  unicode: UnicodeMode;
  contextWarningThreshold: number;
  contextCriticalThreshold: number;
  customLine: string;
  customLinePosition: CustomLinePosition;
};

export type PathLevelsMode = 1 | 2 | 3 | 'full';

export type HudConfig = {
  language: Language;
  preset: PresetName;
  lineLayout: LineLayoutType;
  placement: PlacementMode;
  showSeparators: boolean;
  pathLevels: PathLevelsMode;
  maxWidth: number;
  forceMaxWidth: boolean;
  elementOrder: HudElement[];
  gitStatus: GitStatusConfig;
  jjStatus: JjStatusConfig;
  quotaProviderOverrides: Record<string, string>;
  disabledQuotaProviders: string[];
  quotaRefreshIntervalMs: number;
  display: HudDisplayConfig;
  colors: Partial<HudColorOverrides>;
};

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U>
    ? Array<U>
    : T[K] extends Record<string, unknown>
      ? DeepPartial<T[K]>
      : T[K];
};
