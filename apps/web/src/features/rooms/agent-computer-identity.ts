import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

export type LocalComputerSummary = TeamHubLocalComputerPage["items"][number];

export type ComputerPaletteTone =
  | "local"
  | "rain"
  | "lavender"
  | "acorn"
  | "bluebell"
  | "lake"
  | "sun";

const REMOTE_PALETTE_TONES = [
  "rain",
  "lavender",
  "acorn",
  "bluebell",
  "lake",
  "sun",
] as const satisfies readonly Exclude<ComputerPaletteTone, "local">[];

export interface ComputerBadgeIdentity {
  readonly computerId: string;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly monogram: string;
  readonly isThisComputer: boolean;
  readonly online: boolean;
  readonly platform?: LocalComputerSummary["platform"];
  readonly tone: ComputerPaletteTone;
}

export interface AgentComputerIdentity {
  readonly computer: ComputerBadgeIdentity;
  readonly runtimeType?: TeamHubLocalRuntimeType;
}

export interface ComputerDirectoryIndex {
  readonly computers: readonly ComputerBadgeIdentity[];
  readonly byId: ReadonlyMap<string, ComputerBadgeIdentity>;
  readonly hasThisComputer: boolean;
  readonly showMultiComputerUI: boolean;
}

const HOSTNAME_SUFFIX_RE =
  /(?:\.[^.]+)?\.ts\.net$|\.(?:local|lan|localdomain|home\.arpa)$/iu;
const SEPARATOR_RE = /[-_.\s]+/u;
const LEADING_SEPARATORS_RE = /^[-_.\s]+/u;
const TRAILING_SEPARATORS_RE = /[-_.\s]+$/u;
const MAX_SHORT_LABEL_CHARS = 12;

function hashString(value: string): number {
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/** Strips structural DNS/mDNS/Tailscale suffixes while keeping raw IPs intact. */
export function normalizeComputerHostName(displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed) return "";
  const stripped = trimmed
    .replace(HOSTNAME_SUFFIX_RE, "")
    .replace(TRAILING_SEPARATORS_RE, "");
  return stripped || trimmed;
}

/**
 * Splits a normalized name into structural tokens across separators and
 * ASCII camelCase transitions (e.g., `cdddeMacBook-Pro` -> `["cddde", "Mac", "Book", "Pro"]`).
 */
function splitIdentityTokens(value: string): string[] {
  const rawParts = value.split(SEPARATOR_RE).filter(Boolean);
  const tokens: string[] = [];
  for (const part of rawParts) {
    const camelParts = part
      .replace(/([a-z0-9])([A-Z])/gu, "$1\0$2")
      .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1\0$2")
      .split("\0")
      .filter(Boolean);
    tokens.push(...camelParts);
  }
  return tokens;
}

type BoundaryKind = "camel" | "separator";

function boundaryKindAt(value: string, index: number): BoundaryKind | null {
  if (index <= 0 || index >= value.length) return null;
  const prev = value[index - 1] ?? "";
  const next = value[index] ?? "";
  if (SEPARATOR_RE.test(prev) || SEPARATOR_RE.test(next)) return "separator";
  if (/[a-z0-9]/u.test(prev) && /[A-Z]/u.test(next)) return "camel";
  return null;
}

function longestSharedBoundaryPrefix(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let matched = 0;
  while (
    matched < limit &&
    left[matched]!.toLowerCase() === right[matched]!.toLowerCase()
  ) {
    matched += 1;
  }
  if (matched < 3) return 0;

  for (let index = matched; index >= 3; index -= 1) {
    const leftKind = boundaryKindAt(left, index);
    if (leftKind !== null && leftKind === boundaryKindAt(right, index)) {
      return index;
    }
  }
  return 0;
}

function truncateCompactLabel(value: string): string {
  const chars = [...value];
  if (chars.length <= MAX_SHORT_LABEL_CHARS) return value;
  return `${chars.slice(0, MAX_SHORT_LABEL_CHARS - 1).join("")}…`;
}

/**
 * Derives readable, distinguishing short labels for a tenant's Computers.
 * Strips shared host prefixes at clean token boundaries (e.g., `cdddeMac-Mini`
 * and `cdddeMacBook-Pro` -> `Mac-Mini` and `MacBook-Pro`; `MacBook-Pro` and
 * `MacBook-Air` -> `Pro` and `Air`) without breaking unique names.
 */
