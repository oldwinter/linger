import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";

import { replayMessages as m } from "./instant-replay.messages";
import { readCandidate, type Observation, type Run } from "./replay";

type InboxWindow = Window & {
  showDirectoryPicker?: (options: {
    mode: "readwrite";
  }) => Promise<FileSystemDirectoryHandle>;
};

export function LocalIntake({
  observation,
  onResult,
}: {
  observation: Observation;
  onResult: (run: Run | undefined) => void;
}) {
  const t = useT();
  const [status, setStatus] = useState<
    "idle" | "review" | "waiting" | "staged" | "unavailable" | "runnerFailed"
  >("idle");
  const [job, setJob] = useState<{
    folder: FileSystemDirectoryHandle;
    key: string;
  }>();
  const mounted = useRef(false);
  const busy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function submit() {
    if (busy.current) return;
    busy.current = true;
    try {
      const picker = (window as InboxWindow).showDirectoryPicker;
      if (!picker) {
        setStatus("unavailable");
        return;
      }
      const folder = await picker.call(window, { mode: "readwrite" });
      if (!mounted.current) return;
      const key = crypto.randomUUID();
      const file = await folder.getFileHandle(key + ".request.json", {
        create: true,
      });
      if (!mounted.current) return;
      const stream = await file.createWritable();
      try {
        // No finding prose, message binding, user identifiers or executable
        // commands from the input file are forwarded to the local operator.
        await stream.write(
          JSON.stringify({
            replay: {
              id: observation.id,
              input: { events: observation.events, expected: 1 },
            },
          }),
        );
        if (!mounted.current) {
          await stream.abort();
          return;
        }
        await stream.close();
      } catch (error) {
        await stream.abort().catch(() => undefined);
        throw error;
      }
      if (mounted.current) {
        onResult(undefined);
        setJob({ folder, key });
        setStatus("waiting");
      }
    } catch (error) {
      if (mounted.current)
        setStatus(
          error instanceof DOMException && error.name === "AbortError"
            ? "idle"
            : "unavailable",
        );
    } finally {
      busy.current = false;
    }
  }

  useEffect(() => {
    if (!job || status !== "waiting") return;
    let stopped = false;
    let timer: number | undefined;
    async function check(folder: FileSystemDirectoryHandle, key: string) {
      try {
        const handle = await folder.getFileHandle(key + ".result.json");
        const file = await handle.getFile();
        if (file.size > 32768) throw new Error("Oversized result");
        const result = readCandidate(
          JSON.parse(await file.text()),
          observation,
        );
        if (!stopped) {
          onResult(result);
          setStatus("staged");
        }
      } catch (error) {
        if (stopped) return;
        if (error instanceof DOMException && error.name === "NotFoundError") {
          timer = window.setTimeout(() => void check(folder, key), 2000);
        } else setStatus("runnerFailed");
      }
    }
    void check(job.folder, job.key);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [job, observation, onResult, status]);

  if (status === "review")
    return (
      <div className="flex flex-col gap-2">
        <p>{t(m.review)}</p>
        <p>{t(m.runnerHelp)}</p>
        <Button data-voice-risk="confirm" onClick={() => void submit()}>
          {t(m.submit)}
        </Button>
        <Button tone="ghost" onClick={() => setStatus("idle")}>
          {t(m.cancel)}
        </Button>
      </div>
    );
  return (
    <>
      {status !== "idle" ? <p role="status">{t(m[status])}</p> : null}
      {status !== "waiting" && status !== "staged" ? (
        <Button onClick={() => setStatus("review")}>{t(m.prepare)}</Button>
      ) : null}
      {status === "waiting" ? (
        <Button
          tone="ghost"
          onClick={() => {
            setJob(undefined);
            setStatus("idle");
          }}
        >
          {t(m.cancel)}
        </Button>
      ) : null}
    </>
  );
}
