import { describe, expect, it } from "vitest";

import {
  isWebSearchKeyBackend,
  sanitizeWebSearchKeyUrl,
  shownWebSearchBackends,
  webSearchKeySite,
} from "./web-search-backends";

const UNSAFE_OR_INVALID_KEY_URLS: readonly [string, unknown][] = [
  ["data URL", "data:text/html,<h1>Phishing</h1>"],
  ["file URL", "file:///etc/passwd"],
  ["credentialed user:pass URL", "https://user:pass@evil.example/api-keys"],
  ["credentialed user-only URL", "https://user@evil.example/api-keys"],
  ["javascript URL", "javascript:alert('XSS_POC')"],
  ["unparseable string", "not-a-valid-url"],
  ["WHATWG triple-slash authority @", "https:///@evil.example/keys"],
  ["WHATWG schemeless double-slash omission", "https:evil.example/keys"],
  ["WHATWG single-slash", "https:/evil.example/keys"],
  ["WHATWG triple-slash", "https:///evil.example/keys"],
  ["backslash authority confusion", "https://good.example\\@evil.example/keys"],
  ["newline control character", "https://tavily.com/keys\nInjected"],
  ["CRLF control character", "https://tavily.com/keys\r\nInjected"],
  ["leading tab control character", "\thttps://tavily.com/keys"],
  ["DEL control character", "https://tavily.com/keys\u007f"],
  ["insecure http URL", "http://insecure.example/keys"],
  ["blob URL", "blob:https://tavily.com/1234"],
  ["relative path", "/api-keys"],
  ["empty string", ""],
  ["whitespace-only string", "   "],
  ["number", 123],
  ["null", null],
  ["undefined", undefined],
  ["plain object", { href: "https://app.tavily.com/home" }],
];

describe("sanitizeWebSearchKeyUrl", () => {
  it.each(UNSAFE_OR_INVALID_KEY_URLS)("rejects %s", (_label, rawUrl) => {
    expect(sanitizeWebSearchKeyUrl(rawUrl)).toBeNull();
  });

  it("canonicalizes benign credential-free https URLs", () => {
    expect(sanitizeWebSearchKeyUrl("https://app.tavily.com/home")).toBe(
      "https://app.tavily.com/home",
    );
    expect(sanitizeWebSearchKeyUrl("https://www.brave.com/search/api/")).toBe(
      "https://www.brave.com/search/api/",
    );
    expect(sanitizeWebSearchKeyUrl("  https://tavily.com/api-keys  ")).toBe(
      "https://tavily.com/api-keys",
    );
  });
});

describe("webSearchKeySite", () => {
  it.each(UNSAFE_OR_INVALID_KEY_URLS)(
    "returns empty string without throwing for %s",
    (_label, rawUrl) => {
      expect(() => webSearchKeySite(rawUrl)).not.toThrow();
      expect(webSearchKeySite(rawUrl)).toBe("");
    },
  );

  it("returns host and path without www. for benign https URLs", () => {
    expect(webSearchKeySite("https://app.tavily.com/home")).toBe(
      "app.tavily.com/home",
    );
    expect(webSearchKeySite("https://www.brave.com/search/api/")).toBe(
      "brave.com/search/api",
    );
    expect(webSearchKeySite("https://api-dashboard.search.brave.com")).toBe(
      "api-dashboard.search.brave.com",
    );
  });
});

describe("web search backend list guards", () => {
  it("ignores null or malformed entries in backend arrays", () => {
    expect(isWebSearchKeyBackend(null as never)).toBe(false);
    expect(isWebSearchKeyBackend({ id: 123 } as never)).toBe(false);
    expect(shownWebSearchBackends(null as never)).toEqual([]);
    expect(
      shownWebSearchBackends([null as never, { id: "tavily" } as never]),
    ).toHaveLength(1);
  });
});
