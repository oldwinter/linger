import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import type { TeachTaskOpenRequest } from "./types";

const LazyTeachTaskStudioModal = lazy(() =>
  import("./teach-task-studio").then((module) => ({
    default: module.TeachTaskStudioModal,
  })),
);

export interface TeachTaskContextValue {
  readonly isOpen: boolean;
  readonly openStudio: (request: TeachTaskOpenRequest) => void;
  readonly closeStudio: () => void;
}

const TeachTaskContext = createContext<TeachTaskContextValue | null>(null);

export function useOptionalTeachTask(): TeachTaskContextValue | null {
  return useContext(TeachTaskContext);
}

export function TeachTaskProvider({
  accountId,
  activeRoomId,
  anotherMeActorId,
  anotherMeRoomId,
  children,
  rooms,
  tenantId,
}: {
  readonly accountId?: string;
  readonly activeRoomId?: string;
  readonly anotherMeActorId?: string;
  readonly anotherMeRoomId?: string;
  readonly children: ReactNode;
  readonly rooms?: readonly TeamHubRoomListItem[];
  readonly tenantId?: string;
}) {
  const onboarding = useOptionalOnboardingLx();
  const mode = useInterfaceMode();

  const resolvedAccountId = accountId ?? onboarding?.accountId ?? "";
  const resolvedTenantId = tenantId ?? onboarding?.tenantId ?? "";
  const resolvedRooms = rooms ?? mode?.rooms ?? [];
  const resolvedAnotherMeRoomId = anotherMeRoomId ?? mode?.anotherMeRoomId;
  const resolvedAnotherMeActorId =
    anotherMeActorId ??
    resolvedRooms.find((room) => room.id === resolvedAnotherMeRoomId)
      ?.direct_peer?.id;

  const [openRequest, setOpenRequest] = useState<TeachTaskOpenRequest | null>(
    null,
  );

  const openStudio = useCallback((request: TeachTaskOpenRequest) => {
    setOpenRequest(request);
  }, []);

  const closeStudio = useCallback(() => {
    setOpenRequest(null);
  }, []);

  const value = useMemo<TeachTaskContextValue>(
    () => ({
      isOpen: openRequest !== null,
      openStudio,
      closeStudio,
    }),
    [closeStudio, openRequest, openStudio],
  );

  return (
    <TeachTaskContext value={value}>
      {children}
      {openRequest && resolvedTenantId ? (
        <Suspense fallback={null}>
          <LazyTeachTaskStudioModal
            accountId={resolvedAccountId}
            activeRoomId={activeRoomId}
            anotherMeActorId={resolvedAnotherMeActorId}
            anotherMeRoomId={resolvedAnotherMeRoomId}
            onClose={closeStudio}
            request={openRequest}
            rooms={resolvedRooms}
            tenantId={resolvedTenantId}
          />
        </Suspense>
      ) : null}
    </TeachTaskContext>
  );
}
