import path from "node:path";

import {
  classifyOmlxDescriptorProvider,
  isRecord,
  type OmlxDescriptorProviderClassification,
} from "@linger/service-kit";

import {
  readConfinedRegularFileSync,
  statConfinedRegularFileSync,
  type PinnedParentDir,
} from "../confined-file-io.js";

export {
  classifyOmlxDescriptorProvider,
  type OmlxDescriptorProviderClassification,
};
export {
  buildLoopbackModelsListUrl,
  LoopbackServedModelResolver,
  normalizeOmlxWireModelId,
} from "./served-model-resolver.js";

const MAX_OMLX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_OMLX_API_KEY_FILE_BYTES = 4 * 1024;
const DEFAULT_OMLX_DESCRIPTOR_REFRESH_MS = 5_000;

export interface LocalArenaOmlxDescriptor {
  readonly version: 1;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly chatModel?: string;
  readonly decisionModel?: string;
}

export type LocalArenaOmlxDescriptorState =
  | {
      readonly kind: "omlx";
      readonly descriptor: LocalArenaOmlxDescriptor;
    }
  | {
      readonly kind: "non_chat_provider";
      readonly provider: string;
      readonly baseUrl?: string;
    }
  | {
      readonly kind: "absent";
    };

export interface ResolvedLoopbackOmlxTarget {
  readonly endpointUrl: URL;
  readonly apiKey?: string;
  readonly chatModel?: string;
  readonly decisionModel?: string;
  readonly nonChatDescriptorProvider?: string;
  readonly descriptorState: LocalArenaOmlxDescriptorState;
  readonly descriptorGeneration: number;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) return undefined;
  return trimmed;
}

function readPrivateKeyFile(
  filePath: string,
  confinedRoot?: PinnedParentDir,
): {
  readonly key?: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly size: bigint;
} {
  const trimmed = filePath.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    return EMPTY_KEY_FILE_IDENTITY;
  }
  try {
    const read = readConfinedRegularFileSync(trimmed, {
      maxBytes: MAX_OMLX_API_KEY_FILE_BYTES,
      allowEmpty: false,
      label: "oMLX API key file",
      ...(confinedRoot ? { confinedRoot } : {}),
    });
    const raw = read.content.trim();
    const identity: KeyFileStatIdentity = {
      dev: read.stat.dev,
      ino: read.stat.ino,
      mtimeNs: read.stat.mtimeNs,
      ctimeNs: read.stat.ctimeNs,
      size: read.stat.size,
    };
    if (!raw || hasControlChars(raw)) {
      return identity;
    }
    return {
      key: raw,
      ...identity,
    };
  } catch {
    return EMPTY_KEY_FILE_IDENTITY;
  }
}

function normalizeLoopbackHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

/**
 * Reports whether two loopback URLs refer to the same origin (protocol, host,
 * and port), treating `127.0.0.1` and `localhost` as equivalent loopback hosts.
 */
export function sameLoopbackOrigin(left: URL, right: URL): boolean {
  if (left.protocol !== right.protocol) return false;
  if (effectivePort(left) !== effectivePort(right)) return false;
  const leftHost = normalizeLoopbackHost(left.hostname);
  const rightHost = normalizeLoopbackHost(right.hostname);
  if (leftHost === rightHost) return true;
  const isV4Local = (host: string): boolean =>
    host === "127.0.0.1" || host === "localhost";
  return isV4Local(leftHost) && isV4Local(rightHost);
}

/**
 * Resolves the managed `omlx-runtime.json` path from explicit options or
 * runtime environment variables.
 */
export function resolveArenaOmlxDescriptorPath(options: {
  readonly descriptorFile?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): string | undefined {
  const explicit = options.descriptorFile?.trim();
  if (explicit && !hasControlChars(explicit)) return explicit;
  const env = options.environment ?? process.env;
  for (const key of [
    "LINGER_OMLX_DESCRIPTOR_FILE",
    "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE",
    "OMLX_RUNTIME_DESCRIPTOR_FILE",
  ] as const) {
    const candidate = env[key]?.trim();
    if (candidate && !hasControlChars(candidate)) return candidate;
  }
  const stateDir = env.LINGER_COMPUTER_STATE_DIR?.trim();
  if (stateDir && !hasControlChars(stateDir)) {
    return path.join(
      path.resolve(stateDir),
      "local-models",
      "omlx-runtime.json",
    );
  }
  return undefined;
}

function resolveEnvApiKey(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of ["LINGER_OMLX_API_KEY", "OMLX_API_KEY"] as const) {
    const candidate = normalizeOptionalString(env[key]);
    if (candidate) return candidate;
  }
  for (const key of [
    "LINGER_OMLX_API_KEY_FILE",
    "OMLX_API_KEY_FILE",
  ] as const) {
    const filePath = env[key]?.trim();
    if (filePath) {
      const read = readPrivateKeyFile(filePath);
      if (read.key) return read.key;
    }
  }
  return undefined;
}

