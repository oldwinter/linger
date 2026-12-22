import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";

const MAX_TEAMHUB_FILENAME_BYTES = 255;

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maxBytes) return value;
  let result = "";
  let usedBytes = 0;
  for (const ch of value) {
    const chBytes = encoder.encode(ch).byteLength;
    if (usedBytes + chBytes > maxBytes) break;
    result += ch;
    usedBytes += chBytes;
  }
  return result.trim() || "document";
}

/**
 * Resolves the filename to submit when uploading a new Markdown Document
 * Version. TeamHub updates `documents.title` from the uploaded filename, so we
 * prefer the current `document.title` (preserving any rename) while ensuring a
 * Markdown extension so the artifact renderer continues classifying the
 * document as Markdown.
 */
export function resolveMarkdownSaveFilename(
  document: Pick<TeamHubDocument, "title">,
  fallbackVersionFilename?: string,
): string {
  const rawTitle = document.title
    // eslint-disable-next-line no-control-regex -- strip control chars forbidden by TeamHub metadata validation
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim();
  const fallback = (fallbackVersionFilename ?? "")
    // eslint-disable-next-line no-control-regex -- strip control chars forbidden by TeamHub metadata validation
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim();

  if (!rawTitle) {
    return fallback
      ? truncateUtf8ToBytes(fallback, MAX_TEAMHUB_FILENAME_BYTES)
      : "document.md";
  }

  if (/\.(?:md|markdown)$/iu.test(rawTitle)) {
    return truncateUtf8ToBytes(rawTitle, MAX_TEAMHUB_FILENAME_BYTES);
  }

  const extMatch = /\.(md|markdown)$/iu.exec(fallback);
  const suffix = extMatch ? `.${extMatch[1]!.toLowerCase()}` : ".md";
  const maxBaseBytes = MAX_TEAMHUB_FILENAME_BYTES - suffix.length;
  return `${truncateUtf8ToBytes(rawTitle, maxBaseBytes)}${suffix}`;
}

/**
 * Persists edited local Markdown content as a new immutable TeamHub Document
 * Version using optimistic concurrency (`expectedCurrentVersionId`) and an
 * idempotency key, preserving exact UTF-8 BOM and CRLF/LF bytes.
 */
export async function saveMarkdownDocumentVersion(input: {
  readonly client: TeamHubClient;
  readonly documentId: string;
  readonly expectedCurrentVersionId: string;
  readonly filename: string;
  readonly markdown: string;
  readonly representationFormat: string;
}): Promise<TeamHubDocumentVersion> {
  const encoded = new TextEncoder().encode(input.markdown);
  const file = new File([encoded], input.filename, {
    type: "text/markdown",
  });
  return input.client.uploadDocumentVersion(
    input.documentId,
    {
      expectedCurrentVersionId: input.expectedCurrentVersionId,
      file,
      representationFormat: input.representationFormat,
    },
    createTeamHubIdempotencyKey(),
  );
}
