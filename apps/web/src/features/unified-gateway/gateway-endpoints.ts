import type { DesktopUnifiedGatewayEndpoints } from "@/app/desktop-shell";

export const DEFAULT_GATEWAY_PORT = 23333;

export interface PartialGatewayPortStatus {
  readonly boundPort?: number | null;
  readonly port?: number | null;
}

export interface PartialGatewayEndpointsStatus extends PartialGatewayPortStatus {
  readonly baseUrl?: string | null;
  readonly endpoints?: Partial<DesktopUnifiedGatewayEndpoints> | null;
}

export interface ResolvedGatewayEndpoints {
  readonly base: string;
  readonly models: string;
  readonly openaiChat: string;
  readonly openaiResponses: string;
  readonly anthropicMessages: string;
  readonly openaiEmbeddings: string;
  readonly audioTranscriptions: string;
  readonly audioSpeech: string;
  readonly imagesGenerations: string;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveGatewayPort(
  port: unknown,
  fallback = DEFAULT_GATEWAY_PORT,
): number {
  return typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535
    ? port
    : fallback;
}

export function resolveEffectiveGatewayPort(
  status: PartialGatewayPortStatus | null | undefined,
): number {
  if (!status) return DEFAULT_GATEWAY_PORT;
  const boundPort = resolveGatewayPort(status.boundPort, 0);
  return boundPort > 0 ? boundPort : resolveGatewayPort(status.port);
}

export function resolveGatewayEndpoints(
  status: PartialGatewayEndpointsStatus,
): ResolvedGatewayEndpoints {
  const fallbackBase = `http://127.0.0.1:${resolveEffectiveGatewayPort(status)}/v1`;
  const endpoints = status.endpoints ?? undefined;
  const rawBase =
    nonEmptyString(endpoints?.base) ??
    nonEmptyString(status.baseUrl) ??
    fallbackBase;
  const base = rawBase.replace(/\/+$/, "") || fallbackBase;

  return {
    base,
    models: nonEmptyString(endpoints?.models) ?? `${base}/models`,
    openaiChat:
      nonEmptyString(endpoints?.openaiChat) ?? `${base}/chat/completions`,
    openaiResponses:
      nonEmptyString(endpoints?.openaiResponses) ?? `${base}/responses`,
    anthropicMessages:
      nonEmptyString(endpoints?.anthropicMessages) ?? `${base}/messages`,
    openaiEmbeddings:
      nonEmptyString(endpoints?.openaiEmbeddings) ?? `${base}/embeddings`,
    audioTranscriptions:
      nonEmptyString(endpoints?.audioTranscriptions) ??
      `${base}/audio/transcriptions`,
    audioSpeech:
      nonEmptyString(endpoints?.audioSpeech) ?? `${base}/audio/speech`,
    imagesGenerations:
      nonEmptyString(endpoints?.imagesGenerations) ??
      `${base}/images/generations`,
  };
}
