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
import { storeTodayPocketNote } from "@/features/rooms/pocket-notes/pocket-note-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { DayReviewPage, loadPocketDay } from "./day-review-page";

function meeting(): TeamHubMemoryEntry {
  return {
    content: "",
    id: "meeting-1",
    kind: "meeting",
    meeting: {
      capture_id: "capture_1",
      recording_document_id: "audio",
      recording_filename: "stand-up.m4a",
      recording_version_id: "audio_v1",
      started_at: "2026-11-14T09:05:00Z",
      summary_ready: true,
      transcript_document_id: "transcript",
      transcript_version_id: "transcript_v1",
    },
    path: "Meetings/2026/11/14/Meeting 09-05-00",
    summary: "",
    title: "Meeting 09-05-00",
    updated_at: "2026-11-14T09:05:00Z",
  };
}

function daily(day: string, summary: string): TeamHubMemoryEntry {
  return {
    content: "",
    date: day,
    id: `daily-${day}`,
    kind: "daily",
    path: `timeline/daily/${day}.md`,
    summary,
    title: `Daily ${day}`,
    updated_at: `${day}T00:00:00Z`,
  };
}

describe("This day", () => {
  afterEach(() => vi.restoreAllMocks());

  it("walks Pocket, meetings, and the Daily, then saves today's note", async () => {
    const runtime = createTestTeamHubRuntime();
    const notes = [
      {
        date: "2026-11-14",
        text: "Buy milk",
        updated_at: "2026-11-14T08:00:00Z",
      },
      {
        date: "2026-11-13",
        text: "Call Mom",
        updated_at: "2026-11-13T08:00:00Z",
      },
    ];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: notes,
      page: { has_more: false },
      today: "2026-11-14",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => {
      if (query.get("kind") === "meeting") return { items: [meeting()] };
      if (query.get("kind") === "daily")
        return { items: [daily("2026-11-14", "Shipped the brief.")] };
      return { items: [] };
    });
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/pocket-notes/today",
      ({ body }) => ({
        date: "2026-11-14",
        text: (body as { text: string }).text,
        updated_at: "2026-11-14T12:00:00Z",
      }),
    );
    const router = createMemoryRouter(
      [
        {
          element: <DayReviewPage />,
          path: "/t/:tenantId/library/day",
        },
        {
          element: <div>Meeting</div>,
          path: "/t/:tenantId/library/meetings",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/day"] },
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

    expect(
      await screen.findByRole("heading", {
        name: "Saturday, November 14, 2026",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Back to Library" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library");
    expect(
      screen.getByRole("link", { name: "Shape of today" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/day-shape?date=2026-11-14",
    );
    const timelineTabs = screen.getByRole("navigation", {
      name: "Memory timeline views",
    });
    expect(timelineTabs).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Day", current: "page" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/day?date=2026-11-14",
    );
    expect(screen.getByRole("link", { name: "Day shape" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/day-shape?date=2026-11-14",
    );
    expect(screen.getByRole("link", { name: "Week" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/week",
    );
    const pocketTextarea = screen.getByLabelText("Today's Pocket Note");
    expect(pocketTextarea).toHaveValue("Buy milk");
    expect(pocketTextarea).toHaveAttribute(
      "placeholder",
      "Jot anything down. Tomorrow starts a fresh page.",
    );

    expect(
      screen.getByRole("link", { name: "Meeting Nov 14, 09:05" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/meetings?entry=meeting-1",
    );
    expect(screen.getByText("Shipped the brief.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Next day" })).toBeNull();
    expect(screen.getByText("Next day")).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "Previous day" }));
    expect(
      await screen.findByRole("heading", { name: "Friday, November 13, 2026" }),
    ).toBeTruthy();
    expect(await screen.findByText("Call Mom")).toBeTruthy();
    expect(screen.getByText("No meetings.")).toBeTruthy();
    expect(
      screen.getByText("Another Me has not written this day."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "Next day" }));
    expect(
      await screen.findByRole("heading", {
        name: "Saturday, November 14, 2026",
      }),
    ).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Today's Pocket Note"), {
      target: { value: "Buy milk and orchids" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save to Pocket" }));
    await waitFor(() =>
      expect(
        runtime.server.requestsTo(
          "PUT",
          "/v0/tenants/{tenantId}/me/pocket-notes/today",
        ),
      ).toHaveLength(1),
    );
    expect(
      await screen.findByText("Saved. Another Me reads this into memory."),
    ).toBeTruthy();
  });

  it("sends expected_updated_at, broadcasts updates, and handles 409 conflicts with Reload and Overwrite", async () => {
    const broadcastSpy = vi.spyOn(
      pocketNoteDraft,
      "broadcastPocketNoteUpdated",
    );
    const runtime = createTestTeamHubRuntime();
    let serverNote = {
      date: "2026-11-14",
      text: "Buy milk",
      updated_at: "2026-11-14T08:00:00Z",
    };
    const putBodies: Array<{ expected_updated_at?: string; text: string }> = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [serverNote],
      page: { has_more: false },
      today: "2026-11-14",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [],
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
          updated_at: "2026-11-14T12:00:00Z",
        };
        return serverNote;
      },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: <DayReviewPage />,
          path: "/t/:tenantId/library/day",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/day"] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const textarea = await screen.findByLabelText("Today's Pocket Note");
    expect(textarea).toHaveValue("Buy milk");

    // Another surface updates the server ahead of DayReviewPage.
    serverNote = {
      date: "2026-11-14",
      text: "Buy milk from floating panel",
      updated_at: "2026-11-14T09:00:00Z",
    };

    fireEvent.change(textarea, { target: { value: "Buy oat milk" } });
    fireEvent.click(screen.getByRole("button", { name: "Save to Pocket" }));

    const alert = await screen.findByRole("alert", {
      name: "Today's Pocket Note was updated elsewhere.",
    });
    expect(putBodies[0]).toEqual({
      expected_updated_at: "2026-11-14T08:00:00Z",
      text: "Buy oat milk",
    });
    expect(alert).toHaveTextContent("Buy milk from floating panel");
    expect(textarea).toHaveValue("Buy oat milk");

    // Overwrite uses the newly fetched updated_at token and broadcasts.
    fireEvent.click(within(alert).getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(putBodies).toHaveLength(2));
    expect(putBodies[1]).toEqual({
      expected_updated_at: "2026-11-14T09:00:00Z",
      text: "Buy oat milk",
    });
    expect(broadcastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        note: expect.objectContaining({
          date: "2026-11-14",
          text: "Buy oat milk",
          updated_at: "2026-11-14T12:00:00Z",
        }),
        tenantId: "tenant-northstar",
      }),
    );

    // Same-tab external cache update syncs a clean editor automatically.
    storeTodayPocketNote(queryClient, "tenant-northstar", {
      date: "2026-11-14",
      text: "Synced from panel",
      updated_at: "2026-11-14T13:00:00Z",
    });
    await waitFor(() => expect(textarea).toHaveValue("Synced from panel"));

    // Dirty editor receiving an external update surfaces conflict and Reload latest restores it.
    fireEvent.change(textarea, { target: { value: "Local unsaved edit" } });
    storeTodayPocketNote(queryClient, "tenant-northstar", {
      date: "2026-11-14",
      text: "Newer panel edit",
      updated_at: "2026-11-14T14:00:00Z",
    });
    const externalAlert = await screen.findByRole("alert", {
      name: "Today's Pocket Note was updated elsewhere.",
    });
    expect(externalAlert).toHaveTextContent("Newer panel edit");
    fireEvent.click(
      within(externalAlert).getByRole("button", { name: "Reload latest" }),
    );
    await waitFor(() => expect(textarea).toHaveValue("Newer panel edit"));
  });

  it("guards unsaved TodayPocket edits when switching dates or navigating back", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [
        {
          date: "2026-11-14",
          text: "Buy milk",
          updated_at: "2026-11-14T08:00:00Z",
        },
        {
          date: "2026-11-13",
          text: "Yesterday note",
          updated_at: "2026-11-13T08:00:00Z",
        },
      ],
      page: { has_more: false },
      today: "2026-11-14",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [],
    }));
    const router = createMemoryRouter(
      [
        {
          element: <DayReviewPage />,
          path: "/t/:tenantId/library/day",
        },
        {
          element: <div>Library home</div>,
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/day"] },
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

    const textarea = await screen.findByLabelText("Today's Pocket Note");
    fireEvent.change(textarea, { target: { value: "Unsaved draft text" } });

    // Attempt to switch day -> blocked by confirmation dialog.
    fireEvent.click(screen.getByRole("link", { name: "Previous day" }));
    const dayGuard = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(
      within(dayGuard).getByRole("button", { name: "Keep editing" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(textarea).toHaveValue("Unsaved draft text");

    // Attempt to navigate back to Library -> blocked, then confirmed to discard.
    fireEvent.click(screen.getByRole("link", { name: "Back to Library" }));
    const backGuard = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(
      within(backGuard).getByRole("button", { name: "Discard changes" }),
    );
    expect(await screen.findByText("Library home")).toBeVisible();
  });

  it("shows human meeting titles instead of raw audio filenames and offers Retry on section load errors", async () => {
    const runtime = createTestTeamHubRuntime();
    let failPocket = true;
    let failMeetings = true;
    let failReports = true;
    const titledMeeting: TeamHubMemoryEntry = {
      ...meeting(),
      meeting: {
        ...meeting().meeting!,
        title: "Weekly product sync",
      },
    };
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => {
      if (failPocket) {
        return teamHubErrorResponse(500, "UNAVAILABLE", "Pocket down");
      }
      return {
        items: [
          {
            date: "2026-11-14",
            text: "Recovered note",
            updated_at: "2026-11-14T08:00:00Z",
          },
        ],
        page: { has_more: false },
        today: "2026-11-14",
      };
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => {
      if (query.get("kind") === "meeting") {
        if (failMeetings) {
          return teamHubErrorResponse(500, "UNAVAILABLE", "Meetings down");
        }
        return { items: [titledMeeting] };
      }
      if (query.get("kind") === "daily") {
        if (failReports) {
          return teamHubErrorResponse(500, "UNAVAILABLE", "Reports down");
        }
        return { items: [daily("2026-11-14", "Recovered report.")] };
      }
      return { items: [] };
    });
    const router = createMemoryRouter(
      [{ element: <DayReviewPage />, path: "/t/:tenantId/library/day" }],
      { initialEntries: ["/t/tenant-northstar/library/day?date=2026-11-14"] },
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

    const alerts = await screen.findAllByRole("alert");
    expect(alerts).toHaveLength(3);
    failPocket = false;
    failMeetings = false;
    failReports = false;
    for (const retryBtn of screen.getAllByRole("button", { name: "Retry" })) {
      fireEvent.click(retryBtn);
    }

    expect(
      await screen.findByRole("link", { name: "Weekly product sync" }),
    ).toBeVisible();
    expect(screen.queryByText("stand-up.m4a")).toBeNull();
    expect(await screen.findByText("Recovered report.")).toBeVisible();
    expect(await screen.findByLabelText("Today's Pocket Note")).toHaveValue(
      "Recovered note",
    );
  });

  it("renders safely when pocket-notes and memory endpoints return items: null from Go", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: null as unknown as never[],
      page: { has_more: false },
      today: "2026-12-14",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: null as unknown as never[],
      next_cursor: null as unknown as string,
    }));

    const router = createMemoryRouter(
      [{ element: <DayReviewPage />, path: "/t/:tenantId/library/day" }],
      { initialEntries: ["/t/tenant-northstar/library/day"] },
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

    expect(
      await screen.findByRole("heading", {
        name: "Monday, December 14, 2026",
      }),
    ).toBeVisible();
    expect(await screen.findByLabelText("Today's Pocket Note")).toHaveValue("");
    expect(await screen.findByText("No meetings.")).toBeVisible();
    expect(
      await screen.findByText("Another Me has not written this day."),
    ).toBeVisible();
  });

  it("handles null pocket-notes items across pagination in loadPocketDay", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/pocket-notes",
      ({ query }) => {
        if (!query.get("cursor")) {
          return {
            items: null as unknown as never[],
            page: { has_more: true, next_cursor: "page-2" },
            today: "2026-12-14",
          };
        }
        return {
          items: [
            null as unknown as never,
            {
              date: "2026-12-12",
              text: "Past note",
              updated_at: "2026-12-12T08:00:00Z",
            },
          ],
          page: { has_more: false },
          today: "2026-12-14",
        };
      },
    );

    const found = await loadPocketDay(
      runtime.client,
      "tenant-northstar",
      "2026-12-12",
    );
    expect(found).toEqual({
      date: "2026-12-12",
      text: "Past note",
      today: "2026-12-14",
      updatedAt: "2026-12-12T08:00:00Z",
    });

    const missing = await loadPocketDay(
      runtime.client,
      "tenant-northstar",
      "2026-12-14",
    );
    expect(missing).toEqual({
      date: "2026-12-14",
      text: "",
      today: "2026-12-14",
      updatedAt: "",
    });
  });

  it("blocks same-frame double-clicks on TodayPocket Save without triggering self-conflict 409 (#1335)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolvePut!: (value: {
      date: string;
      text: string;
      updated_at: string;
    }) => void;
    const putSpy = vi.fn(
      () =>
        new Promise<{ date: string; text: string; updated_at: string }>(
          (resolve) => {
            resolvePut = resolve;
          },
        ),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [
        {
          date: "2026-11-14",
          text: "Initial note",
          updated_at: "2026-11-14T08:00:00Z",
        },
      ],
      page: { has_more: false },
      today: "2026-11-14",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [],
    }));
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/pocket-notes/today",
      putSpy,
    );

    const router = createMemoryRouter(
      [{ element: <DayReviewPage />, path: "/t/:tenantId/library/day" }],
      { initialEntries: ["/t/tenant-northstar/library/day"] },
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

    const textarea = await screen.findByLabelText("Today's Pocket Note");
    fireEvent.change(textarea, { target: { value: "Updated pocket note" } });
    const saveButton = screen.getByRole("button", { name: "Save to Pocket" });

    fireEvent.click(saveButton);
    fireEvent.click(saveButton);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));

    resolvePut({
      date: "2026-11-14",
      text: "Updated pocket note",
      updated_at: "2026-11-14T09:00:00Z",
    });

    expect(
      await screen.findByText("Saved. Another Me reads this into memory."),
    ).toBeVisible();
    expect(
      screen.queryByRole("alert", {
        name: "Today's Pocket Note was updated elsewhere.",
      }),
    ).toBeNull();
    expect(putSpy).toHaveBeenCalledTimes(1);
  });
});
