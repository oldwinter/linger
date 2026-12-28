// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearToasts,
  dismissToast,
  getToastsSnapshot,
} from "@/components/ui/toast-store";
import { ToastViewport } from "@/components/ui/toast";
import {
  clearTeamHubQueries,
  teamHubIdentityQueryOptions,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { artifactPreviewCache } from "@/features/rooms/files/artifact-preview-cache";
import {
  setArtifactDownloadHandlerForTest,
  setLoadArtifactPreviewForTest,
} from "@/features/rooms/files/artifact-preview-loader";
import {
  beginTeamHubSignOut,
  teamHubAuthenticationSignals,
} from "@/features/teamhub/teamhub-authentication";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLibraryGalleryItem,
  TeamHubLibraryGalleryPage,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { blobToPngBlob, copyImageBlobToClipboard } from "./gallery-clipboard";
import { LibraryGalleryView } from "./gallery-page";
import {
  buildGallerySearchParams,
  parseGalleryUrlState,
} from "./gallery-url-state";
import {
  getGalleryActiveClearRefetchHashCountForTest,
  getGalleryCoordinatorCountForTest,
  getGalleryPendingReconcileCountForTest,
  getGalleryProtectedHashCountForTest,
  getGalleryRetainedQueryHashCountForTest,
  hasGalleryProtectedRefreshWatcherForTest,
  libraryGalleryQueryKey,
  libraryGalleryTenantQueryKey,
} from "./use-library-gallery";

const defaultLoadArtifactPreview = async ({
  knownVersion,
  versionId,
}: {
  knownVersion?: { filename?: string; media_type?: string };
  versionId: string;
}) => {
  const mediaType = knownVersion?.media_type ?? "image/png";
  return {
    blob: new Blob(["image-bytes"], { type: mediaType }),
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
      filename: knownVersion?.filename ?? `${versionId}.png`,
      id: versionId,
      media_type: mediaType,
      representation_format: "binary" as const,
      sha256: "a".repeat(64),
      size_bytes: 11,
      source: "agent_publication" as const,
      version_number: 1,
    },
  };
};

const loadArtifactPreviewMock = vi.fn(defaultLoadArtifactPreview);
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

function restoreNavigatorClipboard() {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  }
}

