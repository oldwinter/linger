import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { localExecutionBlocked } from "@/features/local-computer/local-plugin";
import type {
  TeamHubLocalComputer,
  TeamHubLocalComputerPlugin,
} from "@/features/teamhub/teamhub-types";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelPlugin = components["schemas"]["IMChannelPlugin"];
type LocalPluginChannel = NonNullable<
  TeamHubLocalComputerPlugin["channels"]
>[number];

export interface PairingTarget {
  provider: string;
  name: string;
  pairingHint?: IMChannelPlugin["pairing_hint"];
  computerId?: string;
  computerName?: string;
  fingerprint?: string;
  icon?: string;
  capabilities?: readonly string[] | undefined;
}

export interface NormalizedChannelPlugin {
  readonly id: string;
  readonly name: string;
  readonly icon_svg?: string;
  readonly pairing_hint?: IMChannelPlugin["pairing_hint"];
  readonly capabilities?: readonly string[];
}

export interface BuildPairedChannelTargetsOptions {
  readonly dataPresent: boolean;
  readonly isPending: boolean;
  readonly supportedProviders: readonly string[];
  readonly plugins: readonly NormalizedChannelPlugin[];
  readonly bindings: readonly IMChannelBinding[];
  readonly computers: unknown;
  readonly dedicatedProviders: ReadonlySet<string>;
  readonly openParam: string | undefined;
  readonly pinnedComputerId: string | null;
  readonly resolveChannelName: (provider: string, fallback: string) => string;
  readonly canPairLocalChannel: (
    plugin: TeamHubLocalComputerPlugin,
    channel: LocalPluginChannel,
  ) => boolean;
}

/** Returns a trimmed string when the wire value is a string, else empty string. */
export function normalizeTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function filterNonEmptyStrings(raw: readonly unknown[]): readonly string[] {
  return raw.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim().length > 0,
  );
}

/** Extracts string capabilities only when the wire field is an array. */
export function normalizeCapabilities(
  raw: unknown,
): readonly string[] | undefined {
  return Array.isArray(raw) ? filterNonEmptyStrings(raw) : undefined;
}

/** Keeps only non-empty string provider identifiers from a channels payload. */
export function normalizeSupportedProviders(raw: unknown): readonly string[] {
  return Array.isArray(raw) ? filterNonEmptyStrings(raw) : [];
}

/** Filters malformed plugin entries and normalizes their array fields. */
export function normalizeChannelPlugins(
  raw: unknown,
): readonly NormalizedChannelPlugin[] {
  if (!Array.isArray(raw)) return [];
  const normalized: NormalizedChannelPlugin[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = nonEmptyString(entry.id);
    if (!id) continue;
    const iconSvg = nonEmptyString(entry.icon_svg);
    const pairingHint = entry.pairing_hint === "scan" ? "scan" : undefined;
    normalized.push({
      id,
      name: nonEmptyString(entry.name) ?? id,
      ...(iconSvg ? { icon_svg: iconSvg } : {}),
      ...(pairingHint ? { pairing_hint: pairingHint } : {}),
      capabilities: normalizeCapabilities(entry.capabilities),
    });
  }
  return normalized;
}

/** Keeps only plain-object bindings with a non-empty string provider. */
export function normalizeChannelBindings(
  raw: unknown,
): readonly IMChannelBinding[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is IMChannelBinding =>
      isRecord(entry) && nonEmptyString(entry.provider) !== undefined,
  );
}

/** Builds pairing targets from server plugins, online local plugins, and offline bindings. */
export function buildPairedChannelTargets(
  opts: BuildPairedChannelTargetsOptions,
): Map<string, PairingTarget> {
  const targets = new Map<string, PairingTarget>();

  if (!opts.dataPresent && opts.isPending) {
    targets.set("wechat", {
      provider: "wechat",
      name: opts.resolveChannelName("wechat", "WeChat"),
      pairingHint: "scan",
    });
  }
  for (const provider of opts.supportedProviders) {
    if (opts.dedicatedProviders.has(provider)) continue;
    const plugin = opts.plugins.find((item) => item.id === provider);
    targets.set(provider, {
      provider,
      name: opts.resolveChannelName(provider, plugin?.name ?? provider),
      pairingHint: plugin?.pairing_hint,
      capabilities: plugin?.capabilities,
      ...(plugin?.icon_svg ? { icon: plugin.icon_svg } : {}),
    });
  }
  for (const rawComputer of Array.isArray(opts.computers)
    ? opts.computers
    : []) {
    if (!isRecord(rawComputer)) continue;
    const computer = rawComputer as unknown as TeamHubLocalComputer;
    const computerId = nonEmptyString(computer.computer_id);
    if (!computerId || computer.status !== "online") continue;
    for (const plugin of Array.isArray(computer.local_plugins)
      ? computer.local_plugins
      : []) {
      if (!isRecord(plugin)) continue;
      const pluginId = nonEmptyString(plugin.id);
      const fingerprint = nonEmptyString(plugin.fingerprint);
      if (
        !pluginId ||
        !fingerprint ||
        localExecutionBlocked(computer, plugin)
      ) {
        continue;
      }
      for (const channel of Array.isArray(plugin.channels)
        ? plugin.channels
        : []) {
        if (!isRecord(channel)) continue;
        const channelId = nonEmptyString(channel.id);
        if (!channelId || !opts.canPairLocalChannel(plugin, channel)) continue;
        const provider = `plugin.${pluginId}.${channelId}`;
        const binding = opts.bindings.find(
          (item) => item.provider === provider,
        );
        const pinned = opts.openParam === provider && opts.pinnedComputerId;
        if (pinned && pinned !== computerId) continue;
        if (targets.has(provider) && binding?.computer_id !== computerId)
          continue;
        const iconSvg = nonEmptyString(plugin.icon_svg);
        targets.set(provider, {
          provider,
          name: nonEmptyString(channel.name) ?? channelId,
          capabilities: normalizeCapabilities(channel.capabilities) ?? ["text"],
          computerId,
          computerName: nonEmptyString(computer.display_name) ?? computerId,
          fingerprint,
          ...(iconSvg ? { icon: iconSvg } : {}),
        });
      }
    }
  }
  for (const binding of opts.bindings) {
    if (
      !binding.provider.startsWith("plugin.") ||
      targets.has(binding.provider)
    )
      continue;
    targets.set(binding.provider, {
      provider: binding.provider,
      name:
        nonEmptyString(binding.display_label) ||
        binding.provider.split(".")[1] ||
        binding.provider,
    });
  }
  return targets;
}
