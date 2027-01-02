import {
  Maximize01Icon,
  Minimize01Icon,
  Moon02Icon,
  RefreshIcon,
  Settings02Icon,
  Sun01Icon,
} from "@hugeicons/core-free-icons";
import type { MouseEvent } from "react";

import { Icon } from "@/components/ui/icon";
import { opsCanvasEntryMessages as cm } from "@/features/agent-ops-canvas-lingerx/ops-canvas-entry.messages";
import { useT } from "@/i18n/use-translation";

import type { LoadingProgress } from "./crew-director";
import type { Day } from "./environment";
import type { Layout } from "./plan";
import type { CharacterMode } from "./preferences";
import {
  TowerCharacterModeSwitch,
  TowerGalleryButton,
} from "./tower-mode-controls";
import { m } from "./tower.messages";
import {
  isUnmodifiedPrimaryClick,
  type StudioHistoryState,
} from "../live-studio/studio-hash";
import { StudioViewSwitcher } from "../live-studio/studio-view-switcher";

const glass =
  "rounded-2xl border border-border bg-app-surface/75 text-app-ink shadow-lg backdrop-blur-md";
const pillBase =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring";
const pill = pillBase + " hover:bg-app-hover";
const choice = (active: boolean) =>
  active ? pillBase + " bg-app-ink text-app-surface" : pill;

export interface TowerTopBarProps {
  readonly towerHref: string;
  readonly canvasHref: string;
  readonly cardsHref: string;
  readonly canvasState: StudioHistoryState;
  readonly onBeforeSelectCanvas: (event: MouseEvent<HTMLAnchorElement>) => void;
  readonly onBeforeSelectCards: () => void;
  readonly layout: Layout;
  readonly onLayoutChange: (next: Layout) => void;
  readonly characterMode: CharacterMode;
  readonly onCharacterModeChange: (next: CharacterMode) => void;
  readonly approvalCount: number;
  readonly showApprovals: boolean;
  readonly onJumpNextApproval: () => void;
  readonly activePanel: string | null;
  readonly onTogglePanel: (
    panel: "layout" | "theme" | "perks" | "mobileControls",
  ) => void;
  readonly onOpenGallery: () => void;
  readonly daylight: Day;
  readonly perspective: boolean;
  readonly onTogglePerspective: () => void;
  readonly onResetCamera: () => void;
  readonly zen: boolean;
  readonly onToggleZen: () => void;
  readonly loading: LoadingProgress;
  readonly hiddenPins: number;
  readonly showStatusPills: boolean;
}

/**
 * Top HUD bar for the 3D Agent Tower:
 * - Desktop (`>= 640px`): visually separated control groups with crisp hairline
 *   dividers (`[3D | Canvas | 2D]`, `[Auto | Loft | Tower]`, `[Bots | Minis 81]`).
 * - Mobile (`< 640px`): compact single-row bar (`[3D | Canvas | 2D]` on left,
 *   pending approval badge + one Controls drawer button on right), freeing ~150px
 *   of vertical 3D viewport.
 */