beforeEach(() => {
  loadArtifactPreviewMock.mockReset();
  loadArtifactPreviewMock.mockImplementation(defaultLoadArtifactPreview);
  setLoadArtifactPreviewForTest(loadArtifactPreviewMock);
  setArtifactDownloadHandlerForTest(vi.fn());
});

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
  tenantId = "tenant-northstar",
  options?: { readonly gcTime?: number; readonly strictMode?: boolean },
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: {
        ...(options?.gcTime !== undefined ? { gcTime: options.gcTime } : {}),
        retry: false,
      },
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
          tenant_id: tenantId,
        },
      ],
    },
  );
  const router = createMemoryRouter(
    [
      {
        element: (
          <div data-testid="library-document-scroll">
            <LibraryGalleryView tenantId={tenantId} />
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

  const tree = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
        <ToastViewport />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const view = render(
    options?.strictMode ? <StrictMode>{tree}</StrictMode> : tree,
  );
  return { queryClient, router, view };
}

function renderGalleryInStrictMode(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialPath = "/t/tenant-northstar/library?tab=gallery",
  tenantId = "tenant-northstar",
  options?: { readonly gcTime?: number },
) {
  return renderGallery(runtime, initialPath, tenantId, {
    ...options,
    strictMode: true,
  });
}

describe("LibraryGalleryView", () => {
  beforeEach(() => {
    artifactPreviewCache.clear();
    clearToasts();
  });

  afterEach(() => {
    clearToasts();
    resetLanguageForTest();
    restoreNavigatorClipboard();
    loadArtifactPreviewMock.mockReset();
    loadArtifactPreviewMock.mockImplementation(defaultLoadArtifactPreview);
    setLoadArtifactPreviewForTest(null);
    setArtifactDownloadHandlerForTest(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
            hidden_count: 0,
            items: [genItem, uploadedItem],
            page: { has_more: false },
            rooms: [
              { id: "room-studio", image_count: 2, name: "Shared Studio" },
            ],
            total_count: 2,
          };
        }
        return {
          hidden_count: 0,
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
      // Hidden pill stays absent when hidden_count === 0.
      expect(
        screen.queryByTestId("gallery-hidden-toggle"),
      ).not.toBeInTheDocument();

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
      hidden_count: 0,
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
    // Target-scoped aria-label on per-image hide & jump controls.
    expect(within(cards[0]!).getByTestId("gallery-card-hide")).toHaveAttribute(
      "aria-label",
      "Remove poster-01.png from gallery",
    );
    expect(within(cards[0]!).getByTestId("gallery-card-jump")).toHaveAttribute(
      "aria-label",
      "Back to Shared Studio",
    );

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
            hidden_count: 0,
            items: [page2],
            page: { has_more: false },
            rooms: [
              { id: "room-studio", image_count: 2, name: "Shared Studio" },
            ],
            total_count: 2,
          };
        }
        return {
          hidden_count: 0,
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
      hidden_count: cleared ? 1 : 0,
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

  // ---------------------------------------------------------------------------
  // Group 1: Soft-hide 5s Undo Toast, explicit error surfacing, & cross-tenant / logout isolation
  // ---------------------------------------------------------------------------
  it("shows a 5s Undo toast on single soft-hide, restores on click, and surfaces restore failures explicitly", async () => {
    const runtime = createTestTeamHubRuntime();
    const item1 = makeGalleryItem(1, { filename: "sunset.png" });
    const item2 = makeGalleryItem(2, { filename: "forest.png" });
    const hiddenSet = new Set<string>();
    const restoreCalls: Array<{ tenantId: string; versionId: string }> = [];
    let failRestore = false;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const all = [item1, item2];
        const hiddenOnly = query.get("hidden_only") === "true";
        const visible = all.filter((it) =>
          hiddenOnly
            ? hiddenSet.has(it.document_version_id)
            : !hiddenSet.has(it.document_version_id),
        );
        return {
          hidden_count: hiddenSet.size,
          items: visible,
          page: { has_more: false },
          rooms: [
            {
              id: "room-studio",
              image_count: visible.length,
              name: "Shared Studio",
            },
          ],
          total_count: visible.length,
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      ({ params }) => {
        hiddenSet.add(params.documentVersionId!);
        return undefined;
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
      ({ params }) => {
        restoreCalls.push({
          tenantId: params.tenantId!,
          versionId: params.documentVersionId!,
        });
        if (failRestore) {
          return teamHubErrorResponse(500, "INTERNAL", "restore failed");
        }
        hiddenSet.delete(params.documentVersionId!);
        return {
          document_version_id: params.documentVersionId!,
          restored: true,
        };
      },
    );

    renderGallery(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // Soft-hide sunset.png -> 5s Undo toast appears and Hidden (1) pill surfaces.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove sunset.png from gallery" }),
    );
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });
    const undoBtn = await screen.findByRole("button", { name: "Undo" });
    expect(undoBtn).toBeVisible();
    const undoToastRecord = getToastsSnapshot().find(
      (toast) => toast.action?.label === "Undo",
    );
    expect(undoToastRecord?.durationMs).toBe(5_000);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (1)",
    );

    // Clicking Undo restores sunset.png and hides the Hidden pill once hidden_count returns to 0.
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(restoreCalls).toEqual([
        { tenantId: "tenant-northstar", versionId: "ver-1" },
      ]);
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("gallery-hidden-toggle"),
      ).not.toBeInTheDocument();
    });

    // When /restore fails, explicit error alert & danger toast are surfaced (never swallowed).
    failRestore = true;
    fireEvent.click(
      screen.getByRole("button", { name: "Remove forest.png from gallery" }),
    );
    const secondUndoBtn = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(secondUndoBtn);
    const errorBanner = await screen.findByTestId("gallery-restore-error");
    expect(errorBanner).toHaveTextContent(
      "Could not restore image to gallery. Try again.",
    );
  });

  it("blocks Tenant A's Undo callback after switching tenants or signing out", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantAItem = makeGalleryItem(1, { filename: "tenant-a.png" });
    const tenantBItem = makeGalleryItem(2, { filename: "tenant-b.png" });
    const restoreCalls: Array<{ tenantId: string; versionId: string }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ params }) => ({
        hidden_count: 0,
        items: [params.tenantId === "tenant-a" ? tenantAItem : tenantBItem],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
        total_count: 1,
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      () => undefined,
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
      ({ params }) => {
        restoreCalls.push({
          tenantId: params.tenantId!,
          versionId: params.documentVersionId!,
        });
        return {
          document_version_id: params.documentVersionId!,
          restored: true,
        };
      },
    );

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
        actors: [],
      },
    );

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-a" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-a/library?tab=gallery"] },
    );

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
          <ToastViewport />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("gallery-card")).toBeVisible();
    // Open Lightbox on Tenant A so we can verify tenant switch also resets lightbox.
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect tenant-a.png" }),
    );
    expect(await screen.findByTestId("gallery-lightbox-close")).toBeVisible();

    // Hide tenant-a.png and capture the Undo toast action callback before switching tenants.
    fireEvent.click(screen.getByTestId("gallery-lightbox-hide"));
    await waitFor(() => {
      expect(
        getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
      ).toBe(true);
    });
    const capturedTenantAUndo = getToastsSnapshot().find(
      (toast) => toast.action?.label === "Undo",
    )?.action?.onClick;
    expect(capturedTenantAUndo).toBeTypeOf("function");

    // Re-render directly with tenant-b to simulate switching tenants.
    const routerB = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-b" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-b/library?tab=gallery"] },
    );
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={routerB} />
          <ToastViewport />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Tenant A's Undo toast was dismissed automatically and lightbox closed.
    await waitFor(() => {
      expect(
        getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
      ).toBe(false);
    });
    expect(
      screen.queryByTestId("gallery-lightbox-close"),
    ).not.toBeInTheDocument();

    // Even invoking the stale captured callback directly MUST NOT issue /restore!
    act(() => {
      capturedTenantAUndo?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(restoreCalls).toEqual([]);

    // Now hide tenant-b.png, trigger explicit sign-out + session-expired signal, and verify Undo is blocked!
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove tenant-b.png from gallery",
      }),
    );
    await waitFor(() => {
      expect(
        getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
      ).toBe(true);
    });
    const capturedTenantBUndo = getToastsSnapshot().find(
      (toast) => toast.action?.label === "Undo",
    )?.action?.onClick;

    const endSignOut = beginTeamHubSignOut();
    try {
      teamHubAuthenticationSignals.publish(
        "authentication-required",
        "session-expired",
      );
      await waitFor(() => {
        expect(
          getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
        ).toBe(false);
      });
      act(() => {
        capturedTenantBUndo?.();
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(restoreCalls).toEqual([]);
    } finally {
      endSignOut();
    }
  });

  // ---------------------------------------------------------------------------
  // Group 2: hidden_only=true view, cursor isolation, single restore, & bulk restore-all lock
  // ---------------------------------------------------------------------------
  it("isolates normal vs hidden cursors, restores single hidden items, and locks bulk restore-all against double-clicks", async () => {
    const runtime = createTestTeamHubRuntime();
    const visibleItem = makeGalleryItem(1, { filename: "visible-1.png" });
    const hiddenItem1 = makeGalleryItem(2, { filename: "hidden-1.png" });
    const hiddenItem2 = makeGalleryItem(3, { filename: "hidden-2.png" });
    const hiddenPage2Item = makeGalleryItem(4, { filename: "hidden-3.png" });

    let hiddenItems = [hiddenItem1, hiddenItem2];
    const requestedQueries: Array<{
      cursor: string | null;
      hiddenOnly: string | null;
    }> = [];
    let restoreAllCallCount = 0;
    let resolveRestoreAll!: (value: { restored_count: number }) => void;
    let failRestoreAll = true;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const hiddenOnly = query.get("hidden_only");
        const cursor = query.get("cursor");
        requestedQueries.push({ cursor, hiddenOnly });

        if (hiddenOnly === "true") {
          if (cursor === "hidden-cursor-2") {
            return {
              hidden_count: hiddenItems.length + 1,
              items: [hiddenPage2Item],
              page: { has_more: false },
              rooms: [
                { id: "room-studio", image_count: 1, name: "Shared Studio" },
              ],
              total_count: hiddenItems.length + 1,
            };
          }
          return {
            hidden_count: hiddenItems.length + (hiddenItems.length > 0 ? 1 : 0),
            items: hiddenItems,
            page:
              hiddenItems.length > 0
                ? { has_more: true, next_cursor: "hidden-cursor-2" }
                : { has_more: false },
            rooms: [
              {
                id: "room-studio",
                image_count: hiddenItems.length,
                name: "Shared Studio",
              },
            ],
            total_count: hiddenItems.length + (hiddenItems.length > 0 ? 1 : 0),
          };
        }

        return {
          hidden_count: hiddenItems.length,
          items: [visibleItem],
          page: { has_more: true, next_cursor: "visible-cursor-2" },
          rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
          total_count: 2,
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
      ({ params }) => {
        hiddenItems = hiddenItems.filter(
          (item) => item.document_version_id !== params.documentVersionId,
        );
        return {
          document_version_id: params.documentVersionId!,
          restored: true,
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/gallery/restore-all",
      async () => {
        restoreAllCallCount += 1;
        if (failRestoreAll) {
          failRestoreAll = false;
          return teamHubErrorResponse(503, "UNAVAILABLE", "temporary error");
        }
        return new Promise<{ restored_count: number }>((resolve) => {
          resolveRestoreAll = resolve;
        });
      },
    );

    const { router } = renderGallery(runtime);

    // Normal view loads with visible cursor and surfaces Hidden (2) pill without data-voice-risk.
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    const hiddenToggle = screen.getByTestId("gallery-hidden-toggle");
    expect(hiddenToggle).toHaveTextContent("Hidden (2)");
    expect(hiddenToggle).toHaveAttribute("aria-pressed", "false");
    expect(hiddenToggle).not.toHaveAttribute("data-voice-risk");

    // Switch to Hidden view -> URL gains hidden=1 and hidden_only=true starts fresh with cursor=null (never visible-cursor-2!).
    fireEvent.click(hiddenToggle);
    await waitFor(() => {
      expect(router.state.location.search).toContain("hidden=1");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(
      requestedQueries.find((entry) => entry.hiddenOnly === "true"),
    ).toEqual({ cursor: null, hiddenOnly: "true" });

    // Load page 2 inside hidden view uses hidden-cursor-2.
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(3);
    });
    expect(requestedQueries).toContainEqual({
      cursor: "hidden-cursor-2",
      hiddenOnly: "true",
    });

    // Per-image Restore button carries target-scoped aria-label and omits data-voice-risk.
    const restoreSingleBtn = screen.getByRole("button", {
      name: "Restore hidden-1.png to gallery",
    });
    expect(restoreSingleBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(restoreSingleBtn);
    await waitFor(() => {
      expect(
        screen.queryByRole("button", {
          name: "Restore hidden-1.png to gallery",
        }),
      ).not.toBeInTheDocument();
    });

    // First bulk Restore all fails -> surfaces explicit inline error alert and stays in hidden view.
    const restoreAllBtn = screen.getByTestId("gallery-restore-all-button");
    expect(restoreAllBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(restoreAllBtn);
    expect(
      await screen.findByTestId("gallery-restore-error"),
    ).toHaveTextContent("Could not restore hidden images. Try again.");
    expect(restoreAllCallCount).toBe(1);

    // Second bulk Restore all: rapid double-click fires ONLY ONE network request thanks to inFlightRef lock!
    fireEvent.click(restoreAllBtn);
    fireEvent.click(restoreAllBtn);
    await waitFor(() => {
      expect(restoreAllCallCount).toBe(2);
    });

    // Resolve restore-all -> transitions cleanly back to normal view (hidden param cleared).
    hiddenItems = [];
    await act(async () => {
      resolveRestoreAll({ restored_count: 2 });
    });
    await waitFor(() => {
      expect(router.state.location.search).not.toContain("hidden=1");
      expect(
        screen.queryByTestId("gallery-hidden-banner"),
      ).not.toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // Group 3: Lightbox JPEG / WebP / PNG Clipboard Copy + Safari sync gesture + cleanup
  // ---------------------------------------------------------------------------
  it("copies PNG directly, transcodes JPEG and WebP to PNG with resource cleanup, preserves Safari sync gesture, and falls back cleanly", async () => {
    // 1. PNG passthrough returns original Blob without touching canvas/bitmap.
    const pngInput = new Blob(["png-data"], { type: "image/png" });
    expect(await blobToPngBlob(pngInput)).toBe(pngInput);

    // 2. JPEG transcoding via createImageBitmap closes bitmap even on success and failure.
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        close: closeSpy,
        height: 120,
        width: 160,
      })),
    );
    const drawImageSpy = vi.fn();
    let shouldFailToBlob = false;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: drawImageSpy,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      (cb: BlobCallback, mime?: string) => {
        cb(
          shouldFailToBlob
            ? null
            : new Blob(["converted-png"], { type: mime ?? "image/png" }),
        );
      },
    );

    const jpegOut = await blobToPngBlob(
      new Blob(["jpeg-raw"], { type: "image/jpeg" }),
    );
    expect(jpegOut.type).toBe("image/png");
    expect(drawImageSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    shouldFailToBlob = true;
    await expect(
      blobToPngBlob(new Blob(["webp-raw"], { type: "image/webp" })),
    ).rejects.toThrow("canvas_to_blob_failed");
    expect(closeSpy).toHaveBeenCalledTimes(2);
    shouldFailToBlob = false;

    // 3. Fallback to HTMLImageElement + URL.createObjectURL when createImageBitmap is unavailable,
    //    ALWAYS revoking object URL on both success and decode error.
    vi.stubGlobal("createImageBitmap", undefined);
    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:temp-webp");
    const revokeObjectUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});

    let failHtmlImage = false;
    class FakeImage {
      naturalHeight = 90;
      naturalWidth = 120;
      onerror: (() => void) | null = null;
      onload: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => {
          if (failHtmlImage) this.onerror?.();
          else this.onload?.();
        });
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const webpOut = await blobToPngBlob(
      new Blob(["webp-raw"], { type: "image/webp" }),
    );
    expect(webpOut.type).toBe("image/png");
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:temp-webp");

    failHtmlImage = true;
    await expect(
      blobToPngBlob(new Blob(["corrupt"], { type: "image/webp" })),
    ).rejects.toThrow("image_decode_failed");
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(2);
    failHtmlImage = false;

    // 4. Safari sync Promise-valued ClipboardItem gesture + fallback when Promise items are rejected.
    const writtenItems: Array<Record<string, unknown>> = [];
    let rejectPromiseValueOnce = false;
    class MockClipboardItem {
      readonly data: Record<string, unknown>;
      constructor(data: Record<string, unknown>) {
        if (
          rejectPromiseValueOnce &&
          data["image/png"] &&
          typeof (data["image/png"] as Promise<unknown>).then === "function"
        ) {
          rejectPromiseValueOnce = false;
          throw new TypeError("Promise-valued ClipboardItem unsupported");
        }
        this.data = data;
      }
    }
    vi.stubGlobal("ClipboardItem", MockClipboardItem);
    const writeSpy = vi.fn(async (items: MockClipboardItem[]) => {
      writtenItems.push(items[0]!.data);
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: writeSpy },
    });

    // Synchronous call before deferred blob resolves (Safari user gesture preservation).
    let resolveDeferredBlob!: (blob: Blob) => void;
    const deferredBlob = new Promise<Blob>((resolve) => {
      resolveDeferredBlob = resolve;
    });
    const syncCopyPromise = copyImageBlobToClipboard(deferredBlob);
    // navigator.clipboard.write MUST already be called synchronously before deferredBlob resolves!
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writtenItems[0]?.["image/png"]).toBeInstanceOf(Promise);
    resolveDeferredBlob(new Blob(["webp-bytes"], { type: "image/webp" }));
    await syncCopyPromise;
    const resolvedPngFromSafariItem = (await writtenItems[0]![
      "image/png"
    ]) as Blob;
    expect(resolvedPngFromSafariItem.type).toBe("image/png");

    // Fallback path: browser rejects Promise-valued ClipboardItem -> awaits PNG Blob and retries!
    rejectPromiseValueOnce = true;
    await copyImageBlobToClipboard(
      Promise.resolve(new Blob(["jpeg-bytes"], { type: "image/jpeg" })),
    );
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(writtenItems[1]?.["image/png"]).toBeInstanceOf(Blob);
    expect((writtenItems[1]?.["image/png"] as Blob).type).toBe("image/png");

    // 5. End-to-end Lightbox Copy button with a WebP item + clipboard denial feedback.
    const runtime = createTestTeamHubRuntime();
    const webpItem = makeGalleryItem(9, {
      filename: "hero.webp",
      media_type: "image/webp",
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      hidden_count: 0,
      items: [webpItem],
      page: { has_more: false },
      rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
      total_count: 1,
    }));

    renderGallery(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Inspect hero.webp" }),
    );
    await waitFor(() => {
      expect(loadArtifactPreviewMock).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByTestId("gallery-lightbox-copy"));
    expect(
      await screen.findByTestId("gallery-lightbox-copy-status"),
    ).toHaveTextContent("Image copied to clipboard.");

    // Clipboard denial surfaces clear inline alert & danger toast with zero unhandled rejections.
    writeSpy.mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    fireEvent.click(screen.getByTestId("gallery-lightbox-copy"));
    await waitFor(() => {
      expect(
        screen.getByTestId("gallery-lightbox-copy-status"),
      ).toHaveTextContent("Could not copy image. Try downloading instead.");
    });
  });

  // ---------------------------------------------------------------------------
  // Group 4: Bidirectional URL useSearchParams persistence, sanitization & Back navigation
  // ---------------------------------------------------------------------------
  it("sanitizes invalid URL params, persists filters preserving tab=gallery, and restores state on Back navigation", async () => {
    // Pure URL parser sanitization against invalid & prototype-polluting inputs.
    expect(
      parseGalleryUrlState(
        new URLSearchParams(
          "tab=gallery&origin=__proto__&room=constructor&q=%20hello%00world%20&hidden=nope",
        ),
      ),
    ).toEqual({
      hiddenOnly: false,
      origin: "generated",
      query: "helloworld",
      roomId: "",
    });
    expect(
      parseGalleryUrlState(
        new URLSearchParams("tab=gallery&room=__proto__&origin=all&hidden=1"),
      ),
    ).toEqual({
      hiddenOnly: true,
      origin: "all",
      query: "",
      roomId: "",
    });
    expect(
      buildGallerySearchParams(new URLSearchParams("tab=gallery&extra=keep"), {
        hiddenOnly: true,
        origin: "all",
        query: "poster",
        roomId: "room-posters",
      }).toString(),
    ).toBe(
      "tab=gallery&extra=keep&origin=all&room=room-posters&q=poster&hidden=1",
    );

    // Interactive router round-trip: filters -> URL -> jump to conversation -> Back preserves all filters!
    const runtime = createTestTeamHubRuntime();
    const posterItem = makeGalleryItem(1, {
      filename: "retro-poster.png",
      message_id: "msg-retro-1",
      origin: "uploaded",
      room_id: "room-posters",
      room_name: "Poster Lab",
    });

    let observedRetroQuery = false;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ request }) => {
        const search = new URL(request.url).searchParams;
        if (
          search.get("q") === "retro" &&
          search.get("room_id") === "room-posters" &&
          search.get("hidden_only") === "true"
        ) {
          observedRetroQuery = true;
        }
        return {
          hidden_count: 1,
          items: [posterItem],
          page: { has_more: false },
          rooms: [
            { id: "room-studio", image_count: 1, name: "Shared Studio" },
            { id: "room-posters", image_count: 1, name: "Poster Lab" },
          ],
          total_count: 1,
        };
      },
    );

    const { router } = renderGallery(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=invalid&room=__proto__",
    );

    expect(await screen.findByTestId("gallery-card")).toBeVisible();
    // Invalid origin fell back to generated tab cleanly.
    expect(screen.getByRole("tab", { name: "AI generated" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Apply origin=all, hidden=1, then wait for hidden view rooms to load before picking room & search.
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
    expect(await screen.findByTestId("gallery-hidden-banner")).toBeVisible();
    expect(await screen.findByTestId("gallery-card")).toBeVisible();
    fireEvent.click(
      screen.getByRole("combobox", { name: "Filter by conversation" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Poster Lab (1)" }),
    );
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "retro" },
    });

    await waitFor(() => {
      const params = new URLSearchParams(router.state.location.search);
      expect(params.get("tab")).toBe("gallery");
      expect(params.get("origin")).toBe("all");
      expect(params.get("room")).toBe("room-posters");
      expect(params.get("q")).toBe("retro");
      expect(params.get("hidden")).toBe("1");
    });

    // Wait for the filtered query to settle before jumping so we never click
    // a card that is mid-transition from the pre-search query key.
    await waitFor(() => {
      expect(observedRetroQuery).toBe(true);
    });
    const filteredCard = await screen.findByTestId("gallery-card");
    fireEvent.click(within(filteredCard).getByTestId("gallery-card-jump"));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-posters/chat",
      );
    });

    // Navigate Back -> exact origin, room, q, and hidden state are restored!
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/library",
      );
      const params = new URLSearchParams(router.state.location.search);
      expect(params.get("tab")).toBe("gallery");
      expect(params.get("origin")).toBe("all");
      expect(params.get("room")).toBe("room-posters");
      expect(params.get("q")).toBe("retro");
      expect(params.get("hidden")).toBe("1");
    });
    expect(screen.getByRole("tab", { name: "All images" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("retro");
  });

  it("handles Go nil-slice items/rooms and page: null payloads without crashing (#2547)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      hidden_count: 0,
      items: null as never,
      page: null as never,
      rooms: null as never,
      total_count: 0,
    }));

    renderGallery(runtime);
    expect(await screen.findByTestId("gallery-empty-state")).toBeVisible();
    expect(screen.queryByText("Loading images…")).toBeNull();
  });

  it("deduplicates rapid double-clicks on hide, confirm clear, and lightbox download/copy in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "alpha.png" });
    const itemB = makeGalleryItem(2, { filename: "beta.png" });

    let deleteCalls = 0;
    let resolveDelete!: () => void;
    let failDelete = true;

    let clearCalls = 0;
    let resolveClear!: () => void;
    let failClear = true;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: 0,
        items: [itemA, itemB],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
        total_count: 2,
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async () => {
          deleteCalls += 1;
          await new Promise<void>((resolve) => {
            resolveDelete = resolve;
          });
          if (failDelete) {
            return teamHubErrorResponse(500, "INTERNAL", "hide failed");
          }
          return { hidden_count: 1 };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        clearCalls += 1;
        await new Promise<void>((resolve) => {
          resolveClear = resolve;
        });
        if (failClear) {
          return teamHubErrorResponse(500, "INTERNAL", "clear failed");
        }
        return { hidden_count: 2 };
      });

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
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const cards = await screen.findAllByTestId("gallery-card");
    const hideButton = within(cards[0]!).getByTestId("gallery-card-hide");

    // 1. Rapid double-click on Hide fires strictly 1 DELETE and unlocks after failure.
    fireEvent.click(hideButton);
    fireEvent.click(hideButton);
    await waitFor(() => expect(deleteCalls).toBe(1));
    resolveDelete();
    await waitFor(() => {
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      );
    });

    // Unlocked after settlement so subsequent retry succeeds.
    failDelete = false;
    fireEvent.click(
      within((await screen.findAllByTestId("gallery-card"))[0]!).getByTestId(
        "gallery-card-hide",
      ),
    );
    await waitFor(() => expect(deleteCalls).toBe(2));
    resolveDelete();

    // 2. Rapid double-click on Confirm Clear fires strictly 1 POST /clear and unlocks after failure.
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    const confirmClear = within(dialog).getByRole("button", {
      name: /Clear gallery/i,
    });
    fireEvent.click(confirmClear);
    fireEvent.click(confirmClear);
    await waitFor(() => expect(clearCalls).toBe(1));
    resolveClear();
    await waitFor(() => expect(confirmClear).not.toBeDisabled());

    failClear = false;
    fireEvent.click(confirmClear);
    await waitFor(() => expect(clearCalls).toBe(2));
    resolveClear();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // 3. Lightbox Download & Copy rapid double-clicks deduplicate cleanly and unlock after completion.
    artifactPreviewCache.clear();
    const downloadHandler = vi.fn();
    setArtifactDownloadHandlerForTest(downloadHandler);
    let downloadFetchCalls = 0;
    let resolveDownloadFetch!: () => void;
    const downloadVersionSpy = vi
      .spyOn(runtime.client, "downloadDocumentVersion")
      .mockImplementation(async () => {
        downloadFetchCalls += 1;
        await new Promise<void>((resolve) => {
          resolveDownloadFetch = resolve;
        });
        return {
          blob: new Blob(["png-bytes"], { type: "image/png" }),
          mediaType: "image/png",
        };
      });

    // Return a preview without a cached blob so download falls back to downloadDocumentVersion.
    loadArtifactPreviewMock.mockImplementation(async ({ versionId }) => ({
      blob: undefined as unknown as Blob,
      decision: { kind: "image" as const },
      dispose: vi.fn(),
      objectUrl: `blob:gallery-no-blob-${versionId}`,
      version: {
        created_at: "2026-12-25T10:00:00Z",
        created_by: {
          display_name: "Linger",
          id: "agent-1",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
        document_id: `doc-${versionId}`,
        filename: "alpha.png",
        id: versionId,
        media_type: "image/png",
        representation_format: "binary" as const,
        sha256: "a".repeat(64),
        size_bytes: 11,
        source: "agent_publication" as const,
        version_number: 1,
      },
    }));

    const cardOpen = (await screen.findAllByTestId("gallery-card"))[0]!;
    fireEvent.click(
      within(cardOpen).getByRole("button", { name: /^Inspect /i }),
    );
    const downloadButton = await screen.findByTestId(
      "gallery-lightbox-download",
    );
    fireEvent.click(downloadButton);
    fireEvent.click(downloadButton);
    await waitFor(() => expect(downloadFetchCalls).toBe(1));
    resolveDownloadFetch();
    await waitFor(() => expect(downloadHandler).toHaveBeenCalledTimes(1));

    // Unlocked after download finishes and gesture cooldown expires so a second download runs cleanly.
    await new Promise((resolve) => setTimeout(resolve, 420));
    fireEvent.click(downloadButton);
    await waitFor(() => expect(downloadFetchCalls).toBe(2));
    resolveDownloadFetch();
    await waitFor(() => expect(downloadHandler).toHaveBeenCalledTimes(2));

    // Copy deduplication
    let resolveClipboardWrite!: () => void;
    const writeSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClipboardWrite = resolve;
        }),
    );
    vi.stubGlobal(
      "ClipboardItem",
      class MockClipboardItem {
        constructor(
          public readonly items: Record<string, Blob | Promise<Blob>>,
        ) {}
      },
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: writeSpy },
    });
    downloadVersionSpy.mockResolvedValue({
      blob: new Blob(["png-bytes"], { type: "image/png" }),
      mediaType: "image/png",
    });

    const copyButton = screen.getByTestId("gallery-lightbox-copy");
    fireEvent.click(copyButton);
    fireEvent.click(copyButton);
    await waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1));
    resolveClipboardWrite();
    expect(
      await screen.findByTestId("gallery-lightbox-copy-status"),
    ).toHaveTextContent("Image copied to clipboard.");

    // Unlocked after completion so a subsequent copy triggers a second write.
    fireEvent.click(copyButton);
    await waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(2));
    resolveClipboardWrite();
  });

  it("releases locks cleanly on concurrent hide(A) + hide(B) when B resolves first and A rejects (real TanStack Query + StrictMode)", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "concurrent-a.png" });
    const itemB = makeGalleryItem(2, { filename: "concurrent-b.png" });
    const resolvers = new Map<string, () => void>();
    const deleteCounts: Record<string, number> = { "ver-1": 0, "ver-2": 0 };
    let failFirstA = true;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: 0,
        items: [itemA, itemB],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
        total_count: 2,
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          const id = params.documentVersionId!;
          deleteCounts[id] = (deleteCounts[id] ?? 0) + 1;
          await new Promise<void>((resolve) => {
            resolvers.set(id, resolve);
          });
          if (id === "ver-1" && failFirstA) {
            failFirstA = false;
            return teamHubErrorResponse(500, "INTERNAL", "A failed");
          }
          return { hidden_count: 1 };
        },
      );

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
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(deleteCounts["ver-1"]).toBe(1));

    // While ver-1 DELETE is still in flight, click Hide on ver-2.
    const cardB = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-2",
    )!;
    fireEvent.click(within(cardB).getByTestId("gallery-card-hide"));

    await waitFor(() => {
      expect(deleteCounts["ver-1"]).toBe(1);
      expect(deleteCounts["ver-2"]).toBe(1);
    });

    // Resolve B first, then reject A -> A MUST NOT deadlock in hideInFlightVersionIdsRef!
    resolvers.get("ver-2")?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    resolvers.get("ver-1")?.();

    await waitFor(() => {
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      );
    });

    // Retry Hide A -> succeeds cleanly!
    const refreshedCardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(refreshedCardA).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(deleteCounts["ver-1"]).toBe(2));
    resolvers.get("ver-1")?.();
  });

  it("prevents Lightbox double-click hide from hiding two images across auto-advancement in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const item1 = makeGalleryItem(1, { filename: "first-lb.png" });
    const item2 = makeGalleryItem(2, { filename: "second-lb.png" });
    const deletedVersionIds: string[] = [];
    let resolveDelete!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: deletedVersionIds.length,
        items: [item1, item2].filter(
          (i) => !deletedVersionIds.includes(i.document_version_id),
        ),
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
        total_count: 2 - deletedVersionIds.length,
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          deletedVersionIds.push(params.documentVersionId!);
          await new Promise<void>((resolve) => {
            resolveDelete = resolve;
          });
          return { hidden_count: deletedVersionIds.length };
        },
      );

    renderGallery(runtime);
    const card1 = (await screen.findAllByTestId("gallery-card"))[0]!;
    fireEvent.click(
      within(card1).getByRole("button", { name: "Inspect first-lb.png" }),
    );
    const lbHide = await screen.findByTestId("gallery-lightbox-hide");

    // Rapid double-click on Lightbox Hide strictly hides only image 1, never image 2!
    fireEvent.click(lbHide);
    fireEvent.click(lbHide);
    await waitFor(() => expect(deletedVersionIds).toEqual(["ver-1"]));
    resolveDelete();
    await waitFor(() => {
      expect(screen.getByTestId("gallery-lightbox-hide")).not.toBeDisabled();
    });
    expect(deletedVersionIds).toEqual(["ver-1"]);
    expect(
      screen.getByRole("heading", { name: "second-lb.png" }),
    ).toBeVisible();
  });

  it("prevents late Hide Undo toast after Clear and isolates old-tenant Clear from new-tenant Lightbox & toasts in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "tenant-a-img.png" });
    const itemA2 = makeGalleryItem(3, { filename: "tenant-a-second.png" });
    const itemB = makeGalleryItem(2, { filename: "tenant-b-img.png" });

    let resolveHideA!: () => void;
    let resolveClearA!: () => void;
    let resolveSecondClearA!: () => void;
    let clearCallCount = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ params }) => ({
        hidden_count: 0,
        items: params.tenantId === "tenant-a" ? [itemA, itemA2] : [itemB],
        page: { has_more: false },
        rooms: [
          {
            id: "room-studio",
            image_count: params.tenantId === "tenant-a" ? 2 : 1,
            name: "Shared Studio",
          },
        ],
        total_count: params.tenantId === "tenant-a" ? 2 : 1,
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async () => {
          await new Promise<void>((resolve) => {
            resolveHideA = resolve;
          });
          return { hidden_count: 1 };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        clearCallCount += 1;
        await new Promise<void>((resolve) => {
          if (clearCallCount === 1) resolveClearA = resolve;
          else resolveSecondClearA = resolve;
        });
        return { hidden_count: 7 };
      });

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
            tenant_id: "tenant-a",
          },
        ],
      },
    );

    let setActiveTenant!: (next: string) => void;
    function TenantHarness() {
      const [activeTenant, setTenant] = useState("tenant-a");
      setActiveTenant = setTenant;
      return <LibraryGalleryView tenantId={activeTenant} />;
    }

    const router = createMemoryRouter(
      [{ element: <TenantHarness />, path: "/t/:tenantId/library" }],
      { initialEntries: ["/t/tenant-a/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // (a) Hide starts, then Clear starts & finishes -> late Hide resolution must NOT emit Undo toast!
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(clearCallCount).toBe(1));
    resolveClearA();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    clearToasts();
    resolveHideA();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
    ).toBe(false);

    // (b) Start Clear on Tenant A -> switch to Tenant B & open Tenant B Lightbox -> resolve A's Clear.
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog2).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(clearCallCount).toBe(2));

    act(() => {
      setActiveTenant("tenant-b");
    });
    const cardB = await screen.findByRole("button", {
      name: "Inspect tenant-b-img.png",
    });
    fireEvent.click(cardB);
    expect(await screen.findByTestId("gallery-lightbox-close")).toBeVisible();
    clearToasts();

    resolveSecondClearA();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Tenant B's Lightbox remains open and Tenant A's cleared count toast never leaks to Tenant B!
    expect(screen.getByTestId("gallery-lightbox-close")).toBeVisible();
    expect(getToastsSnapshot()).toHaveLength(0);
  });

  it("isolates Lightbox Copy across item navigation, suppresses closed-Lightbox download errors, and deduplicates cached-blob rapid double-click downloads in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "copy-a.png" });
    const itemB = makeGalleryItem(2, { filename: "copy-b.png" });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      hidden_count: 0,
      items: [itemA, itemB],
      page: { has_more: false },
      rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
      total_count: 2,
    }));

    const downloadHandler = vi.fn();
    setArtifactDownloadHandlerForTest(downloadHandler);

    const writeResolvers: Array<() => void> = [];
    const writeSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          writeResolvers.push(resolve);
        }),
    );
    vi.stubGlobal(
      "ClipboardItem",
      class MockClipboardItem {
        constructor(
          public readonly items: Record<string, Blob | Promise<Blob>>,
        ) {}
      },
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: writeSpy },
    });

    renderGallery(runtime);
    const cardA = (await screen.findAllByTestId("gallery-card"))[0]!;
    fireEvent.click(
      within(cardA).getByRole("button", { name: "Inspect copy-a.png" }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("gallery-lightbox-image")).toBeVisible();
    });

    // 1. Cached-blob rapid double-click download dispatches strictly 1 download!
    const downloadBtn = screen.getByTestId("gallery-lightbox-download");
    fireEvent.click(downloadBtn);
    fireEvent.click(downloadBtn);
    expect(downloadHandler).toHaveBeenCalledTimes(1);

    // 2. Copy on A (pending) -> navigate to B -> Copy on B immediately runs -> resolve A -> no A toast over B!
    fireEvent.click(screen.getByTestId("gallery-lightbox-copy"));
    await waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("gallery-lightbox-next"));
    expect(
      await screen.findByRole("heading", { name: "copy-b.png" }),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("gallery-lightbox-copy"));
    await waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(2));

    clearToasts();
    // Resolve A while B is active -> A's toast & status must be suppressed.
    writeResolvers[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getToastsSnapshot()).toHaveLength(0);
    expect(screen.queryByTestId("gallery-lightbox-copy-status")).toBeNull();

    // Resolve B -> B's status & toast appear cleanly.
    writeResolvers[1]?.();
    expect(
      await screen.findByTestId("gallery-lightbox-copy-status"),
    ).toHaveTextContent("Image copied to clipboard.");

    // 3. Download starts (uncached) -> close Lightbox -> download rejects -> zero stale error toast!
    fireEvent.click(screen.getByTestId("gallery-lightbox-close"));
    artifactPreviewCache.clear();
    loadArtifactPreviewMock.mockImplementation(async ({ versionId }) => ({
      blob: undefined as unknown as Blob,
      decision: { kind: "image" as const },
      dispose: vi.fn(),
      objectUrl: `blob:gallery-uncached-${versionId}`,
      version: {
        created_at: "2026-12-25T10:00:00Z",
        created_by: {
          display_name: "Linger",
          id: "agent-1",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
        document_id: `doc-${versionId}`,
        filename: "copy-a.png",
        id: versionId,
        media_type: "image/png",
        representation_format: "binary" as const,
        sha256: "a".repeat(64),
        size_bytes: 11,
        source: "agent_publication" as const,
        version_number: 1,
      },
    }));

    let rejectDownload!: (reason?: unknown) => void;
    vi.spyOn(runtime.client, "downloadDocumentVersion").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDownload = reject;
        }),
    );

    fireEvent.click(
      within((await screen.findAllByTestId("gallery-card"))[0]!).getByRole(
        "button",
        { name: "Inspect copy-a.png" },
      ),
    );
    fireEvent.click(await screen.findByTestId("gallery-lightbox-download"));
    fireEvent.click(screen.getByTestId("gallery-lightbox-close"));
    clearToasts();

    rejectDownload(new Error("network failed"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(getToastsSnapshot()).toHaveLength(0);
  });

  it("blocks Lightbox double-click hide across controlled fast DELETE settlement and auto-advancement in explicit StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "fast-hide-a.png" });
    const itemB = makeGalleryItem(2, { filename: "fast-hide-b.png" });
    const deletedIds: string[] = [];
    let resolveDeleteA!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: deletedIds.length,
        items: [itemA, itemB].filter(
          (i) => !deletedIds.includes(i.document_version_id),
        ),
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
        total_count: 2 - deletedIds.length,
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          deletedIds.push(params.documentVersionId!);
          if (params.documentVersionId === "ver-1") {
            await new Promise<void>((resolve) => {
              resolveDeleteA = resolve;
            });
          }
          return { hidden_count: deletedIds.length };
        },
      );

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
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const cardA = (await screen.findAllByTestId("gallery-card"))[0]!;
    fireEvent.click(
      within(cardA).getByRole("button", { name: "Inspect fast-hide-a.png" }),
    );
    const lbHide = await screen.findByTestId("gallery-lightbox-hide");

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      // Click 1 starts Hide A, then explicitly settle Hide A BEFORE click 2.
      fireEvent.click(lbHide, { detail: 1 });
      for (let i = 0; i < 6 && !resolveDeleteA; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(resolveDeleteA).toBeDefined();
      resolveDeleteA();
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(
        getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
      ).toBe(true);
      expect(
        screen.getByRole("heading", { name: "fast-hide-b.png" }),
      ).toBeVisible();

      // Independent single-click (detail: 1) inside 400ms cooldown MUST be blocked
      // (ensuring the cooldown window itself—not just detail >= 2—protects B!).
      act(() => {
        vi.advanceTimersByTime(100);
      });
      fireEvent.click(screen.getByTestId("gallery-lightbox-hide"), {
        detail: 1,
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(deletedIds).toEqual(["ver-1"]);
      expect(
        screen.getByRole("heading", { name: "fast-hide-b.png" }),
      ).toBeVisible();

      // Separate double-click (detail: 2) rejection assertion.
      fireEvent.click(screen.getByTestId("gallery-lightbox-hide"), {
        detail: 2,
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(deletedIds).toEqual(["ver-1"]);

      // After advancing past the 400ms cooldown window (401ms total), a deliberate
      // single-click (detail: 1) DOES hide B!
      act(() => {
        vi.advanceTimersByTime(301);
      });
      fireEvent.click(screen.getByTestId("gallery-lightbox-hide"), {
        detail: 1,
      });
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(deletedIds).toEqual(["ver-1", "ver-2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates fast uncached Lightbox downloads after controlled settlement in explicit StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "uncached-fast.png" });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      hidden_count: 0,
      items: [itemA],
      page: { has_more: false },
      rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
      total_count: 1,
    }));

    const downloadHandler = vi.fn();
    setArtifactDownloadHandlerForTest(downloadHandler);
    artifactPreviewCache.clear();
    loadArtifactPreviewMock.mockImplementation(async ({ versionId }) => ({
      blob: undefined as unknown as Blob,
      decision: { kind: "image" as const },
      dispose: vi.fn(),
      objectUrl: `blob:gallery-uncached-fast-${versionId}`,
      version: {
        created_at: "2026-12-25T10:00:00Z",
        created_by: {
          display_name: "Linger",
          id: "agent-1",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
        document_id: `doc-${versionId}`,
        filename: "uncached-fast.png",
        id: versionId,
        media_type: "image/png",
        representation_format: "binary" as const,
        sha256: "a".repeat(64),
        size_bytes: 11,
        source: "agent_publication" as const,
        version_number: 1,
      },
    }));

    let resolveFetch!: (value: { blob: Blob; mediaType: string }) => void;
    const fetchSpy = vi
      .spyOn(runtime.client, "downloadDocumentVersion")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      );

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
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(
      within((await screen.findAllByTestId("gallery-card"))[0]!).getByRole(
        "button",
        { name: "Inspect uncached-fast.png" },
      ),
    );
    const dlBtn = await screen.findByTestId("gallery-lightbox-download");

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      // Click 1 starts uncached fetch, then explicitly settle download 1 BEFORE click 2.
      fireEvent.click(dlBtn);
      for (let i = 0; i < 6 && fetchSpy.mock.calls.length < 1; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      resolveFetch({
        blob: new Blob(["hello"], { type: "image/png" }),
        mediaType: "image/png",
      });
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(downloadHandler).toHaveBeenCalledTimes(1);
      expect(dlBtn).not.toBeDisabled();

      // Within the 400ms cooldown window after settlement, click 2 MUST be deduplicated!
      act(() => {
        vi.advanceTimersByTime(100);
      });
      fireEvent.click(dlBtn);
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(downloadHandler).toHaveBeenCalledTimes(1);

      // After advancing past the 400ms cooldown, a deliberate click DOES dispatch a 2nd download!
      act(() => {
        vi.advanceTimersByTime(301);
      });
      fireEvent.click(dlBtn);
      for (let i = 0; i < 6 && fetchSpy.mock.calls.length < 2; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      resolveFetch({
        blob: new Blob(["hello-2"], { type: "image/png" }),
        mediaType: "image/png",
      });
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(downloadHandler).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents late Hide from cancelling Clear authoritative refresh and preserves Undo after a failed Clear in real TanStack Query", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "race-a.png" });
    const itemB = makeGalleryItem(2, { filename: "race-b.png" });
    const itemC = makeGalleryItem(3, { filename: "race-c.png" });

    let serverItems = [itemA, itemB, itemC];
    let resolveHideA!: () => void;
    let resolveClearRefresh!: () => void;
    let interceptNextGet = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", async () => {
        if (interceptNextGet) {
          interceptNextGet = false;
          await new Promise<void>((resolve) => {
            resolveClearRefresh = resolve;
          });
        }
        return {
          hidden_count: 3 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms:
            serverItems.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: serverItems.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: serverItems.length,
        };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          if (params.documentVersionId === "ver-1") {
            await new Promise<void>((resolve) => {
              resolveHideA = resolve;
            });
          }
          serverItems = serverItems.filter(
            (i) => i.document_version_id !== params.documentVersionId,
          );
          return { hidden_count: 1 };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        serverItems = [];
        interceptNextGet = true;
        return { hidden_count: 3 };
      });

    renderGallery(runtime);
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;

    // 1. Hide A stays pending.
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveHideA).toBeDefined());

    // 2. Clear succeeds and begins its authoritative gallery refresh (returning 0 images).
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearRefresh).toBeDefined());

    // 3. Hide A settles mid-refresh -> MUST NOT cancel Clear's refresh or leave B/C stuck!
    resolveHideA();
    await new Promise((resolve) => setTimeout(resolve, 20));
    resolveClearRefresh();

    await waitFor(() => {
      expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
    });
  });

  it("does not advance Clear epoch on Clear failure so subsequent Hide still displays Undo toast", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "fail-clear-a.png" });
    const itemB = makeGalleryItem(2, { filename: "fail-clear-b.png" });
    let hidden: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: hidden.length,
        items: [itemA, itemB].filter(
          (i) => !hidden.includes(i.document_version_id),
        ),
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
        total_count: 2 - hidden.length,
      }))
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        return new Response(
          JSON.stringify({
            error: { code: "INTERNAL_ERROR", message: "clear failed" },
          }),
          { headers: { "content-type": "application/json" }, status: 500 },
        );
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden = [...hidden, params.documentVersionId!];
          return { hidden_count: hidden.length };
        },
      );

    renderGallery(runtime);
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
        true,
      );
    });
    // Close dialog after failed clear, then hide item A -> Undo toast MUST still appear!
    fireEvent.click(within(dialog).getByRole("button", { name: /Cancel/i }));
    clearToasts();

    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));

    await waitFor(() => {
      expect(
        getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
      ).toBe(true);
    });
  });

  it("scopes Clear pending state and dialog ownership per tenant so Tenant A pending Clear never blocks Tenant B or resurfaces on return", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "tenant-a-clear.png" });
    const itemB = makeGalleryItem(2, { filename: "tenant-b-clear.png" });

    const clearResolvers = new Map<string, () => void>();
    const clearTenantsCalled: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ params }) => ({
        hidden_count: 0,
        items: params.tenantId === "tenant-a" ? [itemA] : [itemB],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
        total_count: 1,
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/clear",
        async ({ params }) => {
          const tid = params.tenantId!;
          clearTenantsCalled.push(tid);
          await new Promise<void>((resolve) => {
            clearResolvers.set(tid, resolve);
          });
          return { hidden_count: 1 };
        },
      );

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
            tenant_id: "tenant-a",
          },
        ],
      },
    );

    let setActiveTenant!: (next: string) => void;
    function TenantClearHarness() {
      const [activeTenant, setTenant] = useState("tenant-a");
      setActiveTenant = setTenant;
      return <LibraryGalleryView tenantId={activeTenant} />;
    }

    const router = createMemoryRouter(
      [{ element: <TenantClearHarness />, path: "/t/:tenantId/library" }],
      { initialEntries: ["/t/tenant-a/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // Start Clear in Tenant A (stays pending).
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialogA = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialogA).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(clearTenantsCalled).toEqual(["tenant-a"]));

    // Switch to Tenant B while Tenant A's Clear is pending -> dialog auto-closes.
    act(() => {
      setActiveTenant("tenant-b");
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // Open Tenant B's Clear dialog -> Confirm button MUST be enabled and dispatch B's POST!
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialogB = await screen.findByRole("dialog");
    const confirmB = within(dialogB).getByRole("button", {
      name: /Clear gallery/i,
    });
    expect(confirmB).not.toBeDisabled();
    fireEvent.click(confirmB);
    await waitFor(() =>
      expect(clearTenantsCalled).toEqual(["tenant-a", "tenant-b"]),
    );

    // Settle both A and B, then switch back to A -> A's old confirmation dialog MUST NOT resurface!
    clearResolvers.get("tenant-a")?.();
    clearResolvers.get("tenant-b")?.();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    act(() => {
      setActiveTenant("tenant-a");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("coordinates Clear authoritative refresh across gallery unmount and remount with the same QueryClient in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "remount-a.png" });
    const itemB = makeGalleryItem(2, { filename: "remount-b.png" });
    const itemC = makeGalleryItem(3, { filename: "remount-c.png" });
    const freshItemD = makeGalleryItem(4, { filename: "remount-fresh-d.png" });

    let serverItems = [itemA, itemB, itemC];
    let resolveOldHide!: () => void;
    let resolveClearRefresh!: () => void;
    let holdClearRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", async () => {
        if (holdClearRefresh) {
          holdClearRefresh = false;
          await new Promise<void>((resolve) => {
            resolveClearRefresh = resolve;
          });
        }
        return {
          hidden_count: 3,
          items: serverItems,
          page: { has_more: false },
          rooms:
            serverItems.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: serverItems.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: serverItems.length,
        };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async () => {
          await new Promise<void>((resolve) => {
            resolveOldHide = resolve;
          });
          return { hidden_count: 1 };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        serverItems = [freshItemD];
        holdClearRefresh = true;
        return { hidden_count: 3 };
      });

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

    let setMountEpoch!: (epoch: number) => void;
    function RemountHarness() {
      const [mountEpoch, setEpoch] = useState(1);
      setMountEpoch = setEpoch;
      return (
        <LibraryGalleryView key={mountEpoch} tenantId="tenant-northstar" />
      );
    }

    const router = createMemoryRouter(
      [{ element: <RemountHarness />, path: "/t/:tenantId/library" }],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Start Hide A in Mount 1.
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveOldHide).toBeDefined());

    // 2. Unmount and remount gallery with the same QueryClient & tenant.
    act(() => {
      setMountEpoch(2);
    });
    expect(await screen.findByTestId("gallery-clear-button")).toBeVisible();

    // 3. Complete Clear in Mount 2 while holding its authoritative refresh GET.
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearRefresh).toBeDefined());

    // 4. Settle old Hide from Mount 1 -> MUST NOT cancel Clear's authoritative refresh!
    resolveOldHide();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      queryClient.isFetching({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      }),
    ).toBeGreaterThan(0);

    // 5. Release Clear's authoritative refresh GET returning distinctive fresh item D -> UI shows ONLY D!
    resolveClearRefresh();
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toEqual(["ver-4"]);
    });
  });

  it("prevents stale pre-Clear background GET from resurrecting hidden image A when overlapping Clear fails in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "stale-a.png" });
    const itemB = makeGalleryItem(2, { filename: "stale-b.png" });
    const itemC = makeGalleryItem(3, { filename: "stale-c.png" });

    let serverItems = [itemA, itemB, itemC];
    let getCount = 0;
    let resolveStaleGet!: () => void;
    let resolveHideA!: () => void;
    let rejectClearPost!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", async () => {
        getCount += 1;
        const snapshot = [...serverItems];
        if (getCount === 2) {
          // Stale background GET captured pre-Hide snapshot [A, B, C].
          await new Promise<void>((resolve) => {
            resolveStaleGet = resolve;
          });
          return {
            hidden_count: 0,
            items: snapshot,
            page: { has_more: false },
            rooms: [
              { id: "room-studio", image_count: 3, name: "Shared Studio" },
            ],
            total_count: 3,
          };
        }
        return {
          hidden_count: 3 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms: [
            {
              id: "room-studio",
              image_count: serverItems.length,
              name: "Shared Studio",
            },
          ],
          total_count: serverItems.length,
        };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          await new Promise<void>((resolve) => {
            resolveHideA = resolve;
          });
          serverItems = serverItems.filter(
            (i) => i.document_version_id !== params.documentVersionId,
          );
          return { hidden_count: 1 };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          rejectClearPost = resolve;
        });
        return new Response(
          JSON.stringify({
            error: { code: "INTERNAL_ERROR", message: "clear failed" },
          }),
          { headers: { "content-type": "application/json" }, status: 500 },
        );
      });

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
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;

    // 1. Start Hide A + background GET capturing stale [A, B, C].
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    void queryClient.refetchQueries({
      queryKey: ["teamhub", "documents", "gallery", "tenant-northstar"],
    });
    await waitFor(() => {
      expect(resolveHideA).toBeDefined();
      expect(resolveStaleGet).toBeDefined();
    });

    // 2. Hold Clear POST, complete Hide A, reject Clear POST, then release stale GET [A, B, C].
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(rejectClearPost).toBeDefined());

    resolveHideA();
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toEqual(["ver-2", "ver-3"]);
    });

    rejectClearPost();
    resolveStaleGet();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // UI MUST reconcile to [B, C] and NEVER resurrect A!
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toEqual(["ver-2", "ver-3"]);
    });
  });

  it("immediately rejects retained Hide Undo on Clear POST success while refresh GET is held, and surfaces Clear refresh GET failures in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "undo-a.png" });
    const itemB = makeGalleryItem(2, { filename: "undo-b.png" });
    let serverItems = [itemA, itemB];
    let restoreCalls = 0;
    let failRefreshGet = false;
    let holdClearRefresh = false;
    let resolveClearRefresh!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", async () => {
        if (holdClearRefresh) {
          holdClearRefresh = false;
          await new Promise<void>((resolve) => {
            resolveClearRefresh = resolve;
          });
        }
        if (failRefreshGet) {
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL_ERROR", message: "refresh failed" },
            }),
            { headers: { "content-type": "application/json" }, status: 500 },
          );
        }
        return {
          hidden_count: 2 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms:
            serverItems.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: serverItems.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: serverItems.length,
        };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          serverItems = serverItems.filter(
            (i) => i.document_version_id !== params.documentVersionId,
          );
          return { hidden_count: 1 };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        () => {
          restoreCalls += 1;
          return { restored: true };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        serverItems = [];
        holdClearRefresh = true;
        return { hidden_count: 2 };
      });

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
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // (a) Hide A succeeds -> retain its Undo callback -> Clear POST succeeds while refresh GET is held!
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    let retainedUndo!: () => void;
    await waitFor(() => {
      const undoToast = getToastsSnapshot().find(
        (toast) => toast.action?.label === "Undo",
      );
      expect(undoToast).toBeDefined();
      retainedUndo = undoToast!.action!.onClick;
    });

    failRefreshGet = true;
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearRefresh).toBeDefined());

    // Invoke retained Undo callback while Clear's refresh GET is STILL pending -> 0 restore POSTs!
    retainedUndo();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(restoreCalls).toBe(0);

    // (b) Release Clear's refresh GET to fail -> stale items are purged and refresh error is surfaced!
    resolveClearRefresh();
    expect(await screen.findByTestId("gallery-error-state")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
    expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
      true,
    );
  });

  it("closes Clear confirmation dialog and isolates pending ownership across same-tenant account switches in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "acct1-img.png" });
    let clearPosts = 0;
    let resolveAcct1Clear!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: 0,
        items: clearPosts > 0 ? [] : [itemA],
        page: { has_more: false },
        rooms:
          clearPosts > 0
            ? []
            : [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
        total_count: clearPosts > 0 ? 0 : 1,
      }))
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        clearPosts += 1;
        await new Promise<void>((resolve) => {
          resolveAcct1Clear = resolve;
        });
        return { hidden_count: 1 };
      });

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const setIdentityAccount = (accountId: string) => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: `${accountId}@example.test`,
            id: accountId,
          },
          actors: [
            {
              created_at: "2026-12-25T00:00:00Z",
              display_name: accountId,
              id: `actor-${accountId}`,
              kind: "human",
              tenant_id: "tenant-northstar",
            },
          ],
        },
      );
    };
    setIdentityAccount("account-1");

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Submit Clear under Account 1 in tenant-northstar.
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(clearPosts).toBe(1));

    // 2. Switch to Account 2 within the SAME tenant -> dialog MUST close immediately!
    act(() => {
      setIdentityAccount("account-2");
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // 3. Complete Account 1's Clear POST -> Account 2 sees NO stale dialog and NO 2nd POST!
    resolveAcct1Clear();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(clearPosts).toBe(1);
  });

  it("preserves cross-filter Hide of uploaded image in All while Generated Clear authoritative refresh is in flight in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploadedA = makeGalleryItem(1, {
      filename: "uploaded-a.png",
      origin: "uploaded",
    });
    const generatedB = makeGalleryItem(2, {
      filename: "generated-b.png",
      origin: "generated",
    });
    const generatedC = makeGalleryItem(3, {
      filename: "generated-c.png",
      origin: "generated",
    });

    let serverItems = [uploadedA, generatedB, generatedC];
    let holdGeneratedClearRefresh = false;
    let resolveGeneratedClearRefresh!: () => void;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin");
          if (origin === "generated" && holdGeneratedClearRefresh) {
            holdGeneratedClearRefresh = false;
            await new Promise<void>((resolve) => {
              resolveGeneratedClearRefresh = resolve;
            });
          }
          const filtered =
            origin === "generated"
              ? serverItems.filter((item) => item.origin === "generated")
              : serverItems;
          return {
            hidden_count: 3 - serverItems.length,
            items: filtered,
            page: { has_more: false },
            rooms:
              filtered.length > 0
                ? [
                    {
                      id: "room-studio",
                      image_count: filtered.length,
                      name: "Shared Studio",
                    },
                  ]
                : [],
            total_count: filtered.length,
          };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        serverItems = serverItems.filter((item) => item.origin !== "generated");
        holdGeneratedClearRefresh = true;
        return { hidden_count: 2 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          serverItems = serverItems.filter(
            (item) => item.document_version_id !== params.documentVersionId,
          );
          return { hidden_count: 3 - serverItems.length };
        },
      );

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
        actors: [],
      },
    );

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Clear Generated (B/C) and hold its authoritative refresh GET.
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveGeneratedClearRefresh).toBeDefined());

    // 2. Switch to All (shows uploaded A) and Hide A while Generated Clear refresh is STILL held.
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => {
      expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
    });

    // 3. Release Generated Clear refresh -> UI remains 0 images (A is NEVER retained!).
    resolveGeneratedClearRefresh();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
  });

  it("blocks cross-filter resurrection across Hide+failed-Clear (both settlement orders), background All GET, and initial All GET during pending Clear in StrictMode", async () => {
    // Probe (a): Hide B + held Clear + remount All with initial GET [A, B, C] in BOTH settlement orders!
    for (const order of ["hide-first", "clear-reject-first"] as const) {
      const runtime = createTestTeamHubRuntime();
      const itemA = makeGalleryItem(1, {
        filename: "probe-a.png",
        origin: "uploaded",
      });
      const itemB = makeGalleryItem(2, {
        filename: "probe-b.png",
        origin: "generated",
      });
      const itemC = makeGalleryItem(3, {
        filename: "probe-c.png",
        origin: "generated",
      });

      let serverItems = [itemA, itemB, itemC];
      let resolveHideB!: () => void;
      let rejectClear!: () => void;
      let holdFirstAllGet = true;
      let resolveStaleAllGet!: () => void;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin");
            if (origin === "all" && holdFirstAllGet) {
              holdFirstAllGet = false;
              const staleSnapshot = [itemA, itemB, itemC];
              await new Promise<void>((resolve) => {
                resolveStaleAllGet = resolve;
              });
              return {
                hidden_count: 0,
                items: staleSnapshot,
                page: { has_more: false },
                rooms: [
                  { id: "room-studio", image_count: 3, name: "Shared Studio" },
                ],
                total_count: 3,
              };
            }
            const filtered =
              origin === "generated"
                ? serverItems.filter((item) => item.origin === "generated")
                : serverItems;
            return {
              hidden_count: 3 - serverItems.length,
              items: filtered,
              page: { has_more: false },
              rooms: [
                {
                  id: "room-studio",
                  image_count: filtered.length,
                  name: "Shared Studio",
                },
              ],
              total_count: filtered.length,
            };
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          async ({ params }) => {
            await new Promise<void>((resolve) => {
              resolveHideB = resolve;
            });
            serverItems = serverItems.filter(
              (item) => item.document_version_id !== params.documentVersionId,
            );
            return { hidden_count: 1 };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            await new Promise<void>((resolve) => {
              rejectClear = resolve;
            });
            return teamHubErrorResponse(500, "INTERNAL", "clear failed");
          },
        );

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
          actors: [],
        },
      );
      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
      );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const cardB = (await screen.findAllByTestId("gallery-card")).find(
        (el) => el.getAttribute("data-gallery-version-id") === "ver-2",
      )!;
      fireEvent.click(within(cardB).getByTestId("gallery-card-hide"));
      await waitFor(() => expect(resolveHideB).toBeDefined());

      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => expect(rejectClear).toBeDefined());

      // Navigate to All -> initial All GET snapshots stale [A, B, C].
      fireEvent.click(within(dialog).getByRole("button", { name: /Cancel/i }));
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveStaleAllGet).toBeDefined());

      if (order === "hide-first") {
        resolveHideB();
        await new Promise((resolve) => setTimeout(resolve, 15));
        rejectClear();
      } else {
        rejectClear();
        await new Promise((resolve) => setTimeout(resolve, 15));
        resolveHideB();
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
      resolveStaleAllGet();

      await waitFor(() => {
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toEqual(["ver-1", "ver-3"]);
      });
      view.unmount();
      clearToasts();
    }

    // Probe (b): Hold All background GET [A, B, C] -> switch to Generated -> Clear B/C succeeds ->
    // release old All GET -> return to All -> UI shows ONLY [A]!
    {
      const runtime = createTestTeamHubRuntime();
      const itemA = makeGalleryItem(1, {
        filename: "bg-a.png",
        origin: "uploaded",
      });
      const itemB = makeGalleryItem(2, {
        filename: "bg-b.png",
        origin: "generated",
      });
      const itemC = makeGalleryItem(3, {
        filename: "bg-c.png",
        origin: "generated",
      });

      let serverItems = [itemA, itemB, itemC];
      let allGetCalls = 0;
      let resolveBackgroundAllGet!: () => void;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin");
            if (origin === "all") {
              allGetCalls += 1;
              if (allGetCalls === 2) {
                const staleSnapshot = [itemA, itemB, itemC];
                await new Promise<void>((resolve) => {
                  resolveBackgroundAllGet = resolve;
                });
                return {
                  hidden_count: 0,
                  items: staleSnapshot,
                  page: { has_more: false },
                  rooms: [
                    {
                      id: "room-studio",
                      image_count: 3,
                      name: "Shared Studio",
                    },
                  ],
                  total_count: 3,
                };
              }
            }
            const filtered =
              origin === "generated"
                ? serverItems.filter((item) => item.origin === "generated")
                : serverItems;
            return {
              hidden_count: 3 - serverItems.length,
              items: filtered,
              page: { has_more: false },
              rooms: [
                {
                  id: "room-studio",
                  image_count: filtered.length,
                  name: "Shared Studio",
                },
              ],
              total_count: filtered.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          serverItems = [itemA];
          return { hidden_count: 2 };
        });

      const { queryClient, view } = renderGallery(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

      // Start background All GET capturing [A, B, C].
      void queryClient.refetchQueries({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      });
      await waitFor(() => expect(resolveBackgroundAllGet).toBeDefined());

      // Switch to Generated and Clear B/C.
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      // Release stale All background GET and return to All -> MUST show ONLY [A]!
      resolveBackgroundAllGet();
      await new Promise((resolve) => setTimeout(resolve, 15));
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => {
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toEqual(["ver-1"]);
      });
      view.unmount();
      clearToasts();
    }

    // Probe (c): Navigate to All during pending Clear so initial All GET snapshots [A, B, C] ->
    // Clear succeeds -> release stale All GET -> UI shows ONLY [A] (never cleared B/C)!
    {
      const runtime = createTestTeamHubRuntime();
      const itemA = makeGalleryItem(1, {
        filename: "init-a.png",
        origin: "uploaded",
      });
      const itemB = makeGalleryItem(2, {
        filename: "init-b.png",
        origin: "generated",
      });
      const itemC = makeGalleryItem(3, {
        filename: "init-c.png",
        origin: "generated",
      });

      let serverItems = [itemA, itemB, itemC];
      let resolveClear!: () => void;
      let holdFirstAllGet = true;
      let resolveInitialAllGet!: () => void;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin");
            if (origin === "all" && holdFirstAllGet) {
              holdFirstAllGet = false;
              const staleSnapshot = [itemA, itemB, itemC];
              await new Promise<void>((resolve) => {
                resolveInitialAllGet = resolve;
              });
              return {
                hidden_count: 0,
                items: staleSnapshot,
                page: { has_more: false },
                rooms: [
                  {
                    id: "room-studio",
                    image_count: 3,
                    name: "Shared Studio",
                  },
                ],
                total_count: 3,
              };
            }
            const filtered =
              origin === "generated"
                ? serverItems.filter((item) => item.origin === "generated")
                : serverItems;
            return {
              hidden_count: 3 - serverItems.length,
              items: filtered,
              page: { has_more: false },
              rooms: [
                {
                  id: "room-studio",
                  image_count: filtered.length,
                  name: "Shared Studio",
                },
              ],
              total_count: filtered.length,
            };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            await new Promise<void>((resolve) => {
              resolveClear = resolve;
            });
            serverItems = [itemA];
            return { hidden_count: 2 };
          },
        );

      const { view } = renderGallery(runtime);
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

      // Start Clear on Generated (hold POST).
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => expect(resolveClear).toBeDefined());

      // Navigate to All during pending Clear -> initial All GET snapshots [A, B, C].
      fireEvent.click(within(dialog).getByRole("button", { name: /Cancel/i }));
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveInitialAllGet).toBeDefined());

      // Clear succeeds, then stale initial All GET resolves -> UI shows ONLY [A]!
      resolveClear();
      await new Promise((resolve) => setTimeout(resolve, 15));
      resolveInitialAllGet();
      await waitFor(() => {
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toEqual(["ver-1"]);
      });
      view.unmount();
    }
  });

  it("isolates Account 1 pending Clear and pending Hide settlements from Account 2 on the same tenant and QueryClient in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemX = makeGalleryItem(1, { filename: "acct2-x.png" });
    const itemY = makeGalleryItem(2, { filename: "acct2-y.png" });
    const itemZ = makeGalleryItem(3, { filename: "acct2-z.png" });

    let activeAccount = "account-1";
    let acct2Hidden = new Set<string>();
    let resolveAcct1Clear!: () => void;
    let resolveAcct1Hide!: () => void;
    let restoreCalls = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        const items =
          activeAccount === "account-1"
            ? [itemX, itemY]
            : [itemX, itemY, itemZ].filter(
                (item) => !acct2Hidden.has(item.document_version_id),
              );
        return {
          hidden_count: activeAccount === "account-2" ? acct2Hidden.size : 0,
          items,
          page: { has_more: false },
          rooms: [
            {
              id: "room-studio",
              image_count: items.length,
              name: "Shared Studio",
            },
          ],
          total_count: items.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolveAcct1Clear = resolve;
        });
        return { hidden_count: 1 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          if (activeAccount === "account-1") {
            await new Promise<void>((resolve) => {
              resolveAcct1Hide = resolve;
            });
            return { hidden_count: 1 };
          }
          acct2Hidden.add(params.documentVersionId!);
          return { hidden_count: acct2Hidden.size };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        ({ params }) => {
          restoreCalls += 1;
          acct2Hidden.delete(params.documentVersionId!);
          return {
            document_version_id: params.documentVersionId!,
            restored: true,
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const seedAccount = (accountId: string, sessionId: string) => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: `${accountId}@example.test`,
            id: accountId,
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: accountId,
        id: sessionId,
      });
    };
    seedAccount("account-1", "session-1");

    let setMountKey!: (key: number) => void;
    function AccountRemountHarness() {
      const [mountKey, setKey] = useState(1);
      setMountKey = setKey;
      return <LibraryGalleryView key={mountKey} tenantId="tenant-northstar" />;
    }

    const router = createMemoryRouter(
      [{ element: <AccountRemountHarness />, path: "/t/:tenantId/library" }],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Account 1 starts BOTH a pending Hide (ver-1) and a pending Clear!
    const acct1CardX = (await screen.findAllByTestId("gallery-card"))[0]!;
    fireEvent.click(within(acct1CardX).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveAcct1Hide).toBeDefined());

    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveAcct1Clear).toBeDefined());

    // 2. Sign out Account 1, clear TeamHub queries, seed Account 2 on SAME tenant & QueryClient, remount!
    act(() => {
      const endSignOut = beginTeamHubSignOut();
      endSignOut();
      activeAccount = "account-2";
      acct2Hidden = new Set<string>();
      queryClient.removeQueries({ queryKey: ["teamhub"] });
      seedAccount("account-2", "session-2");
      setMountKey(2);
    });

    // Account 2 sees all 3 items [X, Y, Z] (Account 1's pending Hide of ver-1 MUST NOT suppress Account 2's ver-1!).
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toEqual(["ver-1", "ver-2", "ver-3"]);
    });

    // Account 2 hides X -> leaves [Y, Z] with an active Undo toast.
    const acct2CardX = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(acct2CardX).getByTestId("gallery-card-hide"));
    const undoBtn = await screen.findByRole("button", { name: "Undo" });
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toEqual(["ver-2", "ver-3"]);
    });

    // 3. Account 1's pending Clear AND Hide settle -> Account 2 retains [Y, Z] AND working Undo!
    resolveAcct1Clear();
    resolveAcct1Hide();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(
      screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id")),
    ).toEqual(["ver-2", "ver-3"]);

    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(restoreCalls).toBe(1);
      expect(
        screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id")),
      ).toEqual(["ver-1", "ver-2", "ver-3"]);
    });
  });

  it("resets Clear confirmation dialog and pending ownership on real teamHubSessionQueryKey session ID replacement (s1 -> s2) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "sess-a.png" });
    let clearPosts = 0;
    let resolveS1Clear!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: 0,
        items: [itemA],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
        total_count: 1,
      }))
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        clearPosts += 1;
        if (clearPosts === 1) {
          await new Promise<void>((resolve) => {
            resolveS1Clear = resolve;
          });
        }
        return { hidden_count: 1 };
      });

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
        actors: [],
      },
    );
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-alice",
      id: "s1",
    });

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Start Clear under session s1 (pending).
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialogS1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialogS1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(clearPosts).toBe(1));

    // 2. Replace real teamHubSessionQueryKey from s1 -> s2 keeping SAME account/tenant/QueryClient!
    act(() => {
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-alice",
        id: "s2",
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // Clear button is immediately unlocked for s2, and s1's stale settlement is ignored!
    const clearBtnS2 = screen.getByTestId("gallery-clear-button");
    expect(clearBtnS2).not.toBeDisabled();
    clearToasts();
    resolveS1Clear();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getToastsSnapshot()).toHaveLength(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("persists Clear pending lock across gallery unmount and remount within the identical authenticated session in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "persist-clear.png" });
    let clearPosts = 0;
    let resolveClear!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: 0,
        items: [itemA],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
        total_count: 1,
      }))
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        clearPosts += 1;
        await new Promise<void>((resolve) => {
          resolveClear = resolve;
        });
        return { hidden_count: 1 };
      });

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
        actors: [],
      },
    );
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-alice",
      id: "session-persist",
    });

    let setMountEpoch!: (epoch: number) => void;
    function ClearRemountHarness() {
      const [epoch, setEpoch] = useState(1);
      setMountEpoch = setEpoch;
      return <LibraryGalleryView key={epoch} tenantId="tenant-northstar" />;
    }

    const router = createMemoryRouter(
      [{ element: <ClearRemountHarness />, path: "/t/:tenantId/library" }],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Submit Clear and hold POST.
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(clearPosts).toBe(1));

    // 2. Unmount and remount with identical account, session, tenant, and QueryClient.
    act(() => {
      setMountEpoch(2);
    });

    // Clear button stays disabled across remount and cannot dispatch a 2nd Clear POST!
    const remountedClearBtn = await screen.findByTestId("gallery-clear-button");
    expect(remountedClearBtn).toBeDisabled();
    fireEvent.click(remountedClearBtn);
    expect(clearPosts).toBe(1);

    // 3. Resolve Clear POST -> button unlocks cleanly.
    resolveClear();
    await waitFor(() => {
      expect(screen.getByTestId("gallery-clear-button")).not.toBeDisabled();
    });
  });

  it("evicts idle gallery coordinators after Clear across 20 tenants while still rejecting retained Undo callbacks", async () => {
    const runtime = createTestTeamHubRuntime();
    let restoreCalls = 0;
    const clearedTenants = new Set<string>();

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ params }) => ({
        hidden_count: clearedTenants.has(params.tenantId!) ? 2 : 0,
        items: clearedTenants.has(params.tenantId!)
          ? []
          : [
              makeGalleryItem(1, { filename: `${params.tenantId}-1.png` }),
              makeGalleryItem(2, { filename: `${params.tenantId}-2.png` }),
            ],
        page: { has_more: false },
        rooms: clearedTenants.has(params.tenantId!)
          ? []
          : [{ id: "room-studio", image_count: 2, name: "Shared Studio" }],
        total_count: clearedTenants.has(params.tenantId!) ? 0 : 2,
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        () => ({ hidden_count: 1 }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/clear",
        ({ params }) => {
          clearedTenants.add(params.tenantId!);
          return { hidden_count: 1 };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        () => {
          restoreCalls += 1;
          return { restored: true };
        },
      );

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
        actors: [],
      },
    );
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-alice",
      id: "session-evict",
    });

    const retainedUndos: Array<() => void> = [];
    for (let i = 1; i <= 20; i += 1) {
      const tenantId = `tenant-evict-${i}`;
      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId={tenantId} />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: [`/t/${tenantId}/library?tab=gallery`] },
      );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const card = (await screen.findAllByTestId("gallery-card"))[0]!;
      if (i <= 2) {
        fireEvent.click(within(card).getByTestId("gallery-card-hide"));
        await waitFor(() => {
          const toast = getToastsSnapshot().find(
            (item) => item.action?.label === "Undo",
          );
          expect(toast).toBeDefined();
          retainedUndos.push(toast!.action!.onClick);
        });
      }

      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          queryClient.isFetching({
            queryKey: libraryGalleryTenantQueryKey(tenantId),
          }),
        ).toBe(0);
      });
      view.unmount();
      clearToasts();
    }

    queryClient.clear();
    expect(getGalleryCoordinatorCountForTest(queryClient)).toBe(0);

    // Invoking retained Undo callbacks AFTER coordinator eviction still dispatches 0 restore POSTs!
    for (const undo of retainedUndos) {
      undo();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(restoreCalls).toBe(0);
  });

  it("preserves Clear/Hide ownership across session GC eviction and initial undefined -> s1 hydration while isolating genuine s1 -> s2 and clearTeamHubQueries in StrictMode", async () => {
    // (a) Session cache removal/GC eviction while Clear POST is held keeps dialog open,
    //     keeps Clear locked (1 POST), and applies Clear settlement cleanly (UI empty).
    {
      const runtime = createTestTeamHubRuntime();
      const itemB = makeGalleryItem(2, { filename: "gc-b.png" });
      const itemC = makeGalleryItem(3, { filename: "gc-c.png" });
      let serverItems = [itemB, itemC];
      let clearPosts = 0;
      let resolveClear!: () => void;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
          hidden_count: 2 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms:
            serverItems.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: serverItems.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: serverItems.length,
        }))
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            clearPosts += 1;
            await new Promise<void>((resolve) => {
              resolveClear = resolve;
            });
            serverItems = [];
            return { hidden_count: 2 };
          },
        );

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
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-alice",
        id: "s1",
      });

      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
      );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      // Passive observer keeps session entry pinned while mounted (observersCount > 0).
      expect(
        queryClient.getQueryCache().find({ queryKey: teamHubSessionQueryKey })
          ?.observers.length,
      ).toBeGreaterThan(0);

      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      const confirmBtn = within(dialog).getByRole("button", {
        name: /Clear gallery/i,
      });
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(clearPosts).toBe(1));

      // Simulate manual cache eviction (s1 -> undefined) while Clear POST is held.
      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
      });

      // Dialog stays intact, Clear stays locked (strictly 1 Clear POST!).
      expect(screen.getByRole("dialog")).toBeVisible();
      expect(screen.getByTestId("gallery-clear-button")).toBeDisabled();
      fireEvent.click(confirmBtn);
      expect(clearPosts).toBe(1);

      // Settle Clear POST -> UI becomes empty cleanly!
      resolveClear();
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
      });
      view.unmount();
      clearToasts();
    }

    // (b) Initial undefined -> s1 hydration during pending Clear & pending Hide applies cleanly.
    {
      const runtime = createTestTeamHubRuntime();
      const itemA = makeGalleryItem(1, { filename: "hydrate-a.png" });
      const itemB = makeGalleryItem(2, { filename: "hydrate-b.png" });
      let serverItems = [itemA, itemB];
      let resolveHide!: () => void;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
          hidden_count: 2 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms: [
            {
              id: "room-studio",
              image_count: serverItems.length,
              name: "Shared Studio",
            },
          ],
          total_count: serverItems.length,
        }))
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          async ({ params }) => {
            await new Promise<void>((resolve) => {
              resolveHide = resolve;
            });
            serverItems = serverItems.filter(
              (item) => item.document_version_id !== params.documentVersionId,
            );
            return { hidden_count: 1 };
          },
        );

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
          actors: [],
        },
      );
      // Session intentionally undefined before mount!

      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
      );

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const cardA = (await screen.findAllByTestId("gallery-card")).find(
        (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
      )!;
      fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
      await waitFor(() => expect(resolveHide).toBeDefined());

      // Hydrate session undefined -> s1 mid-flight!
      act(() => {
        queryClient.setQueryData(teamHubSessionQueryKey, {
          account_id: "account-alice",
          id: "s1",
        });
      });

      resolveHide();
      await waitFor(() => {
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toEqual(["ver-2"]);
      });
      // Undo toast STILL appeared because undefined -> s1 is hydration, NOT replacement!
      expect(
        getToastsSnapshot().some((toast) => toast.action?.label === "Undo"),
      ).toBe(true);

      // (c) Genuine s1 -> s2 and clearTeamHubQueries() still isolate cleanly!
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      expect(await screen.findByRole("dialog")).toBeVisible();
      act(() => {
        queryClient.setQueryData(teamHubSessionQueryKey, {
          account_id: "account-alice",
          id: "s2",
        });
      });
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      expect(await screen.findByRole("dialog")).toBeVisible();
      act(() => {
        clearTeamHubQueries(queryClient);
      });
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
      view.unmount();
    }
  });

  it("protects page 2 of a multi-page infinite-query Clear authoritative refresh from late Hide cancellation (33-image U99 probe) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    // 33 initial images: 1 uploaded A (ver-1), 2 generated B/C (ver-2, ver-3), 30 other uploaded (ver-4..33).
    const uploadedA = makeGalleryItem(1, {
      filename: "mp-a.png",
      origin: "uploaded",
    });
    const generatedB = makeGalleryItem(2, {
      filename: "mp-b.png",
      origin: "generated",
    });
    const generatedC = makeGalleryItem(3, {
      filename: "mp-c.png",
      origin: "generated",
    });
    const otherUploads = Array.from({ length: 30 }, (_, idx) =>
      makeGalleryItem(idx + 4, {
        filename: `mp-upload-${idx + 4}.png`,
        origin: "uploaded",
      }),
    );
    const freshUploadU99 = makeGalleryItem(99, {
      filename: "mp-upload-u99.png",
      origin: "uploaded",
    });

    let serverItems = [uploadedA, generatedB, generatedC, ...otherUploads];
    let clearedGenerated = false;
    let hideACommitted = false;
    let resolveHideA!: () => void;
    let holdPostClearPage2 = false;
    let resolvePostClearPage2!: () => void;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin");
          const cursor = query.get("cursor");
          const currentHiddenCount =
            (clearedGenerated ? 2 : 0) + (hideACommitted ? 1 : 0);
          if (origin === "generated") {
            const genItems = serverItems.filter(
              (item) => item.origin === "generated",
            );
            return {
              hidden_count: currentHiddenCount,
              items: genItems,
              page: { has_more: false },
              rooms:
                genItems.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: genItems.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: genItems.length,
            };
          }
          // All filter: keyset cursor ("after:<lastId>") so page 2 starts cleanly
          // after page 1's last item (proving zero resurrection and zero dropped ver-33).
          if (cursor?.startsWith("after:")) {
            const afterId = cursor.slice("after:".length);
            if (holdPostClearPage2) {
              holdPostClearPage2 = false;
              await new Promise<void>((resolve) => {
                resolvePostClearPage2 = resolve;
              });
            }
            const afterIdx = serverItems.findIndex(
              (item) => item.document_version_id === afterId,
            );
            const page2Items =
              afterIdx >= 0 ? serverItems.slice(afterIdx + 1) : [];
            const updatedHiddenCount =
              (clearedGenerated ? 2 : 0) + (hideACommitted ? 1 : 0);
            return {
              hidden_count: updatedHiddenCount,
              items: page2Items,
              page: { has_more: true, next_cursor: "page-3" },
              rooms: [
                {
                  id: "room-studio",
                  image_count: serverItems.length,
                  name: "Shared Studio",
                },
              ],
              total_count: serverItems.length,
            };
          }
          const page1Items = serverItems.slice(0, 30);
          const lastPage1Id =
            page1Items[page1Items.length - 1]?.document_version_id;
          return {
            hidden_count: currentHiddenCount,
            items: page1Items,
            page: {
              has_more: serverItems.length > 30,
              ...(lastPage1Id ? { next_cursor: `after:${lastPage1Id}` } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: serverItems.length,
                name: "Shared Studio",
              },
            ],
            total_count: serverItems.length,
          };
        },
      )
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          await new Promise<void>((resolve) => {
            resolveHideA = resolve;
          });
          hideACommitted = true;
          serverItems = serverItems.filter(
            (item) => item.document_version_id !== params.documentVersionId,
          );
          return { hidden_count: 3 };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        clearedGenerated = true;
        // Remove B/C and add new upload U99 on server (33 - 2 + 1 = 32 before Hide A, 31 after Hide A).
        serverItems = [
          ...serverItems.filter((item) => item.origin !== "generated"),
          freshUploadU99,
        ];
        holdPostClearPage2 = true;
        return { hidden_count: 2 };
      });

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
        actors: [],
      },
    );

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&origin=all"],
      },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Load 33 images across 2 pages in All.
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
    });

    // 2. Hold Hide A (ver-1) from All.
    const cardA = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveHideA).toBeDefined());

    // 3. Switch to Generated and clear Generated (B/C).
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // 4. Return to All -> page 1 refreshes and page 2 (containing U99) is held!
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => expect(resolvePostClearPage2).toBeDefined());

    // 5. Settle late Hide A while page 2 is held -> page 2 MUST NOT be cancelled!
    resolveHideA();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(
      queryClient.isFetching({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      }),
    ).toBeGreaterThan(0);

    // 6. Release page 2 -> post-overlap reconciliation runs so exact 31/31 IDs match server:
    //    ver-1 is NOT resurrected, ver-33 is preserved, U99 (ver-99) is rendered, Load More & Hidden (3) intact,
    //    and 0 protected hashes remain once idle!
    resolvePostClearPage2();
    const expectedIds = [
      ...otherUploads.map((item) => item.document_version_id),
      "ver-99",
    ];
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toHaveLength(expectedIds.length);
      expect([...ids].sort()).toEqual([...expectedIds].sort());
      expect(ids).not.toContain("ver-1");
      expect(ids).toContain("ver-33");
      expect(ids).toContain("ver-99");
      expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
        "31 images",
      );
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();
    await waitFor(() => {
      expect(getGalleryProtectedHashCountForTest(queryClient)).toBe(0);
    });
  });

  it("revokes dismissed Undo tokens and suppresses in-flight Undo toasts when Clear succeeds in StrictMode", async () => {
    // (a) Retained Undo callback invoked after toast dismissal + Clear dispatches 0 restore POSTs.
    {
      const runtime = createTestTeamHubRuntime();
      const itemA = makeGalleryItem(1, { filename: "dismiss-a.png" });
      const itemB = makeGalleryItem(2, { filename: "dismiss-b.png" });
      let serverItems = [itemA, itemB];
      let restorePosts = 0;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
          hidden_count: 2 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms:
            serverItems.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: serverItems.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: serverItems.length,
        }))
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            serverItems = serverItems.filter(
              (item) => item.document_version_id !== params.documentVersionId,
            );
            return { hidden_count: 1 };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          serverItems = [];
          return { hidden_count: 1 };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          () => {
            restorePosts += 1;
            return { restored: true };
          },
        );

      const { view } = renderGallery(runtime);
      const cardB = (await screen.findAllByTestId("gallery-card")).find(
        (el) => el.getAttribute("data-gallery-version-id") === "ver-2",
      )!;
      fireEvent.click(within(cardB).getByTestId("gallery-card-hide"));

      let undoToastId = "";
      let retainedUndo!: () => void;
      await waitFor(() => {
        const toast = getToastsSnapshot().find(
          (item) => item.action?.label === "Undo",
        );
        expect(toast).toBeDefined();
        undoToastId = toast!.id;
        retainedUndo = toast!.action!.onClick;
      });

      // Dismiss toast -> complete Clear -> invoke retained callback -> strictly 0 restores!
      act(() => {
        dismissToast(undoToastId);
      });
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      act(() => {
        retainedUndo();
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(restorePosts).toBe(0);
      expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
      view.unmount();
      clearToasts();
    }

    // (b) In-flight Undo started BEFORE Clear: both resolve and reject produce 0 stale Undo toasts!
    for (const outcome of ["resolve", "reject"] as const) {
      const runtime = createTestTeamHubRuntime();
      const itemA = makeGalleryItem(1, { filename: "inflight-a.png" });
      const itemB = makeGalleryItem(2, { filename: "inflight-b.png" });
      let serverItems = [itemA, itemB];
      let settleRestore!: () => void;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
          hidden_count: 2 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms:
            serverItems.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: serverItems.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: serverItems.length,
        }))
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            serverItems = serverItems.filter(
              (item) => item.document_version_id !== params.documentVersionId,
            );
            return { hidden_count: 1 };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          serverItems = [];
          return { hidden_count: 1 };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          async () => {
            await new Promise<void>((resolve) => {
              settleRestore = resolve;
            });
            if (outcome === "reject") {
              return teamHubErrorResponse(500, "INTERNAL", "restore failed");
            }
            // Server genuinely restored ver-2 after Clear -> server now holds [itemB] with hidden_count 1.
            serverItems = [itemB];
            return { document_version_id: "ver-2", restored: true };
          },
        );

      const { view } = renderGallery(runtime);
      const cardB = (await screen.findAllByTestId("gallery-card")).find(
        (el) => el.getAttribute("data-gallery-version-id") === "ver-2",
      )!;
      fireEvent.click(within(cardB).getByTestId("gallery-card-hide"));
      const undoBtn = await screen.findByRole("button", { name: "Undo" });

      // Click Undo and hold /restore response.
      fireEvent.click(undoBtn);
      await waitFor(() => expect(settleRestore).toBeDefined());

      // Complete Clear while /restore is still pending.
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
      clearToasts();

      // Release held /restore -> 0 stale Undo toasts, AND on resolve same-session cache revalidates to [itemB] + Hidden (1)!
      settleRestore();
      if (outcome === "resolve") {
        await waitFor(() => {
          const ids = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(ids).toEqual(["ver-2"]);
          expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
            "Hidden (1)",
          );
        });
      } else {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(getToastsSnapshot()).toHaveLength(0);
      expect(screen.queryByTestId("gallery-restore-error")).toBeNull();
      view.unmount();
      clearToasts();
    }
  });

  it("prevents held pre-Restore initial All GET from overwriting Undo, single Restore, or Restore All in StrictMode", async () => {
    for (const mode of ["undo", "restore", "restore-all"] as const) {
      const runtime = createTestTeamHubRuntime();
      const itemA = makeGalleryItem(1, {
        filename: "res-a.png",
        origin: "uploaded",
      });
      const itemB = makeGalleryItem(2, {
        filename: "res-b.png",
        origin: "generated",
      });
      const itemC = makeGalleryItem(3, {
        filename: "res-c.png",
        origin: "generated",
      });

      const hidden = new Set<string>(mode === "undo" ? [] : ["ver-2"]);
      let holdFirstAllGet = true;
      let resolveStaleAllGet!: () => void;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin");
            const hiddenOnly = query.get("hidden_only") === "true";
            if (!hiddenOnly && origin === "all" && holdFirstAllGet) {
              holdFirstAllGet = false;
              const staleSnapshot = [itemA, itemC];
              await new Promise<void>((resolve) => {
                resolveStaleAllGet = resolve;
              });
              return {
                hidden_count: 1,
                items: staleSnapshot,
                page: { has_more: false },
                rooms: [
                  { id: "room-studio", image_count: 2, name: "Shared Studio" },
                ],
                total_count: 2,
              };
            }
            const pool = [itemA, itemB, itemC].filter((item) =>
              hiddenOnly
                ? hidden.has(item.document_version_id)
                : !hidden.has(item.document_version_id) &&
                  (origin === "all" || item.origin === origin),
            );
            return {
              hidden_count: hidden.size,
              items: pool,
              page: { has_more: false },
              rooms:
                pool.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: pool.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: pool.length,
            };
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            return { hidden_count: hidden.size };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          ({ params }) => {
            hidden.delete(params.documentVersionId!);
            return {
              document_version_id: params.documentVersionId!,
              restored: true,
            };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          () => {
            const count = hidden.size;
            hidden.clear();
            return { restored_count: count };
          },
        );

      const { view } = renderGallery(runtime);

      if (mode === "undo") {
        const cardB = (await screen.findAllByTestId("gallery-card")).find(
          (el) => el.getAttribute("data-gallery-version-id") === "ver-2",
        )!;
        fireEvent.click(within(cardB).getByTestId("gallery-card-hide"));
        const undoBtn = await screen.findByRole("button", { name: "Undo" });
        // Navigate to All -> holds initial All GET snapshotting [A, C].
        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => expect(resolveStaleAllGet).toBeDefined());
        // Click Undo -> restores B on server!
        fireEvent.click(undoBtn);
        await waitFor(() => expect(hidden.size).toBe(0));
      } else {
        // Navigate to All -> holds initial All GET snapshotting [A, C].
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => expect(resolveStaleAllGet).toBeDefined());

        // Switch to Hidden view and trigger single Restore or Restore All.
        fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
        expect(
          await screen.findByTestId("gallery-hidden-banner"),
        ).toBeVisible();
        if (mode === "restore") {
          fireEvent.click(
            await screen.findByRole("button", {
              name: "Restore res-b.png to gallery",
            }),
          );
          await waitFor(() => {
            expect(hidden.size).toBe(0);
            expect(
              screen.queryByTestId("gallery-hidden-banner"),
            ).not.toBeInTheDocument();
          });
        } else {
          fireEvent.click(
            await screen.findByTestId("gallery-restore-all-button"),
          );
          await waitFor(() => {
            expect(hidden.size).toBe(0);
            expect(
              screen.queryByTestId("gallery-hidden-banner"),
            ).not.toBeInTheDocument();
          });
        }
      }

      // Release stale pre-Restore initial All GET [A, C] -> UI MUST settle at [A, B, C]!
      resolveStaleAllGet();
      await waitFor(() => {
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toEqual(["ver-1", "ver-2", "ver-3"]);
      });
      view.unmount();
      clearToasts();
    }
  });

  it("reconciles global Hidden (N) counts across filter caches when Generated Clear and uploaded Hide overlap in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploadedA = makeGalleryItem(1, {
      filename: "cnt-a.png",
      origin: "uploaded",
    });
    const generatedB = makeGalleryItem(2, {
      filename: "cnt-b.png",
      origin: "generated",
    });
    const generatedC = makeGalleryItem(3, {
      filename: "cnt-c.png",
      origin: "generated",
    });

    let serverItems = [uploadedA, generatedB, generatedC];
    let holdGeneratedRefresh = false;
    let resolveGeneratedRefresh!: () => void;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin");
          if (origin === "generated" && holdGeneratedRefresh) {
            holdGeneratedRefresh = false;
            // Snapshot hidden_count=2 BEFORE Hide A runs!
            await new Promise<void>((resolve) => {
              resolveGeneratedRefresh = resolve;
            });
            return {
              hidden_count: 2,
              items: [],
              page: { has_more: false },
              rooms: [],
              total_count: 0,
            };
          }
          const filtered =
            origin === "generated"
              ? serverItems.filter((item) => item.origin === "generated")
              : serverItems;
          return {
            hidden_count: 3 - serverItems.length,
            items: filtered,
            page: { has_more: false },
            rooms:
              filtered.length > 0
                ? [
                    {
                      id: "room-studio",
                      image_count: filtered.length,
                      name: "Shared Studio",
                    },
                  ]
                : [],
            total_count: filtered.length,
          };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        serverItems = [uploadedA];
        holdGeneratedRefresh = true;
        return { hidden_count: 2 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          serverItems = serverItems.filter(
            (item) => item.document_version_id !== params.documentVersionId,
          );
          return { hidden_count: 3 - serverItems.length };
        },
      );

    renderGallery(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // 1. Clear Generated (2 items) and hold its refresh GET (snapshotting hidden_count=2).
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveGeneratedRefresh).toBeDefined());

    // 2. Switch to All and hide uploaded A (total hidden is now 3).
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });

    // 3. Release Generated's pre-Hide refresh (hidden_count: 2) and switch back to Generated ->
    //    post-overlap reconciliation refetches authoritative count and displays Hidden (3)!
    resolveGeneratedRefresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });
  });

  it("retains coordinator ownership across unmount/remount during pending Restore B and Restore All after Clear with 0 leaked coordinators in StrictMode", async () => {
    for (const restoreMode of ["single-restore", "restore-all"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: "rem-res-a.png",
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: "rem-res-b.png",
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: "rem-res-c.png",
        origin: "generated",
      });

      const hidden = new Set<string>();
      let resolveRestore!: () => void;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const origin = query.get("origin");
          const hiddenOnly = query.get("hidden_only") === "true";
          const pool = [uploadedA, generatedB, generatedC].filter((item) =>
            hiddenOnly
              ? hidden.has(item.document_version_id)
              : !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
          );
          return {
            hidden_count: hidden.size,
            items: pool,
            page: { has_more: false },
            rooms:
              pool.length > 0
                ? [
                    {
                      id: "room-studio",
                      image_count: pool.length,
                      name: "Shared Studio",
                    },
                  ]
                : [],
            total_count: pool.length,
          };
        })
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          hidden.add("ver-2");
          hidden.add("ver-3");
          return { hidden_count: 2 };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          async ({ params }) => {
            await new Promise<void>((resolve) => {
              resolveRestore = resolve;
            });
            hidden.delete(params.documentVersionId!);
            return {
              document_version_id: params.documentVersionId!,
              restored: true,
            };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          async () => {
            await new Promise<void>((resolve) => {
              resolveRestore = resolve;
            });
            const count = hidden.size;
            hidden.clear();
            return { restored_count: count };
          },
        );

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
          actors: [],
        },
      );

      // 1. Mount 1: Clear Generated B/C, switch to Hidden, start Restore B or Restore All (hold).
      const router1 = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
      );
      const view1 = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router1} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      fireEvent.click(await screen.findByTestId("gallery-hidden-toggle"));
      expect(await screen.findByTestId("gallery-hidden-banner")).toBeVisible();
      if (restoreMode === "single-restore") {
        fireEvent.click(
          await screen.findByRole("button", {
            name: "Restore rem-res-b.png to gallery",
          }),
        );
      } else {
        fireEvent.click(
          await screen.findByTestId("gallery-restore-all-button"),
        );
      }
      await waitFor(() => expect(resolveRestore).toBeDefined());

      // 2. Unmount Mount 1 while Restore is pending -> coordinator MUST NOT evict!
      view1.unmount();
      expect(getGalleryCoordinatorCountForTest(queryClient)).toBe(1);

      // 3. Remount All on the same QueryClient, then settle held Restore -> UI converges to server!
      const router2 = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        {
          initialEntries: [
            "/t/tenant-northstar/library?tab=gallery&origin=all",
          ],
        },
      );
      const view2 = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router2} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

      resolveRestore();
      const expected =
        restoreMode === "single-restore"
          ? ["ver-1", "ver-2"]
          : ["ver-1", "ver-2", "ver-3"];
      await waitFor(() => {
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toEqual(expected);
      });

      // 4. Unmount -> 0 leaked coordinators!
      view2.unmount();
      await waitFor(() => {
        expect(getGalleryCoordinatorCountForTest(queryClient)).toBe(0);
      });
      clearToasts();
    }
  });

  it("never double-counts Hidden (N) to 4 on already-current held Generated GET or same-filter Clear (stays exact 3/3/3) in StrictMode", async () => {
    // Case 1: Already-current held Generated GET returns hidden_count=3 alongside uploaded Hide A.
    {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: "nodbl-a.png",
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: "nodbl-b.png",
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: "nodbl-c.png",
        origin: "generated",
      });
      let serverItems = [uploadedA, generatedB, generatedC];
      let holdGeneratedRefresh = false;
      let resolveGeneratedRefresh!: () => void;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin");
            if (origin === "generated" && holdGeneratedRefresh) {
              holdGeneratedRefresh = false;
              await new Promise<void>((resolve) => {
                resolveGeneratedRefresh = resolve;
              });
              // Already reflects both Clear (2) AND uploaded Hide A (1) => hidden_count=3!
              return {
                hidden_count: 3,
                items: [],
                page: { has_more: false },
                rooms: [],
                total_count: 0,
              };
            }
            const filtered =
              origin === "generated"
                ? serverItems.filter((item) => item.origin === "generated")
                : serverItems;
            return {
              hidden_count: 3 - serverItems.length,
              items: filtered,
              page: { has_more: false },
              rooms:
                filtered.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: filtered.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: filtered.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          serverItems = [uploadedA];
          holdGeneratedRefresh = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            serverItems = serverItems.filter(
              (item) => item.document_version_id !== params.documentVersionId,
            );
            return { hidden_count: 3 - serverItems.length };
          },
        );

      const { view } = renderGallery(runtime);
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => expect(resolveGeneratedRefresh).toBeDefined());

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      const cardA = (await screen.findAllByTestId("gallery-card")).find(
        (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
      )!;
      fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
      await waitFor(() => {
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });

      resolveGeneratedRefresh();
      await new Promise((resolve) => setTimeout(resolve, 20));
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      await waitFor(() => {
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });
      expect(screen.getByTestId("gallery-hidden-toggle")).not.toHaveTextContent(
        "Hidden (4)",
      );
      view.unmount();
      clearToasts();
    }

    // Case 2: Same-filter Clear after single Hide stays exact Hidden (3), never 4!
    {
      const runtime = createTestTeamHubRuntime();
      const g1 = makeGalleryItem(1, { filename: "sf-1.png" });
      const g2 = makeGalleryItem(2, { filename: "sf-2.png" });
      const g3 = makeGalleryItem(3, { filename: "sf-3.png" });
      let serverItems = [g1, g2, g3];

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
          hidden_count: 3 - serverItems.length,
          items: serverItems,
          page: { has_more: false },
          rooms:
            serverItems.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: serverItems.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: serverItems.length,
        }))
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            serverItems = serverItems.filter(
              (item) => item.document_version_id !== params.documentVersionId,
            );
            return { hidden_count: 3 - serverItems.length };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          const clearedNow = serverItems.length;
          serverItems = [];
          return { hidden_count: clearedNow };
        });

      const { view } = renderGallery(runtime);
      const card1 = (await screen.findAllByTestId("gallery-card"))[0]!;
      fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
      await waitFor(() => {
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (1)",
        );
      });

      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });
      view.unmount();
      clearToasts();
    }
  });

  it("rebinds passive session QueryObserver to the replacement Query instance after clearTeamHubQueries so Account 2 survives 300,001ms GC and releases on unmount in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "rebind-a.png" });
    let resolveAcct1Clear!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: 0,
        items: [itemA],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
        total_count: 1,
      }))
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolveAcct1Clear = resolve;
        });
        return { hidden_count: 1 };
      });

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 300_000, retry: false },
      },
    });
    queryClient.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "acct1@example.test",
          id: "account-1",
        },
        actors: [],
      },
    );
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-1",
      id: "s1",
    });

    const router1 = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );
    const view1 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router1} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Account 1 holds pending Clear, then unmounts (pin stays held by Clear!).
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveAcct1Clear).toBeDefined());
    view1.unmount();

    // 2. Sign out + clearTeamHubQueries (removes old Query Q1) -> seed Account 2 (creates new Query Q2) -> mount Account 2.
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      const endSignOut = beginTeamHubSignOut();
      clearTeamHubQueries(queryClient);
      endSignOut();
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "acct2@example.test",
            id: "account-2",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-2",
        id: "s2",
      });

      const router2 = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
      );
      const view2 = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router2} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      // Replacement Query Q2 MUST have an active passive observer and survive 300,001 ms!
      const sessionQueryBeforeGc = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionQueryBeforeGc?.observers.length).toBeGreaterThan(0);

      act(() => {
        vi.advanceTimersByTime(300_001);
      });
      const sessionQueryAfterGc = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionQueryAfterGc).toBeDefined();
      expect(sessionQueryAfterGc?.state.data).toEqual({
        account_id: "account-2",
        id: "s2",
      });

      // Settle old Account 1 Clear and unmount Account 2 -> observer count transitions 1 -> 0!
      resolveAcct1Clear();
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      view2.unmount();
      const sessionQueryAfterUnmount = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionQueryAfterUnmount?.observers.length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains pending multi-page Clear+Hide reconciliation across unmount and remount within 30s freshness window for both offset and keyset pagination in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedItems: TeamHubLibraryGalleryItem[] = Array.from(
        { length: 33 },
        (_, i) =>
          makeGalleryItem(i + 1, {
            filename: `unmount-${paginationMode}-${i + 1}.png`,
            origin: "uploaded",
          }),
      );
      const generatedItems = [
        makeGalleryItem(901, {
          filename: `unmount-${paginationMode}-gen1.png`,
          origin: "generated",
        }),
        makeGalleryItem(902, {
          filename: `unmount-${paginationMode}-gen2.png`,
          origin: "generated",
        }),
      ];
      const newUpload99 = makeGalleryItem(99, {
        filename: `unmount-${paginationMode}-u99.png`,
        origin: "uploaded",
      });

      const hidden = new Set<string>();
      let clearCommitted = false;
      let holdNextAllPage2 = false;
      let resolveHeldPage2!: () => void;
      let correctiveAllPage1Gets = 0;

      const listVisible = (origin: string) => {
        const pool = clearCommitted
          ? [...uploadedItems, newUpload99]
          : [...uploadedItems, ...generatedItems];
        return pool.filter(
          (item) =>
            !hidden.has(item.document_version_id) &&
            (origin === "all" || item.origin === origin),
        );
      };

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && cursor && holdNextAllPage2) {
              holdNextAllPage2 = false;
              await new Promise<void>((resolve) => {
                resolveHeldPage2 = resolve;
              });
            }
            if (
              origin === "all" &&
              !cursor &&
              clearCommitted &&
              hidden.has("ver-1")
            ) {
              correctiveAllPage1Gets += 1;
            }
            const visible = listVisible(origin);
            let start = 0;
            if (cursor) {
              if (paginationMode === "offset") {
                start = Number(cursor.replace("off:", ""));
              } else {
                const afterIdx = visible.findIndex(
                  (item) =>
                    item.document_version_id === cursor.replace("after:", ""),
                );
                start = afterIdx >= 0 ? afterIdx + 1 : visible.length;
              }
            }
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            const nextCursor = hasMore
              ? paginationMode === "offset"
                ? `off:${start + 30}`
                : `after:${slice[slice.length - 1]!.document_version_id}`
              : undefined;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(nextCursor ? { next_cursor: nextCursor } : {}),
              },
              rooms:
                visible.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: visible.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: visible.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          clearCommitted = true;
          hidden.add("ver-901");
          hidden.add("ver-902");
          holdNextAllPage2 = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            return { hidden_count: hidden.size };
          },
        );

      const queryClient = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      const mountAt = (url: string) => {
        const router = createMemoryRouter(
          [
            {
              element: <LibraryGalleryView tenantId="tenant-northstar" />,
              path: "/t/:tenantId/library",
            },
          ],
          { initialEntries: [url] },
        );
        return render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      };

      // 1. Load 2 pages of All (35 items: 30 + 5), then switch to Generated and Clear.
      const view1 = mountAt(
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(35);
      });

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );

      // 2. Switch back to All -> triggers multi-page refresh; page 1 settles before Hide, page 2 is held!
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveHeldPage2).toBeDefined());

      // 3. Settle Hide ver-1 while page 2 is held, then UNMOUNT before releasing page 2!
      const card1 = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
      await waitFor(() => {
        expect(hidden.has("ver-1")).toBe(true);
        expect(
          queryClient.isMutating({
            predicate: (m) =>
              Array.isArray(m.options.mutationKey) &&
              m.options.mutationKey.includes("hide"),
          }),
        ).toBe(0);
        expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
      });

      view1.unmount();

      // 4. Release held page 2 while unmounted, then remount All within 30s freshness window!
      resolveHeldPage2();
      await new Promise((resolve) => setTimeout(resolve, 25));

      const view2 = mountAt(
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      await waitFor(() => {
        expect(correctiveAllPage1Gets).toBeGreaterThanOrEqual(1);
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toHaveLength(33);
        expect(ids).not.toContain("ver-1");
        expect(ids).toContain("ver-33");
        expect(ids).toContain("ver-99");
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });

      expect(getGalleryProtectedHashCountForTest(queryClient)).toBe(0);
      expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(0);
      expect(hasGalleryProtectedRefreshWatcherForTest(queryClient)).toBe(false);
      view2.unmount();
      clearToasts();
    }
  });

  it("never resurrects a committed Hide while a corrective multi-page GET is held or when it rejects in StrictMode", async () => {
    for (const correctiveOutcome of ["held", "rejected"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedItems: TeamHubLibraryGalleryItem[] = Array.from(
        { length: 33 },
        (_, i) =>
          makeGalleryItem(i + 1, {
            filename: `corr-${correctiveOutcome}-${i + 1}.png`,
            origin: "uploaded",
          }),
      );
      const generatedItems = [
        makeGalleryItem(801, {
          filename: `corr-${correctiveOutcome}-g1.png`,
          origin: "generated",
        }),
        makeGalleryItem(802, {
          filename: `corr-${correctiveOutcome}-g2.png`,
          origin: "generated",
        }),
      ];

      const hidden = new Set<string>();
      let clearCommitted = false;
      let holdAllPage2 = false;
      let resolveHeldPage2!: () => void;
      let holdCorrectiveGet = false;
      let resolveCorrectiveGet: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && cursor && holdAllPage2) {
              holdAllPage2 = false;
              await new Promise<void>((resolve) => {
                resolveHeldPage2 = resolve;
              });
            }
            if (origin === "all" && !cursor && holdCorrectiveGet) {
              holdCorrectiveGet = false;
              if (correctiveOutcome === "rejected") {
                return teamHubErrorResponse(
                  500,
                  "INTERNAL_ERROR",
                  "Corrective GET failed",
                );
              }
              await new Promise<void>((resolve) => {
                resolveCorrectiveGet = resolve;
              });
            }
            const pool = clearCommitted
              ? uploadedItems
              : [...uploadedItems, ...generatedItems];
            const visible = pool.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
            const start = cursor ? Number(cursor.replace("off:", "")) : 0;
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
              },
              rooms:
                visible.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: visible.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: visible.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          clearCommitted = true;
          hidden.add("ver-801");
          hidden.add("ver-802");
          holdAllPage2 = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            holdCorrectiveGet = true;
            return { hidden_count: hidden.size };
          },
        );

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(35);
      });

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveHeldPage2).toBeDefined());

      const card1 = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
      await waitFor(() => {
        expect(hidden.has("ver-1")).toBe(true);
        expect(
          queryClient.isMutating({
            predicate: (m) =>
              Array.isArray(m.options.mutationKey) &&
              m.options.mutationKey.includes("hide"),
          }),
        ).toBe(0);
        expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
      });

      const expectedExactIds = uploadedItems
        .filter((item) => item.document_version_id !== "ver-1")
        .map((item) => item.document_version_id);

      // Release page 2 -> corrective GET is either held or rejected.
      // Plan-A subtraction: never resurrect ver-1 or stuff stale boundary items
      // from client snapshots; preserve coherent Hidden (3) metadata while
      // awaiting authoritative convergence once the corrective GET resolves.
      resolveHeldPage2();
      if (correctiveOutcome === "held") {
        await waitFor(() => expect(resolveCorrectiveGet).toBeDefined());
        const idsWhileHeld = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(idsWhileHeld).toHaveLength(31);
        expect(idsWhileHeld).not.toContain("ver-1");
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
        expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
          "32 images",
        );
        resolveCorrectiveGet?.();
        await waitFor(() => {
          const idsFinal = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(idsFinal).toHaveLength(32);
          expect([...idsFinal].sort()).toEqual([...expectedExactIds].sort());
          expect(idsFinal).toContain("ver-31");
        });
      } else {
        expect(
          await screen.findByTestId("gallery-refresh-error"),
        ).toBeVisible();
        const idsAfterReject = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(idsAfterReject).toHaveLength(31);
        expect(idsAfterReject).not.toContain("ver-1");
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      }

      view.unmount();
      clearToasts();
    }
  });

  it("retires protected hashes, pending reconciliations, and watchers to 0 after Clear when an inactive failed All query exists across success, rejected refresh, and rejected invalidation in StrictMode", async () => {
    for (const mode of [
      "refresh-ok",
      "refresh-error",
      "invalidate-reject",
    ] as const) {
      const runtime = createTestTeamHubRuntime();
      const gen1 = makeGalleryItem(1, { filename: `idle-${mode}.png` });
      let cleared = false;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          if (origin === "all") {
            return teamHubErrorResponse(500, "INTERNAL_ERROR", "All failed");
          }
          if (cleared && mode === "refresh-error") {
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Refresh failed",
            );
          }
          const items = cleared ? [] : [gen1];
          return {
            hidden_count: cleared ? 1 : 0,
            items,
            page: { has_more: false },
            rooms:
              items.length > 0
                ? [{ id: "room-studio", image_count: 1, name: "Shared Studio" }]
                : [],
            total_count: items.length,
          };
        })
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          cleared = true;
          return { hidden_count: 1 };
        });

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      // 1. Fail initial All GET, then switch to Generated.
      expect(await screen.findByTestId("gallery-error-state")).toBeVisible();
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

      const invalidateSpy =
        mode === "invalidate-reject"
          ? vi
              .spyOn(queryClient, "invalidateQueries")
              .mockRejectedValueOnce(new Error("invalidate boom"))
          : undefined;

      // 2. Clear Generated -> once idle, 0 protected hashes, 0 pending reconciles, 0 live watchers!
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        if (mode !== "invalidate-reject") {
          expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        }
        expect(getGalleryProtectedHashCountForTest(queryClient)).toBe(0);
        expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(0);
        expect(hasGalleryProtectedRefreshWatcherForTest(queryClient)).toBe(
          false,
        );
      });

      invalidateSpy?.mockRestore();
      view.unmount();
      clearToasts();
    }
  });

  it("reconciles confirmed Clear hidden_count once for partially loaded 30-of-33 galleries when authoritative refresh rejects in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const all33: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 33 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `partial-${i + 1}.png`,
          origin: "generated",
        }),
    );
    let cleared = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        if (cleared) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Authoritative refresh failed",
          );
        }
        return {
          hidden_count: 0,
          items: all33.slice(0, 30),
          page: { has_more: true, next_cursor: "off:30" },
          rooms: [
            { id: "room-studio", image_count: 33, name: "Shared Studio" },
          ],
          total_count: 33,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        cleared = true;
        return { hidden_count: 33 };
      });

    const { view } = renderGalleryInStrictMode(runtime);
    // Load 30 of 33 on Generated AND 30 of 33 on All.
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

    // Clear all 33 while refresh GET rejects -> BOTH tabs MUST display Hidden (33), not Hidden (30),
    // and clear the phantom Shared Studio (3) conversation filter option!
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (33)",
      );
    });
    expect(screen.queryByText("Shared Studio (3)")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (33)",
      );
    });
    expect(screen.queryByText("Shared Studio (3)")).not.toBeInTheDocument();
    view.unmount();
    clearToasts();
  });

  it("guards passive session QueryObserver binding against synchronous reentrancy during delayed Account 2 session hydration (1 -> 0 -> evicted) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const itemA = makeGalleryItem(1, { filename: "reentrant-a.png" });
    let resolveAcct1Clear!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
        hidden_count: 0,
        items: [itemA],
        page: { has_more: false },
        rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
        total_count: 1,
      }))
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolveAcct1Clear = resolve;
        });
        return { hidden_count: 1 };
      });

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 300_000, retry: false },
      },
    });
    queryClient.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "acct1@example.test",
          id: "account-1",
        },
        actors: [],
      },
    );
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-1",
      id: "s1",
    });

    const router1 = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );
    const view1 = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router1} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Hold Account 1 Clear, unmount, sign out, clearTeamHubQueries().
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveAcct1Clear).toBeDefined());
    view1.unmount();

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      const endSignOut = beginTeamHubSignOut();
      clearTeamHubQueries(queryClient);
      endSignOut();

      // 2. Seed ONLY Account 2 identity (NOT session yet!), mount Account 2, THEN hydrate session!
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "acct2@example.test",
            id: "account-2",
          },
          actors: [],
        },
      );

      const router2 = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
      );
      const view2 = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router2} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      // Delayed session hydration AFTER mount!
      act(() => {
        queryClient.setQueryData(teamHubSessionQueryKey, {
          account_id: "account-2",
          id: "s2",
        });
      });

      const sessionQueryMounted = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      // Strictly 1 observer (never 2 from synchronous reentrancy)!
      expect(sessionQueryMounted?.observers.length).toBe(1);

      resolveAcct1Clear();
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      view2.unmount();

      const sessionQueryUnmounted = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: teamHubSessionQueryKey });
      expect(sessionQueryUnmounted?.observers.length).toBe(0);

      // After 300,001ms with 0 observers, session query MUST be evicted cleanly!
      act(() => {
        vi.advanceTimersByTime(300_001);
      });
      expect(
        queryClient
          .getQueryCache()
          .find({ exact: true, queryKey: teamHubSessionQueryKey }),
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves exact IDs and coherent first-page counts across offset and keyset pagination for both page-1 Hide A and page-2 Hide ver-33 during held and rejected corrective GETs (plus Undo) in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      for (const hideTarget of ["ver-1", "ver-33"] as const) {
        for (const correctiveOutcome of ["held", "rejected"] as const) {
          const runtime = createTestTeamHubRuntime();
          const uploadedA = makeGalleryItem(1, {
            filename: `coh-${paginationMode}-${hideTarget}-${correctiveOutcome}-a.png`,
            origin: "uploaded",
          });
          const generatedB = makeGalleryItem(2, {
            filename: `coh-${paginationMode}-${hideTarget}-${correctiveOutcome}-b.png`,
            origin: "generated",
          });
          const generatedC = makeGalleryItem(3, {
            filename: `coh-${paginationMode}-${hideTarget}-${correctiveOutcome}-c.png`,
            origin: "generated",
          });
          const otherUploads = Array.from({ length: 30 }, (_, index) =>
            makeGalleryItem(index + 4, {
              filename: `coh-${paginationMode}-${hideTarget}-${correctiveOutcome}-${index + 4}.png`,
              origin: "uploaded",
            }),
          );
          const freshUploadU99 = makeGalleryItem(99, {
            filename: `coh-${paginationMode}-${hideTarget}-${correctiveOutcome}-u99.png`,
            origin: "uploaded",
          });

          const hidden = new Set<string>();
          let clearCommitted = false;
          let holdPostClearPage2 = false;
          let resolvePostClearPage2!: () => void;
          let holdCorrectiveGet = false;
          let resolveCorrectiveGet: (() => void) | undefined;

          const visiblePool = (origin: string) => {
            const base = clearCommitted
              ? [uploadedA, ...otherUploads, freshUploadU99]
              : [uploadedA, generatedB, generatedC, ...otherUploads];
            return base.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
          };

          runtime.server
            .on(
              "GET",
              "/v0/tenants/{tenantId}/library/gallery",
              async ({ query }) => {
                const origin = query.get("origin") ?? "generated";
                const cursor = query.get("cursor");
                if (origin === "all" && cursor && holdPostClearPage2) {
                  holdPostClearPage2 = false;
                  await new Promise<void>((resolve) => {
                    resolvePostClearPage2 = resolve;
                  });
                }
                if (origin === "all" && !cursor && holdCorrectiveGet) {
                  holdCorrectiveGet = false;
                  if (correctiveOutcome === "rejected") {
                    return teamHubErrorResponse(
                      500,
                      "INTERNAL_ERROR",
                      "Corrective GET rejected",
                    );
                  }
                  await new Promise<void>((resolve) => {
                    resolveCorrectiveGet = resolve;
                  });
                }
                const visible = visiblePool(origin);
                let start = 0;
                if (cursor) {
                  if (paginationMode === "offset") {
                    start = Number(cursor.replace("off:", ""));
                  } else {
                    const idx = visible.findIndex(
                      (item) =>
                        item.document_version_id ===
                        cursor.replace("after:", ""),
                    );
                    start = idx >= 0 ? idx + 1 : visible.length;
                  }
                }
                const slice = visible.slice(start, start + 30);
                const hasMore = start + 30 < visible.length;
                const nextCursor = hasMore
                  ? paginationMode === "offset"
                    ? `off:${start + 30}`
                    : `after:${slice[slice.length - 1]!.document_version_id}`
                  : undefined;
                return {
                  hidden_count: hidden.size,
                  items: slice,
                  page: {
                    has_more: hasMore,
                    ...(nextCursor ? { next_cursor: nextCursor } : {}),
                  },
                  rooms:
                    visible.length > 0
                      ? [
                          {
                            id: "room-studio",
                            image_count: visible.length,
                            name: "Shared Studio",
                          },
                        ]
                      : [],
                  total_count: visible.length,
                };
              },
            )
            .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
              clearCommitted = true;
              hidden.add("ver-2");
              hidden.add("ver-3");
              holdPostClearPage2 = true;
              return { hidden_count: 2 };
            })
            .on(
              "DELETE",
              "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
              ({ params }) => {
                hidden.add(params.documentVersionId!);
                holdCorrectiveGet = true;
                return { hidden_count: hidden.size };
              },
            )
            .on(
              "POST",
              "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
              ({ params }) => {
                hidden.delete(params.documentVersionId!);
                return {
                  document_version_id: params.documentVersionId!,
                  restored: true,
                };
              },
            );

          const { view } = renderGalleryInStrictMode(
            runtime,
            "/t/tenant-northstar/library?tab=gallery&origin=all",
          );
          expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
          fireEvent.click(screen.getByTestId("gallery-load-more-button"));
          await waitFor(() => {
            expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
          });

          fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
          expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
          fireEvent.click(screen.getByTestId("gallery-clear-button"));
          const dialog = await screen.findByRole("dialog");
          fireEvent.click(
            within(dialog).getByRole("button", { name: /Clear gallery/i }),
          );

          fireEvent.click(screen.getByRole("tab", { name: "All images" }));
          await waitFor(() => expect(resolvePostClearPage2).toBeDefined());

          const targetCard = screen
            .getAllByTestId("gallery-card")
            .find(
              (el) => el.getAttribute("data-gallery-version-id") === hideTarget,
            )!;
          fireEvent.click(within(targetCard).getByTestId("gallery-card-hide"));
          const undoBtn = await screen.findByRole("button", { name: "Undo" });
          expect(hidden.has(hideTarget)).toBe(true);

          const expectedIds = [uploadedA, ...otherUploads, freshUploadU99]
            .filter((item) => item.document_version_id !== hideTarget)
            .map((item) => item.document_version_id);

          resolvePostClearPage2();
          if (correctiveOutcome === "held") {
            await waitFor(() => expect(resolveCorrectiveGet).toBeDefined());
          } else {
            expect(
              await screen.findByTestId("gallery-refresh-error"),
            ).toBeVisible();
          }

          // Keyset (both targets) and offset page-2 Hide preserve exact 31/31
          // IDs immediately; offset page-1 Hide preserves all 30 server-returned
          // authoritative IDs (including fresh ver-99, never resurrecting ver-1
          // or stuffing client-snapshot items) and coherent 31 images / Hidden (3),
          // converging cleanly to 32/32 on Undo!
          const actualIds = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          if (paginationMode === "offset" && hideTarget === "ver-1") {
            expect(actualIds).toHaveLength(30);
          } else {
            expect(actualIds).toHaveLength(31);
            expect([...actualIds].sort()).toEqual([...expectedIds].sort());
          }
          expect(actualIds).not.toContain(hideTarget);
          expect(actualIds).toContain("ver-99");
          expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
            "Hidden (3)",
          );
          if (correctiveOutcome === "held") {
            expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
              "31 images",
            );
          }

          // Undo restores the hidden item cleanly back to exact 32/32 and Hidden (2)!
          fireEvent.click(undoBtn);
          resolveCorrectiveGet?.();
          const expectedRestoredIds = [
            uploadedA,
            ...otherUploads,
            freshUploadU99,
          ].map((item) => item.document_version_id);
          await waitFor(() => {
            const restoredIds = screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id"));
            expect(restoredIds).toHaveLength(32);
            expect([...restoredIds].sort()).toEqual(
              [...expectedRestoredIds].sort(),
            );
            expect(
              screen.getByTestId("gallery-hidden-toggle"),
            ).toHaveTextContent("Hidden (2)");
          });

          view.unmount();
          clearToasts();
        }
      }
    }
  });

  it("reconciles unloaded Clear totals, pagination, and room filter counts even when pre-commit GETs complete while Clear POST is held in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const all33: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 33 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `precommit-${i + 1}.png`,
          origin: "generated",
        }),
    );
    let clearCommitted = false;
    let resolveClearPost!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        if (clearCommitted) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Authoritative post-Clear GET failed",
          );
        }
        return {
          hidden_count: 0,
          items: all33.slice(0, 30),
          page: { has_more: true, next_cursor: "off:30" },
          rooms: [
            { id: "room-studio", image_count: 33, name: "Shared Studio" },
          ],
          total_count: 33,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolveClearPost = resolve;
        });
        clearCommitted = true;
        return { hidden_count: 33 };
      });

    const { queryClient, view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

    // 1. Start Clear POST and hold it before server commits.
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearPost).toBeDefined());

    // 2. Refetch BOTH tabs BEFORE server commits Clear (pre-commit GETs complete while Clear POST is held!).
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
        type: "all",
      });
    });

    // 3. Complete Clear POST while authoritative post-Clear GETs reject ->
    //    BOTH tabs MUST reconcile to Hidden (33), total_count=0, has_more=false, and 0 phantom Shared Studio (3)!
    resolveClearPost();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (33)",
      );
    });
    expect(screen.queryByText("Shared Studio (3)")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gallery-load-more-button")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (33)",
      );
    });
    expect(screen.queryByText("Shared Studio (3)")).not.toBeInTheDocument();

    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    for (const [key, data] of queryClient.getQueriesData<
      InfiniteData<TeamHubLibraryGalleryPage>
    >({ queryKey: libraryGalleryTenantQueryKey("tenant-northstar") })) {
      const page0 = data?.pages[0];
      expect(page0?.hidden_count).toBe(33);
      expect(page0?.total_count).toBe(0);
      expect(page0?.rooms).toEqual([]);
      // Generated scope strictly matches Clear Generated -> has_more=false;
      // All scope is wider (can hold uploads) -> never force has_more=false
      // without authoritative server confirmation!
      if (key[tenantKeyLen + 1] === "generated") {
        expect(page0?.page.has_more).toBe(false);
      } else {
        expect(page0?.page.has_more).toBe(true);
      }
    }

    view.unmount();
    clearToasts();
  });

  it("retains 0 orphaned fetch-tracking hashes after visiting 80 distinct searches and expiring inactive queries while a Clear POST is pending in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolvePendingClear!: () => void;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const q = query.get("q") ?? "initial";
        return {
          hidden_count: 0,
          items: [makeGalleryItem(1, { filename: `search-${q}.png` })],
          page: { has_more: false },
          rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
          total_count: 1,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolvePendingClear = resolve;
        });
        return { hidden_count: 1 };
      });

    const { queryClient, router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery",
      "tenant-northstar",
      { gcTime: 1_000 },
    );

    // Hold an ACTUAL pending Clear POST before visiting 80 distinct searches!
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolvePendingClear).toBeDefined());

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      for (let i = 1; i <= 80; i += 1) {
        await act(async () => {
          await router.navigate(
            `/t/tenant-northstar/library?tab=gallery&q=term-${i}`,
          );
          await Promise.resolve();
        });
      }

      // Let all 79 inactive search queries expire WHILE Clear POST is STILL pending!
      act(() => {
        vi.advanceTimersByTime(2_000);
      });

      const liveGalleryQueries = queryClient.getQueryCache().findAll({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      });
      expect(liveGalleryQueries).toHaveLength(1);
      // 0 orphaned hashes even BEFORE Clear settles (at most the 1 live query)!
      expect(
        getGalleryActiveClearRefetchHashCountForTest(queryClient),
      ).toBeLessThanOrEqual(1);

      resolvePendingClear();
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(getGalleryActiveClearRefetchHashCountForTest(queryClient)).toBe(0);

      view.unmount();
      clearToasts();
    } finally {
      vi.useRealTimers();
    }
  });

  it("excludes only post-snapshot Clear commits after Clear All -> Restore All so offset/keyset fallback keeps exact 32/32 IDs including ver-31 in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      for (const correctiveOutcome of ["held", "rejected"] as const) {
        const runtime = createTestTeamHubRuntime();
        const uploadedItems: TeamHubLibraryGalleryItem[] = Array.from(
          { length: 33 },
          (_, i) =>
            makeGalleryItem(i + 1, {
              filename: `cycle-${paginationMode}-${correctiveOutcome}-${i + 1}.png`,
              origin: "uploaded",
            }),
        );
        const generatedItems = [
          makeGalleryItem(951, {
            filename: `cycle-${paginationMode}-${correctiveOutcome}-g1.png`,
            origin: "generated",
          }),
          makeGalleryItem(952, {
            filename: `cycle-${paginationMode}-${correctiveOutcome}-g2.png`,
            origin: "generated",
          }),
        ];
        const allItems = [...uploadedItems, ...generatedItems];
        const hidden = new Set<string>();
        let holdPostGenClearPage2 = false;
        let resolvePostGenClearPage2: (() => void) | undefined;
        let holdCorrectiveGet = false;
        let resolveCorrectiveGet: (() => void) | undefined;

        runtime.server
          .on(
            "GET",
            "/v0/tenants/{tenantId}/library/gallery",
            async ({ query }) => {
              const origin = query.get("origin") ?? "generated";
              const hiddenOnly = query.get("hidden_only") === "true";
              const cursor = query.get("cursor");
              if (
                !hiddenOnly &&
                origin === "all" &&
                cursor &&
                holdPostGenClearPage2
              ) {
                holdPostGenClearPage2 = false;
                await new Promise<void>((resolve) => {
                  resolvePostGenClearPage2 = resolve;
                });
              }
              if (
                !hiddenOnly &&
                origin === "all" &&
                !cursor &&
                holdCorrectiveGet
              ) {
                holdCorrectiveGet = false;
                if (correctiveOutcome === "rejected") {
                  return teamHubErrorResponse(
                    500,
                    "INTERNAL_ERROR",
                    "Corrective GET rejected",
                  );
                }
                await new Promise<void>((resolve) => {
                  resolveCorrectiveGet = resolve;
                });
              }
              const visible = allItems.filter((item) =>
                hiddenOnly
                  ? hidden.has(item.document_version_id)
                  : !hidden.has(item.document_version_id) &&
                    (origin === "all" || item.origin === origin),
              );
              let start = 0;
              if (cursor) {
                if (paginationMode === "offset") {
                  start = Number(cursor.replace("off:", ""));
                } else {
                  const idx = visible.findIndex(
                    (item) =>
                      item.document_version_id === cursor.replace("after:", ""),
                  );
                  start = idx >= 0 ? idx + 1 : visible.length;
                }
              }
              const slice = visible.slice(start, start + 30);
              const hasMore = start + 30 < visible.length;
              const nextCursor = hasMore
                ? paginationMode === "offset"
                  ? `off:${start + 30}`
                  : `after:${slice[slice.length - 1]!.document_version_id}`
                : undefined;
              return {
                hidden_count: hidden.size,
                items: slice,
                page: {
                  has_more: hasMore,
                  ...(nextCursor ? { next_cursor: nextCursor } : {}),
                },
                rooms:
                  visible.length > 0
                    ? [
                        {
                          id: "room-studio",
                          image_count: visible.length,
                          name: "Shared Studio",
                        },
                      ]
                    : [],
                total_count: visible.length,
              };
            },
          )
          .on(
            "POST",
            "/v0/tenants/{tenantId}/library/gallery/clear",
            ({ body }) => {
              const reqOrigin = (body as { origin?: string } | undefined)
                ?.origin;
              let cleared = 0;
              for (const item of allItems) {
                if (
                  !hidden.has(item.document_version_id) &&
                  (reqOrigin === "all" || item.origin === reqOrigin)
                ) {
                  hidden.add(item.document_version_id);
                  cleared += 1;
                }
              }
              if (reqOrigin === "generated") {
                holdPostGenClearPage2 = true;
              }
              return { hidden_count: cleared };
            },
          )
          .on(
            "POST",
            "/v0/tenants/{tenantId}/library/gallery/restore-all",
            () => {
              const count = hidden.size;
              hidden.clear();
              return { restored_count: count };
            },
          )
          .on(
            "DELETE",
            "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
            ({ params }) => {
              hidden.add(params.documentVersionId!);
              holdCorrectiveGet = true;
              return { hidden_count: hidden.size };
            },
          );

        const { view } = renderGalleryInStrictMode(
          runtime,
          "/t/tenant-northstar/library?tab=gallery&origin=all",
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

        // 1. Clear All -> Restore All -> reload 35 items across 2 pages!
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialogAll = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialogAll).getByRole("button", { name: /Clear gallery/i }),
        );
        await waitFor(() => {
          expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
            "Hidden (35)",
          );
        });
        fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
        expect(
          await screen.findByTestId("gallery-hidden-banner"),
        ).toBeVisible();
        fireEvent.click(
          await screen.findByTestId("gallery-restore-all-button"),
        );
        await waitFor(() => {
          expect(
            screen.queryByTestId("gallery-hidden-banner"),
          ).not.toBeInTheDocument();
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(30);
          expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();
        });
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(35);
        });

        // 2. Clear Generated -> switch to All (page 2 held) -> Hide ver-1 -> hold/reject corrective GET!
        fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialogGen = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialogGen).getByRole("button", { name: /Clear gallery/i }),
        );
        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => expect(resolvePostGenClearPage2).toBeDefined());

        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
        await screen.findByRole("button", { name: "Undo" });

        resolvePostGenClearPage2?.();
        if (correctiveOutcome === "held") {
          await waitFor(() => expect(resolveCorrectiveGet).toBeDefined());
        } else {
          expect(
            await screen.findByTestId("gallery-refresh-error"),
          ).toBeVisible();
        }

        const expectedIds = uploadedItems
          .filter((item) => item.document_version_id !== "ver-1")
          .map((item) => item.document_version_id);
        const actualIds = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        if (paginationMode === "keyset") {
          expect(actualIds).toHaveLength(32);
          expect([...actualIds].sort()).toEqual([...expectedIds].sort());
          expect(actualIds).toContain("ver-31");
        } else {
          expect(actualIds).toHaveLength(31);
          expect(actualIds).not.toContain("ver-951");
          expect(actualIds).not.toContain("ver-952");
        }
        expect(actualIds).not.toContain("ver-1");
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );

        resolveCorrectiveGet?.();
        if (correctiveOutcome === "held") {
          await waitFor(() => {
            const convergedIds = screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id"));
            expect(convergedIds).toHaveLength(32);
            expect([...convergedIds].sort()).toEqual([...expectedIds].sort());
            expect(convergedIds).toContain("ver-31");
          });
        }
        view.unmount();
        clearToasts();
      }
    }
  });

  it("never resurrects an image hidden by another client during keyset multi-page Clear+Hide fallback (exact 30/30 without ver-33) in StrictMode", async () => {
    for (const correctiveOutcome of ["held", "rejected"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: `otherclient-${correctiveOutcome}-a.png`,
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: `otherclient-${correctiveOutcome}-b.png`,
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: `otherclient-${correctiveOutcome}-c.png`,
        origin: "generated",
      });
      const otherUploads = Array.from({ length: 30 }, (_, index) =>
        makeGalleryItem(index + 4, {
          filename: `otherclient-${correctiveOutcome}-${index + 4}.png`,
          origin: "uploaded",
        }),
      );
      const freshUploadU99 = makeGalleryItem(99, {
        filename: `otherclient-${correctiveOutcome}-u99.png`,
        origin: "uploaded",
      });

      const hidden = new Set<string>();
      let clearCommitted = false;
      let holdKeysetPage2 = false;
      let resolveKeysetPage2: (() => void) | undefined;
      let holdCorrectiveGet = false;
      let resolveCorrectiveGet: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && cursor && holdKeysetPage2) {
              holdKeysetPage2 = false;
              await new Promise<void>((resolve) => {
                resolveKeysetPage2 = resolve;
              });
            }
            if (origin === "all" && !cursor && holdCorrectiveGet) {
              holdCorrectiveGet = false;
              if (correctiveOutcome === "rejected") {
                return teamHubErrorResponse(
                  500,
                  "INTERNAL_ERROR",
                  "Corrective GET rejected",
                );
              }
              await new Promise<void>((resolve) => {
                resolveCorrectiveGet = resolve;
              });
            }
            const pool = clearCommitted
              ? [uploadedA, ...otherUploads, freshUploadU99]
              : [uploadedA, generatedB, generatedC, ...otherUploads];
            const visible = pool.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
            let start = 0;
            if (cursor) {
              const idx = visible.findIndex(
                (item) =>
                  item.document_version_id === cursor.replace("after:", ""),
              );
              start = idx >= 0 ? idx + 1 : visible.length;
            }
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(hasMore
                  ? {
                      next_cursor: `after:${slice[slice.length - 1]!.document_version_id}`,
                    }
                  : {}),
              },
              rooms:
                visible.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: visible.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: visible.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          clearCommitted = true;
          hidden.add("ver-2");
          hidden.add("ver-3");
          // Another client ALSO hid ver-33 on the server before post-Clear refresh!
          hidden.add("ver-33");
          holdKeysetPage2 = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            holdCorrectiveGet = true;
            return { hidden_count: hidden.size };
          },
        );

      const { view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
      });

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveKeysetPage2).toBeDefined());

      const cardA = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
      await screen.findByRole("button", { name: "Undo" });

      resolveKeysetPage2?.();
      if (correctiveOutcome === "held") {
        await waitFor(() => expect(resolveCorrectiveGet).toBeDefined());
      } else {
        expect(
          await screen.findByTestId("gallery-refresh-error"),
        ).toBeVisible();
      }

      // Exact 30 authoritative visible IDs — ver-33 hidden by another client MUST NOT be resurrected!
      const expected30 = [
        ...otherUploads
          .filter((item) => item.document_version_id !== "ver-33")
          .map((item) => item.document_version_id),
        "ver-99",
      ];
      const actualIds = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(actualIds).toHaveLength(30);
      expect([...actualIds].sort()).toEqual([...expected30].sort());
      expect(actualIds).not.toContain("ver-33");
      expect(actualIds).not.toContain("ver-1");

      resolveCorrectiveGet?.();
      view.unmount();
      clearToasts();
    }
  });

  it("does not double-count Hide metadata when held post-Clear page 1 or Generated refresh returns an already-current response in StrictMode", async () => {
    // (a) Hold post-Clear page 1 (offset & keyset), settle Hide A, return already-current 31/3 response -> exact 31 images / Hidden (3)!
    for (const paginationMode of ["offset", "keyset"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: `p1curr-${paginationMode}-a.png`,
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: `p1curr-${paginationMode}-b.png`,
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: `p1curr-${paginationMode}-c.png`,
        origin: "generated",
      });
      const otherUploads = Array.from({ length: 30 }, (_, index) =>
        makeGalleryItem(index + 4, {
          filename: `p1curr-${paginationMode}-${index + 4}.png`,
          origin: "uploaded",
        }),
      );
      const freshUploadU99 = makeGalleryItem(99, {
        filename: `p1curr-${paginationMode}-u99.png`,
        origin: "uploaded",
      });

      const hidden = new Set<string>();
      let clearCommitted = false;
      let holdPostClearPage1 = false;
      let resolvePostClearPage1: (() => void) | undefined;
      let rejectCorrectiveGet = false;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && !cursor && holdPostClearPage1) {
              holdPostClearPage1 = false;
              await new Promise<void>((resolve) => {
                resolvePostClearPage1 = resolve;
              });
            } else if (origin === "all" && !cursor && rejectCorrectiveGet) {
              rejectCorrectiveGet = false;
              return teamHubErrorResponse(
                500,
                "INTERNAL_ERROR",
                "Corrective GET rejected",
              );
            }
            const pool = clearCommitted
              ? [uploadedA, ...otherUploads, freshUploadU99]
              : [uploadedA, generatedB, generatedC, ...otherUploads];
            const visible = pool.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
            let start = 0;
            if (cursor) {
              if (paginationMode === "offset") {
                start = Number(cursor.replace("off:", ""));
              } else {
                const idx = visible.findIndex(
                  (item) =>
                    item.document_version_id === cursor.replace("after:", ""),
                );
                start = idx >= 0 ? idx + 1 : visible.length;
              }
            }
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            const nextCursor = hasMore
              ? paginationMode === "offset"
                ? `off:${start + 30}`
                : `after:${slice[slice.length - 1]!.document_version_id}`
              : undefined;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(nextCursor ? { next_cursor: nextCursor } : {}),
              },
              rooms:
                visible.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: visible.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: visible.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          clearCommitted = true;
          hidden.add("ver-2");
          hidden.add("ver-3");
          holdPostClearPage1 = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            rejectCorrectiveGet = true;
            return { hidden_count: hidden.size };
          },
        );

      const { view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
      });

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolvePostClearPage1).toBeDefined());

      const cardA = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
      await screen.findByRole("button", { name: "Undo" });

      // Release held page 1 (returns already-current 31 IDs / hidden_count: 3) -> MUST stay 31 / Hidden (3), NEVER 30 / Hidden (4)!
      resolvePostClearPage1?.();
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(31);
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
      expect(screen.getByTestId("gallery-hidden-toggle")).not.toHaveTextContent(
        "Hidden (4)",
      );

      view.unmount();
      clearToasts();
    }

    // (b) Already-current Generated refresh + rejected corrective GET stays 3/3/3 (never 3/4/3)!
    {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: "gencurr-a.png",
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: "gencurr-b.png",
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: "gencurr-c.png",
        origin: "generated",
      });
      let serverItems = [uploadedA, generatedB, generatedC];
      let holdGeneratedRefresh = false;
      let resolveGeneratedRefresh: (() => void) | undefined;
      let rejectGeneratedCorrective = false;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            if (origin === "generated" && holdGeneratedRefresh) {
              holdGeneratedRefresh = false;
              await new Promise<void>((resolve) => {
                resolveGeneratedRefresh = resolve;
              });
              // Already-current snapshot reflecting BOTH Clear (2) and Hide A (1) = 3!
              return {
                hidden_count: 3,
                items: [],
                page: { has_more: false },
                rooms: [],
                total_count: 0,
              };
            }
            if (origin === "generated" && rejectGeneratedCorrective) {
              rejectGeneratedCorrective = false;
              return teamHubErrorResponse(
                500,
                "INTERNAL_ERROR",
                "Generated corrective GET failed",
              );
            }
            const filtered =
              origin === "generated"
                ? serverItems.filter((item) => item.origin === "generated")
                : serverItems;
            return {
              hidden_count: 3 - serverItems.length,
              items: filtered,
              page: { has_more: false },
              rooms:
                filtered.length > 0
                  ? [
                      {
                        id: "room-studio",
                        image_count: filtered.length,
                        name: "Shared Studio",
                      },
                    ]
                  : [],
              total_count: filtered.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          serverItems = [uploadedA];
          holdGeneratedRefresh = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            serverItems = serverItems.filter(
              (item) => item.document_version_id !== params.documentVersionId,
            );
            rejectGeneratedCorrective = true;
            return { hidden_count: 3 - serverItems.length };
          },
        );

      const { view } = renderGalleryInStrictMode(runtime);
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => expect(resolveGeneratedRefresh).toBeDefined());

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      const cardA = (await screen.findAllByTestId("gallery-card")).find(
        (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
      )!;
      fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
      await waitFor(() => {
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });

      resolveGeneratedRefresh?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      await waitFor(() => {
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });
      expect(screen.getByTestId("gallery-hidden-toggle")).not.toHaveTextContent(
        "Hidden (4)",
      );
      view.unmount();
      clearToasts();
    }
  });

  it("anchors Clear fallback counts from pre-Clear hidden baseline and reconciles pagination when 3 pre-existing hidden images accompany 3 unloaded generated items in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads30: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 30 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `base-up-${i + 1}.png`,
          origin: "uploaded",
        }),
    );
    const unloadedGen3: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 3 },
      (_, i) =>
        makeGalleryItem(i + 101, {
          filename: `base-gen-${i + 1}.png`,
          origin: "generated",
        }),
    );

    let clearCommitted = false;
    let resolveClearPost!: () => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        if (clearCommitted) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Authoritative post-Clear refresh failed",
          );
        }
        const origin = query.get("origin") ?? "generated";
        if (origin === "generated") {
          return {
            hidden_count: 3,
            items: unloadedGen3,
            page: { has_more: false },
            rooms: [
              { id: "room-studio", image_count: 3, name: "Shared Studio" },
            ],
            total_count: 3,
          };
        }
        return {
          hidden_count: 3,
          items: uploads30,
          page: { has_more: true, next_cursor: "off:30" },
          rooms: [
            { id: "room-studio", image_count: 33, name: "Shared Studio" },
          ],
          total_count: 33,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolveClearPost = resolve;
        });
        clearCommitted = true;
        return { hidden_count: 3 };
      });

    const { queryClient, view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearPost).toBeDefined());

    // Pre-commit refetch of both tabs BEFORE Clear commits!
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
        type: "all",
      });
    });

    resolveClearPost();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (6)",
      );
    });

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (6)",
      );
    });

    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const allData = queryClient
      .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      })
      .find(
        ([key]) =>
          key[tenantKeyLen] === "visible" && key[tenantKeyLen + 1] === "all",
      )?.[1];
    expect(allData?.pages[0]?.hidden_count).toBe(6);
    expect(allData?.pages[0]?.total_count).toBe(30);
    // Clear Generated never wipes All's next_cursor/has_more without server confirmation.
    expect(allData?.pages[0]?.page.has_more).toBe(true);

    view.unmount();
    clearToasts();
  });

  it("preserves unrelated room filter summaries (Other Room (7)) during room-scoped Clear when authoritative refresh rejects in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const studio33: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 33 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `roomclr-${i + 1}.png`,
          origin: "generated",
          room_id: "room-studio",
          room_name: "Shared Studio",
        }),
    );
    let cleared = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        if (cleared) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Authoritative room refresh failed",
          );
        }
        return {
          hidden_count: 0,
          items: studio33.slice(0, 30),
          page: { has_more: true, next_cursor: "off:30" },
          rooms: [
            { id: "room-studio", image_count: 33, name: "Shared Studio" },
            { id: "room-other", image_count: 7, name: "Other Room" },
          ],
          total_count: 33,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        cleared = true;
        return { hidden_count: 33 };
      });

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&room=room-studio",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (33)",
      );
    });

    // Cached room summary MUST drop Shared Studio and preserve Other Room (7)!
    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const cachedRoomData = queryClient
      .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      })
      .find(([key]) => key[tenantKeyLen + 2] === "room-studio")?.[1];
    expect(cachedRoomData?.pages[0]?.rooms).toEqual([
      { id: "room-other", image_count: 7, name: "Other Room" },
    ]);

    // Open the conversation filter combobox and assert Other Room (7) is visible!
    fireEvent.click(
      screen.getByRole("combobox", { name: "Filter by conversation" }),
    );
    expect(await screen.findByText("Other Room (7)")).toBeVisible();
    expect(screen.queryByText(/Shared Studio/)).not.toBeInTheDocument();

    view.unmount();
    clearToasts();
  });

  it("never resurrects ver-33 hidden by another client across partially loaded 70-image 2-page keyset (exact 59/59) and 33-image offset variants in StrictMode", async () => {
    // (a) 70-image 2-page keyset + Clear Generated + another client hides ver-33 + Hide A during held page 2 -> exact 59/59 (NO ver-33!)
    for (const correctiveOutcome of ["held", "rejected"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: `ks70-${correctiveOutcome}-a.png`,
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: `ks70-${correctiveOutcome}-b.png`,
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: `ks70-${correctiveOutcome}-c.png`,
        origin: "generated",
      });
      const otherUploads = Array.from({ length: 67 }, (_, index) =>
        makeGalleryItem(index + 4, {
          filename: `ks70-${correctiveOutcome}-${index + 4}.png`,
          origin: "uploaded",
        }),
      );
      const hidden = new Set<string>();
      let clearCommitted = false;
      let resolveClearPost: (() => void) | undefined;
      let holdKeysetPage2 = false;
      let resolveKeysetPage2: (() => void) | undefined;
      let holdCorrectiveGet = false;
      let resolveCorrectiveGet: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && cursor && holdKeysetPage2) {
              holdKeysetPage2 = false;
              await new Promise<void>((resolve) => {
                resolveKeysetPage2 = resolve;
              });
            }
            if (origin === "all" && !cursor && holdCorrectiveGet) {
              holdCorrectiveGet = false;
              if (correctiveOutcome === "rejected") {
                return teamHubErrorResponse(
                  500,
                  "INTERNAL_ERROR",
                  "Corrective GET rejected",
                );
              }
              await new Promise<void>((resolve) => {
                resolveCorrectiveGet = resolve;
              });
            }
            const pool = clearCommitted
              ? [uploadedA, ...otherUploads]
              : [uploadedA, generatedB, generatedC, ...otherUploads];
            const visible = pool.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
            let start = 0;
            if (cursor) {
              const idx = visible.findIndex(
                (item) =>
                  item.document_version_id === cursor.replace("after:", ""),
              );
              start = idx >= 0 ? idx + 1 : visible.length;
            }
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(hasMore
                  ? {
                      next_cursor: `after:${slice[slice.length - 1]!.document_version_id}`,
                    }
                  : {}),
              },
              rooms: [
                {
                  id: "room-studio",
                  image_count: visible.length,
                  name: "Shared Studio",
                },
              ],
              total_count: visible.length,
            };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            await new Promise<void>((resolve) => {
              resolveClearPost = resolve;
            });
            clearCommitted = true;
            hidden.add("ver-2");
            hidden.add("ver-3");
            hidden.add("ver-33");
            holdKeysetPage2 = true;
            return { hidden_count: 2 };
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            holdCorrectiveGet = true;
            return { hidden_count: hidden.size };
          },
        );

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(
        () => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(60);
        },
        { timeout: 5_000 },
      );

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => expect(resolveClearPost).toBeDefined(), {
        timeout: 5_000,
      });
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      resolveClearPost?.();
      await waitFor(() => expect(resolveKeysetPage2).toBeDefined(), {
        timeout: 5_000,
      });

      const cardA = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
      await screen.findByRole("button", { name: "Undo" });
      await waitFor(
        () => {
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        },
        { timeout: 5_000 },
      );

      resolveKeysetPage2?.();
      if (correctiveOutcome === "held") {
        await waitFor(() => expect(resolveCorrectiveGet).toBeDefined(), {
          timeout: 5_000,
        });
      } else {
        expect(
          await screen.findByTestId("gallery-refresh-error"),
        ).toBeVisible();
      }

      const actualIds = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(actualIds).toHaveLength(59);
      expect(actualIds).not.toContain("ver-33");
      expect(actualIds).not.toContain("ver-1");

      resolveCorrectiveGet?.();
      view.unmount();
      clearToasts();
    }

    // (b) 33-image offset variant + another client hides ver-33 + fresh ver-99 -> NEVER resurrects ver-33!
    for (const correctiveOutcome of ["held", "rejected"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: `off33-${correctiveOutcome}-a.png`,
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: `off33-${correctiveOutcome}-b.png`,
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: `off33-${correctiveOutcome}-c.png`,
        origin: "generated",
      });
      const otherUploads = Array.from({ length: 30 }, (_, index) =>
        makeGalleryItem(index + 4, {
          filename: `off33-${correctiveOutcome}-${index + 4}.png`,
          origin: "uploaded",
        }),
      );
      const freshUploadU99 = makeGalleryItem(99, {
        filename: `off33-${correctiveOutcome}-u99.png`,
        origin: "uploaded",
      });
      const hidden = new Set<string>();
      let clearCommitted = false;
      let resolveClearPost: (() => void) | undefined;
      let holdOffsetPage2 = false;
      let resolveOffsetPage2: (() => void) | undefined;
      let holdCorrectiveGet = false;
      let resolveCorrectiveGet: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && cursor && holdOffsetPage2) {
              holdOffsetPage2 = false;
              await new Promise<void>((resolve) => {
                resolveOffsetPage2 = resolve;
              });
            }
            if (origin === "all" && !cursor && holdCorrectiveGet) {
              holdCorrectiveGet = false;
              if (correctiveOutcome === "rejected") {
                return teamHubErrorResponse(
                  500,
                  "INTERNAL_ERROR",
                  "Corrective GET rejected",
                );
              }
              await new Promise<void>((resolve) => {
                resolveCorrectiveGet = resolve;
              });
            }
            const pool = clearCommitted
              ? [uploadedA, ...otherUploads, freshUploadU99]
              : [uploadedA, generatedB, generatedC, ...otherUploads];
            const visible = pool.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
            const start = cursor ? Number(cursor.replace("off:", "")) : 0;
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
              },
              rooms: [
                {
                  id: "room-studio",
                  image_count: visible.length,
                  name: "Shared Studio",
                },
              ],
              total_count: visible.length,
            };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            await new Promise<void>((resolve) => {
              resolveClearPost = resolve;
            });
            clearCommitted = true;
            hidden.add("ver-2");
            hidden.add("ver-3");
            hidden.add("ver-33");
            holdOffsetPage2 = true;
            return { hidden_count: 2 };
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            holdCorrectiveGet = true;
            return { hidden_count: hidden.size };
          },
        );

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(
        () => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
        },
        { timeout: 5_000 },
      );

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => expect(resolveClearPost).toBeDefined(), {
        timeout: 5_000,
      });
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      resolveClearPost?.();
      await waitFor(() => expect(resolveOffsetPage2).toBeDefined(), {
        timeout: 5_000,
      });

      const cardA = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
      await screen.findByRole("button", { name: "Undo" });
      await waitFor(
        () => {
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        },
        { timeout: 5_000 },
      );

      resolveOffsetPage2?.();
      if (correctiveOutcome === "held") {
        await waitFor(() => expect(resolveCorrectiveGet).toBeDefined(), {
          timeout: 5_000,
        });
      } else {
        expect(
          await screen.findByTestId("gallery-refresh-error"),
        ).toBeVisible();
      }

      const actualIds = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(actualIds).not.toContain("ver-33");
      expect(actualIds).not.toContain("ver-1");
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (4)",
      );

      if (correctiveOutcome === "held") {
        resolveCorrectiveGet?.();
        await waitFor(() => {
          const convergedIds = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(convergedIds).toHaveLength(30);
          expect(convergedIds).toContain("ver-99");
          expect(convergedIds).not.toContain("ver-33");
        });
      }

      view.unmount();
      clearToasts();
    }
  });

  it("invalidates stale pre-Restore inactive-tab hidden baselines so Restore All -> Clear Generated preserves Hidden (3), total_count=31, has_more=true, and Load More in StrictMode", async () => {
    for (const returnToAllDuringClear of [true, false] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploads31: TeamHubLibraryGalleryItem[] = Array.from(
        { length: 31 },
        (_, i) =>
          makeGalleryItem(i + 1, {
            filename: `p22-${String(returnToAllDuringClear)}-up-${i + 1}.png`,
            origin: "uploaded",
          }),
      );
      const generated3: TeamHubLibraryGalleryItem[] = Array.from(
        { length: 3 },
        (_, i) =>
          makeGalleryItem(i + 201, {
            filename: `p22-${String(returnToAllDuringClear)}-gen-${i + 1}.png`,
            origin: "generated",
          }),
      );
      const allItems = [...uploads31, ...generated3];
      const hidden = new Set<string>(
        generated3.map((item) => item.document_version_id),
      );
      let clearPostCommittedOnServer = false;
      let rejectPostClearRefresh = false;
      let resolveClearPost: (() => void) | undefined;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const hiddenOnly = query.get("hidden_only") === "true";
          const cursor = query.get("cursor");
          if (rejectPostClearRefresh) {
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Post-Clear refresh rejected",
            );
          }
          const pool = allItems.filter((item) =>
            hiddenOnly
              ? hidden.has(item.document_version_id)
              : !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
          );
          const start = cursor ? Number(cursor.replace("off:", "")) : 0;
          const slice = pool.slice(start, start + 30);
          const hasMore = start + 30 < pool.length;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
            },
            rooms:
              pool.length > 0
                ? [
                    {
                      id: "room-studio",
                      image_count: pool.length,
                      name: "Shared Studio",
                    },
                  ]
                : [],
            total_count: pool.length,
          };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          () => {
            const restoredCount = hidden.size;
            hidden.clear();
            return { restored_count: restoredCount };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            // Server commits Clear immediately, then holds HTTP response!
            for (const item of generated3) {
              hidden.add(item.document_version_id);
            }
            clearPostCommittedOnServer = true;
            await new Promise<void>((resolve) => {
              resolveClearPost = resolve;
            });
            rejectPostClearRefresh = true;
            return { hidden_count: 3 };
          },
        );

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      // 1. Load All with 31 uploads and 3 hidden generated images.
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
      expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

      // 2. Switch to Generated -> Restore All (All cache remains stale pre-Restore!).
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(
        await screen.findByTestId("gallery-hidden-toggle"),
      ).toHaveTextContent("Hidden (3)");
      fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
      expect(await screen.findByTestId("gallery-hidden-banner")).toBeVisible();
      fireEvent.click(await screen.findByTestId("gallery-restore-all-button"));
      await waitFor(() => {
        expect(
          screen.queryByTestId("gallery-hidden-banner"),
        ).not.toBeInTheDocument();
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(3);
      });

      // 3. Clear Generated (hold successful POST response).
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(clearPostCommittedOnServer).toBe(true);
        expect(resolveClearPost).toBeDefined();
      });

      if (returnToAllDuringClear) {
        // 4a. Return to All while Clear POST response is held -> receives already-current GET (31 / 3 / has_more=true).
        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(30);
          expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
            "Hidden (3)",
          );
        });
      }

      // 5. Release Clear POST while post-Clear refresh rejects!
      resolveClearPost?.();
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });
      if (!returnToAllDuringClear) {
        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(30);
        });
      }

      // MUST preserve Hidden (3), total_count=31, has_more=true, and Load More visible (never Hidden (6) / 28 / false)!
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
      expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();
      const tenantKeyLen =
        libraryGalleryTenantQueryKey("tenant-northstar").length;
      const allData = queryClient
        .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
          queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
        })
        .find(
          ([key]) =>
            key[tenantKeyLen] === "visible" && key[tenantKeyLen + 1] === "all",
        )?.[1];
      expect(allData?.pages[0]?.hidden_count).toBe(3);
      expect(allData?.pages[0]?.total_count).toBe(31);
      expect(allData?.pages[0]?.page.has_more).toBe(true);

      view.unmount();
      clearToasts();
    }
  });

  it("preserves committed Hide delta (3/3/3) when a stale single-page Generated refresh resolves at hidden_count=2 and corrective GET rejects in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploadedA = makeGalleryItem(1, {
      filename: "genstale-a.png",
      origin: "uploaded",
    });
    const generatedB = makeGalleryItem(2, {
      filename: "genstale-b.png",
      origin: "generated",
    });
    const generatedC = makeGalleryItem(3, {
      filename: "genstale-c.png",
      origin: "generated",
    });
    let serverItems = [uploadedA, generatedB, generatedC];
    let holdGeneratedRefresh = false;
    let resolveGeneratedRefresh: (() => void) | undefined;
    let rejectGeneratedCorrective = false;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          if (origin === "generated" && holdGeneratedRefresh) {
            holdGeneratedRefresh = false;
            await new Promise<void>((resolve) => {
              resolveGeneratedRefresh = resolve;
            });
            // STALE pre-Hide snapshot reflecting ONLY Clear (2), missing Hide A!
            return {
              hidden_count: 2,
              items: [],
              page: { has_more: false },
              rooms: [],
              total_count: 0,
            };
          }
          if (origin === "generated" && rejectGeneratedCorrective) {
            rejectGeneratedCorrective = false;
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Generated corrective GET failed",
            );
          }
          const filtered =
            origin === "generated"
              ? serverItems.filter((item) => item.origin === "generated")
              : serverItems;
          return {
            hidden_count: 3 - serverItems.length,
            items: filtered,
            page: { has_more: false },
            rooms:
              filtered.length > 0
                ? [
                    {
                      id: "room-studio",
                      image_count: filtered.length,
                      name: "Shared Studio",
                    },
                  ]
                : [],
            total_count: filtered.length,
          };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        serverItems = [uploadedA];
        holdGeneratedRefresh = true;
        return { hidden_count: 2 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          serverItems = serverItems.filter(
            (item) => item.document_version_id !== params.documentVersionId,
          );
          rejectGeneratedCorrective = true;
          return { hidden_count: 3 - serverItems.length };
        },
      );

    const { view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveGeneratedRefresh).toBeDefined());

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });

    resolveGeneratedRefresh?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });
    expect(3 - serverItems.length).toBe(3);

    view.unmount();
    clearToasts();
  });

  it("reconciles overlapping page-1 Hide A and page-2 Hide ver-33 to exact 30 total / Hidden (4) across all offset/keyset x held/rejected combinations in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      for (const correctiveOutcome of ["held", "rejected"] as const) {
        const runtime = createTestTeamHubRuntime();
        const uploadedA = makeGalleryItem(1, {
          filename: `ovl-${paginationMode}-${correctiveOutcome}-a.png`,
          origin: "uploaded",
        });
        const generatedB = makeGalleryItem(2, {
          filename: `ovl-${paginationMode}-${correctiveOutcome}-b.png`,
          origin: "generated",
        });
        const generatedC = makeGalleryItem(3, {
          filename: `ovl-${paginationMode}-${correctiveOutcome}-c.png`,
          origin: "generated",
        });
        const otherUploads = Array.from({ length: 30 }, (_, index) =>
          makeGalleryItem(index + 4, {
            filename: `ovl-${paginationMode}-${correctiveOutcome}-${index + 4}.png`,
            origin: "uploaded",
          }),
        );
        const freshUploadU99 = makeGalleryItem(99, {
          filename: `ovl-${paginationMode}-${correctiveOutcome}-u99.png`,
          origin: "uploaded",
        });
        const hidden = new Set<string>();
        let clearCommitted = false;
        let holdPostClearPage2 = false;
        let resolvePostClearPage2: (() => void) | undefined;
        let holdCorrectiveGet = false;
        let resolveCorrectiveGet: (() => void) | undefined;

        runtime.server
          .on(
            "GET",
            "/v0/tenants/{tenantId}/library/gallery",
            async ({ query }) => {
              const origin = query.get("origin") ?? "generated";
              const cursor = query.get("cursor");
              if (origin === "all" && cursor && holdPostClearPage2) {
                holdPostClearPage2 = false;
                await new Promise<void>((resolve) => {
                  resolvePostClearPage2 = resolve;
                });
              }
              if (origin === "all" && !cursor && holdCorrectiveGet) {
                holdCorrectiveGet = false;
                if (correctiveOutcome === "rejected") {
                  return teamHubErrorResponse(
                    500,
                    "INTERNAL_ERROR",
                    "Corrective GET rejected",
                  );
                }
                await new Promise<void>((resolve) => {
                  resolveCorrectiveGet = resolve;
                });
              }
              const pool = clearCommitted
                ? [uploadedA, ...otherUploads, freshUploadU99]
                : [uploadedA, generatedB, generatedC, ...otherUploads];
              const visible = pool.filter(
                (item) =>
                  !hidden.has(item.document_version_id) &&
                  (origin === "all" || item.origin === origin),
              );
              let start = 0;
              if (cursor) {
                if (paginationMode === "offset") {
                  start = Number(cursor.replace("off:", ""));
                } else {
                  const idx = visible.findIndex(
                    (item) =>
                      item.document_version_id === cursor.replace("after:", ""),
                  );
                  start = idx >= 0 ? idx + 1 : visible.length;
                }
              }
              const slice = visible.slice(start, start + 30);
              const hasMore = start + 30 < visible.length;
              const nextCursor = hasMore
                ? paginationMode === "offset"
                  ? `off:${start + 30}`
                  : `after:${slice[slice.length - 1]!.document_version_id}`
                : undefined;
              return {
                hidden_count: hidden.size,
                items: slice,
                page: {
                  has_more: hasMore,
                  ...(nextCursor ? { next_cursor: nextCursor } : {}),
                },
                rooms: [
                  {
                    id: "room-studio",
                    image_count: visible.length,
                    name: "Shared Studio",
                  },
                ],
                total_count: visible.length,
              };
            },
          )
          .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
            clearCommitted = true;
            hidden.add("ver-2");
            hidden.add("ver-3");
            holdPostClearPage2 = true;
            return { hidden_count: 2 };
          })
          .on(
            "DELETE",
            "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
            ({ params }) => {
              hidden.add(params.documentVersionId!);
              holdCorrectiveGet = true;
              return { hidden_count: hidden.size };
            },
          );

        const { queryClient, view } = renderGalleryInStrictMode(
          runtime,
          "/t/tenant-northstar/library?tab=gallery&origin=all",
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
        });

        fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: /Clear gallery/i }),
        );

        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => expect(resolvePostClearPage2).toBeDefined());

        // Settle BOTH page-1 Hide A (ver-1) AND page-2 Hide ver-33 while page 2 is held!
        // Wait for BOTH mutations to settle completely (`isMutating === 0` + reconcile registered)
        // before releasing page 2 so loaded CI runners never race ahead of hideMutation.onSuccess.
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
        await waitFor(() => {
          expect(hidden.has("ver-1")).toBe(true);
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        });

        const card33 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-33",
          )!;
        fireEvent.click(within(card33).getByTestId("gallery-card-hide"));
        await waitFor(() => {
          expect(hidden.has("ver-33")).toBe(true);
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        });

        resolvePostClearPage2?.();
        if (correctiveOutcome === "held") {
          await waitFor(() => expect(resolveCorrectiveGet).toBeDefined());
        } else {
          expect(
            await screen.findByTestId("gallery-refresh-error"),
          ).toBeVisible();
        }

        // Exact 30 total / Hidden (4) across ALL 4 combinations (never 29 / 5)!
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (4)",
        );
        const tenantKeyLen =
          libraryGalleryTenantQueryKey("tenant-northstar").length;
        const allData = queryClient
          .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
            queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
          })
          .find(
            ([key]) =>
              key[tenantKeyLen] === "visible" &&
              key[tenantKeyLen + 1] === "all",
          )?.[1];
        expect(allData?.pages[0]?.total_count).toBe(30);
        expect(allData?.pages[0]?.hidden_count).toBe(4);
        if (paginationMode === "keyset") {
          const expected30 = [
            ...otherUploads
              .filter((item) => item.document_version_id !== "ver-33")
              .map((item) => item.document_version_id),
            "ver-99",
          ];
          const actualIds = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(actualIds).toHaveLength(30);
          expect([...actualIds].sort()).toEqual([...expected30].sort());
        }

        resolveCorrectiveGet?.();
        view.unmount();
        clearToasts();
      }
    }
  });

  it("dismisses Undo immediately on a second Clear All after Clear All -> Restore All -> Hide without unmounting in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "undo-cycle-1.png", origin: "uploaded" }),
      makeGalleryItem(2, { filename: "undo-cycle-2.png", origin: "uploaded" }),
    ];
    const hidden = new Set<string>();

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const hiddenOnly = query.get("hidden_only") === "true";
        const pool = items.filter((item) =>
          hiddenOnly
            ? hidden.has(item.document_version_id)
            : !hidden.has(item.document_version_id),
        );
        return {
          hidden_count: hidden.size,
          items: pool,
          page: { has_more: false },
          rooms:
            pool.length > 0
              ? [
                  {
                    id: "room-studio",
                    image_count: pool.length,
                    name: "Shared Studio",
                  },
                ]
              : [],
          total_count: pool.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        let cleared = 0;
        for (const item of items) {
          if (!hidden.has(item.document_version_id)) {
            hidden.add(item.document_version_id);
            cleared += 1;
          }
        }
        return { hidden_count: cleared };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/restore-all", () => {
        const restored = hidden.size;
        hidden.clear();
        return { restored_count: restored };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden.add(params.documentVersionId!);
          return { hidden_count: hidden.size };
        },
      );

    const { view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // 1. First Clear All
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (2)",
      );
    });

    // 2. Restore All (resets clearCommits.length to 0!)
    fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
    expect(await screen.findByTestId("gallery-hidden-banner")).toBeVisible();
    fireEvent.click(await screen.findByTestId("gallery-restore-all-button"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("gallery-hidden-banner"),
      ).not.toBeInTheDocument();
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });

    // 3. Hide one image -> Undo button appears
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeVisible();

    // 4. Second Clear All without unmounting -> Undo MUST dismiss immediately!
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog2).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Undo" }),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (2)",
      );
    });

    view.unmount();
    clearToasts();
  });

  it("blocks late canceled and GC-evicted search GET responses from repopulating active Clear tracking hashes (0 orphans) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolvePendingClear!: () => void;
    const heldSearchResolvers: Array<() => void> = [];

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const q = query.get("q") ?? "initial";
          if (q.startsWith("late-") && q !== "late-80") {
            await new Promise<void>((resolve) => {
              heldSearchResolvers.push(resolve);
            });
          }
          return {
            hidden_count: 0,
            items: [makeGalleryItem(1, { filename: `search-${q}.png` })],
            page: { has_more: false },
            rooms: [
              { id: "room-studio", image_count: 1, name: "Shared Studio" },
            ],
            total_count: 1,
          };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolvePendingClear = resolve;
        });
        return { hidden_count: 1 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        () => ({ hidden_count: 1 }),
      );

    const { queryClient, router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery",
      "tenant-northstar",
      { gcTime: 1_000 },
    );

    // 1. Hold Clear POST.
    fireEvent.click(await screen.findByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolvePendingClear).toBeDefined());

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      // 2. Start 79 held search GETs (late-1..late-79), then complete search 80 (late-80).
      for (let i = 1; i <= 80; i += 1) {
        await act(async () => {
          await router.navigate(
            `/t/tenant-northstar/library?tab=gallery&q=late-${i}`,
          );
          await Promise.resolve();
        });
      }
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(1);
          await Promise.resolve();
        });
      }
      expect(heldSearchResolvers.length).toBeGreaterThanOrEqual(79);

      // 3. Hide search 80's image -> cancels the 79 outstanding search queries.
      const hideBtn = screen.getByTestId("gallery-card-hide");
      fireEvent.click(hideBtn);
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(1);
          await Promise.resolve();
        });
      }

      // 4. Advance 2,000 ms (gcTime=1,000) -> all 79 inactive search queries are evicted.
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      const cachedAfterEviction = queryClient.getQueryCache().findAll({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      });
      expect(cachedAfterEviction).toHaveLength(1);
      expect(getGalleryActiveClearRefetchHashCountForTest(queryClient)).toBe(1);

      // 5. Release all 79 canceled transport responses -> MUST register 0 orphaned hashes!
      for (const resolve of heldSearchResolvers) {
        resolve();
      }
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(
        queryClient.getQueryCache().findAll({
          queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
        }),
      ).toHaveLength(1);
      expect(getGalleryActiveClearRefetchHashCountForTest(queryClient)).toBe(1);

      resolvePendingClear();
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(getGalleryActiveClearRefetchHashCountForTest(queryClient)).toBe(0);

      view.unmount();
      clearToasts();
      expect(getGalleryCoordinatorCountForTest(queryClient)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains unresolved reconciliation across failed offset corrective GET so subsequent Hide recovers exact 29/29 including ver-99 (or keeps Retry reachable on failure) in StrictMode", async () => {
    for (const subsequentNetworkState of [
      "recovers",
      "stays-failing",
    ] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: `p21-${subsequentNetworkState}-a.png`,
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: `p21-${subsequentNetworkState}-b.png`,
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: `p21-${subsequentNetworkState}-c.png`,
        origin: "generated",
      });
      const otherUploads = Array.from({ length: 30 }, (_, index) =>
        makeGalleryItem(index + 4, {
          filename: `p21-${subsequentNetworkState}-${index + 4}.png`,
          origin: "uploaded",
        }),
      );
      const freshUploadU99 = makeGalleryItem(99, {
        filename: `p21-${subsequentNetworkState}-u99.png`,
        origin: "uploaded",
      });

      const hidden = new Set<string>();
      let clearCommitted = false;
      let holdOffsetPage2 = false;
      let resolveOffsetPage2: (() => void) | undefined;
      let rejectAllGets = false;
      let postSecondHideAllGets = 0;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && cursor && holdOffsetPage2) {
              holdOffsetPage2 = false;
              await new Promise<void>((resolve) => {
                resolveOffsetPage2 = resolve;
              });
            }
            if (origin === "all" && !cursor && hidden.has("ver-4")) {
              postSecondHideAllGets += 1;
            }
            if (origin === "all" && rejectAllGets) {
              return teamHubErrorResponse(
                500,
                "INTERNAL_ERROR",
                "Corrective All GET rejected",
              );
            }
            const pool = clearCommitted
              ? [uploadedA, ...otherUploads, freshUploadU99]
              : [uploadedA, generatedB, generatedC, ...otherUploads];
            const visible = pool.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
            const start = cursor ? Number(cursor.replace("off:", "")) : 0;
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
              },
              rooms: [
                {
                  id: "room-studio",
                  image_count: visible.length,
                  name: "Shared Studio",
                },
              ],
              total_count: visible.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          clearCommitted = true;
          hidden.add("ver-2");
          hidden.add("ver-3");
          hidden.add("ver-33");
          holdOffsetPage2 = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            if (params.documentVersionId === "ver-1") {
              rejectAllGets = true;
            } else if (
              params.documentVersionId === "ver-4" &&
              subsequentNetworkState === "recovers"
            ) {
              rejectAllGets = false;
            }
            return { hidden_count: hidden.size };
          },
        );

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
      });

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveOffsetPage2).toBeDefined());

      // 1. Hide ver-1 while offset page 2 is held -> corrective GET rejects (Retry visible, ver-99 missing).
      const card1 = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
      await waitFor(() => {
        expect(hidden.has("ver-1")).toBe(true);
        expect(
          queryClient.isMutating({
            predicate: (m) =>
              Array.isArray(m.options.mutationKey) &&
              m.options.mutationKey.includes("hide"),
          }),
        ).toBe(0);
        expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
      });

      resolveOffsetPage2?.();
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
      expect(
        screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id")),
      ).not.toContain("ver-99");

      // 2. Subsequent Hide ver-4 on All MUST still invalidate All (never hiding recovery!).
      const card4 = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-4")!;
      fireEvent.click(within(card4).getByTestId("gallery-card-hide"));

      if (subsequentNetworkState === "recovers") {
        await waitFor(() => {
          expect(postSecondHideAllGets).toBeGreaterThanOrEqual(1);
          const ids = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(ids).toHaveLength(29);
          expect(ids).toContain("ver-99");
          expect(ids).not.toContain("ver-33");
          expect(ids).not.toContain("ver-1");
          expect(ids).not.toContain("ver-4");
        });
      } else {
        await waitFor(() => {
          expect(postSecondHideAllGets).toBeGreaterThanOrEqual(1);
          expect(screen.getByTestId("gallery-refresh-error")).toBeVisible();
        });
        expect(
          within(screen.getByTestId("gallery-refresh-error")).getByRole(
            "button",
            { name: /Retry/i },
          ),
        ).toBeVisible();
      }

      view.unmount();
      clearToasts();
    }
  });

  it("preserves session-scoped Restore epoch across full gallery unmount/remount coordinator eviction so Clear Generated never swallows upload 31 in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads31: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 31 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `p22-remount-up-${i + 1}.png`,
          origin: "uploaded",
        }),
    );
    const generated3: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 3 },
      (_, i) =>
        makeGalleryItem(i + 301, {
          filename: `p22-remount-gen-${i + 1}.png`,
          origin: "generated",
        }),
    );
    const allItems = [...uploads31, ...generated3];
    const hidden = new Set<string>(
      generated3.map((item) => item.document_version_id),
    );
    let rejectPostClearRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const hiddenOnly = query.get("hidden_only") === "true";
        const cursor = query.get("cursor");
        if (rejectPostClearRefresh) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Post-Clear refresh rejected",
          );
        }
        const pool = allItems.filter((item) =>
          hiddenOnly
            ? hidden.has(item.document_version_id)
            : !hidden.has(item.document_version_id) &&
              (origin === "all" || item.origin === origin),
        );
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = pool.slice(start, start + 30);
        const hasMore = start + 30 < pool.length;
        return {
          hidden_count: hidden.size,
          items: slice,
          page: {
            has_more: hasMore,
            ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
          },
          rooms: [
            {
              id: "room-studio",
              image_count: pool.length,
              name: "Shared Studio",
            },
          ],
          total_count: pool.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/restore-all", () => {
        const restored = hidden.size;
        hidden.clear();
        return { restored_count: restored };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        for (const item of generated3) {
          hidden.add(item.document_version_id);
        }
        rejectPostClearRefresh = true;
        return { hidden_count: 3 };
      });

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const mountAt = (url: string) => {
      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: [url] },
      );
      return render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
    };

    // 1. Load All (31 uploads + 3 hidden generated), switch to Generated, Restore All.
    const view1 = mountAt("/t/tenant-northstar/library?tab=gallery&origin=all");
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(
      await screen.findByTestId("gallery-hidden-toggle"),
    ).toHaveTextContent("Hidden (3)");
    fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
    expect(await screen.findByTestId("gallery-hidden-banner")).toBeVisible();
    fireEvent.click(await screen.findByTestId("gallery-restore-all-button"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("gallery-hidden-banner"),
      ).not.toBeInTheDocument();
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(3);
    });

    // 2. Navigate away / unmount Gallery completely so coordinator evicts to 0!
    view1.unmount();
    expect(getGalleryCoordinatorCountForTest(queryClient)).toBe(0);

    // 3. Remount on Generated and run Clear Generated (refresh rejects), then return to All.
    const view2 = mountAt("/t/tenant-northstar/library?tab=gallery");
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    expect(screen.getAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (3)",
    );
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const allData = queryClient
      .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      })
      .find(
        ([key]) =>
          key[tenantKeyLen] === "visible" && key[tenantKeyLen + 1] === "all",
      )?.[1];
    expect(allData?.pages[0]?.hidden_count).toBe(3);
    expect(allData?.pages[0]?.total_count).toBe(31);
    expect(allData?.pages[0]?.page.has_more).toBe(true);

    // Once network recovers, Load More loads upload 31!
    rejectPostClearRefresh = false;
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(31);
    });

    view2.unmount();
    clearToasts();
  });

  it("does not promote uncommitted page-1 fetch epoch when page 2 rejects after Restore All so Clear Generated keeps upload 61 reachable in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads61: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 61 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `p23-up-${i + 1}.png`,
          origin: "uploaded",
        }),
    );
    const generated3: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 3 },
      (_, i) =>
        makeGalleryItem(i + 401, {
          filename: `p23-gen-${i + 1}.png`,
          origin: "generated",
        }),
    );
    const allItems = [...uploads61, ...generated3];
    const hidden = new Set<string>(
      generated3.map((item) => item.document_version_id),
    );
    let rejectAllPage2 = false;
    let rejectPostClearRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const hiddenOnly = query.get("hidden_only") === "true";
        const cursor = query.get("cursor");
        if (rejectPostClearRefresh) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Post-Clear refresh rejected",
          );
        }
        if (!hiddenOnly && origin === "all" && cursor && rejectAllPage2) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Post-Restore page 2 rejected",
          );
        }
        const pool = allItems.filter((item) =>
          hiddenOnly
            ? hidden.has(item.document_version_id)
            : !hidden.has(item.document_version_id) &&
              (origin === "all" || item.origin === origin),
        );
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = pool.slice(start, start + 30);
        const hasMore = start + 30 < pool.length;
        return {
          hidden_count: hidden.size,
          items: slice,
          page: {
            has_more: hasMore,
            ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
          },
          rooms: [
            {
              id: "room-studio",
              image_count: pool.length,
              name: "Shared Studio",
            },
          ],
          total_count: pool.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/restore-all", () => {
        const restored = hidden.size;
        hidden.clear();
        rejectAllPage2 = true;
        return { restored_count: restored };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        for (const item of generated3) {
          hidden.add(item.document_version_id);
        }
        rejectPostClearRefresh = true;
        return { hidden_count: 3 };
      });

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    // 1. Load 2 pages of 61 uploads (60 loaded, has_more=true for upload 61) + 3 hidden generated.
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(60);
    });
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

    // 2. Switch to Generated -> Restore All.
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(
      await screen.findByTestId("gallery-hidden-toggle"),
    ).toHaveTextContent("Hidden (3)");
    fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
    expect(await screen.findByTestId("gallery-hidden-banner")).toBeVisible();
    fireEvent.click(await screen.findByTestId("gallery-restore-all-button"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("gallery-hidden-banner"),
      ).not.toBeInTheDocument();
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(3);
    });

    // 3. Revisit All where page 1 succeeds and page 2 rejects (TanStack Query keeps pre-Restore cached pages!).
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();

    // 4. Return to Generated and Clear Generated (refresh rejects), then return to All.
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    expect(screen.getAllByTestId("gallery-card")).toHaveLength(60);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (3)",
    );
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const allData = queryClient
      .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      })
      .find(
        ([key]) =>
          key[tenantKeyLen] === "visible" && key[tenantKeyLen + 1] === "all",
      )?.[1];
    expect(allData?.pages[0]?.hidden_count).toBe(3);
    expect(allData?.pages[0]?.total_count).toBe(61);
    expect(allData?.pages[1]?.page.has_more).toBe(true);
    expect(allData?.pages[1]?.page.next_cursor).toBe("off:60");

    // Once network recovers, Load More reaches upload 61!
    rejectAllPage2 = false;
    rejectPostClearRefresh = false;
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(61);
    });

    view.unmount();
    clearToasts();
  });

  it("never borrows stale inactive-search hidden counts during Clear Generated so unfiltered All preserves 31/31/true and loads upload 31 in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads31: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 31 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `p24-up-${i + 1}.png`,
          origin: "uploaded",
        }),
    );
    const generated31: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 31 },
      (_, i) =>
        makeGalleryItem(i + 501, {
          filename: `p24-gen-${i + 1}.png`,
          origin: "generated",
        }),
    );
    const allItems = [...uploads31, ...generated31];
    const hidden = new Set<string>(
      generated31.map((item) => item.document_version_id),
    );
    let resolveClearPost: (() => void) | undefined;
    let rejectPostClearRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const cursor = query.get("cursor");
        if (rejectPostClearRefresh) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Post-Clear refresh rejected",
          );
        }
        const pool = allItems.filter(
          (item) =>
            !hidden.has(item.document_version_id) &&
            (origin === "all" || item.origin === origin),
        );
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = pool.slice(start, start + 30);
        const hasMore = start + 30 < pool.length;
        return {
          hidden_count: hidden.size,
          items: slice,
          page: {
            has_more: hasMore,
            ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
          },
          rooms: [
            {
              id: "room-studio",
              image_count: pool.length,
              name: "Shared Studio",
            },
          ],
          total_count: pool.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        for (const item of generated31) {
          hidden.add(item.document_version_id);
        }
        await new Promise<void>((resolve) => {
          resolveClearPost = resolve;
        });
        rejectPostClearRefresh = true;
        return { hidden_count: 31 };
      });

    // 1. Cache an All search with 31 hidden generated + 31 visible uploads.
    const { queryClient, router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all&q=stale-search",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );

    // 2. Another client restores those 31 generated images on the server!
    hidden.clear();

    // 3. Navigate to Generated (fetches hidden_count=0) and start Clear Generated (hold POST).
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library?tab=gallery");
    });
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    await waitFor(() => {
      expect(
        screen.queryByTestId("gallery-hidden-toggle"),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearPost).toBeDefined());

    // 4. Open unfiltered All for the first time while Clear POST is held (receives already-current 31/31/true).
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(30);
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (31)",
      );
    });

    // 5. Release Clear POST while post-Clear refresh rejects -> MUST stay 31/31/true (NEVER 62/0/false)!
    resolveClearPost?.();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const unfilteredAllData = queryClient
      .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
        queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
      })
      .find(
        ([key]) =>
          key[tenantKeyLen] === "visible" &&
          key[tenantKeyLen + 1] === "all" &&
          !key[tenantKeyLen + 3],
      )?.[1];
    expect(unfilteredAllData?.pages[0]?.hidden_count).toBe(31);
    expect(unfilteredAllData?.pages[0]?.total_count).toBe(31);
    expect(unfilteredAllData?.pages[0]?.page.has_more).toBe(true);

    // Once network recovers, Load More loads upload 31!
    rejectPostClearRefresh = false;
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(31);
    });

    view.unmount();
    clearToasts();
  });

  it("derives post-Hide hidden_count floor strictly from the active source query so a stale inactive search never contaminates Generated (3/3/3, never 3/6/3) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploadedA = makeGalleryItem(1, {
      filename: "p31-a.png",
      origin: "uploaded",
    });
    const generatedB = makeGalleryItem(2, {
      filename: "p31-b.png",
      origin: "generated",
    });
    const generatedC = makeGalleryItem(3, {
      filename: "p31-c.png",
      origin: "generated",
    });
    let serverItems = [uploadedA, generatedB, generatedC];
    let staleSearchActive = true;
    let holdGeneratedRefresh = false;
    let resolveGeneratedRefresh: (() => void) | undefined;
    let rejectGeneratedCorrective = false;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const q = query.get("q");
          if (q === "older-stale" && staleSearchActive) {
            // Older inactive search cached before another client restored items: hidden_count=5, includes ver-1!
            return {
              hidden_count: 5,
              items: [uploadedA],
              page: { has_more: false },
              rooms: [
                { id: "room-studio", image_count: 1, name: "Shared Studio" },
              ],
              total_count: 1,
            };
          }
          if (origin === "generated" && holdGeneratedRefresh) {
            holdGeneratedRefresh = false;
            await new Promise<void>((resolve) => {
              resolveGeneratedRefresh = resolve;
            });
            // Already-current Generated snapshot: hidden_count=3!
            return {
              hidden_count: 3,
              items: [],
              page: { has_more: false },
              rooms: [],
              total_count: 0,
            };
          }
          if (origin === "generated" && rejectGeneratedCorrective) {
            rejectGeneratedCorrective = false;
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Generated corrective GET rejected",
            );
          }
          const filtered =
            origin === "generated"
              ? serverItems.filter((item) => item.origin === "generated")
              : serverItems;
          return {
            hidden_count: 3 - serverItems.length,
            items: filtered,
            page: { has_more: false },
            rooms:
              filtered.length > 0
                ? [
                    {
                      id: "room-studio",
                      image_count: filtered.length,
                      name: "Shared Studio",
                    },
                  ]
                : [],
            total_count: filtered.length,
          };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        serverItems = [uploadedA];
        holdGeneratedRefresh = true;
        return { hidden_count: 2 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          serverItems = serverItems.filter(
            (item) => item.document_version_id !== params.documentVersionId,
          );
          rejectGeneratedCorrective = true;
          return { hidden_count: 3 - serverItems.length };
        },
      );

    // 1. Retain a stale inactive search cache with hidden_count=5 and ver-1.
    const { router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all&q=older-stale",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (5)",
    );
    staleSearchActive = false;

    // 2. Navigate to Generated -> Clear Generated (hold already-current refresh at hidden_count=3).
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library?tab=gallery");
    });
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveGeneratedRefresh).toBeDefined());

    // 3. Switch to unfiltered All (hidden_count=2) and Hide uploaded ver-1 (All -> 3; stale inactive search -> 6).
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    const cardA = (await screen.findAllByTestId("gallery-card")).find(
      (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
    )!;
    fireEvent.click(within(cardA).getByTestId("gallery-card-hide"));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });

    // 4. Release already-current Generated refresh & reject corrective GET -> exact 3/3/3 (NEVER 3/6/3)!
    resolveGeneratedRefresh?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (3)",
      );
    });
    expect(screen.getByTestId("gallery-hidden-toggle")).not.toHaveTextContent(
      "Hidden (6)",
    );
    expect(3 - serverItems.length).toBe(3);

    view.unmount();
    clearToasts();
  });

  it("reconciles frozen pre-Hide page-2 snapshots delivered after overlapping page-1 Hide A and page-2 Hide ver-33 to exact 30/4 across all offset/keyset x held/rejected combinations in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      for (const correctiveOutcome of ["held", "rejected"] as const) {
        const runtime = createTestTeamHubRuntime();
        const uploadedA = makeGalleryItem(1, {
          filename: `frz-${paginationMode}-${correctiveOutcome}-a.png`,
          origin: "uploaded",
        });
        const generatedB = makeGalleryItem(2, {
          filename: `frz-${paginationMode}-${correctiveOutcome}-b.png`,
          origin: "generated",
        });
        const generatedC = makeGalleryItem(3, {
          filename: `frz-${paginationMode}-${correctiveOutcome}-c.png`,
          origin: "generated",
        });
        const otherUploads = Array.from({ length: 30 }, (_, index) =>
          makeGalleryItem(index + 4, {
            filename: `frz-${paginationMode}-${correctiveOutcome}-${index + 4}.png`,
            origin: "uploaded",
          }),
        );
        const freshUploadU99 = makeGalleryItem(99, {
          filename: `frz-${paginationMode}-${correctiveOutcome}-u99.png`,
          origin: "uploaded",
        });
        const hidden = new Set<string>();
        let clearCommitted = false;
        let holdFrozenPage2 = false;
        let resolveFrozenPage2: (() => void) | undefined;
        let holdCorrectiveGet = false;
        let resolveCorrectiveGet: (() => void) | undefined;

        const buildPageResponse = (origin: string, cursor: string | null) => {
          const pool = clearCommitted
            ? [uploadedA, ...otherUploads, freshUploadU99]
            : [uploadedA, generatedB, generatedC, ...otherUploads];
          const visible = pool.filter(
            (item) =>
              !hidden.has(item.document_version_id) &&
              (origin === "all" || item.origin === origin),
          );
          let start = 0;
          if (cursor) {
            if (paginationMode === "offset") {
              start = Number(cursor.replace("off:", ""));
            } else {
              const idx = visible.findIndex(
                (item) =>
                  item.document_version_id === cursor.replace("after:", ""),
              );
              start = idx >= 0 ? idx + 1 : visible.length;
            }
          }
          const slice = visible.slice(start, start + 30);
          const hasMore = start + 30 < visible.length;
          const nextCursor = hasMore
            ? paginationMode === "offset"
              ? `off:${start + 30}`
              : `after:${slice[slice.length - 1]!.document_version_id}`
            : undefined;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(nextCursor ? { next_cursor: nextCursor } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: visible.length,
                name: "Shared Studio",
              },
            ],
            total_count: visible.length,
          };
        };

        runtime.server
          .on(
            "GET",
            "/v0/tenants/{tenantId}/library/gallery",
            async ({ query }) => {
              const origin = query.get("origin") ?? "generated";
              const cursor = query.get("cursor");
              if (origin === "all" && cursor && holdFrozenPage2) {
                holdFrozenPage2 = false;
                // Freeze server response BEFORE both overlapping Hides commit (32 total, 2 hidden, includes ver-33)!
                const frozenPreHideSnapshot = buildPageResponse(origin, cursor);
                await new Promise<void>((resolve) => {
                  resolveFrozenPage2 = resolve;
                });
                return frozenPreHideSnapshot;
              }
              if (origin === "all" && !cursor && holdCorrectiveGet) {
                holdCorrectiveGet = false;
                if (correctiveOutcome === "rejected") {
                  return teamHubErrorResponse(
                    500,
                    "INTERNAL_ERROR",
                    "Corrective GET rejected",
                  );
                }
                await new Promise<void>((resolve) => {
                  resolveCorrectiveGet = resolve;
                });
              }
              return buildPageResponse(origin, cursor);
            },
          )
          .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
            clearCommitted = true;
            hidden.add("ver-2");
            hidden.add("ver-3");
            holdFrozenPage2 = true;
            return { hidden_count: 2 };
          })
          .on(
            "DELETE",
            "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
            ({ params }) => {
              hidden.add(params.documentVersionId!);
              holdCorrectiveGet = true;
              return { hidden_count: hidden.size };
            },
          );

        const { queryClient, view } = renderGalleryInStrictMode(
          runtime,
          "/t/tenant-northstar/library?tab=gallery&origin=all",
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
        });

        fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: /Clear gallery/i }),
        );

        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => expect(resolveFrozenPage2).toBeDefined());

        // Settle BOTH overlapping Hides (ver-1 on page 1 + ver-33 on page 2) while frozen page 2 is held!
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
        await waitFor(() => {
          expect(hidden.has("ver-1")).toBe(true);
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        });

        const card33 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-33",
          )!;
        fireEvent.click(within(card33).getByTestId("gallery-card-hide"));
        await waitFor(() => {
          expect(hidden.has("ver-33")).toBe(true);
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        });

        // Deliver frozen pre-Hide page 2 -> MUST reconcile to exact 30/4 (NEVER 31/4)!
        resolveFrozenPage2?.();
        if (correctiveOutcome === "held") {
          await waitFor(() => expect(resolveCorrectiveGet).toBeDefined());
        } else {
          expect(
            await screen.findByTestId("gallery-refresh-error"),
          ).toBeVisible();
        }

        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (4)",
        );
        const tenantKeyLen =
          libraryGalleryTenantQueryKey("tenant-northstar").length;
        const allData = queryClient
          .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
            queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
          })
          .find(
            ([key]) =>
              key[tenantKeyLen] === "visible" &&
              key[tenantKeyLen + 1] === "all",
          )?.[1];
        expect(allData?.pages[0]?.total_count).toBe(30);
        expect(allData?.pages[0]?.hidden_count).toBe(4);
        const actualIds = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(actualIds).not.toContain("ver-1");
        expect(actualIds).not.toContain("ver-33");
        expect(actualIds).toContain("ver-99");

        resolveCorrectiveGet?.();
        view.unmount();
        clearToasts();
      }
    }
  });

  it("never lets a standalone Load More append clear needsReconcile (67-upload offset recovers ver-34) or promote pre-Restore prefix epoch (91-upload Restore preserves 91/3) in StrictMode", async () => {
    // (a) 67-upload offset fixture: failed corrective page-1 GET -> Load More succeeds -> triggers page-1 refresh recovering exact 67/67 including ver-34!
    {
      const runtime = createTestTeamHubRuntime();
      const uploadedA = makeGalleryItem(1, {
        filename: "p21a-a.png",
        origin: "uploaded",
      });
      const generatedB = makeGalleryItem(2, {
        filename: "p21a-b.png",
        origin: "generated",
      });
      const generatedC = makeGalleryItem(3, {
        filename: "p21a-c.png",
        origin: "generated",
      });
      const otherUploads = Array.from({ length: 67 }, (_, index) =>
        makeGalleryItem(index + 4, {
          filename: `p21a-${index + 4}.png`,
          origin: "uploaded",
        }),
      );
      const hidden = new Set<string>();
      let clearCommitted = false;
      let holdOffsetPage2 = false;
      let resolveOffsetPage2: (() => void) | undefined;
      let rejectAllPage1 = false;
      let postLoadMorePage1Gets = 0;
      let loadMoreStarted = false;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const cursor = query.get("cursor");
            if (origin === "all" && cursor === "off:30" && holdOffsetPage2) {
              holdOffsetPage2 = false;
              await new Promise<void>((resolve) => {
                resolveOffsetPage2 = resolve;
              });
            }
            if (origin === "all" && cursor === "off:60") {
              loadMoreStarted = true;
            }
            if (origin === "all" && !cursor && loadMoreStarted) {
              postLoadMorePage1Gets += 1;
            }
            if (origin === "all" && !cursor && rejectAllPage1) {
              return teamHubErrorResponse(
                500,
                "INTERNAL_ERROR",
                "Corrective page-1 GET rejected",
              );
            }
            const pool = clearCommitted
              ? [uploadedA, ...otherUploads]
              : [uploadedA, generatedB, generatedC, ...otherUploads];
            const visible = pool.filter(
              (item) =>
                !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
            );
            const start = cursor ? Number(cursor.replace("off:", "")) : 0;
            const slice = visible.slice(start, start + 30);
            const hasMore = start + 30 < visible.length;
            return {
              hidden_count: hidden.size,
              items: slice,
              page: {
                has_more: hasMore,
                ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
              },
              rooms: [
                {
                  id: "room-studio",
                  image_count: visible.length,
                  name: "Shared Studio",
                },
              ],
              total_count: visible.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          clearCommitted = true;
          hidden.add("ver-2");
          hidden.add("ver-3");
          holdOffsetPage2 = true;
          return { hidden_count: 2 };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            if (params.documentVersionId === "ver-1") {
              rejectAllPage1 = true;
            }
            return { hidden_count: hidden.size };
          },
        );

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(60);
      });

      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveOffsetPage2).toBeDefined());

      const card1 = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
      await waitFor(() => {
        expect(hidden.has("ver-1")).toBe(true);
        expect(
          queryClient.isMutating({
            predicate: (m) =>
              Array.isArray(m.options.mutationKey) &&
              m.options.mutationKey.includes("hide"),
          }),
        ).toBe(0);
        expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
      });

      // Corrective page-1 GET rejects -> 59 rendered (missing ver-33), Retry visible!
      resolveOffsetPage2?.();
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
      const missingIds = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(missingIds).toHaveLength(59);
      expect(missingIds).not.toContain("ver-33");

      // Network recovers and user clicks Load More -> standalone append triggers page-1 refresh recovering exact 67/67 including ver-33!
      rejectAllPage1 = false;
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(postLoadMorePage1Gets).toBeGreaterThanOrEqual(1);
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toHaveLength(67);
        expect(ids).toContain("ver-33");
        expect(ids).not.toContain("ver-1");
      });

      view.unmount();
      clearToasts();
    }

    // (b) 91-upload Restore fixture: page-2 reject -> standalone page-3 Load More append -> Clear Generated preserves exact Total=91 / Hidden=3!
    {
      const runtime = createTestTeamHubRuntime();
      const uploads91: TeamHubLibraryGalleryItem[] = Array.from(
        { length: 91 },
        (_, i) =>
          makeGalleryItem(i + 1, {
            filename: `p21b-up-${i + 1}.png`,
            origin: "uploaded",
          }),
      );
      const generated3: TeamHubLibraryGalleryItem[] = Array.from(
        { length: 3 },
        (_, i) =>
          makeGalleryItem(i + 701, {
            filename: `p21b-gen-${i + 1}.png`,
            origin: "generated",
          }),
      );
      const allItems = [...uploads91, ...generated3];
      const hidden = new Set<string>(
        generated3.map((item) => item.document_version_id),
      );
      let rejectAllPage2 = false;
      let rejectPostClearRefresh = false;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const hiddenOnly = query.get("hidden_only") === "true";
          const cursor = query.get("cursor");
          if (rejectPostClearRefresh) {
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Post-Clear refresh rejected",
            );
          }
          if (
            !hiddenOnly &&
            origin === "all" &&
            cursor === "off:30" &&
            rejectAllPage2
          ) {
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Post-Restore page 2 rejected",
            );
          }
          const pool = allItems.filter((item) =>
            hiddenOnly
              ? hidden.has(item.document_version_id)
              : !hidden.has(item.document_version_id) &&
                (origin === "all" || item.origin === origin),
          );
          const start = cursor ? Number(cursor.replace("off:", "")) : 0;
          const slice = pool.slice(start, start + 30);
          const hasMore = start + 30 < pool.length;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: pool.length,
                name: "Shared Studio",
              },
            ],
            total_count: pool.length,
          };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          () => {
            const restored = hidden.size;
            hidden.clear();
            rejectAllPage2 = true;
            return { restored_count: restored };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          for (const item of generated3) {
            hidden.add(item.document_version_id);
          }
          rejectPostClearRefresh = true;
          return { hidden_count: 3 };
        });

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(60);
      });

      // Restore All from Generated.
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(
        await screen.findByTestId("gallery-hidden-toggle"),
      ).toHaveTextContent("Hidden (3)");
      fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
      expect(await screen.findByTestId("gallery-hidden-banner")).toBeVisible();
      fireEvent.click(await screen.findByTestId("gallery-restore-all-button"));
      await waitFor(() => {
        expect(
          screen.queryByTestId("gallery-hidden-banner"),
        ).not.toBeInTheDocument();
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(3);
      });

      // Revisit All: page 1 succeeds, page 2 rejects (retains pre-Restore prefix).
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();

      // Standalone page-3 Load More append succeeds (90 cards loaded) -> MUST NOT promote pre-Restore prefix epoch!
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(90);
      });

      // Clear Generated (refresh rejects) -> return to All -> exact Total=91 / Hidden=3 (NEVER 88/6)!
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (3)",
        );
      });

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
      const tenantKeyLen =
        libraryGalleryTenantQueryKey("tenant-northstar").length;
      const allData = queryClient
        .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
          queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
        })
        .find(
          ([key]) =>
            key[tenantKeyLen] === "visible" && key[tenantKeyLen + 1] === "all",
        )?.[1];
      expect(allData?.pages[0]?.total_count).toBe(91);
      expect(allData?.pages[0]?.hidden_count).toBe(3);

      view.unmount();
      clearToasts();
    }
  });

  it("schedules authoritative source refresh when protected offset page 2 settles AFTER server DELETE but BEFORE HTTP DELETE acknowledgement (recovers exact 32/32 including ver-31) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploadedItems: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 33 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `rev35-${i + 1}.png`,
          origin: "uploaded",
        }),
    );
    const generatedItems = [
      makeGalleryItem(801, { filename: "rev35-g1.png", origin: "generated" }),
      makeGalleryItem(802, { filename: "rev35-g2.png", origin: "generated" }),
    ];
    const hidden = new Set<string>();
    let clearCommitted = false;
    let holdAllPage2 = false;
    let resolveHeldPage2: (() => void) | undefined;
    let resolveDeleteAck: (() => void) | undefined;
    let deleteAppliedOnServer = false;
    let postDeleteAckAllPage1Gets = 0;
    let deleteAckReturned = false;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const cursor = query.get("cursor");
          if (origin === "all" && cursor && holdAllPage2) {
            holdAllPage2 = false;
            await new Promise<void>((resolve) => {
              resolveHeldPage2 = resolve;
            });
          }
          if (origin === "all" && !cursor && deleteAckReturned) {
            postDeleteAckAllPage1Gets += 1;
          }
          const pool = clearCommitted
            ? uploadedItems
            : [...uploadedItems, ...generatedItems];
          const visible = pool.filter(
            (item) =>
              !hidden.has(item.document_version_id) &&
              (origin === "all" || item.origin === origin),
          );
          const start = cursor ? Number(cursor.replace("off:", "")) : 0;
          const slice = visible.slice(start, start + 30);
          const hasMore = start + 30 < visible.length;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: visible.length,
                name: "Shared Studio",
              },
            ],
            total_count: visible.length,
          };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        clearCommitted = true;
        hidden.add("ver-801");
        hidden.add("ver-802");
        holdAllPage2 = true;
        return { hidden_count: 2 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          // Server applies DELETE immediately, then HOLDS HTTP acknowledgement until AFTER offset page 2 delivers!
          hidden.add(params.documentVersionId!);
          deleteAppliedOnServer = true;
          await new Promise<void>((resolve) => {
            resolveDeleteAck = resolve;
          });
          deleteAckReturned = true;
          return { hidden_count: hidden.size };
        },
      );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(35);
    });

    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => expect(resolveHeldPage2).toBeDefined());

    // 1. Initiate Hide ver-1 -> server applies DELETE, HTTP ack is HELD.
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    await waitFor(() => {
      expect(deleteAppliedOnServer).toBe(true);
      expect(resolveDeleteAck).toBeDefined();
    });

    // 2. Deliver shifted offset page 2 BEFORE DELETE HTTP returns!
    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const allQuery = queryClient
      .getQueryCache()
      .findAll({ queryKey: libraryGalleryTenantQueryKey("tenant-northstar") })
      .find(
        (entry) =>
          entry.queryKey[tenantKeyLen] === "visible" &&
          entry.queryKey[tenantKeyLen + 1] === "all",
      )!;
    resolveHeldPage2?.();
    await waitFor(() => {
      expect(allQuery.state.fetchStatus).toBe("idle");
      expect(
        screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id")),
      ).toHaveLength(31);
    });

    // 3. Now return DELETE HTTP ack -> MUST fire 1 authoritative refresh recovering exact 32/32 including ver-31!
    resolveDeleteAck?.();
    const expectedIds = uploadedItems
      .filter((item) => item.document_version_id !== "ver-1")
      .map((item) => item.document_version_id);
    await waitFor(() => {
      expect(postDeleteAckAllPage1Gets).toBeGreaterThanOrEqual(1);
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toHaveLength(32);
      expect([...ids].sort()).toEqual([...expectedIds].sort());
      expect(ids).toContain("ver-31");
      expect(ids).not.toContain("ver-1");
    });

    view.unmount();
    clearToasts();
  });

  it("updates confirmed tenant Hidden (31) toggle when first All fetch runs pre-Clear-commit and post-Clear refresh rejects (and converges cleanly on Load More) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads31: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 31 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `p23r13-up-${i + 1}.png`,
          origin: "uploaded",
        }),
    );
    const generated31: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 31 },
      (_, i) =>
        makeGalleryItem(i + 801, {
          filename: `p23r13-gen-${i + 1}.png`,
          origin: "generated",
        }),
    );
    const allItems = [...uploads31, ...generated31];
    const hidden = new Set<string>();
    let resolveClearPost: (() => void) | undefined;
    let rejectPostClearRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const cursor = query.get("cursor");
        if (rejectPostClearRefresh) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Post-Clear refresh rejected",
          );
        }
        const pool = allItems.filter(
          (item) =>
            !hidden.has(item.document_version_id) &&
            (origin === "all" || item.origin === origin),
        );
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = pool.slice(start, start + 30);
        const hasMore = start + 30 < pool.length;
        return {
          hidden_count: hidden.size,
          items: slice,
          page: {
            has_more: hasMore,
            ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
          },
          rooms: [
            {
              id: "room-studio",
              image_count: pool.length,
              name: "Shared Studio",
            },
          ],
          total_count: pool.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        // Hold BEFORE server commits Clear!
        await new Promise<void>((resolve) => {
          resolveClearPost = resolve;
        });
        for (const item of generated31) {
          hidden.add(item.document_version_id);
        }
        rejectPostClearRefresh = true;
        return { hidden_count: 31 };
      });

    const { view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

    // 1. Start Clear Generated and hold BEFORE server commits.
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearPost).toBeDefined());

    // 2. Open All for the FIRST time pre-commit -> receives 30 uploads, Total=62 / Hidden=0.
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
      "62 images",
    );

    // 3. Commit Clear (31) and reject post-Clear refresh -> Hidden (31) toggle MUST appear!
    resolveClearPost?.();
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

    // 4. Recover network & click Load More -> exact 31 cards, Total=31, Hidden (31) toggle visible!
    rejectPostClearRefresh = false;
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(31);
      expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
        "31 images",
      );
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (31)",
      );
    });

    view.unmount();
    clearToasts();
  });

  it("rejects stale contradictory same-query All baseline after another client restores so reopened All auto-refetch stays 31/31/true with Clear button intact in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads31: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 31 },
      (_, i) =>
        makeGalleryItem(i + 1, {
          filename: `p24r13-up-${i + 1}.png`,
          origin: "uploaded",
        }),
    );
    const generated31: TeamHubLibraryGalleryItem[] = Array.from(
      { length: 31 },
      (_, i) =>
        makeGalleryItem(i + 901, {
          filename: `p24r13-gen-${i + 1}.png`,
          origin: "generated",
        }),
    );
    const allItems = [...uploads31, ...generated31];
    const hidden = new Set<string>(
      generated31.map((item) => item.document_version_id),
    );
    let resolveClearPost: (() => void) | undefined;
    let rejectPostClearRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const cursor = query.get("cursor");
        if (rejectPostClearRefresh) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Post-Clear refresh rejected",
          );
        }
        const pool = allItems.filter(
          (item) =>
            !hidden.has(item.document_version_id) &&
            (origin === "all" || item.origin === origin),
        );
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = pool.slice(start, start + 30);
        const hasMore = start + 30 < pool.length;
        return {
          hidden_count: hidden.size,
          items: slice,
          page: {
            has_more: hasMore,
            ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
          },
          rooms: [
            {
              id: "room-studio",
              image_count: pool.length,
              name: "Shared Studio",
            },
          ],
          total_count: pool.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        // Server commits Clear immediately, then holds HTTP response!
        for (const item of generated31) {
          hidden.add(item.document_version_id);
        }
        await new Promise<void>((resolve) => {
          resolveClearPost = resolve;
        });
        rejectPostClearRefresh = true;
        return { hidden_count: 31 };
      });

    // 1. Cache unfiltered All with 31 hidden generated + 31 visible uploads.
    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );

    // 2. Another client restores the 31 generated images & All ages past 30s staleTime!
    hidden.clear();
    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const allQuery = queryClient
      .getQueryCache()
      .findAll({ queryKey: libraryGalleryTenantQueryKey("tenant-northstar") })
      .find(
        (entry) =>
          entry.queryKey[tenantKeyLen] === "visible" &&
          entry.queryKey[tenantKeyLen + 1] === "all",
      )!;
    allQuery.state.dataUpdatedAt -= 35_000;

    // 3. Switch to Generated (fetches Hidden=0) -> start Clear Generated (server commits, hold POST).
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    await waitFor(() => {
      expect(
        screen.queryByTestId("gallery-hidden-toggle"),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearPost).toBeDefined());

    // 4. Reopen stale unfiltered All -> auto-refetch returns fresh Total=31 / Hidden=31 / has_more=true!
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(30);
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (31)",
      );
      expect(allQuery.state.fetchStatus).toBe("idle");
    });

    // 5. Release Clear POST while post-Clear refresh rejects -> MUST stay 31/31/true (NEVER 0/62) with Clear & Load More intact!
    resolveClearPost?.();
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

    const allData = allQuery.state
      .data as InfiniteData<TeamHubLibraryGalleryPage>;
    expect(allData.pages[0]?.total_count).toBe(31);
    expect(allData.pages[0]?.hidden_count).toBe(31);
    expect(allData.pages[0]?.page.has_more).toBe(true);

    // Recover network & Load More -> 31 cards AND Clear button remains visible!
    rejectPostClearRefresh = false;
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(31);
      expect(screen.getByTestId("gallery-clear-button")).toBeVisible();
      expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
        "31 images",
      );
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (31)",
      );
    });

    view.unmount();
    clearToasts();
  });

  it("reconciles mid-Hide frozen page-2 snapshots (frozen between Hide ver-33 and Hide ver-1 at 31/3) to exact 30/4 across all offset/keyset x held/rejected combinations in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      for (const correctiveOutcome of ["held", "rejected"] as const) {
        const runtime = createTestTeamHubRuntime();
        const uploadedA = makeGalleryItem(1, {
          filename: `mid-${paginationMode}-${correctiveOutcome}-a.png`,
          origin: "uploaded",
        });
        const generatedB = makeGalleryItem(2, {
          filename: `mid-${paginationMode}-${correctiveOutcome}-b.png`,
          origin: "generated",
        });
        const generatedC = makeGalleryItem(3, {
          filename: `mid-${paginationMode}-${correctiveOutcome}-c.png`,
          origin: "generated",
        });
        const otherUploads = Array.from({ length: 30 }, (_, index) =>
          makeGalleryItem(index + 4, {
            filename: `mid-${paginationMode}-${correctiveOutcome}-${index + 4}.png`,
            origin: "uploaded",
          }),
        );
        const freshUploadU99 = makeGalleryItem(99, {
          filename: `mid-${paginationMode}-${correctiveOutcome}-u99.png`,
          origin: "uploaded",
        });
        const hidden = new Set<string>();
        let clearCommitted = false;
        let holdMidPage2 = false;
        let captureFrozenSnapshot: (() => void) | undefined;
        let resolveMidPage2: (() => void) | undefined;
        let frozenMidSnapshot: TeamHubLibraryGalleryPage | undefined;
        let holdCorrectiveGet = false;
        let resolveCorrectiveGet: (() => void) | undefined;

        const buildPageResponse = (origin: string, cursor: string | null) => {
          const pool = clearCommitted
            ? [uploadedA, ...otherUploads, freshUploadU99]
            : [uploadedA, generatedB, generatedC, ...otherUploads];
          const visible = pool.filter(
            (item) =>
              !hidden.has(item.document_version_id) &&
              (origin === "all" || item.origin === origin),
          );
          let start = 0;
          if (cursor) {
            if (paginationMode === "offset") {
              start = Number(cursor.replace("off:", ""));
            } else {
              const idx = visible.findIndex(
                (item) =>
                  item.document_version_id === cursor.replace("after:", ""),
              );
              start = idx >= 0 ? idx + 1 : visible.length;
            }
          }
          const slice = visible.slice(start, start + 30);
          const hasMore = start + 30 < visible.length;
          const nextCursor = hasMore
            ? paginationMode === "offset"
              ? `off:${start + 30}`
              : `after:${slice[slice.length - 1]!.document_version_id}`
            : undefined;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(nextCursor ? { next_cursor: nextCursor } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: visible.length,
                name: "Shared Studio",
              },
            ],
            total_count: visible.length,
          };
        };

        runtime.server
          .on(
            "GET",
            "/v0/tenants/{tenantId}/library/gallery",
            async ({ query }) => {
              const origin = query.get("origin") ?? "generated";
              const cursor = query.get("cursor");
              if (origin === "all" && cursor && holdMidPage2) {
                holdMidPage2 = false;
                captureFrozenSnapshot = () => {
                  frozenMidSnapshot = buildPageResponse(origin, cursor);
                };
                await new Promise<void>((resolve) => {
                  resolveMidPage2 = resolve;
                });
                return frozenMidSnapshot!;
              }
              if (origin === "all" && !cursor && holdCorrectiveGet) {
                holdCorrectiveGet = false;
                if (correctiveOutcome === "rejected") {
                  return teamHubErrorResponse(
                    500,
                    "INTERNAL_ERROR",
                    "Corrective GET rejected",
                  );
                }
                await new Promise<void>((resolve) => {
                  resolveCorrectiveGet = resolve;
                });
              }
              return buildPageResponse(origin, cursor);
            },
          )
          .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
            clearCommitted = true;
            hidden.add("ver-2");
            hidden.add("ver-3");
            holdMidPage2 = true;
            return { hidden_count: 2 };
          })
          .on(
            "DELETE",
            "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
            ({ params }) => {
              hidden.add(params.documentVersionId!);
              holdCorrectiveGet = true;
              return { hidden_count: hidden.size };
            },
          );

        const { queryClient, view } = renderGalleryInStrictMode(
          runtime,
          "/t/tenant-northstar/library?tab=gallery&origin=all",
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
        });

        fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: /Clear gallery/i }),
        );

        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        await waitFor(() => expect(captureFrozenSnapshot).toBeDefined());

        // 1. Hide ver-33 FIRST, then freeze page 2's server snapshot BETWEEN Hide ver-33 and Hide ver-1 (Total=31, Hidden=3)!
        const card33 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-33",
          )!;
        fireEvent.click(within(card33).getByTestId("gallery-card-hide"));
        await waitFor(() => {
          expect(hidden.has("ver-33")).toBe(true);
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        });
        captureFrozenSnapshot?.();
        expect(frozenMidSnapshot?.total_count).toBe(31);
        expect(frozenMidSnapshot?.hidden_count).toBe(3);

        // 2. Now Hide ver-1 (page 1) AFTER page 2's snapshot froze!
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
        await waitFor(() => {
          expect(hidden.has("ver-1")).toBe(true);
          expect(
            queryClient.isMutating({
              predicate: (m) =>
                Array.isArray(m.options.mutationKey) &&
                m.options.mutationKey.includes("hide"),
            }),
          ).toBe(0);
          expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(1);
        });

        // 3. Deliver the mid-Hide frozen page 2 -> MUST reconcile to exact 30/4 (NEVER 31/4)!
        resolveMidPage2?.();
        if (correctiveOutcome === "held") {
          await waitFor(() => expect(resolveCorrectiveGet).toBeDefined());
        } else {
          expect(
            await screen.findByTestId("gallery-refresh-error"),
          ).toBeVisible();
        }

        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          "Hidden (4)",
        );
        const tenantKeyLen =
          libraryGalleryTenantQueryKey("tenant-northstar").length;
        const allData = queryClient
          .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
            queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
          })
          .find(
            ([key]) =>
              key[tenantKeyLen] === "visible" &&
              key[tenantKeyLen + 1] === "all",
          )?.[1];
        expect(allData?.pages[0]?.total_count).toBe(30);
        expect(allData?.pages[0]?.hidden_count).toBe(4);

        resolveCorrectiveGet?.();
        view.unmount();
        clearToasts();
      }
    }
  });

  it("marks cached visible queries needsReconcile on Restore All so standalone Load More after a failed refresh triggers an authoritative page-1 refresh recovering ver-701..703 (94 cards) or keeps Retry visible in StrictMode", async () => {
    for (const recoveryOutcome of ["succeeds", "fails"] as const) {
      const runtime = createTestTeamHubRuntime();
      const restoredGen3 = [701, 702, 703].map((n) =>
        makeGalleryItem(n, {
          filename: `r14-p2a-${recoveryOutcome}-gen-${n}.png`,
          origin: "generated",
        }),
      );
      const uploads91 = Array.from({ length: 91 }, (_, idx) =>
        makeGalleryItem(idx + 1, {
          filename: `r14-p2a-${recoveryOutcome}-up-${idx + 1}.png`,
          origin: "uploaded",
        }),
      );
      const hidden = new Set<string>(
        restoredGen3.map((item) => item.document_version_id),
      );
      let failNextAllPage2 = false;
      let failAllPage1Recovery = false;
      let page1CallsAfterRestore = 0;
      let restoredAll = false;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const hiddenOnly = query.get("hidden_only") === "true";
          const cursor = query.get("cursor");

          if (origin === "all" && !hiddenOnly) {
            if (restoredAll && !cursor) {
              page1CallsAfterRestore += 1;
              if (
                recoveryOutcome === "fails" &&
                failAllPage1Recovery &&
                page1CallsAfterRestore >= 2
              ) {
                return teamHubErrorResponse(
                  500,
                  "INTERNAL_ERROR",
                  "Authoritative recovery page 1 failed",
                );
              }
            }
            if (cursor === "off:30" && failNextAllPage2) {
              failNextAllPage2 = false;
              return teamHubErrorResponse(
                500,
                "INTERNAL_ERROR",
                "Post-Restore page 2 failed",
              );
            }
          }

          // Restored generated items sort AHEAD of the 91 uploads!
          const pool = [...restoredGen3, ...uploads91];
          const filtered = pool.filter((item) => {
            const isHidden = hidden.has(item.document_version_id);
            if (hiddenOnly) return isHidden;
            return !isHidden && (origin === "all" || item.origin === origin);
          });
          const start = cursor ? Number(cursor.replace("off:", "")) : 0;
          const slice = filtered.slice(start, start + 30);
          const hasMore = start + 30 < filtered.length;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: filtered.length,
                name: "Shared Studio",
              },
            ],
            total_count: filtered.length,
          };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          () => {
            const count = hidden.size;
            hidden.clear();
            restoredAll = true;
            failNextAllPage2 = true;
            if (recoveryOutcome === "fails") {
              failAllPage1Recovery = true;
            }
            return { restored_count: count };
          },
        );

      const { view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(60);
      });

      // Open Hidden -> Restore All -> returns to All whose 2-page refresh fails on page 2.
      fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);
      fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();

      // User clicks Load More -> standalone cursor append succeeds, sees needsReconcile,
      // and IMMEDIATELY triggers an authoritative page-1 refresh!
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));

      if (recoveryOutcome === "succeeds") {
        await waitFor(
          () => {
            const ids = screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id"));
            expect(ids).toContain("ver-701");
            expect(ids).toContain("ver-702");
            expect(ids).toContain("ver-703");
          },
          { timeout: 5_000 },
        );
        // Load final page to reach all 94 cards cleanly.
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(
          () => {
            expect(screen.getAllByTestId("gallery-card")).toHaveLength(94);
          },
          { timeout: 5_000 },
        );
      } else {
        await waitFor(
          () => {
            expect(page1CallsAfterRestore).toBeGreaterThanOrEqual(2);
            expect(screen.getByTestId("gallery-refresh-error")).toBeVisible();
          },
          { timeout: 5_000 },
        );
        // Retry remains visible after switching tabs and back!
        fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);
        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
        expect(
          await screen.findByTestId("gallery-refresh-error"),
        ).toBeVisible();
      }

      view.unmount();
      clearToasts();
    }
  });

  it("reconciles Hide overlapping a non-protected marker-driven full refresh after Clear fully drains (reverse page-2/DELETE ordering recovers exact 32/32 including ver-31) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const generated2 = [2, 3].map((n) =>
      makeGalleryItem(n, {
        filename: `r14-p2b-gen-${n}.png`,
        origin: "generated",
      }),
    );
    const uploads33 = [
      makeGalleryItem(1, { filename: "r14-p2b-up-1.png", origin: "uploaded" }),
      ...Array.from({ length: 32 }, (_, idx) =>
        makeGalleryItem(idx + 4, {
          filename: `r14-p2b-up-${idx + 4}.png`,
          origin: "uploaded",
        }),
      ),
    ];
    const hidden = new Set<string>();
    let holdAllPage2 = false;
    let resolveAllPage2: (() => void) | undefined;
    let resolveDeleteHttp: (() => void) | undefined;
    let allPage1AfterDeleteCount = 0;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const cursor = query.get("cursor");
          if (origin === "all" && cursor && holdAllPage2) {
            holdAllPage2 = false;
            await new Promise<void>((resolve) => {
              resolveAllPage2 = resolve;
            });
          }
          if (origin === "all" && !cursor && hidden.has("ver-1")) {
            allPage1AfterDeleteCount += 1;
          }
          const pool = [uploads33[0]!, ...generated2, ...uploads33.slice(1)];
          const visible = pool.filter(
            (item) =>
              !hidden.has(item.document_version_id) &&
              (origin === "all" || item.origin === origin),
          );
          const start = cursor ? Number(cursor.replace("off:", "")) : 0;
          const slice = visible.slice(start, start + 30);
          const hasMore = start + 30 < visible.length;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: visible.length,
                name: "Shared Studio",
              },
            ],
            total_count: visible.length,
          };
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        hidden.add("ver-2");
        hidden.add("ver-3");
        return { hidden_count: 2 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          // Server hides ver-1 IMMEDIATELY, while HTTP ack is held until after page 2 commits!
          hidden.add(params.documentVersionId!);
          await new Promise<void>((resolve) => {
            resolveDeleteHttp = resolve;
          });
          return { hidden_count: hidden.size };
        },
      );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(35);
    });

    // Clear Generated completely and wait until Clear + protected hashes are 100% drained!
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(queryClient.isMutating()).toBe(0);
      expect(getGalleryProtectedHashCountForTest(queryClient)).toBe(0);
      expect(hasGalleryProtectedRefreshWatcherForTest(queryClient)).toBe(false);
    });

    // Switch back to All -> marker-driven (non-protected) full refresh starts and holds page 2!
    holdAllPage2 = true;
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => expect(resolveAllPage2).toBeDefined());
    expect(getGalleryProtectedHashCountForTest(queryClient)).toBe(0);

    // Hide ver-1 -> server hides ver-1 immediately, HTTP ack held!
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveDeleteHttp).toBeDefined());

    // Settle shifted page 2 FIRST (before HTTP DELETE ack!) -> missing ver-31 until Hide reconciles!
    resolveAllPage2?.();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    // Now deliver HTTP DELETE ack -> MUST trigger 1 authoritative refresh recovering exact 32/32 including ver-31!
    resolveDeleteHttp?.();
    await waitFor(
      () => {
        expect(allPage1AfterDeleteCount).toBeGreaterThanOrEqual(1);
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toHaveLength(32);
        expect(ids).toContain("ver-31");
        expect(ids).not.toContain("ver-1");
      },
      { timeout: 5_000 },
    );
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (3)",
    );

    view.unmount();
    clearToasts();
  });

  it("marks stale contradictory unrefreshed wider-filter All queries needsReconcile on Clear so Load More recovers ver-1 restored by another client (or keeps Retry visible) in StrictMode", async () => {
    for (const recoveryOutcome of ["succeeds", "fails"] as const) {
      const runtime = createTestTeamHubRuntime();
      const upload1 = makeGalleryItem(1, {
        filename: `r14-p2c-${recoveryOutcome}-up-1.png`,
        origin: "uploaded",
      });
      const uploads60 = Array.from({ length: 60 }, (_, idx) =>
        makeGalleryItem(idx + 2, {
          filename: `r14-p2c-${recoveryOutcome}-up-${idx + 2}.png`,
          origin: "uploaded",
        }),
      );
      const generated2 = [901, 902].map((n) =>
        makeGalleryItem(n, {
          filename: `r14-p2c-${recoveryOutcome}-gen-${n}.png`,
          origin: "generated",
        }),
      );
      // Initially ver-1 is hidden by another client -> All caches ver-2..31 (hidden_count=1).
      const hidden = new Set<string>(["ver-1"]);
      let failFirstAllRefresh = false;
      let failAllPage1Recovery = false;
      let postClearAllPage1Calls = 0;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const cursor = query.get("cursor");
          if (origin === "all" && !cursor && failFirstAllRefresh) {
            failFirstAllRefresh = false;
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Initial post-Clear All refresh failed",
            );
          }
          if (origin === "all" && !cursor && hidden.has("ver-901")) {
            postClearAllPage1Calls += 1;
            if (recoveryOutcome === "fails" && failAllPage1Recovery) {
              return teamHubErrorResponse(
                500,
                "INTERNAL_ERROR",
                "Recovery All page 1 failed",
              );
            }
          }
          const pool = [upload1, ...uploads60, ...generated2];
          const visible = pool.filter(
            (item) =>
              !hidden.has(item.document_version_id) &&
              (origin === "all" || item.origin === origin),
          );
          const start = cursor ? Number(cursor.replace("off:", "")) : 0;
          const slice = visible.slice(start, start + 30);
          const hasMore = start + 30 < visible.length;
          return {
            hidden_count: hidden.size,
            items: slice,
            page: {
              has_more: hasMore,
              ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
            },
            rooms: [
              {
                id: "room-studio",
                image_count: visible.length,
                name: "Shared Studio",
              },
            ],
            total_count: visible.length,
          };
        })
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          hidden.add("ver-901");
          hidden.add("ver-902");
          failFirstAllRefresh = true;
          if (recoveryOutcome === "fails") {
            failAllPage1Recovery = true;
          }
          return { hidden_count: 2 };
        });

      const { view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (1)",
      );

      // Another client restores ver-1 while user switches to AI generated (fresh hidden_count=0 -> All is staleContradictory!).
      hidden.delete("ver-1");
      fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      expect(
        screen.queryByTestId("gallery-hidden-toggle"),
      ).not.toBeInTheDocument();

      // Clear Generated commits while All is inactive; returning to All fails its first refresh.
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();

      // User clicks Load More -> offset-30 returns ver-31..60 (ver-31 overlaps cached page 1),
      // and needsReconcile triggers an authoritative page-1 refresh recovering ver-1!
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      if (recoveryOutcome === "succeeds") {
        await waitFor(
          () => {
            const ids = screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id"));
            expect(ids).toContain("ver-1");
          },
          { timeout: 5_000 },
        );
      } else {
        await waitFor(
          () => {
            expect(postClearAllPage1Calls).toBeGreaterThanOrEqual(1);
            expect(screen.getByTestId("gallery-refresh-error")).toBeVisible();
          },
          { timeout: 5_000 },
        );
      }

      view.unmount();
      clearToasts();
    }
  });

  it("clamps total_count to >= unique rendered cards after Clear Generated + failed refresh (91, never 88) and subsequent Hide ver-1 (90, never 87) on the 91-upload appended fixture in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads91 = Array.from({ length: 91 }, (_, idx) =>
      makeGalleryItem(idx + 1, {
        filename: `r14-p2d-up-${idx + 1}.png`,
        origin: "uploaded",
      }),
    );
    const generated3 = [901, 902, 903].map((n) =>
      makeGalleryItem(n, {
        filename: `r14-p2d-gen-${n}.png`,
        origin: "generated",
      }),
    );
    // Start with 3 generated hidden so All's page 1 & page 2 record total_count=91.
    const hidden = new Set<string>(["ver-901", "ver-902", "ver-903"]);
    let rejectAllPage1Refresh = false;
    let hideTriggeredRefreshCount = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const cursor = query.get("cursor");
        if (origin === "all" && !cursor && rejectAllPage1Refresh) {
          if (hidden.has("ver-1")) {
            hideTriggeredRefreshCount += 1;
          }
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Authoritative All refresh rejected",
          );
        }
        const pool = [...uploads91, ...generated3];
        const visible = pool.filter(
          (item) =>
            !hidden.has(item.document_version_id) &&
            (origin === "all" || item.origin === origin),
        );
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = visible.slice(start, start + 30);
        const hasMore = start + 30 < visible.length;
        return {
          hidden_count: hidden.size,
          items: slice,
          page: {
            has_more: hasMore,
            ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
          },
          rooms: [
            {
              id: "room-studio",
              image_count: visible.length,
              name: "Shared Studio",
            },
          ],
          total_count: visible.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        hidden.add("ver-901");
        hidden.add("ver-902");
        hidden.add("ver-903");
        rejectAllPage1Refresh = true;
        return { hidden_count: 3 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden.add(params.documentVersionId!);
          return { hidden_count: hidden.size };
        },
      );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(60);
    });

    // Another client restores ver-901..903; user appends pages 3 & 4 -> 94 loaded cards while page 1 still has stale total_count=91!
    hidden.clear();
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(90);
    });
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(94);
    });

    // Switch to AI generated -> Clear Generated -> return to All (refresh fails).
    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    expect(screen.getAllByTestId("gallery-card")).toHaveLength(91);

    const tenantKeyLen =
      libraryGalleryTenantQueryKey("tenant-northstar").length;
    const readAllTotal = () =>
      queryClient
        .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
          queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
        })
        .find(
          ([key]) =>
            key[tenantKeyLen] === "visible" && key[tenantKeyLen + 1] === "all",
        )?.[1]?.pages[0]?.total_count;
    expect(readAllTotal()).toBe(91);

    // Subsequent Hide ver-1 while refresh still rejects -> MUST clamp to 90 (NEVER 87) and trigger authoritative refresh keeping Retry visible!
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    await screen.findByRole("button", { name: "Undo" });
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(90);
      expect(readAllTotal()).toBe(90);
      expect(hideTriggeredRefreshCount).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId("gallery-refresh-error")).toBeVisible();
    });

    view.unmount();
    clearToasts();
  });

  it("never borrows stale Generated hidden_count to double-stack first-time All arriving post-Clear (keeps Hidden (31), never Hidden (62)) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const generated31 = Array.from({ length: 31 }, (_, idx) =>
      makeGalleryItem(idx + 1, {
        filename: `r14-p3a-gen-${idx + 1}.png`,
        origin: "generated",
      }),
    );
    const uploads31 = Array.from({ length: 31 }, (_, idx) =>
      makeGalleryItem(idx + 101, {
        filename: `r14-p3a-up-${idx + 1}.png`,
        origin: "uploaded",
      }),
    );
    // Initial stale Generated fetch reports hidden_count=31 (e.g. before another client restored them).
    let initialGeneratedFetch = true;
    let clearCommittedOnServer = false;
    let resolveClearPost: (() => void) | undefined;
    let rejectPostClearRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const cursor = query.get("cursor");
        if (rejectPostClearRefresh && !cursor) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Post-Clear refresh rejected",
          );
        }
        if (origin === "generated" && initialGeneratedFetch) {
          initialGeneratedFetch = false;
          return {
            hidden_count: 31,
            items: generated31.slice(0, 30),
            page: { has_more: true, next_cursor: "off:30" },
            rooms: [
              { id: "room-studio", image_count: 31, name: "Shared Studio" },
            ],
            total_count: 31,
          };
        }
        const visible = clearCommittedOnServer
          ? origin === "all"
            ? uploads31
            : []
          : origin === "all"
            ? [...generated31, ...uploads31]
            : generated31;
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = visible.slice(start, start + 30);
        const hasMore = start + 30 < visible.length;
        return {
          hidden_count: clearCommittedOnServer ? 31 : 0,
          items: slice,
          page: {
            has_more: hasMore,
            ...(hasMore ? { next_cursor: `off:${start + 30}` } : {}),
          },
          rooms: [
            {
              id: "room-studio",
              image_count: visible.length,
              name: "Shared Studio",
            },
          ],
          total_count: visible.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        // Server commits Clear (31 generated hidden -> server hidden_count=31) while HTTP response is held!
        clearCommittedOnServer = true;
        await new Promise<void>((resolve) => {
          resolveClearPost = resolve;
        });
        rejectPostClearRefresh = true;
        return { hidden_count: 31 };
      });

    const { view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=generated",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );

    // Trigger Clear Generated -> POST commits on server while response is held.
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearPost).toBeDefined());

    // Open All for the FIRST TIME while POST is held -> arrives post-Clear with 31/31/true!
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );

    // Resolve Clear POST (31) and reject post-Clear refresh -> MUST keep Hidden (31), NEVER Hidden (62)!
    resolveClearPost?.();
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (31)",
    );
    expect(screen.getByTestId("gallery-load-more-button")).toBeVisible();

    view.unmount();
    clearToasts();
  });

  it("retains 0 orphaned search query hashes while mounted after 80 distinct searches + Clear/Hide + GC expiration (and 0 coordinators on unmount) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const hidden = new Set<string>();
    const items = [
      makeGalleryItem(1, { filename: "r14-p3b-1.png", origin: "generated" }),
      makeGalleryItem(2, { filename: "r14-p3b-2.png", origin: "uploaded" }),
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        const visible = items.filter(
          (item) =>
            !hidden.has(item.document_version_id) &&
            (origin === "all" || item.origin === origin),
        );
        return {
          hidden_count: hidden.size,
          items: visible,
          page: { has_more: false },
          rooms: [
            {
              id: "room-studio",
              image_count: visible.length,
              name: "Shared Studio",
            },
          ],
          total_count: visible.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        hidden.add("ver-1");
        return { hidden_count: 1 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden.add(params.documentVersionId!);
          return { hidden_count: hidden.size };
        },
      );

    const { queryClient, view } = renderGallery(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
      "tenant-northstar",
      { gcTime: 25, strictMode: true },
    );

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // Seed 80 distinct search queries into the QueryCache, run Clear Generated (which touches
    // all cached visible queries), then wait for GC eviction while the gallery stays mounted!
    for (let i = 0; i < 80; i += 1) {
      queryClient.setQueryData(
        libraryGalleryQueryKey("tenant-northstar", {
          origin: "all",
          query: `r14-gc-search-${i}`,
          roomId: "",
        }),
        {
          pageParams: [undefined],
          pages: [
            {
              hidden_count: 0,
              items,
              page: { has_more: false },
              rooms: [],
              total_count: items.length,
            },
          ],
        },
      );
    }

    fireEvent.click(screen.getByRole("tab", { name: "AI generated" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(queryClient.isMutating()).toBe(0);
    });

    // Switch back to All, Hide ver-2, and wait for the 80 inactive search queries to GC while mounted!
    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    const card2 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-2")!;
    fireEvent.click(within(card2).getByTestId("gallery-card-hide"));
    await screen.findByRole("button", { name: "Undo" });

    await waitFor(
      () => {
        const remainingSearches = queryClient
          .getQueryCache()
          .findAll({
            queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
          })
          .filter((entry) => {
            const q = entry.queryKey[entry.queryKey.length - 1];
            return typeof q === "string" && q.startsWith("r14-gc-search-");
          });
        expect(remainingSearches).toHaveLength(0);
      },
      { timeout: 5_000 },
    );

    // 0 orphaned search hashes retained in any coordinator structure while STILL MOUNTED!
    expect(getGalleryProtectedHashCountForTest(queryClient)).toBe(0);
    expect(getGalleryPendingReconcileCountForTest(queryClient)).toBe(0);
    expect(getGalleryActiveClearRefetchHashCountForTest(queryClient)).toBe(0);
    expect(getGalleryRetainedQueryHashCountForTest(queryClient)).toBe(0);
    expect(hasGalleryProtectedRefreshWatcherForTest(queryClient)).toBe(false);

    // 0 coordinators retained on unmount!
    view.unmount();
    clearToasts();
    expect(getGalleryCoordinatorCountForTest(queryClient)).toBe(0);
  });
});
