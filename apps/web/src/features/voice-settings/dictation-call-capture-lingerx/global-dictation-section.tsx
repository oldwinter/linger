import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import type { Message } from "@/i18n/messages";
import { cn } from "@/lib/cn";

import {
  BLOCKED_REASON_MESSAGES,
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  GLOBAL_DICTATION_MAX_DURATION_MS,
  detectUiPlatform,
  normalizeGlobalDictationSettings,
  normalizeGlobalDictationState,
  safeBridgeInvoke,
  safeBridgeListener,
  safeBridgeSubscribe,
  type DesktopGlobalDictationBridge,
  type GlobalDictationMode,
  type GlobalDictationSettingsPatch,
  type GlobalDictationStateSnapshot,
} from "./desktop-bridges";
import {
  dictationCallCaptureMessages as m,
  useDictationT,
} from "./dictation-call-capture-copy";
import {
  DictationStatusAlerts,
  CaptureSwitch,
  DictationTryRow,
  LastDictationRow,
} from "./global-dictation-cards";
import { ShortcutRecorder } from "./shortcut-recorder";

const DICTATION_MODE_OPTIONS = [
  { value: "hold_to_talk", label: m.dictationModeHoldToTalk },
  { value: "hands_free", label: m.dictationModeHandsFree },
] as const satisfies ReadonlyArray<{
  readonly value: GlobalDictationMode;
  readonly label: Message<string>;
}>;

function createInitialSnapshot(): GlobalDictationStateSnapshot {
  const platform = detectUiPlatform();
  return {
    state: "disabled",
    enabled: false,
    mode: "hold_to_talk",
    shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    defaultShortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    shortcutRegistered: false,
    shortcutConflict: false,
    livePreviewEnabled: true,
    autoInject: true,
    testSession: false,
    activeSessionId: null,
    previewText: "",
    previewExpanded: false,
    transcriptionDestination: "local",
    providerLabel: "",
    elapsedMs: 0,
    maxDurationMs: GLOBAL_DICTATION_MAX_DURATION_MS,
    hasLastDictation: false,
    lastDictationCharCount: 0,
    blockedReason: null,
    stopReason: null,
    noticeMessage: null,
    permissions: {
      platform,
      accessibility: platform === "darwin" ? "unknown" : "not_required",
      microphone: "unknown",
      secureInputProbeSupported: true,
      textInjectionSupported: platform !== "linux",
      accessibilityGuidanceRequired: false,
    },
    capsuleVisible: false,
    updatedAtMs: 0,
  };
}

export interface GlobalDictationSectionProps {
  readonly bridge: DesktopGlobalDictationBridge;
}

