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

    // 1. No stale royal-blue --town-send token; Matte Graphite dark ladder + crisp hairlines.
    expect(visualTheme).not.toContain("--town-send: 221 97% 53%");
    expect(visualTheme).toContain("--town-send: var(--town-primary)");
    expect(visualTheme).toContain("--town-muted: 222 13.9% 14.12%");
    expect(visualTheme).toContain("--app-border: rgba(255, 255, 255, 0.075)");
    expect(visualTheme).toContain(
      "--app-border-strong: rgba(255, 255, 255, 0.14)",
    );

    // 2. Dark card primary CTA uses high-contrast --app-action / --app-action-foreground.
    expect(globals).not.toContain(
      "--chat-card-primary-bg: linear-gradient(180deg, #242422",
    );
    expect(globals).toContain("--chat-card-primary-bg: var(--app-action)");
    expect(globals).toContain(
      "--chat-card-primary-fg: var(--app-action-foreground)",
    );
    expect(roomChat).toContain("color: var(--chat-card-primary-fg)");
    expect(roomChat).toContain("background: var(--chat-card-primary-hover-bg)");

    // 3. Warm-stone light own bubble (#efeee8 + dark ink) and matte graphite dark own bubble (#272a32).
    expect(globals).toContain("--chat-own-bubble-bg: #efeee8");
    expect(globals).toContain("--chat-own-bubble-text: var(--app-ink)");
    expect(globals).toContain("--chat-own-bubble-bg: #272a32");

    // 4. Global positive +0.02em tracking removed; CJK reading rhythm enforced under data-han-font="sc".
    expect(globals).not.toMatch(/--text-(?:xs|sm)--letter-spacing:\s*0\.02em/u);
    expect(globals).not.toContain("--text-base--letter-spacing: 0.0175em");
    expect(globals).toContain("--app-tracking-body: -0.006em");
    expect(globals).toMatch(
      /:root\[data-han-font="sc"\][\s\S]*?--app-tracking-body:\s*0;[\s\S]*?--app-body-line-height:\s*1\.62;/u,
    );
    expect(roomChat).toMatch(
      /\.message-composer-editor\s*\{[^}]*letter-spacing:\s*0;/u,
    );
    expect(roomChat).toMatch(
      /\.app-dialog-title\s*\{[^}]*letter-spacing:\s*-0\.015em;/u,
    );
    expect(roomChat).not.toContain("letter-spacing: 0.0175em");
    expect(markdownCss).toContain("letter-spacing: var(--app-tracking-body)");

    // 5. Onboarding styles bridged strictly to --app-* / --town-* with zero Slate/Emerald hex literals.
    expect(onboardingStyles).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
    expect(onboardingStyles).not.toMatch(/rgba?\(\s*15,\s*23,\s*42/u);
    expect(onboardingStyles).not.toMatch(/rgba?\(\s*16,\s*185,\s*129/u);
    expect(onboardingStyles).toContain("--olx-accent: var(--app-action)");
    expect(onboardingStyles).toContain(
      "--olx-status-success: hsl(var(--town-success))",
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
