import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  clearRoomDrafts,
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
  localStorage.clear();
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
