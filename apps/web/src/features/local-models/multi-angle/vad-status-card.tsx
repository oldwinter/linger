import { Activity01Icon, ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  getDesktopOptionalPacksBridge,
  useVoicePackAvailability,
} from "@/features/rooms/chat/voice-mode/use-voice-pack-availability";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { localSpeechQueryOptions } from "@/features/voice-settings/voice-settings-queries";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsCustomHubMessages as m } from "./custom-hub.messages";

export type RuntimeVadDetector = "silero" | "rms_fallback" | "unknown";

export interface VadStatusCardProps {
  readonly compact?: boolean;
  readonly computerId: string;
  readonly tenantId: string;
  /** Optional live VAD detector reported by the active voice runtime. */
  readonly vadDetector?: RuntimeVadDetector | null;
}

/**
 * Compact, honest Voice Activity Detection (VAD) status card shown in
 * Settings › Local Models › ASR and the "All" overview. Reflects the real
 * voice-runtime VAD detector when reported, and explicitly displays standby or
 * unverified states rather than assuming Silero is active from pack/speech flags.
 */
export function VadStatusCard({
  compact = false,
  computerId,
  tenantId,
  vadDetector,
}: VadStatusCardProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const policy = useVoiceMediaPolicy(tenantId, Boolean(tenantId));
  const localSpeechEnabled = policy?.local_speech_enabled === true;
  const packAvailability = useVoicePackAvailability(Boolean(tenantId));
  const [installingPack, setInstallingPack] = useState(false);
  const [installedNow, setInstalledNow] = useState(false);

  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId),
    enabled: Boolean(localSpeechEnabled && tenantId && computerId),
  });

  const packState = installedNow ? "installed" : packAvailability.pack?.state;
  const packInstalling =
    installingPack ||
    packState === "downloading" ||
    packState === "verifying" ||
    packState === "extracting";
  const packInstalled = packState === "installed" || packState === "bundled";

  const reportedDetector: RuntimeVadDetector | undefined =
    vadDetector ?? speechQuery.data?.runtime?.vad_detector ?? undefined;

  type VadCardMode =
    | "silero"
    | "rms_fallback"
    | "installing"
    | "pack_missing"
    | "standby"
    | "unverified";

  const mode: VadCardMode =
    reportedDetector === "silero"
      ? "silero"
      : reportedDetector === "rms_fallback"
        ? "rms_fallback"
        : packInstalling
          ? "installing"
          : packInstalled
            ? "standby"
            : packAvailability.installableOnSlim
              ? "pack_missing"
              : "unverified";

  const statusTone =
    mode === "silero"
      ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
      : mode === "installing" ||
          mode === "standby" ||
          mode === "rms_fallback" ||
          mode === "pack_missing"
        ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
        : "bg-muted text-muted-foreground";

  const statusText =
    mode === "silero"
      ? t(m.vadStatusReady)
      : mode === "installing"
        ? t(m.vadStatusInstalling)
        : mode === "standby"
          ? t(m.vadStatusStandby)
          : mode === "pack_missing"
            ? t(m.vadStatusPackMissing)
            : mode === "rms_fallback"
              ? t(m.vadStatusFallback)
              : t(m.vadStatusUnverified);

  const engineLabel =
    mode === "silero"
      ? t(m.vadEngineSilero)
      : mode === "standby"
        ? t(m.vadEngineStandby)
        : mode === "pack_missing"
          ? t(m.vadEnginePackMissing)
          : mode === "rms_fallback"
            ? t(m.vadEngineRms)
            : t(m.vadEngineUnverified);

  const description =
    mode === "silero"
      ? t(m.vadDescSilero)
      : mode === "installing"
        ? t(m.vadDescInstalling)
        : mode === "standby"
          ? t(m.vadDescStandby)
          : mode === "pack_missing"
            ? t(m.vadDescPackMissing)
            : mode === "rms_fallback"
              ? packInstalled
                ? t(m.vadDescRmsWithPack)
                : t(m.vadDescRmsNoPack)
              : localSpeechEnabled
                ? t(m.vadDescUnverified)
                : t(m.vadDescRmsDisabled);

  const bridge = getDesktopOptionalPacksBridge();
  const canInstallPack = Boolean(
    (mode === "pack_missing" || (mode === "rms_fallback" && !packInstalled)) &&
    packAvailability.installableOnSlim &&
    bridge?.install,
  );

  async function handleInstallPack() {
    if (!bridge?.install || installingPack) return;
    setInstallingPack(true);
    try {
      const next = await bridge.install("voice", true);
      if (next.state === "installed" || next.state === "bundled") {
        setInstalledNow(true);
      }
    } finally {
      setInstallingPack(false);
    }
  }

  return (
    <section
      aria-label={t(m.vadRegion)}
      className={cn(
        "rounded-2xl border border-border bg-card px-4",
        compact ? "mt-3 py-3" : "py-3.5",
      )}
      data-vad-engine={
        mode === "silero"
          ? "silero"
          : mode === "rms_fallback"
            ? "rms"
            : "unknown"
      }
      data-vad-status-card=""
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground/80">
              <Icon icon={Activity01Icon} size={14} />
            </span>
            <h3 className="text-xs font-medium text-foreground">
              {t(m.vadTitle)}
            </h3>
            <span className="rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
              {engineLabel}
            </span>
            <span
              className={cn(
                "inline-flex items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
                statusTone,
              )}
              data-vad-status-pill={mode}
            >
              {statusText}
            </span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {canInstallPack ? (
            <Button
              disabled={installingPack}
              loading={installingPack}
              onClick={() => void handleInstallPack()}
              size="compact"
              tone="primary"
            >
              {installingPack
                ? t(m.vadInstallingPackButton)
                : t(m.vadInstallPackButton)}
            </Button>
          ) : null}
          <Link
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={`/t/${encodeURIComponent(tenantId)}/settings/voice`}
          >
            <span>{t(m.vadOpenVoiceSettings)}</span>
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </Link>
        </div>
      </div>
    </section>
  );
}
