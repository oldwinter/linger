import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  act,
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
  ATLAS_STATUS_TIMEOUT_MS,
  clearAtlasVideosCache,
  fetchAtlasVideosStatus,
  parseAtlasVideoPreflightTotalBytes,
  preflightAtlasVideoDaemonMedia,
  promoteAtlasVideosBridge,
  setAtlasVideosFetchForTest,
  type AtlasVideosBridgeConfig,
} from "@/features/teamhub/atlas-videos-client";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/atlas-release-videos.zh-CN.json";

import { AtlasReleaseTheaterModal } from "./atlas-release-theater-modal";
import { EvolutionAtlasPage } from "./evolution-atlas-page";
import { EvolutionGenesisStrip } from "./evolution-genesis-strip";
import { EVOLUTION_NODES } from "./evolution-manifest";
import { EvolutionSpecimenInspector } from "./evolution-specimen-drawer";
import { setSkipEvolutionStrataCanvasForTest } from "./evolution-strata-canvas";
import * as releaseVideos from "./evolution-release-videos";
import {
  ATLAS_RELEASE_VIDEOS,
  ATLAS_RELEASE_VIDEOS_MANIFEST,
  READY_ATLAS_RELEASE_VIDEOS,
  filterPlayableAtlasReleaseVideos,
  findAdjacentPlayableAtlasReleaseVideo,
  formatCacheBytes,
  formatReleaseDuration,
  hasDaemonMediaIdentityMismatch,
  hasHealthyDaemonVersionStatus,
  normalizeAtlasVideoBaseUrl,
  requiresStrictDaemonMediaVerification,
  resolveAtlasReleaseVideo,
  resolveAtlasReleaseVideoAvailability,
} from "./evolution-release-videos";
import {
  evolutionReleaseVideoMessages as vm,
  getReleaseVideoCopy,
} from "./evolution-release-videos.messages";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);

