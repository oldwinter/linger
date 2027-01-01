import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { existsSync, readFileSync } from "node:fs";
import { types } from "node:util";

const BUDGET_FIELD_RE = /^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$/;
const REASONING_BUDGET_FIELDS = [
  "reasoning_budget_tokens",
  "reasoning_budget",
  "thinking_budget_tokens",
  "thinking_budget",
  "thinking_token_budget",
  "reasoning_token_budget",
];
const NESTED_THINKING_BUDGET_KEYS = ["budget_tokens", "max_tokens", "budget"];
const NESTED_REASONING_BUDGET_KEYS = ["max_tokens", "budget_tokens", "budget"];
const ENVELOPE_KEYS = [
  "schema",
  "messages",
  "reasoning_budget_tokens",
  "reasoning_budget",
  "reasoning_budget_field",
  "thinking_budget",
  "thinking_budget_tokens",
  "thinking_token_budget",
  "reasoning_token_budget",
  "temperature",
  "top_p",
  "top_k",
  "min_p",
  "presence_penalty",
  "repetition_penalty",
  "sampling_defaults",
  "max_tokens",
  "disable_thinking",
  "local_model",
  "lora_adapter",
];

function positiveTruncInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : undefined;
}

function nonNegativeInt(value) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    !Number.isSafeInteger(value)
  ) {
    return undefined;
  }
  return value === 0 ? 0 : value;
}

const OBJECT_PROTOTYPE = Object.prototype;
const OBJECT_TO_STRING = Object.prototype.toString;
const FUNCTION_TO_STRING = Function.prototype.toString;
const HAS_OWN = Object.hasOwn;
const GET_OWN_PROPERTY_DESCRIPTOR = Object.getOwnPropertyDescriptor;
const GET_PROTOTYPE_OF = Object.getPrototypeOf;
const INIT_PROTO_DESC = GET_OWN_PROPERTY_DESCRIPTOR(
  OBJECT_PROTOTYPE,
  "__proto__",
);
const HAS_THROWING_PROTO_ACCESSOR =
  INIT_PROTO_DESC !== undefined &&
  typeof INIT_PROTO_DESC.get === "function" &&
  INIT_PROTO_DESC.get === INIT_PROTO_DESC.set;

const OBJECT_PROTOTYPE_INTRINSIC_METHODS = [
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toString",
  "valueOf",
  "toLocaleString",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
];

function hasFunctionSource(fn, expectedSource) {
  try {
    return FUNCTION_TO_STRING.call(fn) === expectedSource;
  } catch {
    return false;
  }
}

function isNativeNonConstructor(fn, expectedSource) {
  return (
    typeof fn === "function" &&
    !types.isProxy(fn) &&
    !HAS_OWN(fn, "prototype") &&
    hasFunctionSource(fn, expectedSource)
  );
}

function isNativeProtoAccessor(fn, expectedSource) {
  if (typeof fn !== "function" || types.isProxy(fn)) {
    return false;
  }
  if (!HAS_OWN(fn, "prototype")) {
    return hasFunctionSource(fn, expectedSource);
  }
  return (
    HAS_THROWING_PROTO_ACCESSOR &&
    GET_OWN_PROPERTY_DESCRIPTOR(fn, "name")?.value === "" &&
    hasFunctionSource(fn, "function () { [native code] }")
  );
}

function hasForeignObjectPrototypeIntrinsics(value) {
  for (const key of OBJECT_PROTOTYPE_INTRINSIC_METHODS) {
    const desc = GET_OWN_PROPERTY_DESCRIPTOR(value, key);
    if (
      desc !== undefined &&
      !desc.enumerable &&
      isNativeNonConstructor(desc.value, `function ${key}() { [native code] }`)
    ) {
      return true;
    }
  }
  const protoDesc = GET_OWN_PROPERTY_DESCRIPTOR(value, "__proto__");
  return (
    protoDesc !== undefined &&
    !protoDesc.enumerable &&
    (isNativeProtoAccessor(
      protoDesc.get,
      "function get __proto__() { [native code] }",
    ) ||
      isNativeProtoAccessor(
        protoDesc.set,
        "function set __proto__() { [native code] }",
      ))
  );
}

