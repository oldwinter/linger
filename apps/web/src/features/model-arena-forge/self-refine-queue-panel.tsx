import {
  Alert02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  RefreshIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage as formatErrorMessage } from "@linger/service-kit";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ModelArenaForgeClient } from "./api";
import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import {
  useAcceptSelfRefineMutation,
  useDismissSelfRefineMutation,
  useRunSelfRefinePassMutation,
  useSelfRefineProposalsQuery,
} from "./queries";

export interface SelfRefineQueuePanelProps {
  readonly client: ModelArenaForgeClient;
  readonly defaultModelId: string;
}

export function SelfRefineQueuePanel({
  client,
  defaultModelId,
}: SelfRefineQueuePanelProps) {
  const t = useT();
  const proposalsQuery = useSelfRefineProposalsQuery(client);
  const runPassMutation = useRunSelfRefinePassMutation(client);
  const acceptMutation = useAcceptSelfRefineMutation(client);
  const dismissMutation = useDismissSelfRefineMutation(client);

  const [selectedVariantByProposal, setSelectedVariantByProposal] = useState<
    Readonly<Record<string, string>>
  >({});
  const [pendingAction, setPendingAction] = useState<{
    readonly proposalId: string;
    readonly kind: "accept" | "dismiss";
  } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const proposals = proposalsQuery.data ?? [];
  const pendingCount = proposals.filter((p) => p.status === "pending").length;

  function selectedVariantId(
    proposalId: string,
    fallbackId: string | undefined,
  ): string | undefined {
    return selectedVariantByProposal[proposalId] ?? fallbackId;
  }

  async function handleRunPass() {
    if (!defaultModelId) return;
    setErrorMessage(null);
    try {
      await runPassMutation.mutateAsync(defaultModelId);
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : t(m.refineRunPassErrorFallback),
      );
    }
  }

  async function handleAccept(proposalId: string, variantId: string) {
    setErrorMessage(null);
    setPendingAction({ proposalId, kind: "accept" });
    try {
      await acceptMutation.mutateAsync({ proposalId, variantId });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : t(m.refineAcceptErrorFallback),
      );
    } finally {
      setPendingAction((current) =>
        current?.proposalId === proposalId ? null : current,
      );
    }
  }

  async function handleDismiss(proposalId: string) {
    setErrorMessage(null);
    setPendingAction({ proposalId, kind: "dismiss" });
    try {
      await dismissMutation.mutateAsync({ proposalId });
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : t(m.refineDismissErrorFallback),
      );
    } finally {
      setPendingAction((current) =>
        current?.proposalId === proposalId ? null : current,
      );
    }
  }

  return (
    <div className="space-y-4" data-arena-panel="self-refine">
      <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-app-ink">
              <Icon icon={SparklesIcon} size={16} />
              <span>{t(m.refineHeading)}</span>
              <StatusPill tone={pendingCount > 0 ? "warning" : "neutral"}>
                {t(m.refinePendingCount, { count: pendingCount })}
              </StatusPill>
            </h2>
            <p className="mt-1 text-xs text-app-muted">{t(m.refineSubtitle)}</p>
          </div>

          <Button
            disabled={!defaultModelId || runPassMutation.isPending}
            loading={runPassMutation.isPending}
            onClick={() => void handleRunPass()}
            tone="secondary"
          >
            {runPassMutation.isPending ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
            <span>
              {runPassMutation.isPending
                ? t(m.refineRunningPass)
                : t(m.refineRunPass)}
            </span>
          </Button>
        </div>

        <div className="mt-3 space-y-2">
          <FormFeedback tone="info">{t(m.refineSafetyBanner)}</FormFeedback>
          {!defaultModelId ? (
            <p className="text-xs text-app-warning">{t(m.refineNoModelHint)}</p>
          ) : null}
        </div>
      </section>

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {proposalsQuery.isLoading ? (
        <div
          aria-busy="true"
          aria-label={t(m.refineLoading)}
          className="space-y-3"
          data-refine-loading="true"
          role="status"
        >
          <span className="sr-only">{t(m.refineLoading)}…</span>
          <Skeleton className="h-32 w-full rounded-xl" />
          <Skeleton className="h-32 w-full rounded-xl" />
        </div>
      ) : proposalsQuery.isError ? (
        <div className="space-y-2" data-refine-error="true">
          <FormFeedback tone="danger">
            {formatErrorMessage(proposalsQuery.error) || t(m.refineLoadError)}
          </FormFeedback>
          <Button
            onClick={() => void proposalsQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(m.retryAction)}
          </Button>
        </div>
      ) : proposals.length === 0 ? (
        <div className="rounded-xl border border-border bg-app-surface p-6 text-center text-xs text-muted-foreground">
          {t(m.refineEmpty)}
        </div>
      ) : (
        <div className="space-y-4">
          {proposals.map((proposal) => {
            const activeVariantId = selectedVariantId(
              proposal.proposalId,
              proposal.variants[0]?.id,
            );
            const activeVariant = proposal.variants.find(
              (variant) => variant.id === activeVariantId,
            );
            const isPending = proposal.status === "pending";

            return (
              <article
                className="rounded-xl border border-border bg-app-surface p-4 shadow-outline"
                data-refine-proposal={proposal.proposalId}
                key={proposal.proposalId}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <StatusPill tone="info">
                      {proposal.documentKind === "wiki"
                        ? t(m.refineKindWiki)
                        : t(m.refineKindDraft)}
                    </StatusPill>
                    <h3 className="min-w-0 break-words text-sm font-semibold text-app-ink">
                      {proposal.documentTitle}
                    </h3>
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="break-all text-xs text-muted-foreground">
                      {proposal.modelId}
                    </span>
                    {proposal.status === "accepted" ? (
                      <StatusPill tone="success">
                        {t(m.refineAcceptedBadge)}
                      </StatusPill>
                    ) : proposal.status === "dismissed" ? (
                      <StatusPill tone="neutral">
                        {t(m.refineDismissedBadge)}
                      </StatusPill>
                    ) : null}
                  </div>
                </div>

                {proposal.contradictions.length > 0 ? (
                  <div className="mt-3">
                    <h4 className="flex items-center gap-1.5 text-xs font-semibold text-app-warning">
                      <Icon icon={Alert02Icon} size={14} />
                      <span>{t(m.refineContradictionsHeading)}</span>
                    </h4>
                    <div className="mt-2 space-y-2">
                      {proposal.contradictions.map((contradiction) => (
                        <div
                          className="rounded-lg border border-border bg-card p-2.5 text-xs"
                          key={contradiction.id}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-app-ink">
                              {contradiction.claim}
                            </span>
                            <StatusPill
                              tone={
                                contradiction.severity === "high"
                                  ? "danger"
                                  : contradiction.severity === "medium"
                                    ? "warning"
                                    : "neutral"
                              }
                            >
                              {contradiction.severity === "high"
                                ? t(m.refineSeverityHigh)
                                : contradiction.severity === "medium"
                                  ? t(m.refineSeverityMedium)
                                  : t(m.refineSeverityLow)}
                            </StatusPill>
                          </div>
                          <p className="mt-1 text-muted-foreground">
                            {contradiction.explanation}
                          </p>
                          {contradiction.conflictingExcerpt ? (
                            <p className="mt-1 rounded bg-app-surface-soft px-2 py-1 text-xs text-foreground">
                              {contradiction.conflictingExcerpt}
                            </p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {proposal.missingLinks.length > 0 ? (
                  <div className="mt-3">
                    <h4 className="text-xs font-semibold text-app-ink">
                      {t(m.refineMissingLinksHeading)}
                    </h4>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      {proposal.missingLinks.map((link) => (
                        <span
                          className="rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground"
                          key={`${link.targetDocumentId}:${link.anchorText}`}
                        >
                          {link.anchorText} → {link.targetTitle}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {proposal.variants.length > 0 ? (
                  <div className="mt-4">
                    <h4 className="text-xs font-semibold text-app-ink">
                      {t(m.refineVariantsHeading)}
                    </h4>
                    <div
                      className="mt-2 flex flex-wrap gap-2"
                      role="radiogroup"
                      aria-label={t(m.refineVariantsHeading)}
                    >
                      {proposal.variants.map((variant) => {
                        const chosen = variant.id === activeVariantId;
                        return (
                          <button
                            aria-checked={chosen}
                            className={cn(
                              "rounded-lg border px-3 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                              chosen
                                ? "border-app-accent-border bg-app-accent-surface text-app-accent-text"
                                : "border-border bg-card text-app-muted hover:text-foreground",
                            )}
                            data-refine-variant={variant.id}
                            disabled={!isPending}
                            key={variant.id}
                            onClick={() =>
                              setSelectedVariantByProposal((prev) => ({
                                ...prev,
                                [proposal.proposalId]: variant.id,
                              }))
                            }
                            role="radio"
                            type="button"
                          >
                            <div className="font-semibold">{variant.label}</div>
                            <div className="text-muted-foreground">
                              {variant.summary}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {activeVariant ? (
                      <pre className="mt-2.5 overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-sans text-xs leading-5 text-foreground">
                        {activeVariant.rewrittenContent}
                      </pre>
                    ) : null}
                  </div>
                ) : null}

                {isPending ? (
                  <div className="mt-4 flex flex-wrap justify-end gap-2 border-t border-border pt-3">
                    <Button
                      data-voice-close
                      disabled={
                        pendingAction?.proposalId === proposal.proposalId
                      }
                      loading={
                        pendingAction?.proposalId === proposal.proposalId &&
                        pendingAction.kind === "dismiss"
                      }
                      onClick={() => void handleDismiss(proposal.proposalId)}
                      tone="secondary"
                    >
                      {pendingAction?.proposalId === proposal.proposalId &&
                      pendingAction.kind === "dismiss" ? null : (
                        <Icon icon={Cancel01Icon} size={14} />
                      )}
                      <span>{t(m.refineDismiss)}</span>
                    </Button>
                    {activeVariant ? (
                      <Button
                        data-voice-risk="confirm"
                        disabled={
                          pendingAction?.proposalId === proposal.proposalId
                        }
                        loading={
                          pendingAction?.proposalId === proposal.proposalId &&
                          pendingAction.kind === "accept"
                        }
                        onClick={() =>
                          void handleAccept(
                            proposal.proposalId,
                            activeVariant.id,
                          )
                        }
                        tone="primary"
                      >
                        {pendingAction?.proposalId === proposal.proposalId &&
                        pendingAction.kind === "accept" ? null : (
                          <Icon icon={CheckmarkCircle02Icon} size={14} />
                        )}
                        <span>{t(m.refineAccept)}</span>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
