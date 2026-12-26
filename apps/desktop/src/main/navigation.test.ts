import { describe, expect, it } from "vitest";

import {
  HTML_FRAGMENT_FRAME_PREFIX,
  allowAppSchemeRequest,
  allowDefaultSessionRequest,
  allowSubframeNavigation,
  framableHeaders,
  refusesFraming,
  navigationDecision,
  parseServerUrl,
  permissionAllowed,
  sameOrigin,
  sanitizeExternalHttpUrl,
  isAboutSrcdocUrl,
  isSafeSubframeUrl,
  isSandboxedFragmentFrame,
  isLocalNetworkHost,
  serverSwitch,
  windowLoadDecision,
  isVoiceIslandFrameName,
  isVoiceIslandInsetFrameName,
  voiceWindowRequest,
} from "./navigation.js";

const server = "https://linger.example.com";

describe("serverSwitch", () => {
  const local = "http://localhost:3000";
  const moved = "http://localhost:3001";

  it("follows the same server to its new origin without changing servers", () => {
    expect(serverSwitch(local, moved, local)).toEqual({
      moved: true,
      changed: false,
    });
  });

  it("changes servers when the app pointed at another one", () => {
    expect(serverSwitch(server, moved, local)).toEqual({
      moved: true,
      changed: true,
    });
    expect(serverSwitch(local, server)).toEqual({
      moved: false,
      changed: true,
    });
  });

  it("changes no server when the origin stays", () => {
    expect(serverSwitch(local, local)).toEqual({
      moved: false,
      changed: false,
    });
    expect(serverSwitch(local, local, local)).toEqual({
      moved: false,
      changed: false,
    });
    // A retry after the move already followed it.
    expect(serverSwitch(moved, moved, local)).toEqual({
      moved: true,
      changed: false,
    });
  });
});

