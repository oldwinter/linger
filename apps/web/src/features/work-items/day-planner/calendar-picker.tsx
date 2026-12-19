import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import * as connectedApps from "@/features/apps/connected-apps-queries";
import { activeExternalConnections } from "@/features/apps/connection-state";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { dayPlannerMessages as m } from "./day-planner.messages";

export type Source =
  | { kind: "hours" }
  | { kind: "file"; file: File }
  | { kind: "google"; id: string };

export function CalendarPicker({
  source,
  change,
}: {
  source: Source;
  change: (source: Source) => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const { client } = useTeamHubRuntime();
  const connections = useQuery({
    ...connectedApps.externalConnectionsQueryOptions(client),
    enabled: source.kind === "google",
  });
  const calendars = activeExternalConnections(
    connections.data?.connections ?? [],
  ).filter((item) => item.provider === "google_calendar");
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold text-app-ink">{t(m.calendar)}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="hidden"
          type="file"
          accept=".ics,text/calendar"
          ref={input}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) change({ kind: "file", file });
            event.target.value = "";
          }}
        />
        <Button size="compact" onClick={() => input.current?.click()}>
          {t(source.kind === "file" ? m.replace : m.file)}
        </Button>
        {source.kind !== "google" ? (
          <Button
            size="compact"
            onClick={() => change({ kind: "google", id: "" })}
          >
            {t(m.google)}
          </Button>
        ) : null}
        {source.kind !== "hours" ? (
          <Button
            data-voice-risk="never"
            size="compact"
            tone="ghost"
            onClick={() => change({ kind: "hours" })}
          >
            {t(m.clear)}
          </Button>
        ) : null}
      </div>
      {source.kind === "hours" ? (
        <p className="text-app-muted">{t(m.local)}</p>
      ) : null}
      {source.kind === "file" ? (
        <p className="text-app-muted [overflow-wrap:anywhere]">
          {source.file.name}
        </p>
      ) : null}
      {source.kind === "google" ? (
        connections.isPending ? (
          <p role="status">{t(m.pending)}</p>
        ) : connections.isError ? (
          <p role="alert">{t(m.calendarError)}</p>
        ) : !calendars.length ? (
          <p role="status">{t(m.noGoogle)}</p>
        ) : (
          <>
            <p className="text-app-muted">{t(m.primary)}</p>
            {calendars.map((item, index) => (
              <label
                key={item.id}
                className="flex items-center gap-2 [overflow-wrap:anywhere]"
              >
                <input
                  type="radio"
                  name="calendar"
                  checked={source.id === item.id}
                  onChange={() => change({ kind: "google", id: item.id })}
                />
                {item.identity_label || t(m.google)} · {index + 1}
              </label>
            ))}
          </>
        )
      ) : null}
    </section>
  );
}
