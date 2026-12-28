import { describe, expect, it } from "vitest";

import {
  DICTATION_CAPSULE_BOTTOM_MARGIN,
  DICTATION_CAPSULE_COMPACT_SIZE,
  DICTATION_CAPSULE_EXPANDED_SIZE,
  dictationCapsuleBounds,
  dictationCapsuleInset,
  dictationCapsuleLevel,
  dictationCapsulePosition,
  dictationCapsuleWindowOptions,
} from "./capsule-window.js";
import {
  parseLinuxFocusProbeOutput,
  parseMacFocusProbeOutput,
  parseWindowsFocusProbeOutput,
} from "./platform-probes.js";

describe("Global Dictation floating capsule window geometry & options", () => {
  it("anchors bottom-center on primary and negative-offset multi-monitor work areas", () => {
    const primary = { x: 0, y: 25, width: 1440, height: 875 };
    const pos = dictationCapsulePosition(
      DICTATION_CAPSULE_COMPACT_SIZE,
      primary,
      0,
    );
    expect(pos).toEqual({
      x: Math.round((1440 - DICTATION_CAPSULE_COMPACT_SIZE.width) / 2),
      y:
        25 +
        875 -
        DICTATION_CAPSULE_COMPACT_SIZE.height -
        DICTATION_CAPSULE_BOTTOM_MARGIN,
    });

    const secondaryLeft = { x: -1920, y: 0, width: 1920, height: 1080 };
    const leftBounds = dictationCapsuleBounds(false, "darwin", secondaryLeft);
    expect(leftBounds.x).toBeGreaterThanOrEqual(secondaryLeft.x);
    expect(leftBounds.x + leftBounds.width).toBeLessThanOrEqual(
      secondaryLeft.x + secondaryLeft.width,
    );
    expect(leftBounds.y + leftBounds.height).toBeLessThanOrEqual(
      secondaryLeft.y + secondaryLeft.height,
    );
  });

  it("expands symmetrically and clamps strictly inside narrow displays", () => {
    const tinyDisplay = { x: 0, y: 0, width: 320, height: 120 };
    const expanded = dictationCapsuleBounds(true, "darwin", tinyDisplay);
    expect(expanded.width).toBe(320);
    expect(expanded.height).toBe(120);
    expect(expanded.x).toBe(0);
    expect(expanded.y).toBe(0);

    const normal = { x: 0, y: 0, width: 1440, height: 900 };
    const compactBounds = dictationCapsuleBounds(false, "darwin", normal);
    const expandedBounds = dictationCapsuleBounds(true, "darwin", normal);
    expect(expandedBounds.width).toBeGreaterThan(compactBounds.width);
    expect(expandedBounds.height).toBeGreaterThan(compactBounds.height);
    expect(expandedBounds.width).toBe(
      DICTATION_CAPSULE_EXPANDED_SIZE.width +
        dictationCapsuleInset("darwin") * 2,
    );
    // Bottom edge remains anchored at the same Y offset when expanding upward.
    expect(expandedBounds.y + expandedBounds.height).toBe(
      compactBounds.y + compactBounds.height,
    );
  });

  it("enforces non-focus-stealing, sandboxed, always-on-top window options on every platform", () => {
    expect(dictationCapsuleLevel("darwin")).toBe("floating");
    expect(dictationCapsuleLevel("win32")).toBe("pop-up-menu");
    expect(dictationCapsuleLevel("linux")).toBe("pop-up-menu");

    for (const platform of ["darwin", "win32", "linux"] as const) {
      const opts = dictationCapsuleWindowOptions(
        platform,
        "/app/preload/capsule.cjs",
        "linger-global-dictation",
        { x: 0, y: 0, width: 1440, height: 900 },
      );
      expect(opts.focusable).toBe(false);
      expect(opts.show).toBe(false);
      expect(opts.alwaysOnTop).toBe(true);
      expect(opts.skipTaskbar).toBe(true);
      expect(opts.resizable).toBe(false);
      expect(opts.webPreferences?.sandbox).toBe(true);
      expect(opts.webPreferences?.contextIsolation).toBe(true);
      expect(opts.webPreferences?.nodeIntegration).toBe(false);
      expect(opts.transparent).toBe(platform !== "linux");
    }

    expect(DICTATION_CAPSULE_COMPACT_SIZE).toEqual({ width: 348, height: 52 });
    expect(DICTATION_CAPSULE_EXPANDED_SIZE).toEqual({
      width: 440,
      height: 164,
    });
    const localizedOpts = dictationCapsuleWindowOptions(
      "darwin",
      "/app/preload/capsule.cjs",
      "linger-global-dictation",
      { x: 0, y: 0, width: 1440, height: 900 },
      undefined,
      "LingerX Custom Title",
    );
    expect(localizedOpts.title).toBe("LingerX Custom Title");
  });
});

