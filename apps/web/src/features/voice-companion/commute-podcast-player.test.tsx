import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BotFmAudioEngine } from "@/features/bot-fm/audio-engine";
import {
  enableBotFm,
  getBotFmState,
  resetBotFmForTest,
  setBotFmAudioEngineLoaderForTest,
} from "@/features/bot-fm/store";

import { CommutePodcastPlayer } from "./commute-podcast-player";
import type { BargeInHandoffPayload, BriefingSessionView } from "./types";

const sampleSession: BriefingSessionView = {
  manifest: {
    id: "brief_101",
    title: "Wednesday Commute Briefing",
    style: "duo",
    generatedBy: "local_llm",
    createdAt: "2026-12-02T07:30:00.000Z",
    totalDurationMs: 180_000,
    targetDurationSec: 240,
    audioFormat: "audio/wav",
    voiceProfiles: {
      hostProfileId: "vp-alex",
      coHostProfileId: "vp-maya",
      anotherMeProfileId: "vp-alex",
    },
    chapters: [
      {
        chapterId: "ch_1",
        index: 0,
        title: "While You Were Away",
        speaker: "Alex Voice",
        speakerRole: "podcast_host",
        voiceProfileId: "vp-alex",
        text: "Core Platform approved the migration plan overnight.",
        startMs: 0,
        endMs: 90_000,
        durationMs: 90_000,
      },
      {
        chapterId: "ch_2",
        index: 1,
        title: "Today's Schedule",
        speaker: "Maya Voice",
        speakerRole: "co_host",
        voiceProfileId: "vp-maya",
        text: "You have Architecture Sync at 10 AM in Room B.",
        startMs: 90_000,
        endMs: 180_000,
        durationMs: 90_000,
      },
    ],
  },
  playback: {
    kind: "paused",
    positionMs: 15_000,
    chapterIndex: 0,
    playbackRate: 1,
    reason: "user_pause",
  },
};

