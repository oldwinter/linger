import type { QueryClient } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { translate } from "@/i18n/language";

import { roomDocumentsQueryKey } from "../room-queries";
import { composerMessages } from "./composer.messages";

export interface RoomDocumentLinkTarget {
  readonly bindToRoom?: boolean;
  readonly documentId: string;
  readonly tenantId: string;
}

export interface RoomDocumentLinkContext {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly roomId: string;
  readonly tenantId: string;
}

/**
 * Resolves a pasted Document link only when it is an active, context-usable
 * Document of this Tenant, binding it to this Room when requested.
 */
export async function resolveRoomDocumentLink(
  { client, queryClient, roomId, tenantId }: RoomDocumentLinkContext,
  link: RoomDocumentLinkTarget,
) {
  if (link.tenantId !== tenantId) {
    throw new Error(translate(composerMessages.documentCannotBeShared));
  }
  try {
    const document = await teamHubData(
      client.api.GET("/v0/documents/{documentId}", {
        params: { path: { documentId: link.documentId } },
      }),
    );
    if (
      document.id !== link.documentId ||
      document.tenant_id !== tenantId ||
      document.status !== "active" ||
      !document.capabilities.use_as_context
    ) {
      throw new Error(translate(composerMessages.documentNotEligibleForRoom));
    }
    if (link.bindToRoom) {
      const bound = await teamHubData(
        client.api.PUT("/v0/rooms/{roomId}/documents/{documentId}", {
          params: {
            path: { roomId, documentId: document.id },
          },
        }),
      );
      if (
        bound.id !== document.id ||
        bound.tenant_id !== tenantId ||
        !(
          Array.isArray(bound.from) &&
          bound.from.some(
            (source) =>
              source.binding_kind === "room" && source.context_id === roomId,
          )
        )
      ) {
        throw new Error(
          translate(composerMessages.documentBindingNotEstablished),
        );
      }
      await queryClient.invalidateQueries({
        queryKey: roomDocumentsQueryKey(tenantId, roomId),
      });
    }
    return {
      documentId: document.id,
      name: document.title,
      tenantId,
      updatedAt: document.updated_at,
    };
  } catch (error) {
    if (error instanceof Error && error.message.trim()) {
      throw error;
    }
    throw new Error(translate(composerMessages.documentCannotBeShared), {
      cause: error,
    });
  }
}
