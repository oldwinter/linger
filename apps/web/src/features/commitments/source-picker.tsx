import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useMeetings } from "@/features/memory/memory-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages as c } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";
import { commitmentMessages as m } from "./commitments.messages";
import {
  draft,
  isFollowUp,
  sourceKey,
  type Commitment,
  type Excerpt,
} from "./ledger";
import { chatSources, preview, readSource, type Source } from "./sources";

const limit = 32;

function SourceList({
  sources,
  open,
}: {
  sources: Source[];
  open: (source: Source) => void;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const filtered = sources.filter((s) =>
    s.label.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <div className="space-y-2">
      <input
        type="search"
        aria-label={t(c.search)}
        placeholder={t(c.search)}
        className="ui-field-control w-full"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <div className="max-h-64 divide-y divide-border overflow-y-auto">
        {filtered.length === 0 && (
          <p className="py-4 text-muted-foreground">{t(m.noSources)}</p>
        )}
        {filtered.map((s) => (
          <button
            type="button"
            key={s.target.kind === "chat" ? s.target.roomId : s.target.entry.id}
            className="block w-full rounded-md p-2 text-left break-words hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => open(s)}
          >
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function MeetingList({
  tenantId,
  open,
}: {
  tenantId: string;
  open: (source: Source) => void;
}) {
  const { language, t } = useTranslation();
  const meetings = useMeetings(tenantId);
  if (meetings.isPending) return <p role="status">{t(c.loading)}</p>;
  if (meetings.isError)
    return (
      <p role="alert">
        {meetings.error instanceof TeamHubError
          ? meetings.error.message
          : t(m.readFailed)}{" "}
        <Button size="compact" onClick={() => void meetings.refetch()}>
          {t(c.retry)}
        </Button>
      </p>
    );
  return (
    <SourceList
      open={open}
      sources={meetings.data
        .filter((e) => e.meeting?.transcript_version_id)
        .map((entry) => ({
          label: t(m.origin, {
            speaker: entry.meeting?.title || entry.title || t(m.meetings),
            time: formatDateTime(
              entry.meeting?.started_at,
              undefined,
              formatLocale(language),
            ),
          }),
          target: { kind: "meeting", entry },
        }))}
    />
  );
}

interface SelectionProps {
  actorId: string;
  tenantId: string;
  replyTo?: Commitment;
  selected: Excerpt[];
  setSelected: (selected: Excerpt[]) => void;
}

function Lines({
  source,
  actorId,
  tenantId,
  replyTo,
  selected,
  setSelected,
}: SelectionProps & { source: Source }) {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const [page, setPage] = useState(0);
  const result = useInfiniteQuery({
    queryKey: [
      "teamhub",
      tenantId,
      "commitment-source",
      actorId,
      source.target.kind,
      source.target.kind === "chat"
        ? source.target.roomId
        : source.target.entry.meeting?.transcript_version_id,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) =>
      readSource(client, tenantId, source, signal, pageParam),
    getNextPageParam: (p) => p.next,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
  });
  if (result.isPending) return <p role="status">{t(c.loading)}</p>;
  if (result.isError)
    return (
      <p role="alert">
        {result.error instanceof TeamHubError
          ? result.error.message
          : t(m.readFailed)}{" "}
        <Button size="compact" onClick={() => void result.refetch()}>
          {t(c.retry)}
        </Button>
      </p>
    );
  const items = result.data.pages
    .flatMap((p) => p.items)
    .filter((e) => !replyTo || isFollowUp(replyTo, e, actorId));
  const lines = items.slice(page * 16, (page + 1) * 16);
  const keys = new Set(selected.map(sourceKey));
  const available = lines.filter((e) => !keys.has(sourceKey(e)));
  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        {!replyTo && (
          <Button
            size="compact"
            disabled={!available.length || selected.length >= limit}
            onClick={() =>
              setSelected([...selected, ...available].slice(0, limit))
            }
          >
            {t(m.selectPage)}
          </Button>
        )}
        {page > 0 && (
          <Button size="compact" onClick={() => setPage(page - 1)}>
            {t(m.previous)}
          </Button>
        )}
        {items.length > 16 && (
          <span className="px-2 text-xs">
            {t(m.page, { page: String(page + 1) })}
          </span>
        )}
        {items.length > (page + 1) * 16 ? (
          <Button size="compact" onClick={() => setPage(page + 1)}>
            {t(m.next)}
          </Button>
        ) : (
          result.hasNextPage && (
            <Button
              loading={result.isFetchingNextPage}
              size="compact"
              onClick={() => void result.fetchNextPage()}
            >
              {t(m.more)}
            </Button>
          )
        )}
      </div>
      <div
        key={page}
        className="max-h-64 divide-y divide-border overflow-y-auto"
      >
        {lines.length === 0 && (
          <p className="py-4 text-muted-foreground">
            {t(replyTo ? m.noReply : m.noLines)}
          </p>
        )}
        {lines.map((line) => {
          const key = sourceKey(line);
          const checked = keys.has(key);
          return (
            <label
              key={key}
              aria-label={t(m.record, {
                owner: line.speaker || t(m.unknown),
                action: line.text,
              })}
              className="flex cursor-pointer items-start gap-3 rounded-md p-2 hover:bg-accent has-checked:bg-app-selected"
            >
              <input
                type={replyTo ? "radio" : "checkbox"}
                name="excerpt"
                className="mt-1 shrink-0"
                checked={checked}
                disabled={!replyTo && !checked && selected.length >= limit}
                onChange={() =>
                  setSelected(
                    replyTo
                      ? [line]
                      : checked
                        ? selected.filter((s) => sourceKey(s) !== key)
                        : [...selected, line],
                  )
                }
              />
              <span className="min-w-0 break-words">
                <span className="block text-xs text-muted-foreground">
                  {t(m.origin, {
                    speaker: line.speaker || t(m.unknown),
                    time: formatDateTime(
                      line.at,
                      undefined,
                      formatLocale(language),
                    ),
                  })}
                </span>
                <span className="whitespace-pre-wrap">{line.text}</span>
              </span>
            </label>
          );
        })}
      </div>
    </>
  );
}

export function SourcePicker({
  tenantId,
  actorId,
  rooms,
  replyTo,
  onReply,
  onDrafts,
  onCancel,
}: {
  tenantId: string;
  actorId: string;
  rooms: TeamHubRoomListItem[];
  replyTo?: Commitment;
  onReply: (reply: Excerpt) => void;
  onDrafts: (rows: Commitment[]) => void;
  onCancel: () => void;
}) {
  const { client } = useTeamHubRuntime();
  const { t } = useTranslation();
  const [meeting, setMeeting] = useState(false);
  const [source, setSource] = useState<Source>();
  const [selected, setSelected] = useState<Excerpt[]>([]);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const first = selected[0];
  const long = selected.some((s) => Array.from(s.text).length > 3000);
  async function scan() {
    if (controller.current || !selected.length) return;
    const job = new AbortController();
    controller.current = job;
    setFeedback("");
    setBusy(true);
    try {
      const drafts = await preview(
        client,
        tenantId,
        actorId,
        selected,
        job.signal,
      );
      if (job.signal.aborted) return;
      if (!drafts.length) setFeedback(t(m.none));
      else onDrafts(drafts);
    } catch (error) {
      if (!job.signal.aborted)
        setFeedback(
          error instanceof TeamHubError ? error.message : t(m.scanFailed),
        );
    } finally {
      if (controller.current === job) {
        controller.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          size="compact"
          onClick={() => {
            controller.current?.abort();
            onCancel();
          }}
        >
          {t(c.back)}
        </Button>
        {busy ? (
          <Button size="compact" onClick={() => controller.current?.abort()}>
            {t(c.cancel)}
          </Button>
        ) : replyTo ? (
          <Button
            size="compact"
            tone="primary"
            disabled={!first}
            onClick={() => first && onReply(first)}
          >
            {t(m.link)}
          </Button>
        ) : (
          <div className="flex flex-wrap gap-1">
            <Button
              size="compact"
              disabled={selected.length !== 1}
              onClick={() => first && onDrafts([draft(first, actorId)])}
            >
              {t(m.manual)}
            </Button>
            <Button
              size="compact"
              tone="primary"
              disabled={!first || long}
              onClick={() => void scan()}
            >
              {t(m.scan, { count: String(selected.length) })}
            </Button>
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {t(replyTo ? m.replyHint : m.selection)}
      </p>
      {busy && <p role="status">{t(m.scanning)}</p>}
      {feedback && <p role="alert">{feedback}</p>}
      <fieldset
        className="min-w-0 space-y-3"
        disabled={busy}
        onChange={() => setFeedback("")}
      >
        {first && (
          <details className="rounded-lg bg-muted/50 p-2 text-xs">
            <summary className="cursor-pointer">
              {t(m.count, { count: String(selected.length) })}
            </summary>
            <div className="max-h-36 overflow-y-auto">
              {selected.map((item) => (
                <div
                  key={sourceKey(item)}
                  className="flex items-center justify-between gap-2 py-1"
                >
                  <span className="min-w-0 break-words">
                    <strong>{item.label}</strong> {item.text}
                  </span>
                  <Button
                    data-voice-risk="never"
                    size="compact"
                    tone="ghost"
                    onClick={() =>
                      setSelected(selected.filter((s) => s !== item))
                    }
                  >
                    {t(c.remove)}
                  </Button>
                </div>
              ))}
            </div>
            <Button
              data-voice-risk="never"
              size="compact"
              onClick={() => setSelected([])}
            >
              {t(m.clear)}
            </Button>
          </details>
        )}
        {long && !replyTo && <p role="status">{t(m.tooLong)}</p>}
        {source ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="break-words">{source.label}</strong>
              <Button
                size="compact"
                tone="ghost"
                onClick={() => setSource(undefined)}
              >
                {t(m.otherSource)}
              </Button>
            </div>
            <Lines
              actorId={actorId}
              tenantId={tenantId}
              source={source}
              selected={selected}
              setSelected={setSelected}
              replyTo={replyTo}
            />
          </>
        ) : (
          <>
            {!replyTo && (
              <div className="flex gap-1">
                <Button
                  size="compact"
                  tone={meeting ? "ghost" : "subtle"}
                  aria-pressed={!meeting}
                  onClick={() => setMeeting(false)}
                >
                  {t(m.chats)}
                </Button>
                <Button
                  size="compact"
                  tone={meeting ? "subtle" : "ghost"}
                  aria-pressed={meeting}
                  onClick={() => setMeeting(true)}
                >
                  {t(m.meetings)}
                </Button>
              </div>
            )}
            {meeting ? (
              <MeetingList tenantId={tenantId} open={setSource} />
            ) : (
              <SourceList
                open={setSource}
                sources={chatSources(rooms, tenantId)}
              />
            )}
          </>
        )}
      </fieldset>
    </div>
  );
}
