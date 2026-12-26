import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import * as artifactPreviewLoader from "@/features/rooms/files/artifact-preview-loader";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  formatMeetingArtifactError,
  MeetingReader,
  type MeetingTab,
} from "./meeting-reader";

const realLoadArtifactPreview = vi.hoisted(() => ({
  fn: undefined as
    | typeof import("@/features/rooms/files/artifact-preview-loader").loadArtifactPreview
    | undefined,
}));

vi.mock(
  "@/features/rooms/files/artifact-preview-loader",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/rooms/files/artifact-preview-loader")
      >();
    realLoadArtifactPreview.fn = actual.loadArtifactPreview;
    return {
      ...actual,
      loadArtifactPreview: vi.fn((args) => actual.loadArtifactPreview(args)),
    };
  },
);

const loadArtifactPreviewMock = vi.mocked(
  artifactPreviewLoader.loadArtifactPreview,
);

beforeAll(async () => {
  await import("@/components/read-only-blocknote-document");
});

afterEach(() => {
  resetLanguageForTest();
  loadArtifactPreviewMock.mockReset();
  loadArtifactPreviewMock.mockImplementation((args) =>
    realLoadArtifactPreview.fn!(args),
  );
  vi.restoreAllMocks();
});

const SAMPLE_SUMMARY = [
  "---",
  "type: Session",
  "---",
  "",
  "# Quarterly Planning",
  "",
  "## Meeting Summary",
  "",
  "### Release readiness [00:01:00 - 00:04:00]",
  "",
  "- Finalize launch checklist by Friday [R1].",
  "",
  "## Action Items",
  "",
  "- Action: Share launch notes with Engineering [R1]",
  "",
].join("\n");

function createMeetingEntry(
  overrides: {
    id?: string;
    title?: string;
    recordingDocumentId?: string | null;
    recordingVersionId?: string | null;
    recordingFilename?: string | null;
    transcriptDocumentId?: string | null;
    transcriptVersionId?: string | null;
    summaryReady?: boolean;
  } = {},
): TeamHubMemoryEntry {
  const id = overrides.id ?? "meeting_missing_recording_1";
  const title = overrides.title ?? "Quarterly Planning";
  const meeting: Record<string, unknown> = {
    capture_id: `capture_${id}`,
    started_at: "2026-09-23T06:30:05Z",
    summary_ready: overrides.summaryReady ?? true,
    title,
  };
  if (overrides.recordingDocumentId !== undefined) {
    meeting.recording_document_id = overrides.recordingDocumentId;
  }
  if (overrides.recordingVersionId !== undefined) {
    meeting.recording_version_id = overrides.recordingVersionId;
  }
  if (overrides.recordingFilename !== undefined) {
    meeting.recording_filename = overrides.recordingFilename;
  }
  if (overrides.transcriptDocumentId !== undefined) {
    meeting.transcript_document_id = overrides.transcriptDocumentId;
  }
  if (overrides.transcriptVersionId !== undefined) {
    meeting.transcript_version_id = overrides.transcriptVersionId;
  }

  return {
    id,
    kind: "meeting",
    title,
    path: "Meetings/2026/09/23/Meeting 14-30-05",
    content: SAMPLE_SUMMARY,
    summary: "",
    updated_at: "2026-09-23T07:00:00Z",
    meeting: meeting as unknown as NonNullable<TeamHubMemoryEntry["meeting"]>,
  };
}

function StatefulReaderHarness({
  entry,
  initialFile = "summary",
}: {
  entry: TeamHubMemoryEntry;
  initialFile?: string | null;
}) {
  const [file, setFile] = useState<string | null>(initialFile);
  return (
    <MeetingReader
      entry={entry}
      file={file}
      onHidden={vi.fn()}
      onSelectTab={(nextTab: MeetingTab) => setFile(nextTab)}
      tenantId="tenant-northstar"
    />
  );
}

function renderReader(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  entry: TeamHubMemoryEntry,
  initialFile: string | null = "summary",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const renderResult = render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <StatefulReaderHarness entry={entry} initialFile={initialFile} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
  return {
    ...renderResult,
    rerenderEntry(nextEntry: TeamHubMemoryEntry) {
      renderResult.rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <StatefulReaderHarness
                  entry={nextEntry}
                  initialFile={initialFile}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
    },
  };
}

