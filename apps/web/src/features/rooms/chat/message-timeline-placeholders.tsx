import { Message01Icon, UserGroupIcon } from "@hugeicons/core-free-icons";

import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import type {
  TeamHubActorRef,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { ActorAvatar } from "../members/actor-avatar";
import { RoomAvatar } from "../members/room-avatar";
import { chatMessages } from "./chat.messages";

const MAX_EMPTY_STATE_MEMBERS = 5;
const MAX_EMPTY_STATE_MENTION_PILLS = 8;

/** Invites the first Message in a Room that has none. */
export function MessageTimelineEmptyState({
  groupName,
  helper,
  members,
  mentionAgents,
  onInsertEveryoneMention,
  onInsertMention,
  onSelectStarterPrompt,
}: {
  readonly groupName?: string;
  readonly helper?: TeamHubTenantAgent;
  readonly members?: readonly TeamHubActorRef[];
  readonly mentionAgents?: readonly TeamHubActorRef[];
  readonly onInsertEveryoneMention?: () => void;
  readonly onInsertMention?: (actor: TeamHubActorRef) => void;
  readonly onSelectStarterPrompt?: (prompt: string) => void;
}) {
  const t = useT();
  const scope = helper?.description?.trim() || helper?.helper_rule?.trim();

  if (groupName && !helper) {
    const visibleAgents =
      mentionAgents?.slice(0, MAX_EMPTY_STATE_MENTION_PILLS) ?? [];
    const showQuickPills =
      (visibleAgents.length > 0 && Boolean(onInsertMention)) ||
      Boolean(onInsertEveryoneMention);

    return (
      <div
        className="mx-auto flex max-w-lg flex-col items-center px-4 text-center"
        data-testid="room-empty-state"
      >
        <RoomAvatar
          members={(members && members.length > 0
            ? members
            : visibleAgents
          ).map((actor) => actor)}
          size="lg"
        />
        <h2 className="mt-4 text-lg font-semibold tracking-tight wrap-anywhere text-app-ink">
          {groupName}
        </h2>
        <p className="mt-1.5 max-w-md text-sm wrap-anywhere text-app-muted">
          {t(chatMessages.emptyGroupTimelineBody)}
        </p>
        {showQuickPills ? (
          <div
            aria-label={t(chatMessages.emptyGroupMentionPillsLabel)}
            className="mt-5 flex flex-wrap items-center justify-center gap-2"
            data-testid="room-empty-state-mention-pills"
            role="group"
          >
            {onInsertMention
              ? visibleAgents.map((agent) => (
                  <button
                    className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-card py-1 pl-1.5 pr-3 text-xs font-medium text-app-ink shadow-2xs transition-colors duration-150 hover:border-border hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                    data-testid={`empty-state-mention-${agent.id}`}
                    key={agent.id}
                    onClick={() => onInsertMention(agent)}
                    type="button"
                  >
                    <ActorAvatar
                      actorId={agent.id}
                      kind="agent"
                      name={agent.display_name}
                      size="xxs"
                    />
                    <span className="max-w-36 truncate">
                      @{agent.display_name}
                    </span>
                  </button>
                ))
              : null}
            {onInsertEveryoneMention ? (
              <button
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border/80 bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors duration-150 hover:border-border hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                data-testid="empty-state-mention-everyone"
                onClick={onInsertEveryoneMention}
                type="button"
              >
                <Icon
                  className="shrink-0 text-app-muted"
                  icon={UserGroupIcon}
                  size={13}
                />
                <span>{t(chatMessages.emptyGroupEveryonePill)}</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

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
