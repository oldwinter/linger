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

  const fetchEnterpriseAirgapLock = useCallback(async (): Promise<
    boolean | undefined
  > => {
    if (!runtime) return undefined;
    const tenantId = readTenantIdFromLocation();
    if (!tenantId) return undefined;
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
      return (
        policy.airgap_zero_egress ||
        parsed.network_mode === "strict_airgap" ||
        lockedFields.includes("airgap_zero_egress") ||
        lockedFields.includes("network_mode")
      );
    } catch {
      return false;
    }
  }, [runtime]);

  const refresh = useCallback(async () => {
    const lockPromise = fetchEnterpriseAirgapLock();
    if (desktopBridge) {
      const [orgPolicyLocked, desktopResult] = await Promise.all([
        lockPromise,
        desktopBridge.getState().catch(() => undefined),
      ]);
      const patch: Partial<AirgapSyncHandlers> = {
        ...(orgPolicyLocked !== undefined ? { orgPolicyLocked } : {}),
        ...(desktopResult
          ? {
              available: true,
              enabled: desktopResult.enabled,
              updatedAt: desktopResult.updatedAt,
              source: desktopResult.source,
              blockedCount: desktopResult.blockedCount,
              enforcement: desktopResult.enforcement,
            }
          : {}),
      };
      if (Object.keys(patch).length > 0) {
        onPatch(patch);
      }
      return;
    }
    if (!localHttpAvailable || !runtime) {
      const orgPolicyLocked = await lockPromise;
      if (orgPolicyLocked !== undefined) {
        onPatch({ orgPolicyLocked });
      }
      return;
    }
    const [orgPolicyLocked, localResult] = await Promise.all([
      lockPromise,
      teamHubData(runtime.client.api.GET("/v0/local/airgap")).catch(
        () => undefined,
      ),
    ]);
    const patch: Partial<AirgapSyncHandlers> = {
      ...(orgPolicyLocked !== undefined ? { orgPolicyLocked } : {}),
      ...(localResult
        ? {
            available: true,
            enabled: localResult.enabled,
            updatedAt: localResult.updated_at,
            source: localResult.source,
            blockedCount: localResult.blocked_count,
            enforcement: {
              ...(localResult.enforcement.desktop
                ? { desktop: localResult.enforcement.desktop }
                : {}),
              ...(localResult.enforcement.daemon
                ? { daemon: localResult.enforcement.daemon }
                : {}),
              teamhub: localResult.enforcement.teamhub,
              nodeServices: localResult.enforcement.node_services,
            },
          }
        : {}),
    };
    if (Object.keys(patch).length > 0) {
      onPatch(patch);
    }
  }, [
    desktopBridge,
    fetchEnterpriseAirgapLock,
    localHttpAvailable,
    onPatch,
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
    if (desktopBridge) {
      void refresh();
      return desktopBridge.onState(applyDesktopPayload);
    }
    if (!document.hidden) {
      void refresh();
    }
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refresh();
    }, 5_000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [applyDesktopPayload, available, desktopBridge, refresh]);

  return null;
}
