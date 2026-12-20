import { useMemo } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon, type IconSvgElement } from "@/components/ui/icon";

export interface SideChatContextMenuItem {
  danger?: boolean;
  disabled?: boolean;
  icon: IconSvgElement;
  id: string;
  label: string;
  onSelect: () => void;
  separatorBefore?: boolean;
  testId: string;
  voiceClose?: boolean;
  voiceRisk?: "confirm" | "never";
}

export interface SideChatContextMenuProps {
  anchor: HTMLElement | null;
  ariaLabel: string;
  items: readonly SideChatContextMenuItem[];
  onClose: () => void;
  x: number;
  y: number;
}

export function SideChatContextMenu({
  anchor,
  ariaLabel,
  items,
  onClose,
  x,
  y,
}: SideChatContextMenuProps) {
  const anchorPoint = useMemo(() => ({ x, y }), [x, y]);
  const menuItems = useMemo<ActionMenuItem[]>(
    () =>
      items.map((item) => ({
        danger: item.danger,
        disabled: item.disabled,
        icon: <Icon icon={item.icon} size={14} />,
        id: item.id,
        label: item.label,
        onSelect: () => item.onSelect(),
        separatorBefore: item.separatorBefore,
        testId: item.testId,
        voiceClose: item.voiceClose,
        voiceRisk: item.voiceRisk,
      })),
    [items],
  );

  if (menuItems.length === 0) {
    return null;
  }

  return (
    <ActionMenu
      anchorPoint={anchorPoint}
      hideTrigger
      items={menuItems}
      label={ariaLabel}
      menuClassName="app-popover-card fixed z-[100] min-w-[204px] max-w-[min(280px,calc(100vw-16px))] border border-border/70 p-1"
      menuTestId="side-chat-context-menu"
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      open
      restoreFocusTo={anchor}
      showScrim={false}
    />
  );
}
