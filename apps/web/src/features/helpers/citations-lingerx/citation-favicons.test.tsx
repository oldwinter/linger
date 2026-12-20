import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import {
  clearCitationFaviconClientCacheForTest,
  normalizePublicFaviconHost,
  setCitationFaviconBridgeForTest,
  setCitationFaviconFetchForTest,
} from "@/features/teamhub/citation-favicons-client";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { resolveBuiltInBrandId } from "./citation-brand-icons";
import {
  deriveDomainInitial,
  selectMonogramPalette,
} from "./citation-favicon-badge";
import {
  CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY,
  readCitationFaviconAutoLoad,
  writeCitationFaviconAutoLoad,
} from "./citation-favicon-preference";
import { CitationFaviconSettings } from "./citation-favicon-settings";
import { CitationProvenancePopover } from "./citation-provenance-popover";

type InterfaceContextValue = Parameters<
  typeof InterfaceContext.Provider
>[0]["value"];

function makeInterfaceValue(simple: boolean): InterfaceContextValue {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    createRoom: () => undefined,
    direct: true,
    inChat: true,
    openActions: () => undefined,
    openSearch: () => undefined,
    openSettings: () => undefined,
    pending: 0,
    rooms: [],
    simple,
  } as unknown as InterfaceContextValue;
}

function makeMessage(raw_message: string, id = "msg_fav_1"): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Another Me",
      id: "actor_agent",
      kind: "agent",
      tenant_id: "tenant_1",
    },
    created_at: "2026-12-21T09:00:00Z",
    id,
    message_kind: "conversation",
    raw_message,
    room_id: "room_1",
    segments: [],
    tenant_id: "tenant_1",
  };
}

function renderWithProviders(
  ui: ReactNode,
  options: { readonly simple?: boolean; readonly airgap?: boolean } = {},
) {
  return render(
    <AirgapProvider
      initialState={{ available: true, enabled: options.airgap ?? false }}
    >
      <InterfaceContext.Provider
        value={makeInterfaceValue(options.simple ?? false)}
      >
        {ui}
      </InterfaceContext.Provider>
    </AirgapProvider>,
  );
}

beforeEach(() => {
  window.localStorage.removeItem(CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY);
  writeCitationFaviconAutoLoad(true);
  clearCitationFaviconClientCacheForTest();
});

afterEach(() => {
  clearCitationFaviconClientCacheForTest();
  window.localStorage.removeItem(CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY);
  vi.restoreAllMocks();
});