export function TowerTopBar({
  activePanel,
  approvalCount,
  canvasHref,
  canvasState,
  cardsHref,
  characterMode,
  daylight,
  hiddenPins,
  layout,
  loading,
  onBeforeSelectCanvas,
  onBeforeSelectCards,
  onCharacterModeChange,
  onJumpNextApproval,
  onLayoutChange,
  onOpenGallery,
  onResetCamera,
  onTogglePanel,
  onTogglePerspective,
  onToggleZen,
  perspective,
  showApprovals,
  showStatusPills,
  towerHref,
  zen,
}: TowerTopBarProps) {
  const t = useT();

  return (
    <div
      data-tower-overlay=""
      className="pointer-events-none absolute inset-x-0 top-0 flex flex-nowrap items-center justify-between gap-2 p-2 sm:flex-wrap sm:items-start sm:p-4"
    >
      <div className={glass + " pointer-events-auto flex items-center p-1"}>
        <StudioViewSwitcher
          activeView="tower"
          ariaLabel={t(m.switchView)}
          canvasHref={canvasHref}
          canvasLabel={t(cm.canvasViewTab)}
          canvasState={canvasState}
          cardsHref={cardsHref}
          compact
          onBeforeSelectCanvas={(event) => {
            if (isUnmodifiedPrimaryClick(event)) onBeforeSelectCanvas(event);
          }}
          onBeforeSelectCards={onBeforeSelectCards}
          testId="tower-view-switcher"
          towerHref={towerHref}
          variant="inline"
        />
        <span
          aria-hidden="true"
          className="mx-1.5 hidden h-4 w-px shrink-0 bg-app-ink/15 sm:block"
        />
        <div className="hidden items-center gap-0.5 xl:flex">
          {(["auto", "loft", "tower"] as const).map((k) => (
            <button
              type="button"
              key={k}
              aria-pressed={layout === k}
              className={choice(layout === k)}
              onClick={() => onLayoutChange(k)}
            >
              {t(m[k])}
            </button>
          ))}
        </div>
        <div className="hidden sm:flex xl:hidden">
          <button
            type="button"
            className={pill}
            aria-label={t(m.building)}
            aria-expanded={activePanel === "layout"}
            onClick={() => onTogglePanel("layout")}
          >
            {t(m[layout])}
          </button>
        </div>
        <span
          aria-hidden="true"
          className="mx-1.5 hidden h-4 w-px shrink-0 bg-app-ink/15 sm:block"
        />
        <div className="hidden sm:flex">
          <TowerCharacterModeSwitch
            characterMode={characterMode}
            onChange={onCharacterModeChange}
          />
        </div>
      </div>

      <div
        className={
          glass +
          " pointer-events-auto flex shrink-0 items-center gap-0.5 p-1 sm:max-w-full sm:flex-wrap"
        }
      >
        {showApprovals && approvalCount > 0 && (
          <button
            type="button"
            data-testid="tower-next-approval"
            aria-label={`${t(m.nextApproval)} (${approvalCount})`}
            title={`${t(m.nextApproval)} (N)`}
            className={
              pillBase +
              " border border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text) hover:opacity-90"
            }
            onClick={onJumpNextApproval}
          >
            <span className="size-1.5 shrink-0 rounded-full bg-current" />
            <span className="hidden sm:inline">{t(m.nextApproval)}</span>
            <span className="tabular-nums">{approvalCount}</span>
            <kbd className="hidden rounded border border-current/25 px-1 text-xs sm:inline">
              N
            </kbd>
          </button>
        )}
        <button
          type="button"
          data-testid="tower-mobile-controls-trigger"
          aria-label={t(m.controls)}
          aria-expanded={activePanel === "mobileControls"}
          className={choice(activePanel === "mobileControls") + " sm:hidden"}
          onClick={() => onTogglePanel("mobileControls")}
        >
          <Icon icon={Settings02Icon} size={15} />
        </button>
        <div className="hidden items-center gap-0.5 sm:flex">
          <TowerGalleryButton onClick={onOpenGallery} />
          <button
            type="button"
            className={choice(activePanel === "theme")}
            aria-expanded={activePanel === "theme"}
            onClick={() => onTogglePanel("theme")}
          >
            <Icon
              icon={
                daylight === "night" || daylight === "dusk"
                  ? Moon02Icon
                  : Sun01Icon
              }
              size={15}
            />
            {t(m.theme)}
          </button>
          <button
            type="button"
            className={choice(activePanel === "perks")}
            aria-expanded={activePanel === "perks"}
            onClick={() => onTogglePanel("perks")}
          >
            {t(m.perks)}
          </button>
          <button
            type="button"
            title={t(m.camera)}
            className={pill}
            aria-pressed={perspective}
            onClick={onTogglePerspective}
          >
            {t(perspective ? m.cinema : m.iso)}
          </button>
          <button
            type="button"
            aria-label={t(m.reset)}
            className={pill}
            onClick={onResetCamera}
          >
            <Icon icon={RefreshIcon} size={15} />
          </button>
          <button
            type="button"
            aria-label={t(zen ? m.exit : m.zen)}
            className={pill}
            onClick={onToggleZen}
          >
            <Icon icon={zen ? Minimize01Icon : Maximize01Icon} size={15} />
          </button>
        </div>
      </div>

      {showStatusPills &&
        ((loading.total > 0 && loading.loaded < loading.total) ||
          hiddenPins > 0) && (
          <div className="hidden w-full flex-wrap items-center gap-1.5 sm:flex">
            {loading.total > 0 && loading.loaded < loading.total && (
              <div
                data-testid="tower-loading-pill"
                role="status"
                aria-live="polite"
                className={
                  glass +
                  " flex items-center gap-2 px-3 py-1.5 text-xs font-medium tabular-nums"
                }
              >
                <span className="size-1.5 shrink-0 rounded-full bg-app-ink" />
                <span>
                  {t(m.loadingModels, {
                    loaded: loading.loaded,
                    total: loading.total,
                  })}
                </span>
              </div>
            )}
            {hiddenPins > 0 && (
              <div
                data-testid="tower-pin-overflow"
                className={
                  glass +
                  " px-2.5 py-1 text-xs font-medium tabular-nums text-app-muted"
                }
              >
                {t(m.moreAgents, { count: hiddenPins })}
              </div>
            )}
          </div>
        )}
    </div>
  );
}
