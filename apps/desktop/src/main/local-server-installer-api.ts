import { realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  formatGpuMemoryShortfall,
  type GpuMemoryShortfall,
  gpuMemoryShortfall,
  normalizeFailurePunctuation,
} from "@linger/local-installation/localmodels-failure";
import {
  GROUP_ID_PATTERN,
  SETUP_ENGINES,
  SETUP_ENGINE_DISPLAY_NAMES,
  SETUP_FITS,
  SETUP_MEMORY_KINDS,
  SETUP_OFFLOAD_MODES,
  SETUP_QUANT_FIDELITIES,
  SETUP_QUANT_METHODS,
  SETUP_UNAVAILABLE_CODES,
  parseRecommendationReasons,
  parseSetupModelEnum,
  sanitizeBaselineComparison,
} from "@linger/local-installation/setup-models";
import { LIBRARY_MODEL_ID } from "@linger/local-installation/setup-plan";
import {
  windowsPrivateRefusal,
  type WindowsPrivateRefusal,
} from "@linger/local-installation/windows-private";

import type {
  SetupByokConfig,
  SetupByokProtocol,
  SetupModelOption,
  SetupProfile,
  SetupTransferSubject,
} from "../shared/setup.js";
import type { DesktopConfig } from "./config.js";
import { answers, pollDelayMs } from "./local-server-archive-fs.js";
import { parseSetCookie } from "./local-server-auth.js";
import type { Logger } from "./log.js";
import { LOCAL_INSTANCE } from "./modules.js";
import { parseServerUrl } from "./navigation.js";
import type { ProviderKeyChanges } from "./provider-keys.js";
import type { DefaultWorkspaceGrantFailure } from "./workspace-grants.js";

// A download under way: its bytes so far and in all, and the rate when the
// source reports one. partial: the counts cover only the file downloading
// now, so nothing says what remains.
export interface Transfer {
  readonly completed: number;
  readonly total?: number;
  readonly bytesPerSecond?: number;
  readonly partial?: boolean;
  // What the bytes are; `bundled` copies from the package, with no network.
  readonly subject?: SetupTransferSubject;
  readonly name?: string;
}

// What to install, chosen on the setup page; the installer applies it at once.
export interface LocalServerPlan {
  // "local" runs tasks on an inference model deployed on this computer.
  readonly runtime:
    | "recommended"
    | "codex"
    | "claude"
    | "pi"
    | "antigravity"
    | "local";
  // Optional BYOK configuration connected directly to Linger's bundled Pi.
  readonly byok?: SetupByokConfig;
  // Provider keys edited on the page, saved before the installer runs.
  readonly keys?: ProviderKeyChanges;
  // Other subscription runtimes signed in here that the installation also
  // configures beside the one it runs by default (codex, claude, or antigravity).
  readonly linkedRuntimes?: readonly ("codex" | "claude" | "antigravity")[];
  // The local model picked on the page (`<catalog id>:<quant>`); the local
  // runtime installs exactly it.
  readonly localModel?: string;
  // Optional profile (name and avatar data URL) to apply once signed in.
  readonly profile?: SetupProfile;
}

// The steps the setup page shows, in order. "download" shows only when
// something big is downloaded: the source package.
// "signin" shows only when the AI runtime has no sign-in on this computer.
export const LOCAL_STEPS = [
  "prepare",
  "download",
  "services",
  "workspace",
  "signin",
  "connect",
  "agents",
] as const;
export type LocalServerStep = (typeof LOCAL_STEPS)[number];

export type LocalRuntime = "codex" | "claude" | "pi" | "antigravity";

// unavailable: no native sign-in for this runtime; timed_out: nobody
// finished it in time; ended: the login stopped without a sign-in.
export type RuntimeLoginReason = "unavailable" | "timed_out" | "ended";

// Why an installation stopped, for failures the setup page words itself:
// the runtime lookup outlasted RUNTIME_LOOKUP_LIMIT_MS, the installer
// stopped answering while that lookup ran or while the job ran, or the
// graphics card lacked the free memory the local model needs.
export type LocalServerFailure =
  | "runtime_lookup_timed_out"
  | "runtime_lookup_unreachable"
  | "installer_unreachable"
  | "local_model_gpu_memory";

// Codex's two logins: browser calls back to this computer, so the browser
// must run here; device shows a code to enter in any browser, which needs
// device-code sign-in turned on in the person's ChatGPT settings.
export type RuntimeLoginMethod = "browser" | "device";

// The single JSON line `installer.js --resume` prints.
export interface ResumeOutcome {
  code: number;
  message: string;
  details?: {
    source?: unknown;
    origin?: unknown;
    stage?: unknown;
    substep?: unknown;
    commandName?: unknown;
    elapsedMs?: unknown;
    timeoutMs?: unknown;
    idleTimeoutMs?: unknown;
    retryable?: unknown;
    code?: unknown;
    causeCode?: unknown;
    reasons?: unknown;
    // Why a saved BYOK source's gateway did not come back: `{ code, message }`.
    byokGateway?: unknown;
    // Why local models did not come back on resume: `{ code, message, reasons? }`.
    localModelsDegraded?: unknown;
  };
  runtime?: InstanceRuntime;
  // Resume stderr is not piped (detached services could hold it open), so
  // the runtime lookup's stage timings ride in the outcome instead.
  runtimeLookupTimings?: unknown;
  // Warm/cold resume breakdown from installer.js --resume, when reported.
  resumeTimings?: unknown;
}

export interface RuntimeLookupTimingFields {
  config_ms: number;
  runtime_ms: number;
  local_models_ms: number;
  tool_ms: number;
  total_ms: number;
}

export interface ResumeTimingFields {
  path: "warm" | "cold";
  probe_ms: number;
  total_ms: number;
  restore_local_models_ms?: number;
  restore_byok_gateway_ms?: number;
  cold_start_ms?: number;
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

// The installer's resume stage timings, or undefined unless the required
// fields have valid shapes; older installers omit this completely.
export function resumeTimingFields(
  value: unknown,
): ResumeTimingFields | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const {
    path: resumePath,
    probeMs,
    totalMs,
    restoreLocalModelsMs,
    restoreByokGatewayMs,
    coldStartMs,
  } = value as Record<string, unknown>;
  if (resumePath !== "warm" && resumePath !== "cold") return undefined;
  const probe = nonNegativeFinite(probeMs);
  const total = nonNegativeFinite(totalMs);
  if (probe === undefined || total === undefined) return undefined;
  const restoreLocalModels = nonNegativeFinite(restoreLocalModelsMs);
  const restoreByokGateway = nonNegativeFinite(restoreByokGatewayMs);
  const coldStart = nonNegativeFinite(coldStartMs);
  return {
    path: resumePath,
    probe_ms: probe,
    total_ms: total,
    ...(restoreLocalModels !== undefined
      ? { restore_local_models_ms: restoreLocalModels }
      : {}),
    ...(restoreByokGateway !== undefined
      ? { restore_byok_gateway_ms: restoreByokGateway }
      : {}),
    ...(coldStart !== undefined ? { cold_start_ms: coldStart } : {}),
  };
}

