import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { readBoundedBytes } from "@linger/service-kit/channel-bridge";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import type { OutboundDisarmPhysicalSendHook } from "../../adapter.js";
import type { ChannelConnectivityTestResult } from "../types.js";
import {
  assertSafeSelfHostedUrl,
  cancelSelfHostedResponseBody,
  fetchSelfHosted,
  selfHostedPath,
  SelfHostedUrlError,
  type SelfHostedLookup,
} from "../selfhosted-url.js";
import {
  MATTERMOST_API_PREFIX,
  MATTERMOST_MAX_API_RESPONSE_BYTES,
  MattermostAmbiguousDeliveryError,
  MattermostApiError,
  MattermostIntentCasConflictError,
  MattermostPermanentError,
  MattermostPreSendBlockedError,
  redactMattermostToken,
  type MattermostChannel,
  type MattermostFileInfo,
  type MattermostPost,
  type MattermostUser,
} from "./protocol.js";

export interface MattermostRestOptions {
  readonly serverUrl: string;
  readonly accessToken: string;
  readonly allowPrivateNetwork?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly lookupImpl?: SelfHostedLookup;
  readonly abortSignal?: AbortSignal;
  readonly beforeAttempt?: (signal?: AbortSignal) => Promise<boolean>;
  readonly beforePhysicalSend?: (signal?: AbortSignal) => Promise<boolean>;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
}
export interface MattermostRequestOptions extends MattermostRestOptions {
  readonly method?: "GET" | "POST";
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly activityKind: "auth" | "sync" | "text" | "media";
  readonly nonIdempotentDelivery?: boolean;
}
const decoder = new TextDecoder();

function makeSignal(
  options: Pick<
    MattermostRequestOptions,
    "serverUrl" | "activityKind" | "abortSignal"
  >,
) {
  const airgap = new AbortController();
  const host = new URL(options.serverUrl).hostname;
  const off = onNodeAirgapChange((enabled) => {
    if (enabled && !airgap.signal.aborted) {
      recordNodeAirgapBlocked("channel", options.activityKind, host);
      airgap.abort(
        new AirgapBlockedError("Air-Gapped Mode blocked Mattermost traffic."),
      );
    }
  });
  if (isNodeAirgapBlockingOutbound())
    airgap.abort(
      new AirgapBlockedError("Air-Gapped Mode blocked Mattermost traffic."),
    );
  return {
    airgap,
    off,
    signal: options.abortSignal
      ? AbortSignal.any([options.abortSignal, airgap.signal])
      : airgap.signal,
    host,
  };
}

function apiError(
  path: string,
  status: number,
  body: unknown,
  ambiguous: boolean,
): MattermostApiError {
  const message =
    body &&
    typeof body === "object" &&
    typeof (body as Record<string, unknown>).message === "string"
      ? String((body as Record<string, unknown>).message)
      : `HTTP ${String(status)}`;
  return new MattermostApiError({
    path,
    httpStatus: status,
    message,
    ambiguousDelivery: ambiguous,
    confirmedNotSent:
      !ambiguous && status >= 400 && status < 500 && status !== 408,
  });
}

