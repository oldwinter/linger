import {
  ArrowUpRight01Icon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { resolveHelperProfile } from "@/features/helpers/profile";
import { agentLookAroundConfigQueryKey } from "../look-around/agent-look-around-section";
import { agentLookAroundMessages as lm } from "@/features/look-around/agent-look-around.messages";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { openPanelTabAndReveal } from "@/features/rooms/task-sidebar/panel-tab-store";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { actionTargets, safeTargetName } from "./automation-targets";
import { automationTargetMessages as am } from "./automation-targets.messages";
import { routinesHubMessages as m } from "./routines-page.messages";
import { RoutineSwitchTrack } from "./routines-shared";

type LookAroundConfig = components["schemas"]["AgentLookAroundConfig"];

const FOCUS_MAX_LEN = 1000;

function formatCadencePresetLabel(
  preset: string | null | undefined,
  t: Translate,
): string {
  switch (preset) {
    case "weekdays_4h":
      return t(lm.presetWeekdays4h);
    case "daily":
      return t(lm.presetDaily);
    case "custom_hours":
      return t(lm.presetCustomHours);
    default: {
      const normalized = typeof preset === "string" ? preset.trim() : "";
      return normalized
        ? t(m.unknownModeValue, { value: normalized })
        : t(m.cadenceUnknown);
    }
  }
}

export default function AutomationsLookAroundTab({
  agents,
  rooms,
  tenantId,
}: {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identityQuery.data?.account.id;
  const currentActorId = identityQuery.data?.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;

  const activeAgents = agents.filter(
    (agent) => agent.actor?.id && !resolveHelperProfile({ agent }).archived,
  );
  const targets = actionTargets(
    activeAgents.map(({ actor, created_by }) => {
      const creator = safeTargetName(created_by?.display_name, created_by?.id);
      return {
        id: actor.id,
        name:
          safeTargetName(actorDisplayName(actor, t), actor.id) ||
          t(am.unnamedHelper),
        context: creator ? t(am.creator, { name: creator }) : "",
      };
    }),
    t,
  );

  const directRoomByAgentId = new Map<string, TeamHubRoomListItem>();
  for (const room of rooms) {
    if (room.kind === "direct" && room.direct_peer?.id && !room.archived_at) {
      directRoomByAgentId.set(room.direct_peer.id, room);
    }
  }

  return (
    <section
      aria-label={t(m.sectionLookAround)}
      className="flex flex-col gap-4"
      data-testid="automations-look-around-tab"
    >
      <p className="text-xs leading-5 text-muted-foreground">
        {t(m.lookAroundTabSubtitle)}
      </p>

      {activeAgents.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
          <span className="flex size-10 items-center justify-center rounded-lg border border-border bg-muted text-muted-foreground">
            <Icon icon={Search01Icon} size={16} />
          </span>
          <p className="text-xs text-muted-foreground">
            {t(m.lookAroundEmptyAgents)}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {activeAgents.map((agent) => {
            const canEdit =
              Boolean(currentActorId) &&
              agent.created_by?.id === currentActorId;
            return (
              <AgentLookAroundFocusCard
                accountId={accountId}
                actionTarget={targets.get(agent.actor.id)!}
                agent={agent}
                canEdit={canEdit}
                directRoomId={directRoomByAgentId.get(agent.actor.id)?.id}
                key={agent.actor.id}
                tenantId={tenantId}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}

function AgentLookAroundFocusCard({
  accountId,
  actionTarget,
  agent,
  canEdit,
  directRoomId,
  tenantId,
}: {
  readonly accountId?: string;
  readonly actionTarget: string;
  readonly agent: TeamHubTenantAgent;
  readonly canEdit: boolean;
  readonly directRoomId?: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const agentId = agent.actor.id;
  const displayName = actorDisplayName(agent.actor, t);
  const focusFieldId = useId();
  const focusErrorId = useId();
  const configKey = agentLookAroundConfigQueryKey(tenantId, agentId);
  const [focusDraft, setFocusDraft] = useState<string | null>(null);
  const updatingRef = useRef(false);
  const runningRef = useRef(false);

  const configQuery = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/look-around", {
          params: { path: { agentId, tenantId } },
        }),
      ),
    queryKey: configKey,
    retry: false,
    staleTime: 15_000,
  });

  const config: LookAroundConfig | undefined = configQuery.data;
  const actionLabel = (action: string) =>
    t(am.action, { action, target: actionTarget });
  const toggleAction = t(config?.enabled ? am.pauseSweeps : lm.toggleLabel);
  const currentFocus = focusDraft ?? config?.focus_prompt ?? "";
  const savedFocus = config?.focus_prompt ?? "";
  const trimmedFocus = currentFocus.trim();
  const isDirty = focusDraft !== null && trimmedFocus !== savedFocus.trim();
  const charCount = [...currentFocus].length;
  const trimmedCharCount = [...trimmedFocus].length;
  const isFocusTooLong = trimmedCharCount > FOCUS_MAX_LEN;

  const updateMutation = useMutation({
    mutationFn: ({
      body,
    }: {
      body: components["schemas"]["AgentLookAroundConfigUpdateRequest"];
      kind: "focus" | "toggle";
      submittedDraft?: string;
    }) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
          {
            body,
            params: { path: { agentId, tenantId } },
          },
        ),
      ),
    onError: (err) => {
      showToast({
        message:
          err instanceof Error && err.message ? err.message : t(lm.saveError),
        tone: "danger",
      });
    },
    onSettled: () => {
      updatingRef.current = false;
    },
    onSuccess: async (updated, variables) => {
      queryClient.setQueryData(configKey, updated);
      if (variables.kind === "focus") {
        // Only clear the draft if the user has not typed newer input while saving.
        setFocusDraft((current) =>
          current === variables.submittedDraft ? null : current,
        );
        showToast({ message: t(m.lookAroundFocusSaved), tone: "success" });
      } else {
        showToast({
          message: t(
            updated.enabled
              ? m.lookAroundEnabledToast
              : m.lookAroundPausedToast,
          ),
          tone: "neutral",
        });
      }
      await queryClient.invalidateQueries({ queryKey: configKey });
    },
  });

  const runNowMutation = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
          {
            params: { path: { agentId, tenantId } },
          },
        ),
      ),
    onError: (err) => {
      showToast({
        message:
          err instanceof Error && err.message ? err.message : t(lm.runFailed),
        tone: "danger",
      });
    },
    onSettled: () => {
      runningRef.current = false;
    },
    onSuccess: async (receipt) => {
      if (receipt.config) {
        queryClient.setQueryData(configKey, receipt.config);
      }
      showToast({ message: t(lm.runDispatched), tone: "neutral" });
      await queryClient.invalidateQueries({ queryKey: configKey });
    },
  });

  const agentHref = directRoomId
    ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(directRoomId)}/chat`
    : undefined;

  return (
    <article
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-town-sm"
      data-testid={`automations-look-around-card-${agentId}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 grow basis-64 items-center gap-2.5">
          <ActorAvatar
            actorId={agent.actor.id}
            kind={agent.actor.kind}
            name={displayName}
            size="sm"
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <h3
                className="min-w-0 truncate text-sm font-medium text-foreground"
                title={displayName}
              >
                {displayName}
              </h3>
              {config ? (
                <span className="shrink-0">
                  <StatusPill tone={config.enabled ? "success" : "neutral"}>
                    {config.enabled
                      ? t(m.lookAroundEnabledBadge)
                      : t(m.lookAroundDisabledBadge)}
                  </StatusPill>
                </span>
              ) : null}
            </div>
            {config ? (
              <p className="truncate text-[11px] text-muted-foreground">
                {formatCadencePresetLabel(config.cadence_preset, t)}
              </p>
            ) : null}
          </div>
        </div>

        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
          {canEdit && config ? (
            <button
              aria-checked={config.enabled}
              aria-label={actionLabel(toggleAction)}
              className="group relative inline-flex h-7 min-w-9 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              data-testid={`automations-look-around-toggle-${agentId}`}
              disabled={updateMutation.isPending}
              onClick={() => {
                if (
                  !canEdit ||
                  updatingRef.current ||
                  updateMutation.isPending
                ) {
                  return;
                }
                updatingRef.current = true;
                updateMutation.mutate({
                  body: { enabled: !config.enabled },
                  kind: "toggle",
                });
              }}
              role="switch"
              title={toggleAction}
              type="button"
            >
              <RoutineSwitchTrack enabled={config.enabled} />
            </button>
          ) : null}
          {canEdit ? (
            <Button
              aria-label={actionLabel(t(lm.runNow))}
              disabled={
                configQuery.isLoading ||
                runNowMutation.isPending ||
                config?.last_status === "running"
              }
              loading={runNowMutation.isPending}
              onClick={() => {
                if (
                  !canEdit ||
                  runningRef.current ||
                  runNowMutation.isPending
                ) {
                  return;
                }
                runningRef.current = true;
                runNowMutation.mutate();
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={12} />
              <span>{t(lm.runNow)}</span>
            </Button>
          ) : null}
          {agentHref ? (
            <Link
              aria-label={actionLabel(t(m.lookAroundOpenAgentSettings))}
              className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                if (!accountId || !directRoomId) return;
                openPanelTabAndReveal(
                  { accountId, roomId: directRoomId, tenantId },
                  {
                    actorId: agentId,
                    agentInfoTab: "look-around",
                    kind: "agentInfo",
                    title: agent.actor.display_name,
                  },
                );
              }}
              to={agentHref}
            >
              <span>{t(m.lookAroundOpenAgentSettings)}</span>
              <Icon icon={ArrowUpRight01Icon} size={12} />
            </Link>
          ) : null}
        </div>
      </div>

      {!canEdit ? (
        <p
          className="rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] leading-4 text-muted-foreground"
          data-testid={`automations-look-around-readonly-${agentId}`}
        >
          {t(lm.ownerOnlyHint)}
        </p>
      ) : null}

      {configQuery.isLoading ? (
        <Skeleton className="h-20 w-full rounded-lg" />
      ) : configQuery.isError ? (
        <p className="text-xs text-muted-foreground">{t(lm.loadError)}</p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1 text-xs">
            <div className="flex items-center justify-between gap-2">
              <label
                className="font-medium text-foreground"
                htmlFor={focusFieldId}
              >
                {t(m.lookAroundFocusLabel)}
              </label>
              <span
                className={
                  isFocusTooLong
                    ? "tabular-nums text-[11px] font-medium text-destructive"
                    : "tabular-nums text-[11px] text-muted-foreground"
                }
                data-testid={`automations-look-around-counter-${agentId}`}
              >
                {charCount} / {FOCUS_MAX_LEN}
              </span>
            </div>
            <textarea
              aria-describedby={isFocusTooLong ? focusErrorId : undefined}
              aria-invalid={isFocusTooLong ? true : undefined}
              aria-label={actionLabel(t(m.lookAroundFocusLabel))}
              className={`min-h-16 w-full rounded-md border bg-background px-2.5 py-1.5 text-xs leading-relaxed text-foreground placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                isFocusTooLong
                  ? "border-destructive focus:border-destructive"
                  : "border-input focus:border-foreground"
              }`}
              data-testid={`automations-look-around-focus-${agentId}`}
              disabled={!canEdit}
              id={focusFieldId}
              onChange={(event) => {
                if (!canEdit) return;
                setFocusDraft(event.target.value);
              }}
              placeholder={t(m.lookAroundFocusPlaceholder)}
              value={currentFocus}
            />
            {isFocusTooLong ? (
              <p
                className="text-[11px] text-destructive"
                id={focusErrorId}
                role="alert"
              >
                {t(lm.focusPromptTooLongError)}
              </p>
            ) : null}
          </div>
          {canEdit ? (
            <div className="flex justify-end">
              <Button
                aria-label={actionLabel(t(m.lookAroundSaveFocus))}
                disabled={
                  !isDirty || isFocusTooLong || updateMutation.isPending
                }
                loading={updateMutation.isPending}
                onClick={() => {
                  if (
                    !canEdit ||
                    isFocusTooLong ||
                    updatingRef.current ||
                    updateMutation.isPending
                  ) {
                    return;
                  }
                  updatingRef.current = true;
                  const submittedDraft = currentFocus;
                  const submittedTrimmed = submittedDraft.trim();
                  updateMutation.mutate({
                    body: submittedTrimmed
                      ? { focus_prompt: submittedTrimmed }
                      : { clear_focus_prompt: true },
                    kind: "focus",
                    submittedDraft,
                  });
                }}
                size="compact"
                tone="primary"
                type="button"
              >
                {t(m.lookAroundSaveFocus)}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </article>
  );
}
