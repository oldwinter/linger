import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { setAtlasVideosFetchForTest } from "@/features/teamhub/atlas-videos-client";

import { EvolutionAtlasPage } from "./evolution-atlas-page";

afterEach(() => {
  setAtlasVideosFetchForTest(null);
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it.each([0, 512])(
  "keeps the DELETE snapshot with %i bytes left when the status refresh fails",
  async (remaining) => {
    vi.stubGlobal("lingerDesktop", {
      atlasVideos: {
        getBridge: async () => ({
          baseUrl: "http://127.0.0.1:49112",
          token: "mock",
        }),
      },
    });
    const versions = (cached: boolean) => ({
      "v0.11.0": { status: "ready", video_cached: remaining > 0 },
      "v0.12.0": { status: "ready", video_cached: cached },
      "v0.13.0": { status: "upcoming" },
    });
    let cleared = false;
    const failedRefresh = vi.fn(() => new Response(null, { status: 503 }));
    setAtlasVideosFetchForTest(async (input, init) => {
      if (init?.method === "DELETE") {
        cleared = true;
        return Response.json({
          ok: true,
          cache_dir_bytes: remaining,
          removed_files: 1,
          freed_bytes: 1024,
          versions: versions(false),
        });
      }
      if (typeof input === "string" && input.endsWith("/status")) {
        if (cleared) return failedRefresh();
        return Response.json({
          ok: true,
          cache_dir_bytes: 1024 + remaining,
          versions: versions(true),
        });
      }
      return new Response(null, { status: 206 });
    });
    render(
      <MemoryRouter initialEntries={["/t/tenant/evolution"]}>
        <ExperimentalFeaturesProvider accountId="account">
          <Routes>
            <Route
              element={<EvolutionAtlasPage />}
              path="/t/:tenantId/evolution"
            />
          </Routes>
        </ExperimentalFeaturesProvider>
      </MemoryRouter>,
    );
    const badge = screen.getByTestId("evolution-spine-video-badge-v0.12.0");
    await waitFor(() => expect(badge).toHaveAttribute("data-cached", "true"));
    fireEvent.click(badge);
    await screen.findByTestId("theater-video-element");
    const clear = screen.getByTestId("theater-clear-cache");
    fireEvent.click(clear);
    fireEvent.click(clear);
    await screen.findByTestId("theater-cache-cleared-notice");
    expect(failedRefresh).toHaveBeenCalledOnce();
    expect(badge).toHaveAttribute("data-cached", "false");
    expect(screen.getByTestId("theater-episode-v0.12.0")).toHaveAttribute(
      "data-cached",
      "false",
    );
    expect(screen.getByTestId("theater-episode-v0.11.0")).toHaveAttribute(
      "data-cached",
      String(remaining > 0),
    );
    expect(screen.queryByTestId("theater-episode-v0.13.0")).toBeNull();
    if (remaining > 0) {
      fireEvent.click(clear);
      expect(clear).toHaveTextContent(`${remaining} B`);
    } else {
      expect(screen.queryByTestId("theater-clear-cache")).toBeNull();
    }
  },
);
