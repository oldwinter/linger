import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
  TeamHubRoomListItem,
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

export const RUNTIME_DISPLAY_NAMES = {
  acp: "ACP",
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
  dsh: "DeepSeek Harness",
} as const satisfies Record<TeamHubLocalRuntimeType, string>;

export interface ComputerBadgeIdentity {
  readonly computerId: string;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly isThisComputer: boolean;
  readonly isRemoteTeammate: boolean;
  readonly ownerLabel?: string;
  readonly ownerDisplayName?: string;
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

export interface BuildComputerDirectoryOptions {
  readonly agents?: readonly TeamHubTenantAgent[];
  readonly availability?: readonly TeamHubTenantAgentAvailabilitySnapshot[];
  readonly currentActorId?: string;
}

export const OTHER_COMPUTER_GROUP_ID = "__other__";

export interface SidebarComputerGroup {
  readonly id: string;
  readonly computer?: ComputerBadgeIdentity;
  readonly rooms: readonly TeamHubRoomListItem[];
}

const HOSTNAME_SUFFIX_RE =
  /(?:\.[^.]+)?\.ts\.net$|\.(?:local|lan|localdomain|home\.arpa)$/iu;
const SEPARATOR_RE = /[-_.\s]+/u;
const LEADING_SEPARATORS_RE = /^[-_.\s]+/u;
const TRAILING_SEPARATORS_RE = /[-_.\s]+$/u;
const MAX_SHORT_LABEL_CHARS = 14;
const MAX_OWNER_LABEL_CHARS = 10;

interface RawComputerEntry {
  readonly computerId: string;
  readonly displayName: string;
  readonly isRemoteTeammate: boolean;
  readonly ownerLabel?: string;
  readonly ownerDisplayName?: string;
  readonly online: boolean;
  readonly platform?: LocalComputerSummary["platform"];
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function truncateCompactLabel(
  value: string,
  maxChars = MAX_SHORT_LABEL_CHARS,
): string {
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** Strips structural DNS/mDNS/Tailscale suffixes while keeping raw IPs intact. */
export function normalizeComputerHostName(
  displayName: string | null | undefined,
): string {
  if (typeof displayName !== "string") return "";
  const trimmed = displayName.trim();
  if (!trimmed) return "";
  const stripped = trimmed
    .replace(HOSTNAME_SUFFIX_RE, "")
    .replace(TRAILING_SEPARATORS_RE, "");
  return stripped || trimmed;
}

/** Extracts a concise teammate owner name (e.g., `Alice Wang` -> `Alice`). */
export function deriveOwnerShortName(
  displayName: string | null | undefined,
): string | undefined {
  if (typeof displayName !== "string") return undefined;
  const trimmed = displayName.trim();
  if (!trimmed) return undefined;
  const firstToken = trimmed.split(/\s+/u)[0] ?? trimmed;
  return truncateCompactLabel(firstToken, MAX_OWNER_LABEL_CHARS);
}

/**
 * Strips a redundant leading owner prefix from a teammate's host label so
 * `Alice` + `Alice-MacBook-Pro` formats cleanly as `Alice · MacBook-Pro`
 * rather than repeating the owner's name.
 */
function stripLeadingOwnerPrefix(host: string, ownerLabel: string): string {
  if (!ownerLabel) return host;
  const lowerHost = host.toLowerCase();
  const lowerOwner = ownerLabel.toLowerCase();
  if (!lowerHost.startsWith(lowerOwner) || host.length <= ownerLabel.length) {
    return host;
  }
  let remainder = host.slice(ownerLabel.length);
  const possessive = /^(?:['’]s\s+|\u7684\s*|[-_.\s]+)/u.exec(remainder);
  if (possessive) {
    remainder = remainder.slice(possessive[0].length);
  } else if (!/^[A-Z]/u.test(remainder)) {
    return host;
  }
  return [...remainder].length >= 2 ? remainder : host;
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

/**
 * Derives readable, distinguishing short labels for a set of Computers.
 * Strips shared host prefixes at clean token boundaries (e.g., `cdddeMac-Mini`
 * and `cdddeMacBook-Pro` -> `Mac-Mini` and `MacBook-Pro`; `MacBook-Pro` and
 * `MacBook-Air` -> `Pro` and `Air`) without breaking unique names.
 */
export function deriveShortComputerLabels(
  computers: readonly (
    | {
        readonly computer_id: string;
        readonly display_name?: string | null;
        readonly owner_label?: string | null;
      }
    | null
    | undefined
  )[],
): ReadonlyMap<string, string> {
  const normalized: { id: string; base: string }[] = [];
  for (const computer of computers ?? []) {
    if (
      !computer ||
      typeof computer !== "object" ||
      typeof computer.computer_id !== "string" ||
      !computer.computer_id.trim()
    ) {
      continue;
    }
    const host =
      normalizeComputerHostName(computer.display_name) || computer.computer_id;
    const ownerLabel =
      typeof computer.owner_label === "string"
        ? computer.owner_label.trim()
        : "";
    const base = ownerLabel ? stripLeadingOwnerPrefix(host, ownerLabel) : host;
    normalized.push({
      id: computer.computer_id,
      base,
    });
  }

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

function assignTones(
  computers: readonly RawComputerEntry[],
  thisComputerId: string | undefined,
): ReadonlyMap<string, ComputerPaletteTone> {
  const tones = new Map<string, ComputerPaletteTone>();
  const usedRemote = new Set<Exclude<ComputerPaletteTone, "local">>();
  const nonLocal = computers
    .filter((computer) => computer.computerId !== thisComputerId)
    .sort((left, right) => left.computerId.localeCompare(right.computerId));

  for (const computer of computers) {
    if (thisComputerId && computer.computerId === thisComputerId) {
      tones.set(computer.computerId, "local");
    }
  }

  for (const computer of nonLocal) {
    const start = hashString(computer.computerId) % REMOTE_PALETTE_TONES.length;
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
    tones.set(computer.computerId, chosen);
  }

  return tones;
}

function collectRawComputers(
  ownedComputers: readonly LocalComputerSummary[],
  options?: BuildComputerDirectoryOptions,
): RawComputerEntry[] {
  const byId = new Map<string, RawComputerEntry>();
  for (const computer of ownedComputers ?? []) {
    if (
      !computer ||
      typeof computer !== "object" ||
      typeof computer.computer_id !== "string" ||
      !computer.computer_id.trim()
    ) {
      continue;
    }
    const displayName =
      typeof computer.display_name === "string" && computer.display_name.trim()
        ? computer.display_name
        : computer.computer_id;
    byId.set(computer.computer_id, {
      computerId: computer.computer_id,
      displayName,
      isRemoteTeammate: false,
      online: computer.status === "online",
      platform: computer.platform,
    });
  }

  const agents = options?.agents ?? [];
  const availability = options?.availability ?? [];
  if (agents.length === 0 && availability.length === 0) {
    return [...byId.values()];
  }

  const agentByActorId = new Map<string, TeamHubTenantAgent>();
  for (const agent of agents) {
    const actorId = agent?.actor?.id;
    if (typeof actorId === "string" && actorId) {
      agentByActorId.set(actorId, agent);
    }
  }

  const currentActorId = options?.currentActorId;
  for (const snapshot of availability) {
    const runtimeStatus = snapshot?.local_runtime_status;
    if (
      typeof runtimeStatus?.computer_id !== "string" ||
      !runtimeStatus.computer_id.trim()
    ) {
      continue;
    }
    const computerId = runtimeStatus.computer_id;
    const existing = byId.get(computerId);
    if (existing && !existing.isRemoteTeammate) {
      // Owned computers from local-computers are authoritative.
      continue;
    }

    const agent = agentByActorId.get(snapshot.actor_id);
    const ownerDisplayName =
      typeof agent?.created_by?.display_name === "string"
        ? agent.created_by.display_name.trim() || undefined
        : undefined;
    const createdByCurrentUser = Boolean(
      currentActorId && agent?.created_by?.id === currentActorId,
    );
    const isRemoteTeammate = !createdByCurrentUser;
    const ownerLabel = isRemoteTeammate
      ? deriveOwnerShortName(ownerDisplayName)
      : undefined;
    const displayName =
      typeof runtimeStatus.display_name === "string"
        ? runtimeStatus.display_name.trim() || computerId
        : computerId;
    const online = runtimeStatus.computer_status === "online";

    if (!existing) {
      byId.set(computerId, {
        computerId,
        displayName,
        isRemoteTeammate,
        ownerDisplayName: isRemoteTeammate ? ownerDisplayName : undefined,
        ownerLabel,
        online,
      });
    } else if (!existing.ownerLabel && ownerLabel) {
      byId.set(computerId, {
        ...existing,
        ownerDisplayName: isRemoteTeammate ? ownerDisplayName : undefined,
        ownerLabel,
      });
    }
  }

  return [...byId.values()];
}

/**
 * Builds the tenant's Computer directory index across owned Computers and any
 * multiplayer teammates' Computers surfaced through Agent availability snapshots:
 * stable order (this computer first, then owned online, teammate online, then
 * offline), disambiguated short labels, and collision-free Town Nature dot tones.
 */
export function buildComputerDirectoryIndex(
  computers: readonly LocalComputerSummary[],
  thisComputerId?: string,
  options?: BuildComputerDirectoryOptions,
): ComputerDirectoryIndex {
  const rawComputers = collectRawComputers(computers, options);
  const hasThisComputer = Boolean(
    thisComputerId &&
    rawComputers.some(
      (computer) =>
        computer.computerId === thisComputerId && !computer.isRemoteTeammate,
    ),
  );
  const effectiveThisId = hasThisComputer ? thisComputerId : undefined;

  const sorted = [...rawComputers].sort((left, right) => {
    const leftLocal = left.computerId === effectiveThisId ? 1 : 0;
    const rightLocal = right.computerId === effectiveThisId ? 1 : 0;
    if (leftLocal !== rightLocal) return rightLocal - leftLocal;
    const leftOnline = left.online ? 1 : 0;
    const rightOnline = right.online ? 1 : 0;
    if (leftOnline !== rightOnline) return rightOnline - leftOnline;
    const leftOwned = left.isRemoteTeammate ? 0 : 1;
    const rightOwned = right.isRemoteTeammate ? 0 : 1;
    if (leftOwned !== rightOwned) return rightOwned - leftOwned;
    return (
      left.displayName.localeCompare(right.displayName) ||
      left.computerId.localeCompare(right.computerId)
    );
  });

  const shortLabels = deriveShortComputerLabels(
    sorted.map((computer) => ({
      computer_id: computer.computerId,
      display_name: computer.displayName,
      owner_label: computer.ownerLabel,
    })),
  );
  const tones = assignTones(sorted, effectiveThisId);

  const items: ComputerBadgeIdentity[] = sorted.map((computer) => ({
    computerId: computer.computerId,
    displayName: computer.displayName,
    shortLabel: shortLabels.get(computer.computerId) ?? computer.displayName,
    isThisComputer: computer.computerId === effectiveThisId,
    isRemoteTeammate: computer.isRemoteTeammate,
    ...(computer.ownerLabel ? { ownerLabel: computer.ownerLabel } : {}),
    ...(computer.ownerDisplayName
      ? { ownerDisplayName: computer.ownerDisplayName }
      : {}),
    online: computer.online,
    ...(computer.platform ? { platform: computer.platform } : {}),
    tone: tones.get(computer.computerId) ?? "rain",
  }));

  return {
    computers: items,
    byId: new Map(items.map((item) => [item.computerId, item])),
    hasThisComputer,
    showMultiComputerUI: items.length >= 2,
  };
}

/**
 * Maps each tenant Agent's actor id to its resolved Computer identity whenever
 * multi-computer UI is active or the Agent runs on a remote teammate's Computer.
 */
export function buildAgentComputerMap(
  agents: readonly TeamHubTenantAgent[],
  directory: ComputerDirectoryIndex,
  availability?: readonly TeamHubTenantAgentAvailabilitySnapshot[],
  includeSingleComputer = false,
): ReadonlyMap<string, AgentComputerIdentity> {
  const result = new Map<string, AgentComputerIdentity>();
  const hasRemoteTeammate = directory.computers.some(
    (computer) => computer.isRemoteTeammate,
  );
  if (
    !includeSingleComputer &&
    !directory.showMultiComputerUI &&
    !hasRemoteTeammate
  )
    return result;

  const availabilityByActorId = new Map<
    string,
    TeamHubTenantAgentAvailabilitySnapshot["local_runtime_status"]
  >();
  for (const snapshot of availability ?? []) {
    if (snapshot?.actor_id && snapshot.local_runtime_status) {
      availabilityByActorId.set(
        snapshot.actor_id,
        snapshot.local_runtime_status,
      );
    }
  }

  for (const agent of agents) {
    const actorId = agent?.actor?.id;
    if (!actorId) continue;
    const placement = agent.runtime?.placement;
    const runtimeStatus = availabilityByActorId.get(actorId);
    const computerId = placement?.computer_id ?? runtimeStatus?.computer_id;
    if (!computerId) continue;
    const computer = directory.byId.get(computerId);
    if (!computer) continue;
    if (
      !includeSingleComputer &&
      !directory.showMultiComputerUI &&
      !computer.isRemoteTeammate
    )
      continue;
    result.set(actorId, {
      computer,
      runtimeType: placement?.runtime_type ?? runtimeStatus?.runtime_type,
    });
  }

  for (const [actorId, runtimeStatus] of availabilityByActorId) {
    if (result.has(actorId) || !runtimeStatus?.computer_id) continue;
    const computer = directory.byId.get(runtimeStatus.computer_id);
    if (!computer) continue;
    if (
      !includeSingleComputer &&
      !directory.showMultiComputerUI &&
      !computer.isRemoteTeammate
    )
      continue;
    result.set(actorId, {
      computer,
      runtimeType: runtimeStatus.runtime_type,
    });
  }

  return result;
}

/**
 * Decides whether a single-computer personal workspace should remain quiet
 * or show `<AgentHostTag />` disambiguation for a given Agent identity.
 */
export function shouldShowAgentHostTag(
  identity: AgentComputerIdentity | undefined,
  directory: Pick<ComputerDirectoryIndex, "showMultiComputerUI">,
): identity is AgentComputerIdentity {
  if (!identity) return false;
  return directory.showMultiComputerUI || identity.computer.isRemoteTeammate;
}

/**
 * Returns true when a roster of actors needs computer disambiguation tags:
 * either the workspace spans 2+ computers, the given actors span 2+ distinct
 * computers, or at least one actor runs on a remote teammate's computer.
 */
export function needsComputerDisambiguation(
  actorIds: readonly string[],
  agentComputerByActorId: ReadonlyMap<string, AgentComputerIdentity>,
  directory: Pick<ComputerDirectoryIndex, "showMultiComputerUI">,
): boolean {
  if (directory.showMultiComputerUI) return true;
  const distinctComputerIds = new Set<string>();
  for (const actorId of actorIds) {
    const identity = agentComputerByActorId.get(actorId);
    if (!identity) continue;
    if (identity.computer.isRemoteTeammate) return true;
    distinctComputerIds.add(identity.computer.computerId);
    if (distinctComputerIds.size >= 2) return true;
  }
  return false;
}

/**
 * Returns true when any agent has a local placement whose computer_id is absent
 * from the signed-in user's owned `local-computers` inventory (e.g. a teammate's
 * computer in a multiplayer workspace).
 */
export function hasUnownedLocalPlacement(
  agents: readonly TeamHubTenantAgent[],
  ownedComputers: readonly LocalComputerSummary[],
): boolean {
  if (!Array.isArray(agents) || agents.length === 0) return false;
  const ownedIds = new Set<string>();
  for (const computer of ownedComputers ?? []) {
    if (
      computer &&
      typeof computer === "object" &&
      typeof computer.computer_id === "string" &&
      computer.computer_id.trim()
    ) {
      ownedIds.add(computer.computer_id);
    }
  }
  return agents.some((agent) => {
    const placement = agent?.runtime?.placement;
    const computerId = placement?.computer_id;
    return (
      placement?.type === "local" &&
      typeof computerId === "string" &&
      computerId.trim().length > 0 &&
      !ownedIds.has(computerId)
    );
  });
}

function roomActivityMs(
  room: TeamHubRoomListItem,
  latestActivityByRoomId?: ReadonlyMap<string, number>,
): number {
  const base = Date.parse(room.latest_message?.created_at ?? room.created_at);
  const safeBase = Number.isFinite(base) ? base : 0;
  const rolledUp = latestActivityByRoomId?.get(room.id) ?? 0;
  return rolledUp > safeBase ? rolledUp : safeBase;
}

/**
 * Groups Specialist Agent direct rooms by their host Computer Space when
 * multi-computer UI is active:
 * 1. This computer (`isThisComputer`) first
 * 2. Other online computers (ordered by most-recently-active agent, tie-broken by shortLabel)
 * 3. Offline computers (ordered by most-recently-active agent, tie-broken by shortLabel)
 * 4. Unassigned / cloud / unknown-computer agents last ("Other")
 *
 * Returns `null` when multi-computer UI is inactive or no room in the list
 * resolves to a Computer yet, so single-computer workspaces stay 100% flat.
 */
export function groupDirectRoomsByComputer({
  agentComputerByActorId,
  directory,
  latestActivityByRoomId,
  rooms,
}: {
  readonly agentComputerByActorId: ReadonlyMap<string, AgentComputerIdentity>;
  readonly directory: ComputerDirectoryIndex;
  readonly latestActivityByRoomId?: ReadonlyMap<string, number>;
  readonly rooms: readonly TeamHubRoomListItem[];
}): SidebarComputerGroup[] | null {
  if (!directory.showMultiComputerUI || rooms.length === 0) return null;

  const grouped = new Map<
    string,
    {
      computer?: ComputerBadgeIdentity;
      latestMs: number;
      rooms: TeamHubRoomListItem[];
    }
  >();
  let resolvedCount = 0;

  for (const room of rooms) {
    const actorId = room.direct_peer?.id;
    const identity = actorId ? agentComputerByActorId.get(actorId) : undefined;
    const groupId = identity
      ? identity.computer.computerId
      : OTHER_COMPUTER_GROUP_ID;
    if (identity) resolvedCount += 1;

    const activity = roomActivityMs(room, latestActivityByRoomId);
    const bucket = grouped.get(groupId);
    if (bucket) {
      bucket.rooms.push(room);
      if (activity > bucket.latestMs) bucket.latestMs = activity;
    } else {
      grouped.set(groupId, {
        computer: identity?.computer,
        latestMs: activity,
        rooms: [room],
      });
    }
  }

  if (resolvedCount === 0) return null;

  const priorityRank = (computer?: ComputerBadgeIdentity): number => {
    if (!computer) return 3;
    if (computer.isThisComputer) return 0;
    if (computer.online) return 1;
    return 2;
  };

  return [...grouped.entries()]
    .sort(([leftId, left], [rightId, right]) => {
      const rankDiff =
        priorityRank(left.computer) - priorityRank(right.computer);
      if (rankDiff !== 0) return rankDiff;
      if (left.latestMs !== right.latestMs) {
        return right.latestMs - left.latestMs;
      }
      const leftLabel = left.computer?.shortLabel ?? "";
      const rightLabel = right.computer?.shortLabel ?? "";
      return (
        leftLabel.localeCompare(rightLabel) || leftId.localeCompare(rightId)
      );
    })
    .map(([id, entry]) => ({
      id,
      ...(entry.computer ? { computer: entry.computer } : {}),
      rooms: entry.rooms,
    }));
}

const COLLAPSED_COMPUTERS_STORAGE_PREFIX =
  "linger:sidebar-collapsed-computers:";

export function readCollapsedSidebarComputers(
  tenantId: string,
): ReadonlySet<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(
      `${COLLAPSED_COMPUTERS_STORAGE_PREFIX}${tenantId}`,
    );
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === "string"),
    );
  } catch {
    return new Set();
  }
}

export function writeCollapsedSidebarComputers(
  tenantId: string,
  collapsed: ReadonlySet<string>,
): void {
  if (typeof window === "undefined") return;
  try {
    const key = `${COLLAPSED_COMPUTERS_STORAGE_PREFIX}${tenantId}`;
    if (collapsed.size === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify([...collapsed]));
    }
  } catch {
    // Collapsing still works in memory when localStorage is unavailable.
  }
}
