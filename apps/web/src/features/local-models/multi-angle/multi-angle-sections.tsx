import {
  ArrowUpRight01Icon,
  CpuIcon,
  EyeIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubUpdateVoiceSettingsRequest } from "@/features/teamhub/teamhub-types";
import { VoiceLocalModelsSection } from "@/features/voice-settings/voice-local-models-section";
import { voiceInventoryItems } from "@/features/voice-settings/voice-inventory";
import {
  DEFAULT_VOICE_SETTINGS,
  localSpeechQueryOptions,
  updateVoiceSettings,
  visibleLocalSpeechModels,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import {
  actOnLocalComputerTts,
  localTtsQueryOptions,
} from "@/features/voice-settings/voice-tts-queries";
import { VoiceTtsSection } from "@/features/voice-settings/voice-tts-section";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";
import { useScopedActionLock } from "@/lib/use-scoped-action-lock";

import { localModelsMessages } from "../local-models.messages";
import {
  getMultimodalDownloadBlockedModelIds,
  isBusyMultimodalRow,
  isModelDownloadRowRestricted,
  normalizeMultimodalActionTargetKey,
  trimMultimodalTargetId,
  type LocalMultimodalActionRequest,
  type LocalMultimodalEngineView,
  type LocalMultimodalModelView,
  type LocalMultimodalStatusView,
} from "../local-models-queries";
import { formatGigabytes, type ModelCardGroup } from "../local-models-rules";
import { CustomModelsSection } from "./custom-models-section";
import type { LocalHardwareAccelView } from "./hardware-accel-queries";
import { localModelsMultiAngleMessages as m } from "./multi-angle.messages";
import type { LocalModelAngle } from "./model-angle-tabs";
import { formatOcrProviderLabel } from "./ocr-queries";
import { OcrTesterCard } from "./ocr-tester-card";
import { VadStatusCard } from "./vad-status-card";

const VALID_ENGINE_STATES = new Set<string>([
  "absent",
  "installing",
  "installed",
  "uninstalling",
  "failed",
]);
const VALID_MODEL_STATES = new Set<string>([
  "absent",
  "downloading",
  "installed",
  "removing",
  "failed",
]);
const VALID_DESTRUCTIVE_ENGINE_STATES = new Set<string>([
  "installed",
  "failed",
]);
const VALID_DESTRUCTIVE_MODEL_STATES = new Set<string>(["installed", "failed"]);

function isDestructiveTargetBlocked(
  row: { readonly job?: unknown; readonly state?: unknown },
  validStates: ReadonlySet<string>,
): boolean {
  if (isBusyMultimodalRow(row)) return true;
  if (typeof row.state !== "string") return true;
  return !validStates.has(row.state);
}

function isNonNullObject<T extends object>(
  value: T | null | undefined,
): value is T {
  return (
    value !== null &&
    value !== undefined &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function voiceSettingsPath(tenantId: string) {
  return `/t/${tenantId}/settings/voice`;
}

export function isVisionModelGroup(group: ModelCardGroup): boolean {
  const model = group.defaultEntry.model;
  if (model.vision) return true;
  if (
    Array.isArray(model.capabilities) &&
    model.capabilities.includes("vision")
  ) {
    return true;
  }
  return group.variants.some(
    (entry) =>
      entry.model.vision ||
      (Array.isArray(entry.model.capabilities) &&
        entry.model.capabilities.includes("vision")),
  );
}

export function ChatVisionFilterBar({
  totalCount,
  visionCount,
  visionOnly,
  onChangeVisionOnly,
}: {
  readonly onChangeVisionOnly: (visionOnly: boolean) => void;
  readonly totalCount: number;
  readonly visionCount: number;
  readonly visionOnly: boolean;
}) {
  const t = useT();
  return (
    <div
      aria-label={t(m.chatFilterAria)}
      className="mt-4 flex flex-wrap items-center gap-1.5"
      data-chat-vision-filter=""
      role="group"
    >
      <button
        aria-pressed={!visionOnly}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          !visionOnly
            ? "border-border bg-card text-foreground shadow-xs"
            : "border-border/60 bg-muted/35 text-muted-foreground hover:text-foreground",
        )}
        onClick={() => onChangeVisionOnly(false)}
        type="button"
      >
        {t(m.chatFilterAll, { count: totalCount })}
      </button>
      <button
        aria-pressed={visionOnly}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          visionOnly
            ? "border-border bg-card text-foreground shadow-xs"
            : "border-border/60 bg-muted/35 text-muted-foreground hover:text-foreground",
        )}
        data-vision-only-filter=""
        onClick={() => onChangeVisionOnly(true)}
        type="button"
      >
        <Icon icon={EyeIcon} size={13} />
        <span>{t(m.chatFilterVisionOnly, { count: visionCount })}</span>
      </button>
    </div>
  );
}