export function deriveShortComputerLabels(
  computers: readonly Pick<
    LocalComputerSummary,
    "computer_id" | "display_name"
  >[],
): ReadonlyMap<string, string> {
  const normalized = computers.map((computer) => ({
    id: computer.computer_id,
    base:
      normalizeComputerHostName(computer.display_name) || computer.computer_id,
  }));

  const proposed = new Map<string, string>();
  for (const entry of normalized) {
    let stripLength = 0;
    for (const peer of normalized) {
      if (peer.id === entry.id) continue;
      const shared = longestSharedBoundaryPrefix(entry.base, peer.base);
      if (shared === 0) continue;
      const entryRemainder = entry.base
        .slice(shared)
        .replace(LEADING_SEPARATORS_RE, "");
      const peerRemainder = peer.base
        .slice(shared)
        .replace(LEADING_SEPARATORS_RE, "");
      if (
        [...entryRemainder].length >= 2 &&
        [...peerRemainder].length >= 2 &&
        shared > stripLength
      ) {
        stripLength = shared;
      }
    }
    const candidate =
      stripLength > 0
        ? entry.base.slice(stripLength).replace(LEADING_SEPARATORS_RE, "")
        : entry.base;
    proposed.set(entry.id, candidate || entry.base);
  }

  // Keep full normalized names whenever prefix stripping would create a duplicate.
  const counts = new Map<string, number>();
  for (const label of proposed.values()) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const result = new Map<string, string>();
  for (const entry of normalized) {
    const candidate = proposed.get(entry.id) ?? entry.base;
    const finalLabel =
      (counts.get(candidate.toLowerCase()) ?? 0) > 1 ? entry.base : candidate;
    result.set(entry.id, truncateCompactLabel(finalLabel));
  }
  return result;
}

