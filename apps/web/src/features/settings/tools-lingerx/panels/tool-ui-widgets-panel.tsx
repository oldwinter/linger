import "@/app/library-surface.css";
import {
  ArrowRight01Icon,
  CursorCircleSelection01Icon,
  InformationCircleIcon,
  LayoutGridIcon,
  PinIcon,
} from "@hugeicons/core-free-icons";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useCoreModules } from "@/features/core-modules";
import { coreModulesMessages as cm } from "@/features/core-modules/core-modules.messages";
import { labsMessages as lm } from "@/features/labs/labs.messages";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import {
  pinnedWidgetsPath,
  pinnedWidgetsQueryOptions,
} from "@/features/pinned-widgets/pinned-widgets-api";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { settingsToolsMessages as tm } from "../settings-tools.messages";
import { ToolPanelShell } from "./tool-panel-shell";

export function ToolUiWidgetsPanel() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const coreModules = useCoreModules();
  const labs = useExperimentalFeaturesControl();

  const widgetsQuery = useQuery(pinnedWidgetsQueryOptions(client, tenantId));
  const widgetCount = Array.isArray(widgetsQuery.data?.items)
    ? widgetsQuery.data.items.length
    : 0;

  const hudEnabled = coreModules.isEnabled("hud-island");
  const hudStatus = coreModules.statuses["hud-island"];
  const livingUiEnabled = labs.isRawEnabled("living-ui");
  const tearOffEnabled = labs.isRawEnabled("tear-off-pinned-cards");

  return (
    <ToolPanelShell
      description={t(tm.toolUiWidgetsDescription)}
      testId="tool-panel-ui-widgets"
      title={t(tm.toolUiWidgets)}
    >
      <SettingsSection title={t(tm.uiWidgetsSummaryTitle)}>
        <SettingsCard>
          <SettingRow
            description={
              <span className="flex flex-col gap-0.5">
                <span>{t(tm.uiWidgetsSummaryDescription)}</span>
                {widgetsQuery.isSuccess ? (
                  <span className="text-[11px] text-muted-foreground/85 tabular-nums">
                    {t(tm.uiWidgetsCountSummary, { count: widgetCount })}
                  </span>
                ) : null}
              </span>
            }
            label={t(tm.uiWidgetsSummaryTitle)}
            leading={
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={LayoutGridIcon} size={16} />
              </span>
            }
          >
            <Link
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="tool-ui-widgets-open-wall"
              to={pinnedWidgetsPath(tenantId)}
            >
              <span>{t(tm.uiWidgetsOpenWall)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Link>
          </SettingRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        description={t(tm.uiWidgetsSwitchesDescription)}
        title={t(tm.uiWidgetsSwitchesTitle)}
      >
        {labs.isSimpleMode ? (
          <div
            className="flex items-start gap-2.5 rounded-xl border border-border bg-muted/45 px-4 py-3 text-xs leading-5 text-muted-foreground"
            role="status"
          >
            <Icon
              className="mt-0.5 shrink-0 text-foreground/70"
              icon={InformationCircleIcon}
              size={15}
            />
            <span>{t(tm.uiWidgetsSimpleModePreviewHint)}</span>
          </div>
        ) : null}

        <SettingsCard>
          <SettingRow
            description={t(cm.modHudIslandDescription)}
            label={
              <span className="flex flex-wrap items-center gap-1.5">
                <span>{t(cm.modHudIslandTitle)}</span>
                <SettingsStatusBadge className="h-5 px-2 text-[11px]">
                  {t(tm.uiWidgetsBadgeCore)}
                </SettingsStatusBadge>
              </span>
            }
            leading={
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={Layers01Icon} size={16} />
              </span>
            }
          >
            <input
              aria-label={t(cm.modHudIslandTitle)}
              checked={hudEnabled}
              className="agent-connector-switch"
              data-testid="tool-ui-widgets-toggle-hud-island"
              disabled={
                hudStatus === "not_installed" ||
                hudStatus === "unsupported_platform"
              }
              onChange={(event) =>
                void coreModules.setEnabled("hud-island", event.target.checked)
              }
              role="switch"
              type="checkbox"
            />
          </SettingRow>

          <SettingRow
            description={t(lm.featureLivingUiDescription)}
            label={
              <span className="flex flex-wrap items-center gap-1.5">
                <span>{t(lm.featureLivingUiTitle)}</span>
                <SettingsStatusBadge className="h-5 px-2 text-[11px]">
                  {t(tm.uiWidgetsBadgePreview)}
                </SettingsStatusBadge>
              </span>
            }
            leading={
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={CursorCircleSelection01Icon} size={16} />
              </span>
            }
          >
            <input
              aria-label={t(lm.featureLivingUiTitle)}
              checked={livingUiEnabled}
              className="agent-connector-switch"
              data-testid="tool-ui-widgets-toggle-living-ui"
              onChange={(event) =>
                labs.setEnabled("living-ui", event.target.checked)
              }
              role="switch"
              type="checkbox"
            />
          </SettingRow>

          <SettingRow
            description={t(lm.featureTearOffPinnedCardsDescription)}
            label={
              <span className="flex flex-wrap items-center gap-1.5">
                <span>{t(lm.featureTearOffPinnedCardsTitle)}</span>
                <SettingsStatusBadge className="h-5 px-2 text-[11px]">
                  {t(tm.uiWidgetsBadgePreview)}
                </SettingsStatusBadge>
              </span>
            }
            leading={
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={PinIcon} size={16} />
              </span>
            }
          >
            <input
              aria-label={t(lm.featureTearOffPinnedCardsTitle)}
              checked={tearOffEnabled}
              className="agent-connector-switch"
              data-testid="tool-ui-widgets-toggle-tear-off"
              onChange={(event) =>
                labs.setEnabled("tear-off-pinned-cards", event.target.checked)
              }
              role="switch"
              type="checkbox"
            />
          </SettingRow>
        </SettingsCard>
      </SettingsSection>
    </ToolPanelShell>
  );
}
