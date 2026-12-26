import {
  Globe02Icon,
  LockIcon,
  PlusSignIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import {
  attachIsolatedDomRecorder,
  type AppendLocalRecordedStepInput,
} from "./dom-recorder";
import { scrubUrlForTrajectory } from "./privacy-mask";
import { teachTaskMessages as m } from "./teach-task.messages";

const SANDBOX_PRESETS = [
  {
    id: "expense",
    url: "https://workspace.example.com/finance/expenses",
  },
  {
    id: "support",
    url: "https://workspace.example.com/support/inbox",
  },
  {
    id: "order",
    url: "https://workspace.example.com/orders/review",
  },
] as const;

export function TeachTaskBrowserSandbox({
  initialUrl,
  isRecording,
  onStepCaptured,
}: {
  readonly initialUrl?: string;
  readonly isRecording: boolean;
  readonly onStepCaptured: (step: AppendLocalRecordedStepInput) => void;
}) {
  const t = useT();
  const safeInitial =
    scrubUrlForTrajectory(initialUrl) ?? SANDBOX_PRESETS[0].url;
  const [address, setAddress] = useState(safeInitial);
  const [currentUrl, setCurrentUrl] = useState(safeInitial);
  const [accountText, setAccountText] = useState("");
  const [passwordText, setPasswordText] = useState("");
  const [otpText, setOtpText] = useState("");
  const [rangeValue, setRangeValue] = useState("week");
  const [noteText, setNoteText] = useState("");
  const [manualStepText, setManualStepText] = useState("");

  const surfaceRef = useRef<HTMLDivElement>(null);
  const currentUrlRef = useRef(currentUrl);
  const onStepRef = useRef(onStepCaptured);

  useEffect(() => {
    currentUrlRef.current = currentUrl;
  }, [currentUrl]);

  useEffect(() => {
    onStepRef.current = onStepCaptured;
  }, [onStepCaptured]);

  useEffect(() => {
    if (!isRecording || !surfaceRef.current) return;
    return attachIsolatedDomRecorder({
      root: surfaceRef.current,
      appName: "Isolated Browser",
      getCurrentUrl: () => currentUrlRef.current,
      getPageTitle: () => t(m.sandboxTitle),
      onStep: (step) => onStepRef.current(step),
    });
  }, [isRecording, t]);

  function handleNavigate(nextRaw: string) {
    const normalized = scrubUrlForTrajectory(
      /^https?:\/\//iu.test(nextRaw.trim())
        ? nextRaw.trim()
        : `https://${nextRaw.trim()}`,
    );
    if (!normalized) return;
    setAddress(normalized);
    setCurrentUrl(normalized);
    if (isRecording) {
      onStepCaptured({
        kind: "navigate",
        source: "browser_dom",
        appName: "Isolated Browser",
        windowTitle: t(m.sandboxTitle),
        url: normalized,
        targetLabel: normalized,
      });
    }
  }

  function handleAddManualStep() {
    const trimmed = manualStepText.trim();
    if (!trimmed || !isRecording) return;
    onStepCaptured({
      kind: "checkpoint",
      source: "manual",
      appName: "Isolated Browser",
      url: currentUrl,
      targetLabel: trimmed,
    });
    setManualStepText("");
  }

  return (
    <div
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3.5"
      data-testid="teach-task-browser-sandbox"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Icon icon={Globe02Icon} size={14} />
          <span>{t(m.sandboxTitle)}</span>
        </div>
        <div
          aria-label={t(m.sandboxTitle)}
          className="flex flex-wrap items-center gap-1"
          role="group"
        >
          {SANDBOX_PRESETS.map((preset) => {
            const label =
              preset.id === "expense"
                ? t(m.sandboxPresetExpense)
                : preset.id === "support"
                  ? t(m.sandboxPresetSupport)
                  : t(m.sandboxPresetOrder);
            return (
              <button
                aria-pressed={currentUrl === preset.url}
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  currentUrl === preset.url
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
                key={preset.id}
                onClick={() => handleNavigate(preset.url)}
                type="button"
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          handleNavigate(address);
        }}
      >
        <input
          aria-label={t(m.sandboxAddressPlaceholder)}
          className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
          data-testid="teach-task-sandbox-url-input"
          onChange={(event) => setAddress(event.target.value)}
          placeholder={t(m.sandboxAddressPlaceholder)}
          spellCheck={false}
          value={address}
        />
        <Button size="compact" tone="secondary" type="submit">
          {t(m.sandboxGoButton)}
        </Button>
      </form>

      <div
        className="rounded-lg border border-border/80 bg-background p-3.5"
        data-testid="teach-task-sandbox-surface"
        ref={surfaceRef}
      >
        <div className="mb-3 flex items-start justify-between gap-2 border-b border-border/60 pb-2.5">
          <div>
            <p className="text-xs font-medium text-foreground">
              {t(m.sandboxFormHeading)}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {t(m.sandboxDemoNotice)}
            </p>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text)">
            <Icon icon={ShieldCheckIcon} size={12} />
            <span>{t(m.stepMaskedTag)}</span>
          </span>
        </div>

        <form
          aria-label={t(m.sandboxFormHeading)}
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.sandboxAccountLabel)}
            </span>
            <input
              className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground outline-none focus:border-ring"
              data-testid="teach-task-demo-account"
              name="account_email"
              onChange={(event) => setAccountText(event.target.value)}
              placeholder={t(m.sandboxAccountPlaceholder)}
              type="text"
              value={accountText}
            />
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="flex items-center gap-1 font-medium text-foreground">
              <Icon icon={LockIcon} size={12} />
              <span>{t(m.sandboxPasswordLabel)}</span>
            </span>
            <input
              autoComplete="current-password"
              className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground outline-none focus:border-ring"
              data-testid="teach-task-demo-password"
              name="password"
              onChange={(event) => setPasswordText(event.target.value)}
              placeholder={t(m.sandboxPasswordPlaceholder)}
              type="password"
              value={passwordText}
            />
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="flex items-center gap-1 font-medium text-foreground">
              <Icon icon={LockIcon} size={12} />
              <span>{t(m.sandboxOtpLabel)}</span>
            </span>
            <input
              autoComplete="one-time-code"
              className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground outline-none focus:border-ring"
              data-testid="teach-task-demo-otp"
              name="verification_code"
              onChange={(event) => setOtpText(event.target.value)}
              placeholder={t(m.sandboxOtpPlaceholder)}
              type="text"
              value={otpText}
            />
          </label>

          <div className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.sandboxFilterLabel)}
            </span>
            <Select
              aria-label={t(m.sandboxFilterLabel)}
              className="h-8 w-full text-xs font-normal"
              onValueChange={(nextValue) => {
                setRangeValue(nextValue);
                if (isRecording) {
                  onStepCaptured({
                    kind: "select",
                    source: "browser_dom",
                    appName: "Isolated Browser",
                    windowTitle: t(m.sandboxTitle),
                    url: currentUrl,
                    targetLabel: t(m.sandboxFilterLabel),
                    targetRole: "combobox",
                    targetSelectorHint: 'select[name="report_range"]',
                    fieldName: "report_range",
                    rawValue:
                      nextValue === "today"
                        ? t(m.sandboxFilterOptionToday)
                        : nextValue === "week"
                          ? t(m.sandboxFilterOptionWeek)
                          : t(m.sandboxFilterOptionMonth),
                  });
                }
              }}
              value={rangeValue}
            >
              <SelectItem value="today">
                {t(m.sandboxFilterOptionToday)}
              </SelectItem>
              <SelectItem value="week">
                {t(m.sandboxFilterOptionWeek)}
              </SelectItem>
              <SelectItem value="month">
                {t(m.sandboxFilterOptionMonth)}
              </SelectItem>
            </Select>
          </div>

          <label className="flex flex-col gap-1 text-xs sm:col-span-2">
            <span className="font-medium text-foreground">
              {t(m.sandboxNoteLabel)}
            </span>
            <input
              className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground outline-none focus:border-ring"
              data-testid="teach-task-demo-note"
              name="recipient_note"
              onChange={(event) => setNoteText(event.target.value)}
              placeholder={t(m.sandboxNotePlaceholder)}
              type="text"
              value={noteText}
            />
          </label>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1 sm:col-span-2">
            <Button
              data-testid="teach-task-demo-export"
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.sandboxExportButton)}
            </Button>
            <Button
              data-testid="teach-task-demo-submit"
              data-voice-risk="confirm"
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(m.sandboxSubmitButton)}
            </Button>
          </div>
        </form>
      </div>

      <div className="flex items-center gap-2">
        <input
          aria-label={t(m.sandboxQuickStepTitle)}
          className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring disabled:opacity-60"
          data-testid="teach-task-manual-step-input"
          disabled={!isRecording}
          onChange={(event) => setManualStepText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isImeComposition(event)) {
              event.preventDefault();
              handleAddManualStep();
            }
          }}
          placeholder={t(m.sandboxQuickStepPlaceholder)}
          value={manualStepText}
        />
        <Button
          data-testid="teach-task-manual-step-add"
          disabled={!isRecording || !manualStepText.trim()}
          onClick={handleAddManualStep}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={PlusSignIcon} size={13} />
          <span>{t(m.sandboxQuickStepAdd)}</span>
        </Button>
      </div>
    </div>
  );
}
