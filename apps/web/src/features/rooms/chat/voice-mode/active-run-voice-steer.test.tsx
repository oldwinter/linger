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
});
