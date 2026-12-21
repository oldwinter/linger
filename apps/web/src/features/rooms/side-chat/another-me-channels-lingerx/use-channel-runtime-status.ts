import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { useAirgap } from "@/features/airgap/airgap-context";
import type { DesktopIMessageStatus } from "@/features/local-computer/desktop-imessage";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Message } from "@/i18n/messages";

import { anotherMeChannelsMessages as m } from "./another-me-channels.messages";
import {
  normalizeChannelProvider,
  type KnownChannelProvider,
} from "./channel-registry";

export type IMChannelBinding = components["schemas"]["IMChannelBinding"];
export type IMChannelListResponse =
  components["schemas"]["IMChannelListResponse"];

/** Shared with Settings › Channels so sidebar and settings reuse one cache. */
export const IM_CHANNELS_QUERY_KEY = ["teamhub", "im-channels"] as const;

const SIDEBAR_CHANNELS_STALE_MS = 15_000;
const SIDEBAR_CHANNELS_POLL_MS = 30_000;

export type ChannelHealthState =
  | "connected"
  | "starting"
  | "warning"
  | "danger"
  | "disconnected"
  | "unknown";

export type ChannelStatusReason =
  | "connected"
  | "starting"
  | "airgap_paused"
  | "waiting_pairing"
  | "pairing_expired"
  | "pairing_locked"
  | "cooldown"
  | "auth_expired"
  | "conflict"
  | "error"
  | "disconnected_history"
  | "signed_out"
  | "needs_setup"
  | "unknown";

export type ChannelStatusTone =
  | "success"
  | "info"
  | "warning"
  | "danger"
  | "neutral";

export interface ChannelVisualStatus {
  readonly health: ChannelHealthState;
  readonly isHistoricalDisconnected: boolean;
  readonly labelMessage: Message<string> | null;
  readonly reason: ChannelStatusReason;
  readonly showSidebarDot: boolean;
  readonly tone: ChannelStatusTone;
  readonly tooltipMessage: Message<string> | null;
}

const UNKNOWN_STATUS: ChannelVisualStatus = {
  health: "unknown",
  isHistoricalDisconnected: false,
  labelMessage: null,
  reason: "unknown",
  showSidebarDot: false,
  tone: "neutral",
  tooltipMessage: null,
};

const CONNECTED_STATUS: ChannelVisualStatus = {
  health: "connected",
  isHistoricalDisconnected: false,
  labelMessage: m.statusConnected,
  reason: "connected",
  showSidebarDot: false,
  tone: "success",
  tooltipMessage: null,
};

const STARTING_STATUS: ChannelVisualStatus = {
  health: "starting",
  isHistoricalDisconnected: false,
  labelMessage: m.statusStarting,
  reason: "starting",
  showSidebarDot: false,
  tone: "info",
  tooltipMessage: m.statusStarting,
};

const DISCONNECTED_HISTORY_STATUS: ChannelVisualStatus = {
  health: "disconnected",
  isHistoricalDisconnected: true,
  labelMessage: m.statusDisconnectedHistory,
  reason: "disconnected_history",
  showSidebarDot: false,
  tone: "neutral",
  tooltipMessage: m.tooltipDisconnectedHistory,
};

function resolveIMessageVisualStatus(
  status: DesktopIMessageStatus | undefined,
): ChannelVisualStatus {
  if (!status) return UNKNOWN_STATUS;
  if (!status.enabled) return DISCONNECTED_HISTORY_STATUS;
  if (status.bridge === "running") return CONNECTED_STATUS;
  if (status.bridge === "starting" || status.runtime === "installing") {
    return STARTING_STATUS;
  }
  if (status.bridge === "signed_out" || status.iMessageSignedIn === "no") {
    return {
      health: "danger",
      isHistoricalDisconnected: false,
      labelMessage: m.statusSignedOut,
      reason: "signed_out",
      showSidebarDot: true,
      tone: "danger",
      tooltipMessage: m.tooltipSignedOut,
    };
  }
  if (status.bridge === "error" || status.runtime === "failed") {
    return {
      health: "danger",
      isHistoricalDisconnected: false,
      labelMessage: m.statusError,
      reason: "error",
      showSidebarDot: true,
      tone: "danger",
      tooltipMessage: m.tooltipError,
    };
  }
  if (status.pairing) {
    return {
      health: "warning",
      isHistoricalDisconnected: false,
      labelMessage: m.statusWaitingPairing,
      reason: "waiting_pairing",
      showSidebarDot: true,
      tone: "warning",
      tooltipMessage: m.tooltipWaitingPairing,
    };
  }
  if (!status.ready || status.handles.length === 0) {
    return {
      health: "warning",
      isHistoricalDisconnected: false,
      labelMessage: m.statusNeedsSetup,
      reason: "needs_setup",
      showSidebarDot: true,
      tone: "warning",
      tooltipMessage: m.tooltipNeedsSetup,
    };
  }
  return CONNECTED_STATUS;
}

