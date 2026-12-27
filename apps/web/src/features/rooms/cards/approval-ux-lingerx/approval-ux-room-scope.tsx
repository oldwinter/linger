import { createContext, useContext, type ReactNode } from "react";

export interface ApprovalUxRoomScope {
  readonly tenantId: string;
  readonly roomId: string;
  readonly scopeKey: string;
}

const ApprovalUxRoomScopeContext = createContext<ApprovalUxRoomScope | null>(
  null,
);

export function ApprovalUxRoomScopeProvider({
  children,
  value,
}: {
  readonly children: ReactNode;
  readonly value: ApprovalUxRoomScope;
}) {
  return (
    <ApprovalUxRoomScopeContext.Provider value={value}>
      {children}
    </ApprovalUxRoomScopeContext.Provider>
  );
}

export function useOptionalApprovalUxRoomScope(): ApprovalUxRoomScope | null {
  return useContext(ApprovalUxRoomScopeContext);
}
