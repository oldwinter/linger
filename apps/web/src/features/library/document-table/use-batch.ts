import { useEffect, useRef, useState } from "react";
import {
  type Cell,
  type Evidence,
  type Field,
  ReadError,
  type Result,
} from "./extraction";
import { fileProblem, readDocument } from "./read-document";

export interface Row {
  file: File;
  result?: Result;
  error?: ReadError["code"];
}

function refresh(previous: Result | undefined, next: Result) {
  if (!previous || !previous.cells.some((cell) => cell.correction)) return next;
  // Never carry a correction over to different text or silently replace it.
  if (
    previous.lines.length !== next.lines.length ||
    next.lines.some(({ page, line, text }, i) => {
      const old = previous.lines[i]!;
      return old.page !== page || old.line !== line || old.text !== text;
    })
  )
    throw new ReadError("unreadable");
  // Identical input and schema give the same matches. Retaining the original
  // lines also preserves the exact selections in the source picker.
  return previous;
}

export function useBatch(fields: Field[]) {
  const [rows, setRows] = useState<Row[]>([]);
  const [active, setActive] = useState<number>();
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);

  function update(index: number, row: Row) {
    setRows((current) => current.map((item, i) => (i === index ? row : item)));
  }

  async function processRows(batch: Row[], retry?: number) {
    if (run.current) return;
    const controller = new AbortController();
    run.current = controller;
    for (const [index, row] of batch.entries()) {
      if (retry === undefined ? row.result || row.error : index !== retry)
        continue;
      setActive(index);
      try {
        const result = await readDocument(row.file, fields, controller.signal);
        if (controller.signal.aborted) return;
        update(index, { file: row.file, result: refresh(row.result, result) });
      } catch (error) {
        if (controller.signal.aborted) return;
        update(index, {
          ...row,
          error: error instanceof ReadError ? error.code : "unreadable",
        });
      }
    }
    run.current = null;
    setActive(undefined);
  }

  function cancel() {
    run.current?.abort();
    run.current = null;
    setActive(undefined);
  }

  function start(files: File[]) {
    const batch: Row[] = files.map((file) => ({
      file,
      error: fileProblem(file),
    }));
    setRows(batch);
    void processRows(batch);
  }

  function correct(index: number, column: number, correction?: Evidence) {
    const row = rows[index]!;
    if (!row.result) return;
    const cells = row.result.cells.map(
      (cell, i): Cell => (i === column ? { ...cell, correction } : cell),
    );
    update(index, { ...row, result: { ...row.result, cells } });
  }

  return {
    rows,
    active,
    start,
    cancel,
    correct,
    clear: () => {
      cancel();
      setRows([]);
    },
    resume: () => void processRows(rows),
    retry: (index: number) => void processRows(rows, index),
  };
}
