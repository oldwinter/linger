import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { LibraryLayout } from "@/features/library/library-layout";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { MeetingPage } from "./meeting-page";
import { formatMeetingArtifactError } from "./meeting-reader";

const extras = zhCN.meetingsExtras;
const meetings = zhCN.meetings;

const entry: TeamHubMemoryEntry = {
  id: "meeting_012345678901234567890123",
  kind: "meeting",
  title: "Meeting 14-30-05",
  path: "Meetings/2026/09/23/Meeting 14-30-05",
  content: [
    "---",
    "type: Session",
    "---",
    "",
    "# Launch kickoff",
    "",
    "## Meeting Summary",
    "",
    "### Release plan [00:01:00 - 00:05:00]",
    "",
    "- Open source by October [R1].",
    "",
    "## Action Items",
    "",
    "None observed.",
    "",
  ].join("\n"),
  summary: "",
  updated_at: "2026-09-23T07:00:00Z",
  meeting: {
    capture_id: "capture_meeting",
    started_at: "2026-09-23T06:30:05Z",
    recording_document_id: "audio",
    recording_version_id: "audio_v1",
    recording_filename: "recording.m4a",
    transcript_document_id: "document-meeting-transcript",
    transcript_version_id: "document-meeting-transcript-version-1",
    summary_ready: true,
  },
};

function renderMeeting() {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
    items: query.get("kind") === "meeting" ? [entry] : [],
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/memory/{entryId}",
    () => entry,
  );
  const router = createMemoryRouter(
    [
      {
        element: <LibraryLayout />,
        children: [
          { element: <MeetingPage />, path: "/t/:tenantId/library/meetings" },
        ],
      },
    ],
    {
      initialEntries: [
        `/t/tenant-northstar/library/meetings?entry=${entry.id}&file=summary`,
      ],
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
}

describe("the meeting reader in the language on screen", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("words its own headings in Chinese and keeps the page's text", async () => {
    await setLanguage("zh-CN");
    renderMeeting();

    const summary = await screen.findByRole("article", {
      name: meetings.meetingSummary,
    });
    const overview = within(summary).getByRole("region", {
      name: meetings.overview,
    });
    expect(
      within(overview).getByRole("heading", {
        level: 2,
        name: extras.meetingSummary,
      }),
    ).toBeVisible();
    // The topic is the page's own text and stays as written.
    expect(overview).toHaveTextContent("Release plan");

    const todo = within(summary).getByRole("region", {
      name: extras.todoList,
    });
    expect(
      within(todo).getByRole("heading", { level: 2, name: extras.todoList }),
    ).toBeVisible();
    expect(todo).toHaveTextContent(extras.noneObserved);
  });

  it("maps 404 and raw NOT_FOUND recording errors to localized copy instead of raw error codes", async () => {
    const notFoundError = new TeamHubError({
      code: "NOT_FOUND",
      message: "NOT_FOUND",
      status: 404,
    });
    expect(formatMeetingArtifactError(notFoundError, "player")).toBe(
      "Recording file is unavailable or has been removed.",
    );
    expect(formatMeetingArtifactError(new Error("NOT_FOUND"), "player")).toBe(
      "Recording file is unavailable or has been removed.",
    );
    expect(
      formatMeetingArtifactError(new Error("INTERNAL_ERROR"), "player"),
    ).toBe("Recording file is unavailable.");
    expect(formatMeetingArtifactError(notFoundError, "document")).toBe(
      "File is unavailable or has been removed.",
    );

    await setLanguage("zh-CN");
    expect(formatMeetingArtifactError(notFoundError, "player")).toBe(
      meetings.recordingNotFound,
    );
    expect(formatMeetingArtifactError(notFoundError, "player")).not.toContain(
      "NOT_FOUND",
    );
    expect(formatMeetingArtifactError(new Error("NOT_FOUND"), "document")).toBe(
      meetings.fileNotFound,
    );
    expect(
      formatMeetingArtifactError(
        new Error("Custom readable message"),
        "player",
      ),
    ).toBe("Custom readable message");
    expect(zhCN.memorySubpages.shapeOfToday).toBe(
      zhCN.memorySubpages.tabDayShape,
    );
    expect(zhCN.meetings.shapeOfToday).toBe(zhCN.memorySubpages.tabDayShape);
  });

  it("supports arrow, Home, and End keyboard navigation with roving tabIndex on the Summary/Transcript tablist", async () => {
    renderMeeting();

    const summaryTab = await screen.findByRole("tab", { name: "Summary" });
    const transcriptTab = screen.getByRole("tab", { name: "Transcript" });

    expect(summaryTab).toHaveAttribute("aria-selected", "true");
    expect(summaryTab).toHaveAttribute("tabindex", "0");
    expect(transcriptTab).toHaveAttribute("aria-selected", "false");
    expect(transcriptTab).toHaveAttribute("tabindex", "-1");

    summaryTab.focus();
    fireEvent.keyDown(summaryTab, { key: "ArrowRight" });
    expect(transcriptTab).toHaveAttribute("aria-selected", "true");
    expect(transcriptTab).toHaveAttribute("tabindex", "0");
    expect(summaryTab).toHaveAttribute("tabindex", "-1");
    expect(transcriptTab).toHaveFocus();

    fireEvent.keyDown(transcriptTab, { key: "ArrowRight" });
    expect(summaryTab).toHaveAttribute("aria-selected", "true");
    expect(summaryTab).toHaveFocus();

    fireEvent.keyDown(summaryTab, { key: "ArrowLeft" });
    expect(transcriptTab).toHaveAttribute("aria-selected", "true");
    expect(transcriptTab).toHaveFocus();

    fireEvent.keyDown(transcriptTab, { key: "Home" });
    expect(summaryTab).toHaveAttribute("aria-selected", "true");
    expect(summaryTab).toHaveFocus();

    fireEvent.keyDown(summaryTab, { key: "End" });
    expect(transcriptTab).toHaveAttribute("aria-selected", "true");
    expect(transcriptTab).toHaveFocus();
  });
});
