import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { LibrarySubpageShell } from "@/features/library/library-subpage-shell";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { useMeetings } from "./memory-queries";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";
import { meetingPath } from "./meeting-routes";
import { formatMeetingWhen, meetingWhen } from "./meetings-calendar";
import { formatStorySentence, meetingStoryBeats } from "./meeting-story";
import { useMeetingToldPart } from "./meeting-told-part";

/** One meeting retold as the lines you would actually say to someone. */
export function MeetingStoryPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const entryId = useSearchParams()[0].get("entry") ?? "";
  return (
    <MeetingStoryPageContent
      entryId={entryId}
      key={`${tenantId}\0${entryId}`}
      tenantId={tenantId}
    />
  );
}

function MeetingStoryPageContent({
  entryId,
  tenantId,
}: {
  readonly entryId: string;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const scopeKey = `${tenantId}\0${entryId}`;
  const activeScopeRef = useRef(scopeKey);
  useEffect(() => {
    activeScopeRef.current = scopeKey;
    return () => {
      activeScopeRef.current = "";
    };
  }, [scopeKey]);
  const meetings = useMeetings(tenantId);
  const listed = meetings.data?.find((entry) => entry.id === entryId);
  const selected = useQuery({
    enabled: listed !== undefined,
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/memory/{entryId}", {
          params: { path: { tenantId, entryId: listed?.id ?? "" } },
          signal,
        }),
      ),
    queryKey: ["teamhub", tenantId, "personal-memory", listed?.id, "story"],
  });
  const toldPart = useMeetingToldPart(entryId, entryId.length > 0);
  const [told, setTold] = useState<number | null>(null);
  const when = listed ? meetingWhen(listed.path) : undefined;
  const title =
    listed?.meeting?.title?.trim() ||
    (when
      ? t(m.meetingNamed, {
          when: formatMeetingWhen(when.date, when.time, t, locale),
        })
      : (listed?.title ?? t(m.meetingFallback)));
  const selectedEntry =
    selected.data &&
    (!listed?.id || !selected.data.id || selected.data.id === listed.id)
      ? selected.data
      : undefined;
  const beats = useMemo(
    () => (selectedEntry ? meetingStoryBeats(selectedEntry.content) : []),
    [selectedEntry],
  );
  const sentences = beats.map((beat) => formatStorySentence(beat, t));
  const matched = toldPart.sentence ? sentences.indexOf(toldPart.sentence) : -1;
  const selectedTold = told ?? (matched >= 0 ? matched : null);
  const featured = selectedTold === null ? undefined : sentences[selectedTold];

  const backTo = listed
    ? meetingPath(tenantId, entryId)
    : `/t/${encodeURIComponent(tenantId)}/library?tab=meetings`;

  return (
    <LibrarySubpageShell
      backLabel={t(m.backToMeeting)}
      backTo={backTo}
      subtitle={t(m.tellStorySubtitle, { meeting: title })}
      title={t(m.tellStoryTitle)}
    >
      {meetings.isPending || (listed && selected.isPending) ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(m.loadingMeeting)}
        </p>
      ) : meetings.isError || selected.isError ? (
        <div className="flex flex-col items-start gap-3" role="alert">
          <p className="text-sm text-destructive">{t(m.meetingLoadFailed)}</p>
          <Button
            onClick={() => {
              if (meetings.isError) void meetings.refetch();
              if (selected.isError) void selected.refetch();
            }}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : !listed ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(m.meetingNotInLibrary)}
        </p>
      ) : sentences.length === 0 ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(m.noStoryYet)}
        </p>
      ) : (
        <>
          {featured ? (
            <section
              aria-labelledby="story-to-tell"
              className="rounded-2xl border border-border bg-card p-5 shadow-xs"
            >
              <h2
                className="text-sm font-medium text-muted-foreground"
                id="story-to-tell"
              >
                {t(m.partYouWouldTell)}
              </h2>
              <p className="mt-3 text-lg text-foreground">{featured}</p>
            </section>
          ) : null}
          <ol
            aria-label={t(m.meetingStoryLabel)}
            className="flex flex-col gap-3"
          >
            {sentences.map((sentence, index) => (
              <li
                className="rounded-2xl border border-border bg-card px-4 py-3 shadow-xs"
                key={`${index}-${sentence}`}
              >
                <p className="text-sm text-foreground">{sentence}</p>
                <Button
                  aria-label={
                    compactAriaTarget(sentence)
                      ? t(uxa.chooseStoryBeatTarget, {
                          sentence: compactAriaTarget(sentence),
                        })
                      : undefined
                  }
                  aria-pressed={selectedTold === index}
                  className="mt-3"
                  onClick={() => {
                    if (activeScopeRef.current !== scopeKey) return;
                    setTold(index);
                    toldPart.choose(sentence);
                  }}
                  size="compact"
                  tone={selectedTold === index ? "primary" : "secondary"}
                  type="button"
                >
                  {t(m.thisIsPartIWouldTell)}
                </Button>
              </li>
            ))}
          </ol>
        </>
      )}
    </LibrarySubpageShell>
  );
}
