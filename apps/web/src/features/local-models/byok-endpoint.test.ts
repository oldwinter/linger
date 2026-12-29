import { describe, expect, it } from "vitest";

import {
  formatByokFullUrl,
  normalizeByokFullUrl,
  parseByokFullUrl,
  parseHostedUrl,
} from "./byok-endpoint";

describe("self-hosted model URLs", () => {
  it.each([
    "https://studio.example.org",
    "https://studio.example.org/v1/",
    "https://studio.example.org/v1/chat/completions",
    "http://127.0.0.1:8123",
    "http://[::1]:8123",
    "http://localhost:9080/v1",
    "http://192.168.1.17:1234/v1",
    "http://studio.local:9000",
  ])("uses the same server root for %s", (url) => {
    expect(parseHostedUrl(url)).toMatchObject({
      baseUrl: new URL(url).origin,
      path: "/v1",
      endpoint: "/chat/completions",
      protocol: "openai-chat",
    });
  });
  it.each([
    "file:///v1",
    "https://studio.example.org/private/v1",
    "https://studio.example.org/v1/responses",
    "https://user@studio.example.org",
    "https://studio.example.org?token=value",
  ])("rejects unexpected roots and credentials in %s", (url) => {
    expect(parseHostedUrl(url)).toBeNull();
  });
});

