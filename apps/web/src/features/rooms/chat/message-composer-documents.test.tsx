import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createTeamHubMessageContent } from "@/features/teamhub/teamhub-message-content";
import { MessageComposer } from "./message-composer";

describe("Composer Document references", () => {
  it.each([
    ["\u8bf7@plan \u770b\u770b", 1],
    ["@plan\uff0c\u770b\u770b", 0],
    ["(@plan)", 1],
    ["email@plan @plan", 11],
    ["@planner /path/@plan @plan @plan", 21],
  ] as const)("preserves the selected Document in %s", (body, index) => {
    const onSend = vi.fn();
    render(
      <MessageComposer
        initialDocumentReferences={[{ documentId: "doc", token: "@plan" }]}
        initialValue={body}
        onSend={onSend}
      />,
    );
    fireEvent.keyDown(screen.getByLabelText("Message Room"), { key: "Enter" });
    expect(onSend).toHaveBeenCalledOnce();
    const content = createTeamHubMessageContent({
      ...onSend.mock.calls[0]![0],
      text: body,
    });
    expect(content.raw_message).toBe(body);
    expect(content.segments).toEqual([
      ...(index ? [{ type: "text", content: body.slice(0, index) }] : []),
      {
        type: "document",
        content: "@plan",
        document_id: "doc",
        presentation: "inline",
      },
      ...(body.slice(index + 5)
        ? [{ type: "text", content: body.slice(index + 5) }]
        : []),
    ]);
  });

  it("binds only the picked occurrence after identical literal text and a reload", () => {
    const onSend = vi.fn();
    const onDraftStateChange = vi.fn();
    const props = {
      documentOptions: [{ documentId: "doc", name: "plan", updatedAt: "" }],
      onDraftStateChange,
      onSend,
    };
    const { unmount } = render(<MessageComposer {...props} />);
    const editor = screen.getByLabelText("Message Room");
    fireEvent.change(editor, {
      target: { value: "@plan @", selectionStart: 7 },
    });
    fireEvent.click(screen.getByRole("tab", { name: "docs" }));
    fireEvent.click(screen.getByRole("option", { name: /plan/ }));
    expect(editor).toHaveValue("@plan @plan ");
    const saved = onDraftStateChange.mock.lastCall![0];
    unmount();
    render(
      <MessageComposer
        {...props}
        initialValue={saved.body}
        initialDocumentReferences={saved.documentReferences}
      />,
    );
    expect(document.querySelectorAll('[data-reference-id="doc"]')).toHaveLength(
      1,
    );
    fireEvent.keyDown(screen.getByLabelText("Message Room"), { key: "Enter" });
    const sent = onSend.mock.calls[0]![0];
    expect(
      createTeamHubMessageContent({ ...sent, text: sent.body }).segments,
    ).toEqual([
      { type: "text", content: "@plan " },
      {
        type: "document",
        presentation: "inline",
        document_id: "doc",
        content: "@plan",
      },
    ]);
  });

  it("keeps both explicit picks when the same Document is picked twice", () => {
    const onSend = vi.fn();
    const doc = { documentId: "doc", name: "plan", updatedAt: "" };
    render(
      <MessageComposer
        documentOptions={[doc]}
        initialDocumentReferences={[{ documentId: "doc", token: "@plan" }]}
        initialValue="@plan "
        onSend={onSend}
      />,
    );
    const editor = screen.getByLabelText("Message Room");
    fireEvent.change(editor, {
      target: { value: "@plan @", selectionStart: 7 },
    });
    fireEvent.click(screen.getByRole("tab", { name: "docs" }));
    fireEvent.click(screen.getByRole("option", { name: /plan/ }));
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSend.mock.calls[0]![0].documentReferences).toEqual([
      { documentId: "doc", token: "@plan" },
      { documentId: "doc", token: "@plan", occurrence: 1 },
    ]);
  });

  it("only restores a deleted pick on native undo, never on retyping a copy", () => {
    const onDraftStateChange = vi.fn();
    const reference = { documentId: "missing", token: "@plan" };
    render(
      <MessageComposer
        initialValue="@plan"
        initialDocumentReferences={[reference]}
        documentOptionsReady
        onDraftStateChange={onDraftStateChange}
        onSend={vi.fn()}
      />,
    );
    const editor = screen.getByLabelText("Message Room");
    fireEvent.input(editor, {
      target: { value: "@plan @plan", selectionStart: 6 },
      inputType: "insertText",
    });
    expect(onDraftStateChange.mock.lastCall![0].documentReferences).toEqual([
      { ...reference, occurrence: 1 },
    ]);
    fireEvent.input(editor, {
      target: { value: "@plan ", selectionStart: 6 },
      inputType: "deleteContentBackward",
    });
    expect(onDraftStateChange.mock.lastCall![0].documentReferences).toEqual([]);
    fireEvent.input(editor, {
      target: { value: "@plan @plan" },
      inputType: "historyUndo",
    });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove @plan" }));
    expect(editor).toHaveValue("@plan ");
    fireEvent.input(editor, {
      target: { value: "@plan @plan" },
      inputType: "insertText",
    });
    expect(onDraftStateChange.mock.lastCall![0].documentReferences).toEqual([]);
  });

  it("retains selected IDs alongside a Skill, a longer token and literal copies", () => {
    const agent = {
      display_name: "Reviewer",
      id: "agent",
      kind: "agent" as const,
      tenant_id: "t",
    };
    const skill = {
      target: agent.id,
      skillId: "skill",
      manifestVersion: "1.0.0",
      token: "/check",
    };
    const body = "@Reviewer /check (@plan_2) @plan @plan @planner";
    const onSend = vi.fn();
    render(
      <MessageComposer
        initialValue={body}
        initialMentions={[agent]}
        initialSkillReferences={[skill]}
        initialDocumentReferences={[
          { token: "@plan", documentId: "first" },
          { token: "@plan_2", documentId: "second" },
        ]}
        onSend={onSend}
      />,
    );
    fireEvent.keyDown(screen.getByLabelText("Message Room"), { key: "Enter" });
    const sent = onSend.mock.calls[0]![0];
    expect(
      createTeamHubMessageContent({ ...sent, text: sent.body }),
    ).toMatchObject({
      raw_message: body,
      segments: [
        { type: "reference", target: "agent" },
        { type: "text", content: " " },
        { type: "skill", skill_id: "skill", target: "agent" },
        { type: "text", content: " (" },
        { type: "document", document_id: "second" },
        { type: "text", content: ") " },
        { type: "document", document_id: "first" },
        { type: "text", content: " @plan @planner" },
      ],
    });
  });

  it("blocks unavailable restored Documents until explicitly removed", () => {
    const onSend = vi.fn();
    render(
      <MessageComposer
        agentOptionsReady
        documentOptionsReady
        initialDocumentReferences={[
          {
            documentId: "document-deleted",
            token: "@Deleted_plan",
          },
        ]}
        initialValue="inspect @Deleted_plan"
        onOpenDocument={vi.fn()}
        onSend={onSend}
      />,
    );
    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");

    expect(
      screen.queryByRole("button", { name: /Open Deleted plan/i }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Remove @Deleted_plan" }),
    );
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith({
      body: "inspect",
      files: [],
      mentions: [],
    });
  });
});
