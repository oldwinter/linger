import type { InboundChannelMessage } from "../../adapter.js";
import { downloadDingTalkAttachment } from "./rest.js";
import {
  DINGTALK_MAX_INBOUND_MEDIA_BYTES,
  type DingTalkMessage,
} from "./protocol.js";

export interface DingTalkInboundMedia {
  readonly url: string;
  readonly filename: string;
  readonly mediaType?: string;
}

function text(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : typeof value === "number"
      ? String(value)
      : "";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function dingTalkMediaDescriptor(
  message: DingTalkMessage,
): DingTalkInboundMedia | undefined {
  const source = record(message.picture).url
    ? record(message.picture)
    : record(message.file);
  const url =
    text(source.downloadUrl) || text(source.url) || text(source.mediaId);
  if (!url) return undefined;
  return {
    url,
    filename: text(source.fileName) || text(source.name) || "attachment",
    ...(text(source.mediaType) ? { mediaType: text(source.mediaType) } : {}),
  };
}

export async function downloadDingTalkInboundMedia(options: {
  readonly media: DingTalkInboundMedia;
  readonly accessToken: string;
  readonly clientSecret: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly attempt: number;
}): Promise<NonNullable<InboundChannelMessage["attachments"]>> {
  try {
    const bytes = await downloadDingTalkAttachment({
      accessToken: options.accessToken,
      url: options.media.url,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      maxBytes: DINGTALK_MAX_INBOUND_MEDIA_BYTES,
      knownSecrets: [options.clientSecret, options.accessToken],
    });
    return [
      {
        filename: options.media.filename,
        ...(options.media.mediaType
          ? { mediaType: options.media.mediaType }
          : {}),
        bytes,
      },
    ];
  } catch {
    if (options.attempt < 3 && !options.signal?.aborted)
      throw new Error("DingTalk attachment retry");
    return [];
  }
}
