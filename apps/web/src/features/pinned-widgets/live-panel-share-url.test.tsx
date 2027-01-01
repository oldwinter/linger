import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { companionGardenUrlMessages } from "@/features/companion/companion-garden-url.messages";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { wikiGardenShareMessages } from "@/features/wiki/wiki-share-url.messages";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import companionGardenUrlZhCN from "@/i18n/locales/lingerx/companion-garden-url.zh-CN.json";
import wikiGardenShareZhCN from "@/i18n/locales/lingerx/wiki-garden-share.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LivePanelShareDialog } from "./live-panel-share-dialog";
import {
  buildSharedLivePanelUrl,
  sanitizeSharedLivePanelUrl,
  type LivePanelShare,
} from "./live-panels-api";
import type { PinnedWidget } from "./pinned-widgets-api";

function makeWidget(): PinnedWidget {
  return {
    created_at: "2026-12-20T09:00:00Z",
    id: "panel_url_sec",
    panel_kind: "live_panel",
    panel_spec: {
      blocks: [],
      subtitle: "Security test panel",
      template_kind: "briefing_dashboard",
      version: 1,
    },
    size_preset: "medium",
    tenant_id: "tenant-sec",
    title: "Security Pulse",
    updated_at: "2026-12-20T09:00:00Z",
    widget_kind: "live_panel",
  } as unknown as PinnedWidget;
}

function makeShare(overrides: Record<string, unknown>): LivePanelShare {
  return {
    allow_team_live_refresh: true,
    created_at: "2026-12-30T10:00:00Z",
    description: "",
    id: "sh_sec_1",
    share_token: "tok_fallback_001",
    share_url: "/s/panel/tok_fallback_001",
    title: "Security Pulse",
    updated_at: "2026-12-30T10:00:00Z",
    widget_id: "panel_url_sec",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetLanguageForTest();
});

