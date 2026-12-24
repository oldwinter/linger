import { AlignBottomIcon, AlignTopIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { chatUxMessages as m } from "./chat-ux-lingerx.messages";
import {
  type StreamingScrollMode,
  useStreamingScrollMode,
  writeStreamingScrollMode,
} from "./chat-ux-preferences";

function isCoarsePointer(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * Lightweight in-chat composer toolbar toggle between "Follow bottom" and
 * "Stay at prompt" streaming reply scroll modes, synchronized with Settings.
 */
export function StreamingScrollToggle() {
  const t = useT();
  const mode = useStreamingScrollMode();
  const isStayAtPrompt = mode === "stay_at_prompt";
  const nextMode: StreamingScrollMode = isStayAtPrompt
    ? "follow_bottom"
    : "stay_at_prompt";

  const currentLabel = t(
    isStayAtPrompt
      ? m.streamingScrollStayAtPrompt
      : m.streamingScrollFollowBottom,
  );
  const nextLabel = t(
    isStayAtPrompt
      ? m.streamingScrollFollowBottom
      : m.streamingScrollStayAtPrompt,
  );
  const shortLabel = t(
    isStayAtPrompt
      ? m.streamingScrollStayAtPromptShort
      : m.streamingScrollFollowBottomShort,
  );

  function handleClick() {
    writeStreamingScrollMode(nextMode);
    if (isCoarsePointer()) {
      showToast({
        durationMs: 2_400,
        message: t(m.streamingScrollSwitchedToast, { mode: nextLabel }),
        tone: "neutral",
      });
    }
  }

  return (
    <button
      aria-label={t(m.streamingScrollToggleAria, {
        current: currentLabel,
        next: nextLabel,
      })}
      aria-pressed={isStayAtPrompt}
      className={cn(
        "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[9px] border px-2 text-[12px] font-medium leading-none transition-[background-color,border-color,color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-ink active:scale-[0.97] motion-reduce:transition-none",
        isStayAtPrompt
          ? "border-border bg-[var(--composer-action-surface)] text-app-ink hover:bg-[var(--composer-action-hover)]"
          : "border-transparent bg-transparent text-app-muted hover:bg-[var(--composer-action-surface)] hover:text-app-ink",
      )}
      data-scroll-mode={mode}
      data-testid="streaming-scroll-mode-toggle"
      data-voice-risk="never"
      onClick={handleClick}
      onMouseDown={(event) => event.preventDefault()}
      title={t(m.streamingScrollToggleTooltip, {
        current: currentLabel,
        next: nextLabel,
      })}
      type="button"
    >
      <Icon
        aria-hidden="true"
        className="shrink-0"
        icon={isStayAtPrompt ? AlignTopIcon : AlignBottomIcon}
        size={13}
      />
      <span className="hidden whitespace-nowrap sm:inline">{shortLabel}</span>
    </button>
  );
}
