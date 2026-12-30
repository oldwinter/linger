import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { type ReactNode, useState } from "react";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";

import {
  createHttpTeamHubClient,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import {
  TeamHubTestServer,
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import type {
  TeamHubActorRef,
  TeamHubMessageCreateInput,
  TeamHubMessagePage,
} from "@/features/teamhub/teamhub-types";

import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { subscribeCommittedIdempotencyKeys } from "../room-drafts";
import { roomQueryKey } from "../room-queries";
import { composerMessages } from "./composer.messages";
import {
  roomMessageSender,
  type RoomMessageSender,
} from "./room-message-sender";
import {
  createBrowserRoomMessageOutbox,
  createMemoryRoomMessageOutbox,
  roomMessageReceipt,
  StaleRoomMessageIntent,
  type PersistedRoomMessageIntent,
} from "./room-message-outbox";
import {
  clearAllSyncDeliveryReceipts,
  readSyncDeliveryReceipts,
  recordSyncDeliveryReceipt,
  syncDeliveryReceiptStorageKey,
} from "./room-message-delivery-receipts";
import { useRoomMessageDelivery } from "./use-room-message-delivery";

describe("Room Message delivery identity", () => {
  afterEach(() => {
    clearAllSyncDeliveryReceipts();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("carries a selected computer through the HTTP outbox and omits it on legacy sends", async () => {
    const createMessage = vi
      .fn<TestRouteHandler>()
      .mockImplementation(() => committedMessage());
    const { result } = renderLiveDelivery({ createMessage });
    await act(async () => {
      await result.current.sendMessage({
        body: "Selected",
        files: [],
        mentions: [],
        targetComputerId: "comp_b",
      });
      await result.current.sendMessage({
        body: "Default",
        files: [],
        mentions: [],
      });
    });
    const bodies = messageBodies(createMessage);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toHaveProperty("target_computer_id", "comp_b");
    expect(bodies[1]).not.toHaveProperty("target_computer_id");
  });

  it("does not retry an explicitly refused computer on reconnect", async () => {
    const createMessage = vi
      .fn<TestRouteHandler>()
      .mockImplementation(() =>
        teamHubErrorResponse(409, "TARGET_COMPUTER_OFFLINE", "Offline"),
      );
    const { result, outbox } = renderLiveDelivery({ createMessage });
    await act(async () => {
      await expect(
        result.current.sendMessage({
          body: "Keep",
          files: [],
          mentions: [],
          targetComputerId: "comp_b",
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "TARGET_COMPUTER_OFFLINE" },
      });
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(await outbox.list(testOutboxScope("room-1"))).toEqual([]);
    expect(result.current.outgoing).toEqual([]);
    expect(createMessage).toHaveBeenCalledTimes(1);
  });

  it.each([408, 500, 504])(
    "keeps HTTP %i and subsequent refusals on the same uncertain send",
    async (status) => {
      const createMessage = vi
        .fn<TestRouteHandler>()
        .mockImplementationOnce(() =>
          teamHubErrorResponse(status, "INTERNAL_ERROR", "Timeout"),
        )
        .mockImplementationOnce(() =>
          teamHubErrorResponse(429, "RATE_LIMITED", "Wait"),
        )
        .mockImplementationOnce(() =>
          teamHubErrorResponse(403, "ROOM_LEFT", "Left"),
        )
        .mockImplementation(() => committedMessage());
      const { result, server } = renderLiveDelivery({ createMessage });
      await act(async () => {
        await result.current.sendMessage({
          body: "One intent",
          files: [],
          mentions: [],
        });
      });
      for (let n = 1; n <= 3; n++) {
        await waitFor(() => expect(createMessage).toHaveBeenCalledTimes(n));
        await waitFor(() =>
          expect(result.current.outgoing[0]?.status).toBe("unknown"),
        );
        act(() =>
          result.current.retryMessage(result.current.outgoing[0]!.clientId),
        );
      }
      await waitFor(() => expect(result.current.outgoing).toEqual([]));
      expect(idempotencyKeys(server)).toHaveLength(4);
      expect(new Set(idempotencyKeys(server)).size).toBe(1);
    },
  );

  it("does not recreate a message and its file after sign-out clears the account", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    let rejectRequest!: (error: Error) => void;
    const create = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          rejectRequest = reject;
        }),
    );
    const { result } = renderStoredDelivery(outbox, create);
    let sending: Promise<unknown>;
    await act(async () => {
      sending = result.current.sendMessage({
        body: "Late",
        files: [new File(["private"], "a.txt")],
        mentions: [],
      });
    });
    expect(create).toHaveBeenCalledOnce();
    expect((await outbox.list(scope))[0]?.attachmentInputs).toHaveLength(1);
    await outbox.clearAccount(scope.accountId);
    await act(async () => {
      rejectRequest(new TypeError("Lost reply"));
      await sending;
    });
    expect(await outbox.list(scope)).toEqual([]);
    expect(result.current.outgoing).toEqual([]);
  });

  it("retries a reviewed interrupted row once with its original file and key", async () => {
    const store = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const joined = "2026-12-24T10:00:00Z";
    const initial = [{ actor_id: "me", joined_at: joined }];
    const next = [...initial, { actor_id: "new", joined_at: joined }];
    const original = {
      ...persistedIntent(scope, "one", "Shared"),
      attachmentInputs: [{ clientId: "file", file: new File(["a"], "a.txt") }],
      expectedMembership: initial,
      uploadAttempts: [2],
    };
    await store.put(original);
    const send = vi.fn<RoomMessageSender["createMessage"]>().mockResolvedValue({
      message: committedMessage(),
      presentation: { attachments: [], mentions: [] },
    });
    const { result } = renderStoredDelivery(store, send);
    await waitFor(() =>
      expect(result.current.outgoing[0]?.status).toBe("unknown"),
    );
    const row = result.current.outgoing[0]!;
    expect(row.error).toBeTruthy();
    await act(async () => result.current.retryReviewed({ ...row }, next));
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      result.current.retryReviewed(row, next);
      result.current.retryReviewed(row, next);
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        attachments: original.attachmentInputs,
        expectedMembership: next,
        idempotencyKey: original.idempotencyKey,
        uploadAttempts: [2],
      }),
    );
    await waitFor(() => expect(result.current.outgoing).toEqual([]));
    expect(await store.list(scope)).toEqual([]);
  });

  it("uses the saved upload attempt and honors another tab's pause before retry", async () => {
    const store = createMemoryRoomMessageOutbox();
    const original = {
      ...persistedIntent(testOutboxScope("room-1"), "one", "Shared"),
      status: "unknown" as const,
      attachmentInputs: [{ clientId: "file", file: new File(["a"], "a.txt") }],
    };
    await store.put(original);
    const send = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockRejectedValue(new TypeError());
    const tab = renderStoredDelivery(store, send);
    await waitFor(() => expect(tab.result.current.outgoing).toHaveLength(1));
    const saved = {
      ...original,
      uploadAttempts: [1],
      heldByPerson: true as const,
    };
    await store.put(saved);
    const hidden = vi.spyOn(document, "hidden", "get");
    await act(async () => {
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(send).not.toHaveBeenCalled();
    await act(async () => tab.result.current.retryMessage("one"));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        uploadAttempts: [1],
        idempotencyKey: original.idempotencyKey,
      }),
    );
    expect(await store.list(original.scope)).toMatchObject([
      { heldByPerson: true, uploadAttempts: [1], status: "unknown" },
    ]);
  });

  it("replays the original file after a transient upload failure on recovery", async () => {
    const store = createMemoryRoomMessageOutbox();
    const original = {
      ...persistedIntent(testOutboxScope("room-1"), "one", "Shared"),
      status: "unknown" as const,
      attachmentInputs: [{ clientId: "file", file: new File(["a"], "a.txt") }],
    };
    await store.put(original);
    const upload = vi
      .fn()
      .mockRejectedValueOnce(new TypeError())
      .mockResolvedValue({ id: "original" });
    const create = vi.fn<TestRouteHandler>(() => committedMessage());
    const { client } = messageClient(create);
    const tab = renderStoredDelivery(
      store,
      roomMessageSender({ ...client, uploadMessageAttachment: upload })
        .createMessage,
    );
    await waitFor(() => expect(tab.result.current.outgoing).toHaveLength(1));
    await act(async () => tab.result.current.retryMessage("one"));
    expect(create).not.toHaveBeenCalled();
    await act(async () => tab.result.current.retryMessage("one"));
    const key = `${original.idempotencyKey}:attachment:file`;
    expect(upload.mock.calls.map((call) => call[2])).toEqual([key, key]);
    expect(create).toHaveBeenCalledOnce();
    expect(await store.list(original.scope)).toEqual([]);
  });

  it("cancels an interrupted send even if marking it interrupted failed", async () => {
    const store = createMemoryRoomMessageOutbox();
    const original = persistedIntent(
      testOutboxScope("room-1"),
      "one",
      "Cancel",
    );
    await store.put(original);
    vi.spyOn(store, "put").mockRejectedValueOnce(
      new DOMException("Storage unavailable"),
    );
    const tab = renderStoredDelivery(store, vi.fn());
    await waitFor(() =>
      expect(tab.result.current.outgoing[0]?.status).toBe("unknown"),
    );
    expect(await store.list(original.scope)).toMatchObject([
      { status: "sending" },
    ]);
    await act(() => tab.result.current.cancelMessage("one"));
    expect(await store.list(original.scope)).toEqual([]);
    expect(tab.result.current.outgoing).toEqual([]);
  });

  it("persists a pause if deletion also fails during recovery", async () => {
    const store = createMemoryRoomMessageOutbox();
    const saved = persistedIntent(
      testOutboxScope("room-1"),
      "one",
      "Keep this",
    );
    await store.put(saved);
    vi.spyOn(store, "put").mockRejectedValueOnce(
      new DOMException("/private/path", "QuotaExceededError"),
    );
    vi.spyOn(store, "remove").mockRejectedValueOnce(
      new DOMException("Delete aborted"),
    );
    const tab = renderStoredDelivery(store, vi.fn());
    await waitFor(() =>
      expect(tab.result.current.outgoing[0]?.status).toBe("unknown"),
    );
    expect(tab.result.current.outboxError).not.toContain("/private/path");
    await act(() => tab.result.current.cancelMessage("one"));
    const expected = {
      status: "unknown",
      heldByPerson: true,
      failure: { reason: "outbox_cancel_failed" },
    };
    expect(tab.result.current.outgoing).toMatchObject([expected]);
    expect(await store.list(saved.scope)).toMatchObject([expected]);
    await act(() => tab.result.current.cancelMessage("one"));
    expect(await store.list(saved.scope)).toEqual([]);
  });

  it.each(["stale read", "stale display", "stale pause"])(
    "pauses the latest uncertain send when cancel fails after a %s",
    async (race) => {
      const store = createMemoryRoomMessageOutbox();
      const scope = testOutboxScope("room-1");
      const original = persistedIntent(scope, "one", "Keep this");
      const newer = {
        ...original,
        status: "unknown" as const,
        deliveryLease: { owner: "other tab", until: 1 },
        uploadAttempts: [1],
      };
      await store.put({
        ...original,
        status: race === "stale read" ? "unknown" : "failed",
      });
      const create = vi.fn();
      const first = renderStoredDelivery(store, create);
      await waitFor(() =>
        expect(first.result.current.outgoing).toHaveLength(1),
      );
      if (race === "stale read") {
        const remove = store.remove;
        vi.spyOn(store, "remove").mockImplementationOnce(async (...args) => {
          await store.put(newer);
          await remove(...args);
        });
      } else if (race === "stale pause") {
        const put = store.put;
        vi.spyOn(store, "remove").mockRejectedValueOnce(new DOMException());
        vi.spyOn(store, "put").mockImplementationOnce(async (...args) => {
          await put(newer);
          await put(...args);
        });
      } else {
        await store.put(newer);
        vi.spyOn(store, "remove").mockRejectedValueOnce(new DOMException());
      }
      await act(() => first.result.current.cancelMessage("one"));
      expect(await store.list(scope)).toMatchObject([
        {
          ...newer,
          heldByPerson: true,
          failure: { reason: "outbox_cancel_failed" },
        },
      ]);
      first.unmount();
      const second = renderStoredDelivery(store, create);
      await waitFor(() =>
        expect(second.result.current.outgoing).toHaveLength(1),
      );
      const hidden = vi.spyOn(document, "hidden", "get");
      await act(async () => {
        hidden.mockReturnValue(true);
        document.dispatchEvent(new Event("visibilitychange"));
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(create).not.toHaveBeenCalled();
      await act(() => second.result.current.cancelMessage("one"));
      expect(await store.list(scope)).toEqual([]);
    },
  );

  it.each(["claimed", "deleted", "confirmed"])(
    "leaves a concurrently %s intent alone when cancel loses ownership",
    async (change) => {
      const store = createMemoryRoomMessageOutbox();
      const scope = testOutboxScope("room-1");
      const intent = persistedIntent(scope, "one", "Text");
      await store.put({ ...intent, status: "unknown" });
      const create = vi.fn();
      const tab = renderStoredDelivery(store, create);
      await waitFor(() => expect(tab.result.current.outgoing).toHaveLength(1));
      const claimed = {
        ...intent,
        deliveryLease: { owner: "another tab", until: Date.now() + 15_000 },
      };
      const remove = store.remove;
      vi.spyOn(store, "remove").mockImplementationOnce(async (...args) => {
        if (change === "deleted") await remove(scope, "one");
        else
          await store.put(
            change === "claimed" ? claimed : roomMessageReceipt(intent, "sent"),
          );
        await remove(...args);
      });
      await act(() => tab.result.current.cancelMessage("one"));
      expect(await store.list(scope)).toEqual(
        change === "claimed" ? [claimed] : [],
      );
      if (change !== "claimed") expect(tab.result.current.outgoing).toEqual([]);
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("reports a local failure if neither removal nor a pause can be saved", async () => {
    const store = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const row = {
      ...persistedIntent(scope, "one", "Text"),
      status: "unknown" as const,
    };
    await store.put(row);
    const tab = renderStoredDelivery(store, vi.fn());
    await waitFor(() => expect(tab.result.current.outgoing).toHaveLength(1));
    const error = new DOMException("private/path", "QuotaExceededError");
    vi.spyOn(store, "remove").mockRejectedValue(error);
    vi.spyOn(store, "put").mockRejectedValue(error);
    await act(() => tab.result.current.cancelMessage("one"));
    expect(tab.result.current.outgoing[0]).toMatchObject({
      status: "unknown",
      heldByPerson: true,
      failure: { reason: "local_storage_full" },
    });
    expect(await store.list(scope)).toEqual([row]);
  });

  it("does not report a conflicting draft restore as a cancellation", async () => {
    const store = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    await store.put({
      ...persistedIntent(scope, "one", "Text"),
      status: "failed",
    });
    const restore = vi.fn();
    const tab = renderStoredDelivery(store, vi.fn());
    await waitFor(() => expect(tab.result.current.outgoing).toHaveLength(1));
    vi.spyOn(store, "remove").mockRejectedValueOnce(
      new StaleRoomMessageIntent(),
    );
    await act(() => tab.result.current.cancelMessage("one", restore));
    expect(restore).not.toHaveBeenCalled();
    expect(tab.result.current.outgoing[0]?.failure?.reason).toBe(
      "draft_restore_failed",
    );
    await act(() => tab.result.current.cancelMessage("one", restore));
    expect(restore).toHaveBeenCalledOnce();
  });

  it("restores the newer owner's pause after a late request failure", async () => {
    const store = createMemoryRoomMessageOutbox();
    store.renew = vi.fn();
    const scope = testOutboxScope("room-1");
    const tab = renderStoredDelivery(store, async () => {
      const [sending] = await store.list(scope);
      await store.put({
        ...sending!,
        deliveryLease: undefined,
        status: "unknown",
        heldByPerson: true,
      });
      vi.spyOn(store, "put").mockRejectedValueOnce(
        new StaleRoomMessageIntent(),
      );
      throw new TypeError();
    });
    await act(async () => {
      await tab.result.current.sendMessage({
        body: "Text",
        files: [],
        mentions: [],
      });
    });
    expect(tab.result.current.outgoing).toMatchObject([
      { status: "unknown", heldByPerson: true, body: "Text" },
    ]);
  });

  it("keeps a cancellation when the last staging callback records a cancelled file", async () => {
    const store = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const create = vi.fn<RoomMessageSender["createMessage"]>(async (input) => {
      await new Promise<void>((resolve) =>
        input.signal!.addEventListener("abort", () => resolve()),
      );
      await input.saveUploadAttempts!([1, 0]);
      throw new DOMException("Aborted", "AbortError");
    });
    const tab = renderStoredDelivery(store, create);
    let send!: Promise<unknown>;
    act(() => {
      send = tab.result.current.sendMessage({
        body: "Two",
        files: [new File(["a"], "a"), new File(["b"], "b")],
        mentions: [],
      });
    });
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    await act(async () => {
      await tab.result.current.cancelMessage(
        tab.result.current.outgoing[0]!.clientId,
      );
      await send;
    });
    expect(await store.list(scope)).toMatchObject([
      { status: "unknown", heldByPerson: true, uploadAttempts: [1, 0] },
    ]);
  });

  it("removes the local cleanup notice after another tab prompts a successful sweep", async () => {
    const store = createMemoryRoomMessageOutbox();
    let refresh!: () => void;
    store.onRemoval = (listener) => {
      refresh = listener;
      return () => {};
    };
    const scope = testOutboxScope("room-1");
    await store.put(
      roomMessageReceipt(persistedIntent(scope, "one", "Text"), "saved"),
    );
    vi.spyOn(store, "remove").mockRejectedValueOnce(new DOMException());
    const create = vi.fn();
    const tab = renderStoredDelivery(store, create);
    await waitFor(() => expect(tab.result.current.outgoing).toHaveLength(1));
    await act(async () => refresh());
    expect(await store.list(scope)).toEqual([]);
    expect(tab.result.current.outgoing).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it("does not restore an older v2 record while its sender owns the lock", async () => {
    const store = createMemoryRoomMessageOutbox();
    const legacy = persistedIntent(testOutboxScope("room-1"), "one", "Legacy");
    await store.put(legacy);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = vi.fn(async (_name: string, run: () => Promise<void>) => {
      await gate;
      await run();
    });
    vi.stubGlobal("navigator", { locks: { request } });
    const tab = renderStoredDelivery(store, vi.fn());
    await act(async () => {});
    expect(request).toHaveBeenCalledOnce();
    expect(tab.result.current.outgoing).toEqual([]);
    await store.remove(legacy.scope, legacy.clientId);
    await act(async () => {
      release();
      await request.mock.results[0]!.value;
    });
    expect(tab.result.current.outgoing).toEqual([]);
  });

  it("shows a late failure after leaving and returning to the same Room", async () => {
    const store = createMemoryRoomMessageOutbox();
    let reject!: (error: Error) => void;
    const send = vi.fn(
      () =>
        new Promise<never>((_, fail) => {
          reject = fail;
        }),
    );
    const tab = renderStoredDelivery(store, send);
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = tab.result.current.sendMessage({
        body: "Late",
        files: [],
        mentions: [],
      });
    });
    expect(send).toHaveBeenCalledOnce();
    await act(async () => tab.rerender("room-2"));
    expect(tab.result.current.outgoing).toEqual([]);
    await act(async () => tab.rerender("room-1"));
    await act(async () => {
      reject(new TypeError());
      await pending;
    });
    expect(tab.result.current.outgoing).toMatchObject([
      { body: "Late", status: "unknown" },
    ]);
  });

  it.each([false, true])(
    "identifies a failed upload save before POST (previously uncertain: %s)",
    async (uncertain) => {
      const store = createMemoryRoomMessageOutbox();
      const scope = testOutboxScope("room-1");
      const file = new File(["data"], "doc.txt");
      if (uncertain)
        await store.put({
          ...persistedIntent(scope, "one", "Shared"),
          attachmentInputs: [{ file, clientId: "file" }],
          status: "unknown",
        });
      const post = vi.fn();
      const tab = renderStoredDelivery(store, async (input) => {
        vi.spyOn(store, "put").mockRejectedValueOnce(
          new DOMException("private path", "QuotaExceededError"),
        );
        await input.saveUploadAttempts!([1]);
        post();
        throw new TypeError();
      });
      if (uncertain) {
        await waitFor(() =>
          expect(tab.result.current.outgoing).toHaveLength(1),
        );
        await act(async () => tab.result.current.retryMessage("one"));
      } else {
        await act(async () => {
          await tab.result.current.sendMessage({
            body: "Shared",
            files: [file],
            mentions: [],
          });
        });
      }
      expect(post).not.toHaveBeenCalled();
      const expected = {
        status: uncertain ? "unknown" : "failed",
        failure: { reason: "local_storage_full" },
        heldByPerson: true,
      };
      expect(tab.result.current.outgoing).toMatchObject([expected]);
      expect(await store.list(scope)).toMatchObject([expected]);
    },
  );

  it("waits for the other tab and discards a stale snapshot without copying its text back", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const snapshot = {
      ...persistedIntent(scope, "one", "Private"),
      deliveryLock: "random-handle",
    };
    await outbox.put(snapshot);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = vi.fn(async (_name: string, run: () => Promise<void>) => {
      await gate;
      await run();
    });
    vi.stubGlobal("navigator", { locks: { request } });
    const get = vi.fn(async () => undefined);
    const put = vi.spyOn(outbox, "put");
    const unsubscribe = vi.fn();
    const onRemoval = vi.fn(() => unsubscribe);
    const { result, rerender, unmount } = renderStoredDelivery(
      { ...outbox, get, onRemoval },
      vi.fn(),
    );
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    rerender();
    expect(onRemoval).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0]).toBe("linger-outbox-random-handle");
    expect(result.current.outgoing).toEqual([]);
    await outbox.remove(scope, snapshot.clientId);
    await act(async () => {
      release();
      await request.mock.results[0]!.value;
    });
    expect(get).toHaveBeenCalledWith(scope, snapshot.clientId);
    expect(put).not.toHaveBeenCalled();
    expect(result.current.outgoing).toEqual([]);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("keeps a failed message if the room changes during the move to draft", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const saved = {
      ...persistedIntent(scope, "one", "Rejected"),
      status: "failed" as const,
    };
    await outbox.put(saved);
    const create = vi.fn<RoomMessageSender["createMessage"]>();
    const { result, rerender } = renderStoredDelivery(outbox, create);
    await waitFor(() => expect(result.current.outgoing).toHaveLength(1));
    const remove = outbox.remove.bind(outbox);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = vi
      .spyOn(outbox, "remove")
      .mockImplementationOnce(async (...args) => {
        await wait;
        await remove(...args);
      });
    const restore = vi.fn();
    const move = () => result.current.cancelMessage(saved.clientId, restore);
    const first = move();
    await waitFor(() => expect(pending).toHaveBeenCalledOnce());
    rerender("room-2");
    await act(async () => {
      release();
      await first;
    });
    expect(restore).not.toHaveBeenCalled();
    expect(result.current.outgoing).toEqual([]);
    expect(await outbox.list(scope)).toEqual([saved]);
    rerender("room-1");
    await waitFor(() => expect(result.current.outgoing).toHaveLength(1));
    await act(async () => {
      await Promise.all([move(), move()]);
    });
    expect(restore).toHaveBeenCalledOnce();
    expect(await outbox.list(scope)).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps a draft in the Outbox until it can be moved exactly once", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const saved = {
      ...persistedIntent(scope, "one", "Rejected"),
      status: "failed" as const,
    };
    await outbox.put(saved);
    const { result } = renderStoredDelivery(outbox, vi.fn());
    await waitFor(() => expect(result.current.outgoing).toHaveLength(1));
    const restore = vi.fn();
    vi.spyOn(outbox, "remove").mockRejectedValueOnce(
      new Error("private/file.txt"),
    );
    const move = () => result.current.cancelMessage(saved.clientId, restore);
    await act(move);
    expect(restore).not.toHaveBeenCalled();
    expect(result.current.outgoing[0]?.error).toBe(
      "Some unsent messages couldn't be restored. Check browser storage, then retry.",
    );
    expect(await outbox.list(scope)).toEqual([saved]);
    await act(async () => {
      await Promise.all([move(), move()]);
    });
    expect(restore).toHaveBeenCalledOnce();
    expect(await outbox.list(scope)).toEqual([]);
  });

  it("never turns an uncertain send into a new draft after a local failure", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const saved = {
      ...persistedIntent(scope, "saved", "One message"),
      status: "unknown" as const,
    };
    await outbox.put(saved);
    const create = vi.fn<RoomMessageSender["createMessage"]>();
    const { result } = renderStoredDelivery(outbox, create);
    await waitFor(() => expect(result.current.outgoing).toHaveLength(1));
    const error = new DOMException("private/name.txt", "QuotaExceededError");
    vi.spyOn(outbox, "remove").mockRejectedValueOnce(error);
    await act(() => result.current.cancelMessage(saved.clientId));
    expect(result.current.outgoing[0]).toMatchObject({
      status: "unknown",
      heldByPerson: true,
    });
    expect(result.current.outgoing[0]?.error).not.toContain("private");
    vi.spyOn(outbox, "put").mockRejectedValueOnce(error);
    act(() => result.current.retryMessage(saved.clientId));
    await waitFor(() =>
      expect(result.current.outgoing[0]?.failure?.reason).toBe(
        "local_storage_full",
      ),
    );
    expect(result.current.outgoing[0]?.status).toBe("unknown");
    expect(create).not.toHaveBeenCalled();
    expect(await outbox.list(scope)).toMatchObject([
      { idempotencyKey: saved.idempotencyKey },
    ]);
  });

  it.each([false, true])(
    "rechecks queued text after the preceding delivery (withdrawn=%s)",
    async (withdrawn) => {
      let finishFirst!: (message: ReturnType<typeof committedMessage>) => void;
      const first = new Promise<ReturnType<typeof committedMessage>>(
        (resolve) => {
          finishFirst = resolve;
        },
      );
      const createMessage = vi
        .fn<TestRouteHandler>()
        .mockImplementationOnce(() => first)
        .mockImplementation(() => committedMessage());
      const { result } = renderLiveDelivery({ createMessage });
      let allowed = true;
      const validateQueuedSend = vi.fn(() => allowed);
      await act(async () => {
        await result.current.enqueueMessage({
          body: "First",
          files: [],
          mentions: [],
        });
      });
      const receipt = vi.fn();
      await act(async () => {
        const queued = result.current.sendMessage({
          body: "Second",
          files: [],
          mentions: [],
          messageIdempotencyKey: "queue-second",
          onCommitted: receipt,
          validateQueuedSend,
        });
        await Promise.resolve();
        expect(validateQueuedSend).not.toHaveBeenCalled();
        allowed = !withdrawn;
        finishFirst(committedMessage());
        expect((await queued).ok).toBe(!withdrawn);
      });
      expect(receipt).toHaveBeenCalledTimes(withdrawn ? 0 : 1);
      expect(createMessage).toHaveBeenCalledTimes(withdrawn ? 1 : 2);
      expect(result.current.outgoing).toEqual([]);
    },
  );

  it("never restores a pre-POST queued intent for retry, even if cleanup fails", async () => {
    const scope = testOutboxScope("room-1");
    const storage = createMemoryRoomMessageOutbox();
    let saved!: () => void;
    const persisted = new Promise<void>((resolve) => {
      saved = resolve;
    });
    let release!: () => void;
    const outbox = {
      ...storage,
      async put(intent: PersistedRoomMessageIntent) {
        await storage.put(intent);
        saved();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      remove: vi.fn().mockRejectedValue(new Error("Read only")),
    };
    const create = vi.fn<TestRouteHandler>(() => committedMessage());
    const { client } = messageClient(create);
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const mount = () =>
      renderHook(
        () =>
          useRoomMessageDelivery({
            composition: liveComposition(client),
            messagesQueryKey: ["messages"],
            roomId: scope.roomId,
            outbox,
            outboxScope: scope,
          }),
        { wrapper },
      );
    const a = mount();
    let valid = true;
    const send = () =>
      a.result.current.sendMessage({
        body: "Queued",
        files: [],
        mentions: [],
        messageIdempotencyKey: "queued-unposted",
        onCommitted: vi.fn(),
        validateQueuedSend: () => valid,
      });
    let pending!: ReturnType<typeof send>;
    await act(async () => {
      pending = send();
      await persisted;
    });
    const stored = await storage.list(scope);
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toHaveProperty("validateQueuedSend");
    const b = mount();
    await act(async () => {
      valid = false;
      release();
      expect((await pending).ok).toBe(false);
    });
    expect(outbox.remove).toHaveBeenCalledWith(scope, "queued-unposted");
    expect(a.result.current.outgoing).toEqual([]);
    expect(b.result.current.outgoing).toEqual([]);
    const reloaded = mount();
    await act(async () => {
      await storage.list(scope);
    });
    expect(reloaded.result.current.outgoing).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["offline", "withdrawn", "changed"])(
    "leaves a pre-POST legacy roster failure with the queue (%s)",
    async (reason) => {
      const scope = testOutboxScope("room-1");
      const createMessage = vi.fn<TestRouteHandler>(() => committedMessage());
      const { outbox, queryClient, result, server } = renderLiveDelivery({
        createMessage,
      });
      queryClient.setQueryData(roomQueryKey(scope.tenantId, scope.roomId), {
        id: scope.roomId,
        supports_membership_review: false,
      });
      let current = true;
      const members = vi.fn<TestRouteHandler>(() => {
        if (reason === "changed") return { items: [], has_more: false };
        current = reason !== "withdrawn";
        throw new TypeError("Roster unavailable");
      });
      server.on("GET", "/v0/rooms/{roomId}/members", members);

      await act(async () => {
        const outcome = await result.current.sendMessage({
          body: "Queued",
          expectedMembership: [
            { actor_id: "member", joined_at: "2026-12-20T00:00:00Z" },
          ],
          files: [],
          mentions: [],
          messageIdempotencyKey: "roster-unposted",
          onCommitted: vi.fn(),
          validateQueuedSend: () => current,
        });
        expect(outcome.ok).toBe(false);
        if (reason === "changed")
          expect(outcome).toMatchObject({
            error: { code: "ROOM_MEMBERS_CHANGED" },
          });
      });
      expect(members).toHaveBeenCalledOnce();
      expect(createMessage).not.toHaveBeenCalled();
      expect(result.current.outgoing).toEqual([]);
      expect(await outbox.list(scope)).toEqual([]);
    },
  );

  it("restores a queued POST that reached the network before navigation", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const create = vi.fn<TestRouteHandler>(() => new Promise(() => {}));
    const { client } = messageClient(create);
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const mount = () =>
      renderHook(
        () =>
          useRoomMessageDelivery({
            composition: liveComposition(client),
            messagesQueryKey: ["messages"],
            roomId: scope.roomId,
            outbox,
            outboxScope: scope,
          }),
        { wrapper },
      );
    const first = mount();
    act(() => {
      void first.result.current.sendMessage({
        body: "Posted",
        files: [],
        mentions: [],
        messageIdempotencyKey: "posted",
        onCommitted: vi.fn(),
        validateQueuedSend: () => true,
      });
    });
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    first.unmount();
    const restored = mount();
    await waitFor(() =>
      expect(restored.result.current.outgoing[0]).toMatchObject({
        body: "Posted",
        idempotencyKey: "posted",
        status: "unknown",
      }),
    );
    expect(restored.result.current.outgoing[0]?.heldByPerson).toBeFalsy();
  });

  it("keeps an already attempted queue POST retryable under its original key", async () => {
    const create = vi
      .fn<TestRouteHandler>()
      .mockRejectedValueOnce(new TypeError("Lost response"))
      .mockImplementationOnce(() => committedMessage());
    const { result, server } = renderLiveDelivery({ createMessage: create });
    const validateQueuedSend = vi.fn(() => true);
    await act(async () => {
      await result.current.sendMessage({
        body: "Sent",
        files: [],
        mentions: [],
        messageIdempotencyKey: "attempted",
        onCommitted: vi.fn(),
        validateQueuedSend,
      });
    });
    expect(result.current.outgoing[0]?.status).toBe("unknown");
    validateQueuedSend.mockReturnValue(false);
    act(() => result.current.retryMessage("attempted"));
    await waitFor(() => expect(result.current.outgoing).toEqual([]));
    expect(idempotencyKeys(server)).toEqual(["attempted", "attempted"]);
  });

  it("keeps confirmed history fresh after appending the authoritative response", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["messages"], {
      pages: [{ items: [], has_more: false }],
      pageParams: [null],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { client } = messageClient(() => committedMessage());
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(client),
          messagesQueryKey: ["messages"],
          roomId: "room-1",
          ...useTestOutbox("room-1"),
        }),
      { wrapper },
    );
    await act(async () => {
      await result.current.sendMessage({
        body: "Review this",
        files: [],
        mentions: [],
      });
    });
    expect(
      queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(["messages"])
        ?.pages[0]?.items,
    ).toEqual([committedMessage()]);
    expect(queryClient.getQueryState(["messages"])?.isInvalidated).toBe(false);
  });

  it("accepts durable queued messages before HTTP and sends them in order", async () => {
    let finishFirst!: (message: ReturnType<typeof committedMessage>) => void;
    const createMessage = vi
      .fn<TestRouteHandler>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(() => ({
        ...committedMessage(),
        id: "message-2",
      }));
    const { result } = renderLiveDelivery({ createMessage });
    await act(async () => {
      expect(
        await result.current.enqueueMessage({
          body: "First",
          files: [],
          mentions: [],
        }),
      ).toEqual({ ok: true });
      expect(
        await result.current.enqueueMessage({
          body: "Second",
          files: [],
          mentions: [],
        }),
      ).toEqual({ ok: true });
    });
    expect(result.current.outgoing.map((item) => item.body)).toEqual([
      "First",
      "Second",
    ]);
    expect(createMessage).toHaveBeenCalledTimes(1);
    await act(async () => finishFirst(committedMessage()));
    await waitFor(() => expect(createMessage).toHaveBeenCalledTimes(2));
    expect(
      messageBodies(createMessage).map((body) => body.raw_message),
    ).toEqual(["First", "Second"]);
    await waitFor(() => expect(result.current.outgoing).toHaveLength(0));
  });

  it("keeps an accepted message retryable after a later network failure", async () => {
    let fail!: (error: Error) => void;
    const createMessage = vi
      .fn<TestRouteHandler>()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      )
      .mockImplementationOnce(() => committedMessage());
    const { result, server } = renderLiveDelivery({ createMessage });
    await act(async () => {
      expect(
        await result.current.enqueueMessage({
          body: "Retain me",
          files: [],
          mentions: [],
        }),
      ).toEqual({ ok: true });
    });
    const key = result.current.outgoing[0]!.idempotencyKey;
    await act(async () => fail(new TypeError("Failed to fetch")));
    await waitFor(() =>
      expect(result.current.outgoing[0]?.status).toBe("unknown"),
    );
    act(() =>
      result.current.retryMessage(result.current.outgoing[0]!.clientId),
    );
    await waitFor(() => expect(result.current.outgoing).toHaveLength(0));
    expect(idempotencyKeys(server)[1]).toBe(key);
  });

  it("reuses a Voice Mode turn's command and pending-row identity on retry", async () => {
    const createMessage = vi
      .fn<TestRouteHandler>()
      .mockImplementationOnce(() => {
        throw new TypeError("Failed to fetch");
      })
      .mockImplementation(() => committedMessage());
    const { result, server } = renderLiveDelivery({ createMessage });
    const turn = {
      body: "same round",
      files: [],
      mentions: [],
      messageIdempotencyKey: "voice-mode:turn-1",
      voiceLiveTurn: { voice_session_id: "voice-1", turn_id: "lt-1" },
    };
    await act(async () => {
      await result.current.sendMessage(turn);
    });
    expect(result.current.outgoing).toHaveLength(1);
    expect(result.current.outgoing[0]?.clientId).toBe("voice-mode:turn-1");
    await act(async () => {
      await result.current.sendMessage(turn);
    });
    expect(createMessage).toHaveBeenCalledTimes(2);
    expect(idempotencyKeys(server)).toEqual([
      "voice-mode:turn-1",
      "voice-mode:turn-1",
    ]);
    expect(messageBodies(createMessage)[0]?.voice_live_turn).toEqual(
      turn.voiceLiveTurn,
    );
    expect(messageBodies(createMessage)[1]?.voice_live_turn).toEqual(
      turn.voiceLiveTurn,
    );
    expect(result.current.outgoing).toHaveLength(0);
  });

  it("delegates Mention admission atomically to Message creation", async () => {
    const createMessage = vi.fn<TestRouteHandler>(() => committedMessage());
    const { result, server } = renderLiveDelivery({ createMessage });

    act(() => {
      void result.current.sendMessage({
        body: "Hello",
        files: [],
        mentions: [],
      });
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    expect(
      server.requestsTo("PUT", "/v0/rooms/{roomId}/members/{actorId}"),
    ).toHaveLength(0);
  });

  it("removes the pending row before durable Outbox cleanup completes", async () => {
    const createMessage = vi.fn<TestRouteHandler>(() => committedMessage());
    const queryClient = new QueryClient();
    const messagesQueryKey = ["messages"];
    queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
      messagesQueryKey,
      {
        pageParams: [undefined],
        pages: [
          {
            items: [],
            page: { has_more: false },
            snapshot_room_seq: 1,
          },
        ],
      },
    );
    let releaseCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const stored = createMemoryRoomMessageOutbox();
    const outbox = {
      clearAccount: (accountId: string) => stored.clearAccount(accountId),
      list: (scope: Parameters<typeof stored.list>[0]) => stored.list(scope),
      put: (intent: Parameters<typeof stored.put>[0]) => stored.put(intent),
      remove: vi.fn(() => cleanup),
    } satisfies typeof stored;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { client } = messageClient(createMessage);
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(client),
          messagesQueryKey,
          outbox,
          roomId: "room-1",
          outboxScope: testOutboxScope("room-1"),
        }),
      { wrapper },
    );

    act(() => {
      void result.current.sendMessage({
        body: "No duplicate row",
        files: [],
        mentions: [],
      });
    });

    await waitFor(() => expect(outbox.remove).toHaveBeenCalledOnce());
    expect(result.current.outgoing).toEqual([]);
    const [receipt] = await stored.list(testOutboxScope("room-1"));
    expect(receipt).toMatchObject({
      confirmedMessageId: "message-1",
      body: "",
      wireBody: "",
      heldByPerson: true,
    });
    const restored = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(client),
          messagesQueryKey,
          outbox: stored,
          roomId: "room-1",
          outboxScope: testOutboxScope("room-1"),
        }),
      { wrapper },
    );
    await waitFor(async () =>
      expect(await stored.list(testOutboxScope("room-1"))).toEqual([]),
    );
    expect(restored.result.current.outgoing).toEqual([]);
    expect(createMessage).toHaveBeenCalledOnce();
    expect(
      queryClient
        .getQueryData<InfiniteData<TeamHubMessagePage>>(messagesQueryKey)
        ?.pages[0]?.items.map((message) => message.id),
    ).toEqual(["message-1"]);

    await act(async () => releaseCleanup());
  });

  it("sends selected context IDs with the ordinary top-level Message", async () => {
    const createMessage = vi.fn<TestRouteHandler>(() => committedMessage());
    const { result } = renderLiveDelivery({ createMessage });
    const contextMessage = committedMessage();
    contextMessage.id = "message-context";

    act(() => {
      void result.current.sendMessage({
        body: "Use this context",
        contextMessages: [contextMessage],
        files: [],
        mentions: [],
      });
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    expect(messageBodies(createMessage)[0]).toMatchObject({
      context_message_ids: ["message-context"],
      raw_message: "Use this context",
    });
  });

  it("sends the exact Document Version as context through live composition", async () => {
    const createMessage = vi.fn<TestRouteHandler>(() => committedMessage());
    const { result } = renderLiveDelivery({ createMessage });

    act(() => {
      void result.current.sendMessage({
        documentContexts: [
          {
            documentId: "document-report",
            documentVersionId: "version-report-v1",
            filename: "report.md",
            sourceRoomId: "room-source",
            sourceRoomName: "Source Room",
            versionNumber: 1,
          },
        ],
        body: "",
        files: [],
        mentions: [],
      });
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    expect(messageBodies(createMessage)[0]).toMatchObject({
      context_document_version_ids: ["version-report-v1"],
      raw_message: "",
    });
  });

  it("persists the exact Document Version through a composition adapter", async () => {
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockResolvedValue({
        message: committedMessage(),
        presentation: { attachments: [], mentions: [] },
      });
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          roomId: "room-target",
          ...useTestOutbox("room-target"),
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        documentContexts: [
          {
            documentId: "document-report",
            documentVersionId: "version-report-v1",
            filename: "report.md",
            sourceRoomId: "room-source",
            sourceRoomName: "Source Room",
            versionNumber: 1,
          },
        ],
        body: "Review it",
        files: [],
        mentions: [],
      });
    });

    expect(createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        contextDocumentVersionIds: ["version-report-v1"],
      }),
    );
  });
  it("keeps fallback local IDs unique when UUID, time, and randomness repeat", async () => {
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>(
      () => new Promise<never>(() => undefined),
    );
    vi.stubGlobal("crypto", {});
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    vi.spyOn(Math, "random").mockReturnValue(0.25);
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          roomId: "room-1",
          ...useTestOutbox("room-1"),
        }),
      { wrapper },
    );

    act(() => {
      void result.current.sendMessage({
        body: "",
        files: [new File(["a"], "a.txt"), new File(["b"], "b.txt")],
        mentions: [],
      });
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    const attachmentIds = createMessage.mock.calls[0]![0].attachments.map(
      (attachment) => attachment.clientId,
    );
    expect(new Set(attachmentIds).size).toBe(2);
    expect(result.current.outgoing[0]?.clientId).not.toBe(attachmentIds[0]);
    expect(result.current.outgoing[0]?.clientId).not.toBe(attachmentIds[1]);
  });

  it("does not submit parallel retries for the same pending Message", async () => {
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockRejectedValueOnce(new Error("First delivery failed."))
      .mockImplementation(() => new Promise<never>(() => undefined));
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          roomId: "room-1",
          ...useTestOutbox("room-1"),
        }),
      { wrapper },
    );

    act(() => {
      void result.current.sendMessage({
        body: "Retry me",
        files: [],
        mentions: [],
      });
    });

    await waitFor(() =>
      expect(result.current.outgoing[0]?.status).toBe("unknown"),
    );
    const clientId = result.current.outgoing[0]!.clientId;
    act(() => {
      result.current.retryMessage(clientId);
      result.current.retryMessage(clientId);
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledTimes(2));
  });

  it("sends an unconfirmed message again when the window is visible", async () => {
    const hidden = { value: false };
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden.value,
    });
    try {
      const createMessage = vi
        .fn<RoomMessageSender["createMessage"]>()
        .mockRejectedValueOnce(new Error("Connection lost."))
        .mockResolvedValue({
          message: committedMessage(),
          presentation: { attachments: [], mentions: [] },
        });
      const queryClient = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      );
      const { result } = renderHook(
        () =>
          useRoomMessageDelivery({
            composition: sender(createMessage),
            messagesQueryKey: ["messages"],
            roomId: "room-1",
            ...useTestOutbox("room-1"),
          }),
        { wrapper },
      );

      act(() => {
        void result.current.sendMessage({
          body: "Left while sending",
          files: [],
          mentions: [],
        });
      });
      await waitFor(() =>
        expect(result.current.outgoing[0]?.status).toBe("unknown"),
      );
      const idempotencyKey = createMessage.mock.calls[0]?.[0].idempotencyKey;

      hidden.value = true;
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(createMessage).toHaveBeenCalledOnce();

      hidden.value = false;
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(createMessage).toHaveBeenCalledTimes(2));
      expect(createMessage.mock.calls[1]?.[0].idempotencyKey).toBe(
        idempotencyKey,
      );
      await waitFor(() => expect(result.current.outgoing).toEqual([]));
    } finally {
      Reflect.deleteProperty(document, "hidden");
    }
  });

  it("does not resend a message the person stopped when the window is visible", async () => {
    const hidden = { value: false };
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden.value,
    });
    try {
      const createMessage = vi.fn<RoomMessageSender["createMessage"]>(
        ({ signal }) =>
          new Promise((_, reject) => {
            signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      );
      const queryClient = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      );
      const { result } = renderHook(
        () =>
          useRoomMessageDelivery({
            composition: sender(createMessage),
            messagesQueryKey: ["messages"],
            roomId: "room-1",
            ...useTestOutbox("room-1"),
          }),
        { wrapper },
      );

      act(() => {
        void result.current.sendMessage({
          body: "Stop this",
          files: [],
          mentions: [],
        });
      });
      await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
      await act(() =>
        result.current.cancelMessage(result.current.outgoing[0]!.clientId),
      );
      expect(result.current.outgoing[0]).toMatchObject({
        heldByPerson: true,
        status: "unknown",
      });

      hidden.value = true;
      document.dispatchEvent(new Event("visibilitychange"));
      hidden.value = false;
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(createMessage).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(document, "hidden");
    }
  });

  it("words a failed send in the language on screen after a switch and a reload", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockRejectedValue(new TypeError("Failed to fetch"));
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const renderDelivery = () =>
      renderHook(
        () =>
          useRoomMessageDelivery({
            composition: sender(createMessage),
            messagesQueryKey: ["messages"],
            outbox,
            outboxScope: scope,
            roomId: scope.roomId,
          }),
        { wrapper },
      );
    const english = composerMessages.deliveryUnconfirmed.source;
    const chinese = zhCN.composer.deliveryUnconfirmed;
    const first = renderDelivery();

    act(() => {
      void first.result.current.sendMessage({
        body: "Fails in English",
        files: [],
        mentions: [],
      });
    });
    await waitFor(() =>
      expect(first.result.current.outgoing[0]).toMatchObject({
        error: english,
        status: "unknown",
      }),
    );
    // The Outbox keeps the reason, not the sentence.
    await waitFor(async () =>
      expect((await outbox.list(scope))[0]).toMatchObject({
        failure: { reason: "delivery_unconfirmed" },
        status: "unknown",
      }),
    );
    expect((await outbox.list(scope))[0]?.error).toBeUndefined();

    await act(() => setLanguage("zh-CN"));
    expect(first.result.current.outgoing[0]?.error).toBe(chinese);

    first.unmount();
    const reloaded = renderDelivery();
    await waitFor(() =>
      expect(reloaded.result.current.outgoing[0]).toMatchObject({
        body: "Fails in English",
        error: chinese,
        status: "unknown",
      }),
    );

    await act(() => setLanguage("en"));
    expect(reloaded.result.current.outgoing[0]?.error).toBe(english);
  });

  it("words an interrupted send and a storage failure in the language on screen", async () => {
    const stored = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    await stored.put(persistedIntent(scope, "local-1", "Was still sending"));
    const outbox = {
      ...stored,
      put: vi
        .fn<(intent: PersistedRoomMessageIntent) => Promise<void>>()
        .mockRejectedValue(new Error("IndexedDB transaction aborted.")),
    } satisfies typeof stored;
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(messageClient().client),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.outgoing[0]?.error).toBe(
        composerMessages.deliveryInterrupted.source,
      ),
    );
    await waitFor(() =>
      expect(result.current.outboxError).toContain(
        "IndexedDB transaction aborted.",
      ),
    );
    const englishOutboxError = result.current.outboxError;

    await act(() => setLanguage("zh-CN"));
    expect(result.current.outgoing[0]?.error).toBe(
      zhCN.composer.deliveryInterrupted,
    );
    // The browser's own words stay; the sentence around them changes.
    expect(result.current.outboxError).toContain(
      "IndexedDB transaction aborted.",
    );
    expect(result.current.outboxError).not.toBe(englishOutboxError);
    await act(() => setLanguage("en"));
  });

  it("keeps the sentence an older client stored with a failed send", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = testOutboxScope("room-1");
    await outbox.put({
      ...persistedIntent(scope, "local-1", "Stored before reasons"),
      error: "A sentence stored by an older client.",
      status: "unknown",
    });
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(messageClient().client),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.outgoing[0]?.error).toBe(
        "A sentence stored by an older client.",
      ),
    );

    await act(() => setLanguage("zh-CN"));
    expect(result.current.outgoing[0]).toMatchObject({
      error: "A sentence stored by an older client.",
      status: "unknown",
    });
    await act(() => setLanguage("en"));
  });

  it("restores a failed Message after remount and retries the original idempotent intent", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockRejectedValueOnce(new Error("Connection lost."))
      .mockResolvedValue({
        message: committedMessage(),
        presentation: { attachments: [], mentions: [] },
      });
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const renderDelivery = () =>
      renderHook(
        () =>
          useRoomMessageDelivery({
            composition: sender(createMessage),
            messagesQueryKey: ["messages"],
            outbox,
            outboxScope: {
              accountId: "account-1",
              roomId: "room-1",
              tenantId: "tenant-1",
            },
            roomId: "room-1",
          }),
        { wrapper },
      );
    const first = renderDelivery();

    act(() => {
      void first.result.current.sendMessage({
        body: "Persist this retry",
        files: [],
        mentions: [],
      });
    });
    await waitFor(() =>
      expect(first.result.current.outgoing[0]?.status).toBe("unknown"),
    );
    const originalKey = createMessage.mock.calls[0]?.[0].idempotencyKey;
    first.unmount();

    const restored = renderDelivery();
    await waitFor(() =>
      expect(restored.result.current.outgoing[0]).toMatchObject({
        body: "Persist this retry",
        status: "unknown",
      }),
    );
    act(() => {
      restored.result.current.retryMessage(
        restored.result.current.outgoing[0]!.clientId,
      );
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledTimes(2));
    expect(createMessage.mock.calls[1]?.[0].idempotencyKey).toBe(originalKey);
    await waitFor(() => expect(restored.result.current.outgoing).toEqual([]));
  });

  it("keeps a durable unknown Message when navigation aborts its send", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = {
      accountId: "account-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const first = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    act(() => {
      void first.result.current.sendMessage({
        body: "Survive navigation",
        files: [],
        mentions: [],
      });
    });
    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    first.unmount();

    await expect(outbox.list(scope)).resolves.toHaveLength(1);
    const restored = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(restored.result.current.outgoing[0]).toMatchObject({
        body: "Survive navigation",
        status: "unknown",
      }),
    );
    restored.unmount();
  });

  it("keeps the original idempotent intent when cancel races an in-flight request", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    const scope = {
      accountId: "account-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const delivery = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    act(() => {
      void delivery.result.current.sendMessage({
        body: "Do not lose this intent",
        files: [],
        mentions: [],
      });
    });
    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    const originalKey = createMessage.mock.calls[0]?.[0].idempotencyKey;
    await act(() =>
      delivery.result.current.cancelMessage(
        delivery.result.current.outgoing[0]!.clientId,
      ),
    );

    expect(delivery.result.current.outgoing[0]).toMatchObject({
      error: expect.stringContaining("may have sent"),
      failure: { reason: "delivery_may_have_reached" },
      heldByPerson: true,
      status: "unknown",
    });
    await expect(outbox.list(scope)).resolves.toMatchObject([
      { idempotencyKey: originalKey, status: "unknown" },
    ]);
    delivery.unmount();

    const restored = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(restored.result.current.outgoing[0]).toMatchObject({
        idempotencyKey: originalKey,
        status: "unknown",
      }),
    );
    restored.unmount();
  });

  it("discards a canceled intent when HTTP delivery has not started", async () => {
    const stored = createMemoryRoomMessageOutbox();
    const scope = {
      accountId: "account-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };
    let finishPersistence!: () => void;
    const persistence = new Promise<void>((resolve) => {
      finishPersistence = resolve;
    });
    const outbox = {
      ...stored,
      put: vi.fn(async (intent: PersistedRoomMessageIntent) => {
        await persistence;
        await stored.put(intent);
      }),
    } satisfies typeof stored;
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>();
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    act(() => {
      void result.current.sendMessage({
        body: "Cancel before HTTP",
        files: [],
        mentions: [],
      });
    });
    await waitFor(() => expect(outbox.put).toHaveBeenCalledOnce());
    let cancel!: Promise<void>;
    act(() => {
      cancel = result.current.cancelMessage(
        result.current.outgoing[0]!.clientId,
      );
    });
    await act(async () => finishPersistence());
    await act(async () => cancel);

    expect(createMessage).not.toHaveBeenCalled();
    expect(result.current.outgoing).toEqual([]);
    await expect(outbox.list(scope)).resolves.toEqual([]);
  });

  it("shows all restored Messages when one normalization write fails", async () => {
    const stored = createMemoryRoomMessageOutbox();
    const scope = {
      accountId: "account-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };
    const first = persistedIntent(scope, "local-1", "First restored Message");
    const second = persistedIntent(scope, "local-2", "Second restored Message");
    await stored.put(first);
    await stored.put(second);
    const outbox = {
      ...stored,
      put: vi
        .fn<(intent: PersistedRoomMessageIntent) => Promise<void>>()
        .mockRejectedValueOnce(new Error("IndexedDB transaction aborted."))
        .mockImplementation((intent) => stored.put(intent)),
    } satisfies typeof stored;
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(messageClient().client),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.outgoing).toHaveLength(2));
    expect(result.current.outgoing).toMatchObject([
      { body: "First restored Message", status: "unknown" },
      { body: "Second restored Message", status: "unknown" },
    ]);
    await waitFor(() =>
      expect(result.current.outboxError).toContain("couldn't be restored"),
    );
  });

  it("does not send before local persistence succeeds and exposes quota failures", async () => {
    const stored = createMemoryRoomMessageOutbox();
    const outbox = {
      clearAccount: (accountId: string) => stored.clearAccount(accountId),
      list: (scope: Parameters<typeof stored.list>[0]) => stored.list(scope),
      put: vi
        .fn()
        .mockRejectedValueOnce(
          new DOMException("Quota exceeded", "QuotaExceededError"),
        )
        .mockImplementation((intent) => stored.put(intent)),
      remove: (scope: Parameters<typeof stored.remove>[0], clientId: string) =>
        stored.remove(scope, clientId),
    } satisfies typeof stored;
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockResolvedValue({
        message: committedMessage(),
        presentation: { attachments: [], mentions: [] },
      });
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: {
            accountId: "account-1",
            roomId: "room-1",
            tenantId: "tenant-1",
          },
          roomId: "room-1",
        }),
      { wrapper },
    );

    await act(async () => {
      expect(
        await result.current.enqueueMessage({
          body: "Persist before send",
          files: [],
          mentions: [],
        }),
      ).toMatchObject({ ok: false });
    });
    expect(createMessage).not.toHaveBeenCalled();
    expect(result.current.outgoing[0]).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Browser storage is full"),
    });

    act(() =>
      result.current.retryMessage(result.current.outgoing[0]!.clientId),
    );
    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    await waitFor(() => expect(result.current.outgoing).toEqual([]));
  });

  it("does not resurrect a committed Outbox entry after attachment progress", async () => {
    const stored = createMemoryRoomMessageOutbox();
    const outbox = {
      clearAccount: vi.fn((accountId: string) =>
        stored.clearAccount(accountId),
      ),
      list: vi.fn((scope) => stored.list(scope)),
      put: vi.fn((intent) => stored.put(intent)),
      remove: vi.fn((scope, clientId) => stored.remove(scope, clientId)),
    } satisfies typeof stored;
    const scope = {
      accountId: "account-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>(
      async ({ onAttachmentProgress, attachments }) => {
        onAttachmentProgress?.(attachments[0]!.clientId, 0.5);
        onAttachmentProgress?.(attachments[0]!.clientId, 1);
        return {
          message: committedMessage(),
          presentation: { attachments: [], mentions: [] },
        };
      },
    );
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: "room-1",
        }),
      { wrapper },
    );

    await act(() =>
      result.current.sendMessage({
        body: "Send attachment",
        files: [new File(["report"], "report.txt")],
        mentions: [],
      }),
    );

    expect(outbox.put).toHaveBeenCalledTimes(2);
    expect(outbox.put.mock.calls[0]?.[0].attachmentInputs).toHaveLength(1);
    expect(outbox.put.mock.calls[1]?.[0]).toMatchObject({
      confirmedMessageId: "message-1",
      attachments: [],
      attachmentInputs: [],
    });
    expect(outbox.remove).toHaveBeenCalledOnce();
    await expect(outbox.list(scope)).resolves.toEqual([]);
  });

  it("reports a full browser without exposing the file path on cleanup", async () => {
    const outbox = createMemoryRoomMessageOutbox();
    vi.spyOn(outbox, "remove").mockRejectedValueOnce(
      new DOMException("private/file.txt", "QuotaExceededError"),
    );
    const { result } = renderStoredDelivery(
      outbox,
      vi.fn().mockResolvedValue({
        message: committedMessage(),
        presentation: { attachments: [], mentions: [] },
      }),
    );
    await act(async () => {
      await result.current.sendMessage({
        body: "Cleanup",
        files: [],
        mentions: [],
      });
    });
    expect(result.current.outgoing[0]).toMatchObject({
      error: "Browser storage is full. Free some space and retry.",
      confirmedMessageId: "message-1",
      body: "",
    });
    expect(JSON.stringify(result.current.outgoing)).not.toContain("private");
  });

  it("retries only local cleanup after a receipt, without another POST", async () => {
    const stored = createMemoryRoomMessageOutbox();
    const outbox = {
      clearAccount: (accountId: string) => stored.clearAccount(accountId),
      list: (scope: Parameters<typeof stored.list>[0]) => stored.list(scope),
      put: (intent: Parameters<typeof stored.put>[0]) => stored.put(intent),
      remove: vi
        .fn()
        .mockRejectedValueOnce(new Error("IndexedDB transaction aborted."))
        .mockImplementation((scope, clientId) =>
          stored.remove(scope, clientId),
        ),
    } satisfies typeof stored;
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockResolvedValue({
        message: committedMessage(),
        presentation: { attachments: [], mentions: [] },
      });
    const onMessageCommitted = vi.fn();
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const scope = {
      accountId: "account-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          onMessageCommitted,
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    await act(() =>
      result.current.sendMessage({
        body: "Committed but not cleared",
        files: [],
        mentions: [],
      }),
    );
    expect(result.current.outgoing[0]).toMatchObject({
      status: "unknown",
      heldByPerson: true,
      confirmedMessageId: "message-1",
      error: expect.stringContaining("Sent, but not cleared"),
    });
    expect(onMessageCommitted).toHaveBeenCalledOnce();
    expect(onMessageCommitted).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "message-1" }),
    );
    await expect(outbox.list(scope)).resolves.toHaveLength(1);

    act(() =>
      result.current.retryMessage(result.current.outgoing[0]!.clientId),
    );
    await waitFor(() => expect(result.current.outgoing).toEqual([]));
    expect(createMessage).toHaveBeenCalledOnce();
    expect(onMessageCommitted).toHaveBeenCalledOnce();
    expect(outbox.remove).toHaveBeenCalledTimes(2);
    expect(outbox.remove.mock.calls[1]).toEqual(outbox.remove.mock.calls[0]);
    await expect(outbox.list(scope)).resolves.toEqual([]);
  });

  it("exposes Outbox restore failures instead of silently hiding saved Messages", async () => {
    const stored = createMemoryRoomMessageOutbox();
    const outbox = {
      ...stored,
      list: vi.fn().mockRejectedValue(new Error("IndexedDB is unavailable.")),
    } satisfies typeof stored;
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(messageClient().client),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: {
            accountId: "account-1",
            roomId: "room-1",
            tenantId: "tenant-1",
          },
          roomId: "room-1",
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(result.current.outboxError).toContain(
        "Couldn't restore unsent messages",
      ),
    );
  });

  it("sends structured references through the live composition", async () => {
    const agent: TeamHubActorRef = {
      display_name: "A1",
      id: "actor-a1",
      kind: "agent",
      tenant_id: "tenant-a",
    };
    const createMessage = vi.fn<TestRouteHandler>(() => ({
      author: {
        display_name: "Alice",
        id: "actor-alice",
        kind: "human",
        tenant_id: "tenant-a",
      },
      created_at: "2026-07-24T10:00:00Z",
      id: "message-1",
      raw_message: "@A1 please review",
      room_id: "room-1",
      segments: [
        {
          content: "@A1",
          target: "actor-a1",
          target_type: "agent",
          type: "reference",
        },
        { content: " please review", type: "text" },
      ],
      tenant_id: "tenant-a",
    }));
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { client } = messageClient(createMessage);
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(client),
          messagesQueryKey: ["messages"],
          roomId: "room-1",
          ...useTestOutbox("room-1"),
        }),
      { wrapper },
    );

    act(() => {
      void result.current.sendMessage({
        body: "@A1 please review",
        files: [],
        mentions: [agent],
      });
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    expect(messageBodies(createMessage)[0]).toEqual({
      raw_message: "@A1 please review",
      segments: [
        {
          content: "@A1",
          target: "actor-a1",
          target_type: "agent",
          type: "reference",
        },
        { content: " please review", type: "text" },
      ],
    });
  });

  it("reports structured mentions only after Message HTTP succeeds", async () => {
    const agent: TeamHubActorRef = {
      display_name: "A1",
      id: "actor-a1",
      kind: "agent",
      tenant_id: "tenant-a",
    };
    const onMessageCommitted = vi.fn();
    const createMessage = vi
      .fn<TestRouteHandler>()
      .mockImplementationOnce(() => {
        throw new Error("offline");
      })
      .mockImplementationOnce(() => committedMessage());
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { client } = messageClient(createMessage);
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: liveComposition(client),
          messagesQueryKey: ["messages"],
          onMessageCommitted,
          roomId: "room-1",
          ...useTestOutbox("room-1"),
        }),
      { wrapper },
    );

    await act(() =>
      result.current.sendMessage({
        body: "@A1 review",
        files: [],
        mentions: [agent],
      }),
    );
    expect(onMessageCommitted).not.toHaveBeenCalled();

    await act(() =>
      result.current.sendMessage({
        body: "@A1 review",
        files: [],
        mentions: [agent],
      }),
    );
    expect(onMessageCommitted).toHaveBeenCalledOnce();
    expect(onMessageCommitted).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: expect.any(String),
        messageId: "message-1",
        mentions: [agent],
      }),
    );
  });

  it("returns ok=false when an in-flight sendMessage is aborted instead of reporting false success (P1-6)", async () => {
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const scope = testOutboxScope("room-abort");
    const outbox = createMemoryRoomMessageOutbox();
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    let sendOutcomePromise!: Promise<{ ok: boolean }>;
    act(() => {
      sendOutcomePromise = result.current.sendMessage({
        body: "Abort me",
        files: [],
        mentions: [],
        messageIdempotencyKey: "idem-abort-check",
      });
    });
    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    await act(() =>
      result.current.cancelMessage(result.current.outgoing[0]!.clientId),
    );
    const outcome = await sendOutcomePromise;
    expect(outcome.ok).toBe(false);
  });

  it("emits retry_started, retry_ended, and committed(createdAt) during real visibilitychange outbox retries (R7 P1-1/P1-2)", async () => {
    const events: Array<{
      readonly createdAt?: string;
      readonly idempotencyKey: string;
      readonly kind?: string;
      readonly messageId?: string;
      readonly roomId: string;
    }> = [];
    const unsubscribe = subscribeCommittedIdempotencyKeys((event) => {
      events.push(event);
    });

    const createdIso = "2026-12-24T03:26:00.050Z";
    let call = 0;
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>(() => {
      call += 1;
      if (call === 1 || call === 2) {
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return Promise.resolve({
        message: {
          attachments: [],
          author: {
            display_name: "You",
            id: "actor-1",
            kind: "human",
            tenant_id: "tenant-1",
          },
          created_at: createdIso,
          id: "msg-vis-committed",
          message_kind: "conversation",
          raw_message: "Retry me on visibility",
          room_id: "room-vis",
          segments: [{ content: "Retry me on visibility", type: "text" }],
          tenant_id: "tenant-1",
        },
        presentation: { attachments: [], mentions: [] },
      });
    });

    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const scope = testOutboxScope("room-vis");
    const outbox = createMemoryRoomMessageOutbox();
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages"],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    let hidden = false;
    const hiddenSpy = vi
      .spyOn(document, "hidden", "get")
      .mockImplementation(() => hidden);

    try {
      // Attempt 1 (direct sendMessage with onCommitted) fails -> unknown status, 0 retry_started events.
      const directCommitted = vi.fn();
      const first = await act(() =>
        result.current.sendMessage({
          body: "Retry me on visibility",
          files: [],
          mentions: [],
          messageIdempotencyKey: "idem-vis-r7",
          onCommitted: directCommitted,
        }),
      );
      expect(first.ok).toBe(false);
      expect(result.current.outgoing[0]?.status).toBe("unknown");
      expect(events).toEqual([]);

      // Visibility retry #1 fails -> emits retry_started followed by retry_ended.
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() =>
        expect(events).toEqual([
          {
            idempotencyKey: "idem-vis-r7",
            kind: "retry_started",
            roomId: "room-vis",
          },
          {
            idempotencyKey: "idem-vis-r7",
            kind: "retry_ended",
            roomId: "room-vis",
          },
        ]),
      );

      // Visibility retry #2 succeeds -> emits retry_started followed by committed with server created_at!
      events.length = 0;
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() =>
        expect(events).toEqual([
          {
            idempotencyKey: "idem-vis-r7",
            kind: "retry_started",
            roomId: "room-vis",
          },
          {
            createdAt: createdIso,
            idempotencyKey: "idem-vis-r7",
            messageId: "msg-vis-committed",
            roomId: "room-vis",
          },
        ]),
      );
    } finally {
      hiddenSpy.mockRestore();
      unsubscribe();
    }
  });

  it("synchronously persists a PII-free 201 receipt before async IDB cleanup and removes it on completion", async () => {
    const scope = testOutboxScope("room-2b-write");
    const storage = createMemoryRoomMessageOutbox();
    let releaseRemove!: () => void;
    const removeGate = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });
    const outbox = {
      ...storage,
      remove: vi.fn(async (s, id) => {
        await removeGate;
        await storage.remove(s, id);
      }),
    };
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockResolvedValue({
        message: {
          ...committedMessage(),
          id: "msg-2b-sync-1",
          raw_message: "Sensitive payroll message",
          room_id: scope.roomId,
        },
        presentation: { attachments: [], mentions: [] },
      });
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages", scope.roomId],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    let sendPromise!: Promise<unknown>;
    act(() => {
      sendPromise = result.current.sendMessage({
        body: "Sensitive payroll message",
        files: [],
        mentions: [],
        messageIdempotencyKey: "idem-2b-sync-1",
      });
    });

    await waitFor(() => expect(outbox.remove).toHaveBeenCalledOnce());
    const rawReceipt = window.sessionStorage.getItem(
      syncDeliveryReceiptStorageKey(scope),
    );
    expect(rawReceipt).not.toBeNull();
    expect(rawReceipt).not.toContain("Sensitive payroll message");
    expect(readSyncDeliveryReceipts(scope)).toMatchObject([
      {
        clientId: "idem-2b-sync-1",
        idempotencyKey: "idem-2b-sync-1",
        serverMessageId: "msg-2b-sync-1",
      },
    ]);

    await act(async () => {
      releaseRemove();
      await sendPromise;
    });
    expect(readSyncDeliveryReceipts(scope)).toEqual([]);
    expect(
      window.sessionStorage.getItem(syncDeliveryReceiptStorageKey(scope)),
    ).toBeNull();
  });

  it("reconciles stale sending/unknown IDB rows on cold load using the synchronous 201 receipt without visibilitychange or fuzzy body matching", async () => {
    const scope = testOutboxScope("room-2b-cold");
    const outbox = createMemoryRoomMessageOutbox();
    const stale2b = {
      ...persistedIntent(scope, "client-2b", "Duplicate body check"),
      idempotencyKey: "idem-2b",
      status: "sending" as const,
    };
    // Another row with IDENTICAL body text but no matching receipt must NOT be
    // fuzzy-matched or blindly auto-resent.
    const unrelatedSameBody = {
      ...persistedIntent(scope, "client-other", "Duplicate body check"),
      idempotencyKey: "idem-other",
      status: "unknown" as const,
    };
    await outbox.put(stale2b);
    await outbox.put(unrelatedSameBody);
    recordSyncDeliveryReceipt(scope, {
      clientId: "client-2b",
      idempotencyKey: "idem-2b",
      serverMessageId: "msg-2b-server",
    });

    const createMessage = vi.fn<RoomMessageSender["createMessage"]>();
    const queryClient = new QueryClient();
    const messagesQueryKey = ["messages", scope.roomId];
    queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
      messagesQueryKey,
      {
        pageParams: [undefined],
        pages: [
          {
            items: [
              {
                ...committedMessage(),
                id: "msg-2b-server",
                raw_message: "Duplicate body check",
                room_id: scope.roomId,
              },
            ],
            page: { has_more: false },
            snapshot_room_seq: 1,
          },
        ],
      },
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey,
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    // Reconciles immediately on cold load even though document.hidden stayed false.
    await waitFor(async () => {
      expect(await outbox.list(scope)).toHaveLength(1);
      expect(result.current.outgoing.map((item) => item.clientId)).toEqual([
        "client-other",
      ]);
    });
    expect(result.current.outgoing[0]?.status).toBe("unknown");
    expect(readSyncDeliveryReceipts(scope)).toEqual([]);
    expect(createMessage).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(messagesQueryKey)?.isInvalidated).toBe(
      false,
    );
  });

  it("reconciles an already-mounted unknown row when authoritative messages update and a matching receipt exists", async () => {
    const scope = testOutboxScope("room-query-reconcile");
    const outbox = createMemoryRoomMessageOutbox();
    await outbox.put({
      ...persistedIntent(scope, "client-q1", "Authoritative update check"),
      idempotencyKey: "idem-q1",
      status: "unknown",
    });
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>();
    const queryClient = new QueryClient();
    const messagesQueryKey = ["messages", scope.roomId];
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey,
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.outgoing).toHaveLength(1));

    // A message cache update without a matching receipt never fuzzy-clears.
    act(() => {
      queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
        messagesQueryKey,
        {
          pageParams: [undefined],
          pages: [
            {
              items: [
                {
                  ...committedMessage(),
                  id: "msg-unrelated",
                  raw_message: "Authoritative update check",
                  room_id: scope.roomId,
                },
              ],
              page: { has_more: false },
              snapshot_room_seq: 1,
            },
          ],
        },
      );
    });
    await act(async () => {});
    expect(result.current.outgoing).toHaveLength(1);

    // Once the exact receipt is present and the authoritative query updates,
    // reconciliation clears the row without posting again.
    recordSyncDeliveryReceipt(scope, {
      clientId: "client-q1",
      idempotencyKey: "idem-q1",
      serverMessageId: "msg-q1-server",
    });
    act(() => {
      queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
        messagesQueryKey,
        {
          pageParams: [undefined],
          pages: [
            {
              items: [
                {
                  ...committedMessage(),
                  id: "msg-q1-server",
                  raw_message: "Authoritative update check",
                  room_id: scope.roomId,
                },
              ],
              page: { has_more: false },
              snapshot_room_seq: 2,
            },
          ],
        },
      );
    });
    await waitFor(() => expect(result.current.outgoing).toEqual([]));
    expect(await outbox.list(scope)).toEqual([]);
    expect(readSyncDeliveryReceipts(scope)).toEqual([]);
    expect(createMessage).not.toHaveBeenCalled();
  });

  it("keeps legacy GET /members verification when supports_membership_review is false and uses inline POST when true", async () => {
    const scope = testOutboxScope("room-membership");
    const audience = [
      { actor_id: "actor-alice", joined_at: "2026-12-20T00:00:00Z" },
    ];
    const createMessage = vi
      .fn<TestRouteHandler>()
      .mockImplementation(() => committedMessage());
    const { queryClient, result, server } = renderLiveDelivery({
      createMessage,
    });
    const members = vi.fn<TestRouteHandler>(() => ({
      items: [
        {
          actor: {
            display_name: "Alice",
            id: "actor-alice",
            kind: "human",
            tenant_id: scope.tenantId,
          },
          joined_at: "2026-12-20T00:00:00Z",
          role: "owner",
          room_id: "room-1",
        },
      ],
      page: { has_more: false },
    }));
    server.on("GET", "/v0/rooms/{roomId}/members", members);

    // supports_membership_review: false -> must still perform GET /members.
    queryClient.setQueryData(roomQueryKey(scope.tenantId, "room-1"), {
      id: "room-1",
      supports_membership_review: false,
    });
    await act(async () => {
      const outcome = await result.current.sendMessage({
        body: "Legacy membership",
        expectedMembership: audience,
        files: [],
        mentions: [],
      });
      expect(outcome.ok).toBe(true);
    });
    expect(members).toHaveBeenCalledTimes(1);
    expect(messageBodies(createMessage)[0]).not.toHaveProperty(
      "expected_membership",
    );

    // supports_membership_review: true -> skips GET /members and sends inline.
    queryClient.setQueryData(roomQueryKey(scope.tenantId, "room-1"), {
      id: "room-1",
      supports_membership_review: true,
    });
    await act(async () => {
      const outcome = await result.current.sendMessage({
        body: "Inline membership",
        expectedMembership: audience,
        files: [],
        mentions: [],
      });
      expect(outcome.ok).toBe(true);
    });
    expect(members).toHaveBeenCalledTimes(1);
    expect(messageBodies(createMessage)[1]).toMatchObject({
      expected_membership: audience,
    });
  });

  it("does not blind auto-resend an unacknowledged unknown row when a tab mounted hidden becomes visible (P1-1)", async () => {
    const scope = testOutboxScope("room-hidden-mount-unacked");
    const outbox = createMemoryRoomMessageOutbox();
    await outbox.put({
      ...persistedIntent(scope, "client-hidden-unacked", "Cold hidden row"),
      idempotencyKey: "idem-hidden-unacked",
      status: "unknown",
    });
    let hidden = true;
    const hiddenSpy = vi
      .spyOn(document, "hidden", "get")
      .mockImplementation(() => hidden);
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockResolvedValue({
        message: committedMessage(),
        presentation: { attachments: [], mentions: [] },
      });
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    try {
      const { result } = renderHook(
        () =>
          useRoomMessageDelivery({
            composition: sender(createMessage),
            messagesQueryKey: ["messages", scope.roomId],
            outbox,
            outboxScope: scope,
            roomId: scope.roomId,
          }),
        { wrapper },
      );
      await waitFor(() => expect(result.current.outgoing).toHaveLength(1));
      act(() => {
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(createMessage).not.toHaveBeenCalled();
      expect(result.current.outgoing).toMatchObject([
        { clientId: "client-hidden-unacked", status: "unknown" },
      ]);
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it("reconciles instead of re-POSTing on away-to-visible return when a matching sync receipt exists", async () => {
    const scope = testOutboxScope("room-away-visible-receipt");
    const outbox = createMemoryRoomMessageOutbox();
    await outbox.put({
      ...persistedIntent(scope, "client-vis", "Returned to foreground"),
      idempotencyKey: "idem-vis",
      status: "unknown",
    });
    let hidden = false;
    const hiddenSpy = vi
      .spyOn(document, "hidden", "get")
      .mockImplementation(() => hidden);
    const createMessage = vi
      .fn<RoomMessageSender["createMessage"]>()
      .mockResolvedValue({
        message: committedMessage(),
        presentation: { attachments: [], mentions: [] },
      });
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    try {
      const { result } = renderHook(
        () =>
          useRoomMessageDelivery({
            composition: sender(createMessage),
            messagesQueryKey: ["messages", scope.roomId],
            outbox,
            outboxScope: scope,
            roomId: scope.roomId,
          }),
        { wrapper },
      );
      await waitFor(() => expect(result.current.outgoing).toHaveLength(1));
      recordSyncDeliveryReceipt(scope, {
        clientId: "client-vis",
        idempotencyKey: "idem-vis",
        serverMessageId: "msg-already-acked",
      });
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(result.current.outgoing).toEqual([]));
      expect(await outbox.list(scope)).toEqual([]);
      expect(createMessage).not.toHaveBeenCalled();
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it("preserves a newer same-clientId intent, outgoing row, and receipt when a stale receipt cleanup runs (P1-2)", async () => {
    const scope = testOutboxScope("room-stale-receipt-race");
    const storage = createMemoryRoomMessageOutbox();
    const staleReceipt = roomMessageReceipt(
      {
        ...persistedIntent(scope, "c1", "First message"),
        idempotencyKey: "k1",
      },
      "msg-k1",
    );
    await storage.put(staleReceipt);
    recordSyncDeliveryReceipt(scope, {
      clientId: "c1",
      idempotencyKey: "k1",
      serverMessageId: "msg-k1",
    });

    // Fail the first cleanup so the stale k1 cleanup notice stays on screen.
    let failNextRemove = true;
    const outbox = {
      ...storage,
      async remove(
        s: Parameters<typeof storage.remove>[0],
        id: string,
        expected?: Parameters<typeof storage.remove>[2],
        takeDraft?: Parameters<typeof storage.remove>[3],
      ) {
        if (failNextRemove) {
          failNextRemove = false;
          throw new DOMException("Transient error");
        }
        return storage.remove(s, id, expected, takeDraft);
      },
    };
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>(
      () => new Promise(() => {}),
    );
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages", scope.roomId],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(result.current.outgoing[0]).toMatchObject({
        clientId: "c1",
        confirmedMessageId: "msg-k1",
        idempotencyKey: "k1",
      }),
    );

    // Meanwhile a newer durable row + sessionStorage receipt with the SAME
    // clientId ("c1") and a DIFFERENT idempotencyKey ("k2") arrives.
    const newerIntent = {
      ...persistedIntent(scope, "c1", "Newer message"),
      idempotencyKey: "k2",
      status: "unknown" as const,
    };
    await storage.put(newerIntent);
    recordSyncDeliveryReceipt(scope, {
      clientId: "c1",
      idempotencyKey: "k2",
      serverMessageId: "msg-k2",
    });

    // Triggering cleanup on the stale k1 row must NEVER delete k2 from IDB
    // or sessionStorage.
    await act(async () => {
      result.current.retryMessage("c1");
    });

    await waitFor(() => expect(result.current.outgoing).toEqual([]));
    expect(await storage.list(scope)).toMatchObject([
      { body: "Newer message", clientId: "c1", idempotencyKey: "k2" },
    ]);
    expect(readSyncDeliveryReceipts(scope)).toMatchObject([
      { clientId: "c1", idempotencyKey: "k2", serverMessageId: "msg-k2" },
    ]);

    // Also prove an in-flight k1 clearReceipt settling AFTER a newer (c1, k2)
    // enters React outgoing + IDB + sessionStorage leaves k2 intact everywhere.
    let releaseStaleRemove!: () => void;
    const staleRemoveGate = new Promise<void>((resolve) => {
      releaseStaleRemove = resolve;
    });
    const storage2 = createMemoryRoomMessageOutbox();
    const outbox2 = {
      ...storage2,
      async remove(
        s: Parameters<typeof storage2.remove>[0],
        id: string,
        expected?: Parameters<typeof storage2.remove>[2],
        takeDraft?: Parameters<typeof storage2.remove>[3],
      ) {
        if (
          typeof expected === "object" &&
          expected !== null &&
          "kind" in expected &&
          expected.idempotencyKey === "k1"
        ) {
          await staleRemoveGate;
        }
        return storage2.remove(s, id, expected, takeDraft);
      },
    };
    const scope2 = testOutboxScope("room-stale-receipt-inflight");
    await storage2.put(
      roomMessageReceipt(
        {
          ...persistedIntent(scope2, "c1", "First message"),
          idempotencyKey: "k1",
        },
        "msg-k1",
      ),
    );
    recordSyncDeliveryReceipt(scope2, {
      clientId: "c1",
      idempotencyKey: "k1",
      serverMessageId: "msg-k1",
    });
    const create2 = vi.fn<RoomMessageSender["createMessage"]>(
      () => new Promise(() => {}),
    );
    const view2 = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(create2),
          messagesQueryKey: ["messages", scope2.roomId],
          outbox: outbox2,
          outboxScope: scope2,
          roomId: scope2.roomId,
        }),
      { wrapper },
    );
    // Wait until k1 restore has passed outbox.get and is stalled inside outbox.remove.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // Start a brand-new send sharing clientId "c1" with a new idempotencyKey "k2".
    act(() => {
      void view2.result.current.sendMessage({
        body: "Newer same clientId",
        clientId: "c1",
        files: [],
        mentions: [],
        messageIdempotencyKey: "k2",
      });
    });
    await waitFor(() =>
      expect(view2.result.current.outgoing).toMatchObject([
        { clientId: "c1", idempotencyKey: "k2", status: "sending" },
      ]),
    );
    recordSyncDeliveryReceipt(scope2, {
      clientId: "c1",
      idempotencyKey: "k2",
      serverMessageId: "msg-k2",
    });
    // Release stale k1 remove: atomic guard returns false and preserves k2 in
    // IDB, React outgoing, and sessionStorage!
    await act(async () => {
      releaseStaleRemove();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(view2.result.current.outgoing).toMatchObject([
      { clientId: "c1", idempotencyKey: "k2", status: "sending" },
    ]);
    expect(await storage2.list(scope2)).toMatchObject([
      { clientId: "c1", idempotencyKey: "k2" },
    ]);
    expect(readSyncDeliveryReceipts(scope2)).toMatchObject([
      { clientId: "c1", idempotencyKey: "k2", serverMessageId: "msg-k2" },
    ]);
    expect(createMessage).not.toHaveBeenCalled();
  });

  it("reconciles acked awaitingQueueCheck rows and prunes orphan sessionStorage receipts on cold restore (P2-1)", async () => {
    const scope = testOutboxScope("room-queue-and-orphan");
    const outbox = createMemoryRoomMessageOutbox();

    // 1. Acked awaitingQueueCheck row with sync receipt -> must be cleaned.
    const ackedQueued = {
      ...persistedIntent(scope, "queued-acked-sync", "Queued acked"),
      awaitingQueueCheck: true,
      heldByPerson: true as const,
      idempotencyKey: "idem-queued-sync",
    };
    // 2. Confirmed awaitingQueueCheck row -> must be cleaned.
    const confirmedQueued = {
      ...roomMessageReceipt(
        {
          ...persistedIntent(scope, "queued-confirmed", "Queued confirmed"),
          idempotencyKey: "idem-queued-confirmed",
        },
        "msg-queued-confirmed",
      ),
      awaitingQueueCheck: true,
    };
    // 3. Unacked awaitingQueueCheck row -> must remain untouched and hidden.
    const unackedQueued = {
      ...persistedIntent(scope, "queued-unacked", "Still queued"),
      awaitingQueueCheck: true,
      heldByPerson: true as const,
      idempotencyKey: "idem-queued-unacked",
    };
    await outbox.put(ackedQueued);
    await outbox.put(confirmedQueued);
    await outbox.put(unackedQueued);

    recordSyncDeliveryReceipt(scope, {
      clientId: "queued-acked-sync",
      idempotencyKey: "idem-queued-sync",
      serverMessageId: "msg-queued-sync",
    });
    // 4. Orphan receipt with no durable IDB row -> must be pruned.
    recordSyncDeliveryReceipt(scope, {
      clientId: "orphan-client",
      idempotencyKey: "idem-orphan",
      serverMessageId: "msg-orphan",
    });

    const createMessage = vi.fn<RoomMessageSender["createMessage"]>();
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages", scope.roomId],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      { wrapper },
    );

    await waitFor(async () => {
      expect(await outbox.list(scope)).toMatchObject([
        { clientId: "queued-unacked", idempotencyKey: "idem-queued-unacked" },
      ]);
    });
    expect(result.current.outgoing).toEqual([]);
    expect(readSyncDeliveryReceipts(scope)).toEqual([]);
    expect(
      window.sessionStorage.getItem(syncDeliveryReceiptStorageKey(scope)),
    ).toBeNull();
    expect(createMessage).not.toHaveBeenCalled();
  });

  it("does not invalidate Room B messages query when Room A restore finishes after a room switch (P2-2)", async () => {
    const scopeA = testOutboxScope("room-switch-a");
    const scopeB = testOutboxScope("room-switch-b");
    const storage = createMemoryRoomMessageOutbox();
    await storage.put({
      ...persistedIntent(scopeA, "client-a", "Room A 2B"),
      idempotencyKey: "idem-a",
      status: "sending",
    });
    recordSyncDeliveryReceipt(scopeA, {
      clientId: "client-a",
      idempotencyKey: "idem-a",
      serverMessageId: "msg-a-missing",
    });

    let releaseRemoveA!: () => void;
    const removeAGate = new Promise<void>((resolve) => {
      releaseRemoveA = resolve;
    });
    const removeSpy = vi.fn(
      async (
        s: Parameters<typeof storage.remove>[0],
        id: string,
        expected?: Parameters<typeof storage.remove>[2],
      ) => {
        if (s.roomId === scopeA.roomId) {
          await removeAGate;
        }
        return storage.remove(s, id, expected);
      },
    );
    const outbox = { ...storage, remove: removeSpy };
    const queryClient = new QueryClient();
    const keyA = ["messages", scopeA.roomId];
    const keyB = ["messages", scopeB.roomId];
    const emptyPage = {
      pageParams: [undefined],
      pages: [{ items: [], page: { has_more: false }, snapshot_room_seq: 1 }],
    };
    queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(keyA, emptyPage);
    queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(keyB, emptyPage);

    const { rerender } = renderHook(
      ({ roomId }: { roomId: string }) =>
        useRoomMessageDelivery({
          composition: sender(vi.fn()),
          messagesQueryKey: ["messages", roomId],
          outbox,
          outboxScope: testOutboxScope(roomId),
          roomId,
        }),
      {
        initialProps: { roomId: scopeA.roomId },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    );

    await waitFor(() => expect(removeSpy).toHaveBeenCalledOnce());
    // Switch from Room A to Room B while Room A's outbox.remove is in flight.
    rerender({ roomId: scopeB.roomId });
    await act(async () => {
      releaseRemoveA();
      await removeSpy.mock.results[0]!.value;
    });

    expect(queryClient.getQueryState(keyB)?.isInvalidated).toBe(false);
  });

  it("atomically fences stale receipt outbox.put so k1 confirmation never overwrites or deletes newer (c1, k2) in IDB, state, or sessionStorage", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const scope = testOutboxScope("room-atomic-receipt-put");
    const browserOutbox = createBrowserRoomMessageOutbox();
    const memoryOutbox = createMemoryRoomMessageOutbox();

    // Direct unit check on BOTH real IndexedDB and memory outbox implementations:
    // receipt puts with a stale idempotencyKey must throw StaleRoomMessageIntent
    // and leave the newer (c1, k2) row untouched.
    const newerDirect = {
      ...persistedIntent(scope, "c-direct", "Newer k2 direct"),
      idempotencyKey: "k2-direct",
      status: "failed" as const,
    };
    const staleDirectReceipt = roomMessageReceipt(
      {
        ...persistedIntent(scope, "c-direct", "Older k1 direct"),
        idempotencyKey: "k1-direct",
      },
      "msg-k1-direct",
    );
    for (const candidateOutbox of [browserOutbox, memoryOutbox]) {
      await candidateOutbox.put(newerDirect);
      await expect(
        candidateOutbox.put(staleDirectReceipt, {
          idempotencyKey: "k1-direct",
          kind: "receipt",
        }),
      ).rejects.toBeInstanceOf(StaleRoomMessageIntent);
      await expect(
        candidateOutbox.put(staleDirectReceipt, "update"),
      ).rejects.toBeInstanceOf(StaleRoomMessageIntent);
      await expect(
        candidateOutbox.put(staleDirectReceipt),
      ).rejects.toBeInstanceOf(StaleRoomMessageIntent);
      expect(await candidateOutbox.get?.(scope, "c-direct")).toMatchObject({
        body: "Newer k2 direct",
        clientId: "c-direct",
        idempotencyKey: "k2-direct",
      });
      await candidateOutbox.remove(scope, "c-direct");
    }

    // End-to-end hook probe against real fake-indexeddb:
    // k1 POST is in flight; right before k1 writes its receipt via outbox.put,
    // a newer durable row (c1, k2) + sessionStorage receipt replaces c1 in IDB.
    // Neither outbox.put(receipt_k1) nor clearReceipt(receipt_k1) may clobber k2.
    let releasePostK1!: (
      result: Awaited<ReturnType<RoomMessageSender["createMessage"]>>,
    ) => void;
    const postK1Promise = new Promise<
      Awaited<ReturnType<RoomMessageSender["createMessage"]>>
    >((resolve) => {
      releasePostK1 = resolve;
    });
    let capturedK1 = "";
    const createMessage = vi.fn<RoomMessageSender["createMessage"]>((input) => {
      capturedK1 = input.idempotencyKey;
      return postK1Promise;
    });

    const newerK2 = {
      ...persistedIntent(scope, "c1", "Newer k2 durable"),
      idempotencyKey: "k2-replacement",
      status: "failed" as const,
    };
    let replacedBeforeReceiptPut = false;
    let observedPutError: unknown;
    const listeners = new Set<() => void>();
    const outbox = {
      ...browserOutbox,
      onRemoval(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async put(
        intent: Parameters<typeof browserOutbox.put>[0],
        guard?: Parameters<typeof browserOutbox.put>[1],
      ) {
        if (
          intent.clientId === "c1" &&
          intent.confirmedMessageId &&
          intent.idempotencyKey === capturedK1 &&
          !replacedBeforeReceiptPut
        ) {
          replacedBeforeReceiptPut = true;
          await browserOutbox.put(newerK2);
          recordSyncDeliveryReceipt(scope, {
            clientId: "c1",
            idempotencyKey: newerK2.idempotencyKey,
            serverMessageId: "msg-k2",
          });
          try {
            return await browserOutbox.put(intent, guard);
          } catch (error) {
            observedPutError = error;
            throw error;
          }
        }
        return browserOutbox.put(intent, guard);
      },
    };

    const queryClient = new QueryClient();
    const { result } = renderHook(
      () =>
        useRoomMessageDelivery({
          composition: sender(createMessage),
          messagesQueryKey: ["messages", scope.roomId],
          outbox,
          outboxScope: scope,
          roomId: scope.roomId,
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    );

    let sendK1Promise!: ReturnType<typeof result.current.sendMessage>;
    act(() => {
      sendK1Promise = result.current.sendMessage({
        body: "First k1 message",
        clientId: "c1",
        files: [],
        mentions: [],
      });
    });

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    expect(capturedK1).toBeTruthy();

    await act(async () => {
      releasePostK1({
        message: {
          ...committedMessage(),
          id: "msg-k1",
          raw_message: "First k1 message",
          room_id: scope.roomId,
        },
        presentation: { attachments: [], mentions: [] },
      });
      await sendK1Promise;
    });

    expect(replacedBeforeReceiptPut).toBe(true);
    expect(observedPutError).toBeInstanceOf(StaleRoomMessageIntent);
    // Durable IDB still holds (c1, k2) (never k2 -> k1 -> empty).
    expect(await browserOutbox.get?.(scope, "c1")).toMatchObject({
      body: "Newer k2 durable",
      clientId: "c1",
      idempotencyKey: "k2-replacement",
    });
    // sessionStorage still holds k2 and cleaned up k1.
    expect(readSyncDeliveryReceipts(scope)).toMatchObject([
      {
        clientId: "c1",
        idempotencyKey: "k2-replacement",
        serverMessageId: "msg-k2",
      },
    ]);

    // And when a fresh unacked k2 row is restored into React state after k1
    // settles, outgoing surfaces k2 cleanly (never dropped).
    clearAllSyncDeliveryReceipts();
    await act(async () => {
      for (const listener of listeners) listener();
    });
    await waitFor(() =>
      expect(result.current.outgoing).toMatchObject([
        {
          body: "Newer k2 durable",
          clientId: "c1",
          idempotencyKey: "k2-replacement",
        },
      ]),
    );
  });
});

function renderStoredDelivery(
  outbox: ReturnType<typeof createMemoryRoomMessageOutbox>,
  create: RoomMessageSender["createMessage"],
) {
  const queryClient = new QueryClient();
  return renderHook(
    (roomId = "room-1") =>
      useRoomMessageDelivery({
        composition: sender(create),
        messagesQueryKey: ["messages"],
        outbox,
        outboxScope: testOutboxScope(roomId),
        roomId,
      }),
    {
      initialProps: "room-1",
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
}

function renderLiveDelivery({
  createMessage,
}: {
  createMessage: TestRouteHandler;
}) {
  const { client, server } = messageClient(createMessage);
  const queryClient = new QueryClient();
  const outbox = createMemoryRoomMessageOutbox();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const view = renderHook(
    () =>
      useRoomMessageDelivery({
        composition: liveComposition(client),
        messagesQueryKey: ["messages"],
        roomId: "room-1",
        outbox,
        outboxScope: testOutboxScope("room-1"),
      }),
    { wrapper },
  );
  return { ...view, outbox, queryClient, server };
}

/**
 * A client whose only route creates Messages, so tests observe the exact HTTP
 * request; any other TeamHub request fails the test.
 */
function messageClient(createMessage?: TestRouteHandler) {
  const server = new TeamHubTestServer();
  if (createMessage)
    server.on("POST", "/v0/rooms/{roomId}/messages", createMessage);
  const client = createHttpTeamHubClient({
    fetchRequest: server.fetch,
    onAuthenticationRequired: () => undefined,
  });
  return { client, server };
}

/** The live adapter over a test client. */
function liveComposition(client: TeamHubClient) {
  return roomMessageSender(client);
}

function messageBodies(createMessage: Mock<TestRouteHandler>) {
  return createMessage.mock.calls.map(
    ([request]) => request.body as TeamHubMessageCreateInput,
  );
}

function idempotencyKeys(server: TeamHubTestServer) {
  return server
    .requestsTo("POST", "/v0/rooms/{roomId}/messages")
    .map((request) => request.headers.get("Idempotency-Key"));
}

function sender(
  createMessage: RoomMessageSender["createMessage"],
): RoomMessageSender {
  return {
    cancelAttachment: async () => undefined,
    createMessage,
    stageAttachment: async () => undefined,
  };
}

function committedMessage() {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human" as const,
      tenant_id: "tenant-a",
    },
    created_at: "2026-07-24T10:00:00Z",
    id: "message-1",
    message_kind: "conversation" as const,
    raw_message: "Review this",
    room_id: "room-1",
    segments: [{ content: "Review this", type: "text" as const }],
    tenant_id: "tenant-a",
  };
}

function persistedIntent(
  scope: PersistedRoomMessageIntent["scope"],
  clientId: string,
  body: string,
): PersistedRoomMessageIntent {
  return {
    attachmentInputs: [],
    attachments: [],
    body,
    clientId,
    contextDocumentVersionIds: [],
    contextMessages: [],
    createdAt: Date.now(),
    documentReferences: [],
    idempotencyKey: `idempotency-${clientId}`,
    mentions: [],
    scope,
    skillReferences: [],
    status: "sending",
    wireBody: body,
  };
}

function testOutboxScope(roomId: string) {
  return { accountId: "account-1", roomId, tenantId: "tenant-1" };
}

/** A fresh Outbox per hook, so no test restores another test's Messages. */
function useTestOutbox(roomId: string) {
  const [outbox] = useState(createMemoryRoomMessageOutbox);
  return { outbox, outboxScope: testOutboxScope(roomId) };
}
