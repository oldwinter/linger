import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MessageComposer } from "../message-composer";
import { TEAMHUB_MESSAGE_MAX_LENGTH } from "../use-composer-draft";

const agent = {
  display_name: "Robin",
  id: "robin",
  kind: "agent" as const,
  tenant_id: "demo",
};
const skill = {
  agent,
  description: "Summarize notes",
  name: "Digest",
  manifestVersion: "1",
  skillId: "digest",
};
const command = {
  command: "/skills",
  title: "Manage Skills",
  description: "Browse Skills",
  id: "skills",
  onSelect: vi.fn(),
};

function change(value: string, cursor = value.length) {
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(editor, {
    target: { value, selectionStart: cursor, selectionEnd: cursor },
  });
  return editor;
}

async function openTemplates() {
  fireEvent.click(await screen.findByRole("button", { name: "Templates" }));
  return screen.findByRole("button", { name: "Write an email" });
}

describe("Chat fill-in templates", () => {
  it("edits only the active Skill query, keeping the attachment and selecting the first blank including its brackets", async () => {
    const onSend = vi.fn();
    const onSkillSelected = vi.fn();
    const onDraftStateChange = vi.fn();
    render(
      <MessageComposer
        attachmentEnabled
        directAgent={agent}
        skillOptions={[skill]}
        onSend={onSend}
        onSkillSelected={onSkillSelected}
        onDraftStateChange={onDraftStateChange}
      />,
    );
    const file = new File(["notes"], "agenda.txt", { type: "text/plain" });
    fireEvent.change(screen.getByLabelText("Choose message attachments"), {
      target: { files: [file] },
    });
    const prefix = "Earlier /di\n  ";
    const editor = change(prefix + "/dig  later", prefix.length + 4);
    fireEvent.click(await openTemplates());
    const body =
      prefix +
      "Draft an email to \u3010recipient\u3011 about \u3010topic\u3011.  later";
    expect(editor).toHaveValue(body);
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe(
      "\u3010recipient\u3011",
    );
    expect(editor).toHaveFocus();
    expect(onDraftStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ body, skillReferences: [] }),
    );
    expect(
      screen.getByRole("button", { name: "Remove agenda.txt" }),
    ).toBeVisible();
    expect(onSend).not.toHaveBeenCalled();
    expect(onSkillSelected).not.toHaveBeenCalled();
  });

  it("keeps Room commands first with no Skills, returns on Escape and leaves Enter to the selected command", async () => {
    render(<MessageComposer slashCommands={[command]} onSend={vi.fn()} />);
    const editor = change("/");
    editor.focus();
    fireEvent.click(await screen.findByRole("button", { name: "Templates" }));
    expect(editor).not.toHaveFocus();
    const first = await screen.findByRole("button", { name: "Write an email" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    const second = screen.getByRole("button", { name: "Make a checklist" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "Escape" });
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue("/");
    expect(screen.getByRole("option")).toHaveAttribute("aria-selected", "true");
    expect(command.onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(command.onSelect).toHaveBeenCalledWith("");
  });

  it("offers templates alone on a bare slash, never inside paths or on a stale caret", async () => {
    const send = vi.fn();
    render(<MessageComposer onSend={send} />);
    change("https://");
    expect(screen.queryByRole("button", { name: "Templates" })).toBeNull();
    const editor = change("Plan: /");
    const first = await openTemplates();
    editor.setSelectionRange(0, 0);
    fireEvent.click(first);
    expect(editor).toHaveValue("Plan: /");
    change("Plan:  /");
    await openTemplates();
    fireEvent.click(screen.getByRole("button", { name: "Make a checklist" }));
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe(
      "\u3010notes\u3011",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("defers to composition and clears the open menu across draft scopes", async () => {
    const send = vi.fn();
    const props = { onSend: send, skillOptions: [skill], directAgent: agent };
    const scope = { accountId: "test", roomId: "one", tenantId: "demo" };
    const { rerender } = render(
      <MessageComposer {...props} historyScope={scope} />,
    );
    const editor = change("/");
    const trigger = await screen.findByRole("button", { name: "Templates" });
    fireEvent.compositionStart(editor);
    fireEvent.click(trigger);
    expect(trigger).toBeVisible();
    fireEvent.compositionEnd(editor);
    fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 });
    expect(editor).toHaveValue("/");
    const first = await openTemplates();
    expect(editor).not.toHaveAttribute("aria-activedescendant");
    fireEvent.keyDown(first, { key: "ArrowDown", isComposing: true });
    expect(first).toHaveFocus();
    rerender(
      <MessageComposer
        {...props}
        historyScope={{ ...scope, threadId: "other" }}
        initialValue="Other draft"
      />,
    );
    expect(screen.queryByRole("button", { name: "Templates" })).toBeNull();
    expect(first).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("Other draft");
    expect(send).not.toHaveBeenCalled();
  });

  it("never truncates a template or the suffix at the message limit", async () => {
    render(<MessageComposer onSend={vi.fn()} />);
    const value = "/" + " ".repeat(TEAMHUB_MESSAGE_MAX_LENGTH - 1);
    const editor = change(value, 1);
    expect(await openTemplates()).toBeDisabled();
    expect(editor).toHaveValue(value);
  });
});
