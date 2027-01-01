import {
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Download01Icon,
  InformationCircleIcon,
  RefreshIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type NavigateFunction,
  useInRouterContext,
  useNavigate,
} from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { roomChatPath } from "@/features/rooms/room-routes";
import { createSourceJumpState } from "@/features/rooms/source-jump";
import { useT } from "@/i18n/use-translation";

import {
  formatRearviewShortTime,
  getRearviewClient,
  type RearviewClient,
  type RearviewEntry,
  type RearviewFreezeResult,
  type RearviewStatus,
} from "./rearview-client";
import {
  normalizeRearviewEntries,
  RearviewEntriesDrawer,
  RearviewSnapshotDialog,
} from "./rearview-entries-drawer";
import { stageRearviewEntryForChat } from "./rearview-handoff";
import {
  formatHumanRearviewChain,
  receiptBadgeClassName,
  receiptBadgeLabel,
} from "./rearview-labels";
import { rearviewMessages as m } from "./rearview.messages";

export interface RearviewLedgerCardProps {
  readonly tenantId?: string;
  /** Optional typed client override for tests or embedded hosts. */
  readonly client?: RearviewClient | null;
}

const EMPTY_ENTRIES: readonly RearviewEntry[] = [];

function RearviewRouterBridge({
  onRegister,
}: {
  readonly onRegister: (navigate: NavigateFunction | null) => void;
}) {
  const navigate = useNavigate();
  useLayoutEffect(() => {
    onRegister(navigate);
    return () => onRegister(null);
  }, [navigate, onRegister]);
  return null;
}

/**
 * Settings card for LingerX Rearview (local zero-privacy execution trail ledger).
 *
 * Mounts inside Everyday Mode "Privacy & Storage" and Engineering Mode
 * "Privacy Airlock". Reads strictly from local Desktop IPC (100% offline /
 * Airgap compatible) and degrades quietly in pure browser sessions.
 */
