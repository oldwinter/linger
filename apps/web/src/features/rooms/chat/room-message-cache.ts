import type {
  InfiniteData,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";

import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubMessageThreadSummary,
} from "@/features/teamhub/teamhub-types";

import { normalizeTeamHubMessage } from "../bootstrap-queries";
import { roomMessageQueryKey, roomMessagesQueryKey } from "../room-queries";

export function replaceLoadedRoomMessage(
  queryClient: QueryClient,
  tenantId: string,
  roomId: string,
  rawAuthoritative: TeamHubMessage,
) {
  const authoritative = normalizeTeamHubMessage(rawAuthoritative);
  function replace(message: TeamHubMessage) {
    if (message.id !== authoritative.id) return message;
    if (
      message.card &&
      (!authoritative.card || message.card.version > authoritative.card.version)
    )
      return message;
    return authoritative;
  }

  const detailKey = roomMessageQueryKey(tenantId, roomId, authoritative.id);
  const detail = queryClient.getQueryState<TeamHubMessage>(detailKey);
  if (detail?.data || detail?.fetchStatus === "fetching") {
    queryClient.setQueryData(
      detailKey,
      detail.data ? replace(detail.data) : authoritative,
    );
  }
  queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
    roomMessagesQueryKey(tenantId, roomId),
    (cached) =>
      cached && {
        ...cached,
        pages: cached.pages.map((page) => ({
          ...page,
          items: page.items.map(replace),
        })),
      },
  );
}

export function patchRoomMessageThread(
  queryClient: QueryClient,
  tenantId: string,
  roomId: string,
  messageId: string,
  thread: TeamHubMessageThreadSummary,
) {
  queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
    roomMessagesQueryKey(tenantId, roomId),
    (cached) =>
      cached
        ? {
            ...cached,
            pages: cached.pages.map((page) => ({
              ...page,
              items: page.items.map((message) =>
                message.id === messageId ? { ...message, thread } : message,
              ),
            })),
          }
        : cached,
  );
  queryClient.setQueryData<TeamHubMessage>(
    roomMessageQueryKey(tenantId, roomId, messageId),
    (current) => (current ? { ...current, thread } : current),
  );
}

export function patchRoomMessageNotice(
  queryClient: QueryClient,
  tenantId: string,
  roomId: string,
  messageId: string,
  update: Pick<TeamHubMessage, "notice" | "raw_message" | "segments">,
) {
  queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
    roomMessagesQueryKey(tenantId, roomId),
    (cached) =>
      cached
        ? {
            ...cached,
            pages: cached.pages.map((page) => ({
              ...page,
              items: page.items.map((message) =>
                message.id === messageId ? { ...message, ...update } : message,
              ),
            })),
          }
        : cached,
  );
  queryClient.setQueryData<TeamHubMessage>(
    roomMessageQueryKey(tenantId, roomId, messageId),
    (current) => (current ? { ...current, ...update } : current),
  );
}

export function appendRoomMessage(
  queryClient: QueryClient,
  queryKey: QueryKey,
  rawMessage: TeamHubMessagePage["items"][number],
) {
  const message = normalizeTeamHubMessage(rawMessage);
  if (message.message_kind === "agent_runtime") {
    return;
  }
  queryClient.setQueryData<InfiniteData<TeamHubMessagePage>>(
    queryKey,
    (current) => {
      if (!current) {
        return current;
      }

      if (
        current.pages.some((page) =>
          page.items.some((item) => item.id === message.id),
        )
      ) {
        return current;
      }

      const [newestPage, ...olderPages] = current.pages;

      if (!newestPage) {
        return current;
      }

      return {
        ...current,
        pages: [
          { ...newestPage, items: [...newestPage.items, message] },
          ...olderPages,
        ],
      };
    },
  );
}
