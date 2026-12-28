import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { AgentActivityRingKind } from "./activity-ring-classifier";
import { resolveActivityRingMessage } from "./activity-ring.messages";

export type AgentActivityLoadingRingSize = "sidebar" | "md" | "compact";

export interface AgentActivityLoadingRingProps {
  /** Live execution category: generic thinking, shell command, or Python script. */
  readonly activity?: AgentActivityRingKind;
  /** Layout slot sizing variant. */
  readonly size?: AgentActivityLoadingRingSize;
  /** Optional accessible label override used only in generic thinking state. */
  readonly thinkingLabel?: string;
  /** When true, marks the indicator decorative (inside an already-labelled live button). */
  readonly decorative?: boolean;
  /** When true (e.g. active Another Me accent card), inherits parent text color. */
  readonly onAccentSurface?: boolean;
  readonly className?: string;
  readonly "data-testid"?: string;
}

const SLOT_SIZE_CLASS: Readonly<Record<AgentActivityLoadingRingSize, string>> =
  {
    // Inside a 16px sidebar preview line, reserve full 24px width with 16px box
    // height so the 23px expanded ring centers cleanly inside row padding with
    // zero row-height jump and zero horizontal layout shift.
    sidebar: "h-4 w-6 overflow-visible",
    md: "size-6",
    compact: "size-5",
  };

const GLYPH_BASE_CLASS =
  "pointer-events-none absolute inset-0 flex items-center justify-center will-change-[opacity,transform,filter] transition-[opacity,transform,filter] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:scale-100 motion-reduce:blur-none motion-reduce:transition-opacity motion-reduce:duration-[120ms]";

const GLYPH_VISIBLE_CLASS = "opacity-100 scale-100 blur-none duration-[180ms]";
const GLYPH_HIDDEN_CLASS = "opacity-0 scale-[0.68] blur-[2px] duration-[150ms]";

/**
 * Dynamic Agent Activity Loading Ring.
 *
 * Keeps the outer spinning ring continuously mounted across
 * `thinking <-> shell <-> python` transitions so its rotation phase never
 * resets, while expanding in place inside a fixed layout slot (zero CLS) to
 * cross-morph a crisp `>_` terminal glyph or dual-snake Python icon.
 */
export function AgentActivityLoadingRing({
  activity = "thinking",
  className,
  "data-testid": testId,
  decorative = false,
  onAccentSurface = false,
  size = "md",
  thinkingLabel,
}: AgentActivityLoadingRingProps) {
  const t = useT();
  const state: AgentActivityRingKind =
    activity === "shell" || activity === "python" ? activity : "thinking";
  const expanded = state !== "thinking";
  const label =
    state === "thinking" && thinkingLabel
      ? thinkingLabel
      : t(resolveActivityRingMessage(state));

  const isCompact = size === "compact";
  const scalerClass = cn(
    "absolute flex items-center justify-center will-change-transform transition-transform duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
    isCompact ? "size-5" : "size-[23px]",
    expanded ? "scale-100" : isCompact ? "scale-[0.7]" : "scale-[0.69565]",
  );

  return (
    <span
      aria-hidden={decorative ? "true" : undefined}
      aria-label={decorative ? undefined : label}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center align-middle",
        SLOT_SIZE_CLASS[size],
        onAccentSurface ? "text-current" : "text-app-muted",
        className,
      )}
      data-activity-ring-state={state}
      data-expanded={expanded ? "true" : "false"}
      data-size={size}
      data-testid={testId}
      role={decorative ? undefined : "status"}
      title={decorative ? undefined : label}
    >
      <span aria-hidden="true" className={scalerClass}>
        <svg
          className="block size-full will-change-transform motion-safe:animate-[spin_0.96s_linear_infinite] motion-reduce:animate-none motion-reduce:-rotate-45"
          data-activity-ring-spinner=""
          fill="none"
          viewBox="0 0 24 24"
        >
          <circle
            className="stroke-current opacity-[0.16] dark:opacity-[0.18]"
            cx="12"
            cy="12"
            r="10"
            strokeWidth="1.75"
            vectorEffect="non-scaling-stroke"
          />
          <circle
            className="stroke-current opacity-[0.88]"
            cx="12"
            cy="12"
            r="10"
            strokeDasharray="17.6 63"
            strokeLinecap="round"
            strokeWidth="1.75"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </span>

      <span
        aria-hidden="true"
        className={cn(
          GLYPH_BASE_CLASS,
          state === "shell" ? GLYPH_VISIBLE_CLASS : GLYPH_HIDDEN_CLASS,
        )}
        data-activity-ring-glyph="shell"
        data-visible={state === "shell" ? "true" : "false"}
      >
        <svg
          className={cn(
            isCompact ? "size-[10px]" : "size-[11.5px]",
            onAccentSurface
              ? "text-current opacity-95"
              : "text-app-ink opacity-90",
          )}
          fill="none"
          viewBox="0 0 16 16"
        >
          <path
            d="M3 4.65L6.85 8L3 11.35"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.75"
          />
          <path
            d="M8.5 11.35H13.1"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.75"
          />
        </svg>
      </span>

      <span
        aria-hidden="true"
        className={cn(
          GLYPH_BASE_CLASS,
          state === "python" ? GLYPH_VISIBLE_CLASS : GLYPH_HIDDEN_CLASS,
        )}
        data-activity-ring-glyph="python"
        data-visible={state === "python" ? "true" : "false"}
      >
        <svg
          className={isCompact ? "size-[11px]" : "size-[12.5px]"}
          fill="none"
          viewBox="0 0 24 24"
        >
          <path
            className="fill-[#3b82c4] dark:fill-[#4b8bbe]"
            d="M11.91 2C7.42 2 7.7 3.95 7.7 3.95l.01 2.02h4.29v.61H6.01S3.1 6.25 3.1 10.8c0 4.55 2.54 4.39 2.54 4.39h1.51v-2.11s-.08-2.54 2.5-2.54h4.31s2.42.04 2.42-2.34V4.27S16.75 2 11.91 2Zm-2.39 1.32a.78.78 0 1 1 0 1.56.78.78 0 0 1 0-1.56Z"
          />
          <path
            className="fill-[#e5a910] dark:fill-[#ffd43b]"
            d="M12.09 22c4.49 0 4.21-1.95 4.21-1.95l-.01-2.02H12v-.61h5.99s2.91.33 2.91-4.22c0-4.55-2.54-4.39-2.54-4.39h-1.51v2.11s.08 2.54-2.5 2.54h-4.31s-2.42-.04-2.42 2.34v3.93S7.25 22 12.09 22Zm2.39-1.32a.78.78 0 1 1 0-1.56.78.78 0 0 1 0 1.56Z"
          />
        </svg>
      </span>
    </span>
  );
}
