import { useCallback, useEffect, useRef, useState } from "react";

import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

const PREFERENCE_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.roomSidebarOrganization;
const ORGANIZATION_CHANGED = "room-sidebar-organization-changed";

export const MAX_CUSTOM_SECTIONS = 50;
export const MAX_CUSTOM_SECTION_NAME_LENGTH = 48;
export const MAX_SIDEBAR_ORDER_ITEMS = 500;
export const MAX_COLLAPSED_SECTIONS = 100;

/** Ordering strategy for the Messages sidebar list. */
export type RoomSidebarSortMode = "default" | "running-first" | "manual";

/** A user-defined collapsible section in the Messages sidebar. */
export interface RoomSidebarCustomSection {
  id: string;
  name: string;
  roomIds: string[];
}

/** Account-scoped browser preference for sidebar ordering and sections. */
export interface RoomSidebarOrganization {
  sortMode: RoomSidebarSortMode;
  pinnedOrder: string[];
  manualOrder: string[];
  customSections: RoomSidebarCustomSection[];
  collapsedSections: Record<string, boolean>;
}

export const DEFAULT_SIDEBAR_ORGANIZATION: RoomSidebarOrganization = {
  sortMode: "default",
  pinnedOrder: [],
  manualOrder: [],
  customSections: [],
  collapsedSections: {},
};

export function isRoomSidebarSortMode(
  value: unknown,
): value is RoomSidebarSortMode {
  return value === "default" || value === "running-first" || value === "manual";
}

function uniqueNonEmptyStrings(
  raw: unknown,
  maxItems = MAX_SIDEBAR_ORDER_ITEMS,
): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (result.length >= maxItems) break;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function truncateCodePoints(value: string, maxLength: number): string {
  return [...value].slice(0, maxLength).join("");
}

/**
 * Validates and cleans untrusted storage data so corrupt, partial, or legacy
 * payloads safely degrade to a valid organization state.
 */
export function normalizeSidebarOrganization(
  raw: unknown,
): RoomSidebarOrganization {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      sortMode: "default",
      pinnedOrder: [],
      manualOrder: [],
      customSections: [],
      collapsedSections: {},
    };
  }
  const record = raw as Record<string, unknown>;
  const sortMode: RoomSidebarSortMode = isRoomSidebarSortMode(record.sortMode)
    ? record.sortMode
    : "default";
  const pinnedOrder = uniqueNonEmptyStrings(record.pinnedOrder);
  const manualOrder = uniqueNonEmptyStrings(record.manualOrder);

  const customSections: RoomSidebarCustomSection[] = [];
  const seenSectionIds = new Set<string>();
  const assignedRoomIds = new Set<string>();
  if (Array.isArray(record.customSections)) {
    for (const candidate of record.customSections) {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      ) {
        continue;
      }
      const entry = candidate as Record<string, unknown>;
      if (typeof entry.id !== "string" || typeof entry.name !== "string") {
        continue;
      }
      if (customSections.length >= MAX_CUSTOM_SECTIONS) break;
      const id = entry.id.trim();
      const name = truncateCodePoints(
        entry.name.trim(),
        MAX_CUSTOM_SECTION_NAME_LENGTH,
      );
      if (!id || !name || seenSectionIds.has(id)) continue;
      seenSectionIds.add(id);

      const roomIds: string[] = [];
      for (const roomId of uniqueNonEmptyStrings(entry.roomIds)) {
        if (assignedRoomIds.has(roomId)) continue;
        assignedRoomIds.add(roomId);
        roomIds.push(roomId);
      }
      customSections.push({ id, name, roomIds });
    }
  }

  const collapsedSections: Record<string, boolean> = {};
  if (
    record.collapsedSections &&
    typeof record.collapsedSections === "object" &&
    !Array.isArray(record.collapsedSections)
  ) {
    const collapsedKeys: string[] = [];
    for (const [sectionId, collapsed] of Object.entries(
      record.collapsedSections as Record<string, unknown>,
    )) {
      const trimmedId = sectionId.trim();
      if (trimmedId && collapsed === true) {
        collapsedKeys.push(trimmedId);
      }
    }
    const cappedKeys =
      collapsedKeys.length > MAX_COLLAPSED_SECTIONS
        ? [...collapsedKeys].sort().slice(0, MAX_COLLAPSED_SECTIONS)
        : collapsedKeys;
    for (const key of cappedKeys) {
      collapsedSections[key] = true;
    }
  }

  return {
    sortMode,
    pinnedOrder,
    manualOrder,
    customSections,
    collapsedSections,
  };
}

export function isDefaultSidebarOrganization(
  organization: RoomSidebarOrganization,
): boolean {
  return (
    organization.sortMode === "default" &&
    organization.pinnedOrder.length === 0 &&
    organization.manualOrder.length === 0 &&
    organization.customSections.length === 0 &&
    Object.keys(organization.collapsedSections).length === 0
  );
}

