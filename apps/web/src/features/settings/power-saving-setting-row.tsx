import { setPowerSavingMode, usePowerSavingMode } from "@/app/power-saving";
import { b14aModelCalmExportMessages as b14a } from "@/i18n/b14a-model-calm-export.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { SettingRow } from "./settings-ui";

export function PowerSavingSettingRow() {
  const t = useT();
  const enabled = usePowerSavingMode();

  return (
    <SettingRow
      data-testid="power-saving-setting-row"
      description={t(b14a.powerSavingDescription)}
      label={
        <span className="inline-flex items-center gap-2">
          <span>{t(b14a.powerSavingTitle)}</span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
              enabled
                ? "border-foreground/15 bg-muted text-foreground"
                : "border-border/70 bg-card/50 text-muted-foreground",
            )}
            data-testid="power-saving-status-badge"
          >
            {t(enabled ? b14a.powerSavingOnBadge : b14a.powerSavingOffBadge)}
          </span>
        </span>
      }
    >
      <div className="flex flex-wrap items-center justify-end gap-2">
        <input
          aria-label={t(b14a.powerSavingToggleLabel)}
          checked={enabled}
          className="agent-connector-switch"
          data-power-saving-state={enabled ? "on" : "off"}
          data-testid="power-saving-toggle"
          onChange={(event) => {
            setPowerSavingMode(event.target.checked);
          }}
          role="switch"
          type="checkbox"
        />
      </div>
    </SettingRow>
  );
}
