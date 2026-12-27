import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhWritingShard from "@/i18n/locales/lingerx/composer-writing-ux.zh-CN.json";
import {
  InterfaceContext,
  type useInterfaceMode,
} from "../../interface-mode/workspace-context";
import type { RoomComposerDocumentContext } from "../../room-drafts";
import { ChatUxSettingsRow } from "../chat-ux-lingerx/chat-ux-settings-row";
import {
  MessageComposer,
  type MessageComposerHandle,
} from "../message-composer";
import { TEAMHUB_MESSAGE_MAX_LENGTH } from "../use-composer-draft";
import { ComposerFocusSheet } from "./composer-focus-sheet";
import {
  clearSendShortcutPreference,
  DEFAULT_SEND_SHORTCUT_MODE,
  hasSendShortcutPreference,
  readSendShortcutMode,
  SEND_SHORTCUT_STORAGE_KEY,
  toggleSendShortcutMode,
  writeSendShortcutMode,
} from "./send-shortcut-preference";

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("N1 send shortcut preference and composer keyboard semantics", () => {
  afterEach(() => {
    cleanup();
    clearSendShortcutPreference();
    localStorage.clear();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("keeps the writing sheet active after dismissing a reply and pasting a document", async () => {
    const ref = createRef<MessageComposerHandle>();
    const onSend = vi.fn();
    renderWithQuery(
      <MessageComposer
        ref={ref}
        documentOptions={[
          {
            documentId: "document-plan",
            name: "Plan",
            tenantId: "tenant-1",
            updatedAt: "2026-08-08T10:00:00Z",
          },
        ]}
        documentOptionsReady
        initialValue="Review old text today"
        onSend={onSend}
      />,
    );
    act(() => {
      ref.current!.stageQuoteReply({
        authorName: "Alex",
        preview: "Notes",
        quote: "> Notes",
        sourceMessageId: "source",
      });
    });
    const inlineTextarea = screen.getByLabelText("Message Room");
    inlineTextarea.focus();
    fireEvent.keyDown(inlineTextarea, {
      key: "E",
      metaKey: true,
      shiftKey: true,
    });
    const sheet = await screen.findByTestId<HTMLTextAreaElement>(
      "composer-focus-sheet-textarea",
    );
    const dialog = screen.getByTestId("composer-focus-sheet");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Remove quote of/ }),
    );
    expect(sheet).toHaveFocus();
    expect(sheet).toHaveValue("Review old text today");
    expect(sheet.selectionStart).toBe(sheet.value.length);
    sheet.setSelectionRange(7, 15);
    fireEvent.paste(sheet, {
      clipboardData: {
        getData: () =>
          window.location.origin + "/t/tenant-1/documents/document-plan",
      },
    });
    expect(sheet).toHaveFocus();
    expect(sheet).toHaveValue("Review @Plan today");
    expect([sheet.selectionStart, sheet.selectionEnd]).toEqual([12, 12]);
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();
    expect(screen.getByLabelText("Message Room")).toHaveValue(
      "Review @Plan today",
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it("defaults to enter, switches to mod-enter, persists across remount, and updates send button tooltip", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const firstRender = renderWithQuery(
      <div>
        <ChatUxSettingsRow />
        <MessageComposer onSend={onSend} />
      </div>,
    );

    expect(readSendShortcutMode()).toBe(DEFAULT_SEND_SHORTCUT_MODE);
    expect(hasSendShortcutPreference()).toBe(false);

    const textarea = screen.getByRole("textbox", { name: "Message Room" });
    const sendButton = screen.getByTestId("composer-send-button");
    expect(screen.queryByTestId("composer-send-shortcut-toggle")).toBeNull();
    expect(sendButton).toHaveAttribute("title", "Send (Enter)");
    expect(sendButton).toHaveAttribute("aria-keyshortcuts", "Enter");

    // In default "enter" mode, Shift+Enter and Alt+Enter do NOT send.
    fireEvent.change(textarea, { target: { value: "Line 1" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea, { altKey: true, key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    // Plain Enter sends in default "enter" mode.
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toMatchObject({ body: "Line 1" });

    // Switch to mod-enter via Settings row; send button tooltip & shortcut sync immediately.
    const select = screen.getByRole("combobox", { name: "Send shortcut" });
    fireEvent.click(select);
    fireEvent.click(
      await screen.findByRole("option", { name: /\(Enter for new line\)/i }),
    );

    expect(readSendShortcutMode()).toBe("mod-enter");
    expect(hasSendShortcutPreference()).toBe(true);
    expect(localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY)).toBe("mod-enter");
    expect(sendButton.getAttribute("title")).toMatch(
      /^Send \((⌘↵|Ctrl\+Enter)\)$/u,
    );
    expect(sendButton).toHaveAttribute(
      "aria-keyshortcuts",
      "Meta+Enter Control+Enter",
    );

    // In mod-enter mode, plain Enter inserts a newline (0 send calls).
    fireEvent.change(textarea, { target: { value: "Multi-line draft" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea, { altKey: true, key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);

    // Cmd+Enter and Ctrl+Enter both send in mod-enter mode.
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![0]).toMatchObject({
      body: "Multi-line draft",
    });

    fireEvent.change(textarea, { target: { value: "Ctrl send draft" } });
    fireEvent.keyDown(textarea, { ctrlKey: true, key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
    expect(onSend.mock.calls[2]![0]).toMatchObject({
      body: "Ctrl send draft",
    });

    // Persists across remount.
    firstRender.unmount();
    renderWithQuery(<MessageComposer onSend={onSend} />);
    expect(screen.queryByTestId("composer-send-shortcut-toggle")).toBeNull();
    expect(
      screen.getByTestId("composer-send-button").getAttribute("title"),
    ).toMatch(/^Send \((⌘↵|Ctrl\+Enter)\)$/u);
  });

  it("progressively discloses Focus Writing expand button only for multiline or >=120-char drafts while keeping Cmd+Shift+E available", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(<MessageComposer onSend={onSend} />);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });

    // Empty and short single-line drafts keep the resting toolbar serene.
    expect(screen.queryByTestId("composer-send-shortcut-toggle")).toBeNull();
    expect(screen.queryByTestId("composer-expand-writing-button")).toBeNull();

    fireEvent.change(textarea, { target: { value: "Quick question" } });
    expect(screen.queryByTestId("composer-expand-writing-button")).toBeNull();

    // Reaching 120 characters reveals the Focus Writing button.
    fireEvent.change(textarea, { target: { value: "a".repeat(120) } });
    expect(screen.getByTestId("composer-expand-writing-button")).toBeVisible();

    // Dropping back below 120 chars hides it again; a newline reveals it.
    fireEvent.change(textarea, { target: { value: "Line 1" } });
    expect(screen.queryByTestId("composer-expand-writing-button")).toBeNull();

    fireEvent.change(textarea, { target: { value: "Line 1\nLine 2" } });
    expect(screen.getByTestId("composer-expand-writing-button")).toBeVisible();
  });

  it("degrades cleanly in memory when localStorage throws SecurityError including clear fallback", () => {
    const securityError = new DOMException("Storage disabled", "SecurityError");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw securityError;
    });

    expect(readSendShortcutMode()).toBe("enter");
    expect(hasSendShortcutPreference()).toBe(false);

    expect(toggleSendShortcutMode()).toBe("mod-enter");
    expect(readSendShortcutMode()).toBe("mod-enter");
    expect(hasSendShortcutPreference()).toBe(true);

    // Consecutive toggles keep working seamlessly in memory.
    expect(toggleSendShortcutMode()).toBe("enter");
    expect(readSendShortcutMode()).toBe("enter");
    expect(hasSendShortcutPreference()).toBe(false);

    writeSendShortcutMode("mod-enter");
    expect(readSendShortcutMode()).toBe("mod-enter");

    // clearSendShortcutPreference must not throw and must keep memory fallback active.
    clearSendShortcutPreference();
    expect(readSendShortcutMode()).toBe("enter");
    expect(hasSendShortcutPreference()).toBe(false);
  });

  it("never sends during IME composition (isComposing / keyCode 229) in either mode and preserves @ and / picker Enter priority", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onSlashSelect = vi.fn();

    renderWithQuery(
      <MessageComposer
        mentionOptions={[
          {
            display_name: "Alice",
            id: "actor-alice",
            kind: "human",
            tenant_id: "tenant-1",
          },
        ]}
        onSend={onSend}
        slashCommands={[
          {
            command: "/summary",
            description: "Summarize room",
            id: "cmd-summary",
            onSelect: onSlashSelect,
            title: "Summary",
          },
        ]}
      />,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });

    // Test IME guard in both "enter" and "mod-enter" modes.
    for (const mode of ["enter", "mod-enter"] as const) {
      writeSendShortcutMode(mode);
      fireEvent.change(textarea, { target: { value: "nihao" } });
      fireEvent.compositionStart(textarea);
      fireEvent.keyDown(textarea, {
        key: "Enter",
        metaKey: mode === "mod-enter",
      });
      fireEvent.compositionEnd(textarea);

      // Safari post-compositionend keyCode 229 must also never send.
      fireEvent.keyDown(textarea, {
        key: "Enter",
        keyCode: 229,
        metaKey: mode === "mod-enter",
      });
      expect(onSend).not.toHaveBeenCalled();
    }

    // Open @ mention picker -> Enter selects the mention instead of sending.
    writeSendShortcutMode("enter");
    fireEvent.change(textarea, {
      target: { selectionStart: 2, value: "@A" },
    });
    expect(
      await screen.findByRole("listbox", {
        name: "Mention people or documents",
      }),
    ).toBeVisible();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea.value).toContain("@Alice");

    // Open / slash picker -> Enter selects the slash command instead of sending.
    fireEvent.change(textarea, {
      target: { selectionStart: 4, value: "/sum" },
    });
    expect(
      await screen.findByRole("option", { name: /summary/i }),
    ).toBeVisible();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(onSlashSelect).toHaveBeenCalledTimes(1);
  });

  it("renders localized zh-CN copy for SendShortcutSettingsRow and Focus Writing Sheet without English leaks", async () => {
    await setLanguage("zh-CN");
    const onSend = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(
      <div>
        <ChatUxSettingsRow />
        <MessageComposer initialValue={"Line 1\nLine 2"} onSend={onSend} />
      </div>,
    );

    const zh = zhWritingShard.composerWritingUxLingerx;
    expect(screen.getByText(zh.sendShortcutSettingLabel)).toBeVisible();
    const expandButton = screen.getByTestId("composer-expand-writing-button");
    expect(expandButton).toHaveAttribute("aria-label", zh.expandWritingLabel);

    fireEvent.click(expandButton);
    const dialog = await screen.findByTestId("composer-focus-sheet");
    expect(within(dialog).getByText(zh.focusSheetTitle)).toBeVisible();
    expect(
      within(dialog).getByTestId("composer-focus-sheet-collapse"),
    ).toHaveAttribute("aria-label", zh.collapseWritingLabel);
  });
});