/** Structural equality check so identical server snapshots do not re-render or rewrite storage. */
export function areSidebarOrganizationsEqual(
  left: RoomSidebarOrganization,
  right: RoomSidebarOrganization,
): boolean {
  if (left.sortMode !== right.sortMode) return false;
  if (
    left.pinnedOrder.length !== right.pinnedOrder.length ||
    left.manualOrder.length !== right.manualOrder.length ||
    left.customSections.length !== right.customSections.length
  ) {
    return false;
  }
  for (let i = 0; i < left.pinnedOrder.length; i += 1) {
    if (left.pinnedOrder[i] !== right.pinnedOrder[i]) return false;
  }
  for (let i = 0; i < left.manualOrder.length; i += 1) {
    if (left.manualOrder[i] !== right.manualOrder[i]) return false;
  }
  for (let i = 0; i < left.customSections.length; i += 1) {
    const a = left.customSections[i]!;
    const b = right.customSections[i]!;
    if (a.id !== b.id || a.name !== b.name) return false;
    if (a.roomIds.length !== b.roomIds.length) return false;
    for (let j = 0; j < a.roomIds.length; j += 1) {
      if (a.roomIds[j] !== b.roomIds[j]) return false;
    }
  }
  const leftKeys = Object.keys(left.collapsedSections);
  const rightKeys = Object.keys(right.collapsedSections);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left.collapsedSections[key] !== right.collapsedSections[key]) {
      return false;
    }
  }
  return true;
}

/**
 * Reads this Account's sidebar organization preferences. Corrupt or blocked
 * storage falls back to the default layout rather than breaking navigation.
 */
export function readRoomSidebarOrganization(
  accountId: string | undefined,
): RoomSidebarOrganization {
  if (!accountId) return DEFAULT_SIDEBAR_ORGANIZATION;
  try {
    const raw = window.localStorage.getItem(preferenceKey(accountId));
    if (raw === null) return DEFAULT_SIDEBAR_ORGANIZATION;
    return normalizeSidebarOrganization(JSON.parse(raw));
  } catch {
    return DEFAULT_SIDEBAR_ORGANIZATION;
  }
}

export function writeRoomSidebarOrganization(
  accountId: string | undefined,
  organization: RoomSidebarOrganization,
): void {
  if (!accountId) return;
  const normalized = normalizeSidebarOrganization(organization);
  try {
    if (isDefaultSidebarOrganization(normalized)) {
      window.localStorage.removeItem(preferenceKey(accountId));
    } else {
      window.localStorage.setItem(
        preferenceKey(accountId),
        JSON.stringify(normalized),
      );
    }
  } catch {
    // Blocked storage keeps the choice in memory for this tab only.
    return;
  }
  notifyPreferenceChange(ORGANIZATION_CHANGED);
}

/** Whether this browser stores sidebar ordering or sections for any Account. */
export function hasRoomSidebarOrganization(): boolean {
  return storedPreferenceKeys([PREFERENCE_PREFIX]).length > 0;
}

/** Resets sidebar ordering and custom sections for every Account in this browser. */
export function clearRoomSidebarOrganization(): void {
  removePreferenceKeys([PREFERENCE_PREFIX]);
  notifyPreferenceChange(ORGANIZATION_CHANGED);
}

/** Subscribes to same-tab writes and cross-tab storage updates. */
export function subscribeRoomSidebarOrganization(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(ORGANIZATION_CHANGED, listener);
}

/**
 * Account-scoped sidebar organization state synced across tabs and browser
 * preference resets. When no accountId is supplied, changes stay in memory.
 */
export function useRoomSidebarOrganization(
  accountId: string | undefined,
): [
  RoomSidebarOrganization,
  (
    updater:
      | RoomSidebarOrganization
      | ((current: RoomSidebarOrganization) => RoomSidebarOrganization),
  ) => void,
] {
  const [state, setState] = useState<{
    accountId: string | undefined;
    value: RoomSidebarOrganization;
  }>(() => ({
    accountId,
    value: readRoomSidebarOrganization(accountId),
  }));
  const currentValue =
    state.accountId === accountId
      ? state.value
      : readRoomSidebarOrganization(accountId);
  const latestRef = useRef<RoomSidebarOrganization>(currentValue);

  useEffect(() => {
    const refresh = () => {
      const next = readRoomSidebarOrganization(accountId);
      latestRef.current = next;
      setState({ accountId, value: next });
    };
    refresh();
    return subscribeRoomSidebarOrganization(refresh);
  }, [accountId]);

  const updateOrganization = useCallback(
    (
      updater:
        | RoomSidebarOrganization
        | ((current: RoomSidebarOrganization) => RoomSidebarOrganization),
    ) => {
      const base = accountId
        ? readRoomSidebarOrganization(accountId)
        : latestRef.current;
      const next = normalizeSidebarOrganization(
        typeof updater === "function" ? updater(base) : updater,
      );
      latestRef.current = next;
      setState({ accountId, value: next });
      if (accountId) {
        writeRoomSidebarOrganization(accountId, next);
      }
    },
    [accountId],
  );

  return [currentValue, updateOrganization];
}

function preferenceKey(accountId: string) {
  return `${PREFERENCE_PREFIX}${accountId}`;
}
