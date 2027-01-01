import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { registerNetworkObservation } from "./pi-network-activity.mjs";
import {
  UI_OBS_DETAILS_KEY,
  buildUiObservationMaskStub,
  extractUiExecObservationMeta,
  isLocalManagedModel,
  isManagedLocalLibraryProviderId,
  isPlainRecord,
  positiveInt,
  stripLeadingUiInvalidateBaselinesDirectives,
} from "./pi-ui-obs-meta.mjs";
import {
  compactedRequests,
  buildZeroLlmUiCompaction as buildZeroLlmUiCompactionImpl,
} from "./pi-ui-compaction.mjs";
import {
  compactedResultIndex,
  projectCompactedHistory,
  projectCompactedResult,
  registerUiObservationMasking as registerUiObservationMaskingImpl,
} from "./pi-ui-masking.mjs";
import {
  THINKING_GEAR_REACTION_TOKENS,
  registerThinkingBudgetGears as registerThinkingBudgetGearsImpl,
} from "./pi-think-gears.mjs";
import {
  DEFAULT_INCOMPLETE_RESPONSE_MAX_RETRIES,
  DEFAULT_INCOMPLETE_RESPONSE_MAX_RUN_RETRIES,
  INCOMPLETE_OVERFLOW_RESPONSE_ERROR,
  INCOMPLETE_RESPONSE_ERROR,
  INCOMPLETE_RESPONSE_RETRY_BUDGET_DIALOG,
  INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE,
  INCOMPLETE_RESPONSE_RETRY_STATUS_KEY,
  buildIncompleteResponseRetryPrompt,
  registerIncompleteResponseGuard as registerIncompleteResponseGuardImpl,
} from "./pi-incomplete-response.mjs";
import {
  compactionModelName,
  compactionPrivacyBoundary,
  isQuotaCompactionFailure,
  selectCompactionFallbackModel,
} from "./pi-compaction-fallback.mjs";
import {
  SMALL_CONTEXT_WINDOW_MAX_TOKENS,
  SMALL_WINDOW_CAPPED_TOOLS,
  registerSmallWindowToolOutputGuard as registerSmallWindowToolOutputGuardImpl,
  smallWindowToolOutputMaxBytes,
} from "./pi-tool-output-guard.mjs";
// The Daemon puts the Computer tools on NODE_PATH so Pi can load this
// extension. Node has read it by now; put back the value Pi inherited so the
// commands Pi starts never resolve a package from the tools.
if (process.env.LINGER_PI_INHERITED_NODE_PATH !== undefined) {
  if (process.env.LINGER_PI_INHERITED_NODE_PATH)
    process.env.NODE_PATH = process.env.LINGER_PI_INHERITED_NODE_PATH;
  else delete process.env.NODE_PATH;
  delete process.env.LINGER_PI_INHERITED_NODE_PATH;
}
// The Daemon executable that judges a shell command (bash or PowerShell)
// before Pi runs it; the commands Pi starts do not inherit it.
const shellTextHook = process.env.LINGER_PI_SHELL_TEXT_HOOK;
delete process.env.LINGER_PI_SHELL_TEXT_HOOK;
// The resolved non-WSL Git Bash executable on Windows; consumed at load so
// child processes never inherit it and WSL System32\bash.exe cannot hijack Pi.
const windowsGitBashPath = process.env.LINGER_PI_GIT_BASH_PATH;
delete process.env.LINGER_PI_GIT_BASH_PATH;
// One-shot prefix warm-up options consumed at extension load; cleared
// immediately so child processes never observe it.
const warmupEnvRaw = process.env.LINGER_PI_PREFIX_WARMUP;
delete process.env.LINGER_PI_PREFIX_WARMUP;
// One-shot oMLX standard max_tokens=1 prefix warm-up flag consumed at
// extension load; cleared immediately so child processes never observe it.
const omlxWarmupEnabled = process.env.LINGER_PI_OMLX_WARMUP === "1";
delete process.env.LINGER_PI_OMLX_WARMUP;
// Ephemeral/incognito oMLX full prefix-cache isolation flag consumed at
// extension load; cleared immediately so child processes never observe it.
const omlxCacheOffEnabled = process.env.LINGER_PI_OMLX_CACHE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_OFF;
// Privacy boundary is a one-shot daemon capability. Consume and clear it
// before Pi can spawn child processes, then pass only the parsed value to the
// compaction policy.
const compactionPrivacyEnvRaw = process.env.LINGER_PI_COMPACTION_PRIVACY;
delete process.env.LINGER_PI_COMPACTION_PRIVACY;
let compactionPrivacyEnv;
if (compactionPrivacyEnvRaw) {
  try {
    compactionPrivacyEnv = JSON.parse(compactionPrivacyEnvRaw);
  } catch {
    compactionPrivacyEnv = { boundary: "unknown", parse_failed: true };
  }
}
// Universal external MCP deferral: all context windows (local and cloud)
// defer non-core external MCP servers behind tool_search by default to keep
// token-0 tool declarations lean. Keep LINGER_PI_DEFER_EXTERNAL_MCP readable
// instead of deleting it at startup so resident Pi processes can honor
// explicit opt-out ("0"/"false") or dynamic recomputation across model switches.
export const DEFER_EXTERNAL_MCP_BY_DEFAULT = true;
export const DEFER_EXTERNAL_MCP_MAX_CONTEXT_WINDOW = Number.POSITIVE_INFINITY;
// Constrained local models defer the computer GUI server behind tool_search
// on non-UI turns to keep token-0 static tool schemas lean.
export const DEFER_COMPUTER_MCP_MAX_CONTEXT_WINDOW = 64 * 1024;
export const DEFERRED_COMPUTER_SERVER_DESCRIPTION =
  "Live browser and desktop GUI automation (ui_exec, ui_reset). Load via tool_search when GUI or browser interaction is needed.";

const STRUCTURED_UI_PROMPT_MARKERS = [
  "mcp__computer__",
  "ui_exec",
  "ui_reset",
  "humanlike-browse",
  "ui.page(",
  "ui.humanpage(",
  "ui.app(",
  "ui.window(",
  "ui.computer.",
  "http://",
  "https://",
  "file:///",
];

function isByokOrGatewayToken(raw) {
  const t = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!t) {
    return false;
  }
  if (
    t === "localmodels-byok" ||
    t.startsWith("localmodels-byok-") ||
    t.startsWith("localmodels-byok/") ||
    t === "extgw-magpie" ||
    t.startsWith("extgw-") ||
    t === "magpie" ||
    t.startsWith("magpie-")
  ) {
    return true;
  }
  if (t.startsWith("localmodels-library/")) {
    const rest = t.slice("localmodels-library/".length);
    if (isByokOrGatewayToken(rest)) {
      return true;
    }
    const slash = rest.indexOf("/");
    if (slash > 0 && isByokOrGatewayToken(rest.slice(0, slash))) {
      return true;
    }
  }
  return false;
}

function isByokOrGatewayModel(model) {
  const provider =
    typeof model?.provider === "string"
      ? model.provider.trim().toLowerCase()
      : "";
  const id = typeof model?.id === "string" ? model.id.trim().toLowerCase() : "";
  if (isByokOrGatewayToken(provider) || isByokOrGatewayToken(id)) {
    return true;
  }
  if (id.endsWith("/localmodels-byok")) {
    return true;
  }
  const slash = id.indexOf("/");
  if (slash > 0) {
    const head = id.slice(0, slash).trim();
    const rest = id.slice(slash + 1).trim();
    if (
      isByokOrGatewayToken(head) ||
      (head === "localmodels-library" && isByokOrGatewayToken(rest))
    ) {
      return true;
    }
  }
  return false;
}

const CANONICAL_LOCAL_PROVIDERS = new Set([
  "localmodels",
  "localmodels-library",
  "localmodels-llm",
  "omlx",
  "o-mlx",
  "omlx-server",
  "omlx-serve",
  "omlx_managed",
  "omlx_attached",
  "mlx",
  "mlx-lm",
  "ollama",
  "llama.cpp",
  "llamacpp",
  "llama-cpp",
  "lmstudio",
  "lm-studio",
  "polystrata",
  "strata",
  "strata-poly",
]);

function isCanonicalLocalProvider(provider) {
  const p = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  if (!p || isByokOrGatewayToken(p)) {
    return false;
  }
  if (p.startsWith("localmodels-library/")) {
    const rest = p.slice("localmodels-library/".length).trim();
    return rest.length > 0 && !isByokOrGatewayToken(rest);
  }
  if (CANONICAL_LOCAL_PROVIDERS.has(p)) {
    return true;
  }
  return p.startsWith("localmodels-lib-");
}

/**
 * Reports whether a Pi model targets a canonical local inference runtime
 * (matching internal/localmodels/source.go). Authoritative provider checks run
 * first so cloud providers, BYOK endpoints, and external gateways always
 * return false regardless of model ID substrings or local engine hints.
 */
export function isLocalModelForContextAwareMcp(model) {
  if (!isPlainRecord(model) || isByokOrGatewayModel(model)) {
    return false;
  }
  const provider =
    typeof model.provider === "string"
      ? model.provider.trim().toLowerCase()
      : "";
  const id = typeof model.id === "string" ? model.id.trim().toLowerCase() : "";
  if (provider) {
    return isCanonicalLocalProvider(provider);
  }
  if (id && id !== "pi-default" && id !== "default") {
    const slash = id.indexOf("/");
    if (slash > 0) {
      return isCanonicalLocalProvider(id.slice(0, slash));
    }
    return isCanonicalLocalProvider(id);
  }
  if (typeof model.engine === "string" && model.engine.trim()) {
    return isCanonicalLocalProvider(model.engine);
  }
  return false;
}

function isComputerUiToolName(name) {
  return (
    typeof name === "string" &&
    (name.startsWith("mcp__computer__") ||
      name === "ui_exec" ||
      name === "ui_reset")
  );
}

function messageEntryHasUiActivity(entry) {
  if (!isPlainRecord(entry)) {
    return false;
  }
  const msg =
    entry.type === "message" && isPlainRecord(entry.message)
      ? entry.message
      : entry;
  if (!isPlainRecord(msg)) {
    return false;
  }
  if (isComputerUiToolName(msg.toolName)) {
    return true;
  }
  if (isPlainRecord(msg.details) && UI_OBS_DETAILS_KEY in msg.details) {
    return true;
  }
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!isPlainRecord(block)) continue;
      if (block.type === "toolCall" && isComputerUiToolName(block.name)) {
        return true;
      }
      if (msg.role === "user" && block.type === "image") {
        return true;
      }
    }
  }
  return false;
}

/**
 * Reports whether structured turn signals (active UI mode, attached images,
 * prior computer tool transcript entries, or language-agnostic technical UI
 * tool/URI markers) indicate that computer GUI tools should be exposed
 * directly on this turn.
 */
export function hasStructuredUiContext({
  prompt,
  images,
  messages,
  uiModeActive,
} = {}) {
  if (uiModeActive === true) {
    return true;
  }
  if (Array.isArray(images) && images.length > 0) {
    return true;
  }
  if (Array.isArray(messages)) {
    for (const entry of messages) {
      if (messageEntryHasUiActivity(entry)) {
        return true;
      }
    }
  }
  if (typeof prompt === "string" && prompt.length > 0) {
    const lower = prompt.toLowerCase();
    for (const marker of STRUCTURED_UI_PROMPT_MARKERS) {
      if (lower.includes(marker)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Resolves whether the local `computer` MCP server should be deferred behind
 * `tool_search` on the current turn. Separates automatic context-aware
 * deferral (`exposure: "auto"` / `contextAware: true`) from explicit forced
 * overrides, promotes to direct whenever `uiActive === true`, honors the
 * global deferral kill switch, and restricts automatic deferral to constrained
 * (<= 64K) canonical local models only.
 */
export function resolveDeferComputerMcp({
  deferComputer,
  model,
  contextWindow,
  exposure,
  contextAware,
  uiActive,
} = {}) {
  if (exposure === "direct") {
    return false;
  }
  if (uiActive === true) {
    return false;
  }
  const isAuto = exposure === "auto" || contextAware === true;
  if (exposure === "deferred" && !isAuto) {
    return true;
  }
  const envRaw = process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
  if (envRaw === "0" || envRaw === "false") {
    return false;
  }
  if (deferComputer !== undefined) {
    return Boolean(deferComputer);
  }
  if (model === undefined && contextWindow === undefined) {
    return contextAware === true;
  }
  if (!isLocalModelForContextAwareMcp(model)) {
    return false;
  }
  const effectiveWindow =
    positiveInt(contextWindow) ?? positiveInt(model?.contextWindow);
  if (!effectiveWindow) {
    return false;
  }
  return effectiveWindow <= DEFER_COMPUTER_MCP_MAX_CONTEXT_WINDOW;
}

export function resolveDeferExternalMcp({ contextWindow, fallback } = {}) {
  const envRaw = process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
  const envDisabled = envRaw === "0" || envRaw === "false";
  if (fallback === undefined && envDisabled) {
    return false;
  }
  const numeric = Number(contextWindow);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric <= DEFER_EXTERNAL_MCP_MAX_CONTEXT_WINDOW;
  }
  if (fallback !== undefined) {
    return Boolean(fallback);
  }
  if (envRaw === "1" || envRaw === "true") {
    return true;
  }
  return DEFER_EXTERNAL_MCP_BY_DEFAULT;
}
// Rollout toggles forwarded from the Daemon; consumed once at extension load
// so child shells never inherit internal control variables.
const uiFeaturesEnvRaw = process.env.LINGER_PI_UI_FEATURES;
delete process.env.LINGER_PI_UI_FEATURES;
// Opt-in descriptor forwarded from the Daemon only for foreground managed local
// Runs whose Runner Gateway advertised activity_progress.
let streamFields;
try {
  streamFields = JSON.parse(process.env.LINGER_PI_STREAM_FIELDS ?? "{}");
} catch {
  // Standard Pi usage is still available if the optional projection is invalid.
} finally {
  delete process.env.LINGER_PI_STREAM_FIELDS;
}
const prefillProgressEnvRaw = process.env.LINGER_PI_PREFILL_PROGRESS;
delete process.env.LINGER_PI_PREFILL_PROGRESS;
// Opt-in priority forwarded from the Daemon for managed Kit requests; consumed
// once at extension load so child shells never observe it.
const skydivePriorityEnvRaw = process.env.LINGER_PI_SKYDIVE_PRIORITY;
delete process.env.LINGER_PI_SKYDIVE_PRIORITY;
let uiBudget;
try {
  if (process.env.LINGER_PI_UI_BUDGET) {
    uiBudget = JSON.parse(process.env.LINGER_PI_UI_BUDGET);
  }
} catch {
  // The optional hint cannot block the first turn.
} finally {
  delete process.env.LINGER_PI_UI_BUDGET;
}

const UI_FEATURE_KEYS = [
  "guide_v2",
  "settle_v2",
  "save_v2",
  "ax_boost",
  "browser_fast",
  "mask",
  "think_gears",
  "micro_prefix",
  "app_hints",
  "pip",
  "human_page_bg",
  "window_binding",
  "ui_advisor",
  "no_op_heal",
  "site_hints",
  "list_fold",
];

/**
 * Reads the canonical boolean map forwarded by Go's computerconfig.UIFeatures
 * (JSON), with a minimal "off" fallback for older daemons or standalone runs.
 */
export function resolveUiFeatures(raw) {
  const features = {};
  for (const key of UI_FEATURE_KEYS) features[key] = true;
  if (typeof raw !== "string") return features;
  const trimmed = raw.trim();
  if (!trimmed) return features;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of UI_FEATURE_KEYS) {
          if (typeof parsed[key] === "boolean") features[key] = parsed[key];
        }
        return features;
      }
    } catch {
      return features;
    }
  }
  const lower = trimmed.toLowerCase();
  if (
    lower === "off" ||
    lower === "none" ||
    lower === "false" ||
    lower === "0"
  ) {
    for (const key of UI_FEATURE_KEYS) features[key] = false;
  }
  return features;
}

const activeUiFeatures = resolveUiFeatures(uiFeaturesEnvRaw);

/** Returns the active rollout feature flags resolved when the extension loaded. */
export function getActiveUiFeatures() {
  return { ...activeUiFeatures };
}
// An installed Pi may alias bare package imports to its own version. Resolve
// the pinned public entry by URL and load it lazily on first SDK call so pure
// extension helper imports do not parse the 9.5 MB Pi bundle across parallel
// test workers.
const piSdkBundlePath = fileURLToPath(
  new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js",
    import.meta.url,
  ),
);
const piSdkRequire = createRequire(import.meta.url);
let cachedPiSdk;
function getPiSdk() {
  if (!cachedPiSdk) {
    cachedPiSdk = piSdkRequire(piSdkBundlePath);
  }
  return cachedPiSdk;
}

// Default-if-absent Windows environment variables that keep Python UTF-8 and
// stop Git, pip, and gh CLIs from blocking on interactive prompts or pagers.
export const WINDOWS_AGENT_DEFAULT_ENV = Object.freeze({
  PYTHONUTF8: "1",
  PYTHONIOENCODING: "utf-8",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_PAGER: "cat",
  PAGER: "cat",
  PIP_NO_INPUT: "1",
  GH_PROMPT_DISABLED: "1",
});

export function applyWindowsAgentDefaultEnv(env) {
  const result = { ...(env ?? {}) };
  const existingLower = new Set(
    Object.keys(result).map((key) => key.toLowerCase()),
  );
  for (const [key, value] of Object.entries(WINDOWS_AGENT_DEFAULT_ENV)) {
    if (!existingLower.has(key.toLowerCase())) {
      result[key] = value;
    }
  }
  return result;
}

// Pi's built-in powershell tool sets [Console]::OutputEncoding but omits
// $OutputEncoding, so Windows PowerShell 5.1 encodes piped native-command
// stdin as US-ASCII and corrupts non-ASCII text. UTF8Encoding($false) avoids
// a leading BOM on piped stdin. Suppressing progress records avoids noisy
// progress output, and PS 5.1 file cmdlet defaults avoid UTF-16LE/ANSI writes.
export const POWERSHELL_UTF8_PREFIX =
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}; try { if (-not [Console]::IsInputRedirected) { [Console]::InputEncoding = $OutputEncoding } } catch {}; $ProgressPreference = 'SilentlyContinue'; if ($PSVersionTable.PSEdition -ne 'Core') { $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'; $PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'; $PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'; $PSDefaultParameterValues['Export-Csv:Encoding'] = 'utf8' }";

export const DEFAULT_WINDOWS_POWERSHELL_TIMEOUT_SEC = 120;

// Overrides Pi's built-in powershell tool on Windows so every PowerShell
// invocation runs with UTF-8 stdin/stdout/file defaults, quiet progress
// output, non-interactive agent env defaults, and a default 120-second timeout.
export function registerWindowsPowerShellTool(
  pi,
  {
    platform = process.platform,
    cwd = process.cwd(),
    createToolDefinition = (...args) =>
      getPiSdk().createPowerShellToolDefinition(...args),
    operations,
  } = {},
) {
  if (
    platform !== "win32" ||
    typeof pi?.registerTool !== "function" ||
    typeof createToolDefinition !== "function"
  ) {
    return false;
  }
  const tool = createToolDefinition(cwd, {
    commandPrefix: POWERSHELL_UTF8_PREFIX,
    ...(operations ? { operations } : {}),
    spawnHook: (context) => ({
      ...context,
      env: applyWindowsAgentDefaultEnv(context.env),
    }),
  });
  pi.registerTool({
    ...tool,
    async execute(toolCallId, params, ...rest) {
      if (params?.timeout == null) {
        params = { ...params, timeout: DEFAULT_WINDOWS_POWERSHELL_TIMEOUT_SEC };
      }
      return tool.execute(toolCallId, params, ...rest);
    },
  });
  return true;
}

// Defaults applied to Windows Git Bash invocations so MSYS2 does not rewrite
// native CLI flags such as "/plan" or "/api/v1" into Git install paths and
// stdio stays UTF-8.
export const WINDOWS_BASH_ENV = Object.freeze({
  MSYS_NO_PATHCONV: "1",
  MSYS2_ARG_CONV_EXCL: "*",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
});

const WINDOWS_BASH_ENV_KEYS_LOWER = new Set(
  Object.keys(WINDOWS_BASH_ENV).map((key) => key.toLowerCase()),
);

export function applyWindowsBashEnv(env) {
  const defaulted = applyWindowsAgentDefaultEnv(env);
  const cleaned = {};
  for (const [key, value] of Object.entries(defaulted)) {
    if (!WINDOWS_BASH_ENV_KEYS_LOWER.has(key.toLowerCase())) {
      cleaned[key] = value;
    }
  }
  return {
    ...cleaned,
    ...WINDOWS_BASH_ENV,
  };
}

// Git Bash resolves extensionless `teamhub` before `teamhub.exe`; when
// MSYS_NO_PATHCONV=1 is active, older POSIX `teamhub` shims pass `/c/...`
// script paths to native Windows Node/Electron and fail. Routing `teamhub`
// directly to `teamhub.exe` keeps Git Bash invocations fast and immune to path
// conversion issues across Desktop versions.
export const WINDOWS_BASH_PREFIX =
  'if command -v teamhub.exe >/dev/null 2>&1; then teamhub() { command teamhub.exe "$@"; }; export -f teamhub; fi';

const DEFAULT_WINDOWS_BASH_TIMEOUT_SEC = 120;

// Overrides Pi's built-in bash tool on Windows so Git Bash runs with MSYS2
// path conversion disabled, UTF-8 locale defaults, explicit shellPath (preventing
// WSL System32\bash.exe hijacking), direct teamhub.exe dispatch, and a default
// 120-second timeout. Pi activates the tool only when --tools allows "bash".
export function registerWindowsBashTool(
  pi,
  {
    platform = process.platform,
    cwd = process.cwd(),
    createToolDefinition = (...args) =>
      getPiSdk().createBashToolDefinition(...args),
    shellPath = windowsGitBashPath,
    operations,
  } = {},
) {
  if (
    platform !== "win32" ||
    typeof pi?.registerTool !== "function" ||
    typeof createToolDefinition !== "function"
  ) {
    return false;
  }
  const resolvedShellPath =
    typeof shellPath === "string" && shellPath.trim()
      ? shellPath.trim()
      : undefined;
  const tool = createToolDefinition(cwd, {
    commandPrefix: WINDOWS_BASH_PREFIX,
    ...(resolvedShellPath ? { shellPath: resolvedShellPath } : {}),
    ...(operations ? { operations } : {}),
    spawnHook: (context) => ({
      ...context,
      env: applyWindowsBashEnv(context.env),
    }),
  });
  pi.registerTool({
    ...tool,
    async execute(toolCallId, params, ...rest) {
      if (params?.timeout == null) {
        params = { ...params, timeout: DEFAULT_WINDOWS_BASH_TIMEOUT_SEC };
      }
      return tool.execute(toolCallId, params, ...rest);
    },
  });
  return true;
}

// This explicit extension uses Pi's public MCP implementation. It does not
// discover ambient configuration or create another Agent execution loop.
// Managed loopback MCP servers honor explicit `exposure: "deferred"` and
// `exposure: "direct"` entries. On non-UI turns of constrained local models,
// `computer` defers behind `tool_search` to trim static schema overhead while
// staying direct on UI-active turns, larger windows, BYOK, and cloud models.
// Non-core external MCP servers defer behind `tool_search` across all context
// windows by default.
export function managedServerExposure(
  name,
  {
    deferExternal,
    deferComputer,
    contextWindow,
    exposure,
    contextAware,
    model,
    uiActive,
  } = {},
) {
  if (exposure === "direct") {
    return "direct";
  }
  if (name === "computer") {
    return resolveDeferComputerMcp({
      deferComputer,
      model,
      contextWindow,
      exposure,
      contextAware,
      uiActive,
    })
      ? "deferred"
      : "direct";
  }
  if (exposure === "deferred") {
    return "deferred";
  }
  const effectiveDefer =
    deferExternal === undefined
      ? resolveDeferExternalMcp({ contextWindow })
      : Boolean(deferExternal);
  if (effectiveDefer) {
    return "deferred";
  }
  return "direct";
}

function deferredExternalServerDescription(name, config) {
  if (typeof config?.description === "string" && config.description.trim()) {
    return config.description.trim();
  }
  return `External MCP server "${name}". Load its tools via tool_search when needed.`;
}

// This explicit extension uses Pi's public MCP implementation. It does not
// discover ambient configuration or create another Agent execution loop.
export function loadManagedMcpConfig(
  configPath,
  { deferExternal, deferComputer, contextWindow, model, uiActive } = {},
) {
  const effectiveDefer =
    deferExternal === undefined
      ? resolveDeferExternalMcp({ contextWindow })
      : Boolean(deferExternal);
  if (!configPath || !isAbsolute(configPath)) {
    throw new Error("Managed Pi MCP configuration is missing");
  }
  const stat = lstatSync(configPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
    throw new Error("Managed Pi MCP configuration is unsafe");
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error("Managed Pi MCP configuration must be private");
  }
  const parsed = JSON.parse(readFileSync(configPath, "utf8"));
  const servers = Object.entries(parsed.mcpServers ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, config]) => {
      const url = new URL(config.url);
      if (
        config.type !== "http" ||
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        url.username ||
        url.password ||
        config.command ||
        config.headers ||
        config.auth ||
        config.oauth
      ) {
        throw new Error("Managed Pi MCP requires a bound local proxy");
      }
      const exposure = managedServerExposure(name, {
        deferExternal: effectiveDefer,
        deferComputer,
        contextWindow,
        model,
        uiActive,
        exposure: config.exposure,
        contextAware: config.contextAware === true,
      });
      const explicitDescription =
        typeof config.description === "string" && config.description.trim()
          ? config.description.trim()
          : undefined;
      const description =
        explicitDescription ??
        (exposure === "deferred"
          ? name === "computer"
            ? DEFERRED_COMPUTER_SERVER_DESCRIPTION
            : effectiveDefer
              ? deferredExternalServerDescription(name, config)
              : undefined
          : undefined);
      return {
        name,
        config: {
          type: "http",
          url: url.href,
          exposure,
          ...(description ? { description } : {}),
          timeout: config.tool_timeout_sec ?? 180,
        },
        source: configPath,
        scope: "extension",
      };
    });
  const startupWaitMs =
    typeof parsed.startupWaitMs === "number" &&
    Number.isFinite(parsed.startupWaitMs) &&
    parsed.startupWaitMs > 0
      ? Math.floor(parsed.startupWaitMs)
      : undefined;
  return {
    servers,
    autoEnableCodemode: false,
    errors: [],
    ...(startupWaitMs !== undefined ? { startupWaitMs } : {}),
  };
}

function isMcpToolName(name) {
  return (
    name.startsWith("mcp__") ||
    name === "list_mcp_resources" ||
    name === "read_mcp_resource"
  );
}

/**
 * Keeps built-in tools in their declared order at the front of the prompt,
 * places `tool_search` deterministically right after built-in tools, and sorts
 * MCP tools lexicographically at the tail so token-0 tool declarations stay
 * byte-identical across async server connects and KV prefix warm-up.
 */
export function sortActiveToolNames(toolNames) {
  const nonMcp = [];
  const mcp = [];
  const seen = new Set();
  let hasToolSearch = false;
  for (const name of toolNames) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (name === "tool_search") {
      hasToolSearch = true;
    } else if (isMcpToolName(name)) {
      mcp.push(name);
    } else {
      nonMcp.push(name);
    }
  }
  mcp.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return hasToolSearch
    ? [...nonMcp, "tool_search", ...mcp]
    : [...nonMcp, ...mcp];
}

/**
 * Applies `next` as Pi's active tool list in exact index order. Pi's
 * `AgentSession._applyToolLoadout` keeps already-active tools in their prior
 * order (`[...kept, ...requested]`), so when membership or index order differs
 * we clear the active loadout first and immediately apply `next`.
 */
export function applyOrderedActiveTools(pi, next) {
  if (
    typeof pi?.getActiveTools !== "function" ||
    typeof pi?.setActiveTools !== "function" ||
    !Array.isArray(next)
  ) {
    return false;
  }
  const current = pi.getActiveTools();
  if (
    Array.isArray(current) &&
    current.length === next.length &&
    current.every((name, idx) => name === next[idx])
  ) {
    return false;
  }
  pi.setActiveTools([]);
  pi.setActiveTools(next);
  return true;
}

const TEAMHUB_PROGRAM_PATTERN = /\bteamhub(?:\.(?:exe|cmd))?\b/iu;
const TEAMHUB_SUBCOMMAND_PATTERN = /^[a-z][a-z0-9-]*$/u;
const WINDOWS_FIND_PROGRAM_PATTERN = /\bfind(?:\.exe)?\b/iu;
const WINDOWS_FIND_GUARD_TRIGGER_PATTERN = /[\\/~:$]|\b(?:cd|pushd)\b/iu;

/**
 * Reports whether Pi's Windows powershell tool resolves to Windows PowerShell
 * 5.1 (`powershell.exe`) rather than PowerShell 7 (`pwsh.exe`). Fails open so
 * shell resolution errors never block execution.
 */
export function isWindowsPowerShell51({
  platform = process.platform,
  resolveShell = (...args) => getPiSdk().getPowerShellConfig(...args),
} = {}) {
  if (platform !== "win32" || typeof resolveShell !== "function") {
    return false;
  }
  try {
    const config = resolveShell();
    if (typeof config?.shell !== "string" || !config.shell) {
      return false;
    }
    return win32.basename(config.shell).toLowerCase() === "powershell.exe";
  } catch {
    return false;
  }
}

/**
 * Refuses a bash or powershell call that the Daemon's shell-text-hook rejects
 * (corrupted TeamHub text, or on Windows a hang-prone Git Bash find search).
 * Fast-paths skip the hook (and PowerShell 5.1 detection) unless the command
 * matches a guarded pattern. A hook that cannot run lets the call proceed.
 */
export async function refuseRewrittenShellText(
  event,
  hook = shellTextHook,
  { isPowerShell51, platform = process.platform } = {},
) {
  const command = event?.input?.command;
  if (!hook || typeof command !== "string") {
    return undefined;
  }
  let payload;
  if (event.toolName === "bash") {
    const checkTeamHub =
      TEAMHUB_PROGRAM_PATTERN.test(command) && /[$`]/u.test(command);
    const checkWindowsRootFind =
      platform === "win32" &&
      WINDOWS_FIND_PROGRAM_PATTERN.test(command) &&
      WINDOWS_FIND_GUARD_TRIGGER_PATTERN.test(command);
    if (!checkTeamHub && !checkWindowsRootFind) {
      return undefined;
    }
    payload = { tool_name: "bash", tool_input: { command } };
  } else if (event.toolName === "powershell") {
    const hasDollar = command.includes("$");
    const hasHeredoc = command.includes("<<");
    if (
      !TEAMHUB_PROGRAM_PATTERN.test(command) ||
      (!command.includes('"') && !hasHeredoc && !hasDollar)
    ) {
      return undefined;
    }
    const ps51 =
      typeof isPowerShell51 === "function"
        ? Boolean(isPowerShell51())
        : isWindowsPowerShell51();
    if (!ps51 && !hasHeredoc && !hasDollar) {
      return undefined;
    }
    payload = {
      tool_name: "powershell",
      powershell_51: ps51,
      tool_input: { command },
    };
  } else {
    return undefined;
  }
  const reason = await new Promise((resolve) => {
    const child = execFile(
      hook,
      ["shell-text-hook"],
      { timeout: 10_000, windowsHide: true },
      (error, _stdout, stderr) => {
        resolve(error?.code === 2 ? stderr.trim() : "");
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(payload));
  });
  return reason ? { block: true, reason } : undefined;
}

function stripHereBodies(script, powerShell) {
  if (powerShell) {
    return script.replace(
      /@(['"])[ \t]*\r?\n(?:[\s\S]*?\n)?\1@(?=[ \t]*(?:\r?\n|[;|)&}]|$))/gu,
      "",
    );
  }
  if (!script.includes("<<")) return script;
  const lines = script.split(/\r?\n/u);
  const kept = [];
  const pending = [];
  for (const line of lines) {
    if (pending.length > 0) {
      const { delim, stripTabs } = pending[0];
      if ((stripTabs ? line.replace(/^\t+/u, "") : line) === delim) {
        pending.shift();
      }
      continue;
    }
    kept.push(line);
    const matches = line.matchAll(
      /(?<!<)<<(?!<)(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/gu,
    );
    for (const match of matches) {
      const delim = match[2] ?? match[3] ?? match[4];
      if (delim) pending.push({ delim, stripTabs: match[1] === "-" });
    }
  }
  return kept.join("\n");
}

function findTeamHubTail(segment, powerShell) {
  let rest = segment.trim();
  let hadParen = false;
  while (rest.length > 0) {
    const next = rest.replace(
      powerShell
        ? /^(?:(?:\$\(|\()+\s*|\$[A-Za-z_][A-Za-z0-9_:]*\s*=\s*|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)/u
        : /^(?:(?:\$\(|\()+\s*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"'`]*)\s+)/u,
      "",
    );
    if (next.length >= rest.length) break;
    if (/^(?:\$\(|\()/u.test(rest)) hadParen = true;
    rest = next;
  }
  let sawCallOp = false;
  if (powerShell) {
    const next = rest.replace(/^(?:&\s*|\.\s+)/u, "");
    if (next.length < rest.length) {
      sawCallOp = true;
      rest = next;
    }
  }
  let program;
  let tail;
  if (rest.startsWith('"') || rest.startsWith("'")) {
    if (powerShell && !sawCallOp) return undefined;
    const close = rest.indexOf(rest[0], 1);
    if (close < 0) return undefined;
    program = rest.slice(1, close);
    tail = rest.slice(close + 1);
  } else {
    const match = /^(\S+)([\s\S]*)$/u.exec(rest);
    if (!match) return undefined;
    program = match[1];
    tail = match[2];
  }
  const base = win32.basename(program.replace(/[\\/]+$/u, "")).toLowerCase();
  if (base !== "teamhub" && base !== "teamhub.exe" && base !== "teamhub.cmd") {
    return undefined;
  }
  const trimmedTail = tail.trim();
  return hadParen ? trimmedTail.replace(/\s*\)+$/u, "") : trimmedTail;
}

