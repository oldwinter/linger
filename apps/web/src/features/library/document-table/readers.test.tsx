import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import { inspectOfficePreviewFileContents } from "@/features/rooms/files/office-preview-guard";
import type { OfficePreviewPreflightRequest } from "@/features/rooms/files/office-preview-protocol";
import { readDocx } from "./read-docx";
import { readPdf } from "./read-pdf";

const pdf = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: pdf.getDocument,
}));

describe("local document readers", () => {
  it("reads PDF text runs only from bytes and releases the task", async () => {
    const destroy = vi.fn(async () => {});
    const buffer = new ArrayBuffer(10);
    pdf.getDocument.mockReturnValueOnce({
      destroy,
      promise: Promise.resolve({
        numPages: 2,
        getPage: async (page: number) => ({
          getTextContent: async () => ({
            items: [
              { str: "Total: " },
              { str: String(page), hasEOL: true },
              { type: "mark" },
              { str: "Notes" },
            ],
          }),
          cleanup: vi.fn(),
        }),
      }),
    });
    await expect(
      readPdf(buffer, new AbortController().signal),
    ).resolves.toEqual(["Total: 1\nNotes", "Total: 2\nNotes"]);
    const options = pdf.getDocument.mock.calls[0]![0];
    expect(options.data.buffer).toBe(buffer);
    expect(options).toMatchObject({
      useWorkerFetch: false,
      disableFontFace: true,
    });
    expect(options).not.toHaveProperty("url");
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("terminates a pending DOCX preflight on cancellation", async () => {
    const terminate = vi.fn();
    vi.stubGlobal(
      "Worker",
      class {
        terminate = terminate;
        postMessage() {}
      },
    );
    const controller = new AbortController();
    const pending = readDocx(
      new ArrayBuffer(8),
      new File([], "quote.docx"),
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(terminate).toHaveBeenCalledOnce();
  });

  it("reads checked Word runs and two-cell rows, ignoring instructions and rejecting DTDs", async () => {
    const file = new File([], "sample.docx");
    vi.stubGlobal(
      "Worker",
      class {
        onmessage?: (event: {
          data: { kind: string; buffer: ArrayBuffer };
        }) => void;
        onerror?: () => void;
        postMessage(request: OfficePreviewPreflightRequest) {
          void inspectOfficePreviewFileContents(request).then(
            () =>
              this.onmessage?.({
                data: { kind: "passed", buffer: request.buffer },
              }),
            () => this.onerror?.(),
          );
        }
        terminate() {}
      },
    );
    const archive = new JSZip();
    archive.file("[Content_Types].xml", "<Types/>");
    const xml =
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      "<w:p><w:r><w:instrText>ignore this field</w:instrText><w:t>Sup</w:t><w:t>plier: Iris</w:t></w:r></w:p>" +
      "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>95</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>";
    async function read(body: string) {
      archive.file("word/document.xml", body);
      return readDocx(
        await archive.generateAsync({
          type: "arraybuffer",
          compression: "DEFLATE",
        }),
        file,
        new AbortController().signal,
      );
    }
    await expect(read(xml)).resolves.toBe("Supplier: Iris\n\tTotal\t95");
    await expect(read("<!DOCTYPE document>" + xml)).rejects.toThrow(
      "unreadable",
    );
  });
});
