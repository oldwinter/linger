import { Alert02Icon } from "@hugeicons/core-free-icons";
import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import { useRef, useState } from "react";
import { useLocation } from "react-router";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { AirgapOrgLockBadge } from "@/features/airgap/airgap-org-lock-badge";
import { airgapMessages } from "@/features/airgap/airgap.messages";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import {
  activityWindow,
  flowGroups,
  byteLabel,
  requests,
  totals,
  useActivity,
  type Selection,
} from "./network-activity";
import { Flow, flowColor, Timeline } from "./network-activity-flow";
import { Approval, label, Transfer } from "./network-activity-shared";
import { networkMessages as m } from "./network-activity.messages";
import { OptionalPacksAuditSection } from "./optional-packs-audit-section";

function clock(at: number) {
  return new Date(at).toLocaleTimeString(formatLocale(), { hour12: false });
}
function Detail({ event: e }: { event: ActivityEvent }) {
  const t = useT();
  return (
    <details className="py-1">
      <summary
        data-voice-risk={e.state === "blocked" ? "never" : undefined}
        className="cursor-pointer rounded-lg px-1 py-2 hover:bg-muted/40"
      >
        <span className="ml-1 inline-flex w-[calc(100%-2rem)] flex-wrap items-center justify-between gap-2 align-middle">
          <span className="flex flex-wrap items-center gap-2">
            <time className="text-muted-foreground tabular-nums">
              {clock(e.at)}
            </time>
            <span className="font-medium">{t(label(e.source))}</span>
            <span className="text-muted-foreground">
              {e.room
                ? t(m.room, { id: e.room.slice(-7) })
                : e.source === "update" || e.source === "download"
                  ? t(m.background)
                  : t(m.other)}
            </span>
            <span style={{ color: flowColor(e.boundary) }}>
              {t(label(e.boundary))}
            </span>
          </span>
          {e.reason === "blocked_by_airgap" ? (
            <span className="font-medium text-[var(--app-status-warning-text)]">
              {t(airgapMessages.reasonBlockedByAirgap)}
            </span>
          ) : e.state === "blocked" ? (
            t(m.noSend)
          ) : (
            <Transfer {...totals([e])} />
          )}
        </span>
      </summary>
      {e.reason === "blocked_by_airgap" && (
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
          [t(m.sent), e.state === "blocked" ? "0 B" : byteLabel(e.sent)],
          [t(m.received), byteLabel(e.received)],
          [
            t(m.evidence),
            e.reason === "blocked_by_airgap"
              ? t(airgapMessages.reasonBlockedByAirgap)
              : e.state === "blocked"
                ? t(m.noSend)
                : e.estimated
                  ? t(m.estimate)
                  : t(m.measured),
          ],
          [t(m.turn), e.turn ? t(m.run, { id: e.turn.slice(-8) }) : "—"],
        ].map(([key, value]) => (
          <div key={key}>
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="break-words">{value}</dd>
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
  const rawEvents = Array.isArray(data?.events) ? data.events : [];
  const current = rawEvents
    .slice()
    .reverse()
    .find((e) => e?.turn && e?.room);
  const selection = state?.room
    ? state
    : { room: current?.room, turn: current?.turn };
  const { filtered, global, rate } = activityWindow(
    rawEvents,
    at,
    selection,
    turnOnly,
    outside,
  );
  const groups = flowGroups(filtered, selection, at);
  const chosen = groups.find((group) => group.key === selected);
  const rows = requests(chosen?.samples ?? filtered);
  const recent = offset
    ? activityWindow(rawEvents, observedAt, selection, turnOnly, outside)
        .filtered
    : filtered;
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
      className="min-w-0 space-y-4 text-xs text-foreground"
      data-testid="network-activity"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-medium">{t(m.title)}</h1>
        <span className="text-muted-foreground">
          {t(m.device)} ·{" "}
          {t(
            !local
              ? m.remote
              : live?.interrupted || query.isError
                ? m.interrupted
                : m.partial,
          )}
        </span>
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
      <div className="grid grid-cols-2 gap-2 sm:gap-3">
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-muted-foreground">
            {t(m.known)} · {t(m.window)}
          </div>
          <div className="mt-2 text-sm font-medium sm:text-lg">
            {global.up || global.down ? <Transfer {...global} /> : t(m.unknown)}
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-muted-foreground">
            {t(turnOnly ? m.turnSpeed : m.speed)}
          </div>
          <div className="mt-2 text-sm font-medium sm:text-lg">
            {rate.up || rate.down ? <Transfer {...rate} rate /> : t(m.unknown)}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="compact"
          tone={!turnOnly ? "primary" : "secondary"}
          aria-pressed={!turnOnly}
          onClick={() => choose(false)}
        >
          {t(m.all)}
        </Button>
        <Button
          size="compact"
          tone={turnOnly ? "primary" : "secondary"}
          aria-pressed={turnOnly}
          onClick={() => choose(true)}
        >
          {t(m.turn)}
        </Button>
        <label className="ml-auto inline-flex items-center gap-1.5">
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
      <Flow
        groups={groups}
        paused={Boolean(paused)}
        selected={chosen?.key}
        select={(b) => setSelected(selected === b ? undefined : b)}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="compact"
          disabled={!live}
          onClick={() =>
            paused ? reset() : live && setPaused({ data: live, at: observedAt })
          }
        >
          {t(paused ? m.resume : m.pause)}
        </Button>
        <span className="text-muted-foreground">
          {t(paused ? m.paused : m.live)}
        </span>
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
      <section className="rounded-xl border border-border bg-card px-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">
            {t(m.details)} · {rows.length}
          </h2>
          {chosen && (
            <Button size="compact" onClick={() => setSelected(undefined)}>
              {t(label(chosen.event.source))} ·{" "}
              {t(label(chosen.event.boundary))} ×
            </Button>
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
        <div className="mt-1 max-h-72 divide-y divide-border overflow-auto">
          {rows.length ? (
            rows.map((e) => <Detail key={e.id} event={e} />)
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
