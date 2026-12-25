import {
  ArrowRight01Icon,
  Cancel01Icon,
  PlayIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  type QueryClient,
  QueryClientContext,
  useMutation,
  useQueries,
  useQueryClient,
} from "@tanstack/react-query";
import { useContext, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import {
  agentLookAroundConfigQueryKey,
  agentLookAroundSuggestionsQueryKey,
} from "@/features/look-around/agent-look-around-section";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActorAvatar } from "../members/actor-avatar";
import { actionCenterMessages as m } from "./action-center.messages";
import type { LiveCenterAgentOption } from "./live-center-model";
import {
  dismissLookAroundSuggestion,
  LIVE_CENTER_SUGGESTION_MUTED_BTN,
  LIVE_CENTER_SUGGESTION_START_BTN,
  promoteLookAroundSuggestion,
  sidebarMessages as tm,
} from "./live-center-ui";
import type { PopoverSuggestionTarget } from "./popover-lingerx/activity-popover-types";
import { activityPopoverMessages as pm } from "./popover-lingerx/activity-popover.messages";

const MAX_SUGGESTION_AGENTS = 10;
export const MAX_COMPACT_SUGGESTIONS = 4;

export interface LiveCenterUpNextAgentOption extends LiveCenterAgentOption {
  /** Whether the signed-in user owns this Agent and can run, start, or dismiss Look Around items. Defaults to true when omitted. */
  canManage?: boolean;
}

interface AggregatedSuggestion {
  readonly agentActorId: string;
  readonly agentName: string;
  readonly canManage: boolean;
  readonly id: string;
  readonly summary?: string;
  readonly title: string;
}

/**
 * Cross-agent Up Next (Look Around) proactive suggestions stream.
 * Surfaces open suggestions across Agents with 1-click Start (promote to Work
 * Item and open inline) and Dismiss (30-day blacklist), plus a calm Look Now
 * trigger when at least one manageable Agent has Look Around enabled.
 */
export interface LiveCenterUpNextSectionProps {
  agentActorId: string | null;
  agentOptions: readonly LiveCenterUpNextAgentOption[];
  compact?: boolean;
  hasDraft?: (key: string) => boolean;
  hideWhenEmpty?: boolean;
  onPromoted?: (workItemId: string) => void;
  onSelectSuggestion?: (suggestion: PopoverSuggestionTarget) => void;
  onViewAll?: () => void;
  query: string;
  selectedTargetKey?: string | null;
  tenantId: string;
}

export function LiveCenterUpNextSection(props: LiveCenterUpNextSectionProps) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  if (
    !runtime ||
    !queryClient ||
    typeof runtime.client.api?.GET !== "function" ||
    !props.tenantId
  ) {
    return null;
  }
  return <LiveCenterUpNextSectionConnected {...props} />;
}

function suggestionKey(entry: AggregatedSuggestion): string {
  return `${entry.agentActorId}:${entry.id}`;
}