function useGlobalDictationController(bridge: DesktopGlobalDictationBridge) {
  const [snapshot, setSnapshot] = useState<GlobalDictationStateSnapshot>(
    createInitialSnapshot,
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [permissionPending, setPermissionPending] = useState(false);
  const [permissionNotice, setPermissionNotice] = useState<
    "opened" | "failed" | null
  >(null);
  const [testPending, setTestPending] = useState(false);
  const [testTranscript, setTestTranscript] = useState<string | null>(null);
  const [testError, setTestError] = useState(false);
  const [copyPending, setCopyPending] = useState(false);
  const [copiedChars, setCopiedChars] = useState<number | null>(null);
  const [copyError, setCopyError] = useState(false);
  const [clearPending, setClearPending] = useState(false);

  const mountedRef = useRef(true);
  const mutationRevisionRef = useRef(0);
  const settingsLockRef = useRef(false);
  const permissionLockRef = useRef(false);
  const testLockRef = useRef(false);
  const copyLockRef = useRef(false);
  const clearLockRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    let receivedPush = false;
    const hydrationRevision = mutationRevisionRef.current;

    const unsubscribe = safeBridgeSubscribe(() =>
      bridge.subscribeState(
        safeBridgeListener((nextRaw) => {
          const next = normalizeGlobalDictationState(nextRaw);
          if (cancelled || !mountedRef.current || !next) return;
          receivedPush = true;
          mutationRevisionRef.current += 1;
          setSnapshot(next);
          if (!next.enabled) {
            setTestTranscript(null);
            setCopiedChars(null);
          }
          if (!next.hasLastDictation) {
            setCopiedChars(null);
          }
        }),
      ),
    );

    void Promise.all([
      safeBridgeInvoke(() => bridge.getState()).catch(() => null),
      safeBridgeInvoke(() => bridge.getSettings()).catch(() => null),
    ]).then(([initialStateRaw, initialSettingsRaw]) => {
      if (
        cancelled ||
        !mountedRef.current ||
        receivedPush ||
        mutationRevisionRef.current !== hydrationRevision
      ) {
        return;
      }
      const normalizedState = normalizeGlobalDictationState(initialStateRaw);
      if (normalizedState) {
        setSnapshot(normalizedState);
        return;
      }
      if (initialSettingsRaw) {
        const normalizedSettings =
          normalizeGlobalDictationSettings(initialSettingsRaw);
        setSnapshot((prev) => ({
          ...prev,
          ...normalizedSettings,
          state: normalizedSettings.enabled ? "idle" : "disabled",
        }));
      }
    });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      unsubscribe();
    };
  }, [bridge]);

  const applySettingsPatch = useCallback(
    async (
      patch: GlobalDictationSettingsPatch,
      options?: { readonly rethrow?: boolean },
    ) => {
      if (settingsLockRef.current) {
        if (options?.rethrow) throw new Error("DICTATION_SETTINGS_BUSY");
        return;
      }
      settingsLockRef.current = true;
      setSaving(true);
      setSaveError(false);
      try {
        const updatedRaw = await safeBridgeInvoke(() =>
          bridge.updateSettings(patch),
        );
        const updated = normalizeGlobalDictationSettings(updatedRaw);
        if (!mountedRef.current) return;
        mutationRevisionRef.current += 1;
        setSnapshot((prev) => ({
          ...prev,
          enabled: updated.enabled,
          mode: updated.mode,
          shortcut: updated.shortcut,
          livePreviewEnabled: updated.livePreviewEnabled,
          autoInject: updated.autoInject,
          state: updated.enabled
            ? prev.state === "disabled"
              ? "idle"
              : prev.state
            : "disabled",
          hasLastDictation: updated.enabled ? prev.hasLastDictation : false,
          lastDictationCharCount: updated.enabled
            ? prev.lastDictationCharCount
            : 0,
        }));
        if (!updated.enabled) {
          setTestTranscript(null);
          setCopiedChars(null);
        }
      } catch (cause) {
        if (options?.rethrow) throw cause;
        if (mountedRef.current) setSaveError(true);
      } finally {
        settingsLockRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [bridge],
  );

  const handleSaveShortcut = useCallback(
    async (accelerator: string) => {
      await applySettingsPatch({ shortcut: accelerator }, { rethrow: true });
    },
    [applySettingsPatch],
  );

  const handleResetShortcut = useCallback(async () => {
    await applySettingsPatch({ shortcut: null }, { rethrow: true });
  }, [applySettingsPatch]);

  async function handleOpenAccessibilitySettings() {
    if (permissionLockRef.current) return;
    permissionLockRef.current = true;
    setPermissionPending(true);
    setPermissionNotice(null);
    try {
      const result = await safeBridgeInvoke(() =>
        bridge.openAccessibilitySettings(),
      );
      if (!mountedRef.current) return;
      if (result?.permissions) {
        mutationRevisionRef.current += 1;
        setSnapshot((prev) => ({ ...prev, permissions: result.permissions }));
      }
      setPermissionNotice(result?.ok && result.opened ? "opened" : "failed");
    } catch {
      if (mountedRef.current) setPermissionNotice("failed");
    } finally {
      permissionLockRef.current = false;
      if (mountedRef.current) setPermissionPending(false);
    }
  }

  async function handleStartTest() {
    if (testLockRef.current) return;
    testLockRef.current = true;
    setTestPending(true);
    setTestError(false);
    setTestTranscript(null);
    try {
      const result = await safeBridgeInvoke(() => bridge.startTestSession());
      if (!mountedRef.current) return;
      const next = normalizeGlobalDictationState(result?.state);
      if (next) {
        mutationRevisionRef.current += 1;
        setSnapshot(next);
      }
      if (!result?.ok && !result?.blockedReason) setTestError(true);
    } catch {
      if (mountedRef.current) setTestError(true);
    } finally {
      testLockRef.current = false;
      if (mountedRef.current) setTestPending(false);
    }
  }

  async function handleStopTest() {
    if (testLockRef.current) return;
    testLockRef.current = true;
    setTestPending(true);
    setTestError(false);
    try {
      const result = await safeBridgeInvoke(() => bridge.stopTestSession());
      if (!mountedRef.current) return;
      const next = normalizeGlobalDictationState(result?.state);
      if (next) {
        mutationRevisionRef.current += 1;
        setSnapshot(next);
      }
      if (typeof result?.testTranscript === "string" && result.testTranscript) {
        setTestTranscript(result.testTranscript);
      }
      if (!result?.ok && !result?.blockedReason) setTestError(true);
    } catch {
      if (mountedRef.current) setTestError(true);
    } finally {
      testLockRef.current = false;
      if (mountedRef.current) setTestPending(false);
    }
  }

  async function handleCancelTest() {
    if (testLockRef.current) return;
    testLockRef.current = true;
    setTestPending(true);
    setTestError(false);
    try {
      const result = await safeBridgeInvoke(() => bridge.cancelSession());
      if (!mountedRef.current) return;
      const next = normalizeGlobalDictationState(result?.state);
      if (next) {
        mutationRevisionRef.current += 1;
        setSnapshot(next);
      }
      setTestTranscript(null);
    } catch {
      if (mountedRef.current) setTestError(true);
    } finally {
      testLockRef.current = false;
      if (mountedRef.current) setTestPending(false);
    }
  }

  async function handleCopyLast() {
    if (copyLockRef.current || !snapshot.hasLastDictation) return;
    copyLockRef.current = true;
    setCopyPending(true);
    setCopyError(false);
    try {
      const result = await safeBridgeInvoke(() => bridge.copyLastDictation());
      if (!mountedRef.current) return;
      if (result?.ok) {
        setCopiedChars(result.copiedChars);
      } else {
        setCopyError(true);
      }
    } catch {
      if (mountedRef.current) setCopyError(true);
    } finally {
      copyLockRef.current = false;
      if (mountedRef.current) setCopyPending(false);
    }
  }

  async function handleClearLast() {
    if (clearLockRef.current || !snapshot.hasLastDictation) return;
    clearLockRef.current = true;
    setClearPending(true);
    setCopiedChars(null);
    setCopyError(false);
    try {
      const nextRaw = await safeBridgeInvoke(() => bridge.clearLastDictation());
      const next = normalizeGlobalDictationState(nextRaw);
      if (mountedRef.current && next) {
        mutationRevisionRef.current += 1;
        setSnapshot(next);
      }
    } catch {
      if (mountedRef.current) setSaveError(true);
    } finally {
      clearLockRef.current = false;
      if (mountedRef.current) setClearPending(false);
    }
  }

  return {
    applySettingsPatch,
    clearPending,
    copiedChars,
    copyError,
    copyPending,
    handleCancelTest,
    handleClearLast,
    handleCopyLast,
    handleOpenAccessibilitySettings,
    handleResetShortcut,
    handleSaveShortcut,
    handleStartTest,
    handleStopTest,
    permissionNotice,
    permissionPending,
    saveError,
    saving,
    snapshot,
    testError,
    testPending,
    testTranscript,
  };
}

export function GlobalDictationSection({
  bridge,
}: GlobalDictationSectionProps) {
  const t = useDictationT();
  const modeLabelId = useId();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const {
    applySettingsPatch,
    clearPending,
    copiedChars,
    copyError,
    copyPending,
    handleCancelTest,
    handleClearLast,
    handleCopyLast,
    handleOpenAccessibilitySettings,
    handleResetShortcut,
    handleSaveShortcut,
    handleStartTest,
    handleStopTest,
    permissionNotice,
    permissionPending,
    saveError,
    saving,
    snapshot,
    testError,
    testPending,
    testTranscript,
  } = useGlobalDictationController(bridge);

  const handleModeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      let nextIndex: number | undefined;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (index + 1) % DICTATION_MODE_OPTIONS.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex =
          (index - 1 + DICTATION_MODE_OPTIONS.length) %
          DICTATION_MODE_OPTIONS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = DICTATION_MODE_OPTIONS.length - 1;
      }
      if (nextIndex === undefined) return;
      event.preventDefault();
      const option = DICTATION_MODE_OPTIONS[nextIndex];
      if (!option) return;
      void applySettingsPatch({ mode: option.value });
      radioRefs.current[nextIndex]?.focus();
    },
    [applySettingsPatch],
  );

  const platform =
    snapshot.permissions.platform === "darwin" ||
    snapshot.permissions.platform === "win32" ||
    snapshot.permissions.platform === "linux"
      ? snapshot.permissions.platform
      : detectUiPlatform();

  const isCloudWarningVisible =
    snapshot.enabled && snapshot.transcriptionDestination === "cloud";
  const isTesting =
    snapshot.testSession &&
    (snapshot.state === "listening" || snapshot.state === "transcribing");
  const blockedMessage = snapshot.blockedReason
    ? t(BLOCKED_REASON_MESSAGES[snapshot.blockedReason])
    : null;
  const providerDisplay =
    snapshot.providerLabel.trim() || t(m.cloudProviderFallback);
  const sectionDescription = t(
    snapshot.transcriptionDestination === "cloud"
      ? m.dictationDescriptionCloud
      : m.dictationDescription,
  );

  return (
    <SettingsSection
      data-testid="global-dictation-section"
      description={sectionDescription}
      title={t(m.dictationHeading)}
    >
      <DictationStatusAlerts
        blockedMessage={blockedMessage}
        isCloudWarningVisible={isCloudWarningVisible}
        onOpenAccessibility={() => void handleOpenAccessibilitySettings()}
        permissionNotice={permissionNotice}
        permissionPending={permissionPending}
        providerDisplay={providerDisplay}
        snapshot={snapshot}
      />

      <SettingsCard>
        <SettingRow
          description={t(m.dictationEnableDescription)}
          footer={
            saveError ? (
              <p className="mt-2 text-xs text-app-danger" role="alert">
                {t(m.dictationSaveFailed)}
              </p>
            ) : undefined
          }
          label={t(m.dictationEnableLabel)}
        >
          <CaptureSwitch
            checked={snapshot.enabled}
            disabled={saving}
            label={t(m.dictationEnableLabel)}
            onToggle={() =>
              void applySettingsPatch({ enabled: !snapshot.enabled })
            }
            testId="global-dictation-enabled-switch"
          />
        </SettingRow>

        <SettingRow
          description={t(m.dictationShortcutDescription)}
          label={t(m.dictationShortcutLabel)}
        >
          <ShortcutRecorder
            defaultShortcut={snapshot.defaultShortcut}
            disabled={saving}
            onResetShortcut={handleResetShortcut}
            onSaveShortcut={handleSaveShortcut}
            platform={platform}
            shortcut={snapshot.shortcut}
          />
        </SettingRow>

        <SettingRow
          description={t(m.dictationModeDescription)}
          label={<span id={modeLabelId}>{t(m.dictationModeLabel)}</span>}
        >
          <div
            aria-label={t(m.dictationModeGroupAria)}
            aria-labelledby={modeLabelId}
            className="inline-flex w-fit max-w-full shrink-0 flex-wrap items-center gap-0.5 rounded-lg bg-muted p-0.5"
            data-testid="global-dictation-mode-radiogroup"
            role="radiogroup"
          >
            {DICTATION_MODE_OPTIONS.map((option, index) => {
              const active = snapshot.mode === option.value;
              return (
                <button
                  aria-checked={active}
                  className={cn(
                    "inline-flex min-h-7 shrink-0 items-center whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                    active
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid={`global-dictation-mode-${option.value}`}
                  disabled={saving}
                  key={option.value}
                  onClick={() =>
                    void applySettingsPatch({ mode: option.value })
                  }
                  onKeyDown={(event) => handleModeKeyDown(event, index)}
                  ref={(node) => {
                    radioRefs.current[index] = node;
                  }}
                  role="radio"
                  tabIndex={active ? 0 : -1}
                  type="button"
                >
                  {t(option.label)}
                </button>
              );
            })}
          </div>
        </SettingRow>

        <SettingRow
          description={t(m.dictationLivePreviewDescription)}
          label={t(m.dictationLivePreviewLabel)}
        >
          <CaptureSwitch
            checked={snapshot.livePreviewEnabled}
            disabled={saving}
            label={t(m.dictationLivePreviewLabel)}
            onToggle={() =>
              void applySettingsPatch({
                livePreviewEnabled: !snapshot.livePreviewEnabled,
              })
            }
            testId="global-dictation-preview-switch"
          />
        </SettingRow>

        <SettingRow
          description={t(m.dictationAutoInjectDescription)}
          label={t(m.dictationAutoInjectLabel)}
        >
          <CaptureSwitch
            checked={snapshot.autoInject}
            disabled={saving || !snapshot.permissions.textInjectionSupported}
            label={t(m.dictationAutoInjectLabel)}
            onToggle={() =>
              void applySettingsPatch({ autoInject: !snapshot.autoInject })
            }
            testId="global-dictation-autoinject-switch"
          />
        </SettingRow>

        <DictationTryRow
          isTesting={isTesting}
          onCancel={() => void handleCancelTest()}
          onStart={() => void handleStartTest()}
          onStop={() => void handleStopTest()}
          snapshot={snapshot}
          testError={testError}
          testPending={testPending}
          testTranscript={testTranscript}
        />

        <LastDictationRow
          clearPending={clearPending}
          copiedChars={copiedChars}
          copyError={copyError}
          copyPending={copyPending}
          hasLastDictation={snapshot.hasLastDictation}
          lastDictationCharCount={snapshot.lastDictationCharCount}
          onClear={() => void handleClearLast()}
          onCopy={() => void handleCopyLast()}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
