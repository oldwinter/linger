export interface BtwCabinSessionScope {
  readonly accountId: string;
  readonly parentRoomId: string;
  readonly tenantId: string;
}

export interface BtwCabinSessionState {
  readonly cabinId: string | null;
  readonly draft: string;
  readonly targetAgentActorId: string | null;
}

const STORAGE_PREFIX = "lingerx:btw-cabin:v1:";

const EMPTY_SESSION_STATE: BtwCabinSessionState = {
  cabinId: null,
  draft: "",
  targetAgentActorId: null,
};

function storageKey(scope: BtwCabinSessionScope): string {
  return `${STORAGE_PREFIX}${scope.accountId}:${scope.tenantId}:${scope.parentRoomId}`;
}

export function readBtwCabinSession(
  scope: BtwCabinSessionScope,
): BtwCabinSessionState {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) {
      return EMPTY_SESSION_STATE;
    }
    const raw = window.sessionStorage.getItem(storageKey(scope));
    if (!raw) return EMPTY_SESSION_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return EMPTY_SESSION_STATE;
    }
    const record = parsed as Record<string, unknown>;
    return {
      cabinId:
        typeof record.cabinId === "string" && record.cabinId.trim()
          ? record.cabinId
          : null,
      draft: typeof record.draft === "string" ? record.draft : "",
      targetAgentActorId:
        typeof record.targetAgentActorId === "string" &&
        record.targetAgentActorId.trim()
          ? record.targetAgentActorId
          : null,
    };
  } catch {
    return EMPTY_SESSION_STATE;
  }
}

export function writeBtwCabinSession(
  scope: BtwCabinSessionScope,
  state: BtwCabinSessionState,
): void {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) {
      return;
    }
    const key = storageKey(scope);
    if (!state.cabinId && !state.draft.trim() && !state.targetAgentActorId) {
      window.sessionStorage.removeItem(key);
      return;
    }
    window.sessionStorage.setItem(key, JSON.stringify(state));
  } catch {
    // Session storage is best-effort only.
  }
}

export function clearBtwCabinSession(scope: BtwCabinSessionScope): void {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) {
      return;
    }
    window.sessionStorage.removeItem(storageKey(scope));
  } catch {
    // Ignore storage unavailability.
  }
}
