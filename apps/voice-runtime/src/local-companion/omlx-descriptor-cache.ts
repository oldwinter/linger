import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  classifyOmlxDescriptorProvider,
  type OmlxDescriptorProviderClassification,
} from "@linger/service-kit";

import {
  assertLoopbackEndpoint,
  normalizeLoopbackChatCompletionsUrl,
  VoiceCompanionError,
} from "./loopback.js";

export {
  classifyOmlxDescriptorProvider,
  type OmlxDescriptorProviderClassification,
};

export const DEFAULT_OMLX_CHAT_COMPLETIONS_URL =
  "http://127.0.0.1:8000/v1/chat/completions";
const MAX_OMLX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_OMLX_API_KEY_FILE_BYTES = 4 * 1024;
const OMLX_DESCRIPTOR_REFRESH_INTERVAL_MS = 5_000;

export function hasCompanionControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeOptionalSecretOrId(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || hasCompanionControlChars(trimmed)) return undefined;
  return trimmed;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

function sameLoopbackOrigin(leftRaw: string, rightRaw: string): boolean {
  let left: URL;
  let right: URL;
  try {
    left = new URL(leftRaw);
    right = new URL(rightRaw);
  } catch {
    return false;
  }
  if (left.protocol !== right.protocol) return false;
  if (effectivePort(left) !== effectivePort(right)) return false;
  const norm = (h: string): string => {
    const lower = h.toLowerCase();
    return lower.startsWith("[") && lower.endsWith("]")
      ? lower.slice(1, -1)
      : lower;
  };
  const lh = norm(left.hostname);
  const rh = norm(right.hostname);
  if (lh === rh) return true;
  const isV4 = (h: string): boolean => h === "127.0.0.1" || h === "localhost";
  return isV4(lh) && isV4(rh);
}

interface CompanionOmlxDescriptor {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly chatModel?: string;
}

type CompanionOmlxDescriptorState =
  | {
      readonly kind: "omlx";
      readonly descriptor: CompanionOmlxDescriptor;
    }
  | {
      readonly kind: "non_chat_provider";
      readonly provider: string;
      readonly baseUrl?: string;
    }
  | {
      readonly kind: "absent";
    };

export interface ResolvedCompanionRuntimeTarget {
  readonly completionUrl: string;
  readonly apiKey?: string;
  readonly descriptorChatModel?: string;
  readonly descriptorGeneration: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CompanionKeyFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
}

const EMPTY_COMPANION_KEY_FILE_IDENTITY: CompanionKeyFileIdentity = {
  dev: -1,
  ino: -1,
  mtimeMs: -1,
  ctimeMs: -1,
  size: -1,
};

function readCompanionKeyFileIdentity(
  filePath: string,
): CompanionKeyFileIdentity {
  try {
    const keyStat = lstatSync(filePath);
    if (
      !keyStat.isSymbolicLink() &&
      keyStat.isFile() &&
      keyStat.size > 0 &&
      keyStat.size <= MAX_OMLX_API_KEY_FILE_BYTES
    ) {
      return {
        dev: keyStat.dev,
        ino: keyStat.ino,
        mtimeMs: keyStat.mtimeMs,
        ctimeMs: keyStat.ctimeMs,
        size: keyStat.size,
      };
    }
  } catch {
    // Missing or unreadable keyfile maps to empty identity.
  }
  return EMPTY_COMPANION_KEY_FILE_IDENTITY;
}

function sameCompanionKeyFileIdentity(
  left: CompanionKeyFileIdentity,
  right: CompanionKeyFileIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.size === right.size
  );
}

function readPrivateApiKeyFile(filePath: string): {
  readonly key?: string;
  readonly identity: CompanionKeyFileIdentity;
} {
  const trimmed = filePath.trim();
  if (!trimmed || hasCompanionControlChars(trimmed)) {
    return { identity: EMPTY_COMPANION_KEY_FILE_IDENTITY };
  }
  try {
    const stat = lstatSync(trimmed);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_API_KEY_FILE_BYTES
    ) {
      return { identity: EMPTY_COMPANION_KEY_FILE_IDENTITY };
    }
    const key = normalizeOptionalSecretOrId(readFileSync(trimmed, "utf8"));
    return {
      key,
      identity: {
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
      },
    };
  } catch {
    return { identity: EMPTY_COMPANION_KEY_FILE_IDENTITY };
  }
}

function resolveEnvDescriptorPath(
  explicitPath: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const explicit = explicitPath?.trim();
  if (explicit && !hasCompanionControlChars(explicit)) return explicit;
  for (const key of [
    "LINGER_OMLX_DESCRIPTOR_FILE",
    "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE",
    "OMLX_RUNTIME_DESCRIPTOR_FILE",
  ] as const) {
    const val = env[key]?.trim();
    if (val && !hasCompanionControlChars(val)) return val;
  }
  const stateDir = env.LINGER_COMPUTER_STATE_DIR?.trim();
  if (stateDir && !hasCompanionControlChars(stateDir)) {
    return path.join(
      path.resolve(stateDir),
      "local-models",
      "omlx-runtime.json",
    );
  }
  return undefined;
}