function safeTrim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function useLiveCenterUpNextData({
  agentActorId,
  agentOptions,
  query,
  queryClient: explicitQueryClient,
  tenantId,
}: {
  agentActorId: string | null;
  agentOptions: readonly LiveCenterUpNextAgentOption[];
  query: string;
  queryClient?: QueryClient;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const runtime = useOptionalTeamHubRuntime();
  const contextQueryClient = useContext(QueryClientContext);
  const resolvedQueryClient = explicitQueryClient ?? contextQueryClient;
  const canFetch = Boolean(
    runtime && typeof runtime.client.api?.GET === "function" && tenantId,
  );

  const targetAgents = useMemo(() => {
    const safeAgents = Array.isArray(agentOptions)
      ? agentOptions.filter(
          (agent): agent is LiveCenterUpNextAgentOption =>
            Boolean(agent) &&
            typeof agent.actorId === "string" &&
            agent.actorId.length > 0,
        )
      : [];
    const filtered = agentActorId
      ? safeAgents.filter((agent) => agent.actorId === agentActorId)
      : safeAgents;
    const prioritized = [...filtered].sort((left, right) => {
      const leftManageable = left.canManage !== false ? 0 : 1;
      const rightManageable = right.canManage !== false ? 0 : 1;
      return leftManageable - rightManageable;
    });
    return prioritized.slice(0, MAX_SUGGESTION_AGENTS);
  }, [agentActorId, agentOptions]);

  const configQueries = useQueries(
    {
      queries: targetAgents.map((agent) => ({
        enabled: canFetch && agent.canManage !== false,
        queryFn: () =>
          teamHubData(
            runtime!.client.api.GET(
              "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
              {
                params: { path: { agentId: agent.actorId, tenantId } },
              },
            ),
          ),
        queryKey: agentLookAroundConfigQueryKey(tenantId, agent.actorId),
        retry: false,
        staleTime: 60_000,
      })),
    },
    resolvedQueryClient,
  );

  const suggestionQueries = useQueries(
    {
      queries: targetAgents.map((agent) => ({
        enabled: canFetch,
        queryFn: () =>
          teamHubData(
            runtime!.client.api.GET(
              "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
              {
                params: {
                  path: { agentId: agent.actorId, tenantId },
                  query: { status: "open" },
                },
              },
            ),
          ),
        queryKey: agentLookAroundSuggestionsQueryKey(
          tenantId,
          agent.actorId,
          "open",
        ),
        retry: false,
        staleTime: 60_000,
      })),
    },
    resolvedQueryClient,
  );

  const enabledAgentIds = useMemo(() => {
    const ids: string[] = [];
    for (let index = 0; index < targetAgents.length; index += 1) {
      const agent = targetAgents[index]!;
      if (agent.canManage !== false && configQueries[index]?.data?.enabled) {
        ids.push(agent.actorId);
      }
    }
    return ids;
  }, [configQueries, targetAgents]);

  const anyLooking = targetAgents.some(
    (agent, index) =>
      agent.canManage !== false &&
      (configQueries[index]?.data?.last_status === "running" ||
        configQueries[index]?.data?.last_status === "queued"),
  );

  const isLoading = suggestionQueries.some(
    (entry) => entry.isLoading && !entry.data,
  );

  const suggestions = useMemo(() => {
    const q = safeTrim(query).toLowerCase();
    const list: AggregatedSuggestion[] = [];
    for (let index = 0; index < targetAgents.length; index += 1) {
      const agent = targetAgents[index]!;
      const rawItems = suggestionQueries[index]?.data?.items;
      const items = Array.isArray(rawItems) ? rawItems : [];
      const agentName = safeTrim(agent.displayName);
      for (const item of items) {
        if (!item || typeof item !== "object" || item.status !== "open") {
          continue;
        }
        const id = safeTrim(item.id);
        if (!id) continue;
        const summary = safeTrim(item.summary) || undefined;
        const title =
          safeTrim(item.title) || summary || t(m.untitledSuggestion);
        if (q) {
          const hay = [title, summary, agentName]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) continue;
        }
        list.push({
          agentActorId: agent.actorId,
          agentName,
          canManage: agent.canManage !== false,
          id,
          summary,
          title,
        });
      }
    }
    return list;
  }, [query, suggestionQueries, t, targetAgents]);

  return { anyLooking, enabledAgentIds, isLoading, suggestions };
}

