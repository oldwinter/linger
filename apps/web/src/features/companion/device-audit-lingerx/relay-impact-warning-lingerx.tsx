import { Alert02Icon } from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  computeFallbackRelayImpact,
  type DesktopDeviceAuditBridge,
  type DeviceAuditResult,
  type PairedDeviceLite,
  type RelayImpactPreview,
  type RelayImpactResult,
} from "./device-audit-bridge";
import { deviceAuditLingerxMessages as m } from "./device-audit.messages";

export interface PendingRelayConfirm {
  readonly action: "disable" | "remove";
  readonly id: string;
  readonly impact?: RelayImpactPreview;
  readonly loadingImpact: boolean;
  readonly previewUnavailable: boolean;
}

export function useRelayImpactConfirm({
  airGapped,
  auditBridge,
  auditKey,
  onDisableImmediate,
  pairedDevices,
  queryClient,
  relays,
}: {
  readonly airGapped: boolean;
  readonly auditBridge: DesktopDeviceAuditBridge | undefined;
  readonly auditKey: readonly unknown[];
  readonly onDisableImmediate: (relayId: string) => void;
  readonly pairedDevices: readonly PairedDeviceLite[];
  readonly queryClient: QueryClient;
  readonly relays: readonly {
    readonly enabled: boolean;
    readonly id: string;
  }[];
}) {
  const [pendingConfirm, setPendingConfirm] =
    useState<PendingRelayConfirm | null>(null);
  const [confirmEpoch, setConfirmEpoch] = useState(0);
  const [prevAirGapped, setPrevAirGapped] = useState(airGapped);
  if (prevAirGapped !== airGapped) {
    setPrevAirGapped(airGapped);
    if (airGapped) {
      setConfirmEpoch((epoch) => epoch + 1);
      setPendingConfirm(null);
    }
  }

  const relayIdsKey = relays.map((item) => item.id).join("\0");
  const [prevRelayIdsKey, setPrevRelayIdsKey] = useState(relayIdsKey);
  if (prevRelayIdsKey !== relayIdsKey) {
    setPrevRelayIdsKey(relayIdsKey);
    setConfirmEpoch((epoch) => epoch + 1);
    setPendingConfirm(null);
  }

  const scopeKey = `${confirmEpoch}\0${relayIdsKey}`;
  const activeScopeRef = useRef<string | null>(scopeKey);
  const seqRef = useRef(0);
  const inFlightKeyRef = useRef<string | null>(null);
  useEffect(() => {
    activeScopeRef.current = scopeKey;
    return () => {
      activeScopeRef.current = null;
      inFlightKeyRef.current = null;
    };
  }, [scopeKey]);

  function clearPendingConfirm() {
    seqRef.current += 1;
    inFlightKeyRef.current = null;
    setPendingConfirm(null);
  }

  function requestImpactConfirm(
    entry: {
      readonly enabled: boolean;
      readonly id: string;
      readonly label: string;
    },
    action: "disable" | "remove",
  ) {
    if (airGapped) return;
    const requestScope = scopeKey;
    const requestKey = `${requestScope}\0${action}\0${entry.id}`;
    if (auditBridge && inFlightKeyRef.current === requestKey) {
      return;
    }
    const remainingEnabledRelays = relays.filter(
      (item) => item.enabled && item.id !== entry.id,
    ).length;
    const cachedAudit = queryClient.getQueryData<DeviceAuditResult>(auditKey);
    const fallback = computeFallbackRelayImpact({
      action,
      auditDevices: cachedAudit?.ok ? cachedAudit.snapshot.devices : undefined,
      pairedDevices,
      relayEnabled: entry.enabled,
      relayId: entry.id,
      relayLabel: entry.label,
      remainingEnabledRelays,
    });
    const fallbackNeedsWarning =
      fallback.affectedCount > 0 || fallback.wouldLeaveNoEnabledRelays;
    const seq = ++seqRef.current;

    if (action === "remove") {
      setPendingConfirm({
        action: "remove",
        id: entry.id,
        impact: fallbackNeedsWarning ? fallback : undefined,
        loadingImpact: Boolean(auditBridge),
        previewUnavailable: !auditBridge,
      });
    } else if (fallbackNeedsWarning || !auditBridge) {
      setPendingConfirm({
        action: "disable",
        id: entry.id,
        impact: fallbackNeedsWarning ? fallback : undefined,
        loadingImpact: Boolean(auditBridge),
        previewUnavailable: !auditBridge,
      });
    }

    if (!auditBridge) {
      return;
    }

    const settle = (
      resolved: RelayImpactPreview,
      previewUnavailable: boolean,
    ) => {
      if (seqRef.current !== seq || activeScopeRef.current !== requestScope) {
        return;
      }
      const needsWarning =
        resolved.affectedCount > 0 || resolved.wouldLeaveNoEnabledRelays;
      if (action === "remove") {
        setPendingConfirm({
          action: "remove",
          id: entry.id,
          impact: needsWarning ? resolved : undefined,
          loadingImpact: false,
          previewUnavailable,
        });
      } else if (needsWarning || previewUnavailable) {
        setPendingConfirm({
          action: "disable",
          id: entry.id,
          impact: needsWarning ? resolved : undefined,
          loadingImpact: false,
          previewUnavailable,
        });
      } else {
        setPendingConfirm(null);
        onDisableImmediate(entry.id);
      }
    };

    const releaseInFlight = () => {
      if (inFlightKeyRef.current === requestKey) {
        inFlightKeyRef.current = null;
      }
    };
    inFlightKeyRef.current = requestKey;
    let previewPromise: Promise<RelayImpactResult>;
    try {
      previewPromise = Promise.resolve(
        auditBridge.previewRelayImpact({ action, relayId: entry.id }),
      );
    } catch {
      releaseInFlight();
      settle(fallback, true);
      return;
    }
    void previewPromise
      .then((res) =>
        res && res.ok ? settle(res.preview, false) : settle(fallback, true),
      )
      .catch(() => settle(fallback, true))
      .finally(releaseInFlight);
  }

  return {
    clearPendingConfirm,
    pendingConfirm: airGapped ? null : pendingConfirm,
    requestImpactConfirm,
  };
}