afterEach(() => {
  cleanup();
  resetBotFmForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CommutePodcastPlayer", () => {
  it("keeps chapter identities when a briefing includes malformed entries", () => {
    const { manifest, playback } = sampleSession;
    const chapter = manifest.chapters[1]!;
    const renderPlayer = (chapters: typeof manifest.chapters) => (
      <CommutePodcastPlayer
        onControlPlayback={vi.fn()}
        onGenerateBriefing={vi.fn()}
        session={{ manifest: { ...manifest, chapters }, playback }}
      />
    );
    const { rerender } = render(renderPlayer([null as never]));
    expect(screen.getByText("0 chapters")).toBeVisible();
    rerender(renderPlayer([null as never, 42 as never, chapter]));
    expect(screen.getByText("1 chapters")).toBeVisible();
    expect(screen.getByText(chapter.text)).toBeVisible();
  });

  it("supports solo/duo generation, playback controls, chapter scrubbing, speed, and barge-in handoff", async () => {
    const onGenerateBriefing = vi.fn();
    const handoffPayload: BargeInHandoffPayload = {
      handoffId: "handoff_1",
      briefingId: "brief_101",
      targetVoiceProfileId: "vp-alex",
      interruptedAtMs: 15_000,
      resumePositionMs: 13_000,
      chapterId: "ch_1",
      chapterIndex: 0,
      chapterTitle: "While You Were Away",
      chapterSpeaker: "Alex Voice",
      chapterExcerpt: "Core Platform approved the migration plan overnight.",
      userUtterance: "Tell Sam I will review the latency numbers at noon.",
      createdAtMs: 1_700_000_000_000,
    };
    const onControlPlayback = vi.fn(async (_id, cmd) =>
      cmd.action === "barge_in" ? handoffPayload : undefined,
    );
    const onBargeInHandoff = vi.fn();

    render(
      <CommutePodcastPlayer
        onBargeInHandoff={onBargeInHandoff}
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={onGenerateBriefing}
        session={sampleSession}
      />,
    );

    // Switch to Solo Host and regenerate
    fireEvent.click(screen.getByRole("tab", { name: "Solo Host" }));
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(onGenerateBriefing).toHaveBeenCalledWith("solo");

    // Play & speed control
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
      action: "play",
    });

    fireEvent.click(screen.getByRole("button", { name: "1.5x" }));
    expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
      action: "rate",
      playbackRate: 1.5,
    });

    // Scrubber seek
    const scrubber = screen.getByRole("slider", { name: "Briefing timeline" });
    fireEvent.change(scrubber, { target: { value: "95000" } });
    expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
      action: "seek",
      positionMs: 95_000,
    });

    // Synchronized transcript chapter jump
    fireEvent.click(
      screen.getByText("You have Architecture Sync at 10 AM in Room B."),
    );
    expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
      action: "chapter",
      chapterIndex: 1,
    });

    // Interrupt & Ask Another Me flow
    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    expect(screen.getByTestId("barge-in-handoff-panel")).toBeInTheDocument();

    const askInput = screen.getByLabelText("Ask Another Me");
    fireEvent.change(askInput, {
      target: {
        value: "Tell Sam I will review the latency numbers at noon.",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Another Me" }));

    await waitFor(() => {
      expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
        action: "barge_in",
        utterance: "Tell Sam I will review the latency numbers at noon.",
      });
      expect(onBargeInHandoff).toHaveBeenCalledWith(handoffPayload);
    });
  });

  it("shows empty-state context counts and morning routine action, streams chapter audio with base64 fallback, and handles receipt card with Resume (-2s)", async () => {
    const onScheduleMorningRoutine = vi.fn();
    const { rerender } = render(
      <CommutePodcastPlayer
        contextCounts={{
          awayRecap: 3,
          calendarEvents: 2,
          meetingFollowUps: 4,
          pocketNotes: 1,
          highlights: 2,
        }}
        morningRoutine={{ supported: true, scheduled: false }}
        onControlPlayback={vi.fn()}
        onGenerateBriefing={vi.fn()}
        onScheduleMorningRoutine={onScheduleMorningRoutine}
        session={null}
      />,
    );

    const countsBox = screen.getByTestId("briefing-context-counts");
    expect(countsBox).toHaveTextContent("3 overnight threads");
    expect(countsBox).toHaveTextContent("2 schedule items");
    expect(countsBox).toHaveTextContent("4 follow-ups");
    expect(countsBox).toHaveTextContent("1 Pocket Note");
    expect(countsBox).toHaveTextContent("2 highlights");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      }),
    );
    expect(onScheduleMorningRoutine).toHaveBeenCalledTimes(1);

    // Render active WAV briefing with streaming URL and embedded base64 fallback.
    const onControlPlayback = vi.fn();
    const sessionWithAudio: BriefingSessionView = {
      ...sampleSession,
      manifest: {
        ...sampleSession.manifest,
        chapters: [
          {
            ...sampleSession.manifest.chapters[0]!,
            audioBase64: btoa("RIFF0000WAVE"),
            contentType: "audio/wav",
          },
          sampleSession.manifest.chapters[1]!,
        ],
      },
      playback: {
        kind: "playing",
        positionMs: 12_000,
        chapterIndex: 0,
        playbackRate: 1,
        startedAtMs: 1_700_000_000_000,
      },
    };

    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);

    rerender(
      <CommutePodcastPlayer
        bargeInReceipt={{
          roomId: "room-another-me",
          messageId: "msg-1",
          utterance: "Check latency numbers",
          acknowledgementText: "Noted. Passed that to Another Me.",
          acknowledgementAudioBase64: btoa("RIFF0000WAVE"),
          contentType: "audio/wav",
        }}
        chapterAudioUrl={(id, idx) =>
          `/v1/voice-companion/briefings/${id}/chapters/${idx}/audio`
        }
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        session={sessionWithAudio}
        tenantId="tenant-northstar"
      />,
    );

    const chapterAudio = screen.getByTestId("briefing-chapter-audio");
    expect(chapterAudio.getAttribute("src")).toBe(
      "/v1/voice-companion/briefings/brief_101/chapters/0/audio",
    );

    // Stream error falls back cleanly to decoded audioBase64.
    fireEvent.error(chapterAudio);
    await waitFor(() => {
      const nextSrc = chapterAudio.getAttribute("src") ?? "";
      expect(nextSrc.startsWith("blob:") || nextSrc.startsWith("data:")).toBe(
        true,
      );
    });

    // Receipt card displays acknowledgement, direct link to Another Me room, and Resume (-2s) button.
    const receiptCard = screen.getByTestId("barge-in-receipt-card");
    expect(receiptCard).toHaveTextContent("Noted. Passed that to Another Me.");
    const openChatLink = screen.getByRole("link", {
      name: "Sent to Another Me · Open chat",
    });
    expect(openChatLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-another-me",
    );

    fireEvent.click(screen.getByRole("button", { name: "Resume (-2s)" }));
    expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
      action: "complete_handoff",
      resume: true,
      rewindMs: 2_000,
    });

    pauseSpy.mockRestore();
    playSpy.mockRestore();
  });

  it("handles Push-to-Talk microphone permission denial gracefully and falls back to keyboard input", async () => {
    const getUserMedia = vi.fn().mockRejectedValue(
      Object.assign(new Error("Permission denied"), {
        name: "NotAllowedError",
      }),
    );
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });
    vi.stubGlobal(
      "AudioContext",
      class {
        close = vi.fn().mockResolvedValue(undefined);
      },
    );

    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});

    render(
      <CommutePodcastPlayer
        onControlPlayback={vi.fn()}
        onGenerateBriefing={vi.fn()}
        onTranscribeAudio={vi.fn(async () => "transcribed text")}
        session={sampleSession}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    expect(pauseSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("barge-in-ptt-button"));
    expect(
      await screen.findByText(
        "Microphone permission was denied. Type your question below instead.",
      ),
    ).toBeVisible();
    expect(screen.getByLabelText("Ask Another Me")).toBeVisible();

    pauseSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("captures Push-to-Talk WAV audio, transcribes via local ASR, and submits barge-in handoff", async () => {
    const trackStop = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: trackStop }],
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    const captureState: {
      handler:
        | ((event: {
            inputBuffer: { getChannelData: (idx: number) => Float32Array };
          }) => void)
        | null;
    } = { handler: null };
    class MockRecorderAudioContext {
      sampleRate = 16_000;
      destination = {};
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createScriptProcessor() {
        return {
          set onaudioprocess(
            fn:
              | ((event: {
                  inputBuffer: {
                    getChannelData: (idx: number) => Float32Array;
                  };
                }) => void)
              | null,
          ) {
            captureState.handler = fn;
          },
          get onaudioprocess() {
            return captureState.handler;
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
      }
      close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal("AudioContext", MockRecorderAudioContext);

    const onTranscribeAudio = vi.fn(
      async (_wavBase64: string) => "Draft a quick reply to Sam",
    );
    const onControlPlayback = vi.fn(async () => undefined);
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});

    render(
      <CommutePodcastPlayer
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        onTranscribeAudio={onTranscribeAudio}
        session={sampleSession}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    const pttButton = screen.getByTestId("barge-in-ptt-button");
    fireEvent.click(pttButton);

    await waitFor(() => {
      expect(captureState.handler).not.toBeNull();
    });
    // Emit one PCM audio buffer chunk.
    captureState.handler?.({
      inputBuffer: {
        getChannelData: () => new Float32Array(1_600).fill(0.25),
      },
    });

    // Click again to stop recording, encode WAV, transcribe, and submit barge-in.
    fireEvent.click(pttButton);

    await waitFor(() => {
      expect(onTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
        action: "barge_in",
        utterance: "Draft a quick reply to Sam",
      });
    });
    expect(trackStop).toHaveBeenCalledTimes(1);
    const wavBase64 = onTranscribeAudio.mock.calls[0]?.[0] ?? "";
    expect(atob(wavBase64).startsWith("RIFF")).toBe(true);

    pauseSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("cancels Push-to-Talk capture cleanly without transcribing or sending, and recovers from pointer cancellation or dragging off the button", async () => {
    const trackStop = vi.fn();
    const audioClose = vi.fn().mockResolvedValue(undefined);
    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: trackStop }],
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    const captureState: {
      handler:
        | ((event: {
            inputBuffer: { getChannelData: (idx: number) => Float32Array };
          }) => void)
        | null;
    } = { handler: null };
    class MockRecorderAudioContext {
      sampleRate = 16_000;
      destination = {};
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createScriptProcessor() {
        return {
          set onaudioprocess(
            fn:
              | ((event: {
                  inputBuffer: {
                    getChannelData: (idx: number) => Float32Array;
                  };
                }) => void)
              | null,
          ) {
            captureState.handler = fn;
          },
          get onaudioprocess() {
            return captureState.handler;
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
      }
      close = audioClose;
    }
    vi.stubGlobal("AudioContext", MockRecorderAudioContext);

    const onTranscribeAudio = vi.fn(
      async (_wavBase64: string) => "Send follow-up to Sam",
    );
    const onControlPlayback = vi.fn(async () => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    render(
      <CommutePodcastPlayer
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        onTranscribeAudio={onTranscribeAudio}
        session={sampleSession}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    const pttButton = screen.getByTestId("barge-in-ptt-button");

    // (a) Cancel during recording discards audio with zero transcribe or barge-in calls.
    fireEvent.click(pttButton);
    const cancelButton = await screen.findByTestId(
      "barge-in-ptt-cancel-button",
    );
    expect(cancelButton).toBeVisible();
    captureState.handler?.({
      inputBuffer: {
        getChannelData: () => new Float32Array(800).fill(0.2),
      },
    });
    fireEvent.click(cancelButton);

    await waitFor(() => {
      expect(screen.queryByTestId("barge-in-ptt-cancel-button")).toBeNull();
    });
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(audioClose).toHaveBeenCalledTimes(1);
    expect(onTranscribeAudio).not.toHaveBeenCalled();
    expect(onControlPlayback).not.toHaveBeenCalled();

    // (b) Pointer cancel after pointerDown must NOT swallow the next click on "Stop & send".
    fireEvent.pointerDown(pttButton, { pointerId: 1 });
    await screen.findByTestId("barge-in-ptt-cancel-button");
    fireEvent.pointerCancel(pttButton, { pointerId: 1 });
    fireEvent.click(pttButton);

    await waitFor(() => {
      expect(onTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
        action: "barge_in",
        utterance: "Send follow-up to Sam",
      });
    });

    // (c) Dragging off the button and releasing pointerUp on window must NOT swallow the next click.
    fireEvent.pointerDown(pttButton, { pointerId: 2 });
    await screen.findByTestId("barge-in-ptt-cancel-button");
    fireEvent.pointerUp(window, { pointerId: 2 });
    fireEvent.click(pttButton);

    await waitFor(() => {
      expect(onTranscribeAudio).toHaveBeenCalledTimes(2);
    });
  });

  it("enforces cross-source audio focus mutex between Bot FM, Commute Briefing playback, and Push-to-Talk", async () => {
    const mockEngine: BotFmAudioEngine = {
      start: vi.fn(async () => "playing" as const),
      resume: vi.fn(async () => "playing" as const),
      updateConfig: vi.fn(),
      playEarcon: vi.fn(async () => "playing" as const),
      playVoiceDrop: vi.fn(async () => true),
      stop: vi.fn(),
      getStatus: () => "playing",
    };
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => mockEngine,
    }));

    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

    const onControlPlayback = vi.fn(async () => undefined);

    await enableBotFm();
    expect(getBotFmState().enabled).toBe(true);

    const { rerender } = render(
      <CommutePodcastPlayer
        chapterAudioUrl={(id, idx) =>
          `/v1/voice-companion/briefings/${id}/chapters/${idx}/audio`
        }
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        onTranscribeAudio={vi.fn(async () => "Quick question")}
        session={sampleSession}
      />,
    );

    // Starting briefing playback automatically pauses Bot FM.
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(getBotFmState().enabled).toBe(false);
    expect(mockEngine.stop).toHaveBeenCalledTimes(1);

    // Transition briefing to playing, then explicitly resume Bot FM -> briefing pauses immediately.
    const playingSession: BriefingSessionView = {
      ...sampleSession,
      playback: {
        kind: "playing",
        positionMs: 15_000,
        chapterIndex: 0,
        playbackRate: 1,
        startedAtMs: 1_700_000_000_000,
      },
    };
    rerender(
      <CommutePodcastPlayer
        chapterAudioUrl={(id, idx) =>
          `/v1/voice-companion/briefings/${id}/chapters/${idx}/audio`
        }
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        onTranscribeAudio={vi.fn(async () => "Quick question")}
        session={playingSession}
      />,
    );

    await enableBotFm();
    expect(getBotFmState().enabled).toBe(true);
    expect(pauseSpy).toHaveBeenCalled();
    expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
      action: "pause",
    });

    // Starting PTT microphone recording automatically pauses Bot FM before mic opens.
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(new Error("denied")),
      },
    });
    vi.stubGlobal(
      "AudioContext",
      class {
        close = vi.fn().mockResolvedValue(undefined);
      },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    fireEvent.click(screen.getByTestId("barge-in-ptt-button"));
    expect(getBotFmState().enabled).toBe(false);
    expect(mockEngine.stop).toHaveBeenCalledTimes(2);
  });

  it("applies cross-chapter scrub offset after loadedmetadata, preserves text barge-in draft on error, and surfaces autoplay-blocked prompt", async () => {
    const handoffPayload: BargeInHandoffPayload = {
      handoffId: "handoff_err",
      briefingId: "brief_101",
      targetVoiceProfileId: "vp-alex",
      interruptedAtMs: 15_000,
      resumePositionMs: 13_000,
      chapterId: "ch_1",
      chapterIndex: 0,
      chapterTitle: "While You Were Away",
      chapterSpeaker: "Alex Voice",
      chapterExcerpt: "Core Platform approved the migration plan overnight.",
      userUtterance: "Keep this draft on error",
      createdAtMs: 1_700_000_000_000,
    };
    const onControlPlayback = vi.fn(async (_id, cmd) =>
      cmd.action === "barge_in" ? handoffPayload : undefined,
    );
    const onBargeInHandoff = vi
      .fn()
      .mockRejectedValueOnce(new Error("Another Me temporarily unreachable"));

    const playMock = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockRejectedValueOnce(
        Object.assign(new Error("Autoplay blocked"), {
          name: "NotAllowedError",
        }),
      )
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const { rerender } = render(
      <CommutePodcastPlayer
        chapterAudioUrl={(id, idx) =>
          `/v1/voice-companion/briefings/${id}/chapters/${idx}/audio`
        }
        onBargeInHandoff={onBargeInHandoff}
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        session={sampleSession}
      />,
    );

    // Cross-chapter scrub: currently in chapter 0 (0..90s), scrub to 125_000 (35s into chapter 1).
    const scrubber = screen.getByRole("slider", { name: "Briefing timeline" });
    fireEvent.change(scrubber, { target: { value: "125000" } });
    expect(onControlPlayback).toHaveBeenCalledWith("brief_101", {
      action: "seek",
      positionMs: 125_000,
    });

    // Server updates session to chapter 1 playing; audio hits NotAllowedError autoplay block.
    const chapter1Playing: BriefingSessionView = {
      ...sampleSession,
      playback: {
        kind: "playing",
        positionMs: 125_000,
        chapterIndex: 1,
        playbackRate: 1,
        startedAtMs: 1_700_000_000_000,
      },
    };
    rerender(
      <CommutePodcastPlayer
        chapterAudioUrl={(id, idx) =>
          `/v1/voice-companion/briefings/${id}/chapters/${idx}/audio`
        }
        onBargeInHandoff={onBargeInHandoff}
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        session={chapter1Playing}
      />,
    );

    const chapterAudio = screen.getByTestId<HTMLAudioElement>(
      "briefing-chapter-audio",
    );
    fireEvent.loadedMetadata(chapterAudio);
    expect(chapterAudio.currentTime).toBeCloseTo(35, 2);

    // Autoplay blocked prompt appears and 1-click resume clears it.
    const enableButton = await screen.findByRole("button", {
      name: "Tap to enable companion audio",
    });
    expect(enableButton).toBeVisible();
    fireEvent.click(enableButton);
    await waitFor(() => {
      expect(
        screen.queryByTestId("briefing-autoplay-blocked-prompt"),
      ).toBeNull();
    });
    expect(playMock).toHaveBeenCalledTimes(2);

    // Text barge-in failure preserves draft in the input alongside the error banner.
    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    const askInput = screen.getByLabelText("Ask Another Me");
    fireEvent.change(askInput, {
      target: { value: "Keep this draft on error" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Another Me" }));

    expect(
      await screen.findByText("Another Me temporarily unreachable"),
    ).toBeVisible();
    expect(screen.getByLabelText("Ask Another Me")).toHaveValue(
      "Keep this draft on error",
    );
  });

  it("blocks barge-in Enter during IME composition and prevents duplicate rapid submits", async () => {
    let resolveControl!: () => void;
    const onControlPlayback = vi.fn(
      (_id: string, cmd: { action: string }) =>
        new Promise<undefined>((resolve) => {
          if (cmd.action === "barge_in") {
            resolveControl = () => resolve(undefined);
          } else {
            resolve(undefined);
          }
        }),
    );

    render(
      <CommutePodcastPlayer
        onControlPlayback={onControlPlayback}
        onGenerateBriefing={vi.fn()}
        session={sampleSession}
      />,
    );

    // Speed buttons provide accessible touch targets and wrap cleanly.
    const speedButton = screen.getByRole("button", { name: "1.25x" });
    expect(speedButton.className).toContain("min-h-10");
    expect(speedButton.className).toContain("sm:min-h-9");

    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    const askInput = screen.getByLabelText("Ask Another Me");
    fireEvent.change(askInput, {
      target: { value: "\u5e2e\u6211\u603b\u7ed3\u91cd\u70b9" },
    });

    // IME composition Enter (isComposing: true or keyCode: 229) must NOT submit.
    fireEvent.keyDown(askInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(askInput, { key: "Enter", keyCode: 229 });
    expect(onControlPlayback).not.toHaveBeenCalledWith(
      "brief_101",
      expect.objectContaining({ action: "barge_in" }),
    );

    // Rapid double Enter only dispatches one in-flight barge_in request.
    fireEvent.keyDown(askInput, { key: "Enter" });
    fireEvent.keyDown(askInput, { key: "Enter" });
    const bargeInCalls = onControlPlayback.mock.calls.filter(
      ([, cmd]) => cmd.action === "barge_in",
    );
    expect(bargeInCalls).toHaveLength(1);

    resolveControl();
    await waitFor(() => expect(askInput).toHaveValue(""));
  });
});
