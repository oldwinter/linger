import {
  ArrowDown01Icon,
  Cancel01Icon,
  LaptopIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { pointChatContextMessages as m } from "./point-chat-context.messages";

export const POINT_CHAT_ENVELOPE_PREFIX = "<!-- lingerx:point-chat:v1 ";
export const POINT_CHAT_ENVELOPE_SUFFIX = " -->";

export interface PointChatEnvelopeBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PointChatEnvelopeV1 {
  readonly v: 1;
  readonly untrustedScreenContext: true;
  readonly mode: "element" | "window" | "region";
  readonly app: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly label?: string;
  readonly text?: string;
  readonly surrounding?: string;
  readonly bounds?: PointChatEnvelopeBounds;
  readonly isSecure?: boolean;
  readonly screenshotAttached?: boolean;
}

export interface ParsedPointChatContext {
  readonly cleanBody: string;
  readonly context: PointChatEnvelopeV1 | null;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalBounds(value: unknown): PointChatEnvelopeBounds | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const w =
    typeof rec.w === "number" && Number.isFinite(rec.w)
      ? rec.w
      : typeof rec.width === "number" && Number.isFinite(rec.width)
        ? rec.width
        : undefined;
  const h =
    typeof rec.h === "number" && Number.isFinite(rec.h)
      ? rec.h
      : typeof rec.height === "number" && Number.isFinite(rec.height)
        ? rec.height
        : undefined;
  if (
    typeof rec.x === "number" &&
    Number.isFinite(rec.x) &&
    typeof rec.y === "number" &&
    Number.isFinite(rec.y) &&
    w !== undefined &&
    h !== undefined
  ) {
    return { x: rec.x, y: rec.y, w, h };
  }
  return undefined;
}

/**
 * Strips a leading `<!-- lingerx:point-chat:v1 {...} -->` envelope from a chat
 * message body and parses the structured screen context via standard
 * `JSON.parse` (which safely unescapes `--\u003E` without ever evaluating HTML).
 */
export function parsePointChatContext(rawBody: string): ParsedPointChatContext {
  if (typeof rawBody !== "string") {
    return { cleanBody: "", context: null };
  }
  const trimmedStart = rawBody.trimStart();
  if (!trimmedStart.startsWith(POINT_CHAT_ENVELOPE_PREFIX)) {
    return { cleanBody: rawBody, context: null };
  }
  const suffixIndex = trimmedStart.indexOf(
    POINT_CHAT_ENVELOPE_SUFFIX,
    POINT_CHAT_ENVELOPE_PREFIX.length,
  );
  if (suffixIndex < 0) {
    return { cleanBody: rawBody, context: null };
  }
  const jsonPayload = trimmedStart.slice(
    POINT_CHAT_ENVELOPE_PREFIX.length,
    suffixIndex,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonPayload);
  } catch {
    return { cleanBody: rawBody, context: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { cleanBody: rawBody, context: null };
  }
  const rec = parsed as Record<string, unknown>;
  const mode = rec.mode;
  if (
    rec.v !== 1 ||
    rec.untrustedScreenContext !== true ||
    (mode !== "element" && mode !== "window" && mode !== "region") ||
    typeof rec.app !== "string" ||
    rec.app.trim().length === 0
  ) {
    return { cleanBody: rawBody, context: null };
  }

  const context: PointChatEnvelopeV1 = {
    v: 1,
    untrustedScreenContext: true,
    mode,
    app: rec.app.trim(),
    bundleId: asOptionalString(rec.bundleId),
    windowTitle: asOptionalString(rec.windowTitle),
    browserUrl: asOptionalString(rec.browserUrl),
    role: asOptionalString(rec.role),
    label: asOptionalString(rec.label),
    text: asOptionalString(rec.text),
    surrounding: asOptionalString(rec.surrounding),
    bounds: asOptionalBounds(rec.bounds),
    isSecure: typeof rec.isSecure === "boolean" ? rec.isSecure : undefined,
    screenshotAttached:
      typeof rec.screenshotAttached === "boolean"
        ? rec.screenshotAttached
        : undefined,
  };

  const remainder = trimmedStart.slice(
    suffixIndex + POINT_CHAT_ENVELOPE_SUFFIX.length,
  );
  const cleanBody = remainder.replace(/^\r?\n(?:\r?\n)?/u, "");
  return { cleanBody, context };
}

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
      className="relative mb-1.5 inline-flex max-w-full flex-col items-start"
      data-testid="point-chat-context-chip"
      ref={rootRef}
    >
      <button
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-label={t(m.chipAriaLabel, { app: context.app })}
        className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-app-surface-soft px-2 py-1 text-xs text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground">
          <Icon icon={context.isSecure ? Shield01Icon : LaptopIcon} size={11} />
        </span>
        <span className="shrink-0 font-medium text-foreground">
          {context.app}
        </span>
        {targetLabel && targetLabel !== context.app ? (
          <>
            <span aria-hidden="true" className="text-muted-foreground">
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
          className="mt-1.5 w-96 max-w-[min(24rem,calc(100vw-3rem))] rounded-xl border border-border bg-background p-3 text-left text-xs text-foreground shadow-lg"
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