function stripQuotedText(text, powerShell) {
  return text.replace(
    powerShell
      ? /'(?:''|[^'])*'|"(?:`.|""|[^"`])*"/gu
      : /'[^']*'|"(?:\\.|[^"\\])*"/gu,
    '""',
  );
}

/**
 * Normalizes a bash or powershell command into a retry signature for the
 * consecutive-failure loop guard. Help/schema lookups return undefined so
 * checking flags never counts toward or triggers a block.
 */
export function shellFailureSignature(toolName, command) {
  if (
    (toolName !== "bash" && toolName !== "powershell") ||
    typeof command !== "string"
  ) {
    return undefined;
  }
  let effective = command;
  if (toolName === "bash" && effective.startsWith(PIPEFAIL_PREFIX)) {
    effective = effective.slice(PIPEFAIL_PREFIX.length);
  }
  const trimmed = effective.trim();
  if (!trimmed) return undefined;
  const powerShell = toolName === "powershell";
  const cleaned = stripHereBodies(effective, powerShell).replace(
    powerShell ? /`[ \t]*\r?\n/gu : /\\\r?\n/gu,
    powerShell ? " " : "",
  );
  const segments = cleaned
    .split(/(?:\r?\n|;|&&|\|\||\|&|\||[{}])/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("#"));
  let lastTeamHubTail;
  for (const segment of segments) {
    const tail = findTeamHubTail(segment, powerShell);
    if (tail !== undefined) lastTeamHubTail = tail;
  }
  if (lastTeamHubTail !== undefined) {
    const unquotedTail = stripQuotedText(lastTeamHubTail, powerShell).trim();
    const words = unquotedTail ? unquotedTail.split(/\s+/u) : [];
    if (
      words.some(
        (word) => word === "--help" || word === "-h" || word === "--schema",
      )
    ) {
      return undefined;
    }
    const subcommands = [];
    for (const word of words) {
      if (!TEAMHUB_SUBCOMMAND_PATTERN.test(word) || subcommands.length >= 2) {
        break;
      }
      subcommands.push(word);
    }
    return subcommands.length > 0
      ? `teamhub ${subcommands.join(" ")}`
      : "teamhub";
  }
  if (
    segments.length === 1 &&
    stripQuotedText(segments[0], powerShell)
      .split(/\s+/u)
      .some((word) => word === "--help" || word === "--schema")
  ) {
    return undefined;
  }
  return `${toolName}:${trimmed.replace(/\s+/gu, " ")}`;
}

const FAILURE_LOOP_WARN_THRESHOLD = 3;
const FAILURE_LOOP_BLOCK_THRESHOLD = 5;
const MCP_UI_GUARD_BLOCK_THRESHOLD = 2;
const MCP_UI_IDENTICAL_WARN_THRESHOLD = 2;
const MCP_UI_IDENTICAL_BLOCK_THRESHOLD = 3;
const MCP_UI_TOTAL_WARN_THRESHOLD = 4;
const MCP_UI_TOTAL_BLOCK_THRESHOLD = 6;
const PURE_UI_HELP_PATTERN =
  /^(?:(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+ui\.help\((?:\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*")(?:\s*,\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*"))?\s*)?\)\s*;?(?:\s*return\s+\1\s*;?)?|return\s+(?:await\s+)?ui\.help\((?:\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*")(?:\s*,\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*"))?\s*)?\)\s*;?|await\s+ui\.help\((?:\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*")(?:\s*,\s*(?:'[A-Za-z0-9_.-]*'|"[A-Za-z0-9_.-]*"))?\s*)?\)\s*;?(?:\s*return\s*;?)?)$/u;

const LEADING_JS_COMMENTS_PATTERN =
  /^(?:\s*(?:\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/))+/u;

function stripLeadingJsComments(code) {
  return code.replace(LEADING_JS_COMMENTS_PATTERN, "").trim();
}

function isPureUiHelpCall(input) {
  return (
    typeof input?.code === "string" &&
    PURE_UI_HELP_PATTERN.test(stripLeadingJsComments(input.code))
  );
}

function uiExecCodeSignature(input) {
  const code =
    typeof input?.code === "string"
      ? stripLeadingUiInvalidateBaselinesDirectives(input.code).trim()
      : "";
  return `mcp__computer__ui_exec:code:${code}`;
}

// A Run that makes the same calls and gets the same results is not getting
// anywhere, whether or not a call fails: reading one file again and again, or
// going back and forth between two searches. The guard looks for the last one
// to REPEAT_LOOP_MAX_PERIOD calls coming round again with the same results.
const REPEAT_LOOP_WARN_THRESHOLD = 3;
const REPEAT_LOOP_BLOCK_THRESHOLD = 5;
const REPEAT_LOOP_MAX_PERIOD = 3;
const REPEAT_LOOP_BLOCKED_TURNS = 2;
const REPEAT_LOOP_HISTORY =
  REPEAT_LOOP_MAX_PERIOD * (REPEAT_LOOP_BLOCK_THRESHOLD + 1);

// Only Pi's own tools are watched. A UI or browser call that reads the same
// twice may still have moved something (a key press, a click on "Next"), and
// ui_exec has its own guard above; a call made by a script is the script's
// loop, not the model's.
function repeatLoopWatches(event) {
  return (
    typeof event?.toolName === "string" &&
    !event.toolName.startsWith("mcp__") &&
    event.parentToolCallId === undefined
  );
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function repeatLoopCall(event) {
  let input = event.input ?? null;
  // enablePipefail rewrites a bash command in place after the call is
  // checked, so the result's event carries the prefix and the next call's
  // does not. Both are the same call.
  if (
    event.toolName === "bash" &&
    typeof input?.command === "string" &&
    input.command.startsWith(PIPEFAIL_PREFIX)
  ) {
    input = { ...input, command: input.command.slice(PIPEFAIL_PREFIX.length) };
  }
  return `${event.toolName}\0${stableJson(input)}`;
}

function readRegion(event) {
  return event.toolName === "read" && typeof event.input?.path === "string"
    ? stableJson([event.input.path, Math.max(1, event.input.offset ?? 1)])
    : undefined;
}

function repeatLoopResult(event) {
  const hash = createHash("sha256");
  hash.update(event.isError === true ? "error" : "ok");
  for (const block of Array.isArray(event.content) ? event.content : []) {
    hash.update("\0");
    hash.update(
      block?.type === "text" && typeof block.text === "string"
        ? block.text
        : stableJson(block),
    );
  }
  return hash.digest("hex");
}

// How many times in a row the last `period` entries have come round.
function repeatLoopRounds(history, period) {
  let rounds = 1;
  for (;;) {
    const start = history.length - (rounds + 1) * period;
    if (start < 0) return rounds;
    for (let index = 0; index < period; index += 1) {
      if (
        history[start + index].key !==
        history[history.length - period + index].key
      )
        return rounds;
    }
    rounds += 1;
  }
}

// The shortest run of calls that keeps coming round, and how often it has.
function repeatLoopOf(history) {
  let found = { period: 1, rounds: 1 };
  for (let period = 1; period <= REPEAT_LOOP_MAX_PERIOD; period += 1) {
    const rounds = repeatLoopRounds(history, period);
    if (rounds > found.rounds) found = { period, rounds };
  }
  return found;
}

const LOOP_GUARD_WARNING_BLOCKS = new WeakSet();

function createLoopGuardWarningBlock(text) {
  const block = { type: "text", text };
  LOOP_GUARD_WARNING_BLOCKS.add(block);
  return block;
}

class FailureLoopTracker {
  #streakSignature = "";
  #streakCount = 0;
  #uiConsecutiveErrors = 0;
  #repeatHistory = [];
  #repeatWarned = false;
  #pendingReads = new Map();
  #repeatLock;
  stopped = false;

  reset() {
    this.#streakSignature = "";
    this.#streakCount = 0;
    this.#uiConsecutiveErrors = 0;
    this.#repeatHistory = [];
    this.#repeatWarned = false;
    this.#pendingReads = new Map();
    this.#repeatLock = undefined;
    this.stopped = false;
  }

  beforeToolCall(event) {
    // Count actual blocks after Pi has prepared and validated the arguments.
    // Keep the shell guard's more specific advice if both guards match.
    const failure = this.#blockFailureLoop(event);
    const repeat = this.#blockRepeatLoop(event);
    if (!repeat) return failure;
    this.#repeatLock.blocked++;
    // Pi ends a batch only if *all* its calls return terminate.
    return this.#repeatLock.turns >= REPEAT_LOOP_BLOCKED_TURNS
      ? { ...(failure ?? repeat), terminate: true }
      : (failure ?? repeat);
  }

  onToolStart(event) {
    // Pi admits parallel calls in request order. Reassemble only short
    // read-only cycles. Sorting across a write can turn stale reads into
    // apparent observations of the updated file. Fall back to completion
    // order for mixed or larger batches and ambiguous IDs.
    if (event.parentToolCallId !== undefined || !this.#pendingReads) return;
    const reads = this.#pendingReads;
    if (
      event.toolName !== "read" ||
      reads.size >= REPEAT_LOOP_MAX_PERIOD ||
      reads.has(event.toolCallId)
    ) {
      this.#pendingReads = undefined;
    } else {
      reads.set(event.toolCallId, undefined);
    }
  }

  onTurnEnd(event) {
    this.#pendingReads = new Map();
    this.stopped = false;
    const lock = this.#repeatLock;
    if (!lock) return;

    // Blocked calls have no tool_result hook. Every other call must have
    // actually read unchanged data from the locked round. A single new
    // result, error or missing execution releases the whole lock.
    const count = lock.blocked + lock.probes.length;
    if (
      event.outcome === "error" ||
      event.outcome === "aborted" ||
      !count ||
      count !== event.toolResults?.length ||
      count !==
        event.message.content.filter((part) => part.type === "toolCall").length
    ) {
      this.#repeatLock = undefined;
      return;
    }
    this.stopped =
      !lock.probes.length && lock.turns >= REPEAT_LOOP_BLOCKED_TURNS;
    lock.turns++;
    lock.blocked = 0;
    if (lock.probes.length) {
      // Change the lock only at the boundary, never in completion order.
      // Restore the cycle even if a wide batch evicted it from history.
      for (const region of lock.probes) lock.regions.add(region);
      lock.probes.length = 0;
      this.#repeatHistory = lock.history.slice();
      this.#repeatWarned = true;
      return;
    }
    if (!this.stopped) return;

    // Keep the raw trace, but omit the entire terminal batch as a unit.
    const resultIds = event.toolResultEntryIds;
    if (
      !event.messageEntryId ||
      !Array.isArray(resultIds) ||
      resultIds.length !== count
    )
      return;
    const ids = [event.messageEntryId, ...resultIds];
    if (
      !ids.every((id) => typeof id === "string" && id.length > 0) ||
      new Set(ids).size !== ids.length
    )
      return;
    return {
      entries: [
        ...(Array.isArray(event?.entries) ? event.entries : []),
        ...ids.map((targetId) => ({
          type: "context_edit",
          targetId,
          replacement: null,
        })),
      ],
    };
  }

  onToolResult(event) {
    const patch = this.#noteFailureLoop(event);
    const note = this.#noteRepeatLoop(event);
    // One note is enough: a failure loop already says what to do.
    if (!note || patch) return patch;
    return {
      content: [
        ...(Array.isArray(event.content) ? event.content : []),
        createLoopGuardWarningBlock(note),
      ],
      ...(event.structuredContent !== undefined
        ? { structuredContent: event.structuredContent }
        : {}),
    };
  }

  #blockRepeatLoop(event) {
    if (!repeatLoopWatches(event)) return undefined;
    // A changed limit was already allowed once to check for new content.
    // The unchanged probe does not buy another read of this locked region.
    if (this.#repeatLock?.regions.has(readRegion(event))) {
      return {
        block: true,
        reason:
          "[Linger loop guard] Blocked: a different read limit returned the same data at this position. Use the result you have, change approach, or stop and explain the blocker to the user.",
      };
    }
    const history = this.#repeatHistory;
    const { period, rounds } = repeatLoopOf(history);
    // Any call of the round is blocked, not only the one that would start
    // the next: with the first blocked, running the others would break the
    // pattern in the history and let the loop start again.
    if (rounds < REPEAT_LOOP_BLOCK_THRESHOLD) return undefined;
    const round = history.slice(-period);
    const call = repeatLoopCall(event);
    if (!round.some((entry) => entry.call === call)) return undefined;
    // Start tracking at the first block, even in a mixed batch.
    this.#repeatLock ??= {
      history: history.slice(),
      round,
      regions: new Set(),
      probes: [],
      turns: 0,
      blocked: 0,
    };
    return {
      block: true,
      reason:
        period === 1
          ? `[Linger loop guard] Blocked: this ${event.toolName} call returned the same result ${rounds} times in a row, and calling it again will not change it. Use the result you have, change approach, or stop and explain the blocker to the user.`
          : `[Linger loop guard] Blocked: the same ${period} tool calls have come round ${rounds} times with the same results. Use the results you have, change approach, or stop and explain the blocker to the user.`,
    };
  }

  #noteRepeatLoop(event) {
    if (!repeatLoopWatches(event)) {
      // Something outside the guard's view happened in between.
      if (event?.parentToolCallId === undefined) this.#repeatHistory = [];
      return undefined;
    }
    const call = repeatLoopCall(event);
    const history = this.#repeatHistory;
    const result = repeatLoopResult(event);
    const region = event.isError ? undefined : readRegion(event);
    const lock = this.#repeatLock;
    if (
      region &&
      lock?.round.findLast((entry) => entry.region === region)?.result ===
        result
    ) {
      lock.probes.push(region);
    }
    const entry = { call, key: `${call}\0${result}`, region, result };
    const reads = this.#pendingReads;
    if (reads?.has(event.toolCallId)) {
      reads.set(event.toolCallId, entry);
      const batch = [...reads.values()];
      if (batch.includes(undefined)) return undefined;
      history.push(...batch);
      reads.clear();
    } else {
      history.push(entry);
    }
    if (history.length > REPEAT_LOOP_HISTORY) {
      history.splice(0, history.length - REPEAT_LOOP_HISTORY);
    }
    const { period, rounds } = repeatLoopOf(history);
    if (rounds < REPEAT_LOOP_WARN_THRESHOLD) {
      this.#repeatWarned = false;
      return undefined;
    }
    if (this.#repeatWarned) return undefined;
    this.#repeatWarned = true;
    return period === 1
      ? `\n\n[Linger loop guard] This ${event.toolName} call has returned the same result ${rounds} times in a row. Calling it again will not change the result; use what you have, change approach, or report the blocker.`
      : `\n\n[Linger loop guard] The same ${period} tool calls have come round ${rounds} times with the same results. Repeating them will not change the results; use what you have, change approach, or report the blocker.`;
  }

  #blockFailureLoop(event) {
    if (event?.toolName === "mcp__computer__ui_exec") {
      if (isPureUiHelpCall(event.input)) {
        return undefined;
      }
      if (
        this.#streakSignature === "mcp__computer__ui_exec:guard" &&
        this.#streakCount >= MCP_UI_GUARD_BLOCK_THRESHOLD
      ) {
        return {
          block: true,
          reason: `[Linger loop guard] Blocked after ${this.#streakCount} consecutive guard failures of mcp__computer__ui_exec. Stop calling ui_exec; switch to bash/teamhub or reply directly to the user.`,
        };
      }
      const codeSig = uiExecCodeSignature(event.input);
      if (
        codeSig === this.#streakSignature &&
        this.#streakCount >= MCP_UI_IDENTICAL_BLOCK_THRESHOLD
      ) {
        return {
          block: true,
          reason: `[Linger loop guard] Blocked after ${this.#streakCount} consecutive failures of the same mcp__computer__ui_exec script. Stop retrying it; inspect ui.help(), change approach, or explain the blocker to the user.`,
        };
      }
      if (this.#uiConsecutiveErrors >= MCP_UI_TOTAL_BLOCK_THRESHOLD) {
        return {
          block: true,
          reason: `[Linger loop guard] Blocked after ${this.#uiConsecutiveErrors} consecutive mcp__computer__ui_exec errors. Stop calling ui_exec; inspect ui.help(), switch to bash/teamhub, or explain the blocker to the user.`,
        };
      }
      return undefined;
    }
    if (event?.toolName !== "bash" && event?.toolName !== "powershell") {
      return undefined;
    }
    const signature = shellFailureSignature(
      event.toolName,
      event.input?.command,
    );
    if (
      signature &&
      signature === this.#streakSignature &&
      this.#streakCount >= FAILURE_LOOP_BLOCK_THRESHOLD
    ) {
      const isTeamHub = signature.startsWith("teamhub");
      return {
        block: true,
        reason: isTeamHub
          ? `[Linger loop guard] Blocked after ${this.#streakCount} consecutive failures of ${signature}. Stop retrying minor variations: run "${signature} --help" to check file/stdin flags, change approach (for example write input files with the write tool), or stop and explain the blocker to the user.`
          : `[Linger loop guard] Blocked after ${this.#streakCount} consecutive failures of ${signature}. Do not keep retrying the same failing command; inspect the error, change approach, or stop and explain the blocker to the user.`,
      };
    }
    return undefined;
  }

  #noteFailureLoop(event) {
    if (event?.isError !== true) {
      // Never let ui_reset defeat an active ui_exec failure streak, and keep
      // pure ui.help() lookups from clearing an active zero-action guard streak.
      if (event?.toolName === "mcp__computer__ui_reset") {
        return undefined;
      }
      if (
        event?.toolName === "mcp__computer__ui_exec" &&
        this.#streakSignature === "mcp__computer__ui_exec:guard" &&
        isPureUiHelpCall(event.input)
      ) {
        return undefined;
      }
      this.#streakSignature = "";
      this.#streakCount = 0;
      this.#uiConsecutiveErrors = 0;
      return undefined;
    }
    if (event.toolName === "mcp__computer__ui_exec") {
      this.#uiConsecutiveErrors += 1;
      // Pi's convertMcpResult wraps the entire MCP CallToolResult inside
      // event.structuredContent, so MCP structuredContent is nested one level.
      const innerStructured =
        event.structuredContent?.structuredContent ?? event.structuredContent;
      const errorCode =
        typeof innerStructured?.error_code === "string"
          ? innerStructured.error_code
          : "";
      const isGuardErr =
        errorCode === "UI_NO_ACTION" || errorCode === "UI_LOOP_GUARD";
      const sig = isGuardErr
        ? "mcp__computer__ui_exec:guard"
        : uiExecCodeSignature(event.input);
      if (sig === this.#streakSignature) {
        this.#streakCount += 1;
      } else {
        this.#streakSignature = sig;
        this.#streakCount = 1;
      }
      const warnIdentical =
        !isGuardErr && this.#streakCount === MCP_UI_IDENTICAL_WARN_THRESHOLD;
      const warnTotal =
        this.#uiConsecutiveErrors === MCP_UI_TOTAL_WARN_THRESHOLD;
      if (warnIdentical || warnTotal) {
        const existingContent = Array.isArray(event.content)
          ? event.content
          : [];
        const msg = warnIdentical
          ? `\n\n[Linger loop guard] mcp__computer__ui_exec failed ${this.#streakCount} times in a row with the same script. Do not retry the same code or call ui_reset; inspect ui.help(), change approach, or reply directly to the user.`
          : `\n\n[Linger loop guard] mcp__computer__ui_exec has failed ${this.#uiConsecutiveErrors} times in a row. Stop guessing; inspect ui.help(), switch to bash/teamhub, or report the blocker to the user.`;
        return {
          content: [...existingContent, createLoopGuardWarningBlock(msg)],
          ...(event.structuredContent !== undefined
            ? { structuredContent: event.structuredContent }
            : {}),
        };
      }
      return undefined;
    }
    if (event.toolName !== "bash" && event.toolName !== "powershell") {
      return undefined;
    }
    const signature = shellFailureSignature(
      event.toolName,
      event.input?.command,
    );
    if (!signature) {
      return undefined;
    }
    if (signature === this.#streakSignature) {
      this.#streakCount += 1;
    } else {
      this.#streakSignature = signature;
      this.#streakCount = 1;
    }
    if (this.#streakCount === FAILURE_LOOP_WARN_THRESHOLD) {
      const existingContent = Array.isArray(event.content) ? event.content : [];
      const isTeamHub = signature.startsWith("teamhub");
      const guidance = isTeamHub
        ? `Do not keep retrying minor quoting or syntax tweaks; check "${signature} --help" for file/stdin options, change approach, or report the blocker.`
        : "Do not keep retrying the same failing command; inspect the error, change approach, or report the blocker.";
      return {
        content: [
          ...existingContent,
          createLoopGuardWarningBlock(
            `\n\n[Linger loop guard] ${signature} has failed ${this.#streakCount} times in a row. ${guidance}`,
          ),
        ],
        ...(event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {}),
      };
    }
    return undefined;
  }
}

export function createFailureLoopTracker() {
  return new FailureLoopTracker();
}

let cachedManagedMcpExtension;
function getDefaultManagedMcpExtension() {
  if (!cachedManagedMcpExtension) {
    cachedManagedMcpExtension = getPiSdk().createMcpExtension({
      // Managed servers register through the extension API so a resident process
      // can attach or replace them between Runs without restarting Pi.
      loadConfig: () => ({
        servers: [],
        autoEnableCodemode: false,
        errors: [],
      }),
      updateConfig: () => {
        throw new Error("Operation MCP configuration is immutable");
      },
    });
  }
  return cachedManagedMcpExtension;
}

const managedMcpExtension = (pi) => getDefaultManagedMcpExtension()(pi);

// PERMISSION_REVIEW names the Daemon's review dialog. Pi forwards the dialog
// over RPC; the Daemon answers with a JSON verdict, {"allow", "message"}.
export const PERMISSION_REVIEW = "linger.permission_review";

// MCP_SYNC_COMMAND reloads the managed MCP config file into a resident Pi
// process before a Run adopts it; MCP_SYNC_DIALOG reports its structured result.
export const MCP_SYNC_COMMAND = "linger-sync-mcp";
export const MCP_SYNC_DIALOG = "linger.mcp_sync";

// reviewedTool reports whether a call goes to the Daemon's permission review:
// shell commands, native file mutations, MCP tools, and MCP resource tools.
export function reviewedTool(toolName) {
  if (typeof toolName !== "string") return false;
  return (
    toolName === "bash" ||
    toolName === "powershell" ||
    toolName === "write" ||
    toolName === "edit" ||
    isMcpToolName(toolName)
  );
}

export const PIPEFAIL_PREFIX =
  'if [ -n "${BASH_VERSION:-}${ZSH_VERSION:-}" ]; then set -o pipefail; fi\n';

/**
 * Enables pipefail for each bash call without spawning an extra subshell,
 * guarded on BASH_VERSION/ZSH_VERSION so a POSIX sh fallback without pipefail
 * does not abort. Runs only after the shell text check and permission review
 * pass so reviewers and allowlists inspect the original command. Under
 * pipefail, pipelines whose downstream reader closes early (such as | head)
 * can exit with SIGPIPE (141); a command that wants to opt out can run
 * `set +o pipefail`.
 */
export function enablePipefail(event) {
  if (event.toolName !== "bash") return;
  const command = event.input?.command;
  if (typeof command !== "string" || command.startsWith(PIPEFAIL_PREFIX))
    return;
  event.input.command = `${PIPEFAIL_PREFIX}${command}`;
}

// reviewToolCall asks the Daemon about one call and blocks it unless the
// verdict allows it. A missing or unreadable answer blocks the call.
// The Daemon allows every call of a Run without permission review.
export async function reviewToolCall(event, ui, signal) {
  if (!reviewedTool(event.toolName)) return undefined;
  const answer = await ui.input(
    PERMISSION_REVIEW,
    JSON.stringify({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: event.input ?? {},
    }),
    signal ? { signal } : undefined,
  );
  let verdict;
  try {
    verdict = JSON.parse(answer ?? "");
  } catch {
    verdict = undefined;
  }
  if (verdict?.allow === true) return undefined;
  return {
    block: true,
    reason:
      typeof verdict?.message === "string" && verdict.message
        ? verdict.message
        : `${event.toolName} was not approved`,
  };
}

function hasConfiguredDeferredMcpServer(servers) {
  return (
    Array.isArray(servers) &&
    servers.some((server) => server?.config?.exposure === "deferred")
  );
}

function computeDeferredActiveTools(pi, servers, current) {
  const deferredPrefixes = servers
    .filter((server) => server?.config?.exposure === "deferred")
    .map((server) => `mcp__${server.name.replace(/[^A-Za-z0-9_]/g, "_")}__`);
  const hasDirect = servers.some(
    (server) => server?.config?.exposure === "direct",
  );
  const hasDeferred = hasConfiguredDeferredMcpServer(servers);
  let next = hasDeferred
    ? current.filter(
        (name) => !deferredPrefixes.some((prefix) => name.startsWith(prefix)),
      )
    : current;
  if (hasDeferred && !next.includes("tool_search")) {
    const hasToolSearch =
      typeof pi.getAllTools === "function" &&
      pi.getAllTools().some((tool) => tool.name === "tool_search");
    if (hasToolSearch) {
      next = [...next, "tool_search"];
    }
  } else if (!hasDeferred && next.includes("tool_search")) {
    next = next.filter((name) => name !== "tool_search");
  }
  return { next, hasDirect, hasDeferred };
}

/**
 * Mounts Pi's MCP extension behind the managed config file and registers the
 * sync command a resident Pi process uses when a Run attaches or changes its
 * MCP servers.
 */
export async function mountManagedMcp(
  pi,
  configPath,
  mountExtension = managedMcpExtension,
  { onAdoptedSync } = {},
) {
  const pendingChanges = [];
  let syncError = "";
  const shadow = (target, props) =>
    Object.create(
      target,
      Object.fromEntries(
        Object.entries(props).map(([key, value]) => [
          key,
          { value, enumerable: true, configurable: true },
        ]),
      ),
    );
  const reconcileRegisteredActiveTools = () => {
    if (
      typeof pi.getActiveTools !== "function" ||
      typeof pi.setActiveTools !== "function"
    ) {
      return;
    }
    const servers =
      typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
    const current = pi.getActiveTools();
    const next = hasConfiguredDeferredMcpServer(servers)
      ? current
      : current.filter((name) => name !== "tool_search");
    applyOrderedActiveTools(pi, sortActiveToolNames(next));
  };
  const mcpPi = shadow(pi, {
    ...(typeof pi.registerTool === "function"
      ? {
          registerTool: (tool) => {
            const registered = pi.registerTool(tool);
            reconcileRegisteredActiveTools();
            return registered;
          },
        }
      : {}),
    on: (event, handler) => {
      if (event !== "mcp_servers_change") return pi.on(event, handler);
      return pi.on(event, (ev, ctx) => {
        let pending;
        try {
          // Only hard runtime errors fail warm attach; per-server connection
          // warnings pass through just as they do on a cold start.
          const wrappedUi = shadow(ctx.ui, {
            notify: (message, type) => {
              if (type === "error") {
                const text = String(message ?? "").trim();
                if (text)
                  syncError = syncError ? `${syncError}\n${text}` : text;
              }
              ctx.ui.notify(message, type);
            },
          });
          pending = Promise.resolve(
            handler(ev, shadow(ctx, { ui: wrappedUi })),
          );
        } catch (error) {
          pending = Promise.reject(error);
        }
        pendingChanges.push(pending);
        return pending;
      });
    },
  });

  let computerConfigExposure;
  let computerConfigContextAware = false;
  const refreshComputerConfigHints = () => {
    computerConfigExposure = undefined;
    computerConfigContextAware = false;
    try {
      const rawConfig = JSON.parse(readFileSync(configPath, "utf8"));
      const rawComputer = rawConfig?.mcpServers?.computer;
      if (isPlainRecord(rawComputer)) {
        computerConfigExposure =
          typeof rawComputer.exposure === "string"
            ? rawComputer.exposure
            : undefined;
        computerConfigContextAware = rawComputer.contextAware === true;
      }
    } catch {
      // loadManagedMcpConfig below validates and throws on unsafe/malformed files.
    }
  };
  refreshComputerConfigHints();
  let lastDeferExternal = resolveDeferExternalMcp();
  const initialConfig = loadManagedMcpConfig(configPath, {
    deferExternal: lastDeferExternal,
  });
  let lastDeferComputer = initialConfig.servers.some(
    (entry) =>
      entry.name === "computer" && entry.config.exposure === "deferred",
  );
  const effectiveMountExtension =
    mountExtension === managedMcpExtension &&
    initialConfig.startupWaitMs !== undefined
      ? getPiSdk().createMcpExtension({
          loadConfig: () => ({
            servers: [],
            autoEnableCodemode: false,
            errors: [],
          }),
          updateConfig: () => {
            throw new Error("Operation MCP configuration is immutable");
          },
          startupWaitMs: initialConfig.startupWaitMs,
        })
      : mountExtension;

  await effectiveMountExtension(mcpPi);
  for (const entry of initialConfig.servers) {
    pi.registerMcpServer(entry.name, entry.config);
  }

  const awaitChanges = async (mutated, phase) => {
    if (mutated === 0) return;
    if (pendingChanges.length === 0) {
      throw new Error(`MCP server change handler did not run on ${phase}`);
    }
    await Promise.all(pendingChanges.splice(0));
  };

  const sync = async ({ model, contextWindow, uiActive } = {}) => {
    refreshComputerConfigHints();
    const deferExternal = resolveDeferExternalMcp({ contextWindow });
    lastDeferExternal = deferExternal;
    const loaded = loadManagedMcpConfig(configPath, {
      deferExternal,
      contextWindow,
      model,
      uiActive,
    });
    lastDeferComputer = loaded.servers.some(
      (entry) =>
        entry.name === "computer" && entry.config.exposure === "deferred",
    );
    const desired = new Map(
      loaded.servers.map((entry) => [entry.name, entry.config]),
    );
    pendingChanges.length = 0;
    let removed = 0;
    for (const existing of pi.getMcpServers()) {
      const wanted = desired.get(existing.name);
      if (
        wanted &&
        JSON.stringify(existing.config) === JSON.stringify(wanted)
      ) {
        continue;
      }
      pi.unregisterMcpServer(existing.name);
      removed += 1;
    }
    await awaitChanges(removed, "removal");

    syncError = "";
    pendingChanges.length = 0;
    const remaining = new Map(
      pi
        .getMcpServers()
        .map((server) => [server.name, JSON.stringify(server.config)]),
    );
    let added = 0;
    for (const [name, config] of desired) {
      if (remaining.get(name) === JSON.stringify(config)) continue;
      pi.registerMcpServer(name, config);
      added += 1;
    }
    await awaitChanges(added, "registration");
    // Reset deferred MCP tools between Runs on a resident Pi process so a
    // subsequent non-UI Run starts clean without inheriting ui_exec.
    if (
      typeof pi.getActiveTools === "function" &&
      typeof pi.setActiveTools === "function"
    ) {
      const current = pi.getActiveTools();
      const servers = [...desired.entries()].map(([name, config]) => ({
        name,
        config,
      }));
      const { next } = computeDeferredActiveTools(pi, servers, current);
      applyOrderedActiveTools(pi, sortActiveToolNames(next));
    }
    return syncError ? { ok: false, error: syncError } : { ok: true };
  };

  const needsSyncForContextWindow = (contextWindow) => {
    const nextDefer = resolveDeferExternalMcp({ contextWindow });
    if (nextDefer === lastDeferExternal) {
      return false;
    }
    const servers =
      typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
    if (!servers.some((server) => server?.name && server.name !== "computer")) {
      lastDeferExternal = nextDefer;
      return false;
    }
    return true;
  };

  const needsSyncForTurn = ({ model, contextWindow, uiActive } = {}) => {
    if (needsSyncForContextWindow(contextWindow)) {
      return true;
    }
    const nextDeferComputer = resolveDeferComputerMcp({
      model,
      contextWindow,
      uiActive,
      exposure: computerConfigExposure,
      contextAware: computerConfigContextAware,
    });
    if (nextDeferComputer === lastDeferComputer) {
      return false;
    }
    const servers =
      typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
    if (!servers.some((server) => server?.name === "computer")) {
      lastDeferComputer = nextDeferComputer;
      return false;
    }
    return true;
  };

  pi.registerCommand(MCP_SYNC_COMMAND, {
    description: "Synchronize managed MCP servers for the adopted Run",
    handler: async (_args, ctx) => {
      let verdict;
      try {
        onAdoptedSync?.();
        const uiActive = hasStructuredUiContext({
          messages: ctx?.sessionManager?.getBranch?.(),
          uiModeActive: false,
        });
        verdict = await sync({
          model: ctx?.model,
          contextWindow: ctx?.model?.contextWindow,
          uiActive,
        });
      } catch (error) {
        verdict = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      await ctx.ui.input(MCP_SYNC_DIALOG, JSON.stringify(verdict));
    },
  });

  return { sync, needsSyncForContextWindow, needsSyncForTurn };
}

// The Daemon binds host-owned strings before spawning this one-shot process.
// Recheck the additive boundary before touching Pi's outbound request.
export function parseWarmupRequest(raw) {
  if (!raw) return undefined;
  const request = JSON.parse(raw);
  const headers = request?.headers;
  const body = request?.extra_body;
  if (
    !isPlainRecord(headers) ||
    Object.keys(headers).length > 1 ||
    Object.entries(headers).some(
      ([key, value]) =>
        !/^x-[a-z0-9-]{1,40}-(params|warmup)$/i.test(key) ||
        (value !== "true" && value !== "1"),
    ) ||
    !isPlainRecord(body) ||
    Object.keys(body).length !== 1 ||
    Object.entries(body).some(
      ([key, options]) =>
        !/^[a-z][a-z0-9_]{0,40}_(pin|warmup|cache_control)$/.test(key) ||
        !isPlainRecord(options) ||
        !Object.keys(options).length ||
        Object.keys(options).length > 8 ||
        Object.entries(options).some(
          ([name, value]) =>
            !/^[a-z][a-z0-9_]{0,40}$/.test(name) ||
            name === "constructor" ||
            name === "prototype" ||
            (typeof value !== "string" && value !== true),
        ),
    )
  )
    throw new Error("Invalid prefix warm-up request");
  return { headers, extraBody: body };
}

export const OMLX_CACHE_HEADER = "X-oMLX-Cache";
export const OMLX_CACHE_OFF = "off";
export const OMLX_CACHE_STORE_HEADER = "X-oMLX-Cache-Store";
export const OMLX_CACHE_STORE_OFF = "off";
export const OMLX_REQUEST_ID_HEADER = "x-omlx-request-id";
export const OMLX_REQUEST_STATUS_KEY = "linger.omlx_request";

const OMLX_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;

const OMLX_DEFAULT_PORT = "8000";

function isLoopbackOmlxDefaultUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    return (
      (host === "127.0.0.1" || host === "localhost" || host === "::1") &&
      parsed.port === OMLX_DEFAULT_PORT
    );
  } catch {
    return false;
  }
}

