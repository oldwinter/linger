import {
  Add01Icon,
  Cancel01Icon,
  InformationCircleIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import type { Message } from "@/i18n/messages";
import { cn } from "@/lib/cn";

import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS,
  MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS,
  detectUiPlatform,
  normalizeCallDetectorCapability,
  normalizeCallDetectorSettings,
  normalizeCallDetectorState,
  normalizeExcludedAppEntry,
  normalizeExcludedApps,
  safeBridgeInvoke,
  safeBridgeListener,
  safeBridgeSubscribe,
  type DesktopMeetingCallDetectorBridge,
  type MeetingCallDetectorPlatformCapability,
  type MeetingCallDetectorSettings,
  type MeetingCallDetectorSettingsPatch,
} from "./desktop-bridges";
import {
  dictationCallCaptureMessages as m,
  useDictationT,
} from "./dictation-call-capture-copy";
import { CaptureSwitch } from "./global-dictation-cards";
import { isImeCompositionEvent } from "./shortcut-format";

const DELAY_PRESETS = [5, 15, 30, 60] as const;
const AUTO_STOP_GRACE_OPTIONS = [5, 10, 20, 30, 60] as const;

interface QuickMeetingAppChip {
  readonly id: string;
  readonly token: string;
  readonly aliases: readonly string[];
  readonly label: Message<string>;
}

// Aligned 1:1 with apps/desktop/src/main/meeting-call-detector-lingerx/catalog.ts
const QUICK_EXCLUDED_APPS: readonly QuickMeetingAppChip[] = [
  {
    id: "zoom",
    token: "zoom",
    aliases: ["zoom", "us.zoom.xos", "zoom.us", "zoom workplace"],
    label: m.appZoom,
  },
  {
    id: "tencent-meeting",
    token: "tencent-meeting",
    aliases: [
      "tencent-meeting",
      "tencent meeting",
      "wemeet",
      "voov meeting",
      "\u817e\u8baf\u4f1a\u8bae",
    ],
    label: m.appTencentMeeting,
  },
  {
    id: "feishu-lark",
    token: "feishu-lark",
    aliases: ["feishu-lark", "feishu", "lark", "\u98de\u4e66"],
    label: m.appFeishu,
  },
  {
    id: "microsoft-teams",
    token: "microsoft-teams",
    aliases: ["microsoft-teams", "microsoft teams", "msteams", "teams"],
    label: m.appTeams,
  },
  {
    id: "wechat",
    token: "wechat",
    aliases: ["wechat", "weixin", "\u5fae\u4fe1"],
    label: m.appWechat,
  },
  {
    id: "slack",
    token: "slack",
    aliases: ["slack", "slack huddle"],
    label: m.appSlack,
  },
  {
    id: "discord",
    token: "discord",
    aliases: ["discord"],
    label: m.appDiscord,
  },
  {
    id: "facetime",
    token: "facetime",
    aliases: ["facetime"],
    label: m.appFaceTime,
  },
  {
    id: "webex",
    token: "webex",
    aliases: ["webex", "cisco webex"],
    label: m.appWebex,
  },
  {
    id: "google-meet",
    token: "google-meet",
    aliases: ["google-meet", "google meet", "meet.google.com"],
    label: m.appGoogleMeet,
  },
];

function quickAppMatchSet(chip: QuickMeetingAppChip): ReadonlySet<string> {
  return new Set(chip.aliases.map((item) => item.toLowerCase()));
}

function displayExcludedLabel(
  entry: string,
  t: (message: Message<string>) => string,
): string {
  const lower = entry.toLowerCase();
  const matched = QUICK_EXCLUDED_APPS.find((chip) =>
    quickAppMatchSet(chip).has(lower),
  );
  return matched ? t(matched.label) : entry;
}

function unsupportedReasonMessage(platform: string): Message<string> {
  if (platform === "darwin") return m.callCaptureUnsupportedDarwin;
  if (platform === "win32") return m.callCaptureUnsupportedWindows;
  if (platform === "linux") return m.callCaptureUnsupportedLinux;
  return m.callCaptureUnsupportedGeneric;
}

export interface CallCaptureSettingsSectionProps {
  readonly bridge: DesktopMeetingCallDetectorBridge;
}

