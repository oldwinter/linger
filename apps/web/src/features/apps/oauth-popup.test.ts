// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  openOAuthPopup,
  openOAuthUrl,
  sanitizeOAuthConnectUrl,
} from "./oauth-popup";

const REJECTED_CONNECT_URLS = [
  "",
  "   ",
  "javascript:window.__oauth_xss='PWNED'",
  "JaVaScRiPt:alert(1)",
  "java\tscript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "file:///etc/passwd",
  "blob:https://example.com/1",
  "vbscript:msgbox(1)",
  "ftp://example.com",
  "//evil.example/oauth",
  "/oauth/start",
  "https://user:pass@example.com/oauth",
  "https://user@example.com/oauth",
  "https://:pass@example.com/oauth",
  "https://example.com/oauth\r\n",
  "\thttps://example.com/oauth",
  "https://example.com/oauth\u0000",
  "https://example.com/oauth\u007f",
  "https://example.com/oauth\u0085",
  "https://example.com/oauth\u009f",
] as const;

describe("OAuth popup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("opens a validated https Connect Link with noopener,noreferrer and clears opener", () => {
    const popup = {
      closed: false,
      focus: vi.fn(),
      opener: window,
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    expect(
      openOAuthPopup("  https://connect.composio.dev/link/abc?state=1  "),
    ).toBe(popup);
    expect(popup.opener).toBeNull();
    expect(window.open).toHaveBeenCalledWith(
      "https://connect.composio.dev/link/abc?state=1",
      "linger_composio_oauth",
      expect.stringMatching(
        /popup=yes,width=560,height=720,left=\d+,top=\d+,resizable=yes,scrollbars=yes,noopener,noreferrer/,
      ),
    );
  });

  it("opens a validated loopback http Connect Link with noopener,noreferrer", () => {
    const popup = { closed: false, opener: window } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    expect(openOAuthUrl("http://127.0.0.1:8080/callback")).toBe(true);
    expect(popup.opener).toBeNull();
    expect(window.open).toHaveBeenCalledWith(
      "http://127.0.0.1:8080/callback",
      "linger_composio_oauth",
      expect.stringContaining("noopener,noreferrer"),
    );
  });

  it("ignores read-only opener handles when clearing popup.opener", () => {
    const popup = Object.defineProperty({ closed: false }, "opener", {
      get: () => window,
      set: () => {
        throw new TypeError("read-only opener");
      },
    }) as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    expect(openOAuthPopup("https://connect.example.test/oauth")).toBe(popup);
  });

  it("reports a blocked popup without treating it as authorization failure", () => {
    vi.spyOn(window, "open").mockReturnValue(null);

    expect(openOAuthUrl("https://connect.example.test/oauth")).toBe(false);
  });

  it("accepts Electron's handoff to the system browser for valid URLs", () => {
    vi.stubGlobal("lingerDesktop", { connectorOAuth: {} });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    expect(openOAuthUrl("https://connect.example.test/oauth")).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      "https://connect.example.test/oauth",
      "linger_composio_oauth",
      expect.stringContaining("noopener,noreferrer"),
    );
  });

  it.each(REJECTED_CONNECT_URLS)(
    "blocks malicious or invalid connectUrl in openOAuthPopup and openOAuthUrl (%j)",
    (badUrl) => {
      const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

      expect(openOAuthPopup(badUrl)).toBeNull();
      expect(openOAuthUrl(badUrl)).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();

      vi.stubGlobal("lingerDesktop", { connectorOAuth: {} });
      expect(openOAuthUrl(badUrl)).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
    },
  );

  it("blocks non-string values passed at runtime without calling window.open", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const badValues: unknown[] = [null, undefined, 123, {}, []];

    for (const badValue of badValues) {
      expect(sanitizeOAuthConnectUrl(badValue)).toBeNull();
      expect(openOAuthPopup(badValue as string)).toBeNull();
      expect(openOAuthUrl(badValue as string)).toBe(false);
    }
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("sanitizes valid http/https URLs and rejects invalid values directly", () => {
    expect(
      sanitizeOAuthConnectUrl(
        "  https://connect.composio.dev/link/abc?state=1  ",
      ),
    ).toBe("https://connect.composio.dev/link/abc?state=1");
    expect(sanitizeOAuthConnectUrl("http://127.0.0.1:8080/callback")).toBe(
      "http://127.0.0.1:8080/callback",
    );
    for (const badUrl of REJECTED_CONNECT_URLS) {
      expect(sanitizeOAuthConnectUrl(badUrl)).toBeNull();
    }
  });
});
