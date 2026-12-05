import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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
});

describe("CommutePodcastPlayer", () => {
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
    expect(countsBox).toHaveTextContent("1 Pocket Notes");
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
});
