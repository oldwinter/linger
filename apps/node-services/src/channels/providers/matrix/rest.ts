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
  redactSelfHostedSecret,
  selfHostedPath,
  SelfHostedUrlError,
  type SelfHostedLookup,
} from "../selfhosted-url.js";
import {
  MATRIX_API_PREFIX,
  MATRIX_MAX_API_RESPONSE_BYTES,
  MATRIX_MEDIA_PREFIX,
  MATRIX_MAX_INBOUND_MEDIA_BYTES,
  MatrixAmbiguousDeliveryError,
  MatrixApiError,
  MatrixIntentCasConflictError,
  MatrixPermanentError,
  MatrixPreSendBlockedError,
  redactMatrixToken,
  type MatrixRoomEvent,
  type MatrixSendResponse,
  type MatrixSyncResponse,
  type MatrixUploadResponse,
  type MatrixUser,
} from "./protocol.js";

export interface MatrixRestOptions {
  readonly homeserverUrl: string;
  readonly accessToken: string;
  readonly allowPrivateNetwork?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly lookupImpl?: SelfHostedLookup;
  readonly abortSignal?: AbortSignal;
  readonly beforeAttempt?: (signal?: AbortSignal) => Promise<boolean>;
  readonly beforePhysicalSend?: (signal?: AbortSignal) => Promise<boolean>;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
}

export interface MatrixRequestOptions extends MatrixRestOptions {
  readonly method?: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly activityKind: "auth" | "sync" | "text" | "media";
  readonly nonIdempotentDelivery?: boolean;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function guardedSignal(
  caller: AbortSignal | undefined,
  kind: string,
  host: string,
) {
  const airgap = new AbortController();
  const off = onNodeAirgapChange((enabled) => {
    if (enabled && !airgap.signal.aborted) {
      recordNodeAirgapBlocked("channel", kind, host);
      airgap.abort(
        new AirgapBlockedError("Air-Gapped Mode blocked Matrix traffic."),
      );
    }
  });
  if (isNodeAirgapBlockingOutbound())
    airgap.abort(
      new AirgapBlockedError("Air-Gapped Mode blocked Matrix traffic."),
    );
  const signal = caller
    ? AbortSignal.any([caller, airgap.signal])
    : airgap.signal;
  return { signal, airgap, off };
}

async function beforeMatrixAttempt(
  options: MatrixRequestOptions,
  signal: AbortSignal,
): Promise<void> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked(
      "channel",
      options.activityKind,
      new URL(options.homeserverUrl).hostname,
    );
    throw new MatrixPreSendBlockedError("Air-Gapped Mode is active.");
  }
  if (signal.aborted)
    throw new MatrixPreSendBlockedError(
      "Matrix request was aborted before sending.",
    );
  if (options.beforeAttempt && !(await options.beforeAttempt(signal))) {
    throw new MatrixPreSendBlockedError(
      "Matrix channel binding is no longer authorized.",
    );
  }
  if (signal.aborted || isNodeAirgapBlockingOutbound())
    throw new MatrixPreSendBlockedError(
      "Matrix request was aborted before sending.",
    );
}

function makeError(
  path: string,
  status: number,
  payload: unknown,
  ambiguous: boolean,
): MatrixApiError {
  const body =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : {};
  const code = typeof body.errcode === "string" ? body.errcode : undefined;
  const message =
    typeof body.error === "string" ? body.error : `HTTP ${String(status)}`;
  return new MatrixApiError({
    path,
    httpStatus: status,
    ...(code ? { matrixCode: code } : {}),
    message,
    ambiguousDelivery: ambiguous,
    confirmedNotSent:
      !ambiguous && status >= 400 && status < 500 && status !== 408,
  });
}

