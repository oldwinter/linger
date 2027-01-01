import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendRoomComposerHistory,
  clearRoomDrafts,
  readRoomComposerDraft,
  readRoomComposerHistory,
  resolveQueuedSubmissionRoute,
  writeRoomComposerDraft,
  type RoomDraftScope,
} from "../../room-drafts";
import { MessageComposer } from "../message-composer";
import { computerCopy } from "./computer-copy";
import {
  hasComputerBindings,
  shortId,
  useComputerTarget,
  useDraftComputer,
} from "./computer-target";
import { canQueryLocalComputers } from "../target-computer-query-invalidation";

const scope = { accountId: "owner", tenantId: "tenant", roomId: "one" };
const second = { ...scope, roomId: "two" };
const computer = (
  computer_id: string,
  status: "online" | "offline" = "online",
) => ({
  computer_id,
  display_name: "MacBook Pro",
  status,
  upgrade_required: false,
});
const send = vi.fn();

function Composer({
  computers,
  room = scope,
  state = "online",
  files = false,
}: {
  computers?: ReturnType<typeof computer>[];
  room?: RoomDraftScope;
  state?: "online" | "offline" | "removed" | "unknown";
  files?: boolean;
}) {
  const id = useDraftComputer(room);
  const target = useComputerTarget({
    scope: room,
    id,
    hasFiles: files,
    unavailable: state === "unknown",
    computers:
      computers ??
      (state === "removed"
        ? [computer("comp_a")]
        : [
            computer("comp_a"),
            computer("comp_b", state === "offline" ? "offline" : "online"),
          ]),
    onChange: () => undefined,
  });
  return (
    <>
      {target.notice}
      <MessageComposer
        historyScope={room}
        initialValue={readRoomComposerDraft(room).body}
        onDraftStateChange={(draft) =>
          writeRoomComposerDraft(room, {
            ...readRoomComposerDraft(room),
            body: draft.body,
          })
        }
        onSend={({ body }) => send(id, body)}
        toolbarAddon={target.picker}
        sendBlocked={target.blocked}
      />
    </>
  );
}

async function choose(id: string) {
  fireEvent.click(screen.getByTestId("target-computer"));
  fireEvent.click(await screen.findByLabelText("MacBook Pro \u00b7 " + id));
}
const editor = () => screen.getByLabelText<HTMLTextAreaElement>("Message Room");
const submit = () => fireEvent.keyDown(editor(), { key: "Enter" });

