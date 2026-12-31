import type { Audience } from "../privacy-hold-lingerx/membership";
import { roomMembersQueryKey, roomQueryKey } from "../room-queries";
import { hashKey, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoom,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import {
  releaseLocalImage,
  rememberLocalMessageImage,
} from "@/features/rooms/files/local-message-images";

import type { MessageComposition } from "./message-composer";
import {
  activeLease,
  canceledAfterNetworkStartedIntent,
  clientFailure,
  createLocalMessageId,
  describeOutboxFailure,
  failedIntent,
  isStorageFull,
  leaseDuration,
  normalizeRestoredIntent,
  outboxCancelFailedIntent,
  outboxPersistenceFailedIntent,
  sameIntentIdentity,
  sendingIntent,
  storageFailureDetail,
  withDeliveryLock,
  withFailureText,
  type OutboxFailure,
} from "./room-message-delivery-helpers";
import {
  findMatchingSyncDeliveryReceipt,
  pruneOrphanSyncDeliveryReceipts,
  recordSyncDeliveryReceipt,
  refreshMissingServerMessage,
  removeSyncDeliveryReceipt,
} from "./room-message-delivery-receipts";
import {
  browserRoomMessageOutbox,
  createMemoryRoomMessageOutbox,
  roomMessageReceipt,
  sameScope,
  StaleRoomMessageIntent,
  type PersistedRoomMessageIntent,
  type RoomMessageOutbox,
  type RoomMessageOutboxScope,
} from "./room-message-outbox";
import { useQuoteGuard } from "./retracted-quote-lingerx/use-quote-guard";
import {
  cleanIntent,
  emptyAfterWithdrawal,
  intentQuoteIds,
  type InlineQuote,
  withoutPrefix,
} from "./retracted-quote-lingerx/quotes";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  notifyCommittedIdempotencyKey,
  readRoomComposerDraft,
  type RoomDraftScope,
} from "../room-drafts";
import { appendRoomMessage } from "./room-message-cache";
import { rememberOwnSend } from "./recent-own-sends";
import type { RoomMessageSender } from "./room-message-sender";
import { isVoiceTurnIdempotencyKey } from "./voice-mode/voice-turn-key";
import { roomDiagnostic } from "@/lib/room-diagnostics";
import {
  invalidateTargetComputerQueries,
  isTargetComputerError,
} from "./target-computer-query-invalidation";

type OutgoingMessage = PersistedRoomMessageIntent;

type RoomMessageComposition = MessageComposition & {
  wireBody?: string;
  contextMessages?: TeamHubMessage[];
};

class RoomMessageOutboxPersistenceError extends Error {
  constructor(override readonly cause: unknown) {
    super("Room Message Outbox persistence failed.");
  }
}

