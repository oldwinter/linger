import { constants as fsConstants } from "node:fs";
import fsp from "node:fs/promises";
import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import {
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
} from "../companion/workspace-path-guard.js";
import type { DaemonControlRequester } from "../local-vaults.js";
import { isSseStreamClosed, MAX_ACTIVE_SSE_STREAMS } from "./events-sse.js";

export const FEATURE_HERDR_CORE_CONVERSATION_V2 = "herdr_core_conversation_v2";

export const VALID_IMAGE_NAME_RE = /^[0-9a-f]{32}\.(png|jpg|jpeg|webp|gif)$/u;
export const VALID_TOOL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;

const DEFAULT_STREAM_INTERVAL_MS = 350;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES_BIG = BigInt(MAX_IMAGE_BYTES);

export interface ConversationPageV2 {
  readonly supported: boolean;
  readonly agent?: string;
  readonly session_id?: string;
  readonly start: number;
  readonly end: number;
  readonly has_more: boolean;
  readonly items: readonly unknown[];
  readonly todos?: readonly unknown[];
  readonly queued?: readonly unknown[];
  readonly settings?: Record<string, unknown>;
  readonly pending_subagents?: readonly unknown[];
}

export function emptyUnsupportedConversationPage(): ConversationPageV2 {
  return {
    supported: false,
    start: 0,
    end: 0,
    has_more: false,
    items: [],
  };
}

export function mimeForImageName(name: string): string | null {
  if (!VALID_IMAGE_NAME_RE.test(name)) return null;
  const ext = path.extname(name).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return null;
  }
}

export function resolveHerdrCoreImagesDir(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  daemonStateDirectory?: string,
): string {
  if (overrideDir && overrideDir.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const xdgState = env.XDG_STATE_HOME?.trim();
  // Mirror getHerdrCoreTranscript when the bundled daemon owns the store.
  if (
    !xdgState &&
    daemonStateDirectory &&
    path.isAbsolute(daemonStateDirectory)
  ) {
    return path.join(daemonStateDirectory, "herdr-core", "images");
  }
  if (xdgState && path.isAbsolute(xdgState)) {
    return path.join(path.resolve(xdgState), "linger", "herdr-core", "images");
  }
  const home = homedir();
  if (process.platform === "win32") {
    return path.join(
      home,
      "AppData",
      "Local",
      "linger",
      "herdr-core",
      "images",
    );
  }
  return path.join(home, ".local", "state", "linger", "herdr-core", "images");
}

export async function readLocalImageStoreFile(
  name: string,
  imagesDir: string,
): Promise<
  | { readonly ok: true; readonly data: Buffer; readonly mime: string }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
> {
  const mime = mimeForImageName(name);
  if (!mime) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "Invalid image name.",
    };
  }
  const resolvedRoot = path.resolve(imagesDir);
  const fullPath = path.resolve(resolvedRoot, name);
  if (path.dirname(fullPath) !== resolvedRoot) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "Invalid image path.",
    };
  }
  try {
    const linfo = await fsp.lstat(fullPath, { bigint: true });
    if (!isValidPreOpenRegularFileIdentity(linfo)) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Image not found.",
      };
    }
    if (linfo.size > MAX_IMAGE_BYTES_BIG) {
      return {
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        message: "Image exceeds maximum allowed size.",
      };
    }
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number"
        ? fsConstants.O_NOFOLLOW
        : 0) |
      (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
    const handle = await fsp.open(fullPath, flags);
    try {
      const finfo = await handle.stat({ bigint: true });
      if (
        !isValidOpenedRegularFileIdentity(linfo, finfo) ||
        finfo.size > MAX_IMAGE_BYTES_BIG
      ) {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          message: "Image not found.",
        };
      }
      const data = await handle.readFile();
      return { ok: true, data, mime };
    } finally {
      await handle.close();
    }
  } catch {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Image not found.",
    };
  }
}

