import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ActiveRunVoiceDraft } from "./active-run-voice-steer.types";
import { ActiveRunVoiceSteer } from "./active-run-voice-steer";

const draft = {
  body: "Please keep the current run and adjust the next step.",
  composition: {
    body: "Please keep the current run and adjust the next step.",
  },
  materials: [],
} as unknown as ActiveRunVoiceDraft;

describe("ActiveRunVoiceSteer", () => {
  it("previews editable text and marks confirmation as a voice-risk action", () => {
    const onChange = vi.fn();
    const onSend = vi.fn(async () => true);
    render(
      <ActiveRunVoiceSteer
        draft={draft}
        onCancel={vi.fn()}
        onChange={onChange}
        onSend={onSend}
      />,
    );

    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, { target: { value: "Use the smaller batch." } });
    expect(onChange).toHaveBeenCalledWith("Use the smaller batch.");
    expect(
      screen.getByRole("button", { name: "Send correction" }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("cancels without invoking the send callback", () => {
    const onCancel = vi.fn();
    const onSend = vi.fn(async () => true);
    render(
      <ActiveRunVoiceSteer
        draft={draft}
        onCancel={onCancel}
        onChange={vi.fn()}
        onSend={onSend}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Keep as draft" }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends with Cmd/Ctrl+Enter and keeps the draft on a visible failure", async () => {
    const onSend = vi.fn(async () => false);
    render(
      <ActiveRunVoiceSteer
        draft={draft}
        onCancel={vi.fn()}
        onChange={vi.fn()}
        onSend={onSend}
      />,
    );
    fireEvent.keyDown(screen.getByRole("textbox"), {
      key: "Enter",
      ctrlKey: true,
    });
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(screen.getByRole("textbox")).toHaveValue(draft.body);
  });

  it("uses Escape to keep the edited text as a draft", () => {
    const onCancel = vi.fn();
    render(
      <ActiveRunVoiceSteer
        draft={{ ...draft, body: "edited correction" }}
        onCancel={onCancel}
        onChange={vi.fn()}
        onSend={vi.fn(async () => true)}
      />,
    );
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("sends one correction for a same-tick double click and retries after failure", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          calls += 1;
          if (calls === 1) {
            release = () =>
              reject(new TypeError("Cannot read properties of null"));
            return;
          }
          reject(new Error("retry should resolve"));
        }),
    );
    render(
      <ActiveRunVoiceSteer
        draft={draft}
        onCancel={vi.fn()}
        onChange={vi.fn()}
        onSend={onSend}
      />,
    );
    const send = screen.getByRole("button", { name: "Send correction" });
    fireEvent.click(send);
    fireEvent.click(send);
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledOnce());

    release?.();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Correction was not sent. Your draft is still available.",
    );
    expect(alert).not.toHaveTextContent("TypeError");
    expect(alert).not.toHaveTextContent("Cannot read properties of null");
    expect(screen.getByRole("textbox")).toHaveValue(draft.body);

    onSend.mockImplementation(async () => true);
    fireEvent.click(send);
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  });

  it("sends one correction for a rapid Cmd+Enter pair", async () => {
    let release: (() => void) | undefined;
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = () => resolve(true);
        }),
    );
    render(
      <ActiveRunVoiceSteer
        draft={draft}
        onCancel={vi.fn()}
        onChange={vi.fn()}
        onSend={onSend}
      />,
    );
    const editor = screen.getByRole("textbox");
    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    release?.();
    await vi.waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Send correction" }),
      ).toBeEnabled(),
    );
  });

  it("ignores Escape and Cmd+Enter while an IME composition is open", () => {
    const onCancel = vi.fn();
    const onSend = vi.fn(async () => true);
    render(
      <ActiveRunVoiceSteer
        draft={draft}
        onCancel={onCancel}
        onChange={vi.fn()}
        onSend={onSend}
      />,
    );
    const editor = screen.getByRole("textbox");
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true });
    fireEvent.keyDown(editor, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(editor, {
      key: "Enter",
      metaKey: true,
      isComposing: true,
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(editor).toHaveValue(draft.body);
  });
});