function isObjectPrototypeLike(value, proto) {
  const ctorDesc = GET_OWN_PROPERTY_DESCRIPTOR(value, "constructor");
  if (ctorDesc !== undefined && typeof ctorDesc.value === "function") {
    if (types.isProxy(ctorDesc.value)) {
      return true;
    }
    try {
      const protoDesc = GET_OWN_PROPERTY_DESCRIPTOR(
        ctorDesc.value,
        "prototype",
      );
      if (protoDesc !== undefined && protoDesc.value === value) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return proto === null && hasForeignObjectPrototypeIntrinsics(value);
}

function isBuiltinOrExoticObject(value) {
  return (
    types.isProxy(value) ||
    types.isArgumentsObject(value) ||
    types.isModuleNamespaceObject(value) ||
    types.isExternal(value) ||
    types.isMap(value) ||
    types.isSet(value) ||
    types.isWeakMap(value) ||
    types.isWeakSet(value) ||
    types.isDate(value) ||
    types.isRegExp(value) ||
    types.isNativeError(value) ||
    types.isPromise(value) ||
    types.isBoxedPrimitive(value) ||
    types.isAnyArrayBuffer(value) ||
    types.isArrayBufferView(value) ||
    types.isGeneratorObject(value) ||
    types.isMapIterator(value) ||
    types.isSetIterator(value) ||
    types.isKeyObject(value) ||
    types.isCryptoKey(value)
  );
}

function isPlainRecord(value) {
  if (value === OBJECT_PROTOTYPE) {
    return false;
  }
  if (
    value === null ||
    typeof value !== "object" ||
    isBuiltinOrExoticObject(value) ||
    Array.isArray(value)
  ) {
    return false;
  }
  const proto = GET_PROTOTYPE_OF(value);
  if (proto !== OBJECT_PROTOTYPE && proto !== null) {
    return false;
  }
  if (
    isObjectPrototypeLike(value, proto) ||
    HAS_OWN(value, Symbol.toStringTag)
  ) {
    return false;
  }
  try {
    return OBJECT_TO_STRING.call(value) === "[object Object]";
  } catch {
    return false;
  }
}

function canWritePlainProperty(target, key) {
  const ownDesc = Object.getOwnPropertyDescriptor(target, key);
  if (ownDesc !== undefined) {
    return "value" in ownDesc && ownDesc.writable === true;
  }
  if (!Object.isExtensible(target)) {
    return false;
  }
  let proto = Object.getPrototypeOf(target);
  while (proto !== null) {
    const protoDesc = Object.getOwnPropertyDescriptor(proto, key);
    if (protoDesc !== undefined) {
      return "value" in protoDesc && protoDesc.writable === true;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return true;
}

function isDisabledThinkingToken(value) {
  if (value === false) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "none" ||
    normalized === "off" ||
    normalized === "disabled" ||
    normalized === "false"
  );
}

function isNonPositiveFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value <= 0;
}

function finiteInRange(value, minVal, maxVal, { minExclusive = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  if (minExclusive ? value <= minVal : value < minVal) {
    return undefined;
  }
  if (value > maxVal) {
    return undefined;
  }
  return value;
}

const schemaPath = new URL("./structured.json", import.meta.url);
const rawConfig = existsSync(schemaPath)
  ? JSON.parse(readFileSync(schemaPath, "utf8"))
  : undefined;

const SKYDIVE_PRIORITY_HEADER = "X-Skydive-Priority";
const SKYDIVE_PRIORITY_CACHE_KEY = Symbol.for("linger.pi.skydivePriority");
const hasSkydivePriorityEnv = Object.hasOwn(
  process.env,
  "LINGER_PI_SKYDIVE_PRIORITY",
);
const rawSkydivePriority = hasSkydivePriorityEnv
  ? (process.env.LINGER_PI_SKYDIVE_PRIORITY ?? "").trim().toLowerCase()
  : typeof globalThis[SKYDIVE_PRIORITY_CACHE_KEY] === "string"
    ? globalThis[SKYDIVE_PRIORITY_CACHE_KEY]
    : "";
if (hasSkydivePriorityEnv) {
  delete process.env.LINGER_PI_SKYDIVE_PRIORITY;
}
const skydivePriority =
  rawSkydivePriority === "foreground" || rawSkydivePriority === "background"
    ? rawSkydivePriority
    : "";
globalThis[SKYDIVE_PRIORITY_CACHE_KEY] = skydivePriority;

function isManagedKitModel(model) {
  if (!model || typeof model !== "object" || Array.isArray(model)) {
    return false;
  }
  const provider =
    typeof model.provider === "string"
      ? model.provider.trim().toLowerCase()
      : "";
  const api = typeof model.api === "string" ? model.api.trim() : "";
  return (
    provider.startsWith("localmodels-lib-") && api === "openai-completions"
  );
}

function applySkydivePriorityHeader(headers, modelHeaders, priority) {
  const target = SKYDIVE_PRIORITY_HEADER.toLowerCase();
  const matches = (key) => key.toLowerCase() === target;
  const eventMatches = Object.keys(headers).filter(matches);
  const modelMatches = isPlainRecord(modelHeaders)
    ? Object.keys(modelHeaders).filter(matches)
    : [];
  if (!priority) {
    const keys = [...eventMatches, ...modelMatches];
    if (!keys.every((key) => canWritePlainProperty(headers, key))) return;
    for (const key of keys) headers[key] = null;
    return;
  }
  const writeKey =
    modelMatches.length > 0 &&
    modelMatches.includes(SKYDIVE_PRIORITY_HEADER) &&
    modelMatches[modelMatches.length - 1] !== SKYDIVE_PRIORITY_HEADER
      ? modelMatches[modelMatches.length - 1]
      : SKYDIVE_PRIORITY_HEADER;
  // Validate the whole update before replacing differently cased headers.
  if (
    !Object.isExtensible(headers) ||
    eventMatches.some(
      (key) => !GET_OWN_PROPERTY_DESCRIPTOR(headers, key).configurable,
    ) ||
    ![...modelMatches, writeKey].every((key) =>
      canWritePlainProperty(headers, key),
    )
  ) {
    return;
  }
  for (const key of eventMatches) delete headers[key];
  for (const key of modelMatches) headers[key] = null;
  headers[writeKey] = priority;
}

const isPlainObject =
  rawConfig !== null &&
  typeof rawConfig === "object" &&
  !Array.isArray(rawConfig);
const isEnvelope =
  isPlainObject &&
  (Object.keys(rawConfig).length === 0 ||
    ENVELOPE_KEYS.some((key) => key in rawConfig));
const envelope = isEnvelope ? rawConfig : { schema: rawConfig };
const {
  schema,
  messages,
  reasoning_budget_field: rawBudgetField,
  temperature: rawTemperature,
  top_p: rawTopP,
  top_k: rawTopK,
  min_p: rawMinP,
  presence_penalty: rawPresencePenalty,
  repetition_penalty: rawRepetitionPenalty,
  sampling_defaults: rawSamplingDefaults,
  max_tokens: rawMaxTokens,
  disable_thinking: disableThinking,
  local_model: rawLocalModel,
  lora_adapter: rawLoraAdapter,
} = envelope;

const LORA_ADAPTER_RE = /^[A-Za-z0-9._:/-]{1,160}$/;
const perRequestLoraAdapter =
  typeof rawLoraAdapter === "string" &&
  rawLoraAdapter === rawLoraAdapter.trim() &&
  !rawLoraAdapter.startsWith("/") &&
  !rawLoraAdapter.endsWith("/") &&
  !rawLoraAdapter.startsWith("-") &&
  !rawLoraAdapter.includes("..") &&
  !rawLoraAdapter.includes("//") &&
  !/^[A-Za-z]:/.test(rawLoraAdapter) &&
  LORA_ADAPTER_RE.test(rawLoraAdapter)
    ? rawLoraAdapter
    : undefined;

const explicitLocalModel =
  typeof rawLocalModel === "boolean" ? rawLocalModel : undefined;

const explicitBudgetField =
  typeof rawBudgetField === "string" && BUDGET_FIELD_RE.test(rawBudgetField)
    ? rawBudgetField
    : "";

const allBudgetFields =
  explicitBudgetField && !REASONING_BUDGET_FIELDS.includes(explicitBudgetField)
    ? [explicitBudgetField, ...REASONING_BUDGET_FIELDS]
    : REASONING_BUDGET_FIELDS;

let configuredBudget;
let configuredBudgetField = explicitBudgetField || "reasoning_budget_tokens";
let strictestConfigKey = "";
for (const key of allBudgetFields) {
  const parsed = positiveTruncInt(envelope[key]);
  if (parsed !== undefined) {
    if (configuredBudget === undefined || parsed < configuredBudget) {
      configuredBudget = parsed;
      strictestConfigKey = key;
    }
  }
}
if (!explicitBudgetField && strictestConfigKey) {
  configuredBudgetField = strictestConfigKey;
}

const maxTokens = positiveTruncInt(rawMaxTokens);
const temperature = finiteInRange(rawTemperature, 0, 2);
const topP = finiteInRange(rawTopP, 0, 1, { minExclusive: true });
const topK = nonNegativeInt(rawTopK);
const minP = finiteInRange(rawMinP, 0, 1);
const presencePenalty = finiteInRange(rawPresencePenalty, -2, 2);
const repetitionPenalty = finiteInRange(rawRepetitionPenalty, 0, 2, {
  minExclusive: true,
});
const samplingDefaultsObj = isPlainRecord(rawSamplingDefaults)
  ? rawSamplingDefaults
  : {};
const defaultTemperature = finiteInRange(samplingDefaultsObj.temperature, 0, 2);
const defaultTopP = finiteInRange(samplingDefaultsObj.top_p, 0, 1, {
  minExclusive: true,
});
const defaultTopK = nonNegativeInt(samplingDefaultsObj.top_k);
const defaultMinP = finiteInRange(samplingDefaultsObj.min_p, 0, 1);
const defaultPresencePenalty = finiteInRange(
  samplingDefaultsObj.presence_penalty,
  -2,
  2,
);
const defaultRepetitionPenalty = finiteInRange(
  samplingDefaultsObj.repetition_penalty,
  0,
  2,
  { minExclusive: true },
);
const omlxCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
const omlxCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_OFF;

const OMLX_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const OMLX_API_ENDPOINT_SUFFIX_RE =
  /\/+(?:chat\/+completions|completions|responses|messages|embeddings|models)$/iu;
const OMLX_TRAILING_V1_SEGMENT_RE = /\/+v1$/iu;

function normalizeOmlxBasePath(rawPathname) {
  return String(rawPathname ?? "")
    .replace(/\/+$/u, "")
    .replace(OMLX_API_ENDPOINT_SUFFIX_RE, "")
    .replace(/\/+$/u, "");
}

function canonicalizeOmlxUrlParts(origin, basePath) {
  const rootUrl = origin + basePath;
  if (OMLX_TRAILING_V1_SEGMENT_RE.test(basePath)) {
    const mountPath = basePath.replace(OMLX_TRAILING_V1_SEGMENT_RE, "");
    const publishedUrl = origin + mountPath + "/v1";
    return {
      origin,
      rootUrl,
      publishedUrl,
      baseUrl: publishedUrl,
    };
  }
  return {
    origin,
    rootUrl,
    publishedUrl: "",
    baseUrl: rootUrl,
  };
}

function parseStrictLoopbackOrigin(rawUrl) {
  const value = rawUrl instanceof URL ? rawUrl.href : rawUrl;
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return "";
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return "";
    }
    if (/^\/+p(?:\/|$)/u.test(parsed.pathname)) {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

function hasStrictLoopbackTarget(event, ctx) {
  const candidates = [
    event?.url,
    event?.baseUrl,
    event?.baseURL,
    ctx?.model?.baseUrl,
    ctx?.model?.baseURL,
  ]
    .map((v) => (v instanceof URL ? v.href : v))
    .filter((v) => typeof v === "string" && v.trim() !== "");
  if (candidates.length === 0) return false;
  let expectedOrigin = "";
  for (const candidate of candidates) {
    const origin = parseStrictLoopbackOrigin(candidate);
    if (!origin) return false;
    if (!expectedOrigin) {
      expectedOrigin = origin;
    } else if (origin !== expectedOrigin) {
      return false;
    }
  }
  return true;
}

function isLoopbackHttpBase(rawUrl) {
  const value = rawUrl instanceof URL ? rawUrl.href : rawUrl;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#")) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "http:" ||
      !parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isLoopback =
      host === "localhost" || host === "::1" || host === "127.0.0.1";
    if (!isLoopback || /^\/+p(?:\/|$)/u.test(parsed.pathname)) {
      return undefined;
    }
    return canonicalizeOmlxUrlParts(
      parsed.origin,
      normalizeOmlxBasePath(parsed.pathname),
    );
  } catch {
    return undefined;
  }
}

function findMatchingOmlxEntries(entries, reqTarget) {
  if (!entries || entries.length === 0) {
    return { matches: [], matchedPublished: false };
  }
  // Pass 1: match normalized published URLs (only final /v1 normalized) across
  // all entries before falling back to raw-root matching.
  if (reqTarget.publishedUrl) {
    const barePublished = entries.filter(
      (entry) =>
        entry.publishedUrl === "" &&
        entry.rootUrl + "/v1" === reqTarget.publishedUrl,
    );
    if (barePublished.length > 0) {
      return { matches: barePublished, matchedPublished: true };
    }
    const exactPublished = entries.filter(
      (entry) =>
        entry.publishedUrl !== "" &&
        entry.publishedUrl === reqTarget.publishedUrl,
    );
    if (exactPublished.length > 0) {
      return { matches: exactPublished, matchedPublished: true };
    }
    const mountedV1BarePublished = entries.filter(
      (entry) => entry.rootUrl + "/v1" === reqTarget.publishedUrl,
    );
    if (mountedV1BarePublished.length > 0) {
      return { matches: mountedV1BarePublished, matchedPublished: true };
    }
  }
  // Pass 2: raw-root fallback only when Pass 1 finds no published match.
  const exactRoot = entries.filter(
    (entry) => entry.rootUrl === reqTarget.rootUrl,
  );
  if (exactRoot.length > 0) {
    return { matches: exactRoot, matchedPublished: false };
  }
  const bareOrigin = entries.filter((entry) => entry.rootUrl === entry.origin);
  return { matches: bareOrigin, matchedPublished: false };
}

function resolvePendingOmlxConfig(queue, reqTarget) {
  const { matches, matchedPublished } = findMatchingOmlxEntries(
    queue,
    reqTarget,
  );
  if (matches.length === 0) return undefined;
  const cfg = matches[0];
  const idx = queue.indexOf(cfg);
  if (idx >= 0) queue.splice(idx, 1);
  return {
    cfg,
    baseUrl:
      matchedPublished && cfg.rootUrl !== reqTarget.rootUrl
        ? reqTarget.publishedUrl
        : reqTarget.rootUrl,
  };
}

function readHeaderValue(rawHeaders, targetLower) {
  if (!rawHeaders) return "";
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const k = Buffer.isBuffer(rawHeaders[i])
        ? rawHeaders[i].toString("latin1")
        : String(rawHeaders[i] ?? "");
      if (k.toLowerCase() === targetLower) {
        const v = Buffer.isBuffer(rawHeaders[i + 1])
          ? rawHeaders[i + 1].toString("utf8")
          : String(rawHeaders[i + 1] ?? "");
        return v.trim();
      }
    }
    return "";
  }
  if (typeof rawHeaders.get === "function") {
    return String(rawHeaders.get(targetLower) ?? "").trim();
  }
  if (typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k.toLowerCase() === targetLower && typeof v === "string") {
        return v.trim();
      }
    }
  }
  return "";
}

