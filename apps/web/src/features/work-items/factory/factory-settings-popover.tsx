import {
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
  RefreshIcon,
  SlidersHorizontalIcon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  FACTORY_MOTION_SPEEDS,
  type FactoryMotionOverride,
  type FactoryRunMode,
  type WorkItemsFactoryPrefs,
} from "./factory-prefs";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

export interface FactorySettingsPopoverProps {
  readonly demoPaused: boolean;
  readonly onRestartDemo: () => void;
  readonly onSpawnDemoTask: () => void;
  readonly onToggleDemoPaused: () => void;
  readonly onUpdatePrefs: (patch: Partial<WorkItemsFactoryPrefs>) => void;
  readonly prefs: WorkItemsFactoryPrefs;
}

const MOTION_OPTIONS: readonly {
  readonly id: FactoryMotionOverride;
  readonly labelKey: "motionSystem" | "motionFull" | "motionReduced";
}[] = [
  { id: "system", labelKey: "motionSystem" },
  { id: "full", labelKey: "motionFull" },
  { id: "reduced", labelKey: "motionReduced" },
];

const MODE_OPTIONS: readonly {
  readonly id: FactoryRunMode;
  readonly labelKey: "modeLive" | "modeDemo";
}[] = [
  { id: "live", labelKey: "modeLive" },
  { id: "demo", labelKey: "modeDemo" },
];

/**
 * Clean popover tucking all secondary Software Factory controls (cadence,
 * synthesized audio, motion override, Lead light-switch transition, hidden-tab
 * auto-pause, and Live vs. Sandbox Demo controls) behind one toolbar button.
 */
