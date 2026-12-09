import { useCallback, useMemo, useState } from "react";

import {
  readDismissedWikiLintIds,
  writeDismissedWikiLintIds,
} from "@/features/wiki/wiki-display-state";
import { isWikiCitationHref } from "@/features/wiki/wiki-citation-links";
import { useT } from "@/i18n/use-translation";

import {
  MAX_READ_ONLY_LINT_WARNINGS,
  parseProvenanceLineAnchor,
  resolveProvenanceTargetHref,
  type ReadOnlyKnowledgeSource,
  type ReadOnlyWikiLintWarning,
} from "./read-only-markdown-presentation";
import { wikiLintMessages as m } from "./wiki-lint-strip.messages";

export interface WikiLintStripProps {
  readonly warnings: readonly ReadOnlyWikiLintWarning[];
  readonly sources: Readonly<Record<string, ReadOnlyKnowledgeSource>>;
  readonly documentTitle?: string;
  readonly pageResource?: string;
  readonly resolveLink?: (reference: string) => string | null | undefined;
  readonly onJumpToLine?: (startLine: number, endLine?: number) => boolean;
  readonly onRequestFix?: (
    warning: ReadOnlyWikiLintWarning,
    correctionPrompt: string,
  ) => void | Promise<void>;
}

type FixFeedbackState = "requested" | "copied" | "unavailable";

const CONTROL_BASE_CLASS =
  "inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] sm:min-h-[28px] sm:min-w-0 px-3 py-2 sm:px-2.5 sm:py-1 rounded-full border border-border bg-app-surface-soft text-app-ink text-xs font-medium leading-tight no-underline cursor-pointer transition-colors duration-150 hover:border-border-hover hover:bg-app-hover hover:text-app-ink hover:no-underline focus-visible:outline-2 focus-visible:outline-app-focus focus-visible:outline-offset-2";

const GHOST_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] sm:min-h-[28px] sm:min-w-0 px-3 py-2 sm:px-2.5 sm:py-1 rounded-full border border-transparent bg-transparent text-app-muted text-xs font-medium leading-tight cursor-pointer transition-colors duration-150 hover:border-border hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-app-focus focus-visible:outline-offset-2";

function isSafeResolvedHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  // eslint-disable-next-line no-control-regex -- intentionally rejecting control characters
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) return false;
  if (trimmed.startsWith("//") || trimmed.startsWith("\\")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return true;
  if (isWikiCitationHref(trimmed)) return true;
  return !/^[a-z][a-z\d+.-]*:/iu.test(trimmed);
}

function buildCorrectionPrompt(
  warning: ReadOnlyWikiLintWarning,
  documentTitle?: string,
): string {
  const pageLabel = documentTitle?.trim() || warning.sourceRef;
  return `Review and reconcile this Nightly Wiki Lint check on "${pageLabel}" (${warning.sourceRef}): Claim: ${warning.claim} | Concern: ${warning.concern}`;
}

function matchesPageResource(
  href: string,
  pageResource: string | undefined,
): boolean {
  if (!pageResource) return false;
  const basePath = href.split("#")[0]?.trim().toLowerCase();
  if (!basePath) return false;
  const normalizedResource = pageResource.trim().toLowerCase();
  return basePath === normalizedResource;
}

