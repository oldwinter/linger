import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  POINT_CHAT_ENVELOPE_PREFIX,
  POINT_CHAT_ENVELOPE_SUFFIX,
  PointChatContextChip,
  parsePointChatContext,
  stripPointChatEnvelopeForPreview,
  stripPointChatEnvelopeFromSegments,
} from "./point-chat-context-chip";

afterEach(() => {
  resetLanguageForTest();
});

describe("parsePointChatContext", () => {
  it("strips and parses a valid v1 envelope with multiline captured text and body", () => {
    const envelope = {
      v: 1,
      untrustedScreenContext: true,
      mode: "element",
      app: "VS Code",
      bundleId: "com.microsoft.VSCode",
      windowTitle: "message-row.tsx — LingerX",
      browserUrl: "https://example.com/docs",
      role: "AXTextArea",
      label: "Editor",
      text: "line 1\nline 2",
      surrounding: "surrounding context",
      bounds: { x: 10, y: 20, w: 300, h: 120 },
      isSecure: false,
      screenshotAttached: true,
    };
    const raw = `${POINT_CHAT_ENVELOPE_PREFIX}${JSON.stringify(envelope)}${POINT_CHAT_ENVELOPE_SUFFIX}\n\nExplain why this failed.\nSecond line.`;
    const parsed = parsePointChatContext(raw);

    expect(parsed.cleanBody).toBe("Explain why this failed.\nSecond line.");
    expect(parsed.context).toEqual(envelope);
  });

  it("safely unescapes --\\u003E sequences via JSON.parse without injecting HTML", () => {
    const raw =
      '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"region","app":"Safari","label":"Docs","text":"arrow --\\u003E <script>alert(1)</script>"} -->\nWhat does this arrow mean?';
    const parsed = parsePointChatContext(raw);

    expect(parsed.cleanBody).toBe("What does this arrow mean?");
    expect(parsed.context?.text).toBe("arrow --> <script>alert(1)</script>");
  });

  it("returns context: null without throwing on malformed JSON or invalid schema", () => {
    const malformed = "<!-- lingerx:point-chat:v1 {not-json -->\nHello";
    expect(parsePointChatContext(malformed)).toEqual({
      cleanBody: malformed,
      context: null,
    });

    const wrongVersion =
      '<!-- lingerx:point-chat:v1 {"v":2,"untrustedScreenContext":true,"mode":"element","app":"Finder"} -->\nHi';
    expect(parsePointChatContext(wrongVersion)).toEqual({
      cleanBody: wrongVersion,
      context: null,
    });

    const missingFlag =
      '<!-- lingerx:point-chat:v1 {"v":1,"mode":"element","app":"Finder"} -->\nHi';
    expect(parsePointChatContext(missingFlag)).toEqual({
      cleanBody: missingFlag,
      context: null,
    });
  });

  it("leaves plain messages completely untouched", () => {
    const plain = "Just a normal chat message\nwith two lines.";
    expect(parsePointChatContext(plain)).toEqual({
      cleanBody: plain,
      context: null,
    });
  });
});

