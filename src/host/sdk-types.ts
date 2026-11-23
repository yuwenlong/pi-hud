export type HostKind = 'pi' | 'omp' | 'unknown';

export type HostCapabilities = {
  hostKind: HostKind;
  hasUI: boolean;
  isSubagent: boolean;
  supportsSetFooter: boolean;
  supportsSetHeader: boolean;
  widgetArrayMaxLines: number;
  hasModelSelectEvent: boolean;
  hasThinkingLevelSelectEvent: boolean;
  hasNativeUsageReports: boolean;
};

export type HudComponent = {
  render(width: number): string[];
  invalidate(): void;
  dispose?(): void;
};

export type HudTheme = {
  fg?(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold?(text: string): string;
  italic?(text: string): string;
};

export type HudFooterDataProvider = {
  getGitBranch?(): string | null;
  getExtensionStatuses?(): ReadonlyMap<string, string>;
  getAvailableProviderCount?(): number;
  onBranchChange?(cb: () => void): () => void;
};

export type HudTUI = {
  requestRender?(): void;
  terminal?: {
    columns?: number;
    rows?: number;
    setTitle?(title: string): void;
  };
};

export type HudUIContext = {
  setFooter?(
    factory: ((tui: HudTUI, theme: HudTheme, footerData: HudFooterDataProvider) => HudComponent) | undefined
  ): void;
  setHeader?(factory: ((tui: HudTUI, theme: HudTheme) => HudComponent) | undefined): void;
  setWidget?(
    key: string,
    content: string[] | ((tui: HudTUI, theme: HudTheme) => HudComponent) | undefined,
    options?: { placement?: 'aboveEditor' | 'belowEditor' }
  ): void;
  setStatus?(key: string, text: string | undefined): void;
  notify?(message: string, type?: 'info' | 'warning' | 'error'): void;
  theme?: HudTheme;
  requestRender?(): void;
};

export type HudModelInfo = {
  id: string;
  name?: string;
  provider?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
};

export type HudContextUsage = {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
};

export type HudSessionEntry = Record<string, unknown> | unknown;

export type HudSessionManager = {
  getCwd?(): string;
  getSessionDir?(): string;
  getSessionId?(): string;
  getSessionFile?(): string | undefined;
  getSessionName?(): string | undefined;
  getBranch?(): readonly HudSessionEntry[];
  getEntries?(): unknown[];
};

export type HudModelRegistry = {
  getAll?(): HudModelInfo[];
  getAvailable?(kind?: string): HudModelInfo[];
  find?(provider: string, modelId: string): HudModelInfo | undefined;
  hasConfiguredAuth?(model: HudModelInfo): boolean;
  getApiKeyAndHeaders?(model: HudModelInfo): Promise<{
    ok: boolean;
    apiKey?: string;
    headers?: Record<string, string>;
    baseUrl?: string;
    error?: string;
  }>;
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
  getProviderAuth?(provider: string): Promise<unknown>;
  isUsingOAuth?(model: HudModelInfo): boolean;
  authStorage?: {
    usage?: {
      reports?(options?: { provider?: string; signal?: AbortSignal }): Promise<unknown[] | null>;
    };
  };
};

export type HudAgentMeta = {
  kind?: 'main' | 'sub';
  id?: string;
  name?: string;
  depth?: number;
  parentId?: string;
};

export type HudExtensionContext = {
  ui?: HudUIContext;
  hasUI?: boolean;
  cwd?: string;
  model?: HudModelInfo;
  sessionManager?: HudSessionManager;
  modelRegistry?: HudModelRegistry;
  agent?: HudAgentMeta;
  getContextUsage?(): HudContextUsage | undefined;
  getThinkingLevel?(): string | undefined;
  isIdle?(): boolean;
};

export type HudCommandContext = HudExtensionContext & {
  args?: string;
  command?: string;
};

export type HudCommandDefinition = {
  description: string;
  handler: (args: string, ctx: HudCommandContext) => Promise<void> | void;
  getArgumentCompletions?: (
    prefix: string
  ) => Array<{ value: string; label?: string; description?: string }> | null;
};

export type HudExtensionAPI = {
  on(event: string, handler: (event: any, ctx: HudExtensionContext) => any): (() => void) | void;
  registerCommand?(name: string, def: HudCommandDefinition): void;
  exec?(
    cmd: string,
    args: string[],
    options?: { timeout?: number; signal?: AbortSignal; cwd?: string }
  ): Promise<{ code: number; stdout: string; stderr: string; killed?: boolean }>;
};