export async function fetchConversationV2FromDaemon(
  params: {
    readonly address: string;
    readonly before?: number;
    readonly since?: number;
    readonly limit?: number;
  },
  requestDaemon?: DaemonControlRequester,
  signal?: AbortSignal,
): Promise<ConversationPageV2> {
  if (!requestDaemon) {
    return emptyUnsupportedConversationPage();
  }
  const search = new URLSearchParams({ address: params.address });
  if (params.before !== undefined) search.set("before", String(params.before));
  if (params.since !== undefined) search.set("since", String(params.since));
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  const response = await requestDaemon(
    "GET",
    `/herdr-core/conversation/v2?${search}`,
    undefined,
    signal ? { signal } : undefined,
  ).catch(() => null);
  if (response?.status !== 200) {
    return emptyUnsupportedConversationPage();
  }
  const envelope = response.body as {
    readonly ok?: boolean;
    readonly data?: ConversationPageV2;
  } | null;
  if (envelope?.ok && envelope.data && typeof envelope.data === "object") {
    return envelope.data;
  }
  return emptyUnsupportedConversationPage();
}

export async function fetchSubagentConversationV2FromDaemon(
  params: {
    readonly address: string;
    readonly toolId: string;
    readonly before?: number;
    readonly limit?: number;
  },
  requestDaemon?: DaemonControlRequester,
): Promise<ConversationPageV2> {
  if (!requestDaemon) {
    return emptyUnsupportedConversationPage();
  }
  const search = new URLSearchParams({
    address: params.address,
    tool_id: params.toolId,
  });
  if (params.before !== undefined) search.set("before", String(params.before));
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  const response = await requestDaemon(
    "GET",
    `/herdr-core/conversation/subagent?${search}`,
  ).catch(() => null);
  if (response?.status !== 200) {
    return emptyUnsupportedConversationPage();
  }
  const envelope = response.body as {
    readonly ok?: boolean;
    readonly data?: ConversationPageV2;
  } | null;
  if (envelope?.ok && envelope.data && typeof envelope.data === "object") {
    return envelope.data;
  }
  return emptyUnsupportedConversationPage();
}

export interface HandleConversationStreamSseOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly address: string;
  readonly fromOffset: number;
  readonly extraHeaders: OutgoingHttpHeaders;
  readonly sseStreams: Set<{ close(): void }>;
  readonly requestDaemon?: DaemonControlRequester;
  readonly pollIntervalMs?: number;
  readonly writeError?: (
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    extraHeaders?: OutgoingHttpHeaders,
  ) => void;
}

function writeDefaultSseError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify({ error: { code, message } });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Streams ordered v2 transcript SSE events (`items`, `todos`, `queued`,
 * `settings`, `subagents`, `session_changed`, `tick`) at ~350ms cadence
 * using async non-blocking I/O, draining initial catch-up strictly before
 * incremental updates and cleaning up timers immediately on disconnect or OS resume.
 */
