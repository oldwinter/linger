import { Cancel01Icon, SparklesIcon } from "@hugeicons/core-free-icons";
import { isRecord } from "@linger/service-kit";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Component, type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDecideWikiProposalResponse,
  TeamHubWikiProposal,
  TeamHubWikiProposalListResponse,
  TeamHubWikiProposalStatus,
} from "@/features/teamhub/teamhub-types";
import { formatLocale, translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { normalizeWikiSearchKey } from "./wiki-page-search";
import {
  WikiProposalMarkdown,
  WikiProposalSourceRefs,
} from "./wiki-proposal-markdown";
import { wikiMessages as m } from "./wiki.messages";

const DEFAULT_VISIBLE_PROPOSALS = 5;
const PROPOSAL_STATUS_TABS: readonly TeamHubWikiProposalStatus[] = [
  "pending",
  "accepted",
  "rejected",
];

export function wikiProposalsQueryKey(
  tenantId: string,
  status: TeamHubWikiProposalStatus = "pending",
) {
  return ["teamhub", tenantId, "personal-wiki", "proposals", status] as const;
}

function reviewableProposals(data: TeamHubWikiProposalListResponse) {
  const raw = Array.isArray(data?.items) ? data.items : [];
  const items = raw.filter(
    (item) =>
      isRecord(item) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0 &&
      typeof item.page_key === "string" &&
      item.page_key.trim().length > 0,
  );
  const reported = data?.pending_count;
  return {
    items,
    pending_count:
      items.length === raw.length &&
      Number.isSafeInteger(reported) &&
      reported >= 0
        ? reported
        : items.length,
  };
}

export function wikiProposalsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  status: TeamHubWikiProposalStatus = "pending",
) {
  return queryOptions({
    enabled: Boolean(tenantId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/personal-wiki/proposals", {
          params: {
            path: { tenantId },
            query: { status },
          },
        }),
      ),
    queryKey: wikiProposalsQueryKey(tenantId, status),
    select: reviewableProposals,
    staleTime: 30_000,
  });
}

/**
 * Shared cached count of pending Agent Wiki proposals for visible review entry
 * badges on the Wiki home tabs, directory sidebar, and page curation panels.
 */
export function usePendingWikiProposalsCount(tenantId: string): number {
  const { client } = useTeamHubRuntime();
  const query = useQuery(
    wikiProposalsQueryOptions(client, tenantId, "pending"),
  );
  return query.data?.pending_count ?? 0;
}

function proposalKindMessage(kind: string | undefined) {
  switch (kind) {
    case "add_fact":
      return m.proposalsKindAddFact;
    case "update_claim":
      return m.proposalsKindUpdateClaim;
    case "add_adr":
      return m.proposalsKindAddAdr;
    case "add_runbook":
      return m.proposalsKindAddRunbook;
    case "add_idea":
      return m.proposalsKindAddIdea;
    case "correction":
      return m.proposalsKindCorrection;
    default:
      return m.proposalsKindFallback;
  }
}

function proposalStatusFilterMessage(status: TeamHubWikiProposalStatus) {
  switch (status) {
    case "accepted":
      return m.proposalsFilterAccepted;
    case "rejected":
      return m.proposalsFilterRejected;
    default:
      return m.proposalsFilterPending;
  }
}

function proposalStatusBadgeMessage(status: string | undefined) {
  switch (status) {
    case "accepted":
      return m.proposalsStatusAccepted;
    case "rejected":
      return m.proposalsStatusRejected;
    default:
      return m.proposalsStatusPending;
  }
}

function formatProposalTimestamp(raw: string | undefined): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.valueOf())) return "";
  return new Intl.DateTimeFormat(formatLocale(), {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
  }).format(date);
}

function safeProposerLabel(
  proposal: TeamHubWikiProposal,
  fallbackLabel: string,
): string {
  const displayName =
    typeof proposal.proposer_display_name === "string"
      ? proposal.proposer_display_name.trim()
      : "";
  if (displayName) return displayName;
  const actorId =
    typeof proposal.proposer_actor_id === "string"
      ? proposal.proposer_actor_id.trim()
      : "";
  if (actorId && !actorId.startsWith("actor_")) return actorId;
  return fallbackLabel;
}

function safeSourceRefs(proposal: TeamHubWikiProposal): string[] {
  if (!Array.isArray(proposal.source_refs)) return [];
  return proposal.source_refs.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim().length > 0,
  );
}

