import { Activity01Icon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { SidebarQuotaTail } from "./sidebar-quota-tail";
import { usageInsightsMessages as m } from "./usage-insights.messages";

/**
 * Opt-in Usage rail entry mounted in the primary navigation footer ONLY when
 * `sidebarQuotaBadgeMode !== "off"`. Lazy-loaded so the default `off` state
 * adds zero bytes to the initial Room bundle.
 */
export default function SidebarQuotaRailEntry({
  active,
  expanded,
  onNavigate,
  tenantId,
}: {
  readonly active: boolean;
  readonly expanded: boolean;
  readonly onNavigate: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const label = t(m.sidebarUsageNavLabel);
  const to = `/t/${encodeURIComponent(tenantId)}/settings/system?tab=usage`;

  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={label}
      className={cn(
        "flex min-w-0 cursor-pointer select-none items-center rounded-full transition-colors duration-150 hover:bg-sidebar-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        expanded
          ? "h-8 w-full justify-between gap-2 px-1.5 text-sm text-app-ink"
          : "w-full flex-col justify-center gap-0.5 py-1 text-app-muted",
        active && "bg-sidebar-muted text-app-ink",
      )}
      data-expanded={expanded ? "true" : "false"}
      data-testid="sidebar-usage-quota-link"
      onClick={onNavigate}
      title={label}
      to={to}
    >
      {expanded ? (
        <>
          <span className="flex min-w-0 items-center gap-2">
            <span className="flex size-5 shrink-0 items-center justify-center">
              <Icon icon={Activity01Icon} size={16} />
            </span>
            <span className="truncate text-[13px]">{label}</span>
          </span>
          <SidebarQuotaTail tenantId={tenantId} />
        </>
      ) : (
        <>
          <Icon icon={Activity01Icon} size={15} />
          <SidebarQuotaTail compact tenantId={tenantId} />
        </>
      )}
    </Link>
  );
}
