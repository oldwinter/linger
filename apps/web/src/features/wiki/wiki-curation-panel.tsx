import {
  ArrowRight01Icon,
  Cancel01Icon,
  Delete02Icon,
  PencilEdit01Icon,
  PinIcon,
  SparklesIcon,
  Undo02Icon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubWikiPageAnnotation,
  TeamHubWikiPageAnnotationKind,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import { useWikiPageAnnotations } from "./wiki-annotations-queries";
import { isWikiPageHidden, useWikiDisplayState } from "./wiki-display-state";
import { normalizeWikiSearchKey } from "./wiki-page-search";
import { wikiProposalsQueryOptions } from "./wiki-proposals-panel";
import { wikiMessages as m } from "./wiki.messages";

type ComposerMode =
  | { kind: TeamHubWikiPageAnnotationKind; mode: "create" }
  | {
      annotation: TeamHubWikiPageAnnotation;
      kind: TeamHubWikiPageAnnotationKind;
      mode: "edit";
    }
  | null;

/**
 * Lightweight human-AI co-creation panel on the Wiki page reading view.
 * Lets the Human pin authoritative facts, submit correction directives, or
 * hide/archive a page without turning Wiki into a heavy manual editor.
 */
export function WikiCurationPanel(props: {
  className?: string;
  pageKey: string;
  tenantId: string;
}) {
  return (
    <WikiCurationPanelContent
      key={`${props.tenantId}\0${props.pageKey}`}
      {...props}
    />
  );
}

function WikiCurationPanelContent({
  className,
  pageKey,
  tenantId,
}: {
  className?: string;
  pageKey: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const inRouter = useInRouterContext();
  const scopeKey = `${tenantId}\0${pageKey}`;
  const activeScopeRef = useRef(scopeKey);
  const seqRef = useRef(0);
  const submitInFlightRef = useRef(false);
  const deleteInFlightRef = useRef(false);
  useEffect(() => {
    activeScopeRef.current = scopeKey;
    seqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      seqRef.current += 1;
    };
  }, [scopeKey]);
  const display = useWikiDisplayState(tenantId, { singleFlight: true });
  const annotations = useWikiPageAnnotations(tenantId, pageKey);
  const visibleAnnotations = annotations.items.filter(
    (item): item is TeamHubWikiPageAnnotation =>
      Boolean(item) &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof item.id === "string" &&
      typeof item.content === "string",
  );
  const proposalsQuery = useQuery(
    wikiProposalsQueryOptions(client, tenantId, "pending"),
  );
  const normalizedPageKey = normalizeWikiSearchKey(pageKey);
  const matchingPendingProposals = (
    Array.isArray(proposalsQuery.data?.items) ? proposalsQuery.data.items : []
  ).filter(
    (proposal) =>
      Boolean(proposal) &&
      typeof proposal === "object" &&
      normalizeWikiSearchKey(
        typeof proposal.page_key === "string" ? proposal.page_key : "",
      ) === normalizedPageKey,
  ).length;
  const reviewHref = `/t/${encodeURIComponent(tenantId)}/library/wiki?tab=wiki`;
  const [composer, setComposer] = useState<ComposerMode>(null);
  const [targetSection, setTargetSection] = useState("");
  const [content, setContent] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [deletingAnnotation, setDeletingAnnotation] =
    useState<TeamHubWikiPageAnnotation | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const pageState = display.decisions[pageKey];
  const hidden = isWikiPageHidden(display.decisions, pageKey);
  const visibleError =
    actionError ??
    (display.mutationError
      ? safeCurationError(display.mutationError, t(m.updatePaused))
      : null);

  function runDisplayAction(action: () => void) {
    setActionError(null);
    try {
      action();
    } catch (error) {
      setActionError(safeCurationError(error, t(m.updatePaused)));
    }
  }

  function openCreate(kind: TeamHubWikiPageAnnotationKind) {
    seqRef.current += 1;
    display.resetError();
    setActionError(null);
    setTargetSection("");
    setContent("");
    setComposer({ kind, mode: "create" });
  }

  function openEdit(annotation: TeamHubWikiPageAnnotation) {
    seqRef.current += 1;
    display.resetError();
    setActionError(null);
    setTargetSection(
      typeof annotation.target_section === "string"
        ? annotation.target_section
        : "",
    );
    setContent(
      typeof annotation.content === "string" ? annotation.content : "",
    );
    setComposer({ annotation, kind: annotation.kind, mode: "edit" });
  }

  function closeComposer() {
    seqRef.current += 1;
    display.resetError();
    setActionError(null);
    setComposer(null);
    setTargetSection("");
    setContent("");
  }

  async function submitComposer(event: React.FormEvent) {
    event.preventDefault();
    if (submitInFlightRef.current || deleteInFlightRef.current || !composer)
      return;
    const trimmed = content.trim();
    if (!trimmed) {
      setActionError(t(m.curationContentRequired));
      return;
    }
    submitInFlightRef.current = true;
    const reqScope = scopeKey;
    const reqSeq = ++seqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope || seqRef.current !== reqSeq;
    const activeComposer = composer;
    const trimmedSection = targetSection.trim();
    setActionError(null);
    try {
      if (activeComposer.mode === "create") {
        await annotations.createAnnotation({
          content: trimmed,
          kind: activeComposer.kind,
          targetSection: trimmedSection,
        });
      } else {
        await annotations.updateAnnotation({
          annotationId: activeComposer.annotation.id,
          content: trimmed,
          kind: activeComposer.kind,
          targetSection: trimmedSection,
        });
      }
      if (isStale()) return;
      closeComposer();
    } catch (error) {
      if (isStale()) return;
      setActionError(safeCurationError(error, t(m.curationSaveFailed)));
    } finally {
      submitInFlightRef.current = false;
    }
  }

  async function confirmRemoveAnnotation() {
    if (
      deleteInFlightRef.current ||
      submitInFlightRef.current ||
      !deletingAnnotation
    )
      return;
    deleteInFlightRef.current = true;
    const reqScope = scopeKey;
    const reqSeq = ++seqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope || seqRef.current !== reqSeq;
    const annotationId = deletingAnnotation.id;
    setDeleteError(null);
    try {
      await annotations.deleteAnnotation(annotationId);
      if (isStale()) return;
      setDeletingAnnotation(null);
      if (
        composer?.mode === "edit" &&
        composer.annotation.id === annotationId
      ) {
        closeComposer();
      }
    } catch (error) {
      if (isStale()) return;
      setDeleteError(safeCurationError(error, t(m.curationDeleteFailed)));
    } finally {
      deleteInFlightRef.current = false;
    }
  }

  function kindLabel(kind: TeamHubWikiPageAnnotationKind) {
    if (kind === "pinned_fact") return t(m.curationPinnedFact);
    if (kind === "correction") return t(m.curationCorrection);
    return t(m.curationArchiveExclude);
  }

  return (
    <section
      aria-label={t(m.curationPanelTitle)}
      className={cn("mt-6", className)}
    >
      {matchingPendingProposals > 0 ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-border bg-app-surface-soft/70 px-3 py-2 text-xs">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-app-ink">
            <Icon className="shrink-0" icon={SparklesIcon} size={13} />
            <span className="min-w-0 break-words">
              {t(m.proposalsCurationPendingLink, {
                count: matchingPendingProposals,
              })}
            </span>
          </span>
          {inRouter ? (
            <Link
              className="shrink-0 font-medium text-app-ink underline underline-offset-2 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              to={reviewHref}
            >
              {t(m.proposalsCurationReviewAction)}
            </Link>
          ) : (
            <a
              className="shrink-0 font-medium text-app-ink underline underline-offset-2 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              href={reviewHref}
            >
              {t(m.proposalsCurationReviewAction)}
            </a>
          )}
        </div>
      ) : null}
      <details
        className="group border-t border-app-border pt-4"
        open={visibleAnnotations.length > 0 || composer !== null || hidden}
      >
        <summary
          className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm text-sm font-semibold text-app-ink hover:text-app-body focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus [&::-webkit-details-marker]:hidden"
          data-voice-readonly=""
        >
          <Icon
            className="transition-transform group-open:rotate-90"
            icon={ArrowRight01Icon}
            size={14}
          />
          <span>{t(m.curationPanelTitle)}</span>
          {visibleAnnotations.length > 0 ? (
            <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-app-muted tabular-nums">
              {visibleAnnotations.length}
            </span>
          ) : null}
          {pageState === "archived" ? (
            <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-app-muted">
              {t(m.archivedBadge)}
            </span>
          ) : pageState === "hidden" ? (
            <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-app-muted">
              {t(m.hiddenBadge)}
            </span>
          ) : null}
        </summary>

        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={annotations.mutating}
              onClick={() => openCreate("pinned_fact")}
              size="compact"
              tone="secondary"
            >
              <Icon icon={PinIcon} size={13} />
              {t(m.curationPinFactAction)}
            </Button>
            <Button
              disabled={annotations.mutating}
              onClick={() => openCreate("correction")}
              size="compact"
              tone="secondary"
            >
              <Icon icon={PencilEdit01Icon} size={13} />
              {t(m.curationCorrectAction)}
            </Button>
            <Button
              disabled={annotations.mutating}
              onClick={() => openCreate("archive_exclude")}
              size="compact"
              tone="secondary"
            >
              <Icon icon={ViewOffIcon} size={13} />
              {t(m.curationExcludeAction)}
            </Button>
            <span className="ml-auto flex flex-wrap items-center gap-1.5">
              {hidden ? (
                <Button
                  disabled={!display.ready || display.pending}
                  onClick={() =>
                    runDisplayAction(() => display.restore(pageKey))
                  }
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={Undo02Icon} size={13} />
                  {t(m.restore)}
                </Button>
              ) : (
                <>
                  <Button
                    data-voice-risk="never"
                    disabled={!display.ready || display.pending}
                    onClick={() =>
                      runDisplayAction(() => display.decide(pageKey, "hidden"))
                    }
                    size="compact"
                    tone="ghost"
                  >
                    <Icon icon={ViewOffIcon} size={13} />
                    {t(m.hide)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    disabled={!display.ready || display.pending}
                    onClick={() =>
                      runDisplayAction(() =>
                        display.decide(pageKey, "archived"),
                      )
                    }
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.archive)}
                  </Button>
                </>
              )}
            </span>
          </div>

          {visibleError ? (
            <p className="text-xs text-app-danger" role="alert">
              {visibleError}
            </p>
          ) : null}

          {composer ? (
            <form
              className="space-y-2.5 rounded-lg border border-app-border bg-app-surface-soft p-3"
              onSubmit={(event) => void submitComposer(event)}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-app-ink">
                  {composer.mode === "edit"
                    ? t(m.curationEditHeading, {
                        kind: kindLabel(composer.kind),
                      })
                    : t(m.curationNewHeading, {
                        kind: kindLabel(composer.kind),
                      })}
                </span>
                <button
                  aria-label={t(m.curationCancel)}
                  className="flex size-7 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  onClick={closeComposer}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              </div>
              <label className="block space-y-1">
                <span className="text-xs text-app-muted">
                  {t(m.curationSectionLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-app-border bg-app-surface px-2.5 py-1.5 text-sm text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-app-focus"
                  maxLength={200}
                  onChange={(event) => setTargetSection(event.target.value)}
                  placeholder={t(m.curationSectionPlaceholder)}
                  type="text"
                  value={targetSection}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-app-muted">
                  {t(m.curationContentLabel)}
                </span>
                <textarea
                  className="min-h-20 w-full resize-y rounded-md border border-app-border bg-app-surface px-2.5 py-1.5 text-sm text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-app-focus"
                  maxLength={2000}
                  onChange={(event) => setContent(event.target.value)}
                  placeholder={
                    composer.kind === "pinned_fact"
                      ? t(m.curationPinnedFactPlaceholder)
                      : composer.kind === "correction"
                        ? t(m.curationCorrectionPlaceholder)
                        : t(m.curationExcludePlaceholder)
                  }
                  rows={3}
                  value={content}
                />
              </label>
              <div className="flex items-center justify-end gap-2">
                <Button
                  disabled={annotations.mutating}
                  onClick={closeComposer}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(m.curationCancel)}
                </Button>
                <Button
                  disabled={annotations.mutating || !content.trim()}
                  size="compact"
                  tone="primary"
                  type="submit"
                >
                  {t(m.curationSave)}
                </Button>
              </div>
            </form>
          ) : null}

          {visibleAnnotations.length > 0 ? (
            <ul className="space-y-2">
              {visibleAnnotations.map((item) => {
                const section =
                  typeof item.target_section === "string"
                    ? item.target_section
                    : "";
                return (
                  <li
                    className="flex items-start justify-between gap-3 rounded-lg border border-app-border bg-app-surface px-3 py-2.5"
                    key={item.id}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-app-ink">
                          {kindLabel(item.kind)}
                        </span>
                        {section ? (
                          <span className="truncate text-xs text-app-muted">
                            {section}
                          </span>
                        ) : null}
                      </div>
                      <p className="text-sm leading-relaxed break-words whitespace-pre-wrap text-app-body">
                        {item.content}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        aria-label={
                          compactAriaTarget(section || item.content)
                            ? t(uxa.editCurationItemTarget, {
                                target: compactAriaTarget(
                                  section || item.content,
                                ),
                              })
                            : t(m.curationEditItem)
                        }
                        className="flex size-8 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
                        data-voice-readonly=""
                        disabled={annotations.mutating}
                        onClick={() => openEdit(item)}
                        type="button"
                      >
                        <Icon icon={PencilEdit01Icon} size={14} />
                      </button>
                      <button
                        aria-label={
                          compactAriaTarget(section || item.content)
                            ? t(uxa.removeCurationItemTarget, {
                                target: compactAriaTarget(
                                  section || item.content,
                                ),
                              })
                            : t(m.curationRemoveItem)
                        }
                        className="flex size-8 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
                        data-voice-risk="never"
                        disabled={annotations.mutating}
                        onClick={() => {
                          setDeleteError(null);
                          setDeletingAnnotation(item);
                        }}
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={14} />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : !composer ? (
            <p className="text-xs leading-relaxed text-app-muted">
              {t(m.curationEmptyHint)}
            </p>
          ) : null}
        </div>
      </details>
      {deletingAnnotation ? (
        <ConfirmDialog
          confirmLabel={t(m.curationDeleteConfirmAction)}
          confirmTone="danger"
          description={t(m.curationDeleteConfirmDescription)}
          error={deleteError}
          onCancel={() => {
            setDeletingAnnotation(null);
            setDeleteError(null);
          }}
          onConfirm={() => void confirmRemoveAnnotation()}
          pending={annotations.mutating}
          title={t(m.curationDeleteConfirmTitle)}
        />
      ) : null}
    </section>
  );
}

function safeCurationError(error: unknown, fallback: string): string {
  if (
    error instanceof Error &&
    /^(?:Type|Reference|Syntax|Range|URI|Eval|Aggregate)Error$/.test(error.name)
  ) {
    return fallback;
  }
  const message = error instanceof Error ? error.message.trim() : "";
  return message && !hasUnsafeErrorDetail(message) ? message : fallback;
}
