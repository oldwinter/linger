import "@/app/room-chat-surface.css";
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowLeft02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  KeyboardIcon,
  LaptopIcon,
  RefreshIcon,
  Shield01Icon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { shellDeclutterMessages as sm } from "@/i18n/shell-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useOnboardingLx } from "./bridge";
import { ensureOnboardingLxStyles } from "./onboarding-lx-styles";
import { onboardingLxMessages as m } from "./onboarding-lx.messages";
import {
  acceleratorKeycaps,
  captureAcceleratorFromEvent,
  formatAcceleratorInline,
  matchesAcceleratorEvent,
} from "./shortcut-keys";
import { StarterCards } from "./starter-cards";
import { formatBytesCompact } from "./store";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

export function OnboardingLxModal({
  initialStep,
  mode,
}: {
  readonly initialStep: 1 | 2;
  readonly mode: "first_run" | "revisit";
}) {
  ensureOnboardingLxStyles();
  const onboarding = useOnboardingLx();
  const t = useT();
  const modalRef = useRef<HTMLDivElement>(null);
  const { isDesktop, desktopState } = onboarding;
  const totalSteps = isDesktop ? 2 : 1;
  const [step, setStep] = useState<1 | 2>(isDesktop ? initialStep : 2);
  const [recording, setRecording] = useState(false);
  const [step1CustomizeOpen, setStep1CustomizeOpen] = useState(false);
  const [techDetailsOpen, setTechDetailsOpen] = useState(false);
  const [rehearsed, setRehearsed] = useState(() =>
    Boolean(onboarding.state.milestones.quick_panel),
  );
  const [previewIslandOverride, setPreviewIslandOverride] = useState<
    boolean | null
  >(null);
  const showingIslandPreview =
    previewIslandOverride ?? Boolean(desktopState?.hudIslandEnabled);
  const [selectedStarter, setSelectedStarter] = useState<number>(0);
  const focusStarterAfterSelection = useRef<number | null>(null);

  const platform = desktopState?.platform ?? "darwin";
  const quickPanel = desktopState?.shortcuts.quickPanel;
  const currentAccel = quickPanel?.accelerator ?? "CommandOrControl+Alt+Space";
  const defaultAccel =
    quickPanel?.defaultAccelerator ?? "CommandOrControl+Alt+Space";
  const altAccel = quickPanel?.alternateAccelerator ?? "Alt+Space";
  const keycaps = useMemo(
    () => acceleratorKeycaps(currentAccel, platform),
    [currentAccel, platform],
  );
  const inlineShortcut = useMemo(
    () => formatAcceleratorInline(currentAccel, platform),
    [currentAccel, platform],
  );

  const handleTryQuickPanel = useCallback(() => {
    setRehearsed(true);
    void onboarding.tryQuickPanel();
  }, [onboarding]);

  const handleAdvanceStarter = useCallback(
    (index: number) => {
      if (index === 0) {
        onboarding.fillComposerAndClose(t(m.starterOrganizePrompt));
      } else if (index === 1) {
        if (onboarding.isDesktop) {
          void onboarding.pickReadOnlyFolder().then((granted) => {
            if (granted) {
              onboarding.fillComposerAndClose(
                t(m.starterFolderPrompt, { label: granted.label }),
              );
            }
          });
        } else {
          onboarding.fillComposerAndClose(t(m.starterFolderWebPrompt));
        }
      } else {
        onboarding.fillComposerAndClose();
      }
    },
    [onboarding, t],
  );

  useLayoutEffect(() => {
    const modalEl = modalRef.current;
    if (!modalEl) return;

    const dialogEl = modalEl.closest("dialog");
    const isolatedNodes: Array<{
      readonly el: HTMLElement;
      readonly prevAriaHidden: string | null;
      readonly prevInertAttr: string | null;
      readonly prevInertProp: boolean;
    }> = [];
    for (const child of Array.from(document.body.children)) {
      if (
        !(child instanceof HTMLElement) ||
        child === dialogEl ||
        child.contains(modalEl)
      ) {
        continue;
      }
      isolatedNodes.push({
        el: child,
        prevAriaHidden: child.getAttribute("aria-hidden"),
        prevInertAttr: child.getAttribute("inert"),
        prevInertProp: Boolean(child.inert),
      });
      child.setAttribute("aria-hidden", "true");
      child.setAttribute("inert", "");
      child.inert = true;
    }

    if (!modalEl.contains(document.activeElement)) {
      modalEl.focus({ preventScroll: true });
    }

    return () => {
      for (const record of isolatedNodes) {
        if (record.prevAriaHidden === null) {
          record.el.removeAttribute("aria-hidden");
        } else {
          record.el.setAttribute("aria-hidden", record.prevAriaHidden);
        }
        if (record.prevInertAttr === null) {
          record.el.removeAttribute("inert");
        } else {
          record.el.setAttribute("inert", record.prevInertAttr);
        }
        record.el.inert = record.prevInertProp;
      }
    };
  }, []);

  useLayoutEffect(() => {
    const modalEl = modalRef.current;
    if (!modalEl) return;
    if (!modalEl.contains(document.activeElement)) {
      modalEl.focus({ preventScroll: true });
    }
  }, [step]);

  useLayoutEffect(() => {
    const index = focusStarterAfterSelection.current;
    if (index === null || step !== 2) return;
    focusStarterAfterSelection.current = null;
    const card = modalRef.current?.querySelector<HTMLButtonElement>(
      `[data-testid="onboarding-lx-starter-${["organize", "folder", "chat"][index]}"]`,
    );
    card?.focus({ preventScroll: true });
  }, [selectedStarter, step]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      if (recording) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") {
          setRecording(false);
          return;
        }
        const captured = captureAcceleratorFromEvent(event, platform);
        if (captured) {
          setRecording(false);
          void onboarding.setQuickPanelShortcut(captured);
        }
        return;
      }

      if (event.key === "Tab") {
        const modalEl = modalRef.current;
        if (!modalEl) return;
        const focusables = Array.from(
          modalEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter(
          (el) =>
            !el.closest("[inert]") && el.getAttribute("aria-hidden") !== "true",
        );
        if (focusables.length === 0) {
          event.preventDefault();
          modalEl.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !modalEl.contains(active) || active === modalEl) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
          return;
        }
        if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
          return;
        }
        return;
      }

      if (step === 1 && isDesktop) {
        if (matchesAcceleratorEvent(event, currentAccel, platform)) {
          event.preventDefault();
          event.stopPropagation();
          handleTryQuickPanel();
          return;
        }
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onboarding.closeGuide({ skipped: mode === "first_run" });
        return;
      }

      if (step === 1 && event.key === "Enter") {
        const tag = (event.target as HTMLElement | null)?.tagName;
        if (tag === "BUTTON" || tag === "A") return;
        event.preventDefault();
        setStep(2);
        return;
      }

      if (step === 2) {
        if (
          event.defaultPrevented ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        if (event.key === "1") {
          event.preventDefault();
          handleAdvanceStarter(0);
        } else if (event.key === "2") {
          event.preventDefault();
          handleAdvanceStarter(1);
        } else if (event.key === "3") {
          event.preventDefault();
          handleAdvanceStarter(2);
        } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault();
          const next = (selectedStarter + 1) % 3;
          if (
            (event.target as HTMLElement | null)?.closest(
              '[data-testid^="onboarding-lx-starter-"]',
            )
          ) {
            focusStarterAfterSelection.current = next;
          }
          setSelectedStarter(next);
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = (selectedStarter + 2) % 3;
          if (
            (event.target as HTMLElement | null)?.closest(
              '[data-testid^="onboarding-lx-starter-"]',
            )
          ) {
            focusStarterAfterSelection.current = next;
          }
          setSelectedStarter(next);
        } else if (event.key === "Enter") {
          const tag = (event.target as HTMLElement | null)?.tagName;
          if (tag === "BUTTON" || tag === "A") return;
          event.preventDefault();
          handleAdvanceStarter(selectedStarter);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    currentAccel,
    handleAdvanceStarter,
    handleTryQuickPanel,
    isDesktop,
    mode,
    onboarding,
    platform,
    recording,
    selectedStarter,
    step,
  ]);

  const radar = desktopState?.radar;
  const readyEngines = useMemo(
    () =>
      (radar?.engines ?? []).filter(
        (engine) => engine.status === "ready" || engine.status === "installed",
      ),
    [radar?.engines],
  );
  const readyTools = useMemo(
    () =>
      (radar?.harnesses ?? []).filter(
        (tool) => tool.installed && tool.authenticated,
      ),
    [radar?.harnesses],
  );
  const bgDownload = desktopState?.backgroundResume;
  const grantedFolder = desktopState?.grantedFolders[0];
  const displayStepNumber = isDesktop ? step : 1;

  const hardwareLine = useMemo(() => {
    if (!radar) return null;
    const hw = radar.hardware;
    const mem = formatBytesCompact(hw.totalMemoryBytes);
    if (hw.unifiedMemory && hw.gpuName) {
      return t(m.radarHardwareUnified, { gpu: hw.gpuName, mem });
    }
    if (hw.freeDiskBytes) {
      return t(m.radarHardwareStandard, {
        mem,
        disk: formatBytesCompact(hw.freeDiskBytes),
      });
    }
    return t(m.radarHardwareSimple, { mem });
  }, [radar, t]);

  const bgPercent =
    bgDownload && bgDownload.total && bgDownload.total > 0
      ? Math.min(
          100,
          Math.round((bgDownload.completed / bgDownload.total) * 100),
        )
      : 0;

  return (
    <ModalDialog
      ariaLabel={step === 1 && isDesktop ? t(m.card1Title) : t(m.card2Title)}
      className="olx-modal-dialog"
      onCancel={() => {
        if (recording) {
          setRecording(false);
          return;
        }
        onboarding.closeGuide({ skipped: mode === "first_run" });
      }}
      onClose={() => onboarding.closeGuide({ skipped: mode === "first_run" })}
    >
      <div
        aria-labelledby="olx-modal-title"
        className="olx-modal focus:outline-none"
        data-testid="onboarding-lx-modal"
        ref={modalRef}
        tabIndex={-1}
      >
        {/* Top segmented progress & controls */}
        <div className="flex items-center justify-between gap-3 border-b border-border px-6 pt-4 pb-3">
          <div className="flex items-center gap-3">
            <div aria-hidden="true" className="flex items-center gap-1.5">
              {Array.from({ length: totalSteps }, (_, idx) => {
                const active = idx + 1 <= displayStepNumber;
                return (
                  <span
                    className={cn(
                      "olx-step-seg",
                      totalSteps === 1 ? "w-14" : "w-9",
                      active && "olx-step-seg--active",
                    )}
                    key={idx}
                  />
                );
              })}
            </div>
            <span className="text-xs font-medium text-muted-foreground">
              {t(m.stepCounter, {
                current: displayStepNumber,
                total: totalSteps,
              })}
            </span>
            {mode === "revisit" ? (
              <span
                className="olx-emerald-pill rounded-full px-2 py-0.5 text-[11px] font-medium"
                data-testid="onboarding-lx-revisit-badge"
              >
                {t(m.revisitBadge)}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1">
            <Button
              data-testid="onboarding-lx-skip"
              onClick={() =>
                onboarding.closeGuide({ skipped: mode === "first_run" })
              }
              size="compact"
              tone="ghost"
            >
              {t(m.skip)}
            </Button>
            <button
              aria-label={t(m.closeGuide)}
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close=""
              onClick={() =>
                onboarding.closeGuide({ skipped: mode === "first_run" })
              }
              type="button"
            >
              <Icon icon={Cancel01Icon} size={15} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="workspace-scrollbar flex-1 overflow-y-auto px-6 py-5">
          {step === 1 && isDesktop ? (
            <div className="space-y-4" data-testid="onboarding-lx-card-1">
              <div className="space-y-1">
                <h2
                  className="text-xl font-semibold tracking-tight text-foreground"
                  id="olx-modal-title"
                >
                  {t(m.card1Title)}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t(m.card1Subtitle)}
                </p>
              </div>

              {/* Raycast shortcut rehearsal stage */}
              <div className="olx-section-panel p-4">
                <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                  <Icon icon={KeyboardIcon} size={14} />
                  <span>{t(m.shortcutStageTitle)}</span>
                </div>

                {/* Tactile keycaps + secondary Try button so Next stays the single primary CTA */}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <div
                      className="flex items-center gap-1.5"
                      data-testid="onboarding-lx-keycaps"
                    >
                      {keycaps.map((cap, idx) => (
                        <kbd
                          className={cn(
                            "olx-keycap",
                            rehearsed && "olx-keycap--active",
                          )}
                          key={`${cap}-${idx}`}
                        >
                          {cap}
                        </kbd>
                      ))}
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {rehearsed ? (
                        <span
                          className="olx-accent-text inline-flex items-center gap-1 font-medium"
                          data-testid="onboarding-lx-shortcut-unlocked"
                        >
                          <Icon icon={CheckmarkCircle02Icon} size={14} />
                          {t(m.shortcutUnlockedBadge)}
                        </span>
                      ) : (
                        t(m.shortcutDormantHint, { keys: inlineShortcut })
                      )}
                    </span>
                  </div>
                  <Button
                    data-testid="onboarding-lx-try-shortcut"
                    onClick={handleTryQuickPanel}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.shortcutTryBtn)}
                  </Button>
                </div>

                {quickPanel?.conflict ? (
                  <div
                    className="olx-warn-banner mt-3 flex items-center gap-2 px-3 py-2 text-xs"
                    data-testid="onboarding-lx-shortcut-conflict"
                    role="alert"
                  >
                    <Icon
                      className="shrink-0"
                      icon={AlertCircleIcon}
                      size={14}
                    />
                    <span>{t(m.shortcutConflictWarn)}</span>
                  </div>
                ) : null}

                {/* Spring mini Quick Panel rehearsal preview */}
                {rehearsed ? (
                  <div
                    className="olx-mini-panel mt-3.5 px-3.5 py-2.5"
                    data-testid="onboarding-lx-mini-panel"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs text-foreground">
                        <span className="olx-dot-emerald" />
                        <span className="font-medium">
                          {t(m.shortcutMiniPlaceholder)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="rounded bg-muted px-1.5 py-0.5">
                          {t(m.shortcutMiniHintAsk)}
                        </span>
                        <span className="rounded bg-muted px-1.5 py-0.5">
                          {t(m.shortcutMiniHintNote)}
                        </span>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Zero-popup permission promise bar */}
              <div className="olx-section-panel flex items-start gap-2.5 px-3.5 py-2.5 text-xs text-muted-foreground">
                <Icon
                  className="olx-accent-text mt-0.5 shrink-0"
                  icon={Shield01Icon}
                  size={15}
                />
                <div className="space-y-0.5">
                  <div className="font-medium text-foreground">
                    {t(m.permissionsPromiseTitle)}
                  </div>
                  <p className="leading-relaxed">
                    {t(m.permissionsPromiseBody)}
                  </p>
                </div>
              </div>

              {/* Optional shortcut presets & Desktop surface toggles tucked behind disclosure */}
              <div className="olx-card-box overflow-hidden">
                <button
                  aria-expanded={step1CustomizeOpen}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="onboarding-lx-step1-customize"
                  onClick={() => {
                    const nextOpen = !step1CustomizeOpen;
                    setStep1CustomizeOpen(nextOpen);
                    if (!nextOpen) {
                      setRecording(false);
                    }
                  }}
                  type="button"
                >
                  <span>{t(sm.step1CustomizeDisclosure)}</span>
                  <Icon
                    className="shrink-0"
                    icon={
                      step1CustomizeOpen ? ArrowDown01Icon : ArrowRight01Icon
                    }
                    size={14}
                  />
                </button>

                {step1CustomizeOpen ? (
                  <div
                    className="space-y-3 border-t border-border px-3.5 py-3"
                    data-testid="onboarding-lx-step1-customize-panel"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        aria-pressed={
                          currentAccel.toLowerCase() ===
                          defaultAccel.toLowerCase()
                        }
                        className={cn(
                          "olx-preset-btn",
                          currentAccel.toLowerCase() ===
                            defaultAccel.toLowerCase() &&
                            "olx-preset-btn--active",
                        )}
                        data-testid="onboarding-lx-preset-default"
                        onClick={() =>
                          void onboarding.setQuickPanelShortcut(defaultAccel)
                        }
                        type="button"
                      >
                        {formatAcceleratorInline(defaultAccel, platform)} ·{" "}
                        {t(m.shortcutPresetDefault)}
                      </button>
                      <button
                        aria-pressed={
                          currentAccel.toLowerCase() === altAccel.toLowerCase()
                        }
                        className={cn(
                          "olx-preset-btn",
                          currentAccel.toLowerCase() ===
                            altAccel.toLowerCase() && "olx-preset-btn--active",
                        )}
                        data-testid="onboarding-lx-preset-alt"
                        onClick={() =>
                          void onboarding.setQuickPanelShortcut(altAccel)
                        }
                        type="button"
                      >
                        {formatAcceleratorInline(altAccel, platform)} ·{" "}
                        {t(m.shortcutPresetAlt)}
                      </button>
                      <button
                        aria-pressed={recording}
                        className={cn(
                          "olx-preset-btn",
                          recording && "olx-preset-btn--active",
                        )}
                        data-testid="onboarding-lx-record-shortcut"
                        onClick={() => setRecording((prev) => !prev)}
                        type="button"
                      >
                        {recording
                          ? t(m.shortcutRecordingPrompt)
                          : t(m.shortcutRecordBtn)}
                      </button>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div className="olx-section-panel flex flex-col justify-between gap-3 p-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <div className="text-[13px] font-medium text-foreground">
                              {t(m.toggleTrayTitle)}
                            </div>
                            <p className="text-xs leading-relaxed text-muted-foreground">
                              {t(m.toggleTrayDesc)}
                            </p>
                          </div>
                          <SwitchToggle
                            checked={desktopState?.openAtLogin ?? true}
                            label={t(m.toggleTrayTitle)}
                            onChange={(next) =>
                              void onboarding.setOpenAtLogin(next)
                            }
                            testId="onboarding-lx-toggle-tray"
                            voiceRisk="never"
                          />
                        </div>
                        <div className="inline-flex w-fit items-center gap-2 rounded-md border border-border bg-muted px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                          <span className="font-semibold text-foreground">
                            LingerX
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="olx-dot-amber" />
                            {t(m.trayPreviewNeedsYou)}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="olx-dot-emerald" />
                            {t(m.trayPreviewRunning)}
                          </span>
                        </div>
                      </div>

                      <div className="olx-section-panel flex flex-col justify-between gap-3 p-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <div className="text-[13px] font-medium text-foreground">
                              {t(m.toggleIslandTitle)}
                            </div>
                            <p className="text-xs leading-relaxed text-muted-foreground">
                              {t(m.toggleIslandDesc)}
                            </p>
                          </div>
                          <SwitchToggle
                            checked={desktopState?.hudIslandEnabled ?? false}
                            label={t(m.toggleIslandTitle)}
                            onChange={(next) => {
                              setPreviewIslandOverride(next);
                              void onboarding.setHudIsland(next);
                            }}
                            testId="onboarding-lx-toggle-island"
                            voiceRisk="never"
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            aria-expanded={showingIslandPreview}
                            className="olx-accent-text text-xs font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-testid="onboarding-lx-preview-island-btn"
                            onClick={() =>
                              setPreviewIslandOverride(!showingIslandPreview)
                            }
                            type="button"
                          >
                            {showingIslandPreview
                              ? t(m.toggleIslandHidePreviewBtn)
                              : t(m.toggleIslandPreviewBtn)}
                          </button>
                          {showingIslandPreview ? (
                            <div
                              className="olx-island-pill text-[11px]"
                              data-testid="onboarding-lx-island-preview"
                            >
                              <span className="olx-dot-emerald" />
                              <span>{t(m.islandPreviewStatus)}</span>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="space-y-4" data-testid="onboarding-lx-card-2">
              <div className="space-y-1">
                <h2
                  className="text-xl font-semibold tracking-tight text-foreground"
                  id="olx-modal-title"
                >
                  {t(m.card2Title)}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t(sm.card2Subtitle)}
                </p>
              </div>

              {/* Calm plain-language local assurance with expandable technical details */}
              <div
                className="olx-section-panel p-3.5"
                data-testid="onboarding-lx-radar-strip"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span
                    className="inline-flex items-center gap-2 text-xs font-medium text-foreground"
                    data-testid="onboarding-lx-calm-assurance"
                  >
                    <Icon
                      className="olx-accent-text shrink-0"
                      icon={Shield01Icon}
                      size={14}
                    />
                    <span>
                      {t(
                        isDesktop
                          ? sm.radarCalmSummaryDesktop
                          : sm.radarCalmSummaryWeb,
                      )}
                    </span>
                  </span>
                  <div className="flex items-center gap-3">
                    <button
                      aria-expanded={techDetailsOpen}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="onboarding-lx-tech-details-toggle"
                      onClick={() => setTechDetailsOpen((prev) => !prev)}
                      type="button"
                    >
                      <span>{t(sm.radarTechDetailsLabel)}</span>
                      <Icon
                        icon={
                          techDetailsOpen ? ArrowDown01Icon : ArrowRight01Icon
                        }
                        size={13}
                      />
                    </button>
                    <button
                      className="olx-accent-text inline-flex items-center gap-0.5 text-xs font-medium hover:underline"
                      data-testid="onboarding-lx-manage-models"
                      onClick={() => onboarding.openSettingsSection("models")}
                      type="button"
                    >
                      <span>{t(m.radarManageModels)}</span>
                      <Icon icon={ArrowRight01Icon} size={13} />
                    </button>
                  </div>
                </div>

                {techDetailsOpen ? (
                  <div
                    className="mt-3 space-y-2.5 border-t border-border pt-3"
                    data-testid="onboarding-lx-tech-details-panel"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <Icon
                            className="text-muted-foreground"
                            icon={LaptopIcon}
                            size={14}
                          />
                          {isDesktop
                            ? (hardwareLine ?? t(m.radarScanning))
                            : t(m.radarWebSummary)}
                        </span>
                        <span
                          className="olx-emerald-pill inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
                          data-testid="onboarding-lx-zero-outbound-pill"
                        >
                          <span className="olx-dot-emerald" />
                          {t(m.radarOutboundZero)}
                        </span>
                        {radar?.installAudit?.verified ? (
                          <span
                            className="olx-emerald-pill inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                            data-testid="onboarding-lx-ed25519-pill"
                          >
                            <Icon icon={Tick02Icon} size={11} />
                            {t(m.radarAuditVerified)}
                          </span>
                        ) : null}
                      </div>
                      {isDesktop ? (
                        <button
                          aria-label={t(m.radarRefresh)}
                          className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          disabled={radar?.scanning}
                          onClick={() => void onboarding.refreshRadar()}
                          type="button"
                        >
                          <Icon
                            className={cn(
                              radar?.scanning && "motion-safe:animate-spin",
                            )}
                            icon={RefreshIcon}
                            size={13}
                          />
                          <span>{t(m.radarRefresh)}</span>
                        </button>
                      ) : null}
                    </div>

                    {isDesktop &&
                    (readyEngines.length > 0 || readyTools.length > 0) ? (
                      <div
                        className="flex flex-wrap items-center gap-1.5"
                        data-testid="onboarding-lx-engine-pills"
                      >
                        {readyEngines.map((engine) => (
                          <span
                            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-foreground"
                            key={engine.id}
                          >
                            <span className="olx-dot-emerald" />
                            {engine.modelCount > 0
                              ? t(m.radarReadyModelsCount, {
                                  name: engine.label,
                                  count: engine.modelCount,
                                })
                              : t(m.radarReadySimple, { name: engine.label })}
                          </span>
                        ))}
                        {readyTools.map((tool) => (
                          <span
                            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-foreground"
                            key={tool.id}
                          >
                            <span className="olx-dot-emerald" />
                            {t(m.radarReadySimple, { name: tool.label })}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {bgDownload &&
                (bgDownload.state === "downloading" ||
                  bgDownload.state === "verifying" ||
                  bgDownload.state === "pending") ? (
                  <div
                    className="olx-card-box mt-3 p-2.5"
                    data-testid="onboarding-lx-bg-download"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex items-center gap-1.5 font-medium text-foreground">
                        <Icon
                          className="olx-accent-text"
                          icon={SparklesIcon}
                          size={13}
                        />
                        {bgDownload.state === "verifying"
                          ? t(m.bgDownloadVerifying, {
                              model: bgDownload.modelName ?? bgDownload.modelId,
                            })
                          : t(m.bgDownloadActive, {
                              model: bgDownload.modelName ?? bgDownload.modelId,
                              percent: bgPercent,
                            })}
                      </span>
                      <button
                        className="text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                        data-voice-risk="never"
                        onClick={() =>
                          void onboarding.cancelBackgroundDownload()
                        }
                        type="button"
                      >
                        {t(m.bgDownloadCancel)}
                      </button>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className="olx-accent-fill ui-progress-fill"
                        style={{
                          transform: `scaleX(${Math.max(4, bgPercent) / 100})`,
                        }}
                      />
                    </div>
                    <div className="mt-1 text-[11px] text-muted-foreground">
                      {t(m.bgDownloadResumeHint)}
                    </div>
                  </div>
                ) : null}
              </div>

              <StarterCards
                grantedFolderLabel={grantedFolder?.label}
                onFillPrompt={onboarding.fillComposerAndClose}
                onSelectIndex={setSelectedStarter}
                selectedIndex={selectedStarter}
                variant="modal"
              />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/40 px-6 py-3">
          <span className="text-[11px] text-muted-foreground">
            {step === 1 && isDesktop ? t(m.kbdHintCard1) : t(m.kbdHintCard2)}
          </span>
          <div className="flex items-center gap-2">
            {step === 2 && isDesktop ? (
              <Button
                data-testid="onboarding-lx-back"
                onClick={() => setStep(1)}
                size="compact"
                tone="ghost"
              >
                <Icon icon={ArrowLeft02Icon} size={14} />
                {t(m.back)}
              </Button>
            ) : null}
            {step === 1 && isDesktop ? (
              <Button
                data-testid="onboarding-lx-next"
                onClick={() => {
                  setRecording(false);
                  setStep(2);
                }}
                size="compact"
                tone="primary"
              >
                {t(m.next)}
                <Icon icon={ArrowRight01Icon} size={14} />
              </Button>
            ) : (
              <Button
                data-testid="onboarding-lx-finish"
                onClick={() => onboarding.fillComposerAndClose()}
                size="compact"
                tone="primary"
              >
                {t(m.finish)}
                <Icon icon={ArrowRight01Icon} size={14} />
              </Button>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}

function SwitchToggle({
  checked,
  label,
  onChange,
  testId,
  voiceRisk,
}: {
  readonly checked: boolean;
  readonly label: string;
  readonly onChange: (next: boolean) => void;
  readonly testId: string;
  readonly voiceRisk?: "confirm" | "never";
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className={cn(
        "olx-switch focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        checked && "olx-switch--on",
      )}
      data-testid={testId}
      data-voice-risk={voiceRisk}
      onClick={() => onChange(!checked)}
      role="switch"
      type="button"
    >
      <span className="olx-switch-thumb" />
    </button>
  );
}
