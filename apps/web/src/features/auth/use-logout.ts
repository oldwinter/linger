import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { clearToasts } from "@/components/ui/toast-store";
import { clearVaultCitations } from "@/features/local-vaults/impact/storage";
import {
  deleteRoomDocumentLocalCopies,
  hasUnsavedAccountDocuments,
  hasUnsavedRoomDocumentChanges,
} from "@/features/rooms/documents/room-document-local-copies";
import {
  clearTeamHubQueries,
  teamHubIdentityQueryOptions,
} from "@/features/rooms/room-queries";
import { clearRoutineProvisioningNotices as resetRoutineProvisioningNotices } from "@/features/rooms/task-sidebar/routine-provisioning-store";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import {
  announceTeamHubAuthenticationRequired,
  beginTeamHubSignOut,
} from "@/features/teamhub/teamhub-authentication";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import { authMessages } from "./auth.messages";
import { safeAuthenticationReturnTo } from "./authentication-return-to";
import {
  clearDesktopLocalAccountSignedOut,
  markDesktopLocalAccountSignedOut,
} from "./desktop-local-account";
import { clearInterruptedPage } from "./interrupted-page";

/** The English source; the confirmation itself follows the language on screen. */
export const LOGOUT_UNSAVED_DOCUMENT_MESSAGE =
  authMessages.logoutUnsavedDocuments.source;

export interface PendingLogoutConfirmation {
  readonly unverified?: boolean;
  readonly cancel: () => void;
  readonly confirm: () => void;
}

interface OwnedLogoutConfirmation extends PendingLogoutConfirmation {
  readonly attemptGen: number;
  readonly ownerId: number;
}

let nextLogoutOwnerId = 1;
const confirmationListeners = new Set<() => void>();
let pendingLogoutConfirmation: OwnedLogoutConfirmation | null = null;

function setPendingLogoutConfirmation(
  next: OwnedLogoutConfirmation | null,
): void {
  if (pendingLogoutConfirmation === next) return;
  pendingLogoutConfirmation = next;
  for (const listener of confirmationListeners) listener();
}

export function subscribeLogoutConfirmation(listener: () => void): () => void {
  confirmationListeners.add(listener);
  return () => {
    confirmationListeners.delete(listener);
  };
}

export function getLogoutConfirmationSnapshot(): PendingLogoutConfirmation | null {
  return pendingLogoutConfirmation;
}

interface LogoutMutationArgs {
  readonly attemptGen: number;
  readonly confirmed: boolean;
}