// The installer's runtime lookup timings, or undefined unless every stage is
// a finite number; an older or newer installer must never fail the caller.
export function runtimeLookupTimingFields(
  value: unknown,
): RuntimeLookupTimingFields | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { config, runtime, localModels, tool, total } = value as Record<
    string,
    unknown
  >;
  const stages = [config, runtime, localModels, tool, total];
  if (!stages.every((ms) => typeof ms === "number" && Number.isFinite(ms)))
    return undefined;
  return {
    config_ms: config as number,
    runtime_ms: runtime as number,
    local_models_ms: localModels as number,
    tool_ms: tool as number,
    total_ms: total as number,
  };
}

// The installer's `installer.runtime_lookup_timings` stderr event as log
// fields, keyed on the event name rather than the line's wording.
export function installerTimingEvent(
  line: string,
): (RuntimeLookupTimingFields & { instance?: string }) | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const { event, instance, timings } = parsed as Record<string, unknown>;
  if (event !== "installer.runtime_lookup_timings") return undefined;
  const fields = runtimeLookupTimingFields(timings);
  if (!fields) return undefined;
  return { ...(typeof instance === "string" ? { instance } : {}), ...fields };
}

export function parseResumeOutcomeLine(
  line: string,
): ResumeOutcome | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { code?: unknown }).code === "number" &&
      Number.isFinite((parsed as { code: number }).code)
    )
      return parsed as ResumeOutcome;
  } catch {
    // Ignore non-JSON lines from installer logs or detached grandchildren.
  }
  return undefined;
}

// Scans stdout lines in reverse for the last valid ResumeOutcome JSON object so
// trailing non-JSON log lines from detached grandchildren never break parsing.
export function parseResumeOutcome(
  output: string,
  requireNewline = false,
): ResumeOutcome | undefined {
  const lines = output.split("\n");
  const end = requireNewline ? lines.length - 1 : lines.length;
  for (let index = end - 1; index >= 0; index--) {
    const outcome = parseResumeOutcomeLine(lines[index]!);
    if (outcome) return outcome;
  }
  return undefined;
}

export interface LocalRecord {
  // The installer home.
  readonly home: string;
  readonly repo: string;
  readonly origin: string;
  // The version of the app that unpacked `repo`; a record without one was
  // written by an app older than any that reads it.
  readonly version?: string;
}

// This computer as the server's Local Computers list reports it.
export interface ReportedComputer {
  readonly computer_id?: string;
  readonly status?: string;
  readonly upgrade_required?: boolean;
  readonly runtimes?: readonly {
    readonly type?: string;
    readonly status?: string;
    readonly message?: string;
    readonly models?: readonly unknown[];
  }[];
  readonly workspace_grants?: readonly { readonly mode?: string }[];
}

export const RUNTIME_NAMES: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  pi: "Pi",
  antigravity: "Antigravity",
};

const RUNTIME_STATES: Record<string, string> = {
  not_installed: "not found on this computer",
  authentication_required: "not signed in",
  incompatible: "version not supported",
  error: "check failed",
  unknown: "not checked yet",
};

// Server-reported diagnostic explaining why TeamHub skipped or failed creating
// the Human's Another Me on GET /v0/tenants/{tenantId}/another-me.
export interface AnotherMePlacementRuntimeStatus {
  readonly type?: string;
  readonly status?: string;
  readonly model_count?: number;
  readonly message?: string;
}

export interface AnotherMePlacementBlocker {
  readonly reason?: string;
  readonly computer_id?: string;
  readonly runtimes?: readonly AnotherMePlacementRuntimeStatus[];
}

export const anotherMeProgressMessage = (
  blocker: AnotherMePlacementBlocker | undefined,
): string => {
  switch (blocker?.reason) {
    case "no_online_computer":
      return "Waiting for this computer to connect…";
    case "computer_upgrade_required":
      return "Waiting for an updated Computer service…";
    case "no_writable_workspace_grant":
      return "Waiting for a writable workspace folder…";
    case "no_ready_runtime_with_models":
      return "Waiting for a signed-in AI runtime…";
    case "create_failed":
      return "Retrying Another Me setup…";
    default:
      return "Preparing your Another Me…";
  }
};

export const defaultWorkspaceGrantFailed = (
  failure: DefaultWorkspaceGrantFailure,
): string =>
  `LingerX could not create its default workspace folder (${failure.directory}): ${failure.error.replace(/[.\s]+$/, "")}. Choose a writable folder in LingerX Settings, then try again.`;

// Why setup gave up on the Another Me. The server creates it once this
// computer is online, shares a writable folder and reports a signed-in
// runtime with a model; `computer` is what the server last heard from this
// computer, undefined when it does not list it, null when the list could not
// be read.
export const computerServiceFailed = (reason: string): string =>
  `The Computer service on this computer cannot start: ${reason.replace(/[.\s]+$/, "")}. computer-daemon.log in the logs has details.`;

export function computerNotOnline(
  computer: ReportedComputer | undefined,
): string {
  if (!computer)
    return "This computer did not come online on LingerX: the server does not list this computer. Choose Reconnect This Computer in the LingerX tray menu, then try again.";
  if (computer.status !== "online")
    return "This computer did not come online on LingerX: its Computer service is not connected. computer-daemon.log in the logs says why.";
  if (computer.upgrade_required)
    return "This computer's Computer service is too old for the server. Update LingerX, then try again.";
  return "This computer did not come online on LingerX.";
}

const formatMissingRuntimes = (
  runtimes: readonly {
    readonly type?: string;
    readonly status?: string;
    readonly message?: string;
  }[],
): string => {
  const found = runtimes.map((runtime) => {
    const name = RUNTIME_NAMES[runtime.type ?? ""] ?? runtime.type;
    const state =
      runtime.status === "ready"
        ? "signed in but reports no models"
        : (RUNTIME_STATES[runtime.status ?? ""] ?? runtime.status);
    return `${name}: ${state}${runtime.message ? ` (${runtime.message})` : ""}`;
  });
  return [
    "No signed-in AI runtime is reported by this computer.",
    ...(found.length ? [`It found ${found.join("; ")}.`] : []),
    "Install Codex or Claude Code and sign in to it in a terminal (codex login, or claude), then restart LingerX and try again.",
  ].join(" ");
};

