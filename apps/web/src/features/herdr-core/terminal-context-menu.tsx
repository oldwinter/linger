import { useMemo, type ReactNode } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";

import { useHerdrFullscreenPortal } from "./fullscreen-portal-context";

export interface TerminalContextMenuItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly shortcut?: string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly keepOpen?: boolean;
  readonly separatorBefore?: boolean;
  readonly voiceClose?: boolean;
  readonly voiceRisk?: "confirm" | "never";
  readonly onSelect: () => void;
}

export interface TerminalContextMenuProps {
  readonly open: boolean;
  readonly position: { readonly x: number; readonly y: number } | null;
  readonly anchorEl: HTMLElement | null;
  readonly label: string;
  readonly items: readonly TerminalContextMenuItem[];
  readonly onClose: () => void;
}

export function TerminalContextMenu({
  open,
  position,
  anchorEl,
  label,
  items,
  onClose,
}: TerminalContextMenuProps) {
  const { active, portalContainer } = useHerdrFullscreenPortal();
  const anchorPoint = useMemo(
    () => (position ? { x: position.x, y: position.y } : null),
    [position],
  );
  const menuItems = useMemo<ActionMenuItem[]>(
    () =>
      items.map((item) => ({
        danger: item.danger,
        description: item.description,
        disabled: item.disabled,
        icon: item.icon,
        id: item.id,
        keepOpen: item.keepOpen,
        label: item.label,
        onSelect: () => item.onSelect(),
        separatorBefore: item.separatorBefore,
        shortcut: item.shortcut,
        voiceClose: item.voiceClose,
        voiceRisk: item.voiceRisk,
      })),
    [items],
  );

  if (!open || !active || !anchorPoint || typeof document === "undefined") {
    return null;
  }

  return (
    <ActionMenu
      anchorPoint={anchorPoint}
      captureEscape
      hideTrigger
      items={menuItems}
      label={label}
      menuClassName="app-popover-card fixed z-[110] w-60 max-w-[calc(100vw-16px)] p-1"
      menuTestId="herdr-pane-context-menu"
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      open
      portalContainer={portalContainer}
      restoreFocusTo={anchorEl}
      showScrim={false}
    />
  );
}
