import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { ApprovalUxRoomScopeProvider } from "./approval-ux-room-scope";
import {
  clearApprovalRejectionHint,
  getActiveApprovalCard,
  getRoomComposerApprovalState,
  makeApprovalUxScopeKey,
  registerApprovalUxHost,
  subscribeApprovalUxScope,
} from "./approval-ux-store";

// Shortcut guardrails load with the first pending card; until then keyboard
// approval stays off, which is the fail-closed default.
const LazyApprovalKeyboardShortcuts = lazy(
  () => import("./approval-keyboard-shortcuts"),
);

/**
 * Room-scoped keyboard approval host mounted inside `RoomChatImpl`.
 * Provides `ApprovalUxRoomScopeContext` to cards and `useComposerTextarea`,
 * handles `1–4` / `Enter` shortcuts under all 8 guardrails, and clears
 * post-rejection placeholder hints on room/tenant switch.
 */
export function ApprovalKeyboardHost({
  children,
  hasSelectedContextMessages = false,
  roomId,
  tenantId,
  voiceActive = false,
}: {
  readonly children: ReactNode;
  readonly hasSelectedContextMessages?: boolean;
  readonly roomId: string;
  readonly tenantId: string;
  readonly voiceActive?: boolean;
}) {
  const scopeKey = useMemo(
    () => makeApprovalUxScopeKey(tenantId, roomId),
    [roomId, tenantId],
  );
  const scopeValue = useMemo(
    () => ({ roomId, scopeKey, tenantId }),
    [roomId, scopeKey, tenantId],
  );

  const subscribe = useCallback(
    (listener: () => void) => subscribeApprovalUxScope(scopeKey, listener),
    [scopeKey],
  );
  const getComposerSnapshot = useCallback(
    () => getRoomComposerApprovalState(scopeKey),
    [scopeKey],
  );
  const getActiveCardSnapshot = useCallback(
    () => getActiveApprovalCard(scopeKey),
    [scopeKey],
  );

  const composerState = useSyncExternalStore(
    subscribe,
    getComposerSnapshot,
    getComposerSnapshot,
  );
  const activeCard = useSyncExternalStore(
    subscribe,
    getActiveCardSnapshot,
    getActiveCardSnapshot,
  );

  // Register active host and auto-clear room rejection placeholder on room/tenant switch.
  useEffect(() => {
    const unregister = registerApprovalUxHost(scopeKey);
    return () => {
      unregister();
      clearApprovalRejectionHint(scopeKey);
    };
  }, [scopeKey]);

  return (
    <ApprovalUxRoomScopeProvider value={scopeValue}>
      {children}
      {activeCard ? (
        <Suspense fallback={null}>
          <LazyApprovalKeyboardShortcuts
            activeCard={activeCard}
            composerState={composerState}
            hasSelectedContextMessages={hasSelectedContextMessages}
            scopeKey={scopeKey}
            voiceActive={voiceActive}
          />
        </Suspense>
      ) : null}
    </ApprovalUxRoomScopeProvider>
  );
}
