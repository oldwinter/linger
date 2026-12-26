// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { artifactPreviewCache } from "@/features/rooms/files/artifact-preview-cache";
import { teamHubIdentityQueryOptions } from "@/features/rooms/bootstrap-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLibraryGalleryItem,
  TeamHubLibraryGalleryPage,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LibraryGalleryView } from "./gallery-page";

vi.mock(
  "@/features/rooms/files/artifact-preview-loader",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/rooms/files/artifact-preview-loader")
      >();
    return {
      ...actual,
      loadArtifactPreview: vi.fn(
        async ({ versionId }: { versionId: string }) => ({
          blob: new Blob(["png-bytes"], { type: "image/png" }),
          decision: { kind: "image" as const },
          dispose: vi.fn(),
          objectUrl: `blob:gallery-${versionId}`,
          version: {
            created_at: "2026-12-25T10:00:00Z",
            created_by: {
              display_name: "Linger",
              id: "agent-1",
              kind: "agent" as const,
              tenant_id: "tenant-northstar",
            },
            document_id: `doc-${versionId}`,
            filename: `${versionId}.png`,
            id: versionId,
            media_type: "image/png",
            representation_format: "binary",
            sha256: "a".repeat(64),
            size_bytes: 9,
            source: "agent_publication" as const,
            version_number: 1,
          },
        }),
      ),
      triggerArtifactDownload: vi.fn(),
    };
  },
);

