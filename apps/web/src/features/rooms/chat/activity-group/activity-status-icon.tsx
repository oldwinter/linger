import {
  AiBrain02Icon,
  InformationCircleIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

import { ActorAvatar } from "../../members/actor-avatar";
import type {
  ActivityHeaderMark,
  ActivityStatusGlyph,
} from "./activity-group-model";

/**
 * Crisp 14px semantic task-status glyph matching Orca's timeline iconography:
 * dashed circle (planned), amber half-filled ring (in progress), grey minus
 * circle (waiting), green check circle (done), red cross circle (failed).
 */
export function ActivityStatusGlyphIcon({
  className,
  glyph,
}: {
  className?: string;
  glyph: ActivityStatusGlyph;
}) {
  switch (glyph) {
    case "planned":
      return (
        <svg
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 text-app-activity-muted", className)}
          fill="none"
          viewBox="0 0 16 16"
        >
          <circle
            cx="8"
            cy="8"
            r="6"
            stroke="currentColor"
            strokeDasharray="2.5 2.2"
            strokeWidth="1.5"
          />
        </svg>
      );
    case "in_progress":
      return (
        <svg
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 text-app-warning", className)}
          fill="none"
          viewBox="0 0 16 16"
        >
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 4a4 4 0 0 1 0 8V4Z" fill="currentColor" />
        </svg>
      );
    case "waiting":
      return (
        <svg
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 text-app-activity-muted", className)}
          fill="none"
          viewBox="0 0 16 16"
        >
          <circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity="0.22" />
          <circle
            cx="8"
            cy="8"
            r="6"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M5.25 8h5.5"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.6"
          />
        </svg>
      );
    case "completed":
      return (
        <svg
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 text-app-success", className)}
          fill="none"
          viewBox="0 0 16 16"
        >
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5.4 8.2 7.2 10l3.5-3.8"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.5"
          />
        </svg>
      );
    case "failed":
      return (
        <svg
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 text-app-danger", className)}
          fill="none"
          viewBox="0 0 16 16"
        >
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
        </svg>
      );
    case "canceled":
      return (
        <svg
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 text-app-activity-muted", className)}
          fill="none"
          viewBox="0 0 16 16"
        >
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5.2 10.8 10.8 5.2"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
        </svg>
      );
  }
}

/**
 * Compact overlapping icon stack (up to 3 marks) for the collapsed group header,
 * with crisp background cutout rings so mixed Agent avatars and semantic glyphs
 * stack cleanly on both Light and Dark surfaces.
 */
export function ActivityIconStack({
  marks,
}: {
  marks: readonly ActivityHeaderMark[];
}) {
  if (marks.length === 0) return null;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none inline-flex shrink-0 items-center"
      data-activity-icon-stack="true"
    >
      {marks.map((mark, index) => (
        <span
          className={cn(
            "relative flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-full bg-background ring-[1.5px] ring-background",
            index > 0 && "-ml-1",
          )}
          data-activity-stack-mark={mark.kind}
          key={mark.key}
          style={{ zIndex: index + 1 }}
        >
          {mark.kind === "agent" && mark.actor ? (
            <ActorAvatar
              actorId={mark.actor.id}
              kind={mark.actor.kind}
              name={mark.actor.display_name}
              showTitle={false}
              size="micro"
            />
          ) : mark.kind === "memory" ? (
            <span className="flex size-full items-center justify-center rounded-full bg-muted text-app-activity-muted">
              <Icon icon={AiBrain02Icon} size={11} />
            </span>
          ) : mark.kind === "task" ? (
            <span className="flex size-full items-center justify-center rounded-full bg-muted">
              <ActivityStatusGlyphIcon
                className="size-3"
                glyph={mark.statusGlyph ?? "in_progress"}
              />
            </span>
          ) : mark.kind === "approval" ? (
            <span className="flex size-full items-center justify-center rounded-full bg-muted text-app-success">
              <Icon icon={Tick02Icon} size={11} />
            </span>
          ) : (
            <span className="flex size-full items-center justify-center rounded-full bg-muted text-app-activity-muted">
              <Icon icon={InformationCircleIcon} size={11} />
            </span>
          )}
        </span>
      ))}
    </span>
  );
}
