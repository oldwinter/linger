import {
  Cancel01Icon,
  PlayIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  agentLookAroundConfigQueryKey,
  agentLookAroundSuggestionsQueryKey,
} from "@/features/look-around/agent-look-around-section";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";

const MAX_UP_NEXT_VISIBLE = 3;

interface AgentTaskUpNextSectionProps {
  agentActorId: string;
  onPromoted?: (workItemId: string) => void;
  tenantId: string;
}

/**
 * Compact Up Next (Look Around suggestions) section positioned below Automations.
 * Renders up to 3 open suggestions with 1-click Start (promote to Work Item)
 * and Dismiss actions, plus a subtle Look now trigger when Look Around is enabled.
 */
export function AgentTaskUpNextSection({
  agentActorId,
  onPromoted,
  tenantId,
}: AgentTaskUpNextSectionProps) {
  const { t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  const configKey = agentLookAroundConfigQueryKey(tenantId, agentActorId);
  const suggestionsKey = agentLookAroundSuggestionsQueryKey(
    tenantId,
    agentActorId,
    "open",
  );

  const configQuery = useQuery({
    enabled: Boolean(agentActorId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/look-around", {
          params: { path: { agentId: agentActorId, tenantId } },
        }),
      ),
    queryKey: configKey,
    retry: false,
  });

  const suggestionsQuery = useQuery({
    enabled: Boolean(agentActorId),
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
          {
            params: {
              path: { agentId: agentActorId, tenantId },
              query: { status: "open" },
            },
          },
        ),
      ),
    queryKey: suggestionsKey,
    retry: false,
  });

  const triggerLookNow = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
          {
            params: { path: { agentId: agentActorId, tenantId } },
          },
        ),
      ),
    onSuccess: async (receipt) => {
      queryClient.setQueryData(configKey, receipt.config);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: configKey }),
        queryClient.invalidateQueries({
          queryKey: ["agent-look-around-suggestions", tenantId, agentActorId],
        }),
      ]);
    },
  });

  const promoteSuggestion = useMutation({
    mutationFn: async (suggestionId: string) => {
      setBusyId(suggestionId);
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
          {
            params: {
              path: { agentId: agentActorId, suggestionId, tenantId },
            },
          },
        ),
      );
    },
    onSettled: () => setBusyId(null),
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["agent-look-around-suggestions", tenantId, agentActorId],
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        }),
      ]);
      if (result.work_item_id) {
        onPromoted?.(result.work_item_id);
      }
    },
  });

  const dismissSuggestion = useMutation({
    mutationFn: async (suggestionId: string) => {
      setBusyId(suggestionId);
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
          {
            params: {
              path: { agentId: agentActorId, suggestionId, tenantId },
            },
          },
        ),
      );
    },
    onSettled: () => setBusyId(null),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["agent-look-around-suggestions", tenantId, agentActorId],
      });
    },
  });

  const openSuggestions = (suggestionsQuery.data?.items ?? []).filter(
    (item) => item.status === "open",
  );
  const visibleSuggestions = openSuggestions.slice(0, MAX_UP_NEXT_VISIBLE);
  const config = configQuery.data;
  const lookAroundEnabled = Boolean(config?.enabled);
  const isLooking =
    triggerLookNow.isPending ||
    config?.last_status === "running" ||
    config?.last_status === "queued";

  // Keep the sidebar ultra-clean: only show Up Next when there are suggestions
  // or when Look Around is actively looking.
  if (visibleSuggestions.length === 0 && !isLooking) {
    return null;
  }

  return (
    <section
      aria-label={t(m.upNextHeading)}
      className="flex flex-col gap-1"
      data-testid="agent-task-up-next-section"
    >
      <div className="flex h-7 min-w-0 items-center justify-between gap-2 px-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t(m.upNextHeading)}
        </h3>
        {lookAroundEnabled ? (
          <button
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            disabled={isLooking}
            onClick={() => triggerLookNow.mutate()}
            type="button"
          >
            <Icon
              className={cn(isLooking && "motion-safe:animate-spin")}
              icon={RefreshIcon}
              size={11}
            />
            <span>{t(isLooking ? m.upNextLooking : m.upNextLookNow)}</span>
          </button>
        ) : null}
      </div>

      <div className="flex flex-col gap-1">
        {visibleSuggestions.map((suggestion) => {
          const isBusy = busyId === suggestion.id;
          return (
            <div
              className="group/suggestion flex flex-col gap-1.5 rounded-lg border border-border/60 bg-card/50 px-2.5 py-2 transition-colors hover:bg-accent/60"
              data-testid={`up-next-suggestion-${suggestion.id}`}
              key={suggestion.id}
            >
              <div className="min-w-0">
                <p className="truncate text-[13px] leading-5 font-medium text-foreground">
                  {suggestion.title}
                </p>
                {suggestion.summary ? (
                  <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-muted-foreground">
                    {suggestion.summary}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2 text-[11px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  data-voice-risk="never"
                  disabled={isBusy}
                  onClick={() => promoteSuggestion.mutate(suggestion.id)}
                  type="button"
                >
                  <Icon icon={PlayIcon} size={10} />
                  <span>{t(m.upNextStart)}</span>
                </button>
                <button
                  aria-label={`${t(m.upNextDismiss)} ${suggestion.title}`}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground disabled:opacity-50"
                  data-voice-risk="never"
                  disabled={isBusy}
                  onClick={() => dismissSuggestion.mutate(suggestion.id)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={11} />
                  <span>{t(m.upNextDismiss)}</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