interface KeyFileStatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly size: bigint;
}

const EMPTY_KEY_FILE_IDENTITY: KeyFileStatIdentity = {
  dev: -1n,
  ino: -1n,
  mtimeNs: -1n,
  ctimeNs: -1n,
  size: -1n,
};

function readKeyFileIdentity(
  filePath: string,
  confinedRoot?: PinnedParentDir,
): KeyFileStatIdentity {
  try {
    const { stat } = statConfinedRegularFileSync(filePath, {
      maxBytes: MAX_OMLX_API_KEY_FILE_BYTES,
      allowEmpty: false,
      label: "oMLX API key file",
      ...(confinedRoot ? { confinedRoot } : {}),
    });
    return {
      dev: stat.dev,
      ino: stat.ino,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
    };
  } catch {
    // Missing, confined-rejected, or unreadable keyfile maps to empty identity.
  }
  return EMPTY_KEY_FILE_IDENTITY;
}

function sameKeyFileIdentity(
  left: KeyFileStatIdentity,
  right: KeyFileStatIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.size === right.size
  );
}

function parseDescriptorContent(
  raw: string,
  assertLoopback: (rawUrl: string) => URL,
  pinnedParent: PinnedParentDir,
): {
  readonly state: LocalArenaOmlxDescriptorState;
  readonly apiKeyFile?: string;
  readonly apiKeyFileIdentity: KeyFileStatIdentity;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }

  // Classify provider before touching api_key or api_key_file so non-chat
  // retrieval fallback credentials are never read or inherited by chat callers.
  const providerClassification = classifyOmlxDescriptorProvider(
    parsed.provider,
  );
  if (providerClassification.kind === "invalid") {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }
  if (providerClassification.kind === "non_chat_provider") {
    let nonChatBaseUrl: string | undefined;
    const rawNonChatBase = normalizeOptionalString(parsed.base_url);
    if (rawNonChatBase) {
      try {
        nonChatBaseUrl = assertLoopback(rawNonChatBase)
          .toString()
          .replace(/\/+$/u, "");
      } catch {
        nonChatBaseUrl = undefined;
      }
    }
    return {
      state: {
        kind: "non_chat_provider",
        provider: providerClassification.provider,
        ...(nonChatBaseUrl ? { baseUrl: nonChatBaseUrl } : {}),
      },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }

  const rawBaseUrl = normalizeOptionalString(parsed.base_url);
  if (!rawBaseUrl) {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }
  let validatedBase: URL;
  try {
    validatedBase = assertLoopback(rawBaseUrl);
  } catch {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }

  let apiKey = normalizeOptionalString(parsed.api_key);
  const apiKeyFile = normalizeOptionalString(parsed.api_key_file);
  let apiKeyFileIdentity = EMPTY_KEY_FILE_IDENTITY;
  if (!apiKey && apiKeyFile) {
    const read = readPrivateKeyFile(apiKeyFile, pinnedParent);
    apiKey = read.key;
    apiKeyFileIdentity = {
      dev: read.dev,
      ino: read.ino,
      mtimeNs: read.mtimeNs,
      ctimeNs: read.ctimeNs,
      size: read.size,
    };
  }

  const chatModel = normalizeOptionalString(parsed.chat_model);
  const decisionModel = normalizeOptionalString(parsed.decision_model);

  return {
    state: {
      kind: "omlx",
      descriptor: {
        version: 1,
        baseUrl: validatedBase.toString().replace(/\/+$/u, ""),
        ...(apiKey ? { apiKey } : {}),
        ...(chatModel ? { chatModel } : {}),
        ...(decisionModel ? { decisionModel } : {}),
      },
    },
    apiKeyFile,
    apiKeyFileIdentity,
  };
}