function useCallCaptureSettingsController(
  bridge: DesktopMeetingCallDetectorBridge,
) {
  const [settings, setSettings] = useState<MeetingCallDetectorSettings>(() => ({
    ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  }));
  const [capability, setCapability] =
    useState<MeetingCallDetectorPlatformCapability>(() => ({
      supported: true,
      platform: detectUiPlatform(),
      mode: "native_coreaudio_probe",
    }));
  const [draftDelay, setDraftDelay] = useState<number>(
    DEFAULT_MEETING_CALL_DETECTOR_SETTINGS.detectDelaySeconds,
  );
  const [excludedInput, setExcludedInput] = useState("");
  const [excludedError, setExcludedError] = useState<
    "invalid" | "duplicate" | "limit" | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);

  const mountedRef = useRef(true);
  const mutationRevisionRef = useRef(0);
  const saveLockRef = useRef(false);
  const draggingDelayRef = useRef(false);
  const draftDelayRef = useRef(draftDelay);
  const isComposingRef = useRef(false);

  useEffect(() => {
    draftDelayRef.current = draftDelay;
  }, [draftDelay]);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    let receivedPush = false;
    const hydrationRevision = mutationRevisionRef.current;

    const unsubscribe = safeBridgeSubscribe(() =>
      bridge.subscribeState(
        safeBridgeListener((nextRaw) => {
          const next = normalizeCallDetectorState(nextRaw);
          if (cancelled || !mountedRef.current || !next) return;
          receivedPush = true;
          mutationRevisionRef.current += 1;
          setSettings(next.settings);
          if (!draggingDelayRef.current) {
            setDraftDelay(next.settings.detectDelaySeconds);
          }
          if (next.platformCapability) {
            setCapability(next.platformCapability);
          }
        }),
      ),
    );

    void Promise.all([
      safeBridgeInvoke(() => bridge.getSettings()).catch(() => null),
      safeBridgeInvoke(() => bridge.getCapability()).catch(() => null),
      safeBridgeInvoke(() => bridge.getState()).catch(() => null),
    ]).then(([initialSettingsRaw, initialCap, initialStateRaw]) => {
      if (cancelled || !mountedRef.current || receivedPush) return;
      const normalizedState = normalizeCallDetectorState(initialStateRaw);
      const normalizedCap = normalizeCallDetectorCapability(initialCap);
      if (normalizedCap) {
        setCapability(normalizedCap);
      } else if (normalizedState?.platformCapability) {
        setCapability(normalizedState.platformCapability);
      }
      if (mutationRevisionRef.current !== hydrationRevision) return;
      const nextSettings = initialSettingsRaw
        ? normalizeCallDetectorSettings(initialSettingsRaw)
        : normalizedState?.settings;
      if (nextSettings) {
        setSettings(nextSettings);
        if (!draggingDelayRef.current) {
          setDraftDelay(nextSettings.detectDelaySeconds);
        }
      }
    });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      unsubscribe();
    };
  }, [bridge]);

  const applyPatch = useCallback(
    async (patch: MeetingCallDetectorSettingsPatch): Promise<boolean> => {
      if (saveLockRef.current) return false;
      saveLockRef.current = true;
      setSaving(true);
      setSaveError(false);
      try {
        const updatedRaw = await safeBridgeInvoke(() =>
          bridge.updateSettings(patch),
        );
        const updated = normalizeCallDetectorSettings(updatedRaw);
        if (!mountedRef.current) return false;
        mutationRevisionRef.current += 1;
        setSettings(updated);
        if (!draggingDelayRef.current) {
          setDraftDelay(updated.detectDelaySeconds);
        }
        return true;
      } catch {
        if (mountedRef.current) setSaveError(true);
        return false;
      } finally {
        saveLockRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [bridge],
  );

  const commitDelay = useCallback(
    (nextSeconds: number) => {
      const clamped = Math.min(
        MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
        Math.max(MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS, nextSeconds),
      );
      setDraftDelay(clamped);
      if (clamped !== settings.detectDelaySeconds) {
        void applyPatch({ detectDelaySeconds: clamped });
      }
    },
    [applyPatch, settings.detectDelaySeconds],
  );

  const normalizedExcluded = normalizeExcludedApps(settings.excludedApps);
  const unsupported = !capability.supported;
  const controlsDisabled = saving || unsupported;

  async function handleAddExcluded() {
    if (controlsDisabled || saveLockRef.current) return;
    setExcludedError(null);
    const normalized = normalizeExcludedAppEntry(excludedInput);
    if (!normalized) {
      setExcludedError("invalid");
      return;
    }
    if (normalizedExcluded.includes(normalized)) {
      setExcludedError("duplicate");
      return;
    }
    if (normalizedExcluded.length >= MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS) {
      setExcludedError("limit");
      return;
    }
    const ok = await applyPatch({
      excludedApps: [...normalizedExcluded, normalized],
    });
    if (ok && mountedRef.current) {
      setExcludedInput("");
    }
  }

  function handleRemoveExcluded(target: string) {
    if (controlsDisabled || saveLockRef.current) return;
    setExcludedError(null);
    const next = normalizedExcluded.filter((item) => item !== target);
    void applyPatch({ excludedApps: next });
  }

  function handleToggleQuickChip(chip: QuickMeetingAppChip) {
    if (controlsDisabled || saveLockRef.current) return;
    setExcludedError(null);
    const matchSet = quickAppMatchSet(chip);
    const active = normalizedExcluded.some((item) => matchSet.has(item));
    if (active) {
      const next = normalizedExcluded.filter((item) => !matchSet.has(item));
      void applyPatch({ excludedApps: next });
      return;
    }
    if (normalizedExcluded.length >= MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS) {
      setExcludedError("limit");
      return;
    }
    void applyPatch({ excludedApps: [...normalizedExcluded, chip.token] });
  }

  return {
    applyPatch,
    capability,
    commitDelay,
    controlsDisabled,
    draftDelay,
    draftDelayRef,
    draggingDelayRef,
    excludedError,
    excludedInput,
    handleAddExcluded,
    handleRemoveExcluded,
    handleToggleQuickChip,
    isComposingRef,
    normalizedExcluded,
    saveError,
    setDraftDelay,
    setExcludedError,
    setExcludedInput,
    settings,
    unsupported,
  };
}

export function CallCaptureSettingsSection({
  bridge,
}: CallCaptureSettingsSectionProps) {
  const t = useDictationT();
  const delayInputId = useId();
  const {
    applyPatch,
    capability,
    commitDelay,
    controlsDisabled,
    draftDelay,
    draftDelayRef,
    draggingDelayRef,
    excludedError,
    excludedInput,
    handleAddExcluded,
    handleRemoveExcluded,
    handleToggleQuickChip,
    isComposingRef,
    normalizedExcluded,
    saveError,
    setDraftDelay,
    setExcludedError,
    setExcludedInput,
    settings,
    unsupported,
  } = useCallCaptureSettingsController(bridge);

  const excludedErrorText =
    excludedError === "invalid"
      ? t(m.callCaptureExcludedErrorInvalid)
      : excludedError === "duplicate"
        ? t(m.callCaptureExcludedErrorDuplicate)
        : excludedError === "limit"
          ? t(m.callCaptureExcludedErrorLimit)
          : null;

  return (
    <SettingsSection
      data-testid="call-capture-settings-section"
      description={t(m.callCaptureDescription)}
      title={t(m.callCaptureHeading)}
    >
      <div
        className="flex items-start gap-2.5 rounded-2xl bg-muted/45 px-4 py-3 text-xs text-muted-foreground shadow-outline"
        data-testid="call-capture-privacy-note"
      >
        <Icon
          className="mt-0.5 shrink-0 text-muted-foreground"
          icon={Shield01Icon}
          size={15}
        />
        <p className="min-w-0 flex-1 leading-relaxed">
          {t(m.callCapturePrivacyNote)}
        </p>
      </div>

      {unsupported ? (
        <div
          className="flex items-start gap-2.5 rounded-2xl border border-border bg-card px-4 py-3 text-xs text-muted-foreground shadow-outline"
          data-testid="call-capture-unsupported-notice"
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-muted-foreground"
            icon={InformationCircleIcon}
            size={15}
          />
          <p className="min-w-0 flex-1 leading-relaxed">
            {t(unsupportedReasonMessage(capability.platform))}
          </p>
        </div>
      ) : null}

      <SettingsCard>
        <SettingRow
          description={t(m.callCaptureEnableDescription)}
          footer={
            saveError ? (
              <p className="mt-2 text-xs text-app-danger" role="alert">
                {t(m.callCaptureSaveFailed)}
              </p>
            ) : undefined
          }
          label={t(m.callCaptureEnableLabel)}
        >
          <CaptureSwitch
            checked={!unsupported && settings.enabled}
            disabled={controlsDisabled}
            label={t(m.callCaptureEnableLabel)}
            onToggle={() => void applyPatch({ enabled: !settings.enabled })}
            testId="call-capture-enabled-switch"
          />
        </SettingRow>

        <CallCaptureDelayRow
          controlsDisabled={controlsDisabled}
          delayInputId={delayInputId}
          draftDelay={draftDelay}
          onBlur={() => {
            if (draggingDelayRef.current) {
              draggingDelayRef.current = false;
              commitDelay(draftDelayRef.current);
            }
          }}
          onCancelDrag={() => {
            draggingDelayRef.current = false;
            setDraftDelay(settings.detectDelaySeconds);
          }}
          onChange={(nextValue) => {
            setDraftDelay(nextValue);
            draftDelayRef.current = nextValue;
            if (!draggingDelayRef.current) {
              commitDelay(nextValue);
            }
          }}
          onCommitPreset={commitDelay}
          onEndDrag={() => {
            if (!draggingDelayRef.current) return;
            draggingDelayRef.current = false;
            commitDelay(draftDelayRef.current);
          }}
          onStartDrag={() => {
            draggingDelayRef.current = true;
          }}
        />

        <CallCaptureExcludedAppsRow
          controlsDisabled={controlsDisabled}
          excludedErrorText={excludedErrorText}
          excludedInput={excludedInput}
          isComposingRef={isComposingRef}
          normalizedExcluded={normalizedExcluded}
          onAddExcluded={() => void handleAddExcluded()}
          onInputChange={(nextValue) => {
            setExcludedInput(nextValue);
            if (excludedError) setExcludedError(null);
          }}
          onRemoveExcluded={handleRemoveExcluded}
          onToggleQuickChip={handleToggleQuickChip}
        />

        <SettingRow
          description={t(m.callCaptureAutoStopDescription)}
          label={t(m.callCaptureAutoStopLabel)}
        >
          <CaptureSwitch
            checked={settings.autoStopOnCallEnd}
            disabled={controlsDisabled}
            label={t(m.callCaptureAutoStopLabel)}
            onToggle={() =>
              void applyPatch({
                autoStopOnCallEnd: !settings.autoStopOnCallEnd,
              })
            }
            testId="call-capture-autostop-switch"
          />
        </SettingRow>

        <SettingRow
          description={t(m.callCaptureGraceDescription)}
          label={t(m.callCaptureGraceLabel)}
        >
          <div className="min-w-0 sm:max-w-64">
            <Select
              align="right"
              aria-label={t(m.callCaptureGraceSelectAria)}
              disabled={controlsDisabled || !settings.autoStopOnCallEnd}
              onValueChange={(value) => {
                const parsed = Number(value);
                if (Number.isInteger(parsed)) {
                  void applyPatch({ autoStopGraceSeconds: parsed });
                }
              }}
              value={String(settings.autoStopGraceSeconds)}
              variant="pill"
            >
              {AUTO_STOP_GRACE_OPTIONS.includes(
                settings.autoStopGraceSeconds as (typeof AUTO_STOP_GRACE_OPTIONS)[number],
              )
                ? AUTO_STOP_GRACE_OPTIONS.map((seconds) => (
                    <SelectItem key={seconds} value={String(seconds)}>
                      {t(m.callCaptureSecondsValue, { seconds })}
                    </SelectItem>
                  ))
                : [...AUTO_STOP_GRACE_OPTIONS, settings.autoStopGraceSeconds]
                    .sort((a, b) => a - b)
                    .map((seconds) => (
                      <SelectItem key={seconds} value={String(seconds)}>
                        {t(m.callCaptureSecondsValue, { seconds })}
                      </SelectItem>
                    ))}
            </Select>
          </div>
        </SettingRow>

        <SettingRow
          description={t(m.callCaptureDndDescription)}
          label={t(m.callCaptureDndLabel)}
        >
          <CaptureSwitch
            checked={settings.respectDoNotDisturb}
            disabled={controlsDisabled}
            label={t(m.callCaptureDndLabel)}
            onToggle={() =>
              void applyPatch({
                respectDoNotDisturb: !settings.respectDoNotDisturb,
              })
            }
            testId="call-capture-dnd-switch"
          />
        </SettingRow>
      </SettingsCard>
    </SettingsSection>
  );
}

function CallCaptureDelayRow({
  controlsDisabled,
  delayInputId,
  draftDelay,
  onBlur,
  onCancelDrag,
  onChange,
  onCommitPreset,
  onEndDrag,
  onStartDrag,
}: {
  readonly controlsDisabled: boolean;
  readonly delayInputId: string;
  readonly draftDelay: number;
  readonly onBlur: () => void;
  readonly onCancelDrag: () => void;
  readonly onChange: (nextValue: number) => void;
  readonly onCommitPreset: (preset: number) => void;
  readonly onEndDrag: () => void;
  readonly onStartDrag: () => void;
}) {
  const t = useDictationT();
  return (
    <SettingRow
      controlLayout="stacked"
      description={t(m.callCaptureDelayDescription)}
      footer={
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {DELAY_PRESETS.map((preset) => {
            const selected = draftDelay === preset;
            return (
              <Button
                aria-pressed={selected}
                className="tabular-nums"
                data-testid={`call-capture-delay-preset-${preset}`}
                disabled={controlsDisabled}
                key={preset}
                onClick={() => onCommitPreset(preset)}
                size="compact"
                tone={selected ? "primary" : "secondary"}
              >
                {t(m.callCaptureSecondsValue, { seconds: preset })}
              </Button>
            );
          })}
        </div>
      }
      label={<label htmlFor={delayInputId}>{t(m.callCaptureDelayLabel)}</label>}
    >
      <div className="flex w-full min-w-0 items-center gap-3 sm:w-56">
        <input
          aria-label={t(m.callCaptureDelaySliderAria)}
          className="min-w-0 flex-1 accent-primary"
          data-testid="call-capture-delay-slider"
          disabled={controlsDisabled}
          id={delayInputId}
          max={MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS}
          min={MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS}
          onBlur={onBlur}
          onChange={(event) => onChange(Number(event.target.value))}
          onPointerCancel={onCancelDrag}
          onPointerDown={onStartDrag}
          onPointerUp={onEndDrag}
          step={5}
          type="range"
          value={draftDelay}
        />
        <span
          className="w-12 shrink-0 text-right text-xs font-medium text-foreground tabular-nums"
          data-testid="call-capture-delay-value"
        >
          {t(m.callCaptureSecondsValue, { seconds: draftDelay })}
        </span>
      </div>
    </SettingRow>
  );
}

function CallCaptureExcludedAppsRow({
  controlsDisabled,
  excludedErrorText,
  excludedInput,
  isComposingRef,
  normalizedExcluded,
  onAddExcluded,
  onInputChange,
  onRemoveExcluded,
  onToggleQuickChip,
}: {
  readonly controlsDisabled: boolean;
  readonly excludedErrorText: string | null;
  readonly excludedInput: string;
  readonly isComposingRef: { current: boolean };
  readonly normalizedExcluded: readonly string[];
  readonly onAddExcluded: () => void;
  readonly onInputChange: (nextValue: string) => void;
  readonly onRemoveExcluded: (entry: string) => void;
  readonly onToggleQuickChip: (chip: QuickMeetingAppChip) => void;
}) {
  const t = useDictationT();
  return (
    <SettingRow
      controlLayout="stacked"
      description={t(m.callCaptureExcludedDescription)}
      footer={
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label={t(m.callCaptureExcludedInputAria)}
              className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              data-testid="call-capture-excluded-input"
              disabled={controlsDisabled}
              maxLength={128}
              onChange={(event) => onInputChange(event.target.value)}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onKeyDown={(event) => {
                if (
                  isComposingRef.current ||
                  isImeCompositionEvent(event.nativeEvent)
                ) {
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  onAddExcluded();
                }
              }}
              placeholder={t(m.callCaptureExcludedPlaceholder)}
              type="text"
              value={excludedInput}
            />
            <Button
              data-testid="call-capture-excluded-add"
              disabled={controlsDisabled || !excludedInput.trim()}
              onClick={onAddExcluded}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Add01Icon} size={14} />
              <span>{t(m.callCaptureExcludedAdd)}</span>
            </Button>
          </div>

          {excludedErrorText ? (
            <p
              className="text-xs text-app-danger"
              data-testid="call-capture-excluded-error"
              role="alert"
            >
              {excludedErrorText}
            </p>
          ) : null}

          {normalizedExcluded.length > 0 ? (
            <div
              className="flex flex-wrap items-center gap-1.5"
              data-testid="call-capture-excluded-list"
            >
              {normalizedExcluded.map((entry) => {
                const label = displayExcludedLabel(entry, t);
                return (
                  <span
                    className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs text-foreground"
                    data-testid={`call-capture-excluded-chip-${entry}`}
                    key={entry}
                  >
                    <span className="truncate">{label}</span>
                    <button
                      aria-label={t(m.callCaptureExcludedRemoveAria, {
                        app: label,
                      })}
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      data-voice-risk="never"
                      disabled={controlsDisabled}
                      onClick={() => onRemoveExcluded(entry)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={12} />
                    </button>
                  </span>
                );
              })}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">
              {t(m.callCaptureExcludedQuickLabel)}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              {QUICK_EXCLUDED_APPS.map((chip) => {
                const matchSet = quickAppMatchSet(chip);
                const active = normalizedExcluded.some((entry) =>
                  matchSet.has(entry),
                );
                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                    data-testid={`call-capture-quick-chip-${chip.id}`}
                    disabled={controlsDisabled}
                    key={chip.id}
                    onClick={() => onToggleQuickChip(chip)}
                    type="button"
                  >
                    {t(chip.label)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      }
      label={t(m.callCaptureExcludedLabel)}
    />
  );
}
