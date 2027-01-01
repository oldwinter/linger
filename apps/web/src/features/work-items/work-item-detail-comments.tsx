import { useQuery } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { formatWorkItemCommentTime } from "./work-item-format";
import { tenantWorkItemCommentsQueryOptions } from "./work-item-queries";
import { workItemsMessages as m } from "./work-items.messages";

export function WorkItemCommentsList({
  tenantId,
  workItemId,
}: {
  tenantId: string;
  workItemId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const commentsQuery = useQuery(
    tenantWorkItemCommentsQueryOptions(client, tenantId, workItemId),
  );
  const comments = commentsQuery.data ?? [];

  return (
    <section aria-label={t(m.comments)} className="space-y-3 pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          {comments.length
            ? t(m.commentsCount, { count: comments.length })
            : t(m.comments)}
        </h3>
      </div>

      {commentsQuery.isPending ? (
        <p className="text-xs text-muted-foreground" role="status">
          {t(m.loadingComments)}
        </p>
      ) : commentsQuery.isError ? (
        <div
          className="space-y-2 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          <p>
            {commentsQuery.error instanceof TeamHubError
              ? formatSafeUiError(
                  commentsQuery.error,
                  teamHubErrorText(commentsQuery.error, t),
                )
              : formatSafeUiError(commentsQuery.error, t(m.commentsLoadFailed))}
          </p>
          <Button
            onClick={() => void commentsQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.tryAgain)}
          </Button>
        </div>
      ) : comments.length ? (
        <ul className="space-y-2.5">
          {comments.map((comment) => (
            <li
              className="rounded-lg border border-app-border bg-card px-3 py-2.5 text-xs"
              key={comment.id}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                  <ActorAvatar
                    actorId={comment.author.id}
                    kind={comment.author.kind}
                    name={comment.author.display_name}
                    size="micro"
                  />
                  <span className="truncate">
                    {comment.author.display_name}
                  </span>
                </span>
                <time
                  className="shrink-0 text-muted-foreground"
                  dateTime={comment.created_at}
                >
                  {formatWorkItemCommentTime(comment.created_at, locale)}
                </time>
              </div>
              {comment.deleted_at ? (
                <p className="mt-1.5 italic text-muted-foreground">
                  {t(m.commentDeleted)}
                </p>
              ) : (
                <p className="mt-1.5 whitespace-pre-wrap text-sm leading-5 text-app-body [overflow-wrap:anywhere]">
                  {comment.body}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">{t(m.noComments)}</p>
      )}
    </section>
  );
}
