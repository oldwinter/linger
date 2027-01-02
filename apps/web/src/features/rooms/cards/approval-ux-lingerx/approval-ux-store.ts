/**
 * Pure in-memory external store coordinating room-scoped approval UX state:
 * 1. Active room host registration (`${tenantId}:${roomId}`)
 * 2. 500ms sequential anti-misclick cooldown epochs per room
 * 3. Active pending approval card & keyboard shortcut action registration
 * 4. Empty-composer readiness + blocking overlay visibility state
 * 5. Post-rejection composer correction placeholder hint per room
 *
 * Pure in-memory only (no persistent browser storage); 100% isolated per `${tenantId}:${roomId}`.
 */

export const APPROVAL_COOLDOWN_MS = 500;

export type ApprovalShortcutActionKind =
  | "approve"
  | "approve_remember"
  | "deny"
  | "secondary";

export interface ApprovalShortcutAction {
  readonly id: string;
  readonly kind: ApprovalShortcutActionKind;
  readonly disabled: boolean;
  readonly invoke: () => void;
  /** Visible button text on the inline card, mirrored by the docked card. */
  readonly caption?: string;
  readonly opensSecondConfirm?: boolean;
}

export interface RegisteredApprovalCard {
  readonly scopeKey: string;
  readonly decisionId: string;
  readonly version: number;
  readonly order: number;
  readonly element: HTMLElement | null;
  readonly cooldownActive: boolean;
  readonly requiresExpandBeforeApprove: boolean;
  readonly secondConfirmOpen: boolean;
  readonly denyReasonComposing: boolean;
  readonly draftEditing: boolean;
  readonly actions: readonly ApprovalShortcutAction[];
}

export interface RoomComposerApprovalState {
  readonly isEmpty: boolean;
  readonly hasAttachments: boolean;
  readonly hasQuoteOrReference: boolean;
  readonly pickerOpen: boolean;
  readonly voiceModeActive: boolean;
  readonly submitting: boolean;
  readonly disabled: boolean;
  readonly textareaElement: HTMLTextAreaElement | null;
}

export interface ApprovalRejectionHint {
  readonly decisionId: string;
  readonly recordedAt: number;
}

type Listener = () => void;

const EMPTY_COMPOSER_STATE: RoomComposerApprovalState = Object.freeze({
  disabled: false,
  hasAttachments: false,
  hasQuoteOrReference: false,
  isEmpty: true,
  pickerOpen: false,
  submitting: false,
  textareaElement: null,
  voiceModeActive: false,
});

let registrationCounter = 0;

const hostCountByScope = new Map<string, number>();
const cooldownUntilByScope = new Map<string, number>();
const pendingCardsByScope = new Map<
  string,
  Map<string, RegisteredApprovalCard>
>();
const activeTargetCardByScope = new Map<
  string,
  RegisteredApprovalCard | null
>();
const composerStateByScope = new Map<string, RoomComposerApprovalState>();
const keyboardEligibleByScope = new Map<string, boolean>();
const dockedDecisionByScope = new Map<string, string>();
const inViewportDecisionsByScope = new Map<string, Set<string>>();
const rejectionHintByScope = new Map<string, ApprovalRejectionHint>();
const listenersByScope = new Map<string, Set<Listener>>();

/**
 * Unambiguous room scope key encoding `${tenantId}:${roomId}` via JSON array
 * serialization so arbitrary delimiter characters inside IDs never collide.
 */
export function makeApprovalUxScopeKey(
  tenantId: string,
  roomId: string,
): string {
  return JSON.stringify([tenantId.trim(), roomId.trim()]);
}

