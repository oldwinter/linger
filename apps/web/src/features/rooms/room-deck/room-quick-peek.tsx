import {
  Calendar03Icon,
  File01Icon,
  PinIcon,
} from "@hugeicons/core-free-icons";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { m as motionElem } from "motion/react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useTranslation } from "@/i18n/use-translation";
import { formatUpdatedAt } from "@/lib/date-format";

import { ActorAvatar } from "../members/actor-avatar";
import { shellExtrasMessages } from "../shell-extras.messages";
import {
  roomDocumentsQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomPinsQueryOptions,
  roomRoutinesQueryOptions,
} from "../room-queries";
import { roomDeckMessages as dm } from "./room-deck.messages";
import { cleanRoomMessagePreview } from "./room-deck-reasons";
import {
  INDEX_DECK_SPRING,
  INSTANT_TRANSITION,
} from "./room-deck-stage-motion";

const PEEK_MESSAGE_COUNT = 5;

/**
 * Expandable inline context preview for a Room card. Queries fire strictly on
 * demand when opened, letting users scan recent messages and workspace metadata
 * without leaving the card stage.
 */
export function RoomQuickPeek({
  open,
  reducedMotion,
  roomId,
  simpleMode = false,
  tenantId,
}: {
  open: boolean;
  reducedMotion: boolean;
  roomId: string;
  simpleMode?: boolean;
  tenantId: string;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const { client } = useTeamHubRuntime();
  const canQuery = open && typeof client.api?.GET === "function";

  const messages = useInfiniteQuery({
    ...roomMessagesInfiniteQueryOptions(client, tenantId, roomId),
    enabled: canQuery,
  });

  const documents = useQuery({
    ...roomDocumentsQueryOptions(client, tenantId, roomId),
    enabled: canQuery && !simpleMode,
    retry: false,
  });

  const routines = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, roomId),
    enabled: canQuery && !simpleMode,
    retry: false,
  });

  const pins = useQuery({
    ...roomPinsQueryOptions(client, tenantId, roomId),
    enabled: canQuery && !simpleMode,
    retry: false,
  });

  if (!open) return null;

  const rawItems =
    messages.data?.pages.flatMap((page) =>
      Array.isArray(page?.items) ? page.items : [],
    ) ?? [];

  const conversationItems = rawItems
    .filter(
      (item): item is NonNullable<typeof item> =>
        Boolean(item?.id) && item.message_kind !== "agent_runtime",
    )
    .sort((left, right) => (left.room_seq ?? 0) - (right.room_seq ?? 0))
    .slice(-PEEK_MESSAGE_COUNT);

  const docsCount = Array.isArray(documents.data?.items)
    ? documents.data.items.length
    : undefined;
  const routinesCount = Array.isArray(routines.data?.items)
    ? routines.data.items.length
    : undefined;
  const pinsCount = Array.isArray(pins.data?.items)
    ? pins.data.items.length
    : undefined;

  const hasArtifactStrip =
    !simpleMode &&
    ((docsCount ?? 0) > 0 || (routinesCount ?? 0) > 0 || (pinsCount ?? 0) > 0);

  return (
    <motionElem.div
      animate={{ opacity: 1, y: 0 }}
      className="mt-4 overflow-hidden rounded-xl border border-border bg-muted"
      data-testid="room-quick-peek"
      initial={reducedMotion ? false : { opacity: 0.9, y: -4 }}
      transition={reducedMotion ? INSTANT_TRANSITION : INDEX_DECK_SPRING}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2">
        <span className="text-xs font-medium text-muted-foreground">
          {t(dm.quickPeekHeading)}
        </span>
        {hasArtifactStrip ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {docsCount && docsCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-2xs text-secondary-foreground tabular-nums">
                <Icon className="opacity-70" icon={File01Icon} size={11} />
                <span>{t(dm.quickPeekDocs, { count: docsCount })}</span>
              </span>
            ) : null}
            {routinesCount && routinesCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-2xs text-secondary-foreground tabular-nums">
                <Icon className="opacity-70" icon={Calendar03Icon} size={11} />
                <span>{t(dm.quickPeekRoutines, { count: routinesCount })}</span>
              </span>
            ) : null}
            {pinsCount && pinsCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-2xs text-secondary-foreground tabular-nums">
                <Icon className="opacity-70" icon={PinIcon} size={11} />
                <span>{t(dm.quickPeekPins, { count: pinsCount })}</span>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="px-3.5 py-2.5">
        {messages.isPending ? (
          <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
            <Spinner size={13} />
            <span>{t(dm.quickPeekLoading)}</span>
          </div>
        ) : messages.isError ? (
          <div className="flex items-center justify-between gap-2 py-1 text-xs text-destructive">
            <span>{t(dm.quickPeekFailed)}</span>
            <Button
              onClick={() => void messages.refetch()}
              size="compact"
              tone="ghost"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : conversationItems.length === 0 ? (
          <p className="py-1.5 text-xs text-muted-foreground">
            {t(dm.quickPeekEmpty)}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {conversationItems.map((message) => {
              const snippet = cleanRoomMessagePreview(message.raw_message, 220);
              const author = message.author ?? undefined;
              const authorName =
                typeof author?.display_name === "string"
                  ? author.display_name
                  : "";
              const authorLabel =
                authorName.trim() || t(shellExtrasMessages.unknownActor);
              const authorKind = author?.kind === "agent" ? "agent" : "human";
              const createdAt =
                typeof message.created_at === "string" &&
                message.created_at.length > 0
                  ? message.created_at
                  : undefined;
              return (
                <li className="flex items-start gap-2.5 py-2" key={message.id}>
                  <span className="mt-0.5 shrink-0">
                    <ActorAvatar
                      actorId={author?.id}
                      kind={authorKind}
                      name={authorName}
                      showTitle={false}
                      size="xxs"
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-xs font-medium text-foreground">
                        {authorLabel}
                      </span>
                      {createdAt ? (
                        <span className="shrink-0 text-2xs text-app-subtle">
                          {formatUpdatedAt(createdAt, undefined, translation)}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 break-words [overflow-wrap:anywhere] text-xs leading-5 text-secondary-foreground">
                      {snippet || "—"}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </motionElem.div>
  );
}
