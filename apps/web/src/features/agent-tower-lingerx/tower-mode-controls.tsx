import { Album02Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import type { CharacterMode } from "./preferences";
import { m } from "./tower.messages";

const pillBase =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-full px-3 py-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring";
const pill = pillBase + " hover:bg-app-hover";
const choice = (active: boolean) =>
  active ? pillBase + " bg-app-ink text-app-surface" : pill;

export function TowerCharacterModeSwitch({
  characterMode,
  onChange,
}: {
  characterMode: CharacterMode;
  onChange: (mode: CharacterMode) => void;
}) {
  const t = useT();
  return (
    <div
      role="group"
      aria-label={t(m.characterMode)}
      data-testid="tower-character-mode"
      className="flex items-center border-l border-border pl-1"
    >
      <button
        type="button"
        data-testid="tower-mode-bots"
        title={t(m.modeBotsFull)}
        aria-pressed={characterMode === "bots"}
        className={choice(characterMode === "bots")}
        onClick={() => onChange("bots")}
      >
        {t(m.modeBots)}
      </button>
      <button
        type="button"
        data-testid="tower-mode-minis"
        title={t(m.modeMinisFull)}
        aria-pressed={characterMode === "minis"}
        className={choice(characterMode === "minis")}
        onClick={() => onChange("minis")}
      >
        <span>{t(m.modeMinis)}</span>
        <span className="tabular-nums opacity-75">81</span>
      </button>
    </div>
  );
}

export function TowerGalleryButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      data-testid="tower-81-gallery-button"
      aria-label={t(m.gallery81Label)}
      title={t(m.gallery81Label)}
      className={pill}
      onClick={onClick}
    >
      <Icon icon={Album02Icon} size={15} />
      <span className="tabular-nums">{t(m.gallery81)}</span>
    </button>
  );
}
