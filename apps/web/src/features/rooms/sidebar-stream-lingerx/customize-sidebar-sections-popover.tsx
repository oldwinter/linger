import { Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { resolveBuiltinSectionMessage } from "./sidebar-stream-labels";
import { sidebarStreamMessages as m } from "./sidebar-stream.messages";
import {
  BUILTIN_VISIBILITY_SECTION_IDS,
  type BuiltinVisibilitySectionId,
  type SidebarViewMode,
} from "./sidebar-stream-storage";

export interface CustomizeCustomSectionOption {
  readonly id: string;
  readonly name: string;
  readonly roomCount: number;
  readonly containsActive: boolean;
}

export interface CustomizeSidebarSectionsPopoverProps {
  readonly activeBuiltinSectionId?: BuiltinVisibilitySectionId | null;
  readonly anchorEl: HTMLElement | null;
  readonly builtinCounts: Readonly<Record<BuiltinVisibilitySectionId, number>>;
  readonly customSections: readonly CustomizeCustomSectionOption[];
  readonly hiddenSectionIds: readonly string[];
  readonly onClose: (restoreFocus?: boolean) => void;
  readonly onResetDefaults: () => void;
  readonly onSwitchToDefaultView?: () => void;
  readonly onToggleSection: (sectionId: string) => void;
  readonly viewMode: SidebarViewMode;
}

const POPOVER_WIDTH_PX = 276;
const POPOVER_MARGIN_PX = 12;
const POPOVER_GAP_PX = 6;

interface PopoverCoords {
  readonly left: number;
  readonly top: number;
}

function computeCoords(
  anchor: HTMLElement | null,
  measured?: { readonly height: number; readonly width: number },
): PopoverCoords {
  const viewportWidth =
    typeof window !== "undefined" ? window.innerWidth : 1024;
  const viewportHeight =
    typeof window !== "undefined" ? window.innerHeight : 768;
  const maxWidth = Math.max(200, viewportWidth - POPOVER_MARGIN_PX * 2);
  const width = Math.min(measured?.width || POPOVER_WIDTH_PX, maxWidth);
  const height = Math.min(
    measured?.height || 340,
    Math.max(160, viewportHeight - POPOVER_MARGIN_PX * 2),
  );

  if (!anchor) {
    return {
      left: Math.max(
        POPOVER_MARGIN_PX,
        Math.round((viewportWidth - width) / 2),
      ),
      top: Math.max(POPOVER_MARGIN_PX, 72),
    };
  }

  const rect = anchor.getBoundingClientRect();
  const sidebarRect = anchor
    .closest('nav[data-voice-area="sidebar"]')
    ?.getBoundingClientRect();
  const rightSideLeft = (sidebarRect ? sidebarRect.right : rect.right) + 8;
  const fitsRight =
    rightSideLeft + width + POPOVER_MARGIN_PX <= viewportWidth &&
    viewportWidth >= 640;
  if (fitsRight) {
    const top = Math.max(
      POPOVER_MARGIN_PX,
      Math.min(rect.top - 4, viewportHeight - height - POPOVER_MARGIN_PX),
    );
    return { left: rightSideLeft, top };
  }

  const headerRect = anchor
    .closest("[data-nav-section-header]")
    ?.getBoundingClientRect();
  const preferredLeft = rect.right - width;
  const left = Math.max(
    POPOVER_MARGIN_PX,
    Math.min(preferredLeft, viewportWidth - width - POPOVER_MARGIN_PX),
  );
  const belowTop =
    (headerRect ? Math.max(rect.bottom, headerRect.bottom) : rect.bottom) +
    POPOVER_GAP_PX;
  const fitsBelow = belowTop + height + POPOVER_MARGIN_PX <= viewportHeight;
  const preferredTop = fitsBelow
    ? belowTop
    : Math.max(POPOVER_MARGIN_PX, rect.top - height - POPOVER_GAP_PX);
  const top = Math.max(
    POPOVER_MARGIN_PX,
    Math.min(preferredTop, viewportHeight - height - POPOVER_MARGIN_PX),
  );
  return { left, top };
}

function SectionVisibilitySwitchRow({
  activeNote,
  count,
  label,
  onToggle,
  sectionId,
  visible,
}: {
  readonly activeNote?: string;
  readonly count: number;
  readonly label: string;
  readonly onToggle: () => void;
  readonly sectionId: string;
  readonly visible: boolean;
}) {
  const t = useT();
  return (
    <button
      aria-checked={visible}
      aria-label={t(m.toggleSectionVisibility, { name: label })}
      className="flex min-h-9 w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-section-visible={visible ? "true" : "false"}
      data-testid={`customize-section-toggle-${sectionId}`}
      onClick={onToggle}
      role="switch"
      type="button"
    >
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "min-w-0 truncate text-xs font-medium",
              visible ? "text-foreground" : "text-app-muted",
            )}
          >
            {label}
          </span>
          <span className="shrink-0 text-2xs tabular-nums text-app-muted">
            {count}
          </span>
        </span>
        {activeNote ? (
          <span className="mt-0.5 block truncate text-[10px] leading-3.5 text-(--app-card-info-text)">
            {activeNote}
          </span>
        ) : null}
      </span>
      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors",
          visible
            ? "border-foreground/20 bg-foreground"
            : "border-border bg-muted",
        )}
      >
        <span
          className={cn(
            "block size-3 rounded-full transition-transform",
            visible
              ? "translate-x-4 bg-background"
              : "translate-x-0.5 bg-app-muted/80",
          )}
        />
      </span>
    </button>
  );
}

