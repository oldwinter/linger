import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";

import { eligible, type Action, type Batch, type Row } from "./batch";
import { batchMessages as m } from "./batch-rows.messages";
import { exportTable, parseTable, renderInputs } from "./table";

export function BatchResults({
  batch,
  active,
  changed,
  offline,
  refresh,
  run,
  pause,
  cancel,
  reset,
}: {
  batch: Batch;
  active: "running" | "pausing" | undefined;
  changed: boolean;
  offline: boolean;
  refresh: () => void;
  run: (action: Action) => void;
  pause: () => void;
  cancel: () => void;
  reset: (edit: boolean) => void;
}) {
  const t = useT();
  const [discard, setDiscard] = useState<"edit" | "clear">();
  const top = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    top.current?.scrollIntoView?.({ block: "start" });
  }, []);
  const table = parseTable(batch.source);
  if (typeof table === "string") return null;
  const inputs = renderInputs(table, batch.template);
  if (typeof inputs === "string") return null;
  const { rows } = batch;
  const count = (status: Row["status"]) =>
    rows.filter((row) => row.status === status).length;
  const failed = count("failed"),
    done = count("done"),
    unknown = count("uncertain");
  const retry = eligible(batch, "retry").length;
  const sample = !batch.confirmed && eligible(batch, "sample").length > 0;
  const remaining = eligible(batch, sample ? "sample" : "remaining").length;
  const confirm = !batch.confirmed && !sample && remaining > 0;
  const progress = t(m.progress, { done, total: rows.length, failed, unknown });
  function download() {
    if (typeof table === "string") return;
    const csv = exportTable(
      table,
      rows.map((row) => [
        t(m[row.status]),
        row.result ?? "",
        row.issue ? t(m[row.issue]) : "",
      ]),
      [t(m.status), t(m.result), t(m.issue)],
    );
    const url = URL.createObjectURL(
      new Blob([csv], { type: "text/csv;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "batch-results.csv";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div ref={top} className="grid min-w-0 scroll-mt-4 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
          {batch.model}
        </span>
        <Button size="compact" onClick={download} data-voice-risk="never">
          {t(m.export)}
        </Button>
      </div>
      <div className="grid gap-2">
        <p role="status" className="text-sm font-medium tabular-nums">
          {progress}
        </p>
        <progress
          className="h-1.5 w-full accent-primary"
          value={done + failed + unknown}
          max={rows.length}
          aria-label={progress}
        />
      </div>
      {changed ? (
        <p role="alert">{t(m.changed)}</p>
      ) : offline ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          {t(m.offline)}
          <Button size="compact" onClick={refresh}>
            {t(m.refresh)}
          </Button>
        </div>
      ) : null}
      {unknown > 0 ? (
        <p role="alert" className="text-app-muted">
          {t(m.unknownHint)}
        </p>
      ) : null}
      {confirm && !active ? (
        <p className="text-app-muted">{t(m.sampleReady)}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {active ? (
          <Button disabled={active === "pausing"} onClick={pause}>
            {t(active === "pausing" ? m.pausing : m.pause)}
          </Button>
        ) : (
          <>
            {remaining > 0 ? (
              <Button
                tone="primary"
                disabled={offline || changed}
                data-voice-risk="never"
                onClick={() => run(sample ? "sample" : "remaining")}
              >
                {t(confirm ? m.confirm : m.resume, { count: remaining })}
              </Button>
            ) : null}
            {retry > 0 ? (
              <Button
                disabled={offline || changed}
                data-voice-risk="never"
                onClick={() => run("retry")}
              >
                {t(m.retry, { count: retry })}
              </Button>
            ) : null}
          </>
        )}
        {active || remaining > 0 ? (
          <Button tone="danger" onClick={cancel} data-voice-risk="never">
            {t(m.cancel)}
          </Button>
        ) : null}
      </div>
      <div className="overflow-hidden rounded-xl border border-border">
        <div className="hidden grid-cols-[6rem_1fr_1fr] gap-3 border-b border-border bg-app-surface-soft px-3 py-2 text-xs font-medium text-app-muted sm:grid">
          <span>{t(m.status)}</span>
          <span>{t(m.input)}</span>
          <span>{t(m.result)}</span>
        </div>
        <ol className="divide-y divide-border">
          {rows.map((row, i) => (
            <li
              key={i}
              className="grid min-w-0 gap-2 px-3 py-3 [overflow-wrap:anywhere] sm:grid-cols-[6rem_1fr_1fr] sm:gap-3"
            >
              <div className="flex items-baseline gap-2 text-xs font-medium">
                <span className="text-app-muted">{i + 1}</span>
                <span
                  className={
                    row.status === "failed"
                      ? "text-app-danger"
                      : "text-foreground"
                  }
                >
                  {t(m[row.status])}
                </span>
              </div>
              <div className="min-w-0 whitespace-pre-wrap text-app-muted">
                {inputs[i]}
              </div>
              <div className="min-w-0 whitespace-pre-wrap font-medium">
                {row.result}
                {row.issue ? (
                  <p className="text-app-danger">{t(m[row.issue])}</p>
                ) : null}
                {row.status === "failed" && row.attempts >= 3 ? (
                  <p>{t(m.exhausted)}</p>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      </div>
      <p className="text-xs text-app-muted">{t(m.local)}</p>
      {!active ? (
        <div className="flex flex-wrap items-center gap-2">
          {discard ? (
            <>
              <p role="alert">{t(m.discard)}</p>
              <Button onClick={() => setDiscard(undefined)}>{t(m.back)}</Button>
              <Button
                tone="danger"
                data-voice-risk="never"
                onClick={() => reset(discard === "edit")}
              >
                {t(m.remove)}
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => setDiscard("edit")}>{t(m.edit)}</Button>
              <Button tone="ghost" onClick={() => setDiscard("clear")}>
                {t(m.clear)}
              </Button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