export function ChatVisionEmptyState({
  onReset,
}: {
  readonly onReset: () => void;
}) {
  const t = useT();
  return (
    <div className="mt-4 rounded-2xl border border-border bg-card px-5 py-6 text-center">
      <p className="text-sm font-medium text-foreground">
        {t(m.chatVisionEmptyTitle)}
      </p>
      <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
        {t(m.chatVisionEmptyBody)}
      </p>
      <div className="mt-4">
        <Button onClick={onReset} size="compact" tone="secondary">
          {t(m.chatVisionResetFilter)}
        </Button>
      </div>
    </div>
  );
}

/**
 * Compact speech & voice models summary strip rendered in the "All" view so
 * users see local ASR and TTS models alongside LLMs without duplicating the
 * full voice tables. Clicking either action jumps straight to the ASR or TTS tab.
 */
export function VoiceModelsOverviewCard({
  asrInstalled,
  asrTotal,
  onSelectAngle,
  tenantId,
  ttsInstalled,
  ttsTotal,
}: {
  readonly asrInstalled: number;
  readonly asrTotal: number | null;
  readonly onSelectAngle: (angle: LocalModelAngle) => void;
  readonly tenantId: string;
  readonly ttsInstalled: number;
  readonly ttsTotal: number | null;
}) {
  const t = useT();

  return (
    <section
      aria-label={t(m.voiceOverviewTitle)}
      className="mt-4 rounded-2xl border border-border bg-card px-4 py-3.5"
      data-voice-models-overview=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground">
            {t(m.voiceOverviewTitle)}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.voiceOverviewSubtitle)}
          </p>
        </div>
        <Link
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={voiceSettingsPath(tenantId)}
        >
          <span>{t(m.openVoiceSettingsLink)}</span>
          <Icon icon={ArrowUpRight01Icon} size={13} />
        </Link>
      </div>

      <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">
              {t(m.voiceOverviewAsrLabel)}
            </p>
            <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
              {asrTotal !== null
                ? t(m.voiceOverviewReadyCount, {
                    installed: asrInstalled,
                    total: asrTotal,
                  })
                : t(m.voiceOverviewNotLoaded)}
            </p>
          </div>
          <Button
            onClick={() => onSelectAngle("asr")}
            size="compact"
            tone="secondary"
          >
            {t(m.voiceOverviewManageAsr)}
          </Button>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">
              {t(m.voiceOverviewTtsLabel)}
            </p>
            <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
              {ttsTotal !== null
                ? t(m.voiceOverviewReadyCount, {
                    installed: ttsInstalled,
                    total: ttsTotal,
                  })
                : t(m.voiceOverviewNotLoaded)}
            </p>
          </div>
          <Button
            onClick={() => onSelectAngle("tts")}
            size="compact"
            tone="secondary"
          >
            {t(m.voiceOverviewManageTts)}
          </Button>
        </div>
      </div>
    </section>
  );
}

/**
 * Mounts the shared local ASR (`VoiceLocalModelsSection`) or local TTS
 * (`VoiceTtsSection`) library inside Settings › Models › Local model using
 * the exact same TanStack Query caches and mutations as Settings › Voice.
 */
