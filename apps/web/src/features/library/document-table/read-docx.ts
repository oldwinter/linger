import JSZip from "jszip";
import { takeOfficePreviewPreflightWorker } from "@/features/rooms/files/office-preview-preflight-cache";
import type { OfficePreviewPreflightResponse } from "@/features/rooms/files/office-preview-protocol";
import { ReadError } from "./extraction";

// Reuse the preview worker's structural checks and actual expansion limits.
// Terminate it even on success so a private batch never retains an idle worker.
async function checkedBuffer(
  buffer: ArrayBuffer,
  file: File,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const worker = takeOfficePreviewPreflightWorker();
  const listeners = new AbortController();
  try {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
        signal: listeners.signal,
      });
      worker.onmessage = ({
        data,
      }: MessageEvent<OfficePreviewPreflightResponse>) => {
        if (data.kind === "passed") resolve(data.buffer);
        else
          reject(
            new ReadError(
              data.code === "limit-exceeded" ? "tooLarge" : "unreadable",
            ),
          );
      };
      worker.onerror = () => reject(new ReadError("unreadable"));
      worker.postMessage(
        {
          buffer,
          filename: file.name,
          mediaType: file.type,
          requestId: "docx",
        },
        [buffer],
      );
    });
  } finally {
    listeners.abort();
    worker.terminate();
  }
}

export async function readDocx(
  buffer: ArrayBuffer,
  file: File,
  signal: AbortSignal,
) {
  const zip = await JSZip.loadAsync(await checkedBuffer(buffer, file, signal));
  signal.throwIfAborted();
  const xml = await zip.file("word/document.xml")?.async("string");
  signal.throwIfAborted();
  if (!xml || /<!DOCTYPE/iu.test(xml)) throw new ReadError("unreadable");
  if (xml.length > 2_000_000) throw new ReadError("tooLarge");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const ns = doc.documentElement.namespaceURI;
  if (
    (ns !== "http://schemas.openxmlformats.org/wordprocessingml/2006/main" &&
      ns !== "http://purl.oclc.org/ooxml/wordprocessingml/main") ||
    doc.documentElement.localName !== "document" ||
    doc.querySelector("parsererror")
  ) {
    throw new ReadError("unreadable");
  }
  // Read Word text runs only. Never resolve relationships, render embedded
  // content or evaluate field codes. A table row is one tab-separated line.
  const runs: string[] = [];
  for (const node of doc.getElementsByTagNameNS(ns, "*")) {
    switch (node.localName) {
      case "p":
        if (node.parentElement?.localName !== "tc") runs.push("\n");
        break;
      case "tr":
      case "br":
        runs.push("\n");
        break;
      case "tc":
      case "tab":
        runs.push("\t");
        break;
      case "t":
        if (node.childElementCount) throw new ReadError("unreadable");
        runs.push(node.textContent ?? "");
    }
  }
  return runs.join("").trim();
}
