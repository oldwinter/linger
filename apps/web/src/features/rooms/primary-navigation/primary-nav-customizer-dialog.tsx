import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  DragDropVerticalIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { type DragEvent, type RefObject, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { isNavItemDisabledByCoreModules as isCoreModuleNavDisabled } from "@/features/core-modules/core-modules";
import { useCoreModules } from "@/features/core-modules/core-modules-context";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { navigationMessages as m } from "../room-navigation.messages";
import { PRIMARY_NAV_PRESENTATION } from "./primary-nav-icons";
import {
  getPrimaryNavDefinition,
  getPrimaryNavPlacement,
  isDefaultPrimaryNavPreferences,
  isPrimaryNavItemId,
  reorderPrimaryNavItem,
  resolvePrimaryNavZones,
  setPrimaryNavItemPlacement,
  type PrimaryNavItemId,
  type PrimaryNavPlacement,
  type PrimaryNavPreferences,
} from "./primary-nav-registry";

const CUSTOMIZER_DRAG_MIME = "application/x-linger-primary-nav-customizer";

interface DropHint {
  position: "before" | "after";
  targetId: PrimaryNavItemId;
}

const ZONE_META: readonly {
  placement: PrimaryNavPlacement;
  heading: Message<string>;
}[] = [
  { placement: "primary", heading: m.zonePrimaryHeading },
  { placement: "utility", heading: m.zoneUtilityHeading },
  { placement: "hidden", heading: m.zoneHiddenHeading },
];

export function PrimaryNavCustomizerDialog({
  onChange,
  onClose,
  onReset,
  preferences,
  returnFocusTo,
}: {
  onChange: (
    updater:
      | PrimaryNavPreferences
      | ((current: PrimaryNavPreferences) => PrimaryNavPreferences),
  ) => void;
  onClose: () => void;
  onReset: () => void;
  preferences: PrimaryNavPreferences;
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const [draggingId, setDraggingId] = useState<PrimaryNavItemId | null>(null);
  const [dropHint, setDropHint] = useState<DropHint | null>(null);
  const draggingRef = useRef<PrimaryNavItemId | null>(null);

  const labs = useExperimentalFeaturesControl();
  const coreModules = useCoreModules();
  const zones = resolvePrimaryNavZones(preferences, null);
  const isNavItemVisible = (id: PrimaryNavItemId) =>
    labs.isNavItemVisible(id) &&
    !isCoreModuleNavDisabled(id, coreModules.disabledSet);
  const itemsByZone: Record<PrimaryNavPlacement, readonly PrimaryNavItemId[]> =
    {
      primary: zones.primaryItems.filter(isNavItemVisible),
      utility: zones.utilityItems.filter(isNavItemVisible),
      hidden: zones.hiddenItems.filter(isNavItemVisible),
    };

  const isDefault = isDefaultPrimaryNavPreferences(preferences);

  function resolveDragged(
    event: DragEvent<HTMLElement>,
  ): PrimaryNavItemId | null {
    if (draggingRef.current) return draggingRef.current;
    const raw =
      event.dataTransfer?.getData(CUSTOMIZER_DRAG_MIME) ||
      event.dataTransfer?.getData("text/plain") ||
      "";
    return isPrimaryNavItemId(raw) ? raw : null;
  }

  function clearDrag() {
    draggingRef.current = null;
    setDraggingId(null);
    setDropHint(null);
  }

  function handleRowDrop(
    event: DragEvent<HTMLElement>,
    targetId: PrimaryNavItemId,
    targetZone: PrimaryNavPlacement,
  ) {
    event.preventDefault();
    const sourceId = resolveDragged(event);
    const position =
      dropHint?.targetId === targetId ? dropHint.position : "before";
    clearDrag();
    if (!sourceId || sourceId === targetId) return;
    const def = getPrimaryNavDefinition(sourceId);
    if (targetZone === "hidden" && def.lockedVisible) return;
    onChange((current) =>
      reorderPrimaryNavItem(current, {
        sourceId,
        targetId,
        position,
        targetPlacement: targetZone,
      }),
    );
  }

  function handleZoneDrop(
    event: DragEvent<HTMLElement>,
    targetZone: PrimaryNavPlacement,
  ) {
    event.preventDefault();
    const sourceId = resolveDragged(event);
    clearDrag();
    if (!sourceId) return;
    const def = getPrimaryNavDefinition(sourceId);
    if (targetZone === "hidden" && def.lockedVisible) return;
    onChange((current) =>
      setPrimaryNavItemPlacement(current, sourceId, targetZone),
    );
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.customizeNavigationDescription)}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            className="rounded-lg"
            data-voice-risk="confirm"
            disabled={isDefault}
            onClick={onReset}
            size="compact"
            tone="ghost"
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>{t(m.resetDefaultOrder)}</span>
          </Button>
          <Button
            className="rounded-lg"
            onClick={onClose}
            size="compact"
            tone="primary"
          >
            {t(m.done)}
          </Button>
        </div>
      }
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      size="md"
      title={t(m.customizeNavigationTitle)}
    >
      <div className="space-y-4 px-5 pt-1 pb-2">
        {ZONE_META.map(({ placement, heading }) => {
          const zoneItems = itemsByZone[placement];
          return (
            <section
              aria-label={t(heading)}
              className="space-y-1.5"
              data-nav-zone={placement}
              key={placement}
              onDragOver={(event) => {
                const sourceId = resolveDragged(event);
                if (!sourceId) return;
                if (
                  placement === "hidden" &&
                  getPrimaryNavDefinition(sourceId).lockedVisible
                ) {
                  return;
                }
                event.preventDefault();
                if (event.dataTransfer) {
                  event.dataTransfer.dropEffect = "move";
                }
              }}
              onDrop={(event) => {
                if (event.defaultPrevented) return;
                handleZoneDrop(event, placement);
              }}
            >
              <h3 className="px-1 text-xs font-medium text-app-muted">
                {t(heading)}
              </h3>
              <div className="space-y-1 rounded-xl border border-border/80 bg-app-surface-soft/50 p-1.5">
                {zoneItems.length === 0 ? (
                  <div className="px-2 py-3 text-center text-xs text-app-muted">
                    —
                  </div>
                ) : (
                  zoneItems.map((id, index) => {
                    const def = getPrimaryNavDefinition(id);
                    const presentation = PRIMARY_NAV_PRESENTATION[id];
                    const label = t(presentation.label);
                    const currentPlacement = getPrimaryNavPlacement(
                      preferences,
                      id,
                    );
                    const isBefore =
                      dropHint?.targetId === id &&
                      dropHint.position === "before";
                    const isAfter =
                      dropHint?.targetId === id &&
                      dropHint.position === "after";
                    const placementChoices: readonly {
                      disabled?: boolean;
                      label: string;
                      value: PrimaryNavPlacement;
                    }[] = [
                      { value: "primary", label: t(m.placementPrimary) },
                      { value: "utility", label: t(m.placementUtility) },
                      {
                        value: "hidden",
                        label: t(m.placementHidden),
                        disabled: def.lockedVisible,
                      },
                    ];

                    return (
                      <div
                        className={cn(
                          "relative flex flex-col gap-2 rounded-lg border border-transparent bg-card px-2.5 py-2 transition-colors sm:flex-row sm:items-center sm:px-2 sm:py-1.5",
                          draggingId === id && "opacity-50",
                          isBefore && "border-t-2 border-t-app-focus",
                          isAfter && "border-b-2 border-b-app-focus",
                        )}
                        data-testid={`nav-customizer-row-${id}`}
                        draggable
                        key={id}
                        onDragEnd={clearDrag}
                        onDragOver={(event) => {
                          const sourceId = resolveDragged(event);
                          if (!sourceId || sourceId === id) return;
                          if (
                            placement === "hidden" &&
                            getPrimaryNavDefinition(sourceId).lockedVisible
                          ) {
                            return;
                          }
                          event.preventDefault();
                          const rect =
                            event.currentTarget.getBoundingClientRect();
                          const position =
                            event.clientY - rect.top < rect.height / 2
                              ? "before"
                              : "after";
                          setDropHint({ targetId: id, position });
                        }}
                        onDragStart={(event) => {
                          draggingRef.current = id;
                          setDraggingId(id);
                          if (event.dataTransfer) {
                            event.dataTransfer.effectAllowed = "move";
                            event.dataTransfer.setData(
                              CUSTOMIZER_DRAG_MIME,
                              id,
                            );
                            event.dataTransfer.setData("text/plain", id);
                          }
                        }}
                        onDrop={(event) => {
                          event.stopPropagation();
                          handleRowDrop(event, id, placement);
                        }}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span
                            aria-label={t(m.dragHandle, { name: label })}
                            className="flex size-6 shrink-0 cursor-grab items-center justify-center text-app-muted active:cursor-grabbing"
                          >
                            <Icon icon={DragDropVerticalIcon} size={14} />
                          </span>
                          <Icon
                            className="shrink-0 text-app-ink"
                            icon={presentation.icon}
                            size={16}
                          />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                            {label}
                          </span>
                          {def.lockedVisible ? (
                            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-app-muted">
                              {t(m.coreBadge)}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center justify-between gap-2 pl-7 sm:justify-end sm:pl-0">
                          <div className="flex shrink-0 items-center gap-1 sm:gap-0.5">
                            <button
                              aria-label={t(m.moveItemUp, { name: label })}
                              className="flex size-9 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink disabled:pointer-events-none disabled:opacity-35 sm:size-7"
                              disabled={index === 0}
                              onClick={() => {
                                const targetId = zoneItems[index - 1];
                                if (!targetId) return;
                                onChange((current) =>
                                  reorderPrimaryNavItem(current, {
                                    position: "before",
                                    sourceId: id,
                                    targetId,
                                    targetPlacement: placement,
                                  }),
                                );
                              }}
                              title={t(m.moveUp)}
                              type="button"
                            >
                              <Icon icon={ArrowUp01Icon} size={14} />
                            </button>
                            <button
                              aria-label={t(m.moveItemDown, { name: label })}
                              className="flex size-9 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink disabled:pointer-events-none disabled:opacity-35 sm:size-7"
                              disabled={index === zoneItems.length - 1}
                              onClick={() => {
                                const targetId = zoneItems[index + 1];
                                if (!targetId) return;
                                onChange((current) =>
                                  reorderPrimaryNavItem(current, {
                                    position: "after",
                                    sourceId: id,
                                    targetId,
                                    targetPlacement: placement,
                                  }),
                                );
                              }}
                              title={t(m.moveDown)}
                              type="button"
                            >
                              <Icon icon={ArrowDown01Icon} size={14} />
                            </button>
                          </div>
                          <div
                            aria-label={t(m.placementLabel, { name: label })}
                            className="inline-flex shrink-0 items-center rounded-lg border border-border bg-muted/60 p-0.5"
                            role="group"
                          >
                            {placementChoices.map((choice) => {
                              const selected =
                                currentPlacement === choice.value;
                              return (
                                <button
                                  aria-pressed={selected}
                                  className={cn(
                                    "rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:pointer-events-none disabled:opacity-35",
                                    selected
                                      ? "bg-card text-foreground shadow-xs"
                                      : "text-app-muted hover:text-foreground",
                                  )}
                                  disabled={choice.disabled}
                                  key={choice.value}
                                  onClick={() =>
                                    onChange((current) =>
                                      setPrimaryNavItemPlacement(
                                        current,
                                        id,
                                        choice.value,
                                      ),
                                    )
                                  }
                                  type="button"
                                >
                                  {choice.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          );
        })}
      </div>
    </ModalDialog>
  );
}
