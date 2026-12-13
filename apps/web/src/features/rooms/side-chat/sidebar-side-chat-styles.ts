import { cn } from "@/lib/cn";

export function sidebarSideChatLinkClass(emphasized: boolean): string {
  return cn(
    "flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs",
    "transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    "[@media(pointer:coarse)]:min-h-10 [@media(pointer:coarse)]:pr-10",
    emphasized
      ? "font-medium text-foreground"
      : "text-app-muted hover:text-app-ink",
  );
}

export const SIDEBAR_SIDE_CHAT_REVEAL_CLASS = cn(
  "row-reveal-action flex items-center",
  "has-[:focus-visible]:!opacity-100 has-[:focus-visible]:!scale-100",
  "[@media(pointer:coarse)]:!opacity-100 [@media(pointer:coarse)]:!scale-100",
);

export const SIDEBAR_SIDE_CHAT_ARCHIVE_BUTTON_CLASS = cn(
  "flex size-7 items-center justify-center rounded-md text-app-muted transition-colors",
  "hover:bg-foreground/[0.08] hover:text-foreground",
  "focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
  "disabled:opacity-40 [@media(pointer:coarse)]:size-9",
);
