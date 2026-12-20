import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { RoomUnreadJump, shouldShowRoomUnreadJump } from "./room-unread-jump";

describe("Jump to new messages", () => {
  it.each([
    [
      "the divider is visible",
      { dividerVisible: true, awayFromLatest: true, initialScrollReady: true },
    ],
    [
      "the reader is at the latest message",
      {
        dividerVisible: false,
        awayFromLatest: false,
        initialScrollReady: true,
      },
    ],
    [
      "the initial position is not ready",
      {
        dividerVisible: false,
        awayFromLatest: true,
        initialScrollReady: false,
      },
    ],
  ])("stays hidden when %s", (_, state) => {
    expect(
      shouldShowRoomUnreadJump({
        awayFromLatest: state.awayFromLatest,
        dividerVisible: state.dividerVisible,
        hasUnreadDivider: true,
        initialScrollReady: state.initialScrollReady ?? true,
      }),
    ).toBe(false);
  });

  it("shows only for an off-screen unread divider while away from latest", () => {
    expect(
      shouldShowRoomUnreadJump({
        awayFromLatest: true,
        dividerVisible: false,
        hasUnreadDivider: true,
        initialScrollReady: true,
      }),
    ).toBe(true);
  });

  it("reports the jump and keeps the positioning on its wrapper", () => {
    const onJump = vi.fn();
    render(<RoomUnreadJump onJump={onJump} />);
    const button = screen.getByRole("button", { name: "Jump to new messages" });
    // Button already carries `relative`, so the wrapper owns the absolute spot.
    expect(button).not.toHaveClass("absolute");
    expect(button.parentElement).toHaveClass("absolute");
    fireEvent.click(button);
    expect(onJump).toHaveBeenCalledOnce();
  });
});
