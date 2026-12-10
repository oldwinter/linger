import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import { meetingsMessages as m } from "./meetings.messages";
import {
  MeetingsPanel,
  meetingsRangeFromSearch,
  meetingsTabPath,
} from "./meetings-panel";

function meeting(
  id: string,
  path: string,
  filename: string,
  summaryReady = false,
  title?: string,
): TeamHubMemoryEntry {
  return {
    id,
    kind: "meeting",

    title: title ?? path.split("/").at(-1)!,
    path,
    content: "",
    summary: "",
    updated_at: "2026-10-01T08:00:00Z",
    meeting: {
      capture_id: `capture_${id}`,
      started_at: "2026-10-01T08:00:00Z",
      recording_document_id: "audio",
      recording_version_id: "audio_v1",
      recording_filename: filename,
      transcript_document_id: "transcript",
      transcript_version_id: "transcript_v1",
      summary_ready: summaryReady,
      ...(title ? { title } : {}),
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // 16:00 local time on 2026-10-01.
  vi.setSystemTime(new Date(2026, 9, 1, 16));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Panel() {
  const { tenantId } = useParams();
  return (
    <MeetingsPanel empty={<p>First meeting intro</p>} tenantId={tenantId!} />
  );
}

let items: TeamHubMemoryEntry[] = [];

function renderPanel(
  search = "",
  extraOrEmpty: TeamHubMemoryEntry[] | boolean = [],
) {
  const empty = extraOrEmpty === true;
  const extra = Array.isArray(extraOrEmpty) ? extraOrEmpty : [];
  const runtime = createTestTeamHubRuntime();
  items = [
    meeting(
      "meeting_000000000000000000000002",
      "Meetings/2026/10/01/Meeting 17-41-02",
      "afternoon.m4a",
      true,
    ),
    meeting(
      "meeting_000000000000000000000001",
      "Meetings/2026/10/01/Meeting 09-05-00",
      "morning.m4a",
    ),
    meeting(
      "meeting_000000000000000000000004",
      "Meetings/2026/09/28/Meeting 11-00-00",
      "standup.m4a",
    ),
    meeting(
      "meeting_000000000000000000000003",
      "Meetings/2026/09/23/Meeting 14-30-05",
      "review.m4a",
    ),
    ...extra,
  ];
  if (empty) items = [];
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
    items: query.get("kind") === "meeting" ? items : [],
  }));
  runtime.server.on(
    "DELETE",
    "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}",
    ({ params }) => {
      items = items.filter(
        (item) => item.meeting?.capture_id !== params.captureSessionId,
      );
    },
  );
  const router = createMemoryRouter(
    [
      { element: <Panel />, path: "/t/:tenantId/library" },
      {
        element: <div>Meeting page</div>,
        path: "/t/:tenantId/library/meetings",
      },
    ],
    {
      initialEntries: [`/t/tenant-northstar/library?tab=meetings${search}`],
    },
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
  return router;
}

function dayRegions(list: HTMLElement) {
  return within(list)
    .getAllByRole("region", { name: /^Meetings on / })
    .map((day) => day.getAttribute("aria-label"));
}

describe("Meetings panel", () => {
  it("shows its first-meeting intro instead of empty ranges", async () => {
    renderPanel("", true);

    expect(await screen.findByText("First meeting intro")).toBeVisible();
    expect(
      screen.queryByRole("radiogroup", { name: "Meeting range" }),
    ).toBeNull();
  });

  it("collapses a date and reopens it when selected in the calendar", async () => {
    renderPanel();
    const toggle = await screen.findByRole("button", { name: /Thu, Oct 1/ });
    expect(
      screen.getByRole("link", { name: "Meeting Oct 1, 09:05" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Shape of today" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/day-shape?date=2026-10-01",
    );
    expect(
      screen.getByRole("link", { name: "The week in memory" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library/week");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("link", { name: "Meeting Oct 1, 09:05" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "2026-10-01: 2 meetings" }),
    );
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("opens on the past seven days with one square per day", async () => {
    renderPanel();
    const recent = await screen.findByRole("region", { name: "Past 7 days" });
    expect(screen.getByRole("radio", { name: "Past 7 days" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // 2026-09-23 is eight days before 2026-10-01 and stays out of the list.
    expect(dayRegions(recent)).toEqual([
      "Meetings on 2026-10-01",
      "Meetings on 2026-09-28",
    ]);
    // The calendar narrows to seven squares, oldest first, today last.
    const calendar = screen.getByRole("region", { name: "Meeting calendar" });
    expect(
      within(calendar)
        .getAllByRole("button")
        .map((day) => day.getAttribute("aria-label")),
    ).toEqual([
      "2026-09-25: 0 meetings",
      "2026-09-26: 0 meetings",
      "2026-09-27: 0 meetings",
      "2026-09-28: 1 meeting",
      "2026-09-29: 0 meetings",
      "2026-09-30: 0 meetings",
      "2026-10-01: 2 meetings",
    ]);
    const todaySquare = within(calendar).getByRole("button", {
      name: "2026-10-01: 2 meetings",
    });
    expect(todaySquare).toHaveTextContent("2");
    expect(todaySquare).toHaveAttribute("aria-pressed", "true");
    expect(within(calendar).getByText("Today")).toBeVisible();
  });

  it("links each meeting once and renders a non-interactive Summary badge when ready", async () => {
    const router = renderPanel();
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    expect(
      within(today)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Meeting Oct 1, 09:05", "Meeting Oct 1, 17:41"]);
    const entry =
      "/t/tenant-northstar/library/meetings?entry=meeting_000000000000000000000002";
    expect(screen.getByRole("link", { name: "Up next" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/up-next",
    );
    const afternoonLink = within(today).getByRole("link", {
      name: "Meeting Oct 1, 17:41",
    });
    expect(afternoonLink).toHaveAttribute("href", entry);
    const afternoonRow = afternoonLink.closest("li")!;
    expect(within(afternoonRow).getByText("Summary").tagName).toBe("SPAN");
    expect(
      within(afternoonRow).queryByRole("link", { name: /Summary/ }),
    ).toBeNull();
    // A meeting without a summary renders no Summary badge.
    const morningRow = within(today)
      .getByRole("link", { name: "Meeting Oct 1, 09:05" })
      .closest("li")!;
    expect(within(morningRow).queryByText("Summary")).toBeNull();
    fireEvent.click(afternoonLink);
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/library/meetings",
    );
  });

  it("displays custom meeting title and summary metadata and matches them in search", async () => {
    const titled: TeamHubMemoryEntry = {
      ...meeting(
        "meeting_000000000000000000000006",
        "Meetings/2026/10/01/Meeting 13-15-00",
        "sync.m4a",
        true,
      ),
      summary: "**Agreed** to launch the mobile client on Friday.",
      title: "Q4 Launch Sync",
    };
    renderPanel("", [titled]);
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    expect(
      within(today).getByRole("link", {
        name: /Meeting Oct 1, 13:15.*Q4 Launch Sync.*Agreed to launch the mobile client on Friday\./,
      }),
    ).toBeVisible();

    const search = screen.getByRole("searchbox", { name: "Search meetings" });
    fireEvent.change(search, { target: { value: "mobile client" } });
    expect(
      within(today)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Meeting Oct 1, 13:15Q4 Launch Sync · Agreed to launch the mobile client on Friday.",
    ]);
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.clearSearch) }),
    );
    expect(search).toHaveValue("");
    expect(within(today).getAllByRole("link")).toHaveLength(3);

    fireEvent.change(search, { target: { value: "Q4 Launch" } });
    expect(within(today).getAllByRole("link")).toHaveLength(1);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(within(today).getAllByRole("link")).toHaveLength(3);
  });

  it("deletes a meeting from the list after confirming", async () => {
    renderPanel();
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    fireEvent.click(
      within(today).getByRole("button", {
        name: "Delete Meeting Oct 1, 09:05",
      }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete meeting" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Meeting Oct 1, 09:05" }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: "Meeting Oct 1, 17:41" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "2026-10-01: 1 meeting" }),
    ).toBeInTheDocument();
  });

  it("shows the year and every meeting newest day first under All meetings, and searches", async () => {
    const router = renderPanel();
    await screen.findByRole("region", { name: "Past 7 days" });
    fireEvent.click(screen.getByRole("radio", { name: "All meetings" }));
    expect(router.state.location.search).toBe("?tab=meetings&meetings=all");
    const all = screen.getByRole("region", { name: "All meetings" });
    expect(dayRegions(all)).toEqual([
      "Meetings on 2026-10-01",
      "Meetings on 2026-09-28",
      "Meetings on 2026-09-23",
    ]);
    // The year heatmap offers squares beyond the past seven days, but none
    // after today.
    const calendar = screen.getByRole("region", { name: "Meeting calendar" });
    expect(within(calendar).getAllByRole("button").length).toBeGreaterThan(7);
    expect(
      within(calendar).queryByRole("button", { name: /^2026-10-02:/ }),
    ).toBeNull();
    fireEvent.click(
      within(calendar).getByRole("button", { name: "2026-09-23: 1 meeting" }),
    );
    expect(
      within(calendar).getByRole("button", { name: "2026-09-23: 1 meeting" }),
    ).toHaveAttribute("aria-pressed", "true");

    const search = within(all).getByRole("searchbox", {
      name: "Search meetings",
    });
    fireEvent.change(search, { target: { value: "morning" } });
    expect(
      within(all)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Meeting Oct 1, 09:05"]);
    fireEvent.change(search, { target: { value: "nothing" } });
    expect(within(all).getByText("No meetings match “nothing”.")).toBeVisible();
  });

  it("jumps the year calendar and the list back to today", async () => {
    const scrollIntoView = vi.fn();
    defineGlobalProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollIntoView,
      writable: true,
    });
    renderPanel("&meetings=all");
    const calendar = await screen.findByRole("region", {
      name: "Meeting calendar",
    });
    fireEvent.click(
      within(calendar).getByRole("button", { name: "2026-09-23: 1 meeting" }),
    );
    expect(
      within(calendar).getByRole("button", { name: "2026-09-23: 1 meeting" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.jumpToToday) }),
    );
    expect(
      within(calendar).getByRole("button", { name: "2026-10-01: 2 meetings" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
      inline: "center",
    });
    expect(
      screen.getByRole("region", { name: "Meetings on 2026-10-01" }),
    ).toBeVisible();
  });

  it("shows only today's meetings and no calendar under Today", async () => {
    renderPanel("&meetings=today");
    const today = await screen.findByRole("region", { name: "Today" });
    expect(screen.getByRole("radio", { name: "Today" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(dayRegions(today)).toEqual(["Meetings on 2026-10-01"]);
    expect(
      screen.queryByRole("region", { name: "Meeting calendar" }),
    ).toBeNull();
  });

  it("drops the day that ended from Today when midnight passes", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    vi.setSystemTime(new Date(2026, 9, 1, 23, 59, 50));
    renderPanel("&meetings=today");
    const today = await screen.findByRole("region", { name: "Today" });
    expect(dayRegions(today)).toEqual(["Meetings on 2026-10-01"]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(screen.getByText("No meetings today.")).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Meetings on 2026-10-01" }),
    ).toBeNull();
    expect(screen.getByRole("radio", { name: "Today" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("slides the past seven days forward when midnight passes", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    vi.setSystemTime(new Date(2026, 9, 1, 23, 59, 50));
    renderPanel("&meetings=7d");
    const calendar = await screen.findByRole("region", {
      name: "Meeting calendar",
    });
    expect(
      within(calendar).getByRole("button", { name: "2026-10-01: 2 meetings" }),
    ).toBeVisible();
    expect(
      within(calendar).queryByRole("button", {
        name: "2026-10-02: 0 meetings",
      }),
    ).toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(
      within(calendar).getByRole("button", { name: "2026-10-02: 0 meetings" }),
    ).toBeVisible();
    expect(
      within(calendar).queryByRole("button", {
        name: "2026-09-25: 0 meetings",
      }),
    ).toBeNull();
    expect(within(calendar).getByText("Today")).toBeVisible();
  });

  it("keeps the chosen range in the URL", async () => {
    const router = renderPanel("&meetings=all");
    await screen.findByRole("region", { name: "All meetings" });
    fireEvent.click(screen.getByRole("radio", { name: "Today" }));
    expect(router.state.location.search).toBe("?tab=meetings&meetings=today");
    fireEvent.click(screen.getByRole("radio", { name: "Past 7 days" }));
    expect(router.state.location.search).toBe("?tab=meetings&meetings=7d");
    expect(
      screen.getByRole("region", { name: "Past 7 days" }),
    ).toBeInTheDocument();
  });

  it("says when a meeting began while an earlier one was still underway", async () => {
    renderPanel("", [
      meeting(
        "meeting_000000000000000000000005",
        "Meetings/2026/10/01/Meeting 09-25-00",
        "follow.m4a",
      ),
    ]);
    expect(
      await screen.findByText(
        "Meeting · Oct 1, 09:25 began 20 minutes after Meeting · Oct 1, 09:05, while it was still underway.",
      ),
    ).toBeVisible();
  });

  it("reads and writes the range parameter", () => {
    expect(meetingsRangeFromSearch(new URLSearchParams(""))).toBe("week");
    expect(meetingsRangeFromSearch(new URLSearchParams("meetings=7d"))).toBe(
      "week",
    );
    expect(meetingsRangeFromSearch(new URLSearchParams("meetings=today"))).toBe(
      "today",
    );
    expect(meetingsRangeFromSearch(new URLSearchParams("meetings=all"))).toBe(
      "all",
    );
    expect(meetingsTabPath("tenant-northstar", "week")).toBe(
      "/t/tenant-northstar/library?tab=meetings&meetings=7d",
    );
    expect(meetingsTabPath("tenant-northstar", "all")).toBe(
      "/t/tenant-northstar/library?tab=meetings&meetings=all",
    );
  });

  it("replaces the timestamp label with the generated title and matches title search", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items:
        query.get("kind") === "meeting"
          ? [
              meeting(
                "meeting_000000000000000000000010",
                "Meetings/2026/10/01/Meeting 17-41-02",
                "afternoon.m4a",
                true,
                "Q4 launch review",
              ),
              meeting(
                "meeting_000000000000000000000011",
                "Meetings/2026/10/01/Meeting 09-05-00",
                "morning.m4a",
              ),
            ]
          : [],
    }));
    const router = createMemoryRouter(
      [{ element: <Panel />, path: "/t/:tenantId/library" }],
      { initialEntries: ["/t/tenant-northstar/library?tab=meetings"] },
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
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    const titledLink = within(today).getByRole("link", {
      name: "Q4 launch review",
    });
    expect(titledLink).toBeVisible();
    expect(within(today).getByText("17:41")).toBeVisible();
    const titledRow = titledLink.closest("li")!;
    expect(within(titledRow).getByText("Summary").tagName).toBe("SPAN");
    expect(
      within(today).getByRole("button", { name: "Delete Q4 launch review" }),
    ).toBeInTheDocument();
    expect(
      within(today).getByRole("link", { name: "Meeting Oct 1, 09:05" }),
    ).toBeVisible();

    const search = screen.getByRole("searchbox", { name: "Search meetings" });
    fireEvent.change(search, { target: { value: "launch" } });
    expect(
      within(today)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Q4 launch review"]);
  });
});
