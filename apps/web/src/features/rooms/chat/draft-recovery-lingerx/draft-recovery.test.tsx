import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setClipboardWriterForTest } from "@/lib/clipboard";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  clearRoomDrafts,
  readRoomComposerDraft,
  readRoomComposerDraftMeta,
  writeRoomComposerDraft,
  type RoomComposerDocumentContext,
  type RoomDraftScope,
} from "../../room-drafts";
import {
  MessageComposer,
  type MessageComposerHandle,
} from "../message-composer";
import {
  clearAllDraftRecoverySnapshots,
  draftRecoveryScopeKey,
  getDiscardedDraft,
} from "./draft-recovery-store";

const roomA: RoomDraftScope = {
  accountId: "acc-1",
  roomId: "room-a",
  tenantId: "tenant-1",
};

const roomB: RoomDraftScope = {
  accountId: "acc-1",
  roomId: "room-b",
  tenantId: "tenant-1",
};

const threadA: RoomDraftScope = {
  ...roomA,
  threadId: "thread-1",
};

const codexActor = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

const docContext: RoomComposerDocumentContext = {
  documentId: "doc-1",
  documentVersionId: "ver-1",
  filename: "architecture.md",
  sourceRoomId: "room-a",
  sourceRoomName: "Design Room",
  versionNumber: 2,
};

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("K5 Pillar 2: Draft recovery loop (D1-D3)", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createMemoryStorage(),
    });
    clearAllDraftRecoverySnapshots();
    clearRoomDrafts();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setClipboardWriterForTest(null);
    clearAllDraftRecoverySnapshots();
    clearRoomDrafts();
  });

  it("keeps DraftRecoveryStrip unmounted and toolbar untouched during normal idle typing", () => {
    const { container } = render(
      <StrictMode>
        <MessageComposer
          attachmentEnabled
          historyScope={roomA}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );

    const editor = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(editor, {
      target: { selectionStart: 25, value: "Normal daily message draft" },
    });

    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();
    expect(
      container.querySelector(".message-composer-toolbar"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Attach file" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Send message" }),
    ).toBeInTheDocument();
  });

  it("supports lossless undo after clearDraft, replaceBody, and bulk deletion (but not send-clear), and auto-dismisses on typing or 15s timeout", async () => {
    const longDraft =
      "@Codex /review inspect @Spec_doc before we finalize the release milestone summary";
    const composerRef = createRef<MessageComposerHandle>();
    const onDraftStateChange = vi.fn();

    render(
      <StrictMode>
        <MessageComposer
          documentOptions={[
            {
              documentId: "doc-spec",
              name: "Spec_doc",
              updatedAt: "2026-12-27T10:00:00Z",
            },
          ]}
          historyScope={roomA}
          initialDocumentContexts={[docContext]}
          initialDocumentReferences={[
            { documentId: "doc-spec", token: "@Spec_doc" },
          ]}
          initialMentions={[codexActor]}
          initialSkillReferences={[
            {
              manifestVersion: "1.0.0",
              skillId: "skill-review",
              target: codexActor.id,
              token: "/review",
            },
          ]}
          initialValue={longDraft}
          mentionOptions={[codexActor]}
          onDraftStateChange={onDraftStateChange}
          onSend={vi.fn(() => true)}
          ref={composerRef}
          skillOptions={[
            {
              agent: codexActor,
              manifestVersion: "1.0.0",
              name: "review",
              skillId: "skill-review",
              structured: true,
            },
          ]}
        />
      </StrictMode>,
    );

    act(() => {
      composerRef.current?.clearDraft();
    });
    const undoBtn = await screen.findByTestId("draft-recovery-undo-btn");
    expect(undoBtn).not.toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(undoBtn);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    expect(editor.value).toBe(longDraft);
    expect(document.activeElement).toBe(editor);
    expect(editor.selectionStart).toBe(longDraft.length);
    const lastDraftCall = onDraftStateChange.mock.calls.at(-1)?.[0];
    expect(lastDraftCall).toMatchObject({
      body: longDraft,
      documentContexts: [docContext],
      documentReferences: [{ documentId: "doc-spec", token: "@Spec_doc" }],
      mentions: [codexActor],
      skillReferences: [
        {
          manifestVersion: "1.0.0",
          skillId: "skill-review",
          target: codexActor.id,
          token: "/review",
        },
      ],
    });

    act(() => {
      composerRef.current?.replaceBody("Quick follow-up");
    });
    expect(editor.value).toBe("Quick follow-up");
    const undoReplaced = await screen.findByTestId("draft-recovery-undo-btn");
    fireEvent.click(undoReplaced);
    expect(editor.value).toBe(longDraft);

    fireEvent.change(editor, {
      target: { selectionStart: 0, value: "" },
    });
    await screen.findByTestId("draft-recovery-undo-btn");

    fireEvent.change(editor, {
      target: { selectionStart: 5, value: "Fresh" },
    });
    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();

    fireEvent.change(editor, {
      target: { selectionStart: longDraft.length, value: longDraft },
    });
    await act(async () => {
      await composerRef.current?.submitDraft?.();
    });
    expect(editor.value).toBe("");
    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();

    vi.useFakeTimers();
    fireEvent.change(editor, {
      target: { selectionStart: longDraft.length, value: longDraft },
    });
    act(() => {
      composerRef.current?.clearDraft();
    });
    expect(getDiscardedDraft(draftRecoveryScopeKey(roomA))).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(getDiscardedDraft(draftRecoveryScopeKey(roomA))).toBeNull();
    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();
  });

  it("shows cross-reload restored draft banner with data-voice-risk='never' Clear that chains into Undo", async () => {
    const staleDraft =
      "Detailed release readiness draft saved earlier before the browser tab reloaded across sessions and needs confirmation.";
    writeRoomComposerDraft(roomA, {
      body: staleDraft,
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });
    const key = "linger.room-composer-draft:acc-1:tenant-1:room-a";
    const parsed = JSON.parse(window.localStorage.getItem(key)!) as Record<
      string,
      unknown
    >;
    parsed.savedAt = Date.now() - 30_000;
    window.localStorage.setItem(key, JSON.stringify(parsed));

    render(
      <StrictMode>
        <MessageComposer
          historyScope={roomA}
          initialValue={staleDraft}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );

    const clearBtn = await screen.findByTestId("draft-recovery-clear-btn");
    expect(clearBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(clearBtn);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    expect(editor.value).toBe("");
    const undoBtn = await screen.findByTestId("draft-recovery-undo-btn");
    fireEvent.click(undoBtn);
    expect(editor.value).toBe(staleDraft);
  });

  it("surfaces memory_only alert with clipboard backup action when browser storage quota is exhausted", async () => {
    const copiedValues: string[] = [];
    setClipboardWriterForTest(async (value) => {
      copiedValues.push(value);
    });
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    const draftText = "Important unsaved draft when browser storage is full";
    render(
      <StrictMode>
        <MessageComposer
          historyScope={roomA}
          onDraftStateChange={(next) => {
            writeRoomComposerDraft(roomA, next);
          }}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );

    const editor = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(editor, {
      target: { selectionStart: draftText.length, value: draftText },
    });

    expect(readRoomComposerDraftMeta(roomA).persistenceState).toBe(
      "memory_only",
    );
    const strip = await screen.findByTestId("draft-recovery-strip");
    expect(strip).toHaveAttribute("role", "alert");
    const copyBtn = screen.getByTestId("draft-recovery-copy-backup");
    expect(copyBtn).not.toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copiedValues).toEqual([draftText]);
    });
  });

  it("never renders a storage-full alert for intentional memoryOnly scopes or SecurityError, and alerts on real quota variants (P1-2)", async () => {
    const privateRoom: RoomDraftScope = {
      ...roomA,
      memoryOnly: true,
      roomId: "room-private-btw",
    };

    const { rerender } = render(
      <StrictMode>
        <MessageComposer
          historyScope={privateRoom}
          onDraftStateChange={(next) => {
            writeRoomComposerDraft(privateRoom, next);
          }}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );

    const editor = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(editor, {
      target: {
        selectionStart: 38,
        value: "Private BTW draft must stay quiet here",
      },
    });
    expect(readRoomComposerDraft(privateRoom).body).toBe(
      "Private BTW draft must stay quiet here",
    );
    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const setItemSpy = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Storage blocked", "SecurityError");
      });

    rerender(
      <StrictMode>
        <MessageComposer
          historyScope={roomB}
          key="security-error-room"
          onDraftStateChange={(next) => {
            writeRoomComposerDraft(roomB, next);
          }}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );
    const securityEditor = screen.getByRole("textbox", {
      name: "Message Room",
    });
    fireEvent.change(securityEditor, {
      target: {
        selectionStart: 36,
        value: "Draft while storage throws Security!",
      },
    });
    expect(readRoomComposerDraft(roomB).body).toBe(
      "Draft while storage throws Security!",
    );
    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    setItemSpy.mockImplementation(() => {
      throw new DOMException("Quota reached", "NS_ERROR_DOM_QUOTA_REACHED");
    });
    const ffScope: RoomDraftScope = { ...roomA, roomId: "room-ff-quota" };
    rerender(
      <StrictMode>
        <MessageComposer
          historyScope={ffScope}
          key="firefox-quota-room"
          onDraftStateChange={(next) => {
            writeRoomComposerDraft(ffScope, next);
          }}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Message Room" }), {
      target: { selectionStart: 27, value: "Firefox quota warning draft" },
    });
    expect(await screen.findByTestId("draft-recovery-strip")).toHaveAttribute(
      "role",
      "alert",
    );

    setItemSpy.mockImplementation(() => {
      throw Object.assign(new Error("DOM quota code 22"), { code: 22 });
    });
    const code22Scope: RoomDraftScope = {
      ...roomA,
      roomId: "room-code22-quota",
    };
    rerender(
      <StrictMode>
        <MessageComposer
          historyScope={code22Scope}
          key="code22-quota-room"
          onDraftStateChange={(next) => {
            writeRoomComposerDraft(code22Scope, next);
          }}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Message Room" }), {
      target: { selectionStart: 25, value: "Code 22 quota alert draft" },
    });
    expect(await screen.findByTestId("draft-recovery-strip")).toHaveAttribute(
      "role",
      "alert",
    );
  });

  it("flushes dirty and pending drafts synchronously on pagehide and visibilitychange(hidden)", () => {
    let failWrites = true;
    const storage = window.localStorage;
    const origSetItem = storage.setItem.bind(storage);
    vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
      if (failWrites) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      origSetItem(key, value);
    });

    const onDraftStateChange = vi.fn((next) => {
      writeRoomComposerDraft(roomA, next);
    });

    render(
      <StrictMode>
        <MessageComposer
          historyScope={roomA}
          onDraftStateChange={onDraftStateChange}
          onSend={vi.fn()}
        />
      </StrictMode>,
    );

    const editor = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(editor, {
      target: { selectionStart: 22, value: "Pending lifecycle save" },
    });
    expect(readRoomComposerDraftMeta(roomA).persistenceState).toBe(
      "memory_only",
    );

    failWrites = false;
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(readRoomComposerDraftMeta(roomA).persistenceState).toBe("persisted");
    expect(readRoomComposerDraft(roomA).body).toBe("Pending lifecycle save");

    fireEvent.change(editor, {
      target: { selectionStart: 26, value: "Pending visibility flush!!" },
    });
    const callsBeforeHide = onDraftStateChange.mock.calls.length;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(onDraftStateChange.mock.calls.length).toBeGreaterThan(
      callsBeforeHide,
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("isolates recovery snapshots across rooms, threads, and clears on logout (clearRoomDrafts)", async () => {
    const longBody =
      "Scoped draft text that exceeds forty characters for isolation testing.";
    const composerRef = createRef<MessageComposerHandle>();
    const { rerender } = render(
      <StrictMode>
        <MessageComposer
          historyScope={roomA}
          initialValue={longBody}
          onSend={vi.fn()}
          ref={composerRef}
        />
      </StrictMode>,
    );

    act(() => {
      composerRef.current?.clearDraft();
    });
    await screen.findByTestId("draft-recovery-undo-btn");

    // Switching to room B or thread A does NOT leak room A's recovery banner.
    rerender(
      <StrictMode>
        <MessageComposer historyScope={roomB} onSend={vi.fn()} />
      </StrictMode>,
    );
    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();

    rerender(
      <StrictMode>
        <MessageComposer historyScope={threadA} onSend={vi.fn()} />
      </StrictMode>,
    );
    expect(
      screen.queryByTestId("draft-recovery-strip"),
    ).not.toBeInTheDocument();

    // Logout clears all in-memory recovery snapshots.
    expect(getDiscardedDraft(draftRecoveryScopeKey(roomA))).not.toBeNull();
    clearRoomDrafts();
    expect(getDiscardedDraft(draftRecoveryScopeKey(roomA))).toBeNull();
  });
});
