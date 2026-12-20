import { extract, type Field, ReadError, type Result } from "./extraction";

export function fileProblem(file: File) {
  if (!/\.(?:txt|md|markdown|pdf|docx)$/iu.test(file.name))
    return "unsupported";
  if (file.size > 10 * 1024 * 1024) return "tooLarge";
  if (!file.size) return "noText";
}

async function read(file: File, fields: Field[], signal: AbortSignal) {
  const problem = fileProblem(file);
  if (problem) throw new ReadError(problem);
  signal.throwIfAborted();
  const buffer = await file.arrayBuffer();
  signal.throwIfAborted();
  if (/\.pdf$/iu.test(file.name)) {
    const { readPdf } = await import("./read-pdf");
    return extract(await readPdf(buffer, signal), fields, true);
  }
  if (/\.docx$/iu.test(file.name)) {
    const { readDocx } = await import("./read-docx");
    return extract([await readDocx(buffer, file, signal)], fields);
  }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  if (raw.includes("\0")) throw new ReadError("unreadable");
  return extract([raw], fields);
}

export async function readDocument(
  file: File,
  fields: Field[],
  batch: AbortSignal,
): Promise<Result> {
  const timer = new AbortController();
  const signal = AbortSignal.any([batch, timer.signal]);
  const timeout = window.setTimeout(() => timer.abort(), 30_000);
  try {
    return await new Promise<Result>((resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new ReadError("unreadable")),
        { once: true },
      );
      void read(file, fields, signal).then(resolve, reject);
    });
  } finally {
    window.clearTimeout(timeout);
  }
}