export const anotherMeMissing = (
  computer: ReportedComputer | undefined | null,
  timeoutMs: number,
  blocker?: AnotherMePlacementBlocker,
  defaultGrantFailure?: DefaultWorkspaceGrantFailure,
): string => {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  const waited = `Your Another Me was not created after ${minutes} minute${minutes === 1 ? "" : "s"}. The server creates it once this computer is connected with a signed-in AI runtime (Codex, Claude Code or Pi).`;
  const reason = ((): string => {
    switch (blocker?.reason) {
      case "no_online_computer":
        return "The server sees this computer as offline: its Computer service is not connected. computer-daemon.log in the logs says why.";
      case "computer_upgrade_required":
        return "This computer's Computer service is too old for the server. Update LingerX, then try again.";
      case "no_writable_workspace_grant":
        return defaultGrantFailure
          ? defaultWorkspaceGrantFailed(defaultGrantFailure)
          : "This computer shares no folder that agents can write to.";
      case "no_ready_runtime_with_models":
        return formatMissingRuntimes(
          blocker.runtimes?.length
            ? blocker.runtimes
            : (computer?.runtimes ?? []),
        );
      case "create_failed":
        return "This computer reports a signed-in runtime, but the server did not create the Another Me; the server log says why (another_me.create_failed).";
    }
    if (
      defaultGrantFailure &&
      (!computer ||
        !computer.workspace_grants?.some(
          (grant) => grant.mode === "workspace-write",
        ))
    )
      return defaultWorkspaceGrantFailed(defaultGrantFailure);
    if (computer === null)
      return "LingerX could not read this computer's status from the server.";
    if (!computer)
      return "The server does not list this computer: it never connected, or it shares no folder with agents. Choose Reconnect This Computer in the LingerX tray menu, then try again.";
    if (computer.status !== "online")
      return "The server sees this computer as offline: its Computer service is not connected. computer-daemon.log in the logs says why.";
    if (computer.upgrade_required)
      return "This computer's Computer service is too old for the server. Update LingerX, then try again.";
    if (
      !computer.workspace_grants?.some(
        (grant) => grant.mode === "workspace-write",
      )
    )
      return "This computer shares no folder that agents can write to.";
    const runtimes = computer.runtimes ?? [];
    if (
      runtimes.some(
        (runtime) => runtime.status === "ready" && runtime.models?.length,
      )
    )
      return "This computer reports a signed-in runtime, but the server did not create the Another Me; the server log says why (another_me.create_failed).";
    return formatMissingRuntimes(runtimes);
  })();
  return `${waited}\n${reason}`;
};

interface Job {
  readonly runtime?: InstanceRuntime;
  readonly setupChoice?: string;
  readonly localModel?: string;
  readonly id: string;
  readonly instance: string;
  readonly state: string;
  readonly createdAt: string;
  readonly preparation?: string;
  readonly stage?: string;
  readonly message?: string;
  readonly origin?: string;
  readonly errorCode?: string;
  readonly errorCauseCode?: string;
  readonly errorReasons?: readonly string[];
  // How much GPU memory was free and needed when that stopped the local model.
  readonly errorGpuMemory?: GpuMemoryShortfall;
  // The deployment the installer asks to approve before a local model.
  readonly localModelsPlan?: { readonly planId: string };
  readonly stages: readonly {
    readonly id: string;
    readonly state: string;
    readonly progress?: {
      readonly completed: number;
      readonly total?: number;
      readonly unit?: string;
      readonly bytesPerSecond?: number;
      readonly partial?: boolean;
      readonly subject?: SetupTransferSubject;
      readonly name?: string;
    };
  }[];
}

// Where each installer stage sits among the steps the setup page shows, as
// the share of that step it starts and ends at.
export const STAGES: Record<
  string,
  readonly [LocalServerStep, number, number]
