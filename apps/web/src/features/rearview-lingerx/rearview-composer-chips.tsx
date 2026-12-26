import { ArrowUpRight01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { type RefObject, useLayoutEffect } from "react";
import {
  type NavigateFunction,
  useInRouterContext,
  useNavigate,
} from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { formatRearviewClockOnly, type RearviewEntry } from "./rearview-client";
import {
  formatHumanRearviewChain,
  receiptBadgeClassName,
} from "./rearview-labels";
import { rearviewMessages as m } from "./rearview.messages";

export interface RearviewComposerChipsProps {
  readonly editorRef: RefObject<HTMLTextAreaElement | null>;
  readonly entries: readonly RearviewEntry[];
  readonly onJumpToRoom?: (entry: RearviewEntry) => void;
  readonly onRegisterNavigate?: (navigate: NavigateFunction | null) => void;
  readonly onRemove: (id: string) => void;
}

function RearviewChipRouterBridge({
  onRegister,
}: {
  readonly onRegister: (navigate: NavigateFunction | null) => void;
}) {
  const navigate = useNavigate();
  useLayoutEffect(() => {
    onRegister(navigate);
    return () => onRegister(null);
  }, [navigate, onRegister]);
  return null;
}

/**
 * Compact public-receipt pill bar shown above the chat composer when the user
 * attaches one or more local Rearview trails via `@\u8db3\u8ff9` / `@rearview`.
 *
 * Outgoing messages only serialize the 4 public columns (`t`, `i`, `c`, `m`),
 * while the local jump button uses `entry.x.roomId` + `createSourceJumpState()`.
 */
export function RearviewComposerChips({
  editorRef,
  entries,
  onJumpToRoom,
  onRegisterNavigate,
  onRemove,
}: RearviewComposerChipsProps) {
  const t = useT();
  const inRouter = useInRouterContext();
  if (entries.length === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 px-2 pt-1.5"
      data-testid="rearview-composer-chips"
    >
      {inRouter && onRegisterNavigate ? (
        <RearviewChipRouterBridge onRegister={onRegisterNavigate} />
      ) : null}
      {entries.map((entry) => {
        const clock = formatRearviewClockOnly(entry.t);
        const humanChain = formatHumanRearviewChain(entry.c, t);
        const canJump = Boolean(entry.x?.roomId && onJumpToRoom && inRouter);
        return (
          <div
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-muted/60 py-1 pr-1.5 pl-2 text-xs text-foreground"
            data-testid={`rearview-composer-chip-${entry.i}`}
            key={entry.i}
            title={`${humanChain} \u2014 ${t(m.chipPublicOnlyTitle)}`}
          >
            <span
              aria-hidden="true"
              className={`inline-flex size-4 shrink-0 items-center justify-center rounded-full border font-mono text-[10px] font-semibold ${receiptBadgeClassName(entry.m)}`}
            >
              {entry.m}
            </span>
            <span className="truncate font-mono text-[11px] tabular-nums">
              {t(m.chipLabel, {
                id: entry.i,
                time: clock,
                mark: entry.m,
              })}
            </span>
            {canJump ? (
              <button
                aria-label={t(m.chipJumpAria, { id: entry.i })}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`rearview-composer-chip-jump-${entry.i}`}
                onClick={() => onJumpToRoom?.(entry)}
                title={t(m.jumpToRoomAction)}
                type="button"
              >
                <Icon icon={ArrowUpRight01Icon} size={12} />
              </button>
            ) : null}
            <button
              aria-label={t(m.chipRemoveAria, { id: entry.i })}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`rearview-composer-chip-remove-${entry.i}`}
              data-voice-risk="never"
              onClick={() => {
                onRemove(entry.i);
                editorRef.current?.focus({ preventScroll: true });
              }}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={11} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
