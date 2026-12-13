import {
  ArrowDown01Icon,
  Cancel01Icon,
  LaptopIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { PointChatEnvelopeV1 } from "@/features/teamhub/point-chat-envelope";
import { useT } from "@/i18n/use-translation";

import { pointChatContextMessages as m } from "./point-chat-context.messages";

export {
  POINT_CHAT_ENVELOPE_PREFIX,
  POINT_CHAT_ENVELOPE_SUFFIX,
  parsePointChatContext,
  resolvePointChatTextBlock,
  stripPointChatEnvelopeForPreview,
  stripPointChatEnvelopeFromSegments,
  type ParsedPointChatContext,
  type PointChatEnvelopeBounds,
  type PointChatEnvelopeV1,
} from "@/features/teamhub/point-chat-envelope";

export interface PointChatContextChipProps {
  readonly context: PointChatEnvelopeV1;
}

export function PointChatContextChip({ context }: PointChatContextChipProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
      }
    }
    function onPointerDown(event: MouseEvent) {
      if (
        rootRef.current &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  const modeLabel =
    context.mode === "window"
      ? t(m.modeWindow)
      : context.mode === "region"
        ? t(m.modeRegion)
        : t(m.modeElement);
  const targetLabel = context.label || context.windowTitle || modeLabel;

  return (
    <div
      className="relative mb-1.5 flex w-fit max-w-full min-w-0 flex-col items-start"
      data-testid="point-chat-context-chip"
      ref={rootRef}
    >
      <button
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-label={t(m.chipAriaLabel, { app: context.app })}
        className="inline-flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-lg border border-border bg-app-surface-soft px-2 py-1 text-xs text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground">
          <Icon icon={context.isSecure ? Shield01Icon : LaptopIcon} size={11} />
        </span>
        <span className="min-w-0 truncate font-medium text-foreground">
          {context.app}
        </span>
        {targetLabel && targetLabel !== context.app ? (
          <>
            <span aria-hidden="true" className="shrink-0 text-muted-foreground">
              ·
            </span>
            <span className="min-w-0 truncate text-muted-foreground">
              {targetLabel}
            </span>
          </>
        ) : null}
        <Icon
          className={`shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
          icon={ArrowDown01Icon}
          size={12}
        />
      </button>

      {open ? (
        <div
          aria-label={t(m.popoverTitle)}
          className="mt-1.5 w-[min(24rem,calc(100vw-3rem))] max-w-full rounded-xl border border-border bg-background p-3 text-left text-xs text-foreground shadow-lg"
          data-testid="point-chat-context-popover"
          id={panelId}
          role="region"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium text-foreground">
                {context.app}
              </span>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {modeLabel}
              </span>
              {context.screenshotAttached ? (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {t(m.screenshotAttached)}
                </span>
              ) : null}
            </div>
            <button
              aria-label={t(m.close)}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close=""
              onClick={() => setOpen(false)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>

          {context.isSecure ? (
            <div
              className="mt-2 flex items-center gap-1.5 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-1.5 text-[11px] font-medium text-foreground"
              data-testid="point-chat-secure-indicator"
            >
              <Icon className="shrink-0" icon={Shield01Icon} size={13} />
              <span>{t(m.secureBadge)}</span>
            </div>
          ) : null}

          <dl className="mt-2 space-y-2">
            {context.windowTitle ? (
              <div>
                <dt className="text-[10px] font-medium text-muted-foreground">
                  {t(m.fieldWindow)}
                </dt>
                <dd className="mt-0.5 break-words text-foreground">
                  {context.windowTitle}
                </dd>
              </div>
            ) : null}

            {context.browserUrl ? (
              <div>
                <dt className="text-[10px] font-medium text-muted-foreground">
                  {t(m.fieldUrl)}
                </dt>
                <dd className="mt-0.5 break-words font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                  {context.browserUrl}
                </dd>
              </div>
            ) : null}

            {context.role ? (
              <div>
                <dt className="text-[10px] font-medium text-muted-foreground">
                  {t(m.fieldRole)}
                </dt>
                <dd className="mt-0.5 font-mono text-[11px] text-foreground">
                  {context.role}
                </dd>
              </div>
            ) : null}

            {context.text ? (
              <div>
                <dt className="text-[10px] font-medium text-muted-foreground">
                  {t(m.fieldText)}
                </dt>
                <dd className="mt-0.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 px-2 py-1.5 text-[11.5px] text-foreground">
                  {context.text}
                </dd>
              </div>
            ) : null}

            {context.surrounding ? (
              <div>
                <dt className="text-[10px] font-medium text-muted-foreground">
                  {t(m.fieldSurrounding)}
                </dt>
                <dd className="mt-0.5 max-h-20 overflow-y-auto whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
                  {context.surrounding}
                </dd>
              </div>
            ) : null}
          </dl>
        </div>
      ) : null}
    </div>
  );
}