export function FactorySettingsPopover({
  demoPaused,
  onRestartDemo,
  onSpawnDemoTask,
  onToggleDemoPaused,
  onUpdatePrefs,
  prefs,
}: FactorySettingsPopoverProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: PointerEvent) {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const hasNonDefaultPrefs =
    prefs.speed !== 1 ||
    prefs.soundEnabled ||
    prefs.motionOverride !== "system" ||
    !prefs.leadThemeSwitch ||
    !prefs.pauseWhenHidden ||
    prefs.runMode === "demo";

  return (
    <div className="lx-settings-anchor" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn("lx-btn", open && "is-active")}
        data-testid="factory-advanced-settings-trigger"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <Icon icon={SlidersHorizontalIcon} size={14} />
        <span>{t(fm.advancedSettings)}</span>
        {hasNonDefaultPrefs && !open ? (
          <span aria-hidden="true" className="lx-settings-dot" />
        ) : null}
      </button>

      {open ? (
        <dialog
          aria-label={t(fm.advancedSettingsPanel)}
          className="lx-settings-popover app-popover-card"
          data-testid="factory-advanced-settings-panel"
          open
        >
          <header className="lx-settings-head">
            <span className="lx-settings-title">{t(fm.advancedSettings)}</span>
            <button
              aria-label={t(fm.closeAdvancedSettings)}
              className="lx-settings-close"
              data-voice-close
              onClick={() => setOpen(false)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </header>

          <div className="lx-settings-body">
            {/* Motion speed / demo cadence */}
            <div className="lx-setting-row is-stacked">
              <div className="lx-setting-copy">
                <span className="lx-setting-label">
                  {t(fm.settingSpeedLabel)}
                </span>
                <span className="lx-setting-hint">
                  {t(fm.settingSpeedHint)}
                </span>
              </div>
              <div
                aria-label={t(fm.settingSpeedLabel)}
                className="lx-segmented lx-segmented-full"
                role="group"
              >
                {FACTORY_MOTION_SPEEDS.map((speed) => (
                  <button
                    aria-pressed={prefs.speed === speed}
                    className={cn(
                      "lx-seg-btn",
                      prefs.speed === speed && "is-active",
                    )}
                    key={speed}
                    onClick={() => onUpdatePrefs({ speed })}
                    type="button"
                  >
                    {speed}×
                  </button>
                ))}
              </div>
            </div>

            {/* Motion override (System / Full / Reduced) */}
            <div className="lx-setting-row is-stacked">
              <div className="lx-setting-copy">
                <span className="lx-setting-label">
                  {t(fm.settingMotionLabel)}
                </span>
                <span className="lx-setting-hint">
                  {t(fm.settingMotionHint)}
                </span>
              </div>
              <div
                aria-label={t(fm.settingMotionLabel)}
                className="lx-segmented lx-segmented-full"
                role="group"
              >
                {MOTION_OPTIONS.map((option) => (
                  <button
                    aria-pressed={prefs.motionOverride === option.id}
                    className={cn(
                      "lx-seg-btn lx-seg-btn-text",
                      prefs.motionOverride === option.id && "is-active",
                    )}
                    key={option.id}
                    onClick={() => onUpdatePrefs({ motionOverride: option.id })}
                    type="button"
                  >
                    {t(fm[option.labelKey])}
                  </button>
                ))}
              </div>
            </div>

            {/* Gentle synthesized sound */}
            <div className="lx-setting-row">
              <div className="lx-setting-copy">
                <span className="lx-setting-label">
                  {t(fm.settingSoundLabel)}
                </span>
                <span className="lx-setting-hint">
                  {t(fm.settingSoundHint)}
                </span>
              </div>
              <button
                aria-checked={prefs.soundEnabled}
                aria-label={t(fm.settingSoundLabel)}
                className={cn("lx-switch", prefs.soundEnabled && "is-on")}
                data-testid="factory-setting-sound"
                onClick={() =>
                  onUpdatePrefs({ soundEnabled: !prefs.soundEnabled })
                }
                role="switch"
                type="button"
              >
                <Icon
                  icon={prefs.soundEnabled ? VolumeHighIcon : VolumeOffIcon}
                  size={13}
                />
                <span>
                  {t(prefs.soundEnabled ? fm.toggleOn : fm.toggleOff)}
                </span>
              </button>
            </div>

            {/* Lead light-switch day/night transition */}
            <div className="lx-setting-row">
              <div className="lx-setting-copy">
                <span className="lx-setting-label">
                  {t(fm.settingLeadSwitchLabel)}
                </span>
                <span className="lx-setting-hint">
                  {t(fm.settingLeadSwitchHint)}
                </span>
              </div>
              <button
                aria-checked={prefs.leadThemeSwitch}
                aria-label={t(fm.settingLeadSwitchLabel)}
                className={cn("lx-switch", prefs.leadThemeSwitch && "is-on")}
                data-testid="factory-setting-lead-switch"
                onClick={() =>
                  onUpdatePrefs({ leadThemeSwitch: !prefs.leadThemeSwitch })
                }
                role="switch"
                type="button"
              >
                <span>
                  {t(prefs.leadThemeSwitch ? fm.toggleOn : fm.toggleOff)}
                </span>
              </button>
            </div>

            {/* Pause animations when tab is hidden */}
            <div className="lx-setting-row">
              <div className="lx-setting-copy">
                <span className="lx-setting-label">
                  {t(fm.settingAutoPauseLabel)}
                </span>
                <span className="lx-setting-hint">
                  {t(fm.settingAutoPauseHint)}
                </span>
              </div>
              <button
                aria-checked={prefs.pauseWhenHidden}
                aria-label={t(fm.settingAutoPauseLabel)}
                className={cn("lx-switch", prefs.pauseWhenHidden && "is-on")}
                data-testid="factory-setting-auto-pause"
                onClick={() =>
                  onUpdatePrefs({ pauseWhenHidden: !prefs.pauseWhenHidden })
                }
                role="switch"
                type="button"
              >
                <span>
                  {t(prefs.pauseWhenHidden ? fm.toggleOn : fm.toggleOff)}
                </span>
              </button>
            </div>

            <div className="lx-settings-divider" />

            {/* Live data vs. Sandbox Demo / Timelapse Replay */}
            <div className="lx-setting-row is-stacked">
              <div className="lx-setting-copy">
                <span className="lx-setting-label">
                  {t(fm.settingModeLabel)}
                </span>
                <span className="lx-setting-hint">{t(fm.settingModeHint)}</span>
              </div>
              <div
                aria-label={t(fm.settingModeLabel)}
                className="lx-segmented lx-segmented-full"
                role="group"
              >
                {MODE_OPTIONS.map((option) => (
                  <button
                    aria-pressed={prefs.runMode === option.id}
                    className={cn(
                      "lx-seg-btn lx-seg-btn-text",
                      prefs.runMode === option.id && "is-active",
                    )}
                    key={option.id}
                    onClick={() => onUpdatePrefs({ runMode: option.id })}
                    type="button"
                  >
                    {t(fm[option.labelKey])}
                  </button>
                ))}
              </div>
            </div>

            {prefs.runMode === "demo" ? (
              <div
                aria-label={t(fm.demoControlsLabel)}
                className="lx-demo-controls"
                data-testid="factory-demo-controls"
                role="group"
              >
                <button
                  className={cn("lx-btn", demoPaused && "is-active")}
                  onClick={onToggleDemoPaused}
                  type="button"
                >
                  <Icon icon={demoPaused ? PlayIcon : PauseIcon} size={13} />
                  <span>{t(demoPaused ? fm.demoResume : fm.demoPause)}</span>
                </button>
                <button
                  className="lx-btn"
                  onClick={onSpawnDemoTask}
                  type="button"
                >
                  <Icon icon={PlusSignIcon} size={13} />
                  <span>{t(fm.demoSpawnTask)}</span>
                </button>
                <button
                  className="lx-btn"
                  data-voice-risk="confirm"
                  onClick={onRestartDemo}
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={13} />
                  <span>{t(fm.demoRestart)}</span>
                </button>
              </div>
            ) : null}
          </div>
        </dialog>
      ) : null}
    </div>
  );
}
