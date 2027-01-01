import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useQuery } from "@tanstack/react-query";

import { tenantExternalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { normalizeComputerTargets } from "@/features/teamhub/teamhub-agent-client";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubExternalConnection,
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import { tenantAgentsQueryOptions } from "../bootstrap-queries";
import { tenantAgentAvailabilityQueryOptions } from "../room-queries";
import {
  channelDisplayName,
  normalizeChannelProvider,
} from "../side-chat/another-me-channels-lingerx/channel-registry";
import {
  IM_CHANNELS_QUERY_KEY,
  type IMChannelBinding,
} from "../side-chat/another-me-channels-lingerx/use-channel-runtime-status";
import type { RoutineDraft } from "./routine-cadence";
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

type ExternalBinding = components["schemas"]["ExternalChannelBinding"];

// A nil slice is an empty list. A missing or malformed response cannot confirm readiness.
function listRows<Item>(value: Item[] | null | undefined): Item[] | undefined {
  if (value === null) return [];
  return Array.isArray(value) ? value.filter(isRecord) : undefined;
}

function successfulData<T>(query?: {
  isSuccess: boolean;
  data: T | null | undefined;
}) {
  return query?.isSuccess ? (query.data ?? undefined) : undefined;
}

function deliveryTarget(draft: RoutineDraft, editingWatchPr: boolean) {
  if (draft.mode === "watch_pr" && !editingWatchPr) return;
  const mode = draft.resultsToMode;
  if (mode !== "external_channel" && mode !== "linear_issue") return;
  const parts = normalizeExternalResultsTarget(
    mode,
    draft.resultsToTarget,
  )?.display.split(":");
  if (mode === "external_channel" && !parts) return;
  return {
    provider:
      mode === "linear_issue" ? ("linear" as const) : ("slack" as const),
    scope: parts?.length === 2 ? parts[0] : undefined,
    imId:
      mode === "external_channel" && parts?.length === 1 ? parts[0] : undefined,
  };
}

export function routineSources(draft: RoutineDraft, editingWatchPr = false) {
  const sources = new Set<EventRuleSourceKey>();
  if (draft.mode === "event_listener") {
    for (const rule of draft.eventRules) sources.add(rule.source);
  } else if (draft.mode === "watch_pr") sources.add("github");
  else if (draft.mode === "once_wait") {
    const spec = getEventSourceSpec(draft.waitEventSource);
    if (spec) sources.add(spec.source);
  }
  // A delivery binding can satisfy a destination, but cannot authorize its event trigger.
  return {
    triggers: [...sources],
    delivery: deliveryTarget(draft, editingWatchPr),
  };
}

export function useRoutinePreflight(
  client: TeamHubClient,
  tenantId: string,
  actorId: string,
  draft: RoutineDraft,
  editingWatchPr: boolean,
) {
  const { language, t } = useTranslation();
  const copy = preflightCopy(language);
  const { triggers: sources, delivery } = routineSources(draft, editingWatchPr);
  const channelSource =
    draft.mode === "once_wait" && draft.waitEventSource === "channel"
      ? normalizeChannelProvider(
          draft.waitEventKey.trim().replace(/^channel:/iu, ""),
        )
      : null;
  const needsBindings = Boolean(delivery && tenantId && actorId);
  const needsChannels = Boolean(channelSource || delivery?.imId);
  const needsApps =
    sources.some((source) => source !== "webhook") ||
    Boolean(delivery) ||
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
    select: (data) => listRows(data?.connections),
  });
  const agents = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    ...live,
    select: (data) => listRows(data?.items),
    enabled: needsAgent && Boolean(tenantId),
  });
  const availability = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    ...live,
    select: (data) => listRows(data?.items),
    enabled: needsAgent && Boolean(tenantId),
    refetchInterval: false,
  });
  const computers = useQuery({
    ...live,
    enabled: needsComputer && Boolean(tenantId),
    // The shared inventory client collapses a null body into an empty inventory.
    queryKey: [...localComputersQueryKey(tenantId), "routine-preflight"],
    queryFn: async ({ signal }) => {
      const page = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/local-computers", {
          params: { path: { tenantId } },
          signal,
        }),
      );
      const items = listRows(page?.items);
      return items ? normalizeComputerTargets(items) : null;
    },
  });
  const channels = useQuery({
    ...live,
    enabled: needsChannels,
    queryKey: IM_CHANNELS_QUERY_KEY,
    queryFn: () => teamHubData(client.api.GET("/v0/channels")),
    select: (data) => listRows(data?.bindings),
  });
  const bindings = useQuery({
    ...live,
    enabled: needsBindings,
    queryKey: ["agent-external-channel-bindings", tenantId, actorId],
    select: (data) => listRows(data?.items),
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
      const items = listRows(res?.items);
      if (!items) return null;
      return items.map(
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
    agentBindings: ExternalBinding[] | undefined,
    snapshots: TeamHubTenantAgentAvailabilitySnapshot[] | undefined,
  ) {
    const missingApps: { name: string; reason: string; channel?: boolean }[] =
      [];
    const connected = (binding: IMChannelBinding) =>
      binding.enabled && binding.runtime_status === "connected";
    if (channelSource) {
      const channels = im?.filter((item) => item.provider === channelSource);
      const slack = channelSource === "slack";
      const oauth = slack
        ? apps?.filter((item) => item.provider === "slack")
        : [];
      if (
        !channels?.some(connected) &&
        !oauth?.some((item) => item.status === "active")
      ) {
        missingApps.push({
          name: channelDisplayName(channelSource, t),
          channel: !slack,
          reason:
            !channels || !oauth
              ? copy.unavailable
              : oauth.length ||
                  channels.some(
                    (item) => item.runtime_status === "auth_expired",
                  )
                ? copy.authorization
                : copy.disconnected,
        });
      }
    }
    if (delivery) {
      const { provider, scope, imId } = delivery;
      const direct = imId ? im?.find((item) => item.id === imId) : undefined;
      const oauth = apps?.filter((item) => item.provider === provider);
      // OAuth responses omit workspace IDs. Honor explicit IDs and leave
      // workspace disambiguation and grant validation to TeamHub.
      const exact = scope
        ? oauth?.find((item) => item.id === scope)
        : undefined;
      const bindingReady =
        needsBindings &&
        agentBindings?.some(
          (item) =>
            item.provider === provider &&
            item.enabled &&
            (!scope ||
              item.id === scope ||
              item.workspace_id?.trim().toLowerCase() === scope.toLowerCase()),
        );
      const ready =
        (direct && connected(direct)) ||
        (exact
          ? exact.status === "active"
          : bindingReady || oauth?.some((item) => item.status === "active"));
      if (!ready) {
        const unavailable =
          !apps || (imId && !im) || (needsBindings && !agentBindings);
        const isChannel = Boolean(direct && direct.provider !== "slack");
        missingApps.push({
          name: direct
            ? channelDisplayName(direct.provider, t)
            : t(getEventSourceSpec(provider)!.label),
          channel: isChannel,
          reason: unavailable
            ? copy.unavailable
            : direct?.runtime_status === "auth_expired" ||
                (!isChannel && oauth?.length)
              ? copy.authorization
              : copy.disconnected,
        });
      }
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
      if (apps && isSourceConnected(source, apps, 0)) continue;
      const configured = apps?.some((item) =>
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
          entry.actor?.id === actorId &&
          entry.actor.tenant_id === tenantId &&
          entry.status !== "archived",
      );
      const id = agent?.runtime?.placement?.computer_id;
      const computer = needsAgent
        ? inventory?.find((item) => id && item.computer_id === id)
        : (inventory?.find(
            (item) => item.status === "online" && !item.upgrade_required,
          ) ?? inventory?.[0]);
      // Owned inventory omits computers sponsored by other Room members.
      const runtime = snapshots?.find(
        (item) => item.actor_id === actorId,
      )?.local_runtime_status;
      const placement =
        runtime && (!id || runtime.computer_id === id) ? runtime : undefined;
      const online =
        computer?.status === "online" ||
        placement?.computer_status === "online";
      const reason =
        computer?.upgrade_required ||
        placement?.error_code === "LOCAL_COMPUTER_UPGRADE_REQUIRED"
          ? copy.upgrade
          : online
            ? null
            : !inventory ||
                (needsAgent && (!directory || !snapshots)) ||
                placement?.computer_status === "unknown"
              ? copy.unavailable
              : computer || placement
                ? copy.offline
                : copy.missing;
      if (reason)
        missingComputers.push({
          name:
            computer?.display_name ||
            placement?.display_name ||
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
    const [apps, hooks, directory, inventory, im, agentBindings, snapshots] =
      await Promise.all([
        needsApps ? connections.refetch() : undefined,
        needsWebhooks && tenantId ? webhooks.refetch() : undefined,
        needsAgent && tenantId ? agents.refetch() : undefined,
        needsComputer && tenantId ? computers.refetch() : undefined,
        needsChannels ? channels.refetch() : undefined,
        needsBindings ? bindings.refetch() : undefined,
        needsAgent && tenantId ? availability.refetch() : undefined,
      ]);
    return evaluate(
      successfulData(apps),
      successfulData(hooks),
      successfulData(directory),
      successfulData(inventory),
      successfulData(im),
      successfulData(agentBindings),
      successfulData(snapshots),
    );
  }

  const checking =
    (needsApps && connections.isFetching) ||
    (needsChannels && channels.isFetching) ||
    (needsBindings && bindings.isFetching) ||
    (needsWebhooks && webhooks.isFetching) ||
    (needsAgent && (agents.isFetching || availability.isFetching)) ||
    (needsComputer && computers.isFetching);
  return {
    ...evaluate(
      successfulData(connections),
      successfulData(webhooks),
      successfulData(agents),
      successfulData(computers),
      successfulData(channels),
      successfulData(bindings),
      successfulData(availability),
    ),
    copy,
    checking,
    recheck,
    connections: connections.data ?? [],
    webhooks: webhooks.data ?? [],
  };
}
