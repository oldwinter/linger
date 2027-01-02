import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { ActorAvatar } from "../members/actor-avatar";
import { AgentStatusAvatar } from "../members/agent-status-avatar";
import {
  ReactionCheerBurst,
  type ReactionCheer,
} from "./message-reactions/reaction-cheer";

export function MessageAuthorAvatar({
  cheer,
  message,
  name,
  onOpenProfile,
}: {
  cheer: ReactionCheer;
  message: TeamHubMessage;
  name: string;
  onOpenProfile: (actorId: string) => void;
}) {
  return (
    <div className="relative size-(--chat-avatar-size) shrink-0">
      {message.author.kind === "agent" ? (
        <>
          <AgentStatusAvatar
            actorId={message.author.id}
            cheer={cheer.count}
            name={name}
            onOpenProfile={onOpenProfile}
          />
          <ReactionCheerBurst cheer={cheer} />
        </>
      ) : (
        <ActorAvatar
          actorId={message.author.id}
          kind="human"
          name={name}
          size="sm"
        />
      )}
    </div>
  );
}
