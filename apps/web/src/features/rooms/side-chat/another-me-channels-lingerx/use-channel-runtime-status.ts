import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { useAirgap } from "@/features/airgap/airgap-context";
import {
  normalizeDesktopIMessageStatus,
  type DesktopIMessageStatus,
} from "@/features/local-computer/desktop-imessage";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Message } from "@/i18n/messages";

import { anotherMeChannelsMessages as m } from "./another-me-channels.messages";
import {
  KNOWN_CHANNEL_PROVIDERS,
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
  | "no_another_me"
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

function visualStatus(
  health: ChannelHealthState,
  reason: ChannelStatusReason,
  labelMessage: Message<string> | null,
  tooltipMessage: Message<string> | null,
  tone: ChannelStatusTone,
  showSidebarDot = false,
  isHistoricalDisconnected = false,
): ChannelVisualStatus {
  return {
    health,
    isHistoricalDisconnected,
    labelMessage,
    reason,
    showSidebarDot,
    tone,
    tooltipMessage,
  };
}

function issueStatus(
  health: "warning" | "danger",
  reason: ChannelStatusReason,
  labelMessage: Message<string>,
  tooltipMessage: Message<string>,
): ChannelVisualStatus {
  return visualStatus(
    health,
    reason,
    labelMessage,
    tooltipMessage,
    health,
    true,
  );
}

const UNKNOWN_STATUS = visualStatus(
  "unknown",
  "unknown",
  null,
  null,
  "neutral",
);
const CONNECTED_STATUS = visualStatus(
  "connected",
  "connected",
  m.statusConnected,
  null,
  "success",
);
const STARTING_STATUS = visualStatus(
  "starting",
  "starting",
  m.statusStarting,
  m.statusStarting,
  "info",
);
const DISCONNECTED_HISTORY_STATUS = visualStatus(
  "disconnected",
  "disconnected_history",
  m.statusDisconnectedHistory,
  m.tooltipDisconnectedHistory,
  "neutral",
  false,
  true,
);

const AIRGAP_PAUSED_STATUS = issueStatus(
  "warning",
  "airgap_paused",
  m.statusAirgapPaused,
  m.tooltipAirgapPaused,
);

export function resolveIMessageVisualStatus(
  status: DesktopIMessageStatus | undefined,
  airgapEnabled: boolean,
): ChannelVisualStatus {
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    return UNKNOWN_STATUS;
  }
  if (status.enabled !== true) return DISCONNECTED_HISTORY_STATUS;
  if (airgapEnabled) return AIRGAP_PAUSED_STATUS;
  const handles = Array.isArray(status.handles)
    ? status.handles.filter((item): item is string => typeof item === "string")
    : [];
  const hasPairing =
    typeof status.pairing === "object" &&
    status.pairing !== null &&
    !Array.isArray(status.pairing) &&
    typeof status.pairing.code === "string" &&
    status.pairing.code.length > 0;
  if (status.bridge === "signed_out" || status.iMessageSignedIn === "no") {
    return issueStatus(
      "danger",
      "signed_out",
      m.statusSignedOut,
      m.tooltipSignedOut,
    );
  }
  if (status.bridge === "error" || status.runtime === "failed") {
    return issueStatus("danger", "error", m.statusError, m.tooltipError);
  }
  if (status.bridge === "no_another_me") {
    return issueStatus(
      "warning",
      "no_another_me",
      m.statusNoAnotherMe,
      m.tooltipNoAnotherMe,
    );
  }
  if (status.bridge === "starting" || status.runtime === "installing") {
    return STARTING_STATUS;
  }
  if (hasPairing && handles.length === 0) {
    return issueStatus(
      "warning",
      "waiting_pairing",
      m.statusWaitingPairing,
      m.tooltipWaitingPairing,
    );
  }
  const permissionsGranted =
    status.runtime === "ready" &&
    status.fullDisk === "granted" &&
    status.messagesAutomation === "granted" &&
    status.iMessageSignedIn === "yes";
  if (
    status.bridge === "running" &&
    status.ready === true &&
    permissionsGranted &&
    handles.length > 0
  ) {
    return CONNECTED_STATUS;
  }
  return issueStatus(
    "warning",
    "needs_setup",
    m.statusNeedsSetup,
    m.tooltipNeedsSetup,
  );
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
    return resolveIMessageVisualStatus(desktopIMessage, airgapEnabled);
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
    return AIRGAP_PAUSED_STATUS;
  }

  if (binding.provider !== "wechat" && !binding.remote_user_id) {
    if (binding.runtime_status === "auth_expired") {
      return issueStatus(
        "danger",
        "auth_expired",
        m.statusAuthExpired,
        m.tooltipAuthExpired,
      );
    }
    if (binding.runtime_status === "error") {
      return issueStatus("danger", "error", m.statusError, m.tooltipError);
    }
    if (binding.pairing_locked) {
      return issueStatus(
        "danger",
        "pairing_locked",
        m.statusPairingLocked,
        m.tooltipPairingLocked,
      );
    }
    if (binding.pairing_active) {
      return issueStatus(
        "warning",
        "waiting_pairing",
        m.statusWaitingPairing,
        m.tooltipWaitingPairing,
      );
    }
    if (binding.pairing_expires_at) {
      return issueStatus(
        "warning",
        "pairing_expired",
        m.statusPairingExpired,
        m.tooltipPairingExpired,
      );
    }
    return issueStatus(
      "warning",
      "waiting_pairing",
      m.statusWaitingPairing,
      m.tooltipWaitingPairing,
    );
  }

  switch (binding.runtime_status) {
    case "connected":
      return CONNECTED_STATUS;
    case "starting":
      return STARTING_STATUS;
    case "cooldown":
      return issueStatus(
        "warning",
        "cooldown",
        m.statusCooldown,
        m.tooltipCooldown,
      );
    case "conflict":
      return issueStatus(
        "danger",
        "conflict",
        m.statusConflict,
        m.tooltipConflict,
      );
    case "auth_expired":
      return issueStatus(
        "danger",
        "auth_expired",
        m.statusAuthExpired,
        m.tooltipAuthExpired,
      );
    case "error":
    case "disconnected":
      // An enabled binding whose runtime dropped to "disconnected" is a live
      // connection issue, never a disabled historical channel.
      return issueStatus("danger", "error", m.statusError, m.tooltipError);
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
  const candidate: unknown = (
    window as { lingerDesktop?: { imessage?: unknown } }
  ).lingerDesktop?.imessage;
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate) &&
    typeof (candidate as Record<string, unknown>).getStatus === "function" &&
    typeof (candidate as Record<string, unknown>).onStatus === "function"
  ) {
    return candidate as DesktopIMessageBridgeApi;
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
  hasNetworkChannelRoom = true,
}: {
  readonly enabled: boolean;
  readonly hasIMessageRoom: boolean;
  readonly hasNetworkChannelRoom?: boolean;
}): {
  readonly byProvider: ReadonlyMap<KnownChannelProvider, ChannelVisualStatus>;
  readonly queryLoaded: boolean;
} {
  const { client } = useTeamHubRuntime();
  const airgap = useAirgap();
  const canQueryNetwork =
    enabled && hasNetworkChannelRoom && typeof client.api?.GET === "function";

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
    let epoch = 0;
    const applyPush = (next: unknown): void => {
      const normalized = normalizeDesktopIMessageStatus(next);
      if (!active || !normalized) return;
      epoch += 1;
      setDesktopIMessage(normalized);
    };
    const refresh = () => {
      const reqEpoch = ++epoch;
      try {
        void Promise.resolve(api.getStatus())
          .then((next) => {
            if (!active || epoch !== reqEpoch) return;
            const normalized = normalizeDesktopIMessageStatus(next);
            if (normalized) setDesktopIMessage(normalized);
          })
          .catch(() => undefined);
      } catch {
        // Fail closed when the preload bridge throws synchronously.
      }
    };
    refresh();
    let unsubscribe: unknown;
    try {
      unsubscribe = api.onStatus(applyPush);
    } catch {
      unsubscribe = undefined;
    }
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      if (typeof unsubscribe === "function") {
        try {
          unsubscribe();
        } catch {
          // Ignore disposer errors during unmount.
        }
      }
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

    for (const provider of KNOWN_CHANNEL_PROVIDERS) {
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
