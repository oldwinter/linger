import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { describe, expect, it } from "vitest";

const webSrcRoot = path.resolve(import.meta.dirname, "..");

// Frozen allowlist of CSS files under apps/web/src. New UI should use Tailwind
// utilities rather than adding new feature stylesheets or CSS Modules.
const ALLOWED_CSS_FILES = [
  "app/auth-page.css",
  "app/globals.css",
  "app/library-surface.css",
  "app/live-studio.css",
  "app/network-activity.css",
  "app/room-chat-surface.css",
  "app/visual-theme.css",
  "app/world-radio.css",
  "app/wrapped-lingerx.css",
  "components/knowledge-document.css",
  "components/read-only-blocknote-document.css",
  // Upstream lazy-loaded Desktop updater sheet (only imported inside Desktop builds).
  "features/desktop-update/desktop-update.css",
  "features/memory/meeting-page.css",
  "features/memory/wiki-knowledge-graph.css",
  "features/rooms/agent-creation-progress.module.css",
  "features/rooms/chat/direct-agent-model-switch.css",
  "features/rooms/chat/message-markdown.css",
  "features/rooms/chat/reading-flow-lingerx/reading-flow-lingerx.css",
  "features/rooms/chat/voice-mode/voice-mode.module.css",
  "features/rooms/documents/room-document-blocknote.css",
  "features/rooms/documents/room-document-mermaid-code-block.css",
  "features/rooms/mermaid-svg-preview.css",
  "features/rooms/voice-control/voice-focus.module.css",
  "features/wiki/wiki-home-page.css",
  "features/wiki/wiki-profile-page.css",
  "features/wiki/wiki-working-card.css",
].sort();

// Legacy files with pre-existing [aria-label=...] selectors; zero growth allowed.
const LEGACY_ARIA_LABEL_SELECTOR_FILES = new Set([
  "app/globals.css",
  "features/rooms/chat/voice-mode/voice-ui-bridge.ts",
]);

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else {
      out.push(path.relative(webSrcRoot, full).split(path.sep).join("/"));
    }
  }
  return out;
}

