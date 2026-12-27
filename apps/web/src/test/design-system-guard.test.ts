import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("../", import.meta.url));
const featuresRoot = join(srcRoot, "features");

const FORBIDDEN_PLACEHOLDER_TOKEN =
  /\bplaceholder:text-(?:muted-foreground|app-muted|app-subtle)\b/u;
const BLOCKING_BROWSER_DIALOG =
  /\b(?:window|globalThis)\.(?:confirm|alert|prompt)\s*\(/u;
const ARBITRARY_HEX_CLASS = /\b(?:bg|text|border)-\[#[0-9a-fA-F]{3,8}\b/u;
const POSITION_UTILITY = /(?:^|\s)(?:[a-z0-9-]+:)*(?:absolute|fixed)(?=\s|$)/u;
const APP_COLOR_UTILITY =
  /\b(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|shadow|outline|fill|stroke|from|to|via|divide|decoration|accent|caret)-(app-[a-z0-9-]+)\b/gu;
const SEMANTIC_FOREGROUND_UTILITY =
  /\b(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|shadow|outline|fill|stroke|from|to|via|divide|decoration|accent|caret)-([a-z0-9-]+-foreground)\b/gu;
const UNGATED_INFINITE_ANIMATION =
  /(?<![:\w-])animate-(?:pulse|spin|bounce|ping)\b/u;
const REDUCED_MOTION_DISABLE = /\bmotion-reduce:animate-none\b/u;
const LOW_CONTRAST_SUCCESS_WHITE =
  /\bbg-app-success\b[^\n]*\btext-white\b|\btext-white\b[^\n]*\bbg-app-success\b/u;
const NATURE_FAMILIES = [
  "sun",
  "lichen",
  "rain",
  "butter",
  "lake",
  "bubblegum",
  "grass",
  "lavender",
  "acorn",
  "bluebell",
  "fawn",
] as const;

describe("design-system guardrails", () => {
  it("uses placeholder:text-app-placeholder instead of muted or subtle text tokens", async () => {
    const violations = await scanFiles(srcRoot, /\.tsx$/u, (file, text) =>
      matchingLines(file, text, FORBIDDEN_PLACEHOLDER_TOKEN),
    );
    expect(
      violations,
      "Use `placeholder:text-app-placeholder` instead of `placeholder:text-muted-foreground`, `placeholder:text-app-muted`, or `placeholder:text-app-subtle`.",
    ).toEqual([]);
  });

  it("never passes competing absolute or fixed positioning directly on <Button>", async () => {
    const violations = await scanFiles(srcRoot, /\.tsx$/u, (file, text) =>
      findButtonPositionViolations(text).map((line) => `${file}:${line}`),
    );
    expect(
      violations,
      "Do not pass `absolute` or `fixed` in `<Button className=...>` because Button hardcodes `relative`; place positioning on a wrapper element instead.",
    ).toEqual([]);
  });

  it("forbids blocking window.confirm, window.alert, and window.prompt calls in feature code", async () => {
    const violations = await scanFiles(
      featuresRoot,
      /\.(ts|tsx)$/u,
      (file, text) =>
        matchingLines(`features/${file}`, text, BLOCKING_BROWSER_DIALOG),
    );
    expect(
      violations,
      "Use ModalDialog instead of blocking `window.confirm`, `window.alert`, or `window.prompt` calls in feature code.",
    ).toEqual([]);
  });

  it("forbids hardcoded Tailwind arbitrary hex colors in feature TSX files", async () => {
    const violations = await scanFiles(featuresRoot, /\.tsx$/u, (file, text) =>
      matchingLines(`features/${file}`, text, ARBITRARY_HEX_CLASS),
    );
    expect(
      violations,
      "Use semantic tokens from visual-theme.css and globals.css instead of arbitrary hex utilities (`bg-[#...]`, `text-[#...]`, `border-[#...]`).",
    ).toEqual([]);
  });

  it("declares every Tailwind app-* color utility in @theme inline and defines its backing --app-* token", async () => {
    const [globals, visualTheme] = await Promise.all([
      readFile(join(srcRoot, "app/globals.css"), "utf8"),
      readFile(join(srcRoot, "app/visual-theme.css"), "utf8"),
    ]);
    const themeEntries = parseThemeInlineColorEntries(globals);
    const themeColors = new Set(themeEntries.keys());
    const declaredVars = parseDeclaredCssVariables(visualTheme);
    const missingBackingVars = [...themeEntries.entries()]
      .filter(([, cssVar]) => cssVar !== null && !declaredVars.has(cssVar))
      .map(([token, cssVar]) => `--color-${token} -> ${cssVar}`);
    expect(
      missingBackingVars,
      "Every `--color-app-*` entry in `@theme inline` that references `var(--app-*)` must exist in `src/app/visual-theme.css`.",
    ).toEqual([]);

    const violations = await scanFiles(srcRoot, /\.tsx?$/u, (file, text) =>
      findUndeclaredAppColorUtilities(text, themeColors).map(
        ({ line, utility }) => `${file}:${line} (${utility})`,
      ),
    );
    expect(
      violations,
      "Register every Tailwind `app-*` color utility in `@theme inline` in `src/app/globals.css` so Tailwind v4 emits CSS for it.",
    ).toEqual([]);

    const foregroundViolations = await scanFiles(
      srcRoot,
      /\.tsx?$/u,
      (file, text) =>
        findUndeclaredSemanticForegroundUtilities(text, themeColors).map(
          ({ line, utility }) => `${file}:${line} (${utility})`,
        ),
    );
    expect(
      foregroundViolations,
      "Register every Tailwind `*-foreground` semantic color utility (such as `destructive-foreground` or `warning-foreground`) in `@theme inline` in `src/app/globals.css` so Tailwind v4 emits CSS for it.",
    ).toEqual([]);
  });

  it("overrides unreachable-surface halo and sculptural stroke tokens in Town Dark", async () => {
    const [globals, visualTheme] = await Promise.all([
      readFile(join(srcRoot, "app/globals.css"), "utf8"),
      readFile(join(srcRoot, "app/visual-theme.css"), "utf8"),
    ]);
    const darkSplit = visualTheme.indexOf(':root[data-theme="dark"]');
    expect(darkSplit).toBeGreaterThan(0);
    const darkThemeCss = visualTheme.slice(darkSplit);
    const darkDeclaredVars = parseDeclaredCssVariables(darkThemeCss);

    for (const token of [
      "--app-sculpt-stroke-start",
      "--app-sculpt-stroke-mid",
      "--app-sculpt-stroke-end",
      "--app-sculpt-orb-stroke",
    ]) {
      expect(
        darkDeclaredVars.has(token),
        `missing Town Dark override for ${token}`,
      ).toBe(true);
    }

    const darkHaloBlock = findCssRuleBody(
      globals,
      ':root[data-theme="dark"] .unreachable-halo',
    );
    expect(darkHaloBlock).not.toBeNull();
    expect(darkHaloBlock).toMatch(/\bradial-gradient\(/u);
    expect(darkHaloBlock).not.toContain("238, 228, 210");
  });

  it("styles the login wordmark via currentColor without inverting its brand dot, and inverts monochrome img logos in Town Dark", async () => {
    const globals = await readFile(join(srcRoot, "app/globals.css"), "utf8");
    const monochromeDarkBlock = findCssRuleBody(
      globals,
      ':root[data-theme="dark"] img[data-brand-monochrome="true"]',
    );
    expect(monochromeDarkBlock).not.toBeNull();
    expect(monochromeDarkBlock).toMatch(/\bfilter:\s*invert\(1\)/u);

    const wordmarkDarkBlock = findCssRuleBody(
      globals,
      ':root[data-theme="dark"] .auth-brand-wordmark',
    );
    expect(wordmarkDarkBlock).not.toBeNull();
    expect(wordmarkDarkBlock).toMatch(/\bcolor:\s*var\(--app-ink\)/u);
    expect(wordmarkDarkBlock).not.toMatch(/\bfilter:\s*invert\(/u);

    const wordmarkDotBlock = findCssRuleBody(
      globals,
      ".auth-brand-wordmark-dot",
    );
    expect(wordmarkDotBlock).not.toBeNull();
    expect(wordmarkDotBlock).toMatch(/\bfill:\s*#38bdf8\b/iu);
  });

  it("calibrates all 11 Town nature 700 ink tokens for WCAG AA contrast in both Light and Town Dark", async () => {
    const [globals, visualTheme] = await Promise.all([
      readFile(join(srcRoot, "app/globals.css"), "utf8"),
      readFile(join(srcRoot, "app/visual-theme.css"), "utf8"),
    ]);
    const themeBlock = /@theme inline \{([\s\S]*?)\n\}/u.exec(globals)?.[1];
    expect(themeBlock).toBeTruthy();

    const darkSplit = visualTheme.indexOf(':root[data-theme="dark"]');
    expect(darkSplit).toBeGreaterThan(0);
    const lightCss = visualTheme.slice(0, darkSplit);
    const darkCss = visualTheme.slice(darkSplit);

    const lightVars = parseHexCssVariables(lightCss);
    const darkVars = parseHexCssVariables(darkCss);
    const themeHexes = parseHexCssVariables(themeBlock!);

    const lightCard = parseHexColor("#ffffff");
    const darkCard = parseHslTriplet(readCssVar(darkCss, "--town-card"));

    for (const family of NATURE_FAMILIES) {
      expect(themeBlock).toMatch(
        new RegExp(`--color-${family}-700:\\s*var\\(--town-${family}-700\\);`),
      );
      const lightHex = lightVars.get(`--town-${family}-700`);
      const darkHex = darkVars.get(`--town-${family}-700`);
      const base500Hex = themeHexes.get(`--color-${family}-500`);
      expect(lightHex, `missing light --town-${family}-700`).toBeTruthy();
      expect(darkHex, `missing dark --town-${family}-700`).toBeTruthy();
      expect(base500Hex, `missing --color-${family}-500`).toBeTruthy();

      const lightRatio = contrastRatio(parseHexColor(lightHex!), lightCard);
      const darkCardRatio = contrastRatio(parseHexColor(darkHex!), darkCard);
      const darkPillBg = blendRgb(parseHexColor(base500Hex!), darkCard, 0.15);
      const darkPillRatio = contrastRatio(parseHexColor(darkHex!), darkPillBg);

      expect(lightRatio, `${family}-700 light contrast`).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        darkCardRatio,
        `${family}-700 dark card contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        darkPillRatio,
        `${family}-700 dark pill contrast`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("calibrates success and danger status tokens for WCAG AA contrast on diff surfaces in both Light and Town Dark", async () => {
    const visualTheme = await readFile(
      join(srcRoot, "app/visual-theme.css"),
      "utf8",
    );
    const darkSplit = visualTheme.indexOf(':root[data-theme="dark"]');
    expect(darkSplit).toBeGreaterThan(0);
    const lightCss = visualTheme.slice(0, darkSplit);
    const darkCss = visualTheme.slice(darkSplit);

    const lightBg = parseHslTriplet(readCssVar(lightCss, "--town-background"));
    const lightMuted = parseHslTriplet(readCssVar(lightCss, "--town-muted"));
    const lightMutedFg = parseHslTriplet(
      readCssVar(lightCss, "--town-muted-foreground"),
    );
    const lightSidebarMuted = parseHslTriplet(
      readCssVar(lightCss, "--town-sidebar-muted"),
    );
    const lightSuccess = parseHslTriplet(
      readCssVar(lightCss, "--town-success"),
    );
    const lightWarning = parseHslTriplet(
      readCssVar(lightCss, "--town-warning"),
    );
    const lightWarningTextValue = readOptionalCssVar(
      lightCss,
      "--app-status-warning-text",
    );
    const lightWarningText =
      lightWarningTextValue && !lightWarningTextValue.includes("var(")
        ? parseHslFunction(lightWarningTextValue)
        : lightWarning;
    const lightDanger = parseHslTriplet(
      readCssVar(lightCss, "--town-destructive"),
    );
    const lightDangerFg = parseHslTriplet(
      readCssVar(lightCss, "--town-destructive-foreground"),
    );
    const lightSuccessSurface = blendRgb(lightSuccess, lightBg, 0.1);
    const lightSuccessSidebarSurface = blendRgb(
      lightSuccess,
      lightSidebarMuted,
      0.1,
    );
    const lightWarningSurface = blendRgb(lightWarning, lightBg, 0.1);
    const lightDangerSurface = blendRgb(lightDanger, lightBg, 0.08);

    expect(
      contrastRatio(lightMutedFg, lightMuted),
      "Light --town-muted-foreground on --town-muted",
    ).toBeGreaterThanOrEqual(4.7);
    expect(
      contrastRatio(lightMutedFg, lightSidebarMuted),
      "Light --town-muted-foreground on --town-sidebar-muted",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightSuccess, lightSuccessSurface),
      "Light --app-status-success-text on --app-status-success-surface",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightSuccess, lightSuccessSidebarSurface),
      "Light --app-status-success-text on green avatar badge over --town-sidebar-muted",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightDangerFg, lightDanger),
      "Light --town-destructive-foreground on --town-destructive",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightWarningText, lightWarningSurface),
      "Light --app-status-warning-text on --app-status-warning-surface",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightDanger, lightDangerSurface),
      "Light --app-status-danger-text on --app-status-danger-surface",
    ).toBeGreaterThanOrEqual(4.5);

    const darkBg = parseHslTriplet(readCssVar(darkCss, "--town-background"));
    const darkCard = parseHslTriplet(readCssVar(darkCss, "--town-card"));
    const darkSuccess = parseHslTriplet(readCssVar(darkCss, "--town-success"));
    const darkWarning = parseHslTriplet(readCssVar(darkCss, "--town-warning"));
    const darkDestructive = parseHslTriplet(
      readCssVar(darkCss, "--town-destructive"),
    );
    const darkDestructiveFg = parseHslTriplet(
      readCssVar(darkCss, "--town-destructive-foreground"),
    );
    const darkDangerTextValue = readOptionalCssVar(
      darkCss,
      "--app-status-danger-text",
    );
    const darkDangerText = darkDangerTextValue
      ? parseHslFunction(darkDangerTextValue)
      : darkDestructive;
    const darkSuccessSurface = blendRgb(darkSuccess, darkBg, 0.14);
    const darkWarningSurface = blendRgb(darkWarning, darkBg, 0.14);
    const darkWarningCardSurface = blendRgb(darkWarning, darkCard, 0.14);
    const darkDangerSurface = blendRgb(darkDestructive, darkBg, 0.14);
    const darkDangerCardSurface = blendRgb(darkDestructive, darkCard, 0.14);

    expect(
      contrastRatio(darkSuccess, darkSuccessSurface),
      "Dark --app-status-success-text on --app-status-success-surface",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(darkWarning, darkWarningSurface),
      "Dark --app-status-warning-text on --app-status-warning-surface (bg)",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(darkWarning, darkWarningCardSurface),
      "Dark --app-status-warning-text on --app-status-warning-surface (card)",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(darkDangerText, darkDangerSurface),
      "Dark --app-status-danger-text on --app-status-danger-surface (bg)",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(darkDangerText, darkDangerCardSurface),
      "Dark --app-status-danger-text on --app-status-danger-surface (card)",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(darkDestructiveFg, darkDestructive),
      "Dark --town-destructive-foreground on --town-destructive",
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("uses data-theme status tokens instead of OS-media dark: utilities across Look Around, Antigravity Accounts, Agent Package, and Live Topology", async () => {
    const guardedFiles = [
      "features/look-around/agent-look-around-section.tsx",
      "features/local-models/antigravity-accounts-card.tsx",
      "features/agents/package/agent-package-export-view.tsx",
      "features/agents/package/agent-package-export-dialog.tsx",
      "features/agents/package/agent-package-import-view.tsx",
      "features/settings/data-migration-settings-page.tsx",
      "features/rooms/collaboration/live-topology-view.tsx",
    ];
    const violations: string[] = [];
    for (const relPath of guardedFiles) {
      const content = await readFile(join(srcRoot, relPath), "utf8");
      violations.push(...matchingLines(relPath, content, /\bdark:/u));
    }
    expect(
      violations,
      "Use [data-theme] --app-status-* tokens instead of OS-media dark:* utilities.",
    ).toEqual([]);
  });

  it("gates every infinite Tailwind animation behind motion-safe or motion-reduce:animate-none", async () => {
    const violations = await scanFiles(srcRoot, /\.tsx?$/u, (file, text) =>
      findUngatedInfiniteAnimations(text).map((line) => `${file}:${line}`),
    );
    expect(
      violations,
      "Gate `animate-spin`, `animate-pulse`, `animate-bounce`, and `animate-ping` with `motion-safe:` or `motion-reduce:animate-none`.",
    ).toEqual([]);
  });

  it("never pairs bg-app-success or bg-[var(--app-danger)]/bg-destructive with hardcoded text-white", async () => {
    const violations = await scanFiles(srcRoot, /\.tsx?$/u, (file, text) => [
      ...matchingLines(file, text, LOW_CONTRAST_SUCCESS_WHITE),
      ...matchingLines(
        file,
        text,
        /(?:bg-\[var\(--app-danger\)\]|bg-destructive)[^\n"'`]*\btext-white\b|\btext-white\b[^\n"'`]*(?:bg-\[var\(--app-danger\)\]|bg-destructive)/u,
      ),
    ]);
    expect(
      violations,
      "Use semantic foreground tokens (`text-primary-foreground` / `text-destructive-foreground`) instead of hardcoded `text-white` so Town Dark and Pure Black keep WCAG AA contrast.",
    ).toEqual([]);
  });

  it("never selects translated aria-label text in globals.css", async () => {
    const globals = await readFile(join(srcRoot, "app/globals.css"), "utf8");
    expect(matchingLines("app/globals.css", globals, /\[aria-label=/u)).toEqual(
      [],
    );
    expect(globals).toContain('.agent-create-menu[role="menu"]');
  });
});

describe("design-system guardrail detectors", () => {
  it("detects undeclared Tailwind app-* color utilities including directional borders, ring offsets, and shadows", () => {
    const declared = new Set(["app-ink", "app-status-success-text"]);
    const sample = [
      'const ok = "text-app-ink border-t-app-ink text-app-status-success-text";',
      'const bad = "bg-app-status-missing focus-visible:border-app-field-unknown border-t-app-missing ring-offset-app-missing shadow-app-missing";',
    ].join("\n");
    expect(findUndeclaredAppColorUtilities(sample, declared)).toEqual([
      { line: 2, utility: "bg-app-status-missing" },
      { line: 2, utility: "border-app-field-unknown" },
      { line: 2, utility: "border-t-app-missing" },
      { line: 2, utility: "ring-offset-app-missing" },
      { line: 2, utility: "shadow-app-missing" },
    ]);
  });

  it("detects undeclared semantic *-foreground color utilities including opacity modifiers", () => {
    const declared = new Set(["primary-foreground", "destructive-foreground"]);
    const sample = [
      'const ok = "text-primary-foreground border-primary-foreground/25 text-destructive-foreground";',
      'const bad = "text-warning-foreground bg-info-foreground/80 border-t-success-foreground";',
    ].join("\n");
    expect(findUndeclaredSemanticForegroundUtilities(sample, declared)).toEqual(
      [
        { line: 2, utility: "text-warning-foreground" },
        { line: 2, utility: "bg-info-foreground" },
        { line: 2, utility: "border-t-success-foreground" },
      ],
    );
  });

  it("scopes CSS rule extraction to the target selector declaration block", () => {
    const sample = [
      ':root[data-theme="dark"] .auth-brand-wordmark { color: var(--app-ink); }',
      ':root[data-theme="dark"] img[data-brand-monochrome="true"] { filter: invert(1); }',
    ].join("\n");
    const wordmarkBlock = findCssRuleBody(
      sample,
      ':root[data-theme="dark"] .auth-brand-wordmark',
    );
    expect(wordmarkBlock).toContain("color: var(--app-ink)");
    expect(wordmarkBlock).not.toContain("invert(1)");
  });
  it("detects competing position utilities on <Button> even across multiline props", () => {
    const sample = [
      "export function Bad() {",
      "  return (",
      "    <Button",
      "      onClick={() => console.log('x > y')}",
      '      className="top-2 right-2 absolute"',
      "    >",
      "      Close",
      "    </Button>",
      "  );",
      "}",
    ].join("\n");
    expect(findButtonPositionViolations(sample)).toEqual([5]);
  });

  it("allows positioning on a wrapper around <Button> and safe Button classes", () => {
    const sample = [
      "export function Good() {",
      "  return (",
      '    <div className="absolute right-2 top-2">',
      '      <Button className="w-full" onClick={() => undefined}>',
      '        <span className="fixed inset-0" />',
      "      </Button>",
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    expect(findButtonPositionViolations(sample)).toEqual([]);
  });

  it("detects ungated infinite animations while allowing motion-safe and motion-reduce:animate-none", () => {
    const sample = [
      '<Icon className="motion-safe:animate-spin" />',
      '<Icon className="animate-spin motion-reduce:animate-none" />',
      '<Icon className="shrink-0 animate-spin" />',
      '<div className="h-full animate-pulse rounded-full" />',
      '<div className="motion-safe:animate-spin animate-pulse" />',
    ].join("\n");
    expect(findUngatedInfiniteAnimations(sample)).toEqual([3, 4, 5]);
  });

  it("forbids raw native <select> elements in production TSX in favor of Town Select", async () => {
    const violations = await scanFiles(srcRoot, /\.tsx$/u, (file, text) =>
      matchingLines(file, text, /<select(?:\s|>|$)/u),
    );
    expect(violations).toEqual([]);
  });

  it("keeps Town neutral surfaces on warm olive-gray hues rather than cool 240-deg shadcn grays", async () => {
    const visualTheme = await readFile(
      join(srcRoot, "app/visual-theme.css"),
      "utf8",
    );
    const coolGrayViolations = matchingLines(
      "app/visual-theme.css",
      visualTheme,
      /--town-(?:secondary|accent|sidebar-border)\s*:\s*240\b/u,
    );
    expect(coolGrayViolations).toEqual([]);
  });

  it("forbids muted and subtle placeholder tokens while allowing placeholder:text-app-placeholder", () => {
    const sample = [
      '<input className="placeholder:text-app-placeholder" />',
      '<input className="placeholder:text-muted-foreground" />',
      '<textarea className="placeholder:text-app-muted" />',
      '<textarea className="placeholder:text-app-subtle" />',
    ].join("\n");
    expect(
      matchingLines("sample.tsx", sample, FORBIDDEN_PLACEHOLDER_TOKEN),
    ).toEqual(["sample.tsx:2", "sample.tsx:3", "sample.tsx:4"]);
  });
});

const cachedFilesByRoot = new Map<
  string,
  Promise<readonly (readonly [string, string])[]>
>();

function readProductionFiles(
  root: string,
): Promise<readonly (readonly [string, string])[]> {
  if (root === featuresRoot) {
    let cached = cachedFilesByRoot.get(root);
    if (!cached) {
      cached = readProductionFiles(srcRoot).then((entries) =>
        entries
          .filter(([file]) => file.startsWith("features/"))
          .map(
            ([file, text]) => [file.slice("features/".length), text] as const,
          ),
      );
      cachedFilesByRoot.set(root, cached);
    }
    return cached;
  }
  let cached = cachedFilesByRoot.get(root);
  if (!cached) {
    cached = productionSourceFiles(root, /\.(?:ts|tsx)$/u).then((files) =>
      Promise.all(
        files.map(
          async (file) =>
            [file, await readFile(join(root, file), "utf8")] as const,
        ),
      ),
    );
    cachedFilesByRoot.set(root, cached);
  }
  return cached;
}

async function scanFiles(
  root: string,
  extensionPattern: RegExp,
  check: (relativePath: string, text: string) => string[],
): Promise<string[]> {
  const entries = await readProductionFiles(root);
  const results: string[] = [];
  for (const [file, text] of entries) {
    if (!extensionPattern.test(file)) continue;
    results.push(...check(file, text));
  }
  return results.sort();
}

async function productionSourceFiles(
  dir: string,
  extensionPattern: RegExp,
  prefix = "",
): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (path === "test") continue;
      files.push(
        ...(await productionSourceFiles(
          join(dir, entry.name),
          extensionPattern,
          path,
        )),
      );
      continue;
    }
    if (!extensionPattern.test(entry.name) || /\.test\./u.test(entry.name)) {
      continue;
    }
    files.push(path);
  }
  return files;
}

function matchingLines(file: string, text: string, pattern: RegExp): string[] {
  if (!pattern.test(text)) return [];
  const matches: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index]!)) {
      matches.push(`${file}:${index + 1}`);
    }
  }
  return matches;
}