describe("byok-endpoint full URL parsing", () => {
  it("normalizes whitespace and trailing slashes", () => {
    expect(normalizeByokFullUrl("  https://api.openai.com/v1///  ")).toBe(
      "https://api.openai.com/v1",
    );
  });

  it("formats saved base URL, path, and endpoint into one full URL", () => {
    expect(
      formatByokFullUrl({
        base_url: "https://api.example.com/",
        endpoint: "/chat/completions",
        path: "/v1",
      }),
    ).toBe("https://api.example.com/v1/chat/completions");

    expect(
      formatByokFullUrl({
        base_url: "https://open.bigmodel.cn",
        endpoint: "",
        path: "/api/paas/v4",
      }),
    ).toBe("https://open.bigmodel.cn/api/paas/v4");

    expect(formatByokFullUrl({ base_url: "", endpoint: "", path: "" })).toBe(
      "",
    );
  });

  it("parses explicit OpenAI Chat, OpenAI Responses, and Anthropic Messages URLs", () => {
    expect(
      parseByokFullUrl("https://api.openai.com/v1/chat/completions"),
    ).toEqual({
      baseUrl: "https://api.openai.com",
      endpoint: "/chat/completions",
      explicitEndpoint: true,
      origin: "https://api.openai.com",
      path: "/v1",
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(parseByokFullUrl("https://api.openai.com/v1/responses")).toEqual({
      baseUrl: "https://api.openai.com",
      endpoint: "/responses",
      explicitEndpoint: true,
      origin: "https://api.openai.com",
      path: "/v1",
      protocol: "openai-responses",
      runtime: "pi",
    });

    expect(parseByokFullUrl("https://api.anthropic.com/v1/messages")).toEqual({
      baseUrl: "https://api.anthropic.com",
      endpoint: "/messages",
      explicitEndpoint: true,
      origin: "https://api.anthropic.com",
      path: "/v1",
      protocol: "anthropic",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
    ).toEqual({
      baseUrl: "https://open.bigmodel.cn",
      endpoint: "/chat/completions",
      explicitEndpoint: true,
      origin: "https://open.bigmodel.cn",
      path: "/api/paas/v4",
      protocol: "openai-chat",
      runtime: "pi",
    });
  });

  it("fills sensible default path and endpoint when given a base or versioned URL", () => {
    expect(parseByokFullUrl("https://openrouter.ai/api/v1")).toEqual({
      baseUrl: "https://openrouter.ai",
      endpoint: "/chat/completions",
      explicitEndpoint: false,
      origin: "https://openrouter.ai",
      path: "/api/v1",
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(parseByokFullUrl("https://api.anthropic.com")).toEqual({
      baseUrl: "https://api.anthropic.com",
      endpoint: "/messages",
      explicitEndpoint: false,
      origin: "https://api.anthropic.com",
      path: "/v1",
      protocol: "anthropic",
      runtime: "pi",
    });

    expect(parseByokFullUrl("http://localhost:11434")).toEqual({
      baseUrl: "http://localhost:11434",
      endpoint: "/chat/completions",
      explicitEndpoint: false,
      origin: "http://localhost:11434",
      path: "/v1",
      protocol: "openai-chat",
      runtime: "pi",
    });
  });

  it("always targets pi and preserves saved protocol for an empty endpoint when the saved URL is unchanged", () => {
    expect(
      parseByokFullUrl("https://api.example.com/v1/chat/completions", {
        preserveProtocol: "anthropic",
      }),
    ).toMatchObject({
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://gateway.example.com/custom", {
        preserveEmptyEndpointForUrl: "https://gateway.example.com/custom",
        preserveProtocol: "openai-chat",
      }),
    ).toEqual({
      baseUrl: "https://gateway.example.com",
      endpoint: "",
      explicitEndpoint: true,
      origin: "https://gateway.example.com",
      path: "/custom",
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://gw.corp.example/claude", {
        preserveEmptyEndpointForUrl: "https://gw.corp.example/claude",
        preserveProtocol: "anthropic",
      }),
    ).toEqual({
      baseUrl: "https://gw.corp.example",
      endpoint: "",
      explicitEndpoint: true,
      origin: "https://gw.corp.example",
      path: "/claude",
      protocol: "anthropic",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://gw.corp.example/responses-proxy", {
        preserveEmptyEndpointForUrl: "https://gw.corp.example/responses-proxy",
        preserveProtocol: "openai-responses",
      }),
    ).toEqual({
      baseUrl: "https://gw.corp.example",
      endpoint: "",
      explicitEndpoint: true,
      origin: "https://gw.corp.example",
      path: "/responses-proxy",
      protocol: "openai-responses",
      runtime: "pi",
    });

    // Saved empty endpoint whose path happens to end with /chat/completions must NOT be re-split.
    expect(
      parseByokFullUrl("https://gw.corp.example/v1/chat/completions", {
        preserveEmptyEndpointForUrl:
          "https://gw.corp.example/v1/chat/completions",
        preserveProtocol: "openai-chat",
        preserveSaved: {
          baseUrl: "https://gw.corp.example",
          endpoint: "",
          fullUrl: "https://gw.corp.example/v1/chat/completions",
          path: "/v1/chat/completions",
          protocol: "openai-chat",
        },
      }),
    ).toEqual({
      baseUrl: "https://gw.corp.example",
      endpoint: "",
      explicitEndpoint: true,
      origin: "https://gw.corp.example",
      path: "/v1/chat/completions",
      protocol: "openai-chat",
      runtime: "pi",
    });

    // Saved custom non-standard endpoint must be preserved verbatim when URL is unchanged.
    expect(
      parseByokFullUrl("https://gw.corp.example/api/custom-chat", {
        preserveProtocol: "openai-chat",
        preserveSaved: {
          baseUrl: "https://gw.corp.example",
          endpoint: "/custom-chat",
          fullUrl: "https://gw.corp.example/api/custom-chat",
          path: "/api",
          protocol: "openai-chat",
        },
      }),
    ).toEqual({
      baseUrl: "https://gw.corp.example",
      endpoint: "/custom-chat",
      explicitEndpoint: true,
      origin: "https://gw.corp.example",
      path: "/api",
      protocol: "openai-chat",
      runtime: "pi",
    });

    // Editing to a different URL ignores preserveSaved and parses normally.
    expect(
      parseByokFullUrl("https://other.example/v1/chat/completions", {
        preserveSaved: {
          baseUrl: "https://gw.corp.example",
          endpoint: "/custom-chat",
          fullUrl: "https://gw.corp.example/api/custom-chat",
          path: "/api",
          protocol: "openai-chat",
        },
      }),
    ).toEqual({
      baseUrl: "https://other.example",
      endpoint: "/chat/completions",
      explicitEndpoint: true,
      origin: "https://other.example",
      path: "/v1",
      protocol: "openai-chat",
      runtime: "pi",
    });
  });

  it("rejects malformed URLs, non-http schemes, credentials, queries, and hashes", () => {
    expect(parseByokFullUrl("")).toBeNull();
    expect(parseByokFullUrl("not-a-url")).toBeNull();
    expect(parseByokFullUrl("ftp://api.example.com/v1")).toBeNull();
    expect(parseByokFullUrl("https://user:pass@api.example.com/v1")).toBeNull();
    expect(parseByokFullUrl("https://api.example.com/v1?beta=1")).toBeNull();
    expect(parseByokFullUrl("https://api.example.com/v1#section")).toBeNull();
    expect(
      parseByokFullUrl("https://api.example.com/v1/chat completions"),
    ).toBeNull();
  });
});
