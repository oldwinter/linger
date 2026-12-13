import { useCallback, useEffect } from "react";

import { parseEnterpriseCustomRules } from "@/features/enterprise/enterprise-discovery";
import { isLocalClient } from "@/features/teamhub/network-observation";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import type {
  AirgapEnforcementStatus,
  AirgapSyncHandlers,
} from "./airgap-types";

export type { AirgapSyncHandlers };

interface DesktopAirgapStatePayload {
  readonly enabled: boolean;
  readonly updatedAt?: string;
  readonly source?: string;
  readonly blockedCount: number;
  readonly enforcement: {
    readonly desktop: AirgapEnforcementStatus;
    readonly daemon: AirgapEnforcementStatus;
    readonly teamhub: AirgapEnforcementStatus;
    readonly nodeServices: AirgapEnforcementStatus;
  };
}

interface DesktopAirgapBridge {
  getState: () => Promise<DesktopAirgapStatePayload>;
  setEnabled: (
    enabled: boolean,
    source?: string,
  ) => Promise<DesktopAirgapStatePayload>;
  onState: (callback: (state: DesktopAirgapStatePayload) => void) => () => void;
}

function getDesktopAirgapBridge(): DesktopAirgapBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as Window & {
      lingerDesktop?: { airgap?: DesktopAirgapBridge };
    }
  ).lingerDesktop?.airgap;
}

function readTenantIdFromLocation(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const match = /^\/t\/([^/]+)/u.exec(window.location.pathname);
  if (!match?.[1]) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export default function AirgapSyncController({
  onPatch,
}: {
  readonly onPatch: (patch: Partial<AirgapSyncHandlers>) => void;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const desktopBridge = getDesktopAirgapBridge();
  const localHttpAvailable = Boolean(
    runtime && isLocalClient(runtime.client.api),
  );
  const available = Boolean(desktopBridge) || localHttpAvailable;

  const applyDesktopPayload = useCallback(
    (payload: DesktopAirgapStatePayload) => {
      onPatch({
        available: true,
        enabled: payload.enabled,
        updatedAt: payload.updatedAt,
        source: payload.source,
        blockedCount: payload.blockedCount,
        enforcement: payload.enforcement,
      });
    },
    [onPatch],
  );

  const refreshEnterpriseAirgapLock = useCallback(async () => {
    if (!runtime) return;
    const tenantId = readTenantIdFromLocation();
    if (!tenantId) return;
    try {
      const policy = await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/enterprise/security-policy",
          {
            params: { path: { tenantId } },
          },
        ),
      );
      const parsed = parseEnterpriseCustomRules(policy);
      const lockedFields = policy.locked_fields ?? [];
      const orgPolicyLocked =
        policy.airgap_zero_egress ||
        parsed.network_mode === "strict_airgap" ||
        lockedFields.includes("airgap_zero_egress") ||
        lockedFields.includes("network_mode");
      onPatch({ orgPolicyLocked });
    } catch {
      onPatch({ orgPolicyLocked: false });
    }
  }, [onPatch, runtime]);

  const refresh = useCallback(async () => {
    void refreshEnterpriseAirgapLock();
    if (desktopBridge) {
      try {
        applyDesktopPayload(await desktopBridge.getState());
      } catch {
        // Keep last known snapshot on transient IPC failure.
      }
      return;
    }
    if (!localHttpAvailable || !runtime) return;
    try {
      const data = await teamHubData(
        runtime.client.api.GET("/v0/local/airgap"),
      );
      onPatch({
        available: true,
        enabled: data.enabled,
        updatedAt: data.updated_at,
        source: data.source,
        blockedCount: data.blocked_count,
        enforcement: {
          ...(data.enforcement.desktop
            ? { desktop: data.enforcement.desktop }
            : {}),
          ...(data.enforcement.daemon
            ? { daemon: data.enforcement.daemon }
            : {}),
          teamhub: data.enforcement.teamhub,
          nodeServices: data.enforcement.node_services,
        },
      });
    } catch {
      // Ignore transient poll errors when TeamHub is restarting.
    }
  }, [
    applyDesktopPayload,
    desktopBridge,
    localHttpAvailable,
    onPatch,
    refreshEnterpriseAirgapLock,
    runtime,
  ]);

  const setEnabled = useCallback(
    async (nextEnabled: boolean, triggerSource = "web") => {
      onPatch({ busy: true });
      try {
        if (desktopBridge) {
          applyDesktopPayload(
            await desktopBridge.setEnabled(nextEnabled, triggerSource),
          );
          return;
        }
        if (localHttpAvailable && runtime) {
          const wireSource =
            triggerSource === "tray" ||
            triggerSource === "cli" ||
            triggerSource === "deeplink" ||
            triggerSource === "runtime" ||
            triggerSource === "topbar" ||
            triggerSource === "network-panel" ||
            triggerSource === "command-palette"
              ? triggerSource
              : "ui";
          const data = await teamHubData(
            runtime.client.api.PUT("/v0/local/airgap", {
              body: { enabled: nextEnabled, source: wireSource },
            }),
          );
          onPatch({
            available: true,
            enabled: data.enabled,
            updatedAt: data.updated_at,
            source: data.source,
            blockedCount: data.blocked_count,
            enforcement: {
              ...(data.enforcement.desktop
                ? { desktop: data.enforcement.desktop }
                : {}),
              ...(data.enforcement.daemon
                ? { daemon: data.enforcement.daemon }
                : {}),
              teamhub: data.enforcement.teamhub,
              nodeServices: data.enforcement.node_services,
            },
          });
        }
      } catch (error) {
        if (
          !nextEnabled &&
          error instanceof TeamHubError &&
          error.code === "POLICY_LOCKED"
        ) {
          onPatch({ orgPolicyLocked: true, enabled: true });
        }
      } finally {
        onPatch({ busy: false });
      }
    },
    [applyDesktopPayload, desktopBridge, localHttpAvailable, onPatch, runtime],
  );

  useEffect(() => {
    onPatch({ available, refresh, setEnabled });
  }, [available, onPatch, refresh, setEnabled]);

  useEffect(() => {
    if (!available) return;
    void refresh();
    if (desktopBridge) {
      return desktopBridge.onState(applyDesktopPayload);
    }
    const timer = window.setInterval(() => {
      void refresh();
    }, 5_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [applyDesktopPayload, available, desktopBridge, refresh]);

  return null;
}
