import { AirgapBlockedError } from "@linger/service-kit/airgap";
import type { JsonLogger } from "@linger/service-kit/node";

import type {
  InboundChannelAttachment,
  OutboundChannelMedia,
} from "../../adapter.js";
import {
  isTransientTelegramError,
  redactTelegramToken,
  TELEGRAM_MAX_INBOUND_MEDIA_BYTES,
  TELEGRAM_MAX_OUTBOUND_MEDIA_BYTES,
  TELEGRAM_MAX_OUTBOUND_PHOTO_BYTES,
  telegramApiCall,
  telegramDownloadFile,
  telegramUploadMultipart,
  type TelegramFile,
  type TelegramMessage,
} from "./protocol.js";

const BLOCKED_INBOUND_MIME_TYPES = new Set([
  "application/x-msdownload",
  "application/x-dosexec",
  "application/x-executable",
  "application/x-mach-binary",
  "application/x-sh",
  "application/x-bat",
  "application/x-csh",
]);

const PHOTO_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const VOICE_MIME_TYPES = new Set(["audio/ogg", "audio/opus"]);

export function sanitizeTelegramFilename(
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

export function isAllowedTelegramInboundMediaType(
  mediaType: string | undefined,
): boolean {
  if (!mediaType) return true;
  const normalized = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!normalized) return true;
  return !BLOCKED_INBOUND_MIME_TYPES.has(normalized);
}

interface InboundFileCandidate {
  readonly fileId: string;
  readonly filename: string;
  readonly mediaType?: string;
  readonly declaredSize?: number;
}

function extractInboundFileCandidates(
  msg: TelegramMessage,
): InboundFileCandidate[] {
  const candidates: InboundFileCandidate[] = [];

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    // Pick the highest-resolution photo whose declared size fits within the cap.
    const sorted = [...msg.photo].sort(
      (a, b) => (b.file_size ?? 0) - (a.file_size ?? 0),
    );
    const chosen =
      sorted.find(
        (p) =>
          p.file_size === undefined ||
          p.file_size <= TELEGRAM_MAX_INBOUND_MEDIA_BYTES,
      ) ?? sorted[sorted.length - 1];
    if (chosen?.file_id) {
      candidates.push({
        fileId: chosen.file_id,
        filename: `photo_${String(msg.message_id)}.jpg`,
        mediaType: "image/jpeg",
        ...(chosen.file_size !== undefined
          ? { declaredSize: chosen.file_size }
          : {}),
      });
    }
  }

  if (msg.document?.file_id) {
    candidates.push({
      fileId: msg.document.file_id,
      filename: sanitizeTelegramFilename(
        msg.document.file_name,
        `document_${String(msg.message_id)}`,
      ),
      ...(msg.document.mime_type ? { mediaType: msg.document.mime_type } : {}),
      ...(msg.document.file_size !== undefined
        ? { declaredSize: msg.document.file_size }
        : {}),
    });
  }

  if (msg.voice?.file_id) {
    candidates.push({
      fileId: msg.voice.file_id,
      filename: `voice_${String(msg.message_id)}.ogg`,
      mediaType: msg.voice.mime_type || "audio/ogg",
      ...(msg.voice.file_size !== undefined
        ? { declaredSize: msg.voice.file_size }
        : {}),
    });
  }

  if (msg.audio?.file_id) {
    candidates.push({
      fileId: msg.audio.file_id,
      filename: sanitizeTelegramFilename(
        msg.audio.file_name,
        `audio_${String(msg.message_id)}.mp3`,
      ),
      mediaType: msg.audio.mime_type || "audio/mpeg",
      ...(msg.audio.file_size !== undefined
        ? { declaredSize: msg.audio.file_size }
        : {}),
    });
  }

  if (msg.video?.file_id) {
    candidates.push({
      fileId: msg.video.file_id,
      filename: sanitizeTelegramFilename(
        msg.video.file_name,
        `video_${String(msg.message_id)}.mp4`,
      ),
      mediaType: msg.video.mime_type || "video/mp4",
      ...(msg.video.file_size !== undefined
        ? { declaredSize: msg.video.file_size }
        : {}),
    });
  }

  return candidates;
}