function isOpenAiCompatibleApiName(api) {
  if (typeof api !== "string" || !api.trim()) {
    return true;
  }
  const normalized = api.trim().toLowerCase();
  return (
    normalized === "openai-completions" || normalized === "openai-responses"
  );
}

const EXPLICIT_NON_OMLX_CLOUD_PROVIDERS = new Set([
  "openrouter",
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "gemini",
  "amazon-bedrock",
  "bedrock",
  "vertex",
  "xai",
  "deepseek",
  "mistral",
  "groq",
  "together",
  "fireworks",
  "azure",
  "cohere",
]);

function isExplicitNonOmlxProvider(provider) {
  if (typeof provider !== "string" || !provider.trim()) {
    return false;
  }
  const lower = provider.trim().toLowerCase();
  return (
    isByokOrGatewayToken(lower) ||
    EXPLICIT_NON_OMLX_CLOUD_PROVIDERS.has(lower) ||
    lower === "llama.cpp" ||
    lower === "llamacpp" ||
    lower === "llama-cpp" ||
    lower === "polystrata" ||
    lower.startsWith("polystrata-") ||
    lower === "strata" ||
    lower.startsWith("strata-")
  );
}

function matchesOmlxIdentifier(raw) {
  if (typeof raw !== "string") return false;
  const lower = raw
    .trim()
    .toLowerCase()
    .replace(/^localmodels-library\//u, "");
  if (lower.startsWith("mlx-community/") || lower === "mlx-community") {
    return false;
  }
  return (
    lower === "omlx" ||
    lower === "o-mlx" ||
    lower === "omlx-server" ||
    lower === "omlx-serve" ||
    lower === "mlx" ||
    lower === "mlx-lm" ||
    lower.startsWith("omlx/") ||
    lower.startsWith("omlx-") ||
    lower.startsWith("o-mlx/") ||
    lower.startsWith("o-mlx-") ||
    lower.startsWith("mlx/") ||
    lower.startsWith("mlx-") ||
    lower.startsWith("localmodels-lib-omlx-") ||
    lower.startsWith("localmodels-lib-mlx-")
  );
}

/**
 * Reports whether a Pi model metadata object targets a local oMLX or MLX server
 * that supports X-oMLX-Cache-Store: off cache-pollution protection.
 */
export function isOMLXModel(model) {
  if (!model || typeof model !== "object") {
    return false;
  }
  if (
    isByokOrGatewayModel(model) ||
    isExplicitNonOmlxProvider(model.provider)
  ) {
    return false;
  }
  if (typeof model.engine === "string" && model.engine.trim()) {
    const engine = model.engine.trim().toLowerCase();
    if (
      engine === "omlx" ||
      engine === "o-mlx" ||
      engine === "omlx-server" ||
      engine === "omlx-serve" ||
      engine === "mlx" ||
      engine === "mlx-lm"
    ) {
      return true;
    }
    if (
      engine === "llama.cpp" ||
      engine === "llamacpp" ||
      engine === "llama-cpp" ||
      engine === "polystrata" ||
      engine === "strata" ||
      engine === "strata-poly"
    ) {
      return false;
    }
  }
  const provider =
    typeof model.provider === "string" ? model.provider.trim() : "";
  if (matchesOmlxIdentifier(provider)) {
    return true;
  }
  if (
    (!provider || isLocalManagedModel(model)) &&
    matchesOmlxIdentifier(model.id)
  ) {
    return true;
  }
  const baseUrl =
    typeof model.baseUrl === "string"
      ? model.baseUrl
      : typeof model.baseURL === "string"
        ? model.baseURL
        : "";
  return (
    isLoopbackOmlxDefaultUrl(baseUrl) && isOpenAiCompatibleApiName(model.api)
  );
}

/**
 * Configures a one-shot oMLX prefix warm-up turn to emit a standard OpenAI
 * max_tokens=1 prefill request without proprietary strata_pin fields so oMLX
 * persists the static system prompt + tool declaration prefix into SSD KV cache.
 */
export function registerOMLXPrefixWarmupHooks(pi) {
  pi.on("before_provider_request", (event) => {
    if (!event?.payload || typeof event.payload !== "object") {
      return undefined;
    }
    const next = {
      ...event.payload,
      max_tokens: 1,
    };
    if ("max_completion_tokens" in next) {
      next.max_completion_tokens = 1;
    }
    if ("strata_pin" in next) {
      delete next.strata_pin;
    }
    return next;
  });
}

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

function parseLoopbackOmlxHttpBase(rawUrl) {
  const value = rawUrl instanceof URL ? rawUrl.href : rawUrl;
  if (typeof value !== "string") {
    return undefined;
  }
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
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return undefined;
    }
    if (/^\/+p(?:\/|$)/u.test(parsed.pathname)) {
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

function resolvedOmlxEmittedBaseUrl(cfg, reqTarget, matchedPublished) {
  return matchedPublished && cfg.rootUrl !== reqTarget.rootUrl
    ? reqTarget.publishedUrl
    : reqTarget.rootUrl;
}

function resolvePendingOmlxConfig(queue, reqTarget) {
  const { matches, matchedPublished } = findMatchingOmlxEntries(
    queue,
    reqTarget,
  );
  if (matches.length === 0) {
    return undefined;
  }
  const cfg = matches[0];
  const idx = queue.indexOf(cfg);
  if (idx >= 0) {
    queue.splice(idx, 1);
  }
  return {
    cfg,
    baseUrl: resolvedOmlxEmittedBaseUrl(cfg, reqTarget, matchedPublished),
  };
}

function areCompatibleOmlxTargets(ctxTarget, eventTarget) {
  if (ctxTarget.origin !== eventTarget.origin) {
    return false;
  }
  if (
    ctxTarget.rootUrl === ctxTarget.origin ||
    ctxTarget.rootUrl === eventTarget.rootUrl
  ) {
    return true;
  }
  if (
    eventTarget.publishedUrl &&
    ((ctxTarget.publishedUrl !== "" &&
      ctxTarget.publishedUrl === eventTarget.publishedUrl) ||
      ctxTarget.rootUrl + "/v1" === eventTarget.publishedUrl)
  ) {
    return true;
  }
  return false;
}

function extractResponseOmlxContext(event, ctx) {
  const rawEventUrls = [
    event?.url,
    event?.baseUrl,
    event?.baseURL,
    event?.request?.url,
  ]
    .map((v) => (v instanceof URL ? v.href : v))
    .filter((v) => typeof v === "string" && v.trim() !== "");
  const rawCtxUrls = [ctx?.model?.baseUrl, ctx?.model?.baseURL]
    .map((v) => (v instanceof URL ? v.href : v))
    .filter((v) => typeof v === "string" && v.trim() !== "");

  let eventTarget;
  for (const raw of rawEventUrls) {
    const parsed = parseLoopbackOmlxHttpBase(raw);
    if (!parsed) {
      return { invalid: true };
    }
    if (!eventTarget) {
      eventTarget = parsed;
    } else if (
      !areCompatibleOmlxTargets(eventTarget, parsed) &&
      !areCompatibleOmlxTargets(parsed, eventTarget)
    ) {
      return { invalid: true };
    } else if (
      eventTarget.rootUrl === eventTarget.origin &&
      parsed.rootUrl !== parsed.origin
    ) {
      eventTarget = parsed;
    }
  }

  let ctxTarget;
  for (const raw of rawCtxUrls) {
    const parsed = parseLoopbackOmlxHttpBase(raw);
    if (!parsed) {
      return { invalid: true };
    }
    if (!ctxTarget) {
      ctxTarget = parsed;
    } else if (
      !areCompatibleOmlxTargets(ctxTarget, parsed) &&
      !areCompatibleOmlxTargets(parsed, ctxTarget)
    ) {
      return { invalid: true };
    } else if (
      ctxTarget.rootUrl === ctxTarget.origin &&
      parsed.rootUrl !== parsed.origin
    ) {
      ctxTarget = parsed;
    }
  }

  if (
    eventTarget &&
    ctxTarget &&
    !areCompatibleOmlxTargets(ctxTarget, eventTarget)
  ) {
    return { invalid: true };
  }

  const target =
    eventTarget && (eventTarget.rootUrl !== eventTarget.origin || !ctxTarget)
      ? eventTarget
      : ctxTarget;
  const requestObj =
    event?.request && typeof event.request === "object"
      ? event.request
      : undefined;
  const requestKey =
    typeof event?.requestKey === "string" && event.requestKey.trim()
      ? event.requestKey.trim()
      : typeof event?.correlationId === "string" && event.correlationId.trim()
        ? event.correlationId.trim()
        : "";
  const model =
    typeof event?.model === "string" && event.model.trim()
      ? event.model.trim()
      : typeof ctx?.model?.id === "string" && ctx.model.id.trim()
        ? ctx.model.id.trim()
        : "";
  const ctxObj = ctx && typeof ctx === "object" ? ctx : undefined;

  return {
    invalid: false,
    target,
    requestObj,
    requestKey,
    model,
    ctxObj,
  };
}

function parseStrictLoopbackOrigin(rawUrl) {
  const value = rawUrl instanceof URL ? rawUrl.href : rawUrl;
  if (typeof value !== "string" || !value.trim()) {
    return "";
  }
  try {
    const parsed = new URL(value.trim());
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return "";
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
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

function hasStrictLoopbackTargetUrl(event, ctx) {
  const candidates = [
    event?.url,
    event?.baseUrl,
    event?.baseURL,
    ctx?.model?.baseUrl,
    ctx?.model?.baseURL,
  ]
    .map((value) => (value instanceof URL ? value.href : value))
    .filter((value) => typeof value === "string" && value.trim() !== "");
  if (candidates.length === 0) {
    return false;
  }
  let expectedOrigin = "";
  for (const candidate of candidates) {
    const origin = parseStrictLoopbackOrigin(candidate);
    if (!origin) {
      return false;
    }
    if (!expectedOrigin) {
      expectedOrigin = origin;
    } else if (origin !== expectedOrigin) {
      return false;
    }
  }
  return true;
}

/**
 * Injects X-oMLX-Cache: off (and X-oMLX-Cache-Store: off for older oMLX) on
 * incognito/ephemeral chats targeting verified loopback oMLX models so private
 * sessions neither read nor write prefix cache blocks and cache headers never
 * leak to non-loopback endpoints.
 */
export function registerOMLXCacheOffHooks(pi) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  pi.on("before_provider_headers", (event, ctx) => {
    if (!event?.headers || typeof event.headers !== "object") {
      return undefined;
    }
    if (!isOMLXModel(ctx?.model) || !hasStrictLoopbackTargetUrl(event, ctx)) {
      return undefined;
    }
    event.headers[OMLX_CACHE_HEADER] = OMLX_CACHE_OFF;
    event.headers[OMLX_CACHE_STORE_HEADER] = OMLX_CACHE_STORE_OFF;
    return undefined;
  });
  return true;
}

function readRawResponseHeader(rawHeaders, targetLower) {
  if (!rawHeaders) {
    return "";
  }
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const key = Buffer.isBuffer(rawHeaders[i])
        ? rawHeaders[i].toString("latin1")
        : String(rawHeaders[i] ?? "");
      if (key.toLowerCase() === targetLower) {
        const val = Buffer.isBuffer(rawHeaders[i + 1])
          ? rawHeaders[i + 1].toString("utf8")
          : String(rawHeaders[i + 1] ?? "");
        return val.trim();
      }
    }
    return "";
  }
  if (typeof rawHeaders.get === "function") {
    return String(rawHeaders.get(targetLower) ?? "").trim();
  }
  if (typeof rawHeaders === "object") {
    for (const [key, val] of Object.entries(rawHeaders)) {
      if (key.toLowerCase() === targetLower && typeof val === "string") {
        return val.trim();
      }
    }
  }
  return "";
}

function sanitizeOmlxRequestId(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    !OMLX_REQUEST_ID_PATTERN.test(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

/**
 * Observes HTTP response headers for foreground loopback oMLX inference
 * requests via Node undici diagnostics channels (and after_provider_response)
 * to capture X-oMLX-Request-ID before prefill finishes and forward its
 * lifecycle (started / first_token / ended) to the Local Computer Daemon.
 *
 * Each matching HTTP POST stream gets its own isolated per-request state so
 * overlapping concurrent requests never overwrite or tear down each other.
 */
export function registerOMLXRequestTracking(pi) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  const guard = getForegroundRequestGuard(pi);
  const requestStates = new WeakMap();
  const inFlightStreams = new Set();
  const fallbackStates = new Set();
  const seenRequestIds = new Set();
  const pendingConfigsByOrigin = new Map();
  const listeners = [];

  const unsubscribeAll = () => {
    for (const remove of listeners.splice(0)) {
      remove();
    }
  };

  const maybeUnsubscribe = () => {
    if (inFlightStreams.size === 0 && pendingConfigsByOrigin.size === 0) {
      unsubscribeAll();
    }
  };

  const rememberRequestId = (requestId) => {
    if (!requestId) {
      return;
    }
    if (seenRequestIds.size >= 64) {
      seenRequestIds.clear();
    }
    seenRequestIds.add(requestId);
  };

  const emitStarted = (streamState, rawRequestId) => {
    if (!streamState || streamState.ended || streamState.requestId) {
      return;
    }
    const requestId = sanitizeOmlxRequestId(rawRequestId);
    if (!requestId) {
      return;
    }
    streamState.requestId = requestId;
    rememberRequestId(requestId);
    try {
      streamState.send(
        OMLX_REQUEST_STATUS_KEY,
        JSON.stringify({
          state: "started",
          requestId,
          model: streamState.model,
          baseUrl: streamState.baseUrl,
        }),
      );
    } catch {
      /* Best effort. */
    }
  };

  const finishStreamState = (streamState, request) => {
    if (!streamState || streamState.ended) {
      return;
    }
    streamState.ended = true;
    if (request) {
      requestStates.delete(request);
    }
    inFlightStreams.delete(streamState);
    fallbackStates.delete(streamState);
    if (streamState.requestId) {
      try {
        streamState.send(
          OMLX_REQUEST_STATUS_KEY,
          JSON.stringify({ state: "ended", requestId: streamState.requestId }),
        );
      } catch {
        /* Best effort. */
      }
    }
    maybeUnsubscribe();
  };

  const clearFallbackStates = () => {
    for (const fallbackState of [...fallbackStates]) {
      finishStreamState(fallbackState);
    }
  };

  const ensureListeners = () => {
    if (listeners.length > 0) {
      return;
    }
    const subscribe = (name, handler) => {
      const channel = diagnosticsChannel("undici:" + name);
      const safe = (event) => {
        try {
          handler(event);
        } catch {
          /* Best effort. */
        }
      };
      channel.subscribe(safe);
      listeners.push(() => channel.unsubscribe(safe));
    };

    subscribe("request:create", ({ request }) => {
      if (!request || request.method !== "POST") {
        return;
      }
      const path = String(request.path ?? "")
        .split(/[?#]/u, 1)[0]
        .replace(/\/+$/u, "");
      if (
        !path.startsWith("/") ||
        !/\/(?:chat\/+completions|completions|messages|responses)$/iu.test(path)
      ) {
        return;
      }
      const origin = String(request.origin ?? "").replace(/\/+$/u, "");
      if (!origin) {
        return;
      }
      const reqTarget = parseLoopbackOmlxHttpBase(origin + path);
      if (!reqTarget || reqTarget.origin !== origin) {
        return;
      }
      const queue = pendingConfigsByOrigin.get(origin);
      const resolved = resolvePendingOmlxConfig(queue, reqTarget);
      if (!resolved) {
        return;
      }
      const { cfg, baseUrl } = resolved;
      if (queue.length === 0) {
        pendingConfigsByOrigin.delete(origin);
      }
      const streamState = {
        origin: cfg.origin,
        rootUrl: reqTarget.rootUrl,
        publishedUrl: reqTarget.publishedUrl,
        baseUrl,
        model: cfg.model,
        requestObj: cfg.requestObj,
        requestKey: cfg.requestKey,
        ctx: cfg.ctx,
        send: cfg.send,
        requestId: "",
        firstTokenSent: false,
        ended: false,
      };
      requestStates.set(request, streamState);
      inFlightStreams.add(streamState);
    });

    subscribe("request:headers", ({ request, response }) => {
      const streamState = requestStates.get(request);
      if (!streamState || streamState.ended) {
        return;
      }
      emitStarted(
        streamState,
        readRawResponseHeader(response?.headers, OMLX_REQUEST_ID_HEADER),
      );
    });

    subscribe("request:trailers", ({ request }) => {
      const streamState = requestStates.get(request);
      if (streamState) {
        finishStreamState(streamState, request);
      }
    });

    subscribe("request:error", ({ request }) => {
      const streamState = requestStates.get(request);
      if (streamState) {
        finishStreamState(streamState, request);
      }
    });
  };

  const resetWindow = () => {
    pendingConfigsByOrigin.clear();
    seenRequestIds.clear();
    clearFallbackStates();
    maybeUnsubscribe();
  };

  const shutdownAll = () => {
    pendingConfigsByOrigin.clear();
    seenRequestIds.clear();
    clearFallbackStates();
    for (const streamState of [...inFlightStreams]) {
      finishStreamState(streamState);
    }
    unsubscribeAll();
  };

  guard.onReset(resetWindow);
  pi.on("session_shutdown", shutdownAll);
  pi.on("message_update", (event) => {
    const updateType = event?.assistantMessageEvent?.type;
    if (
      updateType !== "text_start" &&
      updateType !== "text_delta" &&
      updateType !== "thinking_start" &&
      updateType !== "thinking_delta" &&
      updateType !== "toolcall_start" &&
      updateType !== "toolcall_delta"
    ) {
      return undefined;
    }
    const targetId = sanitizeOmlxRequestId(event?.requestId);
    const liveCount = inFlightStreams.size + fallbackStates.size;
    if (!targetId && liveCount !== 1) {
      return undefined;
    }
    for (const streamState of [...inFlightStreams, ...fallbackStates]) {
      if (
        streamState.ended ||
        !streamState.requestId ||
        streamState.firstTokenSent
      ) {
        continue;
      }
      if (targetId && streamState.requestId !== targetId) {
        continue;
      }
      streamState.firstTokenSent = true;
      try {
        streamState.send(
          OMLX_REQUEST_STATUS_KEY,
          JSON.stringify({
            state: "first_token",
            requestId: streamState.requestId,
          }),
        );
      } catch {
        /* Best effort. */
      }
    }
    return undefined;
  });
  pi.on("after_provider_response", (event, ctx) => {
    const requestId = sanitizeOmlxRequestId(
      readRawResponseHeader(event?.headers, OMLX_REQUEST_ID_HEADER),
    );
    if (!requestId || seenRequestIds.has(requestId)) {
      return undefined;
    }
    for (const streamState of [...inFlightStreams, ...fallbackStates]) {
      if (!streamState.ended && streamState.requestId === requestId) {
        return undefined;
      }
    }
    const respCtx = extractResponseOmlxContext(event, ctx);
    if (respCtx.invalid) {
      return undefined;
    }

    const unattributedStreams = [...inFlightStreams].filter(
      (streamState) => !streamState.ended && !streamState.requestId,
    );
    const allPending = [];
    for (const [origin, queue] of pendingConfigsByOrigin.entries()) {
      for (const cfg of queue) {
        allPending.push({ origin, queue, cfg });
      }
    }
    if (unattributedStreams.length === 0 && allPending.length === 0) {
      return undefined;
    }

    const filterByIdentity = (items, getMeta) => {
      let next = items;
      if (respCtx.requestKey) {
        const byKey = next.filter(
          (item) => getMeta(item).requestKey === respCtx.requestKey,
        );
        if (byKey.length > 0) {
          next = byKey;
        } else if (next.some((item) => getMeta(item).requestKey)) {
          return [];
        }
      }
      if (respCtx.requestObj) {
        const byReq = next.filter(
          (item) => getMeta(item).requestObj === respCtx.requestObj,
        );
        if (byReq.length > 0) {
          next = byReq;
        } else if (next.some((item) => getMeta(item).requestObj)) {
          return [];
        }
      }
      if (respCtx.model) {
        next = next.filter((item) => getMeta(item).model === respCtx.model);
      }
      if (next.length > 1 && respCtx.ctxObj) {
        const byCtx = next.filter(
          (item) => getMeta(item).ctx === respCtx.ctxObj,
        );
        if (byCtx.length > 0) {
          next = byCtx;
        }
      }
      return next;
    };

    let matchedStreams = unattributedStreams;
    if (respCtx.target) {
      const sameOriginStreams = matchedStreams.filter(
        (streamState) => streamState.origin === respCtx.target.origin,
      );
      matchedStreams = findMatchingOmlxEntries(
        sameOriginStreams,
        respCtx.target,
      ).matches;
    }
    matchedStreams = filterByIdentity(matchedStreams, (s) => s);

    let matchedPending = allPending;
    let matchedPublished = false;
    if (respCtx.target) {
      const queue = pendingConfigsByOrigin.get(respCtx.target.origin) ?? [];
      const res = findMatchingOmlxEntries(queue, respCtx.target);
      matchedPublished = res.matchedPublished;
      matchedPending = res.matches.map((cfg) => ({
        origin: respCtx.target.origin,
        queue,
        cfg,
      }));
    }
    matchedPending = filterByIdentity(matchedPending, (item) => item.cfg);

    // Decline attribution when the response context remains ambiguous across
    // multiple candidates rather than cross-attributing or dropping siblings.
    if (matchedStreams.length + matchedPending.length !== 1) {
      return undefined;
    }

    if (matchedStreams.length === 1) {
      emitStarted(matchedStreams[0], requestId);
      return undefined;
    }

    const chosen = matchedPending[0];
    const idx = chosen.queue.indexOf(chosen.cfg);
    if (idx >= 0) {
      chosen.queue.splice(idx, 1);
    }
    if (chosen.queue.length === 0) {
      pendingConfigsByOrigin.delete(chosen.origin);
    }
    maybeUnsubscribe();
    const resolvedBaseUrl = respCtx.target
      ? resolvedOmlxEmittedBaseUrl(chosen.cfg, respCtx.target, matchedPublished)
      : chosen.cfg.rootUrl;
    const fallbackState = {
      origin: chosen.cfg.origin,
      rootUrl: respCtx.target ? respCtx.target.rootUrl : chosen.cfg.rootUrl,
      publishedUrl: respCtx.target
        ? respCtx.target.publishedUrl
        : chosen.cfg.publishedUrl,
      baseUrl: resolvedBaseUrl,
      model: chosen.cfg.model,
      send: chosen.cfg.send,
      requestId: "",
      firstTokenSent: false,
      ended: false,
    };
    fallbackStates.add(fallbackState);
    emitStarted(fallbackState, requestId);
    return undefined;
  });

  guard.onForegroundRequest((event, ctx) => {
    clearFallbackStates();
    const model = ctx?.model;
    const rawBase = model?.baseUrl ?? model?.baseURL;
    if (
      !isOMLXModel(model) ||
      !hasStrictLoopbackTargetUrl(event, ctx) ||
      typeof rawBase !== "string" ||
      typeof ctx?.ui?.setStatus !== "function"
    ) {
      return;
    }
    const baseTarget = parseLoopbackOmlxHttpBase(rawBase);
    if (!baseTarget) {
      return;
    }
    let resolvedTarget = baseTarget;
    if (resolvedTarget.rootUrl === resolvedTarget.origin) {
      const eventTarget = parseLoopbackOmlxHttpBase(
        event?.baseUrl ?? event?.baseURL ?? event?.url,
      );
      if (eventTarget && eventTarget.origin === baseTarget.origin) {
        resolvedTarget = eventTarget;
      }
    }
    const requestObj =
      event?.request && typeof event.request === "object"
        ? event.request
        : undefined;
    const requestKey =
      typeof event?.requestKey === "string" && event.requestKey.trim()
        ? event.requestKey.trim()
        : typeof event?.correlationId === "string" && event.correlationId.trim()
          ? event.correlationId.trim()
          : "";
    const cfg = {
      origin: resolvedTarget.origin,
      rootUrl: resolvedTarget.rootUrl,
      publishedUrl: resolvedTarget.publishedUrl,
      model: typeof model.id === "string" ? model.id.trim() : "",
      requestObj,
      requestKey,
      ctx,
      send: ctx.ui.setStatus.bind(ctx.ui),
    };
    const queue = pendingConfigsByOrigin.get(cfg.origin) ?? [];
    queue.push(cfg);
    pendingConfigsByOrigin.set(cfg.origin, queue);
    ensureListeners();
  });

  return true;
}

function registerWarmupHooks(pi, request) {
  const warmupFor = bindManagedOption(request);
  getForegroundRequestGuard(pi).onHeaders((event, ctx) => {
    if (!warmupFor(ctx?.model) || !isPlainRecord(event?.headers)) return;
    for (const [key, value] of Object.entries(request.headers)) {
      if (
        !Object.keys(event.headers).some(
          (name) => name.toLowerCase() === key.toLowerCase(),
        )
      ) {
        event.headers[key] = value;
      }
    }
  });
  pi.on("before_provider_request", (event, ctx) => {
    if (!warmupFor(ctx?.model) || !isPlainRecord(event?.payload))
      return undefined;
    if (
      Object.keys(request.extraBody).some((key) =>
        Object.hasOwn(event.payload, key),
      )
    ) {
      throw new Error("Conflicting prefix warm-up option");
    }
    return { ...event.payload, ...request.extraBody };
  });
}

export const PROVIDER_REQUEST_STATUS_KEY = "linger.provider_request";

/**
 * Extracts the outgoing provider request's effective output-token cap across
 * OpenAI, Anthropic, Google, and Bedrock payload shapes.
 */
export function extractRequestMaxTokens(payload) {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const candidates = [
    payload.max_completion_tokens,
    payload.max_tokens,
    payload.max_output_tokens,
    payload.maxTokens,
    payload.generationConfig?.maxOutputTokens,
    payload.inferenceConfig?.maxTokens,
  ];
  for (const candidate of candidates) {
    const value = positiveInt(candidate);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

const foregroundGuardsByPi = new WeakMap();

/**
 * Tracks foreground turn/request ownership per Pi instance so background
 * requests (such as CacheWarmer refreshes or compaction calls) cannot reset
 * active prefill progress, reopen model-waiting status, or send opt-in headers.
 */
function getForegroundRequestGuard(pi) {
  let guard = foregroundGuardsByPi.get(pi);
  if (guard) {
    return guard;
  }
  const state = {
    sawLifecycle: false,
    inTurn: false,
    inCompaction: false,
    headerClaimed: false,
    requestInFlight: false,
    sawFirstOutput: false,
    warmingHeadersPending: false,
    warmingRequestPending: false,
    onHeaders: [],
    onForegroundRequest: [],
    onReset: [],
  };

  const resetRequest = (nextInTurn) => {
    state.sawLifecycle = true;
    if (nextInTurn !== undefined) {
      state.inTurn = nextInTurn;
    }
    state.headerClaimed = false;
    state.requestInFlight = false;
    state.sawFirstOutput = false;
    state.warmingHeadersPending = false;
    state.warmingRequestPending = false;
    for (const cb of state.onReset) {
      cb();
    }
  };

  pi.on("session_start", () => {
    state.inCompaction = false;
    resetRequest(false);
    return undefined;
  });
  pi.on("agent_start", () => {
    state.inCompaction = false;
    resetRequest(true);
    return undefined;
  });
  pi.on("turn_start", () => {
    state.inCompaction = false;
    resetRequest(true);
    return undefined;
  });
  pi.on("turn_end", () => {
    resetRequest(false);
    return undefined;
  });
  pi.on("agent_end", () => {
    resetRequest(false);
    return undefined;
  });
  pi.on("session_before_compact", () => {
    state.inCompaction = true;
    resetRequest(false);
    return undefined;
  });
  pi.on("session_compact", () => {
    state.inCompaction = false;
    resetRequest(false);
    return undefined;
  });
  pi.on("session_compact_failed", () => {
    state.inCompaction = false;
    resetRequest(false);
    return undefined;
  });
  pi.on("cache_warming_decision", (event) => {
    if (event?.action !== "stop") {
      state.warmingHeadersPending = true;
      state.warmingRequestPending = true;
    }
    return undefined;
  });
  pi.on("message_start", () => {
    state.sawLifecycle = true;
    return undefined;
  });
  pi.on("message_update", (event) => {
    const updateType = event?.assistantMessageEvent?.type;
    if (
      updateType === "text_start" ||
      updateType === "text_delta" ||
      updateType === "thinking_start" ||
      updateType === "thinking_delta" ||
      updateType === "toolcall_start" ||
      updateType === "toolcall_delta"
    ) {
      state.sawFirstOutput = true;
    }
    return undefined;
  });
  pi.on("message_end", (event) => {
    if (event?.message?.role === "assistant") {
      // Tool calls run between assistant message_end and turn_end; close the
      // turn window here so a CacheWarmer refresh during tool execution cannot
      // claim foreground headers or emit a bogus provider_request wait.
      resetRequest(false);
    }
    return undefined;
  });
  pi.on("before_provider_headers", (event, ctx) => {
    let isForeground = true;
    if (state.warmingHeadersPending) {
      state.warmingHeadersPending = false;
      isForeground = false;
    } else if (
      state.inCompaction ||
      state.requestInFlight ||
      state.headerClaimed ||
      (state.sawLifecycle && !state.inTurn)
    ) {
      isForeground = false;
    } else if (state.sawLifecycle) {
      state.headerClaimed = true;
    }
    for (const cb of state.onHeaders) {
      cb(event, ctx, { isForeground });
    }
    return undefined;
  });
  pi.on("before_provider_request", (event, ctx) => {
    let isForeground = true;
    if (state.warmingRequestPending && !state.headerClaimed) {
      state.warmingRequestPending = false;
      state.warmingHeadersPending = false;
      isForeground = false;
    } else if (
      state.inCompaction ||
      state.requestInFlight ||
      (state.sawLifecycle && !state.inTurn)
    ) {
      isForeground = false;
    } else if (state.sawLifecycle) {
      state.requestInFlight = true;
      state.headerClaimed = false;
    }
    if (isForeground) {
      for (const cb of state.onForegroundRequest) {
        cb(event, ctx);
      }
    }
    return undefined;
  });

  guard = {
    state,
    onHeaders(cb) {
      state.onHeaders.push(cb);
    },
    onForegroundRequest(cb) {
      state.onForegroundRequest.push(cb);
    },
    onReset(cb) {
      state.onReset.push(cb);
    },
  };
  foregroundGuardsByPi.set(pi, guard);
  return guard;
}

/**
 * Signals each foreground provider wait without blocking the request. Available
 * token caps distinguish context-clamped length stops from output caps.
 */
export function registerProviderRequestTelemetry(pi) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  const guard = getForegroundRequestGuard(pi);
  guard.onForegroundRequest((event, ctx) => {
    const requestMaxTokens = extractRequestMaxTokens(event?.payload);
    const modelMaxTokens = positiveInt(ctx?.model?.maxTokens);
    const contextWindow = positiveInt(ctx?.model?.contextWindow);
    const meta = {
      ...(requestMaxTokens !== undefined ? { requestMaxTokens } : {}),
      ...(modelMaxTokens !== undefined ? { modelMaxTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
    ctx?.ui?.setStatus?.(PROVIDER_REQUEST_STATUS_KEY, JSON.stringify(meta));
  });
  return true;
}

export const KV_CACHE_STATUS_KEY = "linger.kv_cache";

export const PREFILL_PROGRESS_STATUS_KEY = "linger.prefill_progress";

const PREFILL_PROGRESS_MIN_INTERVAL_MS = 250;
const PREFILL_PROGRESS_MIN_PERCENT_DELTA = 1;
const PROGRESS_HEADER = /^x-[a-z0-9-]{1,40}-progress$/i;
function validProgressDescriptor(value) {
  return (
    isPlainRecord(value) &&
    typeof value.header === "string" &&
    PROGRESS_HEADER.test(value.header) &&
    (value.value === "1" || value.value === "true") &&
    typeof value.event === "string" &&
    /^[a-z][a-z0-9_]{0,40}_progress$/.test(value.event)
  );
}

// The Daemon writes these provider IDs only for its own engines and Kits, so
// the ID identifies a managed model on any host.
function isManagedRequestModel(model, streamEvent) {
  if (!isPlainRecord(model)) {
    return false;
  }
  const provider =
    typeof model.provider === "string" ? model.provider.trim() : "";
  const api = typeof model.api === "string" ? model.api.trim() : "";
  if (
    !isManagedLocalLibraryProviderId(provider) ||
    api !== "openai-completions"
  ) {
    return false;
  }
  if (streamEvent) {
    if (
      streamEvent.provider !== undefined &&
      streamEvent.provider !== provider
    ) {
      return false;
    }
    if (
      streamEvent.api !== undefined &&
      streamEvent.api !== "openai-completions"
    ) {
      return false;
    }
    if (
      streamEvent.model !== undefined &&
      typeof model.id === "string" &&
      model.id.trim() !== "" &&
      streamEvent.model !== model.id
    ) {
      return false;
    }
  }
  return true;
}

// A descriptor authorizes a single feature. Recheck the model on every use
// because the resident process can change models between turns.
function bindManagedOption(option, selector) {
  return (model, event) => {
    if (!option || !isManagedRequestModel(model, event)) return undefined;
    if (
      selector !== undefined &&
      selector !== `${model.provider}/${String(model.id ?? "")}`
    ) {
      return undefined;
    }
    return option;
  };
}

function stripProgressHeader(headers, modelHeaders, header) {
  if (!headers || typeof headers !== "object") return;
  const lower = header?.toLowerCase();
  for (const source of [headers, modelHeaders]) {
    if (!source || typeof source !== "object") continue;
    for (const key of Object.keys(source)) {
      if (lower ? key.toLowerCase() === lower : PROGRESS_HEADER.test(key)) {
        headers[key] = null;
      }
    }
  }
}

function safeNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

// Only the Kit knows the field names and stage labels of an engine's SSE extension.
export function parsePrefillProgressEvent(
  data,
  key,
  fields = streamFields?.progress,
) {
  const raw = data?.[key];
  if (!isPlainRecord(raw) || !fields) return undefined;
  const value = raw[fields.stage];
  const stage = typeof value === "string" ? value.trim() : "";
  if (!stage || (stage !== fields.queued && stage !== fields.prefilling))
    return undefined;
  if (stage === fields.queued) {
    return { stage: "queued" };
  }
  const cachedTokens =
    raw[fields.cached] === undefined
      ? 0
      : (safeNonNegativeInt(raw[fields.cached]) ?? 0);
  const prefillTotal =
    raw[fields.total] === undefined ? 0 : safeNonNegativeInt(raw[fields.total]);
  const prefillDoneRaw =
    raw[fields.done] === undefined ? 0 : safeNonNegativeInt(raw[fields.done]);
  if (
    prefillTotal === undefined ||
    prefillTotal === 0 ||
    prefillDoneRaw === undefined
  ) {
    return {
      stage: "prefilling",
      prefillDone: 0,
      prefillTotal: 0,
      cachedTokens,
    };
  }
  const prefillDone = Math.min(prefillDoneRaw, prefillTotal);
  let percent;
  if (
    typeof raw[fields.percent] === "number" &&
    Number.isFinite(raw[fields.percent]) &&
    raw[fields.percent] >= 0
  ) {
    percent = Math.min(99, Math.max(0, Math.trunc(raw[fields.percent])));
  } else {
    percent = Math.min(
      99,
      Math.max(0, Math.floor((prefillDone / prefillTotal) * 100)),
    );
  }
  return {
    stage: "prefilling",
    prefillDone,
    prefillTotal,
    cachedTokens,
    percent,
  };
}

// Scope opt-in headers and SSE updates to foreground requests until first output.
export function registerPrefillProgressTelemetry(pi, options = {}) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  const descriptor = options.descriptor;
  if (!validProgressDescriptor(descriptor)) return false;
  const progressFor = bindManagedOption(options.enabled && descriptor);
  const nowFn =
    typeof options?.now === "function" ? options.now : () => Date.now();
  const minIntervalMs =
    typeof options?.minIntervalMs === "number" &&
    Number.isFinite(options.minIntervalMs)
      ? Math.max(0, options.minIntervalMs)
      : PREFILL_PROGRESS_MIN_INTERVAL_MS;
  const minPercentDelta =
    typeof options?.minPercentDelta === "number" &&
    Number.isFinite(options.minPercentDelta)
      ? Math.max(1, Math.trunc(options.minPercentDelta))
      : PREFILL_PROGRESS_MIN_PERCENT_DELTA;

  const guard = getForegroundRequestGuard(pi);

  let inEligibleRequest = false;
  let lastStage;
  let lastPercent;
  let lastDone;
  let lastTotal;
  let lastEmitAt = 0;

  const resetEpisode = (stage = undefined) => {
    lastStage = stage;
    lastPercent = undefined;
    lastDone = undefined;
    lastTotal = undefined;
  };

  const resetProgress = () => {
    inEligibleRequest = false;
    resetEpisode();
    lastEmitAt = 0;
  };

  guard.onReset(resetProgress);

  guard.onHeaders((event, ctx, { isForeground }) => {
    if (!event?.headers || typeof event.headers !== "object") {
      return;
    }
    stripProgressHeader(event.headers, ctx?.model?.headers, descriptor.header);
    if (isForeground && progressFor(ctx?.model) && !isOMLXModel(ctx?.model)) {
      event.headers[descriptor.header] = descriptor.value;
    }
  });

  guard.onForegroundRequest((_event, ctx) => {
    if (!progressFor(ctx?.model)) {
      resetProgress();
      return;
    }
    inEligibleRequest = true;
    resetEpisode();
    lastEmitAt = 0;
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (!inEligibleRequest || guard.state.sawFirstOutput) {
      return undefined;
    }
    if (!progressFor(ctx?.model, event)) {
      return undefined;
    }
    const parsed = parsePrefillProgressEvent(
      event?.data,
      descriptor.event,
      options.progressFields,
    );
    if (!parsed) {
      return undefined;
    }
    const now = nowFn();
    const stageChanged = parsed.stage !== lastStage;
    if (parsed.stage === "queued") {
      if (!stageChanged) {
        return undefined;
      }
      resetEpisode("queued");
      lastEmitAt = now;
      ctx?.ui?.setStatus?.(PREFILL_PROGRESS_STATUS_KEY, JSON.stringify(parsed));
      return undefined;
    }
    let percent = parsed.percent;
    let prefillDone = parsed.prefillDone;
    const hasTotals = parsed.prefillTotal > 0;
    const totalChanged =
      !stageChanged && hasTotals && parsed.prefillTotal !== lastTotal;
    if (!stageChanged && !totalChanged) {
      if (
        percent !== undefined &&
        lastPercent !== undefined &&
        percent < lastPercent
      ) {
        percent = lastPercent;
      }
      if (hasTotals && lastDone !== undefined && prefillDone < lastDone) {
        prefillDone = Math.min(lastDone, parsed.prefillTotal);
      }
    }
    // Debounce, near-completion suppression, retry-clamp, and wire throttling
    // live exclusively in local-daemon's lifecycle_projection.go. Forward over
    // the local child pipe whenever stage, total, or percent changes (plus a
    // short interval when only prefillDone moves) so the Daemon never misses
    // decisive progress frames.
    const percentDelta =
      percent !== undefined && lastPercent !== undefined
        ? Math.abs(percent - lastPercent)
        : percent !== lastPercent
          ? minPercentDelta
          : 0;
    const elapsed = now - lastEmitAt;
    const doneChanged = prefillDone !== lastDone;
    if (
      !stageChanged &&
      !totalChanged &&
      percentDelta < minPercentDelta &&
      !(elapsed >= minIntervalMs && doneChanged)
    ) {
      return undefined;
    }
    const normalized =
      percent !== undefined
        ? { ...parsed, prefillDone, percent }
        : { ...parsed, prefillDone };
    lastStage = "prefilling";
    lastPercent = percent;
    lastDone = normalized.prefillDone;
    if (hasTotals) {
      lastTotal = parsed.prefillTotal;
    }
    lastEmitAt = now;
    ctx?.ui?.setStatus?.(
      PREFILL_PROGRESS_STATUS_KEY,
      JSON.stringify(normalized),
    );
    return undefined;
  });

  return true;
}

export const SKYDIVE_PRIORITY_HEADER = "X-Skydive-Priority";

export function normalizeSkydivePriority(value) {
  if (typeof value !== "string") return "";
  const normalized = value.trim().toLowerCase();
  return normalized === "foreground" || normalized === "background"
    ? normalized
    : "";
}

function applySkydivePriorityHeader(headers, modelHeaders, priority) {
  if (!headers || typeof headers !== "object") return;
  const target = SKYDIVE_PRIORITY_HEADER.toLowerCase();
  if (!priority) {
    for (const source of [headers, modelHeaders]) {
      if (!source || typeof source !== "object") continue;
      for (const key of Object.keys(source)) {
        if (key.toLowerCase() === target) {
          headers[key] = null;
        }
      }
    }
    return;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      delete headers[key];
    }
  }
  const modelMatches = [];
  if (modelHeaders && typeof modelHeaders === "object") {
    for (const key of Object.keys(modelHeaders)) {
      if (key.toLowerCase() === target) {
        modelMatches.push(key);
      }
    }
  }
  for (const key of modelMatches) {
    headers[key] = null;
  }
  // OpenAI SDK buildHeaders processes Object.assign({ ...model.headers }, headers)
  // in insertion order. Writing to the last matching key from modelHeaders when
  // modelHeaders itself contains SKYDIVE_PRIORITY_HEADER before a case-variant
  // ensures tombstones run before the injected priority value.
  const writeKey =
    modelMatches.length > 0 &&
    modelMatches.includes(SKYDIVE_PRIORITY_HEADER) &&
    modelMatches[modelMatches.length - 1] !== SKYDIVE_PRIORITY_HEADER
      ? modelMatches[modelMatches.length - 1]
      : SKYDIVE_PRIORITY_HEADER;
  headers[writeKey] = priority;
}

// Always strip stray priority headers; inject X-Skydive-Priority only on
// Linger-managed local/remote Kit requests so BYOK and cloud endpoints remain untouched.
export function registerSkydivePriorityHeaders(pi, options = {}) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  const priority = normalizeSkydivePriority(options.priority);
  getForegroundRequestGuard(pi).onHeaders(
    (event, ctx, { isForeground } = {}) => {
      if (!event?.headers || typeof event.headers !== "object") {
        return;
      }
      const effectivePriority =
        priority && isManagedRequestModel(ctx?.model)
          ? priority === "foreground" && isForeground === false
            ? "background"
            : priority
          : "";
      applySkydivePriorityHeader(
        event.headers,
        ctx?.model?.headers,
        effectivePriority,
      );
    },
  );
  return Boolean(priority);
}

/**
 * Reports whether any tool whose exposure is `deferred` or `codemode` is
 * currently declared in Pi's active tool list (after `tool_search`).
 */
export function hasLoadedDeferredMcpTools(pi) {
  if (
    typeof pi?.getActiveTools !== "function" ||
    typeof pi?.getAllTools !== "function"
  ) {
    return false;
  }
  const activeTools = pi.getActiveTools();
  const allTools = pi.getAllTools();
  if (!Array.isArray(activeTools) || !Array.isArray(allTools)) {
    return false;
  }
  const activeNames = new Set(
    activeTools.filter((name) => typeof name === "string" && name.length > 0),
  );
  if (activeNames.size === 0) {
    return false;
  }
  for (const tool of allTools) {
    const name =
      typeof tool?.name === "string"
        ? tool.name
        : typeof tool?.definition?.name === "string"
          ? tool.definition.name
          : "";
    if (!name || !activeNames.has(name)) {
      continue;
    }
    const exposure = tool?.exposure ?? tool?.definition?.exposure;
    if (exposure === "deferred" || exposure === "codemode") {
      return true;
    }
  }
  return false;
}

function firstPositiveInt(candidates) {
  for (const value of candidates) {
    const n = Math.trunc(finiteNonNegative(value));
    if (n > 0) {
      return n;
    }
  }
  return 0;
}

/**
 * Extracts raw OpenAI-compatible or Anthropic-style prompt/cache token counts
 * from a provider usage object (for example SSE chunks from oMLX, mlx-lm,
 * DeepSeek, or OpenAI proxies that report `prompt_tokens_details.cached_tokens`,
 * `cache_read_input_tokens`, `cache_creation_input_tokens`, or
 * `prompt_cache_hit_tokens`).
 */
export function extractRawKvUsage(rawUsage) {
  if (!isPlainRecord(rawUsage)) {
    return undefined;
  }
  const details = isPlainRecord(rawUsage.prompt_tokens_details)
    ? rawUsage.prompt_tokens_details
    : undefined;
  const cacheReadTokens = firstPositiveInt([
    details?.cached_tokens,
    details?.cache_read_tokens,
    rawUsage.cache_read_input_tokens,
    rawUsage.prompt_cache_hit_tokens,
    rawUsage.cached_tokens,
    rawUsage.cached_prompt_tokens,
    rawUsage.cache_read_tokens,
    rawUsage.cacheReadTokens,
  ]);
  const cacheWriteTokens = firstPositiveInt([
    details?.cache_write_tokens,
    details?.cache_creation_tokens,
    rawUsage.cache_creation_input_tokens,
    rawUsage.prompt_cache_write_tokens,
    rawUsage.cache_write_tokens,
    rawUsage.cacheWriteTokens,
  ]);
  const promptCacheMissTokens = Math.trunc(
    finiteNonNegative(rawUsage.prompt_cache_miss_tokens),
  );
  let promptTokens = firstPositiveInt([
    rawUsage.prompt_tokens,
    rawUsage.input_tokens,
    rawUsage.promptTokens,
  ]);
  if (
    promptTokens === 0 &&
    (cacheReadTokens > 0 || cacheWriteTokens > 0 || promptCacheMissTokens > 0)
  ) {
    promptTokens = cacheReadTokens + cacheWriteTokens + promptCacheMissTokens;
  }
  const outputTokens = firstPositiveInt([
    rawUsage.completion_tokens,
    rawUsage.output_tokens,
    rawUsage.outputTokens,
  ]);
  if (
    promptTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    outputTokens === 0
  ) {
    return undefined;
  }
  return {
    promptTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
  };
}

function extractStreamEventRawUsage(data) {
  if (!isPlainRecord(data)) {
    return undefined;
  }
  if (isPlainRecord(data.usage)) {
    return extractRawKvUsage(data.usage);
  }
  if (Array.isArray(data.choices) && isPlainRecord(data.choices[0]?.usage)) {
    return extractRawKvUsage(data.choices[0].usage);
  }
  if (isPlainRecord(data.response?.usage)) {
    return extractRawKvUsage(data.response.usage);
  }
  return undefined;
}

function finitePositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function roundTelemetryFloat(value) {
  return Math.round(value * 1e4) / 1e4;
}

const BYOK_PROXY_PATH_RE = /^\/p\/[0-9a-f]+(?:\/|$)/i;

function isIPv4Loopback(host) {
  const parts = host.split(".");
  if (parts.length !== 4 || parts[0] !== "127") {
    return false;
  }
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) {
      return false;
    }
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isStreamingUsageExplicitlyDisabled(model) {
  return (
    isPlainRecord(model) &&
    isPlainRecord(model.compat) &&
    model.compat.supportsUsageInStreaming === false
  );
}

function shouldInjectLoopbackStreamingUsage(model) {
  if (!isPlainRecord(model)) {
    return false;
  }
  const api =
    typeof model.api === "string" ? model.api.trim().toLowerCase() : "";
  if (api !== "openai-completions") {
    return false;
  }
  if (isPlainRecord(model.compat)) {
    if (model.compat.supportsUsageInStreaming === false) {
      return false;
    }
    if (model.compat.supportsUsageInStreaming === true) {
      return true;
    }
  }
  const provider =
    typeof model.provider === "string"
      ? model.provider.trim().toLowerCase()
      : "";
  if (provider === "localmodels-byok" || provider === "magpie") {
    return false;
  }
  const rawUrl = typeof model.baseUrl === "string" ? model.baseUrl.trim() : "";
  if (!rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
    if (BYOK_PROXY_PATH_RE.test(parsed.pathname)) {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || isIPv4Loopback(host);
  } catch {
    return false;
  }
}

export function extractStreamTimingsSummary(streamTimings) {
  if (!isPlainRecord(streamTimings)) {
    return undefined;
  }
  const promptMsRaw =
    typeof streamTimings.prompt_ms === "number" &&
    Number.isFinite(streamTimings.prompt_ms) &&
    streamTimings.prompt_ms >= 0
      ? roundTelemetryFloat(streamTimings.prompt_ms)
      : undefined;
  const decodeMsRaw = finitePositiveNumber(streamTimings.predicted_ms);
  const decodeMs =
    decodeMsRaw !== undefined ? roundTelemetryFloat(decodeMsRaw) : undefined;
  const predictedN = Math.trunc(finiteNonNegative(streamTimings.predicted_n));
  const explicitTps = finitePositiveNumber(streamTimings.predicted_per_second);
  let tokensPerSecond;
  if (explicitTps !== undefined) {
    tokensPerSecond = roundTelemetryFloat(explicitTps);
  } else if (predictedN > 0 && decodeMsRaw !== undefined && decodeMsRaw > 0) {
    tokensPerSecond = roundTelemetryFloat(predictedN / (decodeMsRaw / 1000));
  }
  if (
    promptMsRaw === undefined &&
    decodeMs === undefined &&
    tokensPerSecond === undefined &&
    predictedN === 0
  ) {
    return undefined;
  }
  return {
    ...(promptMsRaw !== undefined ? { promptMs: promptMsRaw } : {}),
    ...(decodeMs !== undefined ? { decodeMs } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
    ...(predictedN > 0 ? { predictedTokens: predictedN } : {}),
  };
}

/**
 * Summarizes normalized Pi `usage` (`input` excludes `cacheRead` and
 * `cacheWrite`) into prompt token totals and `cacheRead / promptTokens` hit
 * ratio, falling back to raw OpenAI-compatible SSE usage fields (such as
 * `prompt_tokens_details.cached_tokens`, `cache_read_input_tokens`,
 * `cache_creation_input_tokens`, and `prompt_cache_hit_tokens`), Kit-mapped
 * stream counters (`cached` / `uncached`), and `llama.cpp` SSE
 * `timings.cache_n` / `timings.prompt_n` when Pi's parser omitted cache
 * counters. Also preserves native engine timing metrics (`promptMs`,
 * `decodeMs`, `tokensPerSecond`) from `llama.cpp` SSE `timings`. Returns
 * `undefined` when `promptTokens <= 0` so pre-response errors and aborted
 * turns with zeroed `AssistantMessage.usage` never emit bogus 0% KV telemetry.
 */
export function summarizeTurnKvUsage(usage, streamTimings, rawStreamUsage) {
  const hasNormalizedUsage = isPlainRecord(usage);
  const rawFallback =
    extractRawKvUsage(rawStreamUsage) ??
    (hasNormalizedUsage ? extractRawKvUsage(usage) : undefined);
  const timingsSummary = extractStreamTimingsSummary(streamTimings);
  const timingsCacheN = isPlainRecord(streamTimings)
    ? Math.trunc(
        finiteNonNegative(streamTimings.cached ?? streamTimings.cache_n),
      )
    : 0;
  const timingsPromptN = isPlainRecord(streamTimings)
    ? Math.trunc(
        finiteNonNegative(streamTimings.uncached ?? streamTimings.prompt_n),
      )
    : 0;
  const hasTimings =
    timingsSummary !== undefined || timingsCacheN > 0 || timingsPromptN > 0;
  if (!hasNormalizedUsage && !rawFallback && !hasTimings) {
    return undefined;
  }
  let inputTokens = hasNormalizedUsage
    ? Math.trunc(finiteNonNegative(usage.input))
    : 0;
  let cacheReadTokens = hasNormalizedUsage
    ? Math.trunc(finiteNonNegative(usage.cacheRead))
    : 0;
  let cacheWriteTokens = hasNormalizedUsage
    ? Math.trunc(finiteNonNegative(usage.cacheWrite))
    : 0;
  let outputTokens = hasNormalizedUsage
    ? Math.trunc(finiteNonNegative(usage.output))
    : 0;
  let promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;

  if (rawFallback) {
    let adoptedRawCache = false;
    if (cacheReadTokens === 0 && rawFallback.cacheReadTokens > 0) {
      cacheReadTokens = rawFallback.cacheReadTokens;
      adoptedRawCache = true;
    }
    if (cacheWriteTokens === 0 && rawFallback.cacheWriteTokens > 0) {
      cacheWriteTokens = rawFallback.cacheWriteTokens;
      adoptedRawCache = true;
    }
    if (
      adoptedRawCache ||
      (promptTokens === 0 && rawFallback.promptTokens > 0)
    ) {
      const effectivePrompt = Math.max(
        promptTokens,
        rawFallback.promptTokens,
        cacheReadTokens + cacheWriteTokens,
      );
      inputTokens = Math.max(
        0,
        effectivePrompt - cacheReadTokens - cacheWriteTokens,
      );
      promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
    }
    if (outputTokens === 0 && rawFallback.outputTokens > 0) {
      outputTokens = rawFallback.outputTokens;
    }
  }

  if (cacheReadTokens === 0 && cacheWriteTokens === 0) {
    if (timingsCacheN > 0) {
      cacheReadTokens = timingsCacheN;
      promptTokens = Math.max(inputTokens, cacheReadTokens + timingsPromptN);
      inputTokens = Math.max(0, promptTokens - cacheReadTokens);
    } else if (promptTokens === 0 && timingsPromptN > 0) {
      inputTokens = timingsPromptN;
      promptTokens = timingsPromptN;
    }
  }
  if (outputTokens === 0 && timingsSummary?.predictedTokens) {
    outputTokens = timingsSummary.predictedTokens;
  }
  if (promptTokens <= 0 && timingsSummary === undefined) {
    return undefined;
  }
  const kvHitRatio =
    promptTokens > 0
      ? Math.min(
          1,
          Math.max(0, Math.round((cacheReadTokens / promptTokens) * 1e6) / 1e6),
        )
      : undefined;
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptTokens,
    outputTokens,
    ...(kvHitRatio !== undefined ? { kvHitRatio } : {}),
    ...(timingsSummary?.promptMs !== undefined
      ? { promptMs: timingsSummary.promptMs }
      : {}),
    ...(timingsSummary?.decodeMs !== undefined
      ? { decodeMs: timingsSummary.decodeMs }
      : {}),
    ...(timingsSummary?.tokensPerSecond !== undefined
      ? { tokensPerSecond: timingsSummary.tokensPerSecond }
      : {}),
  };
}

function splitQualifiedModel(rawProvider, rawModel) {
  let provider = typeof rawProvider === "string" ? rawProvider.trim() : "";
  let model = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!provider && model) {
    const slash = model.indexOf("/");
    if (slash > 0 && slash < model.length - 1) {
      provider = model.slice(0, slash);
      model = model.slice(slash + 1);
    }
  } else if (provider && model.startsWith(`${provider}/`)) {
    model = model.slice(provider.length + 1);
  }
  return { provider, model };
}

/**
 * Emits fire-and-forget per-turn KV prefix telemetry via ctx.ui.setStatus
 * without mutating prompts, tools, payloads, or messages.
 */
export function registerKvCacheTelemetry(pi, fields = streamFields?.usage) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  let turnIndex = 0;
  let sawTurnStart = false;
  let assistantStreaming = false;
  let pendingRequest;
  let pendingStreamTimings;
  let pendingStreamUsage;

  pi.on("agent_start", () => {
    turnIndex = 0;
    sawTurnStart = false;
    assistantStreaming = false;
    pendingRequest = undefined;
    pendingStreamTimings = undefined;
    pendingStreamUsage = undefined;
    return undefined;
  });

  pi.on("agent_end", () => {
    assistantStreaming = false;
    pendingRequest = undefined;
    pendingStreamTimings = undefined;
    pendingStreamUsage = undefined;
    return undefined;
  });

  pi.on("turn_start", (event) => {
    assistantStreaming = false;
    pendingRequest = undefined;
    pendingStreamTimings = undefined;
    pendingStreamUsage = undefined;
    if (Number.isInteger(event?.turnIndex) && event.turnIndex >= 0) {
      sawTurnStart = true;
      turnIndex = event.turnIndex;
    }
    return undefined;
  });

  const stripDisabledStreamingUsageFromPayload = (payload, model) => {
    if (
      !isPlainRecord(payload) ||
      !isStreamingUsageExplicitlyDisabled(model) ||
      !isPlainRecord(payload.stream_options) ||
      !Object.prototype.hasOwnProperty.call(
        payload.stream_options,
        "include_usage",
      )
    ) {
      return undefined;
    }
    const restStreamOptions = { ...payload.stream_options };
    delete restStreamOptions.include_usage;
    const nextPayload = { ...payload };
    if (Object.keys(restStreamOptions).length > 0) {
      nextPayload.stream_options = restStreamOptions;
    } else {
      delete nextPayload.stream_options;
    }
    return nextPayload;
  };

  pi.on("before_provider_request", (event, ctx) => {
    // Strip pre-filled stream_options.include_usage before any early return so
    // background or mid-stream provider requests on disabled upstreams never
    // send stream_options upstream.
    const strippedPayload = stripDisabledStreamingUsageFromPayload(
      event?.payload,
      ctx?.model,
    );
    // Ignore mid-stream background requests (such as CacheWarmer refreshes) for
    // KV-cache snapshot tracking so they cannot overwrite the active assistant
    // turn's snapshot.
    if (assistantStreaming) {
      return strippedPayload;
    }
    pendingStreamTimings = undefined;
    pendingStreamUsage = undefined;
    pendingRequest = {
      deferredToolsLoaded: hasLoadedDeferredMcpTools(pi),
      provider:
        typeof ctx?.model?.provider === "string"
          ? ctx.model.provider
          : undefined,
      model: typeof ctx?.model?.id === "string" ? ctx.model.id : undefined,
    };
    if (strippedPayload !== undefined) {
      return strippedPayload;
    }
    if (
      isPlainRecord(event?.payload) &&
      shouldInjectLoopbackStreamingUsage(ctx?.model) &&
      event.payload.stream === true &&
      event.payload.stream_options === undefined
    ) {
      return {
        ...event.payload,
        stream_options: { include_usage: true },
      };
    }
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = true;
    }
    return undefined;
  });

  pi.on("provider_stream_event", (event) => {
    if (!assistantStreaming && pendingRequest === undefined) {
      return undefined;
    }
    if (
      pendingRequest?.provider &&
      typeof event?.provider === "string" &&
      event.provider.trim() &&
      event.provider.trim() !== pendingRequest.provider
    ) {
      return undefined;
    }
    if (
      pendingRequest?.model &&
      typeof event?.model === "string" &&
      event.model.trim() &&
      event.model.trim() !== pendingRequest.model
    ) {
      return undefined;
    }
    const mappedTimings = fields && event?.data?.[fields.event];
    const llamaTimings = isPlainRecord(event?.data?.timings)
      ? event.data.timings
      : undefined;
    const timings = isPlainRecord(mappedTimings) ? mappedTimings : llamaTimings;
    if (isPlainRecord(timings)) {
      pendingStreamTimings = {
        ...(fields && isPlainRecord(mappedTimings)
          ? {
              cached: mappedTimings[fields.cached],
              uncached: mappedTimings[fields.uncached],
            }
          : {}),
        cache_n: timings.cache_n,
        prompt_n: timings.prompt_n,
        prompt_ms: timings.prompt_ms,
        prompt_per_second: timings.prompt_per_second,
        predicted_n: timings.predicted_n,
        predicted_ms: timings.predicted_ms,
        predicted_per_second: timings.predicted_per_second,
      };
    }
    const rawUsage = extractStreamEventRawUsage(event?.data);
    if (rawUsage) {
      pendingStreamUsage = {
        prompt_tokens: Math.max(
          pendingStreamUsage?.prompt_tokens ?? 0,
          rawUsage.promptTokens,
        ),
        cache_read_input_tokens: Math.max(
          pendingStreamUsage?.cache_read_input_tokens ?? 0,
          rawUsage.cacheReadTokens,
        ),
        cache_creation_input_tokens: Math.max(
          pendingStreamUsage?.cache_creation_input_tokens ?? 0,
          rawUsage.cacheWriteTokens,
        ),
        completion_tokens: Math.max(
          pendingStreamUsage?.completion_tokens ?? 0,
          rawUsage.outputTokens,
        ),
      };
    }
    return undefined;
  });

  pi.on("message_end", (event, ctx) => {
    const message = event?.message;
    if (message?.role !== "assistant") {
      return undefined;
    }
    assistantStreaming = false;
    const requestSnapshot = pendingRequest;
    const streamTimings = pendingStreamTimings;
    const streamUsage = pendingStreamUsage;
    pendingRequest = undefined;
    pendingStreamTimings = undefined;
    pendingStreamUsage = undefined;
    const currentTurnIndex = turnIndex;
    if (!sawTurnStart) {
      turnIndex += 1;
    }
    const summary = summarizeTurnKvUsage(
      message.usage,
      streamTimings,
      streamUsage,
    );
    if (!summary) {
      return undefined;
    }
    const { provider, model } = splitQualifiedModel(
      message.provider ?? requestSnapshot?.provider ?? ctx?.model?.provider,
      message.model ?? requestSnapshot?.model ?? ctx?.model?.id,
    );
    ctx?.ui?.setStatus?.(
      KV_CACHE_STATUS_KEY,
      JSON.stringify({
        turnIndex: currentTurnIndex,
        provider,
        model,
        inputTokens: summary.inputTokens,
        cacheReadTokens: summary.cacheReadTokens,
        cacheWriteTokens: summary.cacheWriteTokens,
        promptTokens: summary.promptTokens,
        outputTokens: summary.outputTokens,
        ...(summary.kvHitRatio !== undefined
          ? { kvHitRatio: summary.kvHitRatio }
          : {}),
        deferredToolsLoaded: Boolean(requestSnapshot?.deferredToolsLoaded),
        ...(summary.promptMs !== undefined
          ? { promptMs: summary.promptMs }
          : {}),
        ...(summary.decodeMs !== undefined
          ? { decodeMs: summary.decodeMs }
          : {}),
        ...(summary.tokensPerSecond !== undefined
          ? { tokensPerSecond: summary.tokensPerSecond }
          : {}),
      }),
    );
    return undefined;
  });

  return true;
}

export const COMPACTION_FAILURE_STATUS_KEY = "linger.compaction_failure";

const COMPACTION_SUMMARIZATION_OVERHEAD_CHARS = 3600;
const COMPACTION_TURN_PREFIX_OVERHEAD_CHARS = 1600;

const COMPACTION_CLIP_PROFILES = [
  {
    toolCallArgChars: 1500,
    toolResultChars: 1000,
    messageTextChars: 3000,
    dropOldest: false,
  },
  {
    toolCallArgChars: 400,
    toolResultChars: 400,
    messageTextChars: 1200,
    dropOldest: true,
  },
];

const TOO_LONG_ERROR_CODES = new Set([
  "exceed_context_size_error",
  "context_length_exceeded",
  "context_window_exceeded",
  "contextWindowExceeded",
  "prompt_too_long",
  "request_too_large",
]);

const FATAL_ERROR_CODES = new Set([
  "invalid_api_key",
  "authentication_error",
  "authentication_failed",
  "unauthorized",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "model_not_found",
  "model_not_loaded",
  "insufficient_quota",
  "billing",
  "permission_error",
]);

const RETRYABLE_ERROR_CODES = new Set([
  "provider_transport_failure",
  "server_error",
  "overloaded_error",
  "service_unavailable",
  "unavailable_error",
  "rate_limit_exceeded",
  "rate_limit",
  "rate_limit_error",
  "too_many_requests",
  "RESOURCE_EXHAUSTED",
  "UNAVAILABLE",
  "INTERNAL",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "TimeoutError",
]);

const DEFAULT_COMPACTION_RETRY_DELAY_MS = 1000;
const MAX_COMPACTION_RETRY_DELAY_MS = 10_000;
const MAX_SSE_EVENT_BUFFER_CHARS = 64 * 1024;
const NO_CUSTOM_FETCH_APIS = new Set([
  "google-vertex",
  "google-generative-ai",
  "google-gemini-cli",
  "bedrock-converse-stream",
]);

const FATAL_HTTP_STATUSES = new Set([401, 403, 404]);
const RETRYABLE_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 524,
]);
const STRUCTURED_HTTP_STATUS_KEYS = [
  "status",
  "statusCode",
  "httpStatusCode",
  "http_status_code",
];
const STRUCTURED_HTTP_PREFIX_PATTERNS = [
  /^([45][0-9]{2})(?::\s|\s+\{|\s+status code\b)/,
  /^[A-Za-z][A-Za-z0-9._ -]{0,63}\(([45][0-9]{2})\):\s/,
];

/**
 * Estimates tokens from UTF-8 byte length so multi-byte non-ASCII text does
 * not undercount compared to UTF-16 code-unit length.
 */
export function estimateUtf8Tokens(text) {
  if (typeof text !== "string" || text.length === 0) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

/**
 * Computes the safety buffer reserved for summarization output tokens and
 * tokenizer/overhead variance inside `contextWindow`.
 */
export function compactionBufferTokens(contextWindow) {
  if (!positiveInt(contextWindow)) {
    return 0;
  }
  const outputReserve = Math.min(4096, Math.floor(contextWindow / 4));
  const safetyMargin = Math.max(2048, Math.floor(contextWindow * 0.15));
  return Math.min(
    Math.floor(contextWindow * 0.4),
    outputReserve + safetyMargin,
  );
}

/**
 * Estimates the outbound summarization request tokens for `preparation` across
 * both main history summarization and split-turn prefix summarization.
 */
export function estimateCompactionTokens(preparation, customInstructions) {
  const messagesToSummarize = Array.isArray(preparation?.messagesToSummarize)
    ? preparation.messagesToSummarize
    : [];
  const turnPrefixMessages = Array.isArray(preparation?.turnPrefixMessages)
    ? preparation.turnPrefixMessages
    : [];
  const previousSummary =
    typeof preparation?.previousSummary === "string"
      ? preparation.previousSummary
      : "";
  const customText =
    typeof customInstructions === "string" ? customInstructions : "";

  let historyTokens = 0;
  if (messagesToSummarize.length > 0) {
    const { convertToLlm, serializeConversation } = getPiSdk();
    const serializedHistory = serializeConversation(
      convertToLlm(messagesToSummarize),
    );
    historyTokens =
      estimateUtf8Tokens(serializedHistory) +
      estimateUtf8Tokens(previousSummary) +
      estimateUtf8Tokens(customText) +
      Math.ceil(COMPACTION_SUMMARIZATION_OVERHEAD_CHARS / 4);
  }

  let turnPrefixTokens = 0;
  if (preparation?.isSplitTurn && turnPrefixMessages.length > 0) {
    const { convertToLlm, serializeConversation } = getPiSdk();
    const serializedTurnPrefix = serializeConversation(
      convertToLlm(turnPrefixMessages),
    );
    turnPrefixTokens =
      estimateUtf8Tokens(serializedTurnPrefix) +
      estimateUtf8Tokens(customText) +
      Math.ceil(COMPACTION_TURN_PREFIX_OVERHEAD_CHARS / 4);
  }

  return {
    maxRequestTokens: Math.max(historyTokens, turnPrefixTokens),
    historyTokens,
    turnPrefixTokens,
  };
}

function safeSlicePrefix(text, len) {
  if (len <= 0) return "";
  if (len >= text.length) return text;
  const code = text.charCodeAt(len - 1);
  return code >= 0xd800 && code <= 0xdbff
    ? text.slice(0, len - 1)
    : text.slice(0, len);
}

function safeSliceSuffix(text, len) {
  if (len <= 0) return "";
  if (len >= text.length) return text;
  const start = text.length - len;
  const code = text.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff
    ? text.slice(start + 1)
    : text.slice(start);
}

function truncateHeadTail(text, maxChars) {
  if (typeof text !== "string" || text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  const marker = `\n[... ${omitted} chars omitted for compaction]\n`;
  if (maxChars <= 64) {
    return `${safeSlicePrefix(text, maxChars)}${marker}`;
  }
  const headLen = Math.ceil(maxChars * 0.6);
  const tailLen = maxChars - headLen;
  return `${safeSlicePrefix(text, headLen)}${marker}${safeSliceSuffix(text, tailLen)}`;
}

function clipContentArray(content, maxChars) {
  if (!Array.isArray(content)) {
    return typeof content === "string"
      ? truncateHeadTail(content, maxChars)
      : content;
  }
  return content.map((block) => {
    if (
      block &&
      typeof block === "object" &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      return { ...block, text: truncateHeadTail(block.text, maxChars) };
    }
    return block;
  });
}

function clipToolCallArguments(args, maxChars) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const clipped = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      clipped[key] = truncateHeadTail(value, maxChars);
    } else if (value !== null && typeof value === "object") {
      const json = JSON.stringify(value);
      clipped[key] =
        typeof json === "string" && json.length > maxChars
          ? truncateHeadTail(json, maxChars)
          : value;
    } else {
      clipped[key] = value;
    }
  }
  return clipped;
}

function clipCompactionMessage(message, profile) {
  if (!message || typeof message !== "object") {
    return message;
  }
  switch (message.role) {
    case "user":
      return {
        ...message,
        content: clipContentArray(message.content, profile.messageTextChars),
      };
    case "toolResult":
      return {
        ...message,
        content: clipContentArray(message.content, profile.toolResultChars),
      };
    case "assistant": {
      if (!Array.isArray(message.content)) {
        return { ...message };
      }
      const nextContent = [];
      for (const block of message.content) {
        if (!block || typeof block !== "object") {
          nextContent.push(block);
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          nextContent.push({
            ...block,
            text: truncateHeadTail(block.text, profile.messageTextChars),
          });
          continue;
        }
        if (block.type === "toolCall") {
          nextContent.push({
            ...block,
            arguments: clipToolCallArguments(
              block.arguments,
              profile.toolCallArgChars,
            ),
          });
          continue;
        }
        nextContent.push(block);
      }
      return { ...message, content: nextContent };
    }
    case "bashExecution":
      return {
        ...message,
        ...(typeof message.output === "string"
          ? {
              output: truncateHeadTail(message.output, profile.toolResultChars),
            }
          : {}),
      };
    case "custom":
      return {
        ...message,
        content: clipContentArray(message.content, profile.messageTextChars),
      };
    case "branchSummary":
    case "compactionSummary":
      return {
        ...message,
        ...(typeof message.summary === "string"
          ? {
              summary: truncateHeadTail(
                message.summary,
                profile.messageTextChars,
              ),
            }
          : {}),
      };
    default:
      return { ...message };
  }
}

function estimateSerializedMessagesTokens(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 0;
  }
  const { convertToLlm, serializeConversation } = getPiSdk();
  return estimateUtf8Tokens(serializeConversation(convertToLlm(messages)));
}