describe("N1 Focus Writing Sheet lossless sync, modal A11y, and voice-risk compliance", () => {
  afterEach(() => {
    cleanup();
    clearSendShortcutPreference();
    localStorage.clear();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("syncs draft text, attachments, quote/context chips, and selectionStart/selectionEnd losslessly across expand and collapse", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onRemoveContextMessage = vi.fn();
    const composerRef = createRef<MessageComposerHandle>();
    const contextDoc: RoomComposerDocumentContext = {
      documentId: "doc-1",
      documentVersionId: "ver-1",
      filename: "architecture-spec.md",
      sourceRoomId: "room-1",
      sourceRoomName: "Design Room",
      versionNumber: 3,
    };
    const replyMessage = {
      author: {
        display_name: "Bob",
        id: "actor-bob",
        kind: "human",
        tenant_id: "tenant-1",
      },
      created_at: "2026-12-25T10:00:00Z",
      id: "msg-ctx-1",
      raw_message: "Please include rollout notes in your draft.",
      room_id: "room-1",
      tenant_id: "tenant-1",
    } as unknown as TeamHubMessage;

    renderWithQuery(
      <MessageComposer
        attachmentEnabled
        initialDocumentContexts={[contextDoc]}
        initialValue="Alpha beta gamma"
        onRemoveContextMessage={onRemoveContextMessage}
        onSend={onSend}
        ref={composerRef}
        selectedContextMessages={[replyMessage]}
      />,
    );

    act(() => {
      composerRef.current?.stageQuoteReply({
        authorName: "Claire",
        preview: "Keep the release checklist crisp.",
        quote: "> Keep the release checklist crisp.\n\n",
        sourceMessageId: "msg-quote-1",
      });
      composerRef.current?.addFiles([
        new File(["notes"], "release-notes.txt", { type: "text/plain" }),
      ]);
    });

    const inlineTextarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const expectedInitialBody = inlineTextarea.value;
    expect(expectedInitialBody).toContain("Alpha beta gamma");
    inlineTextarea.focus();
    inlineTextarea.setSelectionRange(6, 10);

    // Open via Cmd+Shift+E while inline composer is focused.
    fireEvent.keyDown(inlineTextarea, {
      key: "E",
      metaKey: true,
      shiftKey: true,
    });

    const dialog = await screen.findByTestId("composer-focus-sheet");
    const sheetTextarea = within(dialog).getByTestId<HTMLTextAreaElement>(
      "composer-focus-sheet-textarea",
    );

    // Draft, selection, counter (tabular-nums), attachments, and chips all sync.
    expect(sheetTextarea.value).toBe(expectedInitialBody);
    expect(sheetTextarea.selectionStart).toBe(6);
    expect(sheetTextarea.selectionEnd).toBe(10);
    expect(document.activeElement).toBe(sheetTextarea);

    const counter = within(dialog).getByTestId(
      "composer-focus-sheet-char-count",
    );
    expect(counter).toHaveClass("tabular-nums");
    const formattedLimit = TEAMHUB_MESSAGE_MAX_LENGTH.toLocaleString("en-US");
    expect(counter).toHaveTextContent(
      `${expectedInitialBody.length} / ${formattedLimit}`,
    );

    expect(
      within(dialog).getByTestId("focus-sheet-document-contexts"),
    ).toHaveTextContent("architecture-spec.md");
    expect(
      within(dialog).getByTestId("focus-sheet-staged-quote"),
    ).toHaveTextContent("Claire");
    expect(
      within(dialog).getByTestId("focus-sheet-reply-context"),
    ).toHaveTextContent("Bob");
    expect(
      within(dialog).getByTestId("focus-sheet-attachments"),
    ).toHaveTextContent("release-notes.txt");

    // Edit long multi-paragraph text and move caret inside the Focus Sheet.
    const edited = "Alpha beta gamma\n\nParagraph two with detailed notes.";
    fireEvent.change(sheetTextarea, {
      target: { selectionEnd: 27, selectionStart: 18, value: edited },
    });
    sheetTextarea.setSelectionRange(18, 27);
    fireEvent.select(sheetTextarea);
    expect(counter).toHaveTextContent(`${edited.length} / ${formattedLimit}`);

    // Escape collapses and restores 100% of text, selection, and focus back to inline composer.
    fireEvent.keyDown(sheetTextarea, { key: "Escape" });
    await flushMicrotasks();

    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();
    expect(inlineTextarea.value).toBe(edited);
    expect(inlineTextarea.selectionStart).toBe(18);
    expect(inlineTextarea.selectionEnd).toBe(27);
    expect(document.activeElement).toBe(inlineTextarea);

    // Re-open via Expand button, edit again, and click Collapse button.
    const expandButton = screen.getByTestId("composer-expand-writing-button");
    expandButton.focus();
    fireEvent.click(expandButton);

    const dialog2 = await screen.findByTestId("composer-focus-sheet");
    const sheetTextarea2 = within(dialog2).getByTestId<HTMLTextAreaElement>(
      "composer-focus-sheet-textarea",
    );
    const edited2 = `${edited}\nFinal check.`;
    fireEvent.change(sheetTextarea2, {
      target: {
        selectionEnd: edited2.length,
        selectionStart: edited2.length,
        value: edited2,
      },
    });
    sheetTextarea2.setSelectionRange(5, 11);
    fireEvent.select(sheetTextarea2);

    fireEvent.click(
      within(dialog2).getByTestId("composer-focus-sheet-collapse"),
    );
    await flushMicrotasks();

    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();
    expect(inlineTextarea.value).toBe(edited2);
    expect(inlineTextarea.selectionStart).toBe(5);
    expect(inlineTextarea.selectionEnd).toBe(11);
    expect(document.activeElement).toBe(expandButton);
  });

  it("blocks Cmd/Ctrl+Shift+E when a foreground [aria-modal='true'] or dialog[open] modal is open", () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(
      <div>
        <div aria-modal="true" data-testid="other-modal" role="dialog">
          Other dialog
        </div>
        <MessageComposer onSend={onSend} />
      </div>,
    );

    const inlineTextarea = screen.getByRole("textbox", {
      name: "Message Room",
    });
    inlineTextarea.focus();
    fireEvent.keyDown(inlineTextarea, {
      key: "E",
      metaKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(inlineTextarea, {
      ctrlKey: true,
      key: "E",
      shiftKey: true,
    });

    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();
  });

  it("enforces complete modal focus trap (including active === dialog Shift+Tab wrap), opener focus restoration, nested defaultPrevented Escape respect, and voice-risk markers", async () => {
    const onClose = vi.fn();
    const onSend = vi.fn();

    // Render an opener button outside the portal so we verify focus restoration.
    const opener = document.createElement("button");
    opener.textContent = "Opener trigger";
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = renderWithQuery(
      <ComposerFocusSheet
        attachmentError={null}
        body="Draft ready to send"
        disabled={false}
        documentContexts={[]}
        initialOpener={opener}
        initialSelection={{ end: 5, start: 5 }}
        maxLength={TEAMHUB_MESSAGE_MAX_LENGTH}
        messageError={null}
        onClose={onClose}
        onDismissQuoteReply={vi.fn()}
        onEditBody={vi.fn()}
        onPaste={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onRemoveDocumentContext={vi.fn()}
        onRetryAttachment={vi.fn()}
        onSend={onSend}
        placeholder="Message this Room"
        selectedContextMessages={[]}
        selectedFiles={[]}
        sendDisabled={false}
        stagedQuoteReply={null}
        submitting={false}
      />,
    );

    const dialog = screen.getByTestId("composer-focus-sheet");
    const collapseButton = within(dialog).getByTestId(
      "composer-focus-sheet-collapse",
    );
    const shortcutToggle = within(dialog).getByTestId(
      "focus-sheet-send-shortcut-toggle",
    );
    const sendButton = within(dialog).getByTestId("composer-focus-sheet-send");

    // Voice-risk compliance:
    // - Collapse carries data-voice-close="" and NO data-voice-risk="never"
    // - Send-shortcut toggle carries NO data-voice-risk="never"
    // - Send button IS a real send action and carries data-voice-risk="never"
    expect(collapseButton).toHaveAttribute("data-voice-close", "");
    expect(collapseButton).not.toHaveAttribute("data-voice-risk");
    expect(shortcutToggle).not.toHaveAttribute("data-voice-risk");
    expect(sendButton).toHaveAttribute("data-voice-risk", "never");

    // Focus trap: active === dialog + Shift+Tab wraps to last focusable (Send button).
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(sendButton);

    // active === dialog + Tab moves to first focusable (Collapse button).
    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(collapseButton);

    // active === first + Shift+Tab wraps to last.
    collapseButton.focus();
    fireEvent.keyDown(collapseButton, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(sendButton);

    // active === last + Tab wraps to first.
    sendButton.focus();
    fireEvent.keyDown(sendButton, { key: "Tab" });
    expect(document.activeElement).toBe(collapseButton);

    // Nested defaultPrevented Escape is respected and does NOT close the sheet.
    const nestedChild = document.createElement("button");
    nestedChild.textContent = "Nested popover trigger";
    nestedChild.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
      }
    });
    dialog.appendChild(nestedChild);
    nestedChild.focus();
    fireEvent.keyDown(nestedChild, {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    expect(onClose).not.toHaveBeenCalled();

    // Regular Escape closes the sheet.
    fireEvent.keyDown(collapseButton, {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Unmount restores focus cleanly to opener via queueMicrotask.
    unmount();
    await flushMicrotasks();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("ensures pure local inline composer controls carry zero inverted data-voice-risk and counter uses tabular-nums", () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const longDraft = "a".repeat(Math.ceil(TEAMHUB_MESSAGE_MAX_LENGTH * 0.92));

    renderWithQuery(
      <MessageComposer initialValue={longDraft} onSend={onSend} />,
    );

    const expandButton = screen.getByTestId("composer-expand-writing-button");
    expect(expandButton).not.toHaveAttribute("data-voice-risk");
    expect(screen.queryByTestId("composer-send-shortcut-toggle")).toBeNull();

    const lengthStatus = screen.getByRole("status");
    expect(lengthStatus).toHaveClass("tabular-nums");
  });

  it("hides contradictory delivery keycaps in mod-enter mode and Everyday mode while keeping Engineering enter mode unchanged", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const engineeringMode = {
      simple: false,
    } as unknown as NonNullable<ReturnType<typeof useInterfaceMode>>;
    const everydayMode = {
      simple: true,
    } as unknown as NonNullable<ReturnType<typeof useInterfaceMode>>;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const renderMode = (
      mode: NonNullable<ReturnType<typeof useInterfaceMode>>,
    ) => (
      <QueryClientProvider client={queryClient}>
        <InterfaceContext value={mode}>
          <MessageComposer agentWorking onSend={onSend} />
        </InterfaceContext>
      </QueryClientProvider>
    );
    const { rerender } = render(renderMode(engineeringMode));

    // Empty composer while agentWorking shows zero Queue/Steer pill.
    expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();

    const textarea = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(textarea, { target: { value: "Follow-up task" } });

    const deliveryToggle = screen.getByTestId("composer-delivery-mode-toggle");

    // Default "enter" mode in Engineering: keycap visible and shortcut-bearing label preserved.
    expect(deliveryToggle.querySelector("kbd")).not.toBeNull();
    expect(deliveryToggle.getAttribute("aria-label")).toMatch(
      /^Switch to Queue \((⌘↵|Ctrl\+↵)\)$/u,
    );
    expect(deliveryToggle.getAttribute("title")).toMatch(
      /^Switch to Queue \((⌘↵|Ctrl\+↵)\)$/u,
    );

    // Everyday mode hides the ⌘↩ keycap even in default "enter" mode.
    rerender(renderMode(everydayMode));
    expect(
      screen.getByTestId("composer-delivery-mode-toggle").querySelector("kbd"),
    ).toBeNull();
    expect(screen.getByTestId("composer-delivery-mode-toggle")).toHaveAttribute(
      "aria-label",
      "Switch to Queue",
    );
    rerender(renderMode(engineeringMode));
    expect(
      screen.getByTestId("composer-delivery-mode-toggle").querySelector("kbd"),
    ).not.toBeNull();

    // Switch to "mod-enter" mode: keycap hidden and shortcut-free aria-label/title used.
    act(() => {
      writeSendShortcutMode("mod-enter");
    });
    expect(deliveryToggle.querySelector("kbd")).toBeNull();
    expect(deliveryToggle).toHaveAttribute("aria-label", "Switch to Queue");
    expect(deliveryToggle).toHaveAttribute("title", "Switch to Queue");

    // Switching delivery mode to Queue keeps keycap hidden in mod-enter mode.
    fireEvent.click(deliveryToggle);
    expect(deliveryToggle).toHaveAttribute("data-delivery-mode", "queue");
    expect(deliveryToggle.querySelector("kbd")).toBeNull();
    expect(deliveryToggle).toHaveAttribute(
      "aria-label",
      "Switch back to Steer",
    );

    // Switching back to "enter" mode restores the ↵ keycap in Queue state.
    act(() => {
      writeSendShortcutMode("enter");
    });
    expect(deliveryToggle.querySelector("kbd")).toHaveTextContent("↵");

    // Localized zh-CN shortcut-free label in mod-enter mode.
    await setLanguage("zh-CN");
    fireEvent.click(deliveryToggle); // back to steer
    act(() => {
      writeSendShortcutMode("mod-enter");
    });
    expect(deliveryToggle.querySelector("kbd")).toBeNull();
    expect(deliveryToggle).toHaveAttribute(
      "aria-label",
      zhWritingShard.composerWritingUxLingerx
        .deliveryModeSwitchToQueueNoShortcut,
    );
  });

  it("clears focusSheetState when composer is disabled so re-enabling never resurrects a stale sheet", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MessageComposer
          disabled={false}
          initialValue={"Line 1\nLine 2"}
          onSend={onSend}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("composer-expand-writing-button"));
    expect(await screen.findByTestId("composer-focus-sheet")).toBeVisible();

    // Brief disconnect / read-only transition closes and resets focusSheetState.
    rerender(
      <QueryClientProvider client={client}>
        <MessageComposer
          disabled
          initialValue={"Line 1\nLine 2"}
          onSend={onSend}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();

    // Re-enabling composer must NOT auto-resurrect the writing sheet.
    rerender(
      <QueryClientProvider client={client}>
        <MessageComposer
          disabled={false}
          initialValue={"Line 1\nLine 2"}
          onSend={onSend}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();

    // Same guarantee across submitLabel / mode toggle transition.
    fireEvent.click(screen.getByTestId("composer-expand-writing-button"));
    expect(await screen.findByTestId("composer-focus-sheet")).toBeVisible();
    rerender(
      <QueryClientProvider client={client}>
        <MessageComposer
          disabled={false}
          initialValue={"Line 1\nLine 2"}
          onSend={onSend}
          submitLabel="Save"
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();
    rerender(
      <QueryClientProvider client={client}>
        <MessageComposer
          disabled={false}
          initialValue={"Line 1\nLine 2"}
          onSend={onSend}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("composer-focus-sheet")).toBeNull();
  });

  it("yields Tab focus and Escape to a higher stacked modal such as Command Palette", () => {
    const onClose = vi.fn();
    const { unmount } = renderWithQuery(
      <ComposerFocusSheet
        attachmentError={null}
        body="Draft under stacked modal"
        disabled={false}
        documentContexts={[]}
        initialOpener={null}
        initialSelection={{ end: 0, start: 0 }}
        maxLength={TEAMHUB_MESSAGE_MAX_LENGTH}
        messageError={null}
        onClose={onClose}
        onDismissQuoteReply={vi.fn()}
        onEditBody={vi.fn()}
        onPaste={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onRemoveDocumentContext={vi.fn()}
        onRetryAttachment={vi.fn()}
        onSend={vi.fn()}
        placeholder="Message this Room"
        selectedContextMessages={[]}
        selectedFiles={[]}
        sendDisabled={false}
        stagedQuoteReply={null}
        submitting={false}
      />,
    );

    // Mount a foreground stacked modal (e.g. Cmd+K Command Palette) after FocusSheet.
    const stackedModal = document.createElement("div");
    stackedModal.setAttribute("role", "dialog");
    stackedModal.setAttribute("aria-modal", "true");
    const stackedButton = document.createElement("button");
    stackedButton.textContent = "Command Palette Item";
    stackedModal.appendChild(stackedButton);
    document.body.appendChild(stackedModal);

    try {
      stackedButton.focus();
      expect(document.activeElement).toBe(stackedButton);

      // FocusSheet must NOT steal Tab focus from the top-most stacked modal.
      fireEvent.keyDown(stackedButton, { bubbles: true, key: "Tab" });
      expect(document.activeElement).toBe(stackedButton);

      // FocusSheet must NOT close on Escape while a higher stacked modal is open.
      fireEvent.keyDown(stackedButton, { bubbles: true, key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();

      // Once the stacked modal closes, Escape closes FocusSheet normally.
      stackedModal.remove();
      fireEvent.keyDown(screen.getByTestId("composer-focus-sheet-textarea"), {
        bubbles: true,
        key: "Escape",
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      stackedModal.remove();
      unmount();
    }
  });
});
