// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createContext,
  StrictMode,
  Suspense,
  use,
  useContext,
  useLayoutEffect,
  useState,
} from "react";
import {
  createBrowserRouter,
  createMemoryRouter,
  RouterProvider,
  useLocation,
  useParams,
} from "react-router";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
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
  getCurrentGalleryScopeKey,
  getGalleryScopeStateCountForTest,
  isGalleryClearInFlight,
  libraryGalleryQueryKey,
  libraryGalleryTenantQueryKey,
} from "./use-library-gallery";

const loadArtifactPreviewMock = vi.fn(
  async ({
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
  },
);

beforeEach(() => {
  loadArtifactPreviewMock.mockClear();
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

function waitWithDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted while waiting for deferred loader"));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", handleAbort);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for loader`));
    }, timeoutMs);
    const handleAbort = () => {
      window.clearTimeout(timer);
      reject(new Error("Aborted while waiting for deferred loader"));
    };
    signal?.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", handleAbort);
        reject(error);
      },
    );
  });
}

const CLAIMED_URL_SEARCH_OWNERS_MAX_TEST_OVERRIDE_SYMBOL = Symbol.for(
  "linger.gallery.claimedUrlSearchOwnersMaxForTest",
);

function setClaimedUrlSearchOwnersCapForTest(cap: number | undefined): void {
  const store = globalThis as Record<PropertyKey, unknown>;
  if (cap === undefined) {
    delete store[CLAIMED_URL_SEARCH_OWNERS_MAX_TEST_OVERRIDE_SYMBOL];
  } else {
    store[CLAIMED_URL_SEARCH_OWNERS_MAX_TEST_OVERRIDE_SYMBOL] = cap;
  }
}

function createAbortSafeWaiter(
  resolvers: Array<() => void>,
  signal: AbortSignal,
  timeoutMs = 10_000,
): () => Promise<boolean> {
  return () => {
    const p = waitWithDeadline(
      new Promise<boolean>((resolve) => {
        resolvers.push(() => resolve(true));
      }),
      timeoutMs,
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted) return false;
      throw error;
    });
    // Immediately observe so an early navigation throw/abort before awaiting
    // never triggers an unobserved promise rejection.
    void p.catch(() => {});
    return p;
  };
}

async function withAmbientBrowserHistorySetup<
  TRouter extends { readonly dispose?: () => void },
>(
  targetUrl: string,
  createRouter: () => TRouter,
  run: (router: TRouter) => Promise<void>,
): Promise<void> {
  const savedHref = window.location.href;
  const savedState: unknown = window.history.state;
  let createdRouter: TRouter | null = null;
  try {
    window.history.replaceState(null, "", targetUrl);
    createdRouter = createRouter();
    await run(createdRouter);
  } finally {
    createdRouter?.dispose?.();
    window.history.replaceState(savedState, "", savedHref);
  }
}

describe("LibraryGalleryView", () => {
  beforeEach(() => {
    artifactPreviewCache.clear();
    clearToasts();
  });

  afterEach(() => {
    setClaimedUrlSearchOwnersCapForTest(undefined);
    vi.useRealTimers();
    clearToasts();
    resetLanguageForTest();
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
    const hidden = new Set<string>();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
      const visible = [item1, item2].filter(
        (item) => !hidden.has(item.document_version_id),
      );
      return {
        hidden_count: hidden.size,
        items: visible,
        page: { has_more: false },
        rooms: visible.map((item) => ({
          id: item.room_id,
          image_count: 1,
          name: item.room_name,
        })),
        total_count: visible.length,
      };
    });
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      ({ params }) => {
        deletedIds.push(params.documentVersionId!);
        if (failNextDelete) {
          failNextDelete = false;
          return teamHubErrorResponse(500, "INTERNAL", "simulated failure");
        }
        hidden.add(params.documentVersionId!);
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
    const hidden = new Set<string>();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => ({
        items: query.has("cursor")
          ? [makeGalleryItem(2)]
          : hidden.has("ver-1")
            ? []
            : [makeGalleryItem(1)],
        page: query.has("cursor")
          ? { has_more: false }
          : { has_more: true, next_cursor: "page2" },
        rooms: [],
        total_count: hidden.has("ver-1") ? 1 : 2,
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      ({ params }) => {
        hidden.add(params.documentVersionId!);
        return undefined;
      },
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

    function TenantGalleryRoute() {
      const { tenantId = "tenant-a" } = useParams();
      return <LibraryGalleryView tenantId={tenantId} />;
    }

    const router = createMemoryRouter(
      [
        {
          element: <TenantGalleryRoute />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-a/library?tab=gallery"] },
    );

    render(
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

    // Navigate in-place to tenant-b on the same router to simulate switching tenants.
    await act(async () => {
      await router.navigate("/t/tenant-b/library?tab=gallery");
    });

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
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: writeSpy },
    });

    try {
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
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        () => ({
          hidden_count: 0,
          items: [webpItem],
          page: { has_more: false },
          rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
          total_count: 1,
        }),
      );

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
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(
          navigator,
          "clipboard",
          originalClipboardDescriptor,
        );
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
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

  // ---------------------------------------------------------------------------
  // #2999 Concurrency locks, Undo revocation, auth-scope isolation & Plan A-2 invariants
  // ---------------------------------------------------------------------------

  it("deduplicates rapid double-clicks on Hide, Confirm Clear, Lightbox Hide across auto-advancement, and Lightbox Download in StrictMode (#2999)", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "lock-1.png" }),
      makeGalleryItem(2, { filename: "lock-2.png" }),
      makeGalleryItem(3, { filename: "lock-3.png" }),
    ];
    const hidden = new Set<string>();
    const deleteCalls: string[] = [];
    let clearCalls = 0;
    let resolveDelete1: (() => void) | undefined;
    let resolveClear: (() => void) | undefined;
    const downloadSpy = vi.fn();
    setArtifactDownloadHandlerForTest(downloadSpy);

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        const visible = items.filter(
          (item) => !hidden.has(item.document_version_id),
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
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          const id = params.documentVersionId!;
          deleteCalls.push(id);
          if (id === "ver-1") {
            await new Promise<void>((resolve) => {
              resolveDelete1 = resolve;
            });
          }
          hidden.add(id);
          return undefined;
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        clearCalls += 1;
        await new Promise<void>((resolve) => {
          resolveClear = resolve;
        });
        for (const item of items) {
          hidden.add(item.document_version_id);
        }
        return { hidden_count: items.length };
      });

    const { view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

    // Lightbox double-click download & double-click hide (must hide only ver-1, never auto-advanced ver-2).
    fireEvent.click(screen.getByRole("button", { name: "Inspect lock-1.png" }));
    const downloadBtn = await screen.findByTestId("gallery-lightbox-download");
    await waitFor(() => expect(downloadBtn).toBeEnabled());
    fireEvent.click(downloadBtn);
    fireEvent.click(downloadBtn);
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledTimes(1));

    const lightboxHideBtn = screen.getByTestId("gallery-lightbox-hide");
    fireEvent.click(lightboxHideBtn);
    fireEvent.click(lightboxHideBtn);
    await waitFor(() => expect(resolveDelete1).toBeDefined());
    expect(deleteCalls).toEqual(["ver-1"]);
    resolveDelete1?.();
    await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(screen.getByTestId("gallery-lightbox-close"));

    // Confirm Clear rapid double-click fires exactly 1 POST /clear.
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: /Clear gallery/i,
    });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(resolveClear).toBeDefined());
    expect(clearCalls).toBe(1);
    resolveClear?.();
    expect(await screen.findByTestId("gallery-empty-state")).toBeVisible();

    view.unmount();
  });

  it("dismisses Undo immediately on Clear, blocks late Hide Undo after Clear, and dismisses Undo on a second Clear All after Restore All in StrictMode (#2999)", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "undo-1.png" }),
      makeGalleryItem(2, { filename: "undo-2.png" }),
    ];
    const hidden = new Set<string>();
    const restoreCalls: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const hiddenOnly = query.get("hidden_only") === "true";
        const visible = items.filter((item) =>
          hiddenOnly
            ? hidden.has(item.document_version_id)
            : !hidden.has(item.document_version_id),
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
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden.add(params.documentVersionId!);
          return undefined;
        },
      )
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        let count = 0;
        for (const item of items) {
          if (!hidden.has(item.document_version_id)) {
            hidden.add(item.document_version_id);
            count += 1;
          }
        }
        return { hidden_count: count };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/restore-all", () => {
        const count = hidden.size;
        hidden.clear();
        return { restored_count: count };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        ({ params }) => {
          restoreCalls.push(params.documentVersionId!);
          hidden.delete(params.documentVersionId!);
          return {
            document_version_id: params.documentVersionId!,
            restored: true,
          };
        },
      );

    const { view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // Hide ver-1 -> Clear All -> Undo toast immediately dismissed & captured callback revoked.
    fireEvent.click(
      within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
        "gallery-card-hide",
      ),
    );
    await screen.findByRole("button", { name: "Undo" });
    const capturedUndo1 = getToastsSnapshot().find(
      (toast) => toast.action?.label === "Undo",
    )?.action?.onClick;
    expect(capturedUndo1).toBeTypeOf("function");

    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog1).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });
    act(() => {
      capturedUndo1?.();
    });
    expect(restoreCalls).toEqual([]);

    // Restore All -> Hide ver-1 -> second Clear All without unmounting -> Undo MUST dismiss again!
    fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("gallery-restore-all-button"),
      ).not.toBeInTheDocument();
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });

    fireEvent.click(
      within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
        "gallery-card-hide",
      ),
    );
    await screen.findByRole("button", { name: "Undo" });

    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog2).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    view.unmount();
  });

  it("isolates delayed Account 2 session replacement and rebinds passive session QueryObserver without synchronous reentrancy in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveClearS1: (() => void) | undefined;
    let session2GetCount = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        session2GetCount += 1;
        return {
          hidden_count: 0,
          items: [makeGalleryItem(1, { filename: "session-item.png" })],
          page: { has_more: false },
          rooms: [{ id: "room-studio", image_count: 1, name: "Shared Studio" }],
          total_count: 1,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolveClearS1 = resolve;
        });
        return { hidden_count: 1 };
      });

    const { queryClient, view } = renderGalleryInStrictMode(runtime);
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-alice",
      id: "session-1",
    });
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

    // Start Clear in session-1, then switch to Account 2 via clearTeamHubQueries() + delayed session hydration.
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveClearS1).toBeDefined());

    act(() => {
      clearTeamHubQueries(queryClient);
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-2",
      });
    });
    // Wait for Account 2's fresh initial gallery load after cache clear before resolving old session-1 Clear.
    await waitFor(() => expect(session2GetCount).toBe(2));

    const getsBeforeOldClearResolves = session2GetCount;
    resolveClearS1?.();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Stale session-1 Clear settlement MUST NOT invalidate session-2 caches or show session-1 toast.
    expect(session2GetCount).toBe(getsBeforeOldClearResolves);
    expect(getToastsSnapshot()).toHaveLength(0);

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[P2-1] unconditionally cancels superseded/in-flight All refreshes when Hide commits after Clear and recovers exact 32/32 including ver-31 in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const generated2 = [2, 3].map((n) =>
      makeGalleryItem(n, { filename: `p21-gen-${n}.png`, origin: "generated" }),
    );
    const uploads33 = [
      makeGalleryItem(1, { filename: "p21-up-1.png", origin: "uploaded" }),
      ...Array.from({ length: 32 }, (_, idx) =>
        makeGalleryItem(idx + 4, {
          filename: `p21-up-${idx + 4}.png`,
          origin: "uploaded",
        }),
      ),
    ];
    const hidden = new Set<string>();
    let holdFirstAllPage2 = false;
    let resolveFirstAllPage2: (() => void) | undefined;
    let holdSecondAllPage2 = false;
    let resolveSecondAllPage2: (() => void) | undefined;
    let resolveDeleteHttp: (() => void) | undefined;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const cursor = query.get("cursor");
          if (origin === "all" && cursor && holdFirstAllPage2) {
            holdFirstAllPage2 = false;
            await new Promise<void>((resolve) => {
              resolveFirstAllPage2 = resolve;
            });
          } else if (origin === "all" && cursor && holdSecondAllPage2) {
            holdSecondAllPage2 = false;
            await new Promise<void>((resolve) => {
              resolveSecondAllPage2 = resolve;
            });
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
        holdFirstAllPage2 = true;
        return { hidden_count: 2 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async ({ params }) => {
          hidden.add(params.documentVersionId!);
          await new Promise<void>((resolve) => {
            resolveDeleteHttp = resolve;
          });
          return undefined;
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
    await waitFor(() => expect(resolveFirstAllPage2).toBeDefined());

    // Supersede the held page-2 fetch via external query invalidation while its transport stays outstanding.
    holdSecondAllPage2 = true;
    void queryClient.invalidateQueries({
      queryKey: libraryGalleryTenantQueryKey("tenant-northstar"),
    });
    await waitFor(() => expect(resolveSecondAllPage2).toBeDefined());

    // Hide ver-1, settle replacement page 2 BEFORE DELETE ACK while first transport is still pending.
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveDeleteHttp).toBeDefined());

    resolveSecondAllPage2?.();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    // Deliver DELETE ACK while canceled transport #1 is STILL outstanding -> MUST unconditionally refresh to exact 32/32 including ver-31!
    resolveDeleteHttp?.();
    await waitFor(
      () => {
        const ids = screen
          .getAllByTestId("gallery-card")
          .map((el) => el.getAttribute("data-gallery-version-id"));
        expect(ids).toHaveLength(32);
        expect(ids).toContain("ver-31");
        expect(ids).not.toContain("ver-1");
      },
      { timeout: 5_000 },
    );

    // Late resolution of canceled transport #1 MUST NOT overwrite fresh 32/32 state.
    resolveFirstAllPage2?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.getAllByTestId("gallery-card")).toHaveLength(32);

    view.unmount();
  });

  it("[P2-2] never loses boundary item ver-31 when Hide on 30/35 is followed by Load More during pending DELETE ACK or after failed refresh in StrictMode", async () => {
    for (const schedule of ["during-delete", "after-failed-refresh"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploads35 = Array.from({ length: 35 }, (_, idx) =>
        makeGalleryItem(idx + 1, {
          filename: `p22-${schedule}-${idx + 1}.png`,
          origin: "uploaded",
        }),
      );
      const hidden = new Set<string>();
      let resolveDeleteHttp: (() => void) | undefined;
      let failFirstPostHideRefresh = schedule === "after-failed-refresh";

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const cursor = query.get("cursor");
          if (!cursor && hidden.has("ver-1") && failFirstPostHideRefresh) {
            failFirstPostHideRefresh = false;
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Post-Hide page 1 refresh failed",
            );
          }
          const visible = uploads35.filter(
            (item) => !hidden.has(item.document_version_id),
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
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          async ({ params }) => {
            hidden.add(params.documentVersionId!);
            if (schedule === "during-delete") {
              await new Promise<void>((resolve) => {
                resolveDeleteHttp = resolve;
              });
            }
            return undefined;
          },
        );

      const { view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

      const card1 = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
      fireEvent.click(within(card1).getByTestId("gallery-card-hide"));

      if (schedule === "during-delete") {
        await waitFor(() => expect(resolveDeleteHttp).toBeDefined());
        // Click Load More WHILE DELETE ACK is still pending (server already hid ver-1, shifting offset 30 -> ver-32..35).
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(33);
        });
        // Now DELETE ACK arrives -> unconditional cancel+invalidate refetches pages 1 & 2 recovering exact 34/34 including ver-31!
        resolveDeleteHttp?.();
        await waitFor(
          () => {
            const ids = screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id"));
            expect(ids).toHaveLength(34);
            expect(ids).toContain("ver-31");
            expect(ids).not.toContain("ver-1");
          },
          { timeout: 5_000 },
        );
      } else {
        // Post-Hide page 1 refresh fails -> Retry visible & isInvalidated stays true.
        expect(
          await screen.findByTestId("gallery-refresh-error"),
        ).toBeVisible();
        // Clicking Load More redirects to a clean page-1 refetch (recovering ver-31), then Load More loads ver-32..35 -> exact 34/34!
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(() => {
          const ids = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(ids).toHaveLength(30);
          expect(ids).toContain("ver-31");
          expect(ids).not.toContain("ver-1");
        });
        fireEvent.click(screen.getByTestId("gallery-load-more-button"));
        await waitFor(() => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(34);
        });
      }

      view.unmount();
      clearToasts();
    }
  });

  it("[P2-3] zero-count Clear (hidden_count=0) still invalidates stale All prefix so Load More after failed refresh recovers ver-1 across offset and keyset in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      const runtime = createTestTeamHubRuntime();
      const uploads31 = Array.from({ length: 31 }, (_, idx) =>
        makeGalleryItem(idx + 1, {
          filename: `p23-${paginationMode}-up-${idx + 1}.png`,
          origin: "uploaded",
        }),
      );
      const generated2 = [901, 902].map((n) =>
        makeGalleryItem(n, {
          filename: `p23-${paginationMode}-gen-${n}.png`,
          origin: "generated",
        }),
      );
      // Initially ver-1 is hidden by another client -> All caches ver-2..31.
      const hidden = new Set<string>(["ver-1"]);
      let failFirstAllRefresh = false;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const origin = query.get("origin") ?? "generated";
          const cursor = query.get("cursor");
          if (origin === "all" && !cursor && failFirstAllRefresh) {
            failFirstAllRefresh = false;
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Post-zero-Clear All refresh failed",
            );
          }
          const pool = [...uploads31, ...generated2];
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
        })
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          // Another client already restored ver-1 AND cleared both generated items -> server returns hidden_count=0!
          hidden.delete("ver-1");
          hidden.add("ver-901");
          hidden.add("ver-902");
          failFirstAllRefresh = true;
          return { hidden_count: 0 };
        });

      const { view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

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

      // Return to All -> first refresh fails -> Load More redirects to page-1 refetch recovering ver-1 (31/31)!
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(
        () => {
          const ids = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(ids).toContain("ver-1");
          expect(ids).toHaveLength(30);
        },
        { timeout: 5_000 },
      );
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(31);
      });

      view.unmount();
      clearToasts();
    }
  });

  it("[P2-4] fences cold Hidden GETs started before Hide or Clear commits so frozen pre-commit snapshots never land stale data in StrictMode", async () => {
    for (const mutationKind of ["hide", "clear"] as const) {
      const runtime = createTestTeamHubRuntime();
      const items = [
        makeGalleryItem(1, { filename: `p24-${mutationKind}-1.png` }),
        makeGalleryItem(2, { filename: `p24-${mutationKind}-2.png` }),
        makeGalleryItem(3, { filename: `p24-${mutationKind}-3.png` }),
        makeGalleryItem(4, { filename: `p24-${mutationKind}-4.png` }),
      ];
      // ver-4 is already hidden before the mutation starts (so pre-commit Hidden has 1 item).
      const hidden = new Set<string>(["ver-4"]);
      let resolveMutation: (() => void) | undefined;
      let holdColdHiddenGet = true;
      let resolveFrozenHiddenGet: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const hiddenOnly = query.get("hidden_only") === "true";
            if (hiddenOnly && holdColdHiddenGet) {
              holdColdHiddenGet = false;
              const frozenItems = items.filter((item) =>
                hidden.has(item.document_version_id),
              );
              await new Promise<void>((resolve) => {
                resolveFrozenHiddenGet = resolve;
              });
              return {
                hidden_count: frozenItems.length,
                items: frozenItems,
                page: { has_more: false },
                rooms: [],
                total_count: frozenItems.length,
              };
            }
            const visible = items.filter((item) =>
              hiddenOnly
                ? hidden.has(item.document_version_id)
                : !hidden.has(item.document_version_id),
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
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          async ({ params }) => {
            await new Promise<void>((resolve) => {
              resolveMutation = resolve;
            });
            hidden.add(params.documentVersionId!);
            return undefined;
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            await new Promise<void>((resolve) => {
              resolveMutation = resolve;
            });
            hidden.add("ver-1");
            hidden.add("ver-2");
            hidden.add("ver-3");
            return { hidden_count: 3 };
          },
        );

      const { view } = renderGalleryInStrictMode(runtime);
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

      // Start Hide or Clear (held in flight).
      if (mutationKind === "hide") {
        fireEvent.click(
          within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
            "gallery-card-hide",
          ),
        );
      } else {
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: /Clear gallery/i }),
        );
      }
      await waitFor(() => expect(resolveMutation).toBeDefined());

      // Open Hidden for the FIRST TIME while mutation is pending -> captures frozen 1-item snapshot.
      fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
      await waitFor(() => expect(resolveFrozenHiddenGet).toBeDefined());

      // Commit the mutation FIRST, then release the frozen pre-commit Hidden GET!
      resolveMutation?.();
      const expectedHiddenCount = mutationKind === "hide" ? 2 : 4;
      await waitFor(
        () => {
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(
            expectedHiddenCount,
          );
        },
        { timeout: 5_000 },
      );

      // Releasing the frozen pre-commit GET MUST NEVER overwrite Hidden with stale 1/2 or 1/4!
      resolveFrozenHiddenGet?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(
        expectedHiddenCount,
      );

      view.unmount();
      clearToasts();
    }
  });

  it("[P2-5] invalidates cached Hidden prefixes on Hide and single Restore so Load More after failed refresh recovers exact counts across offset and keyset in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      const runtime = createTestTeamHubRuntime();
      // ver-0 sorts AHEAD of ver-1..35; starts visible, while ver-1..35 start hidden.
      const leadVisible = makeGalleryItem(0, {
        filename: `p25-${paginationMode}-lead.png`,
        origin: "uploaded",
      });
      const initialHidden35 = Array.from({ length: 35 }, (_, idx) =>
        makeGalleryItem(idx + 1, {
          filename: `p25-${paginationMode}-hid-${idx + 1}.png`,
          origin: "uploaded",
        }),
      );
      const hidden = new Set<string>(
        initialHidden35.map((item) => item.document_version_id),
      );
      let failNextHiddenRefresh = false;

      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
          const hiddenOnly = query.get("hidden_only") === "true";
          const cursor = query.get("cursor");
          if (hiddenOnly && !cursor && failNextHiddenRefresh) {
            failNextHiddenRefresh = false;
            return teamHubErrorResponse(
              500,
              "INTERNAL_ERROR",
              "Hidden refresh failed",
            );
          }
          const pool = [leadVisible, ...initialHidden35];
          const filtered = pool.filter((item) =>
            hiddenOnly
              ? hidden.has(item.document_version_id)
              : !hidden.has(item.document_version_id),
          );
          let start = 0;
          if (cursor) {
            if (paginationMode === "offset") {
              start = Number(cursor.replace("off:", ""));
            } else {
              const idx = filtered.findIndex(
                (item) =>
                  item.document_version_id === cursor.replace("after:", ""),
              );
              start = idx >= 0 ? idx + 1 : filtered.length;
            }
          }
          const slice = filtered.slice(start, start + 30);
          const hasMore = start + 30 < filtered.length;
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
                image_count: filtered.length,
                name: "Shared Studio",
              },
            ],
            total_count: filtered.length,
          };
        })
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            failNextHiddenRefresh = true;
            return undefined;
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          ({ params }) => {
            hidden.delete(params.documentVersionId!);
            failNextHiddenRefresh = true;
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
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

      // Cache 30/35 Hidden items, return to All, hide lead ver-0, reopen Hidden -> refresh fails!
      fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

      fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      fireEvent.click(
        within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
          "gallery-card-hide",
        ),
      );
      await screen.findByRole("button", { name: "Undo" });

      fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();

      // Clicking Load More redirects to page-1 refetch recovering ver-0 (30/36 with has_more=true).
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(
        () => {
          const ids = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(ids).toContain("ver-0");
          expect(ids).toHaveLength(30);
        },
        { timeout: 5_000 },
      );

      // Single Restore on ver-0 while 30/36 are loaded -> refresh fails -> Load More redirects to page-1 refetch,
      // and loading the remaining page reaches exact 35/35 without ver-0!
      const card0 = screen
        .getAllByTestId("gallery-card")
        .find((el) => el.getAttribute("data-gallery-version-id") === "ver-0")!;
      fireEvent.click(within(card0).getByTestId("gallery-card-restore"));
      expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(
        () => {
          const ids = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(ids).toHaveLength(30);
          expect(ids).not.toContain("ver-0");
        },
        { timeout: 5_000 },
      );
      fireEvent.click(screen.getByTestId("gallery-load-more-button"));
      await waitFor(
        () => {
          const ids = screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id"));
          expect(ids).toHaveLength(35);
          expect(ids).not.toContain("ver-0");
        },
        { timeout: 5_000 },
      );

      view.unmount();
      clearToasts();
    }
  });

  it("[P3-1] clamps rendered total_count to >= unique loaded items even on no-op withoutVersions exits (36 loaded cards with stale total_count=32 displays 36 images) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const page1Items = Array.from({ length: 30 }, (_, idx) =>
      makeGalleryItem(idx + 1, { filename: `p31-${idx + 1}.png` }),
    );
    const page2Items = Array.from({ length: 6 }, (_, idx) =>
      makeGalleryItem(idx + 31, { filename: `p31-${idx + 31}.png` }),
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const cursor = query.get("cursor");
        if (!cursor) {
          return {
            hidden_count: 0,
            items: page1Items,
            page: { has_more: true, next_cursor: "off:30" },
            rooms: [
              { id: "room-studio", image_count: 32, name: "Shared Studio" },
            ],
            // Stale server page 1 reported 32 while 6 new items arrived on page 2 -> 36 unique loaded cards!
            total_count: 32,
          };
        }
        return {
          hidden_count: 0,
          items: page2Items,
          page: { has_more: false },
          rooms: [
            { id: "room-studio", image_count: 36, name: "Shared Studio" },
          ],
          total_count: 36,
        };
      },
    );

    const { view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(36);
    });
    expect(screen.getByTestId("gallery-total-count")).toHaveTextContent(
      "36 images",
    );

    view.unmount();
  });

  it("[P3-2] rejects stale pre-Clear cold All response with 3 or 7 pre-existing hidden items and lands exact server Hidden (6) / Hidden (10) in StrictMode", async () => {
    for (const preExistingHidden of [3, 7] as const) {
      const runtime = createTestTeamHubRuntime();
      const generated3 = [1, 2, 3].map((n) =>
        makeGalleryItem(n, {
          filename: `p32-${preExistingHidden}-gen-${n}.png`,
          origin: "generated",
        }),
      );
      const upload1 = makeGalleryItem(10, {
        filename: `p32-${preExistingHidden}-up-10.png`,
        origin: "uploaded",
      });
      let clearCommitted = false;
      let resolveClearPost: (() => void) | undefined;
      let holdColdAllGet = true;
      let resolveColdAllGet: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            if (origin === "all" && holdColdAllGet) {
              holdColdAllGet = false;
              const frozenHidden = preExistingHidden;
              await new Promise<void>((resolve) => {
                resolveColdAllGet = resolve;
              });
              // Pre-Clear frozen response reports preExistingHidden (3 or 7).
              return {
                hidden_count: frozenHidden,
                items: [upload1, ...generated3],
                page: { has_more: false },
                rooms: [],
                total_count: 4,
              };
            }
            const visible = clearCommitted
              ? origin === "all"
                ? [upload1]
                : []
              : origin === "all"
                ? [upload1, ...generated3]
                : generated3;
            return {
              hidden_count: clearCommitted
                ? preExistingHidden + 3
                : preExistingHidden,
              items: visible,
              page: { has_more: false },
              rooms: [],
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
            return { hidden_count: 3 };
          },
        );

      const { view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=generated",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

      // Start Clear Generated (held), then open cold All -> freezes pre-Clear response with 3 or 7 hidden.
      fireEvent.click(screen.getByTestId("gallery-clear-button"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Clear gallery/i }),
      );
      await waitFor(() => expect(resolveClearPost).toBeDefined());

      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => expect(resolveColdAllGet).toBeDefined());

      // Commit Clear -> generation fence cancels cold pre-Clear All GET and lands exact server Hidden (6) / Hidden (10)!
      resolveClearPost?.();
      await waitFor(() => {
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          `Hidden (${preExistingHidden + 3})`,
        );
      });

      // Releasing the frozen pre-Clear cold All GET MUST NOT overwrite with stale Hidden (3) or (7)!
      resolveColdAllGet?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        `Hidden (${preExistingHidden + 3})`,
      );

      view.unmount();
      clearToasts();
    }
  });

  it("[P3-3] retains 0 evicted search Query objects in settled mutation contexts or scope state after 80 searches + Clear/Hide + GC in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const hidden = new Set<string>();
    const items = [
      makeGalleryItem(1, { filename: "p33-1.png", origin: "generated" }),
      makeGalleryItem(2, { filename: "p33-2.png", origin: "uploaded" }),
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
          return undefined;
        },
      );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
      "tenant-northstar",
      { gcTime: 25 },
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // Seed 80 distinct search queries in the active auth scope, execute Clear + Hide, then let all 80 expire via GC.
    const activeScopeKey = getCurrentGalleryScopeKey(
      queryClient,
      "tenant-northstar",
    );
    for (let i = 0; i < 80; i += 1) {
      queryClient.setQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(
        libraryGalleryQueryKey(
          "tenant-northstar",
          {
            origin: "all",
            query: `p33-gc-search-${i}`,
            roomId: "",
          },
          activeScopeKey,
        ),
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

    fireEvent.click(screen.getByRole("tab", { name: "All images" }));
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });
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
            return typeof q === "string" && q.startsWith("p33-gc-search-");
          });
        expect(remainingSearches).toHaveLength(0);
      },
      { timeout: 5_000 },
    );

    // Verify EVERY settled mutation context holds ONLY primitive scope metadata (ZERO Query/Set references!).
    const mutations = queryClient.getMutationCache().getAll();
    expect(mutations.length).toBeGreaterThanOrEqual(2);
    for (const mutation of mutations) {
      const ctx = mutation.state.context as Record<string, unknown> | undefined;
      if (!ctx) continue;
      for (const value of Object.values(ctx)) {
        expect(value instanceof Set).toBe(false);
        expect(value instanceof Map).toBe(false);
        expect(
          typeof value === "object" && value !== null && "queryHash" in value,
        ).toBe(false);
      }
    }

    view.unmount();
    clearToasts();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // R16 Plan A-2 Final Closure Regression Tests (#6534424742: P1-1, P2-1..P2-4, P3-1..P3-2)
  // ---------------------------------------------------------------------------

  it("[R16 P1-1] isolates same-tenant Account A -> Account B replacement without clearTeamHubQueries (0 blended items, fresh Account B page 1) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountAItems = Array.from({ length: 35 }, (_, idx) =>
      makeGalleryItem(idx + 1, {
        filename: `acct-a-${idx + 1}.png`,
        origin: "uploaded",
      }),
    );
    const accountBItems = Array.from({ length: 5 }, (_, idx) =>
      makeGalleryItem(idx + 131, {
        filename: `acct-b-${idx + 131}.png`,
        origin: "uploaded",
      }),
    );
    let currentAccount: "A" | "B" = "A";
    let resolveAccountAPage2: (() => void) | undefined;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      async ({ query }) => {
        const cursor = query.get("cursor");
        if (currentAccount === "A" && cursor) {
          await new Promise<void>((resolve) => {
            resolveAccountAPage2 = resolve;
          });
        }
        const pool = currentAccount === "A" ? accountAItems : accountBItems;
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = pool.slice(start, start + 30);
        const hasMore = start + 30 < pool.length;
        return {
          hidden_count: currentAccount === "A" ? 4 : 0,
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
      },
    );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-alice",
      id: "session-a",
    });
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (4)",
    );

    // Hold Account A's page 2 in flight, then switch to Account B on the SAME tenant & QueryClient WITHOUT clearTeamHubQueries()!
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => expect(resolveAccountAPage2).toBeDefined());

    currentAccount = "B";
    act(() => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-b",
      });
    });

    // Release Account A's held page 2 -> MUST NEVER blend Account A items or hidden count into Account B!
    resolveAccountAPage2?.();
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"))
        .sort();
      expect(ids).toEqual([
        "ver-131",
        "ver-132",
        "ver-133",
        "ver-134",
        "ver-135",
      ]);
    });
    expect(
      screen.queryByTestId("gallery-hidden-toggle"),
    ).not.toBeInTheDocument();

    view.unmount();
  });

  it("[R16 P2-1] keeps per-item Hide and Restore locks and pending overlays active through held refresh settlement (1 request, 1 toast) and releases cleanly on failed refresh in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "p21-fast-1.png" }),
      makeGalleryItem(2, { filename: "p21-fast-2.png" }),
    ];
    const hidden = new Set<string>();
    let deleteCalls = 0;
    let restoreCalls = 0;
    let holdPostHideRefresh = false;
    let resolvePostHideRefresh: (() => void) | undefined;
    let failPostRestoreRefresh = false;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const hiddenOnly = query.get("hidden_only") === "true";
          if (!hiddenOnly && holdPostHideRefresh) {
            holdPostHideRefresh = false;
            await new Promise<void>((resolve) => {
              resolvePostHideRefresh = resolve;
            });
          }
          if (hiddenOnly && failPostRestoreRefresh) {
            failPostRestoreRefresh = false;
            return teamHubErrorResponse(
              503,
              "UNAVAILABLE",
              "Post-Restore refresh unavailable",
            );
          }
          const visible = items.filter((item) =>
            hiddenOnly
              ? hidden.has(item.document_version_id)
              : !hidden.has(item.document_version_id),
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
        },
      )
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          deleteCalls += 1;
          hidden.add(params.documentVersionId!);
          holdPostHideRefresh = true;
          return undefined;
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        ({ params }) => {
          restoreCalls += 1;
          hidden.delete(params.documentVersionId!);
          failPostRestoreRefresh = true;
          return {
            document_version_id: params.documentVersionId!,
            restored: true,
          };
        },
      );

    const { view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // Fast Hide ACK while post-Hide refresh is held -> ver-1 stays hidden (no stale card resurrection) -> strictly 1 DELETE & 1 Undo toast!
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolvePostHideRefresh).toBeDefined());
    expect(deleteCalls).toBe(1);
    expect(
      screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id")),
    ).toEqual(["ver-2"]);

    resolvePostHideRefresh?.();
    await screen.findByRole("button", { name: "Undo" });
    expect(deleteCalls).toBe(1);
    expect(
      getToastsSnapshot().filter((toast) => toast.action?.label === "Undo"),
    ).toHaveLength(1);

    // Open Hidden -> Restore ver-1 while post-Restore refresh fails 503 -> lock & overlay release cleanly (not wedged!) and Restore settles with 1 POST!
    fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    fireEvent.click(
      within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
        "gallery-card-restore",
      ),
    );
    await waitFor(() => {
      expect(restoreCalls).toBe(1);
      expect(
        getToastsSnapshot().some((toast) =>
          toast.message.includes("Restored to gallery"),
        ),
      ).toBe(true);
    });

    view.unmount();
  });

  it("[R16 P2-2] pauses automatic grid sentinel and Lightbox pagination under persistent 503 after Hide (0 loop requests) while manual Retry recovers cleanly in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads35 = Array.from({ length: 35 }, (_, idx) =>
      makeGalleryItem(idx + 1, {
        filename: `r16-p22-${idx + 1}.png`,
        origin: "uploaded",
      }),
    );
    const hidden = new Set<string>();
    let persistent503 = false;
    let page1RequestsAfterHide = 0;
    const activeObserverCallbacks = new Set<IntersectionObserverCallback>();

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "";
      readonly scrollMargin = "";
      readonly thresholds = [];
      private readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
        activeObserverCallbacks.add(callback);
      }
      disconnect() {
        activeObserverCallbacks.delete(this.callback);
      }
      observe() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      unobserve() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const cursor = query.get("cursor");
        if (!cursor && hidden.has("ver-1")) {
          page1RequestsAfterHide += 1;
          if (persistent503) {
            return teamHubErrorResponse(503, "UNAVAILABLE", "Persistent 503");
          }
        }
        const visible = uploads35.filter(
          (item) => !hidden.has(item.document_version_id),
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
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden.add(params.documentVersionId!);
          persistent503 = true;
          return undefined;
        },
      );

    const { view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

    // Hide ver-1 -> post-Hide page-1 refresh fails with persistent 503.
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();
    const countAfterInitial503 = page1RequestsAfterHide;
    expect(countAfterInitial503).toBe(1);

    // Trigger grid IntersectionObserver repeatedly AND open Lightbox on the last loaded image (ver-30) -> ZERO extra automatic requests!
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(activeObserverCallbacks.size).toBeGreaterThan(0);
    act(() => {
      for (const cb of [...activeObserverCallbacks]) {
        cb(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      }
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect r16-p22-30.png" }),
    );
    expect(await screen.findByTestId("gallery-lightbox-close")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(page1RequestsAfterHide).toBe(countAfterInitial503);

    // Close Lightbox, recover backend, and click manual Retry -> recovers exact post-Hide page 1 (ver-31 present)!
    fireEvent.click(screen.getByTestId("gallery-lightbox-close"));
    persistent503 = false;
    fireEvent.click(
      within(screen.getByTestId("gallery-refresh-error")).getByRole("button", {
        name: "Retry",
      }),
    );
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toHaveLength(30);
      expect(ids).toContain("ver-31");
      expect(ids).not.toContain("ver-1");
    });

    view.unmount();
  });

  it("[R16 P2-3] blocks Lightbox Restore rapid double-click across auto-advancement so only ver-1 is restored (0 accidental restore of ver-2) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "lb-restore-1.png" }),
      makeGalleryItem(2, { filename: "lb-restore-2.png" }),
      makeGalleryItem(3, { filename: "lb-restore-3.png" }),
    ];
    const hidden = new Set<string>(["ver-1", "ver-2", "ver-3"]);
    const restoredIds: string[] = [];
    let resolveRestore1: (() => void) | undefined;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const hiddenOnly = query.get("hidden_only") === "true";
        const visible = items.filter((item) =>
          hiddenOnly
            ? hidden.has(item.document_version_id)
            : !hidden.has(item.document_version_id),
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
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        async ({ params }) => {
          const id = params.documentVersionId!;
          restoredIds.push(id);
          if (id === "ver-1") {
            await new Promise<void>((resolve) => {
              resolveRestore1 = resolve;
            });
          }
          hidden.delete(id);
          return { document_version_id: id, restored: true };
        },
      );

    const { view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&hidden=1",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

    fireEvent.click(
      screen.getByRole("button", { name: "Inspect lb-restore-1.png" }),
    );
    const restoreBtn = await screen.findByTestId("gallery-lightbox-restore");
    // Double-click Restore while ver-1 POST is pending and Lightbox auto-advances to ver-2!
    fireEvent.click(restoreBtn);
    fireEvent.click(restoreBtn);
    await waitFor(() => expect(resolveRestore1).toBeDefined());
    expect(restoredIds).toEqual(["ver-1"]);

    resolveRestore1?.();
    await waitFor(() => {
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(restoredIds).toEqual(["ver-1"]);

    view.unmount();
  });

  it("[R16 P2-4] isolates Account A pending Restore and Restore All locks so Account B single Restore and Restore All remain immediately actionable after clearTeamHubQueries in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const item1 = makeGalleryItem(1, { filename: "p24-shared-ver1.png" });
    const item2 = makeGalleryItem(2, { filename: "p24-shared-ver2.png" });
    let currentAccount: "A" | "B" = "A";
    const hiddenByAccount: Record<"A" | "B", Set<string>> = {
      A: new Set(["ver-1", "ver-2"]),
      B: new Set(["ver-1", "ver-2"]),
    };
    const restoreRequests: Array<{ account: string; id: string }> = [];
    const restoreAllRequests: string[] = [];
    let resolveAccountARestore1: (() => void) | undefined;
    let resolveAccountARestoreAll: (() => void) | undefined;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const hiddenOnly = query.get("hidden_only") === "true";
        const hidden = hiddenByAccount[currentAccount];
        const visible = [item1, item2].filter((item) =>
          hiddenOnly
            ? hidden.has(item.document_version_id)
            : !hidden.has(item.document_version_id),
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
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        async ({ params }) => {
          const acct = currentAccount;
          const id = params.documentVersionId!;
          restoreRequests.push({ account: acct, id });
          if (acct === "A" && id === "ver-1") {
            await new Promise<void>((resolve) => {
              resolveAccountARestore1 = resolve;
            });
          }
          hiddenByAccount[acct].delete(id);
          return { document_version_id: id, restored: true };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/restore-all",
        async () => {
          const acct = currentAccount;
          restoreAllRequests.push(acct);
          if (acct === "A") {
            await new Promise<void>((resolve) => {
              resolveAccountARestoreAll = resolve;
            });
          }
          const count = hiddenByAccount[acct].size;
          hiddenByAccount[acct].clear();
          return { restored_count: count };
        },
      );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&hidden=1",
    );
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-alice",
      id: "session-a",
    });
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    // Hold BOTH Account A's single Restore (ver-1) AND Account A's Restore All in flight!
    const cardA1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(cardA1).getByTestId("gallery-card-restore"));
    await waitFor(() => expect(resolveAccountARestore1).toBeDefined());

    fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
    await waitFor(() => expect(resolveAccountARestoreAll).toBeDefined());
    expect(screen.getByTestId("gallery-restore-all-button")).toBeDisabled();

    // Switch to Account B via clearTeamHubQueries() + hydrate Account B while Account A's mutations are STILL pending!
    currentAccount = "B";
    act(() => {
      clearTeamHubQueries(queryClient);
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-b",
      });
    });

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    // Account B's Restore All button MUST be immediately enabled (NOT disabled by Account A)!
    expect(screen.getByTestId("gallery-restore-all-button")).toBeEnabled();

    // Account B can immediately restore ver-1 (NOT swallowed by Account A's lock)!
    const cardB1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(cardB1).getByTestId("gallery-card-restore"));
    await waitFor(() => {
      expect(restoreRequests).toEqual([
        { account: "A", id: "ver-1" },
        { account: "B", id: "ver-1" },
      ]);
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });

    // Account B can also run Restore All while Account A's Restore All is still pending!
    fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
    await waitFor(() => {
      expect(restoreAllRequests).toEqual(["A", "B"]);
    });

    resolveAccountARestore1?.();
    resolveAccountARestoreAll?.();
    view.unmount();
  });

  it("[R16 P3-1] omits stale Hidden (N) badge during 503 post-Clear refresh failure and restores exact server count on Retry in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const generated3 = [1, 2, 3].map((n) =>
      makeGalleryItem(n, { filename: `p31-gen-${n}.png`, origin: "generated" }),
    );
    const upload1 = makeGalleryItem(10, {
      filename: "p31-up-10.png",
      origin: "uploaded",
    });
    let clearCommitted = false;
    let failAllRefresh = false;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const origin = query.get("origin") ?? "generated";
        if (origin === "all" && failAllRefresh) {
          return teamHubErrorResponse(503, "UNAVAILABLE", "Refresh failed");
        }
        const visible = clearCommitted
          ? origin === "all"
            ? [upload1]
            : []
          : origin === "all"
            ? [upload1, ...generated3]
            : generated3;
        return {
          hidden_count: clearCommitted ? 6 : 3,
          items: visible,
          page: { has_more: false },
          rooms: [],
          total_count: visible.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
        clearCommitted = true;
        failAllRefresh = true;
        return { hidden_count: 3 };
      });

    const { view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(4);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (3)",
    );

    // Switch to AI generated -> Clear Generated -> return to All where refresh fails 503!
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
    // Stale numeric badge "(3)" MUST be omitted during 503 refresh failure!
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      /^Hidden$/,
    );

    // Recover server and click Retry -> authoritative "Hidden (6)" appears!
    failAllRefresh = false;
    fireEvent.click(
      within(screen.getByTestId("gallery-refresh-error")).getByRole("button", {
        name: "Retry",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        "Hidden (6)",
      );
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });

    view.unmount();
  });

  it("[R16 P3-2] manual setQueryData cannot falsely certify a stale post-mutation prefix without a real network page-1 success in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads35 = Array.from({ length: 35 }, (_, idx) =>
      makeGalleryItem(idx + 1, {
        filename: `p32-manual-${idx + 1}.png`,
        origin: "uploaded",
      }),
    );
    const hidden = new Set<string>();
    let failFirstPostHideRefresh = true;
    const requestedCursorsAfterHide: Array<string | null> = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const cursor = query.get("cursor");
        if (hidden.has("ver-1")) {
          requestedCursorsAfterHide.push(cursor);
          if (!cursor && failFirstPostHideRefresh) {
            failFirstPostHideRefresh = false;
            return teamHubErrorResponse(503, "UNAVAILABLE", "Refresh failed");
          }
        }
        const visible = uploads35.filter(
          (item) => !hidden.has(item.document_version_id),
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
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden.add(params.documentVersionId!);
          return undefined;
        },
      );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

    // Hide ver-1 -> post-Hide page-1 refresh fails 503.
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    expect(await screen.findByTestId("gallery-refresh-error")).toBeVisible();

    // Manually mutate query via setQueryData (bumps dataUpdateCount without a real network page-1 success!).
    const activeScope = getCurrentGalleryScopeKey(
      queryClient,
      "tenant-northstar",
    );
    const allKey = libraryGalleryQueryKey(
      "tenant-northstar",
      { origin: "all", query: "", roomId: "" },
      activeScope,
    );
    act(() => {
      queryClient.setQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(
        allKey,
        (current) => (current ? { ...current } : current),
      );
    });

    // Clicking Load More MUST STILL refetch from page 1 (cursor=null), NEVER append offset cursor "off:30" onto stale page 1!
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toHaveLength(30);
      expect(ids).toContain("ver-31");
      expect(ids).not.toContain("ver-1");
    });
    expect(requestedCursorsAfterHide).toEqual([null, null]);

    view.unmount();
  });

  // ---------------------------------------------------------------------------
  // R17 Plan A-2 Final Closure Regression Tests (#6534739372: P1-1, P2-1..P2-2, P3-1..P3-3)
  // ---------------------------------------------------------------------------

  it("[R17 P1-1] isolates unresolved cold /v0/me gallery data from resolved Account B (never mixes 30 A + 5 B or borrows A hidden count) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountAItems = Array.from({ length: 35 }, (_, idx) =>
      makeGalleryItem(idx + 1, {
        filename: `cold-a-${idx + 1}.png`,
        origin: "uploaded",
      }),
    );
    const accountBItems = Array.from({ length: 5 }, (_, idx) =>
      makeGalleryItem(idx + 201, {
        filename: `cold-b-${idx + 201}.png`,
        origin: "uploaded",
      }),
    );
    let activeAccount: "A" | "B" = "A";
    let resolveIdentityMe: (() => void) | undefined;

    runtime.server
      .on("GET", "/v0/me", async () => {
        await new Promise<void>((resolve) => {
          resolveIdentityMe = resolve;
        });
        return {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [
            {
              created_at: "2026-12-25T00:00:00Z",
              display_name: "Bob",
              id: "actor-bob",
              kind: "human",
              tenant_id: "tenant-northstar",
            },
          ],
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const cursor = query.get("cursor");
        const pool = activeAccount === "A" ? accountAItems : accountBItems;
        const start = cursor ? Number(cursor.replace("off:", "")) : 0;
        const slice = pool.slice(start, start + 30);
        const hasMore = start + 30 < pool.length;
        return {
          hidden_count: activeAccount === "A" ? 4 : 0,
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
      });

    // Cold mount with NO pre-seeded identity so /v0/me stays pending while Account A's 30 cards load.
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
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
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&origin=all"],
      },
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

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
    expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
      "Hidden (4)",
    );
    await waitFor(() => expect(resolveIdentityMe).toBeDefined());

    // Hydrate /v0/me as Account B -> unresolved->resolved scope transition MUST fetch clean Account B page 1!
    activeAccount = "B";
    resolveIdentityMe?.();
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"))
        .sort();
      expect(ids).toEqual([
        "ver-201",
        "ver-202",
        "ver-203",
        "ver-204",
        "ver-205",
      ]);
    });
    expect(
      screen.queryByTestId("gallery-hidden-toggle"),
    ).not.toBeInTheDocument();

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R17 P2-1] holds Hide and Restore locks and pending projections across overlapping superseding mutations (0 duplicate 1,2,1 requests or toasts) and releases on 503 in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "overlap-1.png" }),
      makeGalleryItem(2, { filename: "overlap-2.png" }),
      makeGalleryItem(3, { filename: "overlap-3.png" }),
    ];
    const hidden = new Set<string>();
    const deleteIds: string[] = [];
    const restoreIds: string[] = [];
    let visibleRefreshCount = 0;
    let resolveVisibleRefresh1: (() => void) | undefined;
    let resolveVisibleRefresh2: (() => void) | undefined;
    let hiddenRefreshCount = 0;
    let resolveHiddenRefresh1: (() => void) | undefined;
    let resolveHiddenRefresh2: (() => void) | undefined;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const hiddenOnly = query.get("hidden_only") === "true";
          if (!hiddenOnly && deleteIds.length > 0) {
            visibleRefreshCount += 1;
            if (visibleRefreshCount === 1) {
              await new Promise<void>((resolve) => {
                resolveVisibleRefresh1 = resolve;
              });
            } else if (visibleRefreshCount === 2) {
              await new Promise<void>((resolve) => {
                resolveVisibleRefresh2 = resolve;
              });
            }
          }
          if (hiddenOnly && restoreIds.length > 0) {
            hiddenRefreshCount += 1;
            if (hiddenRefreshCount === 1) {
              await new Promise<void>((resolve) => {
                resolveHiddenRefresh1 = resolve;
              });
            } else if (hiddenRefreshCount === 2) {
              await new Promise<void>((resolve) => {
                resolveHiddenRefresh2 = resolve;
              });
              return teamHubErrorResponse(
                503,
                "UNAVAILABLE",
                "Superseding restore refresh failed",
              );
            }
          }
          const visible = items.filter((item) =>
            hiddenOnly
              ? hidden.has(item.document_version_id)
              : !hidden.has(item.document_version_id),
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
        },
      )
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          const id = params.documentVersionId!;
          deleteIds.push(id);
          hidden.add(id);
          return undefined;
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        ({ params }) => {
          const id = params.documentVersionId!;
          restoreIds.push(id);
          hidden.delete(id);
          return { document_version_id: id, restored: true };
        },
      );

    const { view } = renderGalleryInStrictMode(runtime);
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

    // Hide ver-1 -> hold refresh 1 -> Hide ver-2 -> cancels refresh 1 & holds refresh 2.
    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveVisibleRefresh1).toBeDefined());

    const card2 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-2")!;
    fireEvent.click(within(card2).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolveVisibleRefresh2).toBeDefined());

    // Even after cancelQueries settled refresh 1, ver-1 MUST NOT resurrect while refresh 2 is held!
    resolveVisibleRefresh1?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id")),
    ).toEqual(["ver-3"]);
    expect(deleteIds).toEqual(["ver-1", "ver-2"]);

    resolveVisibleRefresh2?.();
    await waitFor(() => {
      expect(
        getToastsSnapshot().filter((toast) => toast.action?.label === "Undo"),
      ).toHaveLength(2);
    });
    expect(deleteIds).toEqual(["ver-1", "ver-2"]);

    // Switch to Hidden view -> overlapping Restore ver-1 (hold refresh 1) + Restore ver-2 (hold refresh 2 -> 503).
    clearToasts();
    fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

    const hiddenCard1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(hiddenCard1).getByTestId("gallery-card-restore"));
    await waitFor(() => expect(resolveHiddenRefresh1).toBeDefined());

    const hiddenCard2 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-2")!;
    fireEvent.click(within(hiddenCard2).getByTestId("gallery-card-restore"));
    await waitFor(() => expect(resolveHiddenRefresh2).toBeDefined());

    // ver-1 MUST stay projected out while refresh 2 is held!
    resolveHiddenRefresh1?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
    expect(restoreIds).toEqual(["ver-1", "ver-2"]);

    // Even when superseding refresh 2 returns 503, both Restore locks release cleanly (0 wedge, 2 toasts, 0 duplicates).
    resolveHiddenRefresh2?.();
    await waitFor(() => {
      expect(
        getToastsSnapshot().filter((toast) =>
          toast.message.includes("Restored to gallery"),
        ),
      ).toHaveLength(2);
    });
    expect(restoreIds).toEqual(["ver-1", "ver-2"]);

    view.unmount();
  });

  it("[R17 P2-2] cancelling page-1 refresh between queryFn return and QueryCache commit never certifies stale prefix in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const uploads35 = Array.from({ length: 35 }, (_, idx) =>
      makeGalleryItem(idx + 1, {
        filename: `p22-commit-${idx + 1}.png`,
        origin: "uploaded",
      }),
    );
    const hidden = new Set<string>();
    let holdPostHideRefresh = true;
    let resolvePostHideRefresh: (() => void) | undefined;
    const requestedCursorsAfterHide: Array<string | null> = [];

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        async ({ query }) => {
          const cursor = query.get("cursor");
          if (hidden.has("ver-1")) {
            requestedCursorsAfterHide.push(cursor);
            if (!cursor && holdPostHideRefresh) {
              holdPostHideRefresh = false;
              await new Promise<void>((resolve) => {
                resolvePostHideRefresh = resolve;
              });
            }
          }
          const visible = uploads35.filter(
            (item) => !hidden.has(item.document_version_id),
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
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hidden.add(params.documentVersionId!);
          return undefined;
        },
      );

    const { queryClient, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&origin=all",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);

    const activeScope = getCurrentGalleryScopeKey(
      queryClient,
      "tenant-northstar",
    );
    const allKey = libraryGalleryQueryKey(
      "tenant-northstar",
      { origin: "all", query: "", roomId: "" },
      activeScope,
    );

    const card1 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-1")!;
    fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
    await waitFor(() => expect(resolvePostHideRefresh).toBeDefined());

    // Release the post-Hide page-1 HTTP response and cancel in the microtask
    // window AFTER queryFn returns and BEFORE TanStack Query commits setData!
    resolvePostHideRefresh?.();
    await Promise.resolve();
    await Promise.resolve();
    await queryClient.cancelQueries({ exact: true, queryKey: allKey });

    // Wait for mutation settlement -> stale prefix still has ver-1 in cache (commit was cancelled).
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    const cachedAfterCancel =
      queryClient.getQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(allKey);
    expect(
      cachedAfterCancel?.pages[0]?.items.some(
        (item) => item.document_version_id === "ver-1",
      ),
    ).toBe(true);

    // Clicking Load More MUST refuse to append cursor "off:30" onto the uncertified stale prefix
    // and instead fetch fresh page 1 -> then Load More recovers exact 34/34 (ver-1 absent, ver-31 present)!
    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toHaveLength(30);
      expect(ids).toContain("ver-31");
      expect(ids).not.toContain("ver-1");
    });
    expect(requestedCursorsAfterHide).toEqual([null, null]);

    fireEvent.click(screen.getByTestId("gallery-load-more-button"));
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"));
      expect(ids).toHaveLength(34);
      expect(ids).toContain("ver-31");
      expect(ids).not.toContain("ver-1");
    });

    view.unmount();
  });

  it("[R17 P3-1] manual setQueryData after Clear + 503 and cold search never resurrect stale Hidden (3)/(7) counts in StrictMode", async () => {
    for (const preExistingHidden of [3, 7] as const) {
      const runtime = createTestTeamHubRuntime();
      const generated3 = [1, 2, 3].map((n) =>
        makeGalleryItem(n, {
          filename: `r17-p31-${preExistingHidden}-gen-${n}.png`,
          origin: "generated",
        }),
      );
      const upload1 = makeGalleryItem(10, {
        filename: `r17-p31-${preExistingHidden}-up-10.png`,
        origin: "uploaded",
      });
      let clearCommitted = false;
      let failAllRefresh = false;
      let holdColdSearch = false;
      let resolveColdSearch: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const origin = query.get("origin") ?? "generated";
            const q = query.get("q") ?? "";
            if (q && holdColdSearch) {
              holdColdSearch = false;
              await new Promise<void>((resolve) => {
                resolveColdSearch = resolve;
              });
            }
            if (origin === "all" && !q && failAllRefresh) {
              return teamHubErrorResponse(503, "UNAVAILABLE", "Refresh failed");
            }
            const visible = clearCommitted
              ? origin === "all"
                ? [upload1]
                : []
              : origin === "all"
                ? [upload1, ...generated3]
                : generated3;
            return {
              hidden_count: clearCommitted
                ? preExistingHidden + 3
                : preExistingHidden,
              items: visible,
              page: { has_more: false },
              rooms: [],
              total_count: visible.length,
            };
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          clearCommitted = true;
          failAllRefresh = true;
          return { hidden_count: 3 };
        });

      const { queryClient, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(4);
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        `Hidden (${preExistingHidden})`,
      );

      // Clear Generated while All refresh fails 503.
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
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        /^Hidden$/,
      );

      // Manual no-op setQueryData clears query.isError -> MUST STILL NOT restore stale Hidden (3)/(7)!
      const activeScope = getCurrentGalleryScopeKey(
        queryClient,
        "tenant-northstar",
      );
      const allKey = libraryGalleryQueryKey(
        "tenant-northstar",
        { origin: "all", query: "", roomId: "" },
        activeScope,
      );
      act(() => {
        queryClient.setQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(
          allKey,
          (current) => current,
        );
      });
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        /^Hidden$/,
      );

      // Open a cold search while its network response is held -> fallback MUST skip stale All (freshGen=0)
      // and NEVER flash stale Hidden (3)/(7); only committed fresh count (6)/(10) is eligible!
      holdColdSearch = true;
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "poster" },
      });
      await waitFor(() => expect(resolveColdSearch).toBeDefined());
      expect(screen.getByTestId("gallery-hidden-toggle")).not.toHaveTextContent(
        `Hidden (${preExistingHidden})`,
      );
      expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
        `Hidden (${preExistingHidden + 3})`,
      );

      resolveColdSearch?.();
      await waitFor(() => {
        expect(screen.getByTestId("gallery-hidden-toggle")).toHaveTextContent(
          `Hidden (${preExistingHidden + 3})`,
        );
      });

      view.unmount();
      clearToasts();
    }
  });

  it("[R17 P3-2] allows Lightbox Restore on a deliberately navigated different image (ver-3) after 400ms cooldown while ver-1 POST is still in flight in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "r17-lb-1.png" }),
      makeGalleryItem(2, { filename: "r17-lb-2.png" }),
      makeGalleryItem(3, { filename: "r17-lb-3.png" }),
    ];
    const hidden = new Set<string>(["ver-1", "ver-2", "ver-3"]);
    const restoredIds: string[] = [];
    let resolveRestore1: (() => void) | undefined;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const hiddenOnly = query.get("hidden_only") === "true";
        const visible = items.filter((item) =>
          hiddenOnly
            ? hidden.has(item.document_version_id)
            : !hidden.has(item.document_version_id),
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
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        async ({ params }) => {
          const id = params.documentVersionId!;
          restoredIds.push(id);
          if (id === "ver-1") {
            await new Promise<void>((resolve) => {
              resolveRestore1 = resolve;
            });
          }
          hidden.delete(id);
          return { document_version_id: id, restored: true };
        },
      );

    const { view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&hidden=1",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(3);

    fireEvent.click(
      screen.getByRole("button", { name: "Inspect r17-lb-1.png" }),
    );
    expect(await screen.findByTestId("gallery-lightbox-restore")).toBeVisible();

    // Restore ver-1 (held in flight) -> Lightbox auto-advances to ver-2 and blocks immediate double-click.
    fireEvent.click(screen.getByTestId("gallery-lightbox-restore"));
    await waitFor(() => expect(resolveRestore1).toBeDefined());
    expect(screen.getByTestId("gallery-lightbox-restore")).toBeDisabled();
    fireEvent.click(screen.getByTestId("gallery-lightbox-restore"));
    expect(restoredIds).toEqual(["ver-1"]);

    // Wait past 400ms gesture cooldown and deliberately navigate from ver-2 to ver-3 -> Restore on ver-3 MUST work while ver-1 is still pending!
    await new Promise((resolve) => setTimeout(resolve, 440));
    fireEvent.click(screen.getByTestId("gallery-lightbox-next"));
    await waitFor(() => {
      expect(screen.getByTestId("gallery-lightbox-restore")).toHaveAttribute(
        "aria-label",
        expect.stringContaining("r17-lb-3.png"),
      );
      expect(screen.getByTestId("gallery-lightbox-restore")).not.toBeDisabled();
    });

    fireEvent.click(screen.getByTestId("gallery-lightbox-restore"));
    await waitFor(() => expect(restoredIds).toEqual(["ver-1", "ver-3"]));

    resolveRestore1?.();
    await waitFor(() => {
      expect(restoredIds).toEqual(["ver-1", "ver-3"]);
    });

    view.unmount();
  });

  it("[R17 P3-3] late final Restore and Restore All refresh settlement never overwrites newer ?tab=gallery&origin=all navigation in StrictMode", async () => {
    for (const mode of ["single", "all"] as const) {
      const runtime = createTestTeamHubRuntime();
      const item1 = makeGalleryItem(1, {
        filename: `r17-url-${mode}-1.png`,
        origin: "uploaded",
      });
      const hidden = new Set<string>(["ver-1"]);
      let holdPostRestoreRefresh = false;
      let resolvePostRestoreRefresh: (() => void) | undefined;

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const hiddenOnly = query.get("hidden_only") === "true";
            if (hiddenOnly && holdPostRestoreRefresh) {
              holdPostRestoreRefresh = false;
              await new Promise<void>((resolve) => {
                resolvePostRestoreRefresh = resolve;
              });
            }
            const visible = hiddenOnly
              ? hidden.has("ver-1")
                ? [item1]
                : []
              : !hidden.has("ver-1")
                ? [item1]
                : [];
            return {
              hidden_count: hidden.size,
              items: visible,
              page: { has_more: false },
              rooms: [],
              total_count: visible.length,
            };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          ({ params }) => {
            hidden.delete(params.documentVersionId!);
            holdPostRestoreRefresh = true;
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
            hidden.clear();
            holdPostRestoreRefresh = true;
            return { restored_count: 1 };
          },
        );

      const { router, view } = renderGalleryInStrictMode(
        runtime,
        "/t/tenant-northstar/library?tab=gallery&hidden=1",
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

      if (mode === "single") {
        fireEvent.click(
          within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
            "gallery-card-restore",
          ),
        );
      } else {
        fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
      }
      await waitFor(() => expect(resolvePostRestoreRefresh).toBeDefined());

      // While post-Restore refresh is still held, user exits Hidden and switches to All images!
      fireEvent.click(screen.getByTestId("gallery-back-to-visible"));
      fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery&origin=all");
      });

      // Late Restore / Restore All settlement MUST NOT clobber ?tab=gallery&origin=all back to ?tab=gallery!
      resolvePostRestoreRefresh?.();
      await waitFor(() => {
        expect(
          getToastsSnapshot().some(
            (toast) =>
              toast.message.includes("Restored to gallery") ||
              toast.message.includes("Restored 1 image"),
          ),
        ).toBe(true);
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(router.state.location.search).toBe("?tab=gallery&origin=all");

      view.unmount();
      clearToasts();
    }
  });

  // ---------------------------------------------------------------------------
  // R18 Plan A-2 Final Closure Regression Tests (#6535060760: P2-1, P3-1)
  // ---------------------------------------------------------------------------

  it("[R18 P2-1] bridges cold unresolved mutation invalidation across first /v0/me hydration for Hide, Restore, Clear, and Restore All across offset and keyset (8/8) while never bridging across clearTeamHubQueries in StrictMode", async () => {
    for (const paginationMode of ["offset", "keyset"] as const) {
      for (const action of [
        "hide",
        "restore",
        "clear",
        "restore-all",
      ] as const) {
        const runtime = createTestTeamHubRuntime();
        const isHiddenView = action === "restore" || action === "restore-all";
        const all35 = Array.from({ length: 35 }, (_, idx) =>
          makeGalleryItem(idx + 1, {
            filename: `r18-${paginationMode}-${action}-${idx + 1}.png`,
            origin: "generated",
          }),
        );
        const hidden = new Set<string>(
          isHiddenView ? all35.map((item) => item.document_version_id) : [],
        );
        let resolveIdentityMe: (() => void) | undefined;
        let resolveMutation: (() => void) | undefined;
        let getCount = 0;

        runtime.server
          .on("GET", "/v0/me", async () => {
            await new Promise<void>((resolve) => {
              resolveIdentityMe = resolve;
            });
            return {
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
            };
          })
          .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
            getCount += 1;
            const hiddenOnly = query.get("hidden_only") === "true";
            const cursor = query.get("cursor");
            const pool = all35.filter((item) =>
              hiddenOnly
                ? hidden.has(item.document_version_id)
                : !hidden.has(item.document_version_id),
            );
            let start = 0;
            if (cursor) {
              if (paginationMode === "offset") {
                start = Number(cursor.replace("off:", ""));
              } else {
                const idx = pool.findIndex(
                  (item) =>
                    item.document_version_id === cursor.replace("ks:", ""),
                );
                start = idx >= 0 ? idx + 1 : pool.length;
              }
            }
            const slice = pool.slice(start, start + 30);
            const hasMore = start + 30 < pool.length;
            const nextCursor = hasMore
              ? paginationMode === "offset"
                ? `off:${start + 30}`
                : `ks:${slice[slice.length - 1]!.document_version_id}`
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
                  image_count: pool.length,
                  name: "Shared Studio",
                },
              ],
              total_count: pool.length,
            };
          })
          .on(
            "DELETE",
            "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
            async ({ params }) => {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
              });
              hidden.add(params.documentVersionId!);
              return undefined;
            },
          )
          .on(
            "POST",
            "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
            async ({ params }) => {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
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
            "/v0/tenants/{tenantId}/library/gallery/clear",
            async () => {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
              });
              for (const item of all35) hidden.add(item.document_version_id);
              return { hidden_count: all35.length };
            },
          )
          .on(
            "POST",
            "/v0/tenants/{tenantId}/library/gallery/restore-all",
            async () => {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
              });
              hidden.clear();
              return { restored_count: all35.length };
            },
          );

        const queryClient = new QueryClient({
          defaultOptions: {
            mutations: { retry: false },
            queries: { retry: false },
          },
        });
        const initialPath = isHiddenView
          ? "/t/tenant-northstar/library?tab=gallery&hidden=1"
          : "/t/tenant-northstar/library?tab=gallery";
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
          { initialEntries: [initialPath] },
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

        // Cold mount while /v0/me is pending: 30/35 cards load in unresolved scope.
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(30);
        await waitFor(() => expect(resolveIdentityMe).toBeDefined());

        // Start the mutation while still unresolved.
        if (action === "hide") {
          const card1 = screen
            .getAllByTestId("gallery-card")
            .find(
              (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
            )!;
          fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
        } else if (action === "restore") {
          const card1 = screen
            .getAllByTestId("gallery-card")
            .find(
              (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
            )!;
          fireEvent.click(within(card1).getByTestId("gallery-card-restore"));
        } else if (action === "clear") {
          fireEvent.click(screen.getByTestId("gallery-clear-button"));
          const dialog = await screen.findByRole("dialog");
          fireEvent.click(
            within(dialog).getByRole("button", { name: /Clear gallery/i }),
          );
        } else {
          fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
        }
        await waitFor(() => expect(resolveMutation).toBeDefined());

        // Hydrate /v0/me to the active account and wait for its fresh pre-commit GET to land!
        // Pending Hide/Restore projections continue hiding ver-1 across first hydration (29 cards).
        const getsBeforeHydration = getCount;
        resolveIdentityMe?.();
        await waitFor(() =>
          expect(getCount).toBeGreaterThan(getsBeforeHydration),
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(
          action === "hide" || action === "restore" ? 29 : 30,
        );

        // Commit the cold-start mutation -> MUST bridge and invalidate the hydrated resolved scope!
        resolveMutation?.();
        if (action === "hide" || action === "restore") {
          await waitFor(() => {
            const ids = screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id"));
            expect(ids).toHaveLength(30);
            expect(ids).not.toContain("ver-1");
            expect(ids).toContain("ver-31");
          });
          fireEvent.click(screen.getByTestId("gallery-load-more-button"));
          await waitFor(() => {
            const ids = screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id"));
            expect(ids).toHaveLength(34);
            expect(ids).not.toContain("ver-1");
            expect(ids).toContain("ver-31");
          });
        } else {
          await waitFor(() => {
            expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
          });
        }

        view.unmount();
        clearToasts();
        expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
      }
    }

    // Negative guard: cold unresolved mutation MUST NOT bridge across clearTeamHubQueries() logout!
    const logoutRuntime = createTestTeamHubRuntime();
    const logoutItems = [makeGalleryItem(1, { filename: "logout-1.png" })];
    let resolveLogoutMe: (() => void) | undefined;
    let resolveLogoutHide: (() => void) | undefined;
    let logoutGets = 0;

    logoutRuntime.server
      .on("GET", "/v0/me", async () => {
        await new Promise<void>((resolve) => {
          resolveLogoutMe = resolve;
        });
        return {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        logoutGets += 1;
        return {
          hidden_count: 0,
          items: logoutItems,
          page: { has_more: false },
          rooms: [],
          total_count: 1,
        };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        async () => {
          await new Promise<void>((resolve) => {
            resolveLogoutHide = resolve;
          });
          return undefined;
        },
      );

    const logoutQc = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const logoutRouter = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );
    const logoutView = render(
      <StrictMode>
        <QueryClientProvider client={logoutQc}>
          <TeamHubRuntimeProvider runtime={logoutRuntime}>
            <RouterProvider router={logoutRouter} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    await waitFor(() => expect(resolveLogoutMe).toBeDefined());
    fireEvent.click(
      within(screen.getAllByTestId("gallery-card")[0]!).getByTestId(
        "gallery-card-hide",
      ),
    );
    await waitFor(() => expect(resolveLogoutHide).toBeDefined());

    // Logout / clearTeamHubQueries() happens before Account B resolves -> MUST NOT bridge!
    act(() => {
      clearTeamHubQueries(logoutQc);
      logoutQc.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-bob",
      });
    });
    resolveLogoutMe?.();
    await waitFor(() => expect(logoutGets).toBeGreaterThanOrEqual(2));
    const getsAfterBobLoad = logoutGets;

    resolveLogoutHide?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(logoutGets).toBe(getsAfterBobLoad);

    logoutView.unmount();
    clearToasts();
    expect(getGalleryScopeStateCountForTest(logoutQc)).toBe(0);
  });

  it("[R18 P3-1] preserves debounced search typed during cold /v0/me hydration and still clears search draft and URL query on real resolved A -> B switch in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];
    let resolveIdentityMe: (() => void) | undefined;
    const queriedTerms: string[] = [];

    runtime.server
      .on("GET", "/v0/me", async () => {
        await new Promise<void>((resolve) => {
          resolveIdentityMe = resolve;
        });
        return {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "alice@example.test",
            id: "account-alice",
          },
          actors: [],
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", ({ query }) => {
        const q = query.get("q") ?? "";
        if (q) queriedTerms.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      });

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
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
    await waitFor(() => expect(resolveIdentityMe).toBeDefined());

    // Type "artwork-1" BEFORE /v0/me finishes hydrating, then immediately resolve /v0/me.
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-1" },
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-1");
    resolveIdentityMe?.();

    // Debounced 200ms search MUST survive first hydration and filter down to artwork-1!
    await waitFor(
      () => {
        expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");
        expect(queriedTerms).toContain("artwork-1");
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
      },
      { timeout: 3_000 },
    );

    // Real resolved Account A -> Account B switch MUST clear both search draft and URL ?q= param!
    act(() => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-bob",
      });
    });

    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // R19 Plan A-2 Final Closure Regression Tests (#6535280939: P2-1..P2-4, P3-1)
  // ---------------------------------------------------------------------------

  it("[R19 P2-1 / R20 P3-2] completes single-hop resolved-scope cancellation and invalidation while keeping mutation pending when cold /v0/me hydration lands DURING await cancelQueries() across Hide, Restore, Clear, and Restore All in StrictMode", async () => {
    for (const action of ["hide", "restore", "clear", "restore-all"] as const) {
      const runtime = createTestTeamHubRuntime();
      const isHiddenView = action === "restore" || action === "restore-all";
      const items = [
        makeGalleryItem(1, { filename: `r19-p21-${action}-1.png` }),
        makeGalleryItem(2, { filename: `r19-p21-${action}-2.png` }),
      ];
      const hidden = new Set<string>(isHiddenView ? ["ver-1", "ver-2"] : []);
      let resolveIdentityMe: (() => void) | undefined;
      let resolvedPhaseGets = 0;
      let hydrated = false;
      const pendingResolvedGetResolvers: Array<() => void> = [];

      runtime.server
        .on("GET", "/v0/me", async () => {
          await new Promise<void>((resolve) => {
            resolveIdentityMe = resolve;
          });
          hydrated = true;
          return {
            account: {
              created_at: "2026-12-25T00:00:00Z",
              email: "alice@example.test",
              id: "account-alice",
            },
            actors: [],
          };
        })
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            if (hydrated) {
              resolvedPhaseGets += 1;
              // Hold resolved-phase GETs so the test discriminatively proves
              // the single-hop bridge cancels, invalidates, and holds the
              // mutation pending BEFORE any resolved GET is released.
              await new Promise<void>((resolve) => {
                pendingResolvedGetResolvers.push(resolve);
              });
            }
            const hiddenOnly = query.get("hidden_only") === "true";
            const visible = items.filter((item) =>
              hiddenOnly
                ? hidden.has(item.document_version_id)
                : !hidden.has(item.document_version_id),
            );
            return {
              hidden_count: hidden.size,
              items: visible,
              page: { has_more: false },
              rooms: [],
              total_count: visible.length,
            };
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            return undefined;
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
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          hidden.add("ver-1");
          hidden.add("ver-2");
          return { hidden_count: 2 };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          () => {
            hidden.clear();
            return { restored_count: 2 };
          },
        );

      const queryClient = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      const origCancelQueries = queryClient.cancelQueries.bind(queryClient);
      const origInvalidateQueries =
        queryClient.invalidateQueries.bind(queryClient);
      let cancelTriggeredHydration = false;
      let resolvedCancelCalls = 0;
      let resolvedInvalidateCalls = 0;

      vi.spyOn(queryClient, "cancelQueries").mockImplementation(
        async (...args) => {
          const key = (args[0] as { readonly queryKey?: readonly unknown[] })
            ?.queryKey;
          if (
            Array.isArray(key) &&
            key.some(
              (part) => typeof part === "string" && part.includes('"resolved"'),
            )
          ) {
            resolvedCancelCalls += 1;
          }
          const res = await origCancelQueries(...args);
          if (!cancelTriggeredHydration && resolveIdentityMe) {
            cancelTriggeredHydration = true;
            // Hydrate /v0/me INSIDE await cancelQueries() so postCancelScopeKey !== targetScopeKey!
            resolveIdentityMe();
            await waitFor(() =>
              expect(
                getCurrentGalleryScopeKey(queryClient, "tenant-northstar"),
              ).toContain('"resolved"'),
            );
          }
          return res;
        },
      );
      vi.spyOn(queryClient, "invalidateQueries").mockImplementation(
        async (...args) => {
          const key = (args[0] as { readonly queryKey?: readonly unknown[] })
            ?.queryKey;
          if (
            Array.isArray(key) &&
            key.some(
              (part) => typeof part === "string" && part.includes('"resolved"'),
            )
          ) {
            resolvedInvalidateCalls += 1;
          }
          return origInvalidateQueries(...args);
        },
      );

      const initialPath = isHiddenView
        ? "/t/tenant-northstar/library?tab=gallery&hidden=1"
        : "/t/tenant-northstar/library?tab=gallery";
      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: [initialPath] },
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
      await waitFor(() => expect(resolveIdentityMe).toBeDefined());

      if (action === "hide") {
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
      } else if (action === "restore") {
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-restore"));
      } else if (action === "clear") {
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: /Clear gallery/i }),
        );
      } else {
        fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
      }

      // Discriminative pre-release proof: broken R18 had resolvedCancelCalls=0,
      // resolvedInvalidateCalls=0, and settled early with isMutating()=0!
      await waitFor(() => {
        expect(cancelTriggeredHydration).toBe(true);
        expect(resolvedCancelCalls).toBeGreaterThanOrEqual(1);
        expect(resolvedInvalidateCalls).toBeGreaterThanOrEqual(1);
        expect(pendingResolvedGetResolvers.length).toBeGreaterThanOrEqual(1);
        expect(queryClient.isMutating()).toBe(1);
      });

      // Now release all held resolved GETs and verify exact final settled state.
      while (pendingResolvedGetResolvers.length > 0) {
        pendingResolvedGetResolvers.shift()?.();
      }
      await waitFor(() => {
        expect(resolvedPhaseGets).toBeGreaterThanOrEqual(1);
        expect(queryClient.isMutating()).toBe(0);
      });

      if (action === "hide" || action === "restore") {
        await waitFor(() => {
          expect(
            screen
              .getAllByTestId("gallery-card")
              .map((el) => el.getAttribute("data-gallery-version-id")),
          ).toEqual(["ver-2"]);
        });
      } else {
        await waitFor(() => {
          expect(screen.queryAllByTestId("gallery-card")).toHaveLength(0);
        });
      }

      view.unmount();
      clearToasts();
      expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
    }
  });

  it("[R19 P2-2] preserves mutual-exclusion locks and pending projections across unresolved -> first resolved hydration for Hide, Restore, Clear, and Restore All (strictly 1 request on 80ms re-click, clean unlock on 503) in StrictMode", async () => {
    for (const action of ["hide", "restore", "clear", "restore-all"] as const) {
      const runtime = createTestTeamHubRuntime();
      const isHiddenView = action === "restore" || action === "restore-all";
      const items = [
        makeGalleryItem(1, { filename: `r19-p22-${action}-1.png` }),
        makeGalleryItem(2, { filename: `r19-p22-${action}-2.png` }),
      ];
      const hidden = new Set<string>(isHiddenView ? ["ver-1", "ver-2"] : []);
      let resolveIdentityMe: (() => void) | undefined;
      let resolveMutation: (() => void) | undefined;
      let holdBridgedRefresh = false;
      let resolveBridgedRefresh: (() => void) | undefined;
      let mutationCalls = 0;

      runtime.server
        .on("GET", "/v0/me", async () => {
          await new Promise<void>((resolve) => {
            resolveIdentityMe = resolve;
          });
          return {
            account: {
              created_at: "2026-12-25T00:00:00Z",
              email: "alice@example.test",
              id: "account-alice",
            },
            actors: [],
          };
        })
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            if (holdBridgedRefresh) {
              holdBridgedRefresh = false;
              await new Promise<void>((resolve) => {
                resolveBridgedRefresh = resolve;
              });
              return teamHubErrorResponse(
                503,
                "UNAVAILABLE",
                "Bridged refresh 503",
              );
            }
            const hiddenOnly = query.get("hidden_only") === "true";
            const visible = items.filter((item) =>
              hiddenOnly
                ? hidden.has(item.document_version_id)
                : !hidden.has(item.document_version_id),
            );
            return {
              hidden_count: hidden.size,
              items: visible,
              page: { has_more: false },
              rooms: [],
              total_count: visible.length,
            };
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          async ({ params }) => {
            mutationCalls += 1;
            if (mutationCalls === 1) {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
              });
              hidden.add(params.documentVersionId!);
              holdBridgedRefresh = true;
            }
            return undefined;
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          async ({ params }) => {
            mutationCalls += 1;
            if (mutationCalls === 1) {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
              });
              hidden.delete(params.documentVersionId!);
              holdBridgedRefresh = true;
            }
            return {
              document_version_id: params.documentVersionId!,
              restored: true,
            };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/clear",
          async () => {
            mutationCalls += 1;
            if (mutationCalls === 1) {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
              });
              hidden.add("ver-1");
              hidden.add("ver-2");
              holdBridgedRefresh = true;
            }
            return { hidden_count: 2 };
          },
        )
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          async () => {
            mutationCalls += 1;
            if (mutationCalls === 1) {
              await new Promise<void>((resolve) => {
                resolveMutation = resolve;
              });
              hidden.clear();
              holdBridgedRefresh = true;
            }
            return { restored_count: 2 };
          },
        );

      const queryClient = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      const initialPath = isHiddenView
        ? "/t/tenant-northstar/library?tab=gallery&hidden=1"
        : "/t/tenant-northstar/library?tab=gallery";
      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { initialEntries: [initialPath] },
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
      await waitFor(() => expect(resolveIdentityMe).toBeDefined());

      // Start action while unresolved.
      if (action === "hide") {
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
      } else if (action === "restore") {
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-restore"));
      } else if (action === "clear") {
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: /Clear gallery/i }),
        );
      } else {
        fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
      }
      await waitFor(() => expect(resolveMutation).toBeDefined());

      // Hydrate /v0/me -> commit mutation -> bridged refresh is held (will return 503).
      resolveIdentityMe?.();
      await waitFor(() =>
        expect(
          getCurrentGalleryScopeKey(queryClient, "tenant-northstar"),
        ).toContain('"resolved"'),
      );
      resolveMutation?.();
      await waitFor(() => expect(resolveBridgedRefresh).toBeDefined());

      // Wait 80ms while bridged refresh is held and verify lock + pending overlay prevent duplicate requests!
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (action === "hide" || action === "restore") {
        // Pending overlay keeps ver-1 projected out of the resolved grid!
        expect(
          screen
            .getAllByTestId("gallery-card")
            .map((el) => el.getAttribute("data-gallery-version-id")),
        ).toEqual(["ver-2"]);
      } else if (action === "clear") {
        expect(screen.getByTestId("gallery-clear-button")).toBeDisabled();
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
      } else {
        expect(screen.getByTestId("gallery-restore-all-button")).toBeDisabled();
        fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
      }
      expect(mutationCalls).toBe(1);

      // Release held bridged refresh (503) -> lock MUST release cleanly so UI never wedges!
      resolveBridgedRefresh?.();
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(0);
        expect(
          isGalleryClearInFlight(
            queryClient,
            getCurrentGalleryScopeKey(queryClient, "tenant-northstar"),
          ),
        ).toBe(false);
        expect(screen.getByTestId("gallery-refresh-error")).toBeVisible();
      });
      // Recovering via Retry restores success state with enabled Clear / Restore All controls (never wedged).
      fireEvent.click(
        within(screen.getByTestId("gallery-refresh-error")).getByRole(
          "button",
          { name: "Retry" },
        ),
      );
      await waitFor(() => {
        expect(
          screen.queryByTestId("gallery-refresh-error"),
        ).not.toBeInTheDocument();
      });

      view.unmount();
      clearToasts();
      expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
    }
  });

  it("[R19 P2-3] late unresolved Clear settlement never invalidates or dismisses newly resolved Account B Undo toast (1 -> 1) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountAItems = [
      makeGalleryItem(1, { filename: "p23-a-1.png", origin: "generated" }),
    ];
    const accountBItems = [
      makeGalleryItem(201, { filename: "p23-b-201.png", origin: "generated" }),
      makeGalleryItem(202, { filename: "p23-b-202.png", origin: "generated" }),
    ];
    let currentAccount: "A" | "B" = "A";
    const hiddenB = new Set<string>();
    const restoredIds: string[] = [];
    let resolveIdentityMe: (() => void) | undefined;
    let resolveColdClear: (() => void) | undefined;

    runtime.server
      .on("GET", "/v0/me", async () => {
        await new Promise<void>((resolve) => {
          resolveIdentityMe = resolve;
        });
        return {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        };
      })
      .on("GET", "/v0/tenants/{tenantId}/library/gallery", () => {
        const pool =
          currentAccount === "A"
            ? accountAItems
            : accountBItems.filter(
                (item) => !hiddenB.has(item.document_version_id),
              );
        return {
          hidden_count: currentAccount === "A" ? 0 : hiddenB.size,
          items: pool,
          page: { has_more: false },
          rooms: [],
          total_count: pool.length,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", async () => {
        await new Promise<void>((resolve) => {
          resolveColdClear = resolve;
        });
        return { hidden_count: 1 };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
        ({ params }) => {
          hiddenB.add(params.documentVersionId!);
          return undefined;
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
        ({ params }) => {
          restoredIds.push(params.documentVersionId!);
          hiddenB.delete(params.documentVersionId!);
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

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    await waitFor(() => expect(resolveIdentityMe).toBeDefined());

    // Start Clear while unresolved (held), then hydrate /v0/me as Account B.
    fireEvent.click(screen.getByTestId("gallery-clear-button"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Clear gallery/i }),
    );
    await waitFor(() => expect(resolveColdClear).toBeDefined());

    currentAccount = "B";
    resolveIdentityMe?.();
    await waitFor(() => {
      const ids = screen
        .getAllByTestId("gallery-card")
        .map((el) => el.getAttribute("data-gallery-version-id"))
        .sort();
      expect(ids).toEqual(["ver-201", "ver-202"]);
    });

    // Account B hides ver-201 and receives an Undo toast!
    const card201 = screen
      .getAllByTestId("gallery-card")
      .find((el) => el.getAttribute("data-gallery-version-id") === "ver-201")!;
    fireEvent.click(within(card201).getByTestId("gallery-card-hide"));
    const undoBtn = await screen.findByRole("button", { name: "Undo" });
    expect(
      getToastsSnapshot().filter((toast) => toast.action?.label === "Undo"),
    ).toHaveLength(1);

    // Late settlement of Account A's obsolete unresolved Clear MUST NOT dismiss or invalidate Account B's Undo!
    resolveColdClear?.();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(
      getToastsSnapshot().filter((toast) => toast.action?.label === "Undo"),
    ).toHaveLength(1);

    // Clicking Account B's Undo still restores ver-201 cleanly!
    fireEvent.click(undoBtn);
    await waitFor(() => expect(restoredIds).toEqual(["ver-201"]));

    view.unmount();
    clearToasts();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R19 P2-4] synchronously suppresses stale committed ?q=artwork-1 on resolved A -> B account switch and in-place tenant switch (0 cross-scope GET ?q=artwork-1) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];
    const tenantBQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ params, query }) => {
        const q = query.get("q") ?? "";
        if (currentAccount === "B" && params.tenantId === "tenant-northstar") {
          accountBQueries.push(q);
        }
        if (params.tenantId === "tenant-other") {
          tenantBQueries.push(q);
        }
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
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
    let setActiveTenant!: (next: string) => void;
    function TenantSwitchHost() {
      const [activeTenant, setTenant] = useState("tenant-northstar");
      setActiveTenant = setTenant;
      return <LibraryGalleryView tenantId={activeTenant} />;
    }
    const router = createMemoryRouter(
      [
        {
          element: <TenantSwitchHost />,
          path: "/t/:tenantId/library",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&q=artwork-1"],
      },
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

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-1");

    // 1) Resolved Account A -> Account B switch: ZERO GET ?q=artwork-1 may fire under Account B!
    currentAccount = "B";
    act(() => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-bob",
      });
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(accountBQueries).not.toContain("artwork-1");
    expect(accountBQueries.every((q) => q === "")).toBe(true);

    // Re-commit ?q=artwork-1 under Account B, then switch in-place to tenant-other -> ZERO GET ?q=artwork-1 under tenant-other!
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-1" },
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });

    act(() => {
      setActiveTenant("tenant-other");
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(tenantBQueries).not.toContain("artwork-1");
    expect(tenantBQueries.every((q) => q === "")).toBe(true);

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R19 P3-1] never resurrects or auto-submits abandoned artwork-2 draft after external Back navigation or in-place tenant round-trip in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const submittedQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "artwork-2.png" }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (q) submittedQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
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
    let setActiveTenant!: (next: string) => void;
    function RoundTripHost() {
      const [activeTenant, setTenant] = useState("tenant-t1");
      setActiveTenant = setTenant;
      return <LibraryGalleryView tenantId={activeTenant} />;
    }
    const router = createMemoryRouter(
      [
        {
          element: <RoundTripHost />,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-t1/library?tab=gallery"] },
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

    // 1) Abandoned draft + external navigation to ?q=artwork-1 + Browser Back -> artwork-2 MUST NOT resurrect or auto-submit!
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-2" },
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-2");

    await act(async () => {
      await router.navigate("/t/tenant-t1/library?tab=gallery&q=artwork-1");
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-1");

    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    expect(router.state.location.search).toBe("?tab=gallery");
    expect(submittedQueries).not.toContain("artwork-2");

    // 2) Abandoned draft + in-place tenant round-trip t1 -> t2 -> t1 -> artwork-2 MUST NOT resurrect or auto-submit!
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-2" },
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-2");

    act(() => {
      setActiveTenant("tenant-t2");
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");

    act(() => {
      setActiveTenant("tenant-t1");
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    expect(router.state.location.search).toBe("?tab=gallery");
    expect(submittedQueries).not.toContain("artwork-2");
    vi.useRealTimers();

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // R20 Plan A-2 Final Closure Regression Tests (#6535595920: P2-1, P2-2, P3-1)
  // ---------------------------------------------------------------------------

  it("[R20 P2-1] dismisses visible Undo toast immediately on same-scope 1st and 2nd Clear across succeeding and failing held GETs (4/4) in StrictMode", async () => {
    for (const refreshFails of [false, true] as const) {
      const runtime = createTestTeamHubRuntime();
      const items = [
        makeGalleryItem(1, { filename: `r20-clear-${refreshFails}-1.png` }),
        makeGalleryItem(2, { filename: `r20-clear-${refreshFails}-2.png` }),
      ];
      const hidden = new Set<string>();
      let holdNextVisibleGet = false;
      const heldGetResolvers: Array<() => void> = [];

      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          async ({ query }) => {
            const hiddenOnly = query.get("hidden_only") === "true";
            if (!hiddenOnly && holdNextVisibleGet) {
              holdNextVisibleGet = false;
              await new Promise<void>((resolve) => {
                heldGetResolvers.push(resolve);
              });
              if (refreshFails) {
                return teamHubErrorResponse(
                  503,
                  "UNAVAILABLE",
                  "Post-Clear refresh 503",
                );
              }
            }
            const visible = items.filter((item) =>
              hiddenOnly
                ? hidden.has(item.document_version_id)
                : !hidden.has(item.document_version_id),
            );
            return {
              hidden_count: hidden.size,
              items: visible,
              page: { has_more: false },
              rooms: [],
              total_count: visible.length,
            };
          },
        )
        .on(
          "DELETE",
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          ({ params }) => {
            hidden.add(params.documentVersionId!);
            return undefined;
          },
        )
        .on("POST", "/v0/tenants/{tenantId}/library/gallery/clear", () => {
          hidden.add("ver-1");
          hidden.add("ver-2");
          holdNextVisibleGet = true;
          return { hidden_count: 2 };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/library/gallery/restore-all",
          () => {
            hidden.clear();
            return { restored_count: 2 };
          },
        );

      const { queryClient, view } = renderGalleryInStrictMode(runtime);
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);

      // Run BOTH 1st Clear and 2nd Clear (after Restore All) while post-Clear GET is held!
      for (const round of [1, 2] as const) {
        const card1 = screen
          .getAllByTestId("gallery-card")
          .find(
            (el) => el.getAttribute("data-gallery-version-id") === "ver-1",
          )!;
        fireEvent.click(within(card1).getByTestId("gallery-card-hide"));
        await screen.findByRole("button", { name: "Undo" });
        expect(
          getToastsSnapshot().filter((toast) => toast.action?.label === "Undo"),
        ).toHaveLength(1);

        heldGetResolvers.length = 0;
        fireEvent.click(screen.getByTestId("gallery-clear-button"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: /Clear gallery/i }),
        );
        await waitFor(() => expect(heldGetResolvers).toHaveLength(1));

        // Undo toast MUST already be dismissed while the post-Clear GET is STILL held!
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(
          getToastsSnapshot().filter((toast) => toast.action?.label === "Undo"),
        ).toHaveLength(0);

        heldGetResolvers.shift()?.();
        await waitFor(() => expect(queryClient.isMutating()).toBe(0));

        if (round === 1) {
          clearToasts();
          fireEvent.click(screen.getByTestId("gallery-hidden-toggle"));
          expect(
            await screen.findByTestId("gallery-hidden-banner"),
          ).toBeVisible();
          expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
          fireEvent.click(screen.getByTestId("gallery-restore-all-button"));
          await waitFor(() => {
            expect(
              screen.queryByTestId("gallery-hidden-banner"),
            ).not.toBeInTheDocument();
            expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
          });
          clearToasts();
        }
      }

      view.unmount();
      clearToasts();
      expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
    }
  });

  it("[R20 P2-2] prevents cross-scope GET ?q=artwork-1 across overlapping URL publication, chat Back-after-switch, and tenant-keyed remount while preserving same-account Back navigation in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];
    const tenantBQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png", room_id: "room-studio" }),
      makeGalleryItem(2, {
        filename: "landscape-2.png",
        room_id: "room-studio",
      }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ params, query }) => {
        const q = query.get("q") ?? "";
        if (currentAccount === "B" && params.tenantId === "tenant-northstar") {
          accountBQueries.push(q);
        }
        if (params.tenantId === "tenant-other") {
          tenantBQueries.push(q);
        }
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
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

    let setHostTenant!: (next: string) => void;
    function KeyedTenantHost() {
      const [activeTenant, setTenant] = useState("tenant-northstar");
      setHostTenant = setTenant;
      return <LibraryGalleryView key={activeTenant} tenantId={activeTenant} />;
    }

    const router = createMemoryRouter(
      [
        {
          element: <KeyedTenantHost />,
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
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

    // Positive control: Account A searches "artwork-1" -> jumps to chat -> Back while STILL Account A restores "artwork-1"!
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-1" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(220);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });

    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
    });
    expect(await screen.findByTestId("room-chat-target")).toBeVisible();

    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(screen.getByTestId("gallery-search-input")).toHaveValue(
        "artwork-1",
      );
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });

    // Path (b): Account A searches -> navigates to chat -> switches to Account B -> clicks Back -> ZERO GET ?q=artwork-1 under Account B!
    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
    });
    expect(await screen.findByTestId("room-chat-target")).toBeVisible();

    currentAccount = "B";
    act(() => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-bob",
      });
    });

    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(accountBQueries).not.toContain("artwork-1");
    expect(accountBQueries.every((q) => q === "")).toBe(true);

    // Path (c) + Path (a): Account B publishes ?q=artwork-1 and immediately remounts under tenant-other (keyed remount, even overlapping publication!) -> ZERO GET ?q=artwork-1 under tenant-other!
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-1" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(220);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");
    });
    vi.useRealTimers();
    act(() => {
      setHostTenant("tenant-other");
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(tenantBQueries).not.toContain("artwork-1");
    expect(tenantBQueries.every((q) => q === "")).toBe(true);

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R20 P3-1] cancels pending 200ms search debounce and never resurrects abandoned artwork-2 draft after origin/room navigation and Back with unchanged q in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const submittedQueries: string[] = [];
    const items = [
      makeGalleryItem(1, {
        filename: "artwork-1.png",
        origin: "generated",
        room_id: "room-studio",
        room_name: "Shared Studio",
      }),
      makeGalleryItem(2, {
        filename: "artwork-2.png",
        origin: "uploaded",
        room_id: "room-posters",
        room_name: "Poster Lab",
      }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (q) submittedQueries.push(q);
        const origin = query.get("origin") ?? "generated";
        const roomId = query.get("room_id") ?? "";
        const filtered = items.filter(
          (item) =>
            (origin === "all" || item.origin === origin) &&
            (!roomId || item.room_id === roomId) &&
            (!q || item.filename.includes(q)),
        );
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [
            { id: "room-studio", image_count: 1, name: "Shared Studio" },
            { id: "room-posters", image_count: 1, name: "Poster Lab" },
          ],
          total_count: filtered.length,
        };
      },
    );

    const { router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

    // 1) Type abandoned draft "artwork-2", navigate via origin change (unchanged q="") then click Back -> draft MUST NOT resurrect!
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-2" },
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-2");

    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library?tab=gallery&origin=all",
      );
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");

    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    expect(router.state.location.search).toBe("?tab=gallery");
    expect(submittedQueries).not.toContain("artwork-2");

    // 2) Type abandoned draft "artwork-2", navigate via room change (unchanged q="") then click Back -> draft MUST NOT resurrect!
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-2" },
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-2");

    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library?tab=gallery&room=room-posters",
      );
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");

    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
    expect(router.state.location.search).toBe("?tab=gallery");
    expect(submittedQueries).not.toContain("artwork-2");
    vi.useRealTimers();

    view.unmount();
  });

  // ---------------------------------------------------------------------------
  // R21 Plan A-2 Final Closure Regression Tests (#6535841269: P2-1, P2-2, P2-3)
  // ---------------------------------------------------------------------------

  it("[R21 P2-1] isolates gallerySearchOwner across brand-new QueryClient lifetimes (Account A searches -> chat -> Account B fresh QueryClient -> Back issues 0 GET ?q=artwork-1) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png", room_id: "room-studio" }),
      makeGalleryItem(2, {
        filename: "landscape-2.png",
        room_id: "room-studio",
      }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const queryClientA = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    queryClientA.setQueryData(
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

    const queryClientB = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    queryClientB.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "bob@example.test",
          id: "account-bob",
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
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClientA}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-1" },
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
    });

    // Navigate to chat, swap to brand-new QueryClient B (same initial [tenant,0,"resolved"] scope key!), then click Back!
    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
    });
    expect(await screen.findByTestId("room-chat-target")).toBeVisible();

    activeAccount = "B";
    view.rerender(
      <StrictMode>
        <QueryClientProvider client={queryClientB}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(accountBQueries).not.toContain("artwork-1");
    expect(accountBQueries.every((q) => q === "")).toBe(true);

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
    expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
  });

  it("[R21 P2-2] canonicalizes control chars (tab) and >200-char search queries in gallerySearchOwner across overlapping account and tenant switches (4/4 zero foreign GET ?q=) in StrictMode", async () => {
    const rawInputs = [
      { label: "tab", raw: "artwork\t-1" },
      { label: "over200", raw: `${"a".repeat(201)}` },
    ] as const;

    for (const { raw } of rawInputs) {
      for (const switchKind of ["account", "tenant"] as const) {
        const runtime = createTestTeamHubRuntime();
        let switched = false;
        const replacementQueries: string[] = [];
        const items = [
          makeGalleryItem(1, { filename: `${"a".repeat(200)}.png` }),
          makeGalleryItem(2, { filename: "artwork-1.png" }),
        ];

        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          ({ params, query }) => {
            const q = query.get("q") ?? "";
            if (
              (switchKind === "account" && switched) ||
              (switchKind === "tenant" && params.tenantId === "tenant-other")
            ) {
              replacementQueries.push(q);
            }
            return {
              hidden_count: 0,
              items,
              page: { has_more: false },
              rooms: [],
              total_count: items.length,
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

        let setHostTenant!: (next: string) => void;
        function SwitchHost() {
          const [activeTenant, setTenant] = useState("tenant-northstar");
          setHostTenant = setTenant;
          return (
            <LibraryGalleryView key={activeTenant} tenantId={activeTenant} />
          );
        }

        const router = createMemoryRouter(
          [
            {
              element: <SwitchHost />,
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

        // Trigger the account/tenant switch SYNCHRONOUSLY inside router.subscribe
        // the instant ?q= is published (BEFORE React renders Account A with ?q=)
        // so this test genuinely discriminates broken R20 (4/4 fail) vs fixed R21/R22 (0/4 fail)!
        const unsubscribe = router.subscribe((state) => {
          if (switched || !state.location.search.includes("q=")) return;
          switched = true;
          if (switchKind === "account") {
            queryClient.setQueryData(
              teamHubIdentityQueryOptions(runtime.client).queryKey,
              {
                account: {
                  created_at: "2026-12-25T00:00:00Z",
                  email: "bob@example.test",
                  id: "account-bob",
                },
                actors: [],
              },
            );
            queryClient.setQueryData(teamHubSessionQueryKey, {
              account_id: "account-bob",
              id: "session-bob",
            });
          } else {
            setHostTenant("tenant-other");
          }
        });

        vi.useFakeTimers({ shouldAdvanceTime: true });
        fireEvent.change(screen.getByTestId("gallery-search-input"), {
          target: { value: raw },
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(220);
        });

        await waitFor(() => {
          expect(switched).toBe(true);
          expect(router.state.location.search).toBe("?tab=gallery");
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
        });
        vi.useRealTimers();
        expect(replacementQueries.every((q) => q === "")).toBe(true);

        unsubscribe();
        view.unmount();
        expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
      }
    }
  });

  it("[R21 P2-3] persists stateless deep-link ownership into location.state so >200 subsequent deep links never let Account B reclaim Account A first deep link on Back (0 GET ?q=artwork-1) in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const { queryClient, router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    // Verify stateless entry #1 was stamped into location.state cleanly!
    await waitFor(() => {
      expect(
        (router.state.location.state as Record<string, unknown> | null)
          ?.gallerySearchOwner,
      ).toBeDefined();
    });

    // Visit 205 more stateless deep links to evict entry #1 from the 200-entry bounded Map!
    for (let i = 1; i <= 205; i += 1) {
      await act(async () => {
        await router.navigate(
          `/t/tenant-northstar/library?tab=gallery&q=deep-${i}`,
        );
      });
    }

    // Switch to Account B and navigate Back all the way to Account A's first deep link!
    activeAccount = "B";
    act(() => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-bob",
      });
    });

    await act(async () => {
      await router.navigate(-205);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(accountBQueries).not.toContain("artwork-1");
    expect(accountBQueries.every((q) => q === "")).toBe(true);

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // R22 Plan A-2 Final Closure Regression Tests (#6536194638: P2-1..P2-3, P3-1)
  // ---------------------------------------------------------------------------

  it("[R22 P2-1] rejects persisted gallerySearchOwner from a prior JS runtime prefix or legacy numeric clientInstanceId on Back (0 GET ?q=artwork-1) in StrictMode", async () => {
    for (const staleClientInstanceId of ["prior-runtime-uuid:1", 1] as const) {
      const runtime = createTestTeamHubRuntime();
      const observedQueries: string[] = [];
      const items = [
        makeGalleryItem(1, { filename: "artwork-1.png" }),
        makeGalleryItem(2, { filename: "landscape-2.png" }),
      ];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        ({ query }) => {
          observedQueries.push(query.get("q") ?? "");
          return {
            hidden_count: 0,
            items,
            page: { has_more: false },
            rooms: [],
            total_count: items.length,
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
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );

      // Replay persisted history entry carrying a prior runtime's gallerySearchOwner.
      const router = createMemoryRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
          {
            element: <div data-testid="room-chat-target">Room chat target</div>,
            path: "/t/:tenantId/rooms/:roomId/chat",
          },
        ],
        {
          initialEntries: [
            {
              pathname: "/t/tenant-northstar/library",
              search: "?tab=gallery&q=artwork-1",
              state: {
                gallerySearchOwner: {
                  authScopeKey: JSON.stringify([
                    "tenant-northstar",
                    0,
                    "resolved",
                  ]),
                  clientInstanceId: staleClientInstanceId,
                  query: "artwork-1",
                  tenantId: "tenant-northstar",
                },
              },
            },
            "/t/tenant-northstar/rooms/room-studio/chat",
          ],
          initialIndex: 1,
        },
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
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();

      await act(async () => {
        await router.navigate(-1);
      });
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery");
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
      });
      expect(observedQueries).not.toContain("artwork-1");
      expect(observedQueries.every((q) => q === "")).toBe(true);

      view.unmount();
      expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
    }
  });

  it("[R22 P2-2] stamps trailing-space truncation (199 + ' z') and split surrogate (199 + emoji) direct links strictly once (0 replace churn) and leaks 0 foreign GET ?q= on fresh-client Back in StrictMode", async () => {
    const boundaryQueries = [
      `${"x".repeat(199)} z`,
      `${"x".repeat(199)}😀`,
    ] as const;

    for (const rawQuery of boundaryQueries) {
      const runtime = createTestTeamHubRuntime();
      let activeAccount: "A" | "B" = "A";
      const accountBQueries: string[] = [];
      const items = [
        makeGalleryItem(1, { filename: "boundary-1.png" }),
        makeGalleryItem(2, { filename: "boundary-2.png" }),
      ];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        ({ query }) => {
          const q = query.get("q") ?? "";
          if (activeAccount === "B") accountBQueries.push(q);
          return {
            hidden_count: 0,
            items,
            page: { has_more: false },
            rooms: [],
            total_count: items.length,
          };
        },
      );

      const queryClientA = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientA.setQueryData(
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
      const queryClientB = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientB.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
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
          {
            element: <div data-testid="room-chat-target">Room chat target</div>,
            path: "/t/:tenantId/rooms/:roomId/chat",
          },
        ],
        {
          initialEntries: [
            `/t/tenant-northstar/library?tab=gallery&q=${encodeURIComponent(rawQuery)}`,
          ],
        },
      );

      let replaceEvents = 0;
      const unsubscribe = router.subscribe((state) => {
        if (state.historyAction === "REPLACE") replaceEvents += 1;
      });

      const view = render(
        <StrictMode>
          <QueryClientProvider client={queryClientA}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      await waitFor(() => {
        expect(
          (router.state.location.state as Record<string, unknown> | null)
            ?.gallerySearchOwner,
        ).toBeDefined();
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Deduplicated per-instance stamping emits strictly 1 replace even under StrictMode!
      expect(replaceEvents).toBe(1);

      // Navigate away, swap to fresh QueryClient B, and click Back -> ZERO foreign GET ?q=!
      await act(async () => {
        await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
      });
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();

      activeAccount = "B";
      view.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClientB}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await act(async () => {
        await router.navigate(-1);
      });
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery");
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
      });
      expect(accountBQueries.every((q) => q === "")).toBe(true);

      unsubscribe();
      view.unmount();
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    }
  });

  it("[R22 P2-3] stamps consecutive identical stateless deep-link PUSHes (distinct location.key) so Back after cap+2 claims and fresh QueryClient issues 0 foreign GET ?q=artwork-1 in StrictMode", async () => {
    setClaimedUrlSearchOwnersCapForTest(4);
    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const { queryClient, router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    const firstKey = router.state.location.key;

    // PUSH the exact same stateless URL a second time -> gets a brand-new location.key and MUST ALSO be stamped!
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
      );
    });
    expect(router.state.location.key).not.toBe(firstKey);
    await waitFor(() => {
      expect(
        (router.state.location.state as Record<string, unknown> | null)
          ?.gallerySearchOwner,
      ).toBeDefined();
    });

    // Evict entry #2 from the bounded fallback Map via 6 (> 4 test cap) more stateless deep links.
    for (let i = 1; i <= 6; i += 1) {
      await act(async () => {
        await router.navigate(
          `/t/tenant-northstar/library?tab=gallery&q=consec-${i}`,
        );
      });
    }

    // Switch to Account B and navigate Back to consecutive entry #2 -> ZERO foreign GET ?q=artwork-1!
    activeAccount = "B";
    act(() => {
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-bob",
        id: "session-bob",
      });
    });

    await act(async () => {
      await router.navigate(-6);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(accountBQueries).not.toContain("artwork-1");
    expect(accountBQueries.every((q) => q === "")).toBe(true);

    view.unmount();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R22 P3-1] genuine Back between two consecutive identical URLs immediately resets abandoned artwork-2 draft and never submits it after 200ms in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const submittedQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "artwork-2.png" }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (q) submittedQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const { router, view } = renderGalleryInStrictMode(
      runtime,
      "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
    );
    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

    // Push a second identical URL entry, type abandoned draft "artwork-2", then immediately navigate Back!
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
      );
    });
    fireEvent.change(screen.getByTestId("gallery-search-input"), {
      target: { value: "artwork-2" },
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-2");

    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork-1");
    expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");
    expect(submittedQueries).not.toContain("artwork-2");
    vi.useRealTimers();

    view.unmount();
  });

  function createIsolatedBrowserWindowFixture(initialPath: string): {
    readonly window: Window;
  } {
    const origin = "http://localhost:3000";
    const entries: Array<{ state: unknown; url: URL }> = [
      { state: null, url: new URL(initialPath, origin) },
    ];
    let index = 0;
    const popstateListeners = new Set<EventListenerOrEventListenerObject>();

    const resolveEntryUrl = (rawUrl?: string | URL | null): URL => {
      if (rawUrl === undefined || rawUrl === null || rawUrl === "") {
        return new URL(entries[index]!.url.href);
      }
      return new URL(String(rawUrl), entries[index]!.url.href);
    };

    const historyImpl = {
      back() {
        historyImpl.go(-1);
      },
      forward() {
        historyImpl.go(1);
      },
      go(delta = 0) {
        const nextIndex = index + delta;
        if (nextIndex < 0 || nextIndex >= entries.length || delta === 0) {
          return;
        }
        index = nextIndex;
        const event = new PopStateEvent("popstate", {
          state: entries[index]!.state,
        });
        for (const listener of [...popstateListeners]) {
          if (typeof listener === "function") {
            listener(event);
          } else {
            listener.handleEvent(event);
          }
        }
      },
      get length() {
        return entries.length;
      },
      pushState(state: unknown, _unused: string, url?: string | URL | null) {
        entries.splice(index + 1);
        entries.push({ state, url: resolveEntryUrl(url) });
        index = entries.length - 1;
      },
      replaceState(state: unknown, _unused: string, url?: string | URL | null) {
        entries[index] = { state, url: resolveEntryUrl(url) };
      },
      get state() {
        return entries[index]!.state;
      },
    };

    const locationImpl = {
      get hash() {
        return entries[index]!.url.hash;
      },
      get href() {
        return entries[index]!.url.href;
      },
      get origin() {
        return entries[index]!.url.origin;
      },
      get pathname() {
        return entries[index]!.url.pathname;
      },
      get search() {
        return entries[index]!.url.search;
      },
    };

    const isolatedWindow = {
      addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
      ) {
        if (type === "popstate" && listener !== null) {
          popstateListeners.add(listener);
        }
      },
      document: {
        createElement: document.createElement.bind(document),
      },
      history: historyImpl,
      location: locationImpl,
      removeEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
      ) {
        if (type === "popstate" && listener !== null) {
          popstateListeners.delete(listener);
        }
      },
    } as unknown as Window;

    return { window: isolatedWindow };
  }

  it("[R23 P2-1] preserves ownership across interrupted owner-stamp replace and QueryClient swap on both memory and browser routers (and default entry on same router) with 0 foreign GET ?q= in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    const runInterruptedPushScenario = async (
      routerKind: "memory" | "browser",
    ) => {
      const runtime = createTestTeamHubRuntime();
      let activeAccount: "A" | "B" = "A";
      const accountBQueries: string[] = [];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        ({ query }) => {
          const q = query.get("q") ?? "";
          if (activeAccount === "B") accountBQueries.push(q);
          const filtered = q
            ? items.filter((item) => item.filename.includes(q))
            : items;
          return {
            hidden_count: 0,
            items: filtered,
            page: { has_more: false },
            rooms: [],
            total_count: filtered.length,
          };
        },
      );

      const queryClientA = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientA.setQueryData(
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
      const queryClientB = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientB.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );

      let holdNextGalleryLoader = false;
      const heldLoaderStartedResolvers: Array<() => void> = [];
      const heldLoaderStarted = new Promise<void>((resolve) => {
        heldLoaderStartedResolvers.push(resolve);
      });
      const releaseHeldLoaderResolvers: Array<() => void> = [];

      const routes = [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of heldLoaderStartedResolvers.splice(0)) {
              resolve();
            }
            await new Promise<void>((resolve) => {
              releaseHeldLoaderResolvers.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ];

      const globalHistoryLengthBefore = window.history.length;
      const globalHistoryStateBefore: unknown = window.history.state;
      const isolatedFixture =
        routerKind === "browser"
          ? createIsolatedBrowserWindowFixture(
              "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
            )
          : null;

      const router =
        isolatedFixture !== null
          ? createBrowserRouter(routes, { window: isolatedFixture.window })
          : createMemoryRouter(routes, {
              initialEntries: [
                "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
              ],
            });

      let view: ReturnType<typeof render> | null = null;
      let unsubscribe: (() => void) | null = null;
      try {
        view = render(
          <StrictMode>
            <QueryClientProvider client={queryClientA}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
        await waitFor(() => {
          expect(
            (router.state.location.state as Record<string, unknown> | null)
              ?.gallerySearchOwner,
          ).toBeDefined();
        });

        // Push an identical stateless entry; then hold the owner-stamp replace in the route loader.
        await act(async () => {
          await router.navigate(
            "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
          );
        });
        // Wait for second push to settle, then push a third stateless entry with loader holding its stamp replace.
        await waitFor(() => {
          expect(
            (router.state.location.state as Record<string, unknown> | null)
              ?.gallerySearchOwner,
          ).toBeDefined();
        });

        // Intercept the stamp replace triggered right after pushing the stateless URL.
        unsubscribe = router.subscribe((state) => {
          if (
            state.navigation.state === "idle" &&
            state.historyAction === "PUSH" &&
            state.location.pathname === "/t/tenant-northstar/library" &&
            state.location.state === null
          ) {
            holdNextGalleryLoader = true;
          }
        });

        await act(async () => {
          await router.navigate(
            "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
          );
        });
        unsubscribe();
        unsubscribe = null;

        // Wait until the owner-stamp replace is suspended inside the route loader.
        await heldLoaderStarted;
        expect(router.state.location.state).toBeNull();
        expect(router.state.location.key).not.toBe("default");

        // Navigate to chat BEFORE the stamp replace commits -> interrupts stamp while entry stays state-free!
        await act(async () => {
          await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
        });
        for (const resolve of releaseHeldLoaderResolvers.splice(0)) {
          resolve();
        }
        expect(await screen.findByTestId("room-chat-target")).toBeVisible();

        // Swap to a brand-new QueryClient B (Account B) and navigate Back to the interrupted entry.
        activeAccount = "B";
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClientB}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        await act(async () => {
          await router.navigate(-1);
        });
        await waitFor(() => {
          expect(router.state.location.search).toBe("?tab=gallery");
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
        });
        expect(accountBQueries).not.toContain("artwork-1");
        expect(accountBQueries.every((q) => q === "")).toBe(true);
      } finally {
        for (const resolve of releaseHeldLoaderResolvers.splice(0)) {
          resolve();
        }
        unsubscribe?.();
        view?.unmount();
        router.dispose();
      }
      expect(window.history.length).toBe(globalHistoryLengthBefore);
      expect(window.history.state).toBe(globalHistoryStateBefore);
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    };

    await runInterruptedPushScenario("memory");
    await runInterruptedPushScenario("browser");

    // Also verify Tier 2: initial "default" entry whose stamp replace is interrupted
    // survives QueryClient A -> QueryClient B swap on the SAME router with 0 foreign GET ?q=!
    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const queryClientA = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    queryClientA.setQueryData(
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
    const queryClientB = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    queryClientB.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "bob@example.test",
          id: "account-bob",
        },
        actors: [],
      },
    );

    let loaderCalls = 0;
    const defaultStampHeldResolvers: Array<() => void> = [];
    const defaultStampHeld = new Promise<void>((resolve) => {
      defaultStampHeldResolvers.push(resolve);
    });
    const releaseDefaultStampResolvers: Array<() => void> = [];

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            loaderCalls += 1;
            // Call 1 is initial hydration; Call 2 is the initial owner-stamp replace!
            if (loaderCalls === 2) {
              for (const resolve of defaultStampHeldResolvers.splice(0)) {
                resolve();
              }
              await new Promise<void>((resolve) => {
                releaseDefaultStampResolvers.push(resolve);
              });
            }
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&q=artwork-1"],
      },
    );

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClientA}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await defaultStampHeld;
    expect(router.state.location.key).toBe("default");
    expect(router.state.location.state).toBeNull();

    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
    });
    for (const resolve of releaseDefaultStampResolvers.splice(0)) {
      resolve();
    }
    expect(await screen.findByTestId("room-chat-target")).toBeVisible();

    activeAccount = "B";
    view.rerender(
      <StrictMode>
        <QueryClientProvider client={queryClientB}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(accountBQueries).not.toContain("artwork-1");
    expect(accountBQueries.every((q) => q === "")).toBe(true);

    view.unmount();
    router.dispose();
    expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
    expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
  });

  it("[R23 P2-2] emits strictly 1 history.replaceState on initial mount (StrictMode ON & OFF) and cleanly re-stamps once when same owner returns after interrupted stamp", async () => {
    const items = [makeGalleryItem(1, { filename: "artwork-1.png" })];

    for (const strict of [true, false]) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        () => ({
          hidden_count: 0,
          items,
          page: { has_more: false },
          rooms: [],
          total_count: items.length,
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
          actors: [],
        },
      );

      const globalHistoryLengthBefore = window.history.length;
      const globalHistoryStateBefore: unknown = window.history.state;
      const isolatedFixture = createIsolatedBrowserWindowFixture(
        "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
      );

      const router = createBrowserRouter(
        [
          {
            element: <LibraryGalleryView tenantId="tenant-northstar" />,
            path: "/t/:tenantId/library",
          },
        ],
        { window: isolatedFixture.window },
      );
      // Spy after router construction (createBrowserHistory initializes idx:0 on startup).
      const replaceStateSpy = vi.spyOn(
        isolatedFixture.window.history,
        "replaceState",
      );
      let replaceEvents = 0;
      const unsubscribe = router.subscribe((state) => {
        if (state.historyAction === "REPLACE") replaceEvents += 1;
      });

      let view: ReturnType<typeof render> | null = null;
      try {
        const tree = (
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        );
        view = render(strict ? <StrictMode>{tree}</StrictMode> : tree);

        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
        await waitFor(() => {
          expect(
            (router.state.location.state as Record<string, unknown> | null)
              ?.gallerySearchOwner,
          ).toBeDefined();
        });
        await new Promise((resolve) => setTimeout(resolve, 40));

        expect(replaceEvents).toBe(1);
        expect(replaceStateSpy).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribe();
        view?.unmount();
        router.dispose();
        replaceStateSpy.mockRestore();
      }
      expect(window.history.length).toBe(globalHistoryLengthBefore);
      expect(window.history.state).toBe(globalHistoryStateBefore);
      expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
    }

    // Verify interrupted-by-chat return as the SAME owner stamps cleanly once!
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/gallery", () => ({
      hidden_count: 0,
      items,
      page: { has_more: false },
      rooms: [],
      total_count: items.length,
    }));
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

    let loaderCalls = 0;
    const stampHeldResolvers: Array<() => void> = [];
    const stampHeld = new Promise<void>((resolve) => {
      stampHeldResolvers.push(resolve);
    });
    const releaseHeldResolvers: Array<() => void> = [];

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            loaderCalls += 1;
            if (loaderCalls === 2) {
              for (const resolve of stampHeldResolvers.splice(0)) {
                resolve();
              }
              await new Promise<void>((resolve) => {
                releaseHeldResolvers.push(resolve);
              });
            }
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&q=artwork-1"],
      },
    );

    let replaceEvents = 0;
    const unsubscribe = router.subscribe((state) => {
      if (state.historyAction === "REPLACE") replaceEvents += 1;
    });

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

    await stampHeld;
    expect(replaceEvents).toBe(0);

    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
    });
    for (const resolve of releaseHeldResolvers.splice(0)) {
      resolve();
    }
    expect(await screen.findByTestId("room-chat-target")).toBeVisible();

    // Return as SAME owner A -> stamps the previously interrupted entry strictly once!
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(
        (router.state.location.state as Record<string, unknown> | null)
          ?.gallerySearchOwner,
      ).toBeDefined();
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(replaceEvents).toBe(1);

    unsubscribe();
    view.unmount();
    router.dispose();
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R24 P2-1 / P3-1] normal stamped navigations and pure replace-churn claims past cap occupy 0 Tier-1 fallback slots and never evict an earlier interrupted entry (0 foreign GET ?q= on fresh-client Back) in StrictMode", async () => {
    setClaimedUrlSearchOwnersCapForTest(4);
    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const queryClientA = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 0, retry: false },
      },
    });
    queryClientA.setQueryDefaults(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      { gcTime: Infinity },
    );
    queryClientA.setQueryData(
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
    const queryClientB = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 0, retry: false },
      },
    });
    queryClientB.setQueryDefaults(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      { gcTime: Infinity },
    );
    queryClientB.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "bob@example.test",
          id: "account-bob",
        },
        actors: [],
      },
    );

    let holdNextGalleryLoader = false;
    const heldStartedResolvers: Array<() => void> = [];
    const heldStarted = new Promise<void>((resolve) => {
      heldStartedResolvers.push(resolve);
    });
    const releaseHeldResolvers: Array<() => void> = [];

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of heldStartedResolvers.splice(0)) {
              resolve();
            }
            await new Promise<void>((resolve) => {
              releaseHeldResolvers.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&q=artwork-1"],
      },
    );

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClientA}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
    await waitFor(() => {
      expect(
        (router.state.location.state as Record<string, unknown> | null)
          ?.gallerySearchOwner,
      ).toBeDefined();
    });

    // Push a second stateless entry whose stamp replace is held and interrupted by navigating to chat.
    const unsubscribe = router.subscribe((state) => {
      if (
        state.navigation.state === "idle" &&
        state.historyAction === "PUSH" &&
        state.location.pathname === "/t/tenant-northstar/library" &&
        state.location.state === null
      ) {
        holdNextGalleryLoader = true;
      }
    });
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
      );
    });
    unsubscribe();
    await heldStarted;
    expect(router.state.location.state).toBeNull();
    expect(router.state.location.key).not.toBe("default");

    // Push chat to interrupt the held stamp; idx 1 remains state-free in history.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
    });
    for (const resolve of releaseHeldResolvers.splice(0)) {
      resolve();
    }
    expect(await screen.findByTestId("room-chat-target")).toBeVisible();

    // Perform 6 (> 4 test cap) pure replace:true stamped claims at idx 2 (zero history growth).
    for (let i = 1; i <= 6; i += 1) {
      await act(async () => {
        await router.navigate(
          `/t/tenant-northstar/library?tab=gallery&q=churn-${i}`,
          { replace: true },
        );
      });
    }

    // Replace idx 2 back to chat (zero history growth), swap to fresh QueryClient B, and click Back once!
    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-studio/chat", {
        replace: true,
      });
    });
    expect(await screen.findByTestId("room-chat-target")).toBeVisible();

    activeAccount = "B";
    view.rerender(
      <StrictMode>
        <QueryClientProvider client={queryClientB}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
    });
    expect(accountBQueries).not.toContain("artwork-1");
    expect(accountBQueries.every((q) => q === "")).toBe(true);

    view.unmount();
    router.dispose();
    expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
    expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
  });

  it("[R24 P2-2 / P3-2] preserves interrupted default-entry ownership across rebuilt createBrowserRouter (both fresh QueryClient and same QueryClient account switch) and leaves 0 stale residue for fresh browser deep links", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    for (const mode of ["fresh-client", "same-client-switch"] as const) {
      const runtime = createTestTeamHubRuntime();
      let activeAccount: "A" | "B" = "A";
      const accountBQueries: string[] = [];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        ({ query }) => {
          const q = query.get("q") ?? "";
          if (activeAccount === "B") accountBQueries.push(q);
          const filtered = q
            ? items.filter((item) => item.filename.includes(q))
            : items;
          return {
            hidden_count: 0,
            items: filtered,
            page: { has_more: false },
            rooms: [],
            total_count: filtered.length,
          };
        },
      );

      const queryClientA = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientA.setQueryData(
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
      queryClientA.setQueryData(teamHubSessionQueryKey, {
        account_id: "account-alice",
        id: "session-alice",
      });

      const queryClientB =
        mode === "fresh-client"
          ? new QueryClient({
              defaultOptions: {
                mutations: { retry: false },
                queries: { retry: false },
              },
            })
          : queryClientA;

      let loaderCalls = 0;
      const stampHeldResolvers: Array<() => void> = [];
      const stampHeld = new Promise<void>((resolve) => {
        stampHeldResolvers.push(resolve);
      });
      const releaseHeldResolvers: Array<() => void> = [];

      const makeRoutes = () => [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            loaderCalls += 1;
            if (loaderCalls === 2) {
              for (const resolve of stampHeldResolvers.splice(0)) {
                resolve();
              }
              await new Promise<void>((resolve) => {
                releaseHeldResolvers.push(resolve);
              });
            }
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ];

      const globalHistoryLengthBefore = window.history.length;
      const globalHistoryStateBefore: unknown = window.history.state;
      const isolatedFixture = createIsolatedBrowserWindowFixture(
        "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
      );

      const router1 = createBrowserRouter(makeRoutes(), {
        window: isolatedFixture.window,
      });
      let router2: ReturnType<typeof createBrowserRouter> | null = null;
      let view1: ReturnType<typeof render> | null = null;
      let view2: ReturnType<typeof render> | null = null;

      try {
        view1 = render(
          <StrictMode>
            <QueryClientProvider client={queryClientA}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router1} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        await stampHeld;
        expect(router1.state.location.key).toBe("default");
        expect(router1.state.location.state).toBeNull();

        await act(async () => {
          await router1.navigate("/t/tenant-northstar/rooms/room-studio/chat");
        });
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        expect(await screen.findByTestId("room-chat-target")).toBeVisible();

        // Tear down browser router #1 and rebuild browser router #2 over the SAME isolated window.history.
        view1.unmount();
        view1 = null;
        router1.dispose();

        activeAccount = "B";
        queryClientB.setQueryData(
          teamHubIdentityQueryOptions(runtime.client).queryKey,
          {
            account: {
              created_at: "2026-12-25T00:00:00Z",
              email: "bob@example.test",
              id: "account-bob",
            },
            actors: [],
          },
        );
        queryClientB.setQueryData(teamHubSessionQueryKey, {
          account_id: "account-bob",
          id: "session-bob",
        });

        const rebuiltRouter = createBrowserRouter(makeRoutes(), {
          window: isolatedFixture.window,
        });
        router2 = rebuiltRouter;
        view2 = render(
          <StrictMode>
            <QueryClientProvider client={queryClientB}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={rebuiltRouter} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(await screen.findByTestId("room-chat-target")).toBeVisible();

        await act(async () => {
          await rebuiltRouter.navigate(-1);
        });
        await waitFor(() => {
          expect(rebuiltRouter.state.location.search).toBe("?tab=gallery");
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
        });
        expect(accountBQueries).not.toContain("artwork-1");
        expect(accountBQueries.every((q) => q === "")).toBe(true);
      } finally {
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        view1?.unmount();
        view2?.unmount();
        router1.dispose();
        router2?.dispose();
      }

      expect(window.history.length).toBe(globalHistoryLengthBefore);
      expect(window.history.state).toBe(globalHistoryStateBefore);
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    }

    // Immediately verify a fresh browser deep link on an isolated window loads ?q=artwork-1 normally!
    const freshRuntime = createTestTeamHubRuntime();
    const freshQueries: string[] = [];
    freshRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        freshQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );
    const freshClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    freshClient.setQueryData(
      teamHubIdentityQueryOptions(freshRuntime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "carol@example.test",
          id: "account-carol",
        },
        actors: [],
      },
    );

    const globalHistoryLengthBefore = window.history.length;
    const globalHistoryStateBefore: unknown = window.history.state;
    const freshFixture = createIsolatedBrowserWindowFixture(
      "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
    );
    const freshRouter = createBrowserRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          path: "/t/:tenantId/library",
        },
      ],
      { window: freshFixture.window },
    );
    let freshView: ReturnType<typeof render> | null = null;
    try {
      freshView = render(
        <StrictMode>
          <QueryClientProvider client={freshClient}>
            <TeamHubRuntimeProvider runtime={freshRuntime}>
              <RouterProvider router={freshRouter} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      expect(freshQueries).toContain("artwork-1");
      expect(freshRouter.state.location.search).toBe(
        "?tab=gallery&q=artwork-1",
      );
    } finally {
      freshView?.unmount();
      freshRouter.dispose();
    }
    expect(window.history.length).toBe(globalHistoryLengthBefore);
    expect(window.history.state).toBe(globalHistoryStateBefore);
    expect(getGalleryScopeStateCountForTest(freshClient)).toBe(0);
  });

  it("[R25 P2-1] PUSHing same gallery path without q (even with overlapping typing before commit) NEVER deletes fallback ownership of a still-reachable interrupted entry (0 foreign GET ?q= on Back) in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    for (const routerKind of ["memory", "browser"] as const) {
      const runtime = createTestTeamHubRuntime();
      let activeAccount: "A" | "B" = "A";
      const accountBQueries: string[] = [];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        ({ query }) => {
          const q = query.get("q") ?? "";
          if (activeAccount === "B") accountBQueries.push(q);
          const filtered = q
            ? items.filter((item) => item.filename.includes(q))
            : items;
          return {
            hidden_count: 0,
            items: filtered,
            page: { has_more: false },
            rooms: [],
            total_count: filtered.length,
          };
        },
      );

      const queryClientA = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientA.setQueryData(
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
      const queryClientB = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientB.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );

      let holdNextGalleryLoader = false;
      const heldStartedResolvers: Array<() => void> = [];
      const heldStarted = new Promise<void>((resolve) => {
        heldStartedResolvers.push(resolve);
      });
      const releaseHeldResolvers: Array<() => void> = [];

      const routes = [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of heldStartedResolvers.splice(0)) {
              resolve();
            }
            await new Promise<void>((resolve) => {
              releaseHeldResolvers.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ];

      const globalHistoryLengthBefore = window.history.length;
      const isolatedFixture =
        routerKind === "browser"
          ? createIsolatedBrowserWindowFixture(
              "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
            )
          : null;
      const router =
        isolatedFixture !== null
          ? createBrowserRouter(routes, { window: isolatedFixture.window })
          : createMemoryRouter(routes, {
              initialEntries: [
                "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
              ],
            });

      let view: ReturnType<typeof render> | null = null;
      let unsubscribe: (() => void) | null = null;
      try {
        view = render(
          <StrictMode>
            <QueryClientProvider client={queryClientA}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
        await waitFor(() => {
          expect(
            (router.state.location.state as Record<string, unknown> | null)
              ?.gallerySearchOwner,
          ).toBeDefined();
        });

        // Push a keyed stateless entry whose owner-stamp replace is suspended in the loader.
        unsubscribe = router.subscribe((state) => {
          if (
            state.navigation.state === "idle" &&
            state.historyAction === "PUSH" &&
            state.location.pathname === "/t/tenant-northstar/library" &&
            state.location.state === null
          ) {
            holdNextGalleryLoader = true;
          }
        });
        await act(async () => {
          await router.navigate(
            "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
          );
        });
        unsubscribe();
        unsubscribe = null;
        await heldStarted;

        // PUSH the same gallery path WITHOUT q, and fire a typing re-render BEFORE React commits the PUSH!
        const pushPromise = router.navigate(
          "/t/tenant-northstar/library?tab=gallery",
        );
        fireEvent.change(screen.getByTestId("gallery-search-input"), {
          target: { value: "artwork-1-draft" },
        });
        await act(async () => {
          await pushPromise;
        });
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }

        // Push chat, swap to brand-new QueryClient B, and navigate Back (-2) to the interrupted entry.
        await act(async () => {
          await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
        });
        expect(await screen.findByTestId("room-chat-target")).toBeVisible();

        activeAccount = "B";
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClientB}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        await act(async () => {
          await router.navigate(-2);
        });
        await waitFor(() => {
          expect(router.state.location.search).toBe("?tab=gallery");
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
        });
        expect(accountBQueries).not.toContain("artwork-1");
        expect(accountBQueries.every((q) => q === "")).toBe(true);
      } finally {
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        unsubscribe?.();
        view?.unmount();
        router.dispose();
      }
      expect(window.history.length).toBe(globalHistoryLengthBefore);
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    }
  });

  async function runUnmountingReplaceChurnCase(
    routerKind: "memory" | "browser",
    options: {
      readonly queryPrefix: string;
      readonly typingDuringUnmount: boolean;
    },
  ): Promise<void> {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];
    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const queryClientA = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 0, retry: false },
      },
    });
    queryClientA.setQueryDefaults(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      { gcTime: Infinity },
    );
    queryClientA.setQueryData(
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
    const queryClientB = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 0, retry: false },
      },
    });
    queryClientB.setQueryDefaults(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      { gcTime: Infinity },
    );
    queryClientB.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "bob@example.test",
          id: "account-bob",
        },
        actors: [],
      },
    );

    const controller = new AbortController();
    let holdNextGalleryLoader = false;
    const heldStartedResolvers: Array<() => void> = [];
    const releaseHeldResolvers: Array<() => void> = [];
    const waitForHeldLoader = (): Promise<boolean> => {
      const p = waitWithDeadline(
        new Promise<boolean>((resolve) => {
          heldStartedResolvers.push(() => resolve(true));
        }),
        10_000,
        controller.signal,
      ).catch((error: unknown) => {
        if (controller.signal.aborted) return false;
        throw error;
      });
      // Immediately observe so an early navigation throw/abort before awaiting
      // never triggers an unobserved promise rejection.
      void p.catch(() => {});
      return p;
    };

    const routes = [
      {
        element: <LibraryGalleryView tenantId="tenant-northstar" />,
        loader: async () => {
          if (!holdNextGalleryLoader) return null;
          holdNextGalleryLoader = false;
          for (const resolve of heldStartedResolvers.splice(0)) {
            resolve();
          }
          if (controller.signal.aborted) return null;
          await new Promise<void>((resolve) => {
            releaseHeldResolvers.push(resolve);
          });
          return null;
        },
        path: "/t/:tenantId/library",
      },
      {
        element: <div data-testid="room-chat-target">Room chat target</div>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
    ];

    const globalHistoryLengthBefore = window.history.length;
    const isolatedFixture =
      routerKind === "browser"
        ? createIsolatedBrowserWindowFixture(
            "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
          )
        : null;
    const router =
      isolatedFixture !== null
        ? createBrowserRouter(routes, { window: isolatedFixture.window })
        : createMemoryRouter(routes, {
            initialEntries: [
              "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
            ],
          });

    let view: ReturnType<typeof render> | null = null;
    let unsubscribe: (() => void) | null = null;
    let cleanedUp = false;
    setClaimedUrlSearchOwnersCapForTest(4);
    const teardown = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      setClaimedUrlSearchOwnersCapForTest(undefined);
      controller.abort();
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      unsubscribe?.();
      unsubscribe = null;
      view?.unmount();
      view = null;
      cleanup();
      router.dispose();
      queryClientA.clear();
      queryClientB.clear();
      vi.useRealTimers();
    };
    onTestFinished(teardown);

    try {
      view = render(
        <StrictMode>
          <QueryClientProvider client={queryClientA}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      if (controller.signal.aborted) return;
      await waitFor(() => {
        expect(
          (router.state.location.state as Record<string, unknown> | null)
            ?.gallerySearchOwner,
        ).toBeDefined();
      });
      if (controller.signal.aborted) return;

      // Hold stamp on a PUSHed reachable entry (idx 1), then push /chat (idx 2).
      const firstHeld = waitForHeldLoader();
      unsubscribe = router.subscribe((state) => {
        if (
          state.navigation.state === "idle" &&
          state.location.pathname === "/t/tenant-northstar/library" &&
          state.location.state === null
        ) {
          holdNextGalleryLoader = true;
        }
      });
      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
        );
      });
      if (!(await firstHeld) || controller.signal.aborted) return;
      const protectedEntryKey = router.state.location.key;

      await act(async () => {
        await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
      });
      if (controller.signal.aborted) return;
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();
      if (controller.signal.aborted) return;

      // Repeat 6 times at idx 2 (> 4 test Tier-1 cap): REPLACE /chat -> gallery (hold stamp!) ->
      // REPLACE back to /chat (optionally firing a stale typing re-render BEFORE React commits /chat).
      for (let i = 1; i <= 6; i += 1) {
        if (controller.signal.aborted) return;
        const churnHeld = waitForHeldLoader();
        await act(async () => {
          await router.navigate(
            `/t/tenant-northstar/library?tab=gallery&q=${options.queryPrefix}-${i}`,
            { replace: true },
          );
        });
        if (!(await churnHeld) || controller.signal.aborted) return;
        if (options.typingDuringUnmount) {
          const chatReplace = router.navigate(
            "/t/tenant-northstar/rooms/room-studio/chat",
            { replace: true },
          );
          fireEvent.change(screen.getByTestId("gallery-search-input"), {
            target: { value: `typing-during-unmount-${i}` },
          });
          await act(async () => {
            await chatReplace;
          });
        } else {
          await act(async () => {
            await router.navigate(
              "/t/tenant-northstar/rooms/room-studio/chat",
              {
                replace: true,
              },
            );
          });
        }
        if (controller.signal.aborted) return;
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
      }
      if (controller.signal.aborted) return;
      unsubscribe?.();
      unsubscribe = null;
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );

      // Swap to fresh QueryClient B at /chat (idx 2) and click Back (-1) -> idx 1 MUST still be protected!
      activeAccount = "B";
      view?.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClientB}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      let seenPopKey: string | null = null;
      const popUnsub = router.subscribe((state) => {
        if (state.historyAction === "POP" && seenPopKey === null) {
          seenPopKey = state.location.key;
        }
      });
      await act(async () => {
        await router.navigate(-1);
      });
      popUnsub();
      if (controller.signal.aborted) return;
      expect(seenPopKey).toBe(protectedEntryKey);
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery");
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
      });
      if (controller.signal.aborted) return;
      expect(accountBQueries).not.toContain("artwork-1");
      expect(accountBQueries.every((q) => q === "")).toBe(true);
      teardown();
      expect(window.history.length).toBe(globalHistoryLengthBefore);
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    } finally {
      teardown();
    }
  }

  it("[R25 P2-2 memory] router-lifecycle REPLACE subscriber reclaims interrupted replacements past cap that unmount Gallery to /chat so an earlier reachable interrupted entry is NEVER evicted (0 foreign GET ?q=) in StrictMode", async () => {
    await runUnmountingReplaceChurnCase("memory", {
      queryPrefix: "unmount-churn",
      typingDuringUnmount: false,
    });
  });

  it("[R25 P2-2 browser] router-lifecycle REPLACE subscriber reclaims interrupted replacements past cap that unmount Gallery to /chat so an earlier reachable interrupted entry is NEVER evicted (0 foreign GET ?q=) in StrictMode", async () => {
    await runUnmountingReplaceChurnCase("browser", {
      queryPrefix: "unmount-churn",
      typingDuringUnmount: false,
    });
  });

  it("[R25 P2-3 / P3-1] isolates independent createMemoryRouter instances even when their default URL matches ambient window.location while keeping browser router recreation shared on isolated window.history", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    const originalHref = window.location.href;
    const preTestState: unknown = window.history.state;
    const originalLength = window.history.length;
    const seededState = { gallerySentinel: "pre-test-history-state" };

    const runtime1 = createTestTeamHubRuntime();
    let activeAccount1: "A" | "B" = "A";
    const router1AccountBQueries: string[] = [];
    runtime1.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount1 === "B") router1AccountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const runtime2 = createTestTeamHubRuntime();
    const router2Queries: string[] = [];
    runtime2.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        router2Queries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const client1A = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    client1A.setQueryData(
      teamHubIdentityQueryOptions(runtime1.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "alice@example.test",
          id: "account-alice",
        },
        actors: [],
      },
    );
    const client1B = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    client1B.setQueryData(
      teamHubIdentityQueryOptions(runtime1.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "bob@example.test",
          id: "account-bob",
        },
        actors: [],
      },
    );
    const client2 = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    client2.setQueryData(
      teamHubIdentityQueryOptions(runtime2.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "carol@example.test",
          id: "account-carol",
        },
        actors: [],
      },
    );

    let router1LoaderCalls = 0;
    const router1HeldResolvers: Array<() => void> = [];
    const router1Held = new Promise<void>((resolve) => {
      router1HeldResolvers.push(resolve);
    });
    const releaseRouter1Held: Array<() => void> = [];

    window.history.replaceState(seededState, "", originalHref);
    try {
      await withAmbientBrowserHistorySetup(
        "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
        () =>
          createMemoryRouter(
            [
              {
                element: <LibraryGalleryView tenantId="tenant-northstar" />,
                loader: async () => {
                  router1LoaderCalls += 1;
                  if (router1LoaderCalls === 2) {
                    for (const resolve of router1HeldResolvers.splice(0)) {
                      resolve();
                    }
                    await new Promise<void>((resolve) => {
                      releaseRouter1Held.push(resolve);
                    });
                  }
                  return null;
                },
                path: "/t/:tenantId/library",
              },
              {
                element: (
                  <div data-testid="room-chat-target">Room chat target</div>
                ),
                path: "/t/:tenantId/rooms/:roomId/chat",
              },
            ],
            {
              initialEntries: [
                "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
              ],
            },
          ),
        async (createdRouter1) => {
          const createdRouter2 = createMemoryRouter(
            [
              {
                element: <LibraryGalleryView tenantId="tenant-northstar" />,
                path: "/t/:tenantId/library",
              },
            ],
            {
              initialEntries: [
                "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
              ],
            },
          );
          let view1: ReturnType<typeof render> | null = null;
          let view2: ReturnType<typeof render> | null = null;
          try {
            // Mount independent MemoryRouter #1 at the EXACT ambient window.location URL and interrupt its default stamp.
            view1 = render(
              <StrictMode>
                <QueryClientProvider client={client1A}>
                  <TeamHubRuntimeProvider runtime={runtime1}>
                    <RouterProvider router={createdRouter1} />
                    <ToastViewport />
                  </TeamHubRuntimeProvider>
                </QueryClientProvider>
              </StrictMode>,
            );
            await router1Held;
            await act(async () => {
              await createdRouter1.navigate(
                "/t/tenant-northstar/rooms/room-studio/chat",
              );
            });
            for (const resolve of releaseRouter1Held.splice(0)) {
              resolve();
            }
            expect(await screen.findByTestId("room-chat-target")).toBeVisible();

            // Mount independent MemoryRouter #2 at the EXACT same ambient URL -> MUST NOT collide with Router #1!
            view2 = render(
              <StrictMode>
                <QueryClientProvider client={client2}>
                  <TeamHubRuntimeProvider runtime={runtime2}>
                    <RouterProvider router={createdRouter2} />
                    <ToastViewport />
                  </TeamHubRuntimeProvider>
                </QueryClientProvider>
              </StrictMode>,
            );
            expect(await screen.findAllByTestId("gallery-card")).toHaveLength(
              1,
            );
            expect(createdRouter2.state.location.search).toBe(
              "?tab=gallery&q=artwork-1",
            );
            expect(router2Queries).toContain("artwork-1");
            view2.unmount();
            view2 = null;

            // Returning to Router #1's interrupted default entry under Account B MUST STILL be blocked!
            activeAccount1 = "B";
            view1.rerender(
              <StrictMode>
                <QueryClientProvider client={client1B}>
                  <TeamHubRuntimeProvider runtime={runtime1}>
                    <RouterProvider router={createdRouter1} />
                    <ToastViewport />
                  </TeamHubRuntimeProvider>
                </QueryClientProvider>
              </StrictMode>,
            );
            await act(async () => {
              await createdRouter1.navigate(-1);
            });
            await waitFor(() => {
              expect(createdRouter1.state.location.search).toBe("?tab=gallery");
              expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
            });
            expect(router1AccountBQueries).not.toContain("artwork-1");
            expect(router1AccountBQueries.every((q) => q === "")).toBe(true);
          } finally {
            for (const resolve of releaseRouter1Held.splice(0)) {
              resolve();
            }
            view1?.unmount();
            view2?.unmount();
            createdRouter2.dispose();
          }
        },
      );

      // Inject a router constructor failure directly into the real browser-history setup helper
      // and verify both URL and non-null seeded window.history.state are restored verbatim.
      await expect(
        withAmbientBrowserHistorySetup(
          "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
          () => {
            throw new Error("simulated router setup failure");
          },
          async () => undefined,
        ),
      ).rejects.toThrow("simulated router setup failure");
      expect(window.location.href).toBe(originalHref);
      expect(window.history.length).toBe(originalLength);
      expect(window.history.state).toEqual(seededState);
    } finally {
      window.history.replaceState(preTestState, "", originalHref);
    }
    expect(window.location.href).toBe(originalHref);
    expect(window.history.length).toBe(originalLength);
    expect(window.history.state).toEqual(preTestState);
    expect(getGalleryScopeStateCountForTest(client1A)).toBe(0);
    expect(getGalleryScopeStateCountForTest(client1B)).toBe(0);
    expect(getGalleryScopeStateCountForTest(client2)).toBe(0);
  });

  it("[R26 P2-1] batched PUSH without q followed by REPLACE with origin=all before React commits NEVER deletes a still-reachable interrupted PUSH source (0 foreign GET ?q= on Back) in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    for (const routerKind of ["memory", "browser"] as const) {
      const runtime = createTestTeamHubRuntime();
      let activeAccount: "A" | "B" = "A";
      const accountBQueries: string[] = [];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        ({ query }) => {
          const q = query.get("q") ?? "";
          if (activeAccount === "B") accountBQueries.push(q);
          const filtered = q
            ? items.filter((item) => item.filename.includes(q))
            : items;
          return {
            hidden_count: 0,
            items: filtered,
            page: { has_more: false },
            rooms: [],
            total_count: filtered.length,
          };
        },
      );

      const queryClientA = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientA.setQueryData(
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
      const queryClientB = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientB.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );

      let holdNextGalleryLoader = false;
      const heldStartedResolvers: Array<() => void> = [];
      const heldStarted = new Promise<void>((resolve) => {
        heldStartedResolvers.push(resolve);
      });
      const releaseHeldResolvers: Array<() => void> = [];

      const routes = [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of heldStartedResolvers.splice(0)) {
              resolve();
            }
            await new Promise<void>((resolve) => {
              releaseHeldResolvers.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ];

      const globalHistoryLengthBefore = window.history.length;
      const isolatedFixture =
        routerKind === "browser"
          ? createIsolatedBrowserWindowFixture(
              "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
            )
          : null;
      const router =
        isolatedFixture !== null
          ? createBrowserRouter(routes, { window: isolatedFixture.window })
          : createMemoryRouter(routes, {
              initialEntries: [
                "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
              ],
            });

      let view: ReturnType<typeof render> | null = null;
      let unsubscribe: (() => void) | null = null;
      try {
        view = render(
          <StrictMode>
            <QueryClientProvider client={queryClientA}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
        await waitFor(() => {
          expect(
            (router.state.location.state as Record<string, unknown> | null)
              ?.gallerySearchOwner,
          ).toBeDefined();
        });

        // Push a keyed stateless entry S (idx 1) whose owner-stamp replace is held by the loader.
        unsubscribe = router.subscribe((state) => {
          if (
            state.navigation.state === "idle" &&
            state.historyAction === "PUSH" &&
            state.location.pathname === "/t/tenant-northstar/library" &&
            state.location.state === null
          ) {
            holdNextGalleryLoader = true;
          }
        });
        await act(async () => {
          await router.navigate(
            "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
          );
        });
        unsubscribe();
        unsubscribe = null;
        await heldStarted;
        const interruptedEntryKey = router.state.location.key;
        expect(router.state.location.state).toBeNull();

        // Commit no-q PUSH M (idx 2, M !== S) then immediately REPLACE M with origin=all
        // inside a single React commit batch so React never commits M before REPLACE overwrites M.
        await act(async () => {
          await router.navigate("/t/tenant-northstar/library?tab=gallery");
          const intermediatePushKey = router.state.location.key;
          expect(intermediatePushKey).not.toBe(interruptedEntryKey);
          expect(router.state.location.search).toBe("?tab=gallery");
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
          await router.navigate(
            "/t/tenant-northstar/library?tab=gallery&origin=all",
            { replace: true },
          );
        });
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        expect(router.state.location.search).toBe("?tab=gallery&origin=all");

        // Push chat (idx 3), swap to brand-new QueryClient B, and navigate Back (-2) to idx 1 (exact key S).
        await act(async () => {
          await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
        });
        expect(await screen.findByTestId("room-chat-target")).toBeVisible();

        activeAccount = "B";
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClientB}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        let landedPopKey: string | null = null;
        const popUnsub = router.subscribe((state) => {
          if (state.historyAction === "POP" && landedPopKey === null) {
            landedPopKey = state.location.key;
          }
        });
        await act(async () => {
          await router.navigate(-2);
        });
        popUnsub();
        expect(landedPopKey).toBe(interruptedEntryKey);
        await waitFor(() => {
          expect(router.state.location.search).toBe("?tab=gallery");
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
        });
        expect(accountBQueries).not.toContain("artwork-1");
        expect(accountBQueries.every((q) => q === "")).toBe(true);
      } finally {
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        unsubscribe?.();
        view?.unmount();
        router.dispose();
      }
      expect(window.history.length).toBe(globalHistoryLengthBefore);
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    }
  });

  it("[R26 P2-2a / R27 P2-1 / R28 P3-2] stale render or keyed remount after synchronous router REPLACE to /chat + immediate account switch emits 0 gallery GETs and 0 nonce-bearing replacement attempts in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];
    const GalleryRemountKeyContext = createContext("mount-a");
    let observedKeyedRemountRenders: Array<{
      readonly pathname: string;
      readonly remountKey: string;
      readonly search: string;
    }> = [];
    function KeyedGalleryRoute() {
      const remountKey = useContext(GalleryRemountKeyContext);
      const renderedLocation = useLocation();
      if (remountKey === "mount-b") {
        observedKeyedRemountRenders.push({
          pathname: renderedLocation.pathname,
          remountKey,
          search: renderedLocation.search,
        });
      }
      return (
        <LibraryGalleryView key={remountKey} tenantId="tenant-northstar" />
      );
    }

    for (const mode of [
      "fresh-client",
      "same-client-switch",
      "keyed-remount",
    ] as const) {
      for (const routerKind of ["memory", "browser"] as const) {
        observedKeyedRemountRenders = [];
        const runtime = createTestTeamHubRuntime();
        let activeAccount: "A" | "B" = "A";
        let supersededWindowActive = false;
        const supersededRequests: string[] = [];
        const supersededStampAttempts: unknown[] = [];

        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/library/gallery",
          ({ query }) => {
            const q = query.get("q") ?? "";
            if (supersededWindowActive || activeAccount === "B") {
              supersededRequests.push(q);
            }
            const filtered = q
              ? items.filter((item) => item.filename.includes(q))
              : items;
            return {
              hidden_count: 0,
              items: filtered,
              page: { has_more: false },
              rooms: [],
              total_count: filtered.length,
            };
          },
        );

        const queryClientA = new QueryClient({
          defaultOptions: {
            mutations: { retry: false },
            queries: { retry: false },
          },
        });
        queryClientA.setQueryData(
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
        queryClientA.setQueryData(teamHubSessionQueryKey, {
          account_id: "account-alice",
          id: "session-alice",
        });

        const queryClientB =
          mode === "fresh-client" || mode === "keyed-remount"
            ? new QueryClient({
                defaultOptions: {
                  mutations: { retry: false },
                  queries: { retry: false },
                },
              })
            : queryClientA;

        let holdNextGalleryLoader = false;
        const heldStartedResolvers: Array<() => void> = [];
        const heldStarted = new Promise<void>((resolve) => {
          heldStartedResolvers.push(resolve);
        });
        const releaseHeldResolvers: Array<() => void> = [];

        const routes = [
          {
            element: <KeyedGalleryRoute />,
            loader: async () => {
              if (!holdNextGalleryLoader) return null;
              holdNextGalleryLoader = false;
              for (const resolve of heldStartedResolvers.splice(0)) {
                resolve();
              }
              await new Promise<void>((resolve) => {
                releaseHeldResolvers.push(resolve);
              });
              return null;
            },
            path: "/t/:tenantId/library",
          },
          {
            element: <div data-testid="room-chat-target">Room chat target</div>,
            path: "/t/:tenantId/rooms/:roomId/chat",
          },
        ];

        const globalHistoryLengthBefore = window.history.length;
        const isolatedFixture =
          routerKind === "browser"
            ? createIsolatedBrowserWindowFixture(
                "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
              )
            : null;
        const router =
          isolatedFixture !== null
            ? createBrowserRouter(routes, { window: isolatedFixture.window })
            : createMemoryRouter(routes, {
                initialEntries: [
                  "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
                ],
              });

        let view: ReturnType<typeof render> | null = null;
        let unsubscribe: (() => void) | null = null;
        try {
          view = render(
            <StrictMode>
              <GalleryRemountKeyContext.Provider value="mount-a">
                <QueryClientProvider client={queryClientA}>
                  <TeamHubRuntimeProvider runtime={runtime}>
                    <RouterProvider router={router} />
                    <ToastViewport />
                  </TeamHubRuntimeProvider>
                </QueryClientProvider>
              </GalleryRemountKeyContext.Provider>
            </StrictMode>,
          );
          expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);

          unsubscribe = router.subscribe((state) => {
            if (
              state.navigation.state === "idle" &&
              state.historyAction === "PUSH" &&
              state.location.pathname === "/t/tenant-northstar/library" &&
              state.location.state === null
            ) {
              holdNextGalleryLoader = true;
            }
          });
          await act(async () => {
            await router.navigate(
              "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
            );
          });
          unsubscribe();
          unsubscribe = null;
          await heldStarted;

          // Synchronously advance router to /chat via REPLACE (reclaiming gallery entry) AND
          // immediately switch to Account B (including keyed remount!) before React commits /chat!
          const navigateSpy = vi.spyOn(router, "navigate");
          supersededWindowActive = true;
          const chatReplace = router.navigate(
            "/t/tenant-northstar/rooms/room-studio/chat",
            { replace: true },
          );
          activeAccount = "B";
          queryClientB.setQueryData(
            teamHubIdentityQueryOptions(runtime.client).queryKey,
            {
              account: {
                created_at: "2026-12-25T00:00:00Z",
                email: "bob@example.test",
                id: "account-bob",
              },
              actors: [],
            },
          );
          queryClientB.setQueryData(teamHubSessionQueryKey, {
            account_id: "account-bob",
            id: "session-bob",
          });
          if (mode === "fresh-client" || mode === "keyed-remount") {
            view.rerender(
              <StrictMode>
                <GalleryRemountKeyContext.Provider
                  value={mode === "keyed-remount" ? "mount-b" : "mount-a"}
                >
                  <QueryClientProvider client={queryClientB}>
                    <TeamHubRuntimeProvider runtime={runtime}>
                      <RouterProvider router={router} />
                      <ToastViewport />
                    </TeamHubRuntimeProvider>
                  </QueryClientProvider>
                </GalleryRemountKeyContext.Provider>
              </StrictMode>,
            );
          }
          await act(async () => {
            await chatReplace;
          });
          for (const resolve of releaseHeldResolvers.splice(0)) {
            resolve();
          }

          expect(await screen.findByTestId("room-chat-target")).toBeVisible();
          await new Promise((resolve) => setTimeout(resolve, 15));
          for (const call of navigateSpy.mock.calls) {
            const opts = call[1];
            const st = opts?.state as Record<string, unknown> | undefined;
            if (
              st &&
              ("gallerySearchOwnerStampNonce" in st ||
                "gallerySearchOwner" in st)
            ) {
              supersededStampAttempts.push(st);
            }
          }
          navigateSpy.mockRestore();
          if (mode === "keyed-remount") {
            expect(observedKeyedRemountRenders).toContainEqual({
              pathname: "/t/tenant-northstar/library",
              remountKey: "mount-b",
              search: "?tab=gallery&q=artwork-1",
            });
          }
          expect(supersededStampAttempts).toEqual([]);
          expect(router.state.location.pathname).toBe(
            "/t/tenant-northstar/rooms/room-studio/chat",
          );
          expect(supersededRequests).toEqual([]);
        } finally {
          for (const resolve of releaseHeldResolvers.splice(0)) {
            resolve();
          }
          unsubscribe?.();
          view?.unmount();
          router.dispose();
        }
        expect(window.history.length).toBe(globalHistoryLengthBefore);
        expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
        expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
      }
    }
  });

  it("[R26 P2-2b memory] typing during unmounting REPLACE navigations past cap to /chat resurrects 0 deleted Tier-1 claims so an earlier protected interrupted entry is NEVER evicted (0 foreign GET ?q=) in StrictMode", async () => {
    await runUnmountingReplaceChurnCase("memory", {
      queryPrefix: "stale-typing",
      typingDuringUnmount: true,
    });
  });

  it("[R26 P2-2b browser] typing during unmounting REPLACE navigations past cap to /chat resurrects 0 deleted Tier-1 claims so an earlier protected interrupted entry is NEVER evicted (0 foreign GET ?q=) in StrictMode", async () => {
    await runUnmountingReplaceChurnCase("browser", {
      queryPrefix: "stale-typing",
      typingDuringUnmount: true,
    });
  });

  it("[R26 P2-3] held POP to an earlier entry superseded by REPLACE to /chat NEVER deletes still-reachable forward entry S (0 foreign GET ?q=artwork-1 on Forward) in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];

    for (const routerKind of ["memory", "browser"] as const) {
      const runtime = createTestTeamHubRuntime();
      let activeAccount: "A" | "B" = "A";
      const accountBQueries: string[] = [];

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/library/gallery",
        ({ query }) => {
          const q = query.get("q") ?? "";
          if (activeAccount === "B") accountBQueries.push(q);
          const filtered = q
            ? items.filter((item) => item.filename.includes(q))
            : items;
          return {
            hidden_count: 0,
            items: filtered,
            page: { has_more: false },
            rooms: [],
            total_count: filtered.length,
          };
        },
      );

      const queryClientA = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientA.setQueryData(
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
      const queryClientB = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      queryClientB.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: "bob@example.test",
            id: "account-bob",
          },
          actors: [],
        },
      );

      const controller = new AbortController();
      let holdNextGalleryLoader = false;
      const heldStartedResolvers: Array<() => void> = [];
      const releaseHeldResolvers: Array<() => void> = [];
      const waitForHeldLoader = createAbortSafeWaiter(
        heldStartedResolvers,
        controller.signal,
      );

      const routes = [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of heldStartedResolvers.splice(0)) {
              resolve();
            }
            if (controller.signal.aborted) return null;
            await new Promise<void>((resolve) => {
              releaseHeldResolvers.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ];

      const globalHistoryLengthBefore = window.history.length;
      const isolatedFixture =
        routerKind === "browser"
          ? createIsolatedBrowserWindowFixture(
              "/t/tenant-northstar/library?tab=gallery",
            )
          : null;
      const router =
        isolatedFixture !== null
          ? createBrowserRouter(routes, { window: isolatedFixture.window })
          : createMemoryRouter(routes, {
              initialEntries: ["/t/tenant-northstar/library?tab=gallery"],
            });

      let view: ReturnType<typeof render> | null = null;
      let unsubscribe: (() => void) | null = null;
      let cleanedUp = false;
      const teardown = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        controller.abort();
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        unsubscribe?.();
        unsubscribe = null;
        view?.unmount();
        view = null;
        router.dispose();
      };
      onTestFinished(teardown);
      try {
        view = render(
          <StrictMode>
            <QueryClientProvider client={queryClientA}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
        if (controller.signal.aborted) return;

        // Push stateless entry S (idx 1) with ?q=artwork-1 and hold its owner-stamp loader.
        const stampHeld = waitForHeldLoader();
        unsubscribe = router.subscribe((state) => {
          if (
            state.navigation.state === "idle" &&
            state.historyAction === "PUSH" &&
            state.location.pathname === "/t/tenant-northstar/library" &&
            state.location.state === null
          ) {
            holdNextGalleryLoader = true;
          }
        });
        await act(async () => {
          await router.navigate(
            "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
          );
        });
        if (controller.signal.aborted) return;
        unsubscribe?.();
        unsubscribe = null;
        if (!(await stampHeld) || controller.signal.aborted) return;
        const protectedForwardKey = router.state.location.key;
        expect(router.state.location.state).toBeNull();

        // Start POP back to idx 0 with loader HELD, then supersede it with REPLACE to /chat
        // (which overwrites idx 0 while leaving idx 1 / S intact in Forward history!).
        holdNextGalleryLoader = true;
        const popHeld = waitForHeldLoader();
        const pendingPop = router.navigate(-1);
        if (!(await popHeld) || controller.signal.aborted) return;
        expect(router.state.navigation.state).toBe("loading");
        expect(router.state.navigation.historyAction).toBe("POP");

        await act(async () => {
          await router.navigate("/t/tenant-northstar/rooms/room-studio/chat", {
            replace: true,
          });
        });
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        await pendingPop;
        if (controller.signal.aborted) return;
        expect(await screen.findByTestId("room-chat-target")).toBeVisible();

        // Swap to Account B (fresh QueryClient) and navigate Forward (+1) back to S!
        activeAccount = "B";
        view.rerender(
          <StrictMode>
            <QueryClientProvider client={queryClientB}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RouterProvider router={router} />
                <ToastViewport />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        let landedForwardKey: string | null = null;
        const popUnsub = router.subscribe((state) => {
          if (state.historyAction === "POP" && landedForwardKey === null) {
            landedForwardKey = state.location.key;
          }
        });
        await act(async () => {
          await router.navigate(1);
        });
        popUnsub();
        if (controller.signal.aborted) return;
        expect(landedForwardKey).toBe(protectedForwardKey);
        await waitFor(() => {
          expect(router.state.location.search).toBe("?tab=gallery");
          expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
        });
        expect(accountBQueries).not.toContain("artwork-1");
        expect(accountBQueries.every((q) => q === "")).toBe(true);
      } finally {
        teardown();
      }
      expect(window.history.length).toBe(globalHistoryLengthBefore);
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    }
  });

  it("[R26 P2-4] changing origin/room filters while foreign-query clear is held strips foreign q without adopting it, and automatic URL writes never cancel a pending departure to /chat in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png", room_id: "room-studio" }),
      makeGalleryItem(2, {
        filename: "landscape-2.png",
        room_id: "room-design",
      }),
    ];
    const rooms = [
      { id: "room-studio", image_count: 1, name: "Studio" },
      { id: "room-design", image_count: 1, name: "Design" },
    ];

    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        const roomId = query.get("room_id") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = items.filter((item) => {
          if (q && !item.filename.includes(q)) return false;
          if (roomId && item.room_id !== roomId) return false;
          return true;
        });
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms,
          total_count: filtered.length,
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
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "account-alice",
      id: "session-alice",
    });

    const switchAccount = (next: "A" | "B") => {
      activeAccount = next;
      const isA = next === "A";
      queryClient.setQueryData(
        teamHubIdentityQueryOptions(runtime.client).queryKey,
        {
          account: {
            created_at: "2026-12-25T00:00:00Z",
            email: isA ? "alice@example.test" : "bob@example.test",
            id: isA ? "account-alice" : "account-bob",
          },
          actors: [],
        },
      );
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: isA ? "account-alice" : "account-bob",
        id: isA ? "session-alice" : "session-bob",
      });
    };

    const controller = new AbortController();
    let holdNextGalleryLoader = false;
    let holdNextChatLoader = false;
    const galleryHeldResolvers: Array<() => void> = [];
    const releaseGalleryHeld: Array<() => void> = [];
    const chatHeldResolvers: Array<() => void> = [];
    const releaseChatHeld: Array<() => void> = [];
    const waitForGalleryHeld = createAbortSafeWaiter(
      galleryHeldResolvers,
      controller.signal,
    );
    const waitForChatHeld = createAbortSafeWaiter(
      chatHeldResolvers,
      controller.signal,
    );

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of galleryHeldResolvers.splice(0)) {
              resolve();
            }
            if (controller.signal.aborted) return null;
            await new Promise<void>((resolve) => {
              releaseGalleryHeld.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          loader: async () => {
            if (!holdNextChatLoader) return null;
            holdNextChatLoader = false;
            for (const resolve of chatHeldResolvers.splice(0)) {
              resolve();
            }
            if (controller.signal.aborted) return null;
            await new Promise<void>((resolve) => {
              releaseChatHeld.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&q=artwork-1"],
      },
    );

    let view: ReturnType<typeof render> | null = null;
    let cleanedUp = false;
    const teardown = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      vi.useRealTimers();
      controller.abort();
      for (const resolve of releaseGalleryHeld.splice(0)) {
        resolve();
      }
      for (const resolve of releaseChatHeld.splice(0)) {
        resolve();
      }
      view?.unmount();
      view = null;
      router.dispose();
    };
    onTestFinished(teardown);
    try {
      // Part 1: Account A stamps ?q=artwork-1; switch to Account B with gallery loader held
      // so the foreign-query clear REPLACE is pending when the user clicks Origin "All images".
      view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      if (controller.signal.aborted) return;
      await waitFor(() => {
        expect(
          (router.state.location.state as Record<string, unknown> | null)
            ?.gallerySearchOwner,
        ).toBeDefined();
      });

      holdNextGalleryLoader = true;
      const foreignClearHeld = waitForGalleryHeld();
      act(() => {
        switchAccount("B");
      });
      if (!(await foreignClearHeld) || controller.signal.aborted) return;
      expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");

      // User clicks "All images" while foreign-clear REPLACE is still pending -> MUST strip q and NEVER adopt artwork-1!
      await act(async () => {
        fireEvent.click(screen.getByRole("tab", { name: "All images" }));
      });
      for (const resolve of releaseGalleryHeld.splice(0)) {
        resolve();
      }
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery&origin=all");
      });
      expect(accountBQueries).not.toContain("artwork-1");
      expect(accountBQueries.every((q) => q === "")).toBe(true);
      expect(
        (router.state.location.state as Record<string, unknown> | null)
          ?.gallerySearchOwner,
      ).toBeUndefined();

      // Part 1b: Repeat with Room filter change while a fresh foreign-query clear REPLACE is held.
      act(() => {
        switchAccount("A");
      });
      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
        );
      });
      await waitFor(() => {
        expect(
          (router.state.location.state as Record<string, unknown> | null)
            ?.gallerySearchOwner,
        ).toBeDefined();
      });

      holdNextGalleryLoader = true;
      const roomForeignClearHeld = waitForGalleryHeld();
      act(() => {
        switchAccount("B");
      });
      if (!(await roomForeignClearHeld) || controller.signal.aborted) return;
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(2);
      expect(router.state.location.search).toBe("?tab=gallery&q=artwork-1");

      fireEvent.click(
        screen.getByRole("combobox", { name: "Filter by conversation" }),
      );
      fireEvent.click(
        await screen.findByRole("option", { name: "Design (1)" }),
      );
      for (const resolve of releaseGalleryHeld.splice(0)) {
        resolve();
      }
      await waitFor(() => {
        expect(router.state.location.search).toBe(
          "?tab=gallery&room=room-design",
        );
      });
      expect(accountBQueries).not.toContain("artwork-1");
      expect(accountBQueries.every((q) => q === "")).toBe(true);
      expect(
        (router.state.location.state as Record<string, unknown> | null)
          ?.gallerySearchOwner,
      ).toBeUndefined();

      // Part 2: Pending departure to /chat (loader held) MUST NOT be cancelled by automatic
      // debounced search sync, unstamped owner-stamp, or foreign-clear effects!
      vi.useFakeTimers({ shouldAdvanceTime: true });
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "pending-draft-before-chat" },
      });
      holdNextChatLoader = true;
      const chatDepartureHeld = waitForChatHeld();
      const chatNav = router.navigate(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );
      if (!(await chatDepartureHeld) || controller.signal.aborted) return;
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );

      // Advance past the 200ms search debounce window while /chat departure is still loading.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(260);
      });
      vi.useRealTimers();
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );

      // Release /chat loader -> navigation MUST complete cleanly on /chat!
      for (const resolve of releaseChatHeld.splice(0)) {
        resolve();
      }
      await act(async () => {
        await chatNav;
      });
      if (controller.signal.aborted) return;
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );
      expect(accountBQueries).not.toContain("pending-draft-before-chat");
    } finally {
      teardown();
    }
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R27 P2-2] clearing historyPositionDiverged on confirmed same-slot Forward recovery lets subsequent ordinary REPLACE reclaim T so cycles past cap never evict older protected entry S in StrictMode", async () => {
    setClaimedUrlSearchOwnersCapForTest(4);
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];
    const runtime = createTestTeamHubRuntime();
    let activeAccount: "A" | "B" = "A";
    const accountBQueries: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (activeAccount === "B") accountBQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
        };
      },
    );

    const queryClientA = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 0, retry: false },
      },
    });
    queryClientA.setQueryDefaults(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      { gcTime: Infinity },
    );
    queryClientA.setQueryData(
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
    const queryClientB = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { gcTime: 0, retry: false },
      },
    });
    queryClientB.setQueryDefaults(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      { gcTime: Infinity },
    );
    queryClientB.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      {
        account: {
          created_at: "2026-12-25T00:00:00Z",
          email: "bob@example.test",
          id: "account-bob",
        },
        actors: [],
      },
    );

    const controller = new AbortController();
    let holdNextGalleryLoader = false;
    const heldStartedResolvers: Array<() => void> = [];
    const releaseHeldResolvers: Array<() => void> = [];
    const waitForHeldLoader = (): Promise<boolean> => {
      const p = waitWithDeadline(
        new Promise<boolean>((resolve) => {
          heldStartedResolvers.push(() => resolve(true));
        }),
        10_000,
        controller.signal,
      ).catch((error: unknown) => {
        if (controller.signal.aborted) return false;
        throw error;
      });
      void p.catch(() => {});
      return p;
    };

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of heldStartedResolvers.splice(0)) {
              resolve();
            }
            if (controller.signal.aborted) return null;
            await new Promise<void>((resolve) => {
              releaseHeldResolvers.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&q=artwork-1"],
      },
    );

    let view: ReturnType<typeof render> | null = null;
    let unsubscribe: (() => void) | null = null;
    let cleanedUp = false;
    const teardown = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      setClaimedUrlSearchOwnersCapForTest(undefined);
      controller.abort();
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      unsubscribe?.();
      unsubscribe = null;
      view?.unmount();
      view = null;
      cleanup();
      router.dispose();
      queryClientA.clear();
      queryClientB.clear();
    };
    onTestFinished(teardown);

    try {
      view = render(
        <StrictMode>
          <QueryClientProvider client={queryClientA}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      if (controller.signal.aborted) return;
      await waitFor(() => {
        expect(
          (router.state.location.state as Record<string, unknown> | null)
            ?.gallerySearchOwner,
        ).toBeDefined();
      });
      if (controller.signal.aborted) return;

      // Push protected interrupted entry S (idx 1), then push /chat (idx 2).
      const firstHeld = waitForHeldLoader();
      unsubscribe = router.subscribe((state) => {
        if (
          state.navigation.state === "idle" &&
          state.historyAction !== "POP" &&
          state.location.pathname === "/t/tenant-northstar/library" &&
          state.location.state === null
        ) {
          holdNextGalleryLoader = true;
        }
      });
      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/library?tab=gallery&q=artwork-1",
        );
      });
      if (!(await firstHeld) || controller.signal.aborted) return;
      const protectedEntryKey = router.state.location.key;

      await act(async () => {
        await router.navigate("/t/tenant-northstar/rooms/room-studio/chat");
      });
      if (controller.signal.aborted) return;
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();
      if (controller.signal.aborted) return;

      // Repeat 6 times at idx 2 (> 4 test Tier-1 cap): REPLACE /chat -> T (hold stamp) -> hold Back POP toward idx 1 ->
      // commit Forward POP back to T (navigation settles idle on T) -> ordinary REPLACE back to /chat!
      for (let i = 1; i <= 6; i += 1) {
        if (controller.signal.aborted) return;
        const stampHeld = waitForHeldLoader();
        await act(async () => {
          await router.navigate(
            `/t/tenant-northstar/library?tab=gallery&q=pop-recover-${i}`,
            { replace: true },
          );
        });
        if (!(await stampHeld) || controller.signal.aborted) return;

        holdNextGalleryLoader = true;
        const backHeld = waitForHeldLoader();
        let pendingBack!: Promise<void>;
        act(() => {
          pendingBack = router.navigate(-1);
        });
        if (!(await backHeld) || controller.signal.aborted) return;

        // Commit Forward back to T before Back finishes -> settles navigation.state === "idle" on T.
        holdNextGalleryLoader = false;
        await act(async () => {
          await router.navigate(1);
        });
        if (controller.signal.aborted) return;
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
        await act(async () => {
          await pendingBack;
        });
        if (controller.signal.aborted) return;

        // Ordinary REPLACE from T back to /chat MUST reclaim T cleanly!
        await act(async () => {
          await router.navigate("/t/tenant-northstar/rooms/room-studio/chat", {
            replace: true,
          });
        });
        if (controller.signal.aborted) return;
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
      }
      if (controller.signal.aborted) return;
      unsubscribe?.();
      unsubscribe = null;

      // Swap to fresh QueryClient B at /chat (idx 2) and navigate Back (-1) -> S MUST still be protected!
      activeAccount = "B";
      view?.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClientB}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      let landedKey: string | null = null;
      const popUnsub = router.subscribe((state) => {
        if (state.historyAction === "POP" && landedKey === null) {
          landedKey = state.location.key;
        }
      });
      await act(async () => {
        await router.navigate(-1);
      });
      popUnsub();
      if (controller.signal.aborted) return;
      expect(landedKey).toBe(protectedEntryKey);
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery");
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(2);
      });
      if (controller.signal.aborted) return;
      expect(accountBQueries).not.toContain("artwork-1");
      expect(accountBQueries.every((q) => q === "")).toBe(true);
      teardown();
      expect(getGalleryScopeStateCountForTest(queryClientA)).toBe(0);
      expect(getGalleryScopeStateCountForTest(queryClientB)).toBe(0);
    } finally {
      teardown();
    }
  });

  it("[R27 P2-3] debounced search never cancels pending same-pathname ?room= or ?tab= navigations, and deferred single/bulk Restore never overwrites pending /chat navigation in StrictMode", async () => {
    const visibleItem = makeGalleryItem(1, { filename: "artwork-1.png" });
    const hiddenItem = makeGalleryItem(2, { filename: "hidden-1.png" });
    let hiddenItems = [hiddenItem];
    const runtime = createTestTeamHubRuntime();
    let resolveSingleRestore:
      | ((v: { document_version_id: string; restored: boolean }) => void)
      | null = null;
    let resolveBulkRestore: ((v: { restored_count: number }) => void) | null =
      null;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const isHidden = query.get("hidden_only") === "true";
        const current = isHidden ? hiddenItems : [visibleItem];
        return {
          hidden_count: hiddenItems.length,
          items: current,
          page: { has_more: false },
          rooms: [
            { id: "room-studio", image_count: 1, name: "Studio" },
            { id: "room-design", image_count: 1, name: "Design" },
          ],
          total_count: current.length,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
      ({ params }) =>
        new Promise<{ document_version_id: string; restored: boolean }>(
          (resolve) => {
            resolveSingleRestore = (val) => {
              hiddenItems = [];
              resolve({
                ...val,
                document_version_id: params.documentVersionId!,
              });
            };
          },
        ),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/gallery/restore-all",
      () =>
        new Promise<{ restored_count: number }>((resolve) => {
          resolveBulkRestore = (val) => {
            hiddenItems = [];
            resolve(val);
          };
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
        actors: [],
      },
    );

    const controller = new AbortController();
    let holdNextGalleryLoader = false;
    let holdNextChatLoader = false;
    const galleryHeldResolvers: Array<() => void> = [];
    const releaseGalleryHeld: Array<() => void> = [];
    const chatHeldResolvers: Array<() => void> = [];
    const releaseChatHeld: Array<() => void> = [];
    const waitForGalleryHeld = createAbortSafeWaiter(
      galleryHeldResolvers,
      controller.signal,
    );
    const waitForChatHeld = createAbortSafeWaiter(
      chatHeldResolvers,
      controller.signal,
    );

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async () => {
            if (!holdNextGalleryLoader) return null;
            holdNextGalleryLoader = false;
            for (const resolve of galleryHeldResolvers.splice(0)) {
              resolve();
            }
            if (controller.signal.aborted) return null;
            await new Promise<void>((resolve) => {
              releaseGalleryHeld.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/library",
        },
        {
          element: <div data-testid="room-chat-target">Room chat target</div>,
          loader: async () => {
            if (!holdNextChatLoader) return null;
            holdNextChatLoader = false;
            for (const resolve of chatHeldResolvers.splice(0)) {
              resolve();
            }
            if (controller.signal.aborted) return null;
            await new Promise<void>((resolve) => {
              releaseChatHeld.push(resolve);
            });
            return null;
          },
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library?tab=gallery"] },
    );

    let view: ReturnType<typeof render> | null = null;
    let cleanedUp = false;
    const teardown = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      vi.useRealTimers();
      controller.abort();
      for (const resolve of releaseGalleryHeld.splice(0)) {
        resolve();
      }
      for (const resolve of releaseChatHeld.splice(0)) {
        resolve();
      }
      view?.unmount();
      view = null;
      router.dispose();
    };
    onTestFinished(teardown);
    try {
      view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      if (controller.signal.aborted) return;

      // 1a. Pending same-pathname ?room= navigation MUST NOT be cancelled by pending debounced search draft!
      vi.useFakeTimers({ shouldAdvanceTime: true });
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "stale-draft-room" },
      });
      holdNextGalleryLoader = true;
      const roomNavHeld = waitForGalleryHeld();
      let roomNav!: Promise<void>;
      act(() => {
        roomNav = router.navigate(
          "/t/tenant-northstar/library?tab=gallery&room=room-design",
        );
      });
      if (!(await roomNavHeld) || controller.signal.aborted) return;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe(
        "?tab=gallery&room=room-design",
      );
      for (const resolve of releaseGalleryHeld.splice(0)) {
        resolve();
      }
      await act(async () => {
        await roomNav;
      });
      if (controller.signal.aborted) return;
      expect(router.state.location.search).toBe(
        "?tab=gallery&room=room-design",
      );

      // 1b. Pending same-pathname ?tab=files navigation MUST NOT be cancelled by pending debounced search draft!
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "stale-draft-tab" },
      });
      holdNextGalleryLoader = true;
      const tabNavHeld = waitForGalleryHeld();
      let tabNav!: Promise<void>;
      act(() => {
        tabNav = router.navigate("/t/tenant-northstar/library?tab=files");
      });
      if (!(await tabNavHeld) || controller.signal.aborted) return;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      vi.useRealTimers();
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("?tab=files");
      for (const resolve of releaseGalleryHeld.splice(0)) {
        resolve();
      }
      await act(async () => {
        await tabNav;
      });
      if (controller.signal.aborted) return;
      expect(router.state.location.search).toBe("?tab=files");

      // 2a. Deferred single Restore (last hidden item) resolving while /chat navigation is pending
      // MUST NOT cancel /chat by calling updateUrlState({ hiddenOnly: false })!
      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/library?tab=gallery&hidden=1",
        );
      });
      const restoreSingleBtn = await screen.findByRole("button", {
        name: "Restore hidden-1.png to gallery",
      });
      fireEvent.click(restoreSingleBtn);
      await waitFor(() => {
        expect(resolveSingleRestore).not.toBeNull();
      });

      holdNextChatLoader = true;
      const chatHeld1 = waitForChatHeld();
      let chatNav1!: Promise<void>;
      act(() => {
        chatNav1 = router.navigate(
          "/t/tenant-northstar/rooms/room-studio/chat",
        );
      });
      if (!(await chatHeld1) || controller.signal.aborted) return;
      await act(async () => {
        resolveSingleRestore?.({
          document_version_id: hiddenItem.document_version_id,
          restored: true,
        });
      });
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );
      for (const resolve of releaseChatHeld.splice(0)) {
        resolve();
      }
      await act(async () => {
        await chatNav1;
      });
      if (controller.signal.aborted) return;
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );

      // 2b. Deferred bulk Restore All resolving while /chat navigation is pending
      // MUST NOT cancel /chat by calling updateUrlState({ hiddenOnly: false })!
      hiddenItems = [hiddenItem];
      await queryClient.invalidateQueries();
      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/library?tab=gallery&hidden=1",
        );
      });
      const restoreAllBtn = await screen.findByTestId(
        "gallery-restore-all-button",
      );
      fireEvent.click(restoreAllBtn);
      await waitFor(() => {
        expect(resolveBulkRestore).not.toBeNull();
      });

      holdNextChatLoader = true;
      const chatHeld2 = waitForChatHeld();
      let chatNav2!: Promise<void>;
      act(() => {
        chatNav2 = router.navigate(
          "/t/tenant-northstar/rooms/room-studio/chat",
        );
      });
      if (!(await chatHeld2) || controller.signal.aborted) return;
      await act(async () => {
        resolveBulkRestore?.({ restored_count: 1 });
      });
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );
      for (const resolve of releaseChatHeld.splice(0)) {
        resolve();
      }
      await act(async () => {
        await chatNav2;
      });
      if (controller.signal.aborted) return;
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );
    } finally {
      teardown();
    }
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R27 P3-1 / R30 P3-1 / R31 P3-1] synchronous router REPLACE to /chat tears down active gallery query observers via useSyncExternalStore BEFORE provider commits suspended /chat transition (0 gallery GETs on early invalidation) in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "artwork-1.png" }),
      makeGalleryItem(2, { filename: "landscape-2.png" }),
    ];
    const runtime = createTestTeamHubRuntime();
    let supersededWindowActive = false;
    const supersededRequests: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        if (supersededWindowActive) {
          supersededRequests.push(q);
        }
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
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

    const getActiveGalleryObserverCount = () =>
      queryClient
        .getQueryCache()
        .findAll({ queryKey: libraryGalleryTenantQueryKey("tenant-northstar") })
        .reduce((sum, entry) => sum + entry.getObserversCount(), 0);

    let suspendChatTransition = false;
    const releaseChatTransitionResolvers: Array<() => void> = [];
    const chatTransitionGate = new Promise<void>((resolve) => {
      releaseChatTransitionResolvers.push(resolve);
    });

    function StaleWitnessLibraryRoute() {
      const renderedLocation = useLocation();
      return (
        <div
          data-rendered-pathname={renderedLocation.pathname}
          data-testid="stale-library-shell"
        >
          <LibraryGalleryView tenantId="tenant-northstar" />
        </div>
      );
    }

    function SuspendedChatRoute() {
      if (suspendChatTransition) {
        // Suspend React Router's startTransition commit of /chat so the old
        // /library route remains mounted while liveRouter already holds /chat.
        use(chatTransitionGate);
      }
      return <div data-testid="room-chat-target">Room chat target</div>;
    }

    const router = createMemoryRouter(
      [
        {
          element: <StaleWitnessLibraryRoute />,
          path: "/t/:tenantId/library",
        },
        {
          element: <SuspendedChatRoute />,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/library?tab=gallery&q=artwork-1"],
      },
    );

    let view: ReturnType<typeof render> | null = null;
    try {
      view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <Suspense fallback={null}>
                <RouterProvider router={router} />
              </Suspense>
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      expect(screen.getByTestId("stale-library-shell")).toHaveAttribute(
        "data-rendered-pathname",
        "/t/tenant-northstar/library",
      );
      expect(getActiveGalleryObserverCount()).toBe(1);

      // Advance liveRouter to /chat while suspending RouterProvider's transition
      // commit of /chat: the stale /library shell remains mounted (no parent
      // rerender to /chat, no route unmount!), yet LibraryGalleryQueryHost's
      // useSyncExternalStore MUST already have detached its query observer -> 0!
      supersededWindowActive = true;
      suspendChatTransition = true;
      await act(async () => {
        await router.navigate("/t/tenant-northstar/rooms/room-studio/chat", {
          replace: true,
        });
      });
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-studio/chat",
      );
      expect(screen.getByTestId("stale-library-shell")).toHaveAttribute(
        "data-rendered-pathname",
        "/t/tenant-northstar/library",
      );
      expect(screen.queryByTestId("room-chat-target")).toBeNull();
      expect(screen.queryByTestId("library-gallery-view")).toBeNull();
      expect(getActiveGalleryObserverCount()).toBe(0);

      // Invalidate the query cache BEFORE RouterProvider commits /chat ->
      // MUST emit 0 gallery GET requests!
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      expect(screen.getByTestId("stale-library-shell")).toBeInTheDocument();
      expect(screen.queryByTestId("room-chat-target")).toBeNull();
      expect(supersededRequests).toEqual([]);

      // Now release the suspended /chat transition and confirm clean commit!
      await act(async () => {
        suspendChatTransition = false;
        for (const resolve of releaseChatTransitionResolvers.splice(0)) {
          resolve();
        }
        await chatTransitionGate;
      });
      expect(await screen.findByTestId("room-chat-target")).toBeVisible();
      expect(screen.queryByTestId("stale-library-shell")).toBeNull();
      expect(supersededRequests).toEqual([]);
    } finally {
      suspendChatTransition = false;
      for (const resolve of releaseChatTransitionResolvers.splice(0)) {
        resolve();
      }
      view?.unmount();
      router.dispose();
    }
    expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
  });

  it("[R28 P2-1 / R30 P2-1 / P3-3] canonical non-q match from ?origin=generated supersedes held search REPLACE and preserves newer draft when earlier search REPLACE commits first in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "art-sketch.png" }),
      makeGalleryItem(2, { filename: "artwork-final.png" }),
    ];
    const runtime = createTestTeamHubRuntime();
    const observedQueries: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        observedQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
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

    const controller = new AbortController();
    let holdQueryValue: string | null = null;
    const heldStartedResolvers: Array<() => void> = [];
    const releaseHeldResolvers: Array<() => void> = [];
    const waitForHeldLoader = (): Promise<boolean> => {
      const p = waitWithDeadline(
        new Promise<boolean>((resolve) => {
          heldStartedResolvers.push(() => resolve(true));
        }),
        10_000,
        controller.signal,
      ).catch((error: unknown) => {
        if (controller.signal.aborted) return false;
        throw error;
      });
      void p.catch(() => {});
      return p;
    };

    const router = createMemoryRouter(
      [
        {
          element: <LibraryGalleryView tenantId="tenant-northstar" />,
          loader: async ({ request }) => {
            const url = new URL(request.url);
            if (
              holdQueryValue !== null &&
              url.searchParams.get("q") === holdQueryValue
            ) {
              holdQueryValue = null;
              for (const resolve of heldStartedResolvers.splice(0)) {
                resolve();
              }
              if (controller.signal.aborted) return null;
              await new Promise<void>((resolve) => {
                releaseHeldResolvers.push(resolve);
              });
            }
            return null;
          },
          path: "/t/:tenantId/library",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/library?tab=gallery&origin=generated",
        ],
      },
    );

    let view: ReturnType<typeof render> | null = null;
    let cleanedUp = false;
    const teardown = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      vi.useRealTimers();
      controller.abort();
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      view?.unmount();
      view = null;
      cleanup();
      router.dispose();
      queryClient.clear();
    };
    onTestFinished(teardown);

    try {
      view = render(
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
      if (controller.signal.aborted) return;

      vi.useFakeTimers({ shouldAdvanceTime: true });

      // Scenario 1 (R30 P2-1 ordering A): Starting from explicit ?origin=generated,
      // type "art" -> 200ms debounce starts held REPLACE ?tab=gallery&q=art (canonical drops origin=generated) ->
      // type "artwork" + advance 200ms -> MUST supersede held ?q=art so final input, URL, and GET are "artwork"!
      holdQueryValue = "art";
      const heldArt1 = waitForHeldLoader();
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "art" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      if (!(await heldArt1) || controller.signal.aborted) return;
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe(
        "?tab=gallery&q=art",
      );

      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "artwork" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery&q=artwork");
      });
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
      });
      expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork");
      expect(observedQueries[observedQueries.length - 1]).toBe("artwork");

      // Scenario 2 (R30 P2-1 ordering B): Starting from explicit ?origin=generated,
      // type "art" -> held REPLACE ?tab=gallery&q=art -> type "artwork-final" BEFORE second 200ms fires ->
      // release ?q=art so ?q=art commits first -> input MUST stay "artwork-final" and submit ?q=artwork-final!
      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/library?tab=gallery&origin=generated",
          { replace: true },
        );
      });
      await waitFor(() => {
        expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
      });
      holdQueryValue = "art";
      const heldArt2 = waitForHeldLoader();
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "art" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      if (!(await heldArt2) || controller.signal.aborted) return;

      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "artwork-final" },
      });
      // Release ?q=art immediately (before second 200ms debounce fires) so ?q=art commits first!
      await act(async () => {
        for (const resolve of releaseHeldResolvers.splice(0)) {
          resolve();
        }
      });
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery&q=art");
      });
      expect(screen.getByTestId("gallery-search-input")).toHaveValue(
        "artwork-final",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      await waitFor(() => {
        expect(router.state.location.search).toBe(
          "?tab=gallery&q=artwork-final",
        );
      });
      await waitFor(() => {
        expect(screen.getAllByTestId("gallery-card")).toHaveLength(1);
        expect(observedQueries[observedQueries.length - 1]).toBe(
          "artwork-final",
        );
      });
      expect(screen.getByTestId("gallery-search-input")).toHaveValue(
        "artwork-final",
      );

      teardown();
      expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
    } finally {
      teardown();
    }
  });

  it("[R30 P2-2 / P3-2 / P3-3] reverting draft back to committed query cancels obsolete held search REPLACE, and single-use search-sync token rejects state-cloning external REPLACE in StrictMode", async () => {
    const items = [
      makeGalleryItem(1, { filename: "art-sketch.png" }),
      makeGalleryItem(2, { filename: "artwork-final.png" }),
    ];
    const runtime = createTestTeamHubRuntime();
    const observedQueries: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/library/gallery",
      ({ query }) => {
        const q = query.get("q") ?? "";
        observedQueries.push(q);
        const filtered = q
          ? items.filter((item) => item.filename.includes(q))
          : items;
        return {
          hidden_count: 0,
          items: filtered,
          page: { has_more: false },
          rooms: [],
          total_count: filtered.length,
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

    const controller = new AbortController();
    let holdQueryValue: string | null = null;
    const heldStartedResolvers: Array<() => void> = [];
    const releaseHeldResolvers: Array<() => void> = [];
    const waitForHeldLoader = (): Promise<boolean> => {
      const p = waitWithDeadline(
        new Promise<boolean>((resolve) => {
          heldStartedResolvers.push(() => resolve(true));
        }),
        10_000,
        controller.signal,
      ).catch((error: unknown) => {
        if (controller.signal.aborted) return false;
        throw error;
      });
      void p.catch(() => {});
      return p;
    };

    const committedReactKeys: string[] = [];
    let fireGapTimersOnKey: string | null = null;
    function WitnessGalleryRoute() {
      const loc = useLocation();
      useLayoutEffect(() => {
        committedReactKeys.push(loc.key);
        if (fireGapTimersOnKey !== null && loc.key === fireGapTimersOnKey) {
          fireGapTimersOnKey = null;
          // Expire any armed 200ms debounce timer synchronously inside K2's
          // layout commit (strictly before passive useEffect cleanup runs)
          // to prove R32 P2-1 cancelled and guarded it synchronously.
          vi.advanceTimersByTime(220);
        }
      }, [loc.key]);
      return <LibraryGalleryView tenantId="tenant-northstar" />;
    }

    const router = createMemoryRouter(
      [
        {
          element: <WitnessGalleryRoute />,
          loader: async ({ request }) => {
            const url = new URL(request.url);
            if (
              holdQueryValue !== null &&
              url.searchParams.get("q") === holdQueryValue
            ) {
              holdQueryValue = null;
              for (const resolve of heldStartedResolvers.splice(0)) {
                resolve();
              }
              if (controller.signal.aborted) return null;
              await new Promise<void>((resolve) => {
                releaseHeldResolvers.push(resolve);
              });
            }
            return null;
          },
          path: "/t/:tenantId/library",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/library?tab=gallery&q=artwork-final",
        ],
      },
    );

    let view: ReturnType<typeof render> | null = null;
    let cleanedUp = false;
    const teardown = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      vi.useRealTimers();
      controller.abort();
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      view?.unmount();
      view = null;
      cleanup();
      router.dispose();
      queryClient.clear();
    };
    onTestFinished(teardown);

    try {
      view = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
              <ToastViewport />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(await screen.findAllByTestId("gallery-card")).toHaveLength(1);
      if (controller.signal.aborted) return;

      vi.useFakeTimers({ shouldAdvanceTime: true });

      // Scenario 3 (R30 P3-2): Committed ?q=artwork-final -> user edits to "art" (held loader starts) ->
      // user reverts back to "artwork-final" before ?q=art commits -> MUST dispatch corrective REPLACE
      // cancelling obsolete ?q=art so final URL/input stay "artwork-final" with 0 "art" fetches!
      observedQueries.length = 0;
      holdQueryValue = "art";
      const heldArt3 = waitForHeldLoader();
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "art" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      if (!(await heldArt3) || controller.signal.aborted) return;
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe(
        "?tab=gallery&q=art",
      );

      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "artwork-final" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      await waitFor(() => {
        expect(router.state.navigation.state).toBe("idle");
        expect(router.state.location.search).toBe(
          "?tab=gallery&q=artwork-final",
        );
      });
      for (const resolve of releaseHeldResolvers.splice(0)) {
        resolve();
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(260);
      });
      expect(router.state.location.search).toBe("?tab=gallery&q=artwork-final");
      expect(screen.getByTestId("gallery-search-input")).toHaveValue(
        "artwork-final",
      );
      expect(observedQueries).not.toContain("art");

      // Scenario 4 (R30 P2-2): After ?q=art commits (consuming its single-use search-sync token),
      // an external REPLACE to ?tab=gallery preserving/cloning the committed location.state MUST
      // reset the input to "" and NEVER re-debounce stale "art"!
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "art" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      await waitFor(() => {
        expect(router.state.location.search).toBe("?tab=gallery&q=art");
      });
      expect(
        (router.state.location.state as Record<string, unknown> | null)
          ?.gallerySearchSyncToken,
      ).toEqual(expect.any(String));

      observedQueries.length = 0;
      const clonedCommittedState = router.state.location.state
        ? { ...(router.state.location.state as Record<string, unknown>) }
        : undefined;
      await act(async () => {
        await router.navigate("/t/tenant-northstar/library?tab=gallery", {
          replace: true,
          state: clonedCommittedState,
        });
      });
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(260);
      });
      expect(router.state.location.search).toBe("?tab=gallery");
      expect(screen.getByTestId("gallery-search-input")).toHaveValue("");
      expect(observedQueries).not.toContain("art");

      // Scenario 5 (R31 P2-1 / R32 P2-1 / R32 P3-1): Batched same-target cloned-state
      // replay (K1 -> K2 on identical ?tab=gallery&q=art URL BEFORE React commits K1)
      // MUST synchronously invalidate K1's search-sync binding inside liveRouter.subscribe
      // AND synchronously cancel/guard the armed "artwork" debounce timer inside K2's
      // useLayoutEffect BEFORE passive useEffect cleanup runs (0 "artwork" URL writes/GETs).
      observedQueries.length = 0;
      holdQueryValue = "art";
      const heldArt5 = waitForHeldLoader();
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "art" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });
      if (!(await heldArt5) || controller.signal.aborted) return;

      // User types newer draft "artwork" while ?q=art is held, arming a 200ms timer.
      fireEvent.change(screen.getByTestId("gallery-search-input"), {
        target: { value: "artwork" },
      });
      expect(screen.getByTestId("gallery-search-input")).toHaveValue("artwork");

      // Hook router.subscribe to capture K1 the instant it commits, then dispatch
      // an external REPLACE to the IDENTICAL URL cloning K1's location.state inside
      // the SAME React act() batch (strictly BEFORE React commits K1!), and arm
      // the K2 layout-to-passive gap timer expiration!
      committedReactKeys.length = 0;
      let committedKeyK1: string | null = null;
      let committedTokenK1: unknown = null;
      let clonedK1State: Record<string, unknown> | undefined;
      let externalKeyK2: string | null = null;
      let externalActionK2: string | null = null;
      let externalTokenK2: unknown = null;
      const k1CommittedResolvers: Array<() => void> = [];
      const k1Committed = new Promise<void>((resolve) => {
        k1CommittedResolvers.push(resolve);
      });
      const batchReplayUnsub = router.subscribe((state) => {
        if (
          state.navigation.state !== "idle" ||
          state.location.search !== "?tab=gallery&q=art"
        ) {
          return;
        }
        if (committedKeyK1 === null) {
          committedKeyK1 = state.location.key;
          committedTokenK1 = (
            state.location.state as Record<string, unknown> | null
          )?.gallerySearchSyncToken;
          clonedK1State = state.location.state
            ? { ...(state.location.state as Record<string, unknown>) }
            : undefined;
          for (const resolve of k1CommittedResolvers.splice(0)) {
            resolve();
          }
        } else if (
          externalKeyK2 === null &&
          state.location.key !== committedKeyK1
        ) {
          externalKeyK2 = state.location.key;
          externalActionK2 = state.historyAction;
          externalTokenK2 = (
            state.location.state as Record<string, unknown> | null
          )?.gallerySearchSyncToken;
          fireGapTimersOnKey = externalKeyK2;
        }
      });
      try {
        await act(async () => {
          for (const resolve of releaseHeldResolvers.splice(0)) {
            resolve();
          }
          await k1Committed;
          await router.navigate(
            "/t/tenant-northstar/library?tab=gallery&q=art",
            {
              replace: true,
              state: clonedK1State,
            },
          );
        });
      } finally {
        batchReplayUnsub();
      }
      if (controller.signal.aborted) return;
      expect(committedKeyK1).not.toBeNull();
      expect(committedTokenK1).toEqual(expect.any(String));
      expect((committedTokenK1 as string).length).toBeGreaterThan(0);
      expect(externalKeyK2).not.toBeNull();
      expect(externalKeyK2).not.toBe(committedKeyK1);
      expect(externalActionK2).toBe("REPLACE");
      expect(externalTokenK2).toBe(committedTokenK1);
      // Positive React commit-order witness (R32 P3-1): React skipped committing K1
      // and committed K2 directly, firing the layout-to-passive gap check on K2!
      expect(committedReactKeys).not.toContain(committedKeyK1);
      expect(committedReactKeys).toContain(externalKeyK2);
      expect(fireGapTimersOnKey).toBeNull();
      expect(router.state.location.key).toBe(externalKeyK2);
      expect(router.state.location.search).toBe("?tab=gallery&q=art");
      expect(screen.getByTestId("gallery-search-input")).toHaveValue("art");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(260);
      });
      expect(router.state.location.search).toBe("?tab=gallery&q=art");
      expect(screen.getByTestId("gallery-search-input")).toHaveValue("art");
      expect(observedQueries).not.toContain("artwork");

      teardown();
      expect(getGalleryScopeStateCountForTest(queryClient)).toBe(0);
    } finally {
      teardown();
    }
  });
});
