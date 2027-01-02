import { authorizationLink, isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { localExecutionBlocked } from "@/features/local-computer/local-plugin";
import type {
  TeamHubLocalComputer,
  TeamHubLocalComputerPlugin,
} from "@/features/teamhub/teamhub-types";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelPairingChallengeResponse =
  components["schemas"]["IMChannelPairingChallengeResponse"];
type IMChannelPairingComponent =
  components["schemas"]["IMChannelPairingComponent"];
type IMChannelPairingOption = NonNullable<
  IMChannelPairingComponent["options"]
>[number];
type IMChannelPairingSession = components["schemas"]["IMChannelPairingSession"];
type PairingStatus = IMChannelPairingSession["status"];
type IMChannelPlugin = components["schemas"]["IMChannelPlugin"];
type IMChannelTestResponse = components["schemas"]["IMChannelTestResponse"];
type LocalPluginChannel = NonNullable<
  TeamHubLocalComputerPlugin["channels"]
>[number];

export interface ActiveChannelCodeState {
  readonly bindingId: string;
  readonly code: string;
  readonly expiresAtIso: string;
}

const VALID_PAIRING_STATUSES: ReadonlySet<PairingStatus> = new Set([
  "waiting",
  "waiting_action",
  "waiting_browser",
  "waiting_scan",
  "scanned",
  "need_verify_code",
  "verify_code_blocked",
  "confirmed",
  "expired",
  "failed",
]);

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

const AWAITING_CONFIRMATION_STATUSES: ReadonlySet<PairingStatus> = new Set([
  "waiting",
  "waiting_scan",
  "scanned",
  "waiting_browser",
]);

/** Returns true while the pairing dialog should continue polling the server. */
export function awaitingPairingConfirmation(
  status: PairingStatus | undefined,
): boolean {
  return status !== undefined && AWAITING_CONFIRMATION_STATUSES.has(status);
}

const CHALLENGE_REQUIRED_PAIRING_STATUSES: ReadonlySet<PairingStatus> = new Set(
  [
    "waiting",
    "waiting_action",
    "waiting_browser",
    "waiting_scan",
    "need_verify_code",
  ],
);

const MAX_PAIRING_QR_UTF8_BYTES = 2331;
const utf8Encoder = new TextEncoder();

/** Returns a trimmed string when the wire value is a string, else empty string. */
export function normalizeTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Returns the original string when it contains non-whitespace characters. */
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

/** Validates an external HTTPS pairing link against the current host. */
export function safePairingLink(
  value: unknown,
  currentHost?: string,
): URL | undefined {
  const host =
    currentHost ??
    (typeof window !== "undefined" ? window.location?.hostname : undefined);
  return authorizationLink(value, host);
}

/** Returns true when a raw pairing link value was present but rejected as unsafe. */
export function isRejectedPairingLink(
  rawValue: unknown,
  safeUrl: URL | undefined,
): boolean {
  if (safeUrl || rawValue === undefined || rawValue === null) return false;
  return typeof rawValue === "string" ? rawValue.length > 0 : true;
}

/** Returns true when a QR value fits qrcode-generator Version 40-M UTF-8 capacity. */
export function isRenderableQrValue(value: unknown): boolean {
  const text = nonEmptyString(value);
  return (
    text !== undefined &&
    utf8Encoder.encode(text).byteLength <= MAX_PAIRING_QR_UTF8_BYTES
  );
}

export interface ChannelBindingExpectation {
  readonly expectedProvider?: string;
  readonly expectedEnabled?: boolean;
}

/** Validates PATCH /v0/channels/{provider} IMChannelBinding response contract. */
export function isValidChannelBinding(
  raw: unknown,
  expected?: ChannelBindingExpectation,
): raw is IMChannelBinding {
  if (!isRecord(raw) || typeof raw.enabled !== "boolean") return false;
  const provider = nonEmptyString(raw.provider);
  if (nonEmptyString(raw.id) === undefined || provider === undefined)
    return false;
  const optionalStrings = [raw.runtime_status, raw.created_at, raw.updated_at];
  if (!optionalStrings.every((v) => v === undefined || typeof v === "string"))
    return false;
  if (
    expected?.expectedProvider !== undefined &&
    provider.trim() !== expected.expectedProvider.trim()
  )
    return false;
  return (
    expected?.expectedEnabled === undefined ||
    raw.enabled === expected.expectedEnabled
  );
}

/** Returns a validated IMChannelBinding or throws on malformed PATCH payloads. */
export function assertValidChannelBinding(
  raw: unknown,
  expected?: ChannelBindingExpectation,
): IMChannelBinding {
  if (!isValidChannelBinding(raw, expected))
    throw new Error("Invalid channel binding response");
  return raw;
}

/** Validates POST /v0/channels/{provider}/test response contract. */
export function isValidChannelTestResponse(
  raw: unknown,
): raw is IMChannelTestResponse {
  return isRecord(raw) && typeof raw.ok === "boolean";
}

/** Validates PUT /v0/channels/{provider}/config response contract. */
export function isValidChannelConfigureResponse(
  raw: unknown,
  hasExistingBinding = false,
): raw is IMChannelPairingChallengeResponse {
  if (!isRecord(raw)) return false;
  if (isRecord(raw.binding) && nonEmptyString(raw.binding.id) !== undefined)
    return true;
  return (
    hasExistingBinding &&
    raw.binding === undefined &&
    nonEmptyString(raw.pairing_code) !== undefined
  );
}

/** Validates POST /v0/channels/{provider}/pairing-code response contract. */
export function isValidChannelRefreshCodeResponse(
  raw: unknown,
): raw is IMChannelPairingChallengeResponse {
  return isRecord(raw) && nonEmptyString(raw.pairing_code) !== undefined;
}

function hasPartText(part: {
  label?: unknown;
  translations?: unknown;
}): boolean {
  return (
    nonEmptyString(part.label) !== undefined ||
    (isRecord(part.translations) &&
      Object.values(part.translations).some(
        (e) => nonEmptyString(e) !== undefined,
      ))
  );
}

/** Filters pairing select/confirm options to unique non-empty values with readable text. */
export function safePairingOptions(options: unknown): IMChannelPairingOption[] {
  if (!Array.isArray(options)) return [];
  const seen = new Set<string>();
  return options.filter((opt): opt is IMChannelPairingOption => {
    if (!isRecord(opt) || !hasPartText(opt)) return false;
    const value = nonEmptyString(opt.value);
    if (value === undefined || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function isSubmittablePairingPart(part: IMChannelPairingComponent): boolean {
  if (part.type === "input") return true;
  return (
    (part.type === "select" || part.type === "confirm") &&
    safePairingOptions(part.options).length > 0
  );
}

function isRenderablePairingPart(
  part: IMChannelPairingComponent,
  currentHost?: string,
): boolean {
  switch (part.type) {
    case "qr":
      return isRenderableQrValue(part.value);
    case "link":
      return safePairingLink(part.value, currentHost) !== undefined;
    case "input":
    case "select":
    case "confirm":
      return isSubmittablePairingPart(part);
    case "notice":
      return hasPartText(part) || nonEmptyString(part.value) !== undefined;
    default:
      return false;
  }
}

/** Extracts displayable pairing components from view, legacy challenge, or verify-code sessions. */
export function pairingPartsFor(
  session: IMChannelPairingSession,
): IMChannelPairingComponent[] {
  if (!isRecord(session)) return [];
  const { challenge, status } = session;
  if (isRecord(challenge) && challenge.type === "view") {
    if (!Array.isArray(challenge.components)) return [];
    return challenge.components.filter(
      (item): item is IMChannelPairingComponent =>
        isRecord(item) && typeof item.type === "string",
    );
  }
  const parts: IMChannelPairingComponent[] = [];
  const qr =
    isRecord(challenge) && challenge.type === "qr"
      ? challenge.value
      : session.qr_code_url;
  if (nonEmptyString(qr) !== undefined) parts.push({ type: "qr", value: qr });
  if (
    isRecord(challenge) &&
    challenge.type === "url" &&
    challenge.value !== undefined &&
    challenge.value !== null &&
    (typeof challenge.value !== "string" || challenge.value.trim().length > 0)
  )
    parts.push({ type: "link", value: challenge.value });
  if (status === "need_verify_code") parts.push({ type: "input" });
  return parts;
}

/** Returns true when a pairing session exposes at least one renderable challenge part. */
export function hasRenderablePairingChallenge(
  session: IMChannelPairingSession,
  currentHost?: string,
): boolean {
  const parts = pairingPartsFor(session);
  if (parts.length === 0) return false;
  const hasRejectedLink = parts.some(
    (p) =>
      p.type === "link" &&
      isRejectedPairingLink(p.value, safePairingLink(p.value, currentHost)),
  );
  const hasOverflowQr = parts.some(
    (p) =>
      p.type === "qr" &&
      nonEmptyString(p.value) !== undefined &&
      !isRenderableQrValue(p.value),
  );
  if (hasRejectedLink || hasOverflowQr) return false;
  const hasSubmittable = parts.some(isSubmittablePairingPart);
  const hasBrokenChoice = parts.some(
    (p) =>
      (p.type === "select" || p.type === "confirm") &&
      safePairingOptions(p.options).length === 0,
  );
  if (hasBrokenChoice && !hasSubmittable) return false;
  if (session.status === "need_verify_code") return hasSubmittable;
  return parts.some((p) => isRenderablePairingPart(p, currentHost));
}

/** Validates IMChannelPairingSession payloads across init, polling, and verify-code. */
export function isValidChannelPairingSession(
  raw: unknown,
  currentHost?: string,
): raw is IMChannelPairingSession {
  if (
    !isRecord(raw) ||
    nonEmptyString(raw.pairing_id) === undefined ||
    typeof raw.status !== "string" ||
    !VALID_PAIRING_STATUSES.has(raw.status as IMChannelPairingSession["status"])
  )
    return false;
  const session = raw as unknown as IMChannelPairingSession;
  return (
    !CHALLENGE_REQUIRED_PAIRING_STATUSES.has(session.status) ||
    hasRenderablePairingChallenge(session, currentHost)
  );
}

/** Extracts an active pairing code record when both binding ID and code are valid. */
export function extractChannelActiveCode(
  res: IMChannelPairingChallengeResponse | undefined,
  fallbackBindingId?: string,
): ActiveChannelCodeState | null {
  const bindingId =
    nonEmptyString(res?.binding?.id) ?? nonEmptyString(fallbackBindingId) ?? "";
  const code =
    typeof res?.pairing_code === "string" ? res.pairing_code.trim() : "";
  if (!bindingId || !code) return null;
  const expiresAtIso =
    typeof res?.pairing_expires_at === "string" ? res.pairing_expires_at : "";
  return { bindingId, code, expiresAtIso };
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
  const computers = Array.isArray(opts.computers) ? opts.computers : [];
  for (const rawComputer of computers) {
    if (!isRecord(rawComputer)) continue;
    const computer = rawComputer as unknown as TeamHubLocalComputer;
    const computerId = nonEmptyString(computer.computer_id);
    if (!computerId || computer.status !== "online") continue;
    const localPlugins = Array.isArray(computer.local_plugins)
      ? computer.local_plugins
      : [];
    for (const plugin of localPlugins) {
      if (!isRecord(plugin)) continue;
      const pluginId = nonEmptyString(plugin.id);
      const fingerprint = nonEmptyString(plugin.fingerprint);
      if (!pluginId || !fingerprint || localExecutionBlocked(computer, plugin))
        continue;
      const channels = Array.isArray(plugin.channels) ? plugin.channels : [];
      for (const channel of channels) {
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
