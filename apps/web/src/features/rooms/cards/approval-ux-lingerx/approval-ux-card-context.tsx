import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import { Icon } from "@/components/ui/icon";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";

import type { DecisionMessageCard } from "../room-message-card-contract";
import { approvalUxMessages } from "./approval-ux.messages";
import {
  getActiveApprovalCard,
  getDockedApprovalDecision,
  isApprovalUxHostActive,
  isRoomKeyboardShortcutsEligible,
  makeApprovalUxScopeKey,
  removePendingApprovalCard,
  setApprovalCardInViewport,
  subscribeApprovalUxScope,
  upsertPendingApprovalCard,
  type ApprovalShortcutAction,
} from "./approval-ux-store";
import { detectApprovalPayloadTruncation } from "./payload-truncation";
import { useApprovalCooldown } from "./use-approval-cooldown";

import {
  ApprovalUxRoomScopeProvider,
  useOptionalApprovalUxRoomScope,
  type ApprovalUxRoomScope,
} from "./approval-ux-room-scope";

export {
  ApprovalUxRoomScopeProvider,
  useOptionalApprovalUxRoomScope,
  type ApprovalUxRoomScope,
};

const APPROVAL_CARD_KINDS = new Set<DecisionMessageCard["kind"]>([
  "agent_change",
  "cli_action_confirmation",
  "connector_write",
  "external_access_request",
  "room_creation",
  "runtime_permission",
]);

export function isPendingDecidableApprovalCard(
  card: DecisionMessageCard,
  currentActorId?: string,
  roomMemberDecisionAllowed?: boolean,
  now: number = Date.now(),
): boolean {
  if (!APPROVAL_CARD_KINDS.has(card.kind)) return false;
  if (card.status !== "pending") return false;
  const ownerId = card.decision_owner?.id;
  const owner = Boolean(ownerId && currentActorId === ownerId);
  if (card.kind === "cli_action_confirmation") {
    return owner && Boolean(card.cli_action_confirmation);
  }
  const authorized =
    owner ||
    Boolean(
      ownerId &&
      currentActorId &&
      card.kind === "room_creation" &&
      roomMemberDecisionAllowed,
    );
  if (!authorized) return false;
  if (card.expires_at) {
    const parsed = Date.parse(card.expires_at);
    if (Number.isFinite(parsed) && parsed <= now) {
      return false;
    }
  }
  return true;
}

export interface ApprovalUxCardContextValue {
  readonly active: boolean;
  readonly scopeKey: string;
  readonly decisionId: string;
  readonly version: number;
  readonly cooldownActive: boolean;
  readonly requiresExpandBeforeApprove: boolean;
  readonly approveBlocked: boolean;
  readonly canTriggerExpand: boolean;
  readonly isKeyboardTarget: boolean;
  readonly registerActions: (
    actions: readonly ApprovalShortcutAction[],
  ) => void;
  readonly reportDenyReasonComposing: (composing: boolean) => void;
  readonly reportDraftEditing: (editing: boolean) => void;
  readonly reportExpanded: (state: {
    readonly open: boolean;
    readonly triggerExpand?: () => void;
  }) => void;
  readonly reportSecondConfirmOpen: (open: boolean) => void;
  readonly triggerExpand: () => void;
}

const ApprovalUxCardContext = createContext<ApprovalUxCardContextValue | null>(
  null,
);

export function useOptionalApprovalUxCard(): ApprovalUxCardContextValue | null {
  return useContext(ApprovalUxCardContext);
}

interface ExpansionState {
  readonly key: string;
  readonly open: boolean;
  readonly expandedOnce: boolean;
  readonly hasTrigger: boolean;
}

