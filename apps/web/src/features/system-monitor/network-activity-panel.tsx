import { Alert02Icon } from "@hugeicons/core-free-icons";
import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { AirgapOrgLockBadge } from "@/features/airgap/airgap-org-lock-badge";
import { airgapMessages } from "@/features/airgap/airgap.messages";
import { CitationFaviconSettings } from "@/features/helpers/citations-lingerx/citation-favicon-settings";
import { NetworkActionReceiptSettings } from "@/features/rooms/chat/action-receipt/action-receipt-visibility-control";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import {
  activityWindow,
  flowGroups,
  flowKey,
  inTurn,
  stoppedBeforeSend,
  byteLabel,
  requests,
  totals,
  useActivity,
  type Selection,
} from "./network-activity";
import { ActivitySummary, Flow, Timeline } from "./network-activity-flow";
import { flowColor, identity, sourceIcon } from "./network-activity-format";
import { Approval, label, Transfer } from "./network-activity-shared";
import { networkMessages as m } from "./network-activity.messages";
import { OptionalPacksAuditSection } from "./optional-packs-audit-section";

function clock(at: number) {
  return new Date(at).toLocaleTimeString(formatLocale(), { hour12: false });
}
function Detail({
  event: e,
  current,
  open,
  highlighted,
  highlight,
}: {
  event: ActivityEvent;
  current: boolean;
  open: boolean;
  highlighted: boolean;
  highlight: (key?: string) => void;
}) {
  const t = useT();
  const blocked = stoppedBeforeSend(e);
  const owner = identity(e, current, t);
  const airgap = e.reason === "blocked_by_airgap";
  const color = flowColor(e.boundary);
  return (
    <details
      className="network-detail"
      open={open}
      data-highlighted={highlighted}
      onPointerEnter={() => highlight(flowKey(e))}
      onPointerLeave={() => highlight()}
      onFocus={() => highlight(flowKey(e))}
      onBlur={() => highlight()}
    >
      <summary
        data-voice-risk={blocked ? "never" : undefined}
        className="cursor-pointer rounded-lg hover:bg-muted/40"
      >
        <span className="network-detail-line">
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <span style={{ color }}>
              <Icon icon={sourceIcon(e)} />
            </span>
            <span className="break-words">{t(label(e.source))}</span>
          </span>
          <span className="text-muted-foreground">{owner}</span>
          <span style={{ color }}>{t(label(e.boundary))}</span>
          <span className="text-right">
            {airgap && blocked ? (
              <span className="font-medium text-[var(--app-status-warning-text)]">
                {t(airgapMessages.reasonBlockedByAirgap)}
              </span>
            ) : blocked ? (
              t(m.noSend)
            ) : (
              <Transfer {...totals([e])} />
            )}
          </span>
          <time className="text-muted-foreground tabular-nums">
            {clock(e.at)}
          </time>
        </span>
      </summary>
      <p className="px-2 py-2 font-medium">
        {t(m.purpose, {
          source: t(label(e.source)),
          kind: t(label(e.kind)),
          owner,
        })}
      </p>
      {airgap && blocked && (
        <p className="px-2 pb-2 text-[var(--app-status-warning-text)]">
          {t(airgapMessages.reasonBlockedByAirgap)}
        </p>
      )}
      {e.boundary === "proxy" && <p className="p-2">{t(m.proxyHint)}</p>}
      {e.boundary === "unknown" && <p className="p-2">{t(m.noPeer)}</p>}
      <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/40 p-3 sm:grid-cols-4">
        {[
          [t(m.source), t(label(e.source))],
          [t(m.target), e.target],
          [t(m.type), t(label(e.kind))],
          [t(m.result), t(label(e.state))],
          [t(m.sent), blocked ? "0 B" : byteLabel(e.sent)],
          [t(m.received), byteLabel(e.received)],
          [
            t(m.evidence),
            airgap && blocked
              ? t(airgapMessages.reasonBlockedByAirgap)
              : blocked
                ? t(m.noSend)
                : e.estimated
                  ? t(m.estimate)
                  : !e.sent && !e.received
                    ? t(m.idle)
                    : t(m.measured),
          ],
          [t(m.turn), e.turn ? t(m.run, { id: e.turn.slice(-8) }) : "—"],
        ].map(([key, value]) => (
          <div key={key}>
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
export default function NetworkActivityPanel({
  client,
  tenantId,
}: {
  client: TeamHubClient;
  tenantId: string;
}) {
  return (
    <NetworkActivityPanelBody
      client={client}
      key={tenantId}
      tenantId={tenantId}
    />
  );
}

function NetworkActivityPanelBody({
  client,
  tenantId,
}: {
  client: TeamHubClient;
  tenantId: string;
}) {
  const t = useT();
  const airgap = useAirgap();
  const state = useLocation().state as
    | (Selection & { turnOnly?: boolean })
    | null;
  const [turnOnly, setTurn] = useState(Boolean(state?.turnOnly));
  const [outside, setOutside] = useState(false);
  const [paused, setPaused] = useState<{
    readonly data: NonNullable<ReturnType<typeof useActivity>["query"]["data"]>;
    readonly at: number;
  }>();
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [highlighted, highlight] = useState<string>();
  const [rowLimit, setRowLimit] = useState(40);
  const details = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (selected)
      details.current
        ?.querySelector("details")
        ?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const clearInFlightRef = useRef(false);
  const confirmInFlightRef = useRef(false);
  const airgapInFlightRef = useRef(false);
  const activity = useActivity(client, tenantId, {
    pollIntervalMs: paused ? false : 1000,
  });
  const { query, control, local } = activity;
  const live = query.data;
  const data = paused?.data ?? live;
  const observedAt = paused?.at ?? (activity.observedAt || Date.now());
  const at = observedAt - offset * 1000;
  // Hover and focus should only change presentation, even with a full ledger.
  const { selection, all, filtered, global, rate, groups, recent } =
    useMemo(() => {
      const events = Array.isArray(data?.events) ? data.events : [];
      const current = events
        .slice()
        .reverse()
        .find((e) => e?.turn && e.room);
      const selection = state?.room
        ? state
        : { room: current?.room, turn: current?.turn };
      const window = activityWindow(events, at, selection, turnOnly, outside);
      return {
        ...window,
        selection,
        groups: flowGroups(window.filtered, selection, at),
        recent:
          at === observedAt
            ? window.filtered
            : activityWindow(events, observedAt, selection, turnOnly, outside)
                .filtered,
      };
    }, [data?.events, state, at, observedAt, turnOnly, outside]);
  const chosen = groups.find((group) => group.key === selected);
  const samples = chosen?.samples ?? filtered;
  const rows = useMemo(() => requests(samples), [samples]);
  const server = live?.server;
  const pendingRequests = Array.isArray(server?.pending)
    ? server.pending.filter((req): req is NonNullable<typeof req> =>
        Boolean(req && typeof req === "object" && req.id),
      )
    : [];
  const reset = () => {
    setPaused(undefined);
    setOffset(0);
  };
  const choose = (only: boolean) => {
    setTurn(only);
    setSelected(undefined);
  };
  return (
    <div
      className="network-panel min-w-0 space-y-4 text-xs text-foreground"
      data-testid="network-activity"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-medium">{t(m.title)}</h1>
        <div className="network-filters flex flex-wrap items-center gap-1">
          <Button
            size="compact"
            tone={!turnOnly ? "secondary" : "ghost"}
            aria-pressed={!turnOnly}
            onClick={() => choose(false)}
          >
            {t(m.all)}
          </Button>
          <Button
            size="compact"
            tone={turnOnly ? "secondary" : "ghost"}
            aria-pressed={turnOnly}
            onClick={() => choose(true)}
          >
            {t(m.turn)}
          </Button>
          <label className="mx-2 inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={outside}
              onChange={(e) => {
                setOutside(e.target.checked);
                setSelected(undefined);
              }}
            />
            {t(m.scope)}
          </label>
        </div>
      </div>
      {query.isError ? (
        <p
          className="rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-[var(--app-status-warning-text)]"
          role="alert"
        >
          {t(m.interrupted)}
        </p>
      ) : null}
      {airgap.available ? (
        <div
          className={
            airgap.enabled
              ? "rounded-xl border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] p-3.5"
              : "rounded-xl border border-border bg-card p-3.5"
          }
          data-testid="network-airgap-strip"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-start gap-2.5">
              <span
                className={
                  airgap.enabled
                    ? "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--app-status-success-border)] bg-background/70 text-[var(--app-status-success-text)]"
                    : "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/60 text-muted-foreground"
                }
              >
                <Icon
                  icon={airgap.enabled ? LockIcon : Shield01Icon}
                  size={16}
                />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold text-foreground">
                    {t(airgapMessages.networkStripTitle)}
                  </p>
                  {airgap.orgPolicyLocked ? <AirgapOrgLockBadge /> : null}
                </div>
                <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                  {airgap.orgPolicyLocked
                    ? t(airgapMessages.orgPolicyLockedNotice)
                    : airgap.enabled
                      ? t(airgapMessages.networkStripOnSummary, {
                          count: airgap.blockedCount,
                        })
                      : t(airgapMessages.networkStripOffSummary)}
                </p>
              </div>
            </div>
            <Button
              data-testid="network-airgap-toggle"
              disabled={
                airgap.busy || (airgap.orgPolicyLocked && airgap.enabled)
              }
              onClick={() => {
                if (
                  airgapInFlightRef.current ||
                  airgap.busy ||
                  (airgap.orgPolicyLocked && airgap.enabled)
                ) {
                  return;
                }
                airgapInFlightRef.current = true;
                void Promise.resolve(airgap.toggle("network-panel")).finally(
                  () => {
                    airgapInFlightRef.current = false;
                  },
                );
              }}
              size="compact"
              tone={airgap.enabled ? "secondary" : "primary"}
            >
              {airgap.orgPolicyLocked && airgap.enabled ? (
                <Icon icon={LockIcon} size={12} />
              ) : null}
              {airgap.busy
                ? t(airgapMessages.toggleBusy)
                : airgap.enabled
                  ? t(airgapMessages.toggleDisable)
                  : t(airgapMessages.toggleEnable)}
            </Button>
          </div>
          {airgap.hasUnreachableProcess ? (
            <div
              className="mt-2.5 flex items-start gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2.5 py-2 text-[11px] leading-4 text-[var(--app-status-warning-text)]"
              role="alert"
            >
              <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={13} />
              <span>{t(airgapMessages.unreachableWarning)}</span>
            </div>
          ) : null}
          <p className="mt-2.5 border-t border-border/60 pt-2 text-[11px] leading-4 text-muted-foreground">
            <span className="font-medium text-foreground/90">
              {t(airgapMessages.boundaryOutsideLabel)}:
            </span>{" "}
            {t(airgapMessages.boundaryOutsideBody)}
          </p>
        </div>
      ) : null}
      {pendingRequests.map((e) => (
        <Approval key={e.id} activity={activity} request={e} />
      ))}
      <div className="overflow-hidden rounded-2xl border border-border bg-card">
        {query.isPending && !data ? (
          <div aria-busy="true" className="h-64 bg-muted/30" />
        ) : (
          <Flow
            groups={groups}
            paused={Boolean(paused)}
            selected={chosen?.key}
            highlighted={highlighted ?? chosen?.key}
            highlight={highlight}
            select={(key) => {
              setSelected(selected === key ? undefined : key);
              setRowLimit(40);
            }}
          >
            <ActivitySummary all={all} selection={selection} />
            <span className="network-coverage text-muted-foreground">
              {t(
                !local
                  ? m.remote
                  : data?.interrupted || query.isError
                    ? m.interrupted
                    : m.partial,
              )}
            </span>
          </Flow>
        )}
        <div className="network-footer flex flex-wrap items-center gap-3 border-t border-border px-4 py-2.5">
          <div className="network-totals space-y-1 tabular-nums">
            <div>
              <span className="text-muted-foreground">
                {t(m.known)} · {t(m.window)}
              </span>
              {global.up || global.down ? (
                <Transfer {...global} />
              ) : (
                t(m.unknown)
              )}
            </div>
            <div>
              <span className="text-muted-foreground">
                {t(turnOnly ? m.turnSpeed : m.speed)}
              </span>
              {rate.up || rate.down ? (
                <Transfer {...rate} rate />
              ) : (
                t(m.unknown)
              )}
            </div>
          </div>
          <div className="flex flex-col items-center gap-1">
            <Button
              size="compact"
              disabled={!live}
              onClick={() =>
                paused
                  ? reset()
                  : live && setPaused({ data: live, at: observedAt })
              }
            >
              {t(paused ? m.resume : m.pause)}
            </Button>
            <span className="text-muted-foreground">
              {t(paused ? m.paused : m.live)}
            </span>
          </div>
          <Timeline
            events={recent}
            end={observedAt}
            offset={offset}
            clock={clock(at)}
            disabled={!live}
            seek={(value) => {
              if (data) setPaused({ data, at: observedAt });
              setOffset(value);
              setSelected(undefined);
            }}
          />
          <time className="tabular-nums">{clock(at)}</time>
        </div>
      </div>
      <NetworkActionReceiptSettings />
      <CitationFaviconSettings />
      <section id="network-requests">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">
            {t(m.details)} · {rows.length}
          </h2>
          {chosen && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="compact" onClick={() => setSelected(undefined)}>
                {t(label(chosen.event.source))} ·{" "}
                {t(label(chosen.event.boundary))} ×
              </Button>
              {chosen.count > 1 && <Transfer {...chosen.usage} />}
            </div>
          )}
          <Button
            data-voice-risk="never"
            tone="ghost"
            size="compact"
            disabled={control.isPending}
            onClick={() => {
              if (clearInFlightRef.current || control.isPending) return;
              clearInFlightRef.current = true;
              reset();
              setSelected(undefined);
              control.mutate(
                { action: "clear" },
                {
                  onSettled: () => {
                    clearInFlightRef.current = false;
                  },
                },
              );
            }}
          >
            {t(m.clear)}
          </Button>
        </div>
        <div
          ref={details}
          key={chosen?.key}
          className="mt-2 max-h-80 divide-y divide-border overflow-auto border-y border-border"
        >
          {rows.length ? (
            <>
              {rows.slice(0, rowLimit).map((e, i) => (
                <Detail
                  key={e.id}
                  event={e}
                  current={inTurn(e, selection)}
                  open={Boolean(chosen) && i === 0}
                  highlighted={highlighted === flowKey(e)}
                  highlight={highlight}
                />
              ))}
              {rows.length > rowLimit && (
                <Button
                  size="compact"
                  tone="ghost"
                  onClick={() => setRowLimit(rowLimit + 40)}
                >
                  {t(m.moreRequests, { count: rows.length - rowLimit })}
                </Button>
              )}
            </>
          ) : (
            <p className="py-4 text-muted-foreground">{t(m.empty)}</p>
          )}
        </div>
      </section>
      <OptionalPacksAuditSection local={local} />
      <section className="space-y-2 rounded-xl border border-border bg-card p-4">
        <h2 className="text-sm font-medium">{t(m.coverage)}</h2>
        {server && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              disabled={control.isPending}
              data-voice-risk="never"
              checked={server.confirm}
              onChange={(e) => {
                if (confirmInFlightRef.current || control.isPending) return;
                confirmInFlightRef.current = true;
                control.mutate(
                  {
                    action: e.target.checked ? "enable" : "disable",
                  },
                  {
                    onSettled: () => {
                      confirmInFlightRef.current = false;
                    },
                  },
                );
              }}
            />
            {t(m.confirm)}
          </label>
        )}
        {control.isError && <p role="alert">{t(m.failedAction)}</p>}
        <p className="text-muted-foreground">{t(m.readOnly)}</p>
        <dl className="space-y-1.5 py-2">
          {(
            [
              [m.controlled, Boolean(server)],
              [m.browser, true],
              [m.server, Boolean(server)],
              [m.shell, live?.shell],
              [m.daemon, live?.daemon],
              [m.blind, false],
            ] as const
          ).map(([name, available]) => (
            <div key={t(name)} className="flex justify-between gap-3">
              <dt>{t(name)}</dt>
              <dd className="shrink-0 text-muted-foreground">
                {t(
                  available
                    ? name === m.controlled
                      ? m.connected
                      : m.partial
                    : m.missing,
                )}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-muted-foreground">{t(m.method)}</p>
        <p className="text-muted-foreground">{t(m.retention)}</p>
      </section>
    </div>
  );
}