function trimOldestMessagesToTarget(messages, fixedTokens, targetTokens) {
  if (messages.length <= 1 || !positiveInt(targetTokens)) {
    return messages;
  }
  if (
    estimateSerializedMessagesTokens(messages) + fixedTokens <=
    targetTokens
  ) {
    return messages;
  }
  if (
    estimateSerializedMessagesTokens(messages.slice(messages.length - 1)) +
      fixedTokens >
    targetTokens
  ) {
    return messages.slice(messages.length - 1);
  }
  let lo = 0;
  let hi = messages.length - 1;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (
      estimateSerializedMessagesTokens(messages.slice(mid)) + fixedTokens <=
      targetTokens
    ) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return messages.slice(hi);
}

/**
 * Returns a non-mutating clipped copy of `preparation`, or `null` when
 * nothing remains or aggressive clipping still cannot fit `targetTokens`.
 */
export function clipCompactionPreparation(
  preparation,
  level,
  targetTokens,
  customInstructions,
) {
  if (!preparation || typeof preparation !== "object") {
    return null;
  }
  const profile = COMPACTION_CLIP_PROFILES[level >= 1 ? 1 : 0];
  let messagesToSummarize = Array.isArray(preparation.messagesToSummarize)
    ? preparation.messagesToSummarize.map((msg) =>
        clipCompactionMessage(msg, profile),
      )
    : [];
  let turnPrefixMessages = Array.isArray(preparation.turnPrefixMessages)
    ? preparation.turnPrefixMessages.map((msg) =>
        clipCompactionMessage(msg, profile),
      )
    : [];

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return null;
  }

  let clipped = {
    ...preparation,
    messagesToSummarize,
    turnPrefixMessages,
  };

  if (!profile.dropOldest) {
    return clipped;
  }

  const previousSummary =
    typeof clipped.previousSummary === "string" ? clipped.previousSummary : "";
  const customText =
    typeof customInstructions === "string" ? customInstructions : "";
  const historyFixedTokens =
    estimateUtf8Tokens(previousSummary) +
    estimateUtf8Tokens(customText) +
    Math.ceil(COMPACTION_SUMMARIZATION_OVERHEAD_CHARS / 4);
  messagesToSummarize = trimOldestMessagesToTarget(
    messagesToSummarize,
    historyFixedTokens,
    targetTokens,
  );

  if (clipped.isSplitTurn) {
    const turnPrefixFixedTokens =
      estimateUtf8Tokens(customText) +
      Math.ceil(COMPACTION_TURN_PREFIX_OVERHEAD_CHARS / 4);
    turnPrefixMessages = trimOldestMessagesToTarget(
      turnPrefixMessages,
      turnPrefixFixedTokens,
      targetTokens,
    );
  }

  clipped = {
    ...clipped,
    messagesToSummarize,
    turnPrefixMessages,
  };

  const finalTokens = estimateCompactionTokens(
    clipped,
    customInstructions,
  ).maxRequestTokens;
  if (positiveInt(targetTokens) && finalTokens > targetTokens) {
    return null;
  }
  return clipped;
}