export function RearviewLedgerCard({
  client: clientOverride,
  tenantId,
}: RearviewLedgerCardProps) {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const isEngineeringMode =
    interfaceMode !== null &&
    resolveLayoutPolicyFromContext(interfaceMode).settingsLayout !== "everyday";
  const inRouter = useInRouterContext();
  const navigateRef = useRef<NavigateFunction | null>(null);
  const registerNavigate = useCallback((next: NavigateFunction | null) => {
    navigateRef.current = next;
  }, []);

  const client =
    clientOverride !== undefined ? clientOverride : getRearviewClient();

  const [status, setStatus] = useState<RearviewStatus | null>(null);
  const [entries, setEntries] =
    useState<readonly RearviewEntry[]>(EMPTY_ENTRIES);
  const [filter, setFilter] = useState<"all" | "issues">("all");
  const [freezeFilter, setFreezeFilter] = useState<"all" | "issues">("all");
  const [showRawChain, setShowRawChain] = useState(isEngineeringMode);
  const [loading, setLoading] = useState(Boolean(client));
  const [freezing, setFreezing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<RearviewFreezeResult | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const ackInFlightRef = useRef(false);
  const freezeInFlightRef = useRef(false);
  const openFolderInFlightRef = useRef(false);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    void Promise.all([
      client.status(),
      client.entries({ filter, limit: 5, offset: 0 }),
    ])
      .then(([nextStatus, nextEntries]) => {
        if (cancelled) return;
        setStatus(nextStatus);
        setEntries(normalizeRearviewEntries(nextEntries));
        setErrorText(null);
      })
      .catch(() => {
        if (cancelled) return;
        setErrorText(t(m.loadError));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, filter, refreshTick, t]);

  const handleRefresh = useCallback(() => {
    if (!client) return;
    setLoading(true);
    setRefreshTick((tick) => tick + 1);
  }, [client]);

  const handleAckMilestone = useCallback(async () => {
    if (!client || !status?.pendingMilestoneAck || ackInFlightRef.current) {
      return;
    }
    ackInFlightRef.current = true;
    try {
      const acked = await client.ack({ milestone: status.lastMilestone });
      setStatus((current) =>
        current
          ? {
              ...current,
              ackedMilestone: acked.ackedMilestone,
              pendingMilestoneAck: acked.pendingMilestoneAck,
            }
          : current,
      );
    } catch {
      // Quietly ignore transient local file contention.
    } finally {
      ackInFlightRef.current = false;
    }
  }, [client, status]);

  const handleFreeze = useCallback(
    async (selectedFilter: "all" | "issues") => {
      if (!client || freezeInFlightRef.current || freezing) return;
      freezeInFlightRef.current = true;
      setFreezing(true);
      setErrorText(null);
      try {
        const result = await client.freeze({ filter: selectedFilter });
        setSnapshot(result);
        setDrawerOpen(false);
        // Freeze automatically clears pending milestone ack on disk; refresh status.
        const nextStatus = await client.status();
        setStatus(nextStatus);
      } catch {
        setErrorText(t(m.snapshotError));
      } finally {
        freezeInFlightRef.current = false;
        setFreezing(false);
      }
    },
    [client, freezing, t],
  );

  const handleOpenFolder = useCallback(
    (filename?: string) => {
      if (!client || openFolderInFlightRef.current) return;
      openFolderInFlightRef.current = true;
      void (async () => {
        try {
          await Promise.resolve(
            client.openSnapshotsFolder(filename ? { filename } : undefined),
          );
        } catch {
          // Quietly ignore transient OS folder reveal failures.
        } finally {
          openFolderInFlightRef.current = false;
        }
      })();
    },
    [client],
  );

  const canJumpToRoom = inRouter && Boolean(tenantId);

  const handleJumpToRoom = useCallback(
    (roomId: string) => {
      const navigate = navigateRef.current;
      if (!navigate || !tenantId || !roomId) return;
      setDrawerOpen(false);
      void navigate(roomChatPath(tenantId, roomId), {
        state: createSourceJumpState(),
      });
    },
    [tenantId],
  );

  const handleAskInChat = useCallback(
    (entry: RearviewEntry) => {
      stageRearviewEntryForChat(entry);
      setDrawerOpen(false);
      const navigate = navigateRef.current;
      if (!navigate || !tenantId) return;
      if (entry.x?.roomId) {
        void navigate(roomChatPath(tenantId, entry.x.roomId), {
          state: createSourceJumpState(),
        });
      } else {
        void navigate(`/t/${encodeURIComponent(tenantId)}`);
      }
    },
    [tenantId],
  );

  const visibleRecent = entries.slice(0, 5);
  const totalForFilter =
    filter === "issues"
      ? (status?.errorCount ?? 0) + (status?.unknownCount ?? 0)
      : (status?.count ?? entries.length);
  const hasAnyEntries = (status?.count ?? 0) > 0 || entries.length > 0;

  return (
    <section
      aria-labelledby="rearview-card-heading"
      className="flex min-w-0 flex-col gap-4 rounded-2xl border border-border bg-card p-5"
      data-testid="rearview-ledger-card"
      id="rearview"
    >
      {inRouter ? <RearviewRouterBridge onRegister={registerNavigate} /> : null}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Icon
              className="shrink-0 text-foreground"
              icon={ShieldCheckIcon}
              size={16}
            />
            <h2
              className="text-sm font-semibold text-foreground"
              id="rearview-card-heading"
            >
              {t(m.cardTitle)}
            </h2>
            {status?.pendingMilestoneAck ? (
              <button
                aria-label={t(m.milestoneDismissAria, {
                  milestone: String(status.lastMilestone),
                })}
                className="inline-flex items-center gap-1.5 rounded-full border border-app-warning/30 bg-app-warning/10 px-2 py-0.5 text-[11px] font-medium text-app-warning transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="rearview-milestone-dot"
                onClick={() => void handleAckMilestone()}
                type="button"
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-app-warning"
                />
                <span>
                  {t(m.milestoneBadge, {
                    milestone: String(status.lastMilestone),
                  })}
                </span>
              </button>
            ) : null}
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {t(m.cardSubtitle)}
          </p>
        </div>

        {client ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              onClick={() => setShowRawChain((value) => !value)}
              size="compact"
              tone="ghost"
            >
              {showRawChain ? t(m.everydayChainToggle) : t(m.rawChainToggle)}
            </Button>
            <Button
              aria-label={t(m.refreshAction)}
              disabled={loading}
              onClick={handleRefresh}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={13} />
              <span className="hidden sm:inline">{t(m.refreshAction)}</span>
            </Button>
          </div>
        ) : null}
      </div>

      {!client ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-border/75 bg-muted/35 px-3.5 py-3 text-xs text-muted-foreground"
          data-testid="rearview-desktop-only-notice"
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-foreground"
            icon={InformationCircleIcon}
            size={14}
          />
          <div className="min-w-0">
            <p className="font-medium text-foreground">
              {t(m.desktopOnlyTitle)}
            </p>
            <p className="mt-0.5 leading-relaxed">{t(m.desktopOnlyBody)}</p>
          </div>
        </div>
      ) : (
        <>
          {errorText ? (
            <FormFeedback tone="danger">{errorText}</FormFeedback>
          ) : null}

          <div
            className="grid grid-cols-2 gap-2 sm:grid-cols-4"
            data-testid="rearview-metrics-row"
          >
            <div className="rounded-xl border border-border/75 bg-muted/30 px-3 py-2">
              <p className="text-[11px] text-muted-foreground">
                {t(m.metricTotal, { count: String(status?.count ?? 0) })}
              </p>
              <p className="mt-0.5 font-mono text-base font-semibold tabular-nums text-foreground">
                {status?.count ?? 0}
              </p>
            </div>
            <div className="rounded-xl border border-app-success/30 bg-app-status-success-surface px-3 py-2">
              <p className="text-[11px] text-app-success">
                {"\u2713"} {t(m.receiptOkLabel)}
              </p>
              <p className="mt-0.5 font-mono text-base font-semibold tabular-nums text-app-success">
                {status?.okCount ?? 0}
              </p>
            </div>
            <div className="rounded-xl border border-app-danger/30 bg-app-danger/5 px-3 py-2">
              <p className="text-[11px] text-app-danger">
                ! {t(m.receiptErrorLabel)}
              </p>
              <p className="mt-0.5 font-mono text-base font-semibold tabular-nums text-app-danger">
                {status?.errorCount ?? 0}
              </p>
            </div>
            <div className="rounded-xl border border-app-warning/25 bg-app-warning/10 px-3 py-2">
              <p className="text-[11px] text-app-warning">
                ? {t(m.receiptUnknownLabel)}
              </p>
              <p className="mt-0.5 font-mono text-base font-semibold tabular-nums text-app-warning">
                {status?.unknownCount ?? 0}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg bg-muted/60 p-0.5">
              {(
                [
                  ["all", m.filterAll],
                  ["issues", m.filterIssues],
                ] as const
              ).map(([id, labelMsg]) => {
                const active = filter === id;
                return (
                  <button
                    aria-pressed={active}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                    key={id}
                    onClick={() => setFilter(id)}
                    type="button"
                  >
                    {t(labelMsg)}
                  </button>
                );
              })}
            </div>
            {totalForFilter > 5 ? (
              <Button
                data-testid="rearview-view-all-button"
                onClick={() => setDrawerOpen(true)}
                size="compact"
                tone="ghost"
              >
                {t(m.viewAllAction)} ({totalForFilter})
              </Button>
            ) : null}
          </div>

          {visibleRecent.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/80 bg-muted/20 px-4 py-6 text-center">
              <p className="text-xs font-medium text-foreground">
                {t(m.emptyTitle)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t(m.emptyBody)}
              </p>
            </div>
          ) : (
            <ul
              className="flex flex-col gap-1.5"
              data-testid="rearview-recent-list"
            >
              {visibleRecent.map((entry) => {
                const human = formatHumanRearviewChain(entry.c, t);
                return (
                  <li
                    className="flex flex-col gap-2 rounded-xl border border-border/75 bg-background/70 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                    data-testid={`rearview-row-${entry.i}`}
                    key={entry.i}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span
                        aria-label={receiptBadgeLabel(entry.m, t)}
                        className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-md border font-mono text-[11px] font-semibold ${receiptBadgeClassName(entry.m)}`}
                      >
                        {entry.m}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p
                          className="break-words text-xs font-medium text-foreground sm:truncate"
                          title={entry.c}
                        >
                          {showRawChain ? entry.c : human}
                        </p>
                        {showRawChain ? (
                          <p className="break-words text-[11px] text-muted-foreground sm:truncate">
                            {human}
                          </p>
                        ) : null}
                        <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                          {formatRearviewShortTime(entry.t, showRawChain)} ·{" "}
                          {entry.i}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1 self-end sm:self-auto">
                      <Button
                        data-testid={`rearview-ask-${entry.i}`}
                        onClick={() => handleAskInChat(entry)}
                        size="compact"
                        tone="ghost"
                      >
                        <Icon icon={BubbleChatIcon} size={12} />
                        <span>{t(m.askInChatAction)}</span>
                      </Button>
                      {entry.x?.roomId && canJumpToRoom ? (
                        <Button
                          data-testid={`rearview-jump-${entry.i}`}
                          onClick={() => handleJumpToRoom(entry.x!.roomId!)}
                          size="compact"
                          tone="ghost"
                        >
                          <Icon icon={ArrowUpRight01Icon} size={12} />
                          <span>{t(m.jumpToRoomAction)}</span>
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted/60 p-0.5">
                {(
                  [
                    ["all", m.freezeAllAction],
                    ["issues", m.freezeIssuesAction],
                  ] as const
                ).map(([id, labelMsg]) => {
                  const active = freezeFilter === id;
                  return (
                    <button
                      aria-pressed={active}
                      className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                      key={id}
                      onClick={() => setFreezeFilter(id)}
                      type="button"
                    >
                      {t(labelMsg)}
                    </button>
                  );
                })}
              </div>
              <Button
                data-testid="rearview-freeze-button"
                disabled={freezing}
                onClick={() => void handleFreeze(freezeFilter)}
                size="compact"
                tone="primary"
              >
                <Icon icon={Download01Icon} size={13} />
                <span>
                  {freezing ? t(m.freezingAction) : t(m.freezeAction)}
                </span>
              </Button>
            </div>

            {hasAnyEntries ? (
              <Button
                data-testid="rearview-open-drawer-button"
                onClick={() => setDrawerOpen(true)}
                size="compact"
                tone="secondary"
              >
                {t(m.viewAllAction)}
              </Button>
            ) : null}
          </div>
        </>
      )}

      {drawerOpen && client ? (
        <RearviewEntriesDrawer
          client={client}
          defaultShowRawChain={showRawChain}
          initialFilter={filter}
          isFreezing={freezing}
          onAskInChat={handleAskInChat}
          onClose={() => setDrawerOpen(false)}
          onFreeze={(selectedFilter) => void handleFreeze(selectedFilter)}
          onJumpToRoom={canJumpToRoom ? handleJumpToRoom : undefined}
        />
      ) : null}

      {snapshot ? (
        <RearviewSnapshotDialog
          onClose={() => setSnapshot(null)}
          onOpenFolder={handleOpenFolder}
          snapshot={snapshot}
        />
      ) : null}
    </section>
  );
}