export async function handleConversationStreamSse(
  options: HandleConversationStreamSseOptions,
): Promise<void> {
  const { req, res, address, fromOffset, extraHeaders, sseStreams } = options;
  const writeError = options.writeError ?? writeDefaultSseError;
  const intervalMs = options.pollIntervalMs ?? DEFAULT_STREAM_INTERVAL_MS;

  if (isSseStreamClosed(req, res)) {
    return;
  }

  if (sseStreams.size >= MAX_ACTIVE_SSE_STREAMS) {
    writeError(
      res,
      503,
      "TOO_MANY_STREAMS",
      "Too many active herdr-core event streams.",
      extraHeaders,
    );
    return;
  }

  req.setTimeout?.(0);
  res.setTimeout?.(0);
  req.socket?.setTimeout?.(0);

  try {
    res.writeHead(200, {
      ...extraHeaders,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.flushHeaders?.();
  } catch {
    return;
  }

  if (isSseStreamClosed(req, res)) {
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Ignore stream close errors.
      }
    }
    return;
  }

  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();

  const handle = {
    close: (): void => {
      teardown();
    },
  };

  const onReqClose = (): void => {
    // Node 16+ emits req "close" once a bodyless GET finishes reading;
    // only tear down when the underlying connection or response is closed.
    if (
      !req.complete ||
      req.aborted ||
      req.socket?.destroyed ||
      res.destroyed ||
      res.writableEnded
    ) {
      teardown();
    }
  };

  const teardown = (): void => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    sseStreams.delete(handle);
    req.off?.("aborted", teardown);
    req.off?.("close", onReqClose);
    res.off?.("close", teardown);
    res.off?.("error", teardown);
    try {
      abort.abort();
    } catch {
      // Ignore abort listener errors.
    }
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Ignore stream close errors.
      }
    }
  };

  const writeSse = (event: string, data: unknown): boolean => {
    if (closed) return false;
    if (res.destroyed || res.writableEnded) {
      teardown();
      return false;
    }
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      teardown();
      return false;
    }
  };

  sseStreams.add(handle);
  req.once("aborted", teardown);
  req.once("close", onReqClose);
  res.once("close", teardown);
  res.once("error", teardown);

  let lastEnd = Math.max(0, fromOffset);
  let lastSessionId: string | undefined;
  let lastTodosJson = "";
  let lastQueuedJson = "";
  let lastSettingsJson = "";
  let lastSubagentsJson = "";
  let initialized = false;

  const emitPageDiff = (
    page: ConversationPageV2,
    isInitial: boolean,
  ): boolean => {
    if (!page.supported) {
      return writeSse("tick", { supported: false, offset: lastEnd });
    }
    const sessionChanged =
      initialized &&
      ((page.session_id &&
        lastSessionId &&
        page.session_id !== lastSessionId) ||
        page.end < lastEnd);

    if (sessionChanged) {
      lastEnd = 0;
      if (
        !writeSse("session_changed", {
          agent: page.agent,
          session_id: page.session_id,
          start: 0,
          end: page.end,
        })
      ) {
        return false;
      }
    }

    lastSessionId = page.session_id;
    initialized = true;

    let emitted = sessionChanged;
    if (page.items.length > 0 || isInitial) {
      if (
        !writeSse("items", {
          agent: page.agent,
          session_id: page.session_id,
          start: page.start,
          end: page.end,
          has_more: page.has_more,
          items: page.items,
        })
      ) {
        return false;
      }
      emitted = true;
    }
    if (page.end > lastEnd) {
      lastEnd = page.end;
    }

    const todosJson = JSON.stringify(page.todos ?? []);
    if (todosJson !== lastTodosJson && (page.todos?.length || lastTodosJson)) {
      lastTodosJson = todosJson;
      if (!writeSse("todos", { todos: page.todos ?? [] })) return false;
      emitted = true;
    }

    const queuedJson = JSON.stringify(page.queued ?? []);
    if (
      queuedJson !== lastQueuedJson &&
      (page.queued?.length || lastQueuedJson)
    ) {
      lastQueuedJson = queuedJson;
      if (!writeSse("queued", { queued: page.queued ?? [] })) return false;
      emitted = true;
    }

    if (page.settings) {
      const settingsJson = JSON.stringify(page.settings);
      if (settingsJson !== lastSettingsJson) {
        lastSettingsJson = settingsJson;
        if (!writeSse("settings", { settings: page.settings })) return false;
        emitted = true;
      }
    }

    const subJson = JSON.stringify(page.pending_subagents ?? []);
    if (
      subJson !== lastSubagentsJson &&
      (page.pending_subagents?.length || lastSubagentsJson)
    ) {
      lastSubagentsJson = subJson;
      if (
        !writeSse("subagents", {
          pending_subagents: page.pending_subagents ?? [],
        })
      ) {
        return false;
      }
      emitted = true;
    }

    if (!emitted) {
      return writeSse("tick", {
        supported: true,
        agent: page.agent,
        session_id: page.session_id,
        offset: lastEnd,
      });
    }
    return true;
  };

  // Initial catch-up strictly before incremental polling.
  try {
    const initialPage = await fetchConversationV2FromDaemon(
      {
        address,
        ...(fromOffset > 0 ? { since: fromOffset } : {}),
        limit: 200,
      },
      options.requestDaemon,
      abort.signal,
    );
    if (closed || !emitPageDiff(initialPage, true)) {
      teardown();
      return;
    }
  } catch {
    teardown();
    return;
  }

  const scheduleNext = (): void => {
    if (closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void pollOnce();
    }, intervalMs);
    timer.unref?.();
  };

  const pollOnce = async (): Promise<void> => {
    if (closed) return;
    try {
      const page = await fetchConversationV2FromDaemon(
        {
          address,
          since: lastEnd,
          limit: 200,
        },
        options.requestDaemon,
        abort.signal,
      );
      if (closed) return;
      if (!emitPageDiff(page, false)) {
        teardown();
        return;
      }
      scheduleNext();
    } catch {
      teardown();
    }
  };

  scheduleNext();
}
