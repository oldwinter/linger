import { useEffect, useRef, useState } from "react";

import { Button, buttonClassName } from "@/components/ui/button";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { LocalIntake } from "./local-intake";
import { replayMessages as m } from "./instant-replay.messages";
import { replayEntryMessages } from "./replay-entry.messages";
import {
  readCandidate,
  readObservation,
  type Observation,
  type ReplayAnchor,
  type Run,
} from "./replay";

function LocalFile({
  label,
  onFile,
}: {
  label: string;
  onFile: (file: File) => void;
}) {
  return (
    <label
      className={buttonClassName({
        className: "cursor-pointer focus-within:ring-2 focus-within:ring-ring",
      })}
    >
      {label}
      <input
        className="sr-only"
        type="file"
        accept=".json,application/json"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onFile(file);
        }}
      />
    </label>
  );
}

function Lane({
  run,
  index,
  candidate = false,
}: {
  run?: Run;
  index: number;
  candidate?: boolean;
}) {
  const t = useT();
  const count = run?.counts[index] ?? 0;
  const last = run?.counts.at(-1);
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-xl bg-muted p-3">
      <strong>{t(candidate ? m.candidate : m.baseline)}</strong>
      {run ? (
        <>
          <div className="flex min-h-12 flex-wrap items-center gap-1">
            {Array.from({ length: count }, (_, i) => (
              <span
                key={i}
                className="rounded-lg border border-border bg-background px-3 py-2 tabular-nums"
                aria-hidden
              >
                #{i + 1}
              </span>
            ))}
          </div>
          <span className="font-medium tabular-nums">
            {t(m.rows, { count })}
          </span>
          <span>
            {t(
              candidate
                ? last === 1
                  ? m.passes
                  : m.fails
                : last === 0
                  ? m.missing
                  : last === 1
                    ? m.single
                    : m.multiple,
            )}
          </span>
          <span className="break-all text-muted-foreground">
            {t(m.imported, {
              version: run.version,
              time: new Date(run.executed).toLocaleString(formatLocale()),
            })}
          </span>
          <code className="break-all text-muted-foreground">{run.source}</code>
        </>
      ) : (
        <span className="text-muted-foreground">{t(m.pending)}</span>
      )}
    </div>
  );
}

function Player({
  observation,
  candidate,
}: {
  observation: Observation;
  candidate?: Run;
}) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const { events, baseline } = observation;
  const frame = events[index]!;
  const status = events[1]!.kind;
  const end = events.length - 1;
  function seek(to: number) {
    setPlaying(false);
    setIndex(to);
  }
  useEffect(() => {
    if (!playing || index >= end) return;
    const timer = window.setTimeout(
      () => {
        setIndex(index + 1);
        if (index + 1 === end) setPlaying(false);
      },
      Math.min(2000, Math.max(450, events[index + 1]!.ms - events[index]!.ms)),
    );
    return () => window.clearTimeout(timer);
  }, [events, index, playing, end]);
  return (
    <>
      {baseline.version.startsWith("fixture-") ? (
        <strong>{t(m.controlled)}</strong>
      ) : null}
      <span>{t(m.expect)}</span>
      {events[0]?.kind === "accepted" ? (
        <strong>{t(m.control)}</strong>
      ) : status !== "send" && status !== "seen" ? (
        <strong>{t(m[status])}</strong>
      ) : null}
      <p>{t(events.length === 3 ? m.noInput : m.projection)}</p>
      <div className="grid grid-cols-2 gap-2">
        <Lane run={baseline} index={index} />
        <Lane run={candidate} index={index} candidate />
      </div>
      <div
        className="flex flex-wrap justify-between gap-1 tabular-nums"
        aria-live="polite"
      >
        <strong>
          {frame.kind === "seen"
            ? t(m.seen, { ref: frame.ref })
            : t(m[frame.kind])}
        </strong>
        <span>
          {t(m.position, {
            index: index + 1,
            total: events.length,
            ms: frame.ms,
          })}
        </span>
      </div>
      <input
        type="range"
        className="h-9 w-full cursor-pointer accent-foreground"
        min={0}
        max={end}
        step={1}
        value={index}
        aria-label={t(m.seek)}
        onChange={(event) => seek(event.currentTarget.valueAsNumber)}
      />
      <div className="flex flex-wrap gap-1">
        <Button disabled={!index} onClick={() => seek(index - 1)}>
          {t(m.previous)}
        </Button>
        <Button
          tone="primary"
          onClick={() => {
            if (index === end) setIndex(0);
            setPlaying(!playing);
          }}
        >
          {t(playing ? m.pause : m.play)}
        </Button>
        <Button disabled={index === end} onClick={() => seek(index + 1)}>
          {t(m.next)}
        </Button>
      </div>
    </>
  );
}

export function ReplayPanel({
  scope,
  onClose,
}: {
  scope: ReplayAnchor;
  onClose: () => void;
}) {
  const t = useT();
  const [observation, setObservation] = useState<Observation>();
  const [candidate, setCandidate] = useState<Run>();
  const [error, setError] = useState<"invalidCase" | "invalidRun">();
  const revision = useRef(0);
  const [manual, setManual] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(onClose, 300_000);
    return () => {
      revision.current = -1;
      window.clearTimeout(timer);
    };
  }, [onClose]);
  async function load(file: File) {
    const token = ++revision.current;
    if (observation) setManual(true);
    setError(undefined);
    setCandidate(undefined);
    try {
      if (file.size > 32_768) throw new Error("Oversized replay");
      const raw: unknown = JSON.parse(await file.text());
      if (observation) {
        const run = readCandidate(raw, observation);
        if (revision.current === token) setCandidate(run);
      } else {
        const result = await readObservation(raw, scope);
        if (revision.current === token) setObservation(result);
      }
    } catch {
      if (revision.current === token) {
        setManual(false);
        setError(observation ? "invalidRun" : "invalidCase");
      }
    }
  }
  return (
    <section
      aria-label={t(replayEntryMessages.title)}
      className="my-2 flex w-full max-w-xl flex-col gap-2 rounded-2xl border border-border bg-card p-3 text-left text-xs leading-5 text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <strong>{t(replayEntryMessages.title)}</strong>
        <Button tone="ghost" data-voice-close onClick={onClose}>
          {t(m.close)}
        </Button>
      </div>
      {observation ? (
        <Player
          key={candidate?.executed}
          observation={observation}
          candidate={candidate}
        />
      ) : (
        <p>{t(m.hint)}</p>
      )}
      {error ? <p role="alert">{t(m[error])}</p> : null}
      {observation &&
      !manual &&
      !observation.baseline.version.startsWith("fixture-") ? (
        <LocalIntake observation={observation} onResult={setCandidate} />
      ) : null}
      <LocalFile
        label={t(observation ? m.receiptFile : m.caseFile)}
        onFile={(file) => void load(file)}
      />
    </section>
  );
}