function useApprovalCardRegistration({
  actionsRef,
  actionsSignature,
  cardDecisionId,
  cardVersion,
  containerRef,
  cooldownActive,
  denyReasonComposing,
  draftEditing,
  guardEnabled,
  requiresExpandBeforeApprove,
  scopeKey,
  secondConfirmOpen,
}: {
  readonly actionsRef: RefObject<readonly ApprovalShortcutAction[]>;
  readonly actionsSignature: string;
  readonly cardDecisionId: string;
  readonly cardVersion: number;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly cooldownActive: boolean;
  readonly denyReasonComposing: boolean;
  readonly draftEditing: boolean;
  readonly guardEnabled: boolean;
  readonly requiresExpandBeforeApprove: boolean;
  readonly scopeKey: string;
  readonly secondConfirmOpen: boolean;
}) {
  // Dedicated lifecycle effect: remove card ONLY on unmount, scope change, or !guardEnabled.
  useEffect(() => {
    if (!guardEnabled) {
      removePendingApprovalCard(scopeKey, cardDecisionId);
      return;
    }
    return () => {
      removePendingApprovalCard(scopeKey, cardDecisionId);
    };
  }, [cardDecisionId, guardEnabled, scopeKey]);

  // High-frequency metadata sync: updates in place without unregistering the card
  // so existing registration order and room rejection placeholders are preserved.
  useEffect(() => {
    if (!guardEnabled) return;
    const stableActions: ApprovalShortcutAction[] = actionsSignature
      ? actionsRef.current.map((action, index) => ({
          disabled: action.disabled,
          id: action.id,
          invoke: () => {
            actionsRef.current[index]?.invoke();
          },
          kind: action.kind,
          caption: action.caption,
          opensSecondConfirm: action.opensSecondConfirm,
        }))
      : [];
    upsertPendingApprovalCard({
      actions: stableActions,
      cooldownActive,
      decisionId: cardDecisionId,
      denyReasonComposing,
      draftEditing,
      element: containerRef.current,
      requiresExpandBeforeApprove,
      scopeKey,
      secondConfirmOpen,
      version: cardVersion,
    });
  }, [
    actionsRef,
    actionsSignature,
    cardDecisionId,
    cardVersion,
    containerRef,
    cooldownActive,
    denyReasonComposing,
    draftEditing,
    guardEnabled,
    requiresExpandBeforeApprove,
    scopeKey,
    secondConfirmOpen,
  ]);

  // Report whether the inline card is at least half visible so the docked
  // card stays hidden while the reader can already see these actions.
  useEffect(() => {
    const container = containerRef.current;
    if (
      !guardEnabled ||
      !container ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const visibleTargets = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const rootHeight = entry.rootBounds?.height ?? Infinity;
          const visible =
            entry.isIntersecting &&
            (entry.intersectionRatio >= 0.5 ||
              entry.intersectionRect.height >= rootHeight / 2);
          if (visible) visibleTargets.add(entry.target);
          else visibleTargets.delete(entry.target);
        }
        setApprovalCardInViewport(
          scopeKey,
          cardDecisionId,
          visibleTargets.size > 0,
        );
      },
      { threshold: [0, 0.5, 1] },
    );
    for (const child of container.children) observer.observe(child);
    return () => {
      observer.disconnect();
      setApprovalCardInViewport(scopeKey, cardDecisionId, false);
    };
  }, [cardDecisionId, cardVersion, containerRef, guardEnabled, scopeKey]);
}

/**
 * Wraps an approval card to coordinate:
 * - 500ms mount & sequential anti-misclick cooldown
 * - Collapsed/truncated payload one-click approve guard + inline expand action
 * - Active keyboard target registration & desktop `<kbd>` hint visibility
 */