function sanitizeRequestId(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    !OMLX_REQUEST_ID_RE.test(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

const FIXED_TEMPERATURE_MODEL_RE =
  /(?:^|[/:])(?:o1|o3|o4|gpt-5|deepseek-reasoner|deepseek-v3-thinking|gemini-2\.0-flash-thinking|claude-3[-_.]7-sonnet|claude-(?:sonnet|opus|haiku)-4|claude-5)(?:[-_.\s:]|$)/iu;

const CLAUDE_MODEL_RE = /(?:^|[/:])claude(?:[-_.\s:]|$)/iu;

const LOCAL_MODEL_SELECTOR_PREFIXES = [
  "localmodels-lib-",
  "localmodels/",
  "localmodels-library/",
  "localmodels-llm/",
  "local-llama/",
  "llama.cpp/",
  "llamacpp/",
  "omlx/",
  "omlx-",
  "o-mlx/",
  "o-mlx-",
  "mlx/",
  "mlx-",
  "ollama/",
  "lmstudio/",
  "lm-studio/",
  "local:",
];

const NON_LOCAL_MODEL_APIS = new Set([
  "anthropic-messages",
  "openai-responses",
  "google-generative-ai",
  "bedrock-converse-stream",
]);

function isByokProviderName(raw) {
  if (typeof raw !== "string") return false;
  const lower = raw.trim().toLowerCase();
  return lower === "localmodels-byok" || lower.startsWith("localmodels-byok-");
}

function isByokModelSelector(raw) {
  if (typeof raw !== "string") return false;
  const lower = raw.trim().toLowerCase();
  if (!lower) return false;
  if (
    lower === "localmodels-byok" ||
    lower.endsWith("/localmodels-byok") ||
    lower.startsWith("localmodels-byok/")
  ) {
    return true;
  }
  const slashIdx = lower.indexOf("/");
  if (slashIdx < 0) return false;
  const provider = lower.slice(0, slashIdx).trim();
  const rest = lower.slice(slashIdx + 1).trim();
  if (!rest) return false;
  if (provider.startsWith("localmodels-byok-")) {
    return true;
  }
  if (provider === "localmodels-library" || provider === "localmodels") {
    const innerSlash = rest.indexOf("/");
    if (innerSlash > 0) {
      const innerProvider = rest.slice(0, innerSlash).trim();
      const innerRest = rest.slice(innerSlash + 1).trim();
      if (innerRest && isByokProviderName(innerProvider)) {
        return true;
      }
    }
  }
  return false;
}

function hasLocalModelRemainder(value, prefix) {
  if (!value.startsWith(prefix)) return false;
  const rest = value.slice(prefix.length).trim();
  if (!rest) return false;
  if (prefix.endsWith("-")) {
    const slashIdx = rest.indexOf("/");
    if (slashIdx >= 0) {
      return (
        rest.slice(0, slashIdx).trim() !== "" &&
        rest.slice(slashIdx + 1).trim() !== ""
      );
    }
  }
  return true;
}

function isLocalModelSelector(modelId) {
  if (typeof modelId !== "string") return false;
  const lower = modelId.trim().toLowerCase();
  if (
    !lower ||
    isByokModelSelector(lower) ||
    lower === "extgw-magpie" ||
    lower.startsWith("extgw-magpie/")
  ) {
    return false;
  }
  return LOCAL_MODEL_SELECTOR_PREFIXES.some((prefix) =>
    hasLocalModelRemainder(lower, prefix),
  );
}

function isLocalProviderName(provider, modelId) {
  const lower =
    typeof provider === "string" ? provider.trim().toLowerCase() : "";
  const trimmedModel = typeof modelId === "string" ? modelId.trim() : "";
  const qualified = lower && trimmedModel ? `${lower}/${trimmedModel}` : "";
  if (
    !lower ||
    lower === "extgw-magpie" ||
    isByokProviderName(lower) ||
    isByokModelSelector(qualified)
  ) {
    return false;
  }
  return (
    lower === "localmodels" ||
    lower === "localmodels-library" ||
    lower === "localmodels-llm" ||
    lower.startsWith("localmodels-lib-") ||
    lower === "local-llama" ||
    lower === "llama.cpp" ||
    lower === "llamacpp" ||
    lower === "omlx" ||
    lower.startsWith("omlx-") ||
    lower === "o-mlx" ||
    lower.startsWith("o-mlx-") ||
    lower === "mlx" ||
    lower.startsWith("mlx-") ||
    lower === "ollama" ||
    lower === "lmstudio" ||
    lower === "lm-studio"
  );
}

function isAnthropicTarget(payloadModel, ctx) {
  if (CLAUDE_MODEL_RE.test(payloadModel)) {
    return true;
  }
  const api =
    typeof ctx?.model?.api === "string"
      ? ctx.model.api.trim().toLowerCase()
      : "";
  if (api === "anthropic-messages" || api.startsWith("anthropic")) {
    return true;
  }
  const provider =
    typeof ctx?.model?.provider === "string"
      ? ctx.model.provider.trim().toLowerCase()
      : "";
  if (provider === "anthropic") {
    return true;
  }
  const ctxId = typeof ctx?.model?.id === "string" ? ctx.model.id.trim() : "";
  return CLAUDE_MODEL_RE.test(ctxId);
}

function isLocalSamplingTarget(event, ctx, payloadModel) {
  if (explicitLocalModel === false) {
    return false;
  }
  if (isAnthropicTarget(payloadModel, ctx)) {
    return false;
  }
  const ctxProvider =
    typeof ctx?.model?.provider === "string"
      ? ctx.model.provider.trim().toLowerCase()
      : "";
  const ctxId = typeof ctx?.model?.id === "string" ? ctx.model.id.trim() : "";
  const ctxApi =
    typeof ctx?.model?.api === "string"
      ? ctx.model.api.trim().toLowerCase()
      : "";
  if (NON_LOCAL_MODEL_APIS.has(ctxApi)) {
    return false;
  }
  if (ctxProvider !== "") {
    return isLocalProviderName(ctxProvider, ctxId || payloadModel);
  }
  if (isByokModelSelector(ctxId) || isByokModelSelector(payloadModel)) {
    return false;
  }
  if (explicitLocalModel === true) {
    return true;
  }
  if (hasStrictLoopbackTarget(event, ctx)) {
    return true;
  }
  return isLocalModelSelector(payloadModel);
}

function hasPayloadField(payload, key) {
  return payload[key] !== undefined && payload[key] !== null;
}

function cloneStripNestedBudgetKeys(record, keys, keepKey = "") {
  if (!isPlainRecord(record)) {
    return undefined;
  }
  const cloned = { ...record };
  for (const key of keys) {
    if (key !== keepKey) {
      delete cloned[key];
    }
  }
  return Object.keys(cloned).length > 0 ? cloned : undefined;
}

function isPayloadThinkingDisabled(payload) {
  if (isDisabledThinkingToken(payload.reasoning_effort)) {
    return true;
  }
  if (payload.enable_thinking === false) {
    return true;
  }
  if (
    isPlainRecord(payload.chat_template_kwargs) &&
    (payload.chat_template_kwargs.enable_thinking === false ||
      payload.chat_template_kwargs.thinking === false)
  ) {
    return true;
  }
  if (isDisabledThinkingToken(payload.thinking)) {
    return true;
  }
  if (isPlainRecord(payload.thinking)) {
    if (
      payload.thinking.enabled === false ||
      isDisabledThinkingToken(payload.thinking.type) ||
      isDisabledThinkingToken(payload.thinking.effort) ||
      NESTED_THINKING_BUDGET_KEYS.some((key) =>
        isNonPositiveFiniteNumber(payload.thinking[key]),
      )
    ) {
      return true;
    }
  }
  if (isDisabledThinkingToken(payload.reasoning)) {
    return true;
  }
  if (isPlainRecord(payload.reasoning)) {
    if (
      payload.reasoning.enabled === false ||
      isDisabledThinkingToken(payload.reasoning.effort) ||
      isDisabledThinkingToken(payload.reasoning.type) ||
      NESTED_REASONING_BUDGET_KEYS.some((key) =>
        isNonPositiveFiniteNumber(payload.reasoning[key]),
      )
    ) {
      return true;
    }
  }
  for (const key of allBudgetFields) {
    if (isNonPositiveFiniteNumber(payload[key])) {
      return true;
    }
  }
  return false;
}

function hasPositivePayloadBudget(payload) {
  for (const key of allBudgetFields) {
    if (positiveTruncInt(payload[key]) !== undefined) {
      return true;
    }
  }
  if (
    isPlainRecord(payload.thinking) &&
    NESTED_THINKING_BUDGET_KEYS.some(
      (key) => positiveTruncInt(payload.thinking[key]) !== undefined,
    )
  ) {
    return true;
  }
  if (
    isPlainRecord(payload.reasoning) &&
    NESTED_REASONING_BUDGET_KEYS.some(
      (key) => positiveTruncInt(payload.reasoning[key]) !== undefined,
    )
  ) {
    return true;
  }
  return false;
}

function isClaudeTemperatureBlocked(
  payload,
  payloadModel,
  requestedTemp,
  isAnthropic,
) {
  if (!isAnthropic && !CLAUDE_MODEL_RE.test(payloadModel)) return false;
  if (
    (typeof requestedTemp === "number" && requestedTemp > 1.0) ||
    (typeof payload.temperature === "number" && payload.temperature > 1.0)
  ) {
    return true;
  }
  const thinkingType = isPlainRecord(payload.thinking)
    ? String(payload.thinking.type ?? "")
        .trim()
        .toLowerCase()
    : "";
  if (thinkingType === "enabled" || thinkingType === "adaptive") {
    return true;
  }
  if (
    disableThinking !== true &&
    (configuredBudget !== undefined || hasPositivePayloadBudget(payload))
  ) {
    return true;
  }
  const effort =
    typeof payload.reasoning_effort === "string"
      ? payload.reasoning_effort.trim().toLowerCase()
      : "";
  if (effort && !isDisabledThinkingToken(effort)) {
    return true;
  }
  if (isPlainRecord(payload.reasoning)) {
    if (payload.reasoning.enabled === true) {
      return true;
    }
    const rEffort =
      typeof payload.reasoning.effort === "string"
        ? payload.reasoning.effort.trim().toLowerCase()
        : "";
    if (rEffort && !isDisabledThinkingToken(rEffort)) {
      return true;
    }
  }
  return false;
}

export default function registerStructuredOutputExtension(pi) {
  let startTracking;
  const omlxCacheHeaders = [];
  if (omlxCacheStoreOff || omlxCacheOff) {
    if (omlxCacheStoreOff) {
      omlxCacheHeaders.push(["X-oMLX-Cache-Store", "off"]);
    }
    if (omlxCacheOff) {
      omlxCacheHeaders.push(["X-oMLX-Cache", "off"]);
    }
    const requestStates = new WeakMap();
    const inFlight = new Set();
    const pendingByOrigin = new Map();
    const listeners = [];

    const unsubscribeAll = () => {
      for (const remove of listeners.splice(0)) remove();
    };
    const maybeUnsubscribe = () => {
      if (inFlight.size === 0 && pendingByOrigin.size === 0) {
        unsubscribeAll();
      }
    };
    const finishStream = (state, request) => {
      if (!state || state.ended) return;
      state.ended = true;
      if (request) requestStates.delete(request);
      inFlight.delete(state);
      if (state.requestId) {
        try {
          state.send(
            "linger.omlx_request",
            JSON.stringify({ state: "ended", requestId: state.requestId }),
          );
        } catch {
          /* Best effort. */
        }
      }
      maybeUnsubscribe();
    };
    const ensureListeners = () => {
      if (listeners.length > 0) return;
      const listen = (name, handler) => {
        const ch = diagnosticsChannel("undici:" + name);
        const safe = (ev) => {
          try {
            handler(ev);
          } catch {
            /* Best effort. */
          }
        };
        ch.subscribe(safe);
        listeners.push(() => ch.unsubscribe(safe));
      };
      listen("request:create", ({ request }) => {
        if (!request || request.method !== "POST") return;
        const path = String(request.path ?? "")
          .split(/[?#]/u, 1)[0]
          .replace(/\/+$/u, "");
        if (
          !path.startsWith("/") ||
          !/\/(?:chat\/+completions|completions|messages|responses)$/iu.test(
            path,
          )
        ) {
          return;
        }
        const origin = String(request.origin ?? "").replace(/\/+$/u, "");
        if (!origin) return;
        const reqTarget = isLoopbackHttpBase(origin + path);
        if (!reqTarget || reqTarget.origin !== origin) return;
        const queue = pendingByOrigin.get(origin);
        const resolved = resolvePendingOmlxConfig(queue, reqTarget);
        if (!resolved) return;
        const { cfg, baseUrl } = resolved;
        if (queue.length === 0) pendingByOrigin.delete(origin);
        const state = {
          origin: cfg.origin,
          baseUrl,
          model: cfg.model,
          send: cfg.send,
          requestId: "",
          ended: false,
        };
        requestStates.set(request, state);
        inFlight.add(state);
      });
      listen("request:headers", ({ request, response }) => {
        const state = requestStates.get(request);
        if (!state || state.ended || state.requestId) return;
        const reqId = sanitizeRequestId(
          readHeaderValue(response?.headers, "x-omlx-request-id"),
        );
        if (!reqId) return;
        state.requestId = reqId;
        state.send(
          "linger.omlx_request",
          JSON.stringify({
            state: "started",
            requestId: reqId,
            model: state.model,
            baseUrl: state.baseUrl,
          }),
        );
      });
      listen("request:trailers", ({ request }) => {
        const state = requestStates.get(request);
        if (state) finishStream(state, request);
      });
      listen("request:error", ({ request }) => {
        const state = requestStates.get(request);
        if (state) finishStream(state, request);
      });
    };
    const resetConfigs = () => {
      pendingByOrigin.clear();
      maybeUnsubscribe();
    };
    const shutdownAll = () => {
      pendingByOrigin.clear();
      for (const state of [...inFlight]) finishStream(state);
      unsubscribeAll();
    };
    pi.on("agent_end", resetConfigs);
    pi.on("session_shutdown", shutdownAll);
    pi.on("message_end", (event) => {
      if (event?.message?.role === "assistant") resetConfigs();
    });
    startTracking = (event, ctx) => {
      const baseRaw = ctx?.model?.baseUrl ?? ctx?.model?.baseURL;
      if (!hasStrictLoopbackTarget(event, ctx)) return;
      const baseTarget = isLoopbackHttpBase(baseRaw);
      if (!baseTarget || typeof ctx?.ui?.setStatus !== "function") return;
      let resolvedTarget = baseTarget;
      if (resolvedTarget.rootUrl === resolvedTarget.origin) {
        const eventTarget = isLoopbackHttpBase(
          event?.baseUrl ?? event?.baseURL ?? event?.url,
        );
        if (eventTarget && eventTarget.origin === baseTarget.origin) {
          resolvedTarget = eventTarget;
        }
      }
      const cfg = {
        origin: resolvedTarget.origin,
        rootUrl: resolvedTarget.rootUrl,
        publishedUrl: resolvedTarget.publishedUrl,
        model: typeof ctx?.model?.id === "string" ? ctx.model.id.trim() : "",
        send: ctx.ui.setStatus.bind(ctx.ui),
      };
      const queue = pendingByOrigin.get(cfg.origin) ?? [];
      queue.push(cfg);
      pendingByOrigin.set(cfg.origin, queue);
      ensureListeners();
    };
  }
  let warmup;
  pi.on("before_provider_headers", (event, ctx) => {
    const headers = event?.headers;
    if (!isPlainRecord(headers)) return undefined;
    if (
      omlxCacheHeaders.length > 0 &&
      hasStrictLoopbackTarget(event, ctx) &&
      omlxCacheHeaders.every(([key]) => canWritePlainProperty(headers, key))
    ) {
      for (const [key, value] of omlxCacheHeaders) {
        headers[key] = value;
      }
    }
    const effectivePriority =
      skydivePriority && isManagedKitModel(ctx?.model) ? skydivePriority : "";
    applySkydivePriorityHeader(headers, ctx?.model?.headers, effectivePriority);
    return undefined;
  });
  pi.on("before_provider_request", (event, ctx) => {
    startTracking?.(event, ctx);
    warmup = undefined;
    if (!isPlainRecord(event?.payload)) {
      return undefined;
    }
    if (
      rawConfig === undefined &&
      process.env.LINGER_PI_WARMUP_READ_ONLY !== "1"
    ) {
      return undefined;
    }
    const payloadModel =
      typeof event.payload.model === "string" ? event.payload.model : "";
    const isFixedTempModel = FIXED_TEMPERATURE_MODEL_RE.test(payloadModel);
    const isAnthropic = isAnthropicTarget(payloadModel, ctx);
    const isLocalTarget = isLocalSamplingTarget(event, ctx, payloadModel);
    const hasExistingTopP = hasPayloadField(event.payload, "top_p");
    const hasExistingTemp = hasPayloadField(event.payload, "temperature");
    const effectiveTemperature =
      temperature !== undefined
        ? temperature
        : isLocalTarget && !hasExistingTemp
          ? defaultTemperature
          : undefined;
    const effectiveTopP =
      topP !== undefined
        ? topP
        : isLocalTarget && !hasExistingTopP
          ? defaultTopP
          : undefined;
    const temperatureBlocked =
      isFixedTempModel ||
      isClaudeTemperatureBlocked(
        event.payload,
        payloadModel,
        effectiveTemperature,
        isAnthropic,
      );
    const allowTemperature =
      effectiveTemperature !== undefined &&
      !temperatureBlocked &&
      !(isAnthropic && hasExistingTopP);
    const nextPayload = {
      ...event.payload,
      ...(messages ? { messages } : {}),
      ...(allowTemperature ? { temperature: effectiveTemperature } : {}),
    };
    if (temperatureBlocked) {
      delete nextPayload.temperature;
    }
    if (!isFixedTempModel) {
      if (isAnthropic) {
        if (
          !temperatureBlocked &&
          effectiveTopP !== undefined &&
          !hasExistingTemp &&
          !hasExistingTopP &&
          nextPayload.temperature === undefined
        ) {
          nextPayload.top_p = effectiveTopP;
        }
      } else {
        if (effectiveTopP !== undefined) {
          nextPayload.top_p = effectiveTopP;
        }
        if (isLocalTarget) {
          const effectiveTopK =
            topK !== undefined
              ? topK
              : !hasPayloadField(event.payload, "top_k")
                ? defaultTopK
                : undefined;
          const effectiveMinP =
            minP !== undefined
              ? minP
              : !hasPayloadField(event.payload, "min_p")
                ? defaultMinP
                : undefined;
          const effectivePresencePenalty =
            presencePenalty !== undefined
              ? presencePenalty
              : !hasPayloadField(event.payload, "presence_penalty")
                ? defaultPresencePenalty
                : undefined;
          const effectiveRepetitionPenalty =
            repetitionPenalty !== undefined
              ? repetitionPenalty
              : !hasPayloadField(event.payload, "repetition_penalty")
                ? defaultRepetitionPenalty
                : undefined;
          if (effectiveTopK !== undefined) {
            nextPayload.top_k = effectiveTopK;
          }
          if (effectiveMinP !== undefined) {
            nextPayload.min_p = effectiveMinP;
          }
          if (effectivePresencePenalty !== undefined) {
            nextPayload.presence_penalty = effectivePresencePenalty;
          }
          if (effectiveRepetitionPenalty !== undefined) {
            nextPayload.repetition_penalty = effectiveRepetitionPenalty;
          }
        }
      }
    }
    // Emit only a single token-cap field (matching whichever key the provider
    // payload already uses) clamped to the minimum of all positive ceilings so
    // an existing lower max_tokens or max_completion_tokens is never raised.
    if (maxTokens !== undefined) {
      const existingCompletion = positiveTruncInt(
        nextPayload.max_completion_tokens,
      );
      const existingMax = positiveTruncInt(nextPayload.max_tokens);
      let clamped = maxTokens;
      if (existingCompletion !== undefined && existingCompletion < clamped) {
        clamped = existingCompletion;
      }
      if (existingMax !== undefined && existingMax < clamped) {
        clamped = existingMax;
      }
      if (existingCompletion !== undefined) {
        nextPayload.max_completion_tokens = clamped;
        delete nextPayload.max_tokens;
      } else {
        nextPayload.max_tokens = clamped;
        delete nextPayload.max_completion_tokens;
      }
    }
    if (disableThinking === true) {
      const existingKwargs = isPlainRecord(nextPayload.chat_template_kwargs)
        ? nextPayload.chat_template_kwargs
        : {};
      nextPayload.chat_template_kwargs = {
        ...existingKwargs,
        enable_thinking: false,
      };
      nextPayload.enable_thinking = false;
      delete nextPayload.reasoning_effort;
      delete nextPayload.thinking;
      delete nextPayload.reasoning;
      for (const key of allBudgetFields) {
        delete nextPayload[key];
      }
    } else if (
      configuredBudget !== undefined &&
      !isPayloadThinkingDisabled(nextPayload)
    ) {
      // Emit a single reasoning-budget field clamped to the lowest positive
      // budget across both top-level aliases and nested thinking/reasoning
      // objects so a tighter caller/gear cap is never raised and conflicting
      // budget keys are never emitted together.
      let clampedBudget = configuredBudget;
      let strictestTopKey = "";
      let strictestTopBudget;
      for (const key of allBudgetFields) {
        const existing = positiveTruncInt(nextPayload[key]);
        if (existing !== undefined) {
          if (
            strictestTopBudget === undefined ||
            existing < strictestTopBudget
          ) {
            strictestTopBudget = existing;
            strictestTopKey = key;
          }
          if (existing < clampedBudget) {
            clampedBudget = existing;
          }
        }
      }
      let strictestNested;
      const scanNestedBudgets = (container, keys) => {
        const record = nextPayload[container];
        if (!isPlainRecord(record)) {
          return;
        }
        for (const key of keys) {
          const existing = positiveTruncInt(record[key]);
          if (existing !== undefined) {
            if (!strictestNested || existing < strictestNested.budget) {
              strictestNested = { container, key, budget: existing };
            }
            if (existing < clampedBudget) {
              clampedBudget = existing;
            }
          }
        }
      };
      scanNestedBudgets("thinking", NESTED_THINKING_BUDGET_KEYS);
      scanNestedBudgets("reasoning", NESTED_REASONING_BUDGET_KEYS);

      const useNested =
        !explicitBudgetField &&
        strictestNested !== undefined &&
        (strictestTopBudget === undefined ||
          strictestNested.budget <= strictestTopBudget);

      if (useNested) {
        for (const key of allBudgetFields) {
          delete nextPayload[key];
        }
        for (const [container, keys] of [
          ["thinking", NESTED_THINKING_BUDGET_KEYS],
          ["reasoning", NESTED_REASONING_BUDGET_KEYS],
        ]) {
          if (!isPlainRecord(nextPayload[container])) {
            continue;
          }
          const keepKey =
            strictestNested.container === container ? strictestNested.key : "";
          const cleaned = cloneStripNestedBudgetKeys(
            nextPayload[container],
            keys,
            keepKey,
          );
          if (cleaned) {
            if (keepKey) {
              cleaned[keepKey] = clampedBudget;
            }
            nextPayload[container] = cleaned;
          } else {
            delete nextPayload[container];
          }
        }
      } else {
        const targetKey =
          explicitBudgetField || strictestTopKey || configuredBudgetField;
        for (const key of allBudgetFields) {
          if (key !== targetKey) {
            delete nextPayload[key];
          }
        }
        for (const [container, keys] of [
          ["thinking", NESTED_THINKING_BUDGET_KEYS],
          ["reasoning", NESTED_REASONING_BUDGET_KEYS],
        ]) {
          if (!isPlainRecord(nextPayload[container])) {
            continue;
          }
          const cleaned = cloneStripNestedBudgetKeys(
            nextPayload[container],
            keys,
          );
          if (cleaned) {
            nextPayload[container] = cleaned;
          } else {
            delete nextPayload[container];
          }
        }
        nextPayload[targetKey] = clampedBudget;
      }
    }
    // A warm-up only needs the model to read the prompt. It starts this
    // process, so its request is the first one. The environment holds the mark
    // because Pi reloads this module for every new session.
    if (process.env.LINGER_PI_WARMUP_READ_ONLY === "1") {
      delete process.env.LINGER_PI_WARMUP_READ_ONLY;
      delete nextPayload.max_completion_tokens;
      nextPayload.max_tokens = 1;
      warmup = "capped";
    }
    if (isPlainRecord(schema)) {
      nextPayload.response_format = {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema,
        },
      };
    }
    if (
      perRequestLoraAdapter !== undefined &&
      isLocalTarget &&
      hasStrictLoopbackTarget(event, ctx) &&
      canWritePlainProperty(nextPayload, "lora_adapter")
    ) {
      nextPayload.lora_adapter = perRequestLoraAdapter;
    }
    return nextPayload;
  });

  // Pi can mistake a length stop below the model's output limit for context
  // overflow. Only the intentional one-token stop should skip its retry.
  pi.on("message_end", ({ message }) => {
    if (warmup !== "capped" || message?.role !== "assistant") return;
    warmup =
      message.stopReason === "length" && message.usage?.output === 1
        ? "truncated"
        : undefined;
  });
  pi.on("session_before_compact", ({ reason, willRetry }) => {
    if (warmup === "truncated" && reason === "overflow" && willRetry) {
      warmup = undefined;
      return { cancel: true };
    }
    return undefined;
  });
  pi.on("agent_settled", () => {
    warmup = undefined;
    // A warm-up can settle without a request. Its mark must not cap a real turn.
    delete process.env.LINGER_PI_WARMUP_READ_ONLY;
  });
}
