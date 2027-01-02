import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cancel01Icon, HeadphonesIcon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { isPlainRecord, safeString } from "@/lib/payload-records";
import {
  normalizeBriefing,
  normalizePinnedBriefingResponse,
} from "./pinned-widget-normalize";
import {
  createPinnedWidget,
  deletePinnedWidget,
  pinnedWidgetsQueryKey,
  pinnedWidgetsQueryOptions,
  removePinnedWidgetFromCache,
  updatePinnedWidget,
  upsertPinnedWidgetInCache,
  type PinnedWidget,
} from "./pinned-widgets-api";
import { readBriefingMeasurements } from "./briefing-measurements";
import {
  closeTearOff,
  isBriefingSourceRoomEligible,
  type Briefing,
  type TearOffSource,
} from "./tear-off";
import {
  formatBriefingDuration,
  tearOffMessages as m,
} from "./tear-off.messages";

type Rooms = TeamHubRoomListItem[];
type Outline = components["schemas"]["PinnedBriefingResponse"];
type Card = PinnedWidget & { summary_json: { briefing: Briefing } };

async function renderBriefing(
  client: TeamHubClient,
  card: PinnedWidget,
  body: Omit<
    components["schemas"]["PinnedBriefingRequest"],
    "expected_updated_at"
  >,
  signal: AbortSignal,
) {
  return normalizePinnedBriefingResponse(
    await teamHubData(
      client.api.POST(
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/briefing",
        {
          params: { path: { tenantId: card.tenant_id, widgetId: card.id } },
          body: { expected_updated_at: card.updated_at, ...body },
          signal,
        },
      ),
    ),
  );
}

function Failure({ error, retry }: { error: unknown; retry?: () => void }) {
  const t = useT();
  const status = error instanceof TeamHubError ? error.status : 0;
  const code =
    error instanceof TeamHubError ? (error.code?.toUpperCase() ?? "") : "";
  const isWidgetLimit =
    status === 409 && code === "PINNED_WIDGET_LIMIT_REACHED";
  const isConflict = status === 409 && !isWidgetLimit;
  return (
    <div role="alert" className="space-y-2 rounded-xl bg-muted p-3">
      <p>
        {t(
          isWidgetLimit
            ? m.limitReached
            : isConflict
              ? m.conflict
              : status === 403 || status === 404
                ? m.unavailable
                : m.disconnected,
        )}
      </p>
      {retry ? (
        <Button size="compact" tone="secondary" onClick={retry}>
          {t(isConflict ? m.reload : commonMessages.retry)}
        </Button>
      ) : null}
    </div>
  );
}

