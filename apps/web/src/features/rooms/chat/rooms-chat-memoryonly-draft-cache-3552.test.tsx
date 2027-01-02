// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { Suspense, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoom,
} from "@/features/teamhub/teamhub-types";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  TeamHubTestServer,
  teamHubErrorResponse,
} from "@/test/teamhub-test-server";

import { RoomChromeProvider } from "../room-connectivity";
import {
  clearLocalQueuedPromptsStorage,
  clearRoomDrafts,
  localQueueScopeStorageKey,
  readRoomComposerDraft,
  roomComposerDraftKey,
  writeRoomComposerDraft,
  type LocalQueuePresenceScope,
  type RoomComposerDraft,
  type RoomDraftScope,
} from "../room-drafts";
import { roomMessagesQueryKey } from "../room-queries";
import { RoomCollaborationScope } from "../room-surface-slots";
import { useDraftRoomIds } from "../use-draft-room-ids";
import { useHasStoredLocalQueue } from "../use-room-draft-store";
import { MessageComposer } from "./message-composer";
import {
  clearAllLocalQueuedPrompts,
  clearLocalQueueScope,
  enqueueLocalQueueItem,
  LOCAL_QUEUE_OWNER_KEY,
} from "./model-recovery-lingerx/local-queue-storage";
import { markWithdrawn } from "./retracted-quote-lingerx/quotes";
import { useQuoteGuard } from "./retracted-quote-lingerx/use-quote-guard";
import { RoomChatComposerSection } from "./room-chat-composer-section";
import {
  createTestTeamHubRuntime,
  testQueryClient,
  withoutRealtime,
} from "./room-chat.fixtures";
import { createMemoryRoomMessageOutbox } from "./room-message-outbox";
import { roomMessageSender } from "./room-message-sender";
import {
  useComputerTarget,
  useDraftComputer,
} from "./target-computer/computer-target";
import { useRoomChatConversationState } from "./use-room-chat-conversation-state";
import { useRoomChatData, type RoomChatData } from "./use-room-chat-data";
import type { RoomChatTimelineActions } from "./use-room-chat-timeline-actions";
import { useRoomMessageInteractions } from "./use-room-message-interactions";
import {
  useOptionalVoiceMaterials,
  VoiceMaterialsProvider,
} from "./voice-mode/voice-materials-context";
import { keepUnsentVoiceText } from "./voice-mode/voice-mode-room-sender";

const BASE_ACCOUNT_ID = "account-sec";
const BASE_TENANT_ID = "tenant-sec";

function makeDraft(
  overrides: Partial<RoomComposerDraft> = {},
): RoomComposerDraft {
  return {
    body: "",
    documentContexts: [],
    documentReferences: [],
    mentions: [],
    skillReferences: [],
    ...overrides,
  };
}

function makeMessage(
  id: string,
  roomId: string,
  body: string,
  tenantId = BASE_TENANT_ID,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alex",
      id: "actor-alex",
      kind: "human",
      tenant_id: tenantId,
    },
    created_at: "2026-12-30T10:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: roomId,
    segments: [{ content: body, type: "text" }],
    tenant_id: tenantId,
  };
}

function makeMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("rooms/chat memoryOnly isolation and streaming draft/queue cache", () => {
  beforeEach(() => {
    clearRoomDrafts();
    clearAllLocalQueuedPrompts();
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    clearRoomDrafts();
    clearAllLocalQueuedPrompts();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  describe("P1-1: streaming hot-path draft and local-queue caches", () => {
    it("performs zero localStorage.getItem and zero JSON.parse calls across 40 streaming re-renders on mounted useDraftComputer, useComputerTarget, and useHasStoredLocalQueue", () => {
      const draftScope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId: "room-stream",
        tenantId: BASE_TENANT_ID,
      };
      const queueScope: LocalQueuePresenceScope = {
        accountId: BASE_ACCOUNT_ID,
        roomId: "room-stream",
        sideChatId: null,
        tenantId: BASE_TENANT_ID,
      };
      writeRoomComposerDraft(
        draftScope,
        makeDraft({
          body: "Inspect /tmp/report.txt",
          targetComputerId: "comp_alpha",
        }),
      );
      enqueueLocalQueueItem(queueScope, { body: "Queued follow-up" });

      const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
      const jsonParseSpy = vi.spyOn(JSON, "parse");

      const computers = [
        {
          computer_id: "comp_alpha",
          display_name: "Workstation",
          status: "online" as const,
          upgrade_required: false,
        },
        {
          computer_id: "comp_beta",
          display_name: "Laptop",
          status: "online" as const,
          upgrade_required: false,
        },
      ];

      const { rerender, result, unmount } = renderHook(
        ({ tick, hasFiles }: { hasFiles: boolean; tick: number }) => {
          const targetComputerId = useDraftComputer({
            ...draftScope,
          });
          const computer = useComputerTarget({
            computers,
            hasFiles,
            id: targetComputerId,
            onChange: () => undefined,
            scope: { ...draftScope },
            unavailable: false,
          });
          const hasStoredQueue = useHasStoredLocalQueue(
            { ...queueScope },
            true,
          );
          return {
            blocked: computer.blocked,
            hasStoredQueue,
            targetComputerId,
            tick,
          };
        },
        { initialProps: { hasFiles: false, tick: 0 } },
      );

      expect(result.current.targetComputerId).toBe("comp_alpha");
      expect(result.current.hasStoredQueue).toBe(true);
      expect(result.current.blocked).toBe(false);

      // Clear spies after initial mount hydration.
      getItemSpy.mockClear();
      jsonParseSpy.mockClear();

      for (let tick = 1; tick <= 40; tick += 1) {
        rerender({ hasFiles: tick % 5 === 0, tick });
      }

      expect(getItemSpy).not.toHaveBeenCalled();
      expect(jsonParseSpy).not.toHaveBeenCalled();
      expect(result.current.targetComputerId).toBe("comp_alpha");
      expect(result.current.hasStoredQueue).toBe(true);

      // In-tab writes propagate cleanly without reading localStorage.
      act(() => {
        writeRoomComposerDraft(
          draftScope,
          makeDraft({
            body: "Updated body",
            targetComputerId: "comp_beta",
          }),
        );
      });
      expect(result.current.targetComputerId).toBe("comp_beta");
      expect(getItemSpy).not.toHaveBeenCalled();

      // In-tab local queue clear propagates immediately.
      act(() => {
        clearLocalQueueScope(queueScope);
      });
      expect(result.current.hasStoredQueue).toBe(false);

      // In-tab draft clear propagates cleanly.
      act(() => {
        clearRoomDrafts();
      });
      expect(result.current.targetComputerId).toBeUndefined();

      // Cross-tab storage events refresh both draft and local-queue caches.
      const draftKey = roomComposerDraftKey(draftScope);
      window.localStorage.setItem(
        draftKey,
        JSON.stringify({
          body: "From another tab",
          documentContexts: [],
          documentReferences: [],
          format: "linger-composer-draft-v3",
          mentions: [],
          skillReferences: [],
          targetComputerId: "comp_alpha",
        }),
      );
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: draftKey }));
      });
      expect(result.current.targetComputerId).toBe("comp_alpha");

      const queueKey = localQueueScopeStorageKey(queueScope);
      window.localStorage.setItem(
        LOCAL_QUEUE_OWNER_KEY,
        JSON.stringify({
          accountId: BASE_ACCOUNT_ID,
          schemaVersion: 1,
          tenantId: BASE_TENANT_ID,
        }),
      );
      window.localStorage.setItem(
        queueKey,
        JSON.stringify({
          accountId: BASE_ACCOUNT_ID,
          items: [
            {
              body: "Remote queued",
              createdAt: 1,
              documentReferences: [],
              id: "lq-remote",
              idempotencyKey: "idem-remote",
              mentions: [],
              skillReferences: [],
              updatedAt: 1,
            },
          ],
          pausedReason: "restored_after_reload",
          roomId: queueScope.roomId,
          schemaVersion: 1,
          sideChatId: null,
          tenantId: BASE_TENANT_ID,
        }),
      );
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: queueKey }));
      });
      expect(result.current.hasStoredQueue).toBe(true);

      // Cross-tab storage clear (key: null) resets both caches.
      window.localStorage.clear();
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: null }));
      });
      expect(result.current.targetComputerId).toBeUndefined();
      expect(result.current.hasStoredQueue).toBe(false);

      // Local queue global storage scrub propagates too.
      act(() => {
        enqueueLocalQueueItem(queueScope, { body: "Before logout" });
      });
      expect(result.current.hasStoredQueue).toBe(true);
      act(() => {
        clearLocalQueuedPromptsStorage();
      });
      expect(result.current.hasStoredQueue).toBe(false);

      unmount();
    });

    it("refreshes subscribed persistent draft snapshots when quota eviction removes a sibling draft", () => {
      const evictedScope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId: "room-evicted-sibling",
        tenantId: BASE_TENANT_ID,
      };
      const targetScope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId: "room-eviction-writer",
        tenantId: BASE_TENANT_ID,
      };
      const evictedKey = roomComposerDraftKey(evictedScope);

      window.localStorage.setItem(
        evictedKey,
        JSON.stringify({
          body: "Old stale draft",
          documentContexts: [],
          documentReferences: [],
          format: "linger-composer-draft-v3",
          mentions: [],
          savedAt: Date.now() - 120_000,
          skillReferences: [],
          targetComputerId: "comp_evicted",
        }),
      );

      const { result, unmount } = renderHook(() =>
        useDraftComputer(evictedScope),
      );
      expect(result.current).toBe("comp_evicted");

      const originalSetItem = Storage.prototype.setItem;
      let rejectedOnce = false;
      const setItemSpy = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (
          this: Storage,
          key: string,
          value: string,
        ) {
          if (!rejectedOnce && key === roomComposerDraftKey(targetScope)) {
            rejectedOnce = true;
            const err = new Error("quota");
            err.name = "QuotaExceededError";
            throw err;
          }
          return originalSetItem.call(this, key, value);
        });

      act(() => {
        writeRoomComposerDraft(
          targetScope,
          makeDraft({
            body: "New draft triggering sibling eviction",
          }),
        );
      });

      setItemSpy.mockRestore();
      expect(window.localStorage.getItem(evictedKey)).toBeNull();
      expect(result.current).toBeUndefined();
      unmount();
    });

    it("keeps memoryOnly draft and disabled local-queue hooks completely isolated from window.localStorage and storage events", () => {
      const persistedScope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId: "room-private-cache",
        tenantId: BASE_TENANT_ID,
      };
      const privateScope: RoomDraftScope = {
        ...persistedScope,
        memoryOnly: true,
      };
      const queueScope: LocalQueuePresenceScope = {
        accountId: BASE_ACCOUNT_ID,
        roomId: "room-private-cache",
        sideChatId: null,
        tenantId: BASE_TENANT_ID,
      };

      writeRoomComposerDraft(
        persistedScope,
        makeDraft({
          body: "Disk draft",
          targetComputerId: "comp_from_disk",
        }),
      );
      enqueueLocalQueueItem(queueScope, { body: "Disk queue" });

      const addEventListenerSpy = vi.spyOn(window, "addEventListener");
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
      const jsonParseSpy = vi.spyOn(JSON, "parse");

      const { rerender, result, unmount } = renderHook(
        ({ tick }: { tick: number }) => {
          const targetComputerId = useDraftComputer(privateScope);
          const hasStoredQueue = useHasStoredLocalQueue(queueScope, false);
          return { hasStoredQueue, targetComputerId, tick };
        },
        { initialProps: { tick: 0 } },
      );

      expect(result.current.targetComputerId).toBeUndefined();
      expect(result.current.hasStoredQueue).toBe(false);
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(jsonParseSpy).not.toHaveBeenCalled();
      expect(
        addEventListenerSpy.mock.calls.filter(
          ([type]) => String(type) === "storage",
        ),
      ).toHaveLength(0);

      for (let tick = 1; tick <= 35; tick += 1) {
        rerender({ tick });
      }
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(jsonParseSpy).not.toHaveBeenCalled();

      // Cross-tab storage events never touch memoryOnly drafts.
      const draftKey = roomComposerDraftKey(privateScope);
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: draftKey }));
        window.dispatchEvent(new StorageEvent("storage", { key: null }));
      });
      expect(result.current.targetComputerId).toBeUndefined();
      expect(
        getItemSpy.mock.calls.filter(
          ([key]) =>
            typeof key === "string" &&
            (key.startsWith("linger.room-composer-draft:") ||
              key.startsWith("linger.local-queued-prompts")),
        ),
      ).toEqual([]);

      // In-memory writes to memoryOnly scope still work without touching storage.
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
      getItemSpy.mockClear();
      act(() => {
        writeRoomComposerDraft(
          privateScope,
          makeDraft({
            body: "Private memory draft",
            targetComputerId: "comp_private",
          }),
        );
      });
      expect(result.current.targetComputerId).toBe("comp_private");
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(getItemSpy).not.toHaveBeenCalled();

      unmount();
    });

    it("preserves SecurityError, QuotaExceededError, and corrupt JSON fallbacks in subscribed stores", () => {
      const scope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId: "room-fallback",
        tenantId: BASE_TENANT_ID,
      };
      const draftKey = roomComposerDraftKey(scope);
      window.localStorage.setItem(draftKey, "{corrupt-json");

      const { result, unmount } = renderHook(() => useDraftComputer(scope));
      expect(result.current).toBeUndefined();

      // QuotaExceededError keeps in-tab pending draft readable via cache.
      const setItemSpy = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        });
      act(() => {
        writeRoomComposerDraft(
          scope,
          makeDraft({ body: "Pending", targetComputerId: "comp_pending" }),
        );
      });
      setItemSpy.mockRestore();
      expect(result.current).toBe("comp_pending");
      unmount();

      // SecurityError on localStorage getter falls back cleanly to empty/false.
      const originalStorage = window.localStorage;
      defineGlobalProperty(window, "localStorage", {
        configurable: true,
        get() {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
      try {
        const deniedHook = renderHook(() => ({
          computerId: useDraftComputer({
            ...scope,
            roomId: "room-denied",
          }),
          hasQueue: useHasStoredLocalQueue({
            accountId: BASE_ACCOUNT_ID,
            roomId: "room-denied",
            tenantId: BASE_TENANT_ID,
          }),
        }));
        expect(deniedHook.result.current.computerId).toBeUndefined();
        expect(deniedHook.result.current.hasQueue).toBe(false);
        deniedHook.unmount();
      } finally {
        defineGlobalProperty(window, "localStorage", {
          configurable: true,
          value: originalStorage,
        });
      }
    });
  });

  describe("P1-2: useQuoteGuard preserves memoryOnly and never leaks localStorage secrets on 404", () => {
    it("never reads localStorage, never overwrites private composer draft, and skips window storage listener in memoryOnly rooms", async () => {
      const roomId = "room-btw";
      const persistedScope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId,
        tenantId: BASE_TENANT_ID,
      };
      const privateScope: RoomDraftScope = {
        ...persistedScope,
        memoryOnly: true,
      };
      const diskQuotedMessage = makeMessage(
        "msg-disk-404",
        roomId,
        "DISK_SECRET_QUOTED_LINE",
      );
      const diskSecretBody = "> DISK_SECRET_QUOTED_LINE\n\nSECRET_DISK_DRAFT";
      writeRoomComposerDraft(
        persistedScope,
        makeDraft({
          body: diskSecretBody,
          contextMessages: [diskQuotedMessage],
          inlineQuotes: [
            { messageId: "msg-disk-404", text: "> DISK_SECRET_QUOTED_LINE" },
          ],
        }),
      );
      writeRoomComposerDraft(
        privateScope,
        makeDraft({
          body: "PRIVATE_COMPOSER_TEXT",
        }),
      );

      const server = new TeamHubTestServer().on(
        "GET",
        "/v0/rooms/{roomId}/messages/{messageId}",
        () => teamHubErrorResponse(404, "MESSAGE_NOT_FOUND", "Gone"),
      );
      const client = createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      });
      const cache = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const outbox = createMemoryRoomMessageOutbox();
      const onQuoteExpired = vi.fn();

      const addEventListenerSpy = vi.spyOn(window, "addEventListener");
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

      const { rerender, result, unmount } = renderHook(
        ({ memoryOnly }: { memoryOnly: boolean }) =>
          useQuoteGuard(
            client,
            {
              accountId: BASE_ACCOUNT_ID,
              memoryOnly,
              roomId,
              tenantId: BASE_TENANT_ID,
            },
            {
              accountId: BASE_ACCOUNT_ID,
              memoryOnly,
              roomId,
              tenantId: BASE_TENANT_ID,
            },
            outbox,
            [],
            vi.fn(),
            onQuoteExpired,
            vi.fn(),
          ),
        {
          initialProps: { memoryOnly: true },
          wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={cache}>{children}</QueryClientProvider>
          ),
        },
      );

      // Must NOT attach window storage listener or touch localStorage.
      expect(
        addEventListenerSpy.mock.calls.filter(
          ([type]) => String(type) === "storage",
        ),
      ).toHaveLength(0);
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();

      // Trigger 404 withdrawal for the message quoted in localStorage.
      act(() => {
        markWithdrawn(
          cache,
          { roomId, tenantId: BASE_TENANT_ID },
          "msg-disk-404",
        );
      });

      // Wait a microtask/tick to confirm nothing fires.
      await act(async () => {
        await Promise.resolve();
      });
      expect(onQuoteExpired).not.toHaveBeenCalled();
      expect(result.current.quoteExpired).toBe(false);
      expect(readRoomComposerDraft(privateScope).body).toBe(
        "PRIVATE_COMPOSER_TEXT",
      );
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();

      // Genuine private retracted quotes in privateDrafts still expire cleanly
      // without touching window.localStorage.
      const privateQuotePrefix = "> Private retracted note";
      writeRoomComposerDraft(
        privateScope,
        makeDraft({
          body: `${privateQuotePrefix}\n\nKeep private reply`,
          inlineQuotes: [
            { messageId: "msg-private-404", text: privateQuotePrefix },
          ],
        }),
      );
      act(() => {
        markWithdrawn(
          cache,
          { roomId, tenantId: BASE_TENANT_ID },
          "msg-private-404",
        );
      });
      await waitFor(() => {
        expect(onQuoteExpired).toHaveBeenCalledWith(
          "msg-private-404",
          "Keep private reply",
        );
      });
      expect(readRoomComposerDraft(privateScope).body).toBe(
        "Keep private reply",
      );
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();

      // Toggling false -> true detaches the window storage listener cleanly.
      const removeEventListenerSpy = vi.spyOn(window, "removeEventListener");
      rerender({ memoryOnly: false });
      expect(
        addEventListenerSpy.mock.calls.filter(
          ([type]) => String(type) === "storage",
        ),
      ).toHaveLength(1);
      rerender({ memoryOnly: true });
      expect(
        removeEventListenerSpy.mock.calls.filter(
          ([type]) => String(type) === "storage",
        ),
      ).toHaveLength(1);

      unmount();
    });
  });

  describe("P1-3: useRoomChatData, RoomCollaborationScope, VoiceMaterialsProvider, and voice sender preserve memoryOnly", () => {
    it.each([
      {
        label: "memory_excluded: true",
        roomOverrides: { memory_excluded: true, side_chat_kind: undefined },
      },
      {
        label: 'side_chat_kind: "btw"',
        roomOverrides: {
          memory_excluded: false,
          side_chat_kind: "btw" as const,
        },
      },
    ])(
      "useRoomChatData with $label never reads localStorage draft and never triggers GET /v0/documents/* from localStorage draft refs",
      async ({ roomOverrides }) => {
        const runtime = createTestTeamHubRuntime();
        const accountId = runtime.seed.identity.account.id;
        const tenantId = runtime.seed.tenant.id;
        const roomId = "room-btw-docs";
        const baseRoom = runtime.seed.rooms[0]!;
        const secretDocId = "doc-secret-leak";

        writeRoomComposerDraft(
          { accountId, memoryOnly: false, roomId, tenantId },
          makeDraft({
            body: "Check @SecretDoc",
            documentReferences: [
              { documentId: secretDocId, token: "@SecretDoc" },
            ],
          }),
        );

        const requestedDocumentIds: string[] = [];
        runtime.server.on("GET", "/v0/rooms/{roomId}", ({ params }) => ({
          ...baseRoom,
          id: params.roomId!,
          ...roomOverrides,
        }));
        runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
          items: [],
          page: { has_more: false },
        }));
        runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
          items: [],
        }));
        runtime.server.on("GET", "/v0/rooms/{roomId}/documents", () => ({
          items: [],
        }));
        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/skill-manifests",
          () => ({
            items: [],
          }),
        );
        runtime.server.on("GET", "/v0/tenants/{tenantId}/actors", () => ({
          items: [],
        }));
        runtime.server.on("GET", "/v0/documents/{documentId}", ({ params }) => {
          requestedDocumentIds.push(params.documentId!);
          return teamHubErrorResponse(404, "DOCUMENT_NOT_FOUND", "Missing");
        });

        const draftKey = roomComposerDraftKey({
          accountId,
          memoryOnly: false,
          roomId,
          tenantId,
        });
        const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
        const queryClient = testQueryClient();

        function Probe() {
          const data = useRoomChatData();
          return <output data-testid="probe-room-id">{data.roomId}</output>;
        }

        const outletValue = {
          focusPanelMessageId: null,
          lastAppliedRoomSeq: 0,
          messagePresentations: {},
          openPanelTab: vi.fn(),
          openProfile: vi.fn(),
          prefetchPanel: vi.fn(),
          recordMessagePresentation: vi.fn(),
          registerComposerDraftInserter: vi.fn(),
          registerComposerFocuser: vi.fn(),
          status: "connected" as const,
        };

        render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={withoutRealtime(runtime)}>
              <RoomChromeProvider value={outletValue}>
                <MemoryRouter
                  initialEntries={[`/t/${tenantId}/rooms/${roomId}/chat`]}
                >
                  <Routes>
                    <Route
                      element={
                        <Suspense fallback={null}>
                          <Probe />
                        </Suspense>
                      }
                      path="/t/:tenantId/rooms/:roomId/chat"
                    />
                  </Routes>
                </MemoryRouter>
              </RoomChromeProvider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        expect(await screen.findByTestId("probe-room-id")).toHaveTextContent(
          roomId,
        );
        await waitFor(() => {
          expect(queryClient.isFetching()).toBe(0);
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(
          getItemSpy.mock.calls.filter(([key]) => key === draftKey),
        ).toHaveLength(0);
        expect(requestedDocumentIds).toEqual([]);
      },
    );

    it("useRoomChatData with a persistent room resolves localStorage draft document refs (positive control)", async () => {
      const runtime = createTestTeamHubRuntime();
      const accountId = runtime.seed.identity.account.id;
      const tenantId = runtime.seed.tenant.id;
      const roomId = "room-normal-docs";
      const baseRoom = runtime.seed.rooms[0]!;
      const docId = "doc-normal-ref";

      writeRoomComposerDraft(
        { accountId, memoryOnly: false, roomId, tenantId },
        makeDraft({
          body: "Check @NormalDoc",
          documentReferences: [{ documentId: docId, token: "@NormalDoc" }],
        }),
      );

      const requestedDocumentIds: string[] = [];
      runtime.server.on("GET", "/v0/rooms/{roomId}", ({ params }) => ({
        ...baseRoom,
        id: params.roomId!,
        memory_excluded: false,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
        items: [],
        page: { has_more: false },
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [],
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/documents", () => ({
        items: [],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/skill-manifests",
        () => ({
          items: [],
        }),
      );
      runtime.server.on("GET", "/v0/tenants/{tenantId}/actors", () => ({
        items: [],
      }));
      runtime.server.on("GET", "/v0/documents/{documentId}", ({ params }) => {
        requestedDocumentIds.push(params.documentId!);
        return {
          capabilities: { manage: true, use_as_context: true },
          created_at: "2026-12-30T10:00:00Z",
          current_version_id: "ver-1",
          from: [],
          id: params.documentId!,
          status: "active",
          tenant_id: tenantId,
          title: "NormalDoc",
          updated_at: "2026-12-30T10:00:00Z",
        };
      });

      const queryClient = testQueryClient();
      function Probe() {
        const data = useRoomChatData();
        return <output data-testid="probe-normal-room">{data.roomId}</output>;
      }
      const outletValue = {
        focusPanelMessageId: null,
        lastAppliedRoomSeq: 0,
        messagePresentations: {},
        openPanelTab: vi.fn(),
        openProfile: vi.fn(),
        prefetchPanel: vi.fn(),
        recordMessagePresentation: vi.fn(),
        registerComposerDraftInserter: vi.fn(),
        registerComposerFocuser: vi.fn(),
        status: "connected" as const,
      };

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={withoutRealtime(runtime)}>
            <RoomChromeProvider value={outletValue}>
              <MemoryRouter
                initialEntries={[`/t/${tenantId}/rooms/${roomId}/chat`]}
              >
                <Routes>
                  <Route
                    element={
                      <Suspense fallback={null}>
                        <Probe />
                      </Suspense>
                    }
                    path="/t/:tenantId/rooms/:roomId/chat"
                  />
                </Routes>
              </MemoryRouter>
            </RoomChromeProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByTestId("probe-normal-room")).toHaveTextContent(
        roomId,
      );
      await waitFor(() => {
        expect(requestedDocumentIds).toEqual([docId]);
      });
    });

    it("RoomCollaborationScope, VoiceMaterialsProvider.store(), and keepUnsentVoiceText never read or write localStorage when memoryOnly is true", () => {
      const storage = makeMemoryStorage();
      defineGlobalProperty(window, "localStorage", {
        configurable: true,
        value: storage,
      });

      const roomId = "room-voice-private";
      const persistedScope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId,
        tenantId: BASE_TENANT_ID,
      };
      const privateScope: RoomDraftScope = {
        ...persistedScope,
        memoryOnly: true,
      };
      writeRoomComposerDraft(
        persistedScope,
        makeDraft({
          voiceMaterials: [
            {
              id: "vm-disk",
              messageId: "msg-disk",
              quote: "DISK_VOICE_SECRET",
              title: "Disk",
            },
          ],
        }),
      );
      const draftKey = roomComposerDraftKey(persistedScope);
      const beforeRaw = storage.getItem(draftKey);

      const getItemSpy = vi.spyOn(storage, "getItem");
      const setItemSpy = vi.spyOn(storage, "setItem");

      let captured!: ReturnType<typeof useOptionalVoiceMaterials>;
      function Capture() {
        captured = useOptionalVoiceMaterials();
        return null;
      }

      const baseRoom: TeamHubRoom = {
        created_at: "2026-12-30T10:00:00Z",
        created_by: {
          display_name: "Alex",
          id: "actor-alex",
          kind: "human",
          tenant_id: BASE_TENANT_ID,
        },
        id: roomId,
        kind: "room",
        memory_excluded: true,
        name: "Private Room",
        participation: "joined",
        tenant_id: BASE_TENANT_ID,
        updated_at: "2026-12-30T10:00:00Z",
      };

      const view = render(
        <RoomCollaborationScope
          accountId={BASE_ACCOUNT_ID}
          room={baseRoom}
          tenantId={BASE_TENANT_ID}
          voiceEnabled
        >
          <Capture />
        </RoomCollaborationScope>,
      );

      expect(captured?.materials).toEqual([]);
      expect(getItemSpy).not.toHaveBeenCalled();

      act(() => {
        expect(
          captured!.addSelection({
            messageId: "msg-private",
            quote: "PRIVATE_VOICE_MATERIAL",
            title: "Private",
          }),
        ).toBe(true);
      });

      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(storage.getItem(draftKey)).toBe(beforeRaw);
      expect(storage.getItem(draftKey)).not.toContain("PRIVATE_VOICE_MATERIAL");
      expect(readRoomComposerDraft(privateScope).voiceMaterials).toEqual([
        expect.objectContaining({
          messageId: "msg-private",
          quote: "PRIVATE_VOICE_MATERIAL",
        }),
      ]);

      // Direct VoiceMaterialsProvider also preserves memoryOnly and remounts on toggle.
      view.rerender(
        <VoiceMaterialsProvider enabled scope={privateScope}>
          <Capture />
        </VoiceMaterialsProvider>,
      );
      expect(captured?.materials).toHaveLength(1);
      expect(captured?.materials[0]?.quote).toBe("PRIVATE_VOICE_MATERIAL");

      // Toggling memoryOnly true -> false remounts provider cleanly and loads disk materials without leaking private ones.
      view.rerender(
        <VoiceMaterialsProvider enabled scope={persistedScope}>
          <Capture />
        </VoiceMaterialsProvider>,
      );
      expect(captured?.materials).toHaveLength(1);
      expect(captured?.materials[0]?.quote).toBe("DISK_VOICE_SECRET");

      // keepUnsentVoiceText with memoryOnly: true never writes to window.localStorage.
      setItemSpy.mockClear();
      keepUnsentVoiceText(
        {
          accountId: BASE_ACCOUNT_ID,
          memoryOnly: true,
          roomId,
          roomName: "Private Room",
          tenantId: BASE_TENANT_ID,
        },
        { body: "", documentReferences: [], mentions: [] },
        "UNSENT_PRIVATE_VOICE_DICTATION",
      );
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(storage.getItem(draftKey)).not.toContain(
        "UNSENT_PRIVATE_VOICE_DICTATION",
      );
      expect(readRoomComposerDraft(privateScope).body).toBe(
        "UNSENT_PRIVATE_VOICE_DICTATION",
      );

      // useDraftRoomIds ignores memoryOnly draft updates so they cannot pollute or erase persistent indicators.
      const { result: draftIds } = renderHook(() =>
        useDraftRoomIds(BASE_ACCOUNT_ID, BASE_TENANT_ID),
      );
      expect(draftIds.current.has(roomId)).toBe(false);
      act(() => {
        writeRoomComposerDraft(
          privateScope,
          makeDraft({ body: "Private text should not mark sidebar" }),
        );
      });
      expect(draftIds.current.has(roomId)).toBe(false);
    });
  });

  describe("P1-4: MessageComposer, RoomChatComposerSection, and useRoomMessageInteractions isolate memory_excluded toggles", () => {
    function setupMountedRoomHarness(initialPersistedDraft?: {
      body?: string;
      contextMessages?: TeamHubMessage[];
    }) {
      const testRuntime = createTestTeamHubRuntime();
      const runtime = withoutRealtime(testRuntime);
      const queryClient = testQueryClient();
      const composition = roomMessageSender(runtime.client);
      const baseRoom = testRuntime.seed.rooms[0]!;
      const accountId = testRuntime.seed.identity.account.id;
      const tenantId = testRuntime.seed.tenant.id;
      const roomId = "room-toggle-isolation";
      const baseMembers = testRuntime.seed.membersByRoom.get(baseRoom.id) ?? [];

      const persistedScope: RoomDraftScope = {
        accountId,
        memoryOnly: false,
        roomId,
        tenantId,
      };
      const privateScope: RoomDraftScope = {
        ...persistedScope,
        memoryOnly: true,
      };

      if (initialPersistedDraft) {
        writeRoomComposerDraft(
          persistedScope,
          makeDraft({
            body: initialPersistedDraft.body ?? "",
            contextMessages: initialPersistedDraft.contextMessages,
          }),
        );
      }

      const outletValue = {
        focusPanelMessageId: null,
        lastAppliedRoomSeq: 0,
        messagePresentations: {},
        openPanelTab: vi.fn(),
        openProfile: vi.fn(),
        prefetchPanel: vi.fn(),
        recordMessagePresentation: vi.fn(),
        registerComposerDraftInserter: vi.fn(),
        registerComposerFocuser: vi.fn(),
        status: "connected" as const,
      };

      let latestInteractions!: ReturnType<typeof useRoomMessageInteractions>;

      function MountedRoomComposer({
        memoryExcluded,
        streamingText,
      }: {
        memoryExcluded: boolean;
        streamingText?: string;
      }) {
        const room: TeamHubRoom = {
          ...baseRoom,
          id: roomId,
          memory_excluded: memoryExcluded,
          participation: "joined",
          tenant_id: tenantId,
        };
        const streamMessages =
          streamingText === undefined
            ? []
            : [makeMessage("msg-stream", roomId, streamingText, tenantId)];
        const data: RoomChatData = {
          actorItems: [],
          client: runtime.client,
          composerDocuments: [],
          composition,
          createIssueMessage: null,
          draftDocumentIssues: new Map(),
          forwardMessage: null,
          identity: testRuntime.seed.identity,
          lastAppliedRoomSeq: 0,
          linkedInTimeline: false,
          linkedMessage: { data: undefined } as RoomChatData["linkedMessage"],
          linkedMessageId: null,
          members: {
            items: baseMembers,
            page: { has_more: false },
            snapshot_room_seq: undefined,
          },
          messages: {
            data: {
              pageParams: [undefined],
              pages: [{ items: streamMessages }],
            },
          } as unknown as RoomChatData["messages"],
          messagesQuery: {
            queryKey: roomMessagesQueryKey(tenantId, roomId),
          } as unknown as RoomChatData["messagesQuery"],
          navigate: vi.fn(),
          navigation: {
            clearLinkedMessage: vi.fn(),
            focusMessage: vi.fn(),
            linkedJumpNonce: 0,
            linkedMessageId: undefined,
            openAgentActivity: vi.fn(),
            openAgentInfo: vi.fn(),
            openDocument: vi.fn(),
            openDocumentContext: vi.fn(),
            openLiveActivity: vi.fn(),
            openMessageFile: vi.fn(),
            openThread: vi.fn(),
            previewArtifact: vi.fn(),
          } as unknown as RoomChatData["navigation"],
          onDocumentQueryChange: vi.fn(),
          onLoadMoreDocuments: vi.fn(),
          openPanelTab: vi.fn(),
          prefetchPanel: vi.fn(),
          queryClient,
          recordMessagePresentation: vi.fn(),
          room,
          roomDocuments: {
            data: { items: [] },
            isPending: false,
            isSuccess: true,
          } as unknown as RoomChatData["roomDocuments"],
          roomId,
          roomMessagePresentations: {},
          setCreateIssueMessage: vi.fn(),
          setForwardMessage: vi.fn(),
          shareableDocuments: {
            errorUpdatedAt: 0,
            isError: false,
            refetch: vi.fn(),
          } as unknown as RoomChatData["shareableDocuments"],
          skillManifests: {
            data: [],
          } as unknown as RoomChatData["skillManifests"],
          tenantId,
        };
        const state = useRoomChatConversationState(data);
        latestInteractions = state.interactions;
        return (
          <RoomChatComposerSection
            actions={
              {
                actorDisplayNames: {},
                directAgentRegistration: undefined,
                directPeerState: state.directPeerState,
                focusComposerOnEntry: false,
                openActorProfile: vi.fn(),
                sendMessage: vi.fn(),
              } as unknown as RoomChatTimelineActions
            }
            data={data}
            onStarterAvailabilityChange={vi.fn()}
            state={state}
          />
        );
      }

      function renderTree(memoryExcluded: boolean, streamingText?: string) {
        return (
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RoomChromeProvider value={outletValue}>
                <MemoryRouter>
                  <MountedRoomComposer
                    memoryExcluded={memoryExcluded}
                    streamingText={streamingText}
                  />
                </MemoryRouter>
              </RoomChromeProvider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        );
      }

      const view = render(renderTree(false));
      return {
        draftKey: roomComposerDraftKey(persistedScope),
        getInteractions: () => latestInteractions,
        persistedScope,
        privateScope,
        rerenderWithMemoryExcluded: (
          memoryExcluded: boolean,
          streamingText?: string,
        ) => view.rerender(renderTree(memoryExcluded, streamingText)),
        roomId,
        tenantId,
      };
    }

    it("full mounted RoomChatComposerSection performs zero localStorage.getItem and zero JSON.parse across 40 streaming re-renders", () => {
      const { persistedScope, rerenderWithMemoryExcluded, tenantId } =
        setupMountedRoomHarness({
          body: "Inspect /tmp/stream.log",
        });
      writeRoomComposerDraft(
        persistedScope,
        makeDraft({
          body: "Inspect /tmp/stream.log",
          targetComputerId: "comp_stream",
        }),
      );
      // Seed matching local-queue owner metadata (without mounting LocalQueueBar)
      // so an uncached hasStoredLocalQueue() call in render would execute
      // getItem(ownerKey) + JSON.parse(ownerRaw) + getItem(scopeKey) every tick.
      window.localStorage.setItem(
        LOCAL_QUEUE_OWNER_KEY,
        JSON.stringify({
          accountId: persistedScope.accountId,
          schemaVersion: 1,
          tenantId,
        }),
      );
      rerenderWithMemoryExcluded(false, "Chunk 0");

      const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
      const jsonParseSpy = vi.spyOn(JSON, "parse");
      getItemSpy.mockClear();
      jsonParseSpy.mockClear();

      for (let tick = 1; tick <= 40; tick += 1) {
        rerenderWithMemoryExcluded(false, `Streaming token chunk ${tick}`);
      }

      const draftOrQueueReads = getItemSpy.mock.calls.filter(
        ([key]) =>
          typeof key === "string" &&
          (key.startsWith("linger.room-composer-draft:") ||
            key.startsWith("linger.local-queued-prompts")),
      );
      expect(draftOrQueueReads).toEqual([]);
      expect(jsonParseSpy).not.toHaveBeenCalled();
    });

    it("toggling memory_excluded false -> true -> false never persists memoryOnly text into window.localStorage when typing afterwards", () => {
      const { draftKey, privateScope, rerenderWithMemoryExcluded } =
        setupMountedRoomHarness();

      const editor = () =>
        screen.getByRole<HTMLTextAreaElement>("textbox", {
          name: /message/i,
        });
      expect(editor().value).toBe("");

      // Toggle to memory_excluded: true and type secret text.
      rerenderWithMemoryExcluded(true);
      fireEvent.change(editor(), {
        target: { value: "TOP_SECRET_WHILE_MEMORY_ONLY" },
      });
      expect(editor().value).toBe("TOP_SECRET_WHILE_MEMORY_ONLY");
      expect(readRoomComposerDraft(privateScope).body).toBe(
        "TOP_SECRET_WHILE_MEMORY_ONLY",
      );
      expect(window.localStorage.getItem(draftKey)).toBeNull();

      // Toggle back to memory_excluded: false — composer MUST remount cleanly without the secret text.
      rerenderWithMemoryExcluded(false);
      expect(editor().value).toBe("");

      // Typing "!" in non-memoryOnly mode writes ONLY "!" and ZERO secret text to localStorage.
      fireEvent.change(editor(), { target: { value: "!" } });
      const storedRaw = window.localStorage.getItem(draftKey) ?? "";
      expect(storedRaw).toContain('"body":"!"');
      expect(storedRaw).not.toContain("TOP_SECRET_WHILE_MEMORY_ONLY");
    });

    it("isolates both composer text and useRoomMessageInteractions contextMessages across memory_excluded false -> true -> false", () => {
      const persistedQuote = makeMessage(
        "msg-persisted-quote",
        "room-toggle-isolation",
        "Persisted reply target",
      );
      const privateQuote = makeMessage(
        "msg-private-quote",
        "room-toggle-isolation",
        "Private reply target",
      );
      const {
        draftKey,
        getInteractions,
        persistedScope,
        privateScope,
        rerenderWithMemoryExcluded,
      } = setupMountedRoomHarness({
        body: "PERSISTED_BEFORE_TOGGLE",
        contextMessages: [persistedQuote],
      });

      const editor = () =>
        screen.getByRole<HTMLTextAreaElement>("textbox", {
          name: /message/i,
        });
      expect(editor().value).toBe("PERSISTED_BEFORE_TOGGLE");
      expect(
        getInteractions().selectedContextMessages.map((item) => item.id),
      ).toEqual(["msg-persisted-quote"]);

      // Toggle false -> true: zero stale persistent draft or reply context visible.
      rerenderWithMemoryExcluded(true);
      expect(editor().value).toBe("");
      expect(getInteractions().selectedContextMessages).toEqual([]);

      // Edit draft and stage reply in memoryOnly mode: zero localStorage writes.
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
      fireEvent.change(editor(), {
        target: { value: "TOP_SECRET_WHILE_MEMORY_ONLY" },
      });
      act(() => {
        getInteractions().holdReply(privateQuote);
      });
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(
        getInteractions().selectedContextMessages.map((item) => item.id),
      ).toEqual(["msg-private-quote"]);
      expect(readRoomComposerDraft(privateScope).body).toBe(
        "TOP_SECRET_WHILE_MEMORY_ONLY",
      );
      setItemSpy.mockRestore();

      // Toggle true -> false: persistent draft & context restore cleanly without private data.
      rerenderWithMemoryExcluded(false);
      expect(editor().value).toBe("PERSISTED_BEFORE_TOGGLE");
      expect(
        getInteractions().selectedContextMessages.map((item) => item.id),
      ).toEqual(["msg-persisted-quote"]);

      // Typing "!" persists only the non-memoryOnly draft.
      fireEvent.change(editor(), {
        target: { value: "PERSISTED_BEFORE_TOGGLE!" },
      });
      const storedRaw = window.localStorage.getItem(draftKey) ?? "";
      expect(storedRaw).toContain("PERSISTED_BEFORE_TOGGLE!");
      expect(storedRaw).not.toContain("TOP_SECRET_WHILE_MEMORY_ONLY");
      expect(storedRaw).not.toContain("msg-private-quote");
      expect(readRoomComposerDraft(persistedScope).body).toBe(
        "PERSISTED_BEFORE_TOGGLE!",
      );
    });

    it("standalone MessageComposer remounts MessageComposerContent when historyScope.memoryOnly toggles", () => {
      const baseScope: RoomDraftScope = {
        accountId: BASE_ACCOUNT_ID,
        memoryOnly: false,
        roomId: "room-standalone",
        tenantId: BASE_TENANT_ID,
      };
      const view = render(
        <MessageComposer
          historyScope={baseScope}
          initialValue="Persistent initial"
          onSend={vi.fn()}
        />,
      );
      const editor = () =>
        screen.getByLabelText<HTMLTextAreaElement>("Message Room");
      expect(editor().value).toBe("Persistent initial");

      view.rerender(
        <MessageComposer
          historyScope={{ ...baseScope, memoryOnly: true }}
          initialValue=""
          onSend={vi.fn()}
        />,
      );
      expect(editor().value).toBe("");
      fireEvent.change(editor(), {
        target: { value: "TOP_SECRET_WHILE_MEMORY_ONLY" },
      });
      expect(editor().value).toBe("TOP_SECRET_WHILE_MEMORY_ONLY");

      view.rerender(
        <MessageComposer
          historyScope={{ ...baseScope, memoryOnly: false }}
          initialValue="Persistent initial"
          onSend={vi.fn()}
        />,
      );
      expect(editor().value).toBe("Persistent initial");
    });
  });
});
