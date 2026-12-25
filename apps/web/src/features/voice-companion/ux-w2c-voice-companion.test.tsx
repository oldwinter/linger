// @vitest-environment jsdom
import { requestUrlText } from "@linger/service-kit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as botFmStore from "@/features/bot-fm/store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxVoiceRadioZh from "@/i18n/locales/lingerx/ux-voice-radio.zh-CN.json";
import * as clipboard from "@/lib/clipboard";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { createVoiceCompanionClient } from "./api";
import { CommutePodcastPlayer } from "./commute-podcast-player";
import { MeetingCompanionRecapCard } from "./meeting-companion-recap-card";
import type { MeetingCompanionRecapRecord } from "./meeting-minutes-builder";
import type {
  BargeInHandoffPayload,
  BriefingSessionView,
  PlaybackCommandRequest,
  VoiceRegistrySnapshot,
} from "./types";
import { VoiceCloneStudio } from "./voice-clone-studio";
import { VoiceCompanionPage } from "./voice-companion-page";

function makeTwoChapterSession(
  id: string,
  kind: "playing" | "paused" = "playing",
): BriefingSessionView {
  return {
    manifest: {
      id,
      title: `Briefing ${id}`,
      style: "duo",
      audioFormat: "audio/wav",
      generatedBy: "local_llm",
      totalDurationMs: 120_000,
      targetDurationSec: 120,
      createdAt: "2026-12-25T07:30:00.000Z",
      voiceProfiles: {
        hostProfileId: null,
        coHostProfileId: null,
        anotherMeProfileId: null,
      },
      chapters: [
        {
          index: 0,
          chapterId: `${id}-ch-0`,
          title: "Chapter One",
          speaker: "Another Me",
          speakerRole: "podcast_host",
          voiceProfileId: null,
          startMs: 0,
          endMs: 60_000,
          durationMs: 60_000,
          text: "First chapter transcript.",
          contentType: "audio/wav",
        },
        {
          index: 1,
          chapterId: `${id}-ch-1`,
          title: "Chapter Two",
          speaker: "Co-Host",
          speakerRole: "co_host",
          voiceProfileId: null,
          startMs: 60_000,
          endMs: 120_000,
          durationMs: 60_000,
          text: "Second chapter transcript.",
          contentType: "audio/wav",
        },
      ],
    },
    playback:
      kind === "playing"
        ? {
            kind: "playing",
            chapterIndex: 0,
            positionMs: 0,
            playbackRate: 1,
            startedAtMs: 1_700_000_000_000,
          }
        : {
            kind: "paused",
            chapterIndex: 0,
            positionMs: 0,
            playbackRate: 1,
            reason: "user_pause",
          },
  };
}