export default function TearOffCard({
  isPopoutWindow: isPopoutWindowProp,
  source,
  rooms,
}: {
  isPopoutWindow?: boolean;
  source: TearOffSource;
  rooms: Rooms;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  const tenant = source.tenantId;
  const ref = useRef<HTMLElement>(null);
  const [mountedInPopout, setMountedInPopout] = useState(false);
  useLayoutEffect(() => {
    const doc = ref.current?.ownerDocument;
    setMountedInPopout(Boolean(doc && doc !== document));
  }, []);
  const isPopoutWindow = isPopoutWindowProp ?? mountedInPopout;
  const [offline, setOffline] = useState(!navigator.onLine);
  useEffect(() => {
    function update() {
      setOffline(!navigator.onLine);
    }
    window.addEventListener("offline", update);
    window.addEventListener("online", update);
    return () => {
      window.removeEventListener("offline", update);
      window.removeEventListener("online", update);
    };
  }, []);
  const settings = useMemo(
    () =>
      "text" in source
        ? readBriefingMeasurements(source.text, source.roomId)
        : undefined,
    [source],
  );
  const unsupported = settings === null;
  const create = useQuery({
    // Keep the original message out of the query cache.
    queryKey: [
      "tear-off",
      tenant,
      "messageId" in source ? source.messageId : null,
      settings,
    ],
    gcTime: 0,
    staleTime: Infinity,
    enabled: !!settings,
    retry: false,
    networkMode: "always",
    queryFn: async () => {
      if (!("messageId" in source) || !settings)
        throw new Error("Invalid source");
      const created = await createPinnedWidget(client, tenant, {
        source_room_id: source.roomId,
        source_message_id: source.messageId,
        title: t(m.title),
        html_fragment: "<div></div>",
        summary_json: { briefing: settings },
        size_preset: "wide",
      });
      await cache.cancelQueries({ queryKey: pinnedWidgetsQueryKey(tenant) });
      upsertPinnedWidgetInCache(cache, tenant, created);
      return created.id;
    },
  });
  const id = "widgetId" in source ? source.widgetId : create.data;
  const list = useQuery({
    ...pinnedWidgetsQueryOptions(client, tenant),
    enabled: !!id,
    refetchOnMount: "always",
    networkMode: "always",
    refetchInterval: () => {
      const ownerHidden = isPopoutWindow
        ? ref.current?.ownerDocument?.hidden
        : document.hidden;
      return ownerHidden ? false : 4_000;
    },
    refetchIntervalInBackground: isPopoutWindow,
  });
  const card = list.data?.items.find((item) => item.id === id);
  const title = safeString(card?.title).trim() || t(m.title);
  useEffect(() => {
    const doc = ref.current?.ownerDocument;
    if (doc && doc !== document) doc.title = title;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) closeTearOff();
    }
    doc?.addEventListener("keydown", onKey);
    return () => doc?.removeEventListener("keydown", onKey);
  }, [title]);
  let content: ReactNode = <p role="status">{t(m.loading)}</p>;
  if (unsupported) content = <p role="alert">{t(m.unsupported)}</p>;
  else if (offline) content = <p role="alert">{t(m.disconnected)}</p>;
  else if (create.isError)
    content = (
      <Failure error={create.error} retry={() => void create.refetch()} />
    );
  else if (id && list.isError)
    content = <Failure error={list.error} retry={() => void list.refetch()} />;
  else if (id && list.data && !card?.summary_json.briefing)
    content = <p role="alert">{t(m.unavailable)}</p>;
  else if (card?.summary_json.briefing)
    content = (
      <Editor
        card={{
          ...card,
          summary_json: { briefing: card.summary_json.briefing },
        }}
        rooms={rooms}
      />
    );
  return (
    <section
      ref={ref}
      data-testid="commute-card"
      aria-label={t(m.title)}
      className="flex h-full max-h-dvh flex-col overflow-y-auto bg-background text-sm text-foreground"
    >
      <header className="flex items-center gap-2 border-b border-border bg-card px-4 py-3">
        <span className="grid size-9 place-items-center rounded-xl bg-primary/10 text-primary">
          <Icon icon={HeadphonesIcon} size={20} />
        </span>
        <h1 className="min-w-0 flex-1 truncate text-base font-semibold">
          {title}
        </h1>
        <Button
          tone="ghost"
          size="compactIcon"
          aria-label={t(commonMessages.close)}
          data-voice-close
          onClick={closeTearOff}
        >
          <Icon icon={Cancel01Icon} size={17} />
        </Button>
      </header>
      <div className="flex flex-col gap-3 p-3">{content}</div>
    </section>
  );
}

function DurationDial({
  seconds,
  length,
  onChange,
}: {
  seconds: number;
  length: string;
  onChange: (next: number) => void;
}) {
  const t = useT();
  const ratio = (seconds - 15) / 285;
  function move(e: PointerEvent<HTMLLabelElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - box.left - box.width / 2;
    const y = e.clientY - box.top - box.height / 2;
    if (Math.hypot(x, y) < box.width / 4) return;
    const angle = (Math.atan2(x, -y) * 180) / Math.PI;
    if (Math.abs(angle) <= 150)
      onChange(
        Math.round(15 + 285 * Math.max(0, Math.min(1, (angle + 135) / 270))),
      );
  }
  return (
    <label
      className="relative grid size-24 shrink-0 touch-none cursor-pointer place-items-center rounded-full focus-within:ring-2 focus-within:ring-primary"
      onPointerDown={(e) => {
        if (
          !e.isPrimary ||
          e.button !== 0 ||
          e.currentTarget.querySelector("input")?.matches(":disabled")
        )
          return;
        e.currentTarget.setPointerCapture(e.pointerId);
        move(e);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e);
      }}
    >
      <svg
        viewBox="0 0 100 100"
        className="pointer-events-none absolute inset-0 size-full"
        aria-hidden="true"
      >
        <g
          transform="rotate(135 50 50)"
          fill="none"
          strokeWidth="6"
          strokeLinecap="round"
        >
          <circle
            cx="50"
            cy="50"
            r="44"
            pathLength="360"
            stroke="currentColor"
            className="text-muted"
            strokeDasharray="270 360"
          />
          <circle
            cx="50"
            cy="50"
            r="44"
            pathLength="360"
            stroke="currentColor"
            className="text-primary"
            strokeDasharray={String(ratio * 270) + " 360"}
          />
          <circle
            cx="94"
            cy="50"
            r="5"
            transform={"rotate(" + ratio * 270 + " 50 50)"}
            className="fill-primary stroke-card"
            strokeWidth="2"
          />
        </g>
      </svg>
      <strong className="text-base tabular-nums text-primary">{length}</strong>
      <input
        className="sr-only"
        type="range"
        aria-label={t(m.duration)}
        aria-valuetext={length}
        min="15"
        max="300"
        step="1"
        value={seconds}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
}

