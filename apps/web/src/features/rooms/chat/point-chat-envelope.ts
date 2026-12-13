import type { TeamHubMessageSegment } from "@/features/teamhub/teamhub-types";

export const POINT_CHAT_ENVELOPE_PREFIX = "<!-- lingerx:point-chat:v1 ";
export const POINT_CHAT_ENVELOPE_SUFFIX = " -->";

export interface PointChatEnvelopeBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PointChatEnvelopeV1 {
  readonly v: 1;
  readonly untrustedScreenContext: true;
  readonly mode: "element" | "window" | "region";
  readonly app: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly label?: string;
  readonly text?: string;
  readonly surrounding?: string;
  readonly bounds?: PointChatEnvelopeBounds;
  readonly isSecure?: boolean;
  readonly screenshotAttached?: boolean;
}

export interface ParsedPointChatContext {
  readonly cleanBody: string;
  readonly context: PointChatEnvelopeV1 | null;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalBounds(value: unknown): PointChatEnvelopeBounds | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const w =
    typeof rec.w === "number" && Number.isFinite(rec.w)
      ? rec.w
      : typeof rec.width === "number" && Number.isFinite(rec.width)
        ? rec.width
        : undefined;
  const h =
    typeof rec.h === "number" && Number.isFinite(rec.h)
      ? rec.h
      : typeof rec.height === "number" && Number.isFinite(rec.height)
        ? rec.height
        : undefined;
  if (
    typeof rec.x === "number" &&
    Number.isFinite(rec.x) &&
    typeof rec.y === "number" &&
    Number.isFinite(rec.y) &&
    w !== undefined &&
    h !== undefined
  ) {
    return { x: rec.x, y: rec.y, w, h };
  }
  return undefined;
}

/**
 * Strips a leading `<!-- lingerx:point-chat:v1 {...} -->` envelope from a chat
 * message body and parses the structured screen context via standard
 * `JSON.parse` (which safely unescapes `--\u003E` without ever evaluating HTML).
 */
export function parsePointChatContext(rawBody: string): ParsedPointChatContext {
  if (typeof rawBody !== "string") {
    return { cleanBody: "", context: null };
  }
  const trimmedStart = rawBody.trimStart();
  if (!trimmedStart.startsWith(POINT_CHAT_ENVELOPE_PREFIX)) {
    return { cleanBody: rawBody, context: null };
  }
  const suffixIndex = trimmedStart.indexOf(
    POINT_CHAT_ENVELOPE_SUFFIX,
    POINT_CHAT_ENVELOPE_PREFIX.length,
  );
  if (suffixIndex < 0) {
    return { cleanBody: rawBody, context: null };
  }
  const jsonPayload = trimmedStart.slice(
    POINT_CHAT_ENVELOPE_PREFIX.length,
    suffixIndex,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonPayload);
  } catch {
    return { cleanBody: rawBody, context: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { cleanBody: rawBody, context: null };
  }
  const rec = parsed as Record<string, unknown>;
  const mode = rec.mode;
  if (
    rec.v !== 1 ||
    rec.untrustedScreenContext !== true ||
    (mode !== "element" && mode !== "window" && mode !== "region") ||
    typeof rec.app !== "string" ||
    rec.app.trim().length === 0
  ) {
    return { cleanBody: rawBody, context: null };
  }

  const context: PointChatEnvelopeV1 = {
    v: 1,
    untrustedScreenContext: true,
    mode,
    app: rec.app.trim(),
    bundleId: asOptionalString(rec.bundleId),
    windowTitle: asOptionalString(rec.windowTitle),
    browserUrl: asOptionalString(rec.browserUrl),
    role: asOptionalString(rec.role),
    label: asOptionalString(rec.label),
    text: asOptionalString(rec.text),
    surrounding: asOptionalString(rec.surrounding),
    bounds: asOptionalBounds(rec.bounds),
    isSecure: typeof rec.isSecure === "boolean" ? rec.isSecure : undefined,
    screenshotAttached:
      typeof rec.screenshotAttached === "boolean"
        ? rec.screenshotAttached
        : undefined,
  };

  const remainder = trimmedStart.slice(
    suffixIndex + POINT_CHAT_ENVELOPE_SUFFIX.length,
  );
  const cleanBody = remainder.replace(/^\r?\n(?:\r?\n)?/u, "");
  return { cleanBody, context };
}

/**
 * Removes a leading Point & Chat comment envelope for plain-text previews
 * (room sidebars, `/remote` lists, search hits, and quote snippets). When the
 * message contains only screen context with no body text, falls back to a clean
 * human-readable app/target summary instead of leaking raw JSON metadata.
 */
export function stripPointChatEnvelopeForPreview(rawBody: string): string {
  if (typeof rawBody !== "string") return "";
  const { cleanBody, context } = parsePointChatContext(rawBody);
  if (!context) return rawBody;
  if (cleanBody.trim().length > 0) return cleanBody;
  const detail = context.label || context.windowTitle;
  return detail && detail !== context.app
    ? `${context.app} · ${detail}`
    : context.app;
}

/**
 * Strips a leading Point & Chat comment envelope from the leading `text`
 * segment(s) while preserving structured `reference` (`@mention`), `skill`,
 * and `document` segments intact.
 */
export function stripPointChatEnvelopeFromSegments(
  segments: readonly TeamHubMessageSegment[],
): TeamHubMessageSegment[] {
  if (segments.length === 0) return [];
  let firstNonTextIndex = 0;
  let leadingText = "";
  while (
    firstNonTextIndex < segments.length &&
    segments[firstNonTextIndex]?.type === "text"
  ) {
    const seg = segments[firstNonTextIndex];
    leadingText += typeof seg?.content === "string" ? seg.content : "";
    firstNonTextIndex++;
  }
  if (firstNonTextIndex === 0) {
    return [...segments];
  }
  const { cleanBody, context } = parsePointChatContext(leadingText);
  if (!context) {
    return [...segments];
  }
  const rest = segments.slice(firstNonTextIndex);
  return cleanBody.length > 0
    ? [{ content: cleanBody, type: "text" }, ...rest]
    : [...rest];
}

/**
 * Resolves a message text block's Point & Chat screen context and strips the
 * leading comment envelope from structured segments while preserving `@mention`
 * references. Agent messages are never parsed for Point & Chat envelopes.
 */
export function resolvePointChatTextBlock(
  body: string,
  segments: readonly TeamHubMessageSegment[] | undefined,
  isAgent: boolean,
): {
  readonly cleanBody: string;
  readonly context: PointChatEnvelopeV1 | null;
  readonly segments: TeamHubMessageSegment[] | undefined;
} {
  if (isAgent) {
    return {
      cleanBody: body,
      context: null,
      segments: segments ? [...segments] : undefined,
    };
  }
  const { cleanBody, context } = parsePointChatContext(body);
  return {
    cleanBody,
    context,
    segments:
      context && Array.isArray(segments)
        ? stripPointChatEnvelopeFromSegments(segments)
        : segments
          ? [...segments]
          : undefined,
  };
}