/**
 * Returns 1-based line numbers where a `<Button ...>` opening tag passes a
 * static `absolute` or `fixed` class in its own `className` prop.
 */
function findButtonPositionViolations(source: string): number[] {
  const violations: number[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const start = source.indexOf("<Button", cursor);
    if (start === -1) break;
    const afterName = source[start + "<Button".length];
    if (!afterName || !/[\s/>]/u.test(afterName)) {
      cursor = start + "<Button".length;
      continue;
    }
    const parsed = inspectButtonOpeningTag(source, start + "<Button".length);
    if (parsed.violationOffset !== null) {
      violations.push(lineNumberAt(source, parsed.violationOffset));
    }
    cursor = parsed.nextIndex;
  }
  return violations;
}

function inspectButtonOpeningTag(
  source: string,
  start: number,
): { nextIndex: number; violationOffset: number | null } {
  let index = start;
  let braceDepth = 0;
  let violationOffset: number | null = null;

  while (index < source.length) {
    const char = source[index]!;

    if (braceDepth === 0 && source.startsWith("className", index)) {
      const before = source[index - 1] ?? " ";
      const attrStart = index;
      const afterName = index + "className".length;
      if (/[\s]/u.test(before)) {
        const value = readStaticClassName(source, afterName);
        if (value !== null) {
          if (POSITION_UTILITY.test(value.text)) {
            violationOffset = attrStart;
          }
          index = value.nextIndex;
          continue;
        }
      }
    }

    if (char === '"' || char === "'" || char === "`") {
      index = skipStringLiteral(source, index, char);
      continue;
    }
    if (char === "{") {
      braceDepth += 1;
    } else if (char === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (char === ">" && braceDepth === 0) {
      return { nextIndex: index + 1, violationOffset };
    }
    index += 1;
  }

  return { nextIndex: source.length, violationOffset };
}

function readStaticClassName(
  source: string,
  start: number,
): { nextIndex: number; text: string } | null {
  let index = skipWhitespace(source, start);
  if (source[index] !== "=") return null;
  index = skipWhitespace(source, index + 1);

  const quote = source[index];
  if (quote === '"' || quote === "'") {
    const end = skipStringLiteral(source, index, quote);
    return { nextIndex: end, text: source.slice(index + 1, end - 1) };
  }

  if (quote === "{") {
    const innerStart = skipWhitespace(source, index + 1);
    const innerQuote = source[innerStart];
    if (innerQuote === '"' || innerQuote === "'" || innerQuote === "`") {
      const stringEnd = skipStringLiteral(source, innerStart, innerQuote);
      const afterString = skipWhitespace(source, stringEnd);
      if (source[afterString] === "}") {
        return {
          nextIndex: afterString + 1,
          text: source.slice(innerStart + 1, stringEnd - 1),
        };
      }
    }
  }

  return null;
}

function skipWhitespace(source: string, start: number): number {
  let index = start;
  while (index < source.length && /\s/u.test(source[index]!)) {
    index += 1;
  }
  return index;
}

function skipStringLiteral(
  source: string,
  start: number,
  quote: string,
): number {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === quote) return index + 1;
    index += 1;
  }
  return source.length;
}

