import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  DESKTOP_ABOUT_EXTERNAL_URLS,
  DESKTOP_ABOUT_LINK_TARGETS,
  UPSTREAM_LINGER_ATTRIBUTION_COPYRIGHT,
  UPSTREAM_LINGER_COPYRIGHT,
  UPSTREAM_LINGER_CREDITS,
  UPSTREAM_LINGER_LICENSE_URL,
  UPSTREAM_LINGER_NOTICE_URL,
  UPSTREAM_LINGER_REPO_URL,
  applyDesktopAboutPanelOptions,
  buildDesktopAboutPanelOptions,
} from "./upstream-attribution.js";

const DESKTOP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Desktop upstream Linger attribution (Modified Apache 2.0 Section 1(b))", () => {
  it("builds native Electron About panel metadata with upstream copyright and credits", () => {
    const options = buildDesktopAboutPanelOptions("0.16.20");
    expect(options).toEqual({
      applicationName: "LingerX",
      applicationVersion: "0.16.20",
      copyright: UPSTREAM_LINGER_ATTRIBUTION_COPYRIGHT,
      credits: UPSTREAM_LINGER_CREDITS,
      website: "https://github.com/oldwinter/linger",
    });
    expect(options.copyright).toContain("Linger");
    expect(options.copyright).toContain(UPSTREAM_LINGER_COPYRIGHT);
    expect(options.credits).toContain(UPSTREAM_LINGER_REPO_URL);
    expect(options.credits).toContain("Modified Apache License 2.0");
    expect(DESKTOP_ABOUT_LINK_TARGETS).toEqual([
      "repo",
      "releases",
      "issues",
      "upstream",
      "license",
      "notice",
    ]);
    expect(DESKTOP_ABOUT_EXTERNAL_URLS.upstream).toBe(UPSTREAM_LINGER_REPO_URL);
    expect(DESKTOP_ABOUT_EXTERNAL_URLS.license).toBe(
      UPSTREAM_LINGER_LICENSE_URL,
    );
    expect(DESKTOP_ABOUT_EXTERNAL_URLS.notice).toBe(UPSTREAM_LINGER_NOTICE_URL);

    const setAboutPanelOptions = vi.fn();
    applyDesktopAboutPanelOptions({ setAboutPanelOptions }, "0.16.20");
    expect(setAboutPanelOptions).toHaveBeenCalledWith(options);
    expect(() => applyDesktopAboutPanelOptions({}, "0.16.20")).not.toThrow();
  });

  it("wires applyDesktopAboutPanelOptions in main process entry and preserves copyright in desktop packaging", () => {
    const mainIndex = readFileSync(
      path.join(DESKTOP_ROOT, "src/main/index.ts"),
      "utf8",
    );
    expect(mainIndex).toContain("applyDesktopAboutPanelOptions(app, VERSION)");

    const macPkg = readFileSync(
      path.join(DESKTOP_ROOT, "packaging/mac/package.py"),
      "utf8",
    );
    expect(macPkg).toContain("NSHumanReadableCopyright=");
    expect(macPkg).toContain("SIMPLEX AI TECHNOLOGIES PTE. LTD.");

    const winNsi = readFileSync(
      path.join(DESKTOP_ROOT, "packaging/win/installer.nsi"),
      "utf8",
    );
    expect(winNsi).toContain('VIAddVersionKey "LegalCopyright"');
    expect(winNsi).toContain("SIMPLEX AI TECHNOLOGIES PTE. LTD.");

    const winRes = readFileSync(
      path.join(DESKTOP_ROOT, "packaging/win/resources.mjs"),
      "utf8",
    );
    expect(winRes).toContain("LegalCopyright:");
    expect(winRes).toContain("SIMPLEX AI TECHNOLOGIES PTE. LTD.");
  });
});
