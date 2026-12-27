import path from "node:path";
import { parseEnv } from "node:util";

import { readPrivate } from "./private-files.js";

// The dedicated read-only HTTP port TeamHub binds for isolated Document
// previews. Persisted in owner-only `document-preview.env` beside
// `instance.json` (following the LiveKit / RustXNG pattern) so `instance.json`
// keeps its original 5-port schema and older Desktop/installer releases can
// still load the instance without failing schema validation.
export interface DocumentPreviewSettings {
  httpPort: number;
}

export const documentPreviewSettingsFile = (root: string): string =>
  path.join(root, "document-preview.env");

export function parseDocumentPreviewSettings(
  text: string,
): DocumentPreviewSettings | undefined {
  const values = parseEnv(text);
  const httpPort = Number(values.TEAMHUB_DOCUMENT_PREVIEW_PORT);
  if (!Number.isSafeInteger(httpPort) || httpPort < 1024 || httpPort > 65535) {
    return undefined;
  }
  return { httpPort };
}

/** The instance's dedicated document preview port, when configured. */
export async function readDocumentPreviewSettings(
  root: string,
): Promise<DocumentPreviewSettings | undefined> {
  const text = await readPrivate(documentPreviewSettingsFile(root));
  return text === undefined ? undefined : parseDocumentPreviewSettings(text);
}
