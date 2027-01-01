import {
  Alert02Icon,
  ArrowUpRight01Icon,
  Copy01Icon,
  Delete02Icon,
  InformationCircleIcon,
  Mic01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SettingRow } from "@/features/settings/settings-ui";
import { cn } from "@/lib/cn";

import type { GlobalDictationStateSnapshot } from "./desktop-bridges";
import {
  dictationCallCaptureMessages as m,
  useDictationT,
} from "./dictation-call-capture-copy";

function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function CaptureSwitch({
  checked,
  disabled,
  label,
  onToggle,
  testId,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onToggle: () => void;
  readonly testId: string;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-foreground" : "bg-muted-foreground/30",
      )}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      role="switch"
      type="button"
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none inline-block size-4 rounded-full bg-background shadow-xs transition-transform",
          checked ? "translate-x-4" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

export function DictationStatusAlerts({
  blockedMessage,
  isCloudWarningVisible,
  onOpenAccessibility,
  permissionNotice,
  permissionPending,
  providerDisplay,
  snapshot,
}: {
  readonly blockedMessage: string | null;
  readonly isCloudWarningVisible: boolean;
  readonly onOpenAccessibility: () => void;
  readonly permissionNotice: "opened" | "failed" | null;
  readonly permissionPending: boolean;
  readonly providerDisplay: string;
  readonly snapshot: GlobalDictationStateSnapshot;
}) {
  const t = useDictationT();
  return (
    <>
      {isCloudWarningVisible ? (
        <div
          className="flex items-start gap-2.5 rounded-2xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-3 text-xs text-foreground"
          data-testid="global-dictation-cloud-alert"
          role="alert"
        >
          <Icon
            className="mt-0.5 shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={16}
          />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium text-foreground">
              {t(m.dictationCloudAlertTitle, { provider: providerDisplay })}
            </p>
            <p className="leading-relaxed text-muted-foreground">
              {t(m.dictationCloudAlertBody, { provider: providerDisplay })}
            </p>
          </div>
        </div>
      ) : null}

      {snapshot.permissions.accessibilityGuidanceRequired ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3 text-xs shadow-outline"
          data-testid="global-dictation-accessibility-card"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium text-foreground">
              {t(m.dictationAccessibilityTitle)}
            </p>
            <p className="leading-relaxed text-muted-foreground">
              {t(m.dictationAccessibilityBody)}
            </p>
            {permissionNotice === "opened" ? (
              <p className="pt-1 text-app-success" role="status">
                {t(m.dictationAccessibilityOpened)}
              </p>
            ) : permissionNotice === "failed" ? (
              <p className="pt-1 text-app-danger" role="alert">
                {t(m.dictationAccessibilityOpenFailed)}
              </p>
            ) : null}
          </div>
          <Button
            data-testid="global-dictation-open-accessibility"
            loading={permissionPending}
            onClick={onOpenAccessibility}
            size="compact"
            tone="secondary"
          >
            <span>{t(m.dictationAccessibilityOpenAction)}</span>
            <Icon icon={ArrowUpRight01Icon} size={14} />
          </Button>
        </div>
      ) : null}

      {!snapshot.permissions.textInjectionSupported ? (
        <div
          className="flex items-start gap-2.5 rounded-2xl bg-muted/45 px-4 py-3 text-xs text-muted-foreground shadow-outline"
          data-testid="global-dictation-copy-only-card"
        >
          <Icon
            className="mt-0.5 shrink-0 text-muted-foreground"
            icon={InformationCircleIcon}
            size={15}
          />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium text-foreground">
              {t(m.dictationCopyOnlyTitle)}
            </p>
            <p className="leading-relaxed">{t(m.dictationCopyOnlyBody)}</p>
          </div>
        </div>
      ) : null}

      {blockedMessage ? (
        <div
          className="flex items-start gap-2.5 rounded-2xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-3 text-xs text-foreground"
          data-testid="global-dictation-blocked-notice"
          role="alert"
        >
          <Icon
            className="mt-0.5 shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={16}
          />
          <p className="min-w-0 flex-1 leading-relaxed">{blockedMessage}</p>
        </div>
      ) : null}

      {snapshot.enabled &&
      snapshot.shortcutConflict &&
      snapshot.blockedReason !== "shortcut_conflict" ? (
        <div
          className="flex items-start gap-2.5 rounded-2xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-3 text-xs text-foreground"
          data-testid="global-dictation-conflict-alert"
          role="alert"
        >
          <Icon
            className="mt-0.5 shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={16}
          />
          <p className="min-w-0 flex-1 leading-relaxed">
            {t(m.dictationShortcutConflict)}
          </p>
        </div>
      ) : null}
    </>
  );
}

