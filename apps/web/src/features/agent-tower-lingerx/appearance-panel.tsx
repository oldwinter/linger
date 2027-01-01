import { useT } from "@/i18n/use-translation";
import { FigurePicker } from "./figure-picker";
import type { Player } from "./pocket/album/seating";
import type { CharacterMode } from "./preferences";
import { m } from "./tower.messages";
import { outfits, type Outfit } from "./wardrobe";

const pill =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-full px-3 py-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring hover:bg-app-hover";

export interface TowerAppearancePanelProps {
  actorId: string;
  actorOutfit: Outfit;
  actorFigure?: string;
  hasFigureOverride: boolean;
  characterMode: CharacterMode;
  appearanceTab: "minis" | "outfits";
  onTabChange: (tab: "minis" | "outfits") => void;
  onSelectFigure: (actorId: string, figureId?: Player) => void;
  onSelectOutfit: (actorId: string, outfit?: Outfit) => void;
  onSwitchToMinis: () => void;
}

export function TowerAppearancePanel({
  actorId,
  actorOutfit,
  actorFigure,
  hasFigureOverride,
  characterMode,
  appearanceTab,
  onTabChange,
  onSelectFigure,
  onSelectOutfit,
  onSwitchToMinis,
}: TowerAppearancePanelProps) {
  const t = useT();
  return (
    <>
      <div
        role="tablist"
        aria-label={t(m.characterMode)}
        className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-app-surface-soft/75 p-0.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={appearanceTab === "minis"}
          data-testid="tower-tab-minis"
          className={
            "rounded-lg px-2 py-1.5 text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring " +
            (appearanceTab === "minis"
              ? "bg-app-ink text-app-surface shadow-xs"
              : "text-app-muted hover:text-app-ink")
          }
          onClick={() => onTabChange("minis")}
        >
          {t(m.tabMinis)}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={appearanceTab === "outfits"}
          data-testid="tower-tab-outfits"
          className={
            "rounded-lg px-2 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring " +
            (appearanceTab === "outfits"
              ? "bg-app-ink text-app-surface shadow-xs"
              : "text-app-muted hover:text-app-ink")
          }
          onClick={() => onTabChange("outfits")}
        >
          {t(m.tabOutfits)}
        </button>
      </div>
      {appearanceTab === "minis" ? (
        <FigurePicker
          currentFigure={actorFigure}
          hasOverride={hasFigureOverride}
          characterMode={characterMode}
          onSelect={(figureId) => onSelectFigure(actorId, figureId)}
          onReset={() => onSelectFigure(actorId)}
          onSwitchToMinis={onSwitchToMinis}
        />
      ) : (
        <>
          <p className="text-xs text-app-muted">{t(m.wardrobe)}</p>
          <div className="grid grid-cols-4 gap-1">
            {(Object.keys(outfits) as Outfit[]).map((k) => (
              <button
                type="button"
                key={k}
                title={t(m[k])}
                aria-pressed={actorOutfit === k}
                className="rounded-xl p-1 hover:bg-app-hover"
                data-voice-risk="confirm"
                onClick={() => onSelectOutfit(actorId, k)}
              >
                <img
                  src={outfits[k].portrait}
                  className="w-full"
                  alt={t(m[k])}
                />
              </button>
            ))}
          </div>
          <button
            type="button"
            className={pill}
            data-voice-risk="confirm"
            onClick={() => onSelectOutfit(actorId)}
          >
            {t(m.automatic)}
          </button>
        </>
      )}
    </>
  );
}
