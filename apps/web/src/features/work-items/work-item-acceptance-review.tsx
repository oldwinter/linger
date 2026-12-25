import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { teamHubIdentityQueryOptions } from "@/features/rooms/bootstrap-queries";
import {
  idempotencyHeader,
  teamHubData,
  teamHubDone,
} from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { commonMessages as common } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import { needsYouInboxQueryKey } from "../rooms/action-center/needs-you-query-key";
import { documentDetailPath } from "../rooms/files/document-detail-routes";
import { useWorkItemClipboardCopy } from "./use-work-item-copy";
import { acceptanceMessages as m } from "./work-item-acceptance.messages";
import { workItemStoryPath } from "./work-item-story";
import { workItemsMessages } from "./work-items.messages";

type Review = components["schemas"]["WorkItemAcceptance"];
type Evidence = components["schemas"]["AcceptanceEvidence"];
type Row = components["schemas"]["AcceptanceRow"];
type Change = components["schemas"]["AcceptanceChange"];
type Action = Change["action"];
interface Draft {
  action: Action;
  row?: Row;
  value: string;
}

const endpoint = "/v0/work-items/{workItemId}/acceptance";
const actions = "flex flex-wrap items-center gap-1.5";
const field =
  "min-w-0 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground focus-visible:outline-ring";

function errorMessage(error: unknown, t: Translate) {
  if (error instanceof TeamHubError) {
    if (error.status === 403) return t(m.denied);
    if (error.code === "WORK_ITEM_HAS_OPEN_WORK") return t(m.blocked);
    if (error.code === "WORK_ITEM_CONFLICT") return t(m.changed);
  }
  return error instanceof Error
    ? error.message
    : t(workItemsMessages.updateFailed);
}

export default function AcceptanceReview({ item }: { item: TeamHubWorkItem }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const account = identity.data?.account.id;
  const query = useQuery({
    queryKey: [
      "teamhub",
      item.tenant_id,
      "work-items",
      "acceptance",
      account,
      item.id,
    ],
    enabled: Boolean(account),
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(endpoint, {
          params: { path: { workItemId: item.id } },
          signal,
        }),
      ),
  });
  const error = identity.error ?? query.error;
  if (error) {
    return (
      <div role="alert" className={actions}>
        {errorMessage(error, t)}
        <Button
          onClick={() =>
            void (identity.error ? identity.refetch() : query.refetch())
          }
          size="compact"
        >
          {t(common.retry)}
        </Button>
      </div>
    );
  }
  if (!query.data) return <p role="status">{t(common.loading)}</p>;
  const review = query.data;
  return (
    <Checklist
      item={item}
      key={JSON.stringify([
        account,
        item.id,
        review.revision,
        review.item_version,
        review.agent_id,
      ])}
      review={review}
      refresh={() => void query.refetch()}
      fetching={query.isFetching}
    />
  );
}

