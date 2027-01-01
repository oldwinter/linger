import "../chat/reading-flow-lingerx/reading-flow-lingerx.css";
import { SparklesIcon } from "@hugeicons/core-free-icons";

import { CollapsibleSpoiler } from "@/components/ui/collapsible-spoiler";
import { CalmProgressRing } from "../chat/reading-flow-lingerx/calm-progress-ring";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { MessageMarkdown } from "../chat/message-markdown";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

export function ActivityThoughtBlock({
  active,
  authorKind,
  className,
  phase,
  text,
}: {
  active?: boolean;
  authorKind?: "agent" | "human";
  className?: string;
  phase?: string;
  text: string;
}) {
  const t = useT();
  return (
    <li
      className={cn(
        "flex min-h-7 items-start gap-2 py-1 text-xs leading-5 text-app-activity-muted",
        className,
      )}
      data-phase={phase}
      data-timeline-node="thought"
    >
      <span
        aria-hidden="true"
        className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center bg-card text-app-muted"
        data-timeline-node-icon="true"
      >
        {active ? (
          <CalmProgressRing size={14} />
        ) : (
          <Icon icon={SparklesIcon} size={14} />
        )}
      </span>
      <CollapsibleSpoiler
        className="flex min-w-0 flex-1 flex-col items-start"
        contentClassName="order-first w-full overflow-hidden"
        controlClassName="mt-1 inline-flex min-h-7 cursor-pointer items-center rounded-md px-1 text-xs font-medium hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
        hideLabel={t(m.showLess)}
        maxHeight={40}
        showLabel={t(m.showMore)}
      >
        {authorKind ? (
          <MessageMarkdown
            authorKind={authorKind}
            body={text}
            variant="activity-thought"
          />
        ) : (
          <div className="whitespace-pre-wrap break-words">
            {text}
            {active && <span aria-hidden="true" className="town-caret" />}
          </div>
        )}
      </CollapsibleSpoiler>
    </li>
  );
}