function makePreSendAbortError(path: string): MattermostApiError {
  return new MattermostApiError({
    path,
    httpStatus: 0,
    message: "Mattermost request was aborted before sending.",
    retryable: false,
    confirmedNotSent: true,
    ambiguousDelivery: false,
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function disarmAfterConfirmedNotSent(
  hook: OutboundDisarmPhysicalSendHook | undefined,
  path: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!hook) return;
  let result: Awaited<ReturnType<OutboundDisarmPhysicalSendHook>>;
  try {
    result = await hook(signal);
  } catch {
    throw new MattermostIntentCasConflictError(path);
  }
  if (result !== true && result !== "disarmed")
    throw new MattermostIntentCasConflictError(path);
}

export async function mattermostRequest<T>(
  options: MattermostRequestOptions,
): Promise<T> {
  const base = assertSafeSelfHostedUrl(
    options.serverUrl,
    options.allowPrivateNetwork,
  );
  const url = selfHostedPath(base, options.path);
  const guarded = makeSignal({ ...options, serverUrl: base });
  let started = false;
  let sentBytes = 0;
  try {
    if (guarded.signal.aborted || isNodeAirgapBlockingOutbound())
      throw new MattermostPreSendBlockedError("Air-Gapped Mode is active.");
    if (options.beforeAttempt && !(await options.beforeAttempt(guarded.signal)))
      throw new MattermostPreSendBlockedError(
        "Mattermost binding is no longer authorized.",
      );
    if (
      options.beforePhysicalSend &&
      !(await options.beforePhysicalSend(guarded.signal))
    )
      throw new MattermostPreSendBlockedError(
        "Mattermost send was disarmed before the request.",
      );
    const serialized =
      options.body === undefined ? undefined : JSON.stringify(options.body);
    sentBytes = serialized
      ? new TextEncoder().encode(serialized).byteLength
      : 0;
    const response = await fetchSelfHosted(
      url,
      {
        method: options.method ?? "GET",
        headers: {
          authorization: `Bearer ${options.accessToken}`,
          ...(serialized ? { "content-type": "application/json" } : {}),
        },
        ...(serialized ? { body: serialized } : {}),
        redirect: "manual",
        signal: guarded.signal,
      },
      options.allowPrivateNetwork,
      options.fetchImpl,
      options.lookupImpl,
      () => {
        started = true;
      },
    );
    let raw: Uint8Array;
    try {
      const responseConfirmedNotSent =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408;
      if (responseConfirmedNotSent)
        await disarmAfterConfirmedNotSent(
          options.disarmPhysicalSend,
          options.path,
          guarded.signal,
        );
      try {
        raw =
          (await readBoundedBytes(
            response,
            MATTERMOST_MAX_API_RESPONSE_BYTES,
          )) ?? new Uint8Array();
      } catch (error) {
        if (responseConfirmedNotSent)
          throw apiError(options.path, response.status, undefined, false);
        throw error;
      }
    } finally {
      cancelSelfHostedResponseBody(response);
    }
    let payload: unknown;
    try {
      payload = raw.byteLength ? JSON.parse(decoder.decode(raw)) : undefined;
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      const error = apiError(
        options.path,
        response.status,
        payload,
        Boolean(options.nonIdempotentDelivery && response.status >= 500),
      );
      if (response.status === 401 || response.status === 403)
        throw new MattermostPermanentError(
          response.status === 401
            ? "MATTERMOST_AUTH_EXPIRED"
            : "MATTERMOST_FORBIDDEN",
          "Mattermost rejected the configured access token.",
        );
      throw error;
    }
    if (options.nonIdempotentDelivery && !payload)
      throw new MattermostAmbiguousDeliveryError(
        options.path,
        "successful response did not contain a delivery body",
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: serialized ? new TextEncoder().encode(serialized).byteLength : 0,
      received: raw.byteLength,
      state: "complete",
    });
    return payload as T;
  } catch (error) {
    let normalizedError =
      error instanceof SelfHostedUrlError
        ? new MattermostPermanentError(error.errorCode, error.message)
        : error;
    if (
      options.nonIdempotentDelivery &&
      !started &&
      (guarded.signal.aborted || isAbortError(error)) &&
      !(error instanceof AirgapBlockedError) &&
      !(error instanceof MattermostPreSendBlockedError)
    )
      normalizedError = makePreSendAbortError(options.path);
    const interruptedAfterSend =
      (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
      started &&
      options.nonIdempotentDelivery;
    if (interruptedAfterSend)
      normalizedError = new MattermostAmbiguousDeliveryError(
        options.path,
        "Mattermost request was interrupted after sending began.",
      );
    if (
      (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
      !interruptedAfterSend
    ) {
      recordNodeNetworkActivity({
        source: "channel",
        kind: options.activityKind,
        targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
        boundary: "internet",
        sent: 0,
        received: 0,
        state: "cancelled",
      });
      throw new AirgapBlockedError(
        "Air-Gapped Mode blocked Mattermost traffic.",
      );
    }
    if (
      started &&
      options.nonIdempotentDelivery &&
      !(normalizedError instanceof MattermostApiError) &&
      !(normalizedError instanceof MattermostPermanentError) &&
      !(normalizedError instanceof MattermostPreSendBlockedError) &&
      !(normalizedError instanceof AirgapBlockedError)
    )
      normalizedError = new MattermostAmbiguousDeliveryError(
        options.path,
        redactMattermostToken(String(error), options.accessToken),
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: started ? sentBytes : 0,
      received: 0,
      state:
        guarded.airgap.signal.aborted || options.abortSignal?.aborted
          ? "cancelled"
          : "failed",
    });
    throw normalizedError;
  } finally {
    guarded.off();
  }
}

export async function mattermostWhoAmI(
  options: MattermostRestOptions,
): Promise<MattermostUser> {
  return mattermostRequest<MattermostUser>({
    ...options,
    path: `${MATTERMOST_API_PREFIX}/users/me`,
    activityKind: "auth",
  });
}
export async function mattermostGetDirectChannel(
  options: MattermostRestOptions & {
    readonly botId: string;
    readonly ownerId: string;
  },
): Promise<MattermostChannel> {
  return mattermostRequest<MattermostChannel>({
    ...options,
    method: "POST",
    path: `${MATTERMOST_API_PREFIX}/channels/direct`,
    body: { user_ids: [options.botId, options.ownerId] },
    activityKind: "auth",
    nonIdempotentDelivery: true,
  });
}
export async function mattermostCreatePost(
  options: MattermostRestOptions & {
    readonly channelId: string;
    readonly message: string;
    readonly rootId?: string;
  },
): Promise<MattermostPost> {
  return mattermostRequest<MattermostPost>({
    ...options,
    method: "POST",
    path: `${MATTERMOST_API_PREFIX}/posts`,
    body: {
      channel_id: options.channelId,
      message: options.message,
      ...(options.rootId ? { root_id: options.rootId } : {}),
    },
    activityKind: "text",
    nonIdempotentDelivery: true,
  });
}

export async function mattermostGetChannel(
  options: MattermostRestOptions & { readonly channelId: string },
): Promise<MattermostChannel> {
  if (!/^[A-Za-z0-9_-]+$/u.test(options.channelId))
    throw new MattermostPermanentError(
      "INVALID_CHANNEL_ID",
      "Mattermost channel ID is invalid.",
    );
  const channel = await mattermostRequest<MattermostChannel>({
    ...options,
    path: `${MATTERMOST_API_PREFIX}/channels/${encodeURIComponent(options.channelId)}`,
    activityKind: "auth",
  });
  if (channel.type !== "D")
    throw new MattermostPermanentError(
      "MATTERMOST_NOT_DIRECT_CHANNEL",
      "Mattermost channel is not a direct message.",
    );
  return channel;
}

export async function mattermostDownloadFile(
  options: MattermostRestOptions & {
    readonly fileId: string;
    readonly maxBytes?: number;
  },
): Promise<{ readonly bytes: Uint8Array; readonly info?: MattermostFileInfo }> {
  if (!/^[A-Za-z0-9_-]+$/u.test(options.fileId))
    throw new MattermostPermanentError(
      "INVALID_FILE_ID",
      "Mattermost file ID is invalid.",
    );
  const base = assertSafeSelfHostedUrl(
    options.serverUrl,
    options.allowPrivateNetwork,
  );
  const path = `${MATTERMOST_API_PREFIX}/files/${encodeURIComponent(options.fileId)}`;
  const url = selfHostedPath(base, path);
  const guarded = makeSignal({
    ...options,
    serverUrl: base,
    activityKind: "media",
  });
  try {
    if (guarded.signal.aborted || isNodeAirgapBlockingOutbound())
      throw new AirgapBlockedError("Air-Gapped Mode blocked Mattermost media.");
    const response = await fetchSelfHosted(
      url,
      {
        method: "GET",
        headers: { authorization: `Bearer ${options.accessToken}` },
        redirect: "manual",
        signal: guarded.signal,
      },
      options.allowPrivateNetwork,
      options.fetchImpl,
      options.lookupImpl,
    );
    let bytes: Uint8Array | undefined;
    try {
      if (!response.ok)
        throw apiError(
          path,
          response.status,
          undefined,
          response.status >= 500,
        );
      bytes = await readBoundedBytes(
        response,
        options.maxBytes ?? 20 * 1024 * 1024,
      );
    } finally {
      cancelSelfHostedResponseBody(response);
    }
    if (!bytes)
      throw new MattermostPermanentError(
        "MEDIA_TOO_LARGE",
        "Mattermost media exceeds the configured download limit.",
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: 0,
      received: bytes.byteLength,
      state: "complete",
    });
    return { bytes };
  } catch (error) {
    const normalizedError =
      error instanceof SelfHostedUrlError
        ? new MattermostPermanentError(error.errorCode, error.message)
        : error;
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: 0,
      received: 0,
      state: guarded.airgap.signal.aborted ? "cancelled" : "failed",
    });
    throw normalizedError;
  } finally {
    guarded.off();
  }
}
export async function mattermostUploadFile(
  options: MattermostRestOptions & {
    readonly channelId: string;
    readonly bytes: Uint8Array;
    readonly filename: string;
    readonly mediaType?: string;
  },
): Promise<{ readonly file_infos?: readonly MattermostFileInfo[] }> {
  if (options.bytes.byteLength > 50 * 1024 * 1024)
    throw new MattermostPreSendBlockedError(
      "Media exceeds the Mattermost upload limit.",
    );
  const base = assertSafeSelfHostedUrl(
    options.serverUrl,
    options.allowPrivateNetwork,
  );
  const url = selfHostedPath(base, `${MATTERMOST_API_PREFIX}/files`);
  const guarded = makeSignal({
    ...options,
    serverUrl: base,
    activityKind: "media",
  });
  const form = new FormData();
  form.append("channel_id", options.channelId);
  form.append(
    "files",
    new Blob([options.bytes as unknown as ArrayBuffer], {
      type: options.mediaType || "application/octet-stream",
    }),
    options.filename,
  );
  let started = false;
  try {
    if (guarded.signal.aborted || isNodeAirgapBlockingOutbound())
      throw new MattermostPreSendBlockedError(
        "Air-Gapped Mode blocked Mattermost media.",
      );
    if (options.beforeAttempt && !(await options.beforeAttempt(guarded.signal)))
      throw new MattermostPreSendBlockedError(
        "Mattermost media send was disarmed.",
      );
    if (
      options.beforePhysicalSend &&
      !(await options.beforePhysicalSend(guarded.signal))
    )
      throw new MattermostPreSendBlockedError(
        "Mattermost media send was disarmed before the request.",
      );
    const response = await fetchSelfHosted(
      url,
      {
        method: "POST",
        headers: { authorization: `Bearer ${options.accessToken}` },
        body: form,
        redirect: "manual",
        signal: guarded.signal,
      },
      options.allowPrivateNetwork,
      options.fetchImpl,
      options.lookupImpl,
      () => {
        started = true;
      },
    );
    let raw: Uint8Array;
    try {
      const responseConfirmedNotSent =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408;
      if (responseConfirmedNotSent)
        await disarmAfterConfirmedNotSent(
          options.disarmPhysicalSend,
          `${MATTERMOST_API_PREFIX}/files`,
          guarded.signal,
        );
      try {
        raw =
          (await readBoundedBytes(
            response,
            MATTERMOST_MAX_API_RESPONSE_BYTES,
          )) ?? new Uint8Array();
      } catch (error) {
        if (responseConfirmedNotSent)
          throw apiError(
            `${MATTERMOST_API_PREFIX}/files`,
            response.status,
            undefined,
            false,
          );
        throw error;
      }
    } finally {
      cancelSelfHostedResponseBody(response);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(decoder.decode(raw));
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      const uploadError = apiError(
        `${MATTERMOST_API_PREFIX}/files`,
        response.status,
        payload,
        response.status >= 500,
      );
      if (response.status === 401 || response.status === 403)
        throw new MattermostPermanentError(
          response.status === 401
            ? "MATTERMOST_AUTH_EXPIRED"
            : "MATTERMOST_FORBIDDEN",
          "Mattermost rejected the configured access token.",
        );
      throw uploadError;
    }
    if (!payload)
      throw new MattermostAmbiguousDeliveryError(
        `${MATTERMOST_API_PREFIX}/files`,
        "successful upload response did not contain file information",
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: options.bytes.byteLength,
      received: raw?.byteLength ?? 0,
      state: "complete",
    });
    return payload;
  } catch (error) {
    let normalizedError =
      error instanceof SelfHostedUrlError
        ? new MattermostPermanentError(error.errorCode, error.message)
        : error;
    if (
      !started &&
      (guarded.signal.aborted || isAbortError(error)) &&
      !(error instanceof AirgapBlockedError) &&
      !(error instanceof MattermostPreSendBlockedError)
    )
      normalizedError = makePreSendAbortError(`${MATTERMOST_API_PREFIX}/files`);
    const interruptedAfterSend =
      (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
      started;
    if (interruptedAfterSend)
      normalizedError = new MattermostAmbiguousDeliveryError(
        `${MATTERMOST_API_PREFIX}/files`,
        "Mattermost media upload was interrupted after sending began.",
      );
    if (
      (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
      !interruptedAfterSend
    ) {
      recordNodeNetworkActivity({
        source: "channel",
        kind: "media",
        targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
        boundary: "internet",
        sent: 0,
        received: 0,
        state: "cancelled",
      });
      throw new AirgapBlockedError("Air-Gapped Mode blocked Mattermost media.");
    }
    if (
      started &&
      !(normalizedError instanceof MattermostApiError) &&
      !(normalizedError instanceof MattermostPermanentError) &&
      !(normalizedError instanceof MattermostPreSendBlockedError) &&
      !(normalizedError instanceof AirgapBlockedError)
    )
      normalizedError = new MattermostAmbiguousDeliveryError(
        `${MATTERMOST_API_PREFIX}/files`,
        redactMattermostToken(String(error), options.accessToken),
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: `${guarded.host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: started ? options.bytes.byteLength : 0,
      received: 0,
      state:
        guarded.airgap.signal.aborted || options.abortSignal?.aborted
          ? "cancelled"
          : "failed",
    });
    throw normalizedError;
  } finally {
    guarded.off();
  }
}

export async function testMattermostConnection(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | undefined,
  deps: {
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  },
): Promise<ChannelConnectivityTestResult> {
  const serverUrl =
    typeof credentials.server_url === "string"
      ? credentials.server_url.trim()
      : "";
  const accessToken =
    typeof credentials.access_token === "string"
      ? credentials.access_token.trim()
      : "";
  const allowPrivateNetwork = config?.allow_private_network === true;
  if (!serverUrl || !accessToken)
    return {
      ok: false,
      errorCode: "INVALID_MATTERMOST_CREDENTIALS",
      message: "Enter the Mattermost server URL and bot access token.",
    };
  try {
    const me = await mattermostWhoAmI({
      serverUrl,
      accessToken,
      allowPrivateNetwork,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.signal ? { abortSignal: deps.signal } : {}),
    });
    return {
      ok: true,
      botId: me.id,
      botUsername: me.username,
      displayLabel: me.username ? `@${me.username}` : "Mattermost",
    };
  } catch (error) {
    if (
      error instanceof MattermostApiError &&
      (error.httpStatus === 401 || error.httpStatus === 403)
    )
      return {
        ok: false,
        errorCode: "MATTERMOST_AUTH_EXPIRED",
        message: "Mattermost rejected this access token.",
      };
    if (error instanceof MattermostPermanentError)
      return {
        ok: false,
        errorCode: error.errorCode,
        message: error.message,
      };
    if (error instanceof SelfHostedUrlError)
      return {
        ok: false,
        errorCode: error.errorCode,
        message: error.message,
      };
    if (
      error instanceof AirgapBlockedError ||
      (error instanceof MattermostPreSendBlockedError &&
        isNodeAirgapBlockingOutbound())
    )
      return {
        ok: false,
        errorCode: "AIRGAP_BLOCKED",
        message: "Air-Gapped Mode is active. Turn it off to test Mattermost.",
      };
    return {
      ok: false,
      errorCode: "MATTERMOST_NETWORK_ERROR",
      message: "Could not reach the Mattermost server.",
    };
  }
}
