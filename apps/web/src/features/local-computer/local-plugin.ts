import type {
  TeamHubAgentReasoningEffort,
  TeamHubPluginCapability,
  TeamHubPluginConnector,
  TeamHubPluginEnvKeySpec,
  TeamHubLocalComputer,
  TeamHubLocalComputerPlugin,
} from "@/features/teamhub/teamhub-types";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeAllowedEnvList(raw: unknown): TeamHubPluginEnvKeySpec[] {
  if (!Array.isArray(raw)) return [];
  const specs: TeamHubPluginEnvKeySpec[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    if (!key) continue;
    const label =
      typeof entry.label === "string" && entry.label.trim()
        ? entry.label.trim()
        : key;
    const placeholder =
      typeof entry.placeholder === "string" ? entry.placeholder : undefined;
    specs.push({
      key,
      label,
      required: Boolean(entry.required),
      secret: Boolean(entry.secret),
      ...(placeholder !== undefined ? { placeholder } : {}),
    });
  }
  return specs;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const CONNECTOR_AUTHORIZATIONS = new Set<
  NonNullable<TeamHubPluginConnector["authorization"]>
>(["required", "expired", "partial", "unverified", "ready"]);

export function normalizeConnectorAuthorization(
  value: unknown,
): TeamHubPluginConnector["authorization"] {
  return typeof value === "string" &&
    CONNECTOR_AUTHORIZATIONS.has(
      value as NonNullable<TeamHubPluginConnector["authorization"]>,
    )
    ? (value as NonNullable<TeamHubPluginConnector["authorization"]>)
    : undefined;
}

function normalizeConnectorAuthorizationAttempt(
  value: unknown,
): TeamHubPluginConnector["authorization_attempt"] {
  return value === "pending" || value === "failed" ? value : undefined;
}

export function isPluginCapability(
  value: unknown,
): value is TeamHubPluginCapability {
  return (
    value === "runtime" ||
    value === "skill" ||
    value === "channel" ||
    value === "connector"
  );
}

export function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function normalizeObjectList<T extends Record<string, unknown>>(
  raw: unknown,
  requiredKey: keyof T & string,
): T[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (entry): entry is T =>
      isPlainObject(entry) &&
      typeof entry[requiredKey] === "string" &&
      entry[requiredKey].length > 0,
  );
}

/**
 * Defensively normalizes one wire `local_plugins` entry so null items or
 * malformed array fields (`allowed_env: null`, `configured_env_keys: null`,
 * `connectors: [null]`) never throw during render or polling.
 */
export function normalizeLocalPlugin(
  raw: unknown,
): TeamHubLocalComputerPlugin | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const rawChannels = normalizeObjectList<
    NonNullable<TeamHubLocalComputerPlugin["channels"]>[number]
  >(raw.channels, "id")?.map((channel) => ({
    ...channel,
    name: optionalText(channel.name) || channel.id,
  }));
  const rawConnectors = normalizeObjectList<
    NonNullable<TeamHubLocalComputerPlugin["connectors"]>[number]
  >(raw.connectors, "id")?.map((connector) => ({
    ...connector,
    name: optionalText(connector.name) || connector.id,
    description: optionalText(connector.description),
    message: optionalText(connector.message),
    authorization: normalizeConnectorAuthorization(connector.authorization),
    authorization_attempt: normalizeConnectorAuthorizationAttempt(
      connector.authorization_attempt,
    ),
  }));
  const rawSkills = normalizeObjectList<
    NonNullable<TeamHubLocalComputerPlugin["skills"]>[number]
  >(raw.skills, "name")?.map((skill) => ({
    ...skill,
    description: typeof skill.description === "string" ? skill.description : "",
  }));
  const rawModels =
    normalizeObjectList<TeamHubLocalComputerPlugin["models"][number]>(
      raw.models,
      "id",
    ) ?? [];

  return {
    ...(raw as unknown as TeamHubLocalComputerPlugin),
    id,
    name: optionalText(raw.name) || id,
    description: optionalText(raw.description),
    version: optionalText(raw.version),
    plugin_version: optionalText(raw.plugin_version),
    message: optionalText(raw.message),
    icon_svg: optionalText(raw.icon_svg),
    install_hint: optionalText(raw.install_hint),
    docs_url: optionalText(raw.docs_url),
    subscription_url: optionalText(raw.subscription_url),
    enabled: Boolean(raw.enabled),
    installed: Boolean(raw.installed),
    allowed_env: normalizeAllowedEnvList(raw.allowed_env),
    configured_env_keys: normalizeStringList(raw.configured_env_keys),
    models: rawModels,
    capabilities: Array.isArray(raw.capabilities)
      ? raw.capabilities.filter(isPluginCapability)
      : undefined,
    channels: rawChannels,
    connectors: rawConnectors,
    skills: rawSkills,
  };
}

