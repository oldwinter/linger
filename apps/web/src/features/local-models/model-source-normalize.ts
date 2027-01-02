import { isByokProtocol } from "@linger/service-kit/byok-endpoint";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";

type Schemas = components["schemas"];
type ModelSourceView = Schemas["ModelSourceView"];
type ModelSourceStatus = Schemas["ModelSourceStatus"];
type ModelSourceMode = Schemas["ModelSourceMode"];
type ModelSourceRuntime = Schemas["ModelSourceRuntime"];
type ModelSourceComputerAgent = Schemas["ModelSourceComputerAgent"];
type ModelSourceAffectedAgent = Schemas["ModelSourceAffectedAgent"];
type ByokDetectedBackend = Schemas["ByokDetectedBackend"];
type ByokModel = Schemas["ByokModel"];
type ByokModelList = Schemas["ByokModelList"];
type ByokTestResult = Schemas["ByokTestResult"];
type ByokSummary = Schemas["ByokSummary"];
type SelfHostedStatus = Schemas["SelfHostedStatus"];

const VALID_MODES = new Set<string>(["local", "subscription", "byok"]);
const VALID_BACKENDS = new Set<string>(["ollama", "lmstudio", "llamacpp"]);
const VALID_MODEL_STATES = new Set<string>(["loaded", "not_loaded"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function asOptionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function asSafeNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function normalizePendingSwitch(
  raw: unknown,
): ModelSourceComputerAgent["pending_switch"] | undefined {
  if (!isPlainObject(raw)) return undefined;
  const pRuntime = asOptionalTrimmed(raw.runtime);
  if (!pRuntime) return undefined;
  const pModel = asOptionalTrimmed(raw.model) ?? "";
  const pEffort = asOptionalTrimmed(raw.reasoning_effort);
  return {
    model: pModel,
    ...(pEffort ? { reasoning_effort: pEffort } : {}),
    runtime: pRuntime as NonNullable<
      ModelSourceComputerAgent["pending_switch"]
    >["runtime"],
  };
}

export function normalizeModelSourceAgents(
  raw: unknown,
): ModelSourceComputerAgent[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelSourceComputerAgent[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) continue;
    const actorId = asOptionalTrimmed(item.actor_id) ?? `agent-${i}`;
    const name = asOptionalTrimmed(item.name) ?? actorId;
    const agentType: ModelSourceComputerAgent["agent_type"] =
      item.agent_type === "anotherme" ? "anotherme" : "general";
    const runtime =
      typeof item.runtime === "string"
        ? (item.runtime as ModelSourceComputerAgent["runtime"])
        : ("codex" as ModelSourceComputerAgent["runtime"]);
    const model = typeof item.model === "string" ? item.model : "";
    const pendingSwitch = normalizePendingSwitch(item.pending_switch);
    out.push({
      ...(item as unknown as ModelSourceComputerAgent),
      actor_id: actorId,
      agent_type: agentType,
      busy: item.busy === true,
      follows_another_me_runtime: item.follows_another_me_runtime === true,
      model,
      name,
      ...(pendingSwitch !== undefined
        ? { pending_switch: pendingSwitch }
        : { pending_switch: undefined }),
      runtime,
    });
  }
  return out;
}

function normalizeAffectedAgents(raw: unknown): ModelSourceAffectedAgent[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelSourceAffectedAgent[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const actorId = asOptionalTrimmed(item.actor_id) ?? "";
    const agentId = asOptionalTrimmed(item.agent_id) ?? actorId;
    const name = asOptionalTrimmed(item.name) ?? actorId;
    if (!name && !actorId && !agentId) continue;
    const pendingSwitch = normalizePendingSwitch(item.pending_switch);
    out.push({
      actor_id: actorId,
      agent_id: agentId,
      name,
      ...(pendingSwitch !== undefined ? { pending_switch: pendingSwitch } : {}),
    });
  }
  return out;
}

export function normalizeByokSummary(raw: unknown): ByokSummary {
  if (!isPlainObject(raw)) {
    return { configured: false, key_saved: false };
  }
  const baseUrl = asOptionalTrimmed(raw.base_url);
  const path = typeof raw.path === "string" ? raw.path.trim() : undefined;
  const endpoint =
    typeof raw.endpoint === "string" ? raw.endpoint.trim() : undefined;
  const modelId = asOptionalTrimmed(raw.model_id);
  const displayName =
    typeof raw.display_name === "string" ? raw.display_name : undefined;
  const protocol = isByokProtocol(raw.protocol) ? raw.protocol : undefined;
  const contextWindow = asFiniteNonNeg(raw.context_window);
  return {
    ...(baseUrl !== undefined ? { base_url: baseUrl } : {}),
    configured: raw.configured === true,
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    key_saved: raw.key_saved === true,
    ...(modelId !== undefined ? { model_id: modelId } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
  };
}

function normalizeSelfHostedStatus(raw: unknown): SelfHostedStatus | undefined {
  if (!isPlainObject(raw)) return undefined;
  return {
    active: raw.active === true,
    audio: raw.audio === true,
    endpoint: normalizeByokSummary(raw.endpoint),
    kit: raw.kit === true,
  };
}

function hasValidModelSourceStatusShape(
  raw: unknown,
): raw is Record<string, unknown> & { mode: ModelSourceMode } {
  if (!isPlainObject(raw)) return false;
  if (
    !hasOwn(raw, "mode") ||
    typeof raw.mode !== "string" ||
    !VALID_MODES.has(raw.mode)
  ) {
    return false;
  }
  if (!hasOwn(raw, "runtime")) return false;
  if (!hasOwn(raw, "byok")) return raw.mode !== "byok";
  const byok = raw.byok;
  if (!isPlainObject(byok)) return false;
  if (raw.mode !== "byok") return true;
  // A defaulted summary cannot confirm a BYOK save.
  return (
    hasOwn(byok, "configured") &&
    typeof byok.configured === "boolean" &&
    hasOwn(byok, "key_saved") &&
    typeof byok.key_saved === "boolean"
  );
}

function normalizeModelSourceStatus(
  raw: unknown,
): ModelSourceStatus | undefined {
  if (!hasValidModelSourceStatusShape(raw)) return undefined;
  const mode = raw.mode;
  const runtime = (asOptionalTrimmed(raw.runtime) ?? "") as ModelSourceRuntime;
  const runtimeModel =
    typeof raw.runtime_model === "string" ? raw.runtime_model : "";
  const reasoningEffort = asOptionalTrimmed(raw.reasoning_effort);
  const gatewayUrl = asOptionalTrimmed(raw.gateway_url);
  const selfHosted = normalizeSelfHostedStatus(raw.self_hosted);
  return {
    byok: normalizeByokSummary(raw.byok),
    ...(typeof raw.byok_display_name_supported === "boolean"
      ? { byok_display_name_supported: raw.byok_display_name_supported }
      : {}),
    ...(typeof raw.direct_pi === "boolean" ? { direct_pi: raw.direct_pi } : {}),
    ...(gatewayUrl !== undefined ? { gateway_url: gatewayUrl } : {}),
    mode,
    ...(reasoningEffort !== undefined
      ? { reasoning_effort: reasoningEffort }
      : {}),
    runtime,
    runtime_model: runtimeModel,
    ...(selfHosted !== undefined ? { self_hosted: selfHosted } : {}),
  };
}

type InventoryComputerRuntime =
  TeamHubLocalComputerPage["items"][number]["runtimes"][number];

export function normalizeComputerSubscriptionRuntimes(
  raw: unknown,
): InventoryComputerRuntime[] {
  if (!Array.isArray(raw)) return [];
  const out: InventoryComputerRuntime[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const type = asOptionalTrimmed(item.type);
    if (!type) continue;
    const rawModels = Array.isArray(item.models) ? item.models : [];
    const models: NonNullable<InventoryComputerRuntime["models"]> = [];
    for (const mdl of rawModels) {
      if (!isPlainObject(mdl)) continue;
      const id = asOptionalTrimmed(mdl.id);
      if (!id) continue;
      const label = asOptionalTrimmed(mdl.label) ?? id;
      const allowedEfforts = Array.isArray(mdl.allowed_reasoning_effort)
        ? mdl.allowed_reasoning_effort.filter(
            (e): e is string => typeof e === "string" && e.trim().length > 0,
          )
        : undefined;
      const defaultEffort = asOptionalTrimmed(mdl.default_reasoning_effort);
      models.push({
        ...(mdl as unknown as NonNullable<
          InventoryComputerRuntime["models"]
        >[number]),
        ...(allowedEfforts ? { allowed_reasoning_effort: allowedEfforts } : {}),
        ...(defaultEffort
          ? { default_reasoning_effort: defaultEffort }
          : { default_reasoning_effort: undefined }),
        id,
        is_default: mdl.is_default === true,
        label,
      });
    }
    const accountEmail = asOptionalTrimmed(item.account_email);
    const executableOverride = asOptionalTrimmed(item.executable_override);
    const version = asOptionalTrimmed(item.version);
    const status =
      typeof item.status === "string"
        ? (item.status as InventoryComputerRuntime["status"])
        : "not_installed";
    out.push({
      ...(item as unknown as InventoryComputerRuntime),
      ...(accountEmail
        ? { account_email: accountEmail }
        : { account_email: undefined }),
      ...(executableOverride
        ? { executable_override: executableOverride }
        : { executable_override: undefined }),
      models,
      status,
      type: type as InventoryComputerRuntime["type"],
      ...(version ? { version } : { version: undefined }),
    });
  }
  return out;
}

export interface ParseModelSourceViewOptions {
  readonly expectedComputerId?: string;
}

export function parseModelSourceView(
  raw: unknown,
  options?: ParseModelSourceViewOptions,
): ModelSourceView | null {
  if (!isPlainObject(raw)) return null;
  if (
    !hasOwn(raw, "computer_id") ||
    typeof raw.computer_id !== "string" ||
    raw.computer_id.trim().length === 0
  ) {
    return null;
  }
  if (
    options?.expectedComputerId !== undefined &&
    raw.computer_id !== options.expectedComputerId
  ) {
    return null;
  }
  if (!hasOwn(raw, "online") || typeof raw.online !== "boolean") {
    return null;
  }
  if (
    !hasOwn(raw, "viewer_is_owner") ||
    typeof raw.viewer_is_owner !== "boolean"
  ) {
    return null;
  }
  if (hasOwn(raw, "status") && raw.status !== undefined) {
    if (!hasValidModelSourceStatusShape(raw.status)) {
      return null;
    }
  }
  return normalizeModelSourceView(raw as unknown as ModelSourceView);
}

export function normalizeModelSourceView(
  view: ModelSourceView,
): ModelSourceView {
  if (!isPlainObject(view)) return view;
  const hasAgents = Array.isArray(view.agents);
  const status = normalizeModelSourceStatus(view.status);
  const deferredAgents =
    view.deferred_agents !== undefined
      ? normalizeAffectedAgents(view.deferred_agents)
      : undefined;
  const skippedAgents =
    view.skipped_agents !== undefined
      ? normalizeAffectedAgents(view.skipped_agents)
      : undefined;
  const updatedCount = asSafeNonNegInt(view.updated_agent_count);
  const deferredCount = asSafeNonNegInt(view.deferred_agent_count);
  const skippedCount = asSafeNonNegInt(view.skipped_agent_count);
  const terminatedCount = asSafeNonNegInt(view.terminated_run_count);
  return {
    ...view,
    ...(hasAgents
      ? { agents: normalizeModelSourceAgents(view.agents) }
      : { agents: undefined }),
    ...(deferredCount !== undefined
      ? { deferred_agent_count: deferredCount }
      : { deferred_agent_count: undefined }),
    ...(deferredAgents !== undefined
      ? { deferred_agents: deferredAgents }
      : {}),
    ...(skippedCount !== undefined
      ? { skipped_agent_count: skippedCount }
      : { skipped_agent_count: undefined }),
    ...(skippedAgents !== undefined ? { skipped_agents: skippedAgents } : {}),
    ...(status !== undefined ? { status } : { status: undefined }),
    ...(terminatedCount !== undefined
      ? { terminated_run_count: terminatedCount }
      : { terminated_run_count: undefined }),
    ...(updatedCount !== undefined
      ? { updated_agent_count: updatedCount }
      : { updated_agent_count: undefined }),
  };
}

function normalizeDetectedBackend(
  value: unknown,
): ByokDetectedBackend | undefined {
  const trimmed = asOptionalTrimmed(value);
  return trimmed && VALID_BACKENDS.has(trimmed)
    ? (trimmed as ByokDetectedBackend)
    : undefined;
}

export function normalizeByokModel(
  raw: unknown,
  fallbackId?: string,
): ByokModel | undefined {
  if (!isPlainObject(raw)) return undefined;
  const id = asOptionalTrimmed(raw.id) ?? asOptionalTrimmed(fallbackId);
  if (!id) return undefined;
  const name = asOptionalTrimmed(raw.name);
  const detectedBackend = normalizeDetectedBackend(raw.detected_backend);
  const rawState = asOptionalTrimmed(raw.state);
  const state =
    rawState && VALID_MODEL_STATES.has(rawState)
      ? (rawState as ByokModel["state"])
      : undefined;
  const capabilities = Array.isArray(raw.capabilities)
    ? [
        ...new Set(
          raw.capabilities
            .map((entry) => asOptionalTrimmed(entry))
            .filter((entry): entry is string => entry !== undefined),
        ),
      ]
    : undefined;
  const quantization = asOptionalTrimmed(raw.quantization);
  const architecture = asOptionalTrimmed(raw.architecture);
  const parameterSize = asOptionalTrimmed(raw.parameter_size);
  const publisher = asOptionalTrimmed(raw.publisher);
  const modelType = asOptionalTrimmed(raw.model_type);
  const expiresAt = asOptionalTrimmed(raw.expires_at);
  const buildInfo = asOptionalTrimmed(raw.build_info);
  const concurrency = asFiniteNonNeg(raw.concurrency);
  const contextWindow = asFiniteNonNeg(raw.context_window);
  const loadedContextWindow = asFiniteNonNeg(raw.loaded_context_window);
  const maxContextWindow = asFiniteNonNeg(raw.max_context_window);
  const sizeBytes = asFiniteNonNeg(raw.size_bytes);
  const vramBytes = asFiniteNonNeg(raw.vram_bytes);
  return {
    ...(architecture !== undefined ? { architecture } : {}),
    ...(buildInfo !== undefined ? { build_info: buildInfo } : {}),
    ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    ...(detectedBackend !== undefined
      ? { detected_backend: detectedBackend }
      : {}),
    ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
    id,
    ...(loadedContextWindow !== undefined
      ? { loaded_context_window: loadedContextWindow }
      : {}),
    ...(maxContextWindow !== undefined
      ? { max_context_window: maxContextWindow }
      : {}),
    ...(modelType !== undefined ? { model_type: modelType } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(parameterSize !== undefined ? { parameter_size: parameterSize } : {}),
    ...(publisher !== undefined ? { publisher } : {}),
    ...(quantization !== undefined ? { quantization } : {}),
    ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(vramBytes !== undefined ? { vram_bytes: vramBytes } : {}),
  };
}

export function normalizeByokModelList(raw: ByokModelList): ByokModelList {
  if (!isPlainObject(raw)) {
    return { models: [], url: "" };
  }
  const detectedBackend = normalizeDetectedBackend(raw.detected_backend);
  const models: ByokModel[] = [];
  const indexById = new Map<string, number>();
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      const normalized = normalizeByokModel(entry);
      if (!normalized) continue;
      const existingIndex = indexById.get(normalized.id);
      if (existingIndex === undefined) {
        indexById.set(normalized.id, models.length);
        models.push(normalized);
      } else {
        const existing = models[existingIndex]!;
        const existingName = existing.name;
        const nextName = normalized.name;
        if (
          nextName !== undefined &&
          (existingName === undefined ||
            (existingName === existing.id && nextName !== normalized.id))
        ) {
          models[existingIndex] = { ...existing, name: nextName };
        }
      }
    }
  }
  return {
    ...(typeof raw.audio === "boolean" ? { audio: raw.audio } : {}),
    ...(detectedBackend !== undefined
      ? { detected_backend: detectedBackend }
      : {}),
    ...(typeof raw.kit === "boolean" ? { kit: raw.kit } : {}),
    models,
    url: typeof raw.url === "string" ? raw.url : "",
  };
}

export function normalizeByokTestResult(raw: ByokTestResult): ByokTestResult {
  if (!isPlainObject(raw)) {
    return {
      context_window: 0,
      model_id: "",
      ok: false,
      protocol: "openai-chat",
      url: "",
    };
  }
  const modelId = asOptionalTrimmed(raw.model_id) ?? "";
  const detectedBackend = normalizeDetectedBackend(raw.detected_backend);
  const modelInfo = normalizeByokModel(raw.model_info, modelId || undefined);
  return {
    context_window: asFiniteNonNeg(raw.context_window) ?? 0,
    ...(detectedBackend !== undefined
      ? { detected_backend: detectedBackend }
      : {}),
    model_id: modelId,
    ...(modelInfo !== undefined ? { model_info: modelInfo } : {}),
    ok: raw.ok === true,
    protocol: isByokProtocol(raw.protocol) ? raw.protocol : "openai-chat",
    url: typeof raw.url === "string" ? raw.url : "",
  };
}
