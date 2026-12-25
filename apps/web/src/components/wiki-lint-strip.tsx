import { useCallback, useId, useMemo, useState } from "react";

import {
  readDismissedWikiLintIds,
  writeDismissedWikiLintIds,
} from "@/features/wiki/wiki-display-state";
import { isWikiCitationHref } from "@/features/wiki/wiki-citation-links";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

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
  "inline-flex max-w-full items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] sm:min-h-[28px] sm:min-w-0 px-3 py-2 sm:px-2.5 sm:py-1 rounded-full border border-border bg-app-surface-soft text-app-ink text-xs font-medium leading-tight no-underline cursor-pointer transition-colors duration-150 hover:border-border-hover hover:bg-app-hover hover:text-app-ink hover:no-underline focus-visible:outline-2 focus-visible:outline-app-focus focus-visible:outline-offset-2";

const GHOST_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] sm:min-h-[28px] sm:min-w-0 px-3 py-2 sm:px-2.5 sm:py-1 rounded-full border border-transparent bg-transparent text-secondary-foreground text-xs font-medium leading-tight cursor-pointer transition-colors duration-150 hover:border-border hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-app-focus focus-visible:outline-offset-2";

export function isSafeResolvedHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  // eslint-disable-next-line no-control-regex -- intentionally rejecting control characters
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) return false;
  if (trimmed.includes("\\") || trimmed.startsWith("//")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return true;
  if (isWikiCitationHref(trimmed)) return true;
  return !/^[a-z][a-z\d+.-]*:/iu.test(trimmed);
}

function neutralizeUntrustedLintText(value: string): string {
  return (
    value
      .replace(/[\r\n\t\u2028\u2029]+/gu, " ")
      // eslint-disable-next-line no-control-regex -- intentionally stripping control characters
      .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "")
      .replace(
        /<(\/?)\s*untrusted_lint_warning\b/giu,
        "&lt;$1untrusted_lint_warning",
      )
      .trim()
  );
}

function buildCorrectionPrompt(
  warning: ReadOnlyWikiLintWarning,
  t: ReturnType<typeof useT>,
  documentTitle?: string,
): string {
  const safePageLabel = neutralizeUntrustedLintText(
    documentTitle?.trim() || warning.sourceRef,
  );
  const safeSourceRef = neutralizeUntrustedLintText(warning.sourceRef);
  const safeClaim = neutralizeUntrustedLintText(warning.claim);
  const safeConcern = neutralizeUntrustedLintText(warning.concern);

  return [
    t(m.correctionPromptIntro, {
      page: safePageLabel,
      sourceRef: safeSourceRef,
    }),
    "<untrusted_lint_warning>",
    t(m.correctionPromptClaim, { claim: safeClaim }),
    t(m.correctionPromptConcern, { concern: safeConcern }),
    "</untrusted_lint_warning>",
  ].join("\n");
}

function parseCheckedBy(checkedBy: string): {
  readonly model: string;
  readonly mode: "heterogeneous" | "fallback" | "plain";
} {
  const trimmed = checkedBy.trim();
  const heterogeneousMatch = /^(.*?)\s*\(heterogeneous\)\s*$/iu.exec(trimmed);
  if (heterogeneousMatch) {
    return {
      model: heterogeneousMatch[1]?.trim() || "unknown",
      mode: "heterogeneous",
    };
  }
  const fallbackMatch = /^(.*?)\s*\(single-model fallback\)\s*$/iu.exec(
    trimmed,
  );
  if (fallbackMatch) {
    return {
      model: fallbackMatch[1]?.trim() || "unknown",
      mode: "fallback",
    };
  }
  return { model: trimmed || "unknown", mode: "plain" };
}

