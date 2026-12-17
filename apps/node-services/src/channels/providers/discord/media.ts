import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { readBoundedBytes } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import type {
  InboundChannelAttachment,
  OutboundChannelMedia,
} from "../../adapter.js";
import {
  assertSafeDiscordCdnUrl,
  DISCORD_CDN_HOST,
  DISCORD_MAX_INBOUND_MEDIA_BYTES,
  DISCORD_MAX_OUTBOUND_MEDIA_BYTES,
  DISCORD_MEDIA_TIMEOUT_MS,
  DISCORD_USER_AGENT,
  DiscordApiError,
  DiscordTransientError,
  redactDiscordToken,
  type DiscordAttachment,
  type DiscordMessage,
} from "./protocol.js";
import { discordUploadMultipart } from "./rest.js";

const DISCORD_BLOCKED_MIME_TYPES = new Set([
  "application/x-msdownload",
  "application/x-dosexec",
  "application/x-executable",
  "application/x-mach-binary",
  "application/x-sh",
  "application/x-bat",
  "application/x-csh",
]);

export function sanitizeDiscordFilename(
  raw: string | undefined,
  fallback: string,
): string {
  const cleaned = (raw ?? "")
    .replace(/[\r\n\0/\\:*?"<>|]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

export function isAllowedDiscordInboundMediaType(
  mediaType: string | undefined,
): boolean {
  if (!mediaType) return true;
  const base = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return true;
  return !DISCORD_BLOCKED_MIME_TYPES.has(base);
}

function resolveSafeAttachmentUrl(
  att: DiscordAttachment,
  allowedCdnOrigin?: string,
): { readonly url: string; readonly host: string } | undefined {
  for (const candidate of [att.url, att.proxy_url]) {
    if (!candidate || typeof candidate !== "string") continue;
    try {
      const safe = assertSafeDiscordCdnUrl(candidate, allowedCdnOrigin);
      return { url: safe, host: new URL(safe).hostname.toLowerCase() };
    } catch {
      // Try fallback proxy_url if primary url failed validation.
    }
  }
  return undefined;
}

type CdnDownloadResult =
  | { readonly status: "ok"; readonly bytes: Uint8Array }
  | {
      readonly status: "transient_failure";
      readonly reason: string;
      readonly httpStatus?: number;
    }
  | {
      readonly status: "permanent_failure";
      readonly reason: string;
      readonly httpStatus?: number;
    };

function isTransientCdnHttpStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

async function downloadDiscordCdnBytes(options: {
  readonly url: string;
  readonly host: string;
  readonly maxBytes: number;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<CdnDownloadResult> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "media", options.host);
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Discord CDN download is blocked.",
    );
  }
  const airgapController = new AbortController();
  const offAirgap = onNodeAirgapChange((blocking) => {
    if (blocking && !airgapController.signal.aborted) {
      recordNodeAirgapBlocked("channel", "media", options.host);
      airgapController.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Discord CDN download aborted.",
        ),
      );
    }
  });
  const signals: AbortSignal[] = [
    AbortSignal.timeout(options.timeoutMs ?? DISCORD_MEDIA_TIMEOUT_MS),
    airgapController.signal,
  ];
  if (options.abortSignal) signals.push(options.abortSignal);
  const combined = AbortSignal.any(signals);

  let res: Response;
  try {
    res = await options.fetchImpl(options.url, {
      method: "GET",
      headers: { "user-agent": DISCORD_USER_AGENT },
      redirect: "error",
      signal: combined,
    });
  } catch (err) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: options.host,
      boundary: "internet",
      sent: 0,
      received: 0,
      state:
        options.abortSignal?.aborted || airgapController.signal.aborted
          ? "cancelled"
          : "failed",
    });
    offAirgap();
    if (airgapController.signal.aborted || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Discord CDN download is blocked.",
      );
    }
    if (options.abortSignal?.aborted) {
      throw err;
    }
    return { status: "transient_failure", reason: "network_error" };
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: options.host,
      boundary: "internet",
      sent: 0,
      received: 0,
      state: "failed",
    });
    if (isTransientCdnHttpStatus(res.status)) {
      return {
        status: "transient_failure",
        reason: "http_transient",
        httpStatus: res.status,
      };
    }
    return {
      status: "permanent_failure",
      reason: "http_permanent",
      httpStatus: res.status,
    };
  }

  let bytes: Uint8Array | undefined;
  try {
    bytes = await readBoundedBytes(res, options.maxBytes);
  } catch (err) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: options.host,
      boundary: "internet",
      sent: 0,
      received: 0,
      state:
        options.abortSignal?.aborted || airgapController.signal.aborted
          ? "cancelled"
          : "failed",
    });
    if (airgapController.signal.aborted || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Discord CDN download is blocked.",
      );
    }
    if (options.abortSignal?.aborted) {
      throw err;
    }
    return { status: "transient_failure", reason: "stream_error" };
  } finally {
    offAirgap();
  }

  if (!bytes) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: options.host,
      boundary: "internet",
      sent: 0,
      received: options.maxBytes,
      estimated: true,
      state: "failed",
    });
    return { status: "permanent_failure", reason: "size_exceeded" };
  }

  if (bytes.byteLength === 0) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: options.host,
      boundary: "internet",
      sent: 0,
      received: 0,
      state: "failed",
    });
    return { status: "permanent_failure", reason: "empty_body" };
  }

  recordNodeNetworkActivity({
    source: "channel",
    kind: "media",
    targetUrlOrHost: options.host,
    boundary: "internet",
    sent: 0,
    received: bytes.byteLength,
    state: "complete",
  });
  return { status: "ok", bytes };
}

