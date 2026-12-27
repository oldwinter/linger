import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  PencilEdit02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  helperKnowledgeSourcesQueryKey,
  helperOverviewQueryKey,
} from "../helper-contract";
import { backgroundCardMessages as m } from "./background-card.messages";

const route = "/v0/tenants/{tenantId}/agents/{agentId}/background-card";
const limit = 2400;

export default function BackgroundCard({
  tenantId,
  agentId,
  accountId,
  sponsor,
  embedded = false,
}: {
  tenantId: string;
  agentId: string;
  accountId: string;
  sponsor: boolean;
  embedded?: boolean;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{
    content: string;
    sourceId: string;
  } | null>(null);
  const queryKey = [
    "teamhub",
    tenantId,
    "agent",
    agentId,
    "background-card",
    accountId,
  ];
  const params = { path: { tenantId, agentId } };
  const card = useQuery({
    queryKey,
    queryFn: () => teamHubData(client.api.GET(route, { params })),
    enabled: open,
    retry: false,
  });
  const save = useMutation({
    mutationFn: (value: NonNullable<typeof draft>) =>
      teamHubData(
        client.api.PUT(route, {
          params,
          body: {
            expected_source_id: value.sourceId,
            content: value.content.trim(),
          },
        }),
      ),
    onSuccess: (data) => {
      cache.setQueryData(queryKey, data);
      setDraft(null);
      void cache.invalidateQueries({
        queryKey: helperOverviewQueryKey(tenantId, agentId),
      });
      void cache.invalidateQueries({
        queryKey: helperKnowledgeSourcesQueryKey(tenantId, agentId),
      });
    },
    onError: (error) => {
      if (error instanceof TeamHubError && error.status === 409)
        void card.refetch();
    },
  });
  const editable = sponsor && card.data?.can_edit;
  const count = Array.from(draft?.content ?? "").length;
  return (
    <section
      data-background-card-embedded={embedded ? "true" : undefined}
      className={
        embedded
          ? "rounded-xl border border-app-border bg-app-surface text-xs text-app-body"
          : "mx-3 my-1 max-h-[45dvh] shrink-0 overflow-y-auto rounded-xl border border-app-border bg-app-surface text-xs text-app-body"
      }
    >
      <button
        type="button"
        aria-controls={id}
        aria-expanded={open}
        data-voice-close={open ? "" : undefined}
        onClick={() => setOpen(!open)}
        className={
          embedded
            ? "flex min-h-11 w-full items-center gap-3 rounded-xl px-4 py-3 text-left text-app-ink transition-colors duration-150 hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            : "flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-app-ink hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring"
        }
      >
        <Icon
          icon={BookOpen01Icon}
          size={embedded ? 16 : 15}
          className="shrink-0 text-app-muted"
        />
        <span className="font-medium">{t(m.title)}</span>
        {(!sponsor || card.data?.can_edit === false) && (
          <span className="rounded-md bg-muted px-1.5 text-app-muted">
            {t(m.readOnly)}
          </span>
        )}
        <Icon
          className="ml-auto shrink-0 text-app-muted"
          icon={open ? ArrowDown01Icon : ArrowRight01Icon}
          size={embedded ? 16 : 14}
        />
      </button>
      <div
        id={id}
        hidden={!open}
        className={embedded ? "px-4 pb-3.5" : "px-3 pb-3"}
      >
        {open &&
          (card.isError ? (
            <div
              className="flex items-center justify-between gap-2"
              role="alert"
            >
              {t(m.unavailable)}
              <Button
                size="compact"
                tone="secondary"
                onClick={() => void card.refetch()}
              >
                {t(m.retry)}
              </Button>
            </div>
          ) : !card.data ? (
            <p role="status">{t(m.loading)}</p>
          ) : (
            <>
              <p className="mb-2 leading-5 text-app-muted">{t(m.hint)}</p>
              {editable && draft ? (
                <div className="space-y-2">
                  <textarea
                    aria-label={t(m.title)}
                    rows={4}
                    placeholder={t(m.placeholder)}
                    disabled={save.isPending}
                    aria-invalid={count > limit}
                    value={draft.content}
                    onChange={(event) =>
                      setDraft({ ...draft, content: event.target.value })
                    }
                    className="block w-full resize-y rounded-lg border border-app-border bg-background px-3 py-2 text-sm leading-6 text-app-ink outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <progress
                      max={limit}
                      value={count}
                      aria-label={t(m.count, { count })}
                      className="h-1.5 w-20 accent-primary"
                    />
                    <span
                      className={
                        count > limit
                          ? "text-app-danger"
                          : "tabular-nums text-app-muted"
                      }
                    >
                      {t(m.count, { count })}
                    </span>
                    <div className="ml-auto flex gap-2">
                      <Button
                        size="compact"
                        tone="ghost"
                        disabled={save.isPending}
                        onClick={() => {
                          save.reset();
                          setDraft(null);
                        }}
                      >
                        {t(m.cancel)}
                      </Button>
                      <Button
                        size="compact"
                        tone={
                          draft.content.trim() || !draft.sourceId
                            ? "primary"
                            : "danger"
                        }
                        disabled={
                          count > limit ||
                          save.isPending ||
                          draft.content.trim() === card.data.content
                        }
                        data-voice-risk="never"
                        onClick={() => save.mutate(draft)}
                      >
                        {t(
                          draft.content.trim() || !draft.sourceId
                            ? m.save
                            : m.clear,
                        )}
                      </Button>
                    </div>
                  </div>
                  {count > limit && (
                    <p role="alert" className="text-app-danger">
                      {t(m.limit)}
                    </p>
                  )}
                  {save.isError && (
                    <p role="alert" className="text-app-danger">
                      {t(
                        save.error instanceof TeamHubError &&
                          save.error.status === 409
                          ? m.conflict
                          : m.failed,
                      )}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <p className="whitespace-pre-wrap break-words text-sm leading-6 text-app-ink">
                    {card.data.content || t(m.empty)}
                  </p>
                  {editable && (
                    <div className="mt-2 flex items-center justify-end gap-3">
                      {save.isSuccess && (
                        <span role="status" className="text-app-muted">
                          {t(m.saved)}
                        </span>
                      )}
                      <Button
                        size="compact"
                        tone="secondary"
                        onClick={() => {
                          save.reset();
                          setDraft({
                            sourceId: card.data.source_id,
                            content: card.data.content,
                          });
                        }}
                      >
                        <Icon icon={PencilEdit02Icon} size={13} />
                        {t(m.edit)}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </>
          ))}
      </div>
    </section>
  );
}
