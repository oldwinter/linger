import { Cancel01Icon, CancelCircleIcon } from "@hugeicons/core-free-icons";
import { useMemo } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { sidePanelMessages as m } from "./side-panel.messages";

export interface PanelTabContextMenuProps {
  anchor: HTMLElement | null;
  ariaLabel: string;
  canCloseOthers: boolean;
  onCloseMenu: () => void;
  onCloseOthers: () => void;
  onCloseTab: () => void;
  x: number;
  y: number;
}

export function PanelTabContextMenu({
  anchor,
  ariaLabel,
  canCloseOthers,
  onCloseMenu,
  onCloseOthers,
  onCloseTab,
  x,
  y,
}: PanelTabContextMenuProps) {
  const t = useT();
  const anchorPoint = useMemo(() => ({ x, y }), [x, y]);
  const items = useMemo<ActionMenuItem[]>(
    () => [
      {
        icon: <Icon icon={Cancel01Icon} size={14} />,
        id: "panel-tab-close",
        label: t(m.closeThisTab),
        onSelect: onCloseTab,
        testId: "panel-tab-menu-close",
        voiceClose: true,
      },
      {
        disabled: !canCloseOthers,
        icon: <Icon icon={CancelCircleIcon} size={14} />,
        id: "panel-tab-close-others",
        label: t(m.closeOtherTabs),
        onSelect: onCloseOthers,
        testId: "panel-tab-menu-close-others",
        voiceClose: true,
      },
    ],
    [canCloseOthers, onCloseOthers, onCloseTab, t],
  );

  return (
    <ActionMenu
      anchorPoint={anchorPoint}
      captureEscape
      hideTrigger
      items={items}
      label={ariaLabel}
      menuClassName="app-popover-card fixed z-[100] w-52 max-w-[calc(100vw-16px)] border border-border/70 p-1"
      menuTestId="panel-tab-context-menu"
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCloseMenu();
      }}
      open
      restoreFocusTo={anchor}
    />
  );
}
