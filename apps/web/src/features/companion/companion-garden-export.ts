import type { PublishCompanionGardenResponse } from "./companion-queries";

export interface DownloadedLocalGardenBundle {
  readonly fileCount: number;
  readonly filename: string;
}

function decodeBase64Bytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Normalizes a relative bundle entry path and rejects Zip Slip traversal
 * segments (`..`), absolute paths, or empty segments.
 */
export function sanitizeGardenBundleEntryPath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/gu, "/").replace(/^\/+/u, "").trim();
  if (!normalized) return null;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

function archiveFilenameForGarden(
  garden: Pick<PublishCompanionGardenResponse, "slug" | "title">,
): string {
  const candidate =
    typeof garden.slug === "string" && garden.slug.trim()
      ? garden.slug
      : typeof garden.title === "string"
        ? garden.title
        : "";
  const safeStem =
    candidate
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "public-garden";
  return `${safeStem}-static-bundle.zip`;
}

/**
 * Packages the server-returned `local_only` static Public Garden files into a
 * ZIP archive (loading JSZip dynamically to keep the initial bundle lean) and
 * triggers a real browser download.
 */
export async function downloadLocalGardenBundle(
  garden: PublishCompanionGardenResponse,
): Promise<DownloadedLocalGardenBundle> {
  const rawFiles = Array.isArray(garden.files) ? garden.files : [];
  const entries: Array<{ readonly bytes: Uint8Array; readonly path: string }> =
    [];

  for (const file of rawFiles) {
    if (!file || typeof file.path !== "string") continue;
    if (typeof file.content_base64 !== "string") continue;
    const safePath = sanitizeGardenBundleEntryPath(file.path);
    if (!safePath) continue;
    entries.push({
      bytes: decodeBase64Bytes(file.content_base64),
      path: safePath,
    });
  }

  if (entries.length === 0) {
    return { fileCount: 0, filename: "" };
  }

  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  for (const entry of entries) {
    zip.file(entry.path, entry.bytes);
  }

  const blob = await zip.generateAsync({
    compression: "DEFLATE",
    type: "blob",
  });
  const filename = archiveFilenameForGarden(garden);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);

  return {
    fileCount: entries.length,
    filename,
  };
}
