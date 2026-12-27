import { ArrowRight01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { extractFollowupChips, type FollowupChip } from "./followup-extractor";
import { followupLingerxMessages as m } from "./followup-lingerx.messages";

const STAGED_CONFIRMATION_MS = 1_400;

export interface FollowupChipsStripProps {
  readonly body: string;
  readonly onQuickFollowUp: (prompt: string) => void;
}

/**
 * Restrained post-run follow-up chip strip mounted on the latest completed
 * Agent reply bubble in Expert and Detailed modes. Clicking a chip only fills
 * and focuses the composer draft — it never sends a message automatically.
 */
export function FollowupChipsStrip({
  body,
  onQuickFollowUp,
}: FollowupChipsStripProps) {
  const t = useT();
  const chips = useMemo(() => extractFollowupChips(body), [body]);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const [isLatestInTimeline, setIsLatestInTimeline] = useState(true);
  const [staged, setStaged] = useState<{
    readonly chipId: string;
    readonly bodyKey: string;
  } | null>(null);
  const timerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const timeline = anchor.closest<HTMLElement>(
      "[data-latest-agent-message-id]",
    );
    if (!timeline) {
      setIsLatestInTimeline(true);
      return;
    }
    const rowId =
      anchor.closest("[data-message-id]")?.getAttribute("data-message-id") ??
      null;
    const sync = () => {
      const latestId = timeline.getAttribute("data-latest-agent-message-id");
      setIsLatestInTimeline(Boolean(rowId && latestId && rowId === latestId));
    };
    sync();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(timeline, {
      attributeFilter: ["data-latest-agent-message-id"],
      attributes: true,
    });
    return () => observer.disconnect();
  }, [body, chips.length]);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [body]);

  if (chips.length === 0) return null;

  if (!isLatestInTimeline) {
    return <div aria-hidden="true" className="hidden" ref={anchorRef} />;
  }

  const activeStagedId = staged?.bodyKey === body ? staged.chipId : null;

  const handleSelect = (chip: FollowupChip) => {
    onQuickFollowUp(chip.prompt);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    setStaged({ chipId: chip.id, bodyKey: body });
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setStaged((current) =>
        current?.bodyKey === body && current.chipId === chip.id
          ? null
          : current,
      );
    }, STAGED_CONFIRMATION_MS);
  };

  return (
    <div
      className="mt-2.5 min-w-0 max-w-full border-t border-app-border/60 pt-2"
      data-testid="followup-chips-strip"
      ref={anchorRef}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium leading-4 text-app-muted">
          {t(m.stripLabel)}
        </span>
        <span
          aria-live="polite"
          className="text-[11px] font-medium leading-4 text-app-success"
          data-testid="followup-chips-status"
        >
          {activeStagedId ? t(m.stagedAnnouncement) : ""}
        </span>
      </div>
      <div
        aria-label={t(m.groupAria)}
        className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
        role="group"
      >
        {chips.map((chip) => {
          const isStaged = activeStagedId === chip.id;
          return (
            <button
              className={cn(
                "inline-flex min-h-7 max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-4 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[24px] motion-reduce:transition-none",
                isStaged
                  ? "border-app-border-strong bg-app-hover text-app-ink"
                  : "border-app-border/75 bg-app-surface-soft/50 text-app-body hover:border-app-border-strong hover:bg-app-hover hover:text-app-ink",
              )}
              data-followup-staged={isStaged ? "true" : undefined}
              key={chip.id}
              onClick={() => handleSelect(chip)}
              title={t(m.chipTooltipHint, { prompt: chip.prompt })}
              type="button"
            >
              <Icon
                className={cn(
                  "shrink-0",
                  isStaged ? "text-app-success" : "text-app-muted",
                )}
                icon={isStaged ? Tick02Icon : ArrowRight01Icon}
                size={11}
              />
              <span className="min-w-0 truncate">{chip.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default FollowupChipsStrip;
