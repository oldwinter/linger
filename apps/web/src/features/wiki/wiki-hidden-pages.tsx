import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Undo02Icon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { wikiMessages as m } from "./wiki.messages";

export interface HiddenWikiPageItem {
  readonly key: string;
  readonly path: string;
  readonly state?: "hidden" | "archived";
  readonly title: string;
}

/**
 * Collapsible disclosure listing hidden Wiki pages so users can inspect and
 * restore any hidden page (or all of them) with one click.
 */
export function WikiHiddenPagesDisclosure({
  className = "",
  disabled = false,
  onRestore,
  onRestoreAll,
  pages,
}: {
  className?: string;
  disabled?: boolean;
  onRestore: (path: string) => void;
  onRestoreAll: (paths: readonly string[]) => void;
  pages: readonly HiddenWikiPageItem[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = useId();

  if (pages.length === 0) return null;

  return (
    <section
      aria-label={t(m.hiddenPagesList)}
      className={`border-t border-app-border/70 pt-2 ${className}`}
    >
      <div className="flex items-center justify-between gap-1">
        <button
          aria-controls={panelId}
          aria-expanded={open}
          className="flex min-h-8 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          onClick={() => setOpen((current) => !current)}
          type="button"
        >
          <Icon
            className="shrink-0"
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={12}
          />
          <Icon className="shrink-0" icon={ViewOffIcon} size={13} />
          <span className="truncate">
            {t(m.hiddenPagesToggle, { count: pages.length })}
          </span>
        </button>
        {open ? (
          <button
            className="min-h-8 shrink-0 rounded-md px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
            disabled={disabled}
            onClick={() => onRestoreAll(pages.map((page) => page.path))}
            type="button"
          >
            {t(m.restoreAll)}
          </button>
        ) : null}
      </div>
      {open ? (
        <ul className="mt-1 space-y-0.5 pl-1" id={panelId}>
          {pages.map((page) => (
            <li
              className="flex min-h-8 items-center justify-between gap-2 rounded-md px-2 py-1 text-xs text-app-muted"
              key={page.key}
            >
              <span className="min-w-0 flex-1 truncate">{page.title}</span>
              {page.state === "archived" ? (
                <span className="shrink-0 rounded-full border border-app-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] font-medium text-app-muted">
                  {t(m.archivedBadge)}
                </span>
              ) : null}
              <button
                aria-label={t(m.restorePage, { title: page.title })}
                className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-full border border-app-border bg-app-surface px-2.5 text-xs font-medium text-app-ink transition-colors hover:border-app-border-strong hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
                disabled={disabled}
                onClick={() => onRestore(page.path)}
                type="button"
              >
                <Icon icon={Undo02Icon} size={12} />
                {t(m.restore)}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