function formatDeviceNames(
  devices: readonly { readonly deviceName: string }[],
  separator: string,
): string {
  return devices
    .flatMap((item) => (item.deviceName ? [item.deviceName] : []))
    .join(separator);
}

export function RelayImpactWarningBanner({
  action,
  airGapped,
  busy,
  impact,
  loadingImpact,
  onCancel,
  onConfirmDisable,
  previewUnavailable,
  relayLabel,
  submittingDisable,
}: {
  readonly action: "disable" | "remove";
  readonly airGapped: boolean;
  readonly busy: boolean;
  readonly impact: RelayImpactPreview | undefined;
  readonly loadingImpact: boolean;
  readonly onCancel?: () => void;
  readonly onConfirmDisable?: () => void;
  readonly previewUnavailable?: boolean;
  readonly relayLabel: string;
  readonly submittingDisable?: boolean;
}) {
  const t = useT();

  const hasImpactWarning = Boolean(
    impact && (impact.affectedCount > 0 || impact.wouldLeaveNoEnabledRelays),
  );
  const hasWarning =
    loadingImpact || hasImpactWarning || Boolean(previewUnavailable);
  if (!hasWarning) {
    return null;
  }

  const deviceList = impact
    ? formatDeviceNames(impact.affectedDevices, t(m.deviceListSeparator))
    : "";

  let headline = "";
  if (loadingImpact && !impact) {
    headline = t(m.loadingImpact);
  } else if (impact && impact.affectedCount > 0) {
    headline =
      action === "disable"
        ? t(m.impactDisableDevices, {
            count: impact.affectedCount,
            devices: deviceList,
          })
        : t(m.impactRemoveDevices, {
            count: impact.affectedCount,
            devices: deviceList,
          });
  } else if (impact?.wouldLeaveNoEnabledRelays) {
    headline =
      action === "disable"
        ? t(m.impactDisableLastRelay)
        : t(m.impactRemoveLastRelay);
  } else if (previewUnavailable) {
    headline =
      action === "disable"
        ? t(m.impactDisableUnavailable)
        : t(m.impactRemoveUnavailable);
  }

  const showLastRelayNote = Boolean(
    impact && impact.affectedCount > 0 && impact.wouldLeaveNoEnabledRelays,
  );

  const showFailoverNote = Boolean(
    impact &&
    !impact.wouldLeaveNoEnabledRelays &&
    impact.connectedViaRelayCount > 0,
  );

  const showUnavailableNote = Boolean(previewUnavailable && hasImpactWarning);

  return (
    <div
      className="mt-2 space-y-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-2.5 text-xs text-[var(--app-status-warning-text)]"
      data-testid="relay-impact-warning"
      role="alert"
    >
      <div className="flex items-start gap-2">
        <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium leading-5 tabular-nums">{headline}</p>
          {showLastRelayNote ? (
            <p className="text-[11px] leading-5 opacity-90">
              {action === "disable"
                ? t(m.impactDisableLastRelay)
                : t(m.impactRemoveLastRelay)}
            </p>
          ) : null}
          {showFailoverNote ? (
            <p className="text-[11px] leading-5 opacity-90">
              {t(m.impactFailoverNote)}
            </p>
          ) : null}
          {showUnavailableNote ? (
            <p className="text-[11px] leading-5 opacity-90">
              {t(m.impactUnavailableNote)}
            </p>
          ) : null}
        </div>
      </div>

      {action === "disable" && onConfirmDisable && onCancel ? (
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            aria-label={`${t(m.cancelAction)} ${relayLabel}`}
            disabled={busy || airGapped}
            onClick={onCancel}
            size="compact"
            tone="ghost"
          >
            {t(m.cancelAction)}
          </Button>
          <Button
            aria-label={`${t(m.confirmDisableAction)} ${relayLabel}`}
            data-voice-risk="never"
            disabled={busy || airGapped}
            loading={Boolean(submittingDisable)}
            onClick={onConfirmDisable}
            size="compact"
            tone="danger"
          >
            {t(m.confirmDisableAction)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
