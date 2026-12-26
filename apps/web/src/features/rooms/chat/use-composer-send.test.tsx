import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { stageRearviewEntryForChat } from "@/features/rearview-lingerx/rearview-handoff";
import { MessageComposer } from "./message-composer";
import { TEAMHUB_MESSAGE_MAX_LENGTH } from "./use-composer-draft";

afterEach(cleanup);

describe("useComposerSend synchronous lock", () => {
  it("blocks same-frame double-submit and releases the lock after settlement (#1308)", async () => {
    let resolveFirst!: () => void;
    const onSend = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);

    render(<MessageComposer initialValue="Hello once" onSend={onSend} />);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const sendButton = screen.getByRole("button", { name: "Send message" });

    // Rapid synchronous clicks and Enter in the same tick before React re-renders.
    fireEvent.click(sendButton);
    fireEvent.click(sendButton);
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });

    await waitFor(() => expect(editor).toHaveValue(""));

    // Lock is released once the first send settles, allowing subsequent sends.
    fireEvent.change(editor, { target: { value: "Second message" } });
    fireEvent.click(sendButton);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  });

  it("rejects sends when appending attached Rearview public trail exceeds TEAMHUB_MESSAGE_MAX_LENGTH", async () => {
    const onSend = vi.fn();
    stageRearviewEntryForChat({
      i: "rv_len12345",
      t: "2026-12-26T09:12Z",
      c: "turn>read!>provider",
      m: "!",
      x: { roomId: "room-private-len" },
    });

    const nearLimitBody = "a".repeat(TEAMHUB_MESSAGE_MAX_LENGTH - 10);
    render(<MessageComposer initialValue={nearLimitBody} onSend={onSend} />);

    const sendButton = screen.getByRole("button", { name: "Send message" });
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(onSend).not.toHaveBeenCalled();
  });
});
