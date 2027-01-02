import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import { z } from "zod";

import { isAirgapPermittedUrl } from "@linger/service-kit/airgap";

import type { Translate } from "../i18n/language.js";
import type { SetupDiagnosticsSend } from "../shared/setup.js";
import {
  isDesktopAirgapEnabled,
  recordDesktopAirgapBlocked,
} from "./airgap-guard.js";
import {
  isSafeSingleBasename,
  openPinnedConfinedDirectory,
  openRegularFileInPinnedDir,
} from "./confined-dirfd-fs.js";
import { dialogMessages as m } from "./dialogs.messages.js";
import { hasControlChars } from "./navigation.js";
import { createSafeDirectLookup } from "./update-fetch.js";
import { isRestrictedNetworkHost } from "./update-manifest.js";

// Sends the diagnostics zip to a receiver that implements
// docs/diagnostics-upload.md: one POST asks for a report id and a
// one-time upload URL, one PUT sends the zip there.

export const DIAGNOSTICS_UPLOAD_SCHEMA = "linger.diagnostics-upload/v1";

// The hosted receiver, which the release pipeline provides at build time
// (LINGER_DIAGNOSTICS_UPLOAD_URL, see build.mjs). Builds without it (forks,
// local and self-hosted builds) and tests have none, so Send Diagnostics
// shows only when config.json names a receiver in diagnosticsUploadUrl.
declare const __HOSTED_DIAGNOSTICS_UPLOAD_URL__: string | null | undefined;
export const HOSTED_DIAGNOSTICS_UPLOAD_URL: string | undefined =
  (typeof __HOSTED_DIAGNOSTICS_UPLOAD_URL__ === "undefined"
    ? undefined
    : __HOSTED_DIAGNOSTICS_UPLOAD_URL__) ?? undefined;

// Receivers may accept less; this keeps a runaway log from leaving at all.
export const MAX_DIAGNOSTICS_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_BUFFERED_DIAGNOSTICS_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_TICKET_RESPONSE_BYTES = 64 * 1024;
const MAX_UPLOAD_HEADERS = 32;
const MAX_UPLOAD_HEADER_VALUE_BYTES = 4096;
const TOTAL_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_UNSAFE_RE = /[\x00-\x08\x0a-\x1f\x7f]/;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// https, or http to this computer for a receiver under development. No
// user name or password in the URL, since it is shown on the consent
// screen and logged.
export const isUploadUrl = (value: string): boolean => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    hasControlChars(value)
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK.has(url.hostname))
  );
};

// The receiver this app sends to, or none: then Send Diagnostics is hidden.
export const diagnosticsUploadUrl = (
  config: { readonly diagnosticsUploadUrl?: string | undefined },
  hosted: string | undefined = HOSTED_DIAGNOSTICS_UPLOAD_URL,
): string | undefined => config.diagnosticsUploadUrl ?? hosted;

const uploadTicket = z.object({
  schema: z.literal(DIAGNOSTICS_UPLOAD_SCHEMA),
  reportId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/),
  upload: z.object({
    method: z.literal("PUT"),
    url: z.string().refine(isUploadUrl, "Upload URL must use https"),
    headers: z.record(z.string(), z.string()).default({}),
  }),
});

const errorEnvelope = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

// Set by the client itself; a receiver cannot override them.
const RESERVED_HEADERS = new Set([
  "host",
  "authorization",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "cookie",
  "expect",
]);

export class DiagnosticsUploadError extends Error {
  constructor(
    message: string,
    // Whether trying again can help: not for a refused or invalid bundle.
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "DiagnosticsUploadError";
  }
}

export interface DiagnosticsUploadOptions {
  readonly endpoint: string;
  readonly file: string;
  readonly bytes: number;
  readonly allowedRootDir?: string;
  readonly client: {
    readonly version: string;
    readonly platform: string;
  };
  readonly onProgress?: (sent: number) => void;
}