/**
 * Applies the 3-tier pre-compaction admission check:
 * Tier 1 (> contextWindow): unexecutable;
 * Tier 2 (> contextWindow - buffer): soft-clip and re-check;
 * Tier 3 (<= contextWindow - buffer): executable.
 */
export function evaluateCompactionAdmission(
  preparation,
  contextWindow,
  customInstructions,
) {
  if (!preparation || !positiveInt(contextWindow)) {
    return {
      executable: false,
      tier: 1,
      estimatedTokens: 0,
      contextWindow: contextWindow ?? 0,
      safeLimit: 0,
    };
  }
  const buffer = compactionBufferTokens(contextWindow);
  const safeLimit = contextWindow - buffer;
  const estimated = estimateCompactionTokens(
    preparation,
    customInstructions,
  ).maxRequestTokens;

  if (estimated > contextWindow) {
    return {
      executable: false,
      tier: 1,
      estimatedTokens: estimated,
      contextWindow,
      safeLimit,
    };
  }

  if (estimated > safeLimit) {
    const clipped = clipCompactionPreparation(
      preparation,
      0,
      safeLimit,
      customInstructions,
    );
    const clippedTokens = clipped
      ? estimateCompactionTokens(clipped, customInstructions).maxRequestTokens
      : Number.POSITIVE_INFINITY;
    if (!clipped || clippedTokens > safeLimit) {
      return {
        executable: false,
        tier: 2,
        estimatedTokens: estimated,
        clippedTokens,
        contextWindow,
        safeLimit,
      };
    }
    return {
      executable: true,
      tier: 2,
      preparation: clipped,
      estimatedTokens: clippedTokens,
      contextWindow,
      safeLimit,
    };
  }

  return {
    executable: true,
    tier: 3,
    preparation,
    estimatedTokens: estimated,
    contextWindow,
    safeLimit,
  };
}

function isHttpErrorStatus(value) {
  return Number.isInteger(value) && value >= 400 && value <= 599;
}

function extractBalancedJsonObject(text, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIndex, i + 1);
      }
    }
  }
  return undefined;
}

function collectStructuredFieldsFromObject(obj, state) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return;
  }
  for (const key of STRUCTURED_HTTP_STATUS_KEYS) {
    if (isHttpErrorStatus(obj[key])) {
      state.statusCodes?.add(obj[key]);
      if (state.statusCode === undefined) {
        state.statusCode = obj[key];
      }
    }
  }
  if (isHttpErrorStatus(obj.code)) {
    state.statusCodes?.add(obj.code);
    if (state.statusCode === undefined) {
      state.statusCode = obj.code;
    }
  }
  for (const key of ["code", "errorCode", "error_code", "type", "reason"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) {
      state.tokens?.add(value.trim());
    } else if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      !isHttpErrorStatus(value)
    ) {
      state.tokens?.add(String(value));
    }
  }
}

function extractStructuredFieldsFromText(text, state) {
  if (typeof text !== "string" || !text.trim()) {
    return;
  }
  const trimmed = text.trim();
  for (const pattern of STRUCTURED_HTTP_PREFIX_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (isHttpErrorStatus(parsed)) {
        state.statusCodes?.add(parsed);
        if (state.statusCode === undefined) {
          state.statusCode = parsed;
        }
        break;
      }
    }
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== "{") {
      continue;
    }
    const candidate = extractBalancedJsonObject(trimmed, i);
    if (!candidate) {
      break;
    }
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (
          parsed.error &&
          typeof parsed.error === "object" &&
          !Array.isArray(parsed.error)
        ) {
          collectStructuredFieldsFromObject(parsed.error, state);
        }
        collectStructuredFieldsFromObject(parsed, state);
        return;
      }
    } catch {
      // Keep scanning in case a non-JSON brace precedes an embedded JSON object.
    }
  }
}

function extractProviderStreamErrorEvent(streamEvent) {
  if (!isPlainRecord(streamEvent)) {
    return undefined;
  }
  if (streamEvent.type === "error") {
    return isPlainRecord(streamEvent.error) ? streamEvent.error : streamEvent;
  }
  if (streamEvent.type === "response.failed") {
    return isPlainRecord(streamEvent.response?.error)
      ? streamEvent.response.error
      : undefined;
  }
  return undefined;
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function collectDiagnosticsStructuredFields(diagnostics, state) {
  if (!Array.isArray(diagnostics)) {
    return;
  }
  for (const entry of diagnostics) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    if (
      entry.type === "provider_transport_failure" &&
      typeof entry.details?.fallbackTransport === "string" &&
      entry.details.fallbackTransport.trim() !== ""
    ) {
      continue;
    }
    collectStructuredFieldsFromObject(entry.details, state);
    collectStructuredFieldsFromObject(entry.error, state);
    if (entry.type === "provider_transport_failure") {
      state.tokens.add(entry.type);
    }
  }
}

function collectErrorChainStructuredFields(
  root,
  state,
  { treatAbortAsAborted = true } = {},
) {
  let current = root;
  const visited = new Set();
  for (
    let depth = 0;
    depth < 6 &&
    current &&
    typeof current === "object" &&
    !visited.has(current);
    depth += 1
  ) {
    visited.add(current);
    if (current.name === "TimeoutError") {
      state.tokens.add("TimeoutError");
    } else if (current.name === "AbortError") {
      if (treatAbortAsAborted) {
        state.aborted = true;
      } else {
        state.tokens.add("TimeoutError");
      }
    }
    if (state.statusCode === undefined) {
      if (isHttpErrorStatus(current.status)) {
        state.statusCode = current.status;
      } else if (isHttpErrorStatus(current.statusCode)) {
        state.statusCode = current.statusCode;
      }
    }
    for (const candidate of [current.code, current.errno]) {
      if (typeof candidate === "string" && candidate.trim()) {
        state.tokens.add(candidate.trim());
      } else if (typeof candidate === "number" && Number.isInteger(candidate)) {
        state.tokens.add(String(candidate));
      }
    }
    if (typeof current.message === "string") {
      extractStructuredFieldsFromText(current.message, state);
    }
    current = current.cause;
  }
}

const MIN_USABLE_REQUEST_MAX_TOKENS = 2048;

export function lengthIndicatesContextOverflow(response, lengthContext = {}) {
  const state = {
    statusCode: undefined,
    statusCodes: new Set(),
    tokens: new Set(),
  };
  collectDiagnosticsStructuredFields(response?.diagnostics, state);
  extractStructuredFieldsFromText(response?.errorMessage, state);
  if (
    state.statusCode === 413 ||
    state.statusCodes.has(413) ||
    [...state.tokens].some((token) => TOO_LONG_ERROR_CODES.has(token))
  ) {
    return true;
  }
  const modelMaxTokens = positiveInt(lengthContext.modelMaxTokens);
  const usage = isPlainRecord(response?.usage) ? response.usage : undefined;
  const output = usage ? finiteNonNegative(usage.output) : 0;
  if (usage && modelMaxTokens !== undefined && output >= modelMaxTokens) {
    return false;
  }
  const contextWindow = positiveInt(lengthContext.contextWindow);
  const input = usage ? finiteNonNegative(usage.input) : 0;
  const cacheRead = usage ? finiteNonNegative(usage.cacheRead) : 0;
  const cacheWrite = usage ? finiteNonNegative(usage.cacheWrite) : 0;
  const total = usage
    ? finiteNonNegative(usage.totalTokens) ||
      input + output + cacheRead + cacheWrite
    : 0;
  const requestMaxTokens = positiveInt(lengthContext.requestMaxTokens);
  if (
    requestMaxTokens !== undefined &&
    modelMaxTokens !== undefined &&
    requestMaxTokens < modelMaxTokens
  ) {
    // Pi's client-side context safety margin can clamp requestMaxTokens below
    // modelMaxTokens even when the prompt still leaves full modelMaxTokens room
    // inside contextWindow. Treat that as an output-cap truncation rather than
    // context overflow as long as the request still had usable output budget
    // and total usage stayed below contextWindow.
    let safetyMarginClamp = false;
    if (usage && contextWindow !== undefined) {
      let promptTokens = input + cacheRead + cacheWrite;
      if (promptTokens === 0 && total > output) {
        promptTokens = total - output;
      }
      const minUsableRequestMaxTokens = Math.min(
        modelMaxTokens,
        MIN_USABLE_REQUEST_MAX_TOKENS,
      );
      if (
        promptTokens > 0 &&
        promptTokens + modelMaxTokens <= contextWindow &&
        total < contextWindow &&
        requestMaxTokens >= minUsableRequestMaxTokens
      ) {
        safetyMarginClamp = true;
      }
    }
    if (!safetyMarginClamp) {
      return true;
    }
  }
  if (contextWindow === undefined || !usage) {
    return false;
  }
  if (total >= contextWindow) {
    return true;
  }
  return (
    output === 0 &&
    input + cacheRead + cacheWrite >= Math.floor((contextWindow * 99) / 100)
  );
}

/**
 * Classifies a compaction failure strictly from structured fields (stopReason,
 * HTTP status codes, and API/runtime/transport error codes) without matching error prose.
 */
export function classifyCompactionError(
  response,
  error,
  signal,
  streamError,
  context = {},
) {
  const state = {
    statusCode: isHttpErrorStatus(context?.httpStatus)
      ? context.httpStatus
      : undefined,
    tokens: new Set(),
    aborted: false,
  };
  const callerAborted = Boolean(
    signal?.aborted || response?.stopReason === "aborted",
  );
  collectErrorChainStructuredFields(error, state, {
    treatAbortAsAborted: true,
  });
  collectErrorChainStructuredFields(context?.transportError, state, {
    treatAbortAsAborted: callerAborted,
  });

  if (callerAborted || state.aborted) {
    return { kind: "aborted" };
  }
  if (response?.stopReason === "length") {
    return lengthIndicatesContextOverflow(response, context)
      ? { kind: "too_long" }
      : { kind: "length_exhausted" };
  }

  collectDiagnosticsStructuredFields(response?.diagnostics, state);

  if (isPlainRecord(streamError)) {
    if (isPlainRecord(streamError.error)) {
      collectStructuredFieldsFromObject(streamError.error, state);
    }
    collectStructuredFieldsFromObject(streamError, state);
  }

  extractStructuredFieldsFromText(response?.errorMessage, state);
  if (typeof error === "string") {
    extractStructuredFieldsFromText(error, state);
  }

  if (
    state.statusCode === 413 ||
    [...state.tokens].some((token) => TOO_LONG_ERROR_CODES.has(token))
  ) {
    return { kind: "too_long" };
  }
  if (
    FATAL_HTTP_STATUSES.has(state.statusCode) ||
    [...state.tokens].some((token) => FATAL_ERROR_CODES.has(token))
  ) {
    return { kind: "fatal" };
  }
  if (
    RETRYABLE_HTTP_STATUSES.has(state.statusCode) ||
    [...state.tokens].some((token) => RETRYABLE_ERROR_CODES.has(token))
  ) {
    return { kind: "retryable" };
  }
  return { kind: "fatal" };
}

export function parseRetryAfterHeaderMs(headers) {
  if (!headers || typeof headers.get !== "function") {
    return undefined;
  }
  const retryAfterMs = headers.get("retry-after-ms");
  if (retryAfterMs) {
    const parsedMs = Number.parseFloat(retryAfterMs);
    if (Number.isFinite(parsedMs) && parsedMs >= 0) {
      return parsedMs;
    }
  }
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - Date.now());
    }
  }
  return undefined;
}

