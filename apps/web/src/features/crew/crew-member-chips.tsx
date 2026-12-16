import { useState } from "react";

import { useT } from "@/i18n/use-translation";

import {
  CREW_JADE_DOT_STYLE,
  CREW_JADE_TEXT_STYLE,
  CREW_MEMBER_CHIP_STYLE,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

const DEFAULT_VISIBLE_MEMBER_CHIPS = 8;

/**
 * Renders group member helpers as clean wrapping rounded chips instead of a
 * dense comma-separated text wall, with graceful collapse/expand when a group
 * includes many helpers.
 */
export function CrewMemberChips({
  dataAttributeName,
  members,
  operationId,
}: {
  readonly dataAttributeName:
    | "data-crew-group-members"
    | "data-crew-confirm-group-members";
  readonly members: readonly string[];
  readonly operationId: string;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);

  if (members.length === 0) return null;

  const hasOverflow = members.length > DEFAULT_VISIBLE_MEMBER_CHIPS;
  const visibleMembers =
    hasOverflow && !expanded
      ? members.slice(0, DEFAULT_VISIBLE_MEMBER_CHIPS)
      : members;
  const hiddenCount = members.length - visibleMembers.length;

  const attrProps =
    dataAttributeName === "data-crew-group-members"
      ? { "data-crew-group-members": operationId }
      : { "data-crew-confirm-group-members": operationId };

  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5" {...attrProps}>
      {visibleMembers.map((label, index) => (
        <span
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium text-foreground"
          data-crew-member-chip={operationId}
          key={`${label}-${index}`}
          style={CREW_MEMBER_CHIP_STYLE}
          title={label}
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full opacity-75"
            style={CREW_JADE_DOT_STYLE}
          />
          <span className="[overflow-wrap:anywhere]">{label}</span>
        </span>
      ))}
      {hasOverflow ? (
        <button
          aria-expanded={expanded}
          className="inline-flex items-center rounded-full border border-border bg-card px-2 py-0.5 text-xs font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          data-crew-members-toggle={operationId}
          onClick={() => setExpanded((prev) => !prev)}
          style={CREW_JADE_TEXT_STYLE}
          type="button"
        >
          {expanded
            ? t(m.diffMembersShowLess)
            : t(m.diffMembersShowMore, { count: hiddenCount })}
        </button>
      ) : null}
    </div>
  );
}