> = {
  preflight: ["download", 0.1, 0.2],
  release: ["download", 0.2, 0.3],
  images: ["download", 0.3, 1],
  runtime: ["services", 0, 0.25],
  services: ["services", 0.25, 1],
  account: ["workspace", 0, 1],
  computer: ["workspace", 1, 1],
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
export const ORPHANED_SERVER_PROBE_MS = 1_500;

export const canonicalPath = (file: string): Promise<string> =>
  realpath(file).catch(() => path.resolve(file));

// Whether Desktop's saved server config belongs to a Desktop-managed local
// server rather than a remote team server or an external developer server.
export function isManagedLocalServerConfig(
  config: Pick<
    DesktopConfig,
    "serverUrl" | "localServer" | "preferredRuntime" | "runtimeEnvironment"
  >,
): boolean {
  if (!config.serverUrl) return false;
  let hostname: string;
  try {
    hostname = new URL(config.serverUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(hostname)) return false;
  if (config.localServer === true) return true;
  if (config.localServer === false) return false;
  return Boolean(config.preferredRuntime || config.runtimeEnvironment);
}

// Done: services run and the owner exists. A runtime sign-in still missing
// is the setup page's own step.
export const finished = (job: Job): boolean =>
  !!job.origin &&
  (job.state === "succeeded" ||
    (job.state === "waiting_user" &&
      job.errorCode === "RUNTIME_AUTH_REQUIRED"));

// The runtime has no sign-in on this computer. The desktop connects the
// Computer itself (--external-computer), so the job succeeds and only its
// runtime stage waits; an installation that connects one ends waiting with
// RUNTIME_AUTH_REQUIRED instead.
export const signInRequired = (job: Job): boolean =>
  job.errorCode === "RUNTIME_AUTH_REQUIRED" ||
  job.stages.some(
    (stage) => stage.id === "runtime" && stage.state === "waiting_user",
  );

// Why a local model could not be deployed after all.
const LOCAL_MODEL_FAILURES = new Set([
  "LOCAL_MODELS_APPROVAL_REQUIRED",
  "LOCAL_MODELS_UNAVAILABLE",
  "LOCAL_MODELS_RECOVERY_REQUIRED",
  "GPU_SHARING_REVOCATION_FAILED",
]);

// What works from the start-failure page when the local model stops a
// restart: a restart applies the approved plan again, but only setup can
// approve a new one or switch the runtime.
export const RESUME_REPLAN_ACTION =
  "Set Up Again to review a new plan or choose another AI runtime.";
export const RESUME_ACTIONS: Record<string, string> = {
  LOCAL_MODELS_RECOVERY_REQUIRED:
    "Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
  LOCAL_MODELS_APPROVAL_REQUIRED:
    "Set Up Again to review the local model plan or choose another AI runtime.",
};
// Upstream stack guard codes where re-applying the same saved plan without
// replanning cannot succeed (for example after a localmodels kit or catalog
// update, or when the saved plan no longer fits).
export const REPLAN_ONLY_CAUSES = new Set([
  "STACK_REPLAN_FAILED",
  "STACK_PLAN_CHANGED",
  "STACK_APPROVAL_MISMATCH",
  "STACK_PLAN_INVALID",
]);
// Upstream apply failures where re-applying the same approved plan resumes
// interrupted downloads or component setup without replanning over the network.
// Low free GPU memory is not one: the GPU is still busy a moment later, and a
// new plan can pick a model that fits what is free now.
const RETRY_APPLY_CAUSES = new Set([
  "STACK_COMPONENT_FAILED",
  "STACK_APPLY_INTERRUPTED",
]);
// Upstream cause codes saying the graphics card lacks the memory the local
// model needs. A library refusal on a GPU pool (for example LOAD_NO_ROOM)
// says so through the job's errorGpuMemory instead; only these blame GPU
// memory.
const GPU_MEMORY_CAUSES = new Set([
  "INSUFFICIENT_VRAM",
  "VRAM_INSUFFICIENT",
  "STACK_VRAM_INSUFFICIENT",
]);
function gpuMemoryFailure(
  job: Pick<Job, "errorCauseCode" | "errorGpuMemory">,
): boolean {
  return (
    (!!job.errorCauseCode && GPU_MEMORY_CAUSES.has(job.errorCauseCode)) ||
    !!gpuMemoryShortfall(
      job.errorGpuMemory?.freeBytes,
      job.errorGpuMemory?.requiredBytes,
    )
  );
}
// The installer's job JSON is checked again before its counts are shown.
function gpuMemoryGuidance(shortfall: GpuMemoryShortfall | undefined): string {
  const counts = gpuMemoryShortfall(
    shortfall?.freeBytes,
    shortfall?.requiredBytes,
  );
  return `The graphics card doesn't have enough free memory for this local model${counts ? ` (${formatGpuMemoryShortfall(counts)})` : ""}. Close programs that use the GPU and try again, or choose another AI runtime.`;
}

// A failed installer job as an error; carries the installer's failing stage
// and structured error codes for diagnostics, plus low free GPU memory counts
// so the setup page says it in the person's language.
function installJobError(
  job: Pick<
    Job,
    | "stage"
    | "errorCode"
    | "errorCauseCode"
    | "errorReasons"
    | "errorGpuMemory"
    | "message"
  >,
): Error {
  const error = new Error(formatInstallJobFailure(job));
  const gpuMemory =
    (job.errorCode === "LOCAL_MODELS_UNAVAILABLE" ||
      job.errorCode === "LOCAL_MODELS_RECOVERY_REQUIRED") &&
    gpuMemoryFailure(job);
  const counts = gpuMemoryShortfall(
    job.errorGpuMemory?.freeBytes,
    job.errorGpuMemory?.requiredBytes,
  );
  const metadata: {
    code?: LocalServerFailure;
    gpuMemory?: GpuMemoryShortfall;
    installerStage?: string;
    installerErrorCode?: string;
    installerErrorCauseCode?: string;
  } = {};
  if (gpuMemory) {
    metadata.code = "local_model_gpu_memory";
    if (counts) metadata.gpuMemory = counts;
  }
  if (job.stage) metadata.installerStage = job.stage;
  if (job.errorCode) metadata.installerErrorCode = job.errorCode;
  if (job.errorCauseCode) metadata.installerErrorCauseCode = job.errorCauseCode;
  return Object.keys(metadata).length > 0
    ? Object.assign(error, metadata)
    : error;
}

// Formats a failed installer job into user-facing guidance based on its
// structured error code, cause code, and reason codes so Hub/disk/GPU
// failures, interrupted downloads, and repairable setup/verification errors
// report accurate guidance without blaming memory or hardware incompatibility.
export function formatInstallJobFailure(
  job: Pick<
    Job,
    | "errorCode"
    | "errorCauseCode"
    | "errorReasons"
    | "errorGpuMemory"
    | "message"
  >,
): string {
  const detail = job.message
    ? normalizeFailurePunctuation(job.message)
    : undefined;
  const suffix = detail ? ` (${detail})` : "";
  const gpuMemory = gpuMemoryFailure(job);
  if (job.errorCode === "LOCAL_MODELS_UNAVAILABLE") {
    if (gpuMemory) return `${gpuMemoryGuidance(job.errorGpuMemory)}${suffix}`;
    switch (job.errorCauseCode) {
      case "HUB_UNREACHABLE":
        return `Couldn't reach the model download service to prepare the local model. Check your internet connection or proxy settings and try again, or choose another AI runtime.${suffix}`;
      case "DISK_INSUFFICIENT":
        return `This computer doesn't have enough free disk space for the local model. Free up disk space, or choose another AI runtime, and try again.${suffix}`;
      case "PORT_PROBE_FAILED":
        return `Couldn't check whether the local ports the local model needs are free. Wait a moment and try again.${suffix}`;
      case "PORTS_IN_USE":
        return `Some local ports the local model needs are in use. Close the programs using them and try again.${suffix}`;
      case "GPU_CONFLICT":
      case "STACK_PLAN_FAILED":
        return `This computer can't run the local model right now. Choose another AI runtime and try again.${suffix}`;
      default:
        // MEMORY_INSUFFICIENT, or an older localmodels kit that emits no
        // structured stack-plan error code.
        return `This computer can't run the local model right now. Close other programs to free memory, or choose another AI runtime, and try again.${suffix}`;
    }
  }
  const notReady = localModelNotReadyMessage(job.errorReasons);
  if (job.errorCode === "LOCAL_MODELS_RECOVERY_REQUIRED") {
    if (
      !notReady &&
      job.errorCauseCode &&
      RETRY_APPLY_CAUSES.has(job.errorCauseCode)
    )
      return `Local model download or setup was interrupted. Check your internet connection and try again, or choose another AI runtime.${suffix}`;
    // The installer's message carries the localmodels tool's own reason, and
    // the cause code names it; both stay so a failure can be diagnosed.
    const cause = job.errorCauseCode;
    const details = detail
      ? ` Details${cause ? ` (${cause})` : ""}: ${detail}`
      : cause
        ? ` Details: ${cause}`
        : "";
    const guidance = gpuMemory
      ? gpuMemoryGuidance(job.errorGpuMemory)
      : "Try again, or choose another AI runtime.";
    return `${notReady ?? "The local model service didn't start or couldn't be verified."} ${guidance}${details}`;
  }
  if (LOCAL_MODEL_FAILURES.has(job.errorCode ?? "")) {
    return `${notReady ? `${notReady} ` : ""}This computer can't run the local model right now. Choose another AI runtime and try again.${!notReady ? suffix : ""}`;
  }
  return detail || "The installation stopped";
}

// Why the local model stack was not ready, by the reason code localmodels'
// setup binding gives.
const LOCAL_MODEL_NOT_READY: Record<string, string> = {
  "pi-extensions-unavailable":
    "The local model's Pi can't load extensions, which every LingerX run needs.",
  "deployment-unavailable": "The local model service isn't running.",
  "acceptance-unavailable": "The local model stack hasn't passed its checks.",
  "gateway-ownership": "The local model gateway isn't running.",
  "gateway-unavailable": "The local model gateway isn't running.",
  "pi-model-unavailable": "Pi can't reach the local model.",
  "pi-config-changed": "Pi's settings changed while they were checked.",
  "plan-invalid": "The approved local model plan can't be read.",
  "binding-unavailable": "The local model stack couldn't be checked.",
};

export function localModelNotReadyMessage(
  reasons: unknown,
): string | undefined {
  if (!Array.isArray(reasons)) return undefined;
  const code = reasons.find(
    (item): item is string =>
      typeof item === "string" && Object.hasOwn(LOCAL_MODEL_NOT_READY, item),
  );
  return code ? LOCAL_MODEL_NOT_READY[code] : undefined;
}

export interface Reconnect {
  readonly windowMs: number;
  readonly maxBackoffMs: number;
}

const RECONNECT: Reconnect = { windowMs: 60_000, maxBackoffMs: 5_000 };
// The runtime lookup runs a harness status probe (120 s at most) with
// private folder and pinned tool checks around it; on Windows each of those
// is a PowerShell ACL request of up to 30 s, so a slow machine takes a few
// minutes and the worst case of every inner limit stays near seven. The
// installer runs one lookup per instance and keeps its answer, so waiting
// costs nothing and asking again joins it. This limit only ends a lookup
// that has stopped making progress; it is not a performance budget.
export const RUNTIME_LOOKUP_LIMIT_MS = 10 * 60_000;
// When the setup page starts saying what the bar is waiting on.
export const RUNTIME_LOOKUP_HINT_MS = 15_000;

const FAILURES: ReadonlySet<string> = new Set<LocalServerFailure>([
  "runtime_lookup_timed_out",
  "runtime_lookup_unreachable",
  "installer_unreachable",
  "local_model_gpu_memory",
]);
export const localServerFailure = (
  code: unknown,
): LocalServerFailure | undefined =>
  typeof code === "string" && FAILURES.has(code)
    ? (code as LocalServerFailure)
    : undefined;

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_CLOSED",
  // fetch stops waiting for response headers after 300 s; the installer may
  // still be working on the answer.
  "UND_ERR_HEADERS_TIMEOUT",
]);