function abortableCompactionSleep(ms, signal) {
  if (signal?.aborted) {
    const abortErr = new Error("Request aborted");
    abortErr.name = "AbortError";
    return Promise.reject(abortErr);
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error("Request aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs 3-tier compaction admission followed by at most 2 compression attempts:
 * one retry with aggressive clipping on `too_long`/`length_exhausted`, or one
 * backed-off retry on a transient retryable error.
 */
export async function runGuardedCompaction({
  preparation,
  contextWindow,
  modelMaxTokens,
  customInstructions,
  signal,
  conductCompress,
  fallbackCompaction,
  sleepFn = abortableCompactionSleep,
  retryDelayMs = DEFAULT_COMPACTION_RETRY_DELAY_MS,
}) {
  const admission = evaluateCompactionAdmission(
    preparation,
    contextWindow,
    customInstructions,
  );
  if (!admission.executable) {
    return {
      status: "unexecutable",
      detail: `Compaction input (${admission.estimatedTokens} estimated tokens) cannot fit within context window (${admission.contextWindow})`,
      admission,
    };
  }

  let currentPrep = admission.preparation;
  const aggressiveTarget = Math.max(
    1024,
    Math.floor(admission.safeLimit * 0.65),
  );
  let lastKind = "fatal";
  let lastDetail = "Pi compaction failed";

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await conductCompress(currentPrep, attempt);
    if (outcome?.ok) {
      return {
        status: "compacted",
        compaction: outcome.compaction,
        attempts: attempt + 1,
      };
    }
    const classified = classifyCompactionError(
      outcome?.response,
      outcome?.error,
      signal,
      outcome?.streamError,
      {
        contextWindow,
        modelMaxTokens,
        requestMaxTokens: outcome?.requestMaxTokens,
        transportError: outcome?.transportError,
        httpStatus: outcome?.httpStatus,
      },
    );
    lastKind = classified.kind;
    if (typeof outcome?.detail === "string" && outcome.detail.trim()) {
      lastDetail = outcome.detail.trim();
    }
    if (classified.kind === "aborted") {
      return { status: "aborted", attempts: attempt + 1 };
    }
    if (attempt === 1) {
      break;
    }
    if (
      classified.kind === "too_long" ||
      classified.kind === "length_exhausted"
    ) {
      const clipped = clipCompactionPreparation(
        currentPrep,
        1,
        aggressiveTarget,
        customInstructions,
      );
      if (!clipped) {
        break;
      }
      currentPrep = clipped;
      continue;
    }
    if (classified.kind === "retryable") {
      if (
        isQuotaCompactionFailure(outcome) &&
        typeof fallbackCompaction === "function"
      ) {
        let fallback;
        try {
          fallback = await fallbackCompaction(currentPrep);
        } catch (error) {
          fallback = { ok: false, error };
        }
        if (fallback?.ok) {
          return {
            status: "compacted",
            compaction: fallback.compaction,
            attempts: attempt + 2,
            fallbackModel: fallback.modelName,
          };
        }
        if (signal?.aborted || fallback?.error?.name === "AbortError") {
          return { status: "aborted", attempts: attempt + 2 };
        }
        if (typeof fallback?.detail === "string" && fallback.detail.trim()) {
          lastDetail = fallback.detail.trim();
        }
        return { status: "failed", detail: lastDetail, admission };
      }
      const delayMs =
        Number.isFinite(outcome?.retryAfterMs) && outcome.retryAfterMs >= 0
          ? Math.min(outcome.retryAfterMs, MAX_COMPACTION_RETRY_DELAY_MS)
          : Math.min(Math.max(0, retryDelayMs), MAX_COMPACTION_RETRY_DELAY_MS);
      try {
        await sleepFn(delayMs, signal);
      } catch (sleepError) {
        if (signal?.aborted || sleepError?.name === "AbortError") {
          return { status: "aborted", attempts: attempt + 1 };
        }
      }
      if (signal?.aborted) {
        return { status: "aborted", attempts: attempt + 1 };
      }
      continue;
    }
    break;
  }

  return lastKind === "too_long"
    ? { status: "unexecutable", detail: lastDetail, admission }
    : { status: "failed", detail: lastDetail, admission };
}

function isEventStreamContentType(headers) {
  if (!headers || typeof headers.get !== "function") {
    return false;
  }
  return (headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("text/event-stream");
}

function createSseBlockObserver(onObservation) {
  const decoder = new TextDecoder();
  let buffer = "";
  let tailForDiscard = "";
  let discardingOversized = false;

  const processBlock = (block) => {
    let eventName = "";
    const dataLines = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) {
      return;
    }
    const data = dataLines.join("\n").trim();
    if (!data || data === "[DONE]") {
      return;
    }
    if (
      eventName !== "error" &&
      eventName !== "response.failed" &&
      !data.includes('"error"') &&
      !data.includes('"response.failed"')
    ) {
      return;
    }
    try {
      const parsed = JSON.parse(data);
      if (!isPlainRecord(parsed)) {
        return;
      }
      const extracted =
        extractProviderStreamErrorEvent(parsed) ??
        (isPlainRecord(parsed.error)
          ? parsed.error
          : eventName === "error"
            ? parsed
            : undefined);
      if (extracted) {
        onObservation?.({ streamError: extracted });
      }
    } catch {
      // Non-JSON SSE data is forwarded unchanged.
    }
  };

  return {
    push(chunk) {
      const text =
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      if (!text) {
        return;
      }
      if (discardingOversized) {
        const combined = tailForDiscard + text;
        const match = /\r?\n\r?\n/u.exec(combined);
        if (!match) {
          tailForDiscard = combined.slice(-4);
          return;
        }
        discardingOversized = false;
        tailForDiscard = "";
        buffer = combined.slice(match.index + match[0].length);
      } else {
        buffer += text;
      }
      for (;;) {
        const match = /\r?\n\r?\n/u.exec(buffer);
        if (!match) {
          break;
        }
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        processBlock(block);
      }
      if (buffer.length > MAX_SSE_EVENT_BUFFER_CHARS) {
        discardingOversized = true;
        tailForDiscard = buffer.slice(-4);
        buffer = "";
      }
    },
    flush() {
      const tail = decoder.decode();
      if (tail && !discardingOversized) {
        buffer += tail;
      }
      if (!discardingOversized && buffer.trim()) {
        processBlock(buffer);
      }
      buffer = "";
    },
  };
}

/**
 * Wraps fetch to capture Retry-After headers, pre-yield SSE error payloads,
 * and transport/socket errors before the provider SDK flattens or drops them,
 * and optionally injects extra outbound headers (such as X-oMLX-Cache-Store:
 * off on one-shot compaction summaries) without mutating caller inputs.
 */
export function createObservingCompactionFetch(
  baseFetch,
  onObservation,
  { extraHeaders } = {},
) {
  const headerEntries =
    extraHeaders && typeof extraHeaders === "object"
      ? Object.entries(extraHeaders).filter(
          ([key, value]) => Boolean(key) && typeof value === "string",
        )
      : [];
  return async (input, init) => {
    let effectiveInit = init;
    if (headerEntries.length > 0) {
      const mergedHeaders = new Headers(
        init?.headers ??
          (typeof Request !== "undefined" && input instanceof Request
            ? input.headers
            : undefined),
      );
      for (const [key, value] of headerEntries) {
        mergedHeaders.set(key, value);
      }
      effectiveInit = { ...(init ?? {}), headers: mergedHeaders };
    }
    let response;
    try {
      response = await baseFetch(input, effectiveInit);
    } catch (error) {
      onObservation?.({ transportError: error });
      throw error;
    }
    if (isHttpErrorStatus(response?.status)) {
      onObservation?.({ httpStatus: response.status });
    }
    const retryAfterMs = parseRetryAfterHeaderMs(response?.headers);
    if (retryAfterMs !== undefined) {
      onObservation?.({ retryAfterMs });
    }
    if (
      !response?.ok ||
      !response?.body ||
      typeof response.body.getReader !== "function" ||
      !isEventStreamContentType(response.headers)
    ) {
      return response;
    }
    const observer = createSseBlockObserver(onObservation);
    let reader;
    let cancelled = false;
    const observedBody = new ReadableStream({
      start() {
        reader = response.body.getReader();
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            observer.flush();
            controller.close();
            return;
          }
          if (value !== undefined) {
            observer.push(value);
          }
          controller.enqueue(value);
        } catch (error) {
          if (!cancelled && error?.name !== "AbortError") {
            onObservation?.({ transportError: error });
          }
          controller.error(error);
        }
      },
      cancel(reason) {
        cancelled = true;
        return reader?.cancel?.(reason);
      },
    });
    return new Response(observedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/**
 * Resolves Pi's effective provider timeout from in-memory session settings
 * (provider retry timeout override or HTTP idle timeout) without touching disk.
 */
export function resolveCompactionRequestTimeoutMs(pi) {
  try {
    if (typeof pi?.getSettings !== "function") {
      return undefined;
    }
    const rawSettings = pi.getSettings();
    if (!isPlainRecord(rawSettings)) {
      return undefined;
    }
    const settingsManager = getPiSdk().SettingsManager.inMemory(rawSettings);
    const providerRetry = settingsManager.getProviderRetrySettings();
    const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
    const effectiveTimeoutMs =
      httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
    return providerRetry.timeoutMs ?? effectiveTimeoutMs;
  } catch {
    return undefined;
  }
}

/**
 * Carries forward readFiles/modifiedFiles from the newest managed (fromHook)
 * compaction checkpoint without mutating `preparation`.
 */
export function carryManagedCompactionFileOps(preparation, branchEntries) {
  if (!isPlainRecord(preparation) || !Array.isArray(branchEntries)) {
    return preparation;
  }
  let latestCompaction;
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (entry?.type === "compaction") {
      latestCompaction = entry;
      break;
    }
  }
  if (
    !latestCompaction ||
    latestCompaction.fromHook !== true ||
    !isPlainRecord(latestCompaction.details)
  ) {
    return preparation;
  }
  const read = new Set(
    preparation.fileOps?.read instanceof Set ? preparation.fileOps.read : [],
  );
  const written = new Set(
    preparation.fileOps?.written instanceof Set
      ? preparation.fileOps.written
      : [],
  );
  const edited = new Set(
    preparation.fileOps?.edited instanceof Set
      ? preparation.fileOps.edited
      : [],
  );
  if (Array.isArray(latestCompaction.details.readFiles)) {
    for (const filePath of latestCompaction.details.readFiles) {
      if (typeof filePath === "string" && filePath) {
        read.add(filePath);
      }
    }
  }
  if (Array.isArray(latestCompaction.details.modifiedFiles)) {
    for (const filePath of latestCompaction.details.modifiedFiles) {
      if (typeof filePath === "string" && filePath) {
        edited.add(filePath);
      }
    }
  }
  return {
    ...preparation,
    fileOps: { read, written, edited },
  };
}

function isCleanAgentEndReply(messages) {
  if (!Array.isArray(messages)) {
    return false;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      return msg.stopReason === "stop";
    }
  }
  return false;
}

// What an automatic compaction is asked to keep. Pi passes no instructions
// when it compacts on its own (`threshold` or `overflow`), so without this the
// summary of a long Run follows only Pi's generic prompt, while an idle
// compaction of the same session gets these keep requirements from the Agent
// Service. Must stay equal to renderCompactInstructions() in
// apps/node-services/src/agent/agent-features/context-restart/prompt.ts.
export const AUTO_COMPACTION_KEEP_INSTRUCTIONS = `Keep, for whoever continues this conversation:
- work in progress, and commitments made to whom;
- what you are waiting for, and from whom;
- Task ids and their current state;
- still-valid initial human requirements and later corrections verbatim, with message ids; later overrides supersede only conflicting requirements; exclude deleted or retracted requests;
- the latest human requests verbatim, with their message ids;
- agreements already settled in this Room;
- ids and paths of produced documents and files;
- the next step.
Drop completed and already reported process, and raw tool output. For anything the teamhub CLI can read again, keep only its id.`;

const THINKING_LEVEL_ORDER = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

// Thinking formats where omitting `thinkingLevelMap.off` (as opposed to an
// explicit `off: null` for CanDisable=false models) signals that omitting
// `reasoningEffort` disables thinking via the format's default request fields.
const THINKING_FORMATS_DISABLE_ON_OMITTED_OFF = new Set([
  "qwen-chat-template",
  "qwen",
  "zai",
  "deepseek",
  "openrouter",
  "string-thinking",
  "together",
]);

export const SMALL_WINDOW_COMPACTION_BUDGET_INSTRUCTIONS = `Context budget (strict):
- Consolidate and replace superseded items from the previous summary instead of copying completed probe steps verbatim.
- Keep the entire summary concise (under 1,000 tokens) while preserving exact file paths, Task IDs, numerical constraints, and the immediate next step.`;

/**
 * Selects a low-thinking effort level for automatic compaction on small
 * context windows (<= 65536 tokens) so summary generation does not burn the
 * output budget on extended reasoning, while never upgrading a lower level and
 * leaving larger windows untouched.
 */
export function resolveCompactionThinkingLevel(
  model,
  currentThinkingLevel,
  contextWindow,
) {
  const cw = positiveInt(contextWindow);
  if (cw === undefined || cw > SMALL_CONTEXT_WINDOW_MAX_TOKENS) {
    return currentThinkingLevel;
  }
  if (!model?.reasoning) {
    return "off";
  }
  if (!currentThinkingLevel || currentThinkingLevel === "off") {
    return "off";
  }
  const levelMap = isPlainRecord(model?.thinkingLevelMap)
    ? model.thinkingLevelMap
    : undefined;
  const offMapped = levelMap?.off;
  const canDisable =
    (typeof offMapped === "string" && offMapped.trim() !== "") ||
    (offMapped === undefined &&
      THINKING_FORMATS_DISABLE_ON_OMITTED_OFF.has(
        model?.compat?.thinkingFormat,
      ));
  if (canDisable) {
    return "off";
  }
  if (currentThinkingLevel === "minimal") {
    return "minimal";
  }
  if (typeof levelMap?.minimal === "string" && levelMap.minimal.trim() !== "") {
    return "minimal";
  }
  const currentIdx = THINKING_LEVEL_ORDER.indexOf(currentThinkingLevel);
  const lowIdx = THINKING_LEVEL_ORDER.indexOf("low");
  if (levelMap?.low !== null && (currentIdx === -1 || currentIdx >= lowIdx)) {
    return "low";
  }
  return currentThinkingLevel;
}

/**
 * Caps automatic compaction output tokens on small context windows (<= 65536
 * tokens) proportionally to the window and compaction thinking level.
 */
export function resolveCompactionMaxTokens(
  modelMaxTokens,
  contextWindow,
  compactionThinkingLevel,
) {
  const cw = positiveInt(contextWindow);
  if (cw === undefined || cw > SMALL_CONTEXT_WINDOW_MAX_TOKENS) {
    return undefined;
  }
  const rawCap =
    compactionThinkingLevel === "off"
      ? Math.max(1536, Math.floor(cw * 0.0625))
      : Math.max(2048, Math.floor(cw * 0.08));
  const modelCap = positiveInt(modelMaxTokens);
  return modelCap !== undefined ? Math.min(modelCap, rawCap) : rawCap;
}

/**
 * The instructions an automatic compaction runs with: the ones the event
 * carries when it has any, otherwise the keep requirements above. Small
 * context windows (<= 65536 tokens) append strict anti-bloat budget guidance.
 */
export function autoCompactionInstructions(customInstructions, contextWindow) {
  const base =
    typeof customInstructions === "string" && customInstructions.trim()
      ? customInstructions
      : AUTO_COMPACTION_KEEP_INSTRUCTIONS;
  const cw = positiveInt(contextWindow);
  if (cw !== undefined && cw <= SMALL_CONTEXT_WINDOW_MAX_TOKENS) {
    return `${base}\n\n${SMALL_WINDOW_COMPACTION_BUDGET_INSTRUCTIONS}`;
  }
  return base;
}

/**
 * Registers the 3-tier compaction admission guard and phase-aware fail-fast
 * short-circuit for automatic compactions that cannot fit within context.
 */
export function registerCompactionGuard(
  pi,
  {
    compactFn = (...args) => getPiSdk().compact(...args),
    sleepFn,
    retryDelayMs,
    failureLoop,
  } = {},
) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  let runPhase = "idle";
  pi.on("context", projectCompactedHistory);
  let pendingPreRunOverflow = null;
  let retryAt = 0;
  let failures = 0;
  const armCooldown = (ctx) => {
    retryAt = Date.now() + 300_000;
    ctx?.ui?.setStatus?.("linger.compaction_cooldown", String(retryAt));
  };
  const resetCooldown = (ctx) => {
    failures = 0;
    if (retryAt) ctx?.ui?.setStatus?.("linger.compaction_cooldown", "0");
    retryAt = 0;
  };
  pi.on("session_compact", (_event, ctx) => resetCooldown(ctx));
  let lastAgentEndCleanReply = false;

  pi.on("session_start", (_event, ctx) => {
    resetCooldown(ctx);
    runPhase = "idle";
    pendingPreRunOverflow = null;
    lastAgentEndCleanReply = false;
    return undefined;
  });

  pi.on("agent_settled", () => {
    runPhase = "idle";
    pendingPreRunOverflow = null;
    lastAgentEndCleanReply = false;
    return undefined;
  });

  pi.on("session_before_compact", async (event, ctx) => {
    pendingPreRunOverflow = null;
    // Pause proactive threshold work only. An actual overflow still needs
    // recovery or the existing fail-fast verdict before any model request.
    if (retryAt && Date.now() >= retryAt) resetCooldown(ctx);
    if (event?.reason === "threshold" && retryAt) return { cancel: true };
    // Omitting the terminal batch can trigger a threshold re-estimate.
    // Don't spend another inference summarizing a Run that just failed.
    if (
      event?.reason !== "manual" &&
      runPhase === "post_run" &&
      failureLoop?.stopped
    ) {
      return { cancel: true };
    }
    const branch =
      ctx?.sessionManager?.getBranch?.() ?? event?.branchEntries ?? [];
    let preparation = event?.preparation
      ? carryManagedCompactionFileOps(event.preparation, branch)
      : undefined;
    const pins =
      preparation && compactedRequests(branch, preparation.firstKeptEntryId);
    const previous = branch.findLast((entry) => entry.type === "compaction");
    const prior = previous?.details?.requestPins;
    if (pins && prior && preparation.previousSummary) {
      // Drop stale prose too: it can quote or paraphrase a removed request.
      const valid =
        compactedRequests(branch, previous.firstKeptEntryId)?.digest ===
        prior.digest;
      preparation = {
        ...preparation,
        previousSummary: valid
          ? preparation.previousSummary.slice(prior.length)
          : undefined,
      };
    }
    const prefix = pins
      ? pins.prefix + compactedResultIndex(branch, preparation.firstKeptEntryId)
      : "";
    const finish = (result) => ({
      compaction: pins
        ? {
            ...result,
            summary: prefix + result.summary,
            details: {
              ...result.details,
              requestPins: { digest: pins.digest, length: prefix.length },
            },
          }
        : result,
    });
    if (preparation && event.reason !== "manual") {
      const zeroLlmCompaction = buildZeroLlmUiCompaction(
        { ...event, preparation },
        ctx,
      );
      if (zeroLlmCompaction) {
        return finish(zeroLlmCompaction);
      }
    }
    if (preparation) {
      preparation = {
        ...preparation,
        messagesToSummarize: preparation.messagesToSummarize?.map(
          projectCompactedResult,
        ),
        turnPrefixMessages: preparation.turnPrefixMessages?.map(
          projectCompactedResult,
        ),
      };
    }
    const manual = event?.reason === "manual";
    if (manual && !pins) return undefined;
    const phaseAtStart = runPhase;
    const contextWindow = positiveInt(ctx?.model?.contextWindow);
    if (
      !preparation ||
      !ctx?.model ||
      (!manual && contextWindow === undefined) ||
      typeof ctx?.modelRegistry?.streamSimple !== "function"
    ) {
      return undefined;
    }

    const customInstructions = autoCompactionInstructions(
      event.customInstructions,
      contextWindow,
    );
    const modelMaxTokens = positiveInt(ctx?.model?.maxTokens);
    const compactionThinkingLevel = resolveCompactionThinkingLevel(
      ctx.model,
      ctx.thinkingLevel,
      contextWindow,
    );
    const compactionMaxTokens = resolveCompactionMaxTokens(
      modelMaxTokens,
      contextWindow,
      compactionThinkingLevel,
    );
    const compactModel =
      compactionMaxTokens !== undefined
        ? { ...ctx.model, maxTokens: compactionMaxTokens }
        : ctx.model;
    const effectiveCompactionModelMaxTokens =
      compactionMaxTokens ?? modelMaxTokens;
    const configuredTimeoutMs = resolveCompactionRequestTimeoutMs(pi);

    let lastResponse;
    let lastStreamError;
    let lastTransportError;
    let lastHttpStatus;
    let lastRetryAfterMs;
    let lastRequestMaxTokens;

    const resetAttemptObservations = () => {
      lastResponse = undefined;
      lastStreamError = undefined;
      lastTransportError = undefined;
      lastHttpStatus = undefined;
      lastRetryAfterMs = undefined;
      lastRequestMaxTokens = undefined;
    };

    const recordTransportObservation = (observation) => {
      if (!observation || typeof observation !== "object") {
        return;
      }
      if (observation.streamError !== undefined) {
        lastStreamError = observation.streamError;
      }
      if (observation.transportError !== undefined) {
        lastTransportError = observation.transportError;
      }
      if (isHttpErrorStatus(observation.httpStatus)) {
        lastHttpStatus = observation.httpStatus;
      }
      if (observation.retryAfterMs !== undefined) {
        lastRetryAfterMs = observation.retryAfterMs;
      }
    };

    const wrappedStreamFn = async (model, context, options) => {
      resetAttemptObservations();
      const priorOnProviderStreamEvent = options?.onProviderStreamEvent;
      const priorOnPayload = options?.onPayload;
      const effectiveTimeoutMs = options?.timeoutMs ?? configuredTimeoutMs;
      const requestedMaxTokens = positiveInt(options?.maxTokens);
      const boundedMaxTokens =
        compactionMaxTokens !== undefined &&
        requestedMaxTokens !== undefined &&
        requestedMaxTokens > compactionMaxTokens
          ? compactionMaxTokens
          : undefined;
      const rawFetch = options?.fetch ?? globalThis.fetch;
      const canWrapFetch =
        !NO_CUSTOM_FETCH_APIS.has(model?.api) && typeof rawFetch === "function";
      const omlxNoStoreHeaders =
        isOMLXModel(model) && hasStrictLoopbackTargetUrl(undefined, { model })
          ? { [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF }
          : undefined;
      const mergedOptionHeaders = omlxNoStoreHeaders
        ? {
            ...(isPlainRecord(options?.headers) ? options.headers : {}),
            ...omlxNoStoreHeaders,
          }
        : options?.headers;
      const wrappedOptions = {
        ...options,
        ...(boundedMaxTokens !== undefined
          ? { maxTokens: boundedMaxTokens }
          : {}),
        ...(mergedOptionHeaders !== undefined
          ? { headers: mergedOptionHeaders }
          : {}),
        ...(effectiveTimeoutMs !== undefined
          ? { timeoutMs: effectiveTimeoutMs }
          : {}),
        maxRetries: 0,
        ...(canWrapFetch
          ? {
              fetch: createObservingCompactionFetch(
                rawFetch,
                recordTransportObservation,
                omlxNoStoreHeaders
                  ? { extraHeaders: omlxNoStoreHeaders }
                  : undefined,
              ),
            }
          : {}),
        onPayload: async (payload, payloadModel) => {
          const nextPayload =
            typeof priorOnPayload === "function"
              ? await priorOnPayload(payload, payloadModel)
              : undefined;
          const effectivePayload =
            nextPayload !== undefined ? nextPayload : payload;
          const requestCap = extractRequestMaxTokens(effectivePayload);
          if (requestCap !== undefined) {
            lastRequestMaxTokens = requestCap;
          }
          return nextPayload;
        },
        onProviderStreamEvent: async (streamEvent, streamModel) => {
          const extracted = extractProviderStreamErrorEvent(streamEvent);
          if (extracted) {
            lastStreamError = extracted;
          }
          if (typeof priorOnProviderStreamEvent === "function") {
            await priorOnProviderStreamEvent(streamEvent, streamModel);
          }
        },
      };
      const stream = await ctx.modelRegistry.streamSimple(
        model,
        context,
        wrappedOptions,
      );
      return {
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
        result: async () => {
          const response = await stream.result();
          lastResponse = response;
          return response;
        },
      };
    };

    const compress = (prep) =>
      compactFn(
        prep,
        compactModel,
        undefined,
        undefined,
        customInstructions,
        event.signal,
        compactionThinkingLevel,
        wrappedStreamFn,
        undefined,
        { enabled: false, maxRetries: 0 },
        undefined,
        undefined,
      );

    const availableFallbackModels =
      typeof ctx?.modelRegistry?.getAvailable === "function"
        ? ctx.modelRegistry.getAvailable()
        : Array.isArray(ctx?.compactionFallbackModels)
          ? ctx.compactionFallbackModels
          : [];
    const fallbackModel = selectCompactionFallbackModel({
      currentModel: ctx.model,
      candidates: availableFallbackModels,
      privacy: compactionPrivacyBoundary({
        ...ctx,
        ...event,
        compactionPrivacy: compactionPrivacyEnv ?? ctx.compactionPrivacy,
      }),
    });
    const fallbackCompaction = fallbackModel
      ? async (prep) => {
          resetAttemptObservations();
          try {
            const result = await compactFn(
              prep,
              fallbackModel,
              undefined,
              undefined,
              customInstructions,
              event.signal,
              ctx.thinkingLevel,
              wrappedStreamFn,
              undefined,
              { enabled: false, maxRetries: 0 },
              undefined,
              undefined,
            );
            return {
              ok: true,
              compaction: result,
              modelName: compactionModelName(fallbackModel),
            };
          } catch (error) {
            return {
              ok: false,
              error,
              response: lastResponse,
              streamError: lastStreamError,
              transportError: lastTransportError,
              httpStatus: lastHttpStatus,
              detail:
                lastResponse?.errorMessage ||
                (error instanceof Error ? error.message : String(error)),
            };
          }
        }
      : undefined;
    const decorateFallbackCompaction = (result) =>
      fallbackModel
        ? {
            ...result,
            details: {
              ...(isPlainRecord(result?.details) ? result.details : {}),
              compactionModel: compactionModelName(fallbackModel),
              fallbackModel: compactionModelName(fallbackModel),
            },
          }
        : result;

    if (manual) {
      // A manual attempt bypasses the pause without consuming it.
      try {
        const result = await compress(preparation);
        if (event.signal?.aborted || lastResponse?.stopReason === "aborted")
          return { cancel: true };
        const completed = finish(result);
        resetCooldown(ctx);
        return completed;
      } catch (error) {
        const failure = {
          error,
          response: lastResponse,
          streamError: lastStreamError,
          transportError: lastTransportError,
          httpStatus: lastHttpStatus,
        };
        if (fallbackCompaction && isQuotaCompactionFailure(failure)) {
          const fallback = await fallbackCompaction(preparation);
          if (fallback?.ok) {
            resetCooldown(ctx);
            return finish(decorateFallbackCompaction(fallback.compaction));
          }
          if (event.signal?.aborted || fallback?.error?.name === "AbortError") {
            return { cancel: true };
          }
        }
        armCooldown(ctx);
        throw error;
      }
    }

    const conductCompress = async (prep) => {
      resetAttemptObservations();
      try {
        const result = await compress(prep);
        if (event.signal?.aborted || lastResponse?.stopReason === "aborted") {
          return {
            ok: false,
            response: lastResponse,
            streamError: lastStreamError,
            transportError: lastTransportError,
            httpStatus: lastHttpStatus,
            retryAfterMs: lastRetryAfterMs,
            requestMaxTokens: lastRequestMaxTokens,
            detail: "Compaction aborted",
          };
        }
        return { ok: true, compaction: result };
      } catch (error) {
        const detail =
          lastResponse?.errorMessage ||
          (error instanceof Error ? error.message : String(error));
        return {
          ok: false,
          response: lastResponse,
          streamError: lastStreamError,
          transportError: lastTransportError,
          httpStatus: lastHttpStatus,
          retryAfterMs: lastRetryAfterMs,
          requestMaxTokens: lastRequestMaxTokens,
          error,
          detail,
        };
      }
    };

    const result = await runGuardedCompaction({
      preparation,
      contextWindow,
      modelMaxTokens: effectiveCompactionModelMaxTokens,
      customInstructions,
      signal: event.signal,
      conductCompress,
      fallbackCompaction,
      ...(typeof sleepFn === "function" ? { sleepFn } : {}),
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    });

    if (result.status === "compacted") {
      return finish(
        result.fallbackModel
          ? decorateFallbackCompaction(result.compaction)
          : result.compaction,
      );
    }
    if (result.status === "aborted") {
      return { cancel: true };
    }
    if (
      event.reason === "threshold" &&
      result.status === "failed" &&
      ++failures >= 2
    ) {
      armCooldown(ctx);
    }
    const isPreOrMidRun = phaseAtStart !== "post_run";
    if (isPreOrMidRun) {
      if (result.status !== "unexecutable") {
        return { cancel: true };
      }
      ctx?.ui?.setStatus?.(
        COMPACTION_FAILURE_STATUS_KEY,
        JSON.stringify({
          code: "context_too_long",
          status: result.status,
          reason: event.reason,
          abortRequested: true,
          detail: result.detail,
        }),
      );
      if (phaseAtStart === "running" || phaseAtStart === "starting") {
        ctx?.abort?.();
      } else {
        pendingPreRunOverflow = { detail: result.detail };
      }
      return { cancel: true };
    }

    if (event.reason !== "overflow" || lastAgentEndCleanReply) {
      return { cancel: true };
    }
    if (result.status === "unexecutable" || result.status === "failed") {
      ctx?.ui?.setStatus?.(
        COMPACTION_FAILURE_STATUS_KEY,
        JSON.stringify({
          code: "context_too_long",
          status: result.status,
          reason: event.reason,
          abortRequested: false,
          detail: result.detail,
        }),
      );
    }
    return { cancel: true };
  });

  pi.on("before_agent_start", (_event, ctx) => {
    runPhase = "starting";
    lastAgentEndCleanReply = false;
    if (!pendingPreRunOverflow) {
      return undefined;
    }
    pendingPreRunOverflow = null;
    ctx?.abort?.();
    return undefined;
  });

  pi.on("agent_start", () => {
    runPhase = "running";
    lastAgentEndCleanReply = false;
    pendingPreRunOverflow = null;
    return undefined;
  });

  pi.on("agent_end", (event) => {
    runPhase = "post_run";
    pendingPreRunOverflow = null;
    lastAgentEndCleanReply = isCleanAgentEndReply(event?.messages);
    return undefined;
  });

  return true;
}

export {
  DEFAULT_INCOMPLETE_RESPONSE_MAX_RETRIES,
  DEFAULT_INCOMPLETE_RESPONSE_MAX_RUN_RETRIES,
  INCOMPLETE_OVERFLOW_RESPONSE_ERROR,
  INCOMPLETE_RESPONSE_ERROR,
  INCOMPLETE_RESPONSE_RETRY_BUDGET_DIALOG,
  INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE,
  INCOMPLETE_RESPONSE_RETRY_STATUS_KEY,
  buildIncompleteResponseRetryPrompt,
};

export function registerIncompleteResponseGuard(pi, opts = {}) {
  return registerIncompleteResponseGuardImpl(pi, opts, {
    extractRequestMaxTokens,
    lengthIndicatesContextOverflow,
  });
}

const BUILTIN_PI_TOOL_NAMES = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "tool_search",
]);

const TOOL_REPAIR_MAX_DEPTH = 4;
const TOOL_VALIDATION_MAX_ISSUES = 4;
const TOOL_VALIDATION_MAX_REASON_CHARS = 320;
const STRICT_INT_STRING_PATTERN = /^-?\d+$/u;
const STRICT_NUMBER_STRING_PATTERN = /^-?\d+(?:\.\d+)?$/u;

function collectSchemaTypes(schema) {
  const types = new Set();
  if (!isPlainRecord(schema)) return types;
  if (typeof schema.type === "string") {
    types.add(schema.type);
  } else if (Array.isArray(schema.type)) {
    for (const item of schema.type) {
      if (typeof item === "string") types.add(item);
    }
  }
  for (const key of ["anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) continue;
    for (const branch of schema[key]) {
      for (const t of collectSchemaTypes(branch)) {
        types.add(t);
      }
    }
  }
  return types;
}

function findObjectBranchSchema(schema) {
  if (!isPlainRecord(schema)) return undefined;
  if (isPlainRecord(schema.properties)) return schema;
  for (const key of ["anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) continue;
    for (const branch of schema[key]) {
      if (isPlainRecord(branch) && isPlainRecord(branch.properties)) {
        return branch;
      }
    }
  }
  return undefined;
}

function findArrayBranchSchema(schema) {
  if (!isPlainRecord(schema)) return undefined;
  if (isPlainRecord(schema.items)) return schema;
  for (const key of ["anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) continue;
    for (const branch of schema[key]) {
      if (isPlainRecord(branch) && isPlainRecord(branch.items)) {
        return branch;
      }
    }
  }
  return undefined;
}

function repairValueAgainstSchema(value, schema, depth = 0) {
  if (depth > TOOL_REPAIR_MAX_DEPTH || !isPlainRecord(schema)) {
    return value;
  }
  const types = collectSchemaTypes(schema);
  const allowsString = types.has("string");

  if (typeof value === "string" && !allowsString) {
    const trimmed = value.trim();
    if (
      (types.has("object") || types.has("array")) &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        if (types.has("object") && isPlainRecord(parsed)) {
          return repairValueAgainstSchema(parsed, schema, depth + 1);
        }
        if (types.has("array") && Array.isArray(parsed)) {
          return repairValueAgainstSchema(parsed, schema, depth + 1);
        }
      } catch {
        // Keep original string so concise field validation reports the mismatch.
      }
    }
    if (types.has("integer") && STRICT_INT_STRING_PATTERN.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) {
        return parsed;
      }
    }
    if (types.has("number") && STRICT_NUMBER_STRING_PATTERN.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
    if (types.has("boolean")) {
      const lower = trimmed.toLowerCase();
      if (lower === "true") return true;
      if (lower === "false") return false;
    }
    if (types.has("null") && trimmed.toLowerCase() === "null") {
      return null;
    }
    return value;
  }

  if (Array.isArray(value)) {
    const arraySchema = findArrayBranchSchema(schema);
    if (!arraySchema) return value;
    return value.map((item) =>
      repairValueAgainstSchema(item, arraySchema.items, depth + 1),
    );
  }

  if (isPlainRecord(value)) {
    const objSchema = findObjectBranchSchema(schema);
    if (!objSchema) return value;
    const out = { ...value };
    for (const [key, propSchema] of Object.entries(objSchema.properties)) {
      if (key in out && out[key] !== undefined) {
        out[key] = repairValueAgainstSchema(out[key], propSchema, depth + 1);
      }
    }
    return out;
  }

  return value;
}

function runtimeValueType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  return typeof value;
}

function valueMatchesSchemaTypes(value, types) {
  if (types.size === 0) return true;
  const actual = runtimeValueType(value);
  if (types.has(actual)) return true;
  if (actual === "integer" && types.has("number")) return true;
  return false;
}

function clipValidationReason(text) {
  if (text.length <= TOOL_VALIDATION_MAX_REASON_CHARS) {
    return text;
  }
  return `${text.slice(0, TOOL_VALIDATION_MAX_REASON_CHARS - 3)}...`;
}

/**
 * Performs side-effect-free, JSON Schema-guided argument repair for local LLM
 * tool calls (unpacking stringified JSON objects/arrays and aligning `"10"` /
 * `"true"` scalars to declared schema types), rejects synthetic
 * `invalid_tool_call` or hallucinated undeclared tools, and returns concise
 * field-level validation feedback when required fields or declared types still
 * fail after repair. Always fails open when no tool schema is available.
 */
export function repairAndValidateToolCallInput(event, pi) {
  const toolName = typeof event?.toolName === "string" ? event.toolName : "";
  if (!toolName) {
    return undefined;
  }
  if (toolName === "invalid_tool_call") {
    return {
      block: true,
      reason:
        "Invalid tool call syntax or undeclared tool name. Call only a declared tool with valid JSON arguments matching its schema.",
    };
  }
  const allTools =
    typeof pi?.getAllTools === "function" ? pi.getAllTools() : undefined;
  if (!Array.isArray(allTools) || allTools.length === 0) {
    return undefined;
  }
  const toolDef = allTools.find((tool) => tool?.name === toolName);
  if (!toolDef) {
    const hasFullRegistry = allTools.some((tool) =>
      BUILTIN_PI_TOOL_NAMES.has(tool?.name),
    );
    if (
      !BUILTIN_PI_TOOL_NAMES.has(toolName) &&
      (toolName.startsWith("mcp__") || hasFullRegistry)
    ) {
      const activeNames =
        typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : [];
      const hint =
        Array.isArray(activeNames) &&
        activeNames.length > 0 &&
        activeNames.length <= 16
          ? ` Active tools: ${activeNames.join(", ")}.`
          : "";
      return {
        block: true,
        reason: clipValidationReason(
          `Unknown tool "${toolName}".${hint} Retry with a declared tool name.`,
        ),
      };
    }
    return undefined;
  }

  const schema = isPlainRecord(toolDef.parameters)
    ? toolDef.parameters
    : isPlainRecord(toolDef.inputSchema)
      ? toolDef.inputSchema
      : undefined;
  if (!schema || !isPlainRecord(event.input)) {
    return undefined;
  }

  const properties = isPlainRecord(schema.properties) ? schema.properties : {};
  for (const [key, propSchema] of Object.entries(properties)) {
    if (key in event.input && event.input[key] !== undefined) {
      event.input[key] = repairValueAgainstSchema(
        event.input[key],
        propSchema,
        0,
      );
    }
  }

  const issues = [];
  if (Array.isArray(schema.required)) {
    const missing = schema.required.filter(
      (key) =>
        typeof key === "string" &&
        (!(key in event.input) || event.input[key] === undefined),
    );
    if (missing.length > 0) {
      issues.push(`missing required: ${missing.join(", ")}`);
    }
  }
  for (const [key, propSchema] of Object.entries(properties)) {
    if (issues.length >= TOOL_VALIDATION_MAX_ISSUES) break;
    if (!(key in event.input) || event.input[key] === undefined) continue;
    const val = event.input[key];
    const allowedTypes = collectSchemaTypes(propSchema);
    if (!valueMatchesSchemaTypes(val, allowedTypes)) {
      issues.push(
        `${key}: expected ${[...allowedTypes].join("|")}, got ${runtimeValueType(val)}`,
      );
      continue;
    }
    if (
      Array.isArray(propSchema?.enum) &&
      propSchema.enum.length > 0 &&
      !propSchema.enum.includes(val)
    ) {
      issues.push(
        `${key}: must be one of [${propSchema.enum.slice(0, 6).join(", ")}]`,
      );
    }
  }
  if (issues.length === 0) {
    return undefined;
  }
  return {
    block: true,
    reason: clipValidationReason(
      `Invalid arguments for ${toolName}: ${issues.join("; ")}. Fix the arguments and retry.`,
    ),
  };
}

export {
  THINKING_GEAR_REACTION_TOKENS,
  buildUiObservationMaskStub,
  extractUiExecObservationMeta,
};

export function buildZeroLlmUiCompaction(event, ctx, opts = {}) {
  return buildZeroLlmUiCompactionImpl(event, ctx, {
    activeUiFeatures,
    ...opts,
  });
}

export function registerUiObservationMasking(pi, opts = {}) {
  return registerUiObservationMaskingImpl(pi, opts, {
    get DEFAULT_COMPACTION_SETTINGS() {
      return getPiSdk().DEFAULT_COMPACTION_SETTINGS;
    },
    get SettingsManager() {
      return getPiSdk().SettingsManager;
    },
    activeUiFeatures,
    get buildSessionProjection() {
      return getPiSdk().buildSessionProjection;
    },
    get calculateContextTokens() {
      return getPiSdk().calculateContextTokens;
    },
    get estimateTokens() {
      return getPiSdk().estimateTokens;
    },
  });
}

export function registerThinkingBudgetGears(pi, opts = {}) {
  return registerThinkingBudgetGearsImpl(pi, opts, {
    budget: uiBudget,
    bindManagedOption,
    activeUiFeatures,
    extractRequestMaxTokens,
    extractStructuredFieldsFromText,
  });
}

export { SMALL_WINDOW_CAPPED_TOOLS, smallWindowToolOutputMaxBytes };

export function registerSmallWindowToolOutputGuard(pi, opts = {}) {
  return registerSmallWindowToolOutputGuardImpl(pi, opts, {
    isLoopGuardWarningBlock: (block) => LOOP_GUARD_WARNING_BLOCKS.has(block),
  });
}

const NON_SEEKABLE_STDIN_PATHS = new Set([
  "/dev/stdin",
  "/dev/fd/0",
  "/proc/self/fd/0",
  "/proc/thread-self/fd/0",
]);

const UNICODE_SPACES_PATTERN = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;

/**
 * Refuses POSIX file `read` calls targeting non-seekable stdin device paths
 * (`/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`, `/proc/thread-self/fd/0`)
 * before execution so models do not hit ESPIPE or stall on stdin, guiding them
 * to standalone `teamhub message send`. Mirrors Pi's `read` path normalization
 * (Unicode spaces, leading `@`, `file://` URLs, `.`/`..`, redundant slashes,
 * and relative resolution against `cwd`).
 */
export function refuseNonSeekableStdinRead(
  event,
  { platform = process.platform, cwd = process.cwd() } = {},
) {
  if (platform === "win32" || event?.toolName !== "read") {
    return undefined;
  }
  const rawPath = event?.input?.path;
  if (typeof rawPath !== "string") {
    return undefined;
  }
  let candidate = rawPath.replace(UNICODE_SPACES_PATTERN, " ").trim();
  if (candidate.startsWith("@")) {
    candidate = candidate.slice(1);
  }
  if (!candidate) {
    return undefined;
  }
  if (/^file:\/\//iu.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate, { windows: false });
    } catch {
      return undefined;
    }
  }
  const effectiveCwd =
    typeof cwd === "string" && cwd.startsWith("/") ? cwd : "/";
  const normalized = posix
    .resolve(effectiveCwd, candidate)
    .replace(/\/+$/u, "");
  if (!NON_SEEKABLE_STDIN_PATHS.has(normalized)) {
    return undefined;
  }
  return {
    block: true,
    reason:
      `Cannot read "${normalized}" with the file \`read\` tool because stdin is a non-seekable pipe (ESPIPE). ` +
      'To deliver a visible Room reply, run a standalone shell command such as `teamhub message send --content "<your reply>"`, ' +
      "write a UTF-8 file and pass `teamhub message send --file <path>`, or pipe a quoted heredoc via `teamhub message send --file - <<'EOF'`.",
  };
}

export const RAW_TOOL_CALL_MAX_SCAN_CHARS = 256 * 1024;
export const RAW_TOOL_CALL_MAX_BLOCK_CHARS = 32 * 1024;
export const RAW_TOOL_CALL_MAX_CALLS = 8;
export const RAW_TOOL_CALL_MAX_JSON_DEPTH = 16;

const RAW_TOOL_CALL_MAX_NAME_CHARS = 128;
const RAW_TOOL_CALL_ANGLE_LIMIT = 64;
const RAW_TOOL_CALL_PRIVATE_MAX_DEPTH = 32;
const RAW_TOOL_CALL_FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const RAW_PRIVATE_BLOCK_TAGS = new Set([
  "think",
  "thinking",
  "scratchpad",
  "thought",
  "reasoning",
  "analysis",
]);
const RAW_TOOL_BLOCK_TAGS = new Set([
  "tool_call",
  "tool_response",
  "function_call",
  "invoke",
]);
const RAW_PRIVATE_DIRECT_TOKENS = new Set([
  "analysis",
  "commentary",
  "thought",
  "thinking",
  "reasoning",
  "scratchpad",
  "internal",
  "function_call",
]);
const RAW_HARMONY_WS_OR_CF_RE = /^[\s\u0085\p{Cf}]/u;
const RAW_UNICODE_WORD_RE = /^[\p{L}\p{N}]/u;
const RAW_JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;
const RAW_TOOL_CALL_OPEN_TAG = "<tool_call>";
const RAW_TOOL_CALL_CLOSE_TAG = "</tool_call>";
const RAW_SPECIAL_TOOL_CALL_OPEN_TAG = "<|tool_call|>";
const RAW_SPECIAL_TOOL_CALL_CLOSE_TAG = "<|/tool_call|>";

function exceedsUtf8Bytes(str, maxBytes) {
  if (str.length > maxBytes) return true;
  if (str.length * 3 <= maxBytes) return false;
  return Buffer.byteLength(str, "utf8") > maxBytes;
}

/**
 * Reports whether raw textual `<tool_call>` recovery is enabled for a model.
 * Strictly restricted to local managed/oMLX models; cloud and BYOK models
 * always pass through untouched.
 */
export function isLocalModelForRawToolCallRepair(model) {
  return isLocalModelForContextAwareMcp(model);
}

function asciiLowerCharCode(code) {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function isNameCharCode(code) {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45
  );
}

function isAsciiAlnumCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isAsciiPunctCode(code) {
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function trimAsciiPipes(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 124) start += 1;
  while (end > start && str.charCodeAt(end - 1) === 124) end -= 1;
  return str.slice(start, end);
}

