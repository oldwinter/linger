import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as pocketNoteDraft from "@/features/rooms/pocket-notes/pocket-note-draft";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { IntroductionPage } from "./introduction-page";

function renderPage() {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
    items: [
      {
        date: "2026-11-14",
        text: "Buy milk",
        updated_at: "2026-11-14T01:00:00Z",
      },
    ],
    page: { has_more: false },
    today: "2026-11-14",
  }));
  const save = vi.fn<TestRouteHandler>(({ body }) => ({
    date: "2026-11-14",
    text: (body as { text: string }).text,
    updated_at: "2026-11-14T02:00:00Z",
  }));
  runtime.server.on(
    "PUT",
    "/v0/tenants/{tenantId}/me/pocket-notes/today",
    save,
  );
  const router = createMemoryRouter(
    [
      {
        element: <IntroductionPage />,
        path: "/t/:tenantId/library/introduction",
      },
    ],
    { initialEntries: ["/t/tenant-northstar/library/introduction"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return save;
}

describe("IntroductionPage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reorders the card and leaves it on today's note", async () => {
    const broadcastSpy = vi.spyOn(
      pocketNoteDraft,
      "broadcastPocketNoteUpdated",
    );
    const save = renderPage();
    expect(await screen.findByText("This is Jenny Bin.")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Lead with how you work" }),
    );
    const card = screen.getByRole("article", { name: "Introduction" });
    expect(card.textContent?.startsWith("Jenny Bin works like this:")).toBe(
      true,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Leave this on today's note" }),
    );
    expect(await screen.findByText("It is on today's note.")).toBeVisible();
    const body = save.mock.calls[0]?.[0]?.body as {
      expected_updated_at?: string;
      text: string;
    };
    expect(body.expected_updated_at).toBe("2026-11-14T01:00:00Z");
    expect(body.text.startsWith("Buy milk\n\n")).toBe(true);
    expect(body.text).toContain(
      "Jenny Bin works like this: Keeps execution close to customer outcomes.",
    );
    expect(broadcastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        note: expect.objectContaining({
          date: "2026-11-14",
          updated_at: "2026-11-14T02:00:00Z",
        }),
        tenantId: "tenant-northstar",
      }),
    );
  });

  it("handles 409 conflicts cleanly with Reload latest and preserves newer server edits", async () => {
    const runtime = createTestTeamHubRuntime();
    let serverNote = {
      date: "2026-11-14",
      text: "Buy milk",
      updated_at: "2026-11-14T01:00:00Z",
    };
    const putBodies: Array<{ expected_updated_at?: string; text: string }> = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [serverNote],
      page: { has_more: false },
      today: "2026-11-14",
    }));
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/pocket-notes/today",
      ({ body }) => {
        const payload = body as { expected_updated_at?: string; text: string };
        putBodies.push(payload);
        if (payload.expected_updated_at !== serverNote.updated_at) {
          return teamHubErrorResponse(
            409,
            "POCKET_NOTE_CONFLICT",
            "Note changed on server.",
          );
        }
        serverNote = {
          date: "2026-11-14",
          text: payload.text,
          updated_at: "2026-11-14T03:00:00Z",
        };
        return serverNote;
      },
    );
    const router = createMemoryRouter(
      [
        {
          element: <IntroductionPage />,
          path: "/t/:tenantId/library/introduction",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/introduction"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("This is Jenny Bin.")).toBeVisible();
    // Floating panel updates today's note ahead of IntroductionPage.
    serverNote = {
      date: "2026-11-14",
      text: "Buy milk\nBuy eggs",
      updated_at: "2026-11-14T02:00:00Z",
    };
    fireEvent.click(
      screen.getByRole("button", { name: "Leave this on today's note" }),
    );

    const conflictAlert = await screen.findByRole("alert", {
      name: "Today's Pocket Note was updated elsewhere.",
    });
    expect(putBodies[0]?.expected_updated_at).toBe("2026-11-14T01:00:00Z");

    // Reload latest refreshes the base note, then re-clicking appends without losing "Buy eggs".
    fireEvent.click(
      within(conflictAlert).getByRole("button", { name: "Reload latest" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("alert", {
          name: "Today's Pocket Note was updated elsewhere.",
        }),
      ).toBeNull(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Leave this on today's note" }),
    );
    expect(await screen.findByText("It is on today's note.")).toBeVisible();
    expect(putBodies[1]?.expected_updated_at).toBe("2026-11-14T02:00:00Z");
    expect(putBodies[1]?.text).toContain("Buy milk\nBuy eggs");
  });

  it("shows a retryable alert instead of an empty state when loading fails", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempts = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => {
      attempts += 1;
      if (attempts === 1) {
        return teamHubErrorResponse(500, "UNAVAILABLE", "Notes failed.");
      }
      return { items: [], page: { has_more: false }, today: "2026-11-14" };
    });
    const router = createMemoryRouter(
      [
        {
          element: <IntroductionPage />,
          path: "/t/:tenantId/library/introduction",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/introduction"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load your introduction.",
    );
    expect(
      screen.queryByText(
        "Another Me has not written enough to introduce you yet.",
      ),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("This is Jenny Bin.")).toBeVisible();
  });

  it("handles Go nil-slice items: null and null pagination on pocket-notes without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: null,
      page: null,
      today: "2026-11-14",
    }));
    const router = createMemoryRouter(
      [
        {
          element: <IntroductionPage />,
          path: "/t/:tenantId/library/introduction",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/introduction"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("This is Jenny Bin.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Leave this on today's note" }),
    ).toBeEnabled();
  });
});