export function DictationTryRow({
  isTesting,
  onCancel,
  onStart,
  onStop,
  snapshot,
  testError,
  testPending,
  testTranscript,
}: {
  readonly isTesting: boolean;
  readonly onCancel: () => void;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly snapshot: GlobalDictationStateSnapshot;
  readonly testError: boolean;
  readonly testPending: boolean;
  readonly testTranscript: string | null;
}) {
  const t = useDictationT();
  return (
    <SettingRow
      description={t(m.dictationTestDescription)}
      footer={
        isTesting || testTranscript || testError ? (
          <div className="mt-3 space-y-2">
            {isTesting ? (
              <div
                className="rounded-xl border border-border bg-muted/45 px-3.5 py-2.5 text-xs"
                data-testid="global-dictation-test-live-box"
                role="status"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <Icon icon={Mic01Icon} size={14} />
                    {snapshot.state === "transcribing"
                      ? t(m.dictationTestTranscribing)
                      : t(m.dictationTestListening)}
                  </span>
                  <span
                    className="font-mono text-xs tabular-nums"
                    data-testid="global-dictation-test-timer"
                  >
                    {formatDurationMs(snapshot.elapsedMs)} /{" "}
                    {formatDurationMs(snapshot.maxDurationMs)}
                  </span>
                </div>
                <p
                  className="mt-2 min-h-5 leading-relaxed text-foreground"
                  data-testid="global-dictation-test-preview"
                >
                  {snapshot.previewText || t(m.dictationTestEmptyPreview)}
                </p>
              </div>
            ) : null}

            {testTranscript ? (
              <div
                className="rounded-xl border border-border bg-muted/45 px-3.5 py-2.5 text-xs"
                data-testid="global-dictation-test-result"
                role="status"
              >
                <p className="text-muted-foreground">
                  {t(m.dictationTestResultLabel)}
                </p>
                <p className="mt-1 leading-relaxed text-foreground">
                  {testTranscript}
                </p>
              </div>
            ) : null}

            {testError ? (
              <p className="text-xs text-app-danger" role="alert">
                {t(m.dictationTestFailed)}
              </p>
            ) : null}
          </div>
        ) : undefined
      }
      label={t(m.dictationTestLabel)}
    >
      {isTesting ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="global-dictation-test-stop"
            loading={testPending}
            onClick={onStop}
            size="compact"
            tone="primary"
          >
            {t(m.dictationTestStop)}
          </Button>
          <Button
            data-testid="global-dictation-test-cancel"
            disabled={testPending}
            onClick={onCancel}
            size="compact"
            tone="ghost"
          >
            {t(m.dictationTestCancel)}
          </Button>
        </div>
      ) : (
        <Button
          data-testid="global-dictation-test-start"
          loading={testPending}
          onClick={onStart}
          size="compact"
          tone="secondary"
        >
          <Icon icon={Mic01Icon} size={14} />
          <span>{t(m.dictationTestStart)}</span>
        </Button>
      )}
    </SettingRow>
  );
}

export function LastDictationRow({
  clearPending,
  copiedChars,
  copyError,
  copyPending,
  hasLastDictation,
  lastDictationCharCount,
  onClear,
  onCopy,
}: {
  readonly clearPending: boolean;
  readonly copiedChars: number | null;
  readonly copyError: boolean;
  readonly copyPending: boolean;
  readonly hasLastDictation: boolean;
  readonly lastDictationCharCount: number;
  readonly onClear: () => void;
  readonly onCopy: () => void;
}) {
  const t = useDictationT();
  return (
    <SettingRow
      description={t(m.dictationFallbackDescription)}
      footer={
        <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
          <span
            className="text-muted-foreground tabular-nums"
            data-testid="global-dictation-fallback-summary"
          >
            {hasLastDictation
              ? t(m.dictationFallbackReady, {
                  count: lastDictationCharCount,
                })
              : t(m.dictationFallbackEmpty)}
          </span>
          {copiedChars !== null ? (
            <span
              className="inline-flex items-center gap-1 text-app-success tabular-nums"
              data-testid="global-dictation-copied-status"
              role="status"
            >
              <Icon icon={Tick02Icon} size={14} />
              {t(m.dictationCopiedChars, { count: copiedChars })}
            </span>
          ) : null}
          {copyError ? (
            <span className="text-app-danger" role="alert">
              {t(m.dictationCopyFailed)}
            </span>
          ) : null}
        </div>
      }
      label={t(m.dictationFallbackLabel)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="global-dictation-copy-last"
          disabled={!hasLastDictation || copyPending}
          loading={copyPending}
          onClick={onCopy}
          size="compact"
          tone="secondary"
        >
          <Icon icon={Copy01Icon} size={14} />
          <span>{t(m.dictationCopyLastAction)}</span>
        </Button>
        {hasLastDictation ? (
          <Button
            data-testid="global-dictation-clear-last"
            data-voice-risk="never"
            disabled={clearPending}
            loading={clearPending}
            onClick={onClear}
            size="compact"
            tone="ghost"
          >
            <Icon icon={Delete02Icon} size={14} />
            <span>{t(m.dictationClearLastAction)}</span>
          </Button>
        ) : null}
      </div>
    </SettingRow>
  );
}
