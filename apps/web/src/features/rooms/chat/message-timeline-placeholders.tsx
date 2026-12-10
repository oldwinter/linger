import { Message01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { ActorAvatar } from "../members/actor-avatar";
import { chatMessages } from "./chat.messages";

const MAX_EMPTY_STATE_MEMBERS = 5;

/** Invites the first Message in a Room that has none. */
export function MessageTimelineEmptyState({
  members,
  onSelectStarterPrompt,
}: {
  readonly members?: readonly TeamHubActorRef[];
  readonly onSelectStarterPrompt?: (prompt: string) => void;
}) {
  const t = useT();
  const visibleMembers = members?.slice(0, MAX_EMPTY_STATE_MEMBERS) ?? [];
  const hiddenMemberCount = Math.max(
    0,
    (members?.length ?? 0) - visibleMembers.length,
  );
  const starterPrompts = [
    t(chatMessages.emptyTimelineStarterPriorities),
    t(chatMessages.emptyTimelineStarterPlan),
    t(chatMessages.emptyTimelineStarterQuestions),
  ];

  return (
    <div
      className="mx-auto flex max-w-md flex-col items-center px-4 text-center"
      data-testid="room-empty-state"
    >
      {visibleMembers.length > 0 ? (
        <div
          className="flex flex-wrap items-center justify-center gap-2"
          data-testid="room-empty-state-members"
        >
          {visibleMembers.map((member) => (
            <div
              className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-card py-1 pl-1 pr-2.5 text-xs text-app-ink shadow-2xs"
              key={member.id}
            >
              <ActorAvatar
                actorId={member.id}
                kind={member.kind}
                name={member.display_name}
                size="xs"
              />
              <span className="max-w-28 truncate font-medium">
                {member.display_name}
              </span>
            </div>
          ))}
          {hiddenMemberCount > 0 ? (
            <span className="inline-flex h-7 items-center rounded-full border border-border/70 bg-muted/60 px-2.5 text-xs font-medium text-app-muted">
              +{hiddenMemberCount}
            </span>
          ) : null}
        </div>
      ) : (
        <span className="mx-auto flex size-11 items-center justify-center rounded-lg bg-app-rail text-app-muted">
          <Icon icon={Message01Icon} size={20} />
        </span>
      )}
      <h2 className="mt-4 text-base font-semibold text-app-ink">
        {t(chatMessages.emptyTimelineTitle)}
      </h2>
      <p className="mt-1 text-sm text-app-muted">
        {t(chatMessages.emptyTimelineBody)}
      </p>
      {onSelectStarterPrompt ? (
        <div
          aria-label={t(chatMessages.emptyTimelineStartersLabel)}
          className="mt-5 flex flex-wrap items-center justify-center gap-2"
          data-testid="room-empty-state-starters"
          role="group"
        >
          {starterPrompts.map((prompt) => (
            <button
              className="rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-app-ink shadow-2xs transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              key={prompt}
              onClick={() => onSelectStarterPrompt(prompt)}
              type="button"
            >
              {prompt}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function LoadingOlderMessages() {
  const t = useT();
  return (
    <div
      aria-label={t(chatMessages.loadingEarlierMessages)}
      className="mb-5 flex justify-center text-app-muted"
      role="status"
    >
      <Spinner />
    </div>
  );
}