export function resolveChannelVisualStatus({
  airgapEnabled = false,
  binding,
  channel,
  desktopIMessage,
  queryLoaded = false,
}: {
  readonly airgapEnabled?: boolean;
  readonly binding?: IMChannelBinding;
  readonly channel: string | null | undefined;
  readonly desktopIMessage?: DesktopIMessageStatus;
  readonly queryLoaded?: boolean;
}): ChannelVisualStatus {
  const provider = normalizeChannelProvider(channel);
  if (!provider) return UNKNOWN_STATUS;

  if (provider === "imessage") {
    return resolveIMessageVisualStatus(desktopIMessage);
  }

  if (!binding) {
    // Only mark as disconnected history once the server binding list has loaded,
    // preventing flash-of-gray on first paint or offline fetch failure.
    return queryLoaded ? DISCONNECTED_HISTORY_STATUS : UNKNOWN_STATUS;
  }

  if (!binding.enabled) {
    return DISCONNECTED_HISTORY_STATUS;
  }

  if (airgapEnabled || binding.runtime_error_code === "AIRGAP_BLOCKED") {
    return {
      health: "warning",
      isHistoricalDisconnected: false,
      labelMessage: m.statusAirgapPaused,
      reason: "airgap_paused",
      showSidebarDot: true,
      tone: "warning",
      tooltipMessage: m.tooltipAirgapPaused,
    };
  }

  if (binding.provider !== "wechat" && !binding.remote_user_id) {
    if (binding.runtime_status === "auth_expired") {
      return {
        health: "danger",
        isHistoricalDisconnected: false,
        labelMessage: m.statusAuthExpired,
        reason: "auth_expired",
        showSidebarDot: true,
        tone: "danger",
        tooltipMessage: m.tooltipAuthExpired,
      };
    }
    if (binding.runtime_status === "error") {
      return {
        health: "danger",
        isHistoricalDisconnected: false,
        labelMessage: m.statusError,
        reason: "error",
        showSidebarDot: true,
        tone: "danger",
        tooltipMessage: m.tooltipError,
      };
    }
    if (binding.pairing_locked) {
      return {
        health: "danger",
        isHistoricalDisconnected: false,
        labelMessage: m.statusPairingLocked,
        reason: "pairing_locked",
        showSidebarDot: true,
        tone: "danger",
        tooltipMessage: m.tooltipPairingLocked,
      };
    }
    if (binding.pairing_active) {
      return {
        health: "warning",
        isHistoricalDisconnected: false,
        labelMessage: m.statusWaitingPairing,
        reason: "waiting_pairing",
        showSidebarDot: true,
        tone: "warning",
        tooltipMessage: m.tooltipWaitingPairing,
      };
    }
    if (binding.pairing_expires_at) {
      return {
        health: "warning",
        isHistoricalDisconnected: false,
        labelMessage: m.statusPairingExpired,
        reason: "pairing_expired",
        showSidebarDot: true,
        tone: "warning",
        tooltipMessage: m.tooltipPairingExpired,
      };
    }
    return {
      health: "warning",
      isHistoricalDisconnected: false,
      labelMessage: m.statusWaitingPairing,
      reason: "waiting_pairing",
      showSidebarDot: true,
      tone: "warning",
      tooltipMessage: m.tooltipWaitingPairing,
    };
  }

  switch (binding.runtime_status) {
    case "connected":
      return CONNECTED_STATUS;
    case "starting":
      return STARTING_STATUS;
    case "cooldown":
      return {
        health: "warning",
        isHistoricalDisconnected: false,
        labelMessage: m.statusCooldown,
        reason: "cooldown",
        showSidebarDot: true,
        tone: "warning",
        tooltipMessage: m.tooltipCooldown,
      };
    case "conflict":
      return {
        health: "danger",
        isHistoricalDisconnected: false,
        labelMessage: m.statusConflict,
        reason: "conflict",
        showSidebarDot: true,
        tone: "danger",
        tooltipMessage: m.tooltipConflict,
      };
    case "auth_expired":
      return {
        health: "danger",
        isHistoricalDisconnected: false,
        labelMessage: m.statusAuthExpired,
        reason: "auth_expired",
        showSidebarDot: true,
        tone: "danger",
        tooltipMessage: m.tooltipAuthExpired,
      };
    case "error":
      return {
        health: "danger",
        isHistoricalDisconnected: false,
        labelMessage: m.statusError,
        reason: "error",
        showSidebarDot: true,
        tone: "danger",
        tooltipMessage: m.tooltipError,
      };
    case "disconnected":
      return DISCONNECTED_HISTORY_STATUS;
    default:
      return UNKNOWN_STATUS;
  }
}

