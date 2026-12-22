import http from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { normalizeDocumentContent } from "../../src/document-normalizer/document-normalizer-core.js";
import { extractPdfMarkdown } from "../../src/document-normalizer/document-pdf-extract.js";
import {
  DocumentNormalizationError,
  PDF_MEDIA_TYPE,
  PNG_MEDIA_TYPE,
} from "../../src/document-normalizer/document-normalizer.js";
import {
  encodeRawPixelsAsPng,
  recognizeImageViaLocalOcrDetailed,
  resetLocalOcrFallbackTestHooks,
  resolveLocalOcrGateway,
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

  it("derives sibling gateway.json safely from MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE and rejects symlinks", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "linger-ocr-derive-"));
    tempDirs.push(stateDir);
    const localMediaDir = path.join(stateDir, "local-media");
    const localModelsDir = path.join(stateDir, "local-models");
    await mkdir(localMediaDir, { recursive: true });
    await mkdir(localModelsDir, { recursive: true });
    const gwPath = path.join(localMediaDir, "gateway.json");
    await writeFile(
      gwPath,
      JSON.stringify({ url: "http://127.0.0.1:43210", token: "derived-tok" }),
      "utf8",
    );

    const omlxDesc = path.join(localModelsDir, "omlx-runtime.json");
    expect(
      resolveLocalOcrGateway({
        MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: omlxDesc,
      }),
    ).toEqual({ url: "http://127.0.0.1:43210", token: "derived-tok" });

    // Symlinked local-media directory must be rejected.
    const symlinkState = await mkdtemp(path.join(tmpdir(), "linger-ocr-sym-"));
    tempDirs.push(symlinkState);
    await symlink(localMediaDir, path.join(symlinkState, "local-media"));
    expect(
      resolveLocalOcrGateway({
        MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: path.join(
          symlinkState,
          "local-models",
          "omlx-runtime.json",
        ),
      }),
    ).toBeUndefined();
  });

  it("distinguishes configured empty OCR output (DOCUMENT_SOURCE_EMPTY) from unconfigured OCR (DOCUMENT_SOURCE_UNSUPPORTED)", async () => {
    setLocalOcrFallbackTestHooks({
      recognizer: async () => "   ",
    });
    await expect(
      normalizeDocumentContent({
        filename: "blank.png",
        mediaType: PNG_MEDIA_TYPE,
        source: SAMPLE_PNG,
      }),
    ).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_EMPTY",
    });
  });

  it("caps scanned PDF per-page OCR by attempt count and honors document OCR budget", async () => {
    // Build a single-page PDF with 6 distinct image XObjects (all returning empty text).
    const rgbPixels = Buffer.from([
      255, 255, 255, 0, 0, 0, 0, 0, 0, 255, 255, 255,
    ]);
    const imageCount = 6;
    const contentStream = Array.from(
      { length: imageCount },
      (_, idx) => `q 10 0 0 10 ${idx * 15} 10 cm /Im${idx} Do Q`,
    ).join("\n");
    const xobjDict = Array.from(
      { length: imageCount },
      (_, idx) => `/Im${idx} ${5 + idx} 0 R`,
    ).join(" ");

    const header = Buffer.from("%PDF-1.4\n", "ascii");
    const parts: Buffer[] = [header];
    const offsets: number[] = [0];
    let offset = header.length;
    const baseObjs = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << ${xobjDict} >> >> /Contents 4 0 R >>\nendobj\n`,
      `4 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    ];
    for (const obj of baseObjs) {
      offsets.push(offset);
      const buf = Buffer.from(obj, "ascii");
      parts.push(buf);
      offset += buf.length;
    }
    for (let idx = 0; idx < imageCount; idx++) {
      offsets.push(offset);
      const prefix = Buffer.from(
        `${5 + idx} 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgbPixels.length} >>\nstream\n`,
        "ascii",
      );
      const suffix = Buffer.from("\nendstream\nendobj\n", "ascii");
      parts.push(prefix, rgbPixels, suffix);
      offset += prefix.length + rgbPixels.length + suffix.length;
    }
    const xrefOffset = offset;
    let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i++) {
      xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    }
    parts.push(
      Buffer.from(
        `${xref}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
        "ascii",
      ),
    );
    const sixImagePdf = Buffer.concat(parts);

    let attempts = 0;
    setLocalOcrFallbackTestHooks({
      recognizer: async () => {
        attempts += 1;
        return null;
      },
    });
    const text = await extractPdfMarkdown(sixImagePdf);
    expect(text).toBe("");
    // Must stop after 4 attempts even though all 4 returned empty/null.
    expect(attempts).toBe(4);

    // Exhausted document budget (0ms) skips OCR immediately.
    attempts = 0;
    await extractPdfMarkdown(sixImagePdf, { ocrBudgetMs: 0 });
    expect(attempts).toBe(0);
  });

  it("cancels non-2xx gateway response bodies cleanly", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "LOCAL_MEDIA_NOT_INSTALLED" } }));
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp");

    const dir = await mkdtemp(path.join(tmpdir(), "linger-ocr-cancel-"));
    tempDirs.push(dir);
    const gwPath = path.join(dir, "gateway.json");
    await writeFile(
      gwPath,
      JSON.stringify({ url: `http://127.0.0.1:${addr.port}`, token: "tok" }),
      "utf8",
    );
    setLocalOcrFallbackTestHooks({ gatewayFile: gwPath });

    const outcome = await recognizeImageViaLocalOcrDetailed(SAMPLE_PNG, {
      mimeType: "image/png",
    });
    expect(outcome).toEqual({ status: "unavailable", text: null });
  });
});