export async function openRegularBundleFile(
  file: string,
  allowedRootDir?: string,
): Promise<FileHandle> {
  const resolvedFile = path.resolve(file);
  const parentDir = path.dirname(resolvedFile);
  const leafName = path.basename(resolvedFile);
  if (!isSafeSingleBasename(leafName)) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle path is not confined to a regular directory",
      false,
    );
  }
  const pinnedParent =
    allowedRootDir !== undefined
      ? await openPinnedConfinedDirectory(allowedRootDir, parentDir, {
          allowSameDir: true,
        })
      : path.dirname(parentDir) === parentDir
        ? await openPinnedConfinedDirectory(parentDir, parentDir, {
            allowSameDir: true,
          })
        : await openPinnedConfinedDirectory(path.dirname(parentDir), parentDir);
  if (!pinnedParent) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle path is not confined to a regular directory",
      false,
    );
  }
  try {
    const opened = await openRegularFileInPinnedDir(
      pinnedParent,
      leafName,
      MAX_DIAGNOSTICS_UPLOAD_BYTES,
    );
    if (!opened.ok) {
      if (opened.reason === "hardlinked") {
        throw new DiagnosticsUploadError(
          "The diagnostics bundle must not be hardlinked",
          false,
        );
      }
      if (opened.reason === "not_regular_file") {
        throw new DiagnosticsUploadError(
          "The diagnostics bundle is not a regular file",
          false,
        );
      }
      if (opened.reason === "too_large") {
        throw new DiagnosticsUploadError(
          `The diagnostics are larger than ${MAX_DIAGNOSTICS_UPLOAD_BYTES / 1024 / 1024} MB`,
          false,
        );
      }
      if (opened.reason === "not_found") {
        throw new DiagnosticsUploadError(
          "The diagnostics bundle could not be found",
          false,
        );
      }
      throw new DiagnosticsUploadError(
        "The diagnostics bundle path is not confined to a regular directory",
        false,
      );
    }
    return opened.handle;
  } finally {
    await pinnedParent.close();
  }
}

interface VerifiedBundleSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

const matchesBundleSnapshot = (
  stat: BigIntStats,
  snap: VerifiedBundleSnapshot,
): boolean =>
  stat.isFile() &&
  stat.nlink === 1n &&
  stat.dev === snap.dev &&
  BigInt.asUintN(64, stat.ino) === snap.ino &&
  stat.size === snap.size &&
  stat.size <= BigInt(MAX_DIAGNOSTICS_UPLOAD_BYTES) &&
  stat.mtimeNs === snap.mtimeNs &&
  stat.ctimeNs === snap.ctimeNs;

const readAndHashHandle = async (
  handle: FileHandle,
  expectedBytes: number,
  snapshot: VerifiedBundleSnapshot,
): Promise<{ readonly sha256: string; readonly buffered?: Buffer }> => {
  const hash = createHash("sha256");
  const shouldBuffer = expectedBytes <= MAX_BUFFERED_DIAGNOSTICS_UPLOAD_BYTES;
  const buffered = shouldBuffer ? Buffer.allocUnsafe(expectedBytes) : undefined;
  const scratch = shouldBuffer
    ? undefined
    : Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, expectedBytes)));
  let offset = 0;
  while (offset < expectedBytes) {
    const toRead = Math.min(64 * 1024, expectedBytes - offset);
    const { bytesRead } = buffered
      ? await handle.read(buffered, offset, toRead, offset)
      : await handle.read(scratch!, 0, toRead, offset);
    if (bytesRead <= 0) {
      throw new DiagnosticsUploadError(
        "The diagnostics bundle changed while reading",
        false,
      );
    }
    const slice = buffered
      ? buffered.subarray(offset, offset + bytesRead)
      : scratch!.subarray(0, bytesRead);
    hash.update(slice);
    offset += bytesRead;
  }
  const extraProbe = Buffer.allocUnsafe(1);
  const { bytesRead: extraBytes } = await handle.read(
    extraProbe,
    0,
    1,
    expectedBytes,
  );
  if (extraBytes > 0) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle changed while reading",
      false,
    );
  }
  const postHashStat = await handle.stat({ bigint: true });
  if (!matchesBundleSnapshot(postHashStat, snapshot)) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle changed while reading",
      false,
    );
  }
  return buffered
    ? { sha256: hash.digest("hex"), buffered }
    : { sha256: hash.digest("hex") };
};