describe("Platform focus & secure-input probe parsers (Guard 3 fail-closed)", () => {
  it("macOS: blocks IsSecureEventInputEnabled, AXSecureTextField, and ambiguous probe errors fail-closed", () => {
    expect(
      parseMacFocusProbeOutput(
        JSON.stringify({ secureEventInput: true, appName: "1Password" }),
      ),
    ).toMatchObject({ status: "secure_field", isSecureInput: true });

    expect(
      parseMacFocusProbeOutput(
        JSON.stringify({
          secureEventInput: false,
          hasFocus: true,
          role: "AXSecureTextField",
          editable: false,
        }),
      ),
    ).toMatchObject({ status: "secure_field", isSecureInput: true });

    expect(
      parseMacFocusProbeOutput(
        JSON.stringify({
          secureEventInput: false,
          hasFocus: true,
          role: "AXTextField",
          subrole: "AXSecureTextField",
          editable: true,
        }),
      ),
    ).toMatchObject({ status: "secure_field", isSecureInput: true });

    expect(parseMacFocusProbeOutput("not-json")).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });

    expect(
      parseMacFocusProbeOutput(
        JSON.stringify({ hasFocus: true, editable: true }),
      ),
    ).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });

    expect(
      parseMacFocusProbeOutput(
        JSON.stringify({
          secureEventInput: false,
          permissionDenied: true,
        }),
      ),
    ).toMatchObject({ status: "permission_denied", isSecureInput: false });

    expect(
      parseMacFocusProbeOutput(
        JSON.stringify({
          secureEventInput: false,
          hasFocus: true,
          appName: "Notes",
          role: "AXTextArea",
          editable: true,
        }),
      ),
    ).toMatchObject({
      status: "editable",
      isSecureInput: false,
      appName: "Notes",
    });
  });

  it("Windows UIA: blocks IsPassword and ambiguous probe failures fail-closed", () => {
    expect(
      parseWindowsFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: true,
          editable: false,
          controlType: "ControlType.Edit",
        }),
      ),
    ).toMatchObject({ status: "secure_field", isSecureInput: true });

    expect(parseWindowsFocusProbeOutput("{broken")).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });

    expect(
      parseWindowsFocusProbeOutput(
        JSON.stringify({ hasFocus: true, editable: true }),
      ),
    ).toMatchObject({ status: "probe_error", isSecureInput: true });

    expect(
      parseWindowsFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: false,
          editable: true,
          appName: "Notepad",
        }),
      ),
    ).toMatchObject({ status: "editable", isSecureInput: false });
  });

  it("Linux AT-SPI: blocks password-text role and ambiguous errors fail-closed", () => {
    expect(
      parseLinuxFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: false,
          role: "password-text",
          editable: true,
        }),
      ),
    ).toMatchObject({ status: "secure_field", isSecureInput: true });

    expect(parseLinuxFocusProbeOutput("")).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });

    expect(
      parseLinuxFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: false,
          role: "text",
          editable: true,
        }),
      ),
    ).toMatchObject({ status: "editable", isSecureInput: false });
  });
});
