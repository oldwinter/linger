import { teamHubData } from "@/features/teamhub/teamhub-api";
import { translate } from "@/i18n/language";

import { roomDocumentsQueryKey } from "../../room-queries";
import { composerMessages } from "../composer.messages";
import type { RoomChatData } from "../use-room-chat-data";

export interface RoomDocumentLinkInput {
  readonly bindToRoom?: boolean;
  readonly documentId: string;
  readonly tenantId: string;
}

/**
 * A pasted Document link becomes a reference only when it is an active,
 * context-usable Document of this Tenant, bound to this Room when requested.
 */
export async function resolveRoomDocumentLink(
  { client, queryClient, roomId, tenantId }: RoomChatData,
  link: RoomDocumentLinkInput,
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