function findTailwindFootguns(relPath: string, content: string): string[] {
  const issues: string[] = [];
  if (/font-\[var\(--/.test(content)) {
    issues.push(
      `${relPath}: font-[var(--...)] is parsed as font-size in Tailwind v4; use font-sans/font-mono or [font-family:var(--...)]`,
    );
  }
  if (relPath.endsWith(".ts") || relPath.endsWith(".tsx")) {
    if (
      /["'`][^"'`]*\bblock\b[^"'`]*\bline-clamp-\d+|\bline-clamp-\d+\b[^"'`]*\bblock\b/.test(
        content,
      )
    ) {
      issues.push(
        `${relPath}: do not combine block with line-clamp-* (block overrides display: -webkit-box)`,
      );
    }
  }
  return issues;
}

function findAriaLabelSelectors(relPath: string, content: string): string[] {
  if (LEGACY_ARIA_LABEL_SELECTOR_FILES.has(relPath)) return [];
  const issues: string[] = [];
  if (relPath.endsWith(".css") && /\[aria-label\b/.test(content)) {
    issues.push(
      `${relPath}: CSS selector matches translated [aria-label=...]; use a class or data-* attribute`,
    );
  }
  if (
    (relPath.endsWith(".ts") || relPath.endsWith(".tsx")) &&
    /(?:querySelector|querySelectorAll|closest|matches)\([^)]*\[aria-label\b/.test(
      content,
    )
  ) {
    issues.push(
      `${relPath}: DOM selector matches translated [aria-label=...]; use a class or data-* attribute`,
    );
  }
  return issues;
}

function findOpeningTagEnd(source: string, start: number): number {
  let depth = 0;
  let quote: '"' | "'" | "`" | null = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
    } else if (ch === ">" && depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Standard `<ModalDialog title={...}>` renders `.app-dialog-body` flush so
 * callers control their own scroll regions, which means an intrinsic root
 * wrapper (`div`, `form`, `p`, `section`, `ul`) without horizontal padding
 * renders flush against the dialog border.
 */
function findUnpaddedTitledModalDialogs(
  relPath: string,
  content: string,
): string[] {
  const issues: string[] = [];
  const pattern = /<ModalDialog\b/gu;
  for (const match of content.matchAll(pattern)) {
    const start = match.index;
    if (start === undefined) continue;
    const end = findOpeningTagEnd(content, start + match[0].length);
    if (end === -1) continue;
    const props = content.slice(start + match[0].length, end);
    if (!/\btitle\s*=/u.test(props)) continue;
    const closeIdx = content.indexOf("</ModalDialog>", end);
    const body = (
      closeIdx !== -1
        ? content.slice(end + 1, closeIdx)
        : content.slice(end + 1, end + 400)
    ).trim();
    if (!body || body === "{null}") continue;
    const rootTag = /^<([a-z][a-z0-9-]*)\b/u.exec(body);
    if (!rootTag) continue;
    const rootEnd = findOpeningTagEnd(body, rootTag[0].length);
    const rootOpen = rootEnd !== -1 ? body.slice(0, rootEnd + 1) : body;
    if (!/\b(?:px-[1-9]|p-[1-9]|px-\[|p-\[)/u.test(rootOpen)) {
      const line = content.slice(0, start).split("\n").length;
      issues.push(
        `${relPath}:${line}: titled <ModalDialog> root <${rootTag[1]}> lacks horizontal padding (expected px-5 or equivalent)`,
      );
    }
  }
  return issues;
}

describe("web style and bundle invariants", () => {
  it("keeps the metrics popover, palette and responsive utilities in the initial stylesheet", async () => {
    const config = await resolveConfig(
      { configFile: false, root: path.dirname(webSrcRoot) },
      "build",
      "production",
    );
    const compile = async (name: string) => {
      const file = path.join(webSrcRoot, "app", name);
      return (await preprocessCSS(readFileSync(file, "utf8"), file, config))
        .code;
    };
    const initial = await compile("globals.css");
    expect(initial).toContain("width: min(304px, calc(100vw - 24px))");
    for (const [property, token] of [
      ["border-radius", "radius"],
      ["border-color", "line"],
      ["background-color", "bg"],
    ]) {
      expect(initial).toContain(`${property}: var(--chat-card-${token})`);
    }
    for (const color of [
      "sun",
      "rain",
      "lake",
      "bluebell",
      "lavender",
      "acorn",
      "grass",
    ]) {
      expect(initial).toContain(`--color-${color}-500:`);
    }
    expect(initial).toContain("@layer utilities {");
    expect(initial).toMatch(
      /\.bg-app-surface\s*\{\s*background-color: var\(--app-surface\)/u,
    );
    expect(initial).toMatch(/\.rounded-lg\s*\{\s*border-radius: 8px/u);
    // A second copy of .fixed or .absolute can override these desktop
    // breakpoints and put the navigation or details pane over the workspace.
    expect(initial).toContain(".md\\:relative");
    expect(initial).toContain(".lg\\:static");
    for (const name of ["library-surface.css", "room-chat-surface.css"]) {
      const lazy = await compile(name);
      expect(lazy).not.toMatch(/:root\s*,\s*:host|@layer (theme|utilities)/u);
      expect(lazy).not.toMatch(/\.(fixed|absolute)\s*\{/u);
    }
  });

  const allFiles = walkFiles(webSrcRoot).sort();

  it("allows no new CSS files beyond the frozen allowlist", () => {
    const cssFiles = allFiles.filter((file) => file.endsWith(".css"));
    const unexpected = cssFiles.filter(
      (file) => !ALLOWED_CSS_FILES.includes(file),
    );
    expect(unexpected).toEqual([]);
  });

  it("rejects Tailwind v4 footguns across web sources", () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      if (
        !file.endsWith(".ts") &&
        !file.endsWith(".tsx") &&
        !file.endsWith(".css")
      ) {
        continue;
      }
      if (file.includes(".test.") || file.startsWith("test/")) continue;
      const content = readFileSync(path.join(webSrcRoot, file), "utf8");
      violations.push(...findTailwindFootguns(file, content));
    }
    expect(violations).toEqual([]);
  });

  it("rejects new CSS or runtime DOM selectors matching translated aria-label text", () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      if (
        !file.endsWith(".ts") &&
        !file.endsWith(".tsx") &&
        !file.endsWith(".css")
      ) {
        continue;
      }
      if (file.includes(".test.") || file.startsWith("test/")) continue;
      const content = readFileSync(path.join(webSrcRoot, file), "utf8");
      violations.push(...findAriaLabelSelectors(file, content));
    }
    expect(violations).toEqual([]);
  });

  it("keeps room-document-local-copies free of editor and Yjs dependencies", () => {
    const localCopies = readFileSync(
      path.join(
        webSrcRoot,
        "features/rooms/documents/room-document-local-copies.ts",
      ),
      "utf8",
    );
    const forbidden = [
      "@blocknote/",
      "@tiptap/",
      "@hocuspocus/",
      '"yjs"',
      "'yjs'",
      "y-indexeddb",
    ];
    for (const token of forbidden) {
      expect(localCopies).not.toContain(token);
    }
  });

  it("catches synthetic Tailwind footguns and aria-label selectors", () => {
    expect(
      findTailwindFootguns(
        "components/x.tsx",
        '<div className="font-[var(--font-sans)]" />',
      ),
    ).toHaveLength(1);
    expect(
      findTailwindFootguns(
        "components/x.tsx",
        '<p className="block line-clamp-2" />',
      ),
    ).toHaveLength(1);
    expect(
      findAriaLabelSelectors(
        "features/new/foo.css",
        '[aria-label="Send"] { color: red; }',
      ),
    ).toHaveLength(1);
    expect(
      findAriaLabelSelectors(
        "features/new/foo.ts",
        "el.closest('button[aria-label=\"Close\"]')",
      ),
    ).toHaveLength(1);
  });

  it("ensures every titled ModalDialog root body element sets horizontal padding", () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      if (!file.endsWith(".tsx")) continue;
      if (file.includes(".test.") || file.startsWith("test/")) continue;
      const content = readFileSync(path.join(webSrcRoot, file), "utf8");
      violations.push(...findUnpaddedTitledModalDialogs(file, content));
    }
    expect(violations).toEqual([]);
  });

  it("keeps .room-notice-enter free of persistent overflow clipping", () => {
    const globalsCss = readFileSync(
      path.join(webSrcRoot, "app/globals.css"),
      "utf8",
    );
    const ruleMatch = /\.room-notice-enter\s*\{([^}]*)\}/u.exec(globalsCss);
    expect(ruleMatch).not.toBeNull();
    expect(ruleMatch![1]).not.toMatch(
      /\boverflow(?:-[xy])?\s*:\s*(?:hidden|clip)\b/i,
    );
  });
});
