import { Icon } from "@/components/ui/icon";

import {
  resolvePanelTabIcon,
  resolvePanelTabIconName,
} from "./panel-tab-icons";
import type { PanelTab } from "./panel-tab-types";

export function PanelTabGlyph({
  size = 16,
  tab,
}: {
  size?: number;
  tab: Pick<PanelTab, "documentId" | "kind">;
}) {
  const iconName = resolvePanelTabIconName(tab);

  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center"
      data-panel-tab-icon={iconName}
    >
      <Icon className="shrink-0" icon={resolvePanelTabIcon(tab)} size={size} />
    </span>
  );
}