function lineNumberAt(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source[index] === "\n") line += 1;
  }
  return line;
}

function parseThemeInlineColorEntries(
  globalsCss: string,
): Map<string, string | null> {
  const match = /@theme inline \{([\s\S]*?)\n\}/u.exec(globalsCss);
  const colors = new Map<string, string | null>();
  if (!match) return colors;
  for (const entry of match[1]!.matchAll(
    /--color-([a-z0-9-]+):\s*([^;]+);/gu,
  )) {
    const varMatch = /var\((--(?:app|town)-[a-z0-9-]+)\)/u.exec(entry[2]!);
    colors.set(entry[1]!, varMatch ? varMatch[1]! : null);
  }
  return colors;
}

function parseDeclaredCssVariables(css: string): Set<string> {
  const vars = new Set<string>();
  for (const match of css.matchAll(/(--[a-z0-9-]+)\s*:/gu)) {
    vars.add(match[1]!);
  }
  return vars;
}

function findCssRuleBody(css: string, selector: string): string | null {
  const escaped = selector
    .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
    .replace(/\s+/gu, "\\s+");
  const pattern = new RegExp(
    `(?:^|[\\n},])\\s*${escaped}(?:\\s*,[^{]*)?\\s*\\{([^}]*)\\}`,
    "u",
  );
  const match = pattern.exec(css);
  return match ? match[1]! : null;
}

