import {
  AirplaneModeIcon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  BookOpen01Icon,
  Cancel01Icon,
  Copy01Icon,
  File01Icon,
  Globe02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { openChatExternalUrl } from "@/features/rooms/chat/chat-external-link";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  extractMessageCitations,
  formatSanitizedUrlDisplay,
  type ReferenceCitation,
} from "./citation-extractor";
import { citationsLingerxMessages as m } from "./citations-lingerx.messages";

const COPIED_FEEDBACK_MS = 1_500;
const EXPERT_INLINE_CHIP_LIMIT = 2;

export interface CitationProvenancePopoverProps {
  readonly message: TeamHubMessage;
  readonly onOpenMessageFile?: (segment: {
    readonly content: string;
    readonly document_id: string;
    readonly type: "document";
  }) => void;
  readonly onOpenUrl?: (url: string) => void;
}

function deriveDomainInitial(host: string | undefined): string | null {
  if (!host) return null;
  const match = /[a-z0-9]/i.exec(host);
  return match ? match[0].toUpperCase() : null;
}

function CitationSourceBadge({
  citation,
  compact = false,
}: {
  readonly citation: ReferenceCitation;
  readonly compact?: boolean;
}) {
  if (citation.kind === "document") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded border border-app-border/60 bg-muted text-app-muted",
          compact ? "size-3.5" : "mt-0.5 size-5 rounded-md",
        )}
      >
        <Icon icon={File01Icon} size={compact ? 10 : 12} />
      </span>
    );
  }

  const initial = deriveDomainInitial(citation.host);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded border border-app-border/60 bg-muted font-semibold uppercase text-foreground",
        compact
          ? "size-3.5 text-[9px] leading-none"
          : "mt-0.5 size-5 rounded-md text-[10px] leading-none",
      )}
    >
      {initial ?? <Icon icon={Globe02Icon} size={compact ? 10 : 12} />}
    </span>
  );
}

/**
 * Unified inline citations pill and expandable source provenance card for
 * Agent replies. Combines Room document references and validated external web
 * links without remote favicon fetches or network prefetching, and respects
 * Flight Mode (Airgap) and Simple / Expert interface modes.
 */
