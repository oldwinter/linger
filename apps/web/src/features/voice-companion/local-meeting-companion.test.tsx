// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  acquireLocalMeetingAudioTrack,
  getMeetingAudioSourceSnapshot,
  resetMeetingAudioSourceForTest,
} from "@/features/rooms/voice-control/local-meeting-audio-source";
import { RecordingMeetingCoach } from "@/features/rooms/voice-control/recording-meeting-coach";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { VoiceCompanionClient } from "./api";
import {
  clearAllMeetingCompanionRecaps,
  getTenantMeetingCompanionRecaps,
} from "./meeting-companion-recap-store";
import {
  buildMeetingCompanionMinutes,
  buildMeetingMinutesLivePageHtml,
} from "./meeting-minutes-builder";
import type { MeetingCoachStateSnapshot } from "./types";

function makeFakeTrack(kind: "audio" | "video") {
  const listeners = new Map<string, Set<() => void>>();
  return {
    kind,
    stop: vi.fn(),
    addEventListener: vi.fn((event: string, fn: () => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    }),
    removeEventListener: vi.fn(),
  } as unknown as MediaStreamTrack;
}

function makeFakeStream(tracks: MediaStreamTrack[]) {
  const list = [...tracks];
  return {
    getAudioTracks: () => list.filter((t) => t.kind === "audio"),
    getVideoTracks: () => list.filter((t) => t.kind === "video"),
    getTracks: () => [...list],
    removeTrack: vi.fn((track: MediaStreamTrack) => {
      const idx = list.indexOf(track);
      if (idx >= 0) list.splice(idx, 1);
    }),
  } as unknown as MediaStream;
}

afterEach(async () => {
  cleanup();
  clearAllMeetingCompanionRecaps();
  await resetMeetingAudioSourceForTest();
  vi.restoreAllMocks();
});