describe("sanitizeSharedLivePanelUrl & buildSharedLivePanelUrl (#3508)", () => {
  it("accepts same-origin single-slash relative paths and explicit same-origin URLs in browser mode", () => {
    expect(
      sanitizeSharedLivePanelUrl(
        "/s/panel/demo-token",
        "https://app.linger.example",
      ),
    ).toBe("https://app.linger.example/s/panel/demo-token");
    expect(
      sanitizeSharedLivePanelUrl(
        "  /s/panel/demo-token?mode=live#section  ",
        "https://app.linger.example",
      ),
    ).toBe("https://app.linger.example/s/panel/demo-token?mode=live#section");
    expect(
      sanitizeSharedLivePanelUrl(
        "https://app.linger.example/s/panel/demo-token",
        "https://app.linger.example",
      ),
    ).toBe("https://app.linger.example/s/panel/demo-token");
    expect(
      sanitizeSharedLivePanelUrl(
        "http://127.0.0.1:4179/s/panel/demo-token",
        "http://127.0.0.1:4179",
      ),
    ).toBe("http://127.0.0.1:4179/s/panel/demo-token");
  });

  it.each([
    ["cross-origin http URL", "http://evil.example/phish"],
    ["cross-origin https URL", "https://evil.example/phish"],
    ["cross-origin port mismatch", "http://127.0.0.1:9999/s/panel/demo"],
    ["cross-origin scheme mismatch", "https://127.0.0.1:4179/s/panel/demo"],
    ["WHATWG triple-slash with @", "https:///@evil.example/phish"],
    ["WHATWG scheme without slashes", "https:evil.example/phish"],
    ["WHATWG single-slash authority", "https:/evil.example/phish"],
    ["WHATWG triple-slash authority", "https:///evil.example/phish"],
    ["WHATWG scheme with @", "https:@evil.example/phish"],
    ["WHATWG http triple-slash with @", "http:///@127.0.0.1:4179/s/panel/1"],
    ["WHATWG http single-slash", "http:/127.0.0.1:4179/s/panel/1"],
    ["credentialed cross-origin URL", "https://user:pass@evil.example/garden"],
    ["empty-userinfo cross-origin URL", "https://@evil.example/garden"],
    [
      "credentialed same-origin URL",
      "http://user:pass@127.0.0.1:4179/s/panel/1",
    ],
    ["empty-userinfo same-origin URL", "http://@127.0.0.1:4179/s/panel/1"],
    [
      "same-origin double-slash path",
      "http://127.0.0.1:4179//evil.example/phish",
    ],
    ["protocol-relative URL", "//evil.example/phish"],
    ["triple-slash protocol-relative URL", "///evil.example/phish"],
    ["dot-segment protocol-relative bypass", "/..//evil.example/phish"],
    [
      "nested dot-segment protocol-relative bypass",
      "/a/..//evil.example/phish",
    ],
    [
      "current-dir dot-segment protocol-relative bypass",
      "/.//evil.example/phish",
    ],
    ["backslash protocol-relative", "/\\evil.example/phish"],
    ["leading double backslash", "\\\\evil.example\\phish"],
    ["mixed slash backslash", "\\/evil.example/phish"],
    ["embedded backslash in path", "/s/panel/demo\\evil"],
    ["relative path without leading slash", "s/panel/demo-token"],
    ["javascript scheme", "javascript:alert(1)"],
    ["data URI", "data:text/html,<script>alert(1)</script>"],
    ["vbscript scheme", "vbscript:msgbox(1)"],
    ["blob URI", "blob:https://127.0.0.1:4179/123"],
    ["file URI", "file:///etc/passwd"],
    ["NUL control char", "\u0000/s/panel/demo"],
    ["tab control char", "/\t/evil.example"],
    ["newline control char", "/s/panel/demo\nHeader: evil"],
    ["DEL control char (0x7F)", "/s/panel/demo\u007f"],
    ["C1 control char lower bound (0x80)", "/s/panel/demo\u0080"],
    ["C1 control char NEL (0x85)", "/s/panel/demo\u0085"],
    ["C1 control char upper bound (0x9F)", "/s/panel/demo\u009f"],
    ["empty string", ""],
    ["whitespace only", "   "],
  ])("rejects unsafe share_url (%s)", (_label, payload) => {
    expect(sanitizeSharedLivePanelUrl(payload, "http://127.0.0.1:4179")).toBe(
      "",
    );
  });

  it("rejects non-string inputs and invalid explicit origins without throwing", () => {
    expect(sanitizeSharedLivePanelUrl(undefined)).toBe("");
    expect(sanitizeSharedLivePanelUrl(null)).toBe("");
    expect(sanitizeSharedLivePanelUrl(123)).toBe("");
    expect(sanitizeSharedLivePanelUrl({ nested: 1 })).toBe("");
    expect(sanitizeSharedLivePanelUrl(["/s/panel/1"])).toBe("");
    expect(
      sanitizeSharedLivePanelUrl("/s/panel/1", "javascript:alert(1)"),
    ).toBe("");
    expect(sanitizeSharedLivePanelUrl("/s/panel/1", "")).toBe("");
  });

  it("hardens SSR (window === undefined): rejects /..//evil.example/phish and full URLs while keeping clean relative paths", () => {
    vi.stubGlobal("window", undefined);

    expect(sanitizeSharedLivePanelUrl("/s/panel/demo-token")).toBe(
      "/s/panel/demo-token",
    );
    expect(
      sanitizeSharedLivePanelUrl("/s/panel/demo-token?mode=snapshot#top"),
    ).toBe("/s/panel/demo-token?mode=snapshot#top");
    expect(sanitizeSharedLivePanelUrl("/..//evil.example/phish")).toBe("");
    expect(sanitizeSharedLivePanelUrl("/a/..//evil.example/phish")).toBe("");
    expect(sanitizeSharedLivePanelUrl("/.//evil.example/phish")).toBe("");
    expect(sanitizeSharedLivePanelUrl("//evil.example/phish")).toBe("");
    expect(sanitizeSharedLivePanelUrl("https://evil.example/phish")).toBe("");
    expect(sanitizeSharedLivePanelUrl("https://linger.invalid/s/panel/1")).toBe(
      "",
    );
    expect(sanitizeSharedLivePanelUrl("https:///@evil.example/phish")).toBe("");
    expect(sanitizeSharedLivePanelUrl("/s/panel/tok\u0085")).toBe("");
  });

  it("fails closed in buildSharedLivePanelUrl for rejected share_url values instead of silently falling back to share_token", () => {
    expect(
      buildSharedLivePanelUrl(
        makeShare({ share_url: "https:///@evil.example/phish" }),
        "http://127.0.0.1:4179",
      ),
    ).toBe("");
    expect(
      buildSharedLivePanelUrl(
        makeShare({ share_url: "/..//evil.example/phish" }),
        "http://127.0.0.1:4179",
      ),
    ).toBe("");
    expect(
      buildSharedLivePanelUrl(
        makeShare({ share_url: { nested: 1 } }),
        "http://127.0.0.1:4179",
      ),
    ).toBe("");
    expect(
      buildSharedLivePanelUrl(
        makeShare({ share_url: "\u0085" }),
        "http://127.0.0.1:4179",
      ),
    ).toBe("");
    expect(
      buildSharedLivePanelUrl(
        makeShare({ share_url: "" }),
        "http://127.0.0.1:4179",
      ),
    ).toBe("http://127.0.0.1:4179/s/panel/tok_fallback_001");
  });
});

