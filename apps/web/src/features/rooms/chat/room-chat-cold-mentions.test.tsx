import {
  act,
  cleanup,
  configure,
  fireEvent,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";
import { writeRoomComposerDraft } from "../room-drafts";
import { roomQueryKey } from "../room-queries";
import {
  createTestStorage,
  createTestTeamHubRuntime,
  message,
  renderRoomChat,
  testQueryClient,
} from "./room-chat.fixtures";

// Keep the real lazy import pending until the timeline has handled both clicks.
const gate = vi.hoisted(() => {
  let resolve!: () => void;
  const promise = new Promise<void>((open) => {
    resolve = open;
  });
  return { promise, resolve };
});
vi.mock("./room-chat-composer-section", async (load) => {
  await gate.promise;
  return load();
});

const scope = {
  accountId: "account-jenny",
  tenantId: "tenant-northstar",
  roomId: "room-all",
};
beforeEach(() => {
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
});
afterEach(() => {
  cleanup();
  configure({ reactStrictMode: false });
});

it("replays cold mentions in order under StrictMode and keeps the saved draft and caret", async () => {
  configure({ reactStrictMode: true });
  writeRoomComposerDraft(scope, {
    body: "Draft for review",
    documentContexts: [],
    documentReferences: [],
    mentions: [],
    skillReferences: [],
  });
  const runtime = createTestTeamHubRuntime();
  await renderRoomChat(runtime, testQueryClient());
  const maya = await screen.findByRole("button", { name: "Maya Chen" });
  const article = screen
    .getByText(/Reviewed the checklist/)
    .closest("article")!;
  const codex = within(article).getByRole("button", { name: "Codex" });
  try {
    expect(screen.queryByLabelText("Message Room")).toBeNull();
    fireEvent.click(maya);
    fireEvent.click(codex);
    expect(screen.queryByLabelText("Message Room")).toBeNull();
  } finally {
    gate.resolve();
  }
  const editor =
    await screen.findByLabelText<HTMLTextAreaElement>("Message Room");
  expect(editor).toHaveValue("@Maya Chen @Codex Draft for review");
  expect(editor.selectionStart).toBe("@Maya Chen @Codex ".length);
  expect(editor.selectionEnd).toBe(editor.selectionStart);
  fireEvent.click(maya);
  expect(editor).toHaveValue("@Maya Chen @Codex @Maya Chen Draft for review");
  const start = editor.value.indexOf("for review");
  editor.setSelectionRange(start, editor.value.length);
  fireEvent.click(codex);
  expect(editor).toHaveValue("@Maya Chen @Codex @Maya Chen Draft @Codex ");
  expect(editor.selectionStart).toBe(editor.value.length);
  expect(editor.selectionEnd).toBe(editor.selectionStart);
});

const checklist = message(
  "message-checklist",
  "Release checks\n\n```sh\npnpm test\n```\n\n- [ ] Review the results\n- [ ] Draft release notes",
);

it.each([
  ["archived", { archived_at: "2026-12-24T00:00:00Z" }],
  ["left", { participation: "left" }],
  ["channel", { channel: "slack" }],
  [
    "archived peer",
    {
      kind: "direct",
      direct_peer: checklist.author,
      direct_peer_archived: true,
    },
  ],
  [
    "deleted peer",
    {
      kind: "direct",
      direct_peer: checklist.author,
      direct_peer_active: false,
    },
  ],
  [
    "unavailable directory",
    {
      kind: "direct",
      direct_peer: {
        ...checklist.author,
        id: "absent-agent",
        display_name: "Absent",
      },
    },
  ],
] as const)(
  "hides composer actions in a Room with %s state and restores them without replay",
  async (_label, overrides) => {
    gate.resolve();
    const runtime = createTestTeamHubRuntime();
    const client = testQueryClient();
    const room = runtime.seed.rooms.find((r) => r.id === scope.roomId)!;
    const [first] = runtime.seed.messagesByRoom.get(scope.roomId)!;
    const author =
      "direct_peer" in overrides ? overrides.direct_peer : checklist.author;
    runtime.seed.messagesByRoom.set(scope.roomId, [
      first!,
      { ...checklist, author },
    ]);
    runtime.server.on("GET", "/v0/rooms/{roomId}", () => ({
      ...room,
      ...overrides,
    }));
    await renderRoomChat(runtime, client);
    const body = await screen.findByText("Release checks");
    const row = within(body.closest("article")!);
    expect(screen.queryByLabelText("Message Room")).toBeNull();
    expect(row.getByRole("button", { name: "Copy message" })).toBeVisible();
    expect(row.queryByRole("button", { name: "Reply to message" })).toBeNull();
    const maya = screen.getByRole("button", { name: "Maya Chen" });
    expect(maya).toBeDisabled();
    fireEvent.click(maya);
    expect(
      row.queryByRole("button", { name: "Quote this code block" }),
    ).toBeNull();
    expect(
      row.queryByRole("group", { name: "Suggested follow-up prompts" }),
    ).toBeNull();
    fireEvent.contextMenu(body);
    const menu = await screen.findByRole("menu", {
      name: "More message actions",
    });
    expect(
      within(menu).queryByRole("menuitem", { name: "Reply with quote" }),
    ).toBeNull();
    fireEvent.keyDown(menu, { key: "Escape" });
    act(() => {
      client.setQueryData(roomQueryKey(scope.tenantId, scope.roomId), room);
    });
    expect(await screen.findByLabelText("Message Room")).toHaveValue("");
    expect(screen.queryByLabelText("Selected reply context")).toBeNull();
    expect(
      await screen.findByRole("button", { name: "Review the results" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Quote this code block" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "Maya Chen" })).toBeEnabled();
    const restored = screen.getByText("Release checks");
    expect(
      within(restored.closest("article")!).getByRole("button", {
        name: "Reply to message",
      }),
    ).toBeEnabled();
  },
);

it("stages a follow-up and offers quoted replies in an active Room", async () => {
  gate.resolve();
  const runtime = createTestTeamHubRuntime();
  runtime.seed.messagesByRoom.set(scope.roomId, [checklist]);
  await renderRoomChat(runtime, testQueryClient());
  const editor = await screen.findByLabelText("Message Room");
  fireEvent.click(
    await screen.findByRole("button", { name: "Review the results" }),
  );
  expect(editor).toHaveValue("Review the results");
  fireEvent.contextMenu(screen.getByText("Release checks"));
  expect(
    await screen.findByRole("menuitem", { name: "Reply with quote" }),
  ).toBeEnabled();
});
