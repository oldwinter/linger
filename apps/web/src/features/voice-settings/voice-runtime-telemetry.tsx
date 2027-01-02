import { Alert02Icon, CpuIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { CountdownRing } from "@/features/local-models/viz";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { settingsIaMessages as ia } from "@/features/settings/settings-ia-lingerx.messages";
import type {
  TeamHubLocalSpeechEffectiveDevice,
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechRuntime,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsRuntime,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { formatSpeechSize } from "./voice-speech-copy";

type VoiceRuntimeSnapshot = Pick<
  TeamHubLocalSpeechRuntime | TeamHubLocalTtsRuntime,
  | "active_sessions"
  | "effective_device"
  | "engine"
  | "fallback_reason"
  | "idle_remaining_seconds"
  | "keep_loaded_seconds"
  | "ram_used_bytes"
  | "requested_device"
  | "running"
  | "state"
  | "vram_used_bytes"
>;

const QUALITY_RATING_MESSAGES: Readonly<Record<string, Message<string>>> = {
  accurate: m.specQualityAccurate,
  balanced: m.specQualityBalanced,
  compact: m.specQualityCompact,
  fast: m.specQualityFast,
  "fast-bilingual": m.specQualityFastBilingual,
  "fast-cjk": m.specQualityFastCjk,
  "fast-english": m.specQualityFastEnglish,
  "fast-multilingual": m.specQualityFastMultilingual,
  "high-multilingual": m.specQualityHighMultilingual,
  standard: m.specQualityStandard,
  "studio-multilingual": m.specQualityStudioMultilingual,
  tiny: m.specQualityTiny,
};

export function speechQualityRatingLabel(
  rating: string | null | undefined,
  t: Translate,
): string | undefined {
  if (typeof rating !== "string") return undefined;
  const normalized = rating.trim().toLowerCase().replace(/_/gu, "-");
  if (!normalized || !Object.hasOwn(QUALITY_RATING_MESSAGES, normalized)) {
    return undefined;
  }
  return t(QUALITY_RATING_MESSAGES[normalized]!);
}

function effectiveDeviceLabel(
  device: TeamHubLocalSpeechEffectiveDevice | undefined,
  t: Translate,
): string | undefined {
  switch (device) {
    case "metal":
      return t(m.runtimeDeviceMetal);
    case "cuda":
      return t(m.runtimeDeviceCuda);
    case "vulkan":
      return t(m.runtimeDeviceVulkan);
    case "directml":
      return t(m.runtimeDeviceDirectml);
    case "cpu":
      return t(m.runtimeDeviceCpu);
    default:
      return undefined;
  }
}

function formatIdleDuration(seconds: number): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "";
  }
  const safe = Math.max(0, Math.round(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

/**
 * Compact live telemetry strip for LocalSpeechRuntime and LocalTtsRuntime:
 * accelerator badge, live VRAM/RAM usage, active session count, and keep-alive
 * CountdownRing (or static pin glyph when pinned).
 */
export function VoiceRuntimeTelemetryBar({
  className,
  runtime,
}: {
  readonly className?: string;
  readonly runtime?: VoiceRuntimeSnapshot;
}) {
  const t = useT();
  const showVoiceDiagnostics =
    resolveLayoutPolicyFromContext(useInterfaceMode()).showVoiceDiagnostics;
  if (!runtime) return null;

  const deviceLabel = effectiveDeviceLabel(runtime.effective_device, t);
  const hasMemory = runtime.vram_used_bytes > 0 || runtime.ram_used_bytes > 0;
  const isActiveState =
    runtime.running ||
    runtime.state === "loaded" ||
    runtime.state === "loading" ||
    runtime.state === "standby";
  const keepLoadedSeconds =
    typeof runtime.keep_loaded_seconds === "number" &&
    Number.isFinite(runtime.keep_loaded_seconds)
      ? runtime.keep_loaded_seconds
      : 0;
  const idleRemainingSeconds =
    typeof runtime.idle_remaining_seconds === "number" &&
    Number.isFinite(runtime.idle_remaining_seconds) &&
    runtime.idle_remaining_seconds >= 0
      ? runtime.idle_remaining_seconds
      : undefined;
  const hasCountdown =
    keepLoadedSeconds < 0 ||
    (keepLoadedSeconds > 0 && idleRemainingSeconds !== undefined);

  if (!deviceLabel && !hasMemory && !isActiveState && !hasCountdown) {
    return null;
  }

  if (!showVoiceDiagnostics) {
    const statusLabel =
      runtime.state === "error"
        ? t(ia.everydayVoiceBarError)
        : runtime.state === "loading"
          ? t(ia.everydayVoiceBarLoading)
          : runtime.active_sessions > 0
            ? t(ia.everydayVoiceBarActive, { count: runtime.active_sessions })
            : t(ia.everydayVoiceBarReady);
    const tone =
      runtime.state === "error"
        ? "danger"
        : runtime.active_sessions > 0 ||
            runtime.running ||
            runtime.state === "loaded"
          ? "success"
          : "neutral";
    return (
      <div
        aria-label={t(m.runtimeBarLabel)}
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/25 px-3 py-2 text-xs tabular-nums",
          className,
        )}
        data-voice-runtime-mode="everyday"
        data-voice-runtime-telemetry=""
        role="region"
      >
        <StatusPill tone={tone}>{statusLabel}</StatusPill>
      </div>
    );
  }

  const isGpuAccelerated =
    runtime.effective_device !== undefined &&
    runtime.effective_device !== "cpu";
  const isFallback =
    Boolean(runtime.fallback_reason) &&
    runtime.fallback_reason !== "cpu_optimal_for_int8" &&
    runtime.effective_device === "cpu" &&
    runtime.requested_device === "gpu";

  const deviceTone = isFallback
    ? "warning"
    : isGpuAccelerated && (runtime.running || runtime.state === "loaded")
      ? "success"
      : runtime.state === "error"
        ? "danger"
        : "neutral";

  const isPinned = keepLoadedSeconds < 0;
  const idleText = isPinned
    ? t(m.runtimeKeepLoadedPinned)
    : keepLoadedSeconds === 0
      ? t(m.runtimeKeepLoadedImmediate)
      : idleRemainingSeconds !== undefined
        ? formatIdleDuration(idleRemainingSeconds)
        : undefined;

  return (
    <div
      aria-label={t(m.runtimeBarLabel)}
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-xl border border-border/70 bg-muted/25 px-3 py-2 text-xs tabular-nums",
        className,
      )}
      data-voice-runtime-telemetry=""
      role="region"
    >
      <div className="flex flex-wrap items-center gap-2">
        {deviceLabel ? (
          <StatusPill tone={deviceTone}>{deviceLabel}</StatusPill>
        ) : null}
        {typeof runtime.engine === "string" && runtime.engine.trim() ? (
          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
            <Icon icon={CpuIcon} size={12} />
            {runtime.engine.trim()}
          </span>
        ) : null}
        {runtime.vram_used_bytes > 0 ? (
          <span className="font-mono text-[11px] text-foreground">
            {t(m.runtimeVramUsed, {
              size: formatSpeechSize(runtime.vram_used_bytes, t),
            })}
          </span>
        ) : null}
        {runtime.ram_used_bytes > 0 ? (
          <span className="font-mono text-[11px] text-muted-foreground">
            {t(m.runtimeRamUsed, {
              size: formatSpeechSize(runtime.ram_used_bytes, t),
            })}
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        {runtime.active_sessions > 0 ? (
          <StatusPill tone="success">
            {t(m.runtimeActiveSessions, { count: runtime.active_sessions })}
          </StatusPill>
        ) : isActiveState ? (
          <span className="text-[11px] text-muted-foreground">
            {t(m.runtimeIdleStatus)}
          </span>
        ) : null}

        {isPinned ||
        (keepLoadedSeconds > 0 && idleRemainingSeconds !== undefined) ? (
          <CountdownRing
            ariaLabel={
              isPinned
                ? t(m.runtimeKeepLoadedPinned)
                : t(m.runtimeIdleUnloadIn, { time: idleText ?? "" })
            }
            displayText={idleText}
            pinned={isPinned}
            remainingSeconds={idleRemainingSeconds}
            size={20}
            totalSeconds={keepLoadedSeconds}
          />
        ) : keepLoadedSeconds === 0 && isActiveState ? (
          <span className="town-badge town-badge-neutral">
            {t(m.runtimeKeepLoadedImmediate)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Amber fallback alert banner shown whenever local STT/TTS fell back from its
 * requested accelerator (e.g. `GPU → CPU` / `CUDA → CPU`).
 */
export function VoiceFallbackBanner({
  className,
  message,
  runtime,
}: {
  readonly className?: string;
  readonly message: string;
  readonly runtime?: Pick<
    VoiceRuntimeSnapshot,
    "effective_device" | "requested_device"
  >;
}) {
  const t = useT();
  const showVoiceDiagnostics =
    resolveLayoutPolicyFromContext(useInterfaceMode()).showVoiceDiagnostics;
  const toDevice =
    effectiveDeviceLabel(runtime?.effective_device, t) ?? t(m.runtimeDeviceCpu);
  const requestedDevice =
    typeof runtime?.requested_device === "string"
      ? runtime.requested_device.trim()
      : "";
  const fromDevice =
    requestedDevice === "gpu"
      ? "GPU"
      : requestedDevice
        ? requestedDevice.toUpperCase()
        : undefined;
  const showTransition =
    Boolean(fromDevice) && fromDevice?.toLowerCase() !== toDevice.toLowerCase();

  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/75 px-3.5 py-2.5 text-xs text-foreground",
        className,
      )}
      data-voice-fallback-banner=""
      role="status"
    >
      <Icon
        className="mt-0.5 shrink-0 text-[var(--app-status-warning-text)]"
        icon={Alert02Icon}
        size={14}
      />
      <div className="min-w-0 flex-1 space-y-1">
        {showVoiceDiagnostics && showTransition && fromDevice ? (
          <span className="inline-flex rounded-sm border border-[var(--app-status-warning-border)] bg-background/60 px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--app-status-warning-text)]">
            {t(m.runtimeFallbackBadge, { from: fromDevice, to: toDevice })}
          </span>
        ) : null}
        <p className="leading-relaxed text-foreground/90">{message}</p>
      </div>
    </div>
  );
}

/** Quiet audio & memory spec micro-strip rendered under a local STT model row. */
export function SpeechModelSpecStrip({
  model,
}: {
  readonly model: TeamHubLocalSpeechModel;
}) {
  const t = useT();
  const specs: string[] = [];

  if (model.vram_estimate_bytes > 0) {
    specs.push(
      t(m.specEstVram, {
        size: formatSpeechSize(model.vram_estimate_bytes, t),
      }),
    );
  }
  if (model.ram_estimate_bytes > 0) {
    specs.push(
      t(m.specEstRam, {
        size: formatSpeechSize(model.ram_estimate_bytes, t),
      }),
    );
  }
  specs.push(t(model.gpu_supported ? m.specGpuSupported : m.specCpuOnly));
  const qualityLabel = speechQualityRatingLabel(model.quality_rating, t);
  if (qualityLabel) {
    specs.push(qualityLabel);
  }
  const license = typeof model.license === "string" ? model.license.trim() : "";
  if (license) {
    specs.push(license);
  }

  if (specs.length === 0) return null;

  return (
    <span
      className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] tabular-nums text-muted-foreground/80"
      data-speech-model-specs={model.id}
    >
      {specs.map((spec, idx) => (
        <span
          className="inline-flex items-center gap-1.5"
          key={`${idx}-${spec}`}
        >
          {idx > 0 ? <span aria-hidden="true">·</span> : null}
          <span>{spec}</span>
        </span>
      ))}
    </span>
  );
}

/** Quiet audio & memory spec micro-strip rendered under a local TTS model row. */
export function TtsModelSpecStrip({
  model,
}: {
  readonly model: TeamHubLocalTtsModel;
}) {
  const t = useT();
  const specs: string[] = [];

  if (model.sample_rate && model.sample_rate > 0) {
    const khz = Number((model.sample_rate / 1000).toFixed(1));
    specs.push(t(m.specSampleRateKhz, { khz }));
  }
  if (model.streaming) {
    specs.push(t(m.specStreaming));
  }
  const validVoicesCount = Array.isArray(model.voices)
    ? model.voices.filter(
        (v) =>
          v !== null &&
          typeof v === "object" &&
          !Array.isArray(v) &&
          typeof v.id === "string" &&
          v.id.trim().length > 0,
      ).length
    : 0;
  const voiceTotal =
    typeof model.voice_count === "number" &&
    Number.isFinite(model.voice_count) &&
    model.voice_count >= 0
      ? model.voice_count
      : validVoicesCount;
  if (voiceTotal > 0) {
    specs.push(t(m.specVoiceCount, { count: voiceTotal }));
  }
  if (model.supports_clone) {
    specs.push(t(m.specVoiceClone));
  }
  if (model.vram_estimate_bytes > 0) {
    specs.push(
      t(m.specEstVram, {
        size: formatSpeechSize(model.vram_estimate_bytes, t),
      }),
    );
  } else if (model.ram_estimate_bytes > 0) {
    specs.push(
      t(m.specEstRam, {
        size: formatSpeechSize(model.ram_estimate_bytes, t),
      }),
    );
  }
  specs.push(t(model.gpu_supported ? m.specGpuSupported : m.specCpuOnly));
  const license = typeof model.license === "string" ? model.license.trim() : "";
  if (license) {
    specs.push(license);
  }

  if (specs.length === 0) return null;

  return (
    <span
      className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] tabular-nums text-muted-foreground/80"
      data-tts-model-specs={model.id}
    >
      {specs.map((spec, idx) => (
        <span
          className="inline-flex items-center gap-1.5"
          key={`${idx}-${spec}`}
        >
          {idx > 0 ? <span aria-hidden="true">·</span> : null}
          <span>{spec}</span>
        </span>
      ))}
    </span>
  );
}