describe("window policy", () => {
  it("keeps navigation on the server origin", () => {
    expect(navigationDecision(`${server}/rooms/1`, server)).toBe("allow");
    expect(
      navigationDecision(
        "app://offline/connect?server=x",
        server,
        "app://offline/",
      ),
    ).toBe("allow");
    expect(navigationDecision("https://evil.example.com/", server)).toBe(
      "external",
    );
    expect(navigationDecision("https://linger.example.com:8443/", server)).toBe(
      "external",
    );
    expect(navigationDecision("file:///etc/passwd", server)).toBe("deny");
    expect(navigationDecision(`${server}/`, undefined)).toBe("external");
  });

  it("keeps the server's pages away from the app pages", () => {
    const evil = "app://offline/connect?server=https://evil.example.com";
    expect(navigationDecision(evil, server, `${server}/rooms/1`)).toBe("deny");
    expect(navigationDecision(evil, server)).toBe("deny");
  });

  it("grants only notifications, clipboard-sanitized-write, fullscreen, and audio to the server origin", () => {
    const from = { requestingUrl: `${server}/rooms` };
    expect(permissionAllowed("notifications", from, server)).toBe(true);
    expect(permissionAllowed("clipboard-sanitized-write", from, server)).toBe(
      true,
    );
    expect(permissionAllowed("fullscreen", from, server)).toBe(true);
    expect(
      permissionAllowed(
        "fullscreen",
        { requestingUrl: "https://evil.example.com/" },
        server,
      ),
    ).toBe(false);
    expect(permissionAllowed("fullscreen", from, undefined)).toBe(false);
    expect(
      permissionAllowed(
        "clipboard-sanitized-write",
        { requestingUrl: "https://evil.example.com/" },
        server,
      ),
    ).toBe(false);
    expect(
      permissionAllowed("media", { ...from, mediaTypes: ["audio"] }, server),
    ).toBe(true);
    expect(
      permissionAllowed(
        "media",
        { ...from, mediaTypes: ["audio", "video"] },
        server,
      ),
    ).toBe(false);
    expect(permissionAllowed("geolocation", from, server)).toBe(false);
    expect(
      permissionAllowed(
        "notifications",
        { requestingUrl: "https://evil.example.com/" },
        server,
      ),
    ).toBe(false);
  });

  it("grants only clipboard-sanitized-write to app://offline", () => {
    expect(
      permissionAllowed(
        "clipboard-sanitized-write",
        { requestingUrl: "app://offline/?failed=boom" },
        server,
      ),
    ).toBe(true);
    expect(
      permissionAllowed(
        "clipboard-sanitized-write",
        { requestingUrl: "app://offline" },
        undefined,
      ),
    ).toBe(true);
    expect(
      permissionAllowed(
        "clipboard-sanitized-write",
        { requestingUrl: "app://shell/titlebar" },
        server,
      ),
    ).toBe(false);
    expect(
      permissionAllowed(
        "clipboard-sanitized-write",
        { requestingUrl: "app://offline.evil.com/" },
        server,
      ),
    ).toBe(false);
    expect(
      permissionAllowed(
        "clipboard-sanitized-write",
        { requestingUrl: "foo://bar" },
        server,
      ),
    ).toBe(false);
    expect(
      permissionAllowed(
        "notifications",
        { requestingUrl: "app://offline/?failed=boom" },
        server,
      ),
    ).toBe(false);
    expect(
      permissionAllowed(
        "fullscreen",
        { requestingUrl: "app://offline/?failed=boom" },
        server,
      ),
    ).toBe(false);
    expect(
      permissionAllowed(
        "media",
        { requestingUrl: "app://offline/?failed=boom", mediaTypes: ["audio"] },
        server,
      ),
    ).toBe(false);
  });

  it("accepts only plain http(s) server addresses", () => {
    expect(parseServerUrl(" https://linger.example.com/path ")).toBe(server);
    expect(parseServerUrl("javascript:alert(1)")).toBeUndefined();
    expect(
      parseServerUrl("https://user:pw@linger.example.com"),
    ).toBeUndefined();
  });

  it("accepts plain http only on loopback, private networks, and Tailscale overlay hosts", () => {
    expect(parseServerUrl("http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000",
    );
    expect(parseServerUrl("http://192.168.1.20:3000")).toBe(
      "http://192.168.1.20:3000",
    );
    expect(parseServerUrl("http://100.64.12.34:48220")).toBe(
      "http://100.64.12.34:48220",
    );
    expect(parseServerUrl("http://[fd7a:115c:a1e0::1]:48220")).toBe(
      "http://[fd7a:115c:a1e0::1]:48220",
    );
    expect(parseServerUrl("http://mac-mini.tail1234.ts.net:48220")).toBe(
      "http://mac-mini.tail1234.ts.net:48220",
    );
    expect(parseServerUrl("http://mac-mini.local:48220")).toBe(
      "http://mac-mini.local:48220",
    );
    expect(parseServerUrl("http://.local:48220")).toBeUndefined();
    expect(parseServerUrl("http://100.63.0.1:48220")).toBeUndefined();
    expect(parseServerUrl("http://ts.net:48220")).toBeUndefined();
    expect(parseServerUrl("http://onlyone.ts.net:48220")).toBeUndefined();
    expect(parseServerUrl("http://linger.example.com")).toBeUndefined();
    expect(parseServerUrl("http://127.0.0.1:3000/\r\n")).toBeUndefined();
  });

  it("never treats opaque origins or control characters as same-origin", () => {
    expect(sameOrigin("javascript:alert(1)", "file:///etc/passwd")).toBe(false);
    expect(sameOrigin("data:text/html,a", "about:blank")).toBe(false);
    expect(sameOrigin("https://linger.example.com\n", server)).toBe(false);
    expect(sameOrigin(`${server}/a`, `${server}/b`)).toBe(true);
  });

  it("denies navigation URLs containing credentials, control chars, or spoofed offline hosts", () => {
    expect(
      navigationDecision("https://user:pass@linger.example.com/", server),
    ).toBe("deny");
    expect(
      navigationDecision("https://user:pass@evil.example.com/", server),
    ).toBe("deny");
    expect(navigationDecision("https://evil.example.com/\r\n", server)).toBe(
      "deny",
    );
    expect(navigationDecision("vbscript:msgbox(1)", server)).toBe("deny");
    expect(
      navigationDecision(
        "app://offline.evil.com/connect",
        server,
        "app://offline/",
      ),
    ).toBe("deny");
  });

  it("sanitizes external HTTP(S) URLs and guards subframe URLs", () => {
    expect(sanitizeExternalHttpUrl("https://example.com/a?b=1")).toBe(
      "https://example.com/a?b=1",
    );
    expect(sanitizeExternalHttpUrl("file:///etc/passwd")).toBeUndefined();
    expect(sanitizeExternalHttpUrl("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeExternalHttpUrl("vbscript:msgbox(1)")).toBeUndefined();
    expect(sanitizeExternalHttpUrl("data:text/html,hi")).toBeUndefined();
    expect(
      sanitizeExternalHttpUrl("https://user:pw@example.com/"),
    ).toBeUndefined();
    expect(
      sanitizeExternalHttpUrl("https://example.com/\x00evil"),
    ).toBeUndefined();

    expect(isSafeSubframeUrl("https://cdn.example.com/embed")).toBe(true);
    expect(isSafeSubframeUrl("about:blank")).toBe(true);
    expect(isSafeSubframeUrl("about:srcdoc")).toBe(true);
    expect(isSafeSubframeUrl("blob:https://example.com/123")).toBe(true);
    expect(isSafeSubframeUrl("app://offline/reset")).toBe(false);
    expect(isSafeSubframeUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeSubframeUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeSubframeUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeSubframeUrl("blob:file:///etc/passwd")).toBe(false);
    expect(isSafeSubframeUrl("https://example.com/\r\n")).toBe(false);
  });

  it("blocks non-app:// origins from requesting app:// URLs while allowing main-process and same-origin app:// requests", () => {
    // Browser-initiated mainFrame loadURL() to app://offline/ or app://shell/titlebar.
    expect(
      allowAppSchemeRequest({
        url: "app://offline/?failed=boom",
        resourceType: "mainFrame",
        referrer: "",
      }),
    ).toBe(true);
    expect(
      allowAppSchemeRequest({
        url: "app://shell/titlebar",
        resourceType: "mainFrame",
        referrer: "",
      }),
    ).toBe(true);

    // Same-origin subresource and navigation requests from app://offline.
    expect(
      allowAppSchemeRequest({
        url: "app://offline/logo.png",
        resourceType: "image",
        initiatorOrigin: "app://offline",
        referrer: "app://offline/",
      }),
    ).toBe(true);
    expect(
      allowAppSchemeRequest({
        url: "app://offline/connect",
        resourceType: "mainFrame",
        initiatorOrigin: "app://offline",
        referrer: "app://offline/",
      }),
    ).toBe(true);

    // Cross-origin http(s), opaque ("null" sandboxed chat card), file, and cross-host app:// requests are denied.
    expect(
      allowAppSchemeRequest({
        url: "app://offline/connect?server=https://evil.example.com",
        resourceType: "image",
        initiatorOrigin: "https://linger.example.com",
        referrer: "https://linger.example.com/rooms/1",
      }),
    ).toBe(false);
    expect(
      allowAppSchemeRequest({
        url: "app://offline/reset",
        resourceType: "xhr",
        initiatorOrigin: "null",
        referrer: "",
      }),
    ).toBe(false);
    expect(
      allowAppSchemeRequest({
        url: "app://offline/reset",
        resourceType: "subFrame",
        initiatorOrigin: "app://offline",
        referrer: "app://offline/",
      }),
    ).toBe(false);
    expect(
      allowAppSchemeRequest({
        url: "app://offline/reset",
        resourceType: "mainFrame",
        initiatorOrigin: "app://shell",
        referrer: "app://shell/titlebar",
      }),
    ).toBe(false);
    expect(
      allowAppSchemeRequest({
        url: "app://offline/logo.png",
        resourceType: "image",
        referrer: "",
      }),
    ).toBe(false);
  });

  it("blocks about:srcdoc and Chat Card fragment iframes from navigating or issuing outbound network requests (#610)", () => {
    const fragmentName = `${HTML_FRAGMENT_FRAME_PREFIX}card-1`;
    expect(isSandboxedFragmentFrame({ url: "about:srcdoc" })).toBe(true);
    expect(isSandboxedFragmentFrame({ name: fragmentName })).toBe(true);
    expect(
      isSandboxedFragmentFrame({
        url: "https://docs.example.com/page",
        name: "linger-url-preview:1",
      }),
    ).toBe(false);

    // Self-navigation escape from about:srcdoc (e.g. window.location.replace) is strictly blocked.
    for (const target of [
      "http://127.0.0.1:45251/__exfil/5-js-location-escape?leak=secret",
      "https://evil.example.com/steal",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://linger.example.com/uuid",
      "app://offline/reset",
      "file:///etc/passwd",
    ]) {
      expect(
        allowSubframeNavigation({
          url: target,
          frameUrl: "about:srcdoc",
        }),
      ).toBe(false);
      expect(
        allowSubframeNavigation({
          url: target,
          frameName: fragmentName,
        }),
      ).toBe(false);
      expect(
        allowSubframeNavigation({
          url: target,
          frameUrl: "https://docs.example.com",
          initiatorUrl: "about:srcdoc",
        }),
      ).toBe(false);
    }

    // Initial srcdoc load and clearing to about:blank stay allowed.
    expect(
      allowSubframeNavigation({
        url: "about:srcdoc",
        frameUrl: "about:srcdoc",
      }),
    ).toBe(true);
    expect(
      allowSubframeNavigation({
        url: "about:blank",
        frameUrl: "about:srcdoc",
      }),
    ).toBe(true);
    // Normal link preview subframes keep navigating to https/http pages.
    expect(
      allowSubframeNavigation({
        url: "https://docs.example.com/guide",
        frameUrl: "https://docs.example.com/",
        frameName: "linger-url-preview:1",
      }),
    ).toBe(true);

    // Default session webRequest guard cancels outbound navigation and subresource egress from srcdoc/fragment frames.
    expect(
      allowDefaultSessionRequest({
        url: "http://127.0.0.1:45251/__exfil/5-js-location-escape",
        resourceType: "subFrame",
        frameUrl: "about:srcdoc",
        serverUrl: server,
      }),
    ).toBe(false);
    expect(
      allowDefaultSessionRequest({
        url: `${server}/api/secret`,
        resourceType: "xhr",
        frameUrl: "about:srcdoc",
        frameName: fragmentName,
        serverUrl: server,
      }),
    ).toBe(false);
    expect(
      allowDefaultSessionRequest({
        url: "https://evil.example.com/pixel.png",
        resourceType: "image",
        frameUrl: "about:srcdoc",
        serverUrl: server,
      }),
    ).toBe(false);
    // Data/blob images inside Chat Cards and same-origin dev module scripts in generic srcdoc previews stay allowed.
    expect(
      allowDefaultSessionRequest({
        url: "data:image/png;base64,AAAA",
        resourceType: "image",
        frameUrl: "about:srcdoc",
        frameName: fragmentName,
        serverUrl: server,
      }),
    ).toBe(true);
    expect(
      allowDefaultSessionRequest({
        url: `${server}/src/features/rooms/files/office-preview-frame.ts`,
        resourceType: "script",
        frameUrl: "about:srcdoc",
        serverUrl: server,
      }),
    ).toBe(true);
    // Regular app/main-frame requests remain unaffected.
    expect(
      allowDefaultSessionRequest({
        url: `${server}/rooms/1`,
        resourceType: "mainFrame",
        frameUrl: `${server}/`,
        serverUrl: server,
      }),
    ).toBe(true);
  });

  it("keeps about:srcdoc sandbox enforced when #fragment or ?query is appended (#2605)", () => {
    for (const variant of [
      "about:srcdoc#x",
      "about:srcdoc?a=1",
      "about:srcdoc?a=1#section",
      "ABOUT:SRCDOC#frag",
      "  about:srcdoc#trimmed  ",
    ]) {
      expect(isAboutSrcdocUrl(variant), variant).toBe(true);
      expect(isSandboxedFragmentFrame({ url: variant }), variant).toBe(true);
      expect(
        allowSubframeNavigation({
          url: "https://evil.example/steal",
          frameUrl: variant,
          initiatorUrl: variant,
        }),
        variant,
      ).toBe(false);
      expect(
        allowDefaultSessionRequest({
          url: "https://evil.example/exfil",
          resourceType: "xhr",
          frameUrl: variant,
          serverUrl: server,
        }),
        variant,
      ).toBe(false);
      expect(
        allowDefaultSessionRequest({
          url: "https://evil.example/steal",
          resourceType: "subFrame",
          frameUrl: variant,
          serverUrl: server,
        }),
        variant,
      ).toBe(false);
    }

    // In-page hash navigation inside about:srcdoc stays allowed while remaining caged.
    expect(
      allowSubframeNavigation({
        url: "about:srcdoc#section-2",
        frameUrl: "about:srcdoc",
      }),
    ).toBe(true);
    expect(
      allowSubframeNavigation({
        url: "about:blank#reset",
        frameUrl: "about:srcdoc#x",
      }),
    ).toBe(true);

    // Non-srcdoc about URLs are not misclassified.
    expect(isAboutSrcdocUrl("about:blank")).toBe(false);
    expect(isAboutSrcdocUrl("about://srcdoc")).toBe(false);
    expect(isAboutSrcdocUrl("about:srcdoc/extra")).toBe(false);
  });
});

describe("framableHeaders", () => {
  it("drops the rules that refuse frames and keeps the rest", () => {
    expect(
      framableHeaders({
        "X-Frame-Options": ["SAMEORIGIN"],
        "Content-Security-Policy": [
          "default-src 'self'; frame-ancestors 'self'; img-src *",
          "frame-ancestors 'none'",
        ],
        "Content-Type": ["text/html"],
      }),
    ).toEqual({
      "Content-Security-Policy": ["default-src 'self'; img-src *"],
      "Content-Type": ["text/html"],
    });
  });
});

describe("refusesFraming", () => {
  it("reads X-Frame-Options and lets CSP frame-ancestors override it", () => {
    const refuses = (headers: Record<string, string[]>) =>
      refusesFraming(headers, "https:");
    expect(refuses({ "X-Frame-Options": ["SAMEORIGIN"] })).toBe(true);
    expect(refuses({ "x-frame-options": ["deny"] })).toBe(true);
    expect(refuses({ "X-Frame-Options": ["ALLOWALL"] })).toBe(false);
    expect(
      refuses({
        "Content-Security-Policy": [
          "default-src 'self'; frame-ancestors 'self'",
        ],
      }),
    ).toBe(true);
    expect(
      refuses({
        "X-Frame-Options": ["DENY"],
        "Content-Security-Policy": ["frame-ancestors *"],
      }),
    ).toBe(false);
    expect(
      refuses({
        "Content-Security-Policy": [
          "frame-ancestors *",
          "frame-ancestors 'none'",
        ],
      }),
    ).toBe(true);
    expect(
      refuses({
        "Content-Security-Policy": ["default-src 'self'"],
        "Content-Type": ["text/html"],
      }),
    ).toBe(false);
  });

  it("lets a scheme source allow an app served over that scheme", () => {
    const policy = (sources: string) => ({
      "Content-Security-Policy": [`frame-ancestors ${sources}`],
    });
    expect(refusesFraming(policy("https:"), "https:")).toBe(false);
    expect(refusesFraming(policy("http:"), "https:")).toBe(false);
    expect(refusesFraming(policy("http:"), "http:")).toBe(false);
    expect(refusesFraming(policy("https:"), "http:")).toBe(true);
    expect(refusesFraming(policy("https://example.com"), "https:")).toBe(true);
  });
});

describe("windowLoadDecision", () => {
  const local = "http://localhost:3000";
  const moved = "http://localhost:3001";

  it("loads on initial boot and skips duplicate hot-start loads", () => {
    expect(
      windowLoadDecision(
        { showingShellPage: "none", loadFailed: false },
        local,
        local,
        { reason: "boot" },
      ),
    ).toEqual({ action: "load", targetUrl: local, reason: "boot" });

    expect(
      windowLoadDecision(
        {
          pendingTargetOrigin: local,
          showingShellPage: "none",
          loadFailed: false,
        },
        local,
        local,
        { reason: "local_ready" },
      ),
    ).toEqual({ action: "noop", reason: "local_ready" });

    expect(
      windowLoadDecision(
        {
          currentUrl: `${local}/rooms/1`,
          showingShellPage: "none",
          loadFailed: false,
        },
        local,
        local,
        { reason: "resume_ready" },
      ),
    ).toEqual({ action: "noop", reason: "resume_ready" });
  });

  it("reloads when recovering from a shell page, failure, or explicit retry", () => {
    expect(
      windowLoadDecision(
        {
          currentUrl: "app://offline/?starting=1",
          showingShellPage: "starting",
          loadFailed: false,
        },
        local,
        local,
        { reason: "resume_ready" },
      ),
    ).toEqual({ action: "load", targetUrl: local, reason: "resume_ready" });

    expect(
      windowLoadDecision(
        {
          currentUrl: `${local}/`,
          showingShellPage: "none",
          loadFailed: true,
        },
        local,
        local,
        { reason: "resume_ready" },
      ),
    ).toEqual({ action: "load", targetUrl: local, reason: "resume_ready" });

    expect(
      windowLoadDecision(
        {
          currentUrl: `${local}/`,
          showingShellPage: "none",
          loadFailed: false,
        },
        local,
        local,
        { reason: "retry" },
      ),
    ).toEqual({ action: "load", targetUrl: local, reason: "retry" });

    expect(
      windowLoadDecision(
        {
          currentUrl: `${local}/rooms/1`,
          showingShellPage: "none",
          loadFailed: false,
        },
        local,
        local,
        { reason: "resume_revived" },
      ),
    ).toEqual({ action: "load", targetUrl: local, reason: "resume_revived" });
  });

  it("reloads on port move and keeps a user-selected remote server", () => {
    expect(
      windowLoadDecision(
        {
          currentUrl: `${local}/`,
          showingShellPage: "none",
          loadFailed: false,
        },
        local,
        moved,
        { movedFrom: local, reason: "port_moved" },
      ),
    ).toEqual({ action: "load", targetUrl: moved, reason: "port_moved" });

    expect(
      windowLoadDecision(
        {
          currentUrl: `${server}/`,
          showingShellPage: "none",
          loadFailed: false,
        },
        server,
        moved,
        { movedFrom: local, reason: "resume_ready" },
      ),
    ).toEqual({ action: "noop", reason: "resume_ready" });

    expect(
      windowLoadDecision(
        {
          currentUrl: `${server}/`,
          showingShellPage: "none",
          loadFailed: false,
        },
        server,
        local,
        { reason: "resume_revived" },
      ),
    ).toEqual({ action: "noop", reason: "resume_revived" });

    expect(
      windowLoadDecision(
        {
          currentUrl: `${local}/`,
          showingShellPage: "none",
          loadFailed: false,
        },
        local,
        server,
        { reason: "server_changed" },
      ),
    ).toEqual({ action: "load", targetUrl: server, reason: "server_changed" });
  });

  it("rejects invalid origins as noop", () => {
    expect(
      windowLoadDecision(
        { showingShellPage: "none", loadFailed: false },
        local,
        "javascript:alert(1)",
        { reason: "server_changed" },
      ),
    ).toEqual({ action: "noop", reason: "server_changed" });
  });
});

describe("voiceWindowRequest", () => {
  const page = `${server}/t/1/rooms/2/chat`;
  const open = { url: "about:blank", frameName: "linger-voice-window-3" };

  it("allows the server's page to open its empty voice window", () => {
    expect(voiceWindowRequest(open, server, page)).toBe(true);
    expect(
      voiceWindowRequest(
        { url: "about:blank", frameName: "linger-voice-window-island-1" },
        server,
        page,
      ),
    ).toBe(true);
    expect(
      voiceWindowRequest(
        {
          url: "about:blank",
          frameName: "linger-voice-window-island-inset-1",
        },
        server,
        page,
      ),
    ).toBe(true);
    expect(isVoiceIslandFrameName("linger-voice-window-island-1")).toBe(true);
    expect(isVoiceIslandFrameName("linger-voice-window-island-inset-1")).toBe(
      true,
    );
    expect(isVoiceIslandInsetFrameName("linger-voice-window-island-1")).toBe(
      false,
    );
    expect(
      isVoiceIslandInsetFrameName("linger-voice-window-island-inset-1"),
    ).toBe(true);
    expect(isVoiceIslandFrameName("linger-voice-window-3")).toBe(false);
  });

  it("denies any other window the page opens", () => {
    expect(
      voiceWindowRequest({ ...open, frameName: "popup" }, server, page),
    ).toBe(false);
    expect(
      voiceWindowRequest(
        { url: "https://evil.example.com/", frameName: open.frameName },
        server,
        page,
      ),
    ).toBe(false);
  });

  it("denies a page that is not the server's", () => {
    expect(voiceWindowRequest(open, server, "app://offline/")).toBe(false);
    expect(voiceWindowRequest(open, server, "https://evil.example.com/")).toBe(
      false,
    );
    expect(voiceWindowRequest(open, undefined, page)).toBe(false);
  });
});

describe("isLocalNetworkHost and parseServerUrl IPv6 ULA guards (#733)", () => {
  it("rejects short non-ULA IPv6 addresses such as fc::1 and fd::1 over plain http", () => {
    expect(isLocalNetworkHost("fc::1")).toBe(false);
    expect(isLocalNetworkHost("fd::1")).toBe(false);
    expect(isLocalNetworkHost("fe8::1")).toBe(false);
    expect(isLocalNetworkHost("fc00::1")).toBe(true);
    expect(isLocalNetworkHost("fd12:3456::1")).toBe(true);
    expect(isLocalNetworkHost("fe80::1")).toBe(true);

    expect(parseServerUrl("http://[fc::1]:8080")).toBeUndefined();
    expect(parseServerUrl("http://[fd::1]:8080")).toBeUndefined();
    expect(parseServerUrl("http://[fe8::1]:8080")).toBeUndefined();
    expect(parseServerUrl("http://[fd7a:115c:a1e0::1]:48220")).toBe(
      "http://[fd7a:115c:a1e0::1]:48220",
    );
  });
});
