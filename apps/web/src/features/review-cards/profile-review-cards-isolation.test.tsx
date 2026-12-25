// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkspaceTreeContext } from "../library/workspace-tree";
import {
  createReviewCard,
  EMPTY_REVIEW_CARD_STORE,
  loadReviewCardStore,
  saveReviewCardStore,
} from "./profile-review-cards";
import { ProfileReviewCardsPage } from "./profile-review-cards-page";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

function renderRouter(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry: string,
) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <TeamHubRuntimeProvider runtime={runtime}>
            <WorkspaceTreeContext
              value={{ open: false, setOpen: () => undefined }}
            >
              <ProfileReviewCardsPage />
            </WorkspaceTreeContext>
          </TeamHubRuntimeProvider>
        ),
        path: "/t/:tenantId/library/review-cards",
      },
      {
        element: <div data-testid="wiki-doc-route">Wiki Doc Route</div>,
        path: "/t/:tenantId/library/wiki/doc/:documentId",
      },
      {
        element: <div data-testid="fallback-route">Navigated Route</div>,
        path: "*",
      },
    ],
    { initialEntries: [initialEntry] },
  );
  const view = render(<RouterProvider router={router} />);
  return { router, ...view };
}

describe("ProfileReviewCardsPage cross-tenant, cross-card, and async checkSources isolation", () => {
  it("isolates storage across tenant switches without overwriting tenant-b with tenant-a cards", async () => {
    const storeA = createReviewCard(EMPTY_REVIEW_CARD_STORE, {
      id: "card-a",
      kind: "qa",
      prompt: "Tenant A secret prompt",
      answer: "Tenant A answer",
      source: {
        documentId: "doc-a",
        title: "Doc A",
        excerpt: "Excerpt A",
        revision: "rev-1",
      },
    });
    const storeB = createReviewCard(EMPTY_REVIEW_CARD_STORE, {
      id: "card-b",
      kind: "qa",
      prompt: "Tenant B original prompt",
      answer: "Tenant B answer",
      source: {
        documentId: "doc-b",
        title: "Doc B",
        excerpt: "Excerpt B",
        revision: "rev-1",
      },
    });
    saveReviewCardStore("tenant-a", storeA);
    saveReviewCardStore("tenant-b", storeB);

    const runtime = createTestTeamHubRuntime();
    const { router } = renderRouter(
      runtime,
      "/t/tenant-a/library/review-cards",
    );
    expect(screen.getByText("Tenant A secret prompt")).toBeVisible();

    await act(async () => {
      await router.navigate("/t/tenant-b/library/review-cards");
    });

    expect(screen.getByText("Tenant B original prompt")).toBeVisible();
    expect(screen.queryByText("Tenant A secret prompt")).toBeNull();

    // Pause card on tenant-b and verify tenant-a stays untouched and tenant-b only holds card-b.
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(loadReviewCardStore("tenant-b").cards.map((c) => c.id)).toEqual([
      "card-b",
    ]);
    expect(loadReviewCardStore("tenant-a").cards.map((c) => c.id)).toEqual([
      "card-a",
    ]);
  });

  it("keys ReviewCardEditor by card id so switching edit target from Card A to Card B never bleeds Card A edits", () => {
    let store = createReviewCard(EMPTY_REVIEW_CARD_STORE, {
      id: "card-1",
      kind: "qa",
      prompt: "Prompt One",
      answer: "Answer One",
      source: {
        documentId: "local-selection",
        title: "Doc One",
        excerpt: "Excerpt One",
        revision: "local",
      },
    });
    store = createReviewCard(store, {
      id: "card-2",
      kind: "qa",
      prompt: "Prompt Two",
      answer: "Answer Two",
      source: {
        documentId: "local-selection",
        title: "Doc Two",
        excerpt: "Excerpt Two",
        revision: "local",
      },
    });
    saveReviewCardStore("tenant-cards", store);

    const runtime = createTestTeamHubRuntime();
    renderRouter(runtime, "/t/tenant-cards/library/review-cards");

    const card1 = screen.getByTestId("review-card-card-1");
    const card2 = screen.getByTestId("review-card-card-2");

    fireEvent.click(within(card1).getByRole("button", { name: "Edit card" }));
    const editor1 = screen.getByTestId("review-card-editor");
    expect(within(editor1).getByLabelText("Prompt")).toHaveValue("Prompt One");
    fireEvent.change(within(editor1).getByLabelText("Prompt"), {
      target: { value: "Dirty edit on Card One" },
    });

    // Switch directly to editing Card 2.
    fireEvent.click(within(card2).getByRole("button", { name: "Edit card" }));
    const editor2 = screen.getByTestId("review-card-editor");
    expect(within(editor2).getByLabelText("Prompt")).toHaveValue("Prompt Two");
    expect(within(editor2).getByLabelText("Answer")).toHaveValue("Answer Two");

    fireEvent.click(within(editor2).getByRole("button", { name: "Save card" }));
    const persisted = loadReviewCardStore("tenant-cards");
    expect(persisted.cards.find((c) => c.id === "card-2")?.prompt).toBe(
      "Prompt Two",
    );
    expect(persisted.cards.find((c) => c.id === "card-1")?.prompt).toBe(
      "Prompt One",
    );
  });

  it("preserves concurrent card mutations while checkSources is in flight and navigates source links via router", async () => {
    const store = createReviewCard(EMPTY_REVIEW_CARD_STORE, {
      id: "card-async",
      kind: "qa",
      prompt: "Async check prompt",
      answer: "Async check answer",
      source: {
        documentId: "doc-live-1",
        title: "Live Wiki Doc",
        excerpt: "Original passage",
        revision: "rev-1",
      },
    });
    saveReviewCardStore("tenant-async", store);

    const runtime = createTestTeamHubRuntime();
    let resolveDownload!: (value: { blob: Blob }) => void;
    vi.spyOn(runtime.client, "downloadLatestDocument").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDownload = resolve as unknown as (value: {
            blob: Blob;
          }) => void;
        }),
    );

    const { router } = renderRouter(
      runtime,
      "/t/tenant-async/library/review-cards",
    );

    // Start async checkSources.
    fireEvent.click(screen.getByRole("button", { name: "Check sources" }));

    // Pause the card while downloadLatestDocument is still pending.
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(loadReviewCardStore("tenant-async").cards[0]?.status).toBe("paused");

    // Resolve checkSources with changed document text.
    await act(async () => {
      resolveDownload({
        blob: new Blob(["Completely updated text without excerpt"]),
      });
    });

    await waitFor(() => {
      const latest = loadReviewCardStore("tenant-async").cards[0];
      expect(latest?.sourceChanged).toBe(true);
      expect(latest?.status).toBe("paused");
    });

    // Click source link -> SPA navigation via router (no full-page window.location.assign).
    fireEvent.click(screen.getByRole("tab", { name: "Paused (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "Live Wiki Doc" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toContain("doc-live-1");
    });
  });
});
