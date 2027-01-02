import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveQuietRoomRowSignal } from "@/features/rooms/sidebar-another-me-lingerx/room-row-signal";

const webSrcRoot = path.resolve(import.meta.dirname, "..");

function readSource(relPath: string): string {
  return readFileSync(path.join(webSrcRoot, relPath), "utf8");
}

function walkProductionTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkProductionTs(full, out);
    } else if (
      /\.(?:ts|tsx)$/u.test(entry.name) &&
      !/\.test\./u.test(entry.name)
    ) {
      out.push(path.relative(webSrcRoot, full).split(path.sep).join("/"));
    }
  }
  return out;
}

const SUB_11PX_OR_HALF_PIXEL_FONT =
  /\btext-\[(?:[0-9]|10|9\.5|10\.5|11\.5|12\.5|13\.5)px\]/u;
const ARBITRARY_PX_RADIUS = /\brounded(?:-[trblse]{1,2})?-\[[0-9.]+px\]/u;

const PACKAGE_D_REFACTORED_FILES = [
  "features/rooms/sidebar-another-me-lingerx/another-me-card.tsx",
  "features/rooms/sidebar-another-me-lingerx/room-row-signal.tsx",
  "features/rooms/room-navigation.tsx",
  "features/rooms/room-secondary-navigation.tsx",
  "features/rooms/primary-navigation/terminal-rail-button.tsx",
  "features/search/global-search-dialog.tsx",
  "features/search/global-search-sections.tsx",
  "features/search/global-search-peek.tsx",
  "features/rooms/action-center/live-center-boundary.tsx",
  "features/rooms/action-center/live-center-controls.tsx",
  "features/rooms/action-center/live-center-automations.tsx",
  "features/rooms/action-center/live-center-panel.tsx",
  "features/rooms/action-center/live-center-rows.tsx",
  "features/rooms/action-center/live-center-feed-groups.tsx",
  "features/rooms/action-center/live-center-ui.ts",
] as const;