describe("Room computer selection", () => {
  afterEach(() => {
    cleanup();
    clearRoomDrafts();
    send.mockReset();
  });
  it("ignores absent and non-string short IDs", () => {
    for (const id of [undefined, null, "", "  ", 9, {}]) {
      expect(shortId(id, [])).toBe("");
    }
    const peers = [null, {}, computer("comp_b12345678")];
    expect(
      shortId("comp_a12345678", peers as ReturnType<typeof computer>[]),
    ).toBe("a12345678");
  });

  it("selects a valid computer beside malformed picker options", async () => {
    const computers = [
      null,
      { status: "online", display_name: "Nameless Computer Without ID" },
      computer("   "),
      { ...computer("comp_c"), display_name: {} },
      computer("comp_b"),
    ];
    render(<Composer computers={computers as ReturnType<typeof computer>[]} />);
    fireEvent.click(screen.getByTestId("target-computer"));
    const valid = await screen.findByLabelText("MacBook Pro · comp_b");
    expect(screen.queryByText("Nameless Computer Without ID")).toBeNull();
    expect(screen.getByText("comp_c")).toBeVisible();
    fireEvent.click(valid);
    expect(readRoomComposerDraft(scope).targetComputerId).toBe("comp_b");
  });

  it("keeps the exact same-name target through disconnect, navigation, removal and reconnect until confirmed", async () => {
    const view = render(<Composer />);
    await choose("comp_b");
    fireEvent.change(editor(), { target: { value: "Keep this draft" } });
    expect(readRoomComposerDraft(scope)).toMatchObject({
      body: "Keep this draft",
      targetComputerId: "comp_b",
    });
    view.rerender(<Composer state="offline" />);
    expect(screen.getByText(computerCopy("en").disconnected)).toBeVisible();
    submit();
    const button = screen.getByRole("button", { name: "Send message" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    view.rerender(<Composer room={second} />);
    expect(editor().value).toBe("");
    view.rerender(<Composer state="removed" />);
    expect(screen.getByText(computerCopy("en").missing)).toBeVisible();
    expect(screen.getByTestId("target-computer")).toHaveTextContent("comp_b");
    submit();
    view.rerender(<Composer state="unknown" />);
    submit();
    view.rerender(<Composer />);
    expect(editor().value).toBe("Keep this draft");
    expect(send).not.toHaveBeenCalled();
    submit();
    await waitFor(() =>
      expect(send).toHaveBeenCalledExactlyOnceWith("comp_b", "Keep this draft"),
    );
  });
  it("requires clearing device attachments and paths before explicitly changing targets", async () => {
    const view = render(<Composer />);
    await choose("comp_b");
    view.rerender(<Composer state="offline" files />);
    await choose("comp_a");
    expect(screen.getByText(computerCopy("en").bound)).toBeVisible();
    expect(readRoomComposerDraft(scope).targetComputerId).toBe("comp_b");
    view.rerender(<Composer state="offline" />);
    fireEvent.change(editor(), { target: { value: "See /tmp/notes.txt" } });
    await choose("comp_a");
    expect(readRoomComposerDraft(scope).targetComputerId).toBe("comp_b");
    fireEvent.change(editor(), { target: { value: "Plain text" } });
    await choose("comp_a");
    expect(readRoomComposerDraft(scope)).toMatchObject({
      targetComputerId: "comp_a",
      body: "Plain text",
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("preserves references by scope and never stores private drafts or history", () => {
    const privateScope = { ...scope, memoryOnly: true };
    const draft = {
      ...readRoomComposerDraft(scope),
      targetComputerId: "comp_b",
      body: "Private draft",
      voiceMaterials: [
        { id: "item", documentId: "doc", title: "Brief", quote: "Summary" },
      ],
    };
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      writeRoomComposerDraft(privateScope, draft);
      appendRoomComposerHistory(privateScope, draft);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
    expect(readRoomComposerDraft(privateScope)).toMatchObject(draft);
    expect(readRoomComposerHistory(privateScope)).toEqual([]);
    expect(readRoomComposerDraft(scope).body).toBe("");
    writeRoomComposerDraft(scope, draft);
    expect(readRoomComposerDraft(scope)).toMatchObject(draft);
    expect(hasComputerBindings(readRoomComposerDraft(scope), false)).toBe(true);
    for (const other of [
      { ...scope, accountId: "other" },
      { ...scope, tenantId: "other" },
      second,
      { ...scope, threadId: "thread" },
    ]) {
      expect(readRoomComposerDraft(other).targetComputerId).toBeUndefined();
      expect(readRoomComposerDraft(other).body).toBe("");
    }
    clearRoomDrafts();
    expect(readRoomComposerDraft(privateScope).body).toBe("");
  });
  it("never puts an explicit target in the text-only local queue", () => {
    const legacy = { deliveryMode: "queue", files: [] };
    const pinned = { ...legacy, targetComputerId: "comp_b" };
    expect(resolveQueuedSubmissionRoute(legacy, false)).toBe("local_queue");
    expect(resolveQueuedSubmissionRoute(pinned, false)).toBe("direct_send");
    expect(resolveQueuedSubmissionRoute(pinned, true)).toBe("block_mixed");
  });
  it("routes memory-only queued submissions through the in-memory outbox", () => {
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "queue", files: [] },
        true,
        true,
      ),
    ).toBe("direct_send");
  });
  it("keeps local computer discovery enabled for an @-available Agent", () => {
    expect(canQueryLocalComputers(undefined, undefined, false, true)).toBe(
      true,
    );
  });
  it("keeps polling when a saved target remains after the last Agent leaves", () => {
    expect(canQueryLocalComputers("comp_b", undefined, false, false)).toBe(
      true,
    );
  });
  it("removes the target-change review as soon as voice materials are removed", async () => {
    render(<Composer />);
    await choose("comp_b");
    writeRoomComposerDraft(scope, {
      ...readRoomComposerDraft(scope),
      voiceMaterials: [
        { id: "voice", documentId: "doc", title: "Brief", quote: "text" },
      ],
    });
    await choose("comp_a");
    expect(screen.getByText(computerCopy("en").bound)).toBeVisible();
    writeRoomComposerDraft(scope, {
      ...readRoomComposerDraft(scope),
      voiceMaterials: [],
    });
    await waitFor(() =>
      expect(
        screen.queryByText(computerCopy("en").bound),
      ).not.toBeInTheDocument(),
    );
  });
  it("has distinct English and Chinese copy for every action and refusal", () => {
    const en = computerCopy("en");
    const zh = computerCopy("zh-CN");
    expect(Object.keys(zh)).toEqual(Object.keys(en));
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(zh[key]).toMatch(/[\u4e00-\u9fff]/u);
      expect(en[key]).toMatch(/[A-Za-z]/u);
    }
  });
});