function Checklist({
  item,
  review,
  refresh,
  fetching,
}: {
  item: TeamHubWorkItem;
  review: Review;
  refresh: () => void;
  fetching: boolean;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  const clipboard = useWorkItemClipboardCopy();
  const [draft, setDraft] = useState<Draft>();
  const submission = useRef<{ body: Change; key: string } | null>(null);
  const inFlight = useRef(false);
  const { rows, evidence, history } = review;
  const tenant = item.tenant_id;
  const editable = item.state !== "resolved" && !item.archived_at;
  const missing = rows.filter((row) => row.status === "missing");
  const passed = rows.filter(
    (row) =>
      row.status === "passed" &&
      evidence.some((e) => e.key === row.evidence_key),
  ).length;
  const mutation = useMutation({
    mutationFn: ({ body, key }: { body: Change; key: string }) =>
      teamHubDone(
        client.api.POST(endpoint, {
          body,
          params: {
            path: { workItemId: item.id },
            header: idempotencyHeader(key),
          },
        }),
      ),
    onSuccess: async (_, { body }) => {
      const affectsItem = body.action === "accept" || body.action === "rework";
      const keys = affectsItem
        ? [
            ["teamhub", tenant, "work-items"],
            needsYouInboxQueryKey(tenant),
            ["personal-pulse", "goals", tenant],
            ["personal-pulse", "moments", tenant],
          ]
        : [["teamhub", tenant, "work-items", "acceptance"]];
      await Promise.all(
        keys.map((queryKey) => cache.invalidateQueries({ queryKey })),
      );
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });

  function begin(action: Action, row?: Row) {
    mutation.reset();
    setDraft({
      action,
      row,
      value:
        action === "edit"
          ? (row?.label ?? "")
          : action === "missing"
            ? (row?.note ?? "")
            : "",
    });
  }
  function cancel() {
    setDraft(undefined);
    mutation.reset();
  }
  function submit() {
    if (!draft || inFlight.current || !editable || fetching) return;
    const { action, row, value } = draft;
    const body: Change = {
      action,
      revision: review.revision,
      item_version: review.item_version,
      row_id: row?.id,
      text: ["add", "edit", "missing"].includes(action)
        ? value.trim()
        : undefined,
      evidence_key: action === "bind" ? value : undefined,
      agent_id: action === "rework" ? review.agent_id : undefined,
      confirmed:
        ["accept", "rework", "pass", "remove"].includes(action) || undefined,
    };
    if (JSON.stringify(submission.current?.body) !== JSON.stringify(body)) {
      submission.current = { body, key: createTeamHubIdempotencyKey() };
    }
    if (submission.current) {
      inFlight.current = true;
      mutation.mutate(submission.current);
    }
  }

  const editor =
    draft && editable ? (
      <Editor
        draft={draft}
        review={review}
        tenant={tenant}
        onChange={(value) => setDraft({ ...draft, value })}
        onCancel={cancel}
        onSubmit={submit}
        busy={mutation.isPending}
        fetching={fetching}
        error={mutation.error}
      />
    ) : null;
  return (
    <div className="mt-1.5 flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3 leading-5">
      {rows.length === 0 ? (
        <p className="text-muted-foreground">
          {t(editable ? m.intro : m.empty)}
        </p>
      ) : null}
      <div className={actions}>
        {rows.length > 0 ? (
          <>
            <span className="mr-auto font-medium tabular-nums" role="status">
              {t(m.progress, { passed, total: rows.length })}
            </span>
            <Button
              size="compact"
              tone="ghost"
              onClick={() =>
                clipboard.copy(rows.map((row) => `- ${row.label}`).join("\n"))
              }
            >
              {t(m.copy)}
            </Button>
            {clipboard.state !== "idle" ? (
              <span role="status">
                {t(
                  clipboard.state === "copied"
                    ? common.copied
                    : workItemsMessages.copyFailed,
                )}
              </span>
            ) : null}
          </>
        ) : null}
        <Button
          size="compact"
          tone="ghost"
          loading={fetching}
          disabled={mutation.isPending}
          onClick={() => {
            mutation.reset();
            refresh();
          }}
        >
          {t(m.refresh)}
        </Button>
      </div>
      {rows.map((row) => {
        const source = evidence.find((e) => e.key === row.evidence_key);
        return (
          <section
            key={row.id}
            aria-label={row.label}
            className="flex min-w-0 flex-col gap-1.5 border-t border-border pt-2"
          >
            <div className="flex items-start justify-between gap-2">
              <h4 className="min-w-0 text-sm font-medium">{row.label}</h4>
              <span
                className={
                  row.status === "missing"
                    ? "shrink-0 font-medium text-(--app-status-danger-text)"
                    : row.status === "passed"
                      ? "shrink-0 font-semibold text-foreground"
                      : "shrink-0 text-muted-foreground"
                }
              >
                {t(m[row.status])}
              </span>
            </div>
            {row.note ? (
              <p className="whitespace-pre-wrap text-muted-foreground">
                {row.note}
              </p>
            ) : null}
            {source ? (
              <details>
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                  {t(m.openEvidence)} · {sourceLabel(source, t)}
                </summary>
                <EvidencePreview source={source} tenant={tenant} />
              </details>
            ) : row.evidence_key ? (
              <p role="alert" className="text-(--app-status-danger-text)">
                {t(m.unavailable)}
              </p>
            ) : null}
            {row.rework_id ? (
              <Link
                className="underline underline-offset-2"
                to={workItemStoryPath(tenant, row.rework_id)}
              >
                {t(m.openRework)}
              </Link>
            ) : null}
            {editable && !draft ? (
              <div className={actions}>
                <Button
                  aria-label={t(
                    row.evidence_key
                      ? a11y.replaceEvidenceTarget
                      : a11y.bindEvidenceTarget,
                    { row: row.label },
                  )}
                  size="compact"
                  onClick={() => begin("bind", row)}
                >
                  {t(row.evidence_key ? m.replace : m.bind)}
                </Button>
                {row.status !== "passed" ? (
                  <Button
                    aria-label={t(a11y.passRowTarget, { row: row.label })}
                    size="compact"
                    disabled={!source}
                    onClick={() => begin("pass", row)}
                  >
                    {t(m.pass)}
                  </Button>
                ) : null}
                <Button
                  aria-label={t(a11y.missingRowTarget, { row: row.label })}
                  size="compact"
                  tone="ghost"
                  onClick={() => begin("missing", row)}
                >
                  {t(m.missing)}
                </Button>
                <Button
                  aria-label={t(a11y.editRowTarget, { row: row.label })}
                  size="compact"
                  tone="ghost"
                  onClick={() => begin("edit", row)}
                >
                  {t(common.edit)}
                </Button>
                {rows.length > 1 && !review.open_rework ? (
                  <Button
                    aria-label={t(a11y.removeRowTarget, { row: row.label })}
                    data-voice-risk="never"
                    size="compact"
                    tone="ghost"
                    onClick={() => begin("remove", row)}
                  >
                    {t(common.remove)}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {draft?.row?.id === row.id ? editor : null}
          </section>
        );
      })}
      {editable && review.open_rework ? (
        <p className="text-muted-foreground">{t(m.waiting)}</p>
      ) : null}
      {editable && missing.length > 0 && !review.agent_id ? (
        <p className="text-muted-foreground">{t(m.noAgent)}</p>
      ) : null}
      {editable && !draft ? (
        <div className={actions}>
          {rows.length < 30 ? (
            <Button size="compact" onClick={() => begin("add")}>
              {t(m.add)}
            </Button>
          ) : null}
          {missing.length > 0 ? (
            <Button
              size="compact"
              disabled={!review.agent_id || review.open_rework}
              onClick={() => begin("rework")}
            >
              {t(m.rework)}
            </Button>
          ) : null}
          {rows.length > 0 ? (
            <Button
              data-voice-risk="confirm"
              size="compact"
              tone="primary"
              disabled={passed !== rows.length || review.open_rework}
              onClick={() => begin("accept")}
            >
              {t(m.accept)}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!draft?.row ? editor : null}
      {history.length > 0 ? <History review={review} tenant={tenant} /> : null}
    </div>
  );
}

function sourceLabel(source: Evidence, t: Translate, preview = true) {
  return t(m.source, {
    number: source.item_number,
    kind: t(m[source.kind]),
    label:
      preview && source.kind === "comment"
        ? `${source.label} · ${sliceUnicodeCodePoints(source.detail ?? "", 60)}`
        : source.label,
  });
}

function EvidencePreview({
  source,
  tenant,
}: {
  source: Evidence;
  tenant: string;
}) {
  const t = useT();
  return (
    <div className="mt-1 rounded-md bg-muted/50 p-2">
      <p className="font-medium">{sourceLabel(source, t, false)}</p>
      {source.detail ? (
        <p className="max-h-44 overflow-auto whitespace-pre-wrap">
          {source.detail}
        </p>
      ) : null}
      {source.reference && source.kind === "document" ? (
        <Link
          className="underline"
          to={documentDetailPath({
            documentId: source.reference,
            tenantId: tenant,
          })}
        >
          {t(m.openDocument)}
        </Link>
      ) : source.reference ? (
        <code className="whitespace-pre-wrap">{source.reference}</code>
      ) : null}
    </div>
  );
}

function Editor({
  draft,
  review,
  tenant,
  onChange,
  onCancel,
  onSubmit,
  busy,
  fetching,
  error,
}: {
  draft: Draft;
  review: Review;
  tenant: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  busy: boolean;
  fetching: boolean;
  error: unknown;
}) {
  const t = useT();
  const { action, row, value } = draft;
  const editing = action === "add" || action === "edit" || action === "missing";
  const source = review.evidence.find(
    (e) => e.key === (action === "bind" ? value : row?.evidence_key),
  );
  const options = review.evidence.filter((e) => e.key !== row?.evidence_key);
  const confirm = {
    accept: m.confirmAccept,
    pass: m.confirmPass,
    rework: m.confirmRework,
    bind: m.bind,
    remove: common.remove,
    edit: common.save,
    add: common.save,
    missing: common.save,
  };
  return (
    <form
      className="grid min-w-0 gap-2 rounded-md bg-muted/40 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      onKeyDownCapture={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          event.preventDefault();
          if (!busy) onCancel();
        }
      }}
    >
      {action === "edit" ? <p>{t(m.editHint)}</p> : null}
      {editing ? (
        <label className="grid min-w-0 gap-1">
          {t(action === "missing" ? m.note : m.label)}
          <input
            className={field}
            disabled={busy}
            maxLength={action === "missing" ? 500 : 200}
            onChange={(e) => onChange(e.target.value)}
            required
            value={value}
          />
        </label>
      ) : null}
      {action === "bind" ? (
        options.length ? (
          <fieldset className="min-w-0">
            <legend className="mb-1 font-medium">{t(m.choose)}</legend>
            <div className="max-h-44 space-y-1 overflow-auto">
              {options.map((e) => (
                <label
                  key={e.key}
                  className="flex cursor-pointer items-start gap-2 rounded-md border border-border bg-card p-2 hover:bg-accent has-checked:border-primary"
                >
                  <input
                    type="radio"
                    name="evidence"
                    className="mt-1 shrink-0 accent-primary"
                    checked={e.key === value}
                    disabled={busy}
                    required
                    value={e.key}
                    onChange={() => onChange(e.key)}
                  />
                  <span className="min-w-0">{sourceLabel(e, t)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : (
          <p>{t(m.noEvidence)}</p>
        )
      ) : null}
      {action === "pass" ? <p>{t(m.passQuestion)}</p> : null}
      {(action === "pass" || action === "bind") && source ? (
        <EvidencePreview source={source} tenant={tenant} />
      ) : null}
      {action === "accept" ? <p>{t(m.reviewAccept)}</p> : null}
      {action === "remove" ? <p>{t(m.removeQuestion)}</p> : null}
      {action === "rework" ? (
        <>
          <p>{t(m.reviewRework, { agent: review.agent_name ?? "" })}</p>
          <ul className="list-disc pl-4">
            {review.rows
              .filter((r) => r.status === "missing")
              .map((r) => (
                <li key={r.id}>
                  <strong>{r.label}</strong>
                  <p>{r.note}</p>
                </li>
              ))}
          </ul>
        </>
      ) : null}
      {error ? (
        <p role="alert" className="text-(--app-status-danger-text)">
          {errorMessage(error, t)}
        </p>
      ) : null}
      <div className={actions}>
        <Button
          type="submit"
          size="compact"
          tone={action === "remove" ? "danger" : "primary"}
          data-voice-risk="never"
          loading={busy}
          disabled={
            fetching ||
            (editing && !value.trim()) ||
            ((action === "pass" || action === "bind") && !source)
          }
        >
          {t(confirm[action])}
        </Button>
        <Button size="compact" disabled={busy} onClick={onCancel}>
          {t(common.cancel)}
        </Button>
      </div>
    </form>
  );
}

function History({ review, tenant }: { review: Review; tenant: string }) {
  const { t, language } = useTranslation();
  const formatter = new Intl.DateTimeFormat(formatLocale(language), {
    dateStyle: "short",
    timeStyle: "short",
  });
  const events = {
    accept: m.accepted,
    pass: m.passed,
    add: m.added,
    remove: m.removed,
    edit: m.edited,
    missing: m.missing,
    rework: m.requested,
    bind: m.linked,
  };
  return (
    <details className="border-t border-border pt-2">
      <summary className="cursor-pointer font-medium text-muted-foreground">
        {t(m.history)}
      </summary>
      <ol className="mt-1 max-h-60 divide-y divide-border overflow-auto">
        {[...review.history].reverse().map(({ row, action, at }, i) => {
          const source = review.evidence.find(
            (e) => e.key === row.evidence_key,
          );
          return (
            <li key={`${at}-${row.id}-${i}`} className="py-1">
              <p>
                <time className="text-muted-foreground" dateTime={at}>
                  {formatter.format(new Date(at))}
                </time>{" "}
                · {t(events[action])} · {row.label}
              </p>
              {row.note ? <p>{row.note}</p> : null}
              {source ? (
                <p className="text-muted-foreground">
                  {sourceLabel(source, t)}
                </p>
              ) : null}
              {action === "rework" && row.rework_id ? (
                <Link
                  className="underline"
                  to={workItemStoryPath(tenant, row.rework_id)}
                >
                  {t(m.openRework)}
                </Link>
              ) : null}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