export function ApprovalUxCardProvider({
  card,
  children,
  currentActorId,
  forceActive = false,
  guardedSurface = false,
  roomId,
  roomMemberDecisionAllowed,
  tenantId,
}: {
  readonly card: DecisionMessageCard;
  readonly children: ReactNode;
  readonly currentActorId?: string;
  readonly forceActive?: boolean;
  readonly guardedSurface?: boolean;
  readonly roomId: string;
  readonly roomMemberDecisionAllowed?: boolean;
  readonly tenantId: string;
}) {
  const scopeKey = useMemo(
    () => makeApprovalUxScopeKey(tenantId, roomId),
    [roomId, tenantId],
  );
  const subscribe = useCallback(
    (listener: () => void) => subscribeApprovalUxScope(scopeKey, listener),
    [scopeKey],
  );
  const getHostActive = useCallback(
    () => isApprovalUxHostActive(scopeKey),
    [scopeKey],
  );
  const getActiveCardId = useCallback(
    () => getActiveApprovalCard(scopeKey)?.decisionId ?? null,
    [scopeKey],
  );
  const getKeyboardEligible = useCallback(
    () => isRoomKeyboardShortcutsEligible(scopeKey),
    [scopeKey],
  );
  const getDockedCardId = useCallback(
    () => getDockedApprovalDecision(scopeKey),
    [scopeKey],
  );

  const hostActive = useSyncExternalStore(
    subscribe,
    getHostActive,
    getHostActive,
  );
  const activeCardId = useSyncExternalStore(
    subscribe,
    getActiveCardId,
    getActiveCardId,
  );
  const keyboardEligible = useSyncExternalStore(
    subscribe,
    getKeyboardEligible,
    getKeyboardEligible,
  );
  const dockedCardId = useSyncExternalStore(
    subscribe,
    getDockedCardId,
    getDockedCardId,
  );

  const active = forceActive || hostActive;
  const pendingDecidable = isPendingDecidableApprovalCard(
    card,
    currentActorId,
    roomMemberDecisionAllowed,
  );
  const guardEnabled = active && pendingDecidable;
  const decisionKey = `${card.decision_id}:${card.version}`;
  const simplifyApprovalCards =
    resolveLayoutPolicyFromContext(useInterfaceMode()).simplifyApprovalCards;

  const containerRef = useRef<HTMLDivElement>(null);
  const expandTriggerRef = useRef<(() => void) | null>(null);
  const actionsRef = useRef<readonly ApprovalShortcutAction[]>([]);
  const [actionsSignature, setActionsSignature] = useState("");
  const [draftEditing, setDraftEditing] = useState(false);
  const [secondConfirmOpen, setSecondConfirmOpen] = useState(false);
  const [denyReasonComposing, setDenyReasonComposing] = useState(false);
  const [expansion, setExpansion] = useState<ExpansionState>({
    expandedOnce: false,
    hasTrigger: false,
    key: decisionKey,
    open: false,
  });

  if (expansion.key !== decisionKey) {
    setExpansion({
      expandedOnce: false,
      hasTrigger: false,
      key: decisionKey,
      open: false,
    });
    if (draftEditing) setDraftEditing(false);
    if (secondConfirmOpen) setSecondConfirmOpen(false);
    if (denyReasonComposing) setDenyReasonComposing(false);
  }

  const effectiveExpansion =
    expansion.key === decisionKey
      ? expansion
      : {
          expandedOnce: false,
          hasTrigger: false,
          key: decisionKey,
          open: false,
        };

  const cooldown = useApprovalCooldown({
    active: guardEnabled,
    decisionKey,
    scopeKey,
  });

  const truncation = useMemo(
    () =>
      detectApprovalPayloadTruncation({
        card,
        guardedSurface,
        isExpanded:
          effectiveExpansion.open ||
          effectiveExpansion.expandedOnce ||
          draftEditing,
        simplifyApprovalCards,
      }),
    [
      card,
      draftEditing,
      effectiveExpansion.expandedOnce,
      effectiveExpansion.open,
      guardedSurface,
      simplifyApprovalCards,
    ],
  );

  const requiresExpandBeforeApprove =
    guardEnabled && truncation.isTruncatedOrCollapsed;
  const cooldownActive = guardEnabled && cooldown.cooldownActive;
  const approveBlocked = cooldownActive || requiresExpandBeforeApprove;

  const reportExpanded = useCallback(
    (state: {
      readonly open: boolean;
      readonly triggerExpand?: () => void;
    }) => {
      expandTriggerRef.current = state.triggerExpand ?? null;
      const hasTrigger = Boolean(state.triggerExpand);
      setExpansion((prev) => {
        const nextExpandedOnce =
          prev.key === decisionKey
            ? prev.expandedOnce || state.open
            : state.open;
        if (
          prev.key === decisionKey &&
          prev.open === state.open &&
          prev.expandedOnce === nextExpandedOnce &&
          prev.hasTrigger === hasTrigger
        ) {
          return prev;
        }
        return {
          expandedOnce: nextExpandedOnce,
          hasTrigger,
          key: decisionKey,
          open: state.open,
        };
      });
    },
    [decisionKey],
  );

  const triggerExpand = useCallback(() => {
    expandTriggerRef.current?.();
  }, []);

  const reportDraftEditing = useCallback(
    (editing: boolean) => {
      setDraftEditing((prev) => (prev === editing ? prev : editing));
      if (editing) {
        setExpansion((prev) =>
          prev.key === decisionKey && prev.expandedOnce
            ? prev
            : {
                expandedOnce: true,
                hasTrigger: prev.key === decisionKey ? prev.hasTrigger : false,
                key: decisionKey,
                open: prev.key === decisionKey ? prev.open : false,
              },
        );
      }
    },
    [decisionKey],
  );

  const reportSecondConfirmOpen = useCallback((open: boolean) => {
    setSecondConfirmOpen((prev) => (prev === open ? prev : open));
  }, []);

  const reportDenyReasonComposing = useCallback((composing: boolean) => {
    setDenyReasonComposing((prev) => (prev === composing ? prev : composing));
  }, []);

  const registerActions = useCallback(
    (actions: readonly ApprovalShortcutAction[]) => {
      actionsRef.current = actions;
      const nextSignature = actions
        .map(
          (action) =>
            `${action.id}|${action.kind}|${action.disabled ? "1" : "0"}|${action.opensSecondConfirm ? "1" : "0"}|${action.caption ?? ""}`,
        )
        .join("\0");
      setActionsSignature((prev) =>
        prev === nextSignature ? prev : nextSignature,
      );
    },
    [],
  );

  useApprovalCardRegistration({
    actionsRef,
    actionsSignature,
    cardDecisionId: card.decision_id,
    cardVersion: card.version,
    containerRef,
    cooldownActive,
    denyReasonComposing,
    draftEditing,
    guardEnabled,
    requiresExpandBeforeApprove,
    scopeKey,
    secondConfirmOpen,
  });

  const isKeyboardTarget =
    guardEnabled &&
    hostActive &&
    keyboardEligible &&
    activeCardId === card.decision_id &&
    dockedCardId !== card.decision_id &&
    !cooldownActive &&
    !requiresExpandBeforeApprove &&
    !secondConfirmOpen &&
    !denyReasonComposing &&
    !draftEditing;

  const value = useMemo<ApprovalUxCardContextValue>(
    () => ({
      active: guardEnabled,
      approveBlocked,
      canTriggerExpand: effectiveExpansion.hasTrigger,
      cooldownActive,
      decisionId: card.decision_id,
      isKeyboardTarget,
      registerActions,
      reportDenyReasonComposing,
      reportDraftEditing,
      reportExpanded,
      reportSecondConfirmOpen,
      requiresExpandBeforeApprove,
      scopeKey,
      triggerExpand,
      version: card.version,
    }),
    [
      approveBlocked,
      card.decision_id,
      card.version,
      cooldownActive,
      effectiveExpansion.hasTrigger,
      guardEnabled,
      isKeyboardTarget,
      registerActions,
      reportDenyReasonComposing,
      reportDraftEditing,
      reportExpanded,
      reportSecondConfirmOpen,
      requiresExpandBeforeApprove,
      scopeKey,
      triggerExpand,
    ],
  );

  return (
    <ApprovalUxCardContext.Provider value={value}>
      <div className="contents" ref={containerRef}>
        {children}
      </div>
    </ApprovalUxCardContext.Provider>
  );
}

