import { Moon02Icon, Sun02Icon } from "@hugeicons/core-free-icons";
import type { RefObject } from "react";

import type { ResolvedTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { FactoryBrandMarkSvg } from "./factory-mascots";
import type { WorkItemsFactoryPrefs } from "./factory-prefs";
import { FactorySettingsPopover } from "./factory-settings-popover";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

export interface FactoryHeaderProps {
  readonly activeCount: number;
  readonly agentCount: number;
  readonly clockBtnRef: RefObject<HTMLButtonElement | null>;
  readonly clockLabel: string;
  readonly clockTapped: boolean;
  readonly demoPaused: boolean;
  readonly isDemoMode: boolean;
  readonly onRestartDemo: () => void;
  readonly onSpawnDemoTask: () => void;
  readonly onToggleDemoPaused: () => void;
  readonly onTriggerThemeSwitch: () => void;
  readonly onUpdatePrefs: (patch: Partial<WorkItemsFactoryPrefs>) => void;
  readonly prefs: WorkItemsFactoryPrefs;
  readonly readyCount: number;
  readonly resolvedTheme: ResolvedTheme;
  readonly statusPillLabel: string;
}

export function FactoryHeader({
  activeCount,
  agentCount,
  clockBtnRef,
  clockLabel,
  clockTapped,
  demoPaused,
  isDemoMode,
  onRestartDemo,
  onSpawnDemoTask,
  onToggleDemoPaused,
  onTriggerThemeSwitch,
  onUpdatePrefs,
  prefs,
  readyCount,
  resolvedTheme,
  statusPillLabel,
}: FactoryHeaderProps) {
  const t = useT();

  return (
    <header className="lx-header">
      <div className="lx-brand-block">
        <div aria-hidden="true" className="lx-brand-mark">
          <FactoryBrandMarkSvg />
        </div>
        <div className="lx-title-wrap">
          <div className="lx-title-row">
            <h2 className="lx-title">{t(fm.title)}</h2>
            <span className="lx-mode-pill" data-testid="factory-status-pill">
              <span aria-hidden="true" className="lx-live-dot" />
              <span>{statusPillLabel}</span>
            </span>
          </div>
          <div className="lx-subtitle">
            <span>
              {isDemoMode
                ? t(fm.subtitleDemo)
                : t(fm.subtitleLive, {
                    active: activeCount,
                    agents: agentCount,
                    ready: readyCount,
                  })}
            </span>
          </div>
        </div>
      </div>

      <div className="lx-controls">
        <button
          aria-label={t(
            prefs.leadThemeSwitch ? fm.themeClockLeadTitle : fm.themeClockTitle,
          )}
          className={cn("lx-clock-btn", clockTapped && "is-tapped")}
          data-testid="factory-theme-clock-btn"
          onClick={onTriggerThemeSwitch}
          ref={clockBtnRef}
          title={t(
            prefs.leadThemeSwitch ? fm.themeClockLeadTitle : fm.themeClockTitle,
          )}
          type="button"
        >
          <span aria-hidden="true" className="lx-clock-icon">
            <Icon
              icon={resolvedTheme === "dark" ? Moon02Icon : Sun02Icon}
              size={14}
            />
          </span>
          <span>{clockLabel}</span>
        </button>

        <FactorySettingsPopover
          demoPaused={demoPaused}
          onRestartDemo={onRestartDemo}
          onSpawnDemoTask={onSpawnDemoTask}
          onToggleDemoPaused={onToggleDemoPaused}
          onUpdatePrefs={onUpdatePrefs}
          prefs={prefs}
        />
      </div>
    </header>
  );
}