interface ErrorBoundaryState {
  hasError: boolean;
}

class WikiProposalsErrorBoundary extends Component<
  { children: ReactNode },
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return (
        <section
          aria-label={translate(m.proposalsPanelTitle)}
          className="mb-5 min-w-0 max-w-full overflow-hidden rounded-xl border border-app-border bg-app-surface p-4"
        >
          <p className="text-xs text-app-danger" role="alert">
            {translate(m.proposalsPanelRenderError)}
          </p>
        </section>
      );
    }
    return this.props.children;
  }
}

interface DecideVariables {
  decision: "accept" | "reject";
  decisionNote?: string;
  proposal: TeamHubWikiProposal;
  reqScope: string;
  reqSeq: number;
  targetTenantId: string;
}

function WikiProposalsPanelContent({
  pageHrefs,
  tenantId,
}: {
  pageHrefs?: ReadonlyMap<string, string>;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [statusFilter, setStatusFilter] =
    useState<TeamHubWikiProposalStatus>("pending");
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showAllItems, setShowAllItems] = useState(false);
  const [pendingDecisions, setPendingDecisions] = useState<
    Record<string, "accept" | "reject">
  >({});
  const [expandedNotes, setExpandedNotes] = useState<Record<string, boolean>>(
    {},
  );
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const inFlightRef = useRef<Set<string>>(new Set());
  const activeScopeRef = useRef(tenantId);
  const scopeSeqRef = useRef(0);

  useEffect(() => {
    const inFlight = inFlightRef.current;
    activeScopeRef.current = tenantId;
    scopeSeqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
      inFlight.clear();
    };
  }, [tenantId]);

  const pendingQuery = useQuery(
    wikiProposalsQueryOptions(client, tenantId, "pending"),
  );
  const activeQuery = useQuery({
    ...wikiProposalsQueryOptions(client, tenantId, statusFilter),
    enabled: Boolean(tenantId) && statusFilter !== "pending",
  });
  const proposalsQuery =
    statusFilter === "pending" ? pendingQuery : activeQuery;

  const decideMutation = useMutation<
    TeamHubDecideWikiProposalResponse,
    Error,
    DecideVariables
  >({
    mutationFn: ({ decision, decisionNote, proposal, targetTenantId }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
          {
            body: decisionNote
              ? { decision, decision_note: decisionNote }
              : { decision },
            params: {
              path: { proposalId: proposal.id, tenantId: targetTenantId },
            },
          },
        ),
      ),
    onError: (error, { reqScope, reqSeq, targetTenantId }) => {
      if (
        error instanceof TeamHubError &&
        error.status === 409 &&
        error.code !== "ANNOTATION_LIMIT_REACHED"
      ) {
        void queryClient.invalidateQueries({
          queryKey: ["teamhub", targetTenantId, "personal-wiki", "proposals"],
        });
      }
      if (
        activeScopeRef.current !== reqScope ||
        scopeSeqRef.current !== reqSeq
      ) {
        return;
      }
      setNotice(null);
      if (error instanceof TeamHubError && error.status === 409) {
        if (error.code === "ANNOTATION_LIMIT_REACHED") {
          setErrorMessage(t(m.proposalsAnnotationLimitError));
          return;
        }
        setErrorMessage(t(m.proposalsConflictError));
        return;
      }
      setErrorMessage(t(m.proposalsDecisionFailed));
    },
    onMutate: ({ decision, proposal, reqScope, reqSeq }) => {
      if (
        activeScopeRef.current !== reqScope ||
        scopeSeqRef.current !== reqSeq
      ) {
        return;
      }
      setErrorMessage(null);
      setNotice(null);
      setPendingDecisions((current) => ({
        ...current,
        [proposal.id]: decision,
      }));
    },
    onSettled: (_data, _error, { proposal, reqScope, reqSeq }) => {
      if (
        activeScopeRef.current !== reqScope ||
        scopeSeqRef.current !== reqSeq
      ) {
        return;
      }
      inFlightRef.current.delete(proposal.id);
      setPendingDecisions((current) => {
        if (!(proposal.id in current)) return current;
        const next = { ...current };
        delete next[proposal.id];
        return next;
      });
    },
    onSuccess: async (
      result,
      { decision, proposal, reqScope, reqSeq, targetTenantId },
    ) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["teamhub", targetTenantId, "personal-wiki", "proposals"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", targetTenantId, "personal-wiki", "annotations"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", targetTenantId, "personal-wiki"],
        }),
      ]);
      if (
        activeScopeRef.current !== reqScope ||
        scopeSeqRef.current !== reqSeq
      ) {
        return;
      }
      setErrorMessage(null);
      setNoteDrafts((current) => {
        if (!(proposal.id in current)) return current;
        const next = { ...current };
        delete next[proposal.id];
        return next;
      });
      setExpandedNotes((current) => {
        if (!(proposal.id in current)) return current;
        const next = { ...current };
        delete next[proposal.id];
        return next;
      });
      const title =
        typeof proposal.title === "string" && proposal.title.trim()
          ? proposal.title
          : proposal.page_key;
      if (decision === "accept") {
        setNotice(
          result.refresh_queued
            ? t(m.proposalsAcceptedNotice, { title })
            : t(m.proposalsAcceptedNoRefreshNotice, { title }),
        );
      } else {
        setNotice(t(m.proposalsRejectedNotice, { title }));
      }
    },
  });

  function submitDecision(
    proposal: TeamHubWikiProposal,
    decision: "accept" | "reject",
  ) {
    if (inFlightRef.current.has(proposal.id)) return;
    inFlightRef.current.add(proposal.id);
    const trimmedNote = (noteDrafts[proposal.id] ?? "").trim();
    decideMutation.mutate({
      decision,
      decisionNote: trimmedNote || undefined,
      proposal,
      reqScope: tenantId,
      reqSeq: scopeSeqRef.current,
      targetTenantId: tenantId,
    });
  }

  const rawItems = proposalsQuery.data?.items ?? [];
  const pendingCount = pendingQuery.data?.pending_count ?? 0;

  const shouldHide =
    statusFilter === "pending" &&
    rawItems.length === 0 &&
    !notice &&
    !errorMessage &&
    !proposalsQuery.isError;
  if (shouldHide) {
    return null;
  }

  const hasOverflowItems = rawItems.length > DEFAULT_VISIBLE_PROPOSALS;
  const visibleItems =
    hasOverflowItems && !showAllItems
      ? rawItems.slice(0, DEFAULT_VISIBLE_PROPOSALS)
      : rawItems;

  return (
    <section
      aria-label={t(m.proposalsPanelTitle)}
      className="mb-5 min-w-0 max-w-full overflow-hidden rounded-xl border border-app-border bg-app-surface p-4"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon
            className="shrink-0 text-app-ink"
            icon={SparklesIcon}
            size={15}
          />
          <h2 className="min-w-0 text-sm font-semibold text-app-ink break-words">
            {t(m.proposalsPanelTitle)}
          </h2>
          {pendingCount > 0 ? (
            <span className="shrink-0 rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-app-ink tabular-nums">
              {pendingCount}
            </span>
          ) : null}
        </div>
        <div
          aria-label={t(m.proposalsPanelTitle)}
          className="flex shrink-0 flex-wrap items-center gap-1"
          role="group"
        >
          {PROPOSAL_STATUS_TABS.map((candidate) => {
            const active = candidate === statusFilter;
            return (
              <button
                aria-pressed={active}
                className={
                  active
                    ? "rounded-md border border-app-border bg-app-surface-soft px-2 py-1 text-xs font-medium text-app-ink"
                    : "rounded-md px-2 py-1 text-xs text-app-muted hover:bg-app-hover hover:text-app-ink"
                }
                key={candidate}
                onClick={() => {
                  setStatusFilter(candidate);
                  setShowAllItems(false);
                }}
                type="button"
              >
                {t(proposalStatusFilterMessage(candidate))}
              </button>
            );
          })}
        </div>
      </div>

      {statusFilter === "pending" && rawItems.length > 0 ? (
        <p className="mt-1 text-xs text-app-muted">
          {t(m.proposalsPanelDescription)}
        </p>
      ) : null}

      {proposalsQuery.isError ? (
        <div
          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-danger/30 bg-app-danger/5 px-3 py-2 text-xs text-app-danger"
          role="alert"
        >
          <span className="min-w-0 break-words">
            {t(m.proposalsLoadFailed)}
          </span>
          <Button
            onClick={() => void proposalsQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.proposalsRetryAction)}
          </Button>
        </div>
      ) : null}

      {errorMessage ? (
        <p
          className="mt-2 text-xs text-app-danger break-words [overflow-wrap:anywhere]"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}

      {notice ? (
        <div
          className="mt-2 flex items-start justify-between gap-2 rounded-lg border border-app-border bg-app-surface-soft/70 px-3 py-2 text-xs text-app-muted"
          role="status"
        >
          <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
            {notice}
          </span>
          <button
            aria-label={t(m.proposalsDismissNotice)}
            className="shrink-0 rounded p-0.5 text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-voice-close
            onClick={() => setNotice(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={13} />
          </button>
        </div>
      ) : null}

      {visibleItems.length > 0 ? (
        <ul className="mt-3 space-y-2.5">
          {visibleItems.map((proposal) => {
            const pageKey = proposal.page_key;
            const normalizedKey = normalizeWikiSearchKey(pageKey);
            const targetHref = pageHrefs?.get(normalizedKey);
            const proposerLabel = safeProposerLabel(
              proposal,
              t(m.proposalsUnknownAuthor),
            );
            const sourceRefs = safeSourceRefs(proposal);
            const timestamp = formatProposalTimestamp(proposal.created_at);
            const targetSection =
              typeof proposal.target_section === "string"
                ? proposal.target_section.trim()
                : "";
            const title =
              typeof proposal.title === "string" ? proposal.title : "";
            const content =
              typeof proposal.content === "string" ? proposal.content : "";
            const decisionNote =
              typeof proposal.decision_note === "string"
                ? proposal.decision_note.trim()
                : "";
            const pendingDecision = pendingDecisions[proposal.id];
            const busy = pendingDecision !== undefined;
            const accepting = pendingDecision === "accept";
            const rejecting = pendingDecision === "reject";
            const noteOpen = Boolean(expandedNotes[proposal.id]);
            const isPending = proposal.status === "pending";

            return (
              <li
                className="min-w-0 max-w-full overflow-hidden rounded-lg border border-app-border bg-app-surface-soft/50 p-3"
                key={proposal.id}
              >
                <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 max-w-full flex-1 space-y-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                      <span className="shrink-0 rounded-full border border-app-border bg-app-surface px-2 py-0.5 font-medium text-app-ink">
                        {t(proposalKindMessage(proposal.kind))}
                      </span>
                      <span className="shrink-0 rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[11px] text-app-muted">
                        {targetHref
                          ? t(m.proposalsUpdatePageBadge)
                          : t(m.proposalsNewPageBadge)}
                      </span>
                      {!isPending ? (
                        <span className="shrink-0 rounded-full border border-app-border bg-app-surface px-2 py-0.5 text-[11px] font-medium text-app-muted">
                          {t(proposalStatusBadgeMessage(proposal.status))}
                        </span>
                      ) : null}
                      <span className="min-w-0 text-app-muted break-words [overflow-wrap:anywhere]">
                        {t(m.proposalsProposedBy, { author: proposerLabel })}
                      </span>
                      {timestamp ? (
                        <>
                          <span aria-hidden="true" className="text-app-muted">
                            ·
                          </span>
                          <time
                            className="shrink-0 text-[11px] text-app-muted tabular-nums"
                            dateTime={proposal.created_at}
                          >
                            {timestamp}
                          </time>
                        </>
                      ) : null}
                      <span aria-hidden="true" className="text-app-muted">
                        ·
                      </span>
                      {targetHref ? (
                        <Link
                          className="min-w-0 max-w-full font-mono text-[11px] text-app-ink underline-offset-2 break-all [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                          to={targetHref}
                        >
                          {pageKey}
                        </Link>
                      ) : (
                        <span className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1 text-app-muted">
                          <span className="shrink-0 text-[11px]">
                            {t(m.proposalsTargetPageLabel)}
                          </span>
                          <code className="min-w-0 max-w-full font-mono text-[11px] text-app-ink break-all [overflow-wrap:anywhere]">
                            {pageKey}
                          </code>
                        </span>
                      )}
                      {targetSection ? (
                        <span className="min-w-0 max-w-full text-app-muted break-words [overflow-wrap:anywhere]">
                          {t(m.proposalsSectionLabel, {
                            section: targetSection,
                          })}
                        </span>
                      ) : null}
                    </div>
                    <h3 className="min-w-0 max-w-full text-sm font-medium text-foreground break-words [overflow-wrap:anywhere]">
                      {title}
                    </h3>
                    <WikiProposalMarkdown content={content} />
                    <WikiProposalSourceRefs
                      label={t(m.proposalsSourcesLabel)}
                      refs={sourceRefs}
                      tenantId={tenantId}
                    />
                    {!isPending && decisionNote ? (
                      <p className="min-w-0 max-w-full border-l-2 border-app-border pl-2 text-[11px] text-app-muted break-words [overflow-wrap:anywhere]">
                        {decisionNote}
                      </p>
                    ) : null}
                    {isPending ? (
                      <div className="pt-0.5">
                        <button
                          aria-expanded={noteOpen}
                          aria-label={
                            compactAriaTarget(title || pageKey)
                              ? t(
                                  noteOpen
                                    ? uxa.collapseProposalNoteTarget
                                    : uxa.addProposalNoteTarget,
                                  {
                                    title: compactAriaTarget(title || pageKey),
                                  },
                                )
                              : undefined
                          }
                          className="text-[11px] text-app-muted underline-offset-2 hover:text-app-ink hover:underline"
                          disabled={busy}
                          onClick={() =>
                            setExpandedNotes((current) => ({
                              ...current,
                              [proposal.id]: !current[proposal.id],
                            }))
                          }
                          type="button"
                        >
                          {noteOpen
                            ? t(m.proposalsHideNoteAction)
                            : t(m.proposalsAddNoteAction)}
                        </button>
                        {noteOpen ? (
                          <input
                            aria-label={t(m.proposalsDecisionNoteLabel)}
                            className="mt-1.5 block w-full min-w-0 rounded-md border border-app-border bg-app-surface px-2.5 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                            disabled={busy}
                            maxLength={500}
                            onChange={(event) =>
                              setNoteDrafts((current) => ({
                                ...current,
                                [proposal.id]: event.target.value,
                              }))
                            }
                            placeholder={t(m.proposalsDecisionNotePlaceholder)}
                            type="text"
                            value={noteDrafts[proposal.id] ?? ""}
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  {isPending ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:flex-nowrap">
                      <Button
                        aria-label={
                          compactAriaTarget(title || pageKey)
                            ? t(uxa.rejectProposalTarget, {
                                title: compactAriaTarget(title || pageKey),
                              })
                            : undefined
                        }
                        className="min-h-11 sm:min-h-8"
                        data-voice-risk="confirm"
                        disabled={busy}
                        loading={rejecting}
                        onClick={() => submitDecision(proposal, "reject")}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        {rejecting
                          ? t(m.proposalsRejectingAction)
                          : t(m.proposalsRejectAction)}
                      </Button>
                      <Button
                        aria-label={
                          compactAriaTarget(title || pageKey)
                            ? t(uxa.acceptProposalTarget, {
                                title: compactAriaTarget(title || pageKey),
                              })
                            : undefined
                        }
                        className="min-h-11 sm:min-h-8"
                        data-voice-risk="confirm"
                        disabled={busy}
                        loading={accepting}
                        onClick={() => submitDecision(proposal, "accept")}
                        size="compact"
                        tone="primary"
                        type="button"
                      >
                        {accepting
                          ? t(m.proposalsAcceptingAction)
                          : t(m.proposalsAcceptAction)}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : statusFilter !== "pending" && !proposalsQuery.isLoading ? (
        <p className="mt-3 text-xs text-app-muted">
          {t(m.proposalsEmptyHistory)}
        </p>
      ) : null}

      {hasOverflowItems ? (
        <div className="mt-3">
          <Button
            onClick={() => setShowAllItems((current) => !current)}
            size="compact"
            tone="ghost"
            type="button"
          >
            {showAllItems
              ? t(m.showFewer)
              : t(m.showAll, { count: rawItems.length })}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Compact review queue on the Wiki home screen for structured, cited write
 * proposals submitted by specialized Agents. Stays hidden when no pending
 * proposals await review and isolates render faults with a local ErrorBoundary.
 */
export function WikiProposalsPanel(props: {
  pageHrefs?: ReadonlyMap<string, string>;
  tenantId: string;
}) {
  return (
    <WikiProposalsErrorBoundary key={props.tenantId}>
      <WikiProposalsPanelContent key={props.tenantId} {...props} />
    </WikiProposalsErrorBoundary>
  );
}
