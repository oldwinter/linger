import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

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

function localAirgapPatch(
  data: components["schemas"]["AirgapStatus"],
): Partial<AirgapSyncHandlers> {
  const enforcement = data.enforcement;
  return {
    available: true,
    ...(typeof data.enabled === "boolean" ? { enabled: data.enabled } : {}),
    updatedAt: data.updated_at,
    source: data.source,
    blockedCount: data.blocked_count ?? 0,
    enforcement: {
      ...(enforcement?.desktop ? { desktop: enforcement.desktop } : {}),
      ...(enforcement?.daemon ? { daemon: enforcement.daemon } : {}),
      // A legacy response cannot attest that a process is enforcing the policy.
      teamhub: enforcement?.teamhub ?? "unreachable",
      nodeServices: enforcement?.node_services ?? "unreachable",
    },
  };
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
  tenantId: tenantIdProp,
}: {
  readonly onPatch: (patch: Partial<AirgapSyncHandlers>) => void;
  readonly tenantId?: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const desktopBridge = getDesktopAirgapBridge();
  const setEnabledInFlightRef = useRef(false);
  const toggleSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const resolvedTenantId = tenantIdProp ?? readTenantIdFromLocation();
  const activeTenantRef = useRef(resolvedTenantId);
  useLayoutEffect(() => {
    activeTenantRef.current = resolvedTenantId;
  }, [resolvedTenantId]);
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
    const tenantId = tenantIdProp ?? readTenantIdFromLocation();
    if (!tenantId) return false;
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
  }, [runtime, tenantIdProp]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const lockPromise = fetchEnterpriseAirgapLock();
    if (desktopBridge) {
      const [orgPolicyLocked, desktopResult] = await Promise.all([
        lockPromise,
        desktopBridge.getState().catch(() => undefined),
      ]);
      if (refreshSeqRef.current !== seq) return;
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
      if (refreshSeqRef.current !== seq) return;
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
    if (refreshSeqRef.current !== seq) return;
    const patch: Partial<AirgapSyncHandlers> = {
      ...(orgPolicyLocked !== undefined ? { orgPolicyLocked } : {}),
      ...(localResult ? localAirgapPatch(localResult) : {}),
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
      if (setEnabledInFlightRef.current) return;
      setEnabledInFlightRef.current = true;
      const seq = ++toggleSeqRef.current;
      const expectedTenant = activeTenantRef.current;
      onPatch({ busy: true, error: null });
      try {
        if (desktopBridge) {
          const payload = await desktopBridge.setEnabled(
            nextEnabled,
            triggerSource,
          );
          if (
            toggleSeqRef.current !== seq ||
            activeTenantRef.current !== expectedTenant
          ) {
            return;
          }
          applyDesktopPayload(payload);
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
          if (
            toggleSeqRef.current !== seq ||
            activeTenantRef.current !== expectedTenant
          ) {
            return;
          }
          if (data) onPatch({ ...localAirgapPatch(data), error: null });
        }
      } catch (error) {
        if (
          toggleSeqRef.current !== seq ||
          activeTenantRef.current !== expectedTenant
        ) {
          return;
        }
        if (
          !nextEnabled &&
          error instanceof TeamHubError &&
          error.code === "POLICY_LOCKED"
        ) {
          onPatch({ orgPolicyLocked: true, enabled: true, error: null });
        } else {
          const detail =
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : "AIRGAP_TOGGLE_FAILED";
          onPatch({ error: detail });
        }
      } finally {
        setEnabledInFlightRef.current = false;
        onPatch({ busy: false });
      }
    },
    [applyDesktopPayload, desktopBridge, localHttpAvailable, onPatch, runtime],
  );

  useEffect(() => {
    onPatch({ available, refresh, setEnabled });
  }, [available, onPatch, refresh, setEnabled]);

  useEffect(() => {
    toggleSeqRef.current += 1;
    onPatch({ orgPolicyLocked: false, error: null });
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
  }, [
    applyDesktopPayload,
    available,
    desktopBridge,
    onPatch,
    refresh,
    resolvedTenantId,
  ]);

  return null;
}