/**
 * Normalizes a Computer's `local_plugins` inventory. Preserves `undefined` when
 * the list is absent (unknown inventory) and returns a sanitized array when
 * present (empty array remains authoritative).
 */
export function normalizeLocalPlugins(
  raw: unknown,
): TeamHubLocalComputerPlugin[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const normalized: TeamHubLocalComputerPlugin[] = [];
  for (const entry of raw) {
    const plugin = normalizeLocalPlugin(entry);
    if (plugin) normalized.push(plugin);
  }
  return normalized;
}

export function splitPluginModelId(
  modelId: string | undefined | null,
): { readonly pluginId: string; readonly rawModel: string } | undefined {
  if (!modelId) return undefined;
  const trimmed = modelId.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex >= trimmed.length - 1) return undefined;
  return {
    pluginId: trimmed.slice(0, slashIndex),
    rawModel: trimmed.slice(slashIndex + 1),
  };
}

export function pluginModelName(id: string): string {
  // The catalog owns display names. Without a label, keep the route opaque.
  return splitPluginModelId(id)?.rawModel ?? id;
}

export function stripPluginPrefixFromModelLabel(
  label: string,
  harnessName: string,
): string {
  const trimmedName = harnessName.trim();
  if (!trimmedName) return label;
  for (const separator of [" \u00b7 ", " - ", ": "]) {
    const prefix = `${trimmedName}${separator}`;
    if (label.startsWith(prefix)) {
      return label.slice(prefix.length).trim() || label;
    }
  }
  return label;
}

export function resolvePluginCapabilities(
  plugin: Pick<TeamHubLocalComputerPlugin, "capabilities"> | null | undefined,
): readonly TeamHubPluginCapability[] {
  if (!plugin || !Array.isArray(plugin.capabilities)) return [];
  return plugin.capabilities.filter(isPluginCapability);
}

export function hasAcpRuntimeCapability(
  plugin: Pick<TeamHubLocalComputerPlugin, "capabilities">,
): boolean {
  return resolvePluginCapabilities(plugin).includes("runtime");
}

export function isStandaloneRuntime(
  plugin: TeamHubLocalComputerPlugin,
): boolean {
  const capabilities = resolvePluginCapabilities(plugin);
  return capabilities.length === 1 && capabilities[0] === "runtime";
}

export function localExecutionBlocked(
  computer: Pick<TeamHubLocalComputer, "allow_unverified_plugins">,
  plugin: TeamHubLocalComputerPlugin,
): boolean {
  return (
    plugin.source === "local" &&
    computer.allow_unverified_plugins === false &&
    !plugin.allow_unverified
  );
}

// A composite package may still provide Markdown skills or HTTP connectors.
export function runtimeBlockedByPolicy(
  computer: Pick<TeamHubLocalComputer, "allow_unverified_plugins">,
  plugin: TeamHubLocalComputerPlugin,
): boolean {
  const channels = Array.isArray(plugin.channels) ? plugin.channels : [];
  return (
    localExecutionBlocked(computer, plugin) &&
    (isStandaloneRuntime(plugin) ||
      (channels.length > 0 && resolvePluginCapabilities(plugin).length === 1))
  );
}

// Connector discovery and plugin consent are not ACP diagnostics.
export function pluginRuntimeStatus(plugin: TeamHubLocalComputerPlugin) {
  if (
    !plugin.enabled ||
    plugin.status === "disabled" ||
    plugin.status === "discovered"
  )
    return "unknown";
  return plugin.status;
}

export function canPairChannel(
  plugin: TeamHubLocalComputerPlugin,
  channel: NonNullable<TeamHubLocalComputerPlugin["channels"]>[number],
) {
  return (
    plugin.enabled && !!plugin.fingerprint && channel.status === "pairable"
  );
}

// Skills and HTTP connectors do not start the programs that are missing.
export function usableWithoutInstall(
  plugin: TeamHubLocalComputerPlugin,
): boolean {
  return (
    Boolean(plugin.install) &&
    (resolvePluginCapabilities(plugin).includes("skill") ||
      Boolean(plugin.connectors?.some((c) => c.transport === "http")))
  );
}