function Editor({ card, rooms }: { card: Card; rooms: Rooms }) {
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  const t = useT();
  const [draft, setDraft] = useState<{
    title: string;
    settings: Briefing;
    version: string;
  } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const baseBriefing = useMemo<Briefing>(
    () =>
      normalizeBriefing(card.summary_json?.briefing) ?? {
        days: 1,
        room_ids: [],
        seconds: 60,
      },
    [card.summary_json?.briefing],
  );
  const settings = draft?.settings ?? baseBriefing;
  const title = draft?.title ?? safeString(card.title);
  const stale = draft && draft.version !== card.updated_at;
  const valid = !!title.trim() && settings.room_ids.length > 0;
  const { days, seconds, room_ids: ids } = settings;
  const length = formatBriefingDuration(seconds, t);
  function edit(change: Partial<Briefing>, newName = title) {
    setDraft({
      settings: { ...settings, ...change },
      title: newName,
      version: draft?.version ?? card.updated_at,
    });
    setConfirm(false);
    setError(null);
  }
  async function commit(remove: boolean) {
    if (submittingRef.current || busy || stale) return;
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const key = pinnedWidgetsQueryKey(card.tenant_id);
      if (remove) {
        await deletePinnedWidget(
          client,
          card.tenant_id,
          card.id,
          card.updated_at,
        );
        await cache.cancelQueries({ queryKey: key });
        removePinnedWidgetFromCache(cache, card.tenant_id, card.id);
        closeTearOff();
      } else {
        const next = await updatePinnedWidget(client, card.tenant_id, card.id, {
          title: title.trim(),
          expected_updated_at: card.updated_at,
          summary_json: { briefing: settings },
        });
        await cache.cancelQueries({ queryKey: key });
        upsertPinnedWidgetInCache(cache, card.tenant_id, next);
        if (mountedRef.current) setDraft(null);
      }
    } catch (e) {
      if (mountedRef.current) setError(e);
    } finally {
      if (mountedRef.current) setBusy(false);
      submittingRef.current = false;
    }
  }
  function reload() {
    setDraft(null);
    setError(null);
    setConfirm(false);
    void cache.invalidateQueries({
      queryKey: pinnedWidgetsQueryKey(card.tenant_id),
    });
  }
  const safeRooms = Array.isArray(rooms)
    ? rooms.filter(
        (room): room is TeamHubRoomListItem =>
          isPlainRecord(room) &&
          typeof room.id === "string" &&
          room.id.trim().length > 0,
      )
    : [];
  const roomDisplayName = (
    room: TeamHubRoomListItem | undefined,
    fallbackId: string,
  ) => {
    const peerName =
      room && isPlainRecord(room.direct_peer)
        ? safeString(room.direct_peer.display_name).trim()
        : "";
    return peerName || (room ? safeString(room.name).trim() : "") || fallbackId;
  };
  const roomsById = new Map(safeRooms.map((room) => [room.id, room]));
  const choices = safeRooms.filter(isBriefingSourceRoomEligible).map((r) => ({
    id: r.id,
    name: roomDisplayName(r, r.id),
  }));
  for (const id of ids) {
    if (!choices.some((r) => r.id === id)) {
      const existing = roomsById.get(id);
      choices.push({
        id,
        name: roomDisplayName(existing, id),
      });
    }
  }
  return (
    <>
      <fieldset disabled={busy || !!stale} className="min-w-0 space-y-3">
        <input
          aria-label={t(m.name)}
          value={title}
          maxLength={120}
          className="h-10 w-full rounded-lg border border-border bg-card px-3"
          onChange={(e) => edit({}, e.target.value)}
        />
        <div className="space-y-2 rounded-2xl border border-border bg-card p-3">
          <div className="flex items-center gap-4">
            <div className="flex-1">
              <label className="block font-medium">
                {t(m.days, { days })}
                <input
                  className="block h-8 w-full accent-primary"
                  type="range"
                  min="1"
                  max="31"
                  value={days}
                  onChange={(e) => edit({ days: Number(e.target.value) })}
                />
              </label>
              <span className="text-xs text-muted-foreground">
                {t(m.duration)}
              </span>
            </div>
            <DurationDial
              seconds={seconds}
              length={length}
              onChange={(next) => edit({ seconds: next })}
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {[45, 60, 180, 300].map((s) => (
              <Button
                className="flex-1"
                size="compact"
                key={s}
                aria-pressed={seconds === s}
                tone={seconds === s ? "primary" : "secondary"}
                onClick={() => edit({ seconds: s })}
              >
                {formatBriefingDuration(s, t)}
              </Button>
            ))}
          </div>
        </div>
        <fieldset className="min-w-0">
          <legend className="font-medium">{t(m.sources)}</legend>
          <div className="max-h-27 overflow-y-auto">
            {choices.map((room) => (
              <label
                className="flex min-h-9 cursor-pointer items-center gap-2"
                key={room.id}
              >
                <input
                  type="checkbox"
                  role="switch"
                  className="size-4 accent-primary"
                  checked={ids.includes(room.id)}
                  disabled={!ids.includes(room.id) && ids.length >= 8}
                  onChange={(e) =>
                    edit({
                      room_ids: e.target.checked
                        ? [...ids, room.id]
                        : ids.filter((id) => id !== room.id),
                    })
                  }
                />
                <span className="truncate">{room.name}</span>
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{t(m.limit)}</p>
        </fieldset>
      </fieldset>
      {stale ? (
        <div role="alert">
          {t(m.conflict)} <Button onClick={reload}>{t(m.reload)}</Button>
        </div>
      ) : error ? (
        <Failure error={error} retry={reload} />
      ) : null}
      {draft && !stale ? (
        <Button disabled={!valid || busy} onClick={() => void commit(false)}>
          {t(m.save)}
        </Button>
      ) : null}
      {valid && !stale && !error && !busy ? (
        <Preview
          key={JSON.stringify([card.updated_at, settings, !!draft])}
          card={card}
          draft={draft?.settings}
        />
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <span role="status" className="text-xs text-muted-foreground">
          {!draft && !busy ? t(m.saved) : null}
        </span>
        <Button
          tone="ghost"
          size="compact"
          disabled={busy || !!stale}
          data-voice-risk="never"
          onClick={() => (confirm ? void commit(true) : setConfirm(true))}
        >
          {t(confirm ? m.confirm : m.remove)}
        </Button>
      </div>
    </>
  );
}

let tearOffPreviewDelayMsForTest: number | null = null;

export function setTearOffPreviewDelayMsForTest(ms: number | null): void {
  tearOffPreviewDelayMsForTest = ms;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    tearOffPreviewDelayMsForTest = null;
  });
}

function Preview({ card, draft }: { card: Card; draft?: Briefing }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const previewDelayMs =
    import.meta.env.MODE === "test" && tearOffPreviewDelayMsForTest !== null
      ? tearOffPreviewDelayMsForTest
      : 250;
  const [ready, setReady] = useState(previewDelayMs === 0);
  useEffect(() => {
    if (previewDelayMs === 0) {
      setReady(true);
      return;
    }
    const timer = window.setTimeout(() => setReady(true), previewDelayMs);
    return () => window.clearTimeout(timer);
  }, [previewDelayMs]);
  const query = useQuery({
    queryKey: [
      "pinned-briefing",
      card.tenant_id,
      card.id,
      card.updated_at,
      draft,
    ],
    gcTime: 0,
    retry: false,
    enabled: ready,
    networkMode: "always",
    queryFn: ({ signal }) =>
      renderBriefing(
        client,
        card,
        draft ? { preview: draft } : {},
        AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      ),
  });
  if (query.isError)
    return <Failure error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <p role="status">{t(m.loading)}</p>;
  const outline = query.data;
  if (!outline.outline.length) return <p role="status">{t(m.empty)}</p>;
  return (
    <>
      <div className="space-y-2">
        <h2 className="font-medium">{t(m.latest)}</h2>
        <ol className="max-h-48 list-decimal space-y-2 overflow-y-auto pl-5 leading-5 wrap-anywhere text-muted-foreground marker:text-primary">
          {outline.outline.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ol>
      </div>
      {!draft ? (
        <Speech key={outline.outline_id} card={card} outline={outline} />
      ) : null}
    </>
  );
}

function Speech({ card, outline }: { card: Card; outline: Outline }) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const audio = useRef<HTMLAudioElement>(null);
  const run = useRef<AbortController | null>(null);
  const [clips, setClips] = useState<string[]>([]);
  const pending = useRef<string[]>([]);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [failure, setFailure] = useState(false);
  useEffect(() => {
    const node = audio.current;
    const stop = () => {
      run.current?.abort();
      run.current = null;
      if (node?.hasAttribute("src")) {
        node.pause();
        node.removeAttribute("src");
        node.load();
      }
    };
    return stop;
  }, []);
  function failed() {
    if (audio.current?.hasAttribute("src")) {
      audio.current.pause();
      audio.current.removeAttribute("src");
      audio.current.load();
    }
    setFailure(true);
    setClips([]);
    setPlaying(false);
    setProgress(0);
    run.current = null;
  }
  async function generate() {
    if (run.current) return;
    const request = new AbortController();
    run.current = request;
    setFailure(false);
    setIndex(0);
    setClips([]);
    const next = pending.current;
    pending.current = [];
    try {
      for (let i = next.length; i < outline.outline.length; i++) {
        setProgress(i + 1);
        const result = await renderBriefing(
          client,
          card,
          { audio_index: i, outline_id: outline.outline_id },
          request.signal,
        );
        request.signal.throwIfAborted();
        if (!result.audio_base64) throw new Error("Missing speech");
        next.push(result.audio_base64);
      }
      setProgress(0);
      setClips(next);
      run.current = null;
    } catch (error) {
      if (request.signal.aborted) return;
      // Only a speech outage can resume this outline. Each subsequent chapter
      // and playback still require a fresh Room and revision check.
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_TTS_UNAVAILABLE"
      )
        pending.current = next;
      failed();
    }
  }
  async function play(chapter: number) {
    const node = audio.current;
    if (!node || run.current) return;
    const request = new AbortController();
    run.current = request;
    try {
      await renderBriefing(
        client,
        card,
        { outline_id: outline.outline_id },
        request.signal,
      );
      request.signal.throwIfAborted();
      if (chapter !== index || !node.getAttribute("src"))
        node.src = "data:audio/wav;base64," + clips[chapter];
      setIndex(chapter);
      await node.play();
      if (!request.signal.aborted) run.current = null;
    } catch {
      if (!request.signal.aborted) failed();
    }
  }
  return (
    <>
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- every spoken excerpt appears in the ordered outline above */}
      <audio
        ref={audio}
        data-testid="commute-audio"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onError={failed}
        onEnded={() => {
          if (index + 1 < clips.length) void play(index + 1);
          else {
            setIndex(0);
            audio.current?.removeAttribute("src");
            setPlaying(false);
          }
        }}
      />
      {failure ? <p role="alert">{t(m.noVoice)}</p> : null}
      {clips.length ? (
        <Button
          onClick={() => (playing ? audio.current?.pause() : void play(index))}
        >
          {t(playing ? m.pause : m.play)} · {index + 1} / {clips.length}
        </Button>
      ) : (
        <Button disabled={progress > 0} onClick={() => void generate()}>
          {progress
            ? t(m.generating, {
                current: progress,
                total: outline.outline.length,
              })
            : t(failure ? commonMessages.retry : m.generate)}
        </Button>
      )}
    </>
  );
}