function makePreSendAbortError(path: string): MatrixApiError {
  return new MatrixApiError({
    path,
    httpStatus: 0,
    message: "Matrix request was aborted before sending.",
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
    throw new MatrixIntentCasConflictError(path);
  }
  if (result !== true && result !== "disarmed")
    throw new MatrixIntentCasConflictError(path);
}

export async function matrixRequest<T>(
  options: MatrixRequestOptions,
): Promise<T> {
  const base = assertSafeSelfHostedUrl(
    options.homeserverUrl,
    options.allowPrivateNetwork,
  );
  const url = selfHostedPath(base, options.path);
  const host = new URL(base).hostname;
  const method = options.method ?? "GET";
  const serialized =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  const sentBytes = serialized ? textEncoder.encode(serialized).byteLength : 0;
  const guarded = guardedSignal(
    options.abortSignal,
    options.activityKind,
    host,
  );
  let physicalFetchStarted = false;
  try {
    await beforeMatrixAttempt(options, guarded.signal);
    if (options.beforePhysicalSend) {
      const armed = await options.beforePhysicalSend(guarded.signal);
      if (!armed)
        throw new MatrixPreSendBlockedError(
          "Matrix send was disarmed before the request.",
        );
    }
    if (guarded.signal.aborted || isNodeAirgapBlockingOutbound())
      throw new MatrixPreSendBlockedError(
        "Matrix request was aborted before sending.",
      );
    let response: Response;
    try {
      response = await fetchSelfHosted(
        url,
        {
          method,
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
          physicalFetchStarted = true;
        },
      );
    } catch (error) {
      if (
        (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
        options.nonIdempotentDelivery &&
        physicalFetchStarted
      )
        throw new MatrixAmbiguousDeliveryError(
          options.path,
          "Matrix request was interrupted after sending began.",
        );
      if (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound())
        throw new AirgapBlockedError("Air-Gapped Mode blocked Matrix traffic.");
      if (
        options.nonIdempotentDelivery &&
        !physicalFetchStarted &&
        (guarded.signal.aborted || isAbortError(error))
      )
        throw makePreSendAbortError(options.path);
      if (error instanceof SelfHostedUrlError)
        throw new MatrixPermanentError(error.errorCode, error.message);
      const knownOutcome =
        error instanceof MatrixApiError ||
        error instanceof MatrixPermanentError ||
        error instanceof MatrixPreSendBlockedError ||
        error instanceof AirgapBlockedError;
      if (
        options.nonIdempotentDelivery &&
        physicalFetchStarted &&
        !knownOutcome
      ) {
        throw new MatrixAmbiguousDeliveryError(
          options.path,
          redactMatrixToken(String(error), options.accessToken),
        );
      }
      if (knownOutcome) throw error;
      throw new Error(
        redactSelfHostedSecret(
          redactMatrixToken(String(error), options.accessToken),
          options.accessToken,
        ),
        { cause: error },
      );
    }
    let raw: Uint8Array;
    try {
      if (response.status >= 300 && response.status < 400)
        throw new MatrixApiError({
          path: options.path,
          httpStatus: response.status,
          message: "redirects are not followed",
          confirmedNotSent: !physicalFetchStarted,
        });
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
          (await readBoundedBytes(response, MATRIX_MAX_API_RESPONSE_BYTES)) ??
          new Uint8Array();
      } catch (error) {
        if (responseConfirmedNotSent)
          throw makeError(options.path, response.status, undefined, false);
        if (
          options.nonIdempotentDelivery &&
          physicalFetchStarted &&
          response.status >= 200 &&
          response.status < 600
        )
          throw new MatrixAmbiguousDeliveryError(
            options.path,
            "response body could not be read safely",
          );
        throw error;
      }
    } finally {
      cancelSelfHostedResponseBody(response);
    }
    let payload: unknown = undefined;
    if (raw.byteLength > 0) {
      try {
        payload = JSON.parse(textDecoder.decode(raw));
      } catch {
        payload = undefined;
      }
    }
    if (!response.ok) {
      const apiError = makeError(
        options.path,
        response.status,
        payload,
        Boolean(options.nonIdempotentDelivery && response.status >= 500),
      );
      if (
        response.status === 401 ||
        response.status === 403 ||
        apiError.matrixCode === "M_UNKNOWN_TOKEN" ||
        apiError.matrixCode === "M_FORBIDDEN"
      )
        throw new MatrixPermanentError(
          response.status === 401 || apiError.matrixCode === "M_UNKNOWN_TOKEN"
            ? "MATRIX_AUTH_EXPIRED"
            : "MATRIX_FORBIDDEN",
          "Matrix rejected the configured access token.",
        );
      throw apiError;
    }
    if (options.nonIdempotentDelivery && (payload === undefined || !payload))
      throw new MatrixAmbiguousDeliveryError(
        options.path,
        "successful response did not contain a delivery body",
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: `${host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: sentBytes,
      received: raw.byteLength,
      state: "complete",
    });
    return payload as T;
  } catch (error) {
    let normalizedError =
      error instanceof SelfHostedUrlError
        ? new MatrixPermanentError(error.errorCode, error.message)
        : error;
    if (
      options.nonIdempotentDelivery &&
      !physicalFetchStarted &&
      (guarded.signal.aborted || isAbortError(error)) &&
      !(error instanceof AirgapBlockedError) &&
      !(error instanceof MatrixPreSendBlockedError)
    )
      normalizedError = makePreSendAbortError(options.path);
    if (
      (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
      options.nonIdempotentDelivery &&
      physicalFetchStarted
    )
      normalizedError = new MatrixAmbiguousDeliveryError(
        options.path,
        "Matrix request was interrupted after sending began.",
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: `${host}${new URL(url).pathname}`,
      boundary: "internet",
      sent: physicalFetchStarted ? sentBytes : 0,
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

export async function matrixWhoAmI(
  options: MatrixRestOptions,
): Promise<MatrixUser> {
  return matrixRequest<MatrixUser>({
    ...options,
    path: `${MATRIX_API_PREFIX}/account/whoami`,
    activityKind: "auth",
  });
}

export async function matrixSync(
  options: MatrixRestOptions & {
    readonly since?: string;
    readonly timeoutMs?: number;
    readonly httpTimeoutMs?: number;
    readonly filter?: Record<string, unknown>;
  },
): Promise<MatrixSyncResponse> {
  const syncTimeoutMs = options.timeoutMs ?? 0;
  const params = new URLSearchParams({
    timeout: String(syncTimeoutMs),
  });
  if (options.since) params.set("since", options.since);
  if (options.filter) params.set("filter", JSON.stringify(options.filter));
  const httpTimeoutMs =
    options.httpTimeoutMs ?? Math.max(20_000, syncTimeoutMs + 15_000);
  const timeoutSignal = AbortSignal.timeout(httpTimeoutMs);
  const abortSignal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, timeoutSignal])
    : timeoutSignal;
  return matrixRequest<MatrixSyncResponse>({
    ...options,
    abortSignal,
    path: `${MATRIX_API_PREFIX}/sync?${params.toString()}`,
    activityKind: "sync",
  });
}

export async function matrixSendEvent(
  options: MatrixRestOptions & {
    readonly roomId: string;
    readonly txnId: string;
    readonly content: Record<string, unknown>;
  },
): Promise<MatrixSendResponse> {
  const room = encodeURIComponent(options.roomId);
  const txn = encodeURIComponent(options.txnId);
  return matrixRequest<MatrixSendResponse>({
    ...options,
    method: "PUT",
    path: `${MATRIX_API_PREFIX}/rooms/${room}/send/m.room.message/${txn}`,
    body: options.content,
    activityKind: "text",
    nonIdempotentDelivery: true,
  });
}

export async function matrixUploadMedia(
  options: MatrixRestOptions & {
    readonly bytes: Uint8Array;
    readonly mediaType?: string;
    readonly filename?: string;
  },
): Promise<MatrixUploadResponse> {
  if (options.bytes.byteLength > 50 * 1024 * 1024)
    throw new MatrixPreSendBlockedError(
      "Media exceeds the Matrix upload limit.",
    );
  const base = assertSafeSelfHostedUrl(
    options.homeserverUrl,
    options.allowPrivateNetwork,
  );
  const url =
    selfHostedPath(base, `${MATRIX_MEDIA_PREFIX}/upload`) +
    (options.filename
      ? `?filename=${encodeURIComponent(options.filename)}`
      : "");
  const guarded = guardedSignal(
    options.abortSignal,
    "media",
    new URL(base).hostname,
  );
  let started = false;
  try {
    await beforeMatrixAttempt(
      { ...options, path: MATRIX_MEDIA_PREFIX, activityKind: "media" },
      guarded.signal,
    );
    if (
      options.beforePhysicalSend &&
      !(await options.beforePhysicalSend(guarded.signal))
    )
      throw new MatrixPreSendBlockedError(
        "Matrix media send was disarmed before the request.",
      );
    const res = await fetchSelfHosted(
      url,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.accessToken}`,
          "content-type": options.mediaType || "application/octet-stream",
        },
        body: options.bytes as unknown as BodyInit,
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
    let raw: Uint8Array | undefined;
    try {
      const responseConfirmedNotSent =
        res.status >= 400 && res.status < 500 && res.status !== 408;
      if (responseConfirmedNotSent)
        await disarmAfterConfirmedNotSent(
          options.disarmPhysicalSend,
          MATRIX_MEDIA_PREFIX,
          guarded.signal,
        );
      try {
        raw = await readBoundedBytes(res, MATRIX_MAX_API_RESPONSE_BYTES);
      } catch (error) {
        if (responseConfirmedNotSent)
          throw makeError(MATRIX_MEDIA_PREFIX, res.status, undefined, false);
        throw error;
      }
    } finally {
      cancelSelfHostedResponseBody(res);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(textDecoder.decode(raw ?? new Uint8Array()));
    } catch {
      payload = undefined;
    }
    if (!res.ok) {
      const uploadError = makeError(
        MATRIX_MEDIA_PREFIX,
        res.status,
        payload,
        started && res.status >= 500,
      );
      if (
        res.status === 401 ||
        res.status === 403 ||
        uploadError.matrixCode === "M_UNKNOWN_TOKEN" ||
        uploadError.matrixCode === "M_FORBIDDEN"
      )
        throw new MatrixPermanentError(
          res.status === 401 || uploadError.matrixCode === "M_UNKNOWN_TOKEN"
            ? "MATRIX_AUTH_EXPIRED"
            : "MATRIX_FORBIDDEN",
          "Matrix rejected the configured access token.",
        );
      throw uploadError;
    }
    if (!payload)
      throw new MatrixAmbiguousDeliveryError(
        MATRIX_MEDIA_PREFIX,
        "successful media response did not contain a content URI",
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: `${new URL(base).hostname}${new URL(url).pathname}`,
      boundary: "internet",
      sent: options.bytes.byteLength,
      received: raw?.byteLength ?? 0,
      state: "complete",
    });
    return payload;
  } catch (error) {
    let normalizedError =
      error instanceof SelfHostedUrlError
        ? new MatrixPermanentError(error.errorCode, error.message)
        : error;
    if (
      !started &&
      (guarded.signal.aborted || isAbortError(error)) &&
      !(error instanceof AirgapBlockedError) &&
      !(error instanceof MatrixPreSendBlockedError)
    )
      normalizedError = makePreSendAbortError(MATRIX_MEDIA_PREFIX);
    if (
      (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
      !started
    ) {
      recordNodeNetworkActivity({
        source: "channel",
        kind: "media",
        targetUrlOrHost: `${new URL(base).hostname}${new URL(url).pathname}`,
        boundary: "internet",
        sent: 0,
        received: 0,
        state: "cancelled",
      });
    }
    if (
      (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound()) &&
      started
    )
      normalizedError = new MatrixAmbiguousDeliveryError(
        MATRIX_MEDIA_PREFIX,
        "Matrix media upload was interrupted after sending began.",
      );
    if (
      started &&
      !(normalizedError instanceof MatrixApiError) &&
      !(normalizedError instanceof MatrixPermanentError) &&
      !(normalizedError instanceof MatrixPreSendBlockedError) &&
      !(normalizedError instanceof AirgapBlockedError)
    )
      normalizedError = new MatrixAmbiguousDeliveryError(
        MATRIX_MEDIA_PREFIX,
        redactMatrixToken(String(error), options.accessToken),
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: `${new URL(base).hostname}${new URL(url).pathname}`,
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

export async function matrixDownloadMedia(
  options: MatrixRestOptions & {
    readonly contentUri: string;
    readonly maxBytes?: number;
  },
): Promise<Uint8Array> {
  const match = /^mxc:\/\/([^/]+)\/([^/]+)$/u.exec(options.contentUri.trim());
  if (!match)
    throw new MatrixPermanentError(
      "INVALID_MEDIA_URL",
      "Matrix media URI is invalid.",
    );
  const server = match[1]!;
  const mediaId = match[2]!;
  if (
    !/^[A-Za-z0-9._:-]+$/u.test(server) ||
    !/^[A-Za-z0-9._~-]+$/u.test(mediaId) ||
    server.includes("..") ||
    mediaId.includes("..")
  )
    throw new MatrixPermanentError(
      "INVALID_MEDIA_URL",
      "Matrix media URI contains an unsafe path segment.",
    );
  const base = assertSafeSelfHostedUrl(
    options.homeserverUrl,
    options.allowPrivateNetwork,
  );
  const guarded = guardedSignal(
    options.abortSignal,
    "media",
    new URL(base).hostname,
  );
  const maxBytes = options.maxBytes ?? MATRIX_MAX_INBOUND_MEDIA_BYTES;
  const paths = [
    `${MATRIX_API_PREFIX.replace("/v3", "/v1")}/media/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
    `${MATRIX_MEDIA_PREFIX}/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
  ];
  try {
    for (const path of paths) {
      if (guarded.signal.aborted || isNodeAirgapBlockingOutbound())
        throw new AirgapBlockedError("Air-Gapped Mode blocked Matrix media.");
      const url = selfHostedPath(base, path);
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
        if (response.status === 404 && path !== paths[paths.length - 1])
          continue;
        if (!response.ok)
          throw new MatrixApiError({
            path,
            httpStatus: response.status,
            message: "Matrix media download failed.",
            confirmedNotSent: true,
          });
        bytes = await readBoundedBytes(response, maxBytes);
      } finally {
        cancelSelfHostedResponseBody(response);
      }
      if (!bytes)
        throw new MatrixPermanentError(
          "MEDIA_TOO_LARGE",
          "Matrix media exceeds the configured download limit.",
        );
      recordNodeNetworkActivity({
        source: "channel",
        kind: "media",
        targetUrlOrHost: `${new URL(base).hostname}${new URL(url).pathname}`,
        boundary: "internet",
        sent: 0,
        received: bytes.byteLength,
        state: "complete",
      });
      return bytes;
    }
    throw new MatrixPermanentError(
      "MEDIA_NOT_FOUND",
      "Matrix media was not found.",
    );
  } catch (error) {
    const normalizedError =
      error instanceof SelfHostedUrlError
        ? new MatrixPermanentError(error.errorCode, error.message)
        : error;
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: `${new URL(base).hostname}${paths[0]}`,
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

export async function testMatrixConnection(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | undefined,
  deps: {
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  },
): Promise<ChannelConnectivityTestResult> {
  const homeserverUrl =
    typeof credentials.homeserver_url === "string"
      ? credentials.homeserver_url.trim()
      : "";
  const accessToken =
    typeof credentials.access_token === "string"
      ? credentials.access_token.trim()
      : "";
  const allowPrivate = config?.allow_private_network === true;
  if (!homeserverUrl || !accessToken)
    return {
      ok: false,
      errorCode: "INVALID_MATRIX_CREDENTIALS",
      message: "Enter the Matrix homeserver URL and access token.",
    };
  try {
    const me = await matrixWhoAmI({
      homeserverUrl,
      accessToken,
      allowPrivateNetwork: allowPrivate,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.signal ? { abortSignal: deps.signal } : {}),
    });
    const userId = typeof me.user_id === "string" ? me.user_id.trim() : "";
    return { ok: true, botId: userId, displayLabel: userId || "Matrix" };
  } catch (error) {
    if (
      error instanceof MatrixApiError &&
      (error.httpStatus === 401 || error.httpStatus === 403)
    )
      return {
        ok: false,
        errorCode: "MATRIX_AUTH_EXPIRED",
        message: "Matrix rejected this access token.",
      };
    if (error instanceof MatrixPermanentError)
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
      (error instanceof MatrixPreSendBlockedError &&
        isNodeAirgapBlockingOutbound())
    )
      return {
        ok: false,
        errorCode: "AIRGAP_BLOCKED",
        message: "Air-Gapped Mode is active. Turn it off to test Matrix.",
      };
    return {
      ok: false,
      errorCode: "MATRIX_NETWORK_ERROR",
      message: "Could not reach the Matrix homeserver.",
    };
  }
}

export type { MatrixRoomEvent };
