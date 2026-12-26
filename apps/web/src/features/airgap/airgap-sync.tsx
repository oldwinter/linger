import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import { parseEnterpriseCustomRules } from "@/features/enterprise/enterprise-discovery";
import { isLocalClient } from "@/features/teamhub/network-observation";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  normalizeAirgapPatch,
  type AirgapEnforcementStatus,
  type AirgapSyncHandlers,
} from "./airgap-types";

export type { AirgapSyncHandlers };

const DESKTOP_ENFORCEMENT_OPTIONS = {
  includeDesktopProcesses: true,
} as const;

interface DesktopAirgapStatePayload {
  readonly enabled?: boolean;
  readonly updatedAt?: string;
  readonly source?: string;
  readonly blockedCount?: number;
  readonly enforcement?: Partial<{
    readonly desktop: AirgapEnforcementStatus | null;
    readonly daemon: AirgapEnforcementStatus | null;
    readonly teamhub: AirgapEnforcementStatus | null;
    readonly nodeServices: AirgapEnforcementStatus | null;
  }> | null;
}

interface DesktopAirgapBridge {
  getState: () => Promise<DesktopAirgapStatePayload | null | undefined>;
  setEnabled: (
    enabled: boolean,
    source?: string,
  ) => Promise<DesktopAirgapStatePayload | null | undefined>;
  onState: (
    callback: (state: DesktopAirgapStatePayload | null | undefined) => void,
  ) => (() => void) | undefined;
}

function getDesktopAirgapBridge(): DesktopAirgapBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const airgap = (
    window as Window & {
      lingerDesktop?: { airgap?: Partial<DesktopAirgapBridge> };
    }
  ).lingerDesktop?.airgap;
  if (
    !airgap ||
    typeof airgap.getState !== "function" ||
    typeof airgap.setEnabled !== "function" ||
    typeof airgap.onState !== "function"
  ) {
    return undefined;
  }
  return airgap as DesktopAirgapBridge;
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
    (payload: unknown) => {
      onPatch(normalizeAirgapPatch(payload, DESKTOP_ENFORCEMENT_OPTIONS));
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
        desktopBridge.getState().then(
          (payload) => ({ ok: true as const, payload }),
          () => ({ ok: false as const }),
        ),
      ]);
      if (refreshSeqRef.current !== seq) return;
      const patch: Partial<AirgapSyncHandlers> = {
        ...(orgPolicyLocked !== undefined ? { orgPolicyLocked } : {}),
        ...(desktopResult.ok
          ? normalizeAirgapPatch(
              desktopResult.payload,
              DESKTOP_ENFORCEMENT_OPTIONS,
            )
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
      teamHubData(runtime.client.api.GET("/v0/local/airgap")).then(
        (payload) => ({ ok: true as const, payload }),
        () => ({ ok: false as const }),
      ),
    ]);
    if (refreshSeqRef.current !== seq) return;
    const patch: Partial<AirgapSyncHandlers> = {
      ...(orgPolicyLocked !== undefined ? { orgPolicyLocked } : {}),
      ...(localResult.ok ? normalizeAirgapPatch(localResult.payload) : {}),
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
          onPatch({ ...normalizeAirgapPatch(data), error: null });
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
      const unsubscribe = desktopBridge.onState(applyDesktopPayload);
      return typeof unsubscribe === "function" ? unsubscribe : undefined;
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
