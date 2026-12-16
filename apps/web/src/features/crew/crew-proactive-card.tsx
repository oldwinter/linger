import { SparklesIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useAnotherMeQuiet } from "@/features/rooms/another-me-quiet";
import { useT } from "@/i18n/use-translation";

import { formatSuggestionPreview } from "./crew-effective-copy";
import { evaluateEffectiveCrewPlan } from "./crew-effective-plan";
import { crewProactiveMessages as em } from "./crew-proactive.messages";
import { CREW_CARD_SURFACE_STYLE, CREW_JADE_TEXT_STYLE } from "./crew-styles";
import {
  crewScopeKey,
  resolveProactiveCrewBanner,
  supportedCrewOperations,
  type CrewEffectiveTemplateKind,
  type CrewOverview,
} from "./crew-model";
import {
  applySuggestionActionToOverviewCache,
  crewOverviewQueryKey,
  crewOverviewQueryOptions,
  useActiveCrewScope,
  useCrewAdapter,
} from "./crew-queries";
import type { CrewApiAdapter } from "./crew-transport";

const DEFAULT_SNOOZE_HOURS = 168;

function reviewTemplateKindMessage(kind: CrewEffectiveTemplateKind) {
  switch (kind) {
    case "by_purpose":
      return em.reviewTemplateByPurpose;
    case "expert_panel":
      return em.reviewTemplateExpertPanel;
    case "life_assistant":
      return em.reviewTemplateLifeAssistant;
    case "life_wheel":
      return em.reviewTemplateLifeWheel;
    case "mixed":
    default:
      return em.reviewTemplateMixed;
  }
}

/**
 * Compact proactive crew suggestion or due follow-up review card rendered ONLY
 * inside the user's own Another Me direct chat.
 *
 * Reads the exact same `GET /v0/tenants/{tenantId}/crew/overview` cache as the
 * manual "Organize my crew" entry from My Helpers, and opens the exact same
 * confirmation dialog. Snooze ("Not now") and opt-out ("Don't suggest again")
 * always persist through TeamHub and never fake success on network errors.
 */