function monogramCandidates(shortLabel: string, fallback: string): string[] {
  const candidates: string[] = [];
  const pushChar = (char: string | undefined) => {
    if (!char || !/[\p{L}\p{N}]/u.test(char)) return;
    const normalized = /^[a-z]$/u.test(char) ? char.toUpperCase() : char;
    if (!candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };

  const tokens = splitIdentityTokens(shortLabel);
  if (tokens.length > 0) {
    pushChar([...tokens[0]!][0]);
    // Prefer trailing tokens next when leading tokens collide (e.g., Mac-Mini vs MacBook-Pro -> M vs P).
    for (let index = tokens.length - 1; index >= 1; index -= 1) {
      pushChar([...tokens[index]!][0]);
    }
  }
  for (const char of shortLabel) {
    pushChar(char);
  }
  for (const char of fallback) {
    pushChar(char);
  }
  return candidates.length > 0 ? candidates : ["?"];
}

function assignMonograms(
  orderedIds: readonly string[],
  shortLabels: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const used = new Set<string>();
  const assigned = new Map<string, string>();
  for (const id of orderedIds) {
    const shortLabel = shortLabels.get(id) ?? id;
    const candidates = monogramCandidates(shortLabel, id);
    const chosen =
      candidates.find((candidate) => !used.has(candidate)) ?? candidates[0]!;
    used.add(chosen);
    assigned.set(id, chosen);
  }
  return assigned;
}

function assignTones(
  computers: readonly LocalComputerSummary[],
  thisComputerId: string | undefined,
): ReadonlyMap<string, ComputerPaletteTone> {
  const tones = new Map<string, ComputerPaletteTone>();
  const usedRemote = new Set<Exclude<ComputerPaletteTone, "local">>();
  const nonLocal = computers
    .filter((computer) => computer.computer_id !== thisComputerId)
    .sort((left, right) => left.computer_id.localeCompare(right.computer_id));

  for (const computer of computers) {
    if (thisComputerId && computer.computer_id === thisComputerId) {
      tones.set(computer.computer_id, "local");
    }
  }

  for (const computer of nonLocal) {
    const start =
      hashString(computer.computer_id) % REMOTE_PALETTE_TONES.length;
    let chosen = REMOTE_PALETTE_TONES[start]!;
    for (let offset = 0; offset < REMOTE_PALETTE_TONES.length; offset += 1) {
      const candidate =
        REMOTE_PALETTE_TONES[(start + offset) % REMOTE_PALETTE_TONES.length]!;
      if (!usedRemote.has(candidate)) {
        chosen = candidate;
        break;
      }
    }
    usedRemote.add(chosen);
    tones.set(computer.computer_id, chosen);
  }

  return tones;
}

/**
 * Builds the sidebar's Computer directory index: stable order (this computer
 * first, then online, then offline), disambiguated short labels, collision-free
 * monograms, and collision-free palette tones.
 */
export function buildComputerDirectoryIndex(
  computers: readonly LocalComputerSummary[],
  thisComputerId?: string,
): ComputerDirectoryIndex {
  const hasThisComputer = Boolean(
    thisComputerId &&
    computers.some((computer) => computer.computer_id === thisComputerId),
  );
  const effectiveThisId = hasThisComputer ? thisComputerId : undefined;

  const sorted = [...computers].sort((left, right) => {
    const leftLocal = left.computer_id === effectiveThisId ? 1 : 0;
    const rightLocal = right.computer_id === effectiveThisId ? 1 : 0;
    if (leftLocal !== rightLocal) return rightLocal - leftLocal;
    const leftOnline = left.status === "online" ? 1 : 0;
    const rightOnline = right.status === "online" ? 1 : 0;
    if (leftOnline !== rightOnline) return rightOnline - leftOnline;
    return (
      left.display_name.localeCompare(right.display_name) ||
      left.computer_id.localeCompare(right.computer_id)
    );
  });

  const shortLabels = deriveShortComputerLabels(sorted);
  const monograms = assignMonograms(
    sorted.map((computer) => computer.computer_id),
    shortLabels,
  );
  const tones = assignTones(sorted, effectiveThisId);

  const items: ComputerBadgeIdentity[] = sorted.map((computer) => ({
    computerId: computer.computer_id,
    displayName: computer.display_name,
    shortLabel: shortLabels.get(computer.computer_id) ?? computer.display_name,
    monogram: monograms.get(computer.computer_id) ?? "?",
    isThisComputer: computer.computer_id === effectiveThisId,
    online: computer.status === "online",
    platform: computer.platform,
    tone: tones.get(computer.computer_id) ?? "rain",
  }));

  return {
    computers: items,
    byId: new Map(items.map((item) => [item.computerId, item])),
    hasThisComputer,
    showMultiComputerUI: items.length >= 2,
  };
}

/**
 * Merges the current user's owned Computers with Computers observed through
 * visible Agents' availability snapshots (for example, another teammate's
 * Computer in a multiplayer Space or Room).
 */
export function mergeComputersWithAgentAvailability(
  ownedComputers: readonly LocalComputerSummary[],
  availabilityItems: readonly TeamHubTenantAgentAvailabilitySnapshot[],
): LocalComputerSummary[] {
  const merged = new Map<string, LocalComputerSummary>();
  for (const computer of ownedComputers) {
    if (!computer?.computer_id) continue;
    merged.set(computer.computer_id, computer);
  }
  for (const snapshot of availabilityItems) {
    const runtime = snapshot?.local_runtime_status;
    const computerId = runtime?.computer_id?.trim();
    if (!computerId || merged.has(computerId)) continue;
    const displayName = runtime?.display_name?.trim() || computerId;
    const status = runtime?.computer_status === "online" ? "online" : "offline";
    merged.set(computerId, {
      active_operations: 0,
      computer_id: computerId,
      display_name: displayName,
      runtimes: [],
      status,
      upgrade_required: false,
      workspace_grants: [],
    });
  }
  return [...merged.values()];
}

/**
 * Maps each tenant Agent's actor id to its placed Computer identity when
 * multi-computer UI is active and the placement points to a known Computer.
 */
export function buildAgentComputerMap(
  agents: readonly TeamHubTenantAgent[],
  directory: ComputerDirectoryIndex,
  availabilityItems?: readonly TeamHubTenantAgentAvailabilitySnapshot[],
): ReadonlyMap<string, AgentComputerIdentity> {
  const result = new Map<string, AgentComputerIdentity>();
  if (!directory.showMultiComputerUI) return result;

  for (const agent of agents) {
    const actorId = agent.actor?.id;
    const placement = agent.runtime?.placement;
    if (!actorId || !placement?.computer_id) continue;
    const computer = directory.byId.get(placement.computer_id);
    if (!computer) continue;
    result.set(actorId, {
      computer,
      runtimeType: placement.runtime_type,
    });
  }

  for (const snapshot of availabilityItems ?? []) {
    const actorId = snapshot?.actor_id;
    const runtime = snapshot?.local_runtime_status;
    if (!actorId || result.has(actorId) || !runtime?.computer_id) continue;
    const computer = directory.byId.get(runtime.computer_id);
    if (!computer) continue;
    result.set(actorId, {
      computer,
      runtimeType: runtime.runtime_type,
    });
  }

  return result;
}
