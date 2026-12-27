import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";

import {
  MessageComposer,
  type MessageComposerHandle,
} from "@/features/rooms/chat/message-composer";
import {
  clearSendShortcutPreference,
  writeSendShortcutMode,
} from "@/features/rooms/chat/composer-writing-ux-lingerx/send-shortcut-preference";

const entry = {
  i: "rv_demo1234",
  c: "turn>read",
  t: "2026-12-26T10:00Z",
  m: "!",
  x: { roomId: "local-source" },
};
const chip = "rearview-composer-chip-" + entry.i;
const remove = "rearview-composer-chip-remove-" + entry.i;

afterEach(() => {
  vi.unstubAllGlobals();
  clearSendShortcutPreference();
});

function composer(
  state: "ready" | "empty" | "loading" | "unavailable" = "ready",
) {
  const noop = vi.fn();
  vi.stubGlobal(
    "lingerDesktop",
    state === "unavailable"
      ? undefined
      : {
          rearview: {
            entries: async () =>
              state === "loading"
                ? new Promise(() => {})
                : state === "empty"
                  ? []
                  : [entry],
            entry: noop,
            status: noop,
            freeze: noop,
            stats: noop,
            ack: noop,
            openSnapshotsFolder: noop,
          },
        },
  );
  const ref = createRef<MessageComposerHandle>();
  const onSend = vi.fn().mockReturnValue(false);
  render(<MessageComposer agentWorking ref={ref} onSend={onSend} />);
  const editor = screen.getByRole("textbox");
  const type = (value: string) =>
    fireEvent.change(editor, {
      target: {
        value,
        selectionStart: value.length,
        selectionEnd: value.length,
      },
    });
  const attach = async (prefix = "") => {
    type(prefix + "@rearview");
    fireEvent.click(await screen.findByTestId("at-rearview-option-" + entry.i));
    await screen.findByTestId(chip);
  };
  return { ref, onSend, editor, type, attach };
}

it.each(["empty", "loading", "unavailable"] as const)(
  "keeps send and queue shortcuts in an open %s Rearview picker",
  async (state) => {
    const { editor, onSend, type } = composer(state);
    type("Review @rearview");
    const picker = await screen.findByTestId("at-rearview-picker-section");
    expect(within(picker).getByRole("status")).toBeVisible();
    for (const ctrlKey of [false, true]) {
      expect(fireEvent.keyDown(editor, { key: "Enter", ctrlKey })).toBe(false);
      expect(onSend).not.toHaveBeenCalled();
    }
    expect(fireEvent.keyDown(editor, { key: "Enter", shiftKey: true })).toBe(
      true,
    );
    fireEvent.keyDown(editor, { key: "Escape" });
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0]).toMatchObject({
      deliveryMode: "queue",
      body: "Review @rearview",
    });
  },
);

it("protects a pending lookup under Mod+Enter without swallowing a plain newline", async () => {
  writeSendShortcutMode("mod-enter");
  const { editor, onSend, type } = composer("loading");
  type("@rearview");
  await screen.findByTestId("at-rearview-picker-section");
  expect(fireEvent.keyDown(editor, { key: "Enter" })).toBe(true);
  fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(editor, { key: "Escape" });
  fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
  expect(onSend).toHaveBeenCalledTimes(1);
});

it("clears attached trails with the draft before the next message", async () => {
  const { ref, onSend, editor, attach, type } = composer();
  await attach("First ");
  act(() => ref.current!.clearDraft());
  type("Next draft");
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(onSend.mock.calls[0]![0].body).toBe("Next draft");
  expect(screen.queryByTestId(chip)).toBeNull();
});

it("returns focus to the inline editor and preserves a multiline draft on removal", async () => {
  const { editor, attach } = composer();
  const body = "Review\n\n    code\n";
  await attach(body);
  const button = screen.getByTestId(remove);
  button.focus();
  fireEvent.click(button);
  expect(editor).toHaveFocus();
  expect(editor).toHaveValue(body);
});

it("shows the only attached trail in focus writing and disables empty sending after removal", async () => {
  const { editor: inlineEditor, onSend, attach } = composer();
  await attach();
  expect(screen.queryByTestId("composer-expand-writing-button")).toBeNull();
  inlineEditor.focus();
  fireEvent.keyDown(inlineEditor, {
    key: "E",
    metaKey: true,
    shiftKey: true,
  });
  const sheet = within(await screen.findByTestId("composer-focus-sheet"));
  const editor = sheet.getByTestId("composer-focus-sheet-textarea");
  const send = sheet.getByTestId("composer-focus-sheet-send");
  expect(sheet.getByTestId(chip)).toBeVisible();
  expect(send).toBeEnabled();
  const button = sheet.getByTestId(remove);
  button.focus();
  fireEvent.click(button);
  expect(editor).toHaveFocus();
  expect(send).toBeDisabled();
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.change(editor, { target: { value: "Only the visible draft" } });
  fireEvent.click(send);
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0]![0].body).toBe("Only the visible draft");
});