function LiveCenterUpNextSectionConnected({
  agentActorId,
  agentOptions,
  compact = false,
  hasDraft,
  hideWhenEmpty = false,
  onPromoted,
  onSelectSuggestion,
  onViewAll,
  query,
  selectedTargetKey,
  tenantId,
}: LiveCenterUpNextSectionProps) {
  const { t } = useTranslation();
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const busyKeysRef = useRef<Set<string>>(new Set());
  const [lookingNow, setLookingNow] = useState(false);
  const lookingNowRef = useRef(false);

  const acquireSuggestionLock = (key: string): boolean => {
    if (!key || busyKeysRef.current.has(key)) return false;
    busyKeysRef.current.add(key);
    setBusyKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    return true;
  };

  const releaseSuggestionLock = (key: string): void => {
    if (!key || !busyKeysRef.current.delete(key)) return;
    setBusyKeys((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };

  const {
    anyLooking: serverLooking,
    enabledAgentIds,
    suggestions,
  } = useLiveCenterUpNextData({
    agentActorId,
    agentOptions,
    query,
    tenantId,
  });

  const promoteSuggestion = useMutation({
    mutationFn: async (entry: AggregatedSuggestion) => {
      if (!runtime) return null;
      return promoteLookAroundSuggestion(runtime.client, {
        agentId: entry.agentActorId,
        suggestionId: entry.id,
        tenantId,
      });
    },
    onError: (cause, entry) => {
      void queryClient.invalidateQueries({
        queryKey: [
          "agent-look-around-suggestions",
          tenantId,
          entry.agentActorId,
        ],
      });
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(m.upNextActionFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, entry) => {
      releaseSuggestionLock(suggestionKey(entry));
    },
    onSuccess: async (result, entry) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: [
            "agent-look-around-suggestions",
            tenantId,
            entry.agentActorId,
          ],
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        }),
      ]);
      if (result?.work_item_id) {
        onPromoted?.(result.work_item_id);
      }
    },
  });

  const dismissSuggestion = useMutation({
    mutationFn: async (entry: AggregatedSuggestion) => {
      if (!runtime) return null;
      return dismissLookAroundSuggestion(runtime.client, {
        agentId: entry.agentActorId,
        suggestionId: entry.id,
        tenantId,
      });
    },
    onError: (cause, entry) => {
      void queryClient.invalidateQueries({
        queryKey: [
          "agent-look-around-suggestions",
          tenantId,
          entry.agentActorId,
        ],
      });
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(m.upNextActionFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, entry) => {
      releaseSuggestionLock(suggestionKey(entry));
    },
    onSuccess: async (_result, entry) => {
      await queryClient.invalidateQueries({
        queryKey: [
          "agent-look-around-suggestions",
          tenantId,
          entry.agentActorId,
        ],
      });
    },
  });

  const handlePromote = (entry: AggregatedSuggestion) => {
    if (
      !entry.canManage ||
      !runtime ||
      !acquireSuggestionLock(suggestionKey(entry))
    ) {
      return;
    }
    promoteSuggestion.mutate(entry);
  };

  const handleDismiss = (entry: AggregatedSuggestion) => {
    if (
      !entry.canManage ||
      !runtime ||
      !acquireSuggestionLock(suggestionKey(entry))
    ) {
      return;
    }
    dismissSuggestion.mutate(entry);
  };

  const anyLooking = lookingNow || serverLooking;

  const handleLookNow = async () => {
    if (
      !runtime ||
      enabledAgentIds.length === 0 ||
      anyLooking ||
      lookingNowRef.current
    ) {
      return;
    }
    lookingNowRef.current = true;
    setLookingNow(true);
    try {
      const results = await Promise.allSettled(
        enabledAgentIds.slice(0, 4).map((id) =>
          teamHubData(
            runtime.client.api.POST(
              "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
              {
                params: { path: { agentId: id, tenantId } },
              },
            ),
          ),
        ),
      );
      const firstRejected = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (firstRejected) {
        const cause = firstRejected.reason;
        showToast({
          message:
            cause instanceof Error && cause.message
              ? cause.message
              : t(m.upNextLookFailed),
          tone: "danger",
        });
      }
      await Promise.all(
        enabledAgentIds.flatMap((id) => [
          queryClient.invalidateQueries({
            queryKey: agentLookAroundConfigQueryKey(tenantId, id),
          }),
          queryClient.invalidateQueries({
            queryKey: ["agent-look-around-suggestions", tenantId, id],
          }),
        ]),
      );
    } finally {
      lookingNowRef.current = false;
      setLookingNow(false);
    }
  };

  const isFiltered = Boolean(agentActorId || safeTrim(query));
  const visibleSuggestions = compact
    ? suggestions.slice(0, MAX_COMPACT_SUGGESTIONS)
    : suggestions;
  const remainingCount = Math.max(
    0,
    suggestions.length - visibleSuggestions.length,
  );

  if (
    (compact || hideWhenEmpty) &&
    visibleSuggestions.length === 0 &&
    !anyLooking
  ) {
    return null;
  }

  return (
    <section
      aria-label={t(tm.upNextHeading)}
      className="flex flex-col gap-1.5"
      data-testid="live-center-up-next-section"
    >
      <div className="flex h-7 items-center justify-between gap-2 px-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-xs font-medium text-muted-foreground">
            {t(tm.upNextHeading)}
          </h3>
          {suggestions.length > 0 ? (
            <span className="text-[11px] tabular-nums text-muted-foreground/80">
              {suggestions.length}
            </span>
          ) : null}
        </div>
        {enabledAgentIds.length > 0 ? (
          <button
            className={cn(LIVE_CENTER_SUGGESTION_MUTED_BTN, "px-1.5")}
            disabled={anyLooking}
            onClick={() => void handleLookNow()}
            type="button"
          >
            <Icon
              className={cn(anyLooking && "motion-safe:animate-spin")}
              icon={RefreshIcon}
              size={11}
            />
            <span>{t(anyLooking ? tm.upNextLooking : tm.upNextLookNow)}</span>
          </button>
        ) : null}
      </div>

      {visibleSuggestions.length === 0 ? (
        <p className="px-2 py-2 text-xs leading-5 text-muted-foreground">
          {anyLooking
            ? t(tm.upNextLooking)
            : t(isFiltered ? m.emptyFilteredTitle : m.upNextEmpty)}
        </p>
      ) : (
        <div className="flex flex-col gap-1.5" role="list">
          {visibleSuggestions.map((entry) => {
            const key = suggestionKey(entry);
            const isBusy = busyKeys.has(key);
            const targetKey = `suggestion:${key}`;
            const selected = selectedTargetKey === targetKey;
            const suggestionHasDraft = Boolean(hasDraft?.(targetKey));
            const cardBody = (
              <>
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <ActorAvatar
                    actorId={entry.agentActorId}
                    kind="agent"
                    name={entry.agentName}
                    showTitle={false}
                    size="micro"
                  />
                  <span className="truncate font-medium text-foreground/80">
                    {entry.agentName}
                  </span>
                  {suggestionHasDraft ? (
                    <span
                      className="ml-auto inline-flex shrink-0 items-center rounded-full border border-border/80 bg-app-surface-soft px-1.5 py-px text-[10px] leading-3.5 font-medium text-foreground/80"
                      data-testid="live-center-row-draft"
                    >
                      {t(pm.draftBadge)}
                    </span>
                  ) : null}
                </div>
                <div className="mt-1.5 min-w-0">
                  <p className="min-w-0 text-[13px] leading-5 font-medium text-foreground [overflow-wrap:anywhere]">
                    {entry.title}
                  </p>
                  {entry.summary ? (
                    <p className="mt-0.5 line-clamp-2 min-w-0 text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                      {entry.summary}
                    </p>
                  ) : null}
                </div>
              </>
            );
            return (
              <div
                className={cn(
                  "flex flex-col gap-2 rounded-xl border px-2.5 py-2.5 transition-colors",
                  selected
                    ? "border-border-hover bg-accent/65 ring-1 ring-inset ring-border-hover"
                    : "border-border/75 bg-card/70 hover:border-border-hover hover:bg-accent/40",
                )}
                data-popover-selected={selected ? "true" : undefined}
                data-testid={`live-center-suggestion-${entry.id}`}
                key={key}
                role="listitem"
              >
                {onSelectSuggestion ? (
                  <button
                    className="w-full min-w-0 rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    onClick={() =>
                      onSelectSuggestion({
                        ...entry,
                        kind: "suggestion",
                      })
                    }
                    type="button"
                  >
                    {cardBody}
                  </button>
                ) : (
                  cardBody
                )}
                {entry.canManage ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      className={LIVE_CENTER_SUGGESTION_START_BTN}
                      data-voice-risk="never"
                      disabled={isBusy}
                      onClick={() => handlePromote(entry)}
                      type="button"
                    >
                      <Icon icon={PlayIcon} size={10} />
                      <span>{t(tm.upNextStart)}</span>
                    </button>
                    <button
                      aria-label={`${t(tm.upNextDismiss)} ${entry.title}`}
                      className={LIVE_CENTER_SUGGESTION_MUTED_BTN}
                      data-voice-risk="never"
                      disabled={isBusy}
                      onClick={() => handleDismiss(entry)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={11} />
                      <span>{t(tm.upNextDismiss)}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
          {remainingCount > 0 && onViewAll ? (
            <button
              className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-testid="live-center-up-next-view-all"
              onClick={onViewAll}
              type="button"
            >
              <span className="truncate">
                {t(m.viewMoreItems, { count: remainingCount })}
              </span>
              <Icon className="shrink-0" icon={ArrowRight01Icon} size={12} />
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