// The code of a transport failure worth retrying, found on the error or its
// causes; undefined for anything else, HTTP and JSON errors included.
const transientCode = (error: unknown): string | undefined => {
  for (let at = error, depth = 0; at && depth < 5; depth++) {
    if (!(at instanceof Error)) return undefined;
    // The per-request timeout; the caller's own abort is ruled out before.
    if (at.name === "TimeoutError" || at.name === "AbortError") return at.name;
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_CODES.has(code)) return code;
    at = at.cause;
  }
  return undefined;
};

// The desktop is the installer's only client here: it starts the job and
// follows it, and nothing of the installer UI is shown.
export class InstallerApi {
  readonly #origin: string;
  readonly #fetch: typeof fetch;
  readonly #pollMs: number;
  readonly #log: Logger | undefined;
  readonly #reconnect: Reconnect;
  #cookie = "";

  private constructor(
    origin: string,
    fetcher: typeof fetch,
    pollMs: number,
    log: Logger | undefined,
    reconnect: Reconnect,
  ) {
    this.#origin = origin;
    this.#fetch = fetcher;
    this.#pollMs = pollMs;
    this.#log = log;
    this.#reconnect = reconnect;
  }

  // Exchanges the one-time token in the launcher URL for a session.
  static async open(
    url: string,
    fetcher: typeof fetch,
    pollMs: number,
    log?: Logger,
    reconnect: Reconnect = RECONNECT,
  ): Promise<InstallerApi> {
    const target = new URL(url);
    const token = new URLSearchParams(target.hash.slice(1)).get("token");
    if (!token) throw new Error("The installer did not provide a sign-in link");
    const api = new InstallerApi(
      target.origin,
      fetcher,
      pollMs,
      log,
      reconnect,
    );
    const response = await api.#call("/api/session", { token });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok)
      throw new Error(`The installer refused the session (${response.status})`);
    const session = response.headers
      .getSetCookie()
      .map(parseSetCookie)
      .find((cookie) => cookie?.name === "linger_installer_session");
    if (!session) throw new Error("The installer did not open a session");
    api.#cookie = `${session.name}=${session.value}`;
    return api;
  }