function makeGalleryItem(
  index: number,
  overrides: Partial<TeamHubLibraryGalleryItem> = {},
): TeamHubLibraryGalleryItem {
  const minute = String(59 - (index % 60)).padStart(2, "0");
  return {
    author: {
      display_name: "Linger Artist",
      id: "agent-artist",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    created_at: `2026-12-25T10:${minute}:00Z`,
    document_id: `doc-${index}`,
    document_version_id: `ver-${index}`,
    filename: `artwork-${index}.png`,
    image_height: 480,
    image_width: 640,
    media_type: "image/png",
    message_id: `msg-${index}`,
    origin: "generated",
    room_id: index % 2 === 0 ? "room-studio" : "room-posters",
    room_name: index % 2 === 0 ? "Shared Studio" : "Poster Lab",
    sha256: "a".repeat(64),
    size_bytes: 2048,
    ...overrides,
  };
}

function renderGallery(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialPath = "/t/tenant-northstar/library?tab=gallery",
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  queryClient.setQueryData(
    teamHubIdentityQueryOptions(runtime.client).queryKey,
    {
      account: {
        created_at: "2026-12-25T00:00:00Z",
        email: "alice@example.test",
        id: "account-alice",
      },
      actors: [
        {
          created_at: "2026-12-25T00:00:00Z",
          display_name: "Alice",
          id: "actor-alice",
          kind: "human",
          tenant_id: "tenant-northstar",
        },
      ],
    },
  );
  const router = createMemoryRouter(
    [
      {
        element: (
          <div data-testid="library-document-scroll">
            <LibraryGalleryView tenantId="tenant-northstar" />
          </div>
        ),
        path: "/t/:tenantId/library",
      },
      {
        element: <div data-testid="room-chat-target">Room chat target</div>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
    ],
    { initialEntries: [initialPath] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, router };
}

describe("LibraryGalleryView", () => {
  beforeEach(() => {
    artifactPreviewCache.clear();
  });

  afterEach(() => {
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("defaults to AI generated, prevents first-frame duplicate pagination, and switches to All images", async () => {
    const runtime = createTestTeamHubRuntime();
    const observedCalls: Array<{
      origin: string | null;
      cursor: string | null;
    }> = [];

    // Simulate an eager IntersectionObserver firing immediately on observe()
    // before the post-paint arming frame completes (Alma PM-020 regression guard).
    const originalIO = globalThis.IntersectionObserver;
    class EagerObserver {
      private readonly cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds = [];
    }
    vi.stubGlobal("IntersectionObserver", EagerObserver);

    const genItem = makeGalleryItem(1, { filename: "fox-ai.png" });
    const uploadedItem = makeGalleryItem(2, {
      author: {
        display_name: "Alice",
        id: "actor-alice",
        kind: "human",
        tenant_id: "tenant-northstar",
      },
      filename: "camera-upload.jpg",
      media_type: "image/jpeg",
      origin: "uploaded",
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }): TeamHubLibraryGalleryPage => {
        const origin = query.get("origin");
        const cursor = query.get("cursor");
        observedCalls.push({ cursor, origin });
        if (origin === "all") {
          return {
            items: [genItem, uploadedItem],
            page: { has_more: false },
            rooms: [
              { id: "room-studio", image_count: 2, name: "Shared Studio" },
            ],
            total_count: 2,
          };
        }
        return {
          items: [genItem],
          page: { has_more: true, next_cursor: "cursor-page-2" },
          rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
          total_count: 2,
        };
      },
    );

    try {
      renderGallery(runtime);

      expect(await screen.findByTestId("gallery-masonry-grid")).toBeVisible();
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
      // First-frame guard blocked premature cursor-page-2 fetch!
      expect(observedCalls).toEqual([{ cursor: null, origin: "generated" }]);

      // Switching to All images reloads with origin=all and displays both images.
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
      });
      expect(observedCalls[observedCalls.length - 1]).toEqual({
        cursor: null,
        origin: "all",
      });
    } finally {
      vi.stubGlobal("IntersectionObserver", originalIO);
    }
  });

  it("supports Lightbox keyboard navigation, 1:1 zoom toggle, back-to-conversation jump, and soft-hide with rollback", async () => {
    const runtime = createTestTeamHubRuntime();
    const item1 = makeGalleryItem(1, {
      filename: "poster-01.png",
      message_id: "msg-poster-1",
      room_id: "room-studio",
      room_name: "Shared Studio",
    });
    const item2 = makeGalleryItem(2, {
      filename: "poster-02.png",
      message_id: "msg-poster-2",
      room_id: "room-posters",
      room_name: "Poster Lab",
    });

    let failNextDelete = true;
    const deletedIds: string[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      items: [item1, item2],
      page: { has_more: false },
      rooms: [
        { id: "room-studio", image_count: 1, name: "Shared Studio" },
        { id: "room-posters", image_count: 1, name: "Poster Lab" },
      ],
      total_count: 2,
    }));
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      ({ params }) => {
        deletedIds.push(params.documentVersionId!);
        if (failNextDelete) {
          failNextDelete = false;
          return teamHubErrorResponse(500, "INTERNAL", "simulated failure");
        }
        return undefined;
      },
    );

    const { router } = renderGallery(runtime);

    const cards = await screen.findAllByTestId("gallery-card");
    expect(cards).toHaveLength(2);

    // Open Lightbox on card 1.
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect poster-01.png" }),
    );
    expect(
      await screen.findByTestId("gallery-lightbox-counter"),
    ).toHaveTextContent("1 / 2");

    // Toggle 1:1 actual size zoom.
    const zoomBtn = screen.getByTestId("gallery-lightbox-actual-size");
    expect(zoomBtn).toHaveTextContent("1:1");
    fireEvent.click(zoomBtn);
    expect(zoomBtn).toHaveTextContent("Fit");

    // Keyboard ArrowRight advances to poster-02.png, ArrowLeft returns.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("gallery-lightbox-counter")).toHaveTextContent(
      "2 / 2",
    );
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("gallery-lightbox-counter")).toHaveTextContent(
      "1 / 2",
    );

    // First soft-hide fails -> optimistic update rolls back cleanly so both items remain.
    fireEvent.click(screen.getByTestId("gallery-lightbox-hide"));
    await waitFor(() => {
      expect(deletedIds).toEqual(["ver-1"]);
    });
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });

    // Second soft-hide succeeds -> item disappears immediately without touching source conversation.
    fireEvent.click(
      within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
        "gallery-card-hide",
      ),
    );
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });
    expect(deletedIds).toEqual(["ver-1", "ver-1"]);

    // Click Back to conversation on the remaining card -> navigates to exact Room + message query.
    fireEvent.click(
      within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
        "gallery-card-jump",
      ),
    );
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-posters/chat",
      );
      expect(router.state.location.search).toBe("?message=msg-poster-2");
    });
  });

  it("keeps loaded images visible when loading the next page fails offline and recovers on retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const page1 = makeGalleryItem(1, { filename: "offline-page1.png" });
    const page2 = makeGalleryItem(2, { filename: "offline-page2.png" });
    let failPage2 = true;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        if (query.get("cursor") === "c2") {
          if (failPage2) {
            failPage2 = false;
            return teamHubErrorResponse(503, "UNAVAILABLE", "offline");
          }
          return {
            items: [page2],
            page: { has_more: false },
            rooms: [
              { id: "room-studio", image_count: 2, name: "Shared Studio" },
            ],
            total_count: 2,
          };
        }
        return {
          items: [page1],
          page: { has_more: true, next_cursor: "c2" },
          rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
          total_count: 2,
        };
      },
    );

    renderGallery(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    const retryBar = await screen.findByTestId("gallery-load-more-error");
    expect(retryBar).toBeVisible();
    // Already-loaded image stays browsable!
    expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);

    fireEvent.click(within(retryBar).getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
  });

  it("confirms before clearing the gallery and renders zh-CN empty copy cleanly", async () => {
    await act(async () => {
      await setLanguage("zh-CN");
    });

    const runtime = createTestTeamHubRuntime();
    let cleared = false;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      items: cleared ? [] : [makeGalleryItem(1)],
      page: { has_more: false },
      rooms: cleared
        ? []
        : [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
      total_count: cleared ? 0 : 1,
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/gallery/clear",
      () => {
        cleared = true;
        return { hidden_count: 1 };
      },
    );

    renderGallery(runtime);
    expect(await screen.findByTestId("gallery-clear-button")).toBeVisible();
    fireEvent.click(screen.getByTestId("gallery-clear-button"));

    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: "\u6e05\u7a7a\u753b\u5eca",
    });
    fireEvent.click(confirmBtn);

    const empty = await screen.findByTestId("gallery-empty-state");
    expect(empty).toHaveTextContent(
      "\u4f60\u5728\u5bf9\u8bdd\u91cc\u8ba9\u52a9\u624b\u753b\u7684\u56fe\uff0c\u4f1a\u81ea\u52a8\u6574\u7406\u5230\u8fd9\u91cc\u3002",
    );
  });
  it("rolls back only the failed hide after a later hide succeeds", async () => {
    const runtime = createTestTeamHubRuntime();
    const images = [makeGalleryItem(1), makeGalleryItem(2), makeGalleryItem(3)];
    let rejectFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      rejectFirst = resolve;
    });
    const hidden = new Set<string>();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      items: images.filter((item) => !hidden.has(item.document_version_id)),
      page: { has_more: false },
      rooms: [],
      total_count: images.length - hidden.size,
    }));
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      ({ params }) => {
        if (params.documentVersionId === "ver-1") return first;
        hidden.add(params.documentVersionId!);
        return undefined;
      },
    );

    const { queryClient } = renderGallery(runtime);
    await screen.findByRole("button", { name: "Inspect artwork-1.png" });
    for (const num of [1, 2]) {
      const button = screen.getByRole("button", {
        name: `Inspect artwork-${num}.png`,
      });
      fireEvent.click(
        within(button.closest("article")!).getByTestId("gallery-card-hide"),
      );
      await waitFor(() => expect(button).not.toBeInTheDocument());
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(1));
    rejectFirst(teamHubErrorResponse(500, "INTERNAL"));
    await screen.findByRole("button", { name: "Inspect artwork-1.png" });
    expect(
      screen.queryByRole("button", { name: "Inspect artwork-2.png" }),
    ).toBeNull();
    expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
      "2 images",
    );
  });

  it("stops lightbox prefetch on failure and lets Next retry once", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempts = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const more = query.has("cursor");
        if (more && ++attempts === 1)
          return teamHubErrorResponse(503, "UNAVAILABLE");
        return {
          items: [makeGalleryItem(more ? 2 : 1)],
          page: more
            ? { has_more: false }
            : { has_more: true, next_cursor: "page2" },
          rooms: [],
          total_count: 2,
        };
      },
    );
    renderGallery(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Inspect artwork-1.png" }),
    );
    await screen.findByTestId("gallery-load-more-error");
    fireEvent.keyDown(window, { key: "+" });
    expect(screen.getByTestId("gallery-load-more-error")).toBeVisible();
    expect(attempts).toBe(1);
    fireEvent.click(screen.getByTestId("gallery-lightbox-next"));
    await waitFor(() =>
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2),
    );
    expect(attempts).toBe(2);
  });

  it("keeps the next cursor reachable after hiding the only loaded version", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => ({
        items: [makeGalleryItem(query.has("cursor") ? 2 : 1)],
        page: query.has("cursor")
          ? { has_more: false }
          : { has_more: true, next_cursor: "page2" },
        rooms: [],
        total_count: 2,
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      () => undefined,
    );
    renderGallery(runtime);
    fireEvent.click(await screen.findByTestId("gallery-card-hide"));
    await waitFor(() =>
      expect(screen.queryByTestId("gallery-card")).toBeNull(),
    );
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    expect(
      await screen.findByRole("button", { name: "Inspect artwork-2.png" }),
    ).toBeVisible();
  });
});
