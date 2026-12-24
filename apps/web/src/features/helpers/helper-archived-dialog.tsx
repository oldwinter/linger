import {
  Archive02Icon,
  ArchiveRestoreIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  Search01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { roomListMessages } from "@/features/rooms/room-list.messages";
import { roomChatPath } from "@/features/rooms/room-routes";
import { roomSurfaceMessages } from "@/features/rooms/room-surface.messages";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  archivedHelpersQueryOptions,
  fromWireHelperPurpose,
} from "./helper-contract";
import type { HelperProfileSummary } from "./helper-model";
import {
  HELPER_PURPOSE_META,
  HelperPurposeIconTile,
} from "./helper-purpose-badge";
import { helperChatMsg as cm } from "./chat.messages";
import { helperUiMsg as sm } from "./ui.messages";
import { helpersMessages as m } from "./helpers.messages";

export interface ArchivedHelperListEntry {
  readonly actorId?: string;
  readonly roomId: string;
  readonly name: string;
  readonly description?: string;
  readonly expectation?: string;
  readonly purpose?: HelperProfileSummary["purpose"];
  readonly archivedAt?: string;
  readonly configurationRevision?: number;
  readonly canRestore: boolean;
}

const EMPTY_ARCHIVED_AGENTS: readonly TeamHubTenantAgent[] = [];

