import { Alert02Icon } from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import {
  computeFallbackRelayImpact,
  type DesktopDeviceAuditBridge,
  type DeviceAuditResult,
  type PairedDeviceLite,
  type RelayImpactPreview,
} from "./device-audit-bridge";
import { deviceAuditLingerxMessages as m } from "./device-audit.messages";

export interface PendingRelayConfirm {
  readonly action: "disable" | "remove";
  readonly id: string;
  readonly impact?: RelayImpactPreview;
  readonly loadingImpact: boolean;
}

export function useRelayImpactConfirm({
  auditBridge,
  auditKey,
  onDisableImmediate,
  pairedDevices,
  queryClient,
  relays,
}: {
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
  const seqRef = useRef(0);

  function clearPendingConfirm() {
    seqRef.current += 1;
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
      });
    } else if (fallbackNeedsWarning) {
      setPendingConfirm({
        action: "disable",
        id: entry.id,
        impact: fallback,
        loadingImpact: Boolean(auditBridge),
      });
    }

    if (!auditBridge) {
      if (action === "disable" && !fallbackNeedsWarning) {
        onDisableImmediate(entry.id);
      }
      return;
    }

    const settle = (resolved: RelayImpactPreview) => {
      if (seqRef.current !== seq) return;
      const needsWarning =
        resolved.affectedCount > 0 || resolved.wouldLeaveNoEnabledRelays;
      if (action === "remove") {
        setPendingConfirm({
          action: "remove",
          id: entry.id,
          impact: needsWarning ? resolved : undefined,
          loadingImpact: false,
        });
      } else if (needsWarning) {
        setPendingConfirm({
          action: "disable",
          id: entry.id,
          impact: resolved,
          loadingImpact: false,
        });
      } else {
        setPendingConfirm(null);
        onDisableImmediate(entry.id);
      }
    };

    void auditBridge
      .previewRelayImpact({ action, relayId: entry.id })
      .then((res) => settle(res.ok ? res.preview : fallback))
      .catch(() => settle(fallback));
  }

  return { clearPendingConfirm, pendingConfirm, requestImpactConfirm };
}

function formatDeviceNames(
  devices: readonly { readonly deviceName: string }[],
  language: string,
): string {
  const names = devices.map((item) => item.deviceName).filter(Boolean);
  if (names.length === 0) return "";
  return language === "zh-CN" ? names.join("\u3001") : names.join(", ");
}

export function RelayImpactWarningBanner({
  action,
  airGapped,
  busy,
  impact,
  loadingImpact,
  onCancel,
  onConfirmDisable,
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
  readonly relayLabel: string;
  readonly submittingDisable?: boolean;
}) {
  const { language, t } = useTranslation();

  const hasWarning =
    loadingImpact ||
    Boolean(
      impact && (impact.affectedCount > 0 || impact.wouldLeaveNoEnabledRelays),
    );
  if (!hasWarning) {
    return null;
  }

  const deviceList = impact
    ? formatDeviceNames(impact.affectedDevices, language)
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
  }

  const showFailoverNote = Boolean(
    impact &&
    !impact.wouldLeaveNoEnabledRelays &&
    impact.connectedViaRelayCount > 0,
  );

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
          {showFailoverNote ? (
            <p className="text-[11px] leading-5 opacity-90">
              {t(m.impactFailoverNote)}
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
