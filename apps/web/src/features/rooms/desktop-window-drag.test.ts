import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const globalsCss = readFileSync(
  resolve(import.meta.dirname, "../../app/globals.css"),
  "utf8",
);

describe("Desktop inset drag regions and left sidebar animation CSS invariants", () => {
  it("declares container-level drag regions instead of a detached body::before overlay", () => {
    expect(globalsCss).not.toMatch(
      /:root\[data-desktop-chrome="inset"\]\s+body::before/,
    );
    expect(globalsCss).toMatch(/\.app-primary-navigation-drag-cap/);
    expect(globalsCss).toMatch(/\.room-secondary-navigation-header/);
    expect(globalsCss).toMatch(/\.panel-tab-scroll/);
    expect(globalsCss).toMatch(/app-region:\s*drag/);
    expect(globalsCss).not.toMatch(
      /:root\[data-desktop-chrome="inset"\][^}]*\[tabindex\]:not\(\[tabindex="-1"\]\)/s,
    );
  });

  it("offsets the left sidebar resize handle below the Desktop top drag bar", () => {
    expect(globalsCss).toMatch(
      /:root\[data-desktop-shell\]\s+\.sidebar-resize-handle\s*\{\s*top:\s*var\(--app-header-height\);/s,
    );
  });

  it("animates Room surface left corner radius from target state instead of mount presence", () => {
    expect(globalsCss).not.toMatch(
      /\.app-shell:has\(\.app-secondary-navigation\)/,
    );
    expect(globalsCss).toMatch(
      /\.app-shell:has\(\.app-navigation\[data-secondary-navigation\]\)/,
    );
    expect(globalsCss).toMatch(
      /\.secondary-navigation-viewport\s*\{[^}]*overflow:\s*clip;/s,
    );
    expect(globalsCss).toMatch(
      /\.app-shell:has\(\.panel-sidebar\[data-maximized="true"\]\)\s*\.chat-list-persistent-toggle\s*\{\s*display:\s*none;/s,
    );
  });

  it("keeps the portaled chat-list toggle clickable and aligned when the primary rail expands", () => {
    expect(globalsCss).toMatch(
      /\.chat-list-persistent-toggle\s*\{[^}]*pointer-events:\s*auto;[^}]*-webkit-app-region:\s*no-drag;[^}]*app-region:\s*no-drag;/s,
    );
    expect(globalsCss).toMatch(
      /\.app-shell:has\(\.app-navigation\[data-expanded="true"\]\)\s*\.chat-list-persistent-toggle\s*,\s*\.app-navigation\[data-expanded="true"\]\s*\.chat-list-persistent-toggle\s*\{\s*--effective-rail-width:\s*220px;/s,
    );
  });
});
