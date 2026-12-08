// Regression commits: b0e377626
import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  bundleDocumentImages,
  DocumentImageError,
  extractDocumentImages,
  prepareDocumentSource,
  type DocumentFileSnapshot,
} from "./index.js";

const VALID_GIF_PREFIX = Buffer.from("GIF89a");
const VALID_PNG_PREFIX = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const VALID_JPEG_PREFIX = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

function makeSnapshot(
  filePath: string,
  markdown: string,
): DocumentFileSnapshot {
  const content = Buffer.from(markdown, "utf8");
  return {
    filePath,
    content,
    sizeBytes: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

const dataImageArb = fc
  .record({
    kind: fc.constantFrom<"gif" | "png" | "jpeg">("gif", "png", "jpeg"),
    payload: fc.uint8Array({ minLength: 1, maxLength: 32 }),
  })
  .map(({ kind, payload }) => {
    const prefix =
      kind === "gif"
        ? VALID_GIF_PREFIX
        : kind === "png"
          ? VALID_PNG_PREFIX
          : VALID_JPEG_PREFIX;
    const bytes = Buffer.concat([prefix, Buffer.from(payload)]);
    const mediaType =
      kind === "gif"
        ? "image/gif"
        : kind === "png"
          ? "image/png"
          : "image/jpeg";
    const uri = `data:${mediaType};base64,${bytes.toString("base64")}`;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { bytes, mediaType, uri, sha256 };
  });

const refLabelArb = fc
  .string({
    unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
    minLength: 2,
    maxLength: 8,
  })
  .map((s) => `ref${s}`);

describe("document-files image-ref amplification and deduplication invariants (b0e377626)", () => {
  it("deduplicates repeated inline and reference-style data URIs, preserves linked definitions, and round-trips extraction/bundling", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(dataImageArb, { minLength: 1, maxLength: 4 }),
        fc.array(
          fc.record({
            imageIdx: fc.integer({ min: 0, max: 3 }),
            asReference: fc.boolean(),
            useUppercaseRef: fc.boolean(),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        fc.boolean(),
        async (images, usages, includeOrdinaryLinkToFirstDef) => {
          const uniqueDigests = new Set<string>();
          const lines: string[] = [];

          usages.forEach((u, idx) => {
            const imgIdx = u.imageIdx % images.length;
            const img = images[imgIdx]!;
            uniqueDigests.add(img.sha256);
            if (u.asReference) {
              const refName = u.useUppercaseRef
                ? `IMG_${imgIdx}`
                : `img_${imgIdx}`;
              lines.push(`![alt ${idx}][${refName}]`);
            } else {
              lines.push(`![alt ${idx}](${img.uri})`);
            }
          });

          if (includeOrdinaryLinkToFirstDef) {
            lines.push("[Download raw][img_0]");
          }

          images.forEach((img, idx) => {
            lines.push(`[img_${idx}]: ${img.uri}`);
          });

          const snapshot = makeSnapshot("report.md", `${lines.join("\n\n")}\n`);

          const prepared = prepareDocumentSource(snapshot);
          expect(prepared.image_count).toBe(usages.length);
          expect(prepared.text_bytes).toBeLessThanOrEqual(1024 * 1024);

          const extracted = extractDocumentImages(snapshot);
          expect(extracted.files.size).toBe(uniqueDigests.size);
          for (const [filename, fileBytes] of extracted.files) {
            const digest = createHash("sha256").update(fileBytes).digest("hex");
            expect(uniqueDigests.has(digest)).toBe(true);
            expect(filename).toContain(digest);
          }

          const extractedText = Buffer.from(extracted.content).toString("utf8");
          if (includeOrdinaryLinkToFirstDef) {
            expect(extractedText).toContain("[Download raw][img_0]");
            expect(extractedText).toContain(`[img_0]: ${images[0]!.uri}`);
            expect(prepared.markdown).toContain(`[img_0]: ${images[0]!.uri}`);
          } else {
            expect(extractedText).not.toContain(`[img_0]:`);
            expect(prepared.markdown).not.toContain(`[img_0]:`);
          }

          // Round-trip bundling restores every extracted image file back into data URIs.
          const readCalls = new Map<string, number>();
          const bundled = await bundleDocumentImages(
            {
              ...snapshot,
              content: extracted.content,
              sizeBytes: extracted.content.length,
            },
            async (filePath) => {
              readCalls.set(filePath, (readCalls.get(filePath) ?? 0) + 1);
              const fileName = filePath.slice("./playground/".length);
              const bytes = extracted.files.get(fileName);
              if (!bytes) {
                throw new Error(`Unexpected file read: ${filePath}`);
              }
              return {
                filePath,
                content: bytes,
                sizeBytes: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
              };
            },
            new AbortController().signal,
          );

          // Each unique extracted local image file is read at most once.
          for (const count of readCalls.values()) {
            expect(count).toBe(1);
          }
          expect(readCalls.size).toBe(uniqueDigests.size);
          const bundledText = Buffer.from(bundled.content).toString("utf8");
          for (const u of usages) {
            const img = images[u.imageIdx % images.length]!;
            expect(bundledText).toContain(img.uri);
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("rejects reference-style image amplification exceeding MAX_TEXT_BYTES before stringification", () => {
    fc.assert(
      fc.property(
        refLabelArb,
        fc.integer({ min: 400, max: 2000 }),
        fc.integer({ min: 600, max: 1600 }),
        fc.boolean(),
        (label, urlPadLen, titlePadLen, includeDataImage) => {
          const url = `https://example.test/${"a".repeat(urlPadLen)}`;
          const title = "t".repeat(titlePadLen);
          const perRefBytes = Buffer.byteLength(url) + Buffer.byteLength(title);
          // Pick just enough repeated references to push expanded image bytes > 1 MiB.
          const count = Math.min(
            4096,
            Math.floor((1024 * 1024) / perRefBytes) + 2,
          );
          const refs = Array.from(
            { length: count },
            () => `![x][${label}]`,
          ).join(" ");
          const dataLine = includeDataImage
            ? `![d](data:image/gif;base64,${VALID_GIF_PREFIX.toString("base64")})\n\n`
            : "";
          const markdown = `${dataLine}${refs}\n\n[${label}]: ${url} "${title}"\n`;
          const snapshot = makeSnapshot("amplified.md", markdown);

          // prepareDocumentSource must always reject with document_text_too_large.
          let prepErr: unknown;
          try {
            prepareDocumentSource(snapshot);
          } catch (error) {
            prepErr = error;
          }
          expect(prepErr).toBeInstanceOf(DocumentImageError);
          expect((prepErr as DocumentImageError).code).toBe(
            "document_text_too_large",
          );

          // extractDocumentImages rejects when any data image triggers rewriting.
          if (includeDataImage) {
            let extErr: unknown;
            try {
              extractDocumentImages(snapshot);
            } catch (error) {
              extErr = error;
            }
            expect(extErr).toBeInstanceOf(DocumentImageError);
            expect((extErr as DocumentImageError).code).toBe(
              "document_text_too_large",
            );
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it("rejects bundleDocumentImages when expanded reference URLs/titles exceed MAX_BYTES", async () => {
    await fc.assert(
      fc.asyncProperty(
        refLabelArb,
        fc.integer({ min: 14_000, max: 20_000 }),
        fc.integer({ min: 2_000, max: 6_000 }),
        async (label, urlPadLen, titlePadLen) => {
          const url = `https://example.test/${"u".repeat(urlPadLen)}`;
          const title = "z".repeat(titlePadLen);
          const perRef = Buffer.byteLength(url) + Buffer.byteLength(title);
          const count = Math.min(
            4095,
            Math.floor((50 * 1024 * 1024) / perRef) + 2,
          );
          // One local image triggers bundling (`changed = true`), while the repeated
          // external reference expands past 50 MiB.
          const markdown = `![local](tiny.gif)\n\n${Array.from(
            { length: count },
            () => `![x][${label}]`,
          ).join(" ")}\n\n[${label}]: ${url} "${title}"\n`;
          const snapshot = makeSnapshot("bundle-amp.md", markdown);

          let caught: unknown;
          try {
            await bundleDocumentImages(
              snapshot,
              async (filePath) => ({
                filePath,
                content: VALID_GIF_PREFIX,
                sizeBytes: VALID_GIF_PREFIX.length,
                sha256: createHash("sha256")
                  .update(VALID_GIF_PREFIX)
                  .digest("hex"),
              }),
              new AbortController().signal,
            );
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(DocumentImageError);
          expect((caught as DocumentImageError).code).toBe(
            "invalid_document_images",
          );
        },
      ),
      { numRuns: 10 },
    );
  });

  it("rejects documents exceeding 4096 image nodes and malformed data URIs or unsafe paths", async () => {
    fc.assert(
      fc.property(fc.integer({ min: 4097, max: 4120 }), (excessCount) => {
        const markdown = `${Array.from(
          { length: excessCount },
          () => "![x][r]",
        ).join(" ")}\n\n[r]: https://example.test/a.png\n`;
        const snapshot = makeSnapshot("many.md", markdown);
        expect(() => prepareDocumentSource(snapshot)).toThrow(
          DocumentImageError,
        );
      }),
      { numRuns: 5 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "../escape.png",
          "/abs/path.png",
          "file:///etc/passwd",
          "sub\\win.png",
          "./C:drive.png",
          "img.png?query=1",
          "img.png#frag",
          "data:image/png;base64,R0lGODlh",
          "data:image/gif;base64,R0lGODlh=",
        ),
        async (unsafeTarget) => {
          const snapshot = makeSnapshot("doc.md", `![bad](${unsafeTarget})\n`);
          await expect(
            bundleDocumentImages(
              snapshot,
              async (filePath) => ({
                filePath,
                content: VALID_GIF_PREFIX,
                sizeBytes: VALID_GIF_PREFIX.length,
                sha256: "",
              }),
              new AbortController().signal,
            ),
          ).rejects.toBeInstanceOf(DocumentImageError);
        },
      ),
      { numRuns: 15 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(
          "C:drive.md",
          "../outside.md",
          "sub\\bad.md",
          "bad\u0007name.md",
        ),
        (unsafeFilePath) => {
          const snapshot = makeSnapshot(unsafeFilePath, "hello\n");
          expect(() => prepareDocumentSource(snapshot)).toThrow(
            DocumentImageError,
          );
        },
      ),
      { numRuns: 10 },
    );
  });
});