  // Runs the installation for the plan, or follows the one already running,
  // and resolves once the local server is up.
  // `fresh` installs again for a runtime chosen since.
  async run(
    plan: LocalServerPlan,
    signal: AbortSignal,
    onStep: (
      step: LocalServerStep,
      share: number,
      message: string,
      transfer?: Transfer,
      installerStage?: string,
    ) => void,
    fresh = false,
    onOriginReady?: (origin: string) => void,
  ): Promise<{
    readonly origin: string;
    readonly signInRequired: boolean;
    readonly setupChoice?: string;
    readonly runtime?: InstanceRuntime;
  }> {
    const pollStartedAt = Date.now();
    const { items } = await this.#json<{ items: Job[] }>("/api/jobs");
    const latest = items
      .filter((item) => item.instance === LOCAL_INSTANCE && !item.preparation)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    let job: Job;
    if (
      !fresh &&
      latest &&
      // A job for another choice is the person's earlier answer: after a quit
      // part way through the local model download, choosing a subscription
      // must not follow that download. The installer replaces it.
      runsPlan(latest, plan) &&
      (["queued", "running"].includes(latest.state) ||
        // A finished one only while its instance is still there; its data
        // may have been removed since. Its services must still run too: after
        // the app or the computer stopped part way through setup, a new job
        // starts them again.
        (finished(latest) &&
          (await (async () => {
            const loginRes = await this.#call(
              `/api/instances/${LOCAL_INSTANCE}/login`,
            );
            await loginRes.body?.cancel().catch(() => undefined);
            return loginRes.ok;
          })()) &&
          (await answers(this.#fetch, latest.origin!))))
    )
      job = latest;
    else {
      // The installer answers a new request with a job still waiting for
      // the person, so an attempt that stopped there would be handed back,
      // failed as it ended, on every later attempt.
      if (latest?.state === "waiting_user")
        await this.#json(
          `/api/jobs/${encodeURIComponent(latest.id)}/cancel`,
          {},
        );
      const setupChoice = plan.byok
        ? plan.byok.runtime
        : plan.runtime === "local"
          ? "local-models"
          : plan.runtime === "recommended"
            ? await this.#json<{ recommendation?: string }>("/api/setup").then(
                recommended,
                // Inspection probes GPUs and model tools; when it cannot run,
                // Codex is the runtime that needs nothing on this computer.
                () => "codex",
              )
            : plan.runtime;
      const linkedRuntimes =
        setupChoice === "codex" ||
        setupChoice === "claude" ||
        setupChoice === "antigravity"
          ? (plan.linkedRuntimes ?? []).filter(
              (runtime) => runtime !== setupChoice,
            )
          : [];
      job = await this.#json<Job>("/api/jobs", {
        instance: LOCAL_INSTANCE,
        ...(setupChoice ? { setupChoice } : {}),
        ...(setupChoice === "local-models" && plan.localModel
          ? { localModel: plan.localModel }
          : {}),
        ...(plan.byok ? { byok: plan.byok } : {}),
        ...(linkedRuntimes.length ? { linkedRuntimes } : {}),
      });
    }
    // The person chose the local model after seeing what it needs, so its
    // deployment plan is approved here; once, against a plan that keeps
    // changing. An interrupted deployment resumes the approved plan once before
    // giving up; a stale or incompatible saved plan replans once.
    let approved: string | undefined;
    let retriedApply = false;
    let replanned = false;
    // The failure a replan was asked for; it stays the reason when the replan
    // only offers the plan that just failed.
    let replanCause: Job | undefined;
    let originLookupStarted = false;
    let notifiedOrigin = false;
    const notifyOrigin = (origin: string): void => {
      if (notifiedOrigin) return;
      notifiedOrigin = true;
      onOriginReady?.(origin);
    };
    // Where the bar last stood, kept while the installer cannot be reached.
    let shown: [LocalServerStep, number] | undefined;
    for (;;) {
      signal.throwIfAborted();
      const at = job.stage ? STAGES[job.stage] : undefined;
      if (at) {
        const current = job.stage;
        const stage = job.stages.find((item) => item.id === current);
        const counter = stage?.progress;
        // Native services report readiness only in the message ("2/4 ready").
        const ready = /\((\d+)\/(\d+) ready\)/.exec(job.message ?? "");
        const part =
          stage?.state === "succeeded" || stage?.state === "skipped"
            ? 1
            : counter?.total
              ? counter.completed / counter.total
              : ready
                ? Number(ready[1]) / Math.max(1, Number(ready[2]))
                : 0;
        // A byte counter on the running step is a transfer to show: with
        // its size, or without one when the installer says what it is (a
        // Harness download can come without a size).
        const bytes =
          stage?.state === "running" &&
          counter?.unit === "bytes" &&
          (counter.total || counter.subject)
            ? counter
            : undefined;
        shown = [at[0], at[1] + (at[2] - at[1]) * part];
        onStep(
          shown[0],
          shown[1],
          job.message ?? "",
          bytes && {
            completed: bytes.completed,
            total: bytes.total,
            ...(bytes.bytesPerSecond !== undefined
              ? { bytesPerSecond: bytes.bytesPerSecond }
              : {}),
            ...(bytes.partial ? { partial: true } : {}),
            ...(bytes.subject ? { subject: bytes.subject } : {}),
            ...(bytes.subject === "harness" &&
            bytes.name &&
            /^(codex|claude|pi)$/.test(bytes.name)
              ? { name: bytes.name }
              : {}),
          },
          job.stage,
        );
      }
      if (finished(job)) {
        const live = job === latest ? undefined : job;
        return {
          origin: job.origin!,
          signInRequired: signInRequired(job),
          setupChoice: live?.runtime?.setupChoice ?? live?.setupChoice,
          runtime: live?.runtime,
        };
      }
      if (
        onOriginReady &&
        !originLookupStarted &&
        job.stages.some(
          (stage) =>
            (stage.id === "services" && stage.state === "succeeded") ||
            (stage.id === "account" &&
              (stage.state === "running" || stage.state === "succeeded")),
        )
      ) {
        originLookupStarted = true;
        const jobOrigin =
          typeof job.origin === "string"
            ? parseServerUrl(job.origin)
            : undefined;
        if (jobOrigin) {
          notifyOrigin(jobOrigin);
        } else {
          void this.instanceOrigin()
            .then((origin) => {
              if (origin && !signal.aborted) notifyOrigin(origin);
            })
            .catch(() => undefined);
        }
      }
      const planId = job.localModelsPlan?.planId;
      if (
        job.state === "waiting_user" &&
        job.errorCode === "LOCAL_MODELS_APPROVAL_REQUIRED" &&
        plan.runtime === "local" &&
        planId &&
        planId !== approved
      ) {
        approved = planId;
        replanCause = undefined;
        onStep(
          "services",
          0,
          "Deploying the local model",
          undefined,
          "runtime",
        );
        job = await this.#json<Job>(
          `/api/jobs/${encodeURIComponent(job.id)}/retry`,
          { localModelsApproval: planId },
        );
        continue;
      }
      if (
        job.state === "waiting_user" &&
        job.errorCode === "LOCAL_MODELS_RECOVERY_REQUIRED" &&
        plan.runtime === "local" &&
        !job.errorReasons?.includes("binding-unavailable")
      ) {
        const retryableApply =
          !!job.errorCauseCode && RETRY_APPLY_CAUSES.has(job.errorCauseCode);
        if (approved && !retriedApply && retryableApply) {
          retriedApply = true;
          onStep(
            "services",
            0,
            "Deploying the local model",
            undefined,
            "runtime",
          );
          job = await this.#json<Job>(
            `/api/jobs/${encodeURIComponent(job.id)}/retry`,
            { localModelsApproval: approved },
          );
          continue;
        }
        if (!replanned && !(retriedApply && retryableApply)) {
          replanned = true;
          replanCause = job;
          onStep(
            "services",
            0,
            "Deploying the local model",
            undefined,
            "runtime",
          );
          job = await this.#json<Job>(
            `/api/jobs/${encodeURIComponent(job.id)}/retry`,
            { localModelsReplan: true },
          );
          continue;
        }
      }
      if (!["queued", "running"].includes(job.state))
        throw installJobError(
          replanCause &&
            job.errorCode === "LOCAL_MODELS_APPROVAL_REQUIRED" &&
            planId === approved
            ? replanCause
            : job,
        );
      await delay(pollDelayMs(pollStartedAt, this.#pollMs), undefined, {
        signal,
      });
      job = await this.#poll(job.id, signal, () => {
        if (shown)
          onStep(
            shown[0],
            shown[1],
            "Reconnecting to the installer…",
            undefined,
            job.stage,
          );
      });
    }
  }

  // Stops the desktop installation's job still running or waiting, as
  // when setup leaves the local model for another source or the app quits.
  async cancelActive(signal?: AbortSignal): Promise<void> {
    const { items } = await this.#json<{ items: Job[] }>(
      "/api/jobs",
      undefined,
      "GET",
      signal,
    );
    for (const job of items)
      if (
        job.instance === LOCAL_INSTANCE &&
        !job.preparation &&
        ["queued", "running", "waiting_user"].includes(job.state)
      )
        await this.#json(
          `/api/jobs/${encodeURIComponent(job.id)}/cancel`,
          {},
          "POST",
          signal,
        );
  }

  // Reads the job again. The read is idempotent, so a dropped connection is
  // retried for a while: the job keeps running in the installer either way.
  async #poll(
    id: string,
    signal: AbortSignal,
    onReconnect: () => void,
  ): Promise<Job> {
    let since: number | undefined;
    let wait = this.#pollMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#json<Job>(`/api/jobs/${encodeURIComponent(id)}`);
      } catch (error) {
        if (signal.aborted) throw error;
        const code = transientCode(error);
        if (!code) throw error;
        this.#log?.warn("local_server.installer_unreachable", {
          stage: "poll_job",
          job_id: id,
          code,
          attempt,
        });
        since ??= Date.now();
        if (Date.now() - since >= this.#reconnect.windowMs)
          throw Object.assign(
            new Error("Couldn't reconnect to the installation.", {
              cause: error,
            }),
            { code: "installer_unreachable" },
          );
        onReconnect();
        await delay(wait, undefined, { signal });
        wait = Math.min(wait * 2, this.#reconnect.maxBackoffMs);
      }
    }
  }

  // Best-effort lookup of this instance's origin from GET /api/instances.
  async instanceOrigin(): Promise<string | undefined> {
    const { items } = await this.#json<{
      items?: { name?: unknown; origin?: unknown }[];
    }>("/api/instances");
    const entry = items?.find((item) => item?.name === LOCAL_INSTANCE);
    return typeof entry?.origin === "string"
      ? parseServerUrl(entry.origin)
      : undefined;
  }

  // The owner account the installer created for this instance.
  login(): Promise<{ readonly email: string; readonly password: string }> {
    return this.#json(`/api/instances/${LOCAL_INSTANCE}/login`);
  }

  // The runtime the installation set up, with the paths of its executable
  // and profile. The installer answers once its lookup ends, and asking
  // again joins the running one, so a dropped connection is asked again
  // like a job poll; only RUNTIME_LOOKUP_LIMIT_MS in all ends the wait.
  async runtime(signal: AbortSignal): Promise<InstanceRuntime> {
    const deadline = AbortSignal.timeout(RUNTIME_LOOKUP_LIMIT_MS);
    const either = AbortSignal.any([signal, deadline]);
    let since: number | undefined;
    let wait = this.#pollMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#json(
          `/api/instances/${LOCAL_INSTANCE}/runtime`,
          undefined,
          "GET",
          either,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        if (deadline.aborted)
          throw Object.assign(
            new Error(
              "Checking the AI runtime on this computer did not finish in time.",
              { cause: error },
            ),
            { code: "runtime_lookup_timed_out" },
          );
        const code = transientCode(error);
        if (!code) throw error;
        this.#log?.warn("local_server.installer_unreachable", {
          stage: "runtime",
          code,
          attempt,
        });
        // A lookup that outlasted fetch's wait for an answer is still
        // running in the installer: ask again at once to join it.
        if (code === "UND_ERR_HEADERS_TIMEOUT") continue;
        since ??= Date.now();
        if (Date.now() - since >= this.#reconnect.windowMs)
          throw Object.assign(
            new Error(
              "Lost the connection to the installer while checking the AI runtime.",
              { cause: error },
            ),
            { code: "runtime_lookup_unreachable" },
          );
        await delay(wait, undefined, { signal });
        wait = Math.min(wait * 2, this.#reconnect.maxBackoffMs);
      }
    }
  }

  // The runtime's sign-in: checks it, or with `start` begins the runtime's
  // own login (or gives it the code the vendor's page showed).
  cancelRuntimeLogin(): Promise<RuntimeLogin> {
    return this.#json(
      `/api/runtime-login?instance=${LOCAL_INSTANCE}`,
      undefined,
      "DELETE",
    );
  }

  runtimeLogin(
    start = false,
    code?: string,
    method?: RuntimeLoginMethod,
  ): Promise<RuntimeLogin> {
    return start
      ? this.#json("/api/runtime-login", {
          instance: LOCAL_INSTANCE,
          ...(code ? { code } : {}),
          ...(method ? { method } : {}),
        })
      : this.#json(`/api/runtime-login?instance=${LOCAL_INSTANCE}`);
  }

  // Asks an idle installer manager to exit once setup is complete; ignores
  // errors so a completed installation never fails on cleanup.
  async shutdown(): Promise<void> {
    try {
      const response = await this.#call(
        "/api/shutdown",
        {},
        "POST",
        AbortSignal.timeout(5_000),
      );
      await response.body?.cancel();
    } catch {
      // Already exited or unreachable.
    }
  }

  #call(
    pathname: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    signal = AbortSignal.timeout(60_000),
  ): Promise<Response> {
    return this.#fetch(new URL(pathname, this.#origin), {
      method,
      headers: {
        accept: "application/json",
        // The installer only takes writes from its own origin.
        origin: this.#origin,
        ...(this.#cookie ? { cookie: this.#cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      redirect: "error",
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async #json<T>(
    pathname: string,
    body?: unknown,
    method?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.#call(pathname, body, method, signal);
    if (!response.ok) {
      const error = (await response.json().catch(() => null)) as {
        code?: string;
        message?: string;
      } | null;
      throw Object.assign(
        new Error(
          error?.message || `The installer request failed (${response.status})`,
        ),
        {
          status: response.status,
          ...(typeof error?.code === "string" && error.code
            ? { code: error.code }
            : {}),
        },
      );
    }
    return (await response.json()) as T;
  }
}

export const isTransientRuntimeLoginPollError = (error: unknown): boolean => {
  if (transientCode(error)) return true;
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === "object";
    depth++
  ) {
    const value = current as {
      name?: unknown;
      code?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    if (
      value.name === "TimeoutError" ||
      value.code === "COMMAND_TIMEOUT" ||
      value.code === "RUNTIME_LOGIN_TIMEOUT" ||
      value.status === 503 ||
      value.status === 504
    )
      return true;
    current = value.cause;
  }
  return false;
};

export interface InstanceRuntime {
  readonly setupChoice?: string;
  readonly environment: Record<string, string>;
}

export interface RuntimeLogin {
  readonly state: "idle" | "starting" | "waiting_user" | "ready" | "failed";
  readonly url?: string;
  readonly deviceCode?: string;
  readonly acceptsCode?: boolean;
  readonly browserCaptured?: boolean;
  readonly reason?: RuntimeLoginReason;
  readonly message?: string;
}

// The runtime an installation's setup choice runs; local models run on pi.
export const isByokProtocol = (value: unknown): value is SetupByokProtocol =>
  value === "openai-chat" ||
  value === "openai-responses" ||
  value === "anthropic";

// The refusal the installer names in its startFailure line on stdout when
// it could not start (startFailureLine in apps/linger-installer).
export const startRefusal = (
  output: string,
): WindowsPrivateRefusal | undefined => {
  for (const line of output.split("\n")) {
    if (!line.startsWith('{"startFailure"')) continue;
    try {
      const parsed = JSON.parse(line) as { startFailure?: unknown };
      return windowsPrivateRefusal(parsed.startFailure);
    } catch {
      return undefined;
    }
  }
  return undefined;
};
// The installer's own words when it failed with { ok: false, message }:
// localmodels names the address and HTTP status there.
export const byokFailure = (
  out: Record<string, unknown>,
  fallback: string,
): string =>
  typeof out.message === "string" && out.message ? out.message : fallback;

export function byokProxyTargetUrl(
  baseUrl: string | undefined,
): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href
      : undefined;
  } catch {
    return undefined;
  }
}