describe("MeetingReader missing recording and safe preview error guards (#2549)", () => {
  it.each([
    ["omitted", undefined, undefined],
    ["null", null, null],
    ["empty string", "", ""],
    ["whitespace", "   ", "\t\n"],
    ["partial missing version", "doc_recording_only", "   "],
    ["partial missing document", "", "ver_recording_only"],
  ])(
    "renders summary and transcript cleanly when recording IDs are %s without alerts or invalid preview loads",
    async (_label, recordingDocumentId, recordingVersionId) => {
      await setLanguage("zh-CN");
      const runtime = createTestTeamHubRuntime();
      const transcriptDoc = await seedRoomUpload(
        runtime,
        "meeting-transcript-no-audio",
        {
          file: new File(
            ["[00:00:05] Speaker 1: Launch checklist is ready.\n"],
            "transcript.md",
            { type: "text/markdown" },
          ),
          representationFormat: "markdown",
        },
      );
      const entry = createMeetingEntry({
        recordingDocumentId,
        recordingVersionId,
        transcriptDocumentId: transcriptDoc.id,
        transcriptVersionId: transcriptDoc.current_version!.id,
      });

      const { container } = renderReader(runtime, entry, "summary");

      expect(
        await screen.findByRole("article", {
          name: zhCN.meetings.meetingSummary,
        }),
      ).toBeVisible();
      expect(screen.getByText(/Finalize launch checklist/i)).toBeVisible();

      // Player container must not mount when recording IDs are missing/empty.
      expect(container.querySelector("[data-meeting-player]")).toBeNull();
      expect(screen.queryAllByRole("alert")).toHaveLength(0);
      expect(container.textContent).not.toContain(
        "Cannot read properties of undefined",
      );
      expect(container.textContent).not.toContain("TypeError");

      // Never invokes loadArtifactPreview with missing or blank IDs.
      for (const [callArgs] of loadArtifactPreviewMock.mock.calls) {
        expect(typeof callArgs.documentId).toBe("string");
        expect(callArgs.documentId.trim().length).toBeGreaterThan(0);
        expect(typeof callArgs.versionId).toBe("string");
        expect(callArgs.versionId.trim().length).toBeGreaterThan(0);
      }

      // Switching to Transcript tab loads only the valid transcript cleanly.
      fireEvent.click(
        screen.getByRole("tab", { name: zhCN.meetings.transcript }),
      );
      await waitFor(() =>
        expect(loadArtifactPreviewMock).toHaveBeenCalledWith(
          expect.objectContaining({
            documentId: transcriptDoc.id,
            versionId: transcriptDoc.current_version!.id,
          }),
        ),
      );
      await waitFor(() =>
        expect(screen.getByText(/Launch checklist is ready/i)).toBeVisible(),
      );
      expect(screen.queryAllByRole("alert")).toHaveLength(0);
      expect(container.textContent).not.toContain(
        "Cannot read properties of undefined",
      );
      expect(container.textContent).not.toContain("TypeError");
    },
  );

  it("guards missing transcript IDs cleanly without crashing or leaking errors", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const entry = createMeetingEntry({
      recordingDocumentId: undefined,
      recordingVersionId: undefined,
      transcriptDocumentId: null,
      transcriptVersionId: "   ",
    });

    const { container } = renderReader(runtime, entry, "transcript");

    expect(
      await screen.findByRole("article", { name: zhCN.meetings.meeting }),
    ).toBeVisible();
    expect(screen.getByText(zhCN.meetings.fileUnavailable)).toBeVisible();
    expect(loadArtifactPreviewMock).not.toHaveBeenCalled();
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
    expect(container.textContent).not.toContain(
      "Cannot read properties of undefined",
    );
    expect(container.textContent).not.toContain("TypeError");
  });

  it("resets player and error state cleanly when switching between meetings with and without a recording", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const audioDoc = await seedRoomUpload(runtime, "meeting-audio-switch", {
      file: new File(["audio-bytes"], "recording.m4a", { type: "audio/mp4" }),
      representationFormat: "m4a",
    });
    const transcriptDoc = await seedRoomUpload(
      runtime,
      "meeting-transcript-switch",
      {
        file: new File(
          ["[00:00:02] Speaker 1: Sync notes.\n"],
          "transcript.md",
          {
            type: "text/markdown",
          },
        ),
        representationFormat: "markdown",
      },
    );
    vi.spyOn(
      runtime.client,
      "getDocumentVersionContentLocation",
    ).mockResolvedValue({
      dispose: vi.fn(),
      url: "blob:meeting-audio-switch",
    });

    const meetingWithRecording = createMeetingEntry({
      id: "meeting_with_audio",
      title: "Meeting With Recording",
      recordingDocumentId: audioDoc.id,
      recordingVersionId: audioDoc.current_version!.id,
      recordingFilename: "recording.m4a",
      transcriptDocumentId: transcriptDoc.id,
      transcriptVersionId: transcriptDoc.current_version!.id,
    });
    const meetingWithoutRecording = createMeetingEntry({
      id: "meeting_without_audio",
      title: "Text Only Minutes",
      recordingDocumentId: undefined,
      recordingVersionId: undefined,
      transcriptDocumentId: transcriptDoc.id,
      transcriptVersionId: transcriptDoc.current_version!.id,
    });

    // Fail the first meeting's recording load to ensure error state never leaks across switches.
    let failAudioLoad = true;
    loadArtifactPreviewMock.mockImplementation(async (args) => {
      if (args.documentId === audioDoc.id && failAudioLoad) {
        throw new TypeError(
          "Cannot read properties of undefined (reading 'document_id')",
        );
      }
      return realLoadArtifactPreview.fn!(args);
    });

    const { container, rerenderEntry } = renderReader(
      runtime,
      meetingWithRecording,
      "summary",
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(zhCN.meetings.recordingUnavailable);
    expect(container.querySelector("[data-meeting-player]")).not.toBeNull();

    // Switch to meeting without recording: alert and player disappear completely.
    rerenderEntry(meetingWithoutRecording);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Text Only Minutes" }),
      ).toBeVisible(),
    );
    expect(container.querySelector("[data-meeting-player]")).toBeNull();
    expect(screen.queryAllByRole("alert")).toHaveLength(0);

    // Switch back to meeting with recording (now healthy): mounts fresh and recovers.
    failAudioLoad = false;
    rerenderEntry(meetingWithRecording);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Meeting With Recording" }),
      ).toBeVisible(),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("region", { name: zhCN.meetings.recording }),
      ).toBeVisible(),
    );
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("renders calm localized fallback in zh-CN and en on raw TypeError preview failure and recovers on Retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const audioDoc = await seedRoomUpload(runtime, "meeting-audio-retry", {
      file: new File(["audio-bytes"], "recording.m4a", { type: "audio/mp4" }),
      representationFormat: "m4a",
    });
    const transcriptDoc = await seedRoomUpload(
      runtime,
      "meeting-transcript-retry",
      {
        file: new File(["[00:00:01] Speaker 1: Notes.\n"], "transcript.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
    );
    vi.spyOn(
      runtime.client,
      "getDocumentVersionContentLocation",
    ).mockResolvedValue({
      dispose: vi.fn(),
      url: "blob:meeting-audio-retry",
    });

    let shouldReject = true;
    loadArtifactPreviewMock.mockImplementation(async (args) => {
      if (args.documentId === audioDoc.id && shouldReject) {
        throw new TypeError(
          "Cannot read properties of undefined (reading 'document_id')",
        );
      }
      return realLoadArtifactPreview.fn!(args);
    });

    const entry = createMeetingEntry({
      id: "meeting_retry_test",
      recordingDocumentId: audioDoc.id,
      recordingVersionId: audioDoc.current_version!.id,
      recordingFilename: "recording.m4a",
      transcriptDocumentId: transcriptDoc.id,
      transcriptVersionId: transcriptDoc.current_version!.id,
    });

    // 1. Chinese locale shows localized fallback with zero raw JS error text.
    await setLanguage("zh-CN");
    const { container } = renderReader(runtime, entry, "summary");

    const zhAlert = await screen.findByRole("alert");
    expect(zhAlert).toHaveTextContent(zhCN.meetings.recordingUnavailable);
    expect(container.textContent).not.toContain(
      "Cannot read properties of undefined",
    );
    expect(container.textContent).not.toContain("TypeError");

    const zhRetryButton = screen.getByRole("button", {
      name: zhCN.common.retry,
    });
    expect(zhRetryButton).not.toHaveAttribute("data-voice-risk", "never");

    // 2. Switching to English updates the fallback cleanly without raw error text.
    await setLanguage("en");
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Recording file is unavailable.",
      ),
    );
    expect(container.textContent).not.toContain(
      "Cannot read properties of undefined",
    );
    expect(container.textContent).not.toContain("TypeError");

    // 3. Clicking Retry when the backend recovers restores the audio player.
    shouldReject = false;
    const enRetryButton = screen.getByRole("button", { name: "Retry" });
    expect(enRetryButton).not.toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(enRetryButton);

    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(
      await screen.findByRole("region", { name: "Meeting recording" }),
    ).toBeVisible();
  });

  it("guards loadArtifactPreview against missing IDs and malformed version payloads and sanitizes raw JS runtime errors", async () => {
    const runtime = createDocumentTestRuntime();
    const getVersionSpy = vi.spyOn(runtime.client.api, "GET");

    // Missing/empty IDs reject with localized versionNotInDocument without calling API or crashing with TypeError.
    await setLanguage("zh-CN");
    for (const [documentId, versionId] of [
      [undefined, undefined],
      [null, null],
      ["", ""],
      ["   ", "ver_1"],
      ["doc_1", "   "],
    ] as Array<[unknown, unknown]>) {
      await expect(
        realLoadArtifactPreview.fn!({
          client: runtime.client,
          documentId: documentId as string,
          signal: new AbortController().signal,
          versionId: versionId as string,
        }),
      ).rejects.toThrow(zhCN.filePreview.versionNotInDocument);
    }
    expect(getVersionSpy).not.toHaveBeenCalled();

    // Malformed / undefined version payload returned by API rejects cleanly instead of throwing TypeError.
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}",
      () => undefined,
    );
    await expect(
      realLoadArtifactPreview.fn!({
        client: runtime.client,
        documentId: "doc_valid",
        signal: new AbortController().signal,
        versionId: "ver_valid",
      }),
    ).rejects.toThrow(zhCN.filePreview.versionNotInDocument);

    // formatSafePreviewLoadError intercepts native JS runtime errors and raw error codes in zh-CN & en.
    const zhFallback = zhCN.meetings.recordingUnavailable;
    expect(
      artifactPreviewLoader.formatSafePreviewLoadError(
        new TypeError(
          "Cannot read properties of undefined (reading 'document_id')",
        ),
        zhFallback,
      ),
    ).toBe(zhFallback);
    expect(
      artifactPreviewLoader.formatSafePreviewLoadError(
        new ReferenceError("meeting is not defined"),
        zhFallback,
      ),
    ).toBe(zhFallback);
    expect(
      artifactPreviewLoader.formatSafePreviewLoadError(
        new SyntaxError("Unexpected token < in JSON"),
        zhFallback,
      ),
    ).toBe(zhFallback);
    expect(
      artifactPreviewLoader.formatSafePreviewLoadError(
        new TeamHubError({
          code: "INTERNAL_ERROR",
          message:
            "Cannot read properties of undefined (reading 'document_id')",
          status: 500,
        }),
        zhFallback,
      ),
    ).toBe(zhFallback);

    // formatMeetingArtifactError also blocks raw JS runtime errors.
    expect(
      formatMeetingArtifactError(
        new TypeError(
          "Cannot read properties of undefined (reading 'document_id')",
        ),
        "player",
      ),
    ).toBe(zhFallback);

    await setLanguage("en");
    expect(
      artifactPreviewLoader.formatSafePreviewLoadError(
        new TypeError(
          "Cannot read properties of undefined (reading 'document_id')",
        ),
        "Recording file is unavailable.",
      ),
    ).toBe("Recording file is unavailable.");
    expect(
      formatMeetingArtifactError(
        new TypeError(
          "Cannot read properties of undefined (reading 'document_id')",
        ),
        "document",
      ),
    ).toBe("File unavailable.");
  });
});