function notifyScope(scopeKey: string): void {
  const listeners = listenersByScope.get(scopeKey);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function subscribeApprovalUxScope(
  scopeKey: string,
  listener: Listener,
): () => void {
  let listeners = listenersByScope.get(scopeKey);
  if (!listeners) {
    listeners = new Set();
    listenersByScope.set(scopeKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByScope.get(scopeKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByScope.delete(scopeKey);
    }
  };
}

function recomputeActiveTargetCard(scopeKey: string): void {
  const map = pendingCardsByScope.get(scopeKey);
  if (!map || map.size === 0) {
    activeTargetCardByScope.delete(scopeKey);
    return;
  }
  let best: RegisteredApprovalCard | null = null;
  for (const entry of map.values()) {
    if (entry.actions.length === 0) continue;
    if (!best || entry.order > best.order) {
      best = entry;
    }
  }
  activeTargetCardByScope.set(scopeKey, best);
}

/** Registers a mounted Room ApprovalKeyboardHost for `scopeKey` (StrictMode ref-counted). */
export function registerApprovalUxHost(scopeKey: string): () => void {
  const next = (hostCountByScope.get(scopeKey) ?? 0) + 1;
  hostCountByScope.set(scopeKey, next);
  notifyScope(scopeKey);
  return () => {
    const current = hostCountByScope.get(scopeKey) ?? 0;
    if (current <= 1) {
      hostCountByScope.delete(scopeKey);
      keyboardEligibleByScope.delete(scopeKey);
    } else {
      hostCountByScope.set(scopeKey, current - 1);
    }
    notifyScope(scopeKey);
  };
}

export function isApprovalUxHostActive(scopeKey: string): boolean {
  return (hostCountByScope.get(scopeKey) ?? 0) > 0;
}

/**
 * Starts a fresh 500ms sequential anti-misclick cooldown window for `scopeKey`
 * so back-to-back pending approval cards cannot be accidentally double-clicked.
 */
export function triggerRoomApprovalCooldown(
  scopeKey: string,
  now: number = Date.now(),
): number {
  const until = now + APPROVAL_COOLDOWN_MS;
  const existing = cooldownUntilByScope.get(scopeKey) ?? 0;
  if (until <= existing) return existing;
  cooldownUntilByScope.set(scopeKey, until);
  notifyScope(scopeKey);
  return until;
}

export function getRoomApprovalCooldownUntil(scopeKey: string): number {
  return cooldownUntilByScope.get(scopeKey) ?? 0;
}

/**
 * Upserts a pending approval card in `scopeKey`. Automatically clears any
 * stale post-rejection placeholder hint when a new approval card arrives.
 */
export function upsertPendingApprovalCard(
  input: Omit<RegisteredApprovalCard, "order">,
): void {
  let map = pendingCardsByScope.get(input.scopeKey);
  if (!map) {
    map = new Map();
    pendingCardsByScope.set(input.scopeKey, map);
  }
  const existing = map.get(input.decisionId);
  const isNewCard = !existing;
  const order = existing ? existing.order : ++registrationCounter;
  map.set(input.decisionId, { ...input, order });
  recomputeActiveTargetCard(input.scopeKey);

  // Auto-clear rejection guidance when a new pending approval card arrives.
  if (isNewCard) {
    const existingHint = rejectionHintByScope.get(input.scopeKey);
    if (existingHint && existingHint.decisionId !== input.decisionId) {
      rejectionHintByScope.delete(input.scopeKey);
    }
  }
  notifyScope(input.scopeKey);
}

export function removePendingApprovalCard(
  scopeKey: string,
  decisionId: string,
): void {
  const map = pendingCardsByScope.get(scopeKey);
  if (!map || !map.delete(decisionId)) return;
  if (map.size === 0) {
    pendingCardsByScope.delete(scopeKey);
  }
  recomputeActiveTargetCard(scopeKey);
  notifyScope(scopeKey);
}

export function getActiveApprovalCard(
  scopeKey: string,
): RegisteredApprovalCard | null {
  return activeTargetCardByScope.get(scopeKey) ?? null;
}

export function setRoomComposerApprovalState(
  scopeKey: string,
  next: RoomComposerApprovalState,
): void {
  const prev = composerStateByScope.get(scopeKey);
  if (
    prev &&
    prev.isEmpty === next.isEmpty &&
    prev.hasAttachments === next.hasAttachments &&
    prev.hasQuoteOrReference === next.hasQuoteOrReference &&
    prev.pickerOpen === next.pickerOpen &&
    prev.voiceModeActive === next.voiceModeActive &&
    prev.submitting === next.submitting &&
    prev.disabled === next.disabled &&
    prev.textareaElement === next.textareaElement
  ) {
    return;
  }
  composerStateByScope.set(scopeKey, next);
  notifyScope(scopeKey);
}

export function clearRoomComposerApprovalState(
  scopeKey: string,
  textareaElement: HTMLTextAreaElement | null,
): void {
  const prev = composerStateByScope.get(scopeKey);
  if (!prev) return;
  if (textareaElement && prev.textareaElement !== textareaElement) return;
  composerStateByScope.delete(scopeKey);
  notifyScope(scopeKey);
}

export function getRoomComposerApprovalState(
  scopeKey: string,
): RoomComposerApprovalState {
  return composerStateByScope.get(scopeKey) ?? EMPTY_COMPOSER_STATE;
}

export function setRoomKeyboardShortcutsEligible(
  scopeKey: string,
  eligible: boolean,
): void {
  if ((keyboardEligibleByScope.get(scopeKey) ?? false) === eligible) return;
  keyboardEligibleByScope.set(scopeKey, eligible);
  notifyScope(scopeKey);
}

export function isRoomKeyboardShortcutsEligible(scopeKey: string): boolean {
  return keyboardEligibleByScope.get(scopeKey) ?? false;
}

export function setDockedApprovalDecision(
  scopeKey: string,
  decisionId: string | null,
): void {
  const prev = dockedDecisionByScope.get(scopeKey) ?? null;
  if (prev === decisionId) return;
  if (decisionId === null) {
    dockedDecisionByScope.delete(scopeKey);
  } else {
    dockedDecisionByScope.set(scopeKey, decisionId);
  }
  notifyScope(scopeKey);
}

export function getDockedApprovalDecision(scopeKey: string): string | null {
  return dockedDecisionByScope.get(scopeKey) ?? null;
}

/**
 * Records whether an inline approval card is at least half visible in the
 * timeline viewport so the docked card only appears once it scrolls away.
 */
export function setApprovalCardInViewport(
  scopeKey: string,
  decisionId: string,
  visible: boolean,
): void {
  const decisions = inViewportDecisionsByScope.get(scopeKey);
  if (visible === Boolean(decisions?.has(decisionId))) return;
  if (visible) {
    if (decisions) decisions.add(decisionId);
    else inViewportDecisionsByScope.set(scopeKey, new Set([decisionId]));
  } else if (decisions) {
    decisions.delete(decisionId);
    if (decisions.size === 0) inViewportDecisionsByScope.delete(scopeKey);
  }
  notifyScope(scopeKey);
}

export function isApprovalCardInViewport(
  scopeKey: string,
  decisionId: string,
): boolean {
  return inViewportDecisionsByScope.get(scopeKey)?.has(decisionId) ?? false;
}

export function recordApprovalRejectionHint(
  scopeKey: string,
  decisionId: string,
  now: number = Date.now(),
): void {
  rejectionHintByScope.set(scopeKey, {
    decisionId,
    recordedAt: now,
  });
  notifyScope(scopeKey);
}

export function clearApprovalRejectionHint(scopeKey: string): void {
  if (!rejectionHintByScope.delete(scopeKey)) return;
  notifyScope(scopeKey);
}

export function getApprovalRejectionHint(
  scopeKey: string,
): ApprovalRejectionHint | null {
  return rejectionHintByScope.get(scopeKey) ?? null;
}

/** Resets all in-memory state between isolated unit tests. */
export function resetApprovalUxStoreForTest(): void {
  registrationCounter = 0;
  hostCountByScope.clear();
  cooldownUntilByScope.clear();
  pendingCardsByScope.clear();
  activeTargetCardByScope.clear();
  composerStateByScope.clear();
  keyboardEligibleByScope.clear();
  dockedDecisionByScope.clear();
  inViewportDecisionsByScope.clear();
  rejectionHintByScope.clear();
  for (const scopeKey of [...listenersByScope.keys()]) {
    notifyScope(scopeKey);
  }
}