describe("Package D navigation and inbox craft invariants", () => {
  it("keeps Another Me and room-chat-surface.css free of 3D pointer tilt rules", () => {
    const roomChatCss = readSource("app/room-chat-surface.css");
    const anotherMeTsx = readSource(
      "features/rooms/sidebar-another-me-lingerx/another-me-card.tsx",
    );
    const roomSecondaryTsx = readSource(
      "features/rooms/room-secondary-navigation.tsx",
    );

    for (const [label, source] of [
      ["app/room-chat-surface.css", roomChatCss],
      ["sidebar-another-me-lingerx/another-me-card.tsx", anotherMeTsx],
      ["room-secondary-navigation.tsx", roomSecondaryTsx],
    ] as const) {
      expect(source, `${label} must not contain perspective(`).not.toContain(
        "perspective(",
      );
      expect(source, `${label} must not contain --am-tilt`).not.toContain(
        "--am-tilt",
      );
    }
  });

  it("defines the three tactile motion duration tokens in visual-theme.css", () => {
    const visualTheme = readSource("app/visual-theme.css");
    expect(visualTheme).toContain("--app-duration-micro: 120ms;");
    expect(visualTheme).toContain("--app-duration-surface: 180ms;");
    expect(visualTheme).toContain("--app-duration-pane: 240ms;");
  });

  it("keeps 680px split-pane search CSS and lazy-loaded Peek out of static imports", () => {
    const libraryCss = readSource("app/library-surface.css");
    expect(libraryCss).toContain("width: min(680px, calc(100vw - 32px));");
    expect(libraryCss).toContain('.global-search-split[data-peek="true"]');
    expect(libraryCss).toContain(
      "grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);",
    );

    const dialogSource = readSource("features/search/global-search-dialog.tsx");
    expect(dialogSource).toMatch(
      /lazy\(\(\)\s*=>\s*import\("\.\/global-search-peek"\)\)/u,
    );
    expect(dialogSource).not.toMatch(
      /^import\s+[^;]*from\s+["']\.\/global-search-peek["']/mu,
    );
  });

  it("forbids hand-rolled animate-pulse skeletons across action-center/", () => {
    const skeletonFiles = [
      "features/rooms/action-center/live-center-boundary.tsx",
      "features/rooms/action-center/live-center-controls.tsx",
      "features/rooms/action-center/live-center-automations.tsx",
    ] as const;
    for (const file of skeletonFiles) {
      const content = readSource(file);
      expect(
        content,
        `${file} must use Skeleton, not animate-pulse`,
      ).not.toContain("animate-pulse");
      expect(content, `${file} must render shared Skeleton`).toContain(
        "<Skeleton",
      );
    }

    const actionCenterFiles = walkProductionTs(
      path.join(webSrcRoot, "features/rooms/action-center"),
    );
    const unexpectedPulse: string[] = [];
    for (const relPath of actionCenterFiles) {
      const content = readSource(relPath);
      if (!content.includes("animate-pulse")) continue;
      // Only active hardware microphone recording indicators (not skeletons) are allowed.
      if (
        relPath ===
          "features/rooms/action-center/popover-lingerx/popover-dictation-bar.tsx" &&
        content.includes("data-dictation-status")
      ) {
        continue;
      }
      unexpectedPulse.push(relPath);
    }
    expect(unexpectedPulse).toEqual([]);
  });

  it("forbids sub-11px / half-pixel font classes and arbitrary px radii in Package D refactored files", () => {
    const fontViolations: string[] = [];
    const radiusViolations: string[] = [];
    for (const relPath of PACKAGE_D_REFACTORED_FILES) {
      const lines = readSource(relPath).split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (SUB_11PX_OR_HALF_PIXEL_FONT.test(line)) {
          fontViolations.push(`${relPath}:${i + 1}`);
        }
        if (ARBITRARY_PX_RADIUS.test(line)) {
          radiusViolations.push(`${relPath}:${i + 1}`);
        }
      }
    }
    expect(fontViolations).toEqual([]);
    expect(radiusViolations).toEqual([]);
  });

  it("reduces room-secondary-navigation.tsx to <= 4100 LOC and keeps new Package D modules <= 500 LOC", () => {
    const secondaryLines = readSource(
      "features/rooms/room-secondary-navigation.tsx",
    ).split("\n").length;
    expect(secondaryLines).toBeLessThanOrEqual(4100);

    for (const newFile of [
      "features/rooms/sidebar-another-me-lingerx/another-me-card.tsx",
      "features/rooms/sidebar-another-me-lingerx/room-row-signal.tsx",
      "features/search/global-search-peek.tsx",
      "features/rooms/nav-inbox-lingerx.messages.ts",
    ] as const) {
      const lineCount = readSource(newFile).split("\n").length;
      expect(lineCount, `${newFile} must stay <= 500 LOC`).toBeLessThanOrEqual(
        500,
      );
    }
  });

  it("resolves resting Room row signals in strict priority order: needs-you > failed > running > unread > time", () => {
    expect(
      resolveQuietRoomRowSignal({
        hasFailed: true,
        hasRunning: true,
        hasTime: true,
        needsYouCount: 1,
        unreadCount: 4,
      }),
    ).toBe("needs-you");
    expect(
      resolveQuietRoomRowSignal({
        hasFailed: true,
        hasRunning: true,
        hasTime: true,
        needsYouCount: 0,
        unreadCount: 4,
      }),
    ).toBe("failed");
    expect(
      resolveQuietRoomRowSignal({
        hasFailed: false,
        hasRunning: true,
        hasTime: true,
        needsYouCount: 0,
        unreadCount: 4,
      }),
    ).toBe("running");
    expect(
      resolveQuietRoomRowSignal({
        hasFailed: false,
        hasRunning: false,
        hasTime: true,
        needsYouCount: 0,
        unreadCount: 4,
      }),
    ).toBe("unread");
    expect(
      resolveQuietRoomRowSignal({
        hasFailed: false,
        hasRunning: false,
        hasTime: true,
        needsYouCount: 0,
        unreadCount: 0,
      }),
    ).toBe("time");
    expect(
      resolveQuietRoomRowSignal({
        hasFailed: false,
        hasRunning: false,
        hasTime: false,
        needsYouCount: 0,
        unreadCount: 0,
      }),
    ).toBe("none");
  });
});
