import { ArrowUpRight01Icon, File01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubWorkItemDeliverable,
  TeamHubWorkItemDeliverableKind,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";

interface AgentTaskDeliverablesSectionProps {
  deliverables?: readonly TeamHubWorkItemDeliverable[];
}

function isSafeHttpUrl(ref: string | undefined): ref is string {
  if (!ref) return false;
  try {
    const parsed = new URL(ref);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function deliverableKindBadge(
  kind: TeamHubWorkItemDeliverableKind,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (kind) {
    case "pr":
      return t(m.deliverableKindPr);
    case "commit":
      return t(m.deliverableKindCommit);
    case "document":
      return t(m.deliverableKindDocument);
    case "report":
      return t(m.deliverableKindReport);
    case "url":
      return t(m.deliverableKindUrl);
    case "artifact":
      return t(m.deliverableKindArtifact);
    case "file":
      return t(m.deliverableKindFile);
    default:
      return t(m.deliverableKindOther);
  }
}

export function AgentTaskDeliverablesSection({
  deliverables,
}: AgentTaskDeliverablesSectionProps) {
  const { t } = useTranslation();
  if (!deliverables || deliverables.length === 0) {
    return null;
  }

  return (
    <section
      aria-label={t(m.deliverablesHeading)}
      className="flex flex-col gap-1.5"
      data-testid="agent-task-deliverables-section"
    >
      <h3 className="text-xs font-medium text-muted-foreground">
        {t(m.deliverablesHeading)}
      </h3>
      <ul className="flex flex-col gap-1.5">
        {deliverables.map((entry, idx) => {
          const href = isSafeHttpUrl(entry.ref) ? entry.ref : undefined;
          const badge = deliverableKindBadge(entry.kind, t);
          const inner = (
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex items-center gap-1.5">
                <span className="inline-flex shrink-0 items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {badge}
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {entry.label}
                </span>
                {href ? (
                  <Icon
                    className="shrink-0 text-muted-foreground"
                    icon={ArrowUpRight01Icon}
                    size={12}
                  />
                ) : (
                  <Icon
                    className="shrink-0 text-muted-foreground"
                    icon={File01Icon}
                    size={12}
                  />
                )}
              </div>
              {entry.summary ? (
                <p className="line-clamp-2 text-[11px] leading-4 text-muted-foreground">
                  {entry.summary}
                </p>
              ) : null}
              {!href && entry.ref ? (
                <code className="truncate font-mono text-[11px] text-muted-foreground">
                  {entry.ref}
                </code>
              ) : null}
            </div>
          );

          return (
            <li key={`${entry.kind}:${entry.label}:${idx}`}>
              {href ? (
                <a
                  className="flex items-start gap-2 rounded-lg border border-border/80 bg-card px-2.5 py-2 text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  href={href}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {inner}
                </a>
              ) : (
                <div className="flex items-start gap-2 rounded-lg border border-border/80 bg-card px-2.5 py-2 text-xs">
                  {inner}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