const readBoundedJson = async (
  response: Response,
  maxBytes: number,
): Promise<unknown> => {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) {
    const text = await response.text().catch(() => undefined);
    if (text === undefined || Buffer.byteLength(text, "utf8") > maxBytes)
      return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
};

const refusal = async (response: Response): Promise<DiagnosticsUploadError> => {
  const body = errorEnvelope.safeParse(
    await readBoundedJson(response, MAX_TICKET_RESPONSE_BYTES),
  );
  const said = body.success ? `: ${body.data.error.message}` : "";
  if (response.status === 413)
    return new DiagnosticsUploadError(
      `The diagnostics are too large for the server${said}`,
      false,
    );
  if (response.status === 429) {
    const after = Number(response.headers.get("retry-after"));
    return new DiagnosticsUploadError(
      Number.isFinite(after) && after > 0
        ? `Too many reports were sent. Try again in ${Math.ceil(after / 60)} min.`
        : "Too many reports were sent. Try again later.",
      true,
    );
  }
  return new DiagnosticsUploadError(
    `The server refused the report (HTTP ${response.status})${said}`,
    response.status >= 500,
  );
};

// Asks the receiver for a report id and an upload URL, uploads the zip and
// returns the report id.
export const uploadDiagnostics = async (
  options: DiagnosticsUploadOptions,
): Promise<string> => {
  if (isDesktopAirgapEnabled() && !isAirgapPermittedUrl(options.endpoint)) {
    recordDesktopAirgapBlocked("sync", "diagnostics", options.endpoint);
    throw new DiagnosticsUploadError(
      "Diagnostics upload is blocked while Air-Gapped Mode is active.",
      false,
    );
  }
  if (!isUploadUrl(options.endpoint))
    throw new DiagnosticsUploadError(
      "The upload address must use https",
      false,
    );
  if (
    !Number.isSafeInteger(options.bytes) ||
    options.bytes < 0 ||
    options.bytes > MAX_DIAGNOSTICS_UPLOAD_BYTES
  )
    throw new DiagnosticsUploadError(
      `The diagnostics are larger than ${MAX_DIAGNOSTICS_UPLOAD_BYTES / 1024 / 1024} MB`,
      false,
    );
  // Hold ONE verified regular-file handle across sha256 -> POST -> PUT so
  // mid-POST directory swaps can never redirect PUT to an external file.
  const handle = await openRegularBundleFile(
    options.file,
    options.allowedRootDir,
  );
  try {
    const initialStat = await handle.stat({ bigint: true });
    const initialIno = BigInt.asUintN(64, initialStat.ino);
    if (
      !initialStat.isFile() ||
      initialStat.nlink !== 1n ||
      initialStat.dev < 0n ||
      initialIno === 0n
    ) {
      throw new DiagnosticsUploadError(
        "The diagnostics bundle is not a valid regular file",
        false,
      );
    }
    if (initialStat.size > BigInt(MAX_DIAGNOSTICS_UPLOAD_BYTES)) {
      throw new DiagnosticsUploadError(
        `The diagnostics are larger than ${MAX_DIAGNOSTICS_UPLOAD_BYTES / 1024 / 1024} MB`,
        false,
      );
    }
    if (initialStat.size !== BigInt(options.bytes)) {
      throw new DiagnosticsUploadError(
        "The diagnostics bundle size changed before upload",
        false,
      );
    }

    const initialSnap: VerifiedBundleSnapshot = {
      dev: initialStat.dev,
      ino: initialIno,
      size: initialStat.size,
      mtimeNs: initialStat.mtimeNs,
      ctimeNs: initialStat.ctimeNs,
    };

    const { sha256, buffered } = await readAndHashHandle(
      handle,
      options.bytes,
      initialSnap,
    );
    let response: Response;
    try {
      response = await fetch(options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          schema: DIAGNOSTICS_UPLOAD_SCHEMA,
          size: options.bytes,
          sha256,
          client: { name: "linger-desktop", ...options.client },
        }),
        // A redirect could leave https; receivers answer directly.
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new DiagnosticsUploadError(
        `Couldn't reach ${new URL(options.endpoint).host}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        true,
      );
    }
    if (!response.ok) throw await refusal(response);
    const ticket = uploadTicket.safeParse(
      await readBoundedJson(response, MAX_TICKET_RESPONSE_BYTES),
    );
    if (!ticket.success)
      throw new DiagnosticsUploadError(
        "The server gave an answer this version of LingerX doesn't understand",
        false,
      );
    const endpointUrl = new URL(options.endpoint);
    const uploadTargetUrl = new URL(ticket.data.upload.url);
    // Prevent a remote HTTPS receiver from downgrading the upload to plaintext
    // HTTP or pivoting into loopback / private-network / cloud-metadata services.
    const endpointIsPublic = !isRestrictedNetworkHost(endpointUrl.hostname);
    if (
      (endpointUrl.protocol === "https:" &&
        uploadTargetUrl.protocol !== "https:") ||
      (endpointIsPublic && isRestrictedNetworkHost(uploadTargetUrl.hostname))
    ) {
      throw new DiagnosticsUploadError(
        "The server gave an answer this version of LingerX doesn't understand",
        false,
      );
    }
    const headers: Record<string, string> = {};
    let headerCount = 0;
    for (const [name, value] of Object.entries(ticket.data.upload.headers)) {
      if (headerCount >= MAX_UPLOAD_HEADERS) break;
      if (
        RESERVED_HEADERS.has(name.toLowerCase()) ||
        !HEADER_NAME_RE.test(name) ||
        HEADER_VALUE_UNSAFE_RE.test(value) ||
        Buffer.byteLength(value, "utf8") > MAX_UPLOAD_HEADER_VALUE_BYTES
      )
        continue;
      headers[name] = value;
      headerCount += 1;
    }

    const prePutStat = await handle.stat({ bigint: true });
    if (!matchesBundleSnapshot(prePutStat, initialSnap)) {
      throw new DiagnosticsUploadError(
        "The diagnostics bundle changed before upload",
        false,
      );
    }

    await put(ticket.data.upload.url, headers, options, endpointIsPublic, {
      handle,
      snapshot: initialSnap,
      expectedSha256: sha256,
      ...(buffered !== undefined ? { buffered } : {}),
    });
    return ticket.data.reportId;
  } finally {
    await handle.close().catch(() => undefined);
  }
};

interface VerifiedPutSource {
  readonly handle: FileHandle;
  readonly snapshot: VerifiedBundleSnapshot;
  readonly expectedSha256: string;
  readonly buffered?: Buffer;
}

// Streams from the immutable verified Buffer (<= 16 MiB) or from the
// already-opened verified handle (> 16 MiB, verifying streaming SHA-256 and
// post-stream BigInt fstat) with a Content-Length for presigned PUT.
const put = async (
  url: string,
  headers: Record<string, string>,
  options: DiagnosticsUploadOptions,
  enforcePublicDialGuard: boolean,
  source: VerifiedPutSource,
): Promise<void> => {
  if (isDesktopAirgapEnabled() && !isAirgapPermittedUrl(url)) {
    recordDesktopAirgapBlocked("sync", "diagnostics", url);
    throw new DiagnosticsUploadError(
      "Diagnostics upload is blocked while Air-Gapped Mode is active.",
      false,
    );
  }
  let aborted = false;
  let wakeDrain: (() => void) | undefined;
  let pumpPromise: Promise<void> = Promise.resolve();
  try {
    await new Promise<void>((resolve, reject) => {
      const target = new URL(url);
      let settled = false;
      const totalTimer = setTimeout(() => {
        request.destroy(new Error("The upload timed out"));
      }, TOTAL_UPLOAD_TIMEOUT_MS);
      totalTimer.unref?.();

      const cleanup = () => {
        aborted = true;
        clearTimeout(totalTimer);
        wakeDrain?.();
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (message: string, retryable = true) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DiagnosticsUploadError(message, retryable));
      };

      const requestOptions: https.RequestOptions = {
        method: "PUT",
        headers: { ...headers, "content-length": String(options.bytes) },
        ...(enforcePublicDialGuard ? { lookup: createSafeDirectLookup() } : {}),
      };
      const request = (target.protocol === "https:" ? https : http).request(
        target,
        requestOptions,
        (response) => {
          response.resume();
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            succeed();
          } else {
            if (!request.destroyed) request.destroy();
            fail(
              `The upload was refused (HTTP ${status})`,
              status >= 500 || status === 403,
            );
          }
        },
      );
      request.setTimeout(60_000, () =>
        request.destroy(new Error("The upload stalled")),
      );
      request.on("error", (error: NodeJS.ErrnoException) =>
        fail(
          `The upload failed: ${error.message}`,
          error.code !== "ERR_UPDATE_RESTRICTED_IP",
        ),
      );

      const writeChunkWithBackpressure = async (
        chunk: Buffer,
      ): Promise<void> => {
        if (!request.write(chunk) && !aborted) {
          await new Promise<void>((res) => {
            const done = () => {
              wakeDrain = undefined;
              request.off("drain", done);
              request.off("close", done);
              request.off("error", done);
              res();
            };
            wakeDrain = done;
            request.once("drain", done);
            request.once("close", done);
            request.once("error", done);
          });
        }
      };

      pumpPromise = (async () => {
        if (source.buffered !== undefined) {
          let offset = 0;
          while (!aborted && offset < source.buffered.length) {
            const end = Math.min(offset + 64 * 1024, source.buffered.length);
            const chunk = source.buffered.subarray(offset, end);
            offset = end;
            options.onProgress?.(offset);
            await writeChunkWithBackpressure(chunk);
          }
          if (!aborted) request.end();
          return;
        }

        const chunkSize = Math.min(64 * 1024, Math.max(1, options.bytes));
        const buf = Buffer.allocUnsafe(chunkSize);
        const putHash = createHash("sha256");
        let offset = 0;
        while (!aborted && offset < options.bytes) {
          const toRead = Math.min(buf.length, options.bytes - offset);
          const { bytesRead } = await source.handle.read(
            buf,
            0,
            toRead,
            offset,
          );
          if (aborted) return;
          if (bytesRead <= 0) {
            const err = new Error(
              "Unexpected EOF while reading diagnostics bundle",
            );
            fail("The diagnostics bundle changed during upload", false);
            request.destroy(err);
            return;
          }
          const chunk = Buffer.from(buf.subarray(0, bytesRead));
          putHash.update(chunk);
          offset += bytesRead;
          options.onProgress?.(offset);
          await writeChunkWithBackpressure(chunk);
        }
        if (aborted) return;
        const postStreamStat = await source.handle.stat({ bigint: true });
        if (
          putHash.digest("hex") !== source.expectedSha256 ||
          !matchesBundleSnapshot(postStreamStat, source.snapshot)
        ) {
          const err = new Error(
            "Diagnostics bundle digest or metadata mutated during upload",
          );
          fail("The diagnostics bundle changed during upload", false);
          request.destroy(err);
          return;
        }
        if (!aborted) request.end();
      })().catch((error: unknown) => {
        if (aborted) return;
        const err = error instanceof Error ? error : new Error(String(error));
        request.destroy(err);
        fail(`The upload failed: ${err.message}`);
      });
    });
  } finally {
    aborted = true;
    wakeDrain?.();
    await pumpPromise.catch(() => undefined);
  }
};

const PROGRESS_INTERVAL_MS = 150;

// A bundle built and waiting for the person's consent, or kept after a
// failed upload so Try Again sends the same files.
export interface PreparedDiagnostics {
  readonly file: string;
  readonly entries: readonly string[];
  readonly bytes: number;
}

export interface DiagnosticsSenderOptions {
  readonly endpoint: () => string | undefined;
  readonly prepare: () => Promise<PreparedDiagnostics>;
  readonly upload: (
    endpoint: string,
    bundle: PreparedDiagnostics,
    onProgress: (sent: number) => void,
  ) => Promise<string>;
  readonly discard: (file: string) => Promise<void>;
  readonly onChange?: (state: SetupDiagnosticsSend) => void;
}

// The send flow every surface shares: build the zip, wait for consent,
// upload, then show the report id or why it failed. Nothing leaves this
// computer before confirm().
export class DiagnosticsSender {
  readonly #options: DiagnosticsSenderOptions;
  #state: SetupDiagnosticsSend = { phase: "idle" };
  #bundle: PreparedDiagnostics | undefined;
  #endpoint: string | undefined;
  #starting = false;

  constructor(options: DiagnosticsSenderOptions) {
    this.#options = options;
  }

  state(): SetupDiagnosticsSend {
    return this.#state;
  }

  // Whether start() may run now; one send at a time.
  idle(): boolean {
    return (
      !this.#starting && ["idle", "sent", "failed"].includes(this.#state.phase)
    );
  }

  async start(): Promise<void> {
    if (!this.idle()) return;
    this.#starting = true;
    try {
      await this.#drop();
      const endpoint = this.#options.endpoint();
      if (!endpoint) {
        this.#set({
          phase: "failed",
          error: "No diagnostics server is set up.",
          retry: false,
        });
        return;
      }
      if (!isUploadUrl(endpoint)) {
        this.#set({
          phase: "failed",
          error: "The upload address must use https",
          retry: false,
        });
        return;
      }
      this.#endpoint = endpoint;
      this.#set({ phase: "preparing" });
      try {
        this.#bundle = await this.#options.prepare();
      } catch (error) {
        this.#set({
          phase: "failed",
          error: `Couldn't collect the diagnostics: ${message(error)}`,
          retry: true,
        });
        return;
      }
      if (this.#bundle.bytes > MAX_DIAGNOSTICS_UPLOAD_BYTES) {
        await this.#drop();
        this.#set({
          phase: "failed",
          error: `The diagnostics are larger than ${MAX_DIAGNOSTICS_UPLOAD_BYTES / 1024 / 1024} MB. Use Save Diagnostics instead.`,
          retry: false,
        });
        return;
      }
      this.#set({
        phase: "confirm",
        host: new URL(endpoint).host,
        files: this.#bundle.entries,
        bytes: this.#bundle.bytes,
      });
    } finally {
      this.#starting = false;
    }
  }

  // The person agreed to the files shown; uploads them.
  async confirm(): Promise<void> {
    const bundle = this.#bundle;
    const endpoint = this.#endpoint;
    if (this.#state.phase !== "confirm" || !bundle || !endpoint) return;
    await this.#upload(endpoint, bundle);
  }

  // After a failure: uploads the same files again, or collects them again
  // when collecting was what failed.
  async retry(): Promise<void> {
    if (this.#state.phase !== "failed" || !this.#state.retry) return;
    const bundle = this.#bundle;
    const endpoint = this.#endpoint;
    if (bundle && endpoint) await this.#upload(endpoint, bundle);
    else {
      this.#set({ phase: "idle" });
      await this.start();
    }
  }

  // Declines, or closes the result; the zip is deleted either way.
  async cancel(): Promise<void> {
    if (this.#state.phase === "preparing" || this.#state.phase === "sending")
      return;
    await this.#drop();
    this.#set({ phase: "idle" });
  }

  async #upload(endpoint: string, bundle: PreparedDiagnostics): Promise<void> {
    const host = new URL(endpoint).host;
    const total = bundle.bytes;
    this.#set({ phase: "sending", host, sent: 0, total });
    // Each chunk would be a state push; a few per second draw the bar.
    let shown = 0;
    try {
      const reportId = await this.#options.upload(endpoint, bundle, (sent) => {
        const now = Date.now();
        if (sent < total && now - shown < PROGRESS_INTERVAL_MS) return;
        shown = now;
        this.#set({ phase: "sending", host, sent, total });
      });
      await this.#drop();
      this.#set({ phase: "sent", host, reportId });
    } catch (error) {
      const retry =
        error instanceof DiagnosticsUploadError ? error.retryable : true;
      if (!retry) await this.#drop();
      this.#set({ phase: "failed", error: message(error), retry });
    }
  }

  async #drop(): Promise<void> {
    const bundle = this.#bundle;
    this.#bundle = undefined;
    if (bundle) await this.#options.discard(bundle.file).catch(() => {});
  }

  #set(state: SetupDiagnosticsSend): void {
    this.#state = state;
    this.#options.onChange?.(state);
  }
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const formatBytes = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.ceil(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// What the consent prompt says, for the native dialog of the tray and the
// start failure page; the setup page draws the same facts itself.
export const consentText = (
  state: Extract<SetupDiagnosticsSend, { phase: "confirm" }>,
  t: Translate,
  shown = 12,
): { readonly message: string; readonly detail: string } => {
  const files = state.files.slice(0, shown).map((file) => `  ${file}`);
  if (state.files.length > shown)
    files.push(
      `  ${t(m.sendConsentMore, { count: state.files.length - shown })}`,
    );
  return {
    message: t(m.sendConsent, { host: state.host }),
    detail: [
      t(m.sendConsentFiles, {
        count: state.files.length,
        size: formatBytes(state.bytes),
      }),
      t(m.sendConsentRedacted),
      t(m.sendConsentReaders, { host: state.host }),
      "",
      ...files,
    ].join("\n"),
  };
};

// The questions a surface without its own page asks (the tray, the start
// failure page): consent, then the report id, or the failure with Try
// Again.
export interface DiagnosticsPrompts {
  consent(
    state: Extract<SetupDiagnosticsSend, { phase: "confirm" }>,
  ): Promise<boolean>;
  sent(state: Extract<SetupDiagnosticsSend, { phase: "sent" }>): Promise<void>;
  // Resolves true to try again.
  failed(
    state: Extract<SetupDiagnosticsSend, { phase: "failed" }>,
  ): Promise<boolean>;
  // Another send is still running, from the setup page.
  busy(): Promise<void>;
}

// Walks one send through native prompts. A report still waiting for
// consent, say from a setup window that was closed, is asked about here
// instead of blocking the send.
export const sendWithPrompts = async (
  sender: DiagnosticsSender,
  prompts: DiagnosticsPrompts,
): Promise<void> => {
  if (isDesktopAirgapEnabled()) {
    recordDesktopAirgapBlocked("sync", "diagnostics", "diagnostics-upload");
    await prompts.failed({
      phase: "failed",
      error: "Diagnostics upload is blocked while Air-Gapped Mode is active.",
      retry: false,
    });
    return;
  }
  if (sender.state().phase !== "confirm") {
    if (!sender.idle()) return prompts.busy();
    await sender.start();
  }
  for (;;) {
    const state = sender.state();
    if (state.phase === "confirm") {
      if (await prompts.consent(state)) await sender.confirm();
      else return sender.cancel();
    } else if (state.phase === "sent") {
      await prompts.sent(state);
      return sender.cancel();
    } else if (state.phase === "failed") {
      if (state.retry && (await prompts.failed(state))) await sender.retry();
      else {
        if (!state.retry) await prompts.failed(state);
        return sender.cancel();
      }
    } else return;
  }
};