describe("Tier 1 built-in brand SVG icons", () => {
  it("resolves all required high-frequency sites and subdomains offline", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["github.com", "github"],
      ["oldwinter.github.io", "github"],
      ["notion.so", "notion"],
      ["team.notion.site", "notion"],
      ["linear.app", "linear"],
      ["slack.com", "slack"],
      ["discord.com", "discord"],
      ["feishu.cn", "feishu"],
      ["docs.larksuite.com", "feishu"],
      ["youtube.com", "youtube"],
      ["youtu.be", "youtube"],
      ["x.com", "x"],
      ["twitter.com", "x"],
      ["en.wikipedia.org", "wikipedia"],
      ["developer.mozilla.org", "mdn"],
      ["stackoverflow.com", "stackoverflow"],
      ["docs.google.com", "google"],
      ["anthropic.com", "anthropic"],
      ["claude.ai", "anthropic"],
      ["openai.com", "openai"],
      ["developers.cloudflare.com", "cloudflare"],
      ["vercel.com", "vercel"],
      ["developer.apple.com", "apple"],
      ["huggingface.co", "huggingface"],
      ["npmjs.com", "npm"],
      ["pypi.org", "pypi"],
      ["arxiv.org", "arxiv"],
      ["reddit.com", "reddit"],
      ["zhuanlan.zhihu.com", "zhihu"],
      ["bilibili.com", "bilibili"],
    ];

    for (const [host, expected] of cases) {
      expect(resolveBuiltInBrandId(host), host).toBe(expected);
    }
    expect(resolveBuiltInBrandId("vite.dev")).toBeNull();
    expect(resolveBuiltInBrandId("offline-lab.example.org")).toBeNull();
  });

  it("never invokes local-daemon fetch when built-in brand SVGs match, even when daemon bridge is live", async () => {
    const fetchSpy = vi.fn();
    setCitationFaviconBridgeForTest(async () => ({
      baseUrl: "http://127.0.0.1:49200",
      token: "daemon-tok",
    }));
    setCitationFaviconFetchForTest(fetchSpy);

    renderWithProviders(
      <CitationProvenancePopover
        message={makeMessage(
          "Review [PR #1865](https://github.com/oldwinter/linger/pull/1865) and [PR #532](https://github.com/oldwinter/linger/pull/532).",
        )}
      />,
    );

    const chips = document.querySelectorAll("[data-citation-chip-id]");
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveTextContent("PR #1865");
    expect(chips[1]).toHaveTextContent("PR #532");
    expect(
      chips[0]?.querySelector('[data-favicon-tier="builtin"]'),
    ).toHaveAttribute("data-favicon-brand", "github");
    expect(
      chips[1]?.querySelector('[data-favicon-tier="builtin"]'),
    ).toHaveAttribute("data-favicon-brand", "github");

    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("Tier 2 local-daemon domain-only proxy and Tier 3 monogram fallback", () => {
  it("validates public hosts strictly on the client before sending requests", () => {
    expect(normalizePublicFaviconHost("Vite.DEV.")).toBe("vite.dev");
    expect(normalizePublicFaviconHost("127.0.0.1")).toBeNull();
    expect(normalizePublicFaviconHost("localhost")).toBeNull();
    expect(normalizePublicFaviconHost("printer.local")).toBeNull();
    expect(normalizePublicFaviconHost("service.internal")).toBeNull();
    expect(normalizePublicFaviconHost("example.com:8443")).toBeNull();
    expect(normalizePublicFaviconHost("user@example.com")).toBeNull();
    expect(normalizePublicFaviconHost("example.com/secret")).toBeNull();
  });

  it("loads raster favicons by domain only with Bearer header and deduplicates same-host requests", async () => {
    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:http://127.0.0.1/vite-icon");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const fetchSpy = vi.fn(async () => {
      const png = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      return new Response(png, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "X-Citation-Favicon-Status": "fetched",
        },
      });
    });

    setCitationFaviconBridgeForTest(async () => ({
      baseUrl: "http://127.0.0.1:49200",
      token: "secret-bearer-token",
    }));
    setCitationFaviconFetchForTest(fetchSpy);

    renderWithProviders(
      <CitationProvenancePopover
        message={makeMessage(
          "Read [Vite Guide](https://vite.dev/guide/migration?secret=1#hash) and [Vite Config](https://vite.dev/config/server).",
        )}
      />,
    );

    await waitFor(() => {
      expect(
        document.querySelectorAll('[data-favicon-tier="proxy"] img'),
      ).toHaveLength(2);
    });

    // Deduplicated to 1 domain-only request with Bearer header and zero path/query/token in URL.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(calledUrl).toBe(
      "http://127.0.0.1:49200/v0/citation-favicons?host=vite.dev",
    );
    expect(calledUrl).not.toContain("migration");
    expect(calledUrl).not.toContain("secret");
    expect(calledUrl).not.toContain("token=");
    expect((calledInit.headers as Record<string, string>).Authorization).toBe(
      "Bearer secret-bearer-token",
    );
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects remote SVG responses and silently falls back to deterministic Town monogram badges", async () => {
    const fetchSpy = vi.fn(async () => {
      return new Response("<svg><script>alert(1)</script></svg>", {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      });
    });
    setCitationFaviconBridgeForTest(async () => ({
      baseUrl: "http://127.0.0.1:49200",
      token: "daemon-tok",
    }));
    setCitationFaviconFetchForTest(fetchSpy);

    renderWithProviders(
      <CitationProvenancePopover
        message={makeMessage("See https://svg-site.example.org/docs.")}
      />,
    );

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    expect(document.querySelectorAll("img")).toHaveLength(0);
    const badge = document.querySelector('[data-favicon-tier="monogram"]');
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent("S");
    expect(selectMonogramPalette("svg-site.example.org")).toBe(
      selectMonogramPalette("WWW.SVG-SITE.EXAMPLE.ORG"),
    );
    expect(deriveDomainInitial("www.example.org")).toBe("E");
  });

  it("handles Flight Mode 204 airgap_uncached silently and retries once Flight Mode is turned off", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue(
      "blob:http://127.0.0.1/recovered",
    );
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    let offline = true;
    const fetchSpy = vi.fn(async () => {
      if (offline) {
        return new Response(null, {
          status: 204,
          headers: { "X-Citation-Favicon-Status": "airgap_uncached" },
        });
      }
      return new Response(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        {
          status: 200,
          headers: { "Content-Type": "image/png" },
        },
      );
    });
    setCitationFaviconBridgeForTest(async () => ({
      baseUrl: "http://127.0.0.1:49200",
      token: "daemon-tok",
    }));
    setCitationFaviconFetchForTest(fetchSpy);

    const msg = makeMessage("Check https://offline-docs.example.org/guide.");
    const { rerender } = renderWithProviders(
      <CitationProvenancePopover message={msg} />,
      { airgap: true },
    );

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(
      document.querySelector('[data-favicon-tier="monogram"]'),
    ).not.toBeNull();

    // Disable Flight Mode -> airgap_uncached was NOT negative-cached, so it now fetches cleanly.
    offline = false;
    rerender(
      <AirgapProvider
        initialState={{ available: true, enabled: false }}
        key="airgap-off"
      >
        <InterfaceContext.Provider value={makeInterfaceValue(false)}>
          <CitationProvenancePopover message={msg} />
        </InterfaceContext.Provider>
      </AirgapProvider>,
    );

    await waitFor(() => {
      expect(
        document.querySelector('[data-favicon-tier="proxy"] img'),
      ).not.toBeNull();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("respects the privacy setting switch: disabling auto-load prevents daemon requests while keeping Tier 1 SVGs", async () => {
    const fetchSpy = vi.fn();
    setCitationFaviconBridgeForTest(async () => ({
      baseUrl: "http://127.0.0.1:49200",
      token: "daemon-tok",
    }));
    setCitationFaviconFetchForTest(fetchSpy);

    renderWithProviders(
      <div>
        <CitationFaviconSettings />
        <CitationProvenancePopover
          message={makeMessage(
            "Check [PR #1865](https://github.com/oldwinter/linger/pull/1865) and https://private-blog.example.org/post.",
          )}
        />
      </div>,
    );

    const toggle = screen.getByTestId("citation-favicon-auto-load-toggle");
    expect(toggle).toHaveAttribute("role", "switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(readCitationFaviconAutoLoad()).toBe(true);

    // Wait for initial enabled fetch of private-blog.example.org to settle.
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    // Turn off auto-load and verify persistence + 0 fetches for newly rendered non-builtin domain.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(readCitationFaviconAutoLoad()).toBe(false);
    expect(
      window.localStorage.getItem(CITATION_FAVICON_AUTO_LOAD_STORAGE_KEY),
    ).toBe("false");

    fetchSpy.mockClear();
    renderWithProviders(
      <CitationProvenancePopover
        message={makeMessage(
          "Also [PR #532](https://github.com/oldwinter/linger/pull/532) and https://another-site.example.org/doc.",
          "msg_fav_2",
        )}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      document.querySelectorAll('[data-favicon-brand="github"]').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("shows Flight Mode indicator inside CitationFaviconSettings when air-gapped", () => {
    renderWithProviders(<CitationFaviconSettings />, { airgap: true });
    expect(
      screen.getByTestId("citation-favicon-settings-airgap-pill"),
    ).toBeVisible();
  });

  it("shows built-in icon and distinctive short title in Simple Mode primary pill", () => {
    renderWithProviders(
      <CitationProvenancePopover
        message={makeMessage(
          "Review [PR #1865](https://github.com/oldwinter/linger/pull/1865) and [PR #532](https://github.com/oldwinter/linger/pull/532).",
        )}
      />,
      { simple: true },
    );

    const pill = screen.getByTestId("citations-toggle-pill");
    expect(pill).toHaveTextContent("2 sources");
    expect(pill).toHaveTextContent("PR #1865");
    expect(pill.querySelector('[data-favicon-brand="github"]')).not.toBeNull();
  });
});
