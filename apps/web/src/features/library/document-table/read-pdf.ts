import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { maxCharacters, ReadError } from "./extraction";

export async function readPdf(buffer: ArrayBuffer, signal: AbortSignal) {
  signal.throwIfAborted();
  GlobalWorkerOptions.workerSrc = workerUrl;
  const task = getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    stopAtErrors: true,
    disableFontFace: true,
    useWasm: false,
  });
  const destroy = () => void task.destroy().catch(() => undefined);
  signal.addEventListener("abort", destroy, { once: true });
  try {
    const doc = await task.promise;
    if (doc.numPages > 100) throw new ReadError("tooLarge");
    const pages: string[] = [];
    let length = 0;
    for (let index = 1; index <= doc.numPages; index++) {
      signal.throwIfAborted();
      const page = await doc.getPage(index);
      const content = await page.getTextContent();
      const runs: string[] = [];
      for (const item of content.items) {
        if (!("str" in item)) continue;
        length += item.str.length + Number(item.hasEOL);
        if (length > maxCharacters) throw new ReadError("tooLarge");
        runs.push(item.str);
        if (item.hasEOL) runs.push("\n");
      }
      pages.push(runs.join(""));
      page.cleanup();
    }
    return pages;
  } finally {
    signal.removeEventListener("abort", destroy);
    if (!signal.aborted) destroy();
  }
}
