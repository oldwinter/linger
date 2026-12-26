import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/use-translation";

import { roomChatLoadingMessages } from "./room-chat-loading.messages";

/**
 * The chat column while the lazy Room chat module loads (the header is already
 * painted by the Room surface). Mirrors {@link ChatLoading} so the conversation
 * reads as pending with message skeletons instead of a bare line of text.
 */
export function RoomChatLoading() {
  const t = useT();
  // Covers the whole Room surface, header included, so the real header does
  // not show its title and actions while the conversation is still loading;
  // everything appears together once the chat is ready.
  return (
    <div
      aria-busy="true"
      aria-label={t(roomChatLoadingMessages.loadingConversation)}
      className="absolute inset-0 z-[12] flex min-h-0 flex-col bg-app-surface"
      role="status"
    >
      <span className="sr-only">
        {t(roomChatLoadingMessages.loadingConversationStatus)}
      </span>
      <RoomHeaderLoading />
      <ChatLoading />
    </div>
  );
}

/** Mirrors the Room header's geometry: avatar, title, members and actions. */
export function RoomHeaderLoading() {
  return (
    <header className="room-chat-header room-header flex h-(--app-header-height) shrink-0 items-center gap-3.5 bg-app-surface pl-2.5 pr-4">
      <Skeleton className="size-8 shrink-0 rounded-[10px]" />
      <Skeleton className="h-3.5 w-32" />
      <div className="ml-auto flex shrink-0 items-center gap-3">
        <Skeleton className="h-[18px] w-16 rounded-full" />
        <Skeleton className="size-4" />
        <Skeleton className="size-4" />
      </div>
    </header>
  );
}

/** Enough message rows, with varied body lengths, to fill a typical viewport. */
const CHAT_LOADING_ROWS: ReadonlyArray<{
  id: string;
  lines: ReadonlyArray<{ id: string; width: string }>;
}> = [
  {
    id: "row-1",
    lines: [
      { id: "a", width: "w-3/4" },
      { id: "b", width: "w-2/5" },
    ],
  },
  {
    id: "row-2",
    lines: [
      { id: "a", width: "w-11/12" },
      { id: "b", width: "w-4/5" },
      { id: "c", width: "w-1/3" },
    ],
  },
  { id: "row-3", lines: [{ id: "a", width: "w-2/5" }] },
  {
    id: "row-4",
    lines: [
      { id: "a", width: "w-5/6" },
      { id: "b", width: "w-1/2" },
    ],
  },
  { id: "row-5", lines: [{ id: "a", width: "w-3/5" }] },
  {
    id: "row-6",
    lines: [
      { id: "a", width: "w-11/12" },
      { id: "b", width: "w-3/4" },
      { id: "c", width: "w-2/5" },
    ],
  },
  { id: "row-7", lines: [{ id: "a", width: "w-1/2" }] },
  {
    id: "row-8",
    lines: [
      { id: "a", width: "w-4/5" },
      { id: "b", width: "w-1/3" },
    ],
  },
];

export function ChatLoading() {
  return (
    <div
      className="room-chat-column flex min-h-0 w-full min-w-0 flex-1 flex-col"
      aria-hidden="true"
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-3">
        {/* Fill the column from the bottom with a full conversation's worth of
            rows (the top overflows and clips) so the loaded timeline — usually
            a screen full of messages — does not pop in above an empty gap. */}
        <div className="room-readable mt-auto space-y-3 pt-3 pb-5">
          {CHAT_LOADING_ROWS.map((row) => (
            <div className="room-message-card" key={row.id}>
              <Skeleton className="size-9 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1 pt-1 pl-2">
                <div className="flex h-[18px] items-center gap-2">
                  <Skeleton className="h-3 w-20" />
                  <Skeleton className="h-2 w-10" />
                </div>
                {row.lines.map((line, lineIndex) => (
                  <Skeleton
                    className={`${lineIndex === 0 ? "mt-3" : "mt-2"} h-3 ${line.width}`}
                    key={line.id}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="room-composer-dock shrink-0 px-3">
        <div className="room-readable flex h-[50px] items-center gap-4 rounded-[var(--composer-radius)] border border-app-border px-2">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <Skeleton className="h-3 w-28 max-w-[40%]" />
          <Skeleton className="ml-auto size-8 shrink-0 rounded-full" />
        </div>
      </div>
    </div>
  );
}
