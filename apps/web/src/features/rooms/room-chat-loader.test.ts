import { expect, it, vi } from "vitest";
import {
  preloadRoomChat,
  waitForPendingRoomChatPreloads,
} from "./room-chat-loader";

const loads = vi.hoisted(() => {
  const pending = () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { start: vi.fn(() => ready), release };
  };
  return { chat: pending(), composer: pending() };
});

vi.mock("./chat/room-chat", async () => {
  await loads.chat.start();
  return { RoomChat: () => null };
});

vi.mock("./chat/room-chat-composer-section", async () => {
  await loads.composer.start();
  return { RoomChatComposerSection: () => null };
});

it("prefetches the composer with chat without blocking the timeline or leaving pending imports", async () => {
  const route = preloadRoomChat();
  try {
    await vi.waitFor(() => {
      expect(loads.chat.start).toHaveBeenCalledOnce();
      expect(loads.composer.start).toHaveBeenCalledOnce();
    });
    const drained = vi.fn();
    const done = waitForPendingRoomChatPreloads().then(drained);
    loads.chat.release();
    await route;
    expect(drained).not.toHaveBeenCalled();
    loads.composer.release();
    await done;
    expect(drained).toHaveBeenCalledOnce();
  } finally {
    loads.chat.release();
    loads.composer.release();
    await waitForPendingRoomChatPreloads();
  }
});
