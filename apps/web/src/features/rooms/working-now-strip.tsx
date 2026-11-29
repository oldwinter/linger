import { Link } from "react-router";

import { useT } from "@/i18n/use-translation";

import { roomListMessages as m } from "./room-list.messages";
import {
  type FinishedRun,
  type WorkingNowRoom,
  type WorkingPhase,
} from "./working-now";

/** Rooms whose agents are working, and a reply from a run you started that finished while you were elsewhere. */
export function WorkingNowStrip({
  finished = [],
  onNavigate,
  rooms,
  tenantId,
}: {
  finished?: readonly FinishedRun[];
  onNavigate: () => void;
  rooms: readonly WorkingNowRoom[];
  tenantId: string;
}) {
  const t = useT();
  if (rooms.length === 0 && finished.length === 0) return null;
  const replies = (
    <FinishedReplies
      finished={finished}
      onNavigate={onNavigate}
      tenantId={tenantId}
    />
  );
  if (rooms.length === 0) return replies;
  const phaseLabel = (phase: WorkingPhase) =>
    t(
      phase === "on-your-message"
        ? m.workingPhaseOnYourMessage
        : phase === "replying"
          ? m.workingPhaseReplying
          : m.workingPhaseWorking,
    );
  return (
    <section aria-label={t(m.workingNow)} className="flex flex-col gap-1">
      <h2 className="px-1 text-xs font-medium text-app-muted">
        {t(m.workingNow)}
      </h2>
      <ul className="flex flex-col gap-1">
        {rooms.map((room) => {
          const label = phaseLabel(room.phase);
          return (
            <li key={room.id}>
              <Link
                aria-label={`${room.name}, ${label}`}
                className="block rounded-lg bg-app-hover px-2.5 py-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={onNavigate}
                to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.id)}/chat`}
              >
                <span className="flex min-w-0 items-baseline justify-between gap-2">
                  <span className="truncate text-sm text-foreground">
                    {room.name}
                  </span>
                  <span className="shrink-0 text-xs text-app-muted">
                    {label}
                  </span>
                </span>
                {room.preview ? (
                  <span className="mt-0.5 block truncate text-xs text-app-muted">
                    {room.preview}
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
      {replies}
    </section>
  );
}

function FinishedReplies({
  finished,
  onNavigate,
  tenantId,
}: {
  finished: readonly FinishedRun[];
  onNavigate: () => void;
  tenantId: string;
}) {
  const t = useT();
  if (finished.length === 0) return null;
  return (
    <ul aria-label={t(m.workingReplies)} className="flex flex-col gap-1">
      {finished.map((run) => (
        <li key={run.roomId}>
          <Link
            aria-label={`${run.name}, ${run.reply}`}
            className="block rounded-lg bg-app-hover px-2.5 py-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(run.roomId)}/chat`}
          >
            <span className="block truncate text-sm text-foreground">
              {run.name}
            </span>
            <span className="mt-0.5 block truncate text-xs text-app-muted">
              {run.reply}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
