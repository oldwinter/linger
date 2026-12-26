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
  type MessageComposerProps,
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
  initial: Partial<MessageComposerProps> = {},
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
  render(
    <MessageComposer agentWorking {...initial} ref={ref} onSend={onSend} />,
  );
  const editor = screen.getByRole("textbox");
  const type = (value: string, caret = value.length) =>
    fireEvent.change(editor, {
      target: {
        value,
        selectionStart: caret,
        selectionEnd: caret,
      },
    });
  const attach = async (prefix = "") => {
    type(prefix + "@rearview");
    fireEvent.click(await screen.findByTestId("at-rearview-option-" + entry.i));
    await screen.findByTestId(chip);
  };
  const insertBefore = async (text: string, start: number) => {
    for (const query of ["@", "@rear", "@rearview"]) {
      type(
        text.slice(0, start) + query + text.slice(start),
        start + query.length,
      );
    }
    return screen.findByTestId("at-rearview-option-" + entry.i);
  };
  return { ref, onSend, editor, type, attach, insertBefore };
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
  const { onSend, attach } = composer();
  await attach();
  fireEvent.click(screen.getByTestId("composer-expand-writing-button"));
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

const alex = {
  id: "agent-alex",
  tenant_id: "tenant-1",
  kind: "agent" as const,
  display_name: "Alex Chen",
};
const short = { ...alex, id: "agent-short", display_name: "Alex" };
const plan = { token: "@Plan", documentId: "doc-1" };
const review = {
  token: "/review",
  target: alex.id,
  manifestVersion: "1.0.0",
  skillId: "review-1",
};
const catalog = {
  mentionOptions: [alex, short],
  documentOptions: [
    { documentId: plan.documentId, name: "Plan", updatedAt: "" },
  ],
  skillOptions: [
    {
      agent: alex,
      name: "review",
      manifestVersion: review.manifestVersion,
      skillId: review.skillId,
    },
  ],
};

it.each(["@Alex Chen", "/review", "@Plan"] as const)(
  "preserves the selected member, skill and document when a trail is inserted before %s",
  async (token) => {
    const text = "@Alex Chen /review check @Plan and notify @Alex";
    const { editor, onSend, insertBefore } = composer("ready", {
      ...catalog,
      initialValue: text,
      initialMentions: [alex, short],
      initialSkillReferences: [review],
      initialDocumentReferences: [plan],
    });
    const option = await insertBefore(text, text.indexOf(token));
    if (token === "@Plan") fireEvent.keyDown(editor, { key: "Enter" });
    else fireEvent.click(option);
    await screen.findByTestId(chip);
    expect(editor).toHaveValue(text);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    const sent = onSend.mock.calls[0]![0];
    expect(sent.mentions).toEqual([alex, short]);
    expect(sent.skillReferences).toEqual([review]);
    expect(sent.documentReferences).toEqual([plan]);
    expect(sent.body).toContain(entry.i);
  },
);

it("keeps a picked second document attached to its original occurrence", async () => {
  const text = "Literal @Plan linked @Plan";
  const documents = [{ ...plan, occurrence: 1 }];
  const { editor, onSend, insertBefore } = composer("ready", {
    ...catalog,
    initialValue: text,
    initialDocumentReferences: documents,
  });
  fireEvent.click(await insertBefore(text, text.lastIndexOf("@Plan")));
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(onSend.mock.calls[0]![0].documentReferences).toEqual(documents);
});

it.each(["literal", "edited", "deleted", "dismissed"] as const)(
  "does not reattach a %s reference from matching text",
  async (kind) => {
    const text = "@Alex Chen /review check @Plan";
    const { editor, onSend, type, insertBefore } = composer("ready", {
      ...catalog,
      initialValue: text,
      ...(kind === "literal"
        ? {}
        : {
            initialMentions: [alex],
            initialDocumentReferences: [plan],
            initialSkillReferences: [review],
          }),
    });
    await insertBefore(text, 0);
    if (kind === "dismissed") {
      fireEvent.keyDown(editor, { key: "Escape" });
      type("");
      type(text);
      await insertBefore(text, 0);
    } else if (kind !== "literal") {
      // Keep the query open while replacing and retyping the suffix.
      const query = "@rearview";
      const suffix =
        kind === "edited" ? "@Alexandra /approve check @Other" : "";
      type(query + suffix, query.length);
      type(query + text, query.length);
    }
    fireEvent.click(await screen.findByTestId("at-rearview-option-" + entry.i));
    await screen.findByTestId(chip);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    const sent = onSend.mock.calls[0]![0];
    expect(sent.mentions).toEqual([]);
    expect(sent.documentReferences ?? []).toEqual([]);
    expect(sent.skillReferences ?? []).toEqual([]);
  },
);
