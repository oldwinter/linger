import "@/app/library-surface.css";

import { CpuIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  localSpeechQueryKey,
  localTtsQueryKey,
  voiceSettingsQueryKey,
} from "@/features/voice-settings/voice-settings-query-keys";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  localMultimodalStatusQueryKey,
  type LocalModelsView,
} from "../local-models-queries";
import {
  localHardwareAccelMutationKey,
  localHardwareAccelQueryKey,
  localHardwareAccelQueryOptions,
  setLocalComputerHardwareAccel,
  type LocalHardwareAccelView,
} from "./hardware-accel-queries";
import { localModelsMultiAngleMessages as m } from "./multi-angle.messages";

function backendShortLabel(
  backend: LocalHardwareAccelView["detected_backend"],
  t: Translate,
): string {
  switch (backend) {
    case "metal":
      return t(m.backendLabelMetal);
    case "coreml":
      return t(m.backendLabelCoreml);
    case "cuda":
      return t(m.backendLabelCuda);
    case "directml":
      return t(m.backendLabelDirectml);
    case "cpu":
    default:
      return t(m.backendLabelCpu);
  }
}

function localizedDeviceLabel(
  state: LocalHardwareAccelView,
  t: Translate,
): string {
  switch (state.device_label) {
    case "Apple Silicon · Metal / CoreML":
      return t(m.deviceLabelAppleSilicon);
    case "macOS Intel · CoreML":
      return t(m.deviceLabelIntelMac);
    case "NVIDIA CUDA / DirectML":
      return t(m.deviceLabelNvidiaDirectml);
    case "Windows DirectML":
      return t(m.deviceLabelWindowsDirectml);
    case "NVIDIA CUDA":
      return t(m.deviceLabelNvidiaCuda);
    case "CPU":
      return t(m.fallbackDeviceCpu);
    default:
      if (state.device_label?.trim()) return state.device_label;
      return backendShortLabel(state.detected_backend, t);
  }
}

function isPartiallySynced(state: LocalHardwareAccelView): boolean {
  return (
    state.sync_state === "partial" ||
    state.sync_state === "pending_reconnect" ||
    state.voice_use_gpu_synced === false ||
    state.daemon_synced === false
  );
}

function fallbackHardwareAccel(
  computerId: string,
  offline: boolean,
  view: LocalModelsView,
  t: Translate,
): LocalHardwareAccelView {
  const host = view.computer?.host;
  const isAppleSilicon = host?.platform === "darwin" && host?.arch === "arm64";
  const hasGpus = Array.isArray(host?.gpus) && host.gpus.length > 0;
  if (isAppleSilicon) {
    return {
      available_providers: ["metal", "coreml", "cpu"],
      computer_id: computerId,
      detected_backend: "metal",
      device_label: t(m.fallbackDeviceAppleSilicon),
      effective_backend: "metal",
      enabled: true,
      online: !offline,
    };
  }
  if (hasGpus) {
    const isWindows = host?.platform === "windows";
    const backend = isWindows ? "directml" : "cuda";
    return {
      available_providers: [backend, "cpu"],
      computer_id: computerId,
      detected_backend: backend,
      device_label: host?.gpus?.[0]?.name || t(m.fallbackDeviceGpu),
      effective_backend: backend,
      enabled: true,
      online: !offline,
    };
  }
  return {
    available_providers: ["cpu"],
    computer_id: computerId,
    detected_backend: "cpu",
    device_label: t(m.fallbackDeviceCpu),
    effective_backend: "cpu",
    enabled: true,
    online: !offline,
  };
}

export interface HardwareAccelCardProps {
  readonly computerId: string;
  readonly offline: boolean;
  readonly readOnly: boolean;
  readonly tenantId: string;
  readonly view: LocalModelsView;
}

