import { useQueryClient } from "@tanstack/react-query";
import {
  useEffectEvent,
  useLayoutEffect,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "../../room-drafts";
import {
  readRoomMessage,
  roomMessagesQueryKey,
  roomQueuedMessagesQueryKey,
  roomRunStatusesQueryKey,
} from "../../room-queries";
import { sameScope } from "../room-message-outbox";
import type {
  RoomMessageOutbox,
  PersistedRoomMessageIntent as Intent,
  RoomMessageOutboxScope,
} from "../room-message-outbox";
import {
  cleanDraft,
  cleanIntent,
  draftQuoteIds,
  intentQuoteIds,
  markWithdrawn,
  quoteKey,
} from "./quotes";

function unavailable(error: unknown) {
  return (
    error instanceof TeamHubError && [403, 404, 410].includes(error.status)
  );
}

export function useQuoteGuard(
  client: Pick<TeamHubClient, "api"> | undefined,
  { tenantId, roomId, accountId }: RoomMessageOutboxScope,
  outbox: RoomMessageOutbox,
  outgoing: Intent[],
  setOutgoing: Dispatch<SetStateAction<Intent[]>>,
  onQuoteExpired: ((id: string, body?: string) => void) | undefined,
  onStorageError: (error: unknown) => void,
) {
  const cache = useQueryClient();
  const scope = { tenantId, roomId, accountId };
  const [notice, setNotice] = useState<{
    roomId: string;
    tenantId: string;
    accountId: string;
    id: string;
  }>();
  const known = (id: string) =>
    cache.getQueryData([...quoteKey(scope), id]) === true;
  const clean = (intent: Intent) =>
    cleanIntent(intent, new Set(intentQuoteIds(intent).filter(known)));

  async function verify(ids: string[]) {
    const human = new Set<string>();
    if (!client) return human;
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        if (known(id)) return;
        try {
          const target = await readRoomMessage(client, tenantId, roomId, id);
          if (target.author.kind === "human") human.add(id);
        } catch (error) {
          // A transient failure must stop delivery, not erase a valid quote.
          if (!unavailable(error)) throw error;
          markWithdrawn(cache, scope, id);
        }
      }),
    );
    return human;
  }

  const apply = useEffectEvent((id: string) => {
    const draft = readRoomComposerDraft(scope);
    const next = cleanDraft(draft, id);
    if (next !== draft) writeRoomComposerDraft(scope, next);
    const pending = outgoing.some(
      (item) =>
        sameScope(item.scope, scope) && intentQuoteIds(item).includes(id),
    );
    if (next !== draft || pending) {
      setNotice({ ...scope, id });
    }
    // A different tab can have already removed the shared draft snapshot.
    onQuoteExpired?.(id, draft.body !== next.body ? next.body : undefined);
    setOutgoing((items) =>
      items.map((item) =>
        sameScope(item.scope, scope) ? cleanIntent(item, new Set([id])) : item,
      ),
    );
    void outbox.expireQuote?.(scope, id).catch(onStorageError);
  });
  const refresh = useEffectEvent(() => {
    const ids = new Set([
      ...draftQuoteIds(readRoomComposerDraft(scope)),
      ...outgoing
        .filter((item) => sameScope(item.scope, scope))
        .flatMap(intentQuoteIds),
    ]);
    for (const id of ids) if (known(id)) apply(id);
    // Cache invalidation is only a hint. Paging a message out, claiming it,
    // or temporarily losing connectivity must never revoke a valid target.
    void verify([...ids]).catch(() => undefined);
  });

  // Entries restored asynchronously need a check even in a quiet Room.
  const restored = JSON.stringify(
    outgoing
      .filter(
        (item) => item.status !== "sending" && sameScope(item.scope, scope),
      )
      .flatMap(intentQuoteIds),
  );
  useLayoutEffect(() => {
    if (restored !== "[]") refresh();
  }, [restored]);

  useLayoutEffect(() => {
    if (!client || !accountId || !roomId) return;
    const marker = quoteKey({ tenantId, roomId });
    const messages = roomMessagesQueryKey(tenantId, roomId);
    const keys = [
      messages,
      roomQueuedMessagesQueryKey(tenantId, roomId),
      roomRunStatusesQueryKey(tenantId, roomId),
    ];
    const unsubscribe = cache.getQueryCache().subscribe((event) => {
      if (event.type !== "updated") return;
      const key = event.query.queryKey;
      const id = key.at(-1);
      if (
        typeof id === "string" &&
        marker.every((part, i) => key[i] === part) &&
        event.action.type === "success"
      ) {
        apply(id);
      } else if (
        event.action.type === "error" &&
        unavailable(event.action.error) &&
        key.length === messages.length + 1 &&
        messages.every((part, i) => key[i] === part) &&
        typeof id === "string"
      ) {
        markWithdrawn(cache, { roomId, tenantId }, id);
      } else if (
        (event.action.type === "invalidate" ||
          event.action.type === "success") &&
        keys.some(
          (k) =>
            k.length === key.length && k.every((part, i) => key[i] === part),
        )
      ) {
        refresh();
      }
    });
    refresh();
    return unsubscribe;
  }, [cache, client, tenantId, roomId, accountId]);

  const expiredQuoteId =
    notice?.roomId === roomId &&
    notice.tenantId === tenantId &&
    notice.accountId === accountId
      ? notice.id
      : undefined;
  return {
    clean,
    verify,
    expiredQuoteId,
    quoteExpired: Boolean(expiredQuoteId),
    dismissQuoteNotice: () => setNotice(undefined),
  };
}
