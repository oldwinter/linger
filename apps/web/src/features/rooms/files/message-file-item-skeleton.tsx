import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";

import { chatMessages } from "../chat/chat.messages";

/**
 * The place of a file whose kind is not known yet: the card's size, with no
 * icon, name or type to replace once it is known.
 */
export function MessageFileItemSkeleton({ name }: { name: string }) {
  const t = useT();
  return (
    <div
      aria-label={t(chatMessages.loadingFile, { name })}
      className="w-[var(--chat-file-width)] max-w-full rounded-xl border border-app-border bg-card shadow-[var(--chat-card-shadow)]"
      data-message-file-item
      role="status"
    >
      <span className="flex items-center gap-3 p-4">
        <Skeleton className="size-10 shrink-0" />
        <span className="min-w-0 flex-1">
          <Skeleton className="h-3.5 w-3/5" />
          <Skeleton className="mt-2 h-3 w-1/4" />
        </span>
      </span>
    </div>
  );
}

/** "Markdown · 12 KB", or just the type when the size is unknown. */
export function fileItemDetail(typeLabel: string, sizeBytes?: number) {
  return sizeBytes ? `${typeLabel} · ${formatBytes(sizeBytes)}` : typeLabel;
}