function resolveEnvApiKey(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of [
    "VOICE_LOCAL_LLM_API_KEY",
    "LINGER_OMLX_API_KEY",
    "OMLX_API_KEY",
  ] as const) {
    const val = normalizeOptionalSecretOrId(env[key]);
    if (val) return val;
  }
  for (const key of [
    "LINGER_OMLX_API_KEY_FILE",
    "OMLX_API_KEY_FILE",
  ] as const) {
    const p = env[key]?.trim();
    if (p) {
      const read = readPrivateApiKeyFile(p);
      if (read.key) return read.key;
    }
  }
  return undefined;
}

export function resolveCompanionEnvEndpointUrl(env: NodeJS.ProcessEnv): string {
  for (const candidate of [
    env.VOICE_LOCAL_LLM_URL?.trim(),
    env.LOCAL_AI_LAB_LLM_URL?.trim(),
    env.LINGER_LOCAL_INFERENCE_URL?.trim(),
    env.OMLX_BASE_URL?.trim(),
  ]) {
    if (!candidate) continue;
    try {
      assertLoopbackEndpoint(candidate, { label: "local LLM endpoint" });
      return candidate;
    } catch {
      // Ignore non-loopback env values and continue fallback chain.
    }
  }
  return DEFAULT_OMLX_CHAT_COMPLETIONS_URL;
}

export function resolveCompanionUrlSource(options: {
  readonly explicitSource?: "managed" | "explicit";
  readonly hasExplicitUrlOverride?: boolean;
  readonly hadEndpointOption: boolean;
  readonly configuredCompletionUrl: string;
  readonly descriptorFile?: string;
  readonly env: NodeJS.ProcessEnv;
}): "managed" | "explicit" {
  if (
    options.explicitSource === "managed" ||
    options.explicitSource === "explicit"
  ) {
    return options.explicitSource;
  }
  if (options.hasExplicitUrlOverride !== undefined) {
    return options.hasExplicitUrlOverride ? "explicit" : "managed";
  }
  const voiceUrl = options.env.VOICE_LOCAL_LLM_URL?.trim() ?? "";
  const labUrl = options.env.LOCAL_AI_LAB_LLM_URL?.trim() ?? "";
  const inferUrl = options.env.LINGER_LOCAL_INFERENCE_URL?.trim() ?? "";
  const omlxUrl = options.env.OMLX_BASE_URL?.trim() ?? "";
  const hasDescriptorPath = Boolean(
    resolveEnvDescriptorPath(options.descriptorFile, options.env),
  );
  if (
    hasDescriptorPath &&
    voiceUrl !== "" &&
    omlxUrl === voiceUrl &&
    labUrl === "" &&
    inferUrl === ""
  ) {
    try {
      const envCompletionUrl = normalizeLoopbackChatCompletionsUrl(voiceUrl, {
        label: "local LLM endpoint",
      });
      if (voiceUrl === envCompletionUrl) {
        if (
          options.hadEndpointOption &&
          options.configuredCompletionUrl !== envCompletionUrl
        ) {
          return "explicit";
        }
        return "managed";
      }
    } catch {
      // Fall through to valid-loopback scan below.
    }
  }
  for (const candidate of [voiceUrl, labUrl, inferUrl, omlxUrl]) {
    if (!candidate) continue;
    try {
      normalizeLoopbackChatCompletionsUrl(candidate, {
        label: "local LLM endpoint",
      });
      return "explicit";
    } catch {
      // Ignore non-loopback env values and continue fallback chain.
    }
  }
  if (!options.hadEndpointOption) {
    return "managed";
  }
  return options.configuredCompletionUrl === DEFAULT_OMLX_CHAT_COMPLETIONS_URL
    ? "managed"
    : "explicit";
}

