import { SparklesIcon } from "@hugeicons/core-free-icons";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDecideWikiProposalResponse,
  TeamHubWikiProposal,
  TeamHubWikiProposalKind,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { normalizeWikiSearchKey } from "./wiki-page-search";
import { wikiMessages as m } from "./wiki.messages";

export function wikiProposalsQueryKey(tenantId: string) {
  return [
    "teamhub",
    tenantId,
    "personal-wiki",
    "proposals",
    "pending",
  ] as const;
}

export function wikiProposalsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    enabled: Boolean(tenantId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/personal-wiki/proposals", {
          params: {
            path: { tenantId },
            query: { status: "pending" },
          },
        }),
      ),
    queryKey: wikiProposalsQueryKey(tenantId),
    staleTime: 30_000,
  });
}

function proposalKindMessage(kind: TeamHubWikiProposalKind) {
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
  }
}

/**
 * Compact review queue on the Wiki home screen for structured, cited write
 * proposals submitted by specialized Agents. Stays hidden when no pending
 * proposals await review.
 */
export function WikiProposalsPanel({
  pageHrefs,
  tenantId,
}: {
  pageHrefs?: ReadonlyMap<string, string>;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeDecision, setActiveDecision] = useState<{
    decision: "accept" | "reject";
    proposalId: string;
  } | null>(null);

  const proposalsQuery = useQuery(wikiProposalsQueryOptions(client, tenantId));

  const decideMutation = useMutation<
    TeamHubDecideWikiProposalResponse,
    Error,
    { decision: "accept" | "reject"; proposal: TeamHubWikiProposal }
  >({
    mutationFn: ({ decision, proposal }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
          {
            body: { decision },
            params: { path: { proposalId: proposal.id, tenantId } },
          },
        ),
      ),
    onError: (error) => {
      setActiveDecision(null);
      setNotice(null);
      setErrorMessage(error.message || t(m.proposalsDecisionFailed));
    },
    onMutate: ({ decision, proposal }) => {
      setErrorMessage(null);
      setNotice(null);
      setActiveDecision({ decision, proposalId: proposal.id });
    },
    onSuccess: async (result, { decision, proposal }) => {
      setActiveDecision(null);
      setErrorMessage(null);
      if (decision === "accept") {
        setNotice(
          result.refresh_queued
            ? t(m.proposalsAcceptedNotice, { title: proposal.title })
            : t(m.proposalsAcceptedNoRefreshNotice, { title: proposal.title }),
        );
      } else {
        setNotice(t(m.proposalsRejectedNotice, { title: proposal.title }));
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "personal-wiki", "proposals"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "personal-wiki", "annotations"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "personal-wiki"],
        }),
      ]);
    },
  });

  const pendingItems = proposalsQuery.data?.items ?? [];
  const pendingCount =
    proposalsQuery.data?.pending_count ?? pendingItems.length;

  if (pendingItems.length === 0 && !notice && !errorMessage) {
    return null;
  }

  return (
    <section
      aria-label={t(m.proposalsPanelTitle)}
      className="mb-5 rounded-xl border border-app-border bg-app-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon
            className="shrink-0 text-app-ink"
            icon={SparklesIcon}
            size={15}
          />
          <h2 className="text-sm font-semibold text-app-ink">
            {t(m.proposalsPanelTitle)}
          </h2>
          {pendingCount > 0 ? (
            <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-app-ink tabular-nums">
              {pendingCount}
            </span>
          ) : null}
        </div>
      </div>

      {pendingItems.length > 0 ? (
        <p className="mt-1 text-xs text-app-muted">
          {t(m.proposalsPanelDescription)}
        </p>
      ) : null}

      {errorMessage ? (
        <p className="mt-2 text-xs text-app-danger" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {notice ? (
        <p className="mt-2 text-xs text-app-muted" role="status">
          {notice}
        </p>
      ) : null}

      {pendingItems.length > 0 ? (
        <ul className="mt-3 space-y-2.5">
          {pendingItems.map((proposal) => {
            const normalizedKey = normalizeWikiSearchKey(proposal.page_key);
            const targetHref = pageHrefs?.get(normalizedKey);
            const proposerLabel =
              proposal.proposer_display_name.trim() ||
              proposal.proposer_actor_id;
            const busy = activeDecision?.proposalId === proposal.id;
            const accepting = busy && activeDecision?.decision === "accept";
            const rejecting = busy && activeDecision?.decision === "reject";

            return (
              <li
                className="rounded-lg border border-app-border bg-app-surface-soft/50 p-3"
                key={proposal.id}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="rounded-full border border-app-border bg-app-surface px-2 py-0.5 font-medium text-app-ink">
                        {t(proposalKindMessage(proposal.kind))}
                      </span>
                      <span className="text-app-muted">
                        {t(m.proposalsProposedBy, { author: proposerLabel })}
                      </span>
                      <span className="text-app-muted">·</span>
                      {targetHref ? (
                        <Link
                          className="font-mono text-[11px] text-app-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                          to={targetHref}
                        >
                          {proposal.page_key}
                        </Link>
                      ) : (
                        <code className="font-mono text-[11px] text-app-muted">
                          {t(m.proposalsTargetPage, {
                            page: proposal.page_key,
                          })}
                        </code>
                      )}
                      {proposal.target_section ? (
                        <span className="text-app-muted">
                          {t(m.proposalsSectionLabel, {
                            section: proposal.target_section,
                          })}
                        </span>
                      ) : null}
                    </div>
                    <h3 className="text-sm font-medium text-foreground">
                      {proposal.title}
                    </h3>
                    <p className="whitespace-pre-wrap text-xs leading-relaxed text-app-body">
                      {proposal.content}
                    </p>
                    {proposal.source_refs.length > 0 ? (
                      <p className="text-[11px] text-app-muted">
                        <span className="font-medium">
                          {t(m.proposalsSourcesLabel)}
                        </span>{" "}
                        {proposal.source_refs.join(", ")}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      data-voice-risk="confirm"
                      disabled={busy}
                      loading={rejecting}
                      onClick={() =>
                        decideMutation.mutate({
                          decision: "reject",
                          proposal,
                        })
                      }
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      {rejecting
                        ? t(m.proposalsRejectingAction)
                        : t(m.proposalsRejectAction)}
                    </Button>
                    <Button
                      data-voice-risk="confirm"
                      disabled={busy}
                      loading={accepting}
                      onClick={() =>
                        decideMutation.mutate({
                          decision: "accept",
                          proposal,
                        })
                      }
                      size="compact"
                      tone="primary"
                      type="button"
                    >
                      {accepting
                        ? t(m.proposalsAcceptingAction)
                        : t(m.proposalsAcceptAction)}
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
