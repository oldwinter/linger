import { Pulse01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";

import { ActorAvatar } from "../members/actor-avatar";
import {
  resolvePanelTabIcon,
  resolvePanelTabIconName,
} from "./panel-tab-icons";
import type { PanelTab } from "./panel-tab-types";

export function PanelTabGlyph({
  badgeRingClassName = "ring-sidebar",
  hasLabel = false,
  name,
  size = 16,
  tab,
}: {
  badgeRingClassName?: string;
  hasLabel?: boolean;
  name: string;
  size?: number;
  tab: Pick<PanelTab, "actorId" | "documentId" | "kind">;
}) {
  const iconName = resolvePanelTabIconName(tab);

  if (tab.kind === "agentInfo" && tab.actorId) {
    return (
      <span
        className="inline-flex size-4 shrink-0 items-center justify-center"
        data-panel-tab-icon={iconName}
      >
        <ActorAvatar
          actorId={tab.actorId}
          kind="agent"
          name={name}
          showTitle={false}
          size="micro"
        />
      </span>
    );
  }

  if (tab.kind === "agentActivity" && tab.actorId) {
    return (
      <span
        className={
          hasLabel
            ? "relative mr-1 inline-flex size-4 shrink-0 items-center justify-center"
            : "relative inline-flex size-4 shrink-0 items-center justify-center"
        }
        data-panel-tab-icon={iconName}
      >
        <ActorAvatar
          actorId={tab.actorId}
          kind="agent"
          name={name}
          showTitle={false}
          size="micro"
        />
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute -bottom-1 -right-1 flex size-2.5 items-center justify-center rounded-full bg-app-info text-primary-foreground ring-1 ${badgeRingClassName}`}
          data-testid="panel-tab-activity-badge"
        >
          <Icon icon={Pulse01Icon} size={7} />
        </span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex shrink-0 items-center justify-center"
      data-panel-tab-icon={iconName}
    >
      <Icon className="shrink-0" icon={resolvePanelTabIcon(tab)} size={size} />
    </span>
  );
}
