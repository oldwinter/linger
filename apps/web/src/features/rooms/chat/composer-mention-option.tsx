import { File01Icon, UserGroupIcon } from "@hugeicons/core-free-icons";
import { memo } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translation } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { dateTimeFormat } from "@/lib/date-format";

import { AgentHostTag } from "../agent-computer-badge";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { ActorAvatar } from "../members/actor-avatar";

import { composerMessages } from "./composer.messages";
import type { MessageDocumentOption } from "./message-composer-references";
import { formatMentionToken } from "./message-mentions";

export type MentionPickerItem =
  | { agentCount: number; kind: "everyone" }
  | { actor: TeamHubActorRef; kind: "actor" }
  | { document: MessageDocumentOption; kind: "document" };

const composerDateFormatters = new Map<string, Intl.DateTimeFormat>();

function composerDateFormatter(locale: string) {
  let formatter = composerDateFormatters.get(locale);
  if (!formatter) {
    formatter = dateTimeFormat({ day: "numeric", month: "short" }, locale);
    composerDateFormatters.set(locale, formatter);
  }
  return formatter;
}

/** When a Document in the picker last changed, as one sentence. */
function documentUpdatedLabel(value: string, { language, t }: Translation) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return t(composerMessages.updatedRecently);
  const date = new Date(timestamp);
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  const days = Math.round((Date.now() - timestamp) / 86_400_000);
  if (days <= 0) return t(composerMessages.updatedToday, { time });
  if (days === 1) return t(composerMessages.updatedYesterday, { time });
  if (days < 30) return t(composerMessages.updatedDaysAgo, { days, time });
  return t(composerMessages.updatedOn, {
    date: composerDateFormatter(formatLocale(language)).format(timestamp),
    time,
  });
}

export const MentionOption = memo(function MentionOption({
  active,
  computerIdentity,
  computerLabel,
  id,
  index,
  item,
  joinsRoom = false,
  mentionToken,
  onSelect,
  onSelectionChange,
  posInSet,
  setSize,
  virtualizedTop,
}: {
  active: boolean;
  computerIdentity?: AgentComputerIdentity;
  computerLabel?: string;
  id: string;
  index: number;
  item: MentionPickerItem;
  joinsRoom?: boolean;
  mentionToken?: string;
  onSelect: (item: MentionPickerItem) => void;
  onSelectionChange: (index: number) => void;
  posInSet?: number;
  setSize?: number;
  virtualizedTop?: number;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const actorMentionToken =
    item.kind === "actor"
      ? (mentionToken ?? formatMentionToken(item.actor))
      : undefined;
  const hasDisambiguatedToken =
    item.kind === "actor" &&
    Boolean(actorMentionToken) &&
    actorMentionToken !== formatMentionToken(item.actor);
  return (
    <button
      aria-posinset={posInSet}
      aria-selected={active}
      aria-setsize={setSize}
      className={`flex h-[44px] w-full items-center gap-2 rounded-md px-2 text-left ${
        active ? "bg-app-selected" : "hover:bg-app-hover"
      }`}
      data-testid={
        item.kind === "everyone" ? "mention-option-everyone" : undefined
      }
      id={id}
      onClick={() => onSelect(item)}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => onSelectionChange(index)}
      role="option"
      style={
        virtualizedTop === undefined
          ? undefined
          : {
              left: 0,
              position: "absolute",
              right: 0,
              top: virtualizedTop,
            }
      }
      tabIndex={-1}
      type="button"
    >
      {item.kind === "everyone" ? (
        <span
          aria-hidden="true"
          className="grid size-7 shrink-0 place-items-center rounded-md bg-primary/10 text-primary"
        >
          <Icon icon={UserGroupIcon} size={16} />
        </span>
      ) : item.kind === "actor" ? (
        <ActorAvatar
          actorId={item.actor.id}
          kind={item.actor.kind}
          name={item.actor.display_name}
          size="xs"
        />
      ) : (
        <span
          aria-hidden="true"
          className="grid size-7 shrink-0 place-items-center rounded-md bg-app-surface-soft text-app-muted"
        >
          <Icon icon={File01Icon} size={16} />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-sm font-medium">
            {item.kind === "everyone"
              ? t(composerMessages.everyoneOptionLabel)
              : item.kind === "actor"
                ? item.actor.display_name
                : item.document.name}
          </span>
          {item.kind === "actor" && computerIdentity ? (
            <AgentHostTag identity={computerIdentity} showLocalName />
          ) : null}
        </span>
        <span className="block truncate text-[12px] text-app-subtle">
          {item.kind === "everyone"
            ? item.agentCount > 0
              ? t(composerMessages.everyoneOptionDescription, {
                  count: item.agentCount,
                })
              : t(composerMessages.everyoneOptionDescriptionZero)
            : item.kind === "actor"
              ? item.actor.kind === "agent"
                ? computerIdentity || hasDisambiguatedToken
                  ? actorMentionToken
                  : (computerLabel ?? t(composerMessages.agent))
                : actorMentionToken
              : documentUpdatedLabel(item.document.updatedAt, translation)}
        </span>
      </span>
      {joinsRoom ? (
        <span
          className={`shrink-0 rounded-[5px] border px-1.5 py-px text-[10px] leading-[15px] font-medium text-app-muted ${
            active
              ? "border-border bg-popover/85"
              : "border-border/80 bg-app-surface-soft"
          }`}
          data-mention-joins-room="true"
        >
          {t(composerMessages.mentionJoinsRoom)}
        </span>
      ) : (
        <span className="shrink-0 text-[10px] font-medium text-app-muted">
          {t(
            item.kind === "everyone"
              ? composerMessages.everyoneBadge
              : item.kind === "document"
                ? composerMessages.doc
                : item.actor.kind === "agent"
                  ? composerMessages.agent
                  : composerMessages.person,
          )}
        </span>
      )}
    </button>
  );
});