function ArchivedAgentsSync({
  client,
  onLoaded,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly onLoaded: (agents: readonly TeamHubTenantAgent[]) => void;
  readonly tenantId: string;
}) {
  const query = useQuery({
    ...archivedHelpersQueryOptions(client, tenantId),
    enabled: typeof client.api?.GET === "function",
    retry: false,
  });
  const agents = query.data?.items ?? EMPTY_ARCHIVED_AGENTS;
  useEffect(() => {
    onLoaded(agents);
  }, [agents, onLoaded]);
  return null;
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
  const runtime = useOptionalTeamHubRuntime();
  const listId = useId();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  function clearSearch() {
    setQuery("");
    searchRef.current?.focus();
  }

  const [serverArchivedAgents, setServerArchivedAgents] = useState<
    readonly TeamHubTenantAgent[]
  >(EMPTY_ARCHIVED_AGENTS);

  const mergedItems = useMemo(() => {
    const byKey = new Map<string, ArchivedHelperListEntry>();
    for (const item of items) {
      byKey.set(item.actorId ?? item.roomId, item);
    }
    for (const agent of serverArchivedAgents) {
      if (!agent?.actor?.id) continue;
      const existing = byKey.get(agent.actor.id);
      byKey.set(agent.actor.id, {
        actorId: agent.actor.id,
        archivedAt: agent.archived_at ?? existing?.archivedAt,
        canRestore: true,
        configurationRevision: agent.configuration_revision,
        description: agent.description ?? existing?.description,
        expectation: agent.helper_rule ?? existing?.expectation,
        name: agent.actor.display_name ?? existing?.name ?? "",
        purpose:
          fromWireHelperPurpose(agent.helper_purpose) ?? existing?.purpose,
        roomId: agent.direct_room_id ?? existing?.roomId ?? "",
      });
    }
    return [...byKey.values()];
  }, [items, serverArchivedAgents]);

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return mergedItems;
    return mergedItems.filter((item) =>
      [item.name ?? "", item.description ?? "", item.expectation ?? ""].some(
        (field) => field.toLocaleLowerCase().includes(q),
      ),
    );
  }, [mergedItems, query]);

  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="lg"
      title={t(sm.archivedHelpersTitle)}
    >
      <div
        className="space-y-3.5 px-5 py-4"
        data-testid="archived-helpers-dialog"
      >
        {runtime ? (
          <ArchivedAgentsSync
            client={runtime.client}
            onLoaded={setServerArchivedAgents}
            tenantId={tenantId}
          />
        ) : null}
        <p className="text-xs leading-5 text-app-muted">
          {t(cm.archivedHelpersHint)}
        </p>

        {mergedItems.length > 0 ? (
          <div className="relative flex items-center">
            <span className="pointer-events-none absolute left-3 text-app-muted">
              <Icon icon={Search01Icon} size={14} />
            </span>
            <input
              aria-label={t(m.searchHelpers)}
              className="w-full rounded-xl border border-input bg-card py-2 pr-9 pl-9 text-sm text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:hidden"
              maxLength={80}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t(m.searchHelpersPlaceholder)}
              ref={searchRef}
              type="search"
              value={query}
            />
            {query.length > 0 ? (
              <button
                aria-label={t(roomSurfaceMessages.clearSearch)}
                className="absolute right-1 grid size-8 place-items-center rounded-lg text-app-muted hover:bg-app-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={clearSearch}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </button>
            ) : null}
          </div>
        ) : null}

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-muted/30 px-4 py-8 text-center">
            <Icon className="text-app-muted" icon={Archive02Icon} size={20} />
            <p className="text-xs text-app-muted">
              {mergedItems.length === 0
                ? t(m.archivedHelpersEmpty)
                : t(m.searchHelpersEmpty)}
            </p>
            {query.trim().length > 0 ? (
              <Button
                onClick={clearSearch}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(roomListMessages.clearFilter)}
              </Button>
            ) : null}
          </div>
        ) : (
          <ul className="workspace-scrollbar max-h-[55vh] divide-y divide-border overflow-y-auto rounded-xl border border-border bg-card">
            {filtered.map((item) => {
              const key = item.actorId ?? item.roomId;
              const rowId = `${listId}-${encodeURIComponent(key)}`;
              const purposeLabel = item.purpose
                ? t(HELPER_PURPOSE_META[item.purpose].label)
                : t(sm.archived);
              const subtitle =
                item.expectation || item.description
                  ? `${purposeLabel} · ${item.expectation || item.description}`
                  : purposeLabel;
              return (
                <li
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2.5 px-3.5 py-3 transition-colors hover:bg-app-hover/60"
                  key={key}
                >
                  <div className="flex min-w-[220px] flex-1 items-center gap-3">
                    <HelperPurposeIconTile
                      archived
                      purpose={item.purpose}
                      size="md"
                    />
                    <div className="min-w-0 flex-1">
                      <p
                        className="truncate text-sm font-medium text-foreground"
                        id={`${rowId}-name`}
                        title={item.name}
                      >
                        {item.name}
                      </p>
                      <p
                        className="mt-0.5 truncate text-xs text-app-muted"
                        title={subtitle}
                      >
                        {subtitle}
                      </p>
                    </div>
                  </div>
                  <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
                    {onRequestReuse ? (
                      <Button
                        aria-labelledby={`${rowId}-reuse ${rowId}-name`}
                        onClick={() => {
                          onClose();
                          onRequestReuse(item);
                        }}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={SparklesIcon} size={13} />
                        <span id={`${rowId}-reuse`}>
                          {t(m.reuseExperienceAction)}
                        </span>
                      </Button>
                    ) : null}
                    {item.canRestore && onRequestRestore ? (
                      <Button
                        aria-labelledby={`${rowId}-restore ${rowId}-name`}
                        onClick={() => onRequestRestore(item)}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        <Icon icon={ArchiveRestoreIcon} size={13} />
                        <span id={`${rowId}-restore`}>
                          {t(cm.restoreHelperAction)}
                        </span>
                      </Button>
                    ) : null}
                    {item.roomId ? (
                      <Button
                        aria-labelledby={`${rowId}-view ${rowId}-name`}
                        onClick={() => {
                          onClose();
                          void navigate(roomChatPath(tenantId, item.roomId));
                        }}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <span id={`${rowId}-view`}>
                          {t(m.archivedOpenAction)}
                        </span>
                        <Icon icon={ArrowRight01Icon} size={13} />
                      </Button>
                    ) : null}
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
