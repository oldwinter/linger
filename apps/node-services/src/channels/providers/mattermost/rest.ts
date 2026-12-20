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
import { assertSafeSelfHostedUrl, selfHostedPath } from "../selfhosted-url.js";
import {
  MATTERMOST_API_PREFIX,
  MATTERMOST_MAX_API_RESPONSE_BYTES,
  MattermostAmbiguousDeliveryError,
  MattermostApiError,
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

export async function mattermostRequest<T>(
  options: MattermostRequestOptions,
): Promise<T> {
  const base = assertSafeSelfHostedUrl(
    options.serverUrl,
    options.allowPrivateNetwork,
  );
  const url = selfHostedPath(base, options.path);
  const guarded = makeSignal({ ...options, serverUrl: base });
  const fetchImpl = options.fetchImpl ?? fetch;
  let started = false;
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
    started = true;
    const serialized =
      options.body === undefined ? undefined : JSON.stringify(options.body);
    const response = await fetchImpl(url, {
      method: options.method ?? "GET",
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        ...(serialized ? { "content-type": "application/json" } : {}),
      },
      ...(serialized ? { body: serialized } : {}),
      redirect: "manual",
      signal: guarded.signal,
    });
    const raw =
      (await readBoundedBytes(response, MATTERMOST_MAX_API_RESPONSE_BYTES)) ??
      new Uint8Array();
    let payload: unknown;
    try {
      payload = raw.byteLength ? JSON.parse(decoder.decode(raw)) : undefined;
    } catch {
      payload = undefined;
    }
    if (!response.ok)
      throw apiError(
        options.path,
        response.status,
        payload,
        Boolean(options.nonIdempotentDelivery && response.status >= 500),
      );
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
    if (
      started &&
      options.nonIdempotentDelivery &&
      !(error instanceof MattermostApiError) &&
      !(error instanceof MattermostPreSendBlockedError) &&
      !(error instanceof AirgapBlockedError)
    )
      throw new MattermostAmbiguousDeliveryError(
        options.path,
        redactMattermostToken(String(error), options.accessToken),
      );
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: `${guarded.host}${options.path}`,
      boundary: "internet",
      sent: 0,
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
  try {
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
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { authorization: `Bearer ${options.accessToken}` },
      body: form,
      redirect: "manual",
      signal: guarded.signal,
    });
    const raw =
      (await readBoundedBytes(response, MATTERMOST_MAX_API_RESPONSE_BYTES)) ??
      new Uint8Array();
    let payload: unknown;
    try {
      payload = JSON.parse(decoder.decode(raw));
    } catch {
      payload = undefined;
    }
    if (!response.ok)
      throw apiError(
        `${MATTERMOST_API_PREFIX}/files`,
        response.status,
        payload,
        response.status >= 500,
      );
    if (!payload)
      throw new MattermostAmbiguousDeliveryError(
        `${MATTERMOST_API_PREFIX}/files`,
        "successful upload response did not contain file information",
      );
    return payload;
  } catch (error) {
    if (
      !(error instanceof MattermostApiError) &&
      !(error instanceof MattermostPreSendBlockedError) &&
      !(error instanceof AirgapBlockedError)
    )
      throw new MattermostAmbiguousDeliveryError(
        `${MATTERMOST_API_PREFIX}/files`,
        redactMattermostToken(String(error), options.accessToken),
      );
    throw error;
  } finally {
    guarded.off();
  }
}

export async function testMattermostConnection(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | undefined,
  deps: { readonly fetchImpl?: typeof fetch },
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
    if (
      error instanceof MattermostPreSendBlockedError ||
      error instanceof AirgapBlockedError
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
