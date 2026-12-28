import { useQuery } from "@tanstack/react-query";

import { tenantExternalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubExternalConnection,
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import { tenantAgentsQueryOptions } from "../bootstrap-queries";
import {
  channelDisplayName,
  normalizeChannelProvider,
} from "../side-chat/another-me-channels-lingerx/channel-registry";
import {
  IM_CHANNELS_QUERY_KEY,
  type IMChannelBinding,
} from "../side-chat/another-me-channels-lingerx/use-channel-runtime-status";
import type { RoutineDraft } from "./routine-cadence";
import { routinesMessages } from "./routines.messages";
import {
  containsRedactedSentinel,
  type EventRuleSourceKey,
  getEventSourceSpec,
  isSourceConnected,
  normalizeExternalResultsTarget,
  sanitizeWebhookDisplayName,
} from "./routine-event-rules";
import { preflightCopy } from "./routine-preflight-copy";

export interface WebhookOption {
  readonly id: string;
  readonly safeName: string | null;
  readonly adapter: string;
  readonly enabled: boolean;
}

export function routineSources(draft: RoutineDraft) {
  const sources = new Set<EventRuleSourceKey>();
  if (draft.mode === "event_listener") {
    for (const rule of draft.eventRules) sources.add(rule.source);
  } else if (draft.mode === "watch_pr") sources.add("github");
  else if (draft.mode === "once_wait") {
    const spec = getEventSourceSpec(draft.waitEventSource);
    if (spec) sources.add(spec.source);
  }
  if (draft.resultsToMode === "linear_issue" && draft.mode !== "watch_pr")
    sources.add("linear");
  return [...sources];
}

export function useRoutinePreflight(
  client: TeamHubClient,
  tenantId: string,
  actorId: string,
  draft: RoutineDraft,
) {
  const { language, t } = useTranslation();
  const copy = preflightCopy(language);
  const sources = routineSources(draft);
  const channelSource =
    draft.mode === "once_wait" && draft.waitEventSource === "channel"
      ? normalizeChannelProvider(
          draft.waitEventKey.trim().replace(/^channel:/u, ""),
        )
      : null;
  const delivery =
    draft.mode !== "watch_pr" && draft.resultsToMode === "external_channel"
      ? normalizeExternalResultsTarget(
          "external_channel",
          draft.resultsToTarget,
        )?.display.split(":")
      : undefined;
  const bindingId = delivery?.[0];
  const needsBindings = Boolean(
    bindingId && delivery?.length === 2 && tenantId && actorId,
  );
  const needsChannels = Boolean(channelSource || (bindingId && !needsBindings));
  const needsApps =
    sources.some((source) => source !== "webhook") ||
    needsBindings ||
    channelSource === "slack";
  const needsWebhooks = sources.includes("webhook");
  const needsAgent = Boolean(actorId);
  const needsComputer =
    needsAgent ||
    Boolean(
      draft.mode !== "event_listener" &&
      draft.mode !== "watch_pr" &&
      draft.precheckCommand.trim(),
    );
  const live = {
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: "always" as const,
  };
  const connections = useQuery({
    ...tenantExternalConnectionsQueryOptions(client, tenantId),
    ...live,
    enabled: needsApps || draft.mode === "event_listener",
  });
  const agents = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    ...live,
    enabled: needsAgent && Boolean(tenantId),
  });
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    ...live,
    enabled: needsComputer && Boolean(tenantId),
  });
  const channels = useQuery({
    ...live,
    enabled: needsChannels,
    queryKey: IM_CHANNELS_QUERY_KEY,
    queryFn: () => teamHubData(client.api.GET("/v0/channels")),
  });
  const bindings = useQuery({
    ...live,
    enabled: needsBindings,
    queryKey: ["agent-external-channel-bindings", tenantId, actorId],
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
          {
            params: { path: { tenantId, agentId: actorId } },
          },
        ),
      ),
  });
  const webhooks = useQuery({
    ...live,
    enabled: needsWebhooks && Boolean(tenantId),
    queryKey: ["teamhub", tenantId, "webhooks", "routine-trigger-options"],
    queryFn: async () => {
      const res = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/webhooks", {
          params: { path: { tenantId }, query: { limit: 100 } },
        }),
      );
      return res.items.map(
        (item): WebhookOption => ({
          id: item.id,
          safeName: sanitizeWebhookDisplayName(item.name),
          adapter: item.adapter,
          enabled: item.enabled,
        }),
      );
    },
  });

  function evaluate(
    apps: TeamHubExternalConnection[] | undefined,
    hooks: WebhookOption[] | undefined,
    directory: TeamHubTenantAgent[] | undefined,
    inventory: TeamHubLocalComputerPage["items"] | undefined,
    im: IMChannelBinding[] | undefined,
    agentBindings: { id: string; enabled: boolean }[] | undefined,
  ) {
    const missingApps = [];
    const connected = (binding: IMChannelBinding) =>
      binding.enabled && binding.runtime_status === "connected";
    if (
      channelSource &&
      !im?.some((item) => item.provider === channelSource && connected(item)) &&
      !(
        channelSource === "slack" &&
        apps &&
        isSourceConnected("slack", apps, 0)
      )
    ) {
      missingApps.push({
        name: channelDisplayName(channelSource, t),
        reason: im ? copy.disconnected : copy.unavailable,
      });
    }
    if (bindingId) {
      const binding = im?.find((item) => item.id === bindingId);
      const ready = needsBindings
        ? agentBindings?.some(
            (item) => item.id === bindingId && item.enabled,
          ) ||
          apps?.some(
            (item) =>
              item.id === bindingId &&
              item.provider === "slack" &&
              item.status === "active",
          )
        : binding && connected(binding);
      if (!ready)
        missingApps.push({
          name: channelDisplayName(
            binding?.provider,
            t,
            t(routinesMessages.eventSourceChannel),
          ),
          reason:
            binding?.runtime_status === "auth_expired"
              ? copy.authorization
              : copy.disconnected,
        });
    }
    for (const source of sources) {
      const spec = getEventSourceSpec(source);
      if (!spec) continue;
      const name = t(spec.label);
      if (source === "webhook") {
        const targets =
          draft.mode === "event_listener"
            ? draft.eventRules
                .filter((rule) => rule.source === source)
                .map((rule) => rule.webhook_id)
                .filter((id) => !containsRedactedSentinel(id))
            : [undefined];
        if (
          targets.length &&
          (!hooks ||
            targets.some(
              (id) =>
                !hooks.some((hook) => hook.enabled && (!id || id === hook.id)),
            ))
        ) {
          missingApps.push({
            name,
            reason: hooks ? copy.disconnected : copy.unavailable,
          });
        }
        continue;
      }
      const target =
        source === "linear" && draft.resultsToMode === "linear_issue"
          ? normalizeExternalResultsTarget(
              "linear_issue",
              draft.resultsToTarget,
            )?.display.split(":")
          : undefined;
      const matches =
        target?.length === 2
          ? apps?.filter((item) => item.id === target[0])
          : apps;
      if (matches && isSourceConnected(source, matches, 0)) continue;
      const configured = matches?.some((item) =>
        spec.connectionProviders.includes(item.provider),
      );
      missingApps.push({
        name,
        reason: !apps
          ? copy.unavailable
          : configured
            ? copy.authorization
            : copy.disconnected,
      });
    }
    const missingComputers = [];
    if (needsComputer) {
      const agent = directory?.find(
        (entry) =>
          entry.actor.id === actorId &&
          entry.actor.tenant_id === tenantId &&
          entry.status !== "archived",
      );
      const id = agent?.runtime?.placement?.computer_id;
      const computer = needsAgent
        ? inventory?.find((item) => id && item.computer_id === id)
        : (inventory?.find(
            (item) => item.status === "online" && !item.upgrade_required,
          ) ?? inventory?.[0]);
      const reason =
        !inventory || (needsAgent && !directory)
          ? copy.unavailable
          : !computer
            ? copy.missing
            : computer.upgrade_required
              ? copy.upgrade
              : computer.status !== "online"
                ? copy.offline
                : null;
      if (reason)
        missingComputers.push({
          name:
            computer?.display_name ||
            agent?.actor.display_name ||
            copy.computer,
          reason,
        });
    }
    return {
      missingApps,
      missingComputers,
      blocked: Boolean(missingApps.length || missingComputers.length),
    };
  }

  async function recheck() {
    const [apps, hooks, directory, inventory, im, agentBindings] =
      await Promise.all([
        needsApps ? connections.refetch() : undefined,
        needsWebhooks && tenantId ? webhooks.refetch() : undefined,
        needsAgent && tenantId ? agents.refetch() : undefined,
        needsComputer && tenantId ? computers.refetch() : undefined,
        needsChannels ? channels.refetch() : undefined,
        needsBindings ? bindings.refetch() : undefined,
      ]);
    return evaluate(
      apps?.isSuccess ? apps.data.connections : undefined,
      hooks?.isSuccess ? hooks.data : undefined,
      directory?.isSuccess ? directory.data.items : undefined,
      inventory?.isSuccess ? inventory.data.items : undefined,
      im?.isSuccess ? im.data.bindings : undefined,
      agentBindings?.isSuccess ? agentBindings.data.items : undefined,
    );
  }

  const checking =
    (needsApps && connections.isFetching) ||
    (needsChannels && channels.isFetching) ||
    (needsBindings && bindings.isFetching) ||
    (needsWebhooks && webhooks.isFetching) ||
    (needsAgent && agents.isFetching) ||
    (needsComputer && computers.isFetching);
  return {
    ...evaluate(
      connections.isSuccess ? connections.data.connections : undefined,
      webhooks.isSuccess ? webhooks.data : undefined,
      agents.isSuccess ? agents.data.items : undefined,
      computers.isSuccess ? computers.data.items : undefined,
      channels.isSuccess ? channels.data.bindings : undefined,
      bindings.isSuccess ? bindings.data.items : undefined,
    ),
    copy,
    checking,
    recheck,
    connections: connections.data?.connections ?? [],
    webhooks: webhooks.data ?? [],
  };
}