/** Downloads safe, size-bounded inbound attachments from a Telegram private message. */
export async function downloadTelegramInboundAttachments(params: {
  readonly bindingId: string;
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly message: TelegramMessage;
  readonly logger: JsonLogger;
  readonly fetchImpl: typeof fetch;
  readonly abortSignal?: AbortSignal;
}): Promise<InboundChannelAttachment[]> {
  const candidates = extractInboundFileCandidates(params.message);
  if (candidates.length === 0) return [];

  const attachments: InboundChannelAttachment[] = [];
  for (const candidate of candidates) {
    if (
      candidate.declaredSize !== undefined &&
      candidate.declaredSize > TELEGRAM_MAX_INBOUND_MEDIA_BYTES
    ) {
      params.logger.log("warn", "channels.telegram_inbound_media_too_large", {
        binding_id: params.bindingId,
        filename: candidate.filename,
        size: candidate.declaredSize,
      });
      continue;
    }
    if (!isAllowedTelegramInboundMediaType(candidate.mediaType)) {
      params.logger.log(
        "warn",
        "channels.telegram_inbound_media_blocked_mime",
        {
          binding_id: params.bindingId,
          filename: candidate.filename,
          media_type: candidate.mediaType,
        },
      );
      continue;
    }

    let fileInfo: TelegramFile;
    try {
      fileInfo = await telegramApiCall<TelegramFile>({
        baseOrigin: params.baseOrigin,
        ...(params.allowedOrigin
          ? { allowedOrigin: params.allowedOrigin }
          : {}),
        botToken: params.botToken,
        method: "getFile",
        body: { file_id: candidate.fileId },
        activityKind: "media",
        ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
        fetchImpl: params.fetchImpl,
      });
    } catch (err) {
      if (err instanceof AirgapBlockedError || params.abortSignal?.aborted) {
        throw err;
      }
      params.logger.log("warn", "channels.telegram_get_file_failed", {
        binding_id: params.bindingId,
        filename: candidate.filename,
        error: redactTelegramToken(String(err), params.botToken),
      });
      if (isTransientTelegramError(err)) {
        throw err;
      }
      continue;
    }

    if (!fileInfo?.file_path) continue;
    if (
      fileInfo.file_size !== undefined &&
      fileInfo.file_size > TELEGRAM_MAX_INBOUND_MEDIA_BYTES
    ) {
      params.logger.log("warn", "channels.telegram_inbound_media_too_large", {
        binding_id: params.bindingId,
        filename: candidate.filename,
        size: fileInfo.file_size,
      });
      continue;
    }

    const bytes = await telegramDownloadFile({
      baseOrigin: params.baseOrigin,
      ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
      botToken: params.botToken,
      filePath: fileInfo.file_path,
      maxBytes: TELEGRAM_MAX_INBOUND_MEDIA_BYTES,
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
      fetchImpl: params.fetchImpl,
    });
    if (!bytes || bytes.byteLength === 0) {
      params.logger.log("warn", "channels.telegram_download_media_failed", {
        binding_id: params.bindingId,
        filename: candidate.filename,
      });
      continue;
    }

    attachments.push({
      filename: candidate.filename,
      ...(candidate.mediaType ? { mediaType: candidate.mediaType } : {}),
      bytes,
    });
  }
  return attachments;
}

/** Uploads an outbound attachment to Telegram via sendPhoto, sendVoice, sendAudio, or sendDocument. */
export async function sendTelegramOutboundMedia(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly chatId: string;
  readonly media: OutboundChannelMedia;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<TelegramMessage> {
  if (params.media.bytes.byteLength > TELEGRAM_MAX_OUTBOUND_MEDIA_BYTES) {
    throw new Error("Outbound media exceeds Telegram 50 MiB limit");
  }

  const normalizedMime =
    params.media.mediaType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const lowerName = params.media.filename.toLowerCase();

  let method: "sendPhoto" | "sendVoice" | "sendAudio" | "sendDocument" =
    "sendDocument";
  let fieldName: "photo" | "voice" | "audio" | "document" = "document";

  if (
    PHOTO_MIME_TYPES.has(normalizedMime) &&
    params.media.bytes.byteLength <= TELEGRAM_MAX_OUTBOUND_PHOTO_BYTES
  ) {
    method = "sendPhoto";
    fieldName = "photo";
  } else if (
    VOICE_MIME_TYPES.has(normalizedMime) ||
    lowerName.endsWith(".ogg") ||
    lowerName.endsWith(".oga")
  ) {
    method = "sendVoice";
    fieldName = "voice";
  } else if (normalizedMime.startsWith("audio/")) {
    method = "sendAudio";
    fieldName = "audio";
  }

  const filename = sanitizeTelegramFilename(params.media.filename, "file");
  const form = new FormData();
  form.set("chat_id", params.chatId);
  const copy = new Uint8Array(params.media.bytes.byteLength);
  copy.set(params.media.bytes);
  form.set(
    fieldName,
    new Blob([copy], {
      type: normalizedMime || "application/octet-stream",
    }),
    filename,
  );

  return telegramUploadMultipart<TelegramMessage>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method,
    form,
    sentBytesEstimate: params.media.bytes.byteLength + 512,
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
  });
}
