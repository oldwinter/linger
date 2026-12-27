import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { LibrarySubpageShell } from "@/features/library/library-subpage-shell";
import { personalProfileQueryOptions } from "@/features/settings/personal-profile-queries";
import {
  broadcastPocketNoteUpdated,
  subscribePocketNoteUpdates,
} from "@/features/rooms/pocket-notes/pocket-note-draft";
import {
  fetchTodayPocketNote,
  isPocketNoteConflictError,
  pocketNoteExpectedUpdatedAt,
  pocketNotesQueryKey,
  pocketNotesQueryOptions,
  storeTodayPocketNote,
} from "@/features/rooms/pocket-notes/pocket-note-queries";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import {
  introductionLines,
  introductionNote,
  introductionParagraphs,
  noteWithIntroduction,
  type IntroductionLead,
} from "./introduction";
import { IntroduceInRoom } from "./introduce-in-room-control";
import { wikiSubpagesMessages as m } from "./wiki-subpages.messages";

const leads: Array<{ id: IntroductionLead; label: Message<string> }> = [
  { id: "person", label: m.leadPerson },
  { id: "talk", label: m.leadTalk },
  { id: "work", label: m.leadWork },
];

/** A card Another Me would hand a friend, then kept on today's Pocket note. */
export function IntroductionPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <IntroductionPageContent key={tenantId} tenantId={tenantId} />;
}