/**
 * Lazy-loaded popover for customizing built-in and custom left-sidebar section
 * visibility. Never inflates the static Room Chat JS closure.
 */
export function CustomizeSidebarSectionsPopover({
  activeBuiltinSectionId = null,
  anchorEl,
  builtinCounts,
  customSections,
  hiddenSectionIds,
  onClose,
  onResetDefaults,
  onSwitchToDefaultView,
  onToggleSection,
  viewMode,
}: CustomizeSidebarSectionsPopoverProps) {
  const t = useT();
  const titleId = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<PopoverCoords>(() =>
    computeCoords(anchorEl),
  );
  const hiddenSet = new Set(hiddenSectionIds);
  const hasHidden = hiddenSectionIds.length > 0;

  const syncPosition = useCallback(() => {
    const measured = popoverRef.current?.getBoundingClientRect();
    setCoords(
      computeCoords(
        anchorEl,
        measured
          ? { height: measured.height, width: measured.width }
          : undefined,
      ),
    );
  }, [anchorEl]);

  useLayoutEffect(() => {
    syncPosition();
  }, [customSections.length, syncPosition, viewMode]);

  useEffect(() => {
    const firstSwitch = popoverRef.current?.querySelector<HTMLElement>(
      '[role="switch"], button',
    );
    firstSwitch?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (popoverRef.current?.contains(target) || anchorEl?.contains(target))
      ) {
        return;
      }
      onClose(false);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("resize", syncPosition);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("resize", syncPosition);
    };
  }, [anchorEl, onClose, syncPosition]);

  if (typeof document === "undefined") return null;
  const portalHost = anchorEl?.closest("dialog[open]") ?? document.body;

  return createPortal(
    <div
      aria-labelledby={titleId}
      aria-modal="false"
      className="app-popover-card workspace-scrollbar fixed z-[110] flex max-h-[min(440px,calc(100dvh-24px))] w-[276px] max-w-[calc(100vw-24px)] flex-col overflow-x-hidden overflow-y-auto rounded-xl border border-border bg-popover p-3 text-foreground shadow-lg"
      data-testid="customize-sidebar-sections-popover"
      ref={popoverRef}
      role="dialog"
      style={{ left: coords.left, top: coords.top }}
    >
      <div className="flex items-start justify-between gap-2 pb-2">
        <div className="min-w-0">
          <h3
            className="truncate text-xs font-semibold text-foreground"
            id={titleId}
          >
            {t(m.customizeSectionsTitle)}
          </h3>
          <p className="mt-0.5 text-[11px] leading-4 text-app-muted">
            {t(m.customizeSectionsDescription)}
          </p>
        </div>
        <button
          aria-label={t(m.closeCustomizeSections)}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="customize-sidebar-sections-close"
          data-voice-close=""
          onClick={() => onClose(true)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      {viewMode === "status" ? (
        <div
          className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/50 px-2.5 py-1.5 text-[11px] leading-4 text-app-muted"
          data-testid="customize-sections-status-hint"
        >
          <span className="min-w-0">
            {t(m.customizeSectionsStatusModeHint)}
          </span>
          {onSwitchToDefaultView ? (
            <button
              className="shrink-0 font-medium text-foreground underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="customize-sections-switch-default"
              onClick={onSwitchToDefaultView}
              type="button"
            >
              {t(m.switchToDefaultView)}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-2">
        <div>
          <p className="px-2 pb-1 text-[10px] font-semibold tracking-wide text-app-muted uppercase">
            {t(m.customizeSectionsBuiltinHeading)}
          </p>
          <div className="space-y-0.5">
            {BUILTIN_VISIBILITY_SECTION_IDS.map((sectionId) => {
              const visible = !hiddenSet.has(sectionId);
              const isActiveOwner = activeBuiltinSectionId === sectionId;
              return (
                <SectionVisibilitySwitchRow
                  activeNote={
                    isActiveOwner && !visible
                      ? t(m.sectionActiveNote)
                      : undefined
                  }
                  count={builtinCounts[sectionId] ?? 0}
                  key={sectionId}
                  label={t(resolveBuiltinSectionMessage(sectionId))}
                  onToggle={() => onToggleSection(sectionId)}
                  sectionId={sectionId}
                  visible={visible}
                />
              );
            })}
          </div>
        </div>

        {customSections.length > 0 ? (
          <div className="border-t border-border/70 pt-2">
            <p className="px-2 pb-1 text-[10px] font-semibold tracking-wide text-app-muted uppercase">
              {t(m.customizeSectionsCustomHeading)}
            </p>
            <div className="space-y-0.5">
              {customSections.map((section) => {
                const visible = !hiddenSet.has(section.id);
                return (
                  <SectionVisibilitySwitchRow
                    activeNote={
                      section.containsActive && !visible
                        ? t(m.sectionActiveNote)
                        : undefined
                    }
                    count={section.roomCount}
                    key={section.id}
                    label={section.name}
                    onToggle={() => onToggleSection(section.id)}
                    sectionId={section.id}
                    visible={visible}
                  />
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 flex items-center justify-end border-t border-border/70 pt-2">
        <button
          className="rounded-md px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
          data-testid="customize-sections-reset"
          disabled={!hasHidden}
          onClick={onResetDefaults}
          type="button"
        >
          {t(m.restoreDefaults)}
        </button>
      </div>
    </div>,
    portalHost.isConnected ? portalHost : document.body,
  );
}
