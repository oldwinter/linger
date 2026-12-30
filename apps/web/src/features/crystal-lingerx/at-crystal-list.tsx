// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { useT } from "@/i18n/use-translation";
import { crystalMessages as m } from "./crystal.messages";
import type { CrystalPickerState } from "./use-at-crystal-objects";
export function AtCrystalList({ state }: { state: CrystalPickerState }) {
  const t = useT();
  return (
    <div>
      <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
        {t(m.objects)}
      </p>
      {state.items.map((c, i) => {
        const index = i + state.offset;
        const active = state.activeIndex === index;
        return (
          <button
            key={c.id}
            id={state.listId + "-" + index}
            role="option"
            aria-selected={active}
            type="button"
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => state.highlight(index)}
            onClick={() => state.choose(c)}
            className={
              "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm " +
              (active ? "bg-app-selected" : "hover:bg-app-hover")
            }
          >
            <span className="min-w-0 flex-1 truncate font-medium">
              @{c.name}
            </span>
            <span className="rounded-full bg-app-accent-surface px-2 py-0.5 text-xs text-app-accent-text">
              {t(m[c.type])}
            </span>
            <span className="text-xs text-muted-foreground">
              {t(m[c.stage])}
            </span>
          </button>
        );
      })}
    </div>
  );
}