export const setupRuntime = (
  choice: string | undefined,
): LocalRuntime | undefined =>
  choice === "local-models"
    ? "pi"
    : choice === "codex" ||
        choice === "claude" ||
        choice === "pi" ||
        choice === "antigravity"
      ? choice
      : undefined;

// The installer's own pick; local models stand for the pi runtime.
export const recommended = (report: { recommendation?: string }) =>
  report.recommendation === "local-models"
    ? "pi"
    : (report.recommendation ?? "codex");

// Whether the job installs what the plan asks for. The installer picks for
// "recommended", which never deploys the local model (see `recommended`).
// A job that names no choice used the saved one and is followed as before.
// A local model picked on the page must be the one the job installs.
const runsPlan = (job: Job, plan: LocalServerPlan): boolean =>
  !job.setupChoice ||
  (plan.runtime === "recommended"
    ? job.setupChoice !== "local-models"
    : job.setupChoice ===
        (plan.runtime === "local" ? "local-models" : plan.runtime) &&
      (plan.runtime !== "local" ||
        !plan.localModel ||
        job.localModel === plan.localModel));

// The picker's models from the installer's report, each checked; one that
// is malformed is left out rather than failing the check.
export function setupModelOptions(value: unknown): SetupModelOption[] {
  if (!Array.isArray(value)) return [];
  const count = (entry: unknown): entry is number =>
    typeof entry === "number" && Number.isFinite(entry) && entry >= 0;
  const label = (entry: unknown, max: number): entry is string =>
    typeof entry === "string" && entry.length > 0 && entry.length <= max;
  return value.slice(0, 200).flatMap((raw): SetupModelOption[] => {
    const row = (raw ?? {}) as Record<string, unknown>;
    if (
      !label(row.library, 200) ||
      !LIBRARY_MODEL_ID.test(row.library) ||
      !label(row.name, 120) ||
      typeof row.quant !== "string" ||
      row.quant.length > 60 ||
      !count(row.downloadBytes) ||
      !count(row.memoryBytes) ||
      typeof row.fits !== "boolean"
    )
      return [];
    const engine = parseSetupModelEnum(row.engine, SETUP_ENGINES);
    const engineDisplayName = parseSetupModelEnum(
      row.engineDisplayName,
      SETUP_ENGINE_DISPLAY_NAMES,
    );
    const fit = parseSetupModelEnum(row.fit, SETUP_FITS);
    const offloadMode = parseSetupModelEnum(
      row.offloadMode,
      SETUP_OFFLOAD_MODES,
    );
    const quantMethod = parseSetupModelEnum(
      row.quantMethod,
      SETUP_QUANT_METHODS,
    );
    const quantFidelity = parseSetupModelEnum(
      row.quantFidelity,
      SETUP_QUANT_FIDELITIES,
    );
    const reasons = parseRecommendationReasons(row.recommendationReasons);
    const baselineComparison = sanitizeBaselineComparison(
      row.baselineComparison,
    );
    const unavailableCode = !row.fits
      ? parseSetupModelEnum(row.unavailableCode, SETUP_UNAVAILABLE_CODES)
      : undefined;
    const memoryKind = !row.fits
      ? parseSetupModelEnum(row.memoryKind, SETUP_MEMORY_KINDS)
      : undefined;
    return [
      {
        library: row.library,
        name: row.name,
        ...(label(row.displayName, 120)
          ? { displayName: row.displayName }
          : {}),
        ...(label(row.groupId, 120) && GROUP_ID_PATTERN.test(row.groupId)
          ? { groupId: row.groupId }
          : {}),
        quant: row.quant,
        ...(label(row.publisher, 80) ? { publisher: row.publisher } : {}),
        ...(label(row.family, 20) && /^[a-z0-9_-]+$/.test(row.family)
          ? { family: row.family }
          : {}),
        ...(row.featured === true ? { featured: true as const } : {}),
        ...(label(row.sourceOrg, 96) &&
        /^[a-z0-9][a-z0-9._-]*$/.test(row.sourceOrg)
          ? { sourceOrg: row.sourceOrg }
          : {}),
        ...(engine ? { engine } : {}),
        ...(label(row.engineLabel, 120)
          ? { engineLabel: row.engineLabel }
          : {}),
        ...(engineDisplayName ? { engineDisplayName } : {}),
        ...(count(row.hostRamBytes) && row.hostRamBytes > 0
          ? { hostRamBytes: row.hostRamBytes }
          : {}),
        ...(count(row.contextTokens) && row.contextTokens > 0
          ? { contextTokens: row.contextTokens }
          : {}),
        ...(fit ? { fit } : {}),
        ...(offloadMode ? { offloadMode } : {}),
        ...(typeof row.suitabilityRank === "number" &&
        Number.isSafeInteger(row.suitabilityRank) &&
        row.suitabilityRank >= 1
          ? { suitabilityRank: row.suitabilityRank }
          : {}),
        ...(row.bestForHost === true ? { bestForHost: true as const } : {}),
        ...(row.bestForTier === true ? { bestForTier: true as const } : {}),
        ...(quantMethod ? { quantMethod } : {}),
        ...(typeof row.bitsPerWeight === "number" &&
        Number.isFinite(row.bitsPerWeight) &&
        row.bitsPerWeight > 0 &&
        row.bitsPerWeight <= 32
          ? { bitsPerWeight: row.bitsPerWeight }
          : {}),
        ...(quantFidelity ? { quantFidelity } : {}),
        ...(reasons ? { recommendationReasons: reasons } : {}),
        ...(baselineComparison ? { baselineComparison } : {}),
        ...(count(row.quality) ? { quality: row.quality } : {}),
        ...(count(row.decodeTokS) ? { decodeTokS: row.decodeTokS } : {}),
        downloadBytes: row.downloadBytes,
        memoryBytes: row.memoryBytes,
        fits: row.fits,
        ...(count(row.needsMemoryBytes)
          ? { needsMemoryBytes: row.needsMemoryBytes }
          : {}),
        ...(row.tooLarge === true ? { tooLarge: true as const } : {}),
        ...(unavailableCode ? { unavailableCode } : {}),
        ...(memoryKind ? { memoryKind } : {}),
        ...(row.recommended === true ? { recommended: true as const } : {}),
        ...(row.role === "smartest" || row.role === "fastest"
          ? { role: row.role }
          : {}),
      },
    ];
  });
}