export function needsRuntimeSetup(
  plugin: TeamHubLocalComputerPlugin | null | undefined,
): boolean {
  if (!isPlainObject(plugin)) return false;
  if (plugin.install) return true;
  const channels = Array.isArray(plugin.channels)
    ? plugin.channels.filter(isPlainObject)
    : [];
  if (
    channels.some((channel) => channel.status === "authentication_required")
  ) {
    return true;
  }
  if (!isStandaloneRuntime(plugin) && channels.length === 0) return false;
  const allowedEnv = Array.isArray(plugin.allowed_env)
    ? plugin.allowed_env.filter(isPlainObject)
    : [];
  const configuredEnvKeys = Array.isArray(plugin.configured_env_keys)
    ? plugin.configured_env_keys.filter(
        (key): key is string => typeof key === "string",
      )
    : [];
  // A running CLI can authenticate through its own login without a saved key.
  if (plugin.status === "authentication_required") return true;
  if (plugin.enabled) return false;
  const signedIn = plugin.sign_in === "signed_in";
  return (
    (Boolean(plugin.sign_in) && !signedIn && configuredEnvKeys.length === 0) ||
    allowedEnv.some(
      (field) =>
        Boolean(field.required) &&
        !(signedIn && Boolean(field.secret)) &&
        typeof field.key === "string" &&
        !configuredEnvKeys.includes(field.key),
    )
  );
}

export function resolveAgentPlugin(
  computer: Pick<TeamHubLocalComputer, "local_plugins"> | undefined,
  runtimeType: string | undefined,
  modelId: string | undefined | null,
): TeamHubLocalComputerPlugin | undefined {
  if (runtimeType !== "acp") return undefined;
  const plugins = (normalizeLocalPlugins(computer?.local_plugins) ?? []).filter(
    hasAcpRuntimeCapability,
  );
  if (plugins.length === 0) return undefined;
  const parsed = splitPluginModelId(modelId);
  if (parsed) {
    return plugins.find((item) => item.id === parsed.pluginId);
  }
  return (
    plugins.find((item) => pluginRuntimeStatus(item) === "ready") ??
    plugins.find((item) => item.enabled) ??
    plugins[0]
  );
}

export function pluginChoice(
  plugin: Pick<TeamHubLocalComputerPlugin, "id">,
): string {
  return `acp:${plugin.id}`;
}

type Runtime = TeamHubLocalComputer["runtimes"][number];

export interface LocalRuntimeChoice {
  computerId: string;
  runtimeType?: Runtime["type"];
  pluginId?: string;
  modelId?: string;
  effort?: TeamHubAgentReasoningEffort;
}

export function pluginRuntimeSelection({
  computer,
  runtime,
  pluginId,
  modelId,
  models,
}: {
  computer: Pick<TeamHubLocalComputer, "local_plugins"> | undefined;
  runtime: Runtime | undefined;
  pluginId?: string;
  modelId?: string;
  models: readonly Runtime["models"][number][];
}) {
  const enabledPlugins = (
    normalizeLocalPlugins(computer?.local_plugins) ?? []
  ).filter((plugin) => plugin.enabled && hasAcpRuntimeCapability(plugin));
  // The aggregate ACP catalog may belong to another plugin while this one signs in.
  const activePlugin = pluginId
    ? enabledPlugins.find((plugin) => plugin.id === pluginId)
    : resolveAgentPlugin(computer, runtime?.type, modelId);
  const modelOptions =
    activePlugin?.enabled &&
    pluginRuntimeStatus(activePlugin) === "ready" &&
    runtime?.type === "acp"
      ? models.filter(
          (item) => splitPluginModelId(item.id)?.pluginId === activePlugin.id,
        )
      : pluginId || (runtime?.type === "acp" && computer?.local_plugins)
        ? []
        : models;
  const activeModels = Array.isArray(activePlugin?.models)
    ? activePlugin.models
    : [];
  const preferredId = activeModels.find((item) => item?.is_default)?.id;
  return {
    enabledPlugins,
    activePlugin,
    runtime:
      runtime?.type === "acp" && activePlugin
        ? {
            ...runtime,
            status: pluginRuntimeStatus(activePlugin),
            message: activePlugin.message,
          }
        : runtime,
    modelOptions,
    defaultModel:
      modelOptions.find((item) => item.id === preferredId) ??
      modelOptions.find((item) => item.is_default) ??
      modelOptions[0],
    runtimeChoice(value: string) {
      const plugin = enabledPlugins.find(
        (item) => pluginChoice(item) === value,
      );
      return plugin
        ? { runtimeType: "acp" as const, pluginId: plugin.id }
        : { runtimeType: value as Runtime["type"] };
    },
  };
}
