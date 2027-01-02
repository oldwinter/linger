import {
  Album02Icon,
  Cancel01Icon,
  Maximize01Icon,
  Minimize01Icon,
  Moon02Icon,
  RefreshIcon,
  Sun01Icon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { Day } from "./environment";
import type { Layout } from "./plan";
import type { CharacterMode } from "./preferences";
import { m } from "./tower.messages";

export interface TowerMobileControlsSheetProps {
  readonly layout: Layout;
  readonly characterMode: CharacterMode;
  readonly daylight: Day;
  readonly perspective: boolean;
  readonly zen: boolean;
  readonly onLayoutChange: (next: Layout) => void;
  readonly onCharacterModeChange: (next: CharacterMode) => void;
  readonly onOpenGallery: () => void;
  readonly onOpenTheme: () => void;
  readonly onOpenPerks: () => void;
  readonly onTogglePerspective: () => void;
  readonly onResetCamera: () => void;
  readonly onToggleZen: () => void;
  readonly onClose: () => void;
}

const pillBase =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const pillIdle = `${pillBase} border border-border bg-app-surface-soft text-app-ink hover:bg-app-hover`;
const pillActive = `${pillBase} bg-app-ink text-app-surface`;

function SheetActionGrid({
  daylight,
  onClose,
  onOpenGallery,
  onOpenPerks,
  onOpenTheme,
  onResetCamera,
  onTogglePerspective,
  onToggleZen,
  perspective,
  zen,
}: Pick<
  TowerMobileControlsSheetProps,
  | "daylight"
  | "onClose"
  | "onOpenGallery"
  | "onOpenPerks"
  | "onOpenTheme"
  | "onResetCamera"
  | "onTogglePerspective"
  | "onToggleZen"
  | "perspective"
  | "zen"
>) {
  const t = useT();
  return (
    <div className="grid grid-cols-2 gap-1.5 border-t border-border pt-2.5">
      <button
        className={pillIdle}
        onClick={() => {
          onClose();
          onOpenGallery();
        }}
        type="button"
      >
        <Icon icon={Album02Icon} size={15} />
        <span className="tabular-nums">{t(m.gallery81)}</span>
      </button>
      <button
        className={pillIdle}
        onClick={() => {
          onClose();
          onOpenTheme();
        }}
        type="button"
      >
        <Icon
          icon={
            daylight === "night" || daylight === "dusk" ? Moon02Icon : Sun01Icon
          }
          size={15}
        />
        <span>{t(m.theme)}</span>
      </button>
      <button
        className={pillIdle}
        onClick={() => {
          onClose();
          onOpenPerks();
        }}
        type="button"
      >
        <span>{t(m.perks)}</span>
      </button>
      <button
        aria-pressed={perspective}
        className={perspective ? pillActive : pillIdle}
        onClick={onTogglePerspective}
        type="button"
      >
        <span>{t(perspective ? m.cinema : m.iso)}</span>
      </button>
      <button
        className={pillIdle}
        onClick={() => {
          onResetCamera();
          onClose();
        }}
        type="button"
      >
        <Icon icon={RefreshIcon} size={15} />
        <span>{t(m.reset)}</span>
      </button>
      <button
        className={pillIdle}
        onClick={() => {
          onToggleZen();
          onClose();
        }}
        type="button"
      >
        <Icon icon={zen ? Minimize01Icon : Maximize01Icon} size={15} />
        <span>{t(zen ? m.exit : m.zen)}</span>
      </button>
    </div>
  );
}

/**
 * Compact mobile bottom controls sheet (< 640px) consolidating layout,
 * character mode, 81 Gallery, Theme, Perks, Projection, Recenter, and
 * Fullscreen so the 3D Tower top bar stays strictly single-row on narrow screens.
 */
export function TowerMobileControlsSheet({
  characterMode,
  daylight,
  layout,
  onCharacterModeChange,
  onClose,
  onLayoutChange,
  onOpenGallery,
  onOpenPerks,
  onOpenTheme,
  onResetCamera,
  onTogglePerspective,
  onToggleZen,
  perspective,
  zen,
}: TowerMobileControlsSheetProps) {
  const t = useT();

  return (
    <aside
      aria-label={t(m.controls)}
      className="fixed inset-x-2 bottom-3 z-30 flex max-h-[68vh] flex-col gap-3.5 overflow-y-auto rounded-2xl border border-border bg-app-surface/95 p-3.5 text-app-ink shadow-xl backdrop-blur-md sm:hidden"
      data-testid="tower-mobile-controls-sheet"
      data-tower-overlay=""
    >
      <header className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-app-ink">
          {t(m.controls)}
        </span>
        <button
          aria-label={t(m.close)}
          className="inline-flex size-8 items-center justify-center rounded-full text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={16} />
        </button>
      </header>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-app-muted">
          {t(m.building)}
        </span>
        <div className="grid grid-cols-3 gap-1.5">
          {(["auto", "loft", "tower"] as const).map((k) => (
            <button
              aria-pressed={layout === k}
              className={layout === k ? pillActive : pillIdle}
              key={k}
              onClick={() => onLayoutChange(k)}
              type="button"
            >
              {t(m[k])}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-app-muted">
          {t(m.characterMode)}
        </span>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            aria-pressed={characterMode === "bots"}
            className={characterMode === "bots" ? pillActive : pillIdle}
            onClick={() => onCharacterModeChange("bots")}
            type="button"
          >
            {t(m.modeBots)}
          </button>
          <button
            aria-pressed={characterMode === "minis"}
            className={characterMode === "minis" ? pillActive : pillIdle}
            onClick={() => onCharacterModeChange("minis")}
            type="button"
          >
            <span>{t(m.modeMinis)}</span>
            <span className="tabular-nums opacity-75">81</span>
          </button>
        </div>
      </div>

      <SheetActionGrid
        daylight={daylight}
        onClose={onClose}
        onOpenGallery={onOpenGallery}
        onOpenPerks={onOpenPerks}
        onOpenTheme={onOpenTheme}
        onResetCamera={onResetCamera}
        onTogglePerspective={onTogglePerspective}
        onToggleZen={onToggleZen}
        perspective={perspective}
        zen={zen}
      />
    </aside>
  );
}
