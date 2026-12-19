import { Calendar03Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { currentDashboardActorId } from "../work-item-dashboard-filters";
import { isResolvableWorkItem } from "../work-item-transitions";
import { dayPlannerMessages as m } from "./day-planner.messages";

const DayPlanner = lazy(() => import("./day-planner"));

export function DayPlannerAction({
  disabled,
  selected,
  items,
  tenantId,
}: {
  disabled: boolean;
  selected: readonly TeamHubWorkItem[];
  items: readonly TeamHubWorkItem[];
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const { data } = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: false,
  });
  const actor = data && currentDashboardActorId(data, tenantId);
  const [open, setOpen] = useState(false);
  const t = useT();
  if (
    !actor ||
    !data ||
    !selected.length ||
    !selected.every(isResolvableWorkItem)
  )
    return null;
  return (
    <>
      <Button size="compact" disabled={disabled} onClick={() => setOpen(true)}>
        <Icon icon={Calendar03Icon} size={14} />
        {t(m.open)}
      </Button>
      {open ? (
        <Suspense fallback={<span role="status">{t(m.pending)}</span>}>
          <DayPlanner
            key={JSON.stringify([data.account.id, tenantId, actor])}
            account={data.account.id}
            actor={actor}
            tenant={tenantId}
            selected={selected}
            items={items.filter(isResolvableWorkItem)}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