export function CrewProactiveCard({
  accountId,
  activeRoomId,
  adapter: providedAdapter,
  anotherMeRoomId,
  busy = false,
  isChannel = false,
  isDirectRoom,
  isSideChat = false,
  onOpenOrganizer,
  tenantId,
}: {
  readonly accountId: string | undefined;
  readonly activeRoomId: string | undefined;
  readonly adapter?: CrewApiAdapter;
  readonly anotherMeRoomId: string | undefined;
  readonly busy?: boolean;
  readonly isChannel?: boolean;
  readonly isDirectRoom: boolean;
  readonly isSideChat?: boolean;
  readonly onOpenOrganizer: (intent: {
    readonly entry: "proactive";
    readonly initialStep?: "preview" | "review";
    readonly revisionId?: string;
    readonly suggestionId?: string;
  }) => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const adapter = useCrewAdapter(providedAdapter);
  const quiet = useAnotherMeQuiet(accountId);
  const scopeKey = crewScopeKey(accountId, tenantId);

  const isEligibleRoom = Boolean(
    activeRoomId &&
    anotherMeRoomId &&
    activeRoomId === anotherMeRoomId &&
    isDirectRoom &&
    !isSideChat &&
    !isChannel,
  );

  const overviewQuery = useQuery({
    ...crewOverviewQueryOptions(adapter, tenantId, accountId),
    enabled: isEligibleRoom,
  });

  const banner = busy
    ? null
    : resolveProactiveCrewBanner({
        activeRoomId,
        anotherMeRoomId,
        isChannel,
        isDirectRoom,
        isSideChat,
        overview: overviewQuery.data,
        quietActive: Boolean(quiet.until),
      });

  const activeBannerId =
    banner?.kind === "suggestion"
      ? `suggestion:${banner.suggestion.id}`
      : banner?.kind === "review"
        ? `review:${banner.revision.id}`
        : "";
  const proactiveScopeKey = `${scopeKey}|${activeRoomId ?? ""}|${activeBannerId}`;
  const { isScopeCurrent, readScopedAction, startScopedAction } =
    useActiveCrewScope(proactiveScopeKey);

  // Because crew suggestions are fetched via GET /crew/overview rather than a
  // dedicated SSE event, refetch immediately whenever Another Me finishes a
  // turn (`busy: true -> false`) so freshly diagnosed proposals surface right away.
  const prevBusyRef = useRef(busy);
  const refetchOverview = overviewQuery.refetch;
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (wasBusy && !busy && isEligibleRoom) {
      void refetchOverview();
    }
  }, [busy, isEligibleRoom, refetchOverview]);

  const [errorScope, setErrorScope] = useState<string | null>(null);
  const showError = errorScope === proactiveScopeKey;

  const actionMutation = useMutation({
    mutationFn: async (
      input:
        | {
            readonly kind: "snooze";
            readonly suggestionId: string;
          }
        | {
            readonly kind: "opt_out";
            readonly suggestionId?: string;
          },
    ) => {
      const captured = readScopedAction("proactiveAction");
      if (input.kind === "snooze") {
        const res = await adapter.actOnSuggestion(
          tenantId,
          input.suggestionId,
          {
            action: "snooze",
            snooze_hours: DEFAULT_SNOOZE_HOURS,
          },
        );
        return {
          captured,
          kind: input.kind,
          res,
          targetSuggestionId: input.suggestionId,
        };
      }
      if (input.suggestionId) {
        const res = await adapter.actOnSuggestion(
          tenantId,
          input.suggestionId,
          {
            action: "dismiss",
            suppress_scope: "all_proactive",
          },
        );
        return {
          captured,
          kind: input.kind,
          res,
          targetSuggestionId: input.suggestionId,
        };
      }
      const preferences = await adapter.updatePreferences(tenantId, {
        proactive_enabled: false,
      });
      return {
        captured,
        kind: input.kind,
        res: { preferences, suggestion: undefined },
        targetSuggestionId: undefined,
      };
    },
    onMutate: () => {
      const captured = startScopedAction("proactiveAction");
      setErrorScope(null);
      return { captured };
    },
    onSuccess: ({ captured, kind, res, targetSuggestionId }) => {
      if (!isScopeCurrent(captured)) return;
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) => {
          if (!current) return current;
          if (res.suggestion && targetSuggestionId) {
            return applySuggestionActionToOverviewCache(current, {
              action: kind === "opt_out" ? "dismiss" : "snooze",
              preferences: res.preferences,
              suggestion: res.suggestion,
              targetSuggestionId,
            });
          }
          return { ...current, preferences: res.preferences };
        },
      );
    },
    onError: (_error, _input, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      setErrorScope(context.captured.scopeKey);
    },
  });

  const suggestion =
    banner?.kind === "suggestion" ? banner.suggestion : undefined;
  const overview = overviewQuery.data;
  const preview = useMemo(() => {
    if (!suggestion || !overview) return null;
    const operations = supportedCrewOperations(suggestion.operations);
    const plan = evaluateEffectiveCrewPlan({
      existingGroups: overview.groups,
      existingScenarios: overview.scenarios,
      helpers: overview.helpers ?? [],
      helpersLoaded: true,
      operations,
      overridesByOperationId: {},
      selectedIds: new Set(operations.map((op) => op.operation_id)),
    });
    return formatSuggestionPreview(plan.items, t);
  }, [overview, suggestion, t]);

  if (!banner) return null;

  const isReview = banner.kind === "review";
  const pendingKind = actionMutation.isPending
    ? actionMutation.variables?.kind
    : undefined;
  const reviewCopy =
    banner.kind === "review"
      ? (() => {
          const template = t(
            reviewTemplateKindMessage(banner.revision.template_kind),
          );
          const appliedCount =
            banner.revision.applied_operation_ids?.length ?? 0;
          const afterTasks =
            banner.revision.review.after?.comparable_task_count ?? 0;
          return {
            detail:
              afterTasks > 0
                ? t(em.reviewDetailWithTasks, { count: afterTasks })
                : t(em.reviewDetailFallback),
            headline:
              appliedCount > 0
                ? t(em.reviewHeadline, { count: appliedCount, template })
                : t(em.reviewHeadlineFallback, { template }),
          };
        })()
      : null;

  return (
    <section
      aria-label={t(em.proactiveCardRegion)}
      className="mb-2 rounded-2xl border border-border bg-card px-3.5 py-3 text-xs shadow-sm"
      data-crew-suggestion-id={
        banner.kind === "suggestion" ? banner.suggestion.id : banner.revision.id
      }
      data-testid="crew-proactive-card"
      style={CREW_CARD_SURFACE_STYLE}
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div
            className="inline-flex items-center gap-1.5 font-semibold"
            style={CREW_JADE_TEXT_STYLE}
          >
            <Icon icon={SparklesIcon} size={13} />
            <span>{isReview ? t(em.reviewBadge) : t(em.proactiveBadge)}</span>
          </div>
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
            {preview?.title ?? reviewCopy?.headline}
          </p>
          <p className="leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            {preview?.description ?? reviewCopy?.detail}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 self-end sm:self-center">
          <Button
            data-testid="crew-proactive-open"
            disabled={actionMutation.isPending}
            onClick={() =>
              onOpenOrganizer(
                banner.kind === "suggestion"
                  ? {
                      entry: "proactive",
                      initialStep: "preview",
                      suggestionId: banner.suggestion.id,
                    }
                  : {
                      entry: "proactive",
                      initialStep: "review",
                      revisionId: banner.revision.id,
                    },
              )
            }
            size="compact"
            tone="primary"
          >
            {isReview ? t(em.reviewNow) : t(em.takeALook)}
          </Button>
          {banner.kind === "suggestion" ? (
            <Button
              data-testid="crew-proactive-snooze"
              disabled={actionMutation.isPending}
              loading={pendingKind === "snooze"}
              onClick={() =>
                actionMutation.mutate({
                  kind: "snooze",
                  suggestionId: banner.suggestion.id,
                })
              }
              size="compact"
              tone="secondary"
            >
              {pendingKind === "snooze" ? t(em.snoozing) : t(em.notNow)}
            </Button>
          ) : null}
          <Button
            data-testid="crew-proactive-optout"
            disabled={actionMutation.isPending}
            loading={pendingKind === "opt_out"}
            onClick={() =>
              actionMutation.mutate({
                kind: "opt_out",
                suggestionId:
                  banner.kind === "suggestion"
                    ? banner.suggestion.id
                    : undefined,
              })
            }
            size="compact"
            tone="ghost"
          >
            {pendingKind === "opt_out"
              ? t(em.optingOut)
              : t(em.dontSuggestAgain)}
          </Button>
        </div>
      </div>

      {showError ? (
        <p
          className="mt-2 text-(--app-status-danger-text)"
          data-testid="crew-proactive-error"
          role="alert"
        >
          {t(em.preferenceActionFailed)}
        </p>
      ) : null}
    </section>
  );
}
