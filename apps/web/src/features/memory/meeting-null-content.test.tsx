import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { meetingDecisions } from "./carry-decision";
import { keepMeetingWords } from "./keep-meeting";
import { followUpsFromMeeting } from "./meeting-ask";
import {
  formatDownloadableMeetingSummary,
  parseMeetingSummary,
} from "./meeting-overview";
import { MeetingReader } from "./meeting-reader";
import { meetingShare } from "./meeting-share";
import {
  meetingEndedWithoutDecision,
  meetingOpensOnLastWords,
  meetingReadingTab,
} from "./meeting-without-decision";

function makeNullContentMeetingEntry(
  summaryReady: boolean,
): TeamHubMemoryEntry {
  return {
    id: "meeting_r29b_null",
    kind: "meeting",
    title: "Weekly Sync",
    path: "Meetings/2026/12/14/Meeting 10-00-00",
    content: null as unknown as string,
    summary: null as unknown as string,
    updated_at: "2026-12-14T10:00:00Z",
    meeting: {
      capture_id: "capture_null_content",
      started_at: "2026-12-14T10:00:00Z",
      recording_document_id: "doc_audio_1",
      recording_version_id: "ver_audio_1",
      recording_filename: "recording.m4a",
      transcript_document_id: "doc_transcript_1",
      transcript_version_id: "ver_transcript_1",
      summary_ready: summaryReady,
    },
  };
}

describe("MeetingReader and meeting helpers null-content resilience (#1328)", () => {
  it("normalizes null content across meeting helper functions without throwing", () => {
    const entry = makeNullContentMeetingEntry(true);

    expect(meetingDecisions(null)).toEqual([]);
    expect(meetingDecisions(undefined)).toEqual([]);
    expect(meetingEndedWithoutDecision(null)).toBe(false);
    expect(meetingReadingTab(null, false, null)).toBe("transcript");
    expect(meetingReadingTab(null, true, null)).toBe("summary");
    expect(meetingOpensOnLastWords(null, true, null)).toBe(false);
    expect(followUpsFromMeeting(null)).toEqual([]);
    expect(keepMeetingWords(entry)).toBe("");
    expect(parseMeetingSummary(null)).toEqual([]);
    expect(
      formatDownloadableMeetingSummary({
        rawContent: null,
        summaryMarkdown: null,
        title: "Weekly Sync",
        labels: {
          nextSteps: "Next steps",
          formatMeta: (meta) => ` (${meta})`,
          metaSeparator: " · ",
        },
      }),
    ).toBe("");

    const shared = meetingShare({
      entry,
      url: "https://linger.example/t/ten_1/library/meetings?entry=meeting_r29b_null",
    });
    expect(shared.text).toContain("https://linger.example/");
  });

  it.each([false, true])(
    "renders MeetingReader cleanly when entry.content is null (summary_ready=%s)",
    async (summaryReady) => {
      const runtime = createTestTeamHubRuntime();
      const entry = makeNullContentMeetingEntry(summaryReady);

      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <MeetingReader
                entry={entry}
                file={null}
                onHidden={vi.fn()}
                onSelectTab={vi.fn()}
                tenantId="tenant-northstar"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(screen.getByRole("article", { name: "Meeting" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Summary" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Transcript" })).toBeVisible();
    },
  );
});
