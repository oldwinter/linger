import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import { CellReview } from "./cell-review";
import { tableMessages as m } from "./document-table.messages";
import { fieldLabel, selectedValue, type Field } from "./extraction";
import { location } from "./export";
import type { useBatch } from "./use-batch";

export function ReviewTable({
  batch,
  fields,
}: {
  batch: ReturnType<typeof useBatch>;
  fields: Field[];
}) {
  const t = useT();
  const [editing, setEditing] = useState<{ index: number; column: number }>();
  const selected = editing && batch.rows[editing.index];
  const done = batch.rows.filter((row) => row.result || row.error).length;
  return (
    <section className="space-y-3">
      <p role="status" className="font-medium">
        {t(m.progress, { done, total: batch.rows.length })}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(m.reviewHint)}
      </p>
      <div className="max-h-[55vh] overflow-auto rounded-lg border border-border">
        <table
          className="w-full border-separate border-spacing-0 text-left text-sm max-sm:block"
          aria-label={t(m.table)}
        >
          <thead className="sticky top-0 z-10 bg-secondary max-sm:sr-only">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">
                {t(m.file)}
              </th>
              {fields.map((field, i) => (
                <th
                  key={i}
                  scope="col"
                  className="min-w-36 px-3 py-2 font-medium wrap-anywhere"
                >
                  {fieldLabel(field)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="max-sm:block">
            {batch.rows.map(({ file, error, result }, index) => (
              <tr key={index} className="max-sm:grid max-sm:grid-cols-1">
                <th
                  scope="row"
                  className="min-w-32 border-t border-border p-3 align-top font-medium max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:justify-between max-sm:gap-2 max-sm:bg-secondary sm:w-44"
                >
                  <div className="flex min-w-0 gap-1.5 sm:mb-1">
                    <span className="text-muted-foreground">{index + 1}</span>
                    <bdi className="wrap-anywhere">{file.name}</bdi>
                  </div>
                  {error && result && (
                    <p role="alert" className="text-xs text-destructive">
                      {t(m.retryFailed)}
                    </p>
                  )}
                  {batch.active === index ? (
                    <span className="text-xs">{t(m.reading)}</span>
                  ) : (
                    (result || error === "unreadable") && (
                      <Button
                        className="-ml-2"
                        tone="ghost"
                        size="compact"
                        data-voice-risk="never"
                        disabled={batch.active !== undefined}
                        aria-label={t(m.retry, { index: index + 1 })}
                        onClick={() => batch.retry(index)}
                      >
                        {t(m.retryShort)}
                      </Button>
                    )
                  )}
                </th>
                {result ? (
                  result.cells.map((cell, column) => {
                    const picked = selectedValue(cell);
                    const state = t(
                      cell.correction ? m.corrected : m[cell.state],
                    );
                    return (
                      <td
                        className="border-t border-border align-top"
                        key={column}
                      >
                        <button
                          type="button"
                          aria-label={t(m.inspect, {
                            row: index + 1,
                            column: column + 1,
                            state,
                          })}
                          data-voice-risk="never"
                          disabled={batch.active !== undefined}
                          className="flex w-full flex-col items-start gap-1 p-3 sm:min-h-20 text-left hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                          onClick={() => setEditing({ index, column })}
                        >
                          <span className="text-xs text-muted-foreground wrap-anywhere sm:hidden">
                            {fieldLabel(fields[column]!)}
                          </span>
                          {picked ? (
                            <>
                              <bdi className="line-clamp-2 max-w-60 wrap-anywhere">
                                {picked.value}
                              </bdi>
                              <span className="text-xs text-muted-foreground">
                                {location(t, picked.source)}
                              </span>
                              {cell.correction && (
                                <span className="text-xs font-medium">
                                  {state}
                                </span>
                              )}
                            </>
                          ) : (
                            <span
                              className={
                                cell.state === "missing"
                                  ? "text-muted-foreground"
                                  : "font-medium text-destructive"
                              }
                            >
                              {state}
                            </span>
                          )}
                        </button>
                      </td>
                    );
                  })
                ) : (
                  <td
                    className="border-t border-border p-3 text-muted-foreground"
                    colSpan={fields.length}
                  >
                    {error
                      ? t(m[error])
                      : batch.active !== index && t(m.queued)}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && selected?.result && (
        <CellReview
          cell={selected.result.cells[editing.column]!}
          field={fields[editing.column]!}
          file={selected.file.name}
          lines={selected.result.lines}
          onClose={() => setEditing(undefined)}
          onApply={(correction) => {
            batch.correct(editing.index, editing.column, correction);
            setEditing(undefined);
          }}
        />
      )}
    </section>
  );
}