/**
 * Inspects a single snapshot of `omlx-runtime.json`, distinguishing oMLX chat
 * descriptors from explicit non-chat retrieval fallback descriptors without
 * reading non-chat API keyfiles.
 */
export function inspectLocalArenaOmlxDescriptor(
  descriptorPath: string | undefined,
  assertLoopback: (rawUrl: string) => URL,
): LocalArenaOmlxDescriptorState {
  const trimmed = descriptorPath?.trim() ?? "";
  if (!trimmed || hasControlChars(trimmed)) return { kind: "absent" };
  try {
    const { content, pinnedParent } = readConfinedRegularFileSync(trimmed, {
      maxBytes: MAX_OMLX_DESCRIPTOR_BYTES,
      allowEmpty: false,
      label: "oMLX descriptor",
    });
    return parseDescriptorContent(content, assertLoopback, pinnedParent).state;
  } catch {
    return { kind: "absent" };
  }
}

/**
 * Reads and validates a single snapshot of the daemon-managed `omlx-runtime.json`
 * v1 descriptor, rejecting symlinks, oversized files, non-loopback URLs, and
 * non-chat retrieval fallback descriptors.
 */
export function readLocalArenaOmlxDescriptor(
  descriptorPath: string | undefined,
  assertLoopback: (rawUrl: string) => URL,
): LocalArenaOmlxDescriptor | undefined {
  const state = inspectLocalArenaOmlxDescriptor(descriptorPath, assertLoopback);
  return state.kind === "omlx" ? state.descriptor : undefined;
}

/**
 * Cooldown-gated `mtime` watcher for `omlx-runtime.json` so arena callers pick
 * up daemon restarts, fallback ports, and API key rotation without disk churn.
 */
export class ArenaOmlxDescriptorCache {
  readonly #assertLoopback: (rawUrl: string) => URL;
  readonly #nowMs: () => number;
  readonly #refreshIntervalMs: number;
  #lastPath = "";
  #lastCheckAt = -1;
  #lastParentCanonicalPath = "";
  #lastParentDev = -1n;
  #lastParentIno = -1n;
  #lastDev = -1n;
  #lastIno = -1n;
  #lastMtimeNs = -1n;
  #lastCtimeNs = -1n;
  #lastSize = -1n;
  #lastRaw: string | undefined;
  #lastApiKeyFile: string | undefined;
  #lastApiKeyFileIdentity: KeyFileStatIdentity = EMPTY_KEY_FILE_IDENTITY;
  #state: LocalArenaOmlxDescriptorState = { kind: "absent" };
  #generation = 0;

  constructor(options: {
    readonly assertLoopback: (rawUrl: string) => URL;
    readonly nowMs?: () => number;
    readonly refreshIntervalMs?: number;
  }) {
    this.#assertLoopback = options.assertLoopback;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#refreshIntervalMs =
      options.refreshIntervalMs ?? DEFAULT_OMLX_DESCRIPTOR_REFRESH_MS;
  }

  get generation(): number {
    return this.#generation;
  }