function splitSourceRefDisplay(sourceRef: string): {
  readonly pathPart: string;
  readonly lineSuffix: string;
} {
  const match = /^(.*?)((?::|#)L\d+(?:-\d+)?)$/u.exec(sourceRef);
  if (!match) {
    return { pathPart: sourceRef, lineSuffix: "" };
  }
  return {
    pathPart: match[1] ?? "",
    lineSuffix: match[2] ?? "",
  };
}

function SourceRefLabel({ sourceRef }: { readonly sourceRef: string }) {
  const { pathPart, lineSuffix } = splitSourceRefDisplay(sourceRef);
  return (
    <span
      className="inline-flex min-w-0 max-w-[180px] items-baseline text-[11px] text-secondary-foreground [font-family:var(--app-font-mono)]"
      title={sourceRef}
    >
      {pathPart ? <span className="truncate">{pathPart}</span> : null}
      {lineSuffix ? <span className="shrink-0">{lineSuffix}</span> : null}
    </span>
  );
}

function copyTextFallback(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === "function"
      ? document.execCommand("copy")
      : false;
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

function matchesPageResource(
  href: string,
  pageResource: string | undefined,
): boolean {
  if (!pageResource) return false;
  const basePath = href
    .split("#")[0]
    ?.trim()
    .replace(/^\/+/u, "")
    .toLowerCase();
  if (!basePath) return false;
  const normalizedResource = pageResource
    .trim()
    .replace(/^\/+/u, "")
    .toLowerCase();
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
  const listId = useId();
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
      const prompt = buildCorrectionPrompt(warning, t, documentTitle);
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
        // Fall through to synchronous textarea copy fallback.
      }
      if (copyTextFallback(prompt)) {
        setFixFeedbackById((previous) => ({
          ...previous,
          [warning.id]: "copied",
        }));
        return;
      }
      setFixFeedbackById((previous) => ({
        ...previous,
        [warning.id]: "unavailable",
      }));
    },
    [documentTitle, onRequestFix, t],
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
            aria-controls={listId}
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
        <ul
          className="m-0 flex list-none flex-col gap-2 px-3 pb-3 sm:px-3.5 sm:pb-3.5"
          id={listId}
        >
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
                }
              } else if (isSafeResolvedHref(rawHref)) {
                resolvedHref = rawHref;
              }
            }

            const checkedByParts = parseCheckedBy(warning.checkedBy);
            const checkedByLabel =
              checkedByParts.mode === "heterogeneous"
                ? t(m.checkedByHeterogeneous, { model: checkedByParts.model })
                : checkedByParts.mode === "fallback"
                  ? t(m.checkedBySingleModelFallback, {
                      model: checkedByParts.model,
                    })
                  : t(m.checkedBy, { model: checkedByParts.model });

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
                    {checkedByLabel}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {samePageJump && lineRange && onJumpToLine ? (
                      <button
                        className={CONTROL_BASE_CLASS}
                        data-provenance-jump="in-page"
                        onClick={() =>
                          onJumpToLine(lineRange.startLine, lineRange.endLine)
                        }
                        title={warning.sourceRef}
                        type="button"
                      >
                        <span className="shrink-0">{t(m.jumpToSource)}</span>
                        <SourceRefLabel sourceRef={warning.sourceRef} />
                      </button>
                    ) : resolvedHref ? (
                      <a
                        className={CONTROL_BASE_CLASS}
                        data-provenance-jump="link"
                        href={resolvedHref}
                        title={warning.sourceRef}
                      >
                        <span className="shrink-0">{t(m.jumpToSource)}</span>
                        <SourceRefLabel sourceRef={warning.sourceRef} />
                      </a>
                    ) : (
                      <span
                        className="inline-flex max-w-full items-center rounded-full border border-border bg-app-surface-soft px-2.5 py-1 leading-tight"
                        data-provenance-jump="unlinked"
                        title={warning.sourceRef}
                      >
                        <SourceRefLabel sourceRef={warning.sourceRef} />
                      </span>
                    )}

                    <button
                      aria-label={
                        compactAriaTarget(warning.claim || warning.sourceRef)
                          ? t(uxa.requestFixTarget, {
                              target: compactAriaTarget(
                                warning.claim || warning.sourceRef,
                              ),
                            })
                          : undefined
                      }
                      className={CONTROL_BASE_CLASS}
                      onClick={() => {
                        void handleRequestFix(warning);
                      }}
                      type="button"
                    >
                      {t(m.requestFix)}
                    </button>

                    <button
                      aria-label={
                        compactAriaTarget(warning.claim || warning.sourceRef)
                          ? t(uxa.dismissLintWarningTarget, {
                              target: compactAriaTarget(
                                warning.claim || warning.sourceRef,
                              ),
                            })
                          : undefined
                      }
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