describe("Local Non-Intrusive Meeting Companion", () => {
  it("captures mic + system audio locally, stops video tracks immediately, and releases all tracks and AudioContext on cleanup", async () => {
    const micTrack = makeFakeTrack("audio");
    const sysAudioTrack = makeFakeTrack("audio");
    const sysVideoTrack = makeFakeTrack("video");
    const mixedAudioTrack = makeFakeTrack("audio");

    const displayStream = makeFakeStream([sysAudioTrack, sysVideoTrack]);
    const destinationStream = makeFakeStream([mixedAudioTrack]);

    const disconnect = vi.fn();
    const connect = vi.fn();
    const close = vi.fn(async () => undefined);
    const fakeAudioContext = {
      state: "running",
      close,
      createMediaStreamDestination: vi.fn(() => ({
        stream: destinationStream,
      })),
      createMediaStreamSource: vi.fn(() => ({ connect, disconnect })),
      createGain: vi.fn(() => ({ gain: { value: 1 }, connect, disconnect })),
    } as unknown as AudioContext;

    // jsdom lacks global MediaStream; stub minimally for constructor calls.
    const origMediaStream = globalThis.MediaStream;
    (globalThis as { MediaStream: unknown }).MediaStream = class {
      constructor(public tracks: MediaStreamTrack[]) {}
    };

    try {
      const handle = await acquireLocalMeetingAudioTrack({
        mode: "mic-and-system",
        micTrack,
        getDisplayMedia: vi.fn(async () => displayStream),
        createAudioContext: () => fakeAudioContext,
      });

      // Video track must be stopped immediately (audio-only silent listen).
      expect(sysVideoTrack.stop).toHaveBeenCalledTimes(1);
      expect(handle.hasSystemAudio).toBe(true);
      expect(handle.track).toBe(mixedAudioTrack);
      expect(getMeetingAudioSourceSnapshot().systemAudioActive).toBe(true);

      await handle.cleanup();
      expect(sysAudioTrack.stop).toHaveBeenCalledTimes(1);
      expect(mixedAudioTrack.stop).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalled();
      expect(getMeetingAudioSourceSnapshot().systemAudioActive).toBe(false);
    } finally {
      (globalThis as { MediaStream: unknown }).MediaStream = origMediaStream;
    }
  });

  it("builds structured meeting minutes, action items, and self-contained Live Page HTML", () => {
    const recap = buildMeetingCompanionMinutes({
      captureId: "cap-900",
      tenantId: "tenant-northstar",
      title: "Q4 Architecture Sync",
      startedAt: "2026-12-15T09:00:00.000Z",
      endedAt: "2026-12-15T09:25:00.000Z",
      audioSourceMode: "mic-and-system",
      transcript: [
        {
          id: "u1",
          speaker: "Alex",
          text: "Latency budget is 120ms end-to-end.",
          timestampMs: 1000,
        },
        {
          id: "u2",
          speaker: "Sam",
          text: "I will publish the benchmark report before Friday.",
          timestampMs: 2000,
        },
      ],
      coachCards: [
        {
          id: "card-1",
          category: "key_figure",
          title: "120ms latency budget",
          summary: "End-to-end target across local ASR + LLM.",
          speaker: "Alex",
          sourceExcerpt: "Latency budget is 120ms end-to-end.",
          dedupeKey: "key_figure:120ms",
          confidence: 0.94,
          createdAtMs: 1000,
          pinned: true,
          origin: "deterministic",
        },
        {
          id: "card-2",
          category: "commitment_or_risk",
          title: "Benchmark report due Friday",
          summary: "Sam committed to publish the benchmark report.",
          followUpQuestion: "Which hardware tiers are included?",
          speaker: "Sam",
          sourceExcerpt: "I will publish the benchmark report before Friday.",
          dedupeKey: "commitment:benchmark-report",
          confidence: 0.91,
          createdAtMs: 2000,
          pinned: false,
          origin: "deterministic",
        },
      ],
    });

    expect(recap.participants).toEqual(["Alex", "Sam"]);
    expect(recap.keyPoints).toHaveLength(1);
    expect(recap.risksAndQuestions).toHaveLength(1);
    expect(recap.actionItems.length).toBeGreaterThanOrEqual(2);
    expect(recap.markdown).toContain("# Q4 Architecture Sync");
    expect(recap.markdown).toContain("Mic + System".toLowerCase().slice(0, 3));

    const html = buildMeetingMinutesLivePageHtml(recap);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Q4 Architecture Sync");
    expect(html).toContain("Mic + System Audio · No Bot");
    expect(html).toContain("Which hardware tiers are included?");
  });

  it("renders collapsible transcript, speaking cues, and generates Live Page recap inside RecordingMeetingCoach", async () => {
    const coachSnapshot: MeetingCoachStateSnapshot = {
      privacy: {
        localOnly: true,
        cloudUploadBlocked: true,
        asrEndpointHost: "127.0.0.1",
        llmEndpointHost: "127.0.0.1",
      },
      quietMode: false,
      pinnedCardIds: [],
      windowChunkCount: 2,
      cards: [
        {
          id: "c-risk-1",
          category: "commitment_or_risk",
          title: "Freeze API schema",
          summary: "Team agreed to freeze schema by Thursday.",
          followUpQuestion: "Do mobile clients need a migration window?",
          speaker: "Jordan",
          sourceExcerpt: "Let's freeze the API schema by Thursday.",
          dedupeKey: "commitment:freeze-api-schema",
          confidence: 0.92,
          createdAtMs: 1500,
          pinned: false,
          origin: "deterministic",
        },
      ],
    };

    const mockCoachClient = {
      getMeetingCoachState: vi.fn(async () => coachSnapshot),
      setMeetingCoachQuietMode: vi.fn(async (quietMode: boolean) => ({
        quietMode,
      })),
      setMeetingCoachCardPinned: vi.fn(
        async (cardId: string, pinned: boolean) => ({
          card: { ...coachSnapshot.cards[0]!, id: cardId, pinned },
        }),
      ),
      resetMeetingCoach: vi.fn(async () => ({ ...coachSnapshot, cards: [] })),
    } as unknown as VoiceCompanionClient;

    const runtime = createTestTeamHubRuntime();
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadPersonalWikiDocument")
      .mockResolvedValue({
        id: "doc-meeting-live-1",
      } as Awaited<
        ReturnType<typeof runtime.client.uploadPersonalWikiDocument>
      >);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RecordingMeetingCoach
              active
              captureId="cap-live-1"
              client={mockCoachClient}
              partialTranscript="Checking mobile timeline..."
              startedAt="2026-12-15T09:00:00.000Z"
              tenantId="tenant-northstar"
              transcriptItems={[
                {
                  id: "line-1",
                  createdAtMs: 1_000,
                  speakerLabel: "Jordan",
                  text: "Let's freeze the API schema by Thursday.",
                },
              ]}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Silent local no-bot badge and speaking cues strip render.
    expect(screen.getByTestId("meeting-companion-source-bar")).toBeVisible();
    expect(
      await screen.findByTestId("meeting-companion-speaking-cues"),
    ).toHaveTextContent("Do mobile clients need a migration window?");

    // Toggle collapsible live transcript drawer.
    expect(
      screen.queryByTestId("meeting-companion-transcript-drawer"),
    ).toBeNull();
    fireEvent.click(screen.getByTestId("meeting-companion-transcript-toggle"));
    const drawer = screen.getByTestId("meeting-companion-transcript-drawer");
    expect(drawer).toHaveTextContent(
      "Let's freeze the API schema by Thursday.",
    );
    expect(drawer).toHaveTextContent("Checking mobile timeline...");

    // One-click generate structured minutes + action card, then create Live Page.
    fireEvent.click(screen.getByTestId("meeting-companion-generate-recap"));
    expect(
      await screen.findByTestId("meeting-companion-recap-card"),
    ).toBeVisible();
    expect(getTenantMeetingCompanionRecaps("tenant-northstar")).toHaveLength(1);

    const createBtn = screen.getByTestId("meeting-recap-create-live-page");
    fireEvent.click(createBtn);
    // Same-tick second click must be blocked by synchronous useRef lock (#1528).
    fireEvent.click(createBtn);
    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalledWith(
        "tenant-northstar",
        expect.objectContaining({ representationFormat: "html" }),
        expect.any(String),
      );
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
  });

  it("localizes generated meeting minutes HTML and Markdown in zh-CN (#1528)", async () => {
    await setLanguage("zh-CN");
    try {
      const recap = buildMeetingCompanionMinutes({
        audioSourceMode: "mic-only",
        captureId: "cap-zh-1",
        coachCards: [],
        endedAt: "2026-12-15T09:30:00.000Z",
        startedAt: "2026-12-15T09:00:00.000Z",
        tenantId: "tenant-northstar",
        transcript: [
          {
            id: "l1",
            speaker: "Jordan",
            text: "- [ ] Ship release before Friday",
            timestampMs: 1_000,
          },
        ],
      });
      const html = buildMeetingMinutesLivePageHtml(recap);
      expect(html).toContain(zhCN.meetingCompanion.livePageActionItemsHeading);
      expect(html).toContain(zhCN.meetingCompanion.livePageKeyPointsHeading);
      expect(html).toContain(zhCN.meetingCompanion.livePageTranscriptHeading);
      expect(html).not.toContain("Action Items");
      expect(html).not.toContain("Full Transcript");
    } finally {
      resetLanguageForTest();
    }
  });
});