/**
 * Calm inline prompt rendered above approval actions when safety-critical
 * payload details are collapsed or truncated and must be reviewed before
 * approving. Never blocks Reject / Deny actions.
 */
export function ApprovalExpandGuardBar() {
  const t = useT();
  const approvalUx = useOptionalApprovalUxCard();
  if (!approvalUx?.requiresExpandBeforeApprove) return null;

  return (
    <div
      className="mt-2.5 mb-2 flex flex-col items-start gap-2 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between"
      data-testid="approval-expand-guard"
      role="status"
    >
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {t(approvalUxMessages.expandToReviewHint)}
      </span>
      {approvalUx.canTriggerExpand ? (
        <button
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          data-testid="approval-expand-to-review-btn"
          onClick={approvalUx.triggerExpand}
          type="button"
        >
          <Icon className="shrink-0" icon={ArrowDown01Icon} size={12} />
          <span>{t(approvalUxMessages.expandToReviewAction)}</span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * Restrained desktop-only `<kbd>` hint displayed inside approval action
 * buttons strictly when empty-composer keyboard approval conditions hold.
 */
export function ApprovalShortcutKbd({
  keys,
  tone = "secondary",
}: {
  readonly keys: readonly string[];
  readonly tone?: "primary" | "secondary";
}) {
  const approvalUx = useOptionalApprovalUxCard();
  if (!approvalUx?.isKeyboardTarget || keys.length === 0) return null;

  const badgeClass =
    tone === "primary"
      ? "hidden sm:inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded border border-current/25 bg-current/10 px-1 font-mono text-[10px] font-medium leading-none opacity-85"
      : "hidden sm:inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded border border-border bg-card/80 px-1 font-mono text-[10px] font-medium leading-none text-muted-foreground";

  return (
    <span
      aria-hidden="true"
      className="ml-1.5 hidden shrink-0 items-center gap-1 sm:inline-flex"
    >
      {keys.map((keyLabel) => (
        <kbd
          className={badgeClass}
          data-testid={`approval-kbd-${keyLabel.toLowerCase()}`}
          key={keyLabel}
        >
          {keyLabel}
        </kbd>
      ))}
    </span>
  );
}
