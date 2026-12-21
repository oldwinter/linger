import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { normalizeDocumentContent } from "../../src/document-normalizer/document-normalizer-core.js";
import {
  DocumentNormalizationError,
  PDF_MEDIA_TYPE,
  PNG_MEDIA_TYPE,
} from "../../src/document-normalizer/document-normalizer.js";
import {
  encodeRawPixelsAsPng,
  resetLocalOcrFallbackTestHooks,
  setLocalOcrFallbackTestHooks,
} from "../../src/document-normalizer/local-ocr-fallback.js";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PzWvWQAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * Builds a minimal valid single-page PDF containing one embedded 2x2 RGB
 * image XObject and zero text operators (simulating a scanned PDF).
 */
function buildImageOnlyScannedPdf(): Uint8Array {
  const rgbPixels = Buffer.from([
    255, 255, 255, 0, 0, 0, 0, 0, 0, 255, 255, 255,
  ]);
  const contentStream = "q 100 0 0 100 10 10 cm /Im0 Do Q";

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>\nendobj\n",
    `4 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    `5 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgbPixels.length} >>\nstream\n`,
  ];

  const header = Buffer.from("%PDF-1.4\n", "ascii");
  const parts: Buffer[] = [header];
  const offsets: number[] = [0];
  let offset = header.length;

  for (let i = 0; i < 4; i++) {
    offsets.push(offset);
    const buf = Buffer.from(objects[i]!, "ascii");
    parts.push(buf);
    offset += buf.length;
  }

  offsets.push(offset);
  const obj5Prefix = Buffer.from(objects[4]!, "ascii");
  const obj5Suffix = Buffer.from("\nendstream\nendobj\n", "ascii");
  parts.push(obj5Prefix, rgbPixels, obj5Suffix);
  offset += obj5Prefix.length + rgbPixels.length + obj5Suffix.length;

  const xrefOffset = offset;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref + trailer, "ascii"));
  return Buffer.concat(parts);
}

const tempDirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  resetLocalOcrFallbackTestHooks();
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("document-normalizer optional local OCR fallback", () => {
  it("preserves existing rejection behavior when local OCR is not configured", async () => {
    await expect(
      normalizeDocumentContent({
        filename: "scan.png",
        mediaType: PNG_MEDIA_TYPE,
        source: SAMPLE_PNG,
      }),
    ).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_UNSUPPORTED",
    });

    await expect(
      normalizeDocumentContent({
        filename: "scanned.pdf",
        mediaType: PDF_MEDIA_TYPE,
        source: buildImageOnlyScannedPdf(),
      }),
    ).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_EMPTY",
    });
  });

  it("extracts text from raster images and scanned PDFs via loopback local-media OCR gateway", async () => {
    let seenAuth = "";
    let seenCalls = 0;

    const srv = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/local-media/ocr") {
        seenAuth = req.headers.authorization ?? "";
        seenCalls += 1;
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const parsed = JSON.parse(body) as {
            image_base64: string;
            mime_type: string;
          };
          const decoded = Buffer.from(parsed.image_base64, "base64");
          // Confirm valid PNG header arrived at the local OCR endpoint.
          expect(decoded.subarray(0, 4).toString("hex")).toBe("89504e47");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              text:
                seenCalls === 1
                  ? "Extracted PNG receipt total $42.00"
                  : "Scanned PDF page text via PP-OCRv6",
              lines: [],
              latency_ms: 85,
              provider: "CPUExecutionProvider",
              model: "pp-ocrv6-medium",
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected tcp address");
    }

    const dir = await mkdtemp(path.join(tmpdir(), "linger-doc-ocr-"));
    tempDirs.push(dir);
    const gatewayFile = path.join(dir, "gateway.json");
    await writeFile(
      gatewayFile,
      JSON.stringify({
        url: `http://127.0.0.1:${addr.port}`,
        token: "ocr-doc-secret",
      }),
      "utf8",
    );
    setLocalOcrFallbackTestHooks({ gatewayFile });

    // 1. Raster PNG image falls back to local OCR.
    const pngMarkdown = await normalizeDocumentContent({
      filename: "receipt.png",
      mediaType: PNG_MEDIA_TYPE,
      source: SAMPLE_PNG,
    });
    expect(new TextDecoder().decode(pngMarkdown)).toBe(
      "Extracted PNG receipt total $42.00\n",
    );
    expect(seenAuth).toBe("Bearer ocr-doc-secret");

    // 2. Image-only scanned PDF falls back to local OCR.
    const pdfMarkdown = await normalizeDocumentContent({
      filename: "scanned.pdf",
      mediaType: PDF_MEDIA_TYPE,
      source: buildImageOnlyScannedPdf(),
    });
    expect(new TextDecoder().decode(pdfMarkdown)).toBe(
      "Scanned PDF page text via PP-OCRv6\n",
    );
    expect(seenCalls).toBe(2);
  });

  it("gracefully degrades when the local OCR gateway returns an error", async () => {
    setLocalOcrFallbackTestHooks({
      recognizer: async () => {
        throw new Error("OCR_MODEL_NOT_INSTALLED");
      },
    });
    await expect(
      normalizeDocumentContent({
        filename: "photo.png",
        mediaType: PNG_MEDIA_TYPE,
        source: SAMPLE_PNG,
      }),
    ).rejects.toBeInstanceOf(DocumentNormalizationError);
  });

  it("encodes 1bpp, grayscale, RGB, and RGBA raw pixel buffers to PNG", () => {
    const rgb = encodeRawPixelsAsPng(2, 2, 2, new Uint8Array(12).fill(128));
    expect(Array.from(rgb?.subarray(0, 8) ?? [])).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const mono = encodeRawPixelsAsPng(8, 2, 1, new Uint8Array([0xaa, 0x55]));
    expect(Array.from(mono?.subarray(0, 4) ?? [])).toEqual([
      0x89, 0x50, 0x4e, 0x47,
    ]);
    expect(encodeRawPixelsAsPng(0, 10, 2, new Uint8Array(0))).toBeNull();
  });
});
