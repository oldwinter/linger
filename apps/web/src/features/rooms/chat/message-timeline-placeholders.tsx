import { Message01Icon } from "@hugeicons/core-free-icons";

import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import type {
  TeamHubActorRef,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { ActorAvatar } from "../members/actor-avatar";
import { chatMessages } from "./chat.messages";

const MAX_EMPTY_STATE_MEMBERS = 5;

/** Invites the first Message in a Room that has none. */
export function MessageTimelineEmptyState({
  helper,
  members,
  onSelectStarterPrompt,
}: {
  readonly helper?: TeamHubTenantAgent;
  readonly members?: readonly TeamHubActorRef[];
  readonly onSelectStarterPrompt?: (prompt: string) => void;
}) {
  const t = useT();
  const scope = helper?.description?.trim() || helper?.helper_rule?.trim();
  const visibleMembers = members?.slice(0, MAX_EMPTY_STATE_MEMBERS) ?? [];
  const hiddenMemberCount = Math.max(
    0,
    (members?.length ?? 0) - visibleMembers.length,
  );
  const primaryPrompt = t(chatMessages.emptyTimelineStarterPlan);
  const select = (prompt: string) =>
    onSelectStarterPrompt?.(scope ? `${scope}\n\n${prompt}` : prompt);
  const starterPrompts = [
    t(chatMessages.emptyTimelineStarterPriorities),
    t(chatMessages.emptyTimelineStarterQuestions),
  ];

  return (
    <div
      className="mx-auto flex max-w-md flex-col items-center px-4 text-center"
      data-testid="room-empty-state"
    >
      {helper ? (
        <ActorAvatar
          actorId={helper.actor.id}
          avatarKey={helper.avatar_key}
          kind={helper.actor.kind}
          name={helper.actor.display_name}
          size="md"
        />
      ) : visibleMembers.length > 0 ? (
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
      <h2 className="mt-4 text-base font-semibold wrap-anywhere text-app-ink">
        {helper?.actor.display_name ?? t(chatMessages.emptyTimelineTitle)}
      </h2>
      <p className="mt-1 text-sm wrap-anywhere text-app-muted">
        {scope || t(chatMessages.emptyTimelineBody)}
      </p>
      {onSelectStarterPrompt ? (
        <div
          aria-label={t(chatMessages.emptyTimelineStartersLabel)}
          className="mt-5 flex flex-wrap items-center justify-center gap-2"
          data-testid="room-empty-state-starters"
          role="group"
        >
          <button
            className="min-h-9 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-app-ink shadow-2xs transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus"
            onClick={() => select(primaryPrompt)}
            type="button"
          >
            {primaryPrompt}
          </button>
          <ActionMenu
            label={t(chatMessages.emptyTimelineStartersLabel)}
            items={starterPrompts.map((prompt) => ({
              label: prompt,
              onSelect: () => select(prompt),
            }))}
          />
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