export function WikiLintStrip({
  warnings,
  sources,
  documentTitle,
  pageResource,
  resolveLink,
  onJumpToLine,
  onRequestFix,
}: WikiLintStripProps) {
  const t = useT();
  const cappedWarnings = useMemo(
    () => warnings.slice(0, MAX_READ_ONLY_LINT_WARNINGS),
    [warnings],
  );
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() =>
    readDismissedWikiLintIds(),
  );
  const [expanded, setExpanded] = useState(true);
  const [fixFeedbackById, setFixFeedbackById] = useState<
    Record<string, FixFeedbackState>
  >({});

  const visibleWarnings = useMemo(
    () => cappedWarnings.filter((warning) => !dismissedIds.has(warning.id)),
    [cappedWarnings, dismissedIds],
  );
  const dismissedOnPage = useMemo(
    () => cappedWarnings.filter((warning) => dismissedIds.has(warning.id)),
    [cappedWarnings, dismissedIds],
  );

  const handleDismiss = useCallback((warningId: string) => {
    setDismissedIds((previous) => {
      const next = new Set(previous);
      next.add(warningId);
      writeDismissedWikiLintIds(next);
      return next;
    });
  }, []);

  const handleRestoreDismissed = useCallback(() => {
    setDismissedIds((previous) => {
      const next = new Set(previous);
      for (const warning of cappedWarnings) {
        next.delete(warning.id);
      }
      writeDismissedWikiLintIds(next);
      return next;
    });
    setExpanded(true);
  }, [cappedWarnings]);

  const handleRequestFix = useCallback(
    async (warning: ReadOnlyWikiLintWarning) => {
      const prompt = buildCorrectionPrompt(warning, documentTitle);
      if (onRequestFix) {
        try {
          await onRequestFix(warning, prompt);
          setFixFeedbackById((previous) => ({
            ...previous,
            [warning.id]: "requested",
          }));
        } catch {
          setFixFeedbackById((previous) => ({
            ...previous,
            [warning.id]: "unavailable",
          }));
        }
        return;
      }
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(prompt);
          setFixFeedbackById((previous) => ({
            ...previous,
            [warning.id]: "copied",
          }));
          return;
        }
      } catch {
        // Fall through to unavailable status.
      }
      setFixFeedbackById((previous) => ({
        ...previous,
        [warning.id]: "unavailable",
      }));
    },
    [documentTitle, onRequestFix],
  );

  if (cappedWarnings.length === 0) return null;

  if (visibleWarnings.length === 0) {
    return (
      <section
        aria-label={t(m.regionLabel)}
        className="mb-5 rounded-xl border border-dashed border-app-border bg-transparent text-app-ink"
        data-wiki-lint-strip="dismissed"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2.5 sm:px-3.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              aria-hidden="true"
              className="size-[7px] shrink-0 rounded-full bg-app-muted"
            />
            <h2 className="m-0 text-[13px] font-semibold leading-snug text-app-ink">
              {t(m.title)}
            </h2>
            <span className="text-xs leading-snug text-app-muted">
              {t(m.allDismissed)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              className={GHOST_BUTTON_CLASS}
              onClick={handleRestoreDismissed}
              type="button"
            >
              {t(m.restoreDismissed)}
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={t(m.regionLabel)}
      className="mb-5 rounded-xl border border-app-border bg-app-surface-soft text-app-ink"
      data-wiki-lint-strip="active"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2.5 sm:px-3.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            aria-hidden="true"
            className="size-[7px] shrink-0 rounded-full [background:var(--app-status-warning-text)]"
          />
          <h2 className="m-0 text-[13px] font-semibold leading-snug text-app-ink">
            {t(m.title)}
          </h2>
          <span className="inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight [background:var(--app-status-warning-surface)] [border-color:var(--app-status-warning-border)] [color:var(--app-status-warning-text)]">
            {t(m.itemCount, { count: visibleWarnings.length })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {dismissedOnPage.length > 0 ? (
            <button
              className={GHOST_BUTTON_CLASS}
              onClick={handleRestoreDismissed}
              type="button"
            >
              {t(m.restoreDismissedCount, { count: dismissedOnPage.length })}
            </button>
          ) : null}
          <button
            aria-expanded={expanded}
            className={GHOST_BUTTON_CLASS}
            data-voice-close={expanded ? "" : undefined}
            onClick={() => setExpanded((previous) => !previous)}
            type="button"
          >
            {t(expanded ? m.collapse : m.expand)}
          </button>
        </div>
      </div>

      {expanded ? (
        <ul className="m-0 flex list-none flex-col gap-2 px-3 pb-3 sm:px-3.5 sm:pb-3.5">
          {visibleWarnings.map((warning) => {
            const rawHref = resolveProvenanceTargetHref(
              warning.sourceRef,
              sources,
              warning.sourceLine,
            );
            const lineRange =
              parseProvenanceLineAnchor(rawHref ?? warning.sourceRef) ??
              (warning.sourceLine !== undefined
                ? {
                    startLine: warning.sourceLine,
                    ...(warning.sourceEndLine !== undefined
                      ? { endLine: warning.sourceEndLine }
                      : {}),
                  }
                : null);

            let resolvedHref: string | null = null;
            let samePageJump = false;

            if (rawHref) {
              if (
                rawHref.startsWith("#L") ||
                (lineRange &&
                  onJumpToLine &&
                  matchesPageResource(rawHref, pageResource))
              ) {
                samePageJump = true;
              } else if (isWikiCitationHref(rawHref)) {
                resolvedHref = rawHref;
              } else if (resolveLink) {
                const candidate = resolveLink(rawHref);
                if (
                  typeof candidate === "string" &&
                  isSafeResolvedHref(candidate)
                ) {
                  resolvedHref = candidate;
                } else if (candidate == null && lineRange && onJumpToLine) {
                  samePageJump = true;
                }
              } else {
                resolvedHref = rawHref;
              }
            }

            const feedback = fixFeedbackById[warning.id];

            return (
              <li
                className="flex flex-col gap-1.5 rounded-[9px] border border-app-border bg-app-surface px-3 py-2.5"
                data-wiki-lint-severity={warning.severity}
                key={warning.id}
              >
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1.5">
                  <span
                    className={
                      warning.severity === "high"
                        ? "inline-flex shrink-0 items-center rounded-full border px-[7px] py-px text-[11px] font-medium leading-snug [background:var(--app-status-warning-surface)] [border-color:var(--app-status-warning-border)] [color:var(--app-status-warning-text)]"
                        : "inline-flex shrink-0 items-center rounded-full border px-[7px] py-px text-[11px] font-medium leading-snug [background:var(--app-status-neutral-surface)] [border-color:var(--app-status-neutral-border)] [color:var(--app-status-neutral-text)]"
                    }
                  >
                    {t(
                      warning.severity === "high"
                        ? m.severityHigh
                        : m.severityMedium,
                    )}
                  </span>
                  <p className="m-0 break-words text-[13px] font-medium leading-snug text-app-ink">
                    {warning.claim}
                  </p>
                </div>
                <p className="m-0 break-words text-[13px] leading-normal text-app-muted">
                  {warning.concern}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-0.5">
                  <span className="break-words text-[11px] leading-snug text-app-subtle">
                    {t(m.checkedBy, { model: warning.checkedBy })}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {samePageJump && lineRange && onJumpToLine ? (
                      <button
                        className={CONTROL_BASE_CLASS}
                        data-provenance-jump="in-page"
                        onClick={() =>
                          onJumpToLine(lineRange.startLine, lineRange.endLine)
                        }
                        type="button"
                      >
                        <span>{t(m.jumpToSource)}</span>
                        <span className="max-w-[180px] truncate text-[11px] text-app-muted [font-family:var(--app-font-mono)]">
                          {warning.sourceRef}
                        </span>
                      </button>
                    ) : resolvedHref ? (
                      <a
                        className={CONTROL_BASE_CLASS}
                        data-provenance-jump="link"
                        href={resolvedHref}
                      >
                        <span>{t(m.jumpToSource)}</span>
                        <span className="max-w-[180px] truncate text-[11px] text-app-muted [font-family:var(--app-font-mono)]">
                          {warning.sourceRef}
                        </span>
                      </a>
                    ) : null}

                    <button
                      className={CONTROL_BASE_CLASS}
                      onClick={() => {
                        void handleRequestFix(warning);
                      }}
                      type="button"
                    >
                      {t(m.requestFix)}
                    </button>

                    <button
                      className={GHOST_BUTTON_CLASS}
                      data-voice-close=""
                      onClick={() => handleDismiss(warning.id)}
                      type="button"
                    >
                      {t(m.dismiss)}
                    </button>
                  </div>
                </div>
                {feedback ? (
                  <p
                    className={
                      feedback === "unavailable"
                        ? "m-0 text-[11px] font-medium leading-snug text-app-muted"
                        : "m-0 text-[11px] font-medium leading-snug text-app-status-success-text"
                    }
                    role="status"
                  >
                    {t(
                      feedback === "requested"
                        ? m.fixRequested
                        : feedback === "copied"
                          ? m.fixPromptCopied
                          : m.fixPromptCopyUnavailable,
                    )}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