  readState(
    descriptorPath: string | undefined,
    options?: { readonly forceRevalidate?: boolean },
  ): LocalArenaOmlxDescriptorState {
    const trimmed = descriptorPath?.trim() ?? "";
    if (!trimmed || hasControlChars(trimmed)) {
      if (this.#lastPath !== "" || this.#state.kind !== "absent") {
        this.#generation += 1;
      }
      this.#clear();
      return { kind: "absent" };
    }
    if (trimmed !== this.#lastPath) {
      this.#clear();
      this.#lastPath = trimmed;
      this.#generation += 1;
    }
    const now = this.#nowMs();

    let statResult;
    try {
      statResult = statConfinedRegularFileSync(trimmed, {
        maxBytes: MAX_OMLX_DESCRIPTOR_BYTES,
        allowEmpty: false,
        label: "oMLX descriptor",
      });
    } catch {
      if (this.#state.kind !== "absent") {
        this.#generation += 1;
      }
      this.#lastCheckAt = now;
      this.#resetCachedDescriptor();
      return { kind: "absent" };
    }

    const { stat, pinnedParent } = statResult;
    const sameDescriptorStat =
      pinnedParent.canonicalPath === this.#lastParentCanonicalPath &&
      pinnedParent.dev === this.#lastParentDev &&
      pinnedParent.ino === this.#lastParentIno &&
      stat.dev === this.#lastDev &&
      stat.ino === this.#lastIno &&
      stat.mtimeNs === this.#lastMtimeNs &&
      stat.ctimeNs === this.#lastCtimeNs &&
      stat.size === this.#lastSize;
    const withinRefreshWindow =
      this.#lastCheckAt >= 0 &&
      now - this.#lastCheckAt < this.#refreshIntervalMs;

    if (sameDescriptorStat) {
      const keyFileUnchanged =
        !this.#lastApiKeyFile ||
        this.#state.kind !== "omlx" ||
        sameKeyFileIdentity(
          readKeyFileIdentity(this.#lastApiKeyFile, pinnedParent),
          this.#lastApiKeyFileIdentity,
        );
      if (
        keyFileUnchanged &&
        withinRefreshWindow &&
        !options?.forceRevalidate
      ) {
        return this.#state;
      }
      if (keyFileUnchanged && this.#lastRaw !== undefined) {
        try {
          const readResult = readConfinedRegularFileSync(trimmed, {
            maxBytes: MAX_OMLX_DESCRIPTOR_BYTES,
            allowEmpty: false,
            label: "oMLX descriptor",
            pinnedParent,
          });
          if (readResult.content === this.#lastRaw) {
            this.#lastCheckAt = now;
            return this.#state;
          }
          return this.#commitParsedDescriptor(
            readResult.content,
            readResult.stat,
            readResult.pinnedParent,
            now,
          );
        } catch {
          if (this.#state.kind !== "absent") {
            this.#generation += 1;
          }
          this.#lastCheckAt = now;
          this.#resetCachedDescriptor();
          return { kind: "absent" };
        }
      }
    }

    try {
      const readResult = readConfinedRegularFileSync(trimmed, {
        maxBytes: MAX_OMLX_DESCRIPTOR_BYTES,
        allowEmpty: false,
        label: "oMLX descriptor",
        pinnedParent,
      });
      return this.#commitParsedDescriptor(
        readResult.content,
        readResult.stat,
        readResult.pinnedParent,
        now,
      );
    } catch {
      if (this.#state.kind !== "absent") {
        this.#generation += 1;
      }
      this.#lastCheckAt = now;
      this.#resetCachedDescriptor();
      return { kind: "absent" };
    }
  }

  read(
    descriptorPath: string | undefined,
  ): LocalArenaOmlxDescriptor | undefined {
    const state = this.readState(descriptorPath);
    return state.kind === "omlx" ? state.descriptor : undefined;
  }

  #commitParsedDescriptor(
    raw: string,
    stat: {
      readonly dev: bigint;
      readonly ino: bigint;
      readonly mtimeNs: bigint;
      readonly ctimeNs: bigint;
      readonly size: bigint;
    },
    pinnedParent: PinnedParentDir,
    now: number,
  ): LocalArenaOmlxDescriptorState {
    const parsed = parseDescriptorContent(
      raw,
      this.#assertLoopback,
      pinnedParent,
    );
    this.#state = parsed.state;
    this.#lastCheckAt = now;
    this.#lastParentCanonicalPath = pinnedParent.canonicalPath;
    this.#lastParentDev = pinnedParent.dev;
    this.#lastParentIno = pinnedParent.ino;
    this.#lastDev = stat.dev;
    this.#lastIno = stat.ino;
    this.#lastMtimeNs = stat.mtimeNs;
    this.#lastCtimeNs = stat.ctimeNs;
    this.#lastSize = stat.size;
    this.#lastRaw = raw;
    this.#lastApiKeyFile = parsed.apiKeyFile;
    this.#lastApiKeyFileIdentity = parsed.apiKeyFileIdentity;
    this.#generation += 1;
    return this.#state;
  }

  #resetCachedDescriptor(): void {
    this.#state = { kind: "absent" };
    this.#lastParentCanonicalPath = "";
    this.#lastParentDev = -1n;
    this.#lastParentIno = -1n;
    this.#lastDev = -1n;
    this.#lastIno = -1n;
    this.#lastMtimeNs = -1n;
    this.#lastCtimeNs = -1n;
    this.#lastSize = -1n;
    this.#lastRaw = undefined;
    this.#lastApiKeyFile = undefined;
    this.#lastApiKeyFileIdentity = EMPTY_KEY_FILE_IDENTITY;
  }

  #clear(): void {
    this.#lastPath = "";
    this.#lastCheckAt = -1;
    this.#resetCachedDescriptor();
  }
}

