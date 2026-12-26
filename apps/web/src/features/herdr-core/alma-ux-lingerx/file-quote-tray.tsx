import {
  ArrowDown01Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  File01Icon,
  SentIcon,
  SourceCodeIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import type { InteractiveTuiSlashCommand } from "./session-health-helpers";

export type FileQuoteKind = "quote" | "reference";

export interface FileQuoteItem {
  readonly id: string;
  readonly kind: FileQuoteKind;
  readonly filePath: string;
  readonly startLine?: number | null;
  readonly endLine?: number | null;
  readonly snippet?: string;
}

export type NewFileQuoteInput = Omit<FileQuoteItem, "id">;

let quoteCounter = 0;

export function formatQuoteLocation(
  item: Pick<FileQuoteItem, "filePath" | "startLine" | "endLine">,
): string {
  const start =
    typeof item.startLine === "number" &&
    Number.isFinite(item.startLine) &&
    item.startLine > 0
      ? Math.floor(item.startLine)
      : null;
  const end =
    typeof item.endLine === "number" &&
    Number.isFinite(item.endLine) &&
    item.endLine > 0
      ? Math.floor(item.endLine)
      : null;
  if (start !== null && end !== null && end > start) {
    return `${item.filePath}:${start}-${end}`;
  }
  if (start !== null) {
    return `${item.filePath}:${start}`;
  }
  return item.filePath;
}

function normalizeSnippet(snippet: string | undefined): string | undefined {
  if (typeof snippet !== "string") return undefined;
  const trimmed = snippet.trimEnd();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function addFileQuoteItem(
  items: readonly FileQuoteItem[],
  input: NewFileQuoteInput,
): readonly FileQuoteItem[] {
  const filePath = input.filePath.trim();
  if (!filePath) return items;
  const startLine =
    typeof input.startLine === "number" && Number.isFinite(input.startLine)
      ? Math.floor(input.startLine)
      : null;
  const endLine =
    typeof input.endLine === "number" && Number.isFinite(input.endLine)
      ? Math.floor(input.endLine)
      : startLine;
  const snippet =
    input.kind === "quote" ? normalizeSnippet(input.snippet) : undefined;

  const duplicate = items.some(
    (existing) =>
      existing.kind === input.kind &&
      existing.filePath === filePath &&
      (existing.startLine ?? null) === startLine &&
      (existing.endLine ?? null) === endLine &&
      (existing.snippet ?? undefined) === snippet,
  );
  if (duplicate) return items;

  quoteCounter += 1;
  return [
    ...items,
    {
      id: `fq-${quoteCounter}-${filePath}`,
      kind: input.kind,
      filePath,
      startLine,
      endLine,
      ...(snippet !== undefined ? { snippet } : {}),
    },
  ];
}

export function removeFileQuoteItem(
  items: readonly FileQuoteItem[],
  id: string,
): readonly FileQuoteItem[] {
  const next = items.filter((item) => item.id !== id);
  return next.length === items.length ? items : next;
}

/**
 * Serializes staged multi-file quotes and path references cleanly alongside
 * the user's draft message without dropping or mutating user draft text.
 */
export function serializeFileQuotesWithDraft(
  items: readonly FileQuoteItem[],
  draft: string,
): string {
  const trimmedDraft = draft.trim();
  if (items.length === 0) return trimmedDraft;

  const blocks = items.map((item) => {
    const location = formatQuoteLocation(item);
    if (item.kind === "quote" && item.snippet) {
      const longestTicks =
        item.snippet
          .match(/`+/gu)
          ?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
      const fence = "`".repeat(Math.max(3, longestTicks + 1));
      return `Quote (${location}):\n${fence}\n${item.snippet}\n${fence}`;
    }
    return `Reference: ${location}`;
  });

  if (trimmedDraft.length > 0) {
    blocks.push(trimmedDraft);
  }
  return blocks.join("\n\n");
}

export interface FileQuoteTrayProps {
  readonly items: readonly FileQuoteItem[];
  readonly onRemove: (id: string) => void;
  readonly onJumpToSource?: (item: FileQuoteItem) => void;
  readonly className?: string;
}

/**
 * Alma-style multi-file quote/reference tray stacked cleanly above the
 * `TerminalLightView` composer without overwriting draft input.
 */
export function FileQuoteTray({
  items,
  onRemove,
  onJumpToSource,
  className,
}: FileQuoteTrayProps) {
  const t = useT();
  const [expandedIds, setExpandedIds] = useState<
    Readonly<Record<string, boolean>>
  >({});

  if (items.length === 0) return null;

  function toggleExpanded(id: string) {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  return (
    <div
      aria-label={t(ux.quoteTrayLabel)}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border border-border bg-muted/25 p-2",
        className,
      )}
      data-testid="herdr-file-quote-tray"
      role="region"
    >
      <div className="flex items-center justify-between gap-2 px-0.5 text-[11px] font-medium text-muted-foreground">
        <span>{t(ux.quoteTrayLabel)}</span>
        <span className="tabular-nums">
          {t(ux.quoteTrayCount, { count: items.length })}
        </span>
      </div>

      <div className="flex flex-col gap-1">
        {items.map((item) => {
          const location = formatQuoteLocation(item);
          const hasSnippet = Boolean(item.kind === "quote" && item.snippet);
          const isExpanded = Boolean(expandedIds[item.id]);

          return (
            <div
              className="flex flex-col gap-1 rounded-md border border-border bg-card px-2 py-1.5 text-xs"
              data-quote-kind={item.kind}
              data-testid={`herdr-quote-card-${item.id}`}
              key={item.id}
            >
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold",
                      item.kind === "quote"
                        ? "bg-[var(--app-card-info-surface)] text-[var(--app-card-info-text)]"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    <Icon
                      icon={item.kind === "quote" ? SourceCodeIcon : File01Icon}
                      size={10}
                    />
                    <span>
                      {t(
                        item.kind === "quote"
                          ? ux.quoteKindSnippet
                          : ux.quoteKindReference,
                      )}
                    </span>
                  </span>

                  {onJumpToSource ? (
                    <button
                      aria-label={t(ux.quoteTrayJumpSource, {
                        label: location,
                      })}
                      className="min-w-0 truncate font-mono text-[11px] font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid={`herdr-quote-jump-${item.id}`}
                      onClick={() => onJumpToSource(item)}
                      title={location}
                      type="button"
                    >
                      {location}
                    </button>
                  ) : (
                    <span
                      className="min-w-0 truncate font-mono text-[11px] font-medium text-foreground"
                      title={location}
                    >
                      {location}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {hasSnippet ? (
                    <button
                      aria-expanded={isExpanded}
                      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid={`herdr-quote-toggle-${item.id}`}
                      onClick={() => toggleExpanded(item.id)}
                      type="button"
                    >
                      <span>
                        {t(
                          isExpanded
                            ? ux.quoteTrayCollapsePreview
                            : ux.quoteTrayExpandPreview,
                        )}
                      </span>
                      <Icon
                        className={cn(
                          "transition-transform",
                          isExpanded && "rotate-180",
                        )}
                        icon={ArrowDown01Icon}
                        size={10}
                      />
                    </button>
                  ) : null}

                  <button
                    aria-label={t(ux.quoteTrayDismissCard, { label: location })}
                    className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={`herdr-quote-remove-${item.id}`}
                    data-voice-close=""
                    onClick={() => onRemove(item.id)}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={12} />
                  </button>
                </div>
              </div>

              {hasSnippet && isExpanded ? (
                <pre
                  className="m-0 max-h-28 overflow-auto whitespace-pre-wrap rounded border border-border bg-muted/35 p-2 font-mono text-[11px] leading-relaxed text-foreground"
                  data-testid={`herdr-quote-preview-${item.id}`}
                >
                  {item.snippet}
                </pre>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface InteractiveSlashBridgeNoticeProps {
  readonly command: InteractiveTuiSlashCommand;
  readonly canWrite: boolean;
  readonly onSwitchToLiveTerminal: () => void;
  readonly onSwitchAndSend?: () => void;
  readonly sending?: boolean;
  readonly sendDisabled?: boolean;
  readonly className?: string;
}

/**
 * Inline notice rendered above the conversation composer when typing
 * interactive TUI slash commands (`/model`, `/diff`, `/config`,
 * `/permissions`, `/login`, `/rewind`, `/status`).
 */
export function InteractiveSlashBridgeNotice({
  command,
  canWrite,
  onSwitchToLiveTerminal,
  onSwitchAndSend,
  sending = false,
  sendDisabled = false,
  className,
}: InteractiveSlashBridgeNoticeProps) {
  const t = useT();
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)] px-2.5 py-1.5 text-xs text-[var(--app-card-info-text)]",
        className,
      )}
      data-slash-command={command}
      data-testid="herdr-slash-bridge-notice"
      role="status"
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <Icon className="shrink-0" icon={ComputerTerminal01Icon} size={13} />
        <span className="min-w-0 break-words">
          {t(ux.slashBridgeNotice, { command })}
        </span>
      </span>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          data-testid="herdr-slash-bridge-switch"
          onClick={onSwitchToLiveTerminal}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={ComputerTerminal01Icon} size={12} />
          <span>{t(ux.slashBridgeSwitchAction)}</span>
        </Button>
        {canWrite && onSwitchAndSend ? (
          <Button
            data-testid="herdr-slash-bridge-send"
            data-voice-risk="never"
            disabled={sending || sendDisabled}
            loading={sending}
            onClick={onSwitchAndSend}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={SentIcon} size={12} />
            <span>{t(ux.slashBridgeSwitchAndSendAction)}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
