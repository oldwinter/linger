import { lazy, Suspense } from "react";

import { useExperimentalFeature } from "@/features/labs/experimental-features-context";
import { useVolatileAirlockMessage } from "@/features/local-jury/volatile-airlock-store";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { ReplayEntry } from "../instant-replay/replay-entry";

const MessageAirlockDualViewBadge = lazy(async () => ({
  default: (await import("@/features/local-jury/composer-privacy-shield"))
    .MessageAirlockDualViewBadge,
}));

function OwnMessageAirlockSlot({ messageId }: { readonly messageId: string }) {
  const record = useVolatileAirlockMessage(messageId);
  if (!record) return null;
  return (
    <Suspense fallback={null}>
      <MessageAirlockDualViewBadge messageId={messageId} />
    </Suspense>
  );
}

export function OwnMessageReceipts({
  message,
  allowReplay,
}: {
  message: TeamHubMessage;
  allowReplay: boolean;
}) {
  const instantReplayEnabled = useExperimentalFeature("instant-replay");
  return (
    <>
      <OwnMessageAirlockSlot messageId={message.id} />
      {allowReplay &&
      instantReplayEnabled &&
      message.message_kind === "conversation" ? (
        <ReplayEntry
          key={JSON.stringify([
            message.tenant_id,
            message.room_id,
            message.author.id,
            message.id,
          ])}
          tenant={message.tenant_id}
          room={message.room_id}
          actor={message.author.id}
          message={message.id}
        />
      ) : null}
    </>
  );
}