function hasValidLoopbackEnvUrlOverride(
  env: NodeJS.ProcessEnv,
  assertLoopback: (rawUrl: string) => URL,
): boolean {
  for (const candidate of [
    env.LOCAL_AI_LAB_LLM_URL?.trim(),
    env.LINGER_LOCAL_INFERENCE_URL?.trim(),
    env.OMLX_BASE_URL?.trim(),
  ]) {
    if (!candidate) continue;
    try {
      assertLoopback(candidate);
      return true;
    } catch {
      // Ignore non-loopback or malformed env candidates and continue.
    }
  }
  return false;
}

export function resolveLoopbackOmlxTarget(options: {
  readonly configuredUrl: URL;
  readonly defaultUrl: string;
  readonly urlSource?: "managed" | "explicit";
  readonly hasExplicitUrlOverride?: boolean;
  readonly forceRevalidate?: boolean;
  readonly explicitApiKey?: string;
  readonly descriptorFile?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly cache: ArenaOmlxDescriptorCache;
  readonly assertLoopback: (rawUrl: string) => URL;
  readonly normalizeChatUrl: (rawUrl: string) => URL;
}): ResolvedLoopbackOmlxTarget {
  const env = options.environment ?? process.env;
  const descriptorPath = resolveArenaOmlxDescriptorPath({
    descriptorFile: options.descriptorFile,
    environment: env,
  });
  const descriptorState = options.cache.readState(descriptorPath, {
    forceRevalidate: options.forceRevalidate,
  });
  const descriptorGeneration = options.cache.generation;
  const hasEnvUrlOverride = hasValidLoopbackEnvUrlOverride(
    env,
    options.assertLoopback,
  );
  const isDefaultTarget =
    options.urlSource === "managed"
      ? true
      : options.urlSource === "explicit" ||
          options.hasExplicitUrlOverride === true ||
          hasEnvUrlOverride
        ? false
        : options.configuredUrl.toString() === options.defaultUrl;

  if (descriptorState.kind === "non_chat_provider") {
    let matchesNonChatOrigin = false;
    if (descriptorState.baseUrl) {
      try {
        const nonChatUrl = options.assertLoopback(descriptorState.baseUrl);
        matchesNonChatOrigin = sameLoopbackOrigin(
          options.configuredUrl,
          nonChatUrl,
        );
      } catch {
        matchesNonChatOrigin = false;
      }
    }
    if (isDefaultTarget || matchesNonChatOrigin) {
      return {
        endpointUrl: options.configuredUrl,
        nonChatDescriptorProvider: descriptorState.provider,
        descriptorState,
        descriptorGeneration,
      };
    }
    const explicitKey = normalizeOptionalString(options.explicitApiKey);
    const envKey = resolveEnvApiKey(env);
    const apiKey = explicitKey ?? envKey;
    return {
      endpointUrl: options.configuredUrl,
      ...(apiKey ? { apiKey } : {}),
      descriptorState,
      descriptorGeneration,
    };
  }

  const descriptor =
    descriptorState.kind === "omlx" ? descriptorState.descriptor : undefined;
  let endpointUrl = isDefaultTarget
    ? options.normalizeChatUrl(options.defaultUrl)
    : options.configuredUrl;
  let descriptorOriginUrl: URL | undefined;
  if (descriptor?.baseUrl) {
    try {
      descriptorOriginUrl = options.assertLoopback(descriptor.baseUrl);
      if (isDefaultTarget) {
        endpointUrl = options.normalizeChatUrl(descriptor.baseUrl);
      }
    } catch {
      descriptorOriginUrl = undefined;
    }
  }

  const originMatchesDescriptor =
    descriptorOriginUrl !== undefined &&
    sameLoopbackOrigin(endpointUrl, descriptorOriginUrl);

  const explicitKey = normalizeOptionalString(options.explicitApiKey);
  const envKey = resolveEnvApiKey(env);
  const apiKey =
    explicitKey ??
    envKey ??
    (originMatchesDescriptor ? descriptor?.apiKey : undefined);

  return {
    endpointUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(originMatchesDescriptor && descriptor?.chatModel
      ? { chatModel: descriptor.chatModel }
      : {}),
    ...(originMatchesDescriptor && descriptor?.decisionModel
      ? { decisionModel: descriptor.decisionModel }
      : {}),
    descriptorState,
    descriptorGeneration,
  };
}