function IntroductionPageContent({ tenantId }: { readonly tenantId: string }) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const profile = useQuery(personalProfileQueryOptions(client, tenantId));
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identity.data?.account?.id;
  const notes = useInfiniteQuery({
    ...pocketNotesQueryOptions(client, tenantId),
    getNextPageParam: (page) =>
      page?.page?.has_more ? page.page.next_cursor : undefined,
  });
  const [lead, setLead] = useState<IntroductionLead>("person");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{
    attemptedText: string;
    serverUpdatedAt: string;
  } | null>(null);
  const [kept, setKept] = useState(false);
  const scopeKey = `${tenantId}\0${lead}`;
  const activeScopeRef = useRef(scopeKey);
  const seqRef = useRef(0);
  useEffect(() => {
    activeScopeRef.current = scopeKey;
    seqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      seqRef.current += 1;
    };
  }, [scopeKey]);
  const current = profile.data?.current?.profile;
  const lines = current ? introductionLines(current) : undefined;
  const paragraphs = lines ? introductionParagraphs(lines, lead, t) : [];
  const note = paragraphs.length ? introductionNote(paragraphs, t) : "";
  const firstPage = Array.isArray(notes.data?.pages)
    ? notes.data.pages[0]
    : undefined;
  const today =
    typeof firstPage?.today === "string" ? firstPage.today : undefined;
  const firstPageItems = Array.isArray(firstPage?.items) ? firstPage.items : [];
  const todayNote = today
    ? firstPageItems.find((item) => item?.date === today)
    : undefined;
  const todayText = typeof todayNote?.text === "string" ? todayNote.text : "";
  const alreadyKept = Boolean(note) && todayText.includes(note.trim());

  useEffect(() => {
    if (!accountId || !today) return;
    return subscribePocketNoteUpdates(
      { accountId, date: today, tenantId },
      {
        onNote: (saved) => {
          storeTodayPocketNote(queryClient, tenantId, saved);
        },
        onRemoteChange: () => {
          void queryClient.invalidateQueries({
            queryKey: pocketNotesQueryKey(tenantId),
          });
        },
      },
    );
  }, [accountId, queryClient, tenantId, today]);

  const keep = async (override?: {
    expectedUpdatedAt?: string;
    text: string;
  }) => {
    if (!today || !note || pending || (!override && alreadyKept)) return;
    const reqScope = scopeKey;
    const reqSeq = ++seqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope || seqRef.current !== reqSeq;
    const targetTenantId = tenantId;
    const next = override
      ? override.text
      : noteWithIntroduction(todayText, note);
    if (!next) {
      setError(t(m.noteFullError));
      return;
    }
    const expectedUpdatedAt = override
      ? override.expectedUpdatedAt
      : pocketNoteExpectedUpdatedAt(todayNote);
    setPending(true);
    setError(null);
    try {
      const saved = await teamHubData(
        client.api.PUT("/v0/tenants/{tenantId}/me/pocket-notes/today", {
          params: { path: { tenantId: targetTenantId } },
          body: {
            text: next,
            ...(expectedUpdatedAt !== undefined
              ? { expected_updated_at: expectedUpdatedAt }
              : {}),
          },
        }),
      );
      if (isStale()) return;
      storeTodayPocketNote(queryClient, targetTenantId, saved);
      broadcastPocketNoteUpdated({
        accountId,
        note: saved,
        tenantId: targetTenantId,
      });
      setConflict(null);
      setKept(true);
    } catch (cause) {
      if (isStale()) return;
      if (isPocketNoteConflictError(cause)) {
        try {
          const latest = await fetchTodayPocketNote(
            client,
            queryClient,
            targetTenantId,
          );
          if (isStale()) return;
          setConflict({
            attemptedText: next,
            serverUpdatedAt: pocketNoteExpectedUpdatedAt(latest.note) ?? "",
          });
        } catch {
          if (isStale()) return;
          setConflict({
            attemptedText: next,
            serverUpdatedAt: pocketNoteExpectedUpdatedAt(todayNote) ?? "",
          });
        }
      } else {
        setError(
          cause instanceof Error ? cause.message : t(m.noteUpdateFailed),
        );
      }
    } finally {
      if (!isStale()) {
        setPending(false);
      }
    }
  };

  const reloadLatest = () => {
    seqRef.current += 1;
    setPending(false);
    setConflict(null);
    setError(null);
    void queryClient.invalidateQueries({
      queryKey: pocketNotesQueryKey(tenantId),
    });
  };

  return (
    <LibrarySubpageShell
      backLabel={t(m.backToProfile)}
      backTo={`/t/${encodeURIComponent(tenantId)}/library/wiki?tab=profile`}
      subtitle={t(m.introSubtitle)}
      title={t(m.introTitle)}
    >
      {profile.isPending || notes.isPending ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(m.loadingIntro)}
        </p>
      ) : profile.isError || notes.isError ? (
        <div className="flex flex-col items-start gap-3" role="alert">
          <p className="text-sm text-destructive">{t(m.introLoadFailed)}</p>
          <Button
            onClick={() => {
              if (profile.isError) void profile.refetch();
              if (notes.isError) void notes.refetch();
            }}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : !current || paragraphs.length === 0 ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(m.notEnoughToIntroduce)}
        </p>
      ) : (
        <>
          <div
            aria-label={t(m.openingLine)}
            className="flex flex-wrap gap-2"
            role="group"
          >
            {leads.map((item) => (
              <Button
                aria-pressed={lead === item.id}
                key={item.id}
                onClick={() => {
                  seqRef.current += 1;
                  setPending(false);
                  setLead(item.id);
                  setKept(false);
                  setConflict(null);
                  setError(null);
                }}
                tone={lead === item.id ? "primary" : "secondary"}
                type="button"
              >
                {t(item.label)}
              </Button>
            ))}
          </div>
          <article
            aria-label={t(m.introArticleLabel)}
            className="flex flex-col gap-3 rounded-2xl border border-border bg-card px-5 py-5 shadow-xs"
          >
            {paragraphs.map((paragraph) => (
              <p className="text-sm text-foreground" key={paragraph}>
                {paragraph}
              </p>
            ))}
          </article>
          {conflict ? (
            <div
              aria-label={t(m.noteConflictTitle)}
              className="flex flex-col gap-2.5 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3.5 text-xs"
              role="alert"
            >
              <div>
                <p className="font-semibold text-app-ink">
                  {t(m.noteConflictTitle)}
                </p>
                <p className="mt-0.5 text-app-muted">{t(m.noteConflictBody)}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={pending}
                  onClick={reloadLatest}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.noteConflictReload)}
                </Button>
                <Button
                  data-voice-risk="never"
                  loading={pending}
                  onClick={() =>
                    void keep({
                      expectedUpdatedAt: conflict.serverUpdatedAt,
                      text: conflict.attemptedText,
                    })
                  }
                  size="compact"
                  tone="danger"
                  type="button"
                >
                  {t(m.noteConflictOverwrite)}
                </Button>
              </div>
            </div>
          ) : null}
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          {kept || alreadyKept ? (
            <p className="text-sm text-foreground" role="status">
              {t(m.onTodaysNote)}
            </p>
          ) : (
            <Button
              data-voice-risk="never"
              disabled={pending || Boolean(conflict)}
              onClick={() => void keep()}
              type="button"
            >
              {pending ? t(m.leavingOnNote) : t(m.leaveOnTodaysNote)}
            </Button>
          )}
          <IntroduceInRoom
            key={paragraphs.join("\n")}
            paragraphs={paragraphs}
            tenantId={tenantId}
          />
        </>
      )}
    </LibrarySubpageShell>
  );
}
