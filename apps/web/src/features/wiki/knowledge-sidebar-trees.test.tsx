import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { MeetingsSidebarTree } from "./knowledge-sidebar-trees";

describe("knowledge collection expansion", () => {
  it("starts the Meetings collection collapsed and toggles it in place", async () => {
    const runtime = createTestTeamHubRuntime();

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/original"]}>
            <MeetingsSidebarTree tenantId="tenant-northstar" />
            <LocationDisplay />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Expand Meetings" }),
    ).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: "Expand Meetings" }));
    expect(
      screen.getByRole("button", { name: "Collapse Meetings" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("location")).toHaveTextContent("/original");
    fireEvent.click(screen.getByRole("button", { name: "Collapse Meetings" }));
    expect(
      screen.getByRole("button", { name: "Expand Meetings" }),
    ).toHaveAttribute("aria-expanded", "false");
    // Clicking the Meetings label navigates to the Library Meetings tab.
    const meetingsLink = screen.getByRole("link", { name: "Meetings" });
    expect(meetingsLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library?tab=meetings",
    );
    fireEvent.click(meetingsLink);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/library?tab=meetings",
    );
    expect(meetingsLink).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("region", { name: "Pages" })).toBeNull();
  });

  it("lists meetings under their day in Workspace, marking a ready summary", async () => {
    // 16:00 local time on 2026-09-23: the meeting is today.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 23, 16));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const runtime = createTestTeamHubRuntime();

    const entry: TeamHubMemoryEntry = {
      id: "meeting_capture",
      kind: "meeting",

      title: "Meeting 14-30-05",
      path: "Meetings/2026/09/23/Meeting 14-30-05",
      summary: "",
      content: "",
      updated_at: "2026-09-23T06:30:05Z",
      meeting: {
        capture_id: "capture",
        started_at: "2026-09-23T06:30:05Z",
        recording_document_id: "audio",
        recording_version_id: "audio_v1",
        recording_filename: "recording.m4a",
        transcript_document_id: "transcript",
        transcript_version_id: "transcript_v1",
        summary_ready: false,
      },
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/memory",
      async ({ query }) => ({
        items:
          query.get("kind") === "meeting"
            ? [
                {
                  ...entry,
                  meeting: { ...entry.meeting!, summary_ready: false },
                },
              ]
            : [],
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/library/wiki"]}>
            <MeetingsSidebarTree tenantId="tenant-northstar" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      screen
        .getAllByRole("region")
        .map((region) => region.getAttribute("aria-label")),
    ).toEqual(["Meetings tree"]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Expand Meetings" }),
    );
    // Meetings sit under their day's heading; the collection label opens the
    // Workspace Meetings tab without a duplicate trailing arrow link.
    expect(screen.queryByRole("link", { name: "Open Meetings" })).toBeNull();
    expect(screen.getByRole("link", { name: "Meetings" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library?tab=meetings",
    );
    const day = await screen.findByRole("region", {
      name: "Meetings on 2026-09-23",
    });
    expect(within(day).getByRole("heading", { level: 3 })).toHaveTextContent(
      "Wed, Sep 23",
    );
    // One flat row per meeting opens the meeting itself, not a file.
    const row = within(day).getByRole("link", {
      name: "Meeting 2026-09-23 14:30:05",
    });
    expect(row).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library/meetings?entry=meeting_capture",
    );
    expect(row).toHaveTextContent("Meeting Sep 23, 14:30");
    expect(row).not.toHaveTextContent("recording.m4a");
    expect(
      screen.queryByRole("link", { name: /View all meetings/ }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Expand 2026/ })).toBeNull();
  });

  it("shows a generated meeting title in place of the timestamp row when available", async () => {
    const runtime = createTestTeamHubRuntime();
    const entry: TeamHubMemoryEntry = {
      id: "meeting_titled",
      kind: "meeting",
      title: "Design critique",
      path: "Meetings/2026/09/23/Meeting 14-30-05",
      summary: "",
      content: "",
      updated_at: "2026-09-23T06:30:05Z",
      meeting: {
        capture_id: "capture_titled",
        started_at: "2026-09-23T06:30:05Z",
        recording_document_id: "audio",
        recording_version_id: "audio_v1",
        recording_filename: "recording.m4a",
        transcript_document_id: "transcript",
        transcript_version_id: "transcript_v1",
        summary_ready: false,
        title: "Design critique",
      },
    };
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? [entry] : [],
    }));
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/library/wiki"]}>
            <MeetingsSidebarTree tenantId="tenant-northstar" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Expand Meetings" }),
    );
    const row = await screen.findByRole("link", { name: "Design critique" });
    expect(row).toHaveTextContent("Design critique");
    expect(row).toHaveAttribute(
      "title",
      "Design critique · 2026-09-23 14:30:05",
    );
  });
  it("preserves manual state on unrelated rerenders", async () => {
    const runtime = createTestTeamHubRuntime();

    const queryClient = new QueryClient();
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MeetingsSidebarTree tenantId="tenant-northstar" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const view = render(tree());
    fireEvent.click(screen.getByRole("button", { name: "Expand Meetings" }));
    expect(await screen.findByText("No completed meetings yet.")).toBeVisible();
    view.rerender(tree());
    expect(
      screen.getByRole("button", { name: "Collapse Meetings" }),
    ).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse Meetings" }));
    expect(screen.queryByText("No completed meetings yet.")).toBeNull();
    view.rerender(tree());
    expect(
      screen.getByRole("button", { name: "Expand Meetings" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("retains manual expansion across remounts without sharing it with another Tenant or a new session", async () => {
    const runtime = createTestTeamHubRuntime();

    const client = new QueryClient();
    const tree = (tenantId: string, routeKey: string, queryClient = client) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MeetingsSidebarTree key={routeKey} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const view = render(tree("tenant-northstar", "wiki-route"));
    fireEvent.click(screen.getByRole("button", { name: "Expand Meetings" }));
    expect(await screen.findByText("No completed meetings yet.")).toBeVisible();
    view.rerender(tree("tenant-northstar", "document-route"));
    expect(screen.getByText("No completed meetings yet.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Collapse Meetings" }),
    ).toHaveAttribute("aria-expanded", "true");
    view.rerender(tree("tenant-other", "other-tenant"));
    expect(
      screen.getByRole("button", { name: "Expand Meetings" }),
    ).toHaveAttribute("aria-expanded", "false");
    view.rerender(tree("tenant-northstar", "return-to-original"));
    expect(
      screen.getByRole("button", { name: "Collapse Meetings" }),
    ).toHaveAttribute("aria-expanded", "true");
    view.rerender(tree("tenant-northstar", "new-session", new QueryClient()));
    expect(
      screen.getByRole("button", { name: "Expand Meetings" }),
    ).toHaveAttribute("aria-expanded", "false");
  });
});

function LocationDisplay() {
  const { pathname, search } = useLocation();
  return (
    <span data-testid="location">
      {pathname}
      {search}
    </span>
  );
}
