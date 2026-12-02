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
});