function findUndeclaredAppColorUtilities(
  source: string,
  declared: ReadonlySet<string>,
): { line: number; utility: string }[] {
  if (!source.includes("app-")) return [];
  const violations: { line: number; utility: string }[] = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.includes("app-")) continue;
    for (const match of line.matchAll(APP_COLOR_UTILITY)) {
      const token = match[1]!;
      if (!declared.has(token)) {
        violations.push({ line: index + 1, utility: match[0] });
      }
    }
  }
  return violations;
}

function findUndeclaredSemanticForegroundUtilities(
  source: string,
  declared: ReadonlySet<string>,
): { line: number; utility: string }[] {
  if (!source.includes("-foreground")) return [];
  const violations: { line: number; utility: string }[] = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.includes("-foreground")) continue;
    for (const match of line.matchAll(SEMANTIC_FOREGROUND_UTILITY)) {
      const token = match[1]!;
      if (!declared.has(token)) {
        violations.push({ line: index + 1, utility: match[0] });
      }
    }
  }
  return violations;
}

function findUngatedInfiniteAnimations(source: string): number[] {
  if (!source.includes("animate-")) return [];
  const violations: number[] = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!UNGATED_INFINITE_ANIMATION.test(line)) continue;
    if (!REDUCED_MOTION_DISABLE.test(line)) {
      violations.push(index + 1);
    }
  }
  return violations;
}