/**
 * Downloads safe, size-bounded inbound attachments from a Discord DM message.
 * Permanent rejections (untrusted CDN hosts, oversized files, blocked MIME
 * types, 4xx HTTP errors, or 0-byte bodies) are logged and skipped while
 * callers retain `hasMedia: true` and `allowTextDecisionReply: false`.
 * Transient CDN failures (5xx, 429, 408, network/timeout/stream errors) throw
 * `DiscordTransientError` so the adapter retries the inbound message cleanly.
 */
export async function downloadDiscordInboundAttachments(params: {
  readonly bindingId: string;
  readonly message: DiscordMessage;
  readonly logger: JsonLogger;
  readonly fetchImpl: typeof fetch;
  readonly abortSignal?: AbortSignal;
  readonly allowedCdnOrigin?: string;
  readonly cachedByIndex?: Map<number, InboundChannelAttachment>;
}): Promise<InboundChannelAttachment[]> {
  const rawList = Array.isArray(params.message.attachments)
    ? params.message.attachments
    : [];
  if (rawList.length === 0) return [];

  const out: InboundChannelAttachment[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    if (params.abortSignal?.aborted) break;
    const cached = params.cachedByIndex?.get(i);
    if (cached) {
      out.push(cached);
      continue;
    }
    const att = rawList[i]!;
    const filename = sanitizeDiscordFilename(
      att.filename,
      `attachment_${params.message.id}_${String(i + 1)}`,
    );
    const mediaType = att.content_type?.trim() || undefined;

    if (
      typeof att.size === "number" &&
      att.size > DISCORD_MAX_INBOUND_MEDIA_BYTES
    ) {
      params.logger.log("warn", "channels.discord_inbound_media_too_large", {
        binding_id: params.bindingId,
        filename,
        size: att.size,
      });
      continue;
    }

    if (!isAllowedDiscordInboundMediaType(mediaType)) {
      params.logger.log("warn", "channels.discord_inbound_media_blocked_mime", {
        binding_id: params.bindingId,
        filename,
        media_type: mediaType,
      });
      continue;
    }

    const safeTarget = resolveSafeAttachmentUrl(att, params.allowedCdnOrigin);
    if (!safeTarget) {
      params.logger.log(
        "warn",
        "channels.discord_inbound_media_untrusted_host",
        {
          binding_id: params.bindingId,
          filename,
        },
      );
      continue;
    }

    const result = await downloadDiscordCdnBytes({
      url: safeTarget.url,
      host:
        params.allowedCdnOrigin && safeTarget.host === "127.0.0.1"
          ? DISCORD_CDN_HOST
          : safeTarget.host,
      maxBytes: DISCORD_MAX_INBOUND_MEDIA_BYTES,
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
      fetchImpl: params.fetchImpl,
    });
    if (result.status === "transient_failure") {
      params.logger.log(
        "warn",
        "channels.discord_download_media_transient_failed",
        {
          binding_id: params.bindingId,
          filename,
          reason: result.reason,
          ...(result.httpStatus !== undefined
            ? { http_status: result.httpStatus }
            : {}),
        },
      );
      throw new DiscordTransientError(
        `Transient Discord CDN failure (${result.reason}${result.httpStatus !== undefined ? ` HTTP ${String(result.httpStatus)}` : ""})`,
      );
    }
    if (result.status === "permanent_failure") {
      params.logger.log("warn", "channels.discord_download_media_failed", {
        binding_id: params.bindingId,
        filename,
        reason: result.reason,
        ...(result.httpStatus !== undefined
          ? { http_status: result.httpStatus }
          : {}),
      });
      continue;
    }

    const downloaded: InboundChannelAttachment = {
      filename,
      ...(mediaType ? { mediaType } : {}),
      bytes: result.bytes,
    };
    params.cachedByIndex?.set(i, downloaded);
    out.push(downloaded);
  }
  return out;
}

/** Uploads an outbound attachment to a Discord DM channel via multipart/form-data. */
export async function sendDiscordOutboundMedia(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly channelId: string;
  readonly media: OutboundChannelMedia;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly beforeAttempt?: (signal?: AbortSignal) => Promise<boolean>;
  readonly beforePhysicalSend?: (signal?: AbortSignal) => Promise<boolean>;
  readonly getActiveCooldownUntilMs?: () => number | undefined;
}): Promise<DiscordMessage> {
  if (params.media.bytes.byteLength > DISCORD_MAX_OUTBOUND_MEDIA_BYTES) {
    throw new DiscordApiError({
      endpoint: `/channels/${params.channelId}/messages`,
      httpStatus: 413,
      description: redactDiscordToken(
        "Outbound media exceeds Discord 25 MiB limit",
        params.botToken,
      ),
    });
  }

  const normalizedMime =
    params.media.mediaType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const filename = sanitizeDiscordFilename(params.media.filename, "file");
  const form = new FormData();
  form.set(
    "payload_json",
    JSON.stringify({
      attachments: [{ id: 0, filename }],
    }),
  );
  const copy = new Uint8Array(params.media.bytes.byteLength);
  copy.set(params.media.bytes);
  form.set(
    "files[0]",
    new Blob([copy], { type: normalizedMime || "application/octet-stream" }),
    filename,
  );

  return discordUploadMultipart({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    channelId: params.channelId,
    form,
    sentBytesEstimate: params.media.bytes.byteLength + 512,
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
    ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}),
    ...(params.beforePhysicalSend
      ? { beforePhysicalSend: params.beforePhysicalSend }
      : {}),
    ...(params.getActiveCooldownUntilMs
      ? { getActiveCooldownUntilMs: params.getActiveCooldownUntilMs }
      : {}),
  });
}
