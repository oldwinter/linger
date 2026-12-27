import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { taskBudgetMessages as m } from "./task-budget.messages";

type Budget = components["schemas"]["TaskBudget"];
type Change = components["schemas"]["TaskBudgetChange"];
interface Props {
  taskId: string;
  tenantId: string;
}

export function TaskBudget({ taskId, tenantId }: Props) {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const format = new Intl.NumberFormat(formatLocale(language)).format;
  const [expanded, setExpanded] = useState(false);
  const query = useQuery({
    queryKey: ["teamhub", tenantId, "task-budget", taskId],
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tasks/{taskId}/budget", {
          params: { path: { taskId } },
          signal,
        }),
      ),
    retry: false,
    refetchInterval: ({ state }) => {
      if (!expanded && !state.data?.revision) return false;
      if (
        state.data?.state === "ended" &&
        (!Array.isArray(state.data.sources) ||
          !state.data.sources.some((source) => source.in_flight))
      )
        return false;
      return 5000;
    },
  });
  if (
    query.error instanceof TeamHubError &&
    [403, 404].includes(query.error.status)
  )
    return null;
  const view = query.data;
  if (!view && query.isPending) return null;
  if (!view || query.isError)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
        {query.error instanceof Error ? query.error.message : t(m.loadFailed)}
        <Button onClick={() => void query.refetch()} size="compact">
          {t(m.retry)}
        </Button>
      </div>
    );
  const sources = Array.isArray(view.sources) ? view.sources : [];
  const warning = view.state === "near_limit" || view.state === "exhausted";
  const paused = sources.filter((source) => source.paused).length;
  const safeLimit =
    Number.isFinite(view.limit) && view.limit > 0 ? view.limit : 0;
  const safeUsed = Number.isFinite(view.used) && view.used > 0 ? view.used : 0;
  const safeRemaining =
    Number.isFinite(view.remaining) && view.remaining > 0 ? view.remaining : 0;
  const progressPct =
    safeLimit > 0
      ? Math.min(100, Math.max(0, (100 * safeUsed) / safeLimit))
      : 0;
  const label =
    view.state === "unlimited"
      ? t(m.unlimited)
      : t(view.unit === "tokens" ? m.progress : m.duration, {
          used: format(safeUsed),
          limit: format(safeLimit),
          left: format(safeRemaining),
        });
  return (
    <details
      className="min-w-0 rounded-lg border border-border/80 bg-card text-xs leading-5 text-foreground"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary
        className="cursor-pointer rounded-lg px-3 py-2 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        data-voice-readonly=""
      >
        <span className="font-medium">{t(m.title)}</span>
        {view.state === "ended" ? (
          <span className="ms-2">{t(m.ended)}</span>
        ) : null}
        <span className="block break-words text-muted-foreground tabular-nums">
          {label}
        </span>
        {view.revision > 0 && view.state !== "ended" && safeLimit > 0 ? (
          <span
            role="progressbar"
            className="mt-1 block h-1.5 w-full overflow-hidden rounded-full bg-muted"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={safeLimit}
            aria-valuenow={Math.min(safeLimit, safeUsed)}
          >
            <span
              className={
                warning
                  ? "block h-full rounded-full bg-(--app-status-warning-text)"
                  : "block h-full rounded-full bg-primary"
              }
              style={{
                width: `${progressPct}%`,
              }}
            />
          </span>
        ) : null}
        {warning ? (
          <span
            role="status"
            className="mt-1 block text-(--app-status-warning-text)"
          >
            {t(view.state === "near_limit" ? m.warning : m.exhausted)}
          </span>
        ) : null}
        {paused > 0 ? (
          <span className="block">{t(m.waiting, { count: paused })}</span>
        ) : null}
      </summary>
      <div className="flex min-w-0 flex-col gap-2 border-t border-border/60 px-3 py-2">
        <p className="text-muted-foreground">{t(m.rule)}</p>
        <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto">
          {sources.map((s) => (
            <li
              className="border-b border-border/50 pb-1 last:border-0"
              key={s.task_id}
            >
              <div className="flex flex-wrap justify-between gap-x-2">
                <span>
                  {t(s.task_id === view.root_task_id ? m.root : m.child, {
                    number: s.number,
                  })}
                </span>
                <span className="break-words tabular-nums">
                  {t(m.measured, {
                    tokens: format(s.tokens),
                    seconds: format(s.elapsed_ms / 1000),
                  })}
                </span>
              </div>
              {s.paused ? <p>{t(m.paused)}</p> : null}
              {s.in_flight > 0 ? (
                <p className="text-muted-foreground">
                  {t(m.inFlight, { count: s.in_flight })}
                </p>
              ) : null}
              {s.estimated_tokens > 0 ? (
                <p className="text-muted-foreground">
                  {t(m.estimate, { tokens: format(s.estimated_tokens) })}
                </p>
              ) : null}
              {s.unmetered > 0 ? (
                <p className="text-(--app-status-warning-text)">
                  {t(m.missing, { count: s.unmetered })}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
        {view.state !== "ended" ? (
          <>
            <p className="text-muted-foreground">{t(m.boundary)}</p>
            <BudgetEditor
              key={view.revision}
              taskId={taskId}
              tenantId={tenantId}
              view={view}
            />
          </>
        ) : null}
      </div>
    </details>
  );
}

function BudgetEditor({ view, tenantId, taskId }: Props & { view: Budget }) {
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  const { t, language } = useTranslation();
  const [unit, setUnit] = useState(view.unit);
  const [text, setText] = useState("");
  const [included, setIncluded] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const amount = Number(text);
  const initial = view.revision === 0;
  const total = amount + view.limit;
  const valid =
    /^[0-9]+$/.test(text) && amount > 0 && total <= 1_000_000_000_000;
  const resume = view.state === "exhausted";
  const short = resume && total <= view.used;
  const prefix = ["teamhub", tenantId, "task-budget"];
  const change = useMutation({
    mutationFn: (body: Change) =>
      teamHubData(
        client.api.PUT("/v0/tasks/{taskId}/budget", {
          params: { path: { taskId: view.root_task_id } },
          body,
        }),
      ),
    onSuccess: async (updated) => {
      const sources = Array.isArray(updated.sources) ? updated.sources : [];
      const affected = new Set(sources.map((source) => source.task_id));
      await cache.cancelQueries({
        queryKey: prefix,
        predicate: ({ queryKey }) => affected.has(String(queryKey[3])),
      });
      for (const source of sources) {
        cache.setQueryData([...prefix, source.task_id], updated);
      }
      void cache.invalidateQueries({
        queryKey: ["teamhub", tenantId, "work-items"],
      });
    },
    onError: () =>
      void cache.invalidateQueries({ queryKey: [...prefix, taskId] }),
  });
  const submit = (ended: boolean) => {
    if (change.isPending || (!ended && (!valid || short))) return;
    change.mutate({
      ...(initial && included.length
        ? {
            include_task_ids: included.filter((id) =>
              view.candidates?.some((candidate) => candidate.task_id === id),
            ),
          }
        : {}),
      expected_revision: view.revision,
      unit,
      limit: ended ? view.limit : total,
      ended,
    });
  };
  return (
    <div className="flex flex-col gap-2">
      {confirm ? (
        <>
          <p>{t(m.confirm)}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              data-voice-risk="never"
              loading={change.isPending}
              onClick={() => submit(true)}
              tone="danger"
            >
              {t(m.stop)}
            </Button>
            <Button
              disabled={change.isPending}
              onClick={() => setConfirm(false)}
            >
              {t(m.cancel)}
            </Button>
          </div>
        </>
      ) : (
        <form
          className="flex min-w-0 flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit(false);
          }}
        >
          {initial && view.candidates?.length ? (
            <fieldset className="min-w-0">
              <legend className="font-medium">{t(m.share)}</legend>
              <p className="text-muted-foreground">{t(m.permanent)}</p>
              {view.candidates.map((candidate) => (
                <label
                  key={candidate.task_id}
                  className="flex min-h-8 items-center gap-2"
                >
                  <input
                    type="checkbox"
                    disabled={change.isPending}
                    checked={included.includes(candidate.task_id)}
                    onChange={() =>
                      setIncluded((ids) =>
                        ids.includes(candidate.task_id)
                          ? ids.filter((id) => id !== candidate.task_id)
                          : [...ids, candidate.task_id],
                      )
                    }
                  />
                  <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                    {candidate.title}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
          {initial ? (
            <div className="flex flex-wrap gap-1">
              {(["tokens", "seconds"] as const).map((value) => (
                <Button
                  key={value}
                  aria-pressed={unit === value}
                  size="compact"
                  disabled={change.isPending}
                  tone={unit === value ? "subtle" : "ghost"}
                  onClick={() => setUnit(value)}
                >
                  {t(value === "tokens" ? m.tokens : m.seconds)}
                </Button>
              ))}
            </div>
          ) : null}
          <label className="flex min-w-0 flex-wrap items-center gap-2">
            <span>{t(initial ? m.total : m.extra)}</span>
            <input
              className="h-8 w-24 min-w-0 flex-1 rounded-md border border-border bg-background px-2 tabular-nums focus-visible:ring-2 focus-visible:ring-ring"
              inputMode="numeric"
              autoComplete="off"
              maxLength={13}
              value={text}
              disabled={change.isPending}
              onChange={(e) => setText(e.target.value)}
              required
              aria-invalid={!!text && (!valid || short)}
            />
            <span>{t(unit === "tokens" ? m.tokens : m.seconds)}</span>
          </label>
          {text && !valid ? (
            <p role="alert">{t(m.invalid)}</p>
          ) : short ? (
            <p>
              {t(m.short, {
                amount: (view.used - view.limit + 1).toLocaleString(
                  formatLocale(language),
                ),
              })}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              tone="primary"
              data-voice-risk="never"
              disabled={!valid || short}
              loading={change.isPending}
            >
              {t(initial ? m.set : resume ? m.resume : m.add)}
            </Button>
            {!initial ? (
              <Button
                tone="ghost"
                disabled={change.isPending}
                data-voice-risk="never"
                onClick={() => setConfirm(true)}
              >
                {t(m.end)}
              </Button>
            ) : null}
          </div>
        </form>
      )}
      {change.isError ? (
        <p role="alert" className="text-destructive">
          {change.error instanceof Error
            ? change.error.message
            : t(m.saveFailed)}
        </p>
      ) : null}
    </div>
  );
}
