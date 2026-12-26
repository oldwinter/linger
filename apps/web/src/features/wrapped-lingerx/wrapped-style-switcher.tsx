import { Layers01Icon, SparklesIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import type { WrappedStyleId } from "./wrapped-storage";
import { wrappedLingerxStoryMessages as sm } from "./story/wrapped-story.messages";

export function WrappedStyleSwitcher({
  value,
  onChange,
  tone = "dark",
  compact = false,
}: {
  readonly value: WrappedStyleId;
  readonly onChange: (next: WrappedStyleId) => void;
  readonly tone?: "dark" | "light";
  readonly compact?: boolean;
}) {
  const t = useT();
  return (
    <div
      aria-label={t(sm.styleSwitcherAria)}
      className={`lxw-style-switcher is-${tone} ${compact ? "is-compact" : ""}`}
      data-testid="wrapped-style-switcher"
      role="group"
    >
      <button
        aria-pressed={value === "theater"}
        className={`lxw-style-opt ${value === "theater" ? "is-active" : ""}`}
        data-testid="wrapped-style-theater"
        onClick={() => onChange("theater")}
        type="button"
      >
        <Icon icon={SparklesIcon} size={13} />
        <span>{compact ? t(sm.styleTheaterShort) : t(sm.styleTheater)}</span>
      </button>
      <button
        aria-pressed={value === "horizon"}
        className={`lxw-style-opt ${value === "horizon" ? "is-active" : ""}`}
        data-testid="wrapped-style-horizon"
        onClick={() => onChange("horizon")}
        type="button"
      >
        <Icon icon={Layers01Icon} size={13} />
        <span>{compact ? t(sm.styleHorizonShort) : t(sm.styleHorizon)}</span>
      </button>
    </div>
  );
}