function isToolPayloadSpaceCode(code) {
  if (code <= 0x20) {
    return (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0b ||
      code === 0x0c
    );
  }
  return (
    code === 0x0085 ||
    code === 0x00a0 ||
    code === 0xfeff ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function trimToolPayloadBounds(text, start, end) {
  let s = start;
  let e = end;
  let steps = 0;
  while (s < e) {
    steps += 1;
    if (!isToolPayloadSpaceCode(text.charCodeAt(s))) break;
    s += 1;
  }
  while (e > s) {
    steps += 1;
    if (!isToolPayloadSpaceCode(text.charCodeAt(e - 1))) break;
    e -= 1;
  }
  return { start: s, end: e, steps };
}

function hasWordCharBefore(text, pos, minStart) {
  if (pos <= minStart) return false;
  const prev = text.charCodeAt(pos - 1);
  if (isAsciiAlnumCode(prev)) return true;
  if (prev < 0x80) return false;
  let start = pos - 1;
  if (prev >= 0xdc00 && prev <= 0xdfff && pos - 2 >= minStart) {
    const high = text.charCodeAt(pos - 2);
    if (high >= 0xd800 && high <= 0xdbff) start = pos - 2;
  }
  return RAW_UNICODE_WORD_RE.test(text.slice(start, pos));
}

function hasWordCharAfter(text, pos, limit) {
  if (pos >= limit) return false;
  const next = text.charCodeAt(pos);
  if (isAsciiAlnumCode(next)) return true;
  if (next < 0x80) return false;
  const cp = text.codePointAt(pos);
  const width = cp !== undefined && cp > 0xffff ? 2 : 1;
  return RAW_UNICODE_WORD_RE.test(
    text.slice(pos, Math.min(limit, pos + width)),
  );
}

function matchesAsciiCaseInsensitiveAt(text, pos, lowerTarget) {
  const len = lowerTarget.length;
  if (pos < 0 || pos + len > text.length) return false;
  for (let i = 0; i < len; i += 1) {
    if (
      asciiLowerCharCode(text.charCodeAt(pos + i)) !== lowerTarget.charCodeAt(i)
    ) {
      return false;
    }
  }
  return true;
}

function lineBreakWidth(text, pos, limit) {
  if (pos >= limit) return 0;
  const c = text.charCodeAt(pos);
  if (c === 10) return 1;
  if (c === 13)
    return pos + 1 < limit && text.charCodeAt(pos + 1) === 10 ? 2 : 1;
  return 0;
}

function readLineIndent(text, pos, limit) {
  let i = pos;
  let spaces = 0;
  let hasTab = false;
  while (i < limit && (text[i] === " " || text[i] === "\t")) {
    if (text[i] === "\t") hasTab = true;
    else spaces += 1;
    i += 1;
  }
  return { nextPos: i, spaces, hasTab, steps: i - pos };
}

function parsePipeTokenBody(body) {
  if (body.length < 2) return null;
  const leadingPipe = body.startsWith("|");
  const trailingPipe = body.endsWith("|");
  if (!leadingPipe && !trailingPipe) return null;
  const core = trimAsciiPipes(body);
  if (core === "" || core.includes("|")) return null;
  return { lowerCore: core.toLowerCase(), leadingPipe };
}

function matchOptionalHarmonyMessageAt(text, pos, limit) {
  if (pos >= limit || text[pos] !== "<") return 0;
  const end = Math.min(limit, pos + RAW_TOOL_CALL_ANGLE_LIMIT);
  for (let k = pos + 1; k < end; k += 1) {
    if (text[k] === ">") {
      const parsed = parsePipeTokenBody(text.slice(pos + 1, k));
      return parsed && parsed.lowerCore === "message" ? k + 1 - pos : 0;
    }
    if (!isNameCharCode(text.charCodeAt(k)) && text[k] !== "|") return 0;
  }
  return 0;
}

function readHarmonyChannelAfterHeader(text, pos, limit) {
  let i = pos;
  let steps = 0;
  while (i < limit) {
    const cp = text.codePointAt(i);
    const width = cp !== undefined && cp > 0xffff ? 2 : 1;
    steps += width;
    if (!RAW_HARMONY_WS_OR_CF_RE.test(text.slice(i, i + width))) break;
    i += width;
  }
  const nameStart = i;
  while (i < limit && isNameCharCode(text.charCodeAt(i))) {
    steps += 1;
    i += 1;
  }
  const name = text
    .slice(nameStart, Math.min(i, nameStart + 128))
    .toLowerCase();
  const isPrivate = name !== "" && name !== "final";
  const msgLen = matchOptionalHarmonyMessageAt(text, i, limit);
  if (msgLen > 0) {
    steps += msgLen;
    i += msgLen;
  }
  return { nextPos: i, isPrivate, steps };
}

function skipUnifiedPrivateScopes(
  text,
  pos,
  limit,
  initialXmlTag,
  initialChannelOpen,
) {
  let i = pos;
  let steps = 0;
  let channelOpen = initialChannelOpen;
  const xmlStack = initialXmlTag ? [initialXmlTag] : [];
  let xmlMismatch = false;

  const isActive = () => channelOpen || xmlStack.length > 0 || xmlMismatch;

  while (i < limit && isActive()) {
    steps += 1;
    if (text[i] !== "<") {
      i += 1;
      continue;
    }
    if (i + 2 < limit && text[i + 1] === "/" && text[i + 2] !== "|") {
      let k = i + 2;
      while (
        k < limit &&
        k - i < RAW_TOOL_CALL_ANGLE_LIMIT &&
        isNameCharCode(text.charCodeAt(k))
      ) {
        steps += 1;
        k += 1;
      }
      let wsEnd = k;
      while (
        wsEnd < limit &&
        wsEnd - i < RAW_TOOL_CALL_ANGLE_LIMIT &&
        (text[wsEnd] === " " ||
          text[wsEnd] === "\t" ||
          text[wsEnd] === "\r" ||
          text[wsEnd] === "\n")
      ) {
        steps += 1;
        wsEnd += 1;
      }
      if (k > i + 2 && wsEnd < limit && text[wsEnd] === ">") {
        const closeName = text.slice(i + 2, k).toLowerCase();
        if (
          RAW_PRIVATE_BLOCK_TAGS.has(closeName) ||
          RAW_TOOL_BLOCK_TAGS.has(closeName)
        ) {
          i = wsEnd + 1;
          if (!xmlMismatch && xmlStack.length > 0) {
            if (xmlStack[xmlStack.length - 1] === closeName) {
              xmlStack.pop();
            } else {
              xmlMismatch = true;
            }
          }
          continue;
        }
      }
    }
    let k = i + 1;
    while (
      k < limit &&
      k - i < RAW_TOOL_CALL_ANGLE_LIMIT - 1 &&
      (isNameCharCode(text.charCodeAt(k)) || text[k] === "|")
    ) {
      steps += 1;
      k += 1;
    }
    if (k > i + 1 && k < limit && text[i + 1] !== "|") {
      const rawBody = text.slice(i + 1, k);
      const nc = text[k];
      if (!rawBody.includes("|")) {
        const nestedName = rawBody.toLowerCase();
        if (
          (RAW_PRIVATE_BLOCK_TAGS.has(nestedName) ||
            RAW_TOOL_BLOCK_TAGS.has(nestedName)) &&
          (nc === ">" ||
            nc === " " ||
            nc === "\t" ||
            nc === "\n" ||
            nc === "\r" ||
            nc === "/")
        ) {
          const nestedHdr = scanTagHeaderClose(text, k, limit);
          steps += nestedHdr.steps;
          if (!nestedHdr.closed) return { nextPos: limit, steps };
          if (!nestedHdr.selfClose) {
            if (
              xmlStack.length >= RAW_TOOL_CALL_PRIVATE_MAX_DEPTH ||
              xmlMismatch
            ) {
              xmlMismatch = true;
            } else {
              xmlStack.push(nestedName);
            }
          }
          i = nestedHdr.endPos;
          continue;
        }
      }
    }
    if (k < limit && text[k] === ">") {
      const parsed = parsePipeTokenBody(text.slice(i + 1, k));
      if (parsed) {
        const { lowerCore } = parsed;
        if (
          lowerCore === "end" ||
          lowerCore === "return" ||
          lowerCore === "final"
        ) {
          channelOpen = false;
          i = k + 1;
          continue;
        }
        if (lowerCore === "channel") {
          const chan = readHarmonyChannelAfterHeader(text, k + 1, limit);
          steps += chan.steps;
          channelOpen = chan.isPrivate;
          i = chan.nextPos;
          continue;
        }
        if (
          lowerCore !== "tool_call" &&
          RAW_PRIVATE_DIRECT_TOKENS.has(lowerCore)
        ) {
          channelOpen = true;
          i = k + 1;
          continue;
        }
      }
      i = k + 1;
      continue;
    }
    i += 1;
  }
  return { nextPos: i, steps };
}

function scanTagHeaderClose(text, afterName, limit) {
  if (afterName >= limit) {
    return { endPos: limit, selfClose: false, closed: false, steps: 0 };
  }
  if (text[afterName] === ">") {
    return { endPos: afterName + 1, selfClose: false, closed: true, steps: 1 };
  }
  let quote = "";
  let last = text[afterName];
  let steps = 0;
  for (let cursor = afterName + 1; cursor < limit; cursor += 1) {
    steps += 1;
    const ch = text[cursor];
    if (quote !== "") {
      if (ch === quote) {
        quote = "";
        last = ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      last = ch;
      continue;
    }
    if (ch === ">") {
      return {
        endPos: cursor + 1,
        selfClose: last === "/",
        closed: true,
        steps,
      };
    }
    last = ch;
  }
  return { endPos: limit, selfClose: false, closed: false, steps };
}

function skipLeadingPrivateSpanAt(text, pos, limit) {
  if (pos >= limit || text[pos] !== "<") return null;
  let steps = 0;
  let j = pos + 1;
  while (
    j < limit &&
    j - pos < RAW_TOOL_CALL_ANGLE_LIMIT - 1 &&
    (isNameCharCode(text.charCodeAt(j)) || text[j] === "|")
  ) {
    steps += 1;
    j += 1;
  }
  if (j >= limit) return null;
  const body = text.slice(pos + 1, j);
  const lowerBody = body.toLowerCase();
  const c = text[j];

  if (
    body !== "" &&
    !body.includes("|") &&
    RAW_PRIVATE_BLOCK_TAGS.has(lowerBody) &&
    (c === ">" ||
      c === " " ||
      c === "\t" ||
      c === "\n" ||
      c === "\r" ||
      c === "/")
  ) {
    const hdr = scanTagHeaderClose(text, j, limit);
    steps += hdr.steps;
    if (!hdr.closed || hdr.selfClose) {
      return { endPos: hdr.endPos, steps };
    }
    const sup = skipUnifiedPrivateScopes(
      text,
      hdr.endPos,
      limit,
      lowerBody,
      false,
    );
    return { endPos: sup.nextPos, steps: steps + sup.steps };
  }

  if (c === ">") {
    const parsed = parsePipeTokenBody(body);
    if (parsed) {
      const { lowerCore } = parsed;
      const cursor = j + 1;
      if (
        lowerCore === "end" ||
        lowerCore === "return" ||
        lowerCore === "final" ||
        lowerCore === "message"
      ) {
        return { endPos: cursor, steps };
      }
      if (lowerCore === "channel") {
        const chan = readHarmonyChannelAfterHeader(text, cursor, limit);
        steps += chan.steps;
        if (!chan.isPrivate) return { endPos: chan.nextPos, steps };
        const sup = skipUnifiedPrivateScopes(
          text,
          chan.nextPos,
          limit,
          "",
          true,
        );
        return { endPos: sup.nextPos, steps: steps + sup.steps };
      }
      if (
        lowerCore !== "tool_call" &&
        RAW_PRIVATE_DIRECT_TOKENS.has(lowerCore)
      ) {
        const sup = skipUnifiedPrivateScopes(text, cursor, limit, "", true);
        return { endPos: sup.nextPos, steps: steps + sup.steps };
      }
    }
  }
  return null;
}

function matchToolCallTagOpenAt(text, pos, limit) {
  if (pos >= limit || text[pos] !== "<") return null;
  if (
    pos + RAW_TOOL_CALL_OPEN_TAG.length <= limit &&
    matchesAsciiCaseInsensitiveAt(text, pos, RAW_TOOL_CALL_OPEN_TAG)
  ) {
    return {
      openLower: RAW_TOOL_CALL_OPEN_TAG,
      closeLower: RAW_TOOL_CALL_CLOSE_TAG,
      kind: "xml_tool_call",
    };
  }
  if (
    pos + RAW_SPECIAL_TOOL_CALL_OPEN_TAG.length <= limit &&
    matchesAsciiCaseInsensitiveAt(text, pos, RAW_SPECIAL_TOOL_CALL_OPEN_TAG)
  ) {
    return {
      openLower: RAW_SPECIAL_TOOL_CALL_OPEN_TAG,
      closeLower: RAW_SPECIAL_TOOL_CALL_CLOSE_TAG,
      kind: "special_tool_call",
    };
  }
  return null;
}

function matchToolCallFenceOpenAt(text, pos, limit) {
  if (pos >= limit || (text[pos] !== "`" && text[pos] !== "~")) {
    return { header: null, steps: 0 };
  }
  const ch = text[pos];
  let steps = 0;
  let fenceLen = 0;
  while (pos + fenceLen < limit && text[pos + fenceLen] === ch) {
    steps += 1;
    fenceLen += 1;
  }
  if (fenceLen < 3) return { header: null, steps };
  let k = pos + fenceLen;
  while (k < limit && (text[k] === " " || text[k] === "\t")) {
    steps += 1;
    k += 1;
  }
  const word = "tool_call";
  if (k + word.length > limit) return { header: null, steps };
  for (let idx = 0; idx < word.length; idx += 1) {
    steps += 1;
    if (asciiLowerCharCode(text.charCodeAt(k + idx)) !== word.charCodeAt(idx)) {
      return { header: null, steps };
    }
  }
  k += word.length;
  while (k < limit && (text[k] === " " || text[k] === "\t")) {
    steps += 1;
    k += 1;
  }
  if (k === limit) {
    return {
      header: {
        fenceChar: ch,
        fenceLen,
        contentStart: limit,
        hasNewline: false,
      },
      steps,
    };
  }
  const w = lineBreakWidth(text, k, limit);
  if (w > 0) {
    return {
      header: {
        fenceChar: ch,
        fenceLen,
        contentStart: k + w,
        hasNewline: true,
      },
      steps: steps + w,
    };
  }
  return { header: null, steps };
}

function isDisallowedPreambleLineStart(text, pos, limit) {
  if (pos >= limit) return { disallowed: true, steps: 0 };
  const b = text[pos];
  if (
    b === ">" ||
    b === "#" ||
    b === "`" ||
    b === "~" ||
    b === "<" ||
    b === "{" ||
    b === "}" ||
    b === "[" ||
    b === "]" ||
    b === "|" ||
    b === "=" ||
    b === "*" ||
    b === "_"
  ) {
    return { disallowed: true, steps: 1 };
  }
  if (b === "-" || b === "+") {
    if (pos + 1 >= limit) return { disallowed: true, steps: 1 };
    const next = text[pos + 1];
    return {
      disallowed:
        next === " " ||
        next === "\t" ||
        next === "\r" ||
        next === "\n" ||
        next === b,
      steps: 2,
    };
  }
  const code = text.charCodeAt(pos);
  if (code >= 48 && code <= 57) {
    let steps = 0;
    let d = pos;
    while (d < limit && d - pos < 9) {
      const dc = text.charCodeAt(d);
      if (dc < 48 || dc > 57) break;
      steps += 1;
      d += 1;
    }
    if (d > pos && d < limit && (text[d] === "." || text[d] === ")")) {
      steps += 1;
      const next = d + 1 < limit ? text[d + 1] : "";
      if (
        d + 1 >= limit ||
        next === " " ||
        next === "\t" ||
        next === "\r" ||
        next === "\n"
      ) {
        return { disallowed: true, steps };
      }
    }
    return { disallowed: false, steps };
  }
  return { disallowed: false, steps: 1 };
}

function isDisallowedPreambleInlineChar(ch) {
  return (
    ch === "`" ||
    ch === "~" ||
    ch === ">" ||
    ch === "{" ||
    ch === "}" ||
    ch === "[" ||
    ch === "]" ||
    ch === "|" ||
    ch === "*"
  );
}

function isPayloadIdentStartCode(code) {
  return (
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
  );
}

function isPayloadIdentPartCode(code) {
  return (
    isPayloadIdentStartCode(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 46 ||
    code === 47
  );
}

function unwrapOptionalInnerFenceBounds(text, start, end) {
  const outer = trimToolPayloadBounds(text, start, end);
  let steps = outer.steps;
  const s = outer.start;
  const e = outer.end;
  if (e - s < 3 || (text[s] !== "`" && text[s] !== "~")) {
    return { start: s, end: e, hasInnerFence: false, steps };
  }
  const ch = text[s];
  let fenceLen = 0;
  while (s + fenceLen < e && text[s + fenceLen] === ch) {
    steps += 1;
    fenceLen += 1;
  }
  if (fenceLen < 3) return { start: s, end: e, hasInnerFence: false, steps };
  let lineEnd = -1;
  let contentStart = -1;
  for (let i = s + fenceLen; i < e; i += 1) {
    steps += 1;
    const w = lineBreakWidth(text, i, e);
    if (w > 0) {
      lineEnd = i;
      contentStart = i + w;
      break;
    }
  }
  if (lineEnd === -1) {
    const hdrBounds = trimToolPayloadBounds(text, s + fenceLen, e);
    steps += hdrBounds.steps;
    const header = text.slice(hdrBounds.start, hdrBounds.end).toLowerCase();
    if (header === "" || "json".startsWith(header)) {
      return { start: e, end: e, hasInnerFence: true, steps };
    }
    return { start: s, end: e, hasInnerFence: false, steps };
  }
  const hdrBounds = trimToolPayloadBounds(text, s + fenceLen, lineEnd);
  steps += hdrBounds.steps;
  const header = text.slice(hdrBounds.start, hdrBounds.end).toLowerCase();
  if (header !== "" && header !== "json") {
    return { start: s, end: e, hasInnerFence: false, steps };
  }
  let innerEnd = e;
  if (innerEnd - contentStart >= fenceLen) {
    let matchesCloser = true;
    for (let k = 0; k < fenceLen; k += 1) {
      steps += 1;
      if (text[innerEnd - fenceLen + k] !== ch) {
        matchesCloser = false;
        break;
      }
    }
    if (matchesCloser) {
      let beforeEnd = innerEnd - fenceLen;
      while (
        beforeEnd > contentStart &&
        (text[beforeEnd - 1] === " " ||
          text[beforeEnd - 1] === "\t" ||
          text[beforeEnd - 1] === ch)
      ) {
        steps += 1;
        beforeEnd -= 1;
      }
      if (
        beforeEnd === contentStart ||
        text[beforeEnd - 1] === "\n" ||
        text[beforeEnd - 1] === "\r"
      ) {
        innerEnd = beforeEnd;
      }
    }
  }
  const inner = trimToolPayloadBounds(text, contentStart, innerEnd);
  return {
    start: inner.start,
    end: inner.end,
    hasInnerFence: true,
    steps: steps + inner.steps,
  };
}

function spacedParenArgsLookStructuredBounds(text, start, end) {
  let steps = 0;
  let i = start;
  while (
    i < end &&
    (text[i] === " " ||
      text[i] === "\t" ||
      text[i] === "\r" ||
      text[i] === "\n")
  ) {
    steps += 1;
    i += 1;
  }
  if (i >= end) return { matched: true, steps };
  const fc = text[i];
  if (fc === "{" || fc === "[") {
    return { matched: true, steps: steps + 1 };
  }
  if (fc === '"' || fc === "'") {
    let escaped = false;
    for (let q = i + 1; q < end; q += 1) {
      steps += 1;
      if (escaped) escaped = false;
      else if (text[q] === "\\") escaped = true;
      else if (text[q] === fc) {
        let r = q + 1;
        while (
          r < end &&
          (text[r] === " " ||
            text[r] === "\t" ||
            text[r] === "\r" ||
            text[r] === "\n")
        ) {
          steps += 1;
          r += 1;
        }
        return { matched: r >= end || text[r] === ",", steps };
      }
    }
    return { matched: true, steps };
  }
  if (!isPayloadIdentStartCode(text.charCodeAt(i))) {
    return { matched: false, steps: steps + 1 };
  }
  let k = i + 1;
  while (k < end && isPayloadIdentPartCode(text.charCodeAt(k))) {
    steps += 1;
    k += 1;
  }
  while (k < end && (text[k] === " " || text[k] === "\t")) {
    steps += 1;
    k += 1;
  }
  if (k >= end) return { matched: false, steps };
  if (text[k] === "=") return { matched: true, steps: steps + 1 };
  if (text[k] === ":") {
    let v = k + 1;
    while (v < end && (text[v] === " " || text[v] === "\t")) {
      steps += 1;
      v += 1;
    }
    if (v < end) {
      const vc = text[v];
      if (vc === '"' || vc === "'" || vc === "{" || vc === "[" || vc === "`") {
        return { matched: true, steps: steps + 1 };
      }
    }
  }
  return { matched: false, steps };
}

function looksKvValueTailBounds(text, afterDelim, end) {
  let steps = 1;
  let v = afterDelim;
  while (v < end && (text[v] === " " || text[v] === "\t")) {
    steps += 1;
    v += 1;
  }
  if (v >= end) return { matched: true, steps };
  const vc = text[v];
  if (vc === "(") return { matched: false, steps: steps + 1 };
  if (vc === '"' || vc === "'" || vc === "{" || vc === "[" || vc === "`") {
    return { matched: true, steps: steps + 1 };
  }
  let q = v;
  while (q < end) {
    steps += 1;
    const qc = text[q];
    if (
      qc === " " ||
      qc === "\t" ||
      qc === "\r" ||
      qc === "\n" ||
      qc === "," ||
      qc === ";"
    ) {
      break;
    }
    q += 1;
  }
  if (q > v) {
    let r = q;
    while (r < end && (text[r] === " " || text[r] === "\t")) {
      steps += 1;
      r += 1;
    }
    if (
      r >= end ||
      text[r] === "," ||
      text[r] === ";" ||
      text[r] === "\r" ||
      text[r] === "\n"
    ) {
      return { matched: true, steps };
    }
  }
  return { matched: false, steps };
}

function looksStructuredCallOrKvBounds(text, s, e) {
  let steps = 1;
  if (s >= e || !isPayloadIdentStartCode(text.charCodeAt(s))) {
    return { matched: false, steps };
  }
  let k = s + 1;
  while (k < e && isPayloadIdentPartCode(text.charCodeAt(k))) {
    steps += 1;
    k += 1;
  }
  let p = k;
  while (p < e && (text[p] === " " || text[p] === "\t")) {
    steps += 1;
    p += 1;
  }
  if (p >= e) return { matched: false, steps };
  if (text[p] === "(") {
    const hasSpaceBeforeParen = p > k;
    let depth = 1;
    let quote = "";
    let escaped = false;
    let closeParen = -1;
    for (let idx = p + 1; idx < e; idx += 1) {
      steps += 1;
      const ch = text[idx];
      if (quote !== "") {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          closeParen = idx;
          break;
        }
      }
    }
    if (closeParen === -1) {
      if (!hasSpaceBeforeParen) return { matched: true, steps };
      const argCheck = spacedParenArgsLookStructuredBounds(text, p + 1, e);
      return { matched: argCheck.matched, steps: steps + argCheck.steps };
    }
    let r = closeParen + 1;
    while (r < e && (text[r] === " " || text[r] === "\t")) {
      steps += 1;
      r += 1;
    }
    if (r < e && text[r] === ";") {
      steps += 1;
      r += 1;
      while (r < e && (text[r] === " " || text[r] === "\t")) {
        steps += 1;
        r += 1;
      }
    }
    if (r < e) return { matched: false, steps };
    if (hasSpaceBeforeParen) {
      const argCheck = spacedParenArgsLookStructuredBounds(
        text,
        p + 1,
        closeParen,
      );
      return { matched: argCheck.matched, steps: steps + argCheck.steps };
    }
    return { matched: true, steps };
  }
  if (text[p] === "=" || text[p] === ":") {
    const kv = looksKvValueTailBounds(text, p + 1, e);
    return { matched: kv.matched, steps: steps + kv.steps };
  }
  return { matched: false, steps };
}

function payloadLooksToolAttemptBounds(text, start, end) {
  const inner = unwrapOptionalInnerFenceBounds(text, start, end);
  let steps = inner.steps;
  const s = inner.start;
  const e = inner.end;
  if (s >= e || inner.hasInnerFence) {
    return { looksLikeAttempt: true, steps };
  }
  const first = text[s];
  if (first === "{" || first === "[" || first === '"' || first === "<") {
    return { looksLikeAttempt: true, steps: steps + 1 };
  }
  const callOrKv = looksStructuredCallOrKvBounds(text, s, e);
  steps += callOrKv.steps;
  if (callOrKv.matched) {
    return { looksLikeAttempt: true, steps };
  }
  let hasSpace = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = s; i < e; i += 1) {
    steps += 1;
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      hasSpace = true;
      continue;
    }
    if (ch === '"') {
      let m = i + 1;
      while (m < e && (text[m] === " " || text[m] === "\t")) {
        steps += 1;
        m += 1;
      }
      if (m < e && text[m] === ":") {
        return { looksLikeAttempt: true, steps };
      }
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (ch === "{") braceDepth += 1;
      else bracketDepth += 1;
      let m = i + 1;
      while (
        m < e &&
        (text[m] === " " ||
          text[m] === "\t" ||
          text[m] === "\r" ||
          text[m] === "\n")
      ) {
        steps += 1;
        m += 1;
      }
      if (m < e && (text[m] === '"' || text[m] === "{" || text[m] === "[")) {
        return { looksLikeAttempt: true, steps };
      }
    } else if (ch === "}") {
      if (braceDepth === 0) return { looksLikeAttempt: true, steps };
      braceDepth -= 1;
    } else if (ch === "]") {
      if (bracketDepth === 0) return { looksLikeAttempt: true, steps };
      bracketDepth -= 1;
    } else if ((ch === ":" || ch === "=") && braceDepth > 0) {
      return { looksLikeAttempt: true, steps };
    }
  }
  if (braceDepth > 0 || bracketDepth > 0) {
    return { looksLikeAttempt: true, steps };
  }
  if (!hasSpace && e - s <= 64) {
    const token = text.slice(s, e);
    steps += token.length;
    if (
      token === "null" ||
      token === "true" ||
      token === "false" ||
      RAW_JSON_NUMBER_RE.test(token)
    ) {
      return { looksLikeAttempt: true, steps };
    }
  }
  return { looksLikeAttempt: false, steps };
}

function isAllTurnSpaceSlice(text, start, end) {
  let i = start;
  while (i < end) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    const cp = text.codePointAt(i);
    const w = cp !== undefined && cp > 0xffff ? 2 : 1;
    if (!RAW_HARMONY_WS_OR_CF_RE.test(text.slice(i, i + w))) return false;
    i += w;
  }
  return true;
}

class ToolJsonTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.inString = false;
    this.escaped = false;
    this.inKeyString = false;
    this.lastStringChar = "";
    this.unquotedVal = false;
    this.unquotedIsKey = false;
    this.unquotedArrElem = false;
    this.sawToken = false;
    this.prevIdent = false;
    this.rootBareKeyQuote = false;
    this.depth = 0;
    this.objMask = 0;
    this.phase = 0; // 0:root, 1:expectKey, 2:expectColon, 3:expectVal, 4:inScalar, 5:afterVal, 6:topDone
    this.scalarWord = "";
    this.scalarIdx = 0;
    this.numSawDigit = false;
  }

  topIsObj() {
    return (
      this.depth > 0 &&
      this.depth <= 31 &&
      (this.objMask & (1 << (this.depth - 1))) !== 0
    );
  }

  setDoneOrAfter() {
    this.phase = this.depth > 0 ? 5 : 6;
  }

  pushContainer(isObj) {
    if (this.depth >= 0 && this.depth < 31) {
      if (isObj) this.objMask |= 1 << this.depth;
      else this.objMask &= ~(1 << this.depth);
    }
    this.depth += 1;
    this.sawToken = true;
    this.prevIdent = false;
    this.phase = isObj ? 1 : 3;
  }

  popContainer() {
    if (this.depth > 0) this.depth -= 1;
    this.prevIdent = false;
    this.setDoneOrAfter();
  }

  enterUnquoted(isKey, isArr) {
    this.unquotedVal = true;
    this.unquotedIsKey = isKey;
    this.unquotedArrElem = isArr;
    this.prevIdent = false;
    this.scalarWord = "";
    this.scalarIdx = 0;
    this.numSawDigit = false;
  }

  scalarComplete() {
    return this.scalarWord !== ""
      ? this.scalarIdx === this.scalarWord.length
      : this.numSawDigit;
  }

  needsAmbiguousClose() {
    if (!this.sawToken) return false;
    if (this.depth > 0 || this.unquotedVal) return true;
    if (this.phase === 3 || this.phase === 2) return true;
    if (this.phase === 4) return !this.scalarComplete();
    return false;
  }

  onEnteredAmbiguousClose() {
    if (
      this.phase === 3 ||
      this.phase === 2 ||
      (this.phase === 4 && !this.scalarComplete())
    ) {
      this.enterUnquoted(false, false);
    }
  }

  clearAfterAmbiguousCloseMatch() {
    this.inString = false;
    this.escaped = false;
    this.inKeyString = false;
    this.lastStringChar = "";
    this.unquotedVal = false;
    this.unquotedIsKey = false;
    this.unquotedArrElem = false;
    this.prevIdent = false;
    if (
      this.phase === 3 ||
      this.phase === 2 ||
      (this.phase === 4 && !this.scalarComplete())
    ) {
      this.setDoneOrAfter();
    }
    this.scalarWord = "";
    this.scalarIdx = 0;
    this.numSawDigit = false;
  }

  openStr(isKey) {
    this.inString = true;
    this.escaped = false;
    this.inKeyString = isKey;
    this.lastStringChar = "";
    this.sawToken = true;
    this.prevIdent = false;
  }

  advance(ch, code) {
    if (this.inString) {
      if (this.escaped) this.escaped = false;
      else if (ch === "\\") this.escaped = true;
      else if (ch === '"') {
        this.inString = false;
        this.prevIdent = false;
        if (this.inKeyString) {
          if (this.lastStringChar === "{") this.pushContainer(true);
          else if (this.lastStringChar === "[") this.pushContainer(false);
          else if (this.lastStringChar === ":") this.phase = 3;
          else this.phase = 2;
        } else {
          this.setDoneOrAfter();
        }
        this.inKeyString = false;
        this.lastStringChar = "";
      } else {
        this.lastStringChar = ch;
      }
      return;
    }
    if (this.unquotedVal) {
      if (ch === '"') {
        const isKey = this.unquotedIsKey;
        this.unquotedVal = false;
        this.unquotedIsKey = false;
        this.unquotedArrElem = false;
        this.prevIdent = false;
        if (isKey) this.phase = 2;
        else this.setDoneOrAfter();
      } else if (ch === "}") {
        if (this.unquotedIsKey && this.topIsObj()) {
          this.unquotedVal = false;
          this.unquotedIsKey = false;
          this.popContainer();
        } else {
          this.unquotedArrElem = false;
        }
      } else if (ch === "]") {
        if (this.unquotedArrElem && this.depth > 0 && !this.topIsObj()) {
          this.unquotedVal = false;
          this.unquotedArrElem = false;
          this.popContainer();
        }
      } else if (ch === ":") {
        if (this.unquotedIsKey && this.topIsObj()) {
          this.unquotedVal = false;
          this.unquotedIsKey = false;
          this.phase = 3;
        } else {
          this.unquotedArrElem = false;
        }
      } else if (ch === "{" || ch === "[" || ch === "<" || ch === ">") {
        this.unquotedArrElem = false;
      }
      return;
    }
    if (this.phase === 4) {
      if (this.scalarWord !== "") {
        if (
          this.scalarIdx < this.scalarWord.length &&
          ch === this.scalarWord[this.scalarIdx]
        ) {
          this.scalarIdx += 1;
          return;
        }
      } else if (
        (code >= 48 && code <= 57) ||
        ch === "." ||
        ch === "e" ||
        ch === "E" ||
        ch === "+" ||
        ch === "-"
      ) {
        if (code >= 48 && code <= 57) this.numSawDigit = true;
        return;
      }
      const ok = this.scalarComplete();
      this.scalarWord = "";
      this.scalarIdx = 0;
      this.numSawDigit = false;
      if (ch === '"') {
        this.setDoneOrAfter();
        return;
      }
      if (!ok) {
        this.enterUnquoted(
          false,
          this.depth > 0 &&
            !this.topIsObj() &&
            ch !== "{" &&
            ch !== "}" &&
            ch !== ":" &&
            ch !== "<",
        );
        return;
      }
      this.setDoneOrAfter();
    }
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      this.prevIdent = false;
      return;
    }
    switch (this.phase) {
      case 0:
        if (ch === "{") {
          this.rootBareKeyQuote = false;
          this.pushContainer(true);
        } else if (ch === "[") {
          this.rootBareKeyQuote = false;
          this.pushContainer(false);
        } else if (ch === '"') {
          if (!this.prevIdent) {
            this.rootBareKeyQuote = false;
            this.openStr(false);
          } else {
            this.rootBareKeyQuote = true;
            this.prevIdent = false;
          }
        } else if (ch === ":") {
          if (this.rootBareKeyQuote) {
            this.rootBareKeyQuote = false;
            this.pushContainer(true);
            this.phase = 3;
          }
          this.prevIdent = false;
        } else if (ch === "}" || ch === "]") {
          this.rootBareKeyQuote = false;
          if (this.sawToken) this.enterUnquoted(false, false);
          this.prevIdent = false;
        } else {
          this.rootBareKeyQuote = false;
          this.prevIdent = isNameCharCode(code);
        }
        break;
      case 1:
        if (ch === '"') this.openStr(true);
        else if (ch === "}") {
          if (this.topIsObj()) this.popContainer();
          else this.enterUnquoted(false, false);
        } else this.enterUnquoted(true, false);
        break;
      case 2:
        if (ch === ":") {
          this.phase = 3;
          this.prevIdent = false;
        } else this.enterUnquoted(false, false);
        break;
      case 3: {
        const inArr = this.depth > 0 && !this.topIsObj();
        if (ch === '"') this.openStr(false);
        else if (ch === "{") this.pushContainer(true);
        else if (ch === "[") this.pushContainer(false);
        else if (ch === "]") {
          if (inArr) this.popContainer();
          else this.enterUnquoted(false, false);
        } else if (ch === "t") {
          this.phase = 4;
          this.scalarWord = "true";
          this.scalarIdx = 1;
          this.numSawDigit = false;
        } else if (ch === "f") {
          this.phase = 4;
          this.scalarWord = "false";
          this.scalarIdx = 1;
          this.numSawDigit = false;
        } else if (ch === "n") {
          this.phase = 4;
          this.scalarWord = "null";
          this.scalarIdx = 1;
          this.numSawDigit = false;
        } else if (ch === "-") {
          this.phase = 4;
          this.scalarWord = "";
          this.scalarIdx = 0;
          this.numSawDigit = false;
        } else if (code >= 48 && code <= 57) {
          this.phase = 4;
          this.scalarWord = "";
          this.scalarIdx = 0;
          this.numSawDigit = true;
        } else {
          this.enterUnquoted(
            false,
            inArr && ch !== "}" && ch !== ":" && ch !== "<",
          );
        }
        break;
      }
      case 5:
        if (ch === ",") this.phase = this.topIsObj() ? 1 : 3;
        else if (ch === "}") {
          if (this.topIsObj()) this.popContainer();
          else this.enterUnquoted(false, false);
        } else if (ch === "]") {
          if (!this.topIsObj()) this.popContainer();
          else this.enterUnquoted(false, false);
        } else if (ch === ":") {
          if (this.topIsObj()) this.phase = 3;
          else this.enterUnquoted(false, false);
        } else this.enterUnquoted(false, false);
        break;
      case 6:
        if (ch === "{") this.pushContainer(true);
        else if (ch === "[") this.pushContainer(false);
        else if (ch === ":") this.phase = 3;
        else if (ch === ",") this.phase = 1;
        else if (ch === "}" || ch === "]") this.enterUnquoted(false, false);
        else if (ch === '"') {
          if (!this.prevIdent) this.openStr(false);
          else this.prevIdent = false;
        } else this.prevIdent = isNameCharCode(code);
        break;
    }
  }
}

const SHARED_TOOL_JSON_TRACKER = new ToolJsonTracker();