export function useLogout({ returnTo }: { returnTo?: string } = {}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pending = useRef(false);
  const mountedRef = useRef(false);
  const ownerIdRef = useRef<number | null>(null);
  const attemptGenRef = useRef(0);
  const confirmationRef = useRef<OwnedLogoutConfirmation | null>(null);
  const returnToRef = useRef<string | undefined>(returnTo);
  const [confirmingUnsavedDocuments, setConfirmingUnsavedDocuments] =
    useState(false);

  function getOwnerId(): number {
    if (ownerIdRef.current === null) {
      ownerIdRef.current = nextLogoutOwnerId++;
    }
    return ownerIdRef.current;
  }

  useLayoutEffect(() => {
    returnToRef.current = returnTo;
    return () => {
      returnToRef.current = undefined;
    };
  }, [returnTo]);

  const mutation = useMutation({
    retry: false,
    mutationFn: async ({ attemptGen, confirmed }: LogoutMutationArgs) => {
      const identity = await queryClient.ensureQueryData(
        teamHubIdentityQueryOptions(client),
      );
      if (!confirmed) {
        const actorIds = Array.isArray(identity.actors)
          ? identity.actors.flatMap((actor) => (actor?.id ? [actor.id] : []))
          : [];
        const warning = await hasUnsavedAccountDocuments(actorIds).then(
          (unsaved) => (unsaved ? "unsaved" : undefined),
          () => "unverified",
        );
        if (warning) {
          requestConfirmation(warning === "unverified", attemptGen);
          return;
        }
      }
      const { browserRoomMessageOutbox } =
        await import("@/features/rooms/chat/room-message-outbox");
      await browserRoomMessageOutbox.clearAccount(identity.account.id);
      const endSignOut = beginTeamHubSignOut();
      clearToasts();
      try {
        markDesktopLocalAccountSignedOut();
        try {
          await teamHubDone(client.api.POST("/v0/auth/logout"));
        } catch (error) {
          clearDesktopLocalAccountSignedOut();
          throw error;
        }
        clearInterruptedPage();
        resetRoutineProvisioningNotices();
        const safeReturnTo = safeAuthenticationReturnTo(
          returnToRef.current ?? null,
        );
        await navigate(
          safeReturnTo
            ? `/login?return_to=${encodeURIComponent(safeReturnTo)}`
            : "/login",
          { replace: true },
        );
        // Let the router unmount protected query consumers before clearing them.
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        clearTeamHubQueries(queryClient);
        queryClient.clear();
        const { clearLocalAuthenticatedStorage } =
          await import("./local-authenticated-state");
        clearLocalAuthenticatedStorage();
        clearVaultCitations(identity.account.id);
        // The editors here have unmounted; editors in other tabs close when the
        // deletion reaches them and cannot reopen without the Session. A copy
        // that fails to delete goes at the account's next logout.
        await deleteRoomDocumentLocalCopies({
          actorIds: Array.isArray(identity.actors)
            ? identity.actors.flatMap((actor) =>
                actor && typeof actor.id === "string" ? [actor.id] : [],
              )
            : [],
        }).catch(() => undefined);
        announceTeamHubAuthenticationRequired();
      } finally {
        endSignOut();
      }
    },
    onSettled: () => {
      pending.current = false;
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptGenRef.current += 1;
      const ownerId = ownerIdRef.current;
      if (
        ownerId !== null &&
        pendingLogoutConfirmation !== null &&
        pendingLogoutConfirmation.ownerId === ownerId
      ) {
        setPendingLogoutConfirmation(null);
      }
      confirmationRef.current = null;
    };
  }, []);

  function clearConfirmation(expectedAttemptGen?: number) {
    const ownerId = ownerIdRef.current;
    if (
      ownerId !== null &&
      pendingLogoutConfirmation !== null &&
      pendingLogoutConfirmation.ownerId === ownerId &&
      (expectedAttemptGen === undefined ||
        pendingLogoutConfirmation.attemptGen === expectedAttemptGen)
    ) {
      setPendingLogoutConfirmation(null);
    }
    if (
      expectedAttemptGen === undefined ||
      confirmationRef.current?.attemptGen === expectedAttemptGen
    ) {
      confirmationRef.current = null;
      if (mountedRef.current) {
        setConfirmingUnsavedDocuments(false);
      }
    }
  }

  function requestConfirmation(unverified: boolean, attemptGen: number) {
    if (!mountedRef.current || attemptGenRef.current !== attemptGen) return;
    const ownerId = getOwnerId();
    // Never overwrite another live hook instance's active confirmation.
    if (
      pendingLogoutConfirmation !== null &&
      pendingLogoutConfirmation.ownerId !== ownerId
    ) {
      return;
    }
    if (
      confirmationRef.current !== null &&
      confirmationRef.current.attemptGen === attemptGen
    ) {
      return;
    }
    const request: OwnedLogoutConfirmation = {
      attemptGen,
      cancel: () => clearConfirmation(attemptGen),
      confirm: () => runLogout(true),
      ownerId,
      unverified,
    };
    confirmationRef.current = request;
    setConfirmingUnsavedDocuments(true);
    setPendingLogoutConfirmation(request);
  }

  function runLogout(confirmed = false) {
    if (pending.current) return;
    clearConfirmation();
    const attemptGen = ++attemptGenRef.current;
    pending.current = true;
    try {
      mutation.mutate({ attemptGen, confirmed });
    } catch (error) {
      pending.current = false;
      throw error;
    }
  }

  return {
    cancelLogout: () => clearConfirmation(),
    confirmLogout: () => runLogout(true),
    confirmingUnsavedDocuments,
    error: mutation.error,
    isPending: mutation.isPending,
    mutate: () => {
      if (pending.current) return;
      if (hasUnsavedRoomDocumentChanges()) {
        const attemptGen = ++attemptGenRef.current;
        requestConfirmation(false, attemptGen);
        return;
      }
      runLogout(false);
    },
  };
}
