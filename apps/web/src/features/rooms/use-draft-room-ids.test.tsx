import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  clearRoomDrafts,
  draftStorageEntries,
  hasRoomDrafts,
  readRoomComposerDraft,
  writeRoomComposerDraft,
  type RoomDraftScope,
} from "./room-drafts";
import { useDraftRoomIds } from "./use-draft-room-ids";

const room = { accountId: "account-a", tenantId: "tenant-a", roomId: "room-a" };
function save(scope: RoomDraftScope, body: string) {
  writeRoomComposerDraft(scope, {
    body,
    documentReferences: [],
    documentContexts: [],
    mentions: [],
    skillReferences: [],
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  clearRoomDrafts();
  localStorage.clear();
});

it("keeps failed writes in this tab by scope until a successful write or sign-out", () => {
  const scopes = [
    room,
    { ...room, threadId: "reply" },
    { ...room, roomId: "room-b" },
    { ...room, tenantId: "tenant-b" },
    { ...room, accountId: "account-b" },
  ];
  save(room, "older");
  const key = localStorage.key(0)!;
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  scopes.forEach((scope, index) => save(scope, `draft ${index}`));
  expect(draftStorageEntries()).toHaveLength(scopes.length);
  scopes.forEach((scope, index) => {
    expect(readRoomComposerDraft(scope).body).toBe(`draft ${index}`);
  });
  full.mockRestore();
  save(room, "saved");
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    body: "saved",
  });
  localStorage.removeItem(key);
  expect(readRoomComposerDraft(room).body).toBe("");
  expect(hasRoomDrafts()).toBe(true);
  clearRoomDrafts();
  expect(hasRoomDrafts()).toBe(false);
  for (const scope of scopes)
    expect(readRoomComposerDraft(scope).body).toBe("");
});

it("keeps draft markers consistent across failed saves, re-scans and clears", () => {
  const thread = { ...room, threadId: "reply" };
  const { result, rerender } = renderHook(
    ({ tenantId }) => useDraftRoomIds(room.accountId, tenantId),
    { initialProps: room },
  );
  const unavailable = () => {
    throw new DOMException("Storage unavailable", "QuotaExceededError");
  };
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(unavailable);
  act(() => save(thread, "reply"));
  expect(result.current.has(room.roomId)).toBe(true);
  rerender({ ...room, tenantId: "tenant-b" });
  expect(result.current.size).toBe(0);
  rerender(room);
  expect(result.current.has(room.roomId)).toBe(true);
  act(() => save(thread, ""));
  expect(result.current.size).toBe(0);
  expect(readRoomComposerDraft(thread).body).toBe("");
  vi.restoreAllMocks();
  act(() => save(room, "stored text"));
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(unavailable);
  act(() => save(room, ""));
  expect(result.current.size).toBe(0);
  expect(readRoomComposerDraft(room).body).toBe("");
  expect(draftStorageEntries()).toEqual([]);
});

it("does no storage scan or sidebar update on repeated nonempty edits", () => {
  for (let i = 0; i < 100; i++) save({ ...room, roomId: String(i) }, "text");
  for (let i = 0; i < 75; i++) localStorage.setItem("other-" + i, "other");
  const render = vi.fn();
  const { result } = renderHook(() => {
    render();
    return useDraftRoomIds(room.accountId, room.tenantId);
  });
  expect(result.current.size).toBe(100);
  const key = vi.spyOn(Storage.prototype, "key");
  const get = vi.spyOn(Storage.prototype, "getItem");
  render.mockClear();
  for (let i = 1; i <= 10; i++) {
    act(() => save({ ...room, roomId: "0" }, "x".repeat(i)));
  }
  expect(key).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
});

it("keeps Room and thread markers scoped to one Account and Tenant", () => {
  const thread = { ...room, threadId: "thread-a" };
  save(thread, "reply");
  const { result, rerender } = renderHook(
    ({ accountId, tenantId }) => useDraftRoomIds(accountId, tenantId),
    { initialProps: room },
  );
  expect(result.current.has(room.roomId)).toBe(true);
  act(() => save(room, "main"));
  act(() => save(thread, ""));
  expect(result.current.has(room.roomId)).toBe(true);
  act(() => save(thread, "reply"));
  act(() => save(room, " "));
  expect(result.current.has(room.roomId)).toBe(true);
  rerender({ ...room, tenantId: "tenant-b" });
  expect(result.current.size).toBe(0);
  act(() => save(room, "other tenant"));
  expect(result.current.size).toBe(0);
  rerender({ ...room, accountId: "account-b" });
  expect(result.current.size).toBe(0);
  rerender(room);
  expect(result.current.has(room.roomId)).toBe(true);
  act(() => save(room, ""));
  act(() => save(thread, ""));
  expect(result.current.size).toBe(0);
  act(() => save(thread, "reply"));
  act(() => clearRoomDrafts());
  expect(result.current.size).toBe(0);
});

it("keeps cleared rooms excluded from useDraftRoomIds when clearRoomDrafts hits throwing removeItem (follow-up #2449)", () => {
  const roomB = { ...room, roomId: "room-b" };
  save(room, "persisted room a");
  save(roomB, "persisted room b");
  const keyA = localStorage.key(0)!;
  const keyB = localStorage.key(1)!;
  const failedKey = keyA.endsWith(":room-a") ? keyA : keyB;
  const succeededKey = failedKey === keyA ? keyB : keyA;

  const { result, rerender } = renderHook(
    ({ tenantId }) => useDraftRoomIds(room.accountId, tenantId),
    { initialProps: room },
  );
  expect(result.current.has("room-a")).toBe(true);
  expect(result.current.has("room-b")).toBe(true);

  const originalRemoveItem = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (key === failedKey) {
      throw new DOMException("Storage denied", "SecurityError");
    }
    return originalRemoveItem.call(this, key);
  });

  act(() => clearRoomDrafts());

  // Both rooms disappear immediately from useDraftRoomIds and stay excluded on re-scan!
  expect(result.current.size).toBe(0);
  expect(readRoomComposerDraft(room).body).toBe("");
  expect(readRoomComposerDraft(roomB).body).toBe("");
  expect(localStorage.getItem(failedKey)).not.toBeNull();
  expect(localStorage.getItem(succeededKey)).toBeNull();

  // Re-subscribing/re-scanning must NOT resurrect the stale persisted draft on failedKey.
  rerender({ ...room, tenantId: "tenant-other" });
  rerender(room);
  expect(result.current.size).toBe(0);
  expect(draftStorageEntries()).toEqual([]);
  expect(hasRoomDrafts()).toBe(false);
});