function findTagBlockClose(
  text,
  contentStart,
  limit,
  openLower,
  closeLower,
  maxBlockBytes,
) {
  const charCap = Math.min(
    limit,
    contentStart + maxBlockBytes + closeLower.length,
  );
  const jm = SHARED_TOOL_JSON_TRACKER;
  jm.reset();
  let ambiguousClose = -1;
  let fallbackClose = -1;
  let steps = 0;
  let utf8Bytes = 0;

  for (let i = contentStart; i < charCap; i += 1) {
    steps += 1;
    const ch = text[i];
    if (ch === "<") {
      if (!jm.inString) {
        if (
          i + closeLower.length <= limit &&
          matchesAsciiCaseInsensitiveAt(text, i, closeLower)
        ) {
          if (ambiguousClose === -1 && !jm.needsAmbiguousClose()) {
            return { closePos: i, nested: false, exceeded: false, steps };
          }
          if (ambiguousClose === -1) {
            jm.onEnteredAmbiguousClose();
          } else {
            jm.clearAfterAmbiguousCloseMatch();
            if (jm.depth === 0) {
              return { closePos: i, nested: false, exceeded: false, steps };
            }
          }
          ambiguousClose = i;
          utf8Bytes += closeLower.length;
          steps += closeLower.length - 1;
          i += closeLower.length - 1;
          continue;
        }
        if (
          i + openLower.length <= limit &&
          matchesAsciiCaseInsensitiveAt(text, i, openLower)
        ) {
          if (
            ambiguousClose !== -1 &&
            isAllTurnSpaceSlice(text, ambiguousClose + closeLower.length, i)
          ) {
            return {
              closePos: ambiguousClose,
              nested: false,
              exceeded: false,
              steps,
            };
          }
          return { closePos: -1, nested: true, exceeded: false, steps };
        }
        const innerPriv = skipLeadingPrivateSpanAt(text, i, charCap);
        if (innerPriv) {
          steps += innerPriv.steps;
          const spanBytes = Buffer.byteLength(
            text.slice(i, innerPriv.endPos),
            "utf8",
          );
          utf8Bytes += spanBytes;
          if (utf8Bytes > maxBlockBytes) {
            return { closePos: -1, nested: false, exceeded: true, steps };
          }
          i = innerPriv.endPos - 1;
          continue;
        }
      } else if (ambiguousClose !== -1) {
        if (
          i + closeLower.length <= limit &&
          matchesAsciiCaseInsensitiveAt(text, i, closeLower)
        ) {
          ambiguousClose = i;
          jm.clearAfterAmbiguousCloseMatch();
          if (jm.depth === 0) {
            return { closePos: i, nested: false, exceeded: false, steps };
          }
          utf8Bytes += closeLower.length;
          steps += closeLower.length - 1;
          i += closeLower.length - 1;
          continue;
        }
        if (
          i + openLower.length <= limit &&
          matchesAsciiCaseInsensitiveAt(text, i, openLower)
        ) {
          if (
            isAllTurnSpaceSlice(text, ambiguousClose + closeLower.length, i)
          ) {
            return {
              closePos: ambiguousClose,
              nested: false,
              exceeded: false,
              steps,
            };
          }
          return { closePos: -1, nested: true, exceeded: false, steps };
        }
      } else if (
        fallbackClose === -1 &&
        i + closeLower.length <= limit &&
        matchesAsciiCaseInsensitiveAt(text, i, closeLower)
      ) {
        fallbackClose = i;
      }
    }
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      utf8Bytes += 1;
    } else if (code < 0x800) {
      utf8Bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < charCap) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        utf8Bytes += 4;
        i += 1;
        steps += 1;
      } else {
        utf8Bytes += 3;
      }
    } else {
      utf8Bytes += 3;
    }
    if (utf8Bytes > maxBlockBytes) {
      return { closePos: -1, nested: false, exceeded: true, steps };
    }
    jm.advance(ch, code);
  }
  if (fallbackClose !== -1 && ambiguousClose === -1) {
    const attempt = payloadLooksToolAttemptBounds(
      text,
      contentStart,
      fallbackClose,
    );
    steps += attempt.steps;
    if (!attempt.looksLikeAttempt) {
      return { closePos: fallbackClose, nested: false, exceeded: false, steps };
    }
  }
  return {
    closePos: -1,
    nested: false,
    exceeded: exceedsUtf8Bytes(text.slice(contentStart, limit), maxBlockBytes),
    steps,
  };
}

function findToolCallFenceClose(
  text,
  contentStart,
  limit,
  fenceChar,
  fenceLen,
  maxBlockBytes,
) {
  let lineCursor = contentStart;
  let steps = 0;
  let utf8Bytes = 0;
  while (lineCursor < limit) {
    const ind = readLineIndent(text, lineCursor, limit);
    steps += ind.steps;
    const p = ind.nextPos;
    if (!ind.hasTab && ind.spaces <= 3 && p < limit && text[p] === fenceChar) {
      let count = 0;
      while (p + count < limit && text[p + count] === fenceChar) {
        steps += 1;
        count += 1;
      }
      if (count >= fenceLen) {
        let k = p + count;
        while (k < limit && (text[k] === " " || text[k] === "\t")) {
          steps += 1;
          k += 1;
        }
        if (k === limit) {
          return {
            closeLineStart: lineCursor,
            closeEnd: limit,
            exceeded: false,
            steps,
          };
        }
        const w = lineBreakWidth(text, k, limit);
        if (w > 0) {
          return {
            closeLineStart: lineCursor,
            closeEnd: k + w,
            exceeded: false,
            steps: steps + w,
          };
        }
      }
    }
    let idx = lineCursor;
    while (idx < limit) {
      const w = lineBreakWidth(text, idx, limit);
      if (w > 0) {
        steps += w;
        utf8Bytes += w;
        idx += w;
        break;
      }
      steps += 1;
      const code = text.charCodeAt(idx);
      if (code < 0x80) utf8Bytes += 1;
      else if (code < 0x800) utf8Bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && idx + 1 < limit) {
        const low = text.charCodeAt(idx + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          utf8Bytes += 4;
          idx += 1;
          steps += 1;
        } else {
          utf8Bytes += 3;
        }
      } else {
        utf8Bytes += 3;
      }
      if (utf8Bytes > maxBlockBytes) {
        return { closeLineStart: -1, closeEnd: -1, exceeded: true, steps };
      }
      idx += 1;
    }
    lineCursor = idx;
    if (utf8Bytes > maxBlockBytes) {
      return { closeLineStart: -1, closeEnd: -1, exceeded: true, steps };
    }
  }
  return {
    closeLineStart: -1,
    closeEnd: -1,
    exceeded: utf8Bytes > maxBlockBytes,
    steps,
  };
}

/**
 * Single-pass strictly linear-time O(N) positive allowlist scanner for raw
 * local-model tool-call turns:
 * - Stage A: optional unindented (0..3 spaces, no tabs) leading private blocks
 * - Stage B: optional brief single-paragraph plain non-Markdown preamble
 * - Stage C: one or more top-level `<tool_call>`, `<|tool_call|>`, or
 *   fenced `tool_call` blocks separated only by ASCII whitespace to EOF.
 */
export function extractRawToolCallBlocks(
  text,
  {
    maxScanChars = RAW_TOOL_CALL_MAX_SCAN_CHARS,
    maxBlockChars = RAW_TOOL_CALL_MAX_BLOCK_CHARS,
    stats,
  } = {},
) {
  if (typeof text !== "string" || text.length === 0) {
    if (isPlainRecord(stats)) stats.steps = 0;
    return { blocks: [], malformed: false, exceededBounds: false };
  }
  if (exceedsUtf8Bytes(text, maxScanChars)) {
    if (isPlainRecord(stats)) stats.steps = 1;
    return { blocks: [], malformed: false, exceededBounds: true };
  }

  const limit = text.length;
  let steps = 0;
  let i = 0;
  let lineSpaces = 0;
  let lineHasTab = false;
  let lineStartOffset = 0;

  const finish = (blocks = [], malformed = false, exceededBounds = false) => {
    if (isPlainRecord(stats)) stats.steps = steps;
    return { blocks, malformed, exceededBounds };
  };

  const isStageCLineOpener = (pos) => {
    if (matchToolCallTagOpenAt(text, pos, limit)) return true;
    const probe = matchToolCallFenceOpenAt(text, pos, limit);
    steps += probe.steps;
    return Boolean(probe.header);
  };

  // Stage A: Optional unindented leading private reasoning/channel blocks.
  while (i < limit) {
    const ind = readLineIndent(text, i, limit);
    i = ind.nextPos;
    lineSpaces += ind.spaces;
    lineHasTab = lineHasTab || ind.hasTab;
    steps += ind.steps;
    if (i >= limit) return finish();
    const w = lineBreakWidth(text, i, limit);
    if (w > 0) {
      steps += w;
      i += w;
      lineSpaces = 0;
      lineHasTab = false;
      lineStartOffset = i;
      continue;
    }
    if (lineHasTab || lineSpaces >= 4) return finish();
    if (text[i] === "<") {
      const priv = skipLeadingPrivateSpanAt(text, i, limit);
      if (priv) {
        steps += priv.steps;
        i = priv.endPos;
        if (i >= limit) return finish();
        lineStartOffset = i;
        continue;
      }
    }
    break;
  }
  if (i >= limit) return finish();

  let stageCAtLineStart = true;
  let enterStageC = isStageCLineOpener(i);

  // Stage B: Optional single-paragraph plain non-Markdown preamble.
  if (!enterStageC) {
    let preambleClosedByBlank = false;
    while (i < limit) {
      if (preambleClosedByBlank) return finish();
      const startCheck = isDisallowedPreambleLineStart(text, i, limit);
      steps += startCheck.steps;
      if (startCheck.disallowed) return finish();
      const lineContentStart = i;
      while (i < limit) {
        const w = lineBreakWidth(text, i, limit);
        if (w > 0) {
          steps += w;
          i += w;
          break;
        }
        steps += 1;
        const ch = text[i];
        if (isDisallowedPreambleInlineChar(ch)) return finish();
        if (ch === "\\") {
          if (i + 1 >= limit) return finish();
          const nextCode = text.charCodeAt(i + 1);
          if (
            nextCode === 10 ||
            nextCode === 13 ||
            isAsciiPunctCode(nextCode)
          ) {
            return finish();
          }
        } else if (
          ch === "_" &&
          (!hasWordCharBefore(text, i, lineContentStart) ||
            !hasWordCharAfter(text, i + 1, limit))
        ) {
          return finish();
        }
        if (ch === "<") {
          if (matchToolCallTagOpenAt(text, i, limit)) {
            stageCAtLineStart = false;
            enterStageC = true;
            break;
          }
          return finish();
        }
        i += 1;
      }
      if (enterStageC || i >= limit) break;
      while (true) {
        lineStartOffset = i;
        const ind = readLineIndent(text, i, limit);
        i = ind.nextPos;
        lineSpaces = ind.spaces;
        lineHasTab = ind.hasTab;
        steps += ind.steps;
        if (i >= limit) return finish();
        const w = lineBreakWidth(text, i, limit);
        if (w > 0) {
          steps += w;
          i += w;
          preambleClosedByBlank = true;
          continue;
        }
        break;
      }
      if (lineHasTab || lineSpaces >= 4) return finish();
      if (isStageCLineOpener(i)) {
        stageCAtLineStart = true;
        enterStageC = true;
        break;
      }
    }
  }
  if (!enterStageC) return finish();

  // Stage C: Strictly one or more top-level raw tool-call blocks to EOF.
  const blocks = [];
  let canOpenFence = stageCAtLineStart;
  let currentLineStart = lineStartOffset;

  while (i < limit) {
    const tag = matchToolCallTagOpenAt(text, i, limit);
    if (tag) {
      steps += tag.openLower.length;
      const contentStart = i + tag.openLower.length;
      const closed = findTagBlockClose(
        text,
        contentStart,
        limit,
        tag.openLower,
        tag.closeLower,
        maxBlockChars,
      );
      steps += closed.steps;
      if (closed.nested || closed.closePos === -1) {
        return !closed.nested && closed.exceeded
          ? finish([], false, true)
          : finish([], true, false);
      }
      const raw = text.slice(contentStart, closed.closePos);
      if (exceedsUtf8Bytes(raw, maxBlockChars)) return finish([], false, true);
      const blockEnd = closed.closePos + tag.closeLower.length;
      blocks.push({ kind: tag.kind, start: i, end: blockEnd, raw });
      i = blockEnd;
    } else if (canOpenFence) {
      const fenceProbe = matchToolCallFenceOpenAt(text, i, limit);
      steps += fenceProbe.steps;
      if (!fenceProbe.header) return finish();
      if (!fenceProbe.header.hasNewline) return finish([], true, false);
      const blockStart = currentLineStart <= i ? currentLineStart : i;
      const closed = findToolCallFenceClose(
        text,
        fenceProbe.header.contentStart,
        limit,
        fenceProbe.header.fenceChar,
        fenceProbe.header.fenceLen,
        maxBlockChars,
      );
      steps += closed.steps;
      if (closed.exceeded) return finish([], false, true);
      if (closed.closeEnd === -1) return finish([], true, false);
      const raw = text.slice(
        fenceProbe.header.contentStart,
        closed.closeLineStart,
      );
      if (exceedsUtf8Bytes(raw, maxBlockChars)) return finish([], false, true);
      blocks.push({
        kind: "fenced_tool_call",
        start: blockStart,
        end: closed.closeEnd,
        raw,
      });
      i = closed.closeEnd;
    } else {
      return finish();
    }

    let crossedLine = i > 0 && (text[i - 1] === "\n" || text[i - 1] === "\r");
    if (crossedLine) currentLineStart = i;
    let indentSpaces = 0;
    let hasTabIndent = false;
    while (i < limit) {
      const w = lineBreakWidth(text, i, limit);
      if (w > 0) {
        steps += w;
        i += w;
        crossedLine = true;
        currentLineStart = i;
        indentSpaces = 0;
        hasTabIndent = false;
        continue;
      }
      if (text[i] === " " || text[i] === "\t") {
        steps += 1;
        if (crossedLine) {
          if (text[i] === "\t") hasTabIndent = true;
          else indentSpaces += 1;
        }
        i += 1;
        continue;
      }
      break;
    }
    if (i >= limit) break;
    if (text[i] === "<") {
      const endCap = Math.min(limit, i + RAW_TOOL_CALL_ANGLE_LIMIT);
      let boundaryLen = 0;
      for (let k = i + 1; k < endCap; k += 1) {
        if (text[k] === ">") {
          const parsed = parsePipeTokenBody(text.slice(i + 1, k));
          if (
            parsed &&
            (parsed.lowerCore === "end" || parsed.lowerCore === "return")
          ) {
            boundaryLen = k + 1 - i;
          }
          break;
        }
        if (!isNameCharCode(text.charCodeAt(k)) && text[k] !== "|") break;
      }
      if (boundaryLen > 0) {
        steps += boundaryLen;
        i += boundaryLen;
        while (i < limit) {
          if (
            text[i] === " " ||
            text[i] === "\t" ||
            text[i] === "\r" ||
            text[i] === "\n"
          ) {
            steps += 1;
            i += 1;
            continue;
          }
          const cp = text.codePointAt(i);
          const w = cp !== undefined && cp > 0xffff ? 2 : 1;
          if (!RAW_HARMONY_WS_OR_CF_RE.test(text.slice(i, i + w))) break;
          steps += w;
          i += w;
        }
        if (i < limit) return finish();
        break;
      }
    }
    if (i >= limit) break;
    if (crossedLine && (hasTabIndent || indentSpaces >= 4)) return finish();
    canOpenFence = crossedLine;
    if (matchToolCallTagOpenAt(text, i, limit)) continue;
    if (canOpenFence && matchToolCallFenceOpenAt(text, i, limit).header) {
      continue;
    }
    return finish();
  }

  return finish(blocks, false, false);
}

function unwrapSingleInnerJsonFence(body) {
  if (!body.startsWith("```") || !body.endsWith("```") || body.length < 7) {
    return body;
  }
  const firstNewline = body.indexOf("\n");
  if (firstNewline === -1) return body;
  const header = body
    .slice(3, firstNewline)
    .replace(/\r$/u, "")
    .trim()
    .toLowerCase();
  if (header !== "" && header !== "json") return body;
  const closeIdx = body.lastIndexOf("\n```");
  if (closeIdx === -1 || closeIdx + 4 !== body.length) return body;
  return body.slice(firstNewline + 1, closeIdx).trim();
}

function normalizeAndBoundJsonText(body, maxDepth) {
  const len = body.length;
  const out = [];
  let inString = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < len; i += 1) {
    const ch = body[i];
    const code = body.charCodeAt(i);
    if (inString) {
      if (escaped) {
        out.push(ch);
        escaped = false;
      } else if (ch === "\\") {
        out.push(ch);
        escaped = true;
      } else if (ch === '"') {
        out.push(ch);
        inString = false;
      } else if (ch === "\n") out.push("\\n");
      else if (ch === "\r") out.push("\\r");
      else if (ch === "\t") out.push("\\t");
      else if (code < 0x20) return null;
      else out.push(ch);
      continue;
    }
    if (ch === '"') {
      inString = true;
      out.push(ch);
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      if (depth > maxDepth) return null;
      out.push(ch);
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth < 0) return null;
      out.push(ch);
      continue;
    }
    if (ch === ",") {
      let nextIdx = i + 1;
      while (nextIdx < len) {
        const ws = body.charCodeAt(nextIdx);
        if (ws !== 32 && ws !== 9 && ws !== 10 && ws !== 13) break;
        nextIdx += 1;
      }
      if (nextIdx < len && (body[nextIdx] === "}" || body[nextIdx] === "]")) {
        continue;
      }
    }
    out.push(ch);
  }
  return inString || depth !== 0 ? null : out.join("");
}

function hasForbiddenPrototypeKeys(value, maxDepth) {
  const stack = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current.depth > maxDepth) return true;
    const val = current.value;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object") {
          stack.push({ value: item, depth: current.depth + 1 });
        }
      }
    } else if (val && typeof val === "object") {
      for (const key of Object.keys(val)) {
        if (RAW_TOOL_CALL_FORBIDDEN_KEYS.has(key)) return true;
        const child = val[key];
        if (child && typeof child === "object") {
          stack.push({ value: child, depth: current.depth + 1 });
        }
      }
    }
  }
  return false;
}

function parseSafeJsonObject(raw, { maxBlockChars, maxDepth }) {
  if (typeof raw !== "string") return null;
  let body = raw.trim();
  if (!body || exceedsUtf8Bytes(body, maxBlockChars)) return null;
  body = unwrapSingleInnerJsonFence(body);
  if (!body || exceedsUtf8Bytes(body, maxBlockChars)) return null;
  if (body[0] !== "{" && body[0] !== "[") return null;
  const normalized = normalizeAndBoundJsonText(body, maxDepth);
  if (normalized === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  return hasForbiddenPrototypeKeys(parsed, maxDepth) ? null : parsed;
}

function normalizeParsedToolCallEntry(entry, { maxBlockChars, maxDepth }) {
  if (!isPlainRecord(entry)) return null;
  const target =
    isPlainRecord(entry.function) && typeof entry.name !== "string"
      ? entry.function
      : entry;
  if (typeof target.name !== "string") return null;
  const name = target.name.trim();
  if (!name || name.length > RAW_TOOL_CALL_MAX_NAME_CHARS || /\s/u.test(name)) {
    return null;
  }
  const rawArgs =
    "arguments" in target
      ? target.arguments
      : "args" in target
        ? target.args
        : "parameters" in target
          ? target.parameters
          : undefined;
  let args;
  if (rawArgs === undefined || rawArgs === null) {
    args = {};
  } else if (typeof rawArgs === "string") {
    const trimmedArgs = rawArgs.trim();
    if (!trimmedArgs) {
      args = {};
    } else {
      const parsedArgs = parseSafeJsonObject(trimmedArgs, {
        maxBlockChars,
        maxDepth: Math.max(1, maxDepth - 1),
      });
      if (!isPlainRecord(parsedArgs)) return null;
      args = parsedArgs;
    }
  } else if (isPlainRecord(rawArgs)) {
    args = rawArgs;
  } else {
    return null;
  }
  return { name, arguments: args };
}

/**
 * Validates and minimally repairs a JSON tool-call payload extracted from a
 * raw `<tool_call>` block (handling trailing commas, unescaped newlines/tabs
 * in string literals, and stringified argument objects). Enforces strict byte,
 * depth, count, and prototype-pollution bounds and fails closed on non-JSON.
 */
export function repairRawToolCallJson(
  raw,
  {
    maxBlockChars = RAW_TOOL_CALL_MAX_BLOCK_CHARS,
    maxDepth = RAW_TOOL_CALL_MAX_JSON_DEPTH,
    maxCalls = RAW_TOOL_CALL_MAX_CALLS,
  } = {},
) {
  const parsed = parseSafeJsonObject(raw, { maxBlockChars, maxDepth });
  if (!parsed) return null;
  const rawEntries = Array.isArray(parsed) ? parsed : [parsed];
  if (rawEntries.length === 0 || rawEntries.length > maxCalls) return null;
  const normalized = [];
  for (const entry of rawEntries) {
    const call = normalizeParsedToolCallEntry(entry, {
      maxBlockChars,
      maxDepth,
    });
    if (!call) return null;
    normalized.push(call);
  }
  return normalized;
}

function spliceOutTextSpans(text, spans) {
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) out += text.slice(cursor, span.start);
    if (span.end > cursor) cursor = span.end;
  }
  out += text.slice(cursor);
  return out.replace(/\n{3,}/gu, "\n\n").trim();
}

function buildAllowedToolNameSet(pi) {
  const active =
    typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : undefined;
  if (!Array.isArray(active) || active.length === 0) return null;
  const allTools =
    typeof pi?.getAllTools === "function" ? pi.getAllTools() : undefined;
  const registered =
    Array.isArray(allTools) && allTools.length > 0
      ? new Set(
          allTools
            .map((tool) => (typeof tool?.name === "string" ? tool.name : ""))
            .filter(Boolean),
        )
      : null;
  const allowed = new Set();
  for (const name of active) {
    if (typeof name !== "string" || !name || name === "invalid_tool_call") {
      continue;
    }
    if (registered && !registered.has(name)) continue;
    allowed.add(name);
  }
  return allowed.size > 0 ? allowed : null;
}

/**
 * Repairs raw `<tool_call>` blocks emitted in assistant text by a local model
 * into structured Pi `toolCall` content blocks so Pi executes them through the
 * normal `tool_call` guard and permission-review pipeline. Evaluates all text
 * blocks as one combined turn text (matching Go `piMessageText`) and fails
 * closed on any cloud/BYOK model, unregistered or inactive tool name,
 * malformed payload, or bound violation.
 */
export function repairRawToolCallsFromMessage(
  message,
  pi,
  {
    model,
    maxScanChars = RAW_TOOL_CALL_MAX_SCAN_CHARS,
    maxBlockChars = RAW_TOOL_CALL_MAX_BLOCK_CHARS,
    maxCalls = RAW_TOOL_CALL_MAX_CALLS,
    maxDepth = RAW_TOOL_CALL_MAX_JSON_DEPTH,
  } = {},
) {
  if (!isLocalModelForRawToolCallRepair(model)) return undefined;
  if (
    !isPlainRecord(message) ||
    message.role !== "assistant" ||
    message.stopReason !== "stop" ||
    !Array.isArray(message.content) ||
    message.content.length === 0
  ) {
    return undefined;
  }
  const textSegments = [];
  let fullText = "";
  for (let idx = 0; idx < message.content.length; idx += 1) {
    const block = message.content[idx];
    if (isPlainRecord(block) && block.type === "toolCall") return undefined;
    if (
      isPlainRecord(block) &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.length > 0
    ) {
      const start = fullText.length;
      fullText += block.text;
      textSegments.push({ idx, start, end: fullText.length });
    }
  }
  if (!fullText) return undefined;
  const allowedTools = buildAllowedToolNameSet(pi);
  if (!allowedTools) return undefined;

  const scan = extractRawToolCallBlocks(fullText, {
    maxScanChars,
    maxBlockChars,
  });
  if (scan.exceededBounds || scan.malformed || scan.blocks.length === 0) {
    return undefined;
  }

  const repairedCalls = [];
  for (const candidate of scan.blocks) {
    const parsedCalls = repairRawToolCallJson(candidate.raw, {
      maxBlockChars,
      maxDepth,
      maxCalls: maxCalls - repairedCalls.length,
    });
    if (!parsedCalls || parsedCalls.length === 0) return undefined;
    for (const call of parsedCalls) {
      if (!allowedTools.has(call.name)) return undefined;
      repairedCalls.push(call);
      if (repairedCalls.length > maxCalls) return undefined;
    }
  }
  if (repairedCalls.length === 0) return undefined;

  const spansByBlockIndex = new Map();
  for (const seg of textSegments) {
    const localSpans = [];
    for (const span of scan.blocks) {
      if (span.end <= seg.start || span.start >= seg.end) continue;
      localSpans.push({
        start: Math.max(0, span.start - seg.start),
        end: Math.min(seg.end - seg.start, span.end - seg.start),
      });
    }
    if (localSpans.length > 0) spansByBlockIndex.set(seg.idx, localSpans);
  }

  const nextContent = [];
  for (let idx = 0; idx < message.content.length; idx += 1) {
    const block = message.content[idx];
    const spans = spansByBlockIndex.get(idx);
    if (!spans) {
      nextContent.push(block);
      continue;
    }
    const remainingText = spliceOutTextSpans(block.text, spans);
    if (remainingText.length > 0) {
      nextContent.push({ ...block, text: remainingText });
    }
  }

  const randomHex = randomBytes(6).toString("hex");
  for (let idx = 0; idx < repairedCalls.length; idx += 1) {
    const call = repairedCalls[idx];
    nextContent.push({
      type: "toolCall",
      id: `repaired_tc_${randomHex}_${idx + 1}`,
      name: call.name,
      arguments: call.arguments,
    });
  }

  return {
    message: { ...message, content: nextContent, stopReason: "toolUse" },
    repairedCount: repairedCalls.length,
  };
}

/**
 * Registers the `message_end` hook that recovers valid raw `<tool_call>` text
 * blocks emitted by local models into structured Pi tool calls before the
 * agent loop inspects `message.content`.
 */
export function registerLocalRawToolCallRepair(pi) {
  if (typeof pi?.on !== "function") return false;
  pi.on("message_end", (event, ctx) => {
    const repaired = repairRawToolCallsFromMessage(event?.message, pi, {
      model: ctx?.model,
    });
    return repaired ? { message: repaired.message } : undefined;
  });
  return true;
}

// The Daemon loads this extension for every Pi Run to enforce bash pipefail,
// the shell-text-hook check (POSIX bash and Windows PowerShell), the
// consecutive shell failure loop guard, permission review, managed MCP
// servers, and the Windows PowerShell UTF-8 override. The review hook stays on
// because a resident Pi process may serve a reviewed Run after an unreviewed
// one. A call a shell guard refuses never reaches review, and a refused call is
// neither run nor rewritten.
export default async function managedExtension(
  pi,
  { platform = process.platform } = {},
) {
  registerWindowsPowerShellTool(pi, { platform });
  registerWindowsBashTool(pi, { platform });
  const warmupRequest = parseWarmupRequest(warmupEnvRaw);
  const isPrefixWarmup = Boolean(warmupRequest) || omlxWarmupEnabled;
  registerProviderRequestTelemetry(pi);
  registerNetworkObservation(pi);
  registerKvCacheTelemetry(pi);
  const failureLoop = createFailureLoopTracker();
  registerCompactionGuard(pi, { failureLoop });
  let descriptor;
  if (!isPrefixWarmup && prefillProgressEnvRaw) {
    try {
      descriptor = JSON.parse(prefillProgressEnvRaw);
    } catch {
      // Progress is optional and cannot prevent a foreground turn.
    }
  }
  if (!registerPrefillProgressTelemetry(pi, { enabled: true, descriptor })) {
    // Disabled runs and isolated warm-ups never inherit opt-ins from managed model defaults.
    getForegroundRequestGuard(pi).onHeaders((event, ctx) => {
      if (isManagedRequestModel(ctx?.model)) {
        stripProgressHeader(event?.headers, ctx.model.headers);
      }
    });
  }
  registerSkydivePriorityHeaders(pi, { priority: skydivePriorityEnvRaw });
  const uiMaskHooks = {};
  if (warmupRequest) {
    registerWarmupHooks(pi, warmupRequest);
  } else if (omlxWarmupEnabled) {
    registerOMLXPrefixWarmupHooks(pi);
  } else {
    registerOMLXRequestTracking(pi);
    if (omlxCacheOffEnabled) {
      registerOMLXCacheOffHooks(pi);
    }
    registerLocalRawToolCallRepair(pi);
    registerIncompleteResponseGuard(pi);
    registerUiObservationMasking(pi, { hookOut: uiMaskHooks });
    registerThinkingBudgetGears(pi);
  }
  let uiModeActive = false;
  pi.on("session_start", (event) => {
    if (
      !event?.reason ||
      event.reason === "new" ||
      event.reason === "fork" ||
      event.reason === "startup"
    ) {
      uiModeActive = false;
    }
    return undefined;
  });
  let cachedPowerShell51;
  const isPowerShell51 = () => {
    if (cachedPowerShell51 === undefined) {
      cachedPowerShell51 = isWindowsPowerShell51({ platform });
    }
    return cachedPowerShell51;
  };
  pi.on("tool_call", async (event, ctx) => {
    if (isPrefixWarmup) {
      return { block: true, reason: "prefix warmup does not execute tools" };
    }
    const blocked =
      repairAndValidateToolCallInput(event, pi) ??
      refuseNonSeekableStdinRead(event, {
        platform,
        cwd: ctx?.cwd ?? process.cwd(),
      }) ??
      (await refuseRewrittenShellText(event, shellTextHook, {
        isPowerShell51,
        platform,
      })) ??
      failureLoop.beforeToolCall(event) ??
      (await reviewToolCall(event, ctx.ui, ctx.signal));
    if (blocked) return blocked;
    if (isComputerUiToolName(event?.toolName)) {
      uiModeActive = true;
    }
    failureLoop.onToolStart(event);
    enablePipefail(event);
    uiMaskHooks.onToolCall?.(event);
    return undefined;
  });
  pi.on("tool_result", (event) => failureLoop.onToolResult(event));
  if (!isPrefixWarmup) {
    registerSmallWindowToolOutputGuard(pi);
  }
  // Pi delivers steers without firing before_agent_start.
  pi.on("message_end", ({ message }) => {
    if (message?.role === "user") failureLoop.reset();
  });
  pi.on("turn_end", (event) => failureLoop.onTurnEnd(event));
  pi.on("agent_settled", (event, ctx) => {
    // terminate leaves stopReason as toolUse. Only signal a failure after
    // Pi has drained any queued user input, before the RPC settlement frame.
    if (failureLoop.stopped && !event.aborted) {
      ctx?.ui?.setStatus?.("linger.repeat_loop", "blocked");
    }
    failureLoop.reset();
  });
  let managedMcpHandle = null;
  if (process.env.LINGER_PI_MANAGED_MCP_CONFIG) {
    // Register before mountManagedMcp so context-aware computer server
    // exposure updates before createMcpExtension's before_agent_start waits
    // for direct servers and renders the mcp_servers prompt section.
    pi.on("before_agent_start", (event, ctx) => {
      if (!managedMcpHandle) {
        return undefined;
      }
      const modelWindow = positiveInt(ctx?.model?.contextWindow);
      const uiActive =
        !isPrefixWarmup &&
        hasStructuredUiContext({
          prompt: event?.prompt,
          images: event?.images,
          messages: ctx?.sessionManager?.getBranch?.(),
          uiModeActive,
        });
      if (
        managedMcpHandle.needsSyncForTurn({
          model: ctx?.model,
          contextWindow: modelWindow,
          uiActive,
        })
      ) {
        return managedMcpHandle
          .sync({
            model: ctx?.model,
            contextWindow: modelWindow,
            uiActive,
          })
          .then(() => undefined);
      }
      return undefined;
    });
    if (typeof pi.registerTool === "function") {
      const { createToolSearchExtension } = getPiSdk();
      if (typeof createToolSearchExtension === "function") {
        createToolSearchExtension()(pi);
      }
    }
    managedMcpHandle = await mountManagedMcp(
      pi,
      process.env.LINGER_PI_MANAGED_MCP_CONFIG,
      managedMcpExtension,
      {
        onAdoptedSync: () => {
          uiModeActive = false;
        },
      },
    );
  }
  // Register after mountManagedMcp so createMcpExtension's before_agent_start
  // (waitForDirectServers) finishes initialize + tools/list + registerTool
  // before we sort active tool names or validate warm-up readiness.
  pi.on("before_agent_start", (event, ctx) => {
    failureLoop.reset();
    const applyActiveTools = () => {
      if (
        typeof pi.getActiveTools !== "function" ||
        typeof pi.setActiveTools !== "function"
      ) {
        return undefined;
      }
      let current = pi.getActiveTools();
      if (
        process.env.LINGER_PI_MANAGED_MCP_CONFIG &&
        typeof pi.getMcpServers === "function"
      ) {
        const servers = pi.getMcpServers();
        // Always start each new Run (prompt) with deferred MCP tools unloaded,
        // covering resident Pi reuse (when sync() is skipped) and session resumes
        // (where Pi restores previously loaded tools from the transcript).
        const { next, hasDirect, hasDeferred } = computeDeferredActiveTools(
          pi,
          servers,
          current,
        );
        current = next;
        if (isPrefixWarmup) {
          const missingDirect =
            hasDirect && !current.some((name) => name.startsWith("mcp__"));
          const missingDeferred =
            hasDeferred && !current.includes("tool_search");
          if (missingDirect || missingDeferred) {
            ctx?.ui?.notify?.(
              "Managed MCP tools did not register before prefix warm-up",
              "error",
            );
            ctx?.abort?.();
            return undefined;
          }
        }
      }
      applyOrderedActiveTools(pi, sortActiveToolNames(current));
      return undefined;
    };
    const modelWindow = positiveInt(ctx?.model?.contextWindow);
    const uiActive =
      !isPrefixWarmup &&
      hasStructuredUiContext({
        prompt: event?.prompt,
        images: event?.images,
        messages: ctx?.sessionManager?.getBranch?.(),
        uiModeActive,
      });
    if (
      managedMcpHandle &&
      managedMcpHandle.needsSyncForTurn({
        model: ctx?.model,
        contextWindow: modelWindow,
        uiActive,
      })
    ) {
      return managedMcpHandle
        .sync({
          model: ctx?.model,
          contextWindow: modelWindow,
          uiActive,
        })
        .then(() => applyActiveTools());
    }
    return applyActiveTools();
  });
}