function renderAtlas(skipStrata = true) {
  setSkipEvolutionStrataCanvasForTest(skipStrata);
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
  it("stays in exact parity with the Go local-daemon embedded manifest and covers v0.1.0 through v0.18.0", () => {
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
      "v0.14.0",
      "v0.15.0",
      "v0.16.0",
      "v0.17.0",
      "v0.18.0",
    ]);
    expect(resolveAtlasReleaseVideo("v0.11.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.12.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.13.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.14.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.15.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.16.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.17.0")?.status).toBe("ready");
    expect(resolveAtlasReleaseVideo("v0.18.0")?.status).toBe("ready");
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
      const expectedVideoKey =
        entry.version === "v0.15.0"
          ? "v0.15.0/showtime-c/lingerx-v0.15.0-atlas.mp4"
          : `${entry.version}/lingerx-${entry.version}-atlas.mp4`;
      const expectedPosterKey =
        entry.version === "v0.15.0"
          ? "v0.15.0/showtime-c/poster.webp"
          : `${entry.version}/poster.webp`;
      expect(entry.videoKey).toBe(expectedVideoKey);
      expect(entry.posterKey).toBe(expectedPosterKey);
      if (entry.status === "ready") {
        expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(entry.sizeBytes).toBeGreaterThan(0);
        expect(entry.posterSha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(entry.posterSizeBytes).toBeGreaterThan(0);
      }
      const copy = getReleaseVideoCopy(entry.version, translate);
      expect(copy.title).toBeTruthy();
      expect(copy.heading).toBeTruthy();
      expect(copy.summary).toBeTruthy();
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

  it("falls back to a neutral film label for absent or blank titles (#2067)", () => {
    const neutral = translate(vm.inspectorCardEyebrow);
    expect(getReleaseVideoCopy("v99.0.0", translate).heading).toBe(neutral);
    const blankMotif = getReleaseVideoCopy("v0.11.0", (message) =>
      message === vm.release_v0_11_0_motif ? "  " : translate(message),
    );
    expect(blankMotif.heading).toBe(translate(vm.release_v0_11_0_title));
    expect(
      getReleaseVideoCopy("v0.11.0", (message) =>
        message === vm.inspectorCardEyebrow ? translate(message) : "  ",
      ),
    ).toMatchObject({
      heading: neutral,
      subtitle: "",
    });
  });

  it("keeps upcoming films off both watch surfaces (#2067)", () => {
    const resolve = releaseVideos.resolveAtlasReleaseVideo;
    vi.spyOn(releaseVideos, "resolveAtlasReleaseVideo").mockImplementation(
      (version) => {
        const entry = resolve(version);
        return entry ? { ...entry, status: "upcoming", durationSec: 0 } : null;
      },
    );
    renderAtlas();
    fireEvent.click(screen.getByTestId("evolution-inspector-toggle"));
    fireEvent.click(screen.getByTestId("evolution-spine-tick-v0.10.0"));
    const params = { version: "v0.10.0" };
    const card = screen.getByTestId("evolution-inspector-release-film");
    expect(card).toHaveTextContent(
      translate(vm.inspectorUpcomingTitle, params),
    );
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-spine-video-badge-v0.10.0"),
    ).not.toBeInTheDocument();
    const marker = screen.getByTestId("evolution-spine-video-upcoming-v0.10.0");
    fireEvent.mouseEnter(marker);
    const preview = screen.getByTestId("evolution-spine-video-preview");
    expect(within(preview).queryByRole("button")).not.toBeInTheDocument();
  });

  it("makes 0 network requests when opening Evolution Atlas in pure Web mode, streams on-demand from R2 on click, and falls back gracefully when base URL is unset", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    setAtlasVideosFetchForTest(fetchSpy);

    const { unmount } = renderAtlas();

    // All 18 ready releases (v0.1.0 through v0.18.0) show spine play micro-badges; no upcoming indicator remains.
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
    expect(
      screen.queryByTestId("evolution-spine-video-upcoming-v0.15.0"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-spine-video-upcoming-v0.16.0"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-spine-video-upcoming-v0.17.0"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-spine-video-upcoming-v0.18.0"),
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

    // Switching to v0.15.0 inside Theater streams the published R2 film & poster cleanly
    fireEvent.click(screen.getByTestId("theater-episode-v0.15.0"));
    expect(await screen.findByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.15.0",
    );
    const v15VideoEl = await screen.findByTestId("theater-video-element");
    expect(v15VideoEl).toHaveAttribute(
      "src",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.15.0/showtime-c/lingerx-v0.15.0-atlas.mp4",
    );
    expect(v15VideoEl).toHaveAttribute(
      "poster",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.15.0/showtime-c/poster.webp",
    );

    // Switching to v0.16.0 inside Theater streams the published R2 film & poster cleanly
    fireEvent.click(screen.getByTestId("theater-episode-v0.16.0"));
    expect(await screen.findByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.16.0",
    );
    const v16VideoEl = await screen.findByTestId("theater-video-element");
    expect(v16VideoEl).toHaveAttribute(
      "src",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.16.0/lingerx-v0.16.0-atlas.mp4",
    );
    expect(v16VideoEl).toHaveAttribute(
      "poster",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.16.0/poster.webp",
    );

    // Switching to v0.17.0 inside Theater streams the published R2 film & poster cleanly
    fireEvent.click(screen.getByTestId("theater-episode-v0.17.0"));
    expect(await screen.findByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.17.0",
    );
    const v17VideoEl = await screen.findByTestId("theater-video-element");
    expect(v17VideoEl).toHaveAttribute(
      "src",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.17.0/lingerx-v0.17.0-atlas.mp4",
    );
    expect(v17VideoEl).toHaveAttribute(
      "poster",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.17.0/poster.webp",
    );

    // Switching to v0.18.0 inside Theater streams the newly published R2 film & poster cleanly
    fireEvent.click(screen.getByTestId("theater-episode-v0.18.0"));
    expect(await screen.findByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.18.0",
    );
    const v18VideoEl = await screen.findByTestId("theater-video-element");
    expect(v18VideoEl).toHaveAttribute(
      "src",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.18.0/lingerx-v0.18.0-atlas.mp4",
    );
    expect(v18VideoEl).toHaveAttribute(
      "poster",
      "https://pub-3a45a933375047509bf4fa4db1ff1112.r2.dev/v0.18.0/poster.webp",
    );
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

    renderAtlas(false);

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

    // Status refreshed -> cached badge & Clear local cache button appear, without re-triggering preflight loop.
    await waitFor(() => {
      expect(screen.getByTestId("theater-privacy-status")).toHaveTextContent(
        "Cached locally",
      );
    });
    expect(
      requestedUrls.filter((u) => u.includes("/v0/atlas-videos/media/v0.9.0/")),
    ).toHaveLength(1);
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
    renderAtlas(false);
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

    // Published v0.14.0 node shows its localized release film card and Watch button in Inspector
    fireEvent.click(screen.getByTestId("atlas-node-temporary-chat-v014"));
    const v14Card = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v14Card).toHaveAttribute("data-version", "v0.14.0");
    expect(v14Card).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_14_0_motif,
    );
    expect(
      within(v14Card).getByTestId("evolution-inspector-watch-film"),
    ).toBeInTheDocument();

    // Published v0.15.0 release film is indexed on the Genesis spine with its localized zh-CN motif preview and Watch CTA
    fireEvent.mouseEnter(
      screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
    );
    const v15Preview = screen.getByTestId("evolution-spine-video-preview");
    expect(v15Preview).toHaveAttribute("data-version", "v0.15.0");
    expect(v15Preview).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_15_0_motif,
    );
    expect(
      within(v15Preview).getByTestId("evolution-spine-preview-watch"),
    ).toBeInTheDocument();

    // Published v0.16.0 node and Genesis spine badge show the localized zh-CN motif preview and Watch CTA
    fireEvent.click(
      screen.getByTestId("atlas-node-artifact-diff-offline-export-v016"),
    );
    const v16Card = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v16Card).toHaveAttribute("data-version", "v0.16.0");
    expect(v16Card).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_16_0_motif,
    );
    expect(
      within(v16Card).getByTestId("evolution-inspector-watch-film"),
    ).toBeInTheDocument();

    fireEvent.mouseEnter(
      screen.getByTestId("evolution-spine-video-badge-v0.16.0"),
    );
    const v16Preview = screen.getByTestId("evolution-spine-video-preview");
    expect(v16Preview).toHaveAttribute("data-version", "v0.16.0");
    expect(v16Preview).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_16_0_motif,
    );
    expect(
      within(v16Preview).getByTestId("evolution-spine-preview-watch"),
    ).toBeInTheDocument();

    // Published v0.17.0 node and Genesis spine badge show the localized zh-CN motif preview and Watch CTA
    fireEvent.click(
      screen.getByTestId(
        "atlas-node-self-hosted-models-reuse-vlm-recovery-v017",
      ),
    );
    const v17Card = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v17Card).toHaveAttribute("data-version", "v0.17.0");
    expect(v17Card).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_17_0_motif,
    );
    expect(
      within(v17Card).getByTestId("evolution-inspector-watch-film"),
    ).toBeInTheDocument();

    fireEvent.mouseEnter(
      screen.getByTestId("evolution-spine-video-badge-v0.17.0"),
    );
    const v17Preview = screen.getByTestId("evolution-spine-video-preview");
    expect(v17Preview).toHaveAttribute("data-version", "v0.17.0");
    expect(v17Preview).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_17_0_motif,
    );
    expect(
      within(v17Preview).getByTestId("evolution-spine-preview-watch"),
    ).toBeInTheDocument();

    // Published v0.18.0 Genesis spine badge shows the localized zh-CN motif preview and Watch CTA
    fireEvent.mouseEnter(
      screen.getByTestId("evolution-spine-video-badge-v0.18.0"),
    );
    const v18Preview = screen.getByTestId("evolution-spine-video-preview");
    expect(v18Preview).toHaveAttribute("data-version", "v0.18.0");
    expect(v18Preview).toHaveTextContent(
      zhShard.evolutionAtlasVideos.release_v0_18_0_motif,
    );
    expect(
      within(v18Preview).getByTestId("evolution-spine-preview-watch"),
    ).toBeInTheDocument();
  });

  it("handles legacy 7fef0763 daemon manifest (v0.13.0 upcoming) honestly across all entry points, binge playback, and 404 atlas_video_unavailable without bypassing the gateway", async () => {
    const legacyVersions: Record<
      string,
      {
        status: "ready" | "upcoming";
        video_cached: boolean;
        video_size_bytes: number;
        poster_cached: boolean;
        poster_size_bytes: number;
      }
    > = {};
    for (let minor = 1; minor <= 12; minor += 1) {
      legacyVersions[`v0.${minor}.0`] = {
        status: "ready",
        video_cached: minor === 12,
        video_size_bytes: minor === 12 ? 5_251_287 : 0,
        poster_cached: false,
        poster_size_bytes: 0,
      };
    }
    legacyVersions["v0.13.0"] = {
      status: "upcoming",
      video_cached: false,
      video_size_bytes: 0,
      poster_cached: false,
      poster_size_bytes: 0,
    };

    // Pure capability helper unit checks
    const v13Entry = resolveAtlasReleaseVideo("v0.13.0")!;
    const v12Entry = resolveAtlasReleaseVideo("v0.12.0")!;
    expect(resolveAtlasReleaseVideoAvailability(v13Entry)).toBe("ready");
    expect(resolveAtlasReleaseVideoAvailability(v13Entry, legacyVersions)).toBe(
      "daemon_update_required",
    );
    expect(resolveAtlasReleaseVideoAvailability(v12Entry, legacyVersions)).toBe(
      "ready",
    );
    // Older pre-v0.13 daemon whose catalog omits v0.13.0 altogether
    expect(
      resolveAtlasReleaseVideoAvailability(v13Entry, {
        "v0.12.0": { status: "ready" },
      }),
    ).toBe("daemon_update_required");
    expect(
      filterPlayableAtlasReleaseVideos(legacyVersions).map((e) => e.version),
    ).toEqual([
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
    ]);

    const requestedUrls: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requestedUrls.push(url);

      if (url.endsWith("/v0/atlas-videos/status")) {
        return new Response(
          JSON.stringify({
            ok: true,
            air_gapped: false,
            base_url_configured: true,
            base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
            cache_dir_bytes: 5_251_287,
            versions: legacyVersions,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
        return new Response("f", {
          status: 206,
          headers: { "content-type": "video/mp4" },
        });
      }

      if (url.includes("/v0/atlas-videos/media/v0.13.0/video")) {
        // Exact gateway.go:609 response from 7fef0763
        return new Response(
          JSON.stringify({
            ok: false,
            code: "atlas_video_unavailable",
            message: "Release video for this version is not ready yet.",
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("{}", { status: 404 });
    });

    setAtlasVideosFetchForTest(mockFetch);
    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => ({
          baseUrl: "http://127.0.0.1:49102",
          token: "legacy-7fef-tok",
          airGapped: false,
        }),
      },
    };

    const { unmount } = renderAtlas(false);

    // Wait for loopback status discovery to mark v0.13.0 as update-required on the spine
    await waitFor(() => {
      expect(
        screen.getByTestId("evolution-spine-video-update-required-v0.13.0"),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("evolution-spine-video-badge-v0.13.0"),
    ).not.toBeInTheDocument();
    // Prior 12 releases remain playable
    expect(
      screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
    ).toBeInTheDocument();

    // Hovering v0.13.0 spine indicator explains update-required without a Watch CTA
    fireEvent.mouseEnter(
      screen.getByTestId("evolution-spine-video-update-required-v0.13.0"),
    );
    const preview = screen.getByTestId("evolution-spine-video-preview");
    expect(preview).toHaveAttribute(
      "data-availability",
      "daemon_update_required",
    );
    expect(preview).toHaveTextContent("Local service update required");
    expect(
      within(preview).queryByTestId("evolution-spine-preview-watch"),
    ).not.toBeInTheDocument();

    // Opening v0.13.0 node Inspector shows update hint and NO Watch button
    fireEvent.click(
      screen.getByTestId("atlas-node-multimodal-hub-hardware-fit-v013"),
    );
    const inspector = screen.getByTestId("evolution-specimen-inspector");
    const v13Card = within(inspector).getByTestId(
      "evolution-inspector-release-film",
    );
    expect(v13Card).toHaveAttribute(
      "data-availability",
      "daemon_update_required",
    );
    expect(
      within(v13Card).getByTestId("evolution-inspector-update-required-badge"),
    ).toBeInTheDocument();
    expect(
      within(v13Card).getByTestId("evolution-inspector-update-required-hint"),
    ).toHaveTextContent("v0.13.0");
    expect(
      within(v13Card).queryByTestId("evolution-inspector-watch-film"),
    ).not.toBeInTheDocument();

    // Opening v0.12.0 plays via local-daemon; episode strip omits v0.13.0; ArrowRight & Autoplay stop cleanly at v0.12.0
    fireEvent.click(
      screen.getByTestId("atlas-node-local-models-voice-gateway-v012"),
    );
    fireEvent.click(
      within(inspector).getByTestId("evolution-inspector-watch-film"),
    );
    const v12Video = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v12Video.getAttribute("src")).toBe(
      "http://127.0.0.1:49102/v0/atlas-videos/media/v0.12.0/video?token=legacy-7fef-tok",
    );
    expect(
      screen.queryByTestId("theater-episode-v0.13.0"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("theater-episode-v0.12.0")).toBeInTheDocument();

    // ArrowRight at v0.12.0 must NOT jump to unavailable v0.13.0
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.12.0",
    );

    // Auto-play next on v0.12.0 end must NOT jump to unavailable v0.13.0
    fireEvent.click(screen.getByTestId("theater-autoplay-toggle"));
    fireEvent.ended(v12Video);
    expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.12.0",
    );

    // Never dialed /media/v0.13.0/ and never bypassed daemon to direct R2
    expect(
      requestedUrls.some((u) => u.includes("/v0/atlas-videos/media/v0.13.0/")),
    ).toBe(false);
    expect(requestedUrls.some((u) => u.includes("r2.dev"))).toBe(false);
    unmount();
  });

  it("distinguishes 404 atlas_video_unavailable (legacy daemon vs upstream 404) from retryable network errors and preserves Retry recovery and summary toggle", async () => {
    const refreshSpy = vi.fn();
    let mode: "legacy_404" | "upstream_404" | "network_502" | "ok" =
      "legacy_404";

    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (url.endsWith("/v0/atlas-videos/status")) {
        return new Response(
          JSON.stringify({
            ok: true,
            air_gapped: false,
            base_url_configured: true,
            base_url_host: "media.lingerx.test",
            cache_dir_bytes: 0,
            versions: {
              "v0.13.0": {
                status: mode === "legacy_404" ? "upcoming" : "ready",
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

      if (url.includes("/v0/atlas-videos/media/v0.13.0/video")) {
        if (mode === "legacy_404" || mode === "upstream_404") {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "atlas_video_unavailable",
              message:
                mode === "legacy_404"
                  ? "Release video for this version is not ready yet."
                  : "Upstream release media returned HTTP 404.",
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "network_502") {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "atlas_video_upstream_failed",
              message: "Upstream release media host could not be reached.",
            }),
            { status: 502, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("f", {
          status: 206,
          headers: { "content-type": "video/mp4" },
        });
      }

      return new Response("{}", { status: 404 });
    });

    setAtlasVideosFetchForTest(mockFetch);
    const bridge = {
      baseUrl: "http://127.0.0.1:49103",
      token: "diag-tok",
      airGapped: false,
    };

    // 1) Race: status initially null, 7fef0763 returns 404 atlas_video_unavailable -> loopback /status confirms upcoming -> daemon_update_required (NO Retry button)
    const first = render(
      <AtlasReleaseTheaterModal
        bridge={bridge}
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={refreshSpy}
        onSelectVersion={vi.fn()}
        status={null}
        version="v0.13.0"
      />,
    );
    const legacyFallback = await screen.findByTestId("theater-fallback-card");
    expect(legacyFallback).toHaveAttribute(
      "data-fallback-mode",
      "daemon_update_required",
    );
    expect(screen.getByTestId("theater-diagnostic-banner")).toHaveTextContent(
      "Update local service to watch v0.13.0",
    );
    expect(
      screen.queryByTestId("theater-retry-button"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("theater-privacy-status")).toHaveTextContent(
      "Local service update required",
    );
    expect(refreshSpy).toHaveBeenCalled();

    // Summary expand/collapse toggle works cleanly inside the fallback card
    const summaryToggle = screen.getByTestId("theater-summary-toggle");
    expect(summaryToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(summaryToggle);
    expect(summaryToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(summaryToggle);
    expect(summaryToggle).toHaveAttribute("aria-expanded", "false");
    first.unmount();

    // 2) Up-to-date daemon receives upstream 404 -> unavailable (NOT network error, NO Retry loop)
    mode = "upstream_404";
    const second = render(
      <AtlasReleaseTheaterModal
        bridge={bridge}
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={vi.fn()}
        onSelectVersion={vi.fn()}
        status={{
          ok: true,
          airGapped: false,
          baseUrlConfigured: true,
          baseUrlHost: "media.lingerx.test",
          cacheDirBytes: 0,
          versions: {
            "v0.13.0": {
              status: "ready",
              videoCached: false,
              videoSizeBytes: 0,
              posterCached: false,
              posterSizeBytes: 0,
            },
          },
        }}
        version="v0.13.0"
      />,
    );
    const unavailableFallback = await screen.findByTestId(
      "theater-fallback-card",
    );
    expect(unavailableFallback).toHaveAttribute(
      "data-fallback-mode",
      "unavailable",
    );
    expect(screen.getByTestId("theater-diagnostic-banner")).toHaveTextContent(
      "v0.13.0 release film is currently unavailable",
    );
    expect(
      screen.queryByTestId("theater-retry-button"),
    ).not.toBeInTheDocument();
    second.unmount();

    // 3) Retryable network 502 error -> shows Retry button -> clicking Retry recovers to normal playback
    mode = "network_502";
    render(
      <AtlasReleaseTheaterModal
        bridge={bridge}
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={vi.fn()}
        onSelectVersion={vi.fn()}
        status={{
          ok: true,
          airGapped: false,
          baseUrlConfigured: true,
          baseUrlHost: "media.lingerx.test",
          cacheDirBytes: 0,
          versions: {
            "v0.13.0": {
              status: "ready",
              videoCached: false,
              videoSizeBytes: 0,
              posterCached: false,
              posterSizeBytes: 0,
            },
          },
        }}
        version="v0.13.0"
      />,
    );
    const networkFallback = await screen.findByTestId("theater-fallback-card");
    expect(networkFallback).toHaveAttribute("data-fallback-mode", "error");
    const retryBtn = screen.getByTestId("theater-retry-button");
    mode = "ok";
    fireEvent.click(retryBtn);
    const recoveredVideo = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(recoveredVideo.getAttribute("src")).toBe(
      "http://127.0.0.1:49103/v0/atlas-videos/media/v0.13.0/video?token=diag-tok",
    );
  });

  it("enforces both caller abort and built-in timeout when signal is provided, never blocks cached offline playback on a hung initial status, and bounds hung 404 rechecks", async () => {
    const bridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49104",
      token: "timeout-tok",
      airGapped: true,
    };

    // 1) Unit check: passing a caller AbortSignal still fires the built-in timeout cleanly.
    vi.useFakeTimers();
    try {
      const seenSignals: AbortSignal[] = [];
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (_input, init) => {
          const sig = init?.signal;
          if (sig) seenSignals.push(sig);
          return new Promise<Response>((_resolve, reject) => {
            sig?.addEventListener(
              "abort",
              () => {
                reject(sig.reason ?? new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
        }),
      );

      const caller = new AbortController();
      const statusPromise = fetchAtlasVideosStatus(bridge, caller.signal);
      expect(seenSignals).toHaveLength(1);
      expect(seenSignals[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(ATLAS_STATUS_TIMEOUT_MS + 10);
      expect(await statusPromise).toBeNull();
      expect(seenSignals[0]!.aborted).toBe(true);
      expect(caller.signal.aborted).toBe(false);

      // Caller abort cancels immediately before timeout and distinguishes cancellation from timeout in preflight.
      const caller2 = new AbortController();
      const preflightAbortPromise = preflightAtlasVideoDaemonMedia(
        bridge,
        "v0.12.0",
        "video",
        caller2.signal,
        5_000,
      );
      caller2.abort(new DOMException("Cancelled", "AbortError"));
      await expect(preflightAbortPromise).rejects.toThrow();

      // Built-in preflight timeout returns retryable error instead of swallowing AbortError.
      const caller3 = new AbortController();
      const preflightTimeoutPromise = preflightAtlasVideoDaemonMedia(
        bridge,
        "v0.12.0",
        "video",
        caller3.signal,
        1_000,
      );
      await vi.advanceTimersByTimeAsync(1_050);
      expect(await preflightTimeoutPromise).toEqual({
        ok: false,
        code: "atlas_video_upstream_failed",
        message: "Request timed out",
      });
    } finally {
      vi.useRealTimers();
    }

    // 2) Air-Gapped Mode + hung initial /status: cached v0.12.0 plays immediately (including after close & reopen) with 0 R2 egress.
    let statusAborts = 0;
    const requestedUrls: string[] = [];
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestedUrls.push(url);
        if (url.endsWith("/v0/atlas-videos/status")) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                statusAborts += 1;
                reject(
                  init.signal?.reason ??
                    new DOMException("Aborted", "AbortError"),
                );
              },
              { once: true },
            );
          });
        }
        if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
          return new Response("c", {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "x-atlas-video-cache": "hit",
            },
          });
        }
        if (url.includes("/v0/atlas-videos/media/v0.13.0/video")) {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "atlas_video_unavailable",
              message: "Release video for this version is not ready yet.",
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => bridge,
      },
    };

    const page = renderAtlas();
    await waitFor(() => {
      expect(
        requestedUrls.some((u) => u.endsWith("/v0/atlas-videos/status")),
      ).toBe(true);
    });

    // While /status is hung, clicking cached v0.12.0 plays immediately through the daemon gateway
    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.12.0"));
    const v12Video1 = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v12Video1.getAttribute("src")).toBe(
      "http://127.0.0.1:49104/v0/atlas-videos/media/v0.12.0/video?token=timeout-tok",
    );

    // Close and reopen while /status is still hung -> still plays immediately
    fireEvent.click(screen.getByTestId("theater-close-button"));
    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.12.0"));
    const v12Video2 = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v12Video2.getAttribute("src")).toBe(
      "http://127.0.0.1:49104/v0/atlas-videos/media/v0.12.0/video?token=timeout-tok",
    );
    expect(requestedUrls.some((u) => u.includes("r2.dev"))).toBe(false);

    // Unmount cancels in-flight hung status cleanly with no stale update
    page.unmount();
    expect(statusAborts).toBeGreaterThanOrEqual(1);

    // 3) 404 recheck hung /status: closing before timeout cancels cleanly; letting timeout fire degrades boundedly to `unavailable`
    const hungStatusRefresh = vi.fn();
    let recheckAbortCount = 0;
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/v0/atlas-videos/media/v0.13.0/video")) {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "atlas_video_unavailable",
              message: "Release video for this version is not ready yet.",
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v0/atlas-videos/status")) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                recheckAbortCount += 1;
                reject(
                  init.signal?.reason ??
                    new DOMException("Aborted", "AbortError"),
                );
              },
              { once: true },
            );
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    // Unmounting during hung 404 recheck aborts cleanly and does not call onRefreshStatus
    const cancelledModal = render(
      <AtlasReleaseTheaterModal
        bridge={bridge}
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={hungStatusRefresh}
        onSelectVersion={vi.fn()}
        status={null}
        version="v0.13.0"
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("theater-loading-state")).toBeInTheDocument();
    });
    // Flush the 404 response so the follow-up /status request is actively in flight
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    cancelledModal.unmount();
    expect(recheckAbortCount).toBe(1);
    expect(hungStatusRefresh).not.toHaveBeenCalled();

    // Letting the 3s status recheck timeout fire degrades boundedly to `unavailable`
    vi.useFakeTimers();
    try {
      const timedOutModal = render(
        <AtlasReleaseTheaterModal
          bridge={bridge}
          onClose={vi.fn()}
          onLocateVersion={vi.fn()}
          onRefreshStatus={hungStatusRefresh}
          onSelectVersion={vi.fn()}
          status={null}
          version="v0.13.0"
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ATLAS_STATUS_TIMEOUT_MS + 50);
      });
      expect(screen.getByTestId("theater-fallback-card")).toHaveAttribute(
        "data-fallback-mode",
        "unavailable",
      );
      expect(hungStatusRefresh).not.toHaveBeenCalled();
      timedOutModal.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("steps to adjacent playable episodes in canonical release order even when the current release becomes unavailable after a 404 recheck", async () => {
    const legacyVersions: Record<
      string,
      {
        status: "ready" | "upcoming";
        video_cached: boolean;
        video_size_bytes: number;
        poster_cached: boolean;
        poster_size_bytes: number;
      }
    > = {};
    for (let minor = 1; minor <= 12; minor += 1) {
      legacyVersions[`v0.${minor}.0`] = {
        status: "ready",
        video_cached: false,
        video_size_bytes: 0,
        poster_cached: false,
        poster_size_bytes: 0,
      };
    }
    legacyVersions["v0.13.0"] = {
      status: "upcoming",
      video_cached: false,
      video_size_bytes: 0,
      poster_cached: false,
      poster_size_bytes: 0,
    };

    // Pure boundary & gap checks
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.13.0", -1, legacyVersions)
        ?.version,
    ).toBe("v0.12.0");
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.13.0", 1, legacyVersions),
    ).toBeNull();
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.12.0", 1, legacyVersions),
    ).toBeNull();
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.12.0", -1, legacyVersions)
        ?.version,
    ).toBe("v0.11.0");
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.1.0", -1, legacyVersions),
    ).toBeNull();
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.1.0", 1, legacyVersions)
        ?.version,
    ).toBe("v0.2.0");
    // Gap in the middle (v0.10.0 upcoming) skips cleanly in both directions
    const gappedVersions = {
      ...legacyVersions,
      "v0.10.0": { status: "upcoming" as const },
    };
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.10.0", -1, gappedVersions)
        ?.version,
    ).toBe("v0.9.0");
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.10.0", 1, gappedVersions)
        ?.version,
    ).toBe("v0.11.0");
    expect(
      findAdjacentPlayableAtlasReleaseVideo("v0.9.0", 1, gappedVersions)
        ?.version,
    ).toBe("v0.11.0");

    // End-to-end UI flow: initial /status fails -> user clicks v0.13.0 -> 404 -> recheck returns v0.13.0 upcoming -> ArrowLeft steps to playable v0.12.0!
    let statusCalls = 0;
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("/v0/atlas-videos/status")) {
          statusCalls += 1;
          if (statusCalls === 1) {
            return new Response("{}", { status: 503 });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              air_gapped: false,
              base_url_configured: true,
              base_url_host: "media.lingerx.test",
              cache_dir_bytes: 0,
              versions: legacyVersions,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v0/atlas-videos/media/v0.13.0/video")) {
          return new Response(
            JSON.stringify({
              ok: false,
              code: "atlas_video_unavailable",
              message: "Release video for this version is not ready yet.",
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
          return new Response("f", {
            status: 206,
            headers: { "content-type": "video/mp4" },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => ({
          baseUrl: "http://127.0.0.1:49105",
          token: "step-tok",
          airGapped: false,
        }),
      },
    };

    renderAtlas();

    // Initial /status failed, so v0.13.0 spine badge is clickable
    await waitFor(() => {
      expect(statusCalls).toBe(1);
    });
    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.13.0"));

    // 404 triggers recheck -> daemon_update_required -> v0.13.0 removed from episode strip
    const fallback = await screen.findByTestId("theater-fallback-card");
    expect(fallback).toHaveAttribute(
      "data-fallback-mode",
      "daemon_update_required",
    );
    expect(
      screen.queryByTestId("theater-episode-v0.13.0"),
    ).not.toBeInTheDocument();

    // ArrowRight at v0.13.0 upper boundary is a safe no-op
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.13.0",
    );

    // ArrowLeft steps back to playable v0.12.0 and plays it via local-daemon!
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => {
      expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
        "data-version",
        "v0.12.0",
      );
    });
    const v12Video = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v12Video.getAttribute("src")).toBe(
      "http://127.0.0.1:49105/v0/atlas-videos/media/v0.12.0/video?token=step-tok",
    );

    // ArrowRight and Auto-play next at v0.12.0 do NOT jump back into unavailable v0.13.0
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.12.0",
    );
    fireEvent.click(screen.getByTestId("theater-autoplay-toggle"));
    fireEvent.ended(v12Video);
    expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.12.0",
    );
  });

  it("prevents out-of-order stale status responses from overwriting newer cache clear, episode switch, reopen, or re-cache states without dropping genuine newer updates", async () => {
    const makeStatusResponse = (cachedVersions: readonly string[]) => {
      const cachedSet = new Set(cachedVersions);
      const versions: Record<
        string,
        {
          status: "ready" | "upcoming";
          video_cached: boolean;
          video_size_bytes: number;
          poster_cached: boolean;
          poster_size_bytes: number;
        }
      > = {};
      let total = 0;
      for (let minor = 1; minor <= 13; minor += 1) {
        const ver = `v0.${minor}.0`;
        const hit = cachedSet.has(ver);
        const bytes = hit ? (minor === 12 ? 5_251_287 : 7_426_789) : 0;
        total += bytes;
        versions[ver] = {
          status: "ready",
          video_cached: hit,
          video_size_bytes: bytes,
          poster_cached: false,
          poster_size_bytes: 0,
        };
      }
      return new Response(
        JSON.stringify({
          ok: true,
          air_gapped: false,
          base_url_configured: true,
          base_url_host: "media.lingerx.test",
          cache_dir_bytes: total,
          versions,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    interface DeferredStatus {
      readonly resolve: (resp: Response) => void;
      readonly signal?: AbortSignal | null;
    }

    // --- Scenario A: delayed initial cached snapshot arrives after play + clear cache (0 B) ---
    {
      const statusQueue: DeferredStatus[] = [];
      let cleared = false;
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            if (statusQueue.length === 0) {
              // Hold initial #1 status response until after clear completes
              return new Promise<Response>((resolve, reject) => {
                statusQueue.push({ resolve, signal: init?.signal });
                init?.signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            return makeStatusResponse(cleared ? [] : ["v0.12.0", "v0.13.0"]);
          }
          if (
            url.includes("/v0/atlas-videos/cache") &&
            init?.method === "DELETE"
          ) {
            cleared = true;
            return new Response(
              JSON.stringify({
                ok: true,
                removed_files: 2,
                freed_bytes: 12_678_076,
                cache_dir_bytes: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/v0/atlas-videos/media/")) {
            return new Response("f", {
              status: 206,
              headers: { "content-type": "video/mp4" },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );
      win.lingerDesktop = {
        atlasVideos: {
          getBridge: async () => ({
            baseUrl: "http://127.0.0.1:49106",
            token: "seq-a-tok",
            airGapped: false,
          }),
        },
      };

      const view = renderAtlas();
      await waitFor(() => {
        expect(statusQueue).toHaveLength(1);
      });

      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      );
      await screen.findByTestId("theater-video-element");
      await waitFor(() => {
        expect(screen.getByTestId("theater-clear-cache")).toBeInTheDocument();
      });

      // Confirm Clear local cache -> status refreshes to 0 B / uncached
      fireEvent.click(screen.getByTestId("theater-clear-cache"));
      fireEvent.click(screen.getByTestId("theater-clear-cache"));
      await waitFor(() => {
        expect(
          screen.getByTestId("theater-cache-cleared-notice"),
        ).toHaveTextContent("12.1 MiB");
      });
      expect(
        screen.queryByTestId("theater-clear-cache"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
        "data-cached",
        "false",
      );

      // Late initial cached snapshot now returns successfully (before timeout) -> MUST NOT overwrite 0 B cleared state
      await act(async () => {
        statusQueue[0]!.resolve(makeStatusResponse(["v0.12.0", "v0.13.0"]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
        "data-cached",
        "false",
      );
      expect(screen.getByTestId("theater-episode-v0.12.0")).toHaveAttribute(
        "data-cached",
        "false",
      );
      expect(
        screen.queryByTestId("theater-clear-cache"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("theater-privacy-status"),
      ).not.toHaveTextContent("Cached locally");
      view.unmount();
    }

    // --- Scenario B & C: delayed v0.12 refresh & delayed initial empty snapshot must NOT overwrite v0.13 cached after switch/reopen ---
    {
      const heldStatuses: DeferredStatus[] = [];
      let statusIdx = 0;
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            statusIdx += 1;
            // Hold #1 (initial empty) and #2 (v0.12 post-play) so #3 (v0.13 post-play) settles first
            if (statusIdx === 1 || statusIdx === 2) {
              return new Promise<Response>((resolve, reject) => {
                heldStatuses.push({ resolve, signal: init?.signal });
                init?.signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            return makeStatusResponse(["v0.12.0", "v0.13.0"]);
          }
          if (url.includes("/v0/atlas-videos/media/")) {
            return new Response("f", {
              status: 206,
              headers: { "content-type": "video/mp4" },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );
      win.lingerDesktop = {
        atlasVideos: {
          getBridge: async () => ({
            baseUrl: "http://127.0.0.1:49107",
            token: "seq-bc-tok",
            airGapped: false,
          }),
        },
      };

      const view = renderAtlas();
      await waitFor(() => {
        expect(heldStatuses).toHaveLength(1);
      });

      // Play v0.12.0 (#2 held), ArrowRight to v0.13.0 (#3 resolves cached=true)
      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      );
      await screen.findByTestId("theater-video-element");
      await waitFor(() => {
        expect(heldStatuses).toHaveLength(2);
      });
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await waitFor(() => {
        expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
          "data-cached",
          "true",
        );
      });

      // Close and reopen v0.13.0 (#4 resolves cached=true)
      fireEvent.click(screen.getByTestId("theater-close-button"));
      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      );
      await screen.findByTestId("theater-video-element");
      await waitFor(() => {
        expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
          "data-cached",
          "true",
        );
      });

      // Release stale #2 (only v0.12 cached) and stale #1 (empty) -> MUST NOT revert v0.13 to false
      await act(async () => {
        heldStatuses[1]!.resolve(makeStatusResponse(["v0.12.0"]));
        heldStatuses[0]!.resolve(makeStatusResponse([]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
        "data-cached",
        "true",
      );
      expect(screen.getByTestId("theater-privacy-status")).toHaveTextContent(
        "Cached locally",
      );
      view.unmount();
    }

    // --- Scenario D & E: delayed post-clear empty refresh must NOT overwrite subsequent re-cache, and cancelled 404 recheck must NOT drop genuine post-play refresh ---
    {
      let heldClearStatus: DeferredStatus | null = null;
      let heldV12Status: DeferredStatus | null = null;
      let phase: "initial" | "post_clear" | "recache" | "cancel_404" =
        "initial";
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            if (phase === "initial") {
              return makeStatusResponse(["v0.13.0"]);
            }
            if (phase === "post_clear") {
              phase = "recache";
              return new Promise<Response>((resolve) => {
                heldClearStatus = { resolve, signal: init?.signal };
              });
            }
            if (phase === "recache") {
              return makeStatusResponse(["v0.13.0"]);
            }
            // cancel_404 phase: first /status is v0.12 post-play (held), second is 404 recheck (cancelled)
            if (!heldV12Status) {
              return new Promise<Response>((resolve) => {
                heldV12Status = { resolve, signal: init?.signal };
              });
            }
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          if (
            url.includes("/v0/atlas-videos/cache") &&
            init?.method === "DELETE"
          ) {
            phase = "post_clear";
            return new Response(
              JSON.stringify({
                ok: true,
                removed_files: 1,
                freed_bytes: 7_426_789,
                cache_dir_bytes: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/v0/atlas-videos/media/v0.13.0/video")) {
            if (phase === "cancel_404") {
              return new Response(
                JSON.stringify({
                  ok: false,
                  code: "atlas_video_unavailable",
                  message: "Release video for this version is not ready yet.",
                }),
                {
                  status: 404,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response("f", {
              status: 206,
              headers: { "content-type": "video/mp4" },
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
            return new Response("f", {
              status: 206,
              headers: { "content-type": "video/mp4" },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );
      win.lingerDesktop = {
        atlasVideos: {
          getBridge: async () => ({
            baseUrl: "http://127.0.0.1:49108",
            token: "seq-de-tok",
            airGapped: false,
          }),
        },
      };

      const view = renderAtlas();
      await waitFor(() => {
        expect(
          screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
        ).toHaveAttribute("data-cached", "true");
      });

      // Open v0.13.0, clear cache (its refresh hangs in heldClearStatus), close & immediately re-play v0.13.0 (recaches!)
      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      );
      await screen.findByTestId("theater-video-element");
      fireEvent.click(screen.getByTestId("theater-clear-cache"));
      fireEvent.click(screen.getByTestId("theater-clear-cache"));
      await waitFor(() => {
        expect(heldClearStatus).not.toBeNull();
      });
      fireEvent.click(screen.getByTestId("theater-close-button"));
      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      );
      await screen.findByTestId("theater-video-element");

      // Release stale post-clear empty snapshot AFTER re-cache -> MUST NOT clobber re-cached v0.13.0
      await act(async () => {
        heldClearStatus!.resolve(makeStatusResponse([]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
        "data-cached",
        "true",
      );

      // Scenario E: switch to v0.12.0 (post-play refresh held), switch to 404 v0.13.0 (recheck cancelled on close) -> genuine v0.12.0 cached refresh MUST still apply!
      phase = "cancel_404";
      fireEvent.click(screen.getByTestId("theater-episode-v0.12.0"));
      await waitFor(() => {
        expect(heldV12Status).not.toBeNull();
      });
      fireEvent.click(screen.getByTestId("theater-episode-v0.13.0"));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.click(screen.getByTestId("theater-close-button"));

      await act(async () => {
        heldV12Status!.resolve(makeStatusResponse(["v0.12.0", "v0.13.0"]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      ).toHaveAttribute("data-cached", "true");
      view.unmount();
    }
  });

  it("preserves still-valid cached and legacy manifest snapshots when post-playback hit refreshes fail (503 or timeout) in early/late arrival orders and repeated hits, while keeping cache-clear and cache-fill ordering safe", async () => {
    const makeLegacyOrModernStatus = ({
      airGapped,
      cachedVersions,
      v13Status = "upcoming",
    }: {
      readonly airGapped: boolean;
      readonly cachedVersions: readonly string[];
      readonly v13Status?: "ready" | "upcoming";
    }) => {
      const cachedSet = new Set(cachedVersions);
      const versions: Record<
        string,
        {
          status: "ready" | "upcoming";
          video_cached: boolean;
          video_size_bytes: number;
          poster_cached: boolean;
          poster_size_bytes: number;
        }
      > = {};
      let total = 0;
      for (let minor = 1; minor <= 13; minor += 1) {
        const ver = `v0.${minor}.0`;
        const status = minor === 13 ? v13Status : "ready";
        const hit = status === "ready" && cachedSet.has(ver);
        const bytes = hit ? (minor === 12 ? 5_251_287 : 7_426_789) : 0;
        total += bytes;
        versions[ver] = {
          status,
          video_cached: hit,
          video_size_bytes: bytes,
          poster_cached: false,
          poster_size_bytes: 0,
        };
      }
      return new Response(
        JSON.stringify({
          ok: true,
          air_gapped: airGapped,
          base_url_configured: true,
          base_url_host: "media.lingerx.test",
          cache_dir_bytes: total,
          versions,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // --- 0) preflightAtlasVideoDaemonMedia surfaces X-Atlas-Video-Cache accurately ---
    {
      const bridge: AtlasVideosBridgeConfig = {
        baseUrl: "http://127.0.0.1:49109",
        token: "hdr-tok",
      };
      let headerVal: string | null = "hit";
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async () => {
          const headers: Record<string, string> = {
            "content-type": "video/mp4",
          };
          if (headerVal !== null) headers["x-atlas-video-cache"] = headerVal;
          return new Response("f", { status: 206, headers });
        }),
      );
      expect(
        await preflightAtlasVideoDaemonMedia(bridge, "v0.12.0", "video"),
      ).toEqual({ ok: true, cacheState: "hit" });
      headerVal = "miss";
      expect(
        await preflightAtlasVideoDaemonMedia(bridge, "v0.12.0", "video"),
      ).toEqual({ ok: true, cacheState: "miss" });
      headerVal = null;
      expect(
        await preflightAtlasVideoDaemonMedia(bridge, "v0.12.0", "video"),
      ).toEqual({ ok: true, cacheState: "unknown" });
    }

    // --- 1) Air-Gapped pre-cached v0.12 + legacy v0.13 upcoming: hold #1, play hit, #2 returns 503, #1 arrives LATE ---
    {
      let releaseStatus1: ((resp: Response) => void) | null = null;
      let statusCalls = 0;
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            statusCalls += 1;
            if (statusCalls === 1) {
              return new Promise<Response>((resolve, reject) => {
                releaseStatus1 = resolve;
                init?.signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            return new Response("{}", { status: 503 });
          }
          if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
            return new Response("f", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "x-atlas-video-cache": "hit",
              },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );
      win.lingerDesktop = {
        atlasVideos: {
          getBridge: async () => ({
            baseUrl: "http://127.0.0.1:49110",
            token: "r4-1-tok",
            airGapped: true,
          }),
        },
      };

      const view = renderAtlas();
      await waitFor(() => {
        expect(releaseStatus1).not.toBeNull();
      });

      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      );
      await screen.findByTestId("theater-video-element");
      await waitFor(() => {
        expect(statusCalls).toBe(2);
      });

      // #2 already failed 503; releasing #1 now MUST commit cached v0.12 AND legacy v0.13 upcoming!
      await act(async () => {
        releaseStatus1!(
          makeLegacyOrModernStatus({
            airGapped: true,
            cachedVersions: ["v0.12.0"],
            v13Status: "upcoming",
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.12.0")).toHaveAttribute(
        "data-cached",
        "true",
      );
      expect(screen.getByTestId("theater-clear-cache")).toBeInTheDocument();
      expect(screen.getByTestId("theater-privacy-status")).toHaveTextContent(
        "Cached locally",
      );
      expect(
        screen.queryByTestId("theater-episode-v0.13.0"),
      ).not.toBeInTheDocument();
      view.unmount();
    }

    // --- 2) Air-Gapped pre-cached v0.12 + legacy v0.13 upcoming: hold #1, play hit, #2 TIMES OUT (3s), #1 arrives EARLY before timeout ---
    vi.useFakeTimers();
    try {
      let releaseStatus1: ((resp: Response) => void) | null = null;
      let statusCalls = 0;
      let status2TimedOut = false;
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            statusCalls += 1;
            if (statusCalls === 1) {
              return new Promise<Response>((resolve, reject) => {
                releaseStatus1 = resolve;
                init?.signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  status2TimedOut = true;
                  reject(
                    init.signal?.reason ??
                      new DOMException("Timed out", "TimeoutError"),
                  );
                },
                { once: true },
              );
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
            return new Response("f", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "x-atlas-video-cache": "hit",
              },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );
      win.lingerDesktop = {
        atlasVideos: {
          getBridge: async () => ({
            baseUrl: "http://127.0.0.1:49111",
            token: "r4-2-tok",
            airGapped: true,
          }),
        },
      };

      const view = renderAtlas();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(releaseStatus1).not.toBeNull();

      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(statusCalls).toBe(2);

      // #1 resolves early (480ms) while #2 is still pending -> commits immediately!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(460);
        releaseStatus1!(
          makeLegacyOrModernStatus({
            airGapped: true,
            cachedVersions: ["v0.12.0"],
            v13Status: "upcoming",
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.12.0")).toHaveAttribute(
        "data-cached",
        "true",
      );
      expect(screen.getByTestId("theater-clear-cache")).toBeInTheDocument();
      expect(
        screen.queryByTestId("theater-episode-v0.13.0"),
      ).not.toBeInTheDocument();

      // Now let #2 hit the 3s timeout -> MUST NOT clobber #1!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ATLAS_STATUS_TIMEOUT_MS + 50);
      });
      expect(status2TimedOut).toBe(true);
      expect(screen.getByTestId("theater-episode-v0.12.0")).toHaveAttribute(
        "data-cached",
        "true",
      );
      expect(screen.getByTestId("theater-clear-cache")).toBeInTheDocument();
      expect(screen.getByTestId("theater-privacy-status")).toHaveTextContent(
        "Cached locally",
      );
      expect(
        screen.queryByTestId("theater-episode-v0.13.0"),
      ).not.toBeInTheDocument();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }

    // --- 5) Cache-fill (miss) defers stale pre-fill clear snapshot while in flight, falls back on 503, and confirmed DELETE still permanently rejects pre-delete #1 ---
    {
      let releaseInitial: ((resp: Response) => void) | null = null;
      let releasePostClear: ((resp: Response) => void) | null = null;
      let releaseRecache: ((resp: Response) => void) | null = null;
      let stage: "initial" | "post_clear" | "recache" | "fail_fill" = "initial";
      let statusCalls = 0;

      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            statusCalls += 1;
            if (statusCalls === 1) {
              return new Promise<Response>((resolve) => {
                releaseInitial = resolve;
              });
            }
            if (stage === "initial") {
              return makeLegacyOrModernStatus({
                airGapped: false,
                cachedVersions: ["v0.13.0"],
                v13Status: "ready",
              });
            }
            if (stage === "post_clear") {
              stage = "recache";
              return new Promise<Response>((resolve) => {
                releasePostClear = resolve;
              });
            }
            if (stage === "recache") {
              stage = "fail_fill";
              return new Promise<Response>((resolve) => {
                releaseRecache = resolve;
              });
            }
            return new Response("{}", { status: 503 });
          }
          if (
            url.includes("/v0/atlas-videos/cache") &&
            init?.method === "DELETE"
          ) {
            stage = "post_clear";
            return new Response(
              JSON.stringify({
                ok: true,
                removed_files: 1,
                freed_bytes: 7_426_789,
                cache_dir_bytes: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/v0/atlas-videos/media/")) {
            return new Response("f", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "x-atlas-video-cache": stage === "initial" ? "hit" : "miss",
              },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );
      win.lingerDesktop = {
        atlasVideos: {
          getBridge: async () => ({
            baseUrl: "http://127.0.0.1:49114",
            token: "r4-5-tok",
            airGapped: false,
          }),
        },
      };

      const view = renderAtlas();
      await waitFor(() => {
        expect(releaseInitial).not.toBeNull();
      });

      // Play v0.13 (hit, #2 returns cached v0.13), then Clear cache (#3 held)
      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      );
      await screen.findByTestId("theater-video-element");
      await waitFor(() => {
        expect(screen.getByTestId("theater-clear-cache")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("theater-clear-cache"));
      fireEvent.click(screen.getByTestId("theater-clear-cache"));
      await waitFor(() => {
        expect(releasePostClear).not.toBeNull();
      });

      // Pre-delete #1 arrives BEFORE #3 resolves -> MUST be permanently ignored by clearFloor!
      await act(async () => {
        releaseInitial!(
          makeLegacyOrModernStatus({
            airGapped: false,
            cachedVersions: ["v0.12.0", "v0.13.0"],
            v13Status: "ready",
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.12.0")).toHaveAttribute(
        "data-cached",
        "false",
      );

      // Immediately close & re-play v0.13 (miss -> #4 held)
      fireEvent.click(screen.getByTestId("theater-close-button"));
      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      );
      await screen.findByTestId("theater-video-element");
      await waitFor(() => {
        expect(releaseRecache).not.toBeNull();
      });

      // Stale post-clear #3 (empty) arrives BEFORE #4 (recache) -> deferred while #4 is pending (no stale false flash!)
      await act(async () => {
        releasePostClear!(
          makeLegacyOrModernStatus({
            airGapped: false,
            cachedVersions: [],
            v13Status: "ready",
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
        "data-cached",
        "true",
      );

      // #4 succeeds -> commits recached v0.13 cleanly!
      await act(async () => {
        releaseRecache!(
          makeLegacyOrModernStatus({
            airGapped: false,
            cachedVersions: ["v0.13.0"],
            v13Status: "ready",
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("theater-episode-v0.13.0")).toHaveAttribute(
        "data-cached",
        "true",
      );
      view.unmount();
    }

    // --- 6) Cache-fill (miss) 503 fallback flushes deferred legacy #1 so v0.13 upcoming is NOT lost ---
    {
      let releaseInitial: ((resp: Response) => void) | null = null;
      let releaseFill503: ((resp: Response) => void) | null = null;
      let statusCalls = 0;

      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            statusCalls += 1;
            if (statusCalls === 1) {
              return new Promise<Response>((resolve) => {
                releaseInitial = resolve;
              });
            }
            return new Promise<Response>((resolve) => {
              releaseFill503 = resolve;
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
            return new Response("f", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "x-atlas-video-cache": "miss",
              },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );
      win.lingerDesktop = {
        atlasVideos: {
          getBridge: async () => ({
            baseUrl: "http://127.0.0.1:49115",
            token: "r4-6-tok",
            airGapped: false,
          }),
        },
      };

      const view = renderAtlas();
      await waitFor(() => {
        expect(releaseInitial).not.toBeNull();
      });

      fireEvent.click(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      );
      await screen.findByTestId("theater-video-element");
      await waitFor(() => {
        expect(releaseFill503).not.toBeNull();
      });

      // #1 resolves while #2 (miss) is still pending (deferred), then #2 fails 503 -> #1 flushes and locks legacy v0.13 upcoming!
      await act(async () => {
        releaseInitial!(
          makeLegacyOrModernStatus({
            airGapped: false,
            cachedVersions: [],
            v13Status: "upcoming",
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        releaseFill503!(new Response("{}", { status: 503 }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        screen.queryByTestId("theater-episode-v0.13.0"),
      ).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("strictly validates Content-Range total length, Content-Length on 200, trusted identity fields, and cache: no-store for replaced v0.15.0 without regressing unreplaced releases", async () => {
    const v15 = resolveAtlasReleaseVideo("v0.15.0")!;
    const v14 = resolveAtlasReleaseVideo("v0.14.0")!;
    const v16 = resolveAtlasReleaseVideo("v0.16.0")!;

    expect(requiresStrictDaemonMediaVerification(v15)).toBe(true);
    expect(requiresStrictDaemonMediaVerification(v14)).toBe(false);
    expect(requiresStrictDaemonMediaVerification(v16)).toBe(false);

    // Pure parser checks: 206 MUST use strict Content-Range total, never slice Content-Length
    expect(
      parseAtlasVideoPreflightTotalBytes(
        new Response("x", {
          status: 206,
          headers: {
            "content-range": `bytes 0-0/${v15.sizeBytes}`,
            "content-length": "1",
          },
        }),
      ),
    ).toBe(v15.sizeBytes);
    expect(
      parseAtlasVideoPreflightTotalBytes(
        new Response("x", {
          status: 206,
          headers: { "content-length": "1" },
        }),
      ),
    ).toBeNull();
    expect(
      parseAtlasVideoPreflightTotalBytes(
        new Response("x", {
          status: 206,
          headers: { "content-length": String(v15.sizeBytes) },
        }),
      ),
    ).toBeNull();
    for (const badRange of [
      "bytes 0-0/*",
      "bytes */21934433",
      "bytes 0-0/abc",
      "bytes 5-2/21934433",
      "bytes 0-21934433/21934433",
      "items 0-0/21934433",
      "bytes 0-0/0",
      "bytes\t0-0/21934433",
      "bytes  0-0/21934433",
      "bytes   0-0/21934433",
    ]) {
      expect(
        parseAtlasVideoPreflightTotalBytes(
          new Response("x", {
            status: 206,
            headers: { "content-range": badRange, "content-length": "1" },
          }),
        ),
        badRange,
      ).toBeNull();
    }

    // HTTP 200 checks: requires complete positive integer Content-Length and rejects ANY Content-Range (including empty/whitespace)
    expect(
      parseAtlasVideoPreflightTotalBytes(
        new Response("full", {
          status: 200,
          headers: { "content-length": String(v15.sizeBytes) },
        }),
      ),
    ).toBe(v15.sizeBytes);
    const bad200Headers: ReadonlyArray<Record<string, string>> = [
      {},
      { "content-length": "1" },
      { "content-length": "21934433abc" },
      { "content-length": "0" },
      {
        "content-length": String(v15.sizeBytes),
        "content-range": `bytes 0-0/${v15.sizeBytes}`,
      },
      {
        "content-length": String(v15.sizeBytes),
        "content-range": "",
      },
      {
        "content-length": String(v15.sizeBytes),
        "content-range": "   ",
      },
    ];
    for (const badHeaders of bad200Headers) {
      const parsed = parseAtlasVideoPreflightTotalBytes(
        new Response("full", { status: 200, headers: badHeaders }),
      );
      if (badHeaders["content-length"] === "1") {
        expect(parsed).toBe(1);
      } else {
        expect(parsed).toBeNull();
      }
    }

    // Status-level media identity & warm-cache byte mismatch detection
    expect(
      hasDaemonMediaIdentityMismatch(v15, {
        status: "ready",
        videoCached: true,
        videoSizeBytes: 7_242_351,
      }),
    ).toBe(true);
    expect(
      resolveAtlasReleaseVideoAvailability(v15, {
        "v0.15.0": {
          status: "ready",
          videoCached: true,
          videoSizeBytes: 7_242_351,
        },
      }),
    ).toBe("daemon_update_required");
    expect(
      resolveAtlasReleaseVideoAvailability(v15, {
        "v0.15.0": {
          status: "ready",
          videoCached: true,
          videoSizeBytes: v15.sizeBytes,
        },
      }),
    ).toBe("ready");
    expect(
      resolveAtlasReleaseVideoAvailability(v15, {
        "v0.15.0": {
          status: "ready",
          posterCached: true,
          posterSizeBytes: 22_146,
        },
      }),
    ).toBe("daemon_update_required");
    // Trusted identity mismatch catches ALL versions (even unreplaced v0.14.0 / v0.16.0)
    expect(
      resolveAtlasReleaseVideoAvailability(v14, {
        "v0.14.0": {
          status: "ready",
          videoSha256: "0".repeat(64),
        },
      }),
    ).toBe("daemon_update_required");
    expect(
      resolveAtlasReleaseVideoAvailability(v16, {
        "v0.16.0": {
          status: "ready",
          videoKey: "v0.16.0/wrong.mp4",
        },
      }),
    ).toBe("daemon_update_required");
    // Unreplaced releases stay ready without trusted mismatch
    expect(
      resolveAtlasReleaseVideoAvailability(v14, {
        "v0.14.0": { status: "ready", videoCached: false, videoSizeBytes: 0 },
      }),
    ).toBe("ready");
    expect(
      resolveAtlasReleaseVideoAvailability(v16, {
        "v0.16.0": {
          status: "ready",
          videoCached: true,
          videoSizeBytes: v16.sizeBytes,
        },
      }),
    ).toBe("ready");

    // preflightAtlasVideoDaemonMedia verifies strict Content-Range/Content-Length & passes cache: no-store
    const bridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49200",
      token: "strict-tok",
    };
    const seenCaches: Array<RequestCache | undefined> = [];
    let nextResponse: () => Response = () =>
      new Response("f", {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes 0-0/${v15.sizeBytes}`,
          "content-length": "1",
          "x-atlas-video-cache": "miss",
        },
      });
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (_input, init) => {
        seenCaches.push(init?.cache);
        return nextResponse();
      }),
    );

    const strictExpected = {
      sizeBytes: v15.sizeBytes,
      sha256: v15.sha256,
      videoKey: v15.videoKey,
      posterKey: v15.posterKey,
      strict: true,
    };
    expect(
      await preflightAtlasVideoDaemonMedia(
        bridge,
        "v0.15.0",
        "video",
        undefined,
        5_000,
        strictExpected,
      ),
    ).toEqual({ ok: true, cacheState: "miss" });
    expect(seenCaches[0]).toBe("no-store");

    // 200 OK full length match passes
    nextResponse = () =>
      new Response("full", {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(v15.sizeBytes),
          "x-atlas-video-cache": "hit",
        },
      });
    expect(
      await preflightAtlasVideoDaemonMedia(
        bridge,
        "v0.15.0",
        "video",
        undefined,
        5_000,
        strictExpected,
      ),
    ).toEqual({ ok: true, cacheState: "hit" });

    // Stale old 7,242,351 B cut, missing Content-Range, wildcard *, malformed header, or 200 mismatch all fail closed
    const rejectCases: ReadonlyArray<{
      readonly label: string;
      readonly build: () => Response;
    }> = [
      {
        label: "old 7242351 B Content-Range",
        build: () =>
          new Response("f", {
            status: 206,
            headers: {
              "content-range": "bytes 0-0/7242351",
              "content-length": "1",
            },
          }),
      },
      {
        label: "206 missing Content-Range with slice Content-Length 1",
        build: () =>
          new Response("f", {
            status: 206,
            headers: { "content-length": "1" },
          }),
      },
      {
        label: "206 wildcard Content-Range",
        build: () =>
          new Response("f", {
            status: 206,
            headers: {
              "content-range": "bytes 0-0/*",
              "content-length": "1",
            },
          }),
      },
      {
        label: "206 malformed Content-Range",
        build: () =>
          new Response("f", {
            status: 206,
            headers: { "content-range": "bytes 0-0/invalid" },
          }),
      },
      {
        label: "206 Content-Range leading NBSP 0xA0",
        build: () =>
          new Response("f", {
            status: 206,
            headers: { "content-range": `\u00A0bytes 0-0/${v15.sizeBytes}` },
          }),
      },
      {
        label: "206 Content-Range trailing NBSP 0xA0",
        build: () =>
          new Response("f", {
            status: 206,
            headers: { "content-range": `bytes 0-0/${v15.sizeBytes}\u00A0` },
          }),
      },
      {
        label: "200 Content-Length leading NBSP 0xA0",
        build: () =>
          new Response("full", {
            status: 200,
            headers: { "content-length": `\u00A0${v15.sizeBytes}` },
          }),
      },
      {
        label: "200 Content-Length trailing NBSP 0xA0",
        build: () =>
          new Response("full", {
            status: 200,
            headers: { "content-length": `${v15.sizeBytes}\u00A0` },
          }),
      },
      {
        label: "206 trusted SHA-256 header with NBSP 0xA0",
        build: () =>
          new Response("f", {
            status: 206,
            headers: {
              "content-range": `bytes 0-0/${v15.sizeBytes}`,
              "x-atlas-video-sha256": `\u00A0${v15.sha256}`,
            },
          }),
      },
      {
        label: "206 trusted key header with NBSP 0xA0",
        build: () =>
          new Response("f", {
            status: 206,
            headers: {
              "content-range": `bytes 0-0/${v15.sizeBytes}`,
              "x-atlas-video-key": `\u00A0${v15.videoKey}`,
            },
          }),
      },
      {
        label: "200 wrong Content-Length",
        build: () =>
          new Response("full", {
            status: 200,
            headers: { "content-length": "7242351" },
          }),
      },
      {
        label: "200 missing Content-Length",
        build: () => new Response("full", { status: 200 }),
      },
      {
        label: "trusted SHA-256 response header mismatch",
        build: () =>
          new Response("f", {
            status: 206,
            headers: {
              "content-range": `bytes 0-0/${v15.sizeBytes}`,
              "x-atlas-video-sha256": "0".repeat(64),
            },
          }),
      },
    ];
    for (const tc of rejectCases) {
      nextResponse = tc.build;
      const res = await preflightAtlasVideoDaemonMedia(
        bridge,
        "v0.15.0",
        "video",
        undefined,
        5_000,
        strictExpected,
      );
      expect(res, tc.label).toMatchObject({
        ok: false,
        code: "atlas_video_daemon_mismatch",
      });
    }

    // Unreplaced v0.16.0 passes on minimal 206 (no regression) unless trusted header mismatches
    nextResponse = () =>
      new Response("f", {
        status: 206,
        headers: { "content-type": "video/mp4", "x-atlas-video-cache": "hit" },
      });
    expect(
      await preflightAtlasVideoDaemonMedia(
        bridge,
        "v0.16.0",
        "video",
        undefined,
        5_000,
        {
          sizeBytes: v16.sizeBytes,
          sha256: v16.sha256,
          videoKey: v16.videoKey,
          strict: false,
        },
      ),
    ).toEqual({ ok: true, cacheState: "hit" });

    nextResponse = () =>
      new Response("f", {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "x-atlas-video-key": "v0.16.0/wrong.mp4",
        },
      });
    expect(
      await preflightAtlasVideoDaemonMedia(
        bridge,
        "v0.16.0",
        "video",
        undefined,
        5_000,
        {
          sizeBytes: v16.sizeBytes,
          sha256: v16.sha256,
          videoKey: v16.videoKey,
          strict: false,
        },
      ),
    ).toMatchObject({ ok: false, code: "atlas_video_daemon_mismatch" });
  });

  it("blocks stale local-daemon v0.15.0 playback on both cold and warm caches with zh-CN/en guidance and recovers on Retry after daemon upgrade", async () => {
    const v15 = resolveAtlasReleaseVideo("v0.15.0")!;
    const v14 = resolveAtlasReleaseVideo("v0.14.0")!;
    const v16 = resolveAtlasReleaseVideo("v0.16.0")!;

    // --- Case 1: Mixed-version COLD cache in zh-CN (old daemon serves 7,242,351 B) -> blocks old video, shows update+restart notice + Retry, then recovers after daemon restarts on new port/token ---
    await setLanguage("zh-CN");
    let daemonUpgraded = false;
    let oldV15Cached = false;
    const requestedUrls: string[] = [];

    const oldBridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49201",
      token: "old-daemon-tok",
      airGapped: false,
    };
    const newBridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49202",
      token: "new-daemon-tok",
      airGapped: false,
    };

    const buildVersions = (upgraded: boolean, v15Cached: boolean) => ({
      "v0.14.0": {
        status: "ready",
        video_cached: false,
        video_size_bytes: 0,
        poster_cached: false,
        poster_size_bytes: 0,
      },
      "v0.15.0": {
        status: "ready",
        video_cached: v15Cached,
        video_size_bytes: v15Cached
          ? upgraded
            ? v15.sizeBytes
            : 7_242_351
          : 0,
        poster_cached: false,
        poster_size_bytes: 0,
      },
      "v0.16.0": {
        status: "ready",
        video_cached: false,
        video_size_bytes: 0,
        poster_cached: false,
        poster_size_bytes: 0,
      },
    });

    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestedUrls.push(url);

        if (url.startsWith(oldBridge.baseUrl)) {
          if (daemonUpgraded) {
            throw new TypeError("Failed to fetch (old daemon port closed)");
          }
          if (url.endsWith("/v0/atlas-videos/status")) {
            return Response.json({
              ok: true,
              air_gapped: false,
              base_url_configured: true,
              base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
              cache_dir_bytes: oldV15Cached ? 7_242_351 : 0,
              versions: buildVersions(false, oldV15Cached),
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
            oldV15Cached = true;
            return new Response("o", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": "bytes 0-0/7242351",
                "content-length": "1",
                "x-atlas-video-cache": "miss",
              },
            });
          }
          if (
            url.includes("/v0/atlas-videos/media/v0.14.0/video") ||
            url.includes("/v0/atlas-videos/media/v0.16.0/video")
          ) {
            const size = url.includes("v0.14.0")
              ? v14.sizeBytes
              : v16.sizeBytes;
            return new Response("f", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes 0-0/${size}`,
                "content-length": "1",
                "x-atlas-video-cache": "miss",
              },
            });
          }
        }

        if (url.startsWith(newBridge.baseUrl)) {
          if (url.endsWith("/v0/atlas-videos/status")) {
            return Response.json({
              ok: true,
              air_gapped: false,
              base_url_configured: true,
              base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
              cache_dir_bytes: v15.sizeBytes,
              versions: buildVersions(true, true),
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
            return new Response("n", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes 0-0/${v15.sizeBytes}`,
                "content-length": "1",
                "x-atlas-video-cache": "miss",
              },
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.16.0/video")) {
            return new Response("n", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes 0-0/${v16.sizeBytes}`,
                "content-length": "1",
                "x-atlas-video-cache": "miss",
              },
            });
          }
        }

        return new Response("{}", { status: 404 });
      }),
    );

    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => (daemonUpgraded ? newBridge : oldBridge),
      },
    };

    const coldView = renderAtlas(false);
    await waitFor(() => {
      expect(
        requestedUrls.some(
          (u) => u === `${oldBridge.baseUrl}/v0/atlas-videos/status`,
        ),
      ).toBe(true);
    });

    // Unreplaced v0.14.0 & v0.16.0 still work normally on old daemon
    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.14.0"));
    const v14Video = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v14Video.getAttribute("src")).toBe(
      `${oldBridge.baseUrl}/v0/atlas-videos/media/v0.14.0/video?token=old-daemon-tok`,
    );
    fireEvent.click(screen.getByTestId("theater-episode-v0.16.0"));
    const v16Video = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v16Video.getAttribute("src")).toBe(
      `${oldBridge.baseUrl}/v0/atlas-videos/media/v0.16.0/video?token=old-daemon-tok`,
    );

    // Switching to v0.15.0 on cold-cache old daemon intercepts 7,242,351 B cut and NEVER mounts <video>
    fireEvent.click(screen.getByTestId("theater-episode-v0.15.0"));
    const mismatchFallback = await screen.findByTestId("theater-fallback-card");
    expect(mismatchFallback).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );
    expect(
      screen.queryByTestId("theater-video-element"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("theater-diagnostic-banner")).toHaveTextContent(
      zhShard.evolutionAtlasVideos.fallbackDaemonMediaMismatchTitle.replace(
        "{version}",
        "v0.15.0",
      ),
    );
    expect(screen.getByTestId("theater-privacy-status")).toHaveTextContent(
      zhShard.evolutionAtlasVideos.theaterStatusDaemonUpdateRequired,
    );

    // User updates & restarts local-daemon on a new port/token (old port is now closed) -> Retry promotes bridge & plays updated v0.15.0!
    daemonUpgraded = true;
    const reqCountBeforeRetry = requestedUrls.length;
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    const upgradedVideo = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(upgradedVideo.getAttribute("src")).toBe(
      `${newBridge.baseUrl}/v0/atlas-videos/media/v0.15.0/video?token=new-daemon-tok`,
    );
    expect(upgradedVideo.getAttribute("poster")).toBeNull();

    // Closing the theater immediately reflects refreshed status on Spine & Inspector (no update-required badge, v0.15.0 restored!)
    fireEvent.click(screen.getByTestId("theater-close-button"));
    await waitFor(() => {
      expect(
        screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
      ).toHaveAttribute("data-cached", "true");
    });
    expect(
      screen.queryByTestId("evolution-spine-video-update-required-v0.15.0"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("atlas-node-agent-ops-canvas-v015"));
    const v15InspectorCard = within(
      screen.getByTestId("evolution-specimen-inspector"),
    ).getByTestId("evolution-inspector-release-film");
    expect(v15InspectorCard).toHaveAttribute("data-availability", "ready");
    expect(
      within(v15InspectorCard).getByTestId("evolution-inspector-watch-film"),
    ).toBeInTheDocument();
    expect(
      within(v15InspectorCard).queryByTestId(
        "evolution-inspector-update-required-badge",
      ),
    ).not.toBeInTheDocument();

    // Opening v0.16.0 after closing the modal uses the promoted new bridge (0 requests to dead old port!)
    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.16.0"));
    const v16AfterUpgrade = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v16AfterUpgrade.getAttribute("src")).toBe(
      `${newBridge.baseUrl}/v0/atlas-videos/media/v0.16.0/video?token=new-daemon-tok`,
    );
    const postRetryRequests = requestedUrls.slice(reqCountBeforeRetry);
    expect(postRetryRequests.some((u) => u.startsWith(oldBridge.baseUrl))).toBe(
      false,
    );
    expect(requestedUrls.some((u) => u.includes("r2.dev"))).toBe(false);
    coldView.unmount();

    // --- Case 2: Mixed-version WARM cache in English (old daemon /status already reports 7,242,351 B cached) ---
    resetLanguageForTest();
    const warmRequested: string[] = [];
    let warmUpgraded = false;
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        warmRequested.push(url);
        if (url.endsWith("/v0/atlas-videos/status")) {
          return Response.json({
            ok: true,
            air_gapped: false,
            base_url_configured: true,
            base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
            cache_dir_bytes: warmUpgraded ? v15.sizeBytes : 7_242_351,
            versions: buildVersions(warmUpgraded, true),
          });
        }
        if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
          return new Response("x", {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": `bytes 0-0/${warmUpgraded ? v15.sizeBytes : 7_242_351}`,
              "content-length": "1",
              "x-atlas-video-cache": "hit",
            },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => oldBridge,
      },
    };

    const warmPage = renderAtlas(false);
    // Warm-cache mismatch is caught directly from /status: Spine & Inspector show update-required with 0 /media/ calls
    await waitFor(() => {
      expect(
        screen.getByTestId("evolution-spine-video-update-required-v0.15.0"),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("evolution-spine-video-badge-v0.15.0"),
    ).not.toBeInTheDocument();
    expect(
      warmRequested.some((u) => u.includes("/v0/atlas-videos/media/v0.15.0/")),
    ).toBe(false);
    warmPage.unmount();

    // Direct Theater mount against warm-cached stale status blocks immediately with English notice + Retry, then recovers on Retry once upgraded
    const warmModal = render(
      <AtlasReleaseTheaterModal
        bridge={oldBridge}
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={vi.fn()}
        onSelectVersion={vi.fn()}
        status={{
          ok: true,
          airGapped: false,
          baseUrlConfigured: true,
          baseUrlHost: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
          cacheDirBytes: 7_242_351,
          versions: {
            "v0.15.0": {
              status: "ready",
              videoCached: true,
              videoSizeBytes: 7_242_351,
              posterCached: false,
              posterSizeBytes: 0,
            },
          },
        }}
        version="v0.15.0"
      />,
    );
    const warmFallback = await screen.findByTestId("theater-fallback-card");
    expect(warmFallback).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );
    expect(screen.getByTestId("theater-diagnostic-banner")).toHaveTextContent(
      "Update and restart local service to retry v0.15.0",
    );
    expect(
      screen.queryByTestId("theater-video-element"),
    ).not.toBeInTheDocument();
    expect(
      warmRequested.some((u) => u.includes("/v0/atlas-videos/media/v0.15.0/")),
    ).toBe(false);

    warmUpgraded = true;
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    const recoveredV15 = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(recoveredV15.getAttribute("src")).toBe(
      `${oldBridge.baseUrl}/v0/atlas-videos/media/v0.15.0/video?token=old-daemon-tok`,
    );
    warmModal.unmount();
  });

  it("never bypasses persistent /status identity mismatches on Retry (same port or new port) even when HTTP 206 reports matching total bytes", async () => {
    const v15 = resolveAtlasReleaseVideo("v0.15.0")!;

    const conflictCases: ReadonlyArray<{
      readonly label: string;
      readonly statusField: Record<string, unknown>;
      readonly initialEntry: Record<string, unknown>;
    }> = [
      {
        label: "mismatched video_sha256",
        statusField: { video_sha256: "0".repeat(64) },
        initialEntry: { videoSha256: "0".repeat(64) },
      },
      {
        label: "mismatched poster_key",
        statusField: { poster_key: "v0.15.0/poster.webp" },
        initialEntry: { posterKey: "v0.15.0/poster.webp" },
      },
      {
        label: "mismatched expected_video_size_bytes",
        statusField: { expected_video_size_bytes: 7_242_351 },
        initialEntry: { expectedVideoSizeBytes: 7_242_351 },
      },
    ];

    for (const [idx, tc] of conflictCases.entries()) {
      const bridge: AtlasVideosBridgeConfig = {
        baseUrl: `http://127.0.0.1:${49210 + idx}`,
        token: `conflict-tok-${idx}`,
      };
      const mediaCalls: string[] = [];
      let statusCalls = 0;

      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            statusCalls += 1;
            return Response.json({
              ok: true,
              air_gapped: false,
              base_url_configured: true,
              base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
              cache_dir_bytes: 0,
              versions: {
                "v0.15.0": {
                  status: "ready",
                  video_cached: false,
                  video_size_bytes: 0,
                  poster_cached: false,
                  poster_size_bytes: 0,
                  ...tc.statusField,
                },
              },
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
            mediaCalls.push(url);
            // Even when 206 reports matching total size, Retry MUST NOT bypass /status conflict!
            return new Response("x", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes 0-0/${v15.sizeBytes}`,
                "content-length": "1",
                "x-atlas-video-cache": "miss",
              },
            });
          }
          return new Response("{}", { status: 404 });
        }),
      );

      win.lingerDesktop = {
        atlasVideos: { getBridge: async () => bridge },
      };

      const view = render(
        <AtlasReleaseTheaterModal
          bridge={bridge}
          onClose={vi.fn()}
          onLocateVersion={vi.fn()}
          onRefreshStatus={vi.fn()}
          onSelectVersion={vi.fn()}
          status={{
            ok: true,
            airGapped: false,
            baseUrlConfigured: true,
            baseUrlHost: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
            cacheDirBytes: 0,
            versions: {
              "v0.15.0": {
                status: "ready",
                videoCached: false,
                videoSizeBytes: 0,
                posterCached: false,
                posterSizeBytes: 0,
                ...tc.initialEntry,
              },
            },
          }}
          version="v0.15.0"
        />,
      );

      expect(
        await screen.findByTestId("theater-fallback-card"),
        tc.label,
      ).toHaveAttribute("data-fallback-mode", "daemon_media_mismatch");
      expect(
        screen.queryByTestId("theater-video-element"),
        tc.label,
      ).not.toBeInTheDocument();

      // Click Retry -> re-fetches /status, sees persistent conflict, stays blocked with 0 /media calls
      fireEvent.click(screen.getByTestId("theater-retry-button"));
      await waitFor(() => {
        expect(statusCalls).toBe(1);
      });
      expect(
        await screen.findByTestId("theater-fallback-card"),
        `${tc.label} after retry`,
      ).toHaveAttribute("data-fallback-mode", "daemon_media_mismatch");
      expect(
        screen.queryByTestId("theater-video-element"),
        `${tc.label} video after retry`,
      ).not.toBeInTheDocument();
      expect(mediaCalls, `${tc.label} media calls`).toEqual([]);
      view.unmount();
    }

    // Port switch where new daemon /status STILL reports wrong video_sha256 across 2 consecutive retries, then clears on 3rd retry
    const portA: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49220",
      token: "port-a-tok",
    };
    const portB: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49221",
      token: "port-b-tok",
    };
    let activePort: AtlasVideosBridgeConfig = portA;
    let portBStatusCalls = 0;
    let portBShaFixed = false;
    const portBMediaCalls: string[] = [];

    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url === `${portB.baseUrl}/v0/atlas-videos/status`) {
          portBStatusCalls += 1;
          return Response.json({
            ok: true,
            air_gapped: false,
            base_url_configured: true,
            base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
            cache_dir_bytes: 0,
            versions: {
              "v0.15.0": {
                status: "ready",
                video_cached: false,
                video_size_bytes: 0,
                poster_cached: false,
                poster_size_bytes: 0,
                video_sha256: portBShaFixed ? v15.sha256 : "f".repeat(64),
              },
            },
          });
        }
        if (url.startsWith(`${portB.baseUrl}/v0/atlas-videos/media/v0.15.0/`)) {
          portBMediaCalls.push(url);
          return new Response("ok", {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": `bytes 0-0/${v15.sizeBytes}`,
              "content-length": "1",
              "x-atlas-video-cache": "miss",
            },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    win.lingerDesktop = {
      atlasVideos: { getBridge: async () => activePort },
    };

    const switchView = render(
      <AtlasReleaseTheaterModal
        bridge={portA}
        onClose={vi.fn()}
        onLocateVersion={vi.fn()}
        onRefreshStatus={vi.fn()}
        onSelectVersion={vi.fn()}
        status={{
          ok: true,
          airGapped: false,
          baseUrlConfigured: true,
          baseUrlHost: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
          cacheDirBytes: 0,
          versions: {
            "v0.15.0": {
              status: "ready",
              videoCached: false,
              videoSizeBytes: 0,
              posterCached: false,
              posterSizeBytes: 0,
              videoSha256: "e".repeat(64),
            },
          },
        }}
        version="v0.15.0"
      />,
    );

    expect(await screen.findByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );

    // Switch port to portB (still returning wrong SHA!) -> Retry #1 & Retry #2 MUST both stay blocked
    activePort = portB;
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    await waitFor(() => expect(portBStatusCalls).toBe(1));
    expect(await screen.findByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );
    expect(
      screen.queryByTestId("theater-video-element"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("theater-retry-button"));
    await waitFor(() => expect(portBStatusCalls).toBe(2));
    expect(await screen.findByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );
    expect(
      screen.queryByTestId("theater-video-element"),
    ).not.toBeInTheDocument();
    expect(portBMediaCalls).toEqual([]);

    // Once portB /status reports the matching SHA-256, Retry #3 succeeds
    portBShaFixed = true;
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    const recovered = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(recovered.getAttribute("src")).toBe(
      `${portB.baseUrl}/v0/atlas-videos/media/v0.15.0/video?token=port-b-tok`,
    );
    switchView.unmount();
  });

  it("discards stale out-of-order getBridge/retry callbacks and prevents mid-retry episode switches from remounting the active video", async () => {
    const v15 = resolveAtlasReleaseVideo("v0.15.0")!;
    const v16 = resolveAtlasReleaseVideo("v0.16.0")!;

    const oldBridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49230",
      token: "race-old-tok",
    };
    const newBridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49231",
      token: "race-new-tok",
    };

    const bridgeResolvers: Array<
      (cfg: AtlasVideosBridgeConfig | null) => void
    > = [];

    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.startsWith(oldBridge.baseUrl)) {
          if (url.endsWith("/v0/atlas-videos/status")) {
            return Response.json({
              ok: true,
              air_gapped: false,
              base_url_configured: true,
              base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
              cache_dir_bytes: 0,
              versions: {
                "v0.14.0": {
                  status: "ready",
                  video_cached: false,
                  video_size_bytes: 0,
                },
                "v0.15.0": {
                  status: "ready",
                  video_cached: false,
                  video_size_bytes: 0,
                },
                "v0.16.0": {
                  status: "ready",
                  video_cached: false,
                  video_size_bytes: 0,
                },
              },
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
            return new Response("o", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": "bytes 0-0/7242351",
                "content-length": "1",
              },
            });
          }
          if (
            url.includes("/v0/atlas-videos/media/v0.14.0/video") ||
            url.includes("/v0/atlas-videos/media/v0.16.0/video")
          ) {
            return new Response("f", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes 0-0/${v16.sizeBytes}`,
                "content-length": "1",
              },
            });
          }
        }
        if (url.startsWith(newBridge.baseUrl)) {
          if (url.endsWith("/v0/atlas-videos/status")) {
            return Response.json({
              ok: true,
              air_gapped: false,
              base_url_configured: true,
              base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
              cache_dir_bytes: v15.sizeBytes,
              versions: {
                "v0.14.0": {
                  status: "ready",
                  video_cached: false,
                  video_size_bytes: 0,
                },
                "v0.15.0": {
                  status: "ready",
                  video_cached: true,
                  video_size_bytes: v15.sizeBytes,
                },
                "v0.16.0": {
                  status: "ready",
                  video_cached: false,
                  video_size_bytes: 0,
                },
              },
            });
          }
          if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
            return new Response("n", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": `bytes 0-0/${v15.sizeBytes}`,
                "content-length": "1",
              },
            });
          }
        }
        return new Response("{}", { status: 404 });
      }),
    );

    let initialResolved = false;
    win.lingerDesktop = {
      atlasVideos: {
        getBridge: () => {
          if (!initialResolved) {
            initialResolved = true;
            return Promise.resolve(oldBridge);
          }
          return new Promise<AtlasVideosBridgeConfig | null>((resolve) => {
            bridgeResolvers.push(resolve);
          });
        },
      },
    };

    const view = renderAtlas(false);
    await waitFor(() => {
      expect(
        screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
      ).toBeInTheDocument();
    });

    // --- Part A: Mid-retry switch from v0.15.0 to v0.16.0 ---
    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.15.0"));
    expect(await screen.findByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );

    // Click Retry on v0.15.0 (getBridge #1 is pending), then switch to v0.16.0
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    await waitFor(() => expect(bridgeResolvers).toHaveLength(1));

    fireEvent.click(screen.getByTestId("theater-episode-v0.16.0"));
    const v16Video = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.16.0",
    );
    v16Video.currentTime = 15;

    // Late v0.15.0 getBridge #1 resolves with newBridge -> MUST be discarded; v0.16.0 must NOT remount or lose currentTime!
    await act(async () => {
      bridgeResolvers[0]!(newBridge);
      await Promise.resolve();
      await Promise.resolve();
    });
    const v16VideoAfterLate = screen.getByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(v16VideoAfterLate).toBe(v16Video);
    expect(v16VideoAfterLate.currentTime).toBe(15);
    expect(screen.getByTestId("atlas-release-theater")).toHaveAttribute(
      "data-version",
      "v0.16.0",
    );

    // --- Part B: Out-of-order retries on v0.15.0 (older slow getBridge resolves AFTER newer fast retry succeeded) ---
    fireEvent.click(screen.getByTestId("theater-episode-v0.15.0"));
    expect(await screen.findByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );

    // Retry #1 starts (getBridge #2 held), switch away & back to trigger Retry #2 (getBridge #3)
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    await waitFor(() => expect(bridgeResolvers).toHaveLength(2));

    fireEvent.click(screen.getByTestId("theater-episode-v0.14.0"));
    await screen.findByTestId("theater-video-element");

    fireEvent.click(screen.getByTestId("theater-episode-v0.15.0"));
    expect(await screen.findByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    await waitFor(() => expect(bridgeResolvers).toHaveLength(3));

    // Resolve newer Retry #2 (index 2) FIRST with upgraded newBridge -> v0.15.0 starts playing!
    await act(async () => {
      bridgeResolvers[2]!(newBridge);
    });
    const playingV15 = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(playingV15.getAttribute("src")).toBe(
      `${newBridge.baseUrl}/v0/atlas-videos/media/v0.15.0/video?token=race-new-tok`,
    );

    // Now late older Retry #1 (index 1) resolves with stale oldBridge -> MUST NOT knock v0.15.0 back to mismatch!
    await act(async () => {
      bridgeResolvers[1]!(oldBridge);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("theater-video-element")).toBe(playingV15);
    expect(
      screen.queryByTestId("theater-fallback-card"),
    ).not.toBeInTheDocument();
    view.unmount();
  });

  it("does not abort in-flight preflight or hang in loading when re-clicking the already-selected episode pill", async () => {
    const v15 = resolveAtlasReleaseVideo("v0.15.0")!;
    const bridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49220",
      token: "reclick-tok",
      airGapped: false,
    };

    let preflightCalls = 0;
    let preflightSignal: AbortSignal | undefined;
    let resolvePreflight!: (resp: Response) => void;

    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("/v0/atlas-videos/status")) {
          return Response.json({
            ok: true,
            air_gapped: false,
            base_url_configured: true,
            base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
            cache_dir_bytes: 0,
            versions: {
              "v0.15.0": {
                status: "ready",
                video_cached: false,
                video_size_bytes: 0,
              },
              "v0.16.0": {
                status: "ready",
                video_cached: false,
                video_size_bytes: 0,
              },
            },
          });
        }
        if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
          preflightCalls += 1;
          preflightSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolvePreflight = resolve;
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => bridge,
      },
    };

    const view = renderAtlas(false);
    await waitFor(() => {
      expect(
        screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.15.0"));
    expect(await screen.findByTestId("theater-loading-state")).toBeVisible();
    await waitFor(() => expect(preflightCalls).toBe(1));

    const selectedPill = screen.getByTestId("theater-episode-v0.15.0");
    expect(selectedPill).toHaveAttribute("aria-selected", "true");

    // Re-clicking the currently selected episode MUST be a no-op (no abort, no duplicate request, no hang)
    fireEvent.click(selectedPill);
    fireEvent.click(selectedPill);
    expect(preflightSignal?.aborted).toBe(false);
    expect(preflightCalls).toBe(1);

    await act(async () => {
      resolvePreflight(
        new Response("f", {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-0/${v15.sizeBytes}`,
            "content-length": "1",
          },
        }),
      );
    });

    const videoEl = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(videoEl.getAttribute("src")).toBe(
      `${bridge.baseUrl}/v0/atlas-videos/media/v0.15.0/video?token=reclick-tok`,
    );
    expect(preflightCalls).toBe(1);
    view.unmount();
  });

  it("never clears a known identity mismatch or Spine/Inspector warnings on abnormal /status payloads ({ok:false}, {}, empty versions, or missing target entry)", async () => {
    const v15 = resolveAtlasReleaseVideo("v0.15.0")!;
    const bridge: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49221",
      token: "abnormal-status-tok",
      airGapped: false,
    };

    // Pure helper checks
    expect(resolveAtlasReleaseVideoAvailability(v15, {})).toBe(
      "daemon_update_required",
    );
    expect(hasHealthyDaemonVersionStatus(null, "v0.15.0")).toBe(false);
    expect(
      hasHealthyDaemonVersionStatus(
        { ok: false, versions: { "v0.15.0": { status: "ready" } } },
        "v0.15.0",
      ),
    ).toBe(false);
    expect(
      hasHealthyDaemonVersionStatus({ ok: true, versions: {} }, "v0.15.0"),
    ).toBe(false);
    expect(
      hasHealthyDaemonVersionStatus(
        { ok: true, versions: { "v0.14.0": { status: "ready" } } },
        "v0.15.0",
      ),
    ).toBe(false);
    expect(
      hasHealthyDaemonVersionStatus(
        { ok: true, versions: { "v0.15.0": { status: "ready" } } },
        "v0.15.0",
      ),
    ).toBe(true);

    const validV15StatusEntry = {
      status: "ready",
      video_cached: true,
      video_size_bytes: v15.sizeBytes,
      video_key: v15.videoKey,
      poster_key: v15.posterKey,
      video_sha256: v15.sha256,
      poster_sha256: v15.posterSha256,
      expected_video_size_bytes: v15.sizeBytes,
      expected_poster_size_bytes: v15.posterSizeBytes,
    };

    // Direct fetchAtlasVideosStatus checks: all 4 abnormal shapes MUST return null
    for (const abnormal of [
      { ok: false, versions: {} },
      { ok: false, versions: { "v0.15.0": validV15StatusEntry } },
      {},
      { ok: true, versions: {} },
    ]) {
      setAtlasVideosFetchForTest(
        vi.fn<typeof fetch>(async () => Response.json(abnormal)),
      );
      expect(await fetchAtlasVideosStatus(bridge)).toBeNull();
    }

    // Integrated EvolutionAtlasPage flow: cold preflight mismatch -> known SHA mismatch -> 5 abnormal /status retries -> valid recovery!
    let statusCallIdx = 0;
    let mediaV15Calls = 0;
    const integratedPayloads: Array<Record<string, unknown>> = [
      // #0 Initial mount: cold cache (lets user open v0.15.0 from Spine)
      {
        ok: true,
        air_gapped: false,
        base_url_configured: true,
        base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
        cache_dir_bytes: 0,
        versions: {
          "v0.14.0": {
            status: "ready",
            video_cached: false,
            video_size_bytes: 0,
          },
          "v0.15.0": {
            status: "ready",
            video_cached: false,
            video_size_bytes: 0,
          },
        },
      },
      // #1 Post-preflight-mismatch background refresh: daemon reports video_sha256 mismatch
      {
        ok: true,
        air_gapped: false,
        base_url_configured: true,
        base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
        cache_dir_bytes: 7_242_351,
        versions: {
          "v0.14.0": {
            status: "ready",
            video_cached: false,
            video_size_bytes: 0,
          },
          "v0.15.0": {
            ...validV15StatusEntry,
            video_sha256: "f".repeat(64),
          },
        },
      },
      // #2 Abnormal retry 1: { ok: false, versions: {} }
      { ok: false, versions: {} },
      // #3 Abnormal retry 2: { ok: false, versions: { "v0.15.0": valid } }
      { ok: false, versions: { "v0.15.0": validV15StatusEntry } },
      // #4 Abnormal retry 3: {}
      {},
      // #5 Abnormal retry 4: { ok: true, versions: {} }
      { ok: true, versions: {} },
      // #6 Abnormal retry 5: { ok: true, versions: { "v0.14.0": valid } } (missing v0.15.0)
      {
        ok: true,
        versions: {
          "v0.14.0": {
            status: "ready",
            video_cached: false,
            video_size_bytes: 0,
          },
        },
      },
      // #7 Final valid recovery
      {
        ok: true,
        air_gapped: false,
        base_url_configured: true,
        base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
        cache_dir_bytes: v15.sizeBytes,
        versions: {
          "v0.14.0": {
            status: "ready",
            video_cached: false,
            video_size_bytes: 0,
          },
          "v0.15.0": validV15StatusEntry,
        },
      },
    ];

    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("/v0/atlas-videos/status")) {
          const idx = Math.min(statusCallIdx, integratedPayloads.length - 1);
          statusCallIdx += 1;
          return Response.json(integratedPayloads[idx]);
        }
        if (url.includes("/v0/atlas-videos/media/v0.15.0/video")) {
          mediaV15Calls += 1;
          if (mediaV15Calls === 1) {
            return new Response("o", {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-range": "bytes 0-0/7242351",
                "content-length": "1",
              },
            });
          }
          return new Response("n", {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": `bytes 0-0/${v15.sizeBytes}`,
              "content-length": "1",
            },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    win.lingerDesktop = {
      atlasVideos: {
        getBridge: async () => bridge,
      },
    };

    const integrated = renderAtlas(false);
    await waitFor(() => {
      expect(
        screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
      ).toBeInTheDocument();
    });
    // Select v0.15.0 milestone so Inspector is mounted alongside Spine
    fireEvent.click(screen.getByTestId("atlas-node-agent-ops-canvas-v015"));
    // Open v0.15.0 -> initial preflight mismatch -> refresh #1 installs known SHA mismatch
    fireEvent.click(screen.getByTestId("evolution-spine-video-badge-v0.15.0"));
    expect(await screen.findByTestId("theater-fallback-card")).toHaveAttribute(
      "data-fallback-mode",
      "daemon_media_mismatch",
    );
    await waitFor(() => expect(statusCallIdx).toBe(2));
    expect(
      screen.getByTestId("evolution-spine-video-update-required-v0.15.0"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("evolution-specimen-inspector")).getByTestId(
        "evolution-inspector-update-required-badge",
      ),
    ).toBeInTheDocument();
    expect(mediaV15Calls).toBe(1);

    // 5 abnormal /status retries MUST all stay fail-closed with 0 additional /media calls, 0 <video>, and intact Spine/Inspector warnings
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const expectedCallsAfter = 2 + attempt;
      fireEvent.click(screen.getByTestId("theater-retry-button"));
      await waitFor(() => expect(statusCallIdx).toBe(expectedCallsAfter));
      expect(
        await screen.findByTestId("theater-fallback-card"),
      ).toHaveAttribute("data-fallback-mode", "daemon_media_mismatch");
      expect(
        screen.queryByTestId("theater-video-element"),
      ).not.toBeInTheDocument();
      expect(mediaV15Calls).toBe(1);
      expect(
        screen.getByTestId("evolution-spine-video-update-required-v0.15.0"),
      ).toBeInTheDocument();
      expect(
        within(screen.getByTestId("evolution-specimen-inspector")).getByTestId(
          "evolution-inspector-update-required-badge",
        ),
      ).toBeInTheDocument();
    }

    // Valid { ok: true, versions: { "v0.15.0": valid } } + 206 total length match clears block and Spine/Inspector warnings
    fireEvent.click(screen.getByTestId("theater-retry-button"));
    const recoveredVideo = await screen.findByTestId<HTMLVideoElement>(
      "theater-video-element",
    );
    expect(recoveredVideo.getAttribute("src")).toBe(
      `${bridge.baseUrl}/v0/atlas-videos/media/v0.15.0/video?token=abnormal-status-tok`,
    );
    expect(mediaV15Calls).toBe(2);
    await waitFor(() => {
      expect(
        screen.queryByTestId("evolution-spine-video-update-required-v0.15.0"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("evolution-spine-video-badge-v0.15.0"),
      ).toBeInTheDocument();
      expect(
        within(screen.getByTestId("evolution-specimen-inspector")).getByTestId(
          "evolution-inspector-watch-film",
        ),
      ).toBeInTheDocument();
    });
    integrated.unmount();
  });

  it("discards non-2xx preflight, status, and cache-clear JSON payloads when bridge promotion or caller abort occurs during response.json()", async () => {
    // 1) Bridge A -> B promoted while non-2xx response.json() is pending -> MUST NOT leak A's air_gapped_uncached or old message
    const bridgeA: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49231",
      token: "old-a-tok",
    };
    const bridgeB: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49232",
      token: "new-b-tok",
    };

    let resolveErrorJson!: (value: unknown) => void;
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async () => {
        return {
          ok: false,
          status: 403,
          headers: new Headers({ "content-type": "application/json" }),
          body: null,
          json: () =>
            new Promise((resolve) => {
              resolveErrorJson = resolve;
            }),
        } as unknown as Response;
      }),
    );

    const preflightPromise = preflightAtlasVideoDaemonMedia(
      bridgeA,
      "v0.15.0",
      "video",
    );
    await waitFor(() => expect(resolveErrorJson).toBeTypeOf("function"));

    promoteAtlasVideosBridge(bridgeA, bridgeB);
    resolveErrorJson({
      ok: false,
      code: "air_gapped_uncached",
      message: "old",
    });

    const preflightResult = await preflightPromise;
    expect(preflightResult).toEqual({
      ok: false,
      code: "atlas_video_upstream_failed",
      message: "Local media gateway connection changed during preflight.",
    });
    expect(preflightResult.ok).toBe(false);
    if (!preflightResult.ok) {
      expect(preflightResult.code).not.toBe("air_gapped_uncached");
      expect(preflightResult.message).not.toBe("old");
    }

    // 2) Caller AbortController aborts while non-2xx response.json() is pending -> rejects with AbortError, never leaks air_gapped_uncached
    const bridgeC: AtlasVideosBridgeConfig = {
      baseUrl: "http://127.0.0.1:49233",
      token: "abort-c-tok",
    };
    let resolveAbortedJson!: (value: unknown) => void;
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async () => {
        return {
          ok: false,
          status: 403,
          headers: new Headers({ "content-type": "application/json" }),
          body: null,
          json: () =>
            new Promise((resolve) => {
              resolveAbortedJson = resolve;
            }),
        } as unknown as Response;
      }),
    );

    const caller = new AbortController();
    const abortedPreflight = preflightAtlasVideoDaemonMedia(
      bridgeC,
      "v0.15.0",
      "video",
      caller.signal,
    );
    await waitFor(() => expect(resolveAbortedJson).toBeTypeOf("function"));
    caller.abort(new DOMException("Cancelled by caller", "AbortError"));
    resolveAbortedJson({
      ok: false,
      code: "air_gapped_uncached",
      message: "old",
    });
    await expect(abortedPreflight).rejects.toThrow(/Cancelled by caller/);

    // 3) fetchAtlasVideosStatus & clearAtlasVideosCache discard payloads when caller aborts during response.json()
    let resolveStatusJson!: (value: unknown) => void;
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async () => {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          body: null,
          json: () =>
            new Promise((resolve) => {
              resolveStatusJson = resolve;
            }),
        } as unknown as Response;
      }),
    );

    const statusCaller = new AbortController();
    const statusPromise = fetchAtlasVideosStatus(bridgeC, statusCaller.signal);
    await waitFor(() => expect(resolveStatusJson).toBeTypeOf("function"));
    statusCaller.abort();
    resolveStatusJson({
      ok: true,
      versions: { "v0.15.0": { status: "ready" } },
    });
    expect(await statusPromise).toBeNull();

    let resolveClearJson!: (value: unknown) => void;
    setAtlasVideosFetchForTest(
      vi.fn<typeof fetch>(async () => {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          body: null,
          json: () =>
            new Promise((resolve) => {
              resolveClearJson = resolve;
            }),
        } as unknown as Response;
      }),
    );

    const clearCaller = new AbortController();
    const clearPromise = clearAtlasVideosCache(
      bridgeC,
      undefined,
      clearCaller.signal,
    );
    await waitFor(() => expect(resolveClearJson).toBeTypeOf("function"));
    clearCaller.abort();
    resolveClearJson({
      ok: true,
      removed_files: 1,
      freed_bytes: 1024,
      cache_dir_bytes: 0,
      versions: { "v0.15.0": { status: "ready" } },
    });
    expect(await clearPromise).toBeNull();

    // Also confirm pure RFC 9110 OWS direct parser tests (rejects 0xA0 NBSP, accepts SP/HTAB)
    expect(
      parseAtlasVideoPreflightTotalBytes({
        status: 206,
        headers: new Headers({ "content-range": "\u00A0bytes 0-0/21934433" }),
      }),
    ).toBeNull();
    expect(
      parseAtlasVideoPreflightTotalBytes({
        status: 206,
        headers: new Headers({ "content-range": "bytes 0-0/21934433\u00A0" }),
      }),
    ).toBeNull();
    expect(
      parseAtlasVideoPreflightTotalBytes({
        status: 200,
        headers: new Headers({ "content-length": "\u00A021934433" }),
      }),
    ).toBeNull();
    expect(
      parseAtlasVideoPreflightTotalBytes({
        status: 206,
        headers: new Headers({ "content-range": " \tbytes 0-0/21934433\t " }),
      }),
    ).toBe(21934433);
    expect(
      parseAtlasVideoPreflightTotalBytes({
        status: 200,
        headers: new Headers({ "content-length": " \t21934433\t " }),
      }),
    ).toBe(21934433);
  });

  it("keeps the 17 unreplaced releases playable in Genesis Spine and Specimen Inspector under explicit empty versions ({}) while still blocking replaced v0.15.0 and non-empty partial catalogs", () => {
    const unreplacedVersions = READY_ATLAS_RELEASE_VIDEOS.filter(
      (entry) => entry.version !== "v0.15.0",
    );
    expect(unreplacedVersions).toHaveLength(17);

    // Pure availability checks against explicit empty `{}`
    for (const entry of unreplacedVersions) {
      expect(
        resolveAtlasReleaseVideoAvailability(entry, {}),
        entry.version,
      ).toBe("ready");
    }
    expect(
      resolveAtlasReleaseVideoAvailability(
        resolveAtlasReleaseVideo("v0.15.0")!,
        {},
      ),
    ).toBe("daemon_update_required");

    // Component-level check: EvolutionGenesisStrip with explicit empty `{}`
    const stripWithEmpty = render(
      <EvolutionGenesisStrip
        awakenedCount={10}
        onJumpEpoch={vi.fn()}
        onOpenReleaseVideo={vi.fn()}
        releaseCacheByVersion={{}}
        showHorizon={false}
        totalLandedCount={72}
      />,
    );
    for (const entry of unreplacedVersions) {
      expect(
        screen.getByTestId(`evolution-spine-video-badge-${entry.version}`),
        `empty {} badge for ${entry.version}`,
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId(
          `evolution-spine-video-update-required-${entry.version}`,
        ),
        `empty {} update-required for ${entry.version}`,
      ).not.toBeInTheDocument();
    }
    expect(
      screen.getByTestId("evolution-spine-video-update-required-v0.15.0"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-spine-video-badge-v0.15.0"),
    ).not.toBeInTheDocument();
    stripWithEmpty.unmount();

    // Component-level check: EvolutionSpecimenInspector with explicit empty `{}` across mapped unreplaced versions + v0.15.0
    const representativeNodeByVersion = new Map<
      string,
      (typeof EVOLUTION_NODES)[number]
    >();
    for (const node of EVOLUTION_NODES) {
      const film = resolveAtlasReleaseVideo(node.version);
      if (film && !representativeNodeByVersion.has(film.version)) {
        representativeNodeByVersion.set(film.version, node);
      }
    }
    expect(representativeNodeByVersion.size).toBeGreaterThanOrEqual(17);

    for (const entry of unreplacedVersions) {
      const node = representativeNodeByVersion.get(entry.version);
      if (!node) continue;
      const inspectorView = render(
        <EvolutionSpecimenInspector
          awakening={{ awakened: true, source: "manual" }}
          desktopOpen
          isLabEnabled={() => false}
          isSimpleMode={false}
          node={node}
          onCloseDesktop={vi.fn()}
          onOpenReleaseVideo={vi.fn()}
          onSelectNode={vi.fn()}
          onToggleExplored={vi.fn()}
          onTogglePinned={vi.fn()}
          onTriggerAction={vi.fn()}
          pinned={false}
          releaseCacheByVersion={{}}
        />,
      );
      const inspector = screen.getByTestId("evolution-specimen-inspector");
      expect(
        within(inspector).getByTestId("evolution-inspector-watch-film"),
        `empty {} Watch CTA for ${entry.version}`,
      ).toBeInTheDocument();
      expect(
        within(inspector).queryByTestId(
          "evolution-inspector-update-required-badge",
        ),
        `empty {} Inspector update-required for ${entry.version}`,
      ).not.toBeInTheDocument();
      inspectorView.unmount();
    }

    const v15InspectorView = render(
      <EvolutionSpecimenInspector
        awakening={{ awakened: true, source: "manual" }}
        desktopOpen
        isLabEnabled={() => false}
        isSimpleMode={false}
        node={representativeNodeByVersion.get("v0.15.0")!}
        onCloseDesktop={vi.fn()}
        onOpenReleaseVideo={vi.fn()}
        onSelectNode={vi.fn()}
        onToggleExplored={vi.fn()}
        onTogglePinned={vi.fn()}
        onTriggerAction={vi.fn()}
        pinned={false}
        releaseCacheByVersion={{}}
      />,
    );
    const v15Inspector = screen.getByTestId("evolution-specimen-inspector");
    expect(
      within(v15Inspector).getByTestId(
        "evolution-inspector-update-required-badge",
      ),
    ).toBeInTheDocument();
    expect(
      within(v15Inspector).queryByTestId("evolution-inspector-watch-film"),
    ).not.toBeInTheDocument();
    v15InspectorView.unmount();

    // Non-empty partial daemon catalog omitting versions MUST still mark omitted entries daemon_update_required
    const partialCatalog = {
      "v0.14.0": {
        status: "ready" as const,
        videoCached: false,
        videoSizeBytes: 0,
        posterCached: false,
        posterSizeBytes: 0,
      },
    };
    expect(
      resolveAtlasReleaseVideoAvailability(
        resolveAtlasReleaseVideo("v0.14.0")!,
        partialCatalog,
      ),
    ).toBe("ready");
    expect(
      resolveAtlasReleaseVideoAvailability(
        resolveAtlasReleaseVideo("v0.16.0")!,
        partialCatalog,
      ),
    ).toBe("daemon_update_required");
    expect(
      resolveAtlasReleaseVideoAvailability(
        resolveAtlasReleaseVideo("v0.15.0")!,
        partialCatalog,
      ),
    ).toBe("daemon_update_required");

    const stripWithPartial = render(
      <EvolutionGenesisStrip
        awakenedCount={10}
        onJumpEpoch={vi.fn()}
        onOpenReleaseVideo={vi.fn()}
        releaseCacheByVersion={partialCatalog}
        showHorizon={false}
        totalLandedCount={72}
      />,
    );
    expect(
      screen.getByTestId("evolution-spine-video-badge-v0.14.0"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("evolution-spine-video-update-required-v0.15.0"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("evolution-spine-video-update-required-v0.16.0"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("evolution-spine-video-badge-v0.16.0"),
    ).not.toBeInTheDocument();
    stripWithPartial.unmount();
  });
});
