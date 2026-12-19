import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import workerUrl from "./ics.worker.ts?worker&url";
import { instant, type Interval, type WorkDay } from "./schedule";

export function fileBusy(file: File, date: string, signal: AbortSignal) {
  return new Promise<Interval[]>((resolve, reject) => {
    if (signal.aborted || file.size > 2 * 1024 * 1024 || !file.size)
      throw new Error("Invalid file size");
    const worker = new Worker(workerUrl, { type: "module" });
    const timer = window.setTimeout(cancel, 8000);
    function cleanup() {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      worker.terminate();
    }
    function cancel() {
      cleanup();
      reject(new Error("Calendar unavailable"));
    }
    worker.onmessage = ({ data }: MessageEvent<Interval[] | null>) => {
      if (!data) return cancel();
      cleanup();
      resolve(data);
    };
    worker.onerror = cancel;
    signal.addEventListener("abort", cancel, { once: true });
    worker.postMessage({
      file,
      date,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  });
}

export async function googleBusy(
  client: TeamHubClient,
  connectionId: string,
  day: WorkDay,
  signal: AbortSignal,
) {
  const data = await teamHubData(
    client.api.GET(
      "/v0/external-connections/{externalConnectionId}/google-calendar/busy-times",
      {
        params: {
          path: { externalConnectionId: connectionId },
          query: {
            start: new Date(instant(day.date, day.from)).toISOString(),
            end: new Date(instant(day.date, day.until)).toISOString(),
          },
        },
        signal,
      },
    ),
  );
  return data.busy.map((interval) => {
    const start = Date.parse(interval.start),
      end = Date.parse(interval.end);
    if (!(start < end)) throw new Error("Invalid availability");
    return { start, end };
  });
}
