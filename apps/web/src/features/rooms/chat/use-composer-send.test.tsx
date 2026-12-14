import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageComposer } from "./message-composer";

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
});