export function HardwareAccelCard({
  computerId,
  offline,
  readOnly,
  tenantId,
  view,
}: HardwareAccelCardProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [feedback, setFeedback] = useState<{
    message: string;
    tone: "danger" | "info" | "warning";
  } | null>(null);

  const query = useQuery({
    ...localHardwareAccelQueryOptions(client, tenantId, computerId),
    enabled: Boolean(tenantId && computerId && view.viewer_is_owner),
  });

  const mutation = useMutation({
    mutationFn: (enabled: boolean) =>
      setLocalComputerHardwareAccel(client, tenantId, computerId, enabled),
    mutationKey: localHardwareAccelMutationKey(tenantId, computerId),
    onError: () => {
      setFeedback({
        message: t(m.hardwareAccelSaveFailed),
        tone: "danger",
      });
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: localHardwareAccelQueryKey(tenantId, computerId),
        }),
        queryClient.invalidateQueries({
          queryKey: voiceSettingsQueryKey(tenantId),
        }),
      ]);
    },
    onMutate: async () => {
      setFeedback(null);
      await Promise.all([
        queryClient.cancelQueries({
          queryKey: localHardwareAccelQueryKey(tenantId, computerId),
        }),
        queryClient.cancelQueries({
          queryKey: voiceSettingsQueryKey(tenantId),
        }),
      ]);
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(
        localHardwareAccelQueryKey(tenantId, computerId),
        updated,
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: voiceSettingsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, computerId),
        }),
        queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        }),
        queryClient.invalidateQueries({
          queryKey: localMultimodalStatusQueryKey(tenantId, computerId),
        }),
      ]);
      if (updated.voice_use_gpu_synced === false) {
        setFeedback({
          message: t(m.hardwareAccelPartialVoiceUnsynced),
          tone: "warning",
        });
        return;
      }
      if (
        updated.daemon_synced === false ||
        updated.sync_state === "pending_reconnect"
      ) {
        setFeedback({
          message: t(m.hardwareAccelPartialDaemonPending),
          tone: "warning",
        });
        return;
      }
      setFeedback({
        message: updated.enabled
          ? t(m.hardwareAccelSavedOn)
          : t(m.hardwareAccelSavedOff),
        tone: "info",
      });
    },
  });

  const state =
    query.data ?? fallbackHardwareAccel(computerId, offline, view, t);
  const enabled = Boolean(state.enabled);
  const disabled = offline || readOnly || mutation.isPending;
  const activeBackendLabel = backendShortLabel(state.effective_backend, t);
  const partialSync = !offline && isPartiallySynced(state);
  const deviceLabel = localizedDeviceLabel(state, t);

  const statusTone = partialSync
    ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
    : enabled
      ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
      : "bg-muted text-muted-foreground";
  const statusText = mutation.isPending
    ? t(m.hardwareAccelStatusUpdating)
    : partialSync
      ? t(m.hardwareAccelStatusPartial)
      : enabled
        ? t(m.hardwareAccelStatusActive, { backend: activeBackendLabel })
        : t(m.hardwareAccelStatusCpuOnly);
  const showDeviceBadge =
    Boolean(deviceLabel.trim()) &&
    !statusText.toLowerCase().includes(deviceLabel.trim().toLowerCase());

  return (
    <section
      aria-label={t(m.hardwareAccelRegion)}
      className="rounded-2xl border border-border bg-card px-4 py-3.5"
      data-hardware-accel-card=""
    >
      <div className="flex items-start justify-between gap-3 sm:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span
            aria-hidden
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-foreground"
          >
            <Icon icon={CpuIcon} size={16} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-medium text-foreground">
                {t(m.hardwareAccelTitle)}
              </h2>
              {showDeviceBadge ? (
                <span
                  className="inline-flex max-w-full items-center truncate rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-foreground/85"
                  data-hardware-accel-device=""
                >
                  {deviceLabel}
                </span>
              ) : null}
              <span
                className={cn(
                  "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
                  statusTone,
                )}
                data-hardware-accel-status=""
              >
                {statusText}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {enabled ? t(m.hardwareAccelDescOn) : t(m.hardwareAccelDescOff)}
            </p>
            {partialSync && !feedback ? (
              <p className="mt-1 text-[11px] text-(--app-status-warning-text)">
                {t(m.hardwareAccelDriftHint)}
              </p>
            ) : null}
            {offline ? (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(m.hardwareAccelOfflineHint)}
              </p>
            ) : readOnly ? (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(m.hardwareAccelReadOnlyHint)}
              </p>
            ) : null}
          </div>
        </div>

        <label className="mt-0.5 inline-flex shrink-0 items-center sm:mt-0">
          <input
            aria-label={t(m.hardwareAccelToggleAria)}
            checked={enabled}
            className="agent-connector-switch"
            data-hardware-accel-switch=""
            disabled={disabled}
            onChange={(event) => {
              mutation.mutate(event.target.checked);
            }}
            role="switch"
            type="checkbox"
          />
        </label>
      </div>

      {feedback ? (
        <div className="mt-2.5">
          <FormFeedback tone={feedback.tone}>{feedback.message}</FormFeedback>
        </div>
      ) : null}
    </section>
  );
}