export function CitationProvenancePopover({
  message,
  onOpenMessageFile,
  onOpenUrl,
}: CitationProvenancePopoverProps) {
  const t = useT();
  const mode = useInterfaceMode();
  const isSimple = mode?.simple === true;
  const { enabled: airgapEnabled } = useAirgap();

  const citations = useMemo(() => extractMessageCitations(message), [message]);
  const citationScopeKey = useMemo(
    () => `${message.id}:${citations.map((item) => item.id).join("|")}`,
    [citations, message.id],
  );

  const [expanded, setExpanded] = useState(false);
  const [activeCitationId, setActiveCitationId] = useState<string | null>(null);
  const [copiedState, setCopiedState] = useState<{
    readonly citationId: string;
    readonly scopeKey: string;
  } | null>(null);

  const panelId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const toggleButtonRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [citationScopeKey]);

  useEffect(() => {
    if (!expanded) return;
    const node = containerRef.current;
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      toggleButtonRef.current?.focus();
    };
    node.addEventListener("keydown", onKeyDown);
    return () => {
      node.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded]);

  if (citations.length === 0) return null;

  const hasWebCitation = citations.some((item) => item.kind === "web");
  const activeCopiedId =
    copiedState && copiedState.scopeKey === citationScopeKey
      ? copiedState.citationId
      : null;
  const resolvedActiveId =
    activeCitationId && citations.some((item) => item.id === activeCitationId)
      ? activeCitationId
      : (citations[0]?.id ?? null);

  const primaryCitation = citations[0]!;
  const primaryPillLabel =
    primaryCitation.kind === "web"
      ? (primaryCitation.host ?? primaryCitation.title)
      : primaryCitation.title;
  const quickChips = isSimple
    ? []
    : citations.slice(0, EXPERT_INLINE_CHIP_LIMIT);
  const overflowCount = Math.max(0, citations.length - quickChips.length);

  function collapsePanel(returnFocus: boolean): void {
    setExpanded(false);
    if (returnFocus) {
      toggleButtonRef.current?.focus();
    }
  }

  function handleOpenDocument(citation: ReferenceCitation): void {
    if (!citation.documentId || !onOpenMessageFile) return;
    onOpenMessageFile({
      content: citation.title,
      document_id: citation.documentId,
      type: "document",
    });
  }

  function handleOpenWeb(citation: ReferenceCitation): void {
    if (!citation.url) return;
    if (airgapEnabled) {
      setActiveCitationId(citation.id);
      setExpanded(true);
      return;
    }
    if (onOpenUrl) {
      onOpenUrl(citation.url);
      return;
    }
    openChatExternalUrl(citation.url);
  }

  function handleQuickChipClick(citation: ReferenceCitation): void {
    if (citation.kind === "document") {
      if (citation.documentId && onOpenMessageFile) {
        handleOpenDocument(citation);
      } else {
        setActiveCitationId(citation.id);
        setExpanded(true);
      }
      return;
    }
    handleOpenWeb(citation);
  }

  function handleCopyUrl(citation: ReferenceCitation): void {
    if (!citation.url) return;
    const writeText = navigator.clipboard?.writeText;
    if (typeof writeText !== "function") return;

    void Promise.resolve(writeText.call(navigator.clipboard, citation.url))
      .then(() => {
        if (!isMountedRef.current) return;
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        setCopiedState({
          citationId: citation.id,
          scopeKey: citationScopeKey,
        });
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          if (isMountedRef.current) {
            setCopiedState(null);
          }
        }, COPIED_FEEDBACK_MS);
      })
      .catch(() => undefined);
  }

  return (
    <div
      className="mt-1.5 flex w-full max-w-full min-w-0 flex-col items-start"
      data-testid="message-reference-citations"
      ref={containerRef}
    >
      <div className="flex max-w-full flex-wrap items-center gap-1.5">
        <button
          aria-controls={panelId}
          aria-expanded={expanded}
          aria-label={t(expanded ? m.toggleCollapseAria : m.toggleExpandAria)}
          className="inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-lg border border-app-border/60 bg-app-surface-soft/45 px-2 py-0.5 text-left text-[11px] leading-4 text-app-muted transition-colors duration-150 hover:border-app-border hover:bg-app-surface-soft/85 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[24px] motion-reduce:transition-none"
          data-testid="citations-toggle-pill"
          data-voice-close={expanded ? "" : undefined}
          data-voice-risk="never"
          onClick={() => setExpanded((current) => !current)}
          ref={toggleButtonRef}
          type="button"
        >
          <Icon
            className="shrink-0 text-app-muted/80"
            icon={BookOpen01Icon}
            size={12}
          />
          <span className="shrink-0 font-medium tabular-nums">
            {t(m.sourcesCount, { count: citations.length })}
          </span>
          {isSimple ? (
            <>
              <span aria-hidden="true" className="shrink-0 opacity-45">
                ·
              </span>
              <span className="min-w-0 max-w-[160px] truncate text-app-subtle">
                {primaryPillLabel}
              </span>
            </>
          ) : null}
          <Icon
            className={cn(
              "shrink-0 text-app-muted/75 transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={12}
          />
        </button>

        {quickChips.map((citation) => {
          const chipLabel =
            citation.kind === "web"
              ? (citation.host ?? citation.title)
              : citation.title;
          return (
            <button
              className="inline-flex min-h-7 max-w-[180px] items-center gap-1.5 rounded-lg border border-app-border/55 bg-app-surface-soft/35 px-2 py-0.5 text-[11px] leading-4 text-app-body transition-colors duration-150 hover:border-app-border hover:bg-app-surface-soft/80 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[24px] sm:max-w-[200px] motion-reduce:transition-none"
              data-citation-chip-id={citation.id}
              data-voice-risk={
                citation.kind === "document" || airgapEnabled
                  ? "never"
                  : undefined
              }
              key={citation.id}
              onClick={() => handleQuickChipClick(citation)}
              title={citation.title}
              type="button"
            >
              <CitationSourceBadge citation={citation} compact />
              <span className="min-w-0 truncate">{chipLabel}</span>
            </button>
          );
        })}

        {!isSimple && overflowCount > 0 ? (
          <button
            aria-controls={panelId}
            aria-expanded={expanded}
            aria-label={t(expanded ? m.toggleCollapseAria : m.toggleExpandAria)}
            className="inline-flex min-h-7 shrink-0 items-center rounded-lg border border-app-border/55 bg-app-surface-soft/35 px-2 py-0.5 text-[11px] font-medium leading-4 tabular-nums text-app-muted transition-colors duration-150 hover:border-app-border hover:bg-app-surface-soft/80 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[24px] motion-reduce:transition-none"
            data-testid="citations-overflow-pill"
            data-voice-close={expanded ? "" : undefined}
            data-voice-risk="never"
            onClick={() => setExpanded((current) => !current)}
            type="button"
          >
            {t(m.moreSources, { count: overflowCount })}
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div
          aria-label={t(m.panelRegionAria)}
          className="mt-1.5 w-full max-w-xl min-w-0 rounded-lg border border-app-border/80 bg-app-surface shadow-sm"
          data-testid="citations-provenance-panel"
          id={panelId}
          role="region"
        >
          <div className="flex items-center justify-between gap-2 border-b border-app-border/60 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <Icon
                className="shrink-0 text-app-muted"
                icon={BookOpen01Icon}
                size={13}
              />
              <span className="truncate text-xs font-medium tabular-nums text-app-ink">
                {t(m.sourcesCount, { count: citations.length })}
              </span>
              {airgapEnabled && hasWebCitation ? (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium leading-3 text-[var(--app-status-warning-text)]"
                  data-testid="citations-flight-badge"
                >
                  <Icon icon={AirplaneModeIcon} size={10} />
                  {t(m.flightModeBadge)}
                </span>
              ) : null}
            </div>
            <button
              aria-label={t(m.closePanelAria)}
              className="inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors duration-150 hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              data-testid="citations-close-button"
              data-voice-close=""
              data-voice-risk="never"
              onClick={() => collapsePanel(true)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={13} />
            </button>
          </div>

          {airgapEnabled && hasWebCitation ? (
            <div
              className="mx-3 mt-2.5 flex items-start gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2.5 py-2 text-[11px] leading-4 text-[var(--app-status-warning-text)]"
              data-testid="citations-flight-mode-banner"
              role="status"
            >
              <Icon
                className="mt-0.5 shrink-0"
                icon={AirplaneModeIcon}
                size={13}
              />
              <span className="min-w-0">{t(m.flightModeExternalBlocked)}</span>
            </div>
          ) : null}

          <ul className="divide-y divide-app-border/50 px-1.5 py-1">
            {citations.map((citation) => {
              const isActive = citation.id === resolvedActiveId;
              const isCopied = activeCopiedId === citation.id;
              const sanitizedDisplay = citation.url
                ? formatSanitizedUrlDisplay(citation.url)
                : null;

              return (
                <li
                  className={cn(
                    "rounded-md px-2 py-2 transition-colors duration-150 motion-reduce:transition-none",
                    isActive
                      ? "bg-app-surface-soft/75"
                      : "hover:bg-app-surface-soft/45",
                  )}
                  data-active={isActive ? "true" : undefined}
                  data-citation-id={citation.id}
                  key={citation.id}
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <button
                      aria-pressed={isActive}
                      className="flex min-w-0 flex-1 items-start gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-voice-risk="never"
                      onClick={() => setActiveCitationId(citation.id)}
                      type="button"
                    >
                      <CitationSourceBadge citation={citation} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-app-ink">
                          {citation.title}
                        </div>
                        {citation.kind === "document" ? (
                          <div className="mt-0.5 truncate text-[11px] leading-4 text-app-muted">
                            {t(m.kindDocument)}
                          </div>
                        ) : isSimple ? (
                          <div className="mt-0.5 truncate text-[11px] leading-4 text-app-muted">
                            {citation.host
                              ? `${t(m.kindWeb)} · ${citation.host}`
                              : t(m.kindWeb)}
                          </div>
                        ) : (
                          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-app-muted">
                            <span className="shrink-0">{t(m.kindWeb)}</span>
                            <span
                              aria-hidden="true"
                              className="shrink-0 opacity-45"
                            >
                              ·
                            </span>
                            <span className="min-w-0 truncate font-mono text-[11px] text-app-subtle">
                              {sanitizedDisplay ?? citation.host}
                            </span>
                          </div>
                        )}
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1 pl-7 sm:pl-0">
                      {citation.kind === "document" ? (
                        citation.documentId && onOpenMessageFile ? (
                          <button
                            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-app-border/75 bg-app-surface px-2 py-1 text-[11px] font-medium leading-4 text-app-ink transition-colors duration-150 hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                            data-voice-risk="never"
                            onClick={(event) => {
                              event.stopPropagation();
                              handleOpenDocument(citation);
                            }}
                            type="button"
                          >
                            {t(m.openDocument)}
                          </button>
                        ) : null
                      ) : (
                        <>
                          {!airgapEnabled && citation.url ? (
                            <button
                              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-app-border/75 bg-app-surface px-2 py-1 text-[11px] font-medium leading-4 text-app-ink transition-colors duration-150 hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                              onClick={(event) => {
                                event.stopPropagation();
                                handleOpenWeb(citation);
                              }}
                              type="button"
                            >
                              <span>{t(m.openWebLink)}</span>
                              <Icon icon={ArrowUpRight01Icon} size={11} />
                            </button>
                          ) : null}

                          {(airgapEnabled || !isSimple) && citation.url ? (
                            <button
                              className={cn(
                                "inline-flex min-h-7 items-center gap-1 rounded-md border px-2 py-1 text-[11px] leading-4 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                                airgapEnabled
                                  ? "border-app-border/75 bg-app-surface font-medium text-app-ink hover:bg-app-surface-soft"
                                  : "border-transparent text-app-muted hover:border-app-border/60 hover:bg-app-surface hover:text-app-ink",
                              )}
                              data-voice-risk="never"
                              onClick={(event) => {
                                event.stopPropagation();
                                handleCopyUrl(citation);
                              }}
                              type="button"
                            >
                              <Icon
                                icon={isCopied ? Tick02Icon : Copy01Icon}
                                size={12}
                              />
                              <span>
                                {t(isCopied ? m.copiedLink : m.copyLink)}
                              </span>
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>

                  {citation.excerpt ? (
                    <p className="mt-1.5 line-clamp-1 pl-7 text-[11px] leading-4 text-app-muted">
                      <span className="text-app-subtle">
                        {t(m.excerptLabel)} ·{" "}
                      </span>
                      {citation.excerpt}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
