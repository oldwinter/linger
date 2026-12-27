import { LayoutTwoColumnIcon } from "@hugeicons/core-free-icons";
import { useLocation } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { interfaceLayoutMessages as m } from "./interface-layout.messages";
import { isEngineeringOnlyRoute } from "./layout-policy";
import { useInterfaceMode } from "./workspace-context";

/**
 * Restrained single-line banner shown when an Everyday Mode user lands directly
 * on an Engineering-only route (e.g. Live Studio or developer connectors) via
 * deep link or bookmark. Hot-switches into Engineering Mode in place.
 */
export function EngineeringRouteBanner({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const mode = useInterfaceMode();
  const location = useLocation();
  const t = useT();

  if (
    !mode?.simple ||
    !isEngineeringOnlyRoute(location.pathname, tenantId, location.search)
  ) {
    return null;
  }

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-app-surface-soft px-4 py-2 text-xs text-foreground"
      data-desktop-no-drag=""
      data-testid="engineering-route-banner"
      role="status"
    >
      <div className="flex min-w-0 items-center gap-2 text-app-muted">
        <Icon className="shrink-0" icon={LayoutTwoColumnIcon} size={14} />
        <span className="truncate font-medium text-foreground">
          {t(m.engineeringRouteNotice)}
        </span>
      </div>
      <Button
        data-testid="engineering-route-switch-btn"
        onClick={() => mode.choose("expert")}
        size="compact"
        tone="secondary"
        type="button"
      >
        {t(m.engineeringRouteCta)}
      </Button>
    </div>
  );
}
