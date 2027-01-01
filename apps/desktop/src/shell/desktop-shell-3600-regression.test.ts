// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const shellDir = path.dirname(fileURLToPath(import.meta.url));
const readShell = (name: string) =>
  readFileSync(path.join(shellDir, name), "utf8");

const cases = [
  [
    "P1-T1 mobile malformed state and devices",
    "mobile-companion.html",
    [
      "Array.isArray(state)",
      "!Array.isArray(state.devices)",
      "state.devices.filter",
      'typeof state.config !== "object"',
    ],
  ],
  [
    "P1-T2 mobile strict EADDRINUSE port",
    "mobile-companion.html",
    ["function validTcpPort", "/^[1-9]\\d{0,4}$/", "port === null"],
  ],
  [
    "P1-T3 point chat malformed agents and capture",
    "point-chat-card.html",
    [
      'typeof agent.displayName === "string"',
      'typeof cap?.selectedText === "string"',
      "hasOwnProperty.call(KNOWN_ERROR_CODE_KEYS",
    ],
  ],
  [
    "P1-S1 gateway surfaces",
    "gateway.html",
    [
      "GATEWAY_ERROR_CODE_KEYS",
      "hasOwnProperty.call(GATEWAY_ERROR_CODE_KEYS",
      "function formatErrorMessage",
      "state.networkError",
    ],
  ],
  [
    "P1-S2 setup surfaces",
    "setup.html",
    [
      "SETUP_ERROR_CODE_KEYS",
      "hasOwnProperty.call(SETUP_ERROR_CODE_KEYS",
      "safeSetupError",
      'phase === "failed" ? safeSetupError(send',
    ],
  ],
  [
    "P1-S3 setup and shared messages",
    "messages.html",
    [
      "MESSAGES.messages",
      'typeof text === "string"',
      "hasOwnProperty.call(source",
    ],
  ],
  [
    "P1-S4 HUD surfaces",
    "hud-island.html",
    [
      "HUD_ERROR_CODE_KEYS",
      "hasOwnProperty.call(HUD_ERROR_CODE_KEYS",
      "RADIO_RECALL_REASON_KEYS",
    ],
  ],
  [
    "P1-S5 quick note surfaces",
    "quick-note.html",
    [
      "QUICK_NOTE_ERROR_KEYS",
      "hasOwnProperty.call(QUICK_NOTE_ERROR_KEYS",
      "safeQuickNoteError",
      "previewStatusText.textContent = safeQuickNoteError",
    ],
  ],
  [
    "P1-S6 dictation notices",
    "global-dictation-capsule-lingerx.html",
    [
      "hasOwnProperty.call(NOTICE_CODE_TO_KEY",
      "noticeAsrUnavailable",
      "payload.noticeMessage",
    ],
  ],
  [
    "P1-S7 titlebar malformed state",
    "titlebar.html",
    ['if (!state || typeof state !== "object" || Array.isArray(state))'],
  ],
  [
    "P1-S8 offline query allowlist",
    "offline.html",
    [
      "SAFE_ERROR_CODES",
      "SAFE_ERROR_CODES",
      "/^-?ERR_[A-Z0-9_]+$/",
      "requestedError && !error",
    ],
  ],
] as const;

describe("#3600 shell security PoC coverage", () => {
  for (const [title, file, markers] of cases) {
    it.each(["en", "zh-CN"])(`${title} (%s)`, (language) => {
      const html = readShell(file);
      expect(
        html.length,
        `${file} must remain a real shell document`,
      ).toBeGreaterThan(100);
      for (const marker of markers) {
        expect(html, `${language}: ${file} missing ${marker}`).toContain(
          marker,
        );
      }
      expect(html).not.toMatch(/eslint-disable|\/\/nolint/);
      expect(html).not.toMatch(/\r\n/);
    });
  }
});
