import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import {
  setAtlasVideosFetchForTest,
  type AtlasVideosBridgeConfig,
} from "@/features/teamhub/atlas-videos-client";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/atlas-release-videos.zh-CN.json";

import { AtlasReleaseTheaterModal } from "./atlas-release-theater-modal";
import { EvolutionAtlasPage } from "./evolution-atlas-page";
import {
  ATLAS_RELEASE_VIDEOS,
  ATLAS_RELEASE_VIDEOS_MANIFEST,
  READY_ATLAS_RELEASE_VIDEOS,
  formatCacheBytes,
  formatReleaseDuration,
  normalizeAtlasVideoBaseUrl,
  resolveAtlasReleaseVideo,
} from "./evolution-release-videos";
import { getReleaseVideoMessages } from "./evolution-release-videos.messages";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);

function renderAtlas() {
  return render(
    <MemoryRouter initialEntries={["/t/ten_1/evolution"]}>
      <ExperimentalFeaturesProvider accountId="acc_1">
        <Routes>
          <Route
            element={<EvolutionAtlasPage />}
            path="/t/:tenantId/evolution"
          />
        </Routes>
      </ExperimentalFeaturesProvider>
    </MemoryRouter>,
  );
}

describe("evolution release videos manifest & cross-language parity", () => {
  it("stays in exact parity with the Go local-daemon embedded manifest and covers v0.1.0 through v0.13.0", () => {
    const goManifestRaw = readFileSync(
      path.join(
        repoRoot,
        "apps/computer/local-daemon/internal/atlasvideos/manifest.json",
      ),
      "utf8",
    );
    const goManifest = JSON.parse(goManifestRaw) as unknown;
    expect(ATLAS_RELEASE_VIDEOS_MANIFEST).toEqual(goManifest);

    expect(READY_ATLAS_RELEASE_VIDEOS.map((entry) => entry.version)).toEqual([
      "v0.1.0",
      "v0.2.0",
      "v0.3.0",
      "v0.4.0",
      "v0.5.0",
      "v0.6.0",
      "v0.7.0",
      "v0.8.0",
      "v0.9.0",
      "v0.10.0",
      "v0.11.0",
      "v0.12.0",
      "v0.13.0",
    ]);
    expect(resolveAtlasReleaseVideo("v0.11.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.12.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.13.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.3.3")?.version).toBe("v0.3.0");
    expect(resolveAtlasReleaseVideo("v0.7.1")?.version).toBe("v0.7.0");
    expect(resolveAtlasReleaseVideo("0.10.4")?.version).toBe("v0.10.0");
    expect(resolveAtlasReleaseVideo("v0.1.2")?.version).toBe("v0.1.0");
    expect(resolveAtlasReleaseVideo("v0.100.0")).toBeNull();
    expect(resolveAtlasReleaseVideo("v0.1abc")).toBeNull();
    expect(resolveAtlasReleaseVideo("PR #4")).toBeNull();

    expect(ATLAS_RELEASE_VIDEOS_MANIFEST.defaultBaseUrl).toBe(
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
    );

    for (const entry of ATLAS_RELEASE_VIDEOS) {
      expect(entry.accentHex).toMatch(/^#[0-9A-Fa-f]{6}$/u);
      expect(entry.surfaceHex).toMatch(/^#[0-9A-Fa-f]{6}$/u);
      expect(entry.videoKey).toBe(
        `${entry.version}/lingerx-${entry.version}-atlas.mp4`,
      );
      expect(entry.posterKey).toBe(`${entry.version}/poster.webp`);
      if (entry.status === "ready") {
        expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(entry.sizeBytes).toBeGreaterThan(0);
        expect(entry.posterSha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(entry.posterSizeBytes).toBeGreaterThan(0);
      }
      const msgs = getReleaseVideoMessages(entry.version);
      expect(msgs.title.source).toBeTruthy();
      expect(msgs.motif.source).toBeTruthy();
      expect(msgs.summary.source).toBeTruthy();
    }

    expect(formatReleaseDuration(38.0)).toBe("38s");
    expect(formatReleaseDuration(95)).toBe("1:35");
    expect(formatCacheBytes(8_388_608)).toBe("8.0 MiB");
    expect(normalizeAtlasVideoBaseUrl("https://pub-demo.r2.dev/atlas///")).toBe(
      "https://pub-demo.r2.dev/atlas",
    );
    expect(normalizeAtlasVideoBaseUrl("http://pub-demo.r2.dev")).toBe("");
    expect(normalizeAtlasVideoBaseUrl("http://127.0.0.1:18080/")).toBe(
      "http://127.0.0.1:18080",
    );
  });
});

describe("EvolutionAtlasPage release video entries & theater", () => {
  const win = window as unknown as {
    lingerDesktop?: {
      atlasVideos?: {
        getBridge?: () => Promise<AtlasVideosBridgeConfig | null>;
      };
    };
  };
  let previousDesktop: typeof win.lingerDesktop;

  beforeEach(() => {
    window.localStorage.clear();
    previousDesktop = win.lingerDesktop;
    win.lingerDesktop = undefined;
    setAtlasVideosFetchForTest(null);
  });

  afterEach(() => {
    win.lingerDesktop = previousDesktop;
    setAtlasVideosFetchForTest(null);
    resetLanguageForTest();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("makes 0 network requests when opening Evolution Atlas in pure Web mode, streams on-demand from R2 on click, and falls back gracefully when base URL is unset", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    setAtlasVideosFetchForTest(fetchSpy);

    const { unmount } = renderAtlas();

    // All 13 ready releases show spine play micro-badges; no upcoming indicator remains on v0.12.0 or v0.13.0.
    for (const entry of READY_ATLAS_RELEASE_VIDEOS) {
      expect(
        screen.getByTestId(`evolution-spine-video-badge-${entry.version}`),
      ).toBeInTheDocument();
    }
    expect(
      screen.queryByTestId("evolution-spine-video-upcoming-v0.12.0"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-spine-video-upcoming-v0.13.0"),
    ).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Hovering v0.9.0 spine badge reveals compact motif preview popover without any network fetch
    fireEvent.mouseEnter(
      screen.getByTestId("evolution-spine-video-badge-v0.9.0"),
    );
    const preview = screen.getByTestId("evolution-spine-video-preview");
    expect(preview).toHaveAttribute("data-version", "v0.9.0");
    expect(preview).toHaveTextContent("The Glass Pass & One-Way Louver");
    expect(preview).toHaveTextContent("38s");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Clicking Watch opens the darkroom theater and streams directly from the configured R2 public base URL
    fireEvent.click(screen.getByTestId("evolution-spine-preview-watch"));
    const theater = await screen.findByTestId("atlas-release-theater");
    expect(theater).toHaveAttribute("data-version", "v0.9.0");
    const videoEl = await screen.findByTestId("theater-video-element");
    expect(videoEl).toHaveAttribute(
      "src",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.9.0/lingerx-v0.9.0-atlas.mp4",
    );
    expect(videoEl).toHaveAttribute(
      "poster",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.9.0/poster.webp",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    unmount();

    // When no R2 base URL is configured, Theater renders the graceful unconfigured motif preview card
    render(
      <AtlasReleaseTheaterModal
        bridge={null}
        directBaseUrlOverride=""
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={vi.fn()}
        onSelectVersion={vi.fn()}
        status={null}
        version="v0.9.0"
      />,
    );
    expect(screen.getByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "unconfigured",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("queries ONLY loopback daemon status on open, plays via daemon on click, supports keyboard switching, autoplay, cache clear, and Locate in Atlas", async () => {
    let cachedV09 = false;
    let cacheBytes = 0;
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requestedUrls.push(`${init?.method ?? "GET"} ${url}`);

      if (url.endsWith("/v0/atlas-videos/status")) {
        return new Response(
          JSON.stringify({
            ok: true,
            air_gapped: false,
            base_url_configured: true,
            base_url_host: "media.lingerx.test",
            cache_dir_bytes: cacheBytes,
            versions: {
              "v0.9.0": {
                status: "ready",
                video_cached: cachedV09,
                video_size_bytes: cachedV09 ? 8_400_000 : 0,
                poster_cached: false,
                poster_size_bytes: 0,
              },
              "v0.8.0": {
                status: "ready",
                video_cached: false,
                video_size_bytes: 0,
                poster_cached: false,
                poster_size_bytes: 0,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/v0/atlas-videos/media/v0.9.0/video")) {
        cachedV09 = true;
        cacheBytes = 8_400_000;
        return new Response("f", {
          status: 206,
          headers: { "content-type": "video/mp4" },
        });
      }

      if (url.includes("/v0/atlas-videos/media/v0.8.0/video")) {
        return new Response("f", {
          status: 206,
          headers: { "content-type": "video/mp4" },
        });
      }

      if (url.includes("/v0/atlas-videos/cache") && init?.method === "DELETE") {
        const freed = cacheBytes;
        cachedV09 = false;
        cacheBytes = 0;
        return new Response(
          JSON.stringify({
            ok: true,
            removed_files: 1,
            freed_bytes: freed,
            cache_dir_bytes: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("{}", { status: 404 });
    });

    setAtlasVideosFetchForTest(mockFetch);
    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => ({
          baseUrl: "http://127.0.0.1:49100",
          token: "daemon-tok",
          airGapped: false,
        }),
      },
    };

    renderAtlas();

    // Only loopback /status queried on mount; zero /media/ calls.
    await waitFor(() => {
      expect(requestedUrls).toEqual([
        "GET http://127.0.0.1:49100/v0/atlas-videos/status",
      ]);
    });

    // Open Specimen Inspector on a v0.9.0 milestone -> compact Release Film card appears.
    fireEvent.click(screen.getByTestId("atlas-node-personal-suite-plan-a-v09"));
    const filmCard = screen.getByTestId("evolution-inspector-release-film");
    expect(filmCard).toHaveAttribute("data-version", "v0.9.0");
    expect(filmCard).toHaveTextContent("The Glass Pass & One-Way Louver");

    // Click Watch button inside Inspector -> opens theater & triggers daemon preflight + video playback.
    fireEvent.click(screen.getByTestId("evolution-inspector-watch-film"));
    const videoEl = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(videoEl.getAttribute("src")).toBe(
      "http://127.0.0.1:49100/v0/atlas-videos/media/v0.9.0/video?token=daemon-tok",
    );

    // Status refreshed -> cached badge & Clear local cache button appear.
    await waitFor(() => {
      expect(screen.getByTestId("theater-privacy-status")).toHaveTextContent(
        "Cached locally",
      );
    });
    expect(screen.getByTestId("theater-clear-cache")).toBeInTheDocument();

    // Space toggles pause/play on <video>
    const playSpy = vi
      .spyOn(videoEl, "play")
      .mockImplementation(() => Promise.resolve());
    const pauseSpy = vi.spyOn(videoEl, "pause").mockImplementation(() => {});
    Object.defineProperty(videoEl, "paused", {
      configurable: true,
      get: () => true,
    });
    fireEvent.keyDown(window, { key: " " });
    expect(playSpy).toHaveBeenCalledOnce();
    Object.defineProperty(videoEl, "paused", {
      configurable: true,
      get: () => false,
    });
    fireEvent.keyDown(window, { key: " " });
    expect(pauseSpy).toHaveBeenCalledOnce();

    // ArrowLeft switches episode v0.9.0 -> v0.8.0
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => {
      expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
        "data-version",
        "v0.8.0",
      );
    });

    // Enable Auto-play next -> video ended advances v0.8.0 -> v0.9.0
    const autoplaySwitch = screen.getByTestId("theater-autoplay-toggle");
    fireEvent.click(autoplaySwitch);
    expect(autoplaySwitch).toHaveAttribute("aria-checked", "true");
    const v08Video = await screen.findByTestId("theater-video-element");
    fireEvent.ended(v08Video);
    await waitFor(() => {
      expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
        "data-version",
        "v0.9.0",
      );
    });

    // 2-step Clear local cache frees bytes cleanly
    fireEvent.click(screen.getByTestId("theater-clear-cache"));
    fireEvent.click(screen.getByTestId("theater-clear-cache"));
    await waitFor(() => {
      expect(
        screen.getByTestId("theater-cache-cleared-notice"),
      ).toHaveTextContent("8.0 MiB");
    });

    // Locate in Atlas closes theater and focuses v0.8.0 anchor milestone
    fireEvent.click(screen.getByTestId("theater-episode-v0.8.0"));
    await waitFor(() => {
      expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
        "data-version",
        "v0.8.0",
      );
    });
    fireEvent.click(screen.getByTestId("theater-locate-in-atlas"));
    expect(
      screen.queryByTestId("atlas-release-theater"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("atlas-node-automation-wave2-events"),
    ).toHaveAttribute("data-selected", "true");
  });

  it("renders graceful Air-Gapped Mode fallback for uncached releases and supports zh-CN localization", async () => {
    await setLanguage("zh-CN");
    const mockFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "air_gapped_uncached",
          message: "Air-Gapped Mode active",
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    });
    setAtlasVideosFetchForTest(mockFetch);

    render(
      <AtlasReleaseTheaterModal
        bridge={{
          baseUrl: "http://127.0.0.1:49101",
          token: "airgap-tok",
          airGapped: true,
        }}
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={vi.fn()}
        onSelectVersion={vi.fn()}
        status={{
          ok: true,
          airGapped: true,
          baseUrlConfigured: true,
          baseUrlHost: "media.lingerx.test",
          cacheDirBytes: 0,
          versions: {
            "v0.7.0": {
              status: "ready",
              videoCached: false,
              videoSizeBytes: 0,
              posterCached: false,
              posterSizeBytes: 0,
            },
          },
        }}
        version="v0.7.0"
      />,
    );

    const fallback = await screen.findByTestId("theater-fallback-card");
    expect(fallback).toHaveAttribute(
      "data-fallback-mode",
      "air_gapped_uncached",
    );
    expect(fallback).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_7_0_motif,
    );
    expect(fallback).toHaveTextContent(
      zhShard.evolutionAtlasVideos.fallbackAirGappedTitle,
    );
    expect(
      screen.queryByTestId("theater-video-element"),
    ).not.toBeInTheDocument();

    // Published v0.11.0 node shows its localized release film card and Watch button in Inspector
    renderAtlas();
    fireEvent.click(
      screen.getByTestId("atlas-node-ios-swift-android-local-v011"),
    );
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const v11Card = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v11Card).toHaveAttribute("data-version", "v0.11.0");
    expect(v11Card).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_11_0_motif,
    );
    expect(
      within(v11Card).getByTestId("evolution-inspector-watch-film"),
    ).toBeInTheDocument();

    // Published v0.12.0 node shows its localized release film card and Watch button in Inspector
    fireEvent.click(
      screen.getByTestId("atlas-node-local-models-voice-gateway-v012"),
    );
    const v12Card = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v12Card).toHaveAttribute("data-version", "v0.12.0");
    expect(v12Card).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_12_0_motif,
    );
    expect(
      within(v12Card).getByTestId("evolution-inspector-watch-film"),
    ).toBeInTheDocument();

    // Published v0.13.0 node shows its localized release film card and Watch button in Inspector
    fireEvent.click(
      screen.getByTestId("atlas-node-multimodal-hub-hardware-fit-v013"),
    );
    const v13Card = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v13Card).toHaveAttribute("data-version", "v0.13.0");
    expect(v13Card).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_13_0_motif,
    );
    expect(
      within(v13Card).getByTestId("evolution-inspector-watch-film"),
    ).toBeInTheDocument();
  });
});