export function VoiceModelsUnifiedSection({
  computerId,
  computerName,
  computerOffline,
  mode,
  tenantId,
}: {
  readonly computerId: string;
  readonly computerName: string;
  readonly computerOffline: boolean;
  readonly mode: "asr" | "tts";
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const policy = useVoiceMediaPolicy(tenantId, Boolean(tenantId));
  const localSpeechEnabled = policy?.local_speech_enabled === true;

  const voiceSettingsQuery = useQuery({
    ...voiceSettingsQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const settings = voiceSettingsQuery.data ?? DEFAULT_VOICE_SETTINGS;
  const settingsLock = useScopedActionLock(tenantId, computerId);

  const updateSettingsMutation = useMutation({
    mutationFn: async ({
      computerId: targetComputerId,
      forwardTtsConfigure,
      patch,
      tenantId: targetTenantId,
    }: {
      computerId: string;
      forwardTtsConfigure?: boolean;
      lockSeq: number;
      patch: TeamHubUpdateVoiceSettingsRequest;
      tenantId: string;
    }) => {
      const updated = await updateVoiceSettings(client, targetTenantId, patch);
      if (
        forwardTtsConfigure &&
        localSpeechEnabled &&
        !computerOffline &&
        targetComputerId
      ) {
        const configureBody: {
          action: "configure";
          model_id?: string;
          voice?: string;
        } = { action: "configure" };
        if (updated.tts_model_id) configureBody.model_id = updated.tts_model_id;
        if (updated.tts_voice) configureBody.voice = updated.tts_voice;
        if (configureBody.model_id || configureBody.voice) {
          await actOnLocalComputerTts(
            client,
            targetTenantId,
            targetComputerId,
            configureBody,
          ).catch(() => undefined);
        }
      }
      return updated;
    },
    onSettled: (_data, _error, vars) => {
      settingsLock.release(vars.lockSeq);
    },
    onSuccess: (updated, vars) => {
      queryClient.setQueryData(voiceSettingsQueryKey(vars.tenantId), updated);
    },
  });

  const savingSettings =
    updateSettingsMutation.isPending &&
    updateSettingsMutation.variables?.tenantId === tenantId &&
    updateSettingsMutation.variables?.computerId === computerId;

  const localAsrInUse = settings.speech_provider !== "cloud";
  const localTtsInUse = settings.tts_engine === "local";

  return (
    <div className="mt-4 space-y-4" data-voice-unified-panel={mode}>
      <div className="flex flex-wrap items-start justify-between gap-2 rounded-2xl border border-border bg-card px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium text-foreground">
            {mode === "asr"
              ? t(m.voiceSectionAsrTitle)
              : t(m.voiceSectionTtsTitle)}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {mode === "asr"
              ? t(m.voiceSectionAsrDesc)
              : t(m.voiceSectionTtsDesc)}
          </p>
        </div>
        <Link
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={voiceSettingsPath(tenantId)}
        >
          <span>{t(m.openVoiceSettingsLink)}</span>
          <Icon icon={ArrowUpRight01Icon} size={13} />
        </Link>
      </div>

      {mode === "asr" ? (
        <VadStatusCard
          computerId={computerId}
          offline={computerOffline}
          tenantId={tenantId}
        />
      ) : null}

      {!localSpeechEnabled ? (
        <section
          className="rounded-2xl border border-border bg-card px-4 py-4"
          data-voice-local-disabled=""
        >
          <p className="text-sm font-medium text-foreground">
            {t(m.voiceLocalSpeechDisabledTitle)}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t(m.voiceLocalSpeechDisabledBody)}
          </p>
        </section>
      ) : mode === "asr" ? (
        <VoiceLocalModelsSection
          computerId={computerId}
          computerName={computerName}
          computerOffline={computerOffline}
          localInUse={localAsrInUse}
          tenantId={tenantId}
        />
      ) : (
        <VoiceTtsSection
          computerId={computerId}
          computerName={computerName}
          computerOffline={computerOffline}
          localInUse={localTtsInUse}
          localSpeech={localSpeechEnabled}
          onUpdateSettings={(patch, options) => {
            const token = settingsLock.tryAcquire(tenantId, computerId);
            if (!token) return;
            try {
              updateSettingsMutation.mutate({
                computerId: token.computerId,
                forwardTtsConfigure: options?.forwardTtsConfigure,
                lockSeq: token.seq,
                patch,
                tenantId: token.tenantId,
              });
            } catch (error) {
              settingsLock.release(token.seq);
              throw error;
            }
          }}
          savingSettings={savingSettings}
          settings={settings}
          tenantId={tenantId}
        />
      )}
    </div>
  );
}

/**
 * Shared hook to read live ASR and TTS model counts for angle tab badges
 * without breaking or duplicating Voice settings query keys. Gates local
 * speech/TTS queries behind `voice-media-policy.local_speech_enabled` so
 * servers without local speech enabled never emit 503 console errors.
 */
export function useVoiceModelCounts({
  computerId,
  enabled,
  tenantId,
}: {
  readonly computerId: string;
  readonly enabled: boolean;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const policy = useVoiceMediaPolicy(
    tenantId,
    Boolean(enabled && tenantId && computerId),
  );
  const localSpeechEnabled = Boolean(
    enabled && tenantId && computerId && policy?.local_speech_enabled === true,
  );
  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId),
    enabled: localSpeechEnabled,
  });
  const ttsQuery = useQuery({
    ...localTtsQueryOptions(client, tenantId, computerId),
    enabled: localSpeechEnabled,
  });

  const asrModels =
    speechQuery.data?.available === true
      ? visibleLocalSpeechModels(speechQuery.data.models ?? [])
      : null;
  const ttsModels =
    ttsQuery.data?.available === true
      ? voiceInventoryItems(ttsQuery.data.models)
      : null;

  return {
    asrInstalled: asrModels
      ? asrModels.filter(
          (item) =>
            item.state === "idle" ||
            item.state === "loaded" ||
            item.state === "loading",
        ).length
      : 0,
    asrTotal: asrModels ? asrModels.length : null,
    ttsInstalled: ttsModels
      ? ttsModels.filter(
          (item) =>
            item.state === "idle" ||
            item.state === "loaded" ||
            item.state === "loading",
        ).length
      : 0,
    ttsTotal: ttsModels ? ttsModels.length : null,
  };
}