function parseHexCssVariables(css: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const match of css.matchAll(
    /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\b/gu,
  )) {
    vars.set(match[1]!, match[2]!);
  }
  return vars;
}

function parseHexColor(hex: string): readonly [number, number, number] {
  const clean = hex.slice(1);
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function blendRgb(
  fg: readonly [number, number, number],
  bg: readonly [number, number, number],
  alpha: number,
): readonly [number, number, number] {
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function relativeLuminance([r, g, b]: readonly [
  number,
  number,
  number,
]): number {
  const linear = (channel: number) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastRatio(
  first: readonly [number, number, number],
  second: readonly [number, number, number],
): number {
  const l1 = relativeLuminance(first);
  const l2 = relativeLuminance(second);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function readOptionalCssVar(css: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`${escaped}\\s*:\\s*([^;]+);`, "u").exec(css);
  return match ? match[1]!.trim() : null;
}

function readCssVar(css: string, name: string): string {
  const value = readOptionalCssVar(css, name);
  if (!value) throw new Error(`Missing CSS variable ${name}`);
  return value;
}

function parseHslFunction(expr: string): readonly [number, number, number] {
  const match = /^hsl\(\s*([^)]+)\s*\)$/u.exec(expr.trim());
  if (!match) throw new Error(`Expected hsl(...) expression, got ${expr}`);
  return parseHslTriplet(match[1]!);
}

function parseHslTriplet(triplet: string): readonly [number, number, number] {
  const match = /^([0-9.]+)\s+([0-9.]+)%\s+([0-9.]+)%$/u.exec(triplet.trim());
  if (!match) throw new Error(`Invalid HSL triplet: ${triplet}`);
  const h = Number(match[1]);
  const s = Number(match[2]) / 100;
  const l = Number(match[3]) / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number) =>
    Math.round(
      255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))),
    );
  return [channel(0), channel(8), channel(4)];
}
