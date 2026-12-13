import { Activity01Icon } from "@hugeicons/core-free-icons";
import { useId, useRef, useState } from "react";
import { Link } from "react-router";
import { Icon } from "@/components/ui/icon";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";
import {
  byteLabel,
  inTurn,
  offDevice,
  requests,
  totals,
  useActivity,
  type Selection,
} from "./network-activity";
import { Approval, label, Transfer } from "./network-activity-shared";
import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
import { networkMessages as m } from "./network-activity.messages";

export default function ComposerNetwork({
  client,
  tenantId,
  room,
  turn,
  model,
}: Selection & { client: TeamHubClient; tenantId: string; model?: string }) {
  const t = useT();
  const activity = useActivity(client, tenantId);
  const { data } = activity.query;
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const selection = { room, turn };
  const events = data?.events ?? [];
  const current = events.filter((e) => inTurn(e, selection));
  const background = events.filter(
    (e) => !e.room && (e.source === "update" || e.source === "download"),
  );
  const outside = totals(current.filter(offDevice));
  const pending = data?.server?.pending.find((e) => !e.room || e.room === room);
  const otherPending = data?.server?.pending.find(
    (e) => e.room && e.room !== room,
  );
  const path =
    "/t/" + encodeURIComponent(tenantId) + "/settings/system?tab=network";
  const first = current.find(offDevice);
  const recent = first && data && first.at > data.at - 2500;
  const status = pending
    ? t(m.waiting)
    : recent
      ? t(m.via, {
          source: t(label(first.kind)),
          destination: t(label(first.boundary)),
        })
      : !data?.server || data.interrupted
        ? t(activity.local ? m.interrupted : m.remote)
        : outside.up
          ? t(m.turnSent, { amount: byteLabel(outside.up) })
          : t(m.partial);
  return (
    <div className="relative flex min-w-0 items-center">
      {otherPending && (
        <Link
          data-approval-pending=""
          className="text-xs text-app-warning"
          to={path}
        >
          {t(modeMessages.networkPending)}
        </Link>
      )}
      <button
        data-approval-pending={pending ? "" : undefined}
        type="button"
        ref={toggle}
        aria-label={t(m.open)}
        aria-describedby={id + "-status"}
        aria-expanded={open}
        aria-controls={id}
        popoverTarget={id}
        title={status}
        className="inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-lg px-1 text-xs text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon icon={Activity01Icon} size={15} />
        <span id={id + "-status"} className="hidden max-w-28 truncate md:block">
          {status}
        </span>
      </button>
      <div
        id={id}
        popover="auto"
        role="dialog"
        aria-label={t(m.title)}
        onToggle={(event) => {
          const shown = event.currentTarget.matches(":popover-open");
          setOpen(shown);
          if (shown && toggle.current) {
            const box = toggle.current.getBoundingClientRect();
            event.currentTarget.style.left =
              Math.max(
                12,
                Math.min(
                  innerWidth - event.currentTarget.offsetWidth - 12,
                  box.left,
                ),
              ) + "px";
            event.currentTarget.style.bottom =
              Math.max(12, innerHeight - box.top + 6) + "px";
          }
        }}
        className="fixed inset-auto m-0 max-h-[70dvh] w-80 max-w-[calc(100vw-24px)] space-y-3 overflow-auto rounded-xl border border-border bg-popover p-4 text-xs text-foreground shadow-lg"
      >
        <div className="flex justify-between gap-2">
          <strong>{t(m.title)}</strong>
          <span className="text-muted-foreground">
            {t(
              !activity.local
                ? m.remote
                : data?.interrupted
                  ? m.interrupted
                  : m.partial,
            )}
          </span>
        </div>
        <p className="text-muted-foreground">{t(modeMessages.network)}</p>
        {pending && <Approval activity={activity} request={pending} />}
        {activity.control.isError && <p role="alert">{t(m.failedAction)}</p>}
        <Link
          className="block rounded-lg bg-muted/50 p-2 hover:bg-muted"
          to={path}
          state={{ ...selection, turnOnly: true }}
        >
          <div className="flex justify-between gap-2">
            <strong>{t(m.turn)}</strong>
            <span className="truncate">{model}</span>
          </div>
          <div className="mt-1">
            {outside.up
              ? t(m.turnSent, { amount: byteLabel(outside.up) })
              : t(m.nextHop)}
          </div>
          {requests(current)
            .slice(0, 3)
            .map((e) => (
              <p key={e.id}>
                {t(m.via, {
                  source: t(label(e.kind)),
                  destination: t(label(e.boundary)),
                })}
              </p>
            ))}
          <div className="mt-2 font-medium">{t(m.view)} →</div>
        </Link>
        <Link className="block hover:underline" to={path} state={selection}>
          <div className="flex justify-between gap-2">
            {t(m.background)}
            <Transfer {...totals(background)} />
          </div>
          <div className="mt-2">{t(m.viewAll)} →</div>
        </Link>
      </div>
    </div>
  );
}
