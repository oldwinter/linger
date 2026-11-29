import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router";

import { translate } from "@/i18n/language";

import { MeetingCarryBar } from "./meeting-carry-bar";
import {
  carriedMeetingFromLeave,
  carriedMeetingSnapshot,
  carryMeeting,
  currentMeetingPlaybackSession,
  releaseCarriedMeeting,
} from "./meeting-carry";
import { meetingsMessages as m } from "./meetings.messages";

const source = {
  filename: "recording.m4a",
  href: "/t/tenant-northstar/library/meetings?entry=meeting-1",
  mediaType: "audio/mp4",
  meetingId: "meeting-1",
  playback: {
    dispose: () => undefined,
    url: "/v0/document-versions/audio-version/content",
  },
  title: "Monday standup",
};

afterEach(() => {
  releaseCarriedMeeting();
  vi.restoreAllMocks();
});

function renderBar() {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  carryMeeting(
    carriedMeetingFromLeave(source, { playing: true, rate: 1, seconds: 12 })!,
    currentMeetingPlaybackSession(),
  );
  const router = createMemoryRouter([
    { path: "/", element: <MeetingCarryBar /> },
  ]);
  render(<RouterProvider router={router} />);
}

describe("MeetingCarryBar", () => {
  it("names the meeting that is still playing and links back to it", () => {
    renderBar();
    expect(
      screen.getByRole("region", { name: translate(m.meetingStillPlaying) }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Monday standup" }),
    ).toHaveAttribute("href", source.href);
  });

  it("leaves the recording behind", () => {
    renderBar();
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.leaveRecording) }),
    );
    expect(carriedMeetingSnapshot()).toBeUndefined();
    expect(
      screen.queryByRole("region", { name: translate(m.meetingStillPlaying) }),
    ).toBeNull();
  });
});