describe("LivePanelShareDialog URL sanitization UI (#3508)", () => {
  it("hides links/copy/code and renders localized notices when share_url and companion_public_url are unsafe", async () => {
    const runtime = createTestTeamHubRuntime();
    const widget = makeWidget();

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({
        share: makeShare({
          companion_public_url: "https://user:pass@evil.example/garden",
          share_url: "https:///@evil.example/phish",
        }),
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <MemoryRouter>
              <LivePanelShareDialog
                onClose={vi.fn()}
                open
                tenantId="tenant-sec"
                widget={widget}
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("live-panel-share-submit"));

    const freshCard = await screen.findByTestId("live-panel-fresh-share-link");
    expect(freshCard.querySelectorAll("a[href]")).toHaveLength(0);
    expect(freshCard.querySelectorAll("code")).toHaveLength(0);
    expect(
      within(freshCard).queryByRole("button", { name: /Copy link/i }),
    ).toBeNull();
    expect(
      within(freshCard).getByTestId("live-panel-unsafe-share-url-notice"),
    ).toHaveTextContent(wikiGardenShareMessages.unsafeSharePathNotice.source);
    expect(
      within(freshCard).getByTestId("live-panel-unsafe-companion-url-notice"),
    ).toHaveTextContent(
      companionGardenUrlMessages.unsafePublicUrlNotice.source,
    );
    expect(freshCard.textContent).not.toContain("evil.example");
  });

  it("renders localized zh-CN notices for blocked URLs and keeps benign share + companion URLs clickable", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const widget = makeWidget();
    let mode: "unsafe" | "benign" = "unsafe";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({
        share:
          mode === "unsafe"
            ? makeShare({
                companion_public_url: "http://evil.example/garden",
                share_url: "/..//evil.example/phish",
              })
            : makeShare({
                companion_public_url: "https://garden.lingerx.example/p/demo",
                share_token: "demo-token",
                share_url: "/s/panel/demo-token",
              }),
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <MemoryRouter>
              <LivePanelShareDialog
                onClose={vi.fn()}
                open
                tenantId="tenant-sec"
                widget={widget}
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("live-panel-share-submit"));
    const unsafeCard = await screen.findByTestId("live-panel-fresh-share-link");
    expect(unsafeCard.querySelectorAll("a[href]")).toHaveLength(0);
    expect(
      within(unsafeCard).getByTestId("live-panel-unsafe-share-url-notice"),
    ).toHaveTextContent(
      wikiGardenShareZhCN.wikiGardenShare.unsafeSharePathNotice,
    );
    expect(
      within(unsafeCard).getByTestId("live-panel-unsafe-companion-url-notice"),
    ).toHaveTextContent(
      companionGardenUrlZhCN.companionGardenUrl.unsafePublicUrlNotice,
    );

    mode = "benign";
    fireEvent.click(screen.getByTestId("live-panel-share-submit"));
    await screen.findByText(/\/s\/panel\/demo-token/);
    const benignCard = screen.getByTestId("live-panel-fresh-share-link");
    const anchors = [...benignCard.querySelectorAll("a[href]")];
    expect(anchors).toHaveLength(2);
    expect(anchors[0]?.getAttribute("href")).toContain("/s/panel/demo-token");
    expect(anchors[1]?.getAttribute("href")).toBe(
      "https://garden.lingerx.example/p/demo",
    );
    expect(
      within(benignCard).queryByTestId("live-panel-unsafe-share-url-notice"),
    ).toBeNull();
    expect(
      within(benignCard).queryByTestId(
        "live-panel-unsafe-companion-url-notice",
      ),
    ).toBeNull();
  });
});