function localizedEngineDescription(
  engine: LocalMultimodalEngineView,
  t: Translate,
): string | null {
  switch (
    typeof engine.id === "string" ? trimMultimodalTargetId(engine.id) : ""
  ) {
    case "omlx":
      return t(m.engineDescOmlx);
    case "mflux":
      return t(m.engineDescMflux);
    case "mlx-video":
      return t(m.engineDescMlxVideo);
    case "onnx-runtime":
      return t(m.engineDescOnnxRuntime);
    default:
      return typeof engine.description === "string" && engine.description.trim()
        ? engine.description
        : null;
  }
}

function localizedUnsupportedReason(
  supportedPlatforms: readonly string[] | undefined,
  rawReason: string | undefined,
  t: Translate,
): string | null {
  const normalized = Array.isArray(supportedPlatforms)
    ? supportedPlatforms
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
    : [];
  if (normalized.length === 1 && normalized[0] === "darwin/arm64") {
    return t(m.unsupportedRequiresAppleSilicon);
  }
  if (normalized.length > 0) {
    return t(m.unsupportedPlatformsList, { platforms: normalized.join(", ") });
  }
  return typeof rawReason === "string" && rawReason.trim() ? rawReason : null;
}

function CrossPlatformEngineRow({
  canMutate,
  engine,
  onnxAccelBadgeText,
  onManageAction,
  pendingTargetKey,
  targetBusy,
  targetUninstallBlocked,
}: {
  readonly canMutate: boolean;
  readonly engine: LocalMultimodalEngineView;
  readonly onnxAccelBadgeText?: string | null;
  readonly onManageAction?: (request: LocalMultimodalActionRequest) => void;
  readonly pendingTargetKey?: string | null;
  readonly targetBusy: boolean;
  readonly targetUninstallBlocked: boolean;
}) {
  const t = useT();
  const lm = localModelsMessages;
  const supported =
    engine.supported === undefined ? true : engine.supported === true;
  const installed = engine.installed === true;
  const running = engine.running === true;
  const canInstall = engine.can_install === true;
  const canUninstall = engine.can_uninstall === true;
  const supportsServiceControl = engine.supports_service_control === true;
  const engineId = typeof engine.id === "string" ? engine.id : "";
  const engineTargetId = trimMultimodalTargetId(engineId);
  const engineName =
    typeof engine.name === "string" && engine.name.trim()
      ? engine.name
      : engineId;
  const engineVersion =
    typeof engine.version === "string" && engine.version.trim()
      ? engine.version
      : null;
  const isOnnx = engineTargetId === "onnx-runtime";
  const key = `engine:${engineTargetId}`;
  const pending = normalizeMultimodalActionTargetKey(pendingTargetKey) === key;
  const engineState: string | undefined =
    typeof engine.state === "string" ? engine.state : undefined;
  const engineStateBusy = targetBusy || isBusyMultimodalRow(engine);
  const busy = pending || engineStateBusy;
  const canSafelyUninstall =
    !targetUninstallBlocked &&
    installed &&
    canUninstall &&
    !engineStateBusy &&
    engineState !== undefined &&
    VALID_DESTRUCTIVE_ENGINE_STATES.has(engineState);

  return (
    <div
      className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5"
      data-cross-platform-engine={engineId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-foreground">
            {engineName}
          </span>
          {engineVersion ? (
            <span className="text-[11px] tabular-nums text-muted-foreground">
              v{engineVersion}
            </span>
          ) : null}
          <span
            className={cn(
              "inline-flex items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
              installed
                ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                : supported
                  ? "bg-muted text-muted-foreground"
                  : "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
            )}
          >
            {running
              ? t(lm.multimodalEngineRunning)
              : installed
                ? t(lm.multimodalEngineInstalledManaged)
                : supported
                  ? t(lm.multimodalRuntimeNotInstalled)
                  : t(m.engineUnsupportedBadge)}
          </span>
          <span className="inline-flex items-center rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {isOnnx
              ? t(m.engineBadgeCrossPlatform)
              : t(m.engineBadgeAppleSiliconMlx)}
          </span>
          {isOnnx && onnxAccelBadgeText ? (
            <span
              className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground"
              data-onnx-accel-badge=""
            >
              <Icon icon={CpuIcon} size={11} />
              <span>{onnxAccelBadgeText}</span>
            </span>
          ) : null}
        </div>

        {canMutate && onManageAction ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {!installed && canInstall ? (
              <Button
                aria-label={t(a11y.installEngineTarget, { name: engineName })}
                disabled={busy}
                loading={pending}
                onClick={() =>
                  onManageAction({
                    action: "install",
                    target_id: engineId,
                    target_type: "engine",
                  })
                }
                size="compact"
                tone="primary"
              >
                {t(lm.multimodalActionInstallEngine)}
              </Button>
            ) : null}
            {installed && supportsServiceControl ? (
              running ? (
                engine.origin === "managed" ? (
                  <Button
                    aria-label={t(a11y.stopEngineTarget, { name: engineName })}
                    disabled={busy}
                    loading={pending}
                    onClick={() =>
                      onManageAction({
                        action: "stop",
                        target_id: engineId,
                        target_type: "engine",
                      })
                    }
                    size="compact"
                    tone="subtle"
                  >
                    {t(lm.multimodalActionStopEngine)}
                  </Button>
                ) : null
              ) : (
                <Button
                  aria-label={t(a11y.startEngineTarget, { name: engineName })}
                  disabled={busy}
                  loading={pending}
                  onClick={() =>
                    onManageAction({
                      action: "start",
                      target_id: engineId,
                      target_type: "engine",
                    })
                  }
                  size="compact"
                  tone="secondary"
                >
                  {t(lm.multimodalActionStartEngine)}
                </Button>
              )
            ) : null}
            {canSafelyUninstall ? (
              <Button
                aria-label={t(a11y.uninstallEngineTarget, {
                  name: engineName,
                })}
                data-voice-risk="never"
                disabled={busy}
                loading={pending}
                onClick={() => {
                  if (!canSafelyUninstall || busy) return;
                  onManageAction({
                    action: "uninstall",
                    target_id: engineId,
                    target_type: "engine",
                  });
                }}
                size="compact"
                tone="danger"
              >
                {t(lm.multimodalActionUninstallEngine)}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {(() => {
        const desc = localizedEngineDescription(engine, t);
        return desc ? (
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {desc}
          </p>
        ) : null;
      })()}
      {!supported
        ? (() => {
            const reason = localizedUnsupportedReason(
              engine.supported_platforms,
              engine.unsupported_reason,
              t,
            );
            return reason ? (
              <p className="mt-1 text-[11px] text-(--app-status-warning-text)">
                {reason}
              </p>
            ) : null;
          })()
        : null}
    </div>
  );
}

function CrossPlatformModelRow({
  canMutate,
  model,
  onManageAction,
  pendingTargetKey,
  targetBusy,
  targetDownloadBlocked,
  targetRemoveBlocked,
}: {
  readonly canMutate: boolean;
  readonly model: LocalMultimodalModelView;
  readonly onManageAction?: (request: LocalMultimodalActionRequest) => void;
  readonly pendingTargetKey?: string | null;
  readonly targetBusy: boolean;
  readonly targetDownloadBlocked: boolean;
  readonly targetRemoveBlocked: boolean;
}) {
  const t = useT();
  const lm = localModelsMessages;
  const supported =
    model.supported === undefined ? true : model.supported === true;
  const installed = model.installed === true;
  const canDownload = model.can_download === true;
  const canRemove = model.can_remove === true;
  const modelId = typeof model.id === "string" ? model.id : "";
  const modelTargetId = trimMultimodalTargetId(modelId);
  const modelName =
    typeof model.name === "string" && model.name.trim() ? model.name : modelId;
  const quantization =
    typeof model.quantization === "string" ? model.quantization : "";
  const isOnnx =
    typeof model.engine === "string" &&
    trimMultimodalTargetId(model.engine) === "onnx-runtime";
  const key = `model:${modelTargetId}`;
  const pending = normalizeMultimodalActionTargetKey(pendingTargetKey) === key;
  const modelState: string | undefined =
    typeof model.state === "string" ? model.state : undefined;
  const modelStateBusy = targetBusy || isBusyMultimodalRow(model);
  const busy = pending || modelStateBusy;
  const canSafelyDownload =
    !targetDownloadBlocked &&
    !installed &&
    model.state !== "downloading" &&
    !modelStateBusy &&
    canDownload;
  const canSafelyRemove =
    !targetRemoveBlocked &&
    installed &&
    canRemove &&
    !modelStateBusy &&
    modelState !== undefined &&
    VALID_DESTRUCTIVE_MODEL_STATES.has(modelState);
  const diskBytes =
    typeof model.disk_bytes === "number" && Number.isFinite(model.disk_bytes)
      ? model.disk_bytes
      : 0;
  const estimatedDiskBytes =
    typeof model.estimated_disk_bytes === "number" &&
    Number.isFinite(model.estimated_disk_bytes)
      ? model.estimated_disk_bytes
      : 0;
  const displayBytes =
    installed && diskBytes > 0 ? diskBytes : estimatedDiskBytes;
  const upstreamRepos =
    typeof model.upstream_repo_id === "string"
      ? model.upstream_repo_id
          .split("+")
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
  const artifactsCount =
    typeof model.artifacts_count === "number" &&
    Number.isFinite(model.artifacts_count)
      ? model.artifacts_count
      : 0;
  const job = isNonNullObject(model.job) ? model.job : undefined;
  const jobDone =
    typeof job?.done_bytes === "number" && Number.isFinite(job.done_bytes)
      ? job.done_bytes
      : 0;
  const jobTotal =
    typeof job?.total_bytes === "number" && Number.isFinite(job.total_bytes)
      ? job.total_bytes
      : 0;
  const progressPct =
    model.state === "downloading" && jobTotal > 0
      ? Math.max(2, Math.min(100, Math.round((jobDone / jobTotal) * 100)))
      : null;
  const errorMessage =
    isNonNullObject(model.error) &&
    typeof model.error.message === "string" &&
    model.error.message.trim()
      ? model.error.message
      : null;

  return (
    <li
      className="rounded-xl border border-border/60 bg-background/50 px-3 py-2.5"
      data-cross-platform-model={modelId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-xs font-medium text-foreground">
              {modelName}
            </span>
            <span
              className={cn(
                "inline-flex items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
                installed
                  ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                  : supported
                    ? "bg-muted text-muted-foreground"
                    : "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
              )}
            >
              {installed
                ? t(lm.multimodalModelInstalled)
                : supported
                  ? t(lm.multimodalModelNotInstalled)
                  : t(m.engineUnsupportedBadge)}
            </span>
            <span className="inline-flex items-center rounded-md border border-border/70 bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {isOnnx
                ? t(m.modelBadgeCrossPlatformOnnx)
                : t(m.modelBadgeAppleSiliconMlx)}
            </span>
            {artifactsCount > 1 ? (
              <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                {t(m.modelMultiArtifactBadge, { count: artifactsCount })}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
            <span>{quantization}</span>
            <span aria-hidden>·</span>
            <span>{formatGigabytes(displayBytes, t)}</span>
            {upstreamRepos.length === 1 ? (
              <>
                <span aria-hidden>·</span>
                <span className="truncate">
                  {t(m.modelOriginRepoLabel, { repo: upstreamRepos[0]! })}
                </span>
              </>
            ) : null}
          </div>
          {upstreamRepos.length > 1 ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {upstreamRepos.map((repo) => (
                <span
                  className="inline-flex max-w-full items-center break-all rounded-md border border-border/60 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                  key={repo}
                >
                  {repo}
                </span>
              ))}
            </div>
          ) : null}
          {progressPct !== null ? (
            <div className="mt-2 space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-foreground/75 transition-[width] duration-200"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <p className="text-[10px] tabular-nums text-muted-foreground">
                {t(m.modelJobProgressLabel, {
                  done: formatGigabytes(jobDone, t),
                  total: formatGigabytes(jobTotal, t),
                })}
              </p>
            </div>
          ) : null}
          {model.state === "failed" && errorMessage ? (
            <p className="mt-1 text-[11px] text-(--app-status-danger-text)">
              {errorMessage}
            </p>
          ) : null}
        </div>

        {canMutate && onManageAction ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {model.state === "downloading" ? (
              <Button
                aria-label={t(a11y.cancelModelTarget, { name: modelName })}
                disabled={pending}
                loading={pending}
                onClick={() =>
                  onManageAction({
                    action: "cancel",
                    target_id: modelId,
                    target_type: "model",
                  })
                }
                size="compact"
                tone="subtle"
              >
                {t(lm.multimodalActionCancel)}
              </Button>
            ) : null}
            {canSafelyDownload ? (
              <Button
                aria-label={t(a11y.downloadModelTarget, { name: modelName })}
                disabled={busy}
                loading={pending}
                onClick={() => {
                  if (!canSafelyDownload || busy) return;
                  onManageAction({
                    action: "download",
                    target_id: modelId,
                    target_type: "model",
                  });
                }}
                size="compact"
                tone="secondary"
              >
                {t(lm.multimodalActionDownloadModel)}
              </Button>
            ) : null}
            {canSafelyRemove ? (
              <Button
                aria-label={t(a11y.removeModelTarget, { name: modelName })}
                data-voice-risk="never"
                disabled={busy}
                loading={pending}
                onClick={() => {
                  if (!canSafelyRemove || busy) return;
                  onManageAction({
                    action: "remove",
                    target_id: modelId,
                    target_type: "model",
                  });
                }}
                size="compact"
                tone="danger"
              >
                {t(lm.multimodalActionRemoveModel)}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {!supported
        ? (() => {
            const reason = localizedUnsupportedReason(
              model.supported_platforms,
              model.unsupported_reason,
              t,
            );
            return reason ? (
              <p className="mt-1 text-[11px] text-(--app-status-warning-text)">
                {reason}
              </p>
            ) : null;
          })()
        : null}
    </li>
  );
}

/**
 * Renders cross-platform capability cards for non-unified hosts (Windows,
 * Linux, Intel macOS) as well as focused Retrieval, OCR, or Image & Video tabs
 * so capability visibility never silently disappears on any host.
 */
export function MultiAngleMultimodalPanel({
  actionError,
  focus,
  hardwareAccel,
  liveStatus,
  offline,
  onManageAction,
  pendingTargetKey,
  readOnly,
}: {
  readonly actionError?: string | null;
  readonly focus: "all" | "media" | "ocr" | "retrieval";
  readonly hardwareAccel?: LocalHardwareAccelView | null;
  readonly liveStatus?: LocalMultimodalStatusView | null;
  readonly offline: boolean;
  readonly onManageAction?: (request: LocalMultimodalActionRequest) => void;
  readonly pendingTargetKey?: string | null;
  readonly readOnly: boolean;
}) {
  const t = useT();
  const allEngines = (
    Array.isArray(liveStatus?.engines) ? liveStatus.engines : []
  ).filter(
    (eng) =>
      isNonNullObject(eng) &&
      typeof eng.id === "string" &&
      trimMultimodalTargetId(eng.id).length > 0,
  );
  const allModels = (
    Array.isArray(liveStatus?.models) ? liveStatus.models : []
  ).filter(
    (mdl) =>
      isNonNullObject(mdl) &&
      typeof mdl.id === "string" &&
      trimMultimodalTargetId(mdl.id).length > 0,
  );
  const busyEngineIds = new Set<string>();
  const blockedEngineUninstallIds = new Set<string>();
  for (const eng of allEngines) {
    const engineTargetId = trimMultimodalTargetId(eng.id);
    if (isBusyMultimodalRow(eng)) {
      busyEngineIds.add(engineTargetId);
    }
    if (isDestructiveTargetBlocked(eng, VALID_ENGINE_STATES)) {
      blockedEngineUninstallIds.add(engineTargetId);
    }
  }
  const busyModelIds = new Set<string>();
  const blockedModelRemoveIds = new Set<string>();
  const blockedModelDownloadIds = new Set<string>(
    getMultimodalDownloadBlockedModelIds(liveStatus),
  );
  for (const mdl of allModels) {
    const modelTargetId = trimMultimodalTargetId(mdl.id);
    if (isBusyMultimodalRow(mdl)) {
      busyModelIds.add(modelTargetId);
    }
    if (isDestructiveTargetBlocked(mdl, VALID_MODEL_STATES)) {
      blockedModelRemoveIds.add(modelTargetId);
    }
    if (isModelDownloadRowRestricted(mdl)) {
      blockedModelDownloadIds.add(modelTargetId);
    }
  }
  const engines = allEngines.filter((eng) => {
    if (focus === "all") return true;
    const engineTargetId = trimMultimodalTargetId(eng.id);
    if (focus === "retrieval") {
      return eng.modality === "retrieval" || engineTargetId === "onnx-runtime";
    }
    if (focus === "ocr") {
      return eng.modality === "ocr" || engineTargetId === "onnx-runtime";
    }
    return eng.modality === "image" || eng.modality === "video";
  });
  const models = allModels.filter((mdl) => {
    if (focus === "all") return true;
    if (focus === "retrieval") return mdl.modality === "retrieval";
    if (focus === "ocr") return mdl.modality === "ocr";
    return mdl.modality === "image" || mdl.modality === "video";
  });
  const canMutate = Boolean(
    liveStatus?.available === true &&
    liveStatus?.management_available === true &&
    !offline &&
    !readOnly &&
    onManageAction,
  );
  const ocrActiveProvider =
    isNonNullObject(liveStatus?.ocr) &&
    typeof liveStatus.ocr.active_provider === "string" &&
    liveStatus.ocr.active_provider.trim()
      ? liveStatus.ocr.active_provider
      : undefined;
  const onnxAccelBadgeText = (() => {
    if (hardwareAccel?.enabled === false) {
      return t(m.engineBadgeOnnxAccel, { backend: t(m.backendLabelCpu) });
    }
    if (focus === "ocr" && ocrActiveProvider) {
      return t(m.engineBadgeOnnxAccel, {
        backend: formatOcrProviderLabel(ocrActiveProvider, t),
      });
    }
    return t(m.engineBadgeFollowsHardwareAccel);
  })();

  const title =
    focus === "retrieval"
      ? t(m.retrievalSectionTitle)
      : focus === "ocr"
        ? t(m.ocrSectionTitle)
        : focus === "media"
          ? t(m.mediaSectionTitle)
          : t(m.crossPlatformTitle);
  const subtitle =
    focus === "retrieval"
      ? t(m.retrievalSectionDesc)
      : focus === "ocr"
        ? t(m.ocrSectionDesc)
        : focus === "media"
          ? t(m.mediaSectionDesc)
          : t(m.crossPlatformDesc);

  return (
    <section
      aria-label={title}
      className="mt-4 rounded-2xl border border-border bg-card px-4 py-3.5"
      data-multi-angle-multimodal={focus}
    >
      <h2 className="text-sm font-medium text-foreground">{title}</h2>
      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
        {subtitle}
      </p>

      {actionError ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">{actionError}</FormFeedback>
        </div>
      ) : null}

      {engines.length === 0 && models.length === 0 ? (
        <p className="mt-3 rounded-xl border border-border/60 bg-muted/25 px-3 py-3 text-xs text-muted-foreground">
          {offline ? t(m.multimodalEmptyConnect) : t(m.multimodalNoEnginesYet)}
        </p>
      ) : (
        <div className="mt-3 space-y-2.5">
          {engines.length > 0 ? (
            <div
              className={cn(
                "grid gap-2.5",
                engines.length > 1 && "sm:grid-cols-2",
              )}
            >
              {engines.map((engine) => {
                const engineTargetId = trimMultimodalTargetId(engine.id);
                return (
                  <CrossPlatformEngineRow
                    canMutate={canMutate}
                    engine={engine}
                    key={engine.id}
                    onnxAccelBadgeText={onnxAccelBadgeText}
                    onManageAction={onManageAction}
                    pendingTargetKey={pendingTargetKey}
                    targetBusy={busyEngineIds.has(engineTargetId)}
                    targetUninstallBlocked={blockedEngineUninstallIds.has(
                      engineTargetId,
                    )}
                  />
                );
              })}
            </div>
          ) : null}
          {models.length > 0 ? (
            <ul className="space-y-2">
              {models.map((model) => {
                const modelTargetId = trimMultimodalTargetId(model.id);
                return (
                  <CrossPlatformModelRow
                    canMutate={canMutate}
                    key={`${typeof model.engine === "string" ? model.engine : ""}:${model.id}`}
                    model={model}
                    onManageAction={onManageAction}
                    pendingTargetKey={pendingTargetKey}
                    targetBusy={busyModelIds.has(modelTargetId)}
                    targetDownloadBlocked={blockedModelDownloadIds.has(
                      modelTargetId,
                    )}
                    targetRemoveBlocked={blockedModelRemoveIds.has(
                      modelTargetId,
                    )}
                  />
                );
              })}
            </ul>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function OcrAnglePanel({
  actionError,
  computerId,
  hardwareAccel,
  liveStatus,
  offline,
  onManageAction,
  onOpenVisionModels,
  pendingTargetKey,
  readOnly,
  tenantId,
}: {
  readonly actionError?: string | null;
  readonly computerId: string;
  readonly hardwareAccel?: LocalHardwareAccelView | null;
  readonly liveStatus?: LocalMultimodalStatusView | null;
  readonly offline: boolean;
  readonly onManageAction?: (request: LocalMultimodalActionRequest) => void;
  readonly onOpenVisionModels: () => void;
  readonly pendingTargetKey?: string | null;
  readonly readOnly: boolean;
  readonly tenantId: string;
}) {
  return (
    <div data-ocr-angle-panel="">
      <MultiAngleMultimodalPanel
        actionError={actionError}
        focus="ocr"
        hardwareAccel={hardwareAccel}
        liveStatus={liveStatus}
        offline={offline}
        onManageAction={onManageAction}
        pendingTargetKey={pendingTargetKey}
        readOnly={readOnly}
      />
      <OcrTesterCard
        computerId={computerId}
        hardwareAccel={hardwareAccel}
        liveStatus={liveStatus}
        offline={offline}
        onManageAction={onManageAction}
        onOpenVisionModels={onOpenVisionModels}
        pendingTargetKey={pendingTargetKey}
        readOnly={readOnly}
        tenantId={tenantId}
      />
    </div>
  );
}

export function CustomModelsAnglePanel({
  computerId,
  offline = false,
  onSwitchToByok,
  readOnly,
  tenantId,
}: {
  readonly computerId: string;
  readonly offline?: boolean;
  readonly onSwitchToByok?: () => void;
  readonly readOnly: boolean;
  readonly tenantId: string;
}) {
  return (
    <CustomModelsSection
      computerId={computerId}
      offline={offline}
      onSwitchToByok={onSwitchToByok}
      readOnly={readOnly}
      tenantId={tenantId}
    />
  );
}