function makeRecap(recapId: string): MeetingCompanionRecapRecord {
  return {
    recapId,
    captureId: `cap-${recapId}`,
    tenantId: "tenant-demo",
    title: `Sync ${recapId}`,
    startedAt: "2026-12-25T09:00:00.000Z",
    endedAt: "2026-12-25T09:20:00.000Z",
    durationMs: 1_200_000,
    audioSourceMode: "mic-and-system",
    participants: ["Alex"],
    keyPoints: [
      {
        id: "kp-1",
        category: "highlight",
        title: "Latency",
        detail: "Stayed under 120ms.",
      },
    ],
    risksAndQuestions: [],
    actionItems: [],
    transcript: [],
    markdown: `# Sync ${recapId}\n\n- Latency under 120ms`,
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Wave 2C Voice Companion UX polish regressions", () => {
  it("exits playing state on <audio onError> without audioBase64 fallback and offers working Retry and Skip controls", async () => {
    const playMock = vi.fn(() => Promise.resolve());
    const pauseMock = vi.fn();
    const loadMock = vi.fn();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(playMock);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pauseMock);
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(loadMock);

    const onControlPlayback = vi.fn();
    const session = makeTwoChapterSession("brief-err-1", "playing");

    render(
      <CommutePodcastPlayer
        chapterAudioUrl={(id, idx) =>
          `/v1/voice-companion/briefings/${id}/chapters/${idx}/audio`
        }
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        session={session}
      />,
    );

    const audio = screen.getByTestId("briefing-chapter-audio");
    fireEvent.error(audio);

    // Exits playing state immediately and asks playback controller to pause.
    expect(onControlPlayback).toHaveBeenCalledWith("brief-err-1", {
      action: "pause",
    });
    expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();

    // Renders danger error feedback with Retry audio and Skip chapter actions.
    const errorBanner = screen.getByTestId("briefing-audio-error-banner");
    expect(errorBanner).toBeVisible();
    expect(screen.getByRole("alert")).toBeVisible();

    const retryBtn = screen.getByTestId("briefing-audio-retry");
    const skipBtn = screen.getByTestId("briefing-audio-skip-chapter");
    expect(retryBtn).toBeVisible();
    expect(skipBtn).toBeVisible();

    // Clicking Retry reloads audio and clears error banner.
    fireEvent.click(retryBtn);
    expect(loadMock).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByTestId("briefing-audio-error-banner")).toBeNull();
    });

    // Re-trigger error and click Skip chapter -> issues next_chapter command.
    fireEvent.error(audio);
    expect(screen.getByTestId("briefing-audio-error-banner")).toBeVisible();
    fireEvent.click(screen.getByTestId("briefing-audio-skip-chapter"));
    expect(onControlPlayback).toHaveBeenCalledWith("brief-err-1", {
      action: "next_chapter",
    });
    expect(screen.queryByTestId("briefing-audio-error-banner")).toBeNull();
  });

  it("resets bargeInReceipt, handoffError, and barge-in draft cleanly across tenantId and briefingId switches", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const sessionA = makeTwoChapterSession("brief-tenant-a", "paused");
    const sessionB = makeTwoChapterSession("brief-tenant-b", "paused");

    // 1. Direct CommutePodcastPlayer prop transition resets draft, open state, and localReceipt.
    const onControlPlayback = vi.fn(
      async (
        _id: string,
        cmd: PlaybackCommandRequest,
      ): Promise<BargeInHandoffPayload | undefined> => {
        if (cmd.action === "barge_in") {
          return {
            handoffId: "ho-local-1",
            briefingId: "brief-tenant-a",
            targetVoiceProfileId: null,
            interruptedAtMs: 0,
            resumePositionMs: 0,
            chapterId: "brief-tenant-a-ch-0",
            chapterIndex: 0,
            chapterTitle: "Chapter One",
            chapterSpeaker: "Another Me",
            chapterExcerpt: "First chapter transcript.",
            userUtterance: cmd.utterance,
            createdAtMs: 1_700_000_000_000,
          };
        }
        return undefined;
      },
    );
    const onBargeInHandoff = vi.fn(async () => ({
      roomId: "room-tenant-a",
      messageId: "msg-a-1",
      utterance: "Check tenant A notes",
      acknowledgementText: "Noted for Tenant A.",
    }));

    const { rerender } = render(
      <MemoryRouter>
        <CommutePodcastPlayer
          onBargeInHandoff={onBargeInHandoff}
          onControlPlayback={onControlPlayback}
          onGenerateBriefing={vi.fn()}
          session={sessionA}
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    fireEvent.change(screen.getByLabelText("Ask Another Me"), {
      target: { value: "Check tenant A notes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Another Me" }));

    const receiptCard = await screen.findByTestId("barge-in-receipt-card");
    expect(receiptCard).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Sent to Another Me · Open chat" }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-tenant-a");

    // Switch tenantId to tenant-b -> Tenant A's receipt & room link must disappear immediately.
    rerender(
      <MemoryRouter>
        <CommutePodcastPlayer
          onBargeInHandoff={onBargeInHandoff}
          onControlPlayback={onControlPlayback}
          onGenerateBriefing={vi.fn()}
          session={sessionB}
          tenantId="tenant-b"
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("barge-in-receipt-card")).toBeNull();
    expect(screen.queryByTestId("barge-in-handoff-panel")).toBeNull();

    // 2. Full VoiceCompanionPage tenant switch clears parent bargeInReceipt so room-tenant-a never leaks into /t/tenant-b/rooms/room-tenant-a.
    cleanup();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/voice-companion/barge-in",
      () =>
        Response.json({
          room_id: "room-only-tenant-a",
          message_id: "msg-a-2",
          acknowledgement_text: "Sent to Tenant A Another Me",
        }),
    );

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname.endsWith("/briefings/latest")) {
        return Response.json({ briefing: sessionA });
      }
      if (url.pathname.endsWith("/playback") && init?.method === "POST") {
        const handoff = {
          handoffId: "ho-1",
          briefingId: sessionA.manifest.id,
          targetVoiceProfileId: null,
          interruptedAtMs: 0,
          resumePositionMs: 0,
          chapterId: "brief-tenant-a-ch-0",
          chapterIndex: 0,
          chapterTitle: "Chapter One",
          chapterSpeaker: "Another Me",
          chapterExcerpt: "First chapter transcript.",
          userUtterance: "Tenant A follow-up",
          createdAtMs: 1_700_000_000_000,
        };
        return Response.json({
          playback: {
            kind: "handed_off",
            chapterIndex: 0,
            positionMs: 0,
            playbackRate: 1,
            handoff,
          },
          handoff,
        });
      }
      if (url.pathname.endsWith("/voices")) {
        return Response.json({
          profiles: [],
          assignments: { another_me: null, podcast_host: null, co_host: null },
        });
      }
      return Response.json({});
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: fetchMock,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function TenantSwitcherHarness() {
      const navigate = useNavigate();
      return (
        <>
          <button
            data-testid="switch-to-tenant-b"
            onClick={() => void navigate("/t/tenant-b/briefing")}
            type="button"
          >
            Switch Tenant
          </button>
          <VoiceCompanionPage client={client} />
        </>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/briefing"]}>
            <Routes>
              <Route
                element={<TenantSwitcherHarness />}
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    fireEvent.change(screen.getByLabelText("Ask Another Me"), {
      target: { value: "Tenant A follow-up" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Another Me" }));

    expect(await screen.findByTestId("barge-in-receipt-card")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Sent to Another Me · Open chat" }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-only-tenant-a");

    fireEvent.click(screen.getByTestId("switch-to-tenant-b"));
    await waitFor(() => {
      expect(screen.queryByTestId("barge-in-receipt-card")).toBeNull();
    });
  });

  it("keeps SegmentedTabs mounted during briefing loading and error so Bot FM and Voice Studio stay interactive", async () => {
    const voicesPayload: VoiceRegistrySnapshot = {
      profiles: [
        {
          id: "vp_ready_1",
          name: "Studio Host",
          role: "another_me",
          referenceAudioPath: "/local/voices/vp_ready_1.wav",
          sampleRateHz: 16_000,
          durationSec: 10,
          qualityScore: 92,
          createdAt: "2026-12-25T08:00:00.000Z",
        },
      ],
      assignments: {
        another_me: "vp_ready_1",
        podcast_host: null,
        co_host: null,
      },
    };

    let rejectBriefing!: (reason?: unknown) => void;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname.endsWith("/briefings/latest")) {
        return await new Promise<Response>((_resolve, reject) => {
          rejectBriefing = reject;
        });
      }
      if (url.pathname.endsWith("/voices")) {
        return Response.json(voicesPayload);
      }
      return Response.json({});
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: fetchMock,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/t/tenant-demo/briefing"]}>
          <Routes>
            <Route
              element={
                <VoiceCompanionPage client={client} scope="loading-ok" />
              }
              path="/t/:tenantId/briefing"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // While briefingQuery.isLoading, top SegmentedTabs MUST remain mounted & clickable!
    expect(screen.getByTestId("briefing-loading-skeleton")).toBeVisible();
    const botFmTab = screen.getByRole("tab", { name: "Bot FM" });
    const studioTab = screen.getByRole("tab", { name: "Voice Studio" });
    expect(botFmTab).toBeVisible();
    expect(studioTab).toBeVisible();

    // Switching to Bot FM works immediately while briefing is still loading.
    fireEvent.click(botFmTab);
    expect(await screen.findByText("Bot FM Three-Track Radio")).toBeVisible();

    // Now fail briefingQuery and switch to Voice Studio: Voice Studio MUST NOT be blocked by briefingErrored!
    await act(async () => {
      rejectBriefing(new Error("Briefing backend offline"));
      await Promise.resolve();
    });

    fireEvent.click(studioTab);
    expect(await screen.findByText("Local Voice Cloning Studio")).toBeVisible();
    expect(screen.getAllByText("Studio Host").length).toBeGreaterThanOrEqual(1);

    // Switching back to Commute Briefing shows briefing's own error without hiding tabs.
    fireEvent.click(screen.getByRole("tab", { name: "Commute Briefing" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Bot FM" })).toBeVisible();
  });

  it("pauses Bot FM, resumes AudioContext, and routes mic through zero-gain tap in VoiceCloneStudio", async () => {
    const pauseBotFmSpy = vi
      .spyOn(botFmStore, "pauseBotFmForExclusiveAudio")
      .mockImplementation(() => true);

    const trackStop = vi.fn();
    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: trackStop }],
    }));
    const resumeMock = vi.fn(async () => undefined);
    const closeMock = vi.fn(async () => undefined);
    const sourceConnect = vi.fn();
    const sourceDisconnect = vi.fn();
    const processorConnect = vi.fn();
    const processorDisconnect = vi.fn();
    const gainConnect = vi.fn();
    const gainDisconnect = vi.fn();
    const gainNode = {
      gain: { value: 1 },
      connect: gainConnect,
      disconnect: gainDisconnect,
    };
    const destination = { id: "audio-destination" };

    defineGlobalProperty(navigator, "mediaDevices", {
      value: { getUserMedia },
    });
    vi.stubGlobal(
      "AudioContext",
      class MockAudioContext {
        sampleRate = 16_000;
        destination = destination;
        resume = resumeMock;
        close = closeMock;
        createMediaStreamSource = vi.fn(() => ({
          connect: sourceConnect,
          disconnect: sourceDisconnect,
        }));
        createScriptProcessor = vi.fn(() => ({
          onaudioprocess: null,
          connect: processorConnect,
          disconnect: processorDisconnect,
        }));
        createGain = vi.fn(() => gainNode);
      },
    );

    const { unmount } = render(
      <VoiceCloneStudio
        assignments={{ another_me: null, podcast_host: null, co_host: null }}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={vi.fn()}
        profiles={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Record 10s clip" }));

    await waitFor(() => {
      expect(resumeMock).toHaveBeenCalledTimes(1);
    });
    expect(pauseBotFmSpy).toHaveBeenCalledTimes(1);
    expect(gainNode.gain.value).toBe(0);
    expect(processorConnect).toHaveBeenCalledWith(gainNode);
    expect(gainConnect).toHaveBeenCalledWith(destination);

    unmount();
    expect(gainDisconnect).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
  });

  it("shows clipboard failure feedback, clears timer on unmount, resets error across recaps, and removes inverted voice-risk markers on MeetingCompanionRecapCard", async () => {
    vi.useFakeTimers();
    const writeSpy = vi
      .spyOn(clipboard, "writeClipboardText")
      .mockRejectedValueOnce(new Error("Permission denied"))
      .mockResolvedValueOnce(undefined);

    const { rerender, unmount } = render(
      <MemoryRouter>
        <MeetingCompanionRecapCard recap={makeRecap("recap-1")} />
      </MemoryRouter>,
    );

    const copyButton = screen.getByRole("button", { name: "Copy Markdown" });
    const downloadButton = screen.getByRole("button", {
      name: "Download Live Page",
    });
    expect(copyButton).not.toHaveAttribute("data-voice-risk");
    expect(downloadButton).not.toHaveAttribute("data-voice-risk");

    // 1. Clipboard rejection surfaces user-visible alert.
    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Could not copy to clipboard/i,
    );

    // 2. Switching recap resets stale pageError cleanly.
    rerender(
      <MemoryRouter>
        <MeetingCompanionRecapCard recap={makeRecap("recap-2")} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("alert")).toBeNull();

    // 3. Successful copy starts timer, and unmounting cleans it up with zero pending timers.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
      await Promise.resolve();
    });
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renders zh-CN localized capture mode in meeting minutes markdown", async () => {
    await setLanguage("zh-CN");
    const { buildMeetingCompanionMinutes } =
      await import("./meeting-minutes-builder");
    const recap = buildMeetingCompanionMinutes({
      audioSourceMode: "mic-and-system",
      captureId: "cap-zh-mode",
      coachCards: [],
      endedAt: "2026-12-25T09:20:00.000Z",
      startedAt: "2026-12-25T09:00:00.000Z",
      tenantId: "tenant-demo",
      transcript: [],
    });
    expect(recap.markdown).not.toContain("mic-and-system");
    expect(recap.markdown).toContain(
      uxVoiceRadioZh.voiceCompanionUxLingerx.captureModeMicAndSystem,
    );
  });
});