export function useRoomMessageDelivery({
  client,
  draftScope,
  onQuoteExpired,
  composition,
  documentsQueryKey,
  messagesQueryKey,
  onMessageCommitted,
  onMessagePresented,
  outbox: suppliedOutbox,
  outboxScope,
  roomId,
  membershipRoomId = roomId,
}: {
  client?: Pick<TeamHubClient, "api">;
  draftScope?: RoomDraftScope;
  onQuoteExpired?: (id: string, body?: string) => void;
  composition: RoomMessageSender;
  documentsQueryKey?: QueryKey;
  messagesQueryKey: QueryKey;
  onMessageCommitted?: (message: {
    body: string;
    contextMessageIds: readonly string[];
    idempotencyKey: string;
    messageId: string;
    mentions: readonly import("@/features/teamhub/teamhub-types").TeamHubActorRef[];
  }) => void;
  onMessagePresented?: (
    messageId: string,
    presentation: TeamHubMessagePresentation,
  ) => void;
  outbox?: RoomMessageOutbox;
  /** An empty `roomId` restores nothing until the Room exists. */
  outboxScope: RoomMessageOutboxScope;
  /** Threads inherit capabilities and their audience from the parent Room. */
  membershipRoomId?: string;
  roomId: string;
}) {
  const privateOutbox = useMemo(
    () =>
      outboxScope.memoryOnly ? createMemoryRoomMessageOutbox() : undefined,
    [outboxScope.memoryOnly],
  );
  const outbox = suppliedOutbox ?? privateOutbox ?? browserRoomMessageOutbox;
  const queryClient = useQueryClient();
  const [outgoing, setOutgoing] = useState<OutgoingMessage[]>([]);
  const t = useT();
  const [outboxFailure, setOutboxFailure] = useState<OutboxFailure>();
  const quotes = useQuoteGuard(
    client,
    outboxScope,
    draftScope ?? outboxScope,
    outbox,
    outgoing,
    setOutgoing,
    onQuoteExpired,
    (error) =>
      setOutboxFailure({
        reason: "normalization_failed",
        detail: storageFailureDetail(error),
      }),
  );
  const [presentations, setPresentations] = useState<
    Record<string, TeamHubMessagePresentation>
  >({});
  const abortControllersRef = useRef(new Map<string, AbortController>());
  const durableWritesRef = useRef(new Map<string, Promise<void>>());
  const deliveryTailRef = useRef<Promise<void> | undefined>(undefined);
  const networkStartedRef = useRef(new Set<string>());
  const attemptsRef = useRef(new Map<string, number>());
  const cancelWritesRef = useRef(new Map<string, Promise<void>>());
  const outgoingRef = useRef(outgoing);
  const commitRef = useRef<(intent: OutgoingMessage) => Promise<unknown>>(
    async () => undefined,
  );
  const outboxAccountId = outboxScope.accountId;
  const outboxMemoryOnly = Boolean(outboxScope.memoryOnly);
  const outboxRoomId = outboxScope.roomId;
  const outboxTenantId = outboxScope.tenantId;
  const activeScope = useRef(outboxScope);
  const messagesQueryKeyRef = useRef(messagesQueryKey);
  const messagesQueryHash = hashKey(messagesQueryKey);
  const refreshOutbox = useRef<() => void>(() => {});
  const removing = useRef(new Set<string>());
  const unsaved = useRef(new Set<string>());

  const clearReceipt = useCallback(
    async (receipt: OutgoingMessage) => {
      try {
        if (outbox.get) {
          const latest = await outbox.get(receipt.scope, receipt.clientId);
          if (latest && latest.idempotencyKey !== receipt.idempotencyKey) {
            removeSyncDeliveryReceipt(
              receipt.scope,
              receipt.clientId,
              receipt.idempotencyKey,
            );
            if (sameScope(activeScope.current, receipt.scope))
              setOutgoing((items) =>
                items.filter((item) => !sameIntentIdentity(item, receipt)),
              );
            return;
          }
        }
        await outbox.remove(receipt.scope, receipt.clientId, {
          idempotencyKey: receipt.idempotencyKey,
          kind: "receipt",
        });
        removeSyncDeliveryReceipt(
          receipt.scope,
          receipt.clientId,
          receipt.idempotencyKey,
        );
        if (sameScope(activeScope.current, receipt.scope))
          setOutgoing((items) =>
            items.filter((item) => !sameIntentIdentity(item, receipt)),
          );
      } catch (error) {
        if (!sameScope(activeScope.current, receipt.scope)) return;
        setOutgoing((items) => {
          if (
            items.some(
              (item) =>
                item.clientId === receipt.clientId &&
                item.idempotencyKey !== receipt.idempotencyKey,
            )
          ) {
            return items;
          }
          return [
            ...items.filter((item) => !sameIntentIdentity(item, receipt)),
            {
              ...receipt,
              failure: {
                reason: "outbox_cleanup_failed",
                storageFull: isStorageFull(error),
              },
            },
          ];
        });
      }
    },
    [outbox],
  );

  const reconcileOutgoingWithReceipts = useCallback(() => {
    const scope = activeScope.current;
    if (!scope.accountId || !scope.roomId || !scope.tenantId) return;
    for (const item of outgoingRef.current) {
      if (
        !sameScope(item.scope, scope) ||
        item.failure?.reason === "outbox_cleanup_failed" ||
        abortControllersRef.current.has(item.clientId) ||
        removing.current.has(item.clientId)
      )
        continue;
      const syncReceipt = findMatchingSyncDeliveryReceipt(scope, item);
      if (!syncReceipt) continue;
      removing.current.add(item.clientId);
      void clearReceipt(
        roomMessageReceipt(item, syncReceipt.serverMessageId),
      ).finally(() => {
        removing.current.delete(item.clientId);
      });
    }
  }, [clearReceipt]);

  useEffect(() => {
    messagesQueryKeyRef.current = messagesQueryKey;
  }, [messagesQueryKey]);

  useEffect(() => {
    const scope = {
      accountId: outboxAccountId,
      ...(outboxMemoryOnly ? { memoryOnly: true } : {}),
      roomId: outboxRoomId,
      tenantId: outboxTenantId,
    };
    const scopeMessagesQueryKey = messagesQueryKeyRef.current;
    if (!sameScope(activeScope.current, scope)) setOutgoing([]);
    activeScope.current = scope;
    if (!outboxAccountId || !outboxRoomId || !outboxTenantId) return;
    let canceled = false;
    let wakeAt = Infinity;
    let wake: ReturnType<typeof setTimeout> | undefined;
    setOutboxFailure(undefined);
    async function restore() {
      try {
        const pending = outgoingRef.current.filter(
          (item) =>
            item.status !== "sending" && !unsaved.current.has(item.clientId),
        );
        // A different tab may still be waiting for permission to submit.
        // Such a draft belongs to the paused queue, never to automatic retry.
        const saved = await outbox.list(scope);
        if (canceled) return;
        pruneOrphanSyncDeliveryReceipts(
          scope,
          (receipt) =>
            saved.some(
              (row) =>
                row.clientId === receipt.clientId &&
                row.idempotencyKey === receipt.idempotencyKey,
            ) ||
            abortControllersRef.current.has(receipt.clientId) ||
            unsaved.current.has(receipt.clientId) ||
            outgoingRef.current.some(
              (item) =>
                sameScope(item.scope, scope) &&
                item.clientId === receipt.clientId &&
                item.idempotencyKey === receipt.idempotencyKey,
            ),
        );
        // Publish the room's initial snapshot even for an empty Outbox.
        // Records awaiting another tab's lock can arrive independently.
        setOutgoing((items) =>
          items.filter(
            (item) =>
              sameScope(item.scope, scope) &&
              (!pending.includes(item) ||
                saved.some(
                  (row) =>
                    row.clientId === item.clientId &&
                    (!row.confirmedMessageId || !!item.confirmedMessageId),
                )),
          ),
        );
        await Promise.all(
          saved.map((snapshot) =>
            withDeliveryLock(snapshot, async () => {
              if (canceled) return;
              // The owner may have finished (or logged out) since the initial list.
              const intent = outbox.get
                ? await outbox.get(scope, snapshot.clientId)
                : snapshot;
              if (
                canceled ||
                !intent ||
                abortControllersRef.current.has(intent.clientId)
              )
                return;
              if (intent.confirmedMessageId) {
                await clearReceipt(intent);
                return;
              }
              const syncReceipt = findMatchingSyncDeliveryReceipt(
                scope,
                intent,
              );
              if (syncReceipt) {
                await clearReceipt(
                  roomMessageReceipt(intent, syncReceipt.serverMessageId),
                );
                if (!canceled && sameScope(activeScope.current, scope)) {
                  refreshMissingServerMessage(
                    queryClient,
                    scopeMessagesQueryKey,
                    syncReceipt.serverMessageId,
                  );
                }
                return;
              }
              if ("awaitingQueueCheck" in intent) return;
              const until = activeLease(intent);
              if (until) {
                // A crashed owner cannot notify us. Recheck its lease at expiry.
                if (until < wakeAt) {
                  clearTimeout(wake);
                  wakeAt = until;
                  wake = setTimeout(() => {
                    wakeAt = Infinity;
                    if (!canceled) void restore();
                  }, until - Date.now());
                }
                return;
              }
              const normalized = normalizeRestoredIntent(intent);
              if (intent !== normalized) {
                try {
                  await outbox.put(normalized, intent);
                } catch (error) {
                  if (canceled || error instanceof StaleRoomMessageIntent)
                    return;
                  setOutboxFailure({
                    reason: "normalization_failed",
                    detail: storageFailureDetail(error),
                  });
                }
              }
              if (
                !canceled &&
                !abortControllersRef.current.has(intent.clientId)
              )
                setOutgoing((items) =>
                  items.some((item) => item.clientId === intent.clientId)
                    ? items.map((item) =>
                        item.clientId === intent.clientId ? normalized : item,
                      )
                    : [...items, normalized],
                );
            }),
          ),
        );
      } catch (error) {
        if (canceled) return;
        setOutboxFailure({
          detail: storageFailureDetail(error),
          reason: "restore_failed",
        });
      }
    }
    refreshOutbox.current = () => void restore();
    refreshOutbox.current();
    const unsubscribe = outbox.onRemoval?.(refreshOutbox.current);
    return () => {
      canceled = true;
      refreshOutbox.current = () => {};
      clearTimeout(wake);
      unsubscribe?.();
    };
  }, [
    clearReceipt,
    outbox,
    outboxAccountId,
    outboxMemoryOnly,
    outboxRoomId,
    outboxTenantId,
    queryClient,
  ]);

  useEffect(() => {
    if (!outboxAccountId || !outboxRoomId || !outboxTenantId) return;
    reconcileOutgoingWithReceipts();
    return queryClient.getQueryCache().subscribe((event) => {
      if (
        (event.type === "added" || event.type === "updated") &&
        event.query.queryHash === messagesQueryHash
      ) {
        reconcileOutgoingWithReceipts();
      }
    });
  }, [
    messagesQueryHash,
    outboxAccountId,
    outboxRoomId,
    outboxTenantId,
    queryClient,
    reconcileOutgoingWithReceipts,
  ]);

  useEffect(
    () => () => {
      for (const controller of abortControllersRef.current.values()) {
        controller.abort();
      }
      abortControllersRef.current.clear();
      durableWritesRef.current.clear();
      networkStartedRef.current.clear();
      attemptsRef.current.clear();
      cancelWritesRef.current.clear();
    },
    [],
  );

  useEffect(() => {
    outgoingRef.current = outgoing;
    commitRef.current = (item) => commitOutgoing(item, { automatic: true });
  });

  useEffect(() => {
    let away = false;
    function onVisibility() {
      if (document.hidden) {
        away = true;
        return;
      }
      if (!away) return;
      away = false;
      for (const item of outgoingRef.current) {
        if (item.status !== "unknown" || item.heldByPerson) continue;
        const syncReceipt = findMatchingSyncDeliveryReceipt(item.scope, item);
        if (syncReceipt) {
          void clearReceipt(
            roomMessageReceipt(item, syncReceipt.serverMessageId),
          );
          continue;
        }
        void commitRef.current(item).catch(() => undefined);
      }
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [clearReceipt]);

  function commitOutgoing(
    current: OutgoingMessage,
    options: {
      automatic?: boolean;
      reviewedAudience?: Audience;
      onAccepted?: () => void;
      onCommitted?: (messageId: string, createdAt?: string) => void;
      validateQueuedSend?: () => boolean;
    } = {},
  ) {
    if (
      abortControllersRef.current.has(current.clientId) ||
      removing.current.has(current.clientId)
    )
      return Promise.resolve(false);
    const controller = new AbortController();
    abortControllersRef.current.set(current.clientId, controller);
    return withDeliveryLock(current, async () => {
      if (
        controller.signal.aborted ||
        !sameScope(current.scope, activeScope.current)
      )
        return false;
      const fresh =
        current.status === "sending" || unsaved.current.has(current.clientId);
      let saved = current;
      if (!fresh && outbox.get) {
        try {
          const latest = await readPending(current);
          if (!latest) return false;
          saved = latest;
        } catch (error) {
          replaceOutgoing(outboxPersistenceFailedIntent(current, error));
          return false;
        }
      }
      if (
        options.automatic &&
        (saved.targetComputerId ||
          saved.heldByPerson ||
          saved.status !== "unknown")
      ) {
        replaceOutgoing(normalizeRestoredIntent(saved));
        return false;
      }
      if (saved.reviewRequired && !options.reviewedAudience) return false;
      if (options.reviewedAudience) {
        if (
          saved.idempotencyKey !== current.idempotencyKey ||
          saved.wireBody !== current.wireBody ||
          JSON.stringify(
            saved.attachmentInputs.map((file) => file.clientId),
          ) !==
            JSON.stringify(
              current.attachmentInputs.map((file) => file.clientId),
            ) ||
          JSON.stringify(saved.contextMessages.map((message) => message.id)) !==
            JSON.stringify(
              current.contextMessages.map((message) => message.id),
            ) ||
          JSON.stringify(saved.contextDocumentVersionIds) !==
            JSON.stringify(current.contextDocumentVersionIds) ||
          JSON.stringify(saved.expectedMembership) !==
            JSON.stringify(current.expectedMembership) ||
          saved.status === "sending"
        )
          return false;
        saved = {
          ...saved,
          expectedMembership: options.reviewedAudience,
          reviewRequired: false,
        };
      }
      return deliver(
        saved,
        controller,
        fresh,
        options.onAccepted,
        options.onCommitted,
        options.validateQueuedSend,
      );
    })
      .finally(() => {
        if (abortControllersRef.current.get(current.clientId) === controller)
          abortControllersRef.current.delete(current.clientId);
      })
      .catch((error) => {
        if (!(error instanceof StaleRoomMessageIntent)) throw error;
        // Recovery skips active controllers. Release ours before reading the
        // successor's pause, receipt or deletion, including late failures.
        if (sameScope(activeScope.current, current.scope)) {
          setOutgoing((items) =>
            items.filter((item) => item.clientId !== current.clientId),
          );
          refreshOutbox.current();
        }
        return false;
      });
  }

  // Retry and cancellation use the record observed *after* acquiring ownership.
  // The in-memory row may predate a pause, an upload retry or a confirmation.
  async function readPending(current: OutgoingMessage) {
    const saved = outbox.get
      ? await outbox.get(current.scope, current.clientId)
      : current;
    const syncReceipt = saved
      ? findMatchingSyncDeliveryReceipt(saved.scope, saved)
      : undefined;
    if (!saved || saved.confirmedMessageId || syncReceipt) {
      setOutgoing((items) =>
        items.filter((item) => !sameIntentIdentity(item, current)),
      );
      if (saved)
        await clearReceipt(
          syncReceipt && !saved.confirmedMessageId
            ? roomMessageReceipt(saved, syncReceipt.serverMessageId)
            : saved,
        );
      return;
    }
    if (
      "awaitingQueueCheck" in saved ||
      activeLease(saved) ||
      saved.idempotencyKey !== current.idempotencyKey
    )
      return;
    return saved;
  }

  async function deliver(
    current: OutgoingMessage,
    controller: AbortController,
    isNew: boolean,
    onAccepted?: () => void,
    onCommitted?: (messageId: string, createdAt?: string) => void,
    validateQueuedSend?: () => boolean,
  ): Promise<boolean> {
    if (
      controller.signal.aborted ||
      !sameScope(current.scope, activeScope.current)
    ) {
      return false;
    }

    const previousDelivery = deliveryTailRef.current;
    let releaseDelivery!: () => void;
    deliveryTailRef.current = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    const uncertain =
      current.status === "unknown" || (!isNew && current.status === "sending");
    let sending = sendingIntent(current);
    if (!globalThis.navigator?.locks && outbox.renew) {
      sending.deliveryLease = {
        owner: createLocalMessageId(),
        until: Date.now() + leaseDuration,
      };
    }
    let renewal: ReturnType<typeof setInterval> | undefined;
    let uploadSaveFailed = false;
    let leaseLost = false;
    replaceOutgoing(sending);
    let retryStarted = false;
    let didCommit = false;
    let withdrawn = false;
    let attemptedWrite: Promise<void> | undefined;
    const beforePost = () => {
      if (sending.deliveryLease && !activeLease(sending)) {
        // A background tab may have been frozen past its last renewal.
        throw new StaleRoomMessageIntent();
      }
      if (validateQueuedSend && !validateQueuedSend()) {
        withdrawn = true;
        controller.abort();
      }
    };

    const refreshQuotes = () => {
      const clean = quotes.clean(sending);
      if (clean !== sending && emptyAfterWithdrawal(clean)) {
        withdrawn = true;
        controller.abort();
        controller.signal.throwIfAborted();
      }
      sending = clean;
    };
    try {
      refreshQuotes();
      try {
        // Keep the callback in this attempt only. A failed cleanup must not
        // turn an unsent queue item into an interrupted, retryable POST.
        const durable = validateQueuedSend
          ? {
              ...sending,
              awaitingQueueCheck: true,
              heldByPerson: true as const,
            }
          : sending;
        const durableWrite = outbox.put(durable, isNew ? undefined : current);
        durableWritesRef.current.set(current.clientId, durableWrite);
        await durableWrite;
        const renew = outbox.renew;
        if (sending.deliveryLease && renew) {
          renewal = setInterval(() => {
            const until = Date.now() + leaseDuration;
            void renew(sending, until)
              .then(() => {
                if (sending.deliveryLease)
                  sending = {
                    ...sending,
                    deliveryLease: { ...sending.deliveryLease, until },
                  };
              })
              .catch(() => {
                leaseLost = true;
                clearInterval(renewal);
                controller.abort();
              });
          }, leaseDuration / 3);
        }
        unsaved.current.delete(current.clientId);
        durableWritesRef.current.delete(current.clientId);
      } catch (error) {
        if (error instanceof StaleRoomMessageIntent) throw error;
        if (validateQueuedSend) {
          setOutgoing((items) =>
            items.filter((item) => item.clientId !== sending.clientId),
          );
          throw new RoomMessageOutboxPersistenceError(error);
        }
        if (isNew) unsaved.current.add(current.clientId);
        const failed = outboxPersistenceFailedIntent(
          uncertain ? normalizeRestoredIntent(current) : current,
          error,
        );
        replaceOutgoing(failed);
        throw new RoomMessageOutboxPersistenceError(error);
      }
      // Acceptance is durable locally; a slow server must not own the next draft.
      onAccepted?.();
      await previousDelivery;
      if (controller.signal.aborted) {
        return false;
      }
      beforePost?.();
      controller.signal.throwIfAborted();
      if (!onCommitted) {
        retryStarted = true;
        notifyCommittedIdempotencyKey({
          idempotencyKey: sending.idempotencyKey,
          kind: "retry_started",
          roomId,
        });
      }
      const attempt = (attemptsRef.current.get(current.clientId) ?? 0) + 1;
      attemptsRef.current.set(current.clientId, attempt);
      roomDiagnostic("room.message_network_started", {
        roomId,
        clientId: current.clientId,
        attempt,
        at_unix_ms: Date.now(),
        at_perf_ms: performance.now(),
      });
      if (!validateQueuedSend) networkStartedRef.current.add(current.clientId);
      const detail = queryClient.getQueryData<TeamHubRoom>(
        roomQueryKey(sending.scope.tenantId, membershipRoomId),
      );
      refreshQuotes();
      const result = await composition.createMessage({
        ...(client && intentQuoteIds(sending).length
          ? {
              prepareQuotes: async () => {
                const human = await quotes.verify(intentQuoteIds(sending));
                refreshQuotes();
                // A queued human quote must remain revocable after the POST.
                // Carry it as a Room context ID instead of copying the preview.
                const references = new Set(
                  sending.inlineQuotes
                    ?.filter((q) => human.has(q.messageId))
                    .map((q) => q.messageId),
                );
                const stripped = cleanIntent(sending, references);
                // A valid quote-only send still needs a nonempty text segment.
                if (!stripped.wireBody.trim()) references.clear();
                const transport = references.size ? stripped : sending;
                return {
                  body: transport.wireBody,
                  runtimeDirectives: transport.runtimeDirectives,
                  contextMessageIds: [
                    ...new Set([
                      ...sending.contextMessages.map((item) => item.id),
                      ...references,
                    ]),
                  ],
                };
              },
            }
          : {}),
        legacyMembership:
          detail && !detail.supports_membership_review
            ? { tenantId: sending.scope.tenantId, roomId: membershipRoomId }
            : undefined,
        attachments: sending.attachmentInputs,
        // An omitted suffix means attempt zero on replay. A failed re-upload
        // must not advance the sender's in-memory counter past that attempt.
        uploadAttempts:
          sending.uploadAttempts ??
          (uncertain && sending.attachmentInputs.length
            ? sending.attachmentInputs.map(() => 0)
            : undefined),
        saveUploadAttempts: async (attempts) => {
          // Navigation can cancel staged files. Never re-key a possible replay.
          if (controller.signal.aborted && uncertain) return;
          const next = { ...sending, uploadAttempts: attempts };
          const cancellation = cancelWritesRef.current.get(current.clientId);
          if (cancellation) await cancellation;
          const updated = cancellation
            ? canceledAfterNetworkStartedIntent(next)
            : validateQueuedSend
              ? {
                  ...next,
                  awaitingQueueCheck: true,
                  heldByPerson: true as const,
                }
              : next;
          try {
            await outbox.put(updated, "update");
            sending = next;
          } catch (error) {
            if (error instanceof StaleRoomMessageIntent) throw error;
            uploadSaveFailed = true;
            throw error;
          }
        },
        beforePost,
        onPostStarted: validateQueuedSend
          ? () => {
              networkStartedRef.current.add(current.clientId);
              // Once posted, navigation must recover the normal unknown intent.
              // A failed promotion leaves the safer paused copy in the queue.
              attemptedWrite = outbox
                .put(sending, "update")
                .catch(() => undefined);
            }
          : undefined,
        body: sending.wireBody,
        expectedMembership: sending.expectedMembership,
        deliveryMode: sending.deliveryMode,
        ...(sending.targetComputerId
          ? { targetComputerId: sending.targetComputerId }
          : {}),
        ...(sending.runtimeDirectives
          ? { runtimeDirectives: sending.runtimeDirectives }
          : {}),
        voiceLiveTurn: sending.voiceLiveTurn,
        contextDocumentVersionIds: sending.contextDocumentVersionIds,
        documentReferences: sending.documentReferences,
        idempotencyKey: sending.idempotencyKey,
        mentions: sending.mentions,
        mentionTokens: sending.mentionTokens,
        skillReferences: sending.skillReferences,
        contextMessageIds: sending.contextMessages.map((message) => message.id),
        onAttachmentProgress: (clientId, progress) => {
          updateAttachmentProgress(current.clientId, clientId, progress);
        },
        roomId,
        signal: controller.signal,
      });
      // Synchronously record the HTTP 201 receipt before async IDB cleanup so a
      // fast reload in the post-ack window reconciles without duplicate rows.
      recordSyncDeliveryReceipt(sending.scope, {
        clientId: sending.clientId,
        idempotencyKey: sending.idempotencyKey,
        serverMessageId: result.message.id,
      });
      networkStartedRef.current.delete(current.clientId);
      attemptsRef.current.delete(current.clientId);
      // Voice Mode turns (Live or dictation) were already shown by
      // VoiceLiveDraftRow, so committing them should settle in place without
      // replaying the pop entrance.
      if (
        !sending.voiceLiveTurn &&
        !isVoiceTurnIdempotencyKey(sending.idempotencyKey)
      ) {
        rememberOwnSend(result.message.id, sending.createdAt);
      }
      // Attachments come back in upload order.
      sending.attachmentInputs.forEach(({ file }, index) => {
        const attachment = result.message.attachments?.[index];
        if (attachment && file.type.startsWith("image/"))
          rememberLocalMessageImage(attachment.document_id, file);
      });

      if (
        documentsQueryKey &&
        (result.presentation.attachments.length > 0 ||
          sending.documentReferences.length > 0)
      ) {
        void queryClient
          .invalidateQueries({ queryKey: documentsQueryKey })
          .catch(() => undefined);
      }

      if (
        result.presentation.attachments.length ||
        result.presentation.mentions.length
      ) {
        onMessagePresented?.(result.message.id, result.presentation);
        setPresentations((currentPresentations) => ({
          ...currentPresentations,
          [result.message.id]: result.presentation,
        }));
      }
      setOutgoing((items) =>
        items.filter((item) => !sameIntentIdentity(item, sending)),
      );
      appendRoomMessage(queryClient, messagesQueryKey, result.message);
      didCommit = true;
      onCommitted?.(result.message.id, result.message.created_at);
      notifyCommittedIdempotencyKey({
        createdAt: result.message.created_at,
        idempotencyKey: sending.idempotencyKey,
        messageId: result.message.id,
        roomId,
      });
      onMessageCommitted?.({
        body: sending.body,
        contextMessageIds: sending.contextMessages.map((message) => message.id),
        idempotencyKey: sending.idempotencyKey,
        messageId: result.message.id,
        mentions: sending.mentions,
      });
      if (attemptedWrite) await attemptedWrite;
      await cancelWritesRef.current.get(sending.clientId);
      const receipt = roomMessageReceipt(sending, result.message.id);
      // Even if storage is full, deletion may still succeed. A local failure
      // cannot change the server's acceptance into a failed send.
      await outbox
        .put(receipt, {
          idempotencyKey: sending.idempotencyKey,
          kind: "receipt",
        })
        .catch(() => undefined);
      await clearReceipt(receipt);
      return true;
      // The response is authoritative and already appended. Realtime gap and
      // reconnect recovery still refresh history when it is actually missing.
    } catch (error) {
      if (leaseLost) throw new StaleRoomMessageIntent();
      if (error instanceof StaleRoomMessageIntent) throw error;
      const cleaned = quotes.clean(sending);
      if (withdrawn || (cleaned !== sending && emptyAfterWithdrawal(cleaned))) {
        setOutgoing((items) =>
          items.filter((item) => !sameIntentIdentity(item, sending)),
        );
        await outbox.remove(sending.scope, sending.clientId);
        return false;
      }
      if (error instanceof RoomMessageOutboxPersistenceError) {
        throw error.cause;
      }
      if (!controller.signal.aborted) {
        if (attemptedWrite) await attemptedWrite;
        if (
          error instanceof TeamHubError &&
          error.code === "ROOM_MEMBERS_CHANGED"
        ) {
          void queryClient.invalidateQueries({
            queryKey: roomMembersQueryKey(
              current.scope.tenantId,
              membershipRoomId,
            ),
          });
        }
        // A definitive device refusal belongs to the still-open composer.
        // Do not leave a second retryable copy in the durable Outbox.
        if (error instanceof TeamHubError) {
          invalidateTargetComputerQueries(
            queryClient,
            current.scope.tenantId,
            error.code,
          );
        }
        if (
          isNew &&
          sending.targetComputerId &&
          error instanceof TeamHubError &&
          isTargetComputerError(error.code)
        ) {
          setOutgoing((items) =>
            items.filter((item) => item.clientId !== sending.clientId),
          );
          await outbox.remove(sending.scope, sending.clientId);
          throw error;
        }
        // A legacy roster check can fail before the final queue check.
        // Only the queue may retry an unposted draft, even if cleanup fails.
        if (isNew && validateQueuedSend && !attemptedWrite) {
          setOutgoing((items) =>
            items.filter(
              (item) =>
                item.clientId !== sending.clientId ||
                !sameScope(item.scope, sending.scope),
            ),
          );
          await outbox.remove(sending.scope, sending.clientId, {
            ...sending,
            heldByPerson: true,
          });
          throw error;
        }
        sending = cleaned;
        const failed = uploadSaveFailed
          ? outboxPersistenceFailedIntent(
              {
                ...sending,
                status: uncertain ? "unknown" : "failed",
                heldByPerson: true,
              },
              error,
            )
          : failedIntent(sending, error, uncertain);
        replaceOutgoing(failed);
        try {
          await outbox.put(failed, "update");
        } catch (persistenceError) {
          if (persistenceError instanceof StaleRoomMessageIntent)
            throw persistenceError;
          replaceOutgoing(
            outboxPersistenceFailedIntent(failed, persistenceError),
          );
        }
        throw error;
      }
      return false;
    } finally {
      clearInterval(renewal);
      if (retryStarted && !didCommit) {
        notifyCommittedIdempotencyKey({
          idempotencyKey: sending.idempotencyKey,
          kind: "retry_ended",
          roomId,
        });
      }
      await previousDelivery;
      releaseDelivery();
      durableWritesRef.current.delete(current.clientId);
      networkStartedRef.current.delete(current.clientId);
      cancelWritesRef.current.delete(current.clientId);
    }
  }

  function replaceOutgoing(intent: OutgoingMessage) {
    if (!sameScope(activeScope.current, intent.scope)) return;
    setOutgoing((items) =>
      items.some((item) => item.clientId === intent.clientId)
        ? items.map((item) =>
            item.clientId === intent.clientId ? intent : item,
          )
        : [...items, intent],
    );
  }

  function updateAttachmentProgress(
    messageClientId: string,
    attachmentClientId: string,
    progress: number,
  ) {
    setOutgoing((items) =>
      items.map((item) =>
        item.clientId === messageClientId
          ? {
              ...item,
              attachments: item.attachments.map((attachment) =>
                attachment.clientId === attachmentClientId
                  ? {
                      ...attachment,
                      progress,
                      status:
                        progress >= 1
                          ? ("ready" as const)
                          : ("staging" as const),
                    }
                  : attachment,
              ),
            }
          : item,
      ),
    );
  }

  async function sendMessage(
    value: RoomMessageComposition,
    onAccepted?: () => void,
  ) {
    const attachmentsWereStaged = value.attachmentInputs !== undefined;
    const attachmentInputs =
      value.attachmentInputs ??
      value.files.map((file) => ({
        clientId: createLocalMessageId(),
        file,
      }));
    const draft = readRoomComposerDraft(draftScope ?? outboxScope);
    const inlineQuotes: InlineQuote[] = [];
    let rest = value.body;
    const block = draft.blockQuote;
    if (block) {
      const text = "> " + block.markdown.replace(/\r\n?|\n/g, "$&> ");
      const tail = withoutPrefix(rest, text);
      if (tail !== rest)
        inlineQuotes.push({ messageId: block.messageId, text });
      rest = tail;
    }
    for (const q of draft.inlineQuotes ?? []) {
      const tail = withoutPrefix(rest, q.text);
      if (tail === rest) break;
      inlineQuotes.push(q);
      rest = tail;
    }
    const original: OutgoingMessage = {
      ...(inlineQuotes.length ? { inlineQuotes } : {}),
      attachmentInputs,
      attachments: attachmentInputs.map(({ clientId, file }) => ({
        clientId,
        file,
        filename: file.name,
        progress: attachmentsWereStaged ? 1 : 0,
        sizeBytes: file.size,
        status: attachmentsWereStaged ? "ready" : "staging",
      })),
      body: value.body,
      expectedMembership: value.expectedMembership,
      deliveryLock: globalThis.crypto?.randomUUID?.(),
      clientId:
        value.clientId ?? value.messageIdempotencyKey ?? createLocalMessageId(),
      contextDocumentVersionIds:
        value.documentContexts?.map((context) => context.documentVersionId) ??
        [],
      contextMessages: value.contextMessages ?? [],
      createdAt: Date.now(),
      deliveryMode: value.deliveryMode,
      ...(value.targetComputerId
        ? {
            targetComputerId: value.targetComputerId,
            heldByPerson: true as const,
          }
        : {}),
      idempotencyKey:
        value.messageIdempotencyKey ??
        value.attachmentIdempotencyKey ??
        createTeamHubIdempotencyKey(),
      mentions: value.mentions,
      ...(value.mentionTokens && Object.keys(value.mentionTokens).length > 0
        ? { mentionTokens: value.mentionTokens }
        : {}),
      ...(value.runtimeDirectives
        ? { runtimeDirectives: value.runtimeDirectives }
        : {}),
      scope: outboxScope,
      documentReferences: value.documentReferences ?? [],
      skillReferences: value.skillReferences ?? [],
      status: "sending",
      wireBody: value.wireBody ?? value.body,
      voiceLiveTurn: value.voiceLiveTurn,
    };
    const current = quotes.clean(original);
    if (current !== original && emptyAfterWithdrawal(current)) {
      return { ok: false as const, error: new StaleRoomMessageIntent() };
    }

    setOutgoing((items) => [
      ...items.filter((item) => item.clientId !== current.clientId),
      current,
    ]);
    try {
      const committed = await commitOutgoing(current, {
        onAccepted,
        onCommitted: value.onCommitted,
        validateQueuedSend: value.validateQueuedSend,
      });
      if (!committed) {
        return {
          error: new Error("Message delivery was not confirmed."),
          ok: false as const,
        };
      }
      return { ok: true as const };
    } catch (error) {
      return { error, ok: false as const };
    }
  }

  function enqueueMessage(value: RoomMessageComposition) {
    return new Promise<{ ok: true } | { ok: false; error: unknown }>(
      (resolve) => {
        // Later delivery failures live on the Outbox row, never in a newer composer.
        void sendMessage(value, () => resolve({ ok: true })).then(resolve);
      },
    );
  }

  // The stored intents carry reasons; the sentences are made here, so they
  // follow the language on screen.
  const shownOutgoing = useMemo(
    () => outgoing.map((intent) => withFailureText(intent, t)),
    [outgoing, t],
  );

  function retryReviewed(row: OutgoingMessage, reviewedAudience: Audience) {
    // Localized rows can be copies. Accept only the exact row shown for a
    // still-current intent, never a replacement with the same client ID.
    const intent = outgoing[shownOutgoing.indexOf(row)];
    if (!intent || !outgoingRef.current.includes(intent)) return;
    void commitOutgoing(intent, { reviewedAudience }).catch(() => undefined);
  }

  function retryMessage(clientId: string) {
    const current = outgoing.find((item) => item.clientId === clientId);
    if (!current) return;
    if (current.confirmedMessageId) {
      setOutgoing((items) =>
        items.filter((item) => !sameIntentIdentity(item, current)),
      );
      void clearReceipt(current);
      return;
    }
    const syncReceipt = findMatchingSyncDeliveryReceipt(current.scope, current);
    if (syncReceipt) {
      setOutgoing((items) =>
        items.filter((item) => !sameIntentIdentity(item, current)),
      );
      void clearReceipt(
        roomMessageReceipt(current, syncReceipt.serverMessageId),
      );
      return;
    }
    void commitOutgoing(current).catch(() => undefined);
  }

  async function recoverFailedRemoval(
    current: OutgoingMessage,
    error: unknown,
    restoring: boolean,
  ) {
    // Another tab may have retried even a definite rejection. Without Web
    // Locks the record can change again between the read and the pause.
    let pending = normalizeRestoredIntent(current);
    for (;;) {
      try {
        const latest = await readPending(current);
        if (!latest) return;
        pending = normalizeRestoredIntent(latest);
        if (restoring) {
          replaceOutgoing({
            ...pending,
            ...clientFailure(
              isStorageFull(error)
                ? "local_storage_full"
                : "draft_restore_failed",
            ),
          });
          return;
        }
        const paused = outboxCancelFailedIntent(pending);
        await outbox.put(paused, latest);
        replaceOutgoing(paused);
        return;
      } catch (saveError) {
        if (outbox.get && saveError instanceof StaleRoomMessageIntent) continue;
        replaceOutgoing(
          outboxPersistenceFailedIntent(
            { ...pending, heldByPerson: true },
            saveError,
          ),
        );
        return;
      }
    }
  }

  async function cancelMessage(
    clientId: string,
    restore?: () => void | boolean,
  ) {
    const current = outgoing.find((item) => item.clientId === clientId);
    if (!current || removing.current.has(clientId)) return;
    if (
      restore &&
      (current.status !== "failed" || abortControllersRef.current.has(clientId))
    )
      return;
    abortControllersRef.current.get(clientId)?.abort();
    if (networkStartedRef.current.has(clientId)) {
      const unknown = canceledAfterNetworkStartedIntent(current);
      replaceOutgoing(unknown);
      const cancelWrite = outbox.put(unknown, "update").catch((error) => {
        if (error instanceof StaleRoomMessageIntent) {
          setOutgoing((items) =>
            items.filter((item) => item.clientId !== clientId),
          );
          return;
        }
        replaceOutgoing(outboxPersistenceFailedIntent(unknown, error));
      });
      cancelWritesRef.current.set(clientId, cancelWrite);
      await cancelWrite;
      return;
    }
    const takeDraft = restore
      ? () =>
          sameScope(activeScope.current, current.scope) && restore() !== false
      : undefined;
    removing.current.add(clientId);
    try {
      if (unsaved.current.has(clientId)) {
        if (takeDraft && !takeDraft()) return;
      } else {
        await durableWritesRef.current.get(clientId);
        if (current.status === "sending")
          await outbox.remove(current.scope, clientId);
        else {
          const removed = await withDeliveryLock(current, async () => {
            const saved = await readPending(current);
            if (!saved) return false;
            if (restore && saved.status !== "failed") {
              replaceOutgoing(normalizeRestoredIntent(saved));
              return false;
            }
            await outbox.remove(current.scope, clientId, saved, takeDraft);
            return true;
          });
          if (!removed) return;
        }
      }
    } catch (error) {
      await withDeliveryLock(current, () =>
        recoverFailedRemoval(current, error, !!restore),
      );
      return;
    } finally {
      removing.current.delete(clientId);
    }
    unsaved.current.delete(clientId);
    removeSyncDeliveryReceipt(current.scope, clientId, current.idempotencyKey);
    setOutgoing((items) =>
      items.filter(
        (item) =>
          item.clientId !== clientId || !sameScope(item.scope, current.scope),
      ),
    );
    // Nothing shows a canceled Message's images again.
    for (const { file } of current.attachmentInputs ?? []) {
      releaseLocalImage(file);
    }
  }

  const stageAttachment = useCallback(
    async (input: {
      attachment: import("@/features/teamhub/teamhub-runtime").TeamHubCompositionAttachmentInput;
      idempotencyKey: string;
      onProgress?: (progress: number) => void;
      signal?: AbortSignal;
    }) => {
      await composition.stageAttachment({
        ...input,
        roomId,
      });
    },
    [composition, roomId],
  );

  const cancelAttachment = useCallback(
    async (input: { attachmentClientId: string; idempotencyKey: string }) => {
      await composition.cancelAttachment({
        ...input,
        roomId,
      });
    },
    [composition, roomId],
  );

  return {
    cancelAttachment,
    cancelMessage,
    enqueueMessage,
    quoteExpired: quotes.quoteExpired,
    expiredQuoteId: quotes.expiredQuoteId,
    dismissQuoteNotice: quotes.dismissQuoteNotice,
    outboxError: outboxFailure
      ? describeOutboxFailure(outboxFailure, t)
      : undefined,
    outgoing: shownOutgoing,
    presentations,
    retryMessage,
    retryReviewed,
    sendMessage,
    stageAttachment,
  };
}

export { createLocalMessageId };
