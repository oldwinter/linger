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
  redactSelfHostedSecret,
  selfHostedPath,
} from "../selfhosted-url.js";
import {
  MATRIX_API_PREFIX,
  MATRIX_MAX_API_RESPONSE_BYTES,
  MATRIX_MEDIA_PREFIX,
  MatrixAmbiguousDeliveryError,
  MatrixApiError,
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

export async function matrixRequest<T>(
  options: MatrixRequestOptions,
): Promise<T> {
  const base = assertSafeSelfHostedUrl(
    options.homeserverUrl,
    options.allowPrivateNetwork,
  );
  const url = selfHostedPath(base, options.path);
  const host = new URL(base).hostname;
  const fetchImpl = options.fetchImpl ?? fetch;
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
    physicalFetchStarted = true;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${options.accessToken}`,
          ...(serialized ? { "content-type": "application/json" } : {}),
        },
        ...(serialized ? { body: serialized } : {}),
        redirect: "manual",
        signal: guarded.signal,
      });
    } catch (error) {
      if (guarded.airgap.signal.aborted || isNodeAirgapBlockingOutbound())
        throw new AirgapBlockedError("Air-Gapped Mode blocked Matrix traffic.");
      if (options.nonIdempotentDelivery && physicalFetchStarted) {
        throw new MatrixAmbiguousDeliveryError(
          options.path,
          redactMatrixToken(String(error), options.accessToken),
        );
      }
      throw new Error(
        redactSelfHostedSecret(
          redactMatrixToken(String(error), options.accessToken),
          options.accessToken,
        ),
        { cause: error },
      );
    }
    if (response.status >= 300 && response.status < 400)
      throw new MatrixApiError({
        path: options.path,
        httpStatus: response.status,
        message: "redirects are not followed",
        confirmedNotSent: !physicalFetchStarted,
      });
    let raw: Uint8Array;
    try {
      raw =
        (await readBoundedBytes(response, MATRIX_MAX_API_RESPONSE_BYTES)) ??
        new Uint8Array();
    } catch (error) {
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
    let payload: unknown = undefined;
    if (raw.byteLength > 0) {
      try {
        payload = JSON.parse(textDecoder.decode(raw));
      } catch {
        payload = undefined;
      }
    }
    if (!response.ok)
      throw makeError(
        options.path,
        response.status,
        payload,
        Boolean(options.nonIdempotentDelivery && response.status >= 500),
      );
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
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: `${host}${options.path}`,
      boundary: "internet",
      sent: physicalFetchStarted ? sentBytes : 0,
      received: 0,
      state:
        guarded.airgap.signal.aborted || options.abortSignal?.aborted
          ? "cancelled"
          : "failed",
    });
    throw error;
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
  },
): Promise<MatrixSyncResponse> {
  const params = new URLSearchParams({
    timeout: String(options.timeoutMs ?? 0),
  });
  if (options.since) params.set("since", options.since);
  return matrixRequest<MatrixSyncResponse>({
    ...options,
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
  const fetchImpl = options.fetchImpl ?? fetch;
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
    started = true;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        "content-type": options.mediaType || "application/octet-stream",
      },
      body: options.bytes as unknown as BodyInit,
      redirect: "manual",
      signal: guarded.signal,
    });
    const raw = await readBoundedBytes(res, MATRIX_MAX_API_RESPONSE_BYTES);
    let payload: unknown;
    try {
      payload = JSON.parse(textDecoder.decode(raw));
    } catch {
      payload = undefined;
    }
    if (!res.ok)
      throw makeError(
        MATRIX_MEDIA_PREFIX,
        res.status,
        payload,
        started && res.status >= 500,
      );
    if (!payload)
      throw new MatrixAmbiguousDeliveryError(
        MATRIX_MEDIA_PREFIX,
        "successful media response did not contain a content URI",
      );
    return payload;
  } catch (error) {
    if (
      started &&
      !(error instanceof MatrixApiError) &&
      !(error instanceof MatrixPreSendBlockedError) &&
      !(error instanceof AirgapBlockedError)
    )
      throw new MatrixAmbiguousDeliveryError(
        MATRIX_MEDIA_PREFIX,
        redactMatrixToken(String(error), options.accessToken),
      );
    throw error;
  } finally {
    guarded.off();
  }
}

export async function testMatrixConnection(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | undefined,
  deps: { readonly fetchImpl?: typeof fetch },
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
    if (
      error instanceof MatrixPreSendBlockedError ||
      error instanceof AirgapBlockedError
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
