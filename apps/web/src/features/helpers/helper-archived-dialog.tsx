import {
  Archive02Icon,
  ArchiveRestoreIcon,
  ArrowRight01Icon,
  Search01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { roomChatPath } from "@/features/rooms/room-routes";
import { useT } from "@/i18n/use-translation";

import type { HelperProfileSummary } from "./helper-model";
import {
  HELPER_PURPOSE_META,
  HelperPurposeIconTile,
} from "./helper-purpose-badge";
import { helpersMessages as m } from "./helpers.messages";

export interface ArchivedHelperListEntry {
  readonly actorId?: string;
  readonly roomId: string;
  readonly name: string;
  readonly description?: string;
  readonly expectation?: string;
  readonly purpose?: HelperProfileSummary["purpose"];
  readonly archivedAt?: string;
  readonly canRestore: boolean;
}

/**
 * Raycast-styled Archived Helpers browser accessible in both Simple and Expert
 * modes. Lists archived helpers as searchable, read-only records with Restore
 * and Reuse-Experience actions.
 */
export function HelperArchivedDialog({
  items,
  onClose,
  onRequestRestore,
  onRequestReuse,
  tenantId,
}: {
  readonly items: readonly ArchivedHelperListEntry[];
  readonly onClose: () => void;
  readonly onRequestRestore?: (entry: ArchivedHelperListEntry) => void;
  readonly onRequestReuse?: (entry: ArchivedHelperListEntry) => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      [item.name, item.description ?? "", item.expectation ?? ""].some(
        (field) => field.toLocaleLowerCase().includes(q),
      ),
    );
  }, [items, query]);

  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="md"
      title={t(m.archivedHelpersTitle)}
    >
      <div
        className="space-y-3.5 px-5 py-4"
        data-testid="archived-helpers-dialog"
      >
        <p className="text-xs leading-5 text-app-muted">
          {t(m.archivedHelpersHint)}
        </p>

        {items.length > 0 ? (
          <label className="relative flex items-center">
            <span className="pointer-events-none absolute left-3 text-app-muted">
              <Icon icon={Search01Icon} size={14} />
            </span>
            <input
              aria-label={t(m.searchHelpers)}
              className="w-full rounded-xl border border-input bg-card py-2 pr-3 pl-9 text-sm text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              maxLength={80}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t(m.searchHelpersPlaceholder)}
              type="search"
              value={query}
            />
          </label>
        ) : null}

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-muted/30 px-4 py-8 text-center">
            <Icon className="text-app-muted" icon={Archive02Icon} size={20} />
            <p className="text-xs text-app-muted">
              {items.length === 0
                ? t(m.archivedHelpersEmpty)
                : t(m.searchHelpersEmpty)}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {filtered.map((item) => {
              const purposeLabel = item.purpose
                ? t(HELPER_PURPOSE_META[item.purpose].label)
                : t(m.archived);
              return (
                <li
                  className="flex flex-wrap items-center gap-3 px-3.5 py-3 transition-colors hover:bg-app-hover/60"
                  key={item.roomId}
                >
                  <HelperPurposeIconTile
                    archived
                    purpose={item.purpose}
                    size="md"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">
                      {item.name}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-app-muted">
                      {item.expectation || item.description
                        ? `${purposeLabel} · ${item.expectation || item.description}`
                        : purposeLabel}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {onRequestReuse ? (
                      <Button
                        onClick={() => {
                          onClose();
                          onRequestReuse(item);
                        }}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={SparklesIcon} size={13} />
                        {t(m.reuseExperienceAction)}
                      </Button>
                    ) : null}
                    {item.canRestore && onRequestRestore ? (
                      <Button
                        onClick={() => onRequestRestore(item)}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        <Icon icon={ArchiveRestoreIcon} size={13} />
                        {t(m.restoreHelperAction)}
                      </Button>
                    ) : null}
                    <Button
                      onClick={() => {
                        onClose();
                        void navigate(roomChatPath(tenantId, item.roomId));
                      }}
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      {t(m.archivedOpenAction)}
                      <Icon icon={ArrowRight01Icon} size={13} />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </ModalDialog>
  );
}