interface DesktopIMessageBridgeApi {
  getStatus(): Promise<DesktopIMessageStatus>;
  onStatus(callback: (status: DesktopIMessageStatus) => void): () => void;
}

function readDesktopIMessageBridge(): DesktopIMessageBridgeApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { imessage?: DesktopIMessageBridgeApi } }
  ).lingerDesktop?.imessage;
  if (
    candidate &&
    typeof candidate.getStatus === "function" &&
    typeof candidate.onStatus === "function"
  ) {
    return candidate;
  }
  return undefined;
}

/**
 * Lightweight, non-blocking runtime status subscription for channel rooms.
 * Only fetches `/v0/channels` when enabled (at least one channel room exists
 * and the shell is not inert) and only subscribes to the local macOS iMessage
 * IPC bridge when an iMessage channel room is present.
 */
export function useChannelRuntimeStatusMap({
  enabled,
  hasIMessageRoom,
}: {
  readonly enabled: boolean;
  readonly hasIMessageRoom: boolean;
}): {
  readonly byProvider: ReadonlyMap<KnownChannelProvider, ChannelVisualStatus>;
  readonly queryLoaded: boolean;
} {
  const { client } = useTeamHubRuntime();
  const airgap = useAirgap();
  const canQueryNetwork = enabled && typeof client.api?.GET === "function";

  const channelsQuery = useQuery<IMChannelListResponse>({
    enabled: canQueryNetwork,
    queryFn: ({ signal }) =>
      teamHubData(client.api.GET("/v0/channels", { signal })),
    queryKey: IM_CHANNELS_QUERY_KEY,
    refetchInterval: SIDEBAR_CHANNELS_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
    staleTime: SIDEBAR_CHANNELS_STALE_MS,
  });

  const [desktopIMessage, setDesktopIMessage] =
    useState<DesktopIMessageStatus>();

  useEffect(() => {
    if (!enabled || !hasIMessageRoom) return;
    const api = readDesktopIMessageBridge();
    if (!api) return;
    let active = true;
    const refresh = () => {
      void api
        .getStatus()
        .then((next) => {
          if (active) setDesktopIMessage(next);
        })
        .catch(() => undefined);
    };
    refresh();
    const unsubscribe = api.onStatus((next) => {
      if (active) setDesktopIMessage(next);
    });
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, hasIMessageRoom]);

  const queryLoaded = channelsQuery.isSuccess;
  const bindings = channelsQuery.data?.bindings;

  const byProvider = useMemo(() => {
    const map = new Map<KnownChannelProvider, ChannelVisualStatus>();
    const bindingByProvider = new Map<KnownChannelProvider, IMChannelBinding>();
    if (Array.isArray(bindings)) {
      for (const binding of bindings) {
        const provider = normalizeChannelProvider(binding?.provider);
        if (provider && binding) {
          bindingByProvider.set(provider, binding);
        }
      }
    }

    const providers: readonly KnownChannelProvider[] = [
      "wechat",
      "imessage",
      "telegram",
      "discord",
      "feishu",
      "slack",
      "dingtalk",
      "matrix",
      "mattermost",
    ];
    for (const provider of providers) {
      map.set(
        provider,
        resolveChannelVisualStatus({
          airgapEnabled: airgap.enabled,
          binding: bindingByProvider.get(provider),
          channel: provider,
          desktopIMessage:
            provider === "imessage" ? desktopIMessage : undefined,
          queryLoaded,
        }),
      );
    }
    return map;
  }, [airgap.enabled, bindings, desktopIMessage, queryLoaded]);

  return { byProvider, queryLoaded };
}
