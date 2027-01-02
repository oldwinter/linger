import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("../", import.meta.url));
const featuresRoot = join(srcRoot, "features");

const I18N_HOOK_PATTERN = /\b(?:useT|useTranslation)\s*\(/u;
const INLINE_HEX_STYLE_PATTERN =
  /style\s*=\s*\{\{[^}]*?\b(?:color|background|backgroundColor|border|borderColor|fill|stroke)\s*:\s*["']#[0-9a-fA-F]{3,8}["']/u;

describe("UI polish regression guardrails", () => {
  it("keeps every feature *-page.tsx wired to i18n", async () => {
    const pageFiles = await collectPageFiles(featuresRoot);
    const missing: string[] = [];
    for (const page of pageFiles) {
      const source = await readFile(join(featuresRoot, page), "utf8");
      if (!hasI18nHook(source)) {
        missing.push(`features/${page}`);
      }
    }
    expect(
      missing,
      "Every feature *-page.tsx must stay wired to `useT()` or `useTranslation()` instead of reverting to hardcoded prose.",
    ).toEqual([]);
  });

  it("forbids raw inline style hex color literals in feature *-page.tsx files", async () => {
    const pageFiles = await collectPageFiles(featuresRoot);
    const violations = (
      await Promise.all(
        pageFiles.map(async (page) => {
          const source = await readFile(join(featuresRoot, page), "utf8");
          return findInlineHexStyleViolations(source).map(
            (line) => `features/${page}:${line}`,
          );
        }),
      )
    )
      .flat()
      .sort();

    expect(
      violations,
      "Use semantic design tokens and Tailwind classes instead of inline `style={{ color: '#...' }}` hex literals in `*-page.tsx` files.",
    ).toEqual([]);
  });

  it("keeps Town surface tokens, dark card CTA contrast, warm-stone own bubbles, typography tracking, and onboarding styles unified", async () => {
    const [visualTheme, globals, roomChat, markdownCss, onboardingStyles] =
      await Promise.all([
        readFile(join(srcRoot, "app/visual-theme.css"), "utf8"),
        readFile(join(srcRoot, "app/globals.css"), "utf8"),
        readFile(join(srcRoot, "app/room-chat-surface.css"), "utf8"),
        readFile(
          join(srcRoot, "features/rooms/chat/message-markdown.css"),
          "utf8",
        ),
        readFile(
          join(srcRoot, "features/onboarding-lx/onboarding-lx-styles.ts"),
          "utf8",
        ),
      ]);

    // 1. No stale royal-blue --town-send token; Matte Graphite dark ladder + crisp hairlines;
    //    OLED Black explicitly overrides --app-border / --app-border-strong after Town Dark.
    expect(visualTheme).not.toContain("--town-send: 221 97% 53%");
    expect(visualTheme).toContain("--town-send: var(--town-primary)");
    const darkThemeBlock = getLastRuleBlock(
      visualTheme,
      ':root[data-theme="dark"]',
    );
    expect(darkThemeBlock).toContain("--town-muted: 222 13.9% 14.12%");
    expect(darkThemeBlock).toContain(
      "--app-border: rgba(255, 255, 255, 0.075)",
    );
    expect(darkThemeBlock).toContain(
      "--app-border-strong: rgba(255, 255, 255, 0.14)",
    );
    const oledBlock = getLastRuleBlock(
      visualTheme,
      ':root[data-theme="dark"][data-theme-variant="black"]',
    );
    expect(oledBlock).toContain("--app-border: hsl(var(--town-border))");
    expect(oledBlock).toContain(
      "--app-border-strong: hsl(var(--town-border-hover))",
    );
    expect(
      visualTheme.lastIndexOf(
        ':root[data-theme="dark"][data-theme-variant="black"] {',
      ),
    ).toBeGreaterThan(visualTheme.lastIndexOf(':root[data-theme="dark"] {'));

    // 2. Single dark block in globals.css (no shadowing) with high-contrast card primary CTA & own bubble.
    const globalsDarkBlocks = getAllRuleBlocks(
      globals,
      ':root[data-theme="dark"]',
    );
    expect(globalsDarkBlocks).toHaveLength(1);
    const globalsDarkBlock = globalsDarkBlocks[0]!;
    expect(globals).not.toContain(
      "--chat-card-primary-bg: linear-gradient(180deg, #242422",
    );
    expect(globalsDarkBlock).toContain(
      "--chat-card-primary-bg: var(--app-action)",
    );
    expect(globalsDarkBlock).toContain("rgba(255, 255, 255, 0.08)");
    expect(globalsDarkBlock).toContain("--chat-own-bubble-bg: #272a32");
    expect(roomChat).toContain("color: var(--app-action-foreground)");
    expect(roomChat).toContain("background: var(--app-action-hover)");
    expect(roomChat).toContain("background: var(--app-action-active)");

    // 3. Warm-stone light own bubble (#efeee8 + dark ink) and matte graphite dark own bubble (#272a32).
    expect(globals).toContain("--chat-own-bubble-bg: #efeee8");
    expect(globals).toContain("--chat-own-bubble-text: var(--app-ink)");

    // 4. Effective body tracking/line-height rules + CJK reading rhythm under data-han-font="sc".
    expect(globals).not.toMatch(/--text-(?:xs|sm)--letter-spacing:\s*0\.02em/u);
    expect(globals).not.toContain("--text-base--letter-spacing: 0.0175em");
    expect(globals).toContain("--app-tracking-body: -0.006em");
    const bodyBlock = getLastRuleBlock(globals, "body");
    expect(bodyBlock).toContain("letter-spacing: var(--app-tracking-body)");
    expect(bodyBlock).toContain("line-height: var(--app-body-line-height)");
    const hanBlock = getLastRuleBlock(globals, ':root[data-han-font="sc"]');
    expect(hanBlock).toContain("--app-tracking-body: 0");
    expect(hanBlock).toContain("--app-body-line-height: 1.62");
    expect(globals.lastIndexOf(':root[data-han-font="sc"] {')).toBeGreaterThan(
      globals.indexOf("--app-tracking-body: -0.006em"),
    );
    expect(roomChat).toMatch(
      /\.message-composer-editor\s*\{[^}]*letter-spacing:\s*0;/u,
    );
    expect(roomChat).toMatch(
      /\.app-dialog-title\s*\{[^}]*letter-spacing:\s*-0\.015em;/u,
    );
    expect(roomChat).not.toContain("letter-spacing: 0.0175em");
    expect(markdownCss).toContain("letter-spacing: var(--app-tracking-body)");
    expect(getLastRuleBlock(markdownCss, ".message-markdown p")).toContain(
      "line-height: 1.5",
    );
    expect(markdownCss).toMatch(
      /:root\[data-han-font="sc"\]\s+\.message-markdown:not\(\[data-variant\]\)[\s\S]*?line-height:\s*1\.62;/u,
    );
    expect(markdownCss).not.toMatch(
      /\.room-message-bubble\s+\.message-code-action-btn\b/u,
    );

    // 5. Onboarding styles bridged strictly to --app-* / --town-* with distinct dark mini-panel & card depth.
    expect(onboardingStyles).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
    expect(onboardingStyles).not.toMatch(/rgba?\(\s*15,\s*23,\s*42/u);
    expect(onboardingStyles).not.toMatch(/rgba?\(\s*16,\s*185,\s*129/u);
    expect(onboardingStyles).toContain("--olx-accent: var(--app-action)");
    expect(onboardingStyles).toContain(
      "--olx-status-success: hsl(var(--town-success))",
    );
    const onboardingDarkBlock = getLastRuleBlock(
      onboardingStyles,
      ':root[data-theme="dark"] .olx-modal,\n:root[data-theme="dark"] .olx-drawer-root,\n:root[data-theme="dark"] .olx-starters-scope',
    );
    expect(onboardingDarkBlock).not.toContain(
      "--olx-mini-bg: var(--app-selected)",
    );
    expect(onboardingDarkBlock).toContain(
      "--olx-mini-bg: hsl(var(--town-card))",
    );
    expect(onboardingDarkBlock).toContain("--olx-card-bg: var(--app-surface)");
    expect(onboardingDarkBlock).toContain(
      "--olx-surface-soft: hsl(var(--town-popover))",
    );
  });
});

describe("UI polish guardrail detectors", () => {
  it("detects inline hex color styles and allows token-based or runtime-computed styles", () => {
    const bad = [
      "export function BadPage() {",
      '  return <p style={{ color: "#ff0000" }}>Error</p>;',
      "}",
    ].join("\n");
    expect(findInlineHexStyleViolations(bad)).toEqual([2]);

    const good = [
      "export function GoodPage({ width }: { width: string }) {",
      '  return <div style={{ width }} className="text-app-danger" />;',
      "}",
    ].join("\n");
    expect(findInlineHexStyleViolations(good)).toEqual([]);
  });

  it("checks whether a page component uses useT or useTranslation", () => {
    expect(hasI18nHook("const t = useT();")).toBe(true);
    expect(hasI18nHook("const { t } = useTranslation();")).toBe(true);
    expect(hasI18nHook("export function Page() { return <p>Hi</p>; }")).toBe(
      false,
    );
  });
});

function getAllRuleBlocks(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "gmu");
  return Array.from(css.matchAll(pattern), (match) => match[1] ?? "");
}

function getLastRuleBlock(css: string, selector: string): string {
  const blocks = getAllRuleBlocks(css, selector);
  expect(
    blocks.length,
    `Expected CSS block for selector: ${selector}`,
  ).toBeGreaterThan(0);
  return blocks[blocks.length - 1]!;
}

function hasI18nHook(source: string): boolean {
  return I18N_HOOK_PATTERN.test(source);
}

function findInlineHexStyleViolations(source: string): number[] {
  const lines = source.split("\n");
  const violations: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (INLINE_HEX_STYLE_PATTERN.test(lines[index]!)) {
      violations.push(index + 1);
    }
  }
  return violations;
}

async function collectPageFiles(dir: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await collectPageFiles(join(dir, entry.name), path)));
      continue;
    }
    if (entry.name.endsWith("-page.tsx")) {
      files.push(path);
    }
  }
  return files.sort();
}