export class CompanionOmlxTargetResolver {
  readonly #configuredCompletionUrl: string;
  readonly #urlSource: "managed" | "explicit";
  readonly #explicitApiKey: string | undefined;
  readonly #descriptorFile: string | undefined;
  readonly #env: NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #onGenerationInvalidate: () => void;
  #descriptorCache: {
    readonly path: string;
    readonly checkedAtMs: number;
    readonly dev: number;
    readonly ino: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
    readonly size: number;
    readonly raw?: string;
    readonly apiKeyFile?: string;
    readonly apiKeyFileIdentity: CompanionKeyFileIdentity;
    readonly state: CompanionOmlxDescriptorState;
  } | null = null;
  #descriptorGeneration = 0;

  constructor(options: {
    readonly configuredCompletionUrl: string;
    readonly urlSource: "managed" | "explicit";
    readonly explicitApiKey?: string;
    readonly descriptorFile?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly now: () => number;
    readonly onGenerationInvalidate: () => void;
  }) {
    this.#configuredCompletionUrl = options.configuredCompletionUrl;
    this.#urlSource = options.urlSource;
    this.#explicitApiKey = options.explicitApiKey;
    this.#descriptorFile = options.descriptorFile;
    this.#env = options.env;
    this.#now = options.now;
    this.#onGenerationInvalidate = options.onGenerationInvalidate;
  }

  #recordAbsentDescriptor(
    descPath: string,
    nowMs: number,
  ): {
    readonly kind: "absent";
  } {
    const cached = this.#descriptorCache;
    if (
      cached &&
      (cached.path !== descPath || cached.state.kind !== "absent")
    ) {
      this.#descriptorGeneration += 1;
      this.#onGenerationInvalidate();
    }
    this.#descriptorCache = {
      path: descPath,
      checkedAtMs: nowMs,
      dev: -1,
      ino: -1,
      mtimeMs: -1,
      ctimeMs: -1,
      size: -1,
      apiKeyFileIdentity: EMPTY_COMPANION_KEY_FILE_IDENTITY,
      state: { kind: "absent" },
    };
    return { kind: "absent" };
  }

  #commitDescriptorRaw(
    descPath: string,
    raw: string,
    stat: {
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly ctimeMs: number;
      readonly size: number;
    },
    nowMs: number,
  ): CompanionOmlxDescriptorState {
    this.#descriptorGeneration += 1;
    this.#onGenerationInvalidate();

    const recordInvalid = (): CompanionOmlxDescriptorState => {
      this.#descriptorCache = {
        path: descPath,
        checkedAtMs: nowMs,
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
        raw,
        apiKeyFileIdentity: EMPTY_COMPANION_KEY_FILE_IDENTITY,
        state: { kind: "absent" },
      };
      return { kind: "absent" };
    };

    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainRecord(parsed) || parsed.version !== 1) {
        return recordInvalid();
      }

      // Check provider before reading api_key or api_key_file so retrieval-only
      // descriptors never expose or forward their credentials to chat requests.
      const providerClassification = classifyOmlxDescriptorProvider(
        parsed.provider,
      );
      if (providerClassification.kind === "invalid") {
        return recordInvalid();
      }
      if (providerClassification.kind === "non_chat_provider") {
        let nonChatBaseUrl: string | undefined;
        const rawNonChatBase = normalizeOptionalSecretOrId(parsed.base_url);
        if (rawNonChatBase) {
          try {
            nonChatBaseUrl = assertLoopbackEndpoint(rawNonChatBase, {
              label: "runtime descriptor base_url",
            })
              .toString()
              .replace(/\/+$/u, "");
          } catch {
            nonChatBaseUrl = undefined;
          }
        }
        const nonChatState: CompanionOmlxDescriptorState = {
          kind: "non_chat_provider",
          provider: providerClassification.provider,
          ...(nonChatBaseUrl ? { baseUrl: nonChatBaseUrl } : {}),
        };
        this.#descriptorCache = {
          path: descPath,
          checkedAtMs: nowMs,
          dev: stat.dev,
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          size: stat.size,
          raw,
          apiKeyFileIdentity: EMPTY_COMPANION_KEY_FILE_IDENTITY,
          state: nonChatState,
        };
        return nonChatState;
      }

      const rawBase = normalizeOptionalSecretOrId(parsed.base_url);
      if (!rawBase) {
        return recordInvalid();
      }
      const validatedBase = assertLoopbackEndpoint(rawBase, {
        label: "oMLX runtime descriptor base_url",
      });
      let apiKey = normalizeOptionalSecretOrId(parsed.api_key);
      const apiKeyFile = normalizeOptionalSecretOrId(parsed.api_key_file);
      let apiKeyFileIdentity = EMPTY_COMPANION_KEY_FILE_IDENTITY;
      if (!apiKey && apiKeyFile) {
        const read = readPrivateApiKeyFile(apiKeyFile);
        apiKey = read.key;
        apiKeyFileIdentity = read.identity;
      }
      const chatModel =
        normalizeOptionalSecretOrId(parsed.chat_model) ??
        normalizeOptionalSecretOrId(parsed.decision_model);
      const descriptor: CompanionOmlxDescriptor = {
        baseUrl: validatedBase.toString().replace(/\/+$/u, ""),
        ...(apiKey ? { apiKey } : {}),
        ...(chatModel ? { chatModel } : {}),
      };
      const omlxState: CompanionOmlxDescriptorState = {
        kind: "omlx",
        descriptor,
      };
      this.#descriptorCache = {
        path: descPath,
        checkedAtMs: nowMs,
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
        raw,
        apiKeyFile,
        apiKeyFileIdentity,
        state: omlxState,
      };
      return omlxState;
    } catch {
      return recordInvalid();
    }
  }

  #readDescriptorState(forceRevalidate = false): CompanionOmlxDescriptorState {
    const descPath = resolveEnvDescriptorPath(this.#descriptorFile, this.#env);
    if (!descPath) {
      if (this.#descriptorCache !== null) {
        this.#descriptorCache = null;
        this.#descriptorGeneration += 1;
        this.#onGenerationInvalidate();
      }
      return { kind: "absent" };
    }
    const nowMs = this.#now();
    const cached = this.#descriptorCache;

    let stat;
    try {
      stat = lstatSync(descPath);
    } catch {
      return this.#recordAbsentDescriptor(descPath, nowMs);
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_DESCRIPTOR_BYTES
    ) {
      return this.#recordAbsentDescriptor(descPath, nowMs);
    }

    const sameDescriptorStat =
      cached !== null &&
      cached.path === descPath &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size;
    const withinRefreshWindow =
      cached !== null &&
      nowMs - cached.checkedAtMs < OMLX_DESCRIPTOR_REFRESH_INTERVAL_MS;

    if (sameDescriptorStat && cached !== null) {
      const keyFileUnchanged =
        cached.state.kind !== "omlx" ||
        !cached.apiKeyFile ||
        sameCompanionKeyFileIdentity(
          readCompanionKeyFileIdentity(cached.apiKeyFile),
          cached.apiKeyFileIdentity,
        );
      if (keyFileUnchanged && withinRefreshWindow && !forceRevalidate) {
        return cached.state;
      }
      if (keyFileUnchanged && cached.raw !== undefined) {
        try {
          const raw = readFileSync(descPath, "utf8");
          if (raw === cached.raw) {
            this.#descriptorCache = { ...cached, checkedAtMs: nowMs };
            return cached.state;
          }
          return this.#commitDescriptorRaw(descPath, raw, stat, nowMs);
        } catch {
          return this.#recordAbsentDescriptor(descPath, nowMs);
        }
      }
    }

    try {
      const raw = readFileSync(descPath, "utf8");
      return this.#commitDescriptorRaw(descPath, raw, stat, nowMs);
    } catch {
      return this.#recordAbsentDescriptor(descPath, nowMs);
    }
  }

  resolveRuntimeTarget(
    forceRevalidate = false,
  ): ResolvedCompanionRuntimeTarget {
    const configuredCompletionUrl = this.#configuredCompletionUrl;
    const descriptorState = this.#readDescriptorState(forceRevalidate);
    const descriptorGeneration = this.#descriptorGeneration;
    const usesManagedTarget = this.#urlSource === "managed";

    if (descriptorState.kind === "non_chat_provider") {
      const matchesNonChatOrigin =
        descriptorState.baseUrl !== undefined &&
        sameLoopbackOrigin(configuredCompletionUrl, descriptorState.baseUrl);
      if (usesManagedTarget || matchesNonChatOrigin) {
        this.#onGenerationInvalidate();
        throw new VoiceCompanionError({
          code: "local_llm_failed",
          statusCode: 503,
          message: `Local chat LLM is unavailable while runtime descriptor provider is "${descriptorState.provider}".`,
          details: {
            provider: descriptorState.provider,
            reason: "non_chat_descriptor_provider",
          },
        });
      }
      const explicitApiKey =
        this.#explicitApiKey ?? resolveEnvApiKey(this.#env);
      return {
        completionUrl: configuredCompletionUrl,
        ...(explicitApiKey ? { apiKey: explicitApiKey } : {}),
        descriptorGeneration,
      };
    }

    const descriptor =
      descriptorState.kind === "omlx" ? descriptorState.descriptor : undefined;
    let completionUrl = usesManagedTarget
      ? DEFAULT_OMLX_CHAT_COMPLETIONS_URL
      : configuredCompletionUrl;
    if (descriptor?.baseUrl && usesManagedTarget) {
      completionUrl = normalizeLoopbackChatCompletionsUrl(descriptor.baseUrl, {
        label: "local LLM endpoint",
      });
    }
    const originMatches =
      descriptor !== undefined &&
      sameLoopbackOrigin(completionUrl, descriptor.baseUrl);
    const apiKey =
      this.#explicitApiKey ??
      resolveEnvApiKey(this.#env) ??
      (originMatches ? descriptor?.apiKey : undefined);
    return {
      completionUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(originMatches && descriptor?.chatModel
        ? { descriptorChatModel: descriptor.chatModel }
        : {}),
      descriptorGeneration,
    };
  }
}