describe("PointChatContextChip", () => {
  it("opens and closes the context details popover and shows the secure field indicator", () => {
    render(
      <PointChatContextChip
        context={{
          v: 1,
          untrustedScreenContext: true,
          mode: "element",
          app: "1Password",
          windowTitle: "Vault — Personal",
          browserUrl: "https://vault.example.com",
          role: "AXTextField",
          label: "Master Password",
          text: "[REDACTED]",
          surrounding: "Unlock vault dialog",
          isSecure: true,
          screenshotAttached: true,
        }}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Point & Chat context from 1Password",
    });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("point-chat-context-popover")).toBeNull();

    // Open popover
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const popover = screen.getByTestId("point-chat-context-popover");
    expect(popover).toBeVisible();
    expect(screen.getByTestId("point-chat-secure-indicator")).toHaveTextContent(
      "Secure field redacted",
    );
    expect(popover).toHaveTextContent("Vault — Personal");
    expect(popover).toHaveTextContent("https://vault.example.com");
    expect(popover).toHaveTextContent("AXTextField");
    expect(popover).toHaveTextContent("[REDACTED]");
    expect(popover).toHaveTextContent("Unlock vault dialog");
    expect(popover).toHaveTextContent("Screenshot attached");

    // Close via Escape
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("point-chat-context-popover")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Reopen and close via Close button
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("point-chat-context-popover")).toBeNull();
  });

  it("localizes chip and popover copy cleanly in zh-CN", async () => {
    await setLanguage("zh-CN");
    render(
      <PointChatContextChip
        context={{
          v: 1,
          untrustedScreenContext: true,
          mode: "window",
          app: "Safari",
          windowTitle: "LingerX Docs",
          isSecure: true,
        }}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.pointChatContext.chipAriaLabel.replace("{app}", "Safari"),
      }),
    );
    expect(screen.getByTestId("point-chat-secure-indicator")).toHaveTextContent(
      zhCN.pointChatContext.secureBadge,
    );
    expect(screen.getByTestId("point-chat-context-popover")).toHaveTextContent(
      zhCN.pointChatContext.modeWindow,
    );
  });

  it("truncates long application names without shrink-0 overflow on narrow 390px viewports (#1101)", () => {
    const longApp =
      "ExtremelyLongDesktopApplicationNameThatShouldTruncateCleanlyOnMobile390px";
    render(
      <PointChatContextChip
        context={{
          app: longApp,
          label: "Main Inspector Panel",
          mode: "element",
          untrustedScreenContext: true,
          v: 1,
        }}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: `Point & Chat context from ${longApp}`,
    });
    expect(trigger.className).toContain("min-w-0");
    expect(trigger.className).toContain("max-w-full");
    expect(trigger.className).toContain("overflow-hidden");

    const appLabel = screen.getByText(longApp);
    expect(appLabel.className).toContain("min-w-0");
    expect(appLabel.className).toContain("truncate");
    expect(appLabel.className).not.toContain("shrink-0");
  });

  it("strips comment envelopes for sidebar previews and preserves mention segments (#1101)", () => {
    const envelope =
      '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"VS Code","windowTitle":"app.tsx","label":"Editor"} -->';
    expect(
      stripPointChatEnvelopeForPreview(`${envelope}\n\n@codex check this bug`),
    ).toBe("@codex check this bug");
    expect(stripPointChatEnvelopeForPreview(`${envelope}\n\n`)).toBe(
      "VS Code · Editor",
    );

    const stripped = stripPointChatEnvelopeFromSegments([
      { content: `${envelope}\n\n`, type: "text" },
      {
        content: "@codex",
        target: "actor-codex",
        target_type: "agent",
        type: "reference",
      },
      { content: " check this bug", type: "text" },
    ]);
    expect(stripped).toEqual([
      {
        content: "@codex",
        target: "actor-codex",
        target_type: "agent",
        type: "reference",
      },
      { content: " check this bug", type: "text" },
    ]);
  });

  it("clamps unlayered room-chat-surface.css message body max-width with min(100%, ...) so chip cannot overflow 390px viewports (#1101)", () => {
    const roomChatSurfaceCss = readFileSync(
      resolve(import.meta.dirname, "../../../app/room-chat-surface.css"),
      "utf8",
    );
    expect(roomChatSurfaceCss).toMatch(
      /\.message-row-body\s*>\s*:not\(pre\):not\(table\):not\(figure\):not\(\.agent-status-card\)\s*\{\s*max-width:\s*min\(100%,\s*var\(--chat-card-width\)\);/u,
    );
    expect(roomChatSurfaceCss).toMatch(
      /\.room-message-bubble\s+\.message-row-body\s*>\s*:not\(pre\):not\(table\):not\(figure\):not\(\.agent-status-card\)\s*\{\s*max-width:\s*min\(\s*100%,\s*calc\(var\(--chat-card-width\)\s*-\s*2\s*\*\s*var\(--chat-bubble-padding-x\)\)\s*,?\s*\);/u,
    );
  });
});
