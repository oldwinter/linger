import type { OfflineResourceConfig } from "./infographic-icon-registry";

export interface AntvInfographicFont {
  readonly baseUrl: string;
  readonly fontFamily: string;
  readonly fontWeight: Readonly<Record<string, string | undefined>>;
  readonly name: string;
}

export interface AntvInfographicThemeConfig {
  readonly base?: {
    readonly text?: Readonly<Record<string, string | number | undefined>>;
  };
  readonly colorBg?: string;
}

export interface AntvInfographicParseResult {
  readonly errors: ReadonlyArray<{ readonly message?: string }>;
  readonly options: {
    readonly data?: unknown;
    readonly design?: unknown;
    readonly template?: unknown;
  };
}

export interface AntvInfographicInstance {
  destroy(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  render(options?: string | Record<string, unknown>): void;
}

export interface AntvInfographicModule {
  readonly Infographic: new (
    options: Record<string, unknown>,
  ) => AntvInfographicInstance;
  getFonts(): readonly AntvInfographicFont[];
  loadSVGResource(data: string): SVGElement | null;
  parseSyntax(input: string): AntvInfographicParseResult;
  registerFont(font: AntvInfographicFont): AntvInfographicFont;
  registerResourceLoader(
    loader: (config: OfflineResourceConfig) => Promise<SVGElement | null>,
  ): void;
  registerTheme(name: string, config: AntvInfographicThemeConfig): void;
  setDefaultFont(font: string): void;
  setFontExtendFactor?(factor: number): void;
}

export function loadAntvInfographic(): Promise<AntvInfographicModule>;
