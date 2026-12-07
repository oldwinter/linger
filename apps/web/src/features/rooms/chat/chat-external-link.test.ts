// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canPreviewChatUrl,
  hasDesktopNativePreview,
  hasNonLinkTextSelection,
  openChatExternalUrl,
  resolveChatExternalUrl,
} from "./chat-external-link";

const PAGE_HTTPS = new URL("https://app.linger.test/t/t1/rooms/r1");

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe("resolveChatExternalUrl", () => {
  it("resolves valid external http and https URLs", () => {
    const url = resolveChatExternalUrl(
      "  https://github.com/oldwinter/linger/actions/runs/47676307358  ",
      PAGE_HTTPS,
    );
    expect(url?.href).toBe(
      "https://github.com/oldwinter/linger/actions/runs/47676307358",
    );
  });

  it.each([
    undefined,
    "",
    "   ",
    "javascript:alert(1)",
    "mailto:test@example.com",
    "file:///etc/passwd",
    "https://user:pass@example.com/secret",
    "https://app.linger.test/t/t1/rooms/r2",
    "/t/t1/rooms/r2",
    "https://example.com/bad\npath",
    `https://example.com/${"a".repeat(8200)}`,
  ])("rejects invalid, unsafe, or same-origin href: %s", (href) => {
    expect(resolveChatExternalUrl(href, PAGE_HTTPS)).toBeNull();
  });
});

describe("canPreviewChatUrl", () => {
  it.each([
    "http://10.0.0.5:6001/project",
    "https://10.0.0.5/project",
    "http://10.0.0.1/",
    "https://172.16.0.1/",
    "http://127.0.0.1:3000/",
    "http://localhost:3000/",
    "https://printer.local/",
    "https://intranet/",
    "https://[::1]/",
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://[::ffff:10.0.0.1]/",
    "http://0xc0a80a75/",
    "https://169.254.1.1/",
    "http://example.com/mixed-content",
  ])("disables iframe preview on Web for %s", (href) => {
    const target = resolveChatExternalUrl(href, PAGE_HTTPS);
    expect(target).not.toBeNull();
    expect(canPreviewChatUrl(target!, PAGE_HTTPS, false)).toBe(false);
  });

  it("enables iframe preview on Web for public HTTPS URLs", () => {
    const target = resolveChatExternalUrl(
      "https://192.0.2.1/docs",
      PAGE_HTTPS,
    )!;
    expect(canPreviewChatUrl(target, PAGE_HTTPS, false)).toBe(true);
  });

  it("allows local and HTTP preview when Electron native preview is available", () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      preview: { view: { open: vi.fn() } },
    };
    expect(hasDesktopNativePreview()).toBe(true);
    const target = resolveChatExternalUrl(
      "http://localhost:3000/",
      PAGE_HTTPS,
    )!;
    expect(canPreviewChatUrl(target, PAGE_HTTPS)).toBe(true);
  });
});

describe("openChatExternalUrl", () => {
  it("delegates to window.open with noopener,noreferrer when no desktop bridge exists", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    expect(
      openChatExternalUrl(
        "https://github.com/oldwinter/linger/pull/507",
        PAGE_HTTPS,
      ),
    ).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/oldwinter/linger/pull/507",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("uses lingerDesktop.openExternal when available", () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    (window as { lingerDesktop?: unknown }).lingerDesktop = { openExternal };
    expect(openChatExternalUrl("https://example.com/release", PAGE_HTTPS)).toBe(
      true,
    );
    expect(openExternal).toHaveBeenCalledWith("https://example.com/release");
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("refuses unsafe URLs", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    expect(openChatExternalUrl("javascript:void(0)", PAGE_HTTPS)).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe("hasNonLinkTextSelection", () => {
  it("returns false when selection is empty or inside the anchor, true when extending outside", () => {
    const wrapper = document.createElement("p");
    const prefix = document.createTextNode("Check ");
    const anchor = document.createElement("a");
    anchor.href = "https://example.com";
    anchor.textContent = "docs";
    wrapper.append(prefix, anchor);
    document.body.append(wrapper);

    expect(hasNonLinkTextSelection(anchor)).toBe(false);

    const innerRange = document.createRange();
    innerRange.selectNodeContents(anchor);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(innerRange);
    expect(hasNonLinkTextSelection(anchor)).toBe(false);

    const outerRange = document.createRange();
    outerRange.setStart(prefix, 0);
    outerRange.setEnd(anchor.firstChild!, 4);
    selection.removeAllRanges();
    selection.addRange(outerRange);
    expect(hasNonLinkTextSelection(anchor)).toBe(true);

    wrapper.remove();
  });
});
