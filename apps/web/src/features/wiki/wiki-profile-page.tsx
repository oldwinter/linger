import {
  useProfileSources,
  WikiProfileSourcesRow,
} from "./wiki-profile-sources";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { ReadOnlyBlockNoteDocument } from "@/components/read-only-blocknote-document";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  personalProfileQueryKey,
  personalProfileQueryOptions,
} from "@/features/settings/personal-profile-queries";
import { accountProfileQueryOptions } from "@/features/settings/account-profile-queries";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubPersonalProfileDocument,
  TeamHubPersonalProfileModule,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";
import { WikiProfileIntro } from "./wiki-get-started";
import {
  useAnotherMeActorId,
  WikiWorkingCenter,
  WikiWorkingLine,
} from "./wiki-working-card";
import { introductionPath } from "./introduction";
import { lifePath } from "./life-telling";
import { WikiProfileEditor } from "./wiki-profile-editor";
import { rememberedPath } from "./remembered-changes";
import {
  profileSectionBeingWritten,
  profileSectionDomId,
} from "./profile-writing";
import {
  formatTimelinePeriod,
  sanitizeProfileText,
  timelineGroups,
  type TimelineGroup,
} from "./wiki-profile-timeline";
import { wikiMessages as m } from "./wiki.messages";
import "./wiki-profile-page.css";

const PersonalStyleProfileCard = lazy(() =>
  import("@/features/style-profile/personal-style-profile-card").then(
    (module) => ({ default: module.PersonalStyleProfileCard }),
  ),
);

type ProfilePart =
  | { key: string; kind: "markdown"; markdown: string; section: string }
  | {
      key: string;
      kind: "timeline";
      groups: TimelineGroup[];
      section: string;
    };

// Profile fields are plain text; escape Markdown syntax so field content can
// never change the article structure.
function plainMarkdown(text: string): string {
  return sanitizeProfileText(text)
    .replace(/\s*\n\s*/g, " ")
    .trim()
    .replace(/([\\`*_{}[\]<>#|!~])/g, "\\$1")
    .replace(/^([-+])(\s)/, "\\$1$2")
    .replace(/^(\d+)([.)]\s)/, "$1\\$2");
}

function pointsMarkdown(
  points: TeamHubPersonalProfileModule["points"] | null | undefined,
) {
  if (!Array.isArray(points)) return [];
  return points
    .filter(
      (point): point is NonNullable<typeof point> =>
        Boolean(point) && typeof point === "object",
    )
    .flatMap((point) => {
      const title = typeof point.title === "string" ? point.title : "";
      const text = typeof point.text === "string" ? point.text.trim() : "";
      const items = Array.isArray(point.items)
        ? point.items.filter((item): item is string => typeof item === "string")
        : [];
      return [
        `- **${plainMarkdown(title)}**${text ? `: ${plainMarkdown(text)}` : ""}`,
        ...items.map((item) => `  - ${plainMarkdown(item)}`),
      ];
    });
}

// The infobox already titles the page with the account name, so the article
// renders each non-empty module as a level-2 section; each point is one
// "**Title**: text" bullet with its items nested under it. Background shows
// its overview first, then its Timeline and points. Empty modules are omitted
// so incremental chat-grown profiles stay clean without placeholder headings.
function profileArticleParts(
  profile: TeamHubPersonalProfileDocument | null | undefined,
  t: Translate,
): ProfilePart[] {
  const background = profile?.background;
  const parts: ProfilePart[] = [];
  const backgroundOverview =
    typeof background?.overview === "string" ? background.overview : "";
  const backgroundTimeline = Array.isArray(background?.timeline)
    ? background.timeline.filter(
        (entry): entry is NonNullable<typeof entry> =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  const backgroundPoints = Array.isArray(background?.points)
    ? background.points.filter(
        (point): point is NonNullable<typeof point> =>
          Boolean(point) && typeof point === "object",
      )
    : [];
  const hasBackground =
    Boolean(backgroundOverview.trim()) ||
    backgroundTimeline.length > 0 ||
    backgroundPoints.length > 0;
  if (hasBackground) {
    parts.push({
      key: "background-heading",
      kind: "markdown",
      markdown: `## ${plainMarkdown(t(m.background))}`,
      section: "Background",
    });
    if (backgroundOverview.trim())
      parts.push({
        key: "background-overview",
        kind: "markdown",
        markdown: plainMarkdown(backgroundOverview),
        section: "Background",
      });
    if (backgroundTimeline.length > 0)
      parts.push({
        key: "background-timeline",
        kind: "timeline",
        groups: timelineGroups(backgroundTimeline, t),
        section: "Background",
      });
    if (backgroundPoints.length > 0)
      parts.push({
        key: "background-points",
        kind: "markdown",
        markdown: pointsMarkdown(backgroundPoints).join("\n"),
        section: "Background",
      });
  }
  for (const [key, section, label, module] of [
    [
      "communication-style",
      "Communication style",
      t(m.communicationStyle),
      profile?.communication_style,
    ],
    [
      "working-style",
      "Working style",
      t(m.workingStyle),
      profile?.working_style,
    ],
    ["preferences", "Preferences", t(m.preferences), profile?.preferences],
    [
      "writing-style",
      "Writing style",
      t(m.writingStyle),
      profile?.writing_style,
    ],
  ] as const) {
    const overview =
      typeof module?.overview === "string" ? module.overview.trim() : "";
    const modulePoints = Array.isArray(module?.points)
      ? module.points.filter(
          (point): point is NonNullable<typeof point> =>
            Boolean(point) && typeof point === "object",
        )
      : [];
    if (!overview && modulePoints.length === 0) continue;
    parts.push({
      key,
      kind: "markdown",
      markdown: [
        `## ${plainMarkdown(label)}`,
        ...(overview ? ["", plainMarkdown(overview)] : []),
        ...(modulePoints.length > 0
          ? ["", ...pointsMarkdown(modulePoints)]
          : []),
      ].join("\n"),
      section,
    });
  }
  return parts.filter(
    (part) => part.kind === "timeline" || part.markdown.trim(),
  );
}

function profileSectionLabel(section: string, t: Translate): string {
  switch (section) {
    case "Background":
      return t(m.background);
    case "Communication style":
      return t(m.communicationStyle);
    case "Working style":
      return t(m.workingStyle);
    case "Preferences":
      return t(m.preferences);
    case "Writing style":
      return t(m.writingStyle);
    default:
      return section;
  }
}

function sectionAnchor(
  parts: readonly ProfilePart[],
  index: number,
): string | undefined {
  const section = parts[index]?.section;
  if (!section) return;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (parts[cursor]?.section === section) return undefined;
  }
  return profileSectionDomId(section);
}

function ProfileSection({ id, part }: { id?: string; part: ProfilePart }) {
  const t = useT();
  return (
    <div id={id}>
      {part.kind === "timeline" ? (
        <ProfileTimeline groups={part.groups} />
      ) : (
        <ReadOnlyBlockNoteDocument
          ariaLabel={t(m.profileSection)}
          markdown={part.markdown}
          presentation="knowledge"
          documentTitle={t(m.profileTab)}
        />
      )}
    </div>
  );
}

function ProfileTimeline({ groups }: { groups: TimelineGroup[] }) {
  const t = useT();
  const hasAnyPeriod = groups.some((group) =>
    group.entries.some(({ entry }) =>
      Boolean(formatTimelinePeriod(entry.period)),
    ),
  );
  return (
    <div
      className={
        hasAnyPeriod
          ? "wiki-profile-timeline-groups"
          : "wiki-profile-timeline-groups wiki-profile-timeline-groups-undated"
      }
    >
      {groups.map((group) => (
        <section className="wiki-profile-timeline-group" key={group.key}>
          {group.heading ? (
            <h3 className="wiki-profile-timeline-heading">{group.heading}</h3>
          ) : null}
          <ol aria-label={group.label} className="wiki-profile-timeline">
            {group.entries.map(({ key, entry }) => {
              const period = formatTimelinePeriod(entry.period, t);
              return (
                <li className="wiki-profile-timeline-entry" key={key}>
                  {hasAnyPeriod ? (
                    <span
                      aria-hidden={period ? undefined : true}
                      className="wiki-profile-timeline-period"
                    >
                      {period}
                    </span>
                  ) : null}
                  <div className="min-w-0">
                    <p className="wiki-profile-timeline-organization">
                      {entry.place
                        ? `${sanitizeProfileText(entry.organization)} · ${sanitizeProfileText(entry.place)}`
                        : sanitizeProfileText(entry.organization)}
                    </p>
                    {entry.role ? (
                      <p className="wiki-profile-timeline-role">
                        {sanitizeProfileText(entry.role)}
                      </p>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}

export function WikiProfilePage() {
  const { tenantId = "" } = useParams();
  const { client } = useTeamHubRuntime();
  const t = useT();
  const sourcePicker = useProfileSources(client);
  const profile = useQuery(personalProfileQueryOptions(client, tenantId));
  const account = useQuery(accountProfileQueryOptions(client, tenantId));
  // The Actor ID seeds the initials tint, so this avatar matches the rail's.
  const identityActors = useQuery(teamHubIdentityQueryOptions(client)).data
    ?.actors;
  const actorId = Array.isArray(identityActors)
    ? identityActors.find((actor) => actor?.tenant_id === tenantId)?.id
    : undefined;
  const anotherMe = useAnotherMeActorId(tenantId);
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const editing = searchParams.get("edit") === "1";
  const setEditing = (next: boolean) =>
    setSearchParams(next ? { edit: "1" } : {});
  const savePendingRef = useRef(false);
  const save = useMutation({
    mutationFn: (input: Parameters<typeof client.replacePersonalProfile>[1]) =>
      client.replacePersonalProfile(tenantId, input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: personalProfileQueryKey(tenantId),
      });
      setEditing(false);
    },
    onSettled: () => {
      savePendingRef.current = false;
    },
  });
  const buildingNow = Boolean(profile.data?.building_since);
  const writtenProfile = profile.data?.current?.profile;
  const previousProfile = useRef<TeamHubPersonalProfileDocument | undefined>(
    undefined,
  );
  const [writingSection, setWritingSection] = useState<string>();
  // While Another Me is writing, follow the section that just gained words.
  useEffect(() => {
    if (!writtenProfile) return;
    if (!buildingNow) {
      previousProfile.current = writtenProfile;
      return;
    }
    const section = profileSectionBeingWritten(
      previousProfile.current,
      writtenProfile,
    );
    previousProfile.current = writtenProfile;
    if (!section) return;
    setWritingSection(section);
    document
      .getElementById(profileSectionDomId(section))
      ?.scrollIntoView({ block: "start" });
  }, [buildingNow, writtenProfile]);
  const saveError =
    save.error instanceof TeamHubError && save.error.status === 409
      ? t(m.profileChanged)
      : save.error
        ? formatSafeUiError(save.error, t(teamHubErrorMessages.internal))
        : null;
  if (profile.isPending || account.isPending)
    return (
      <p
        className="flex items-center gap-2 text-sm text-app-muted"
        role="status"
      >
        <Spinner size={16} />
        {t(m.loadingProfile)}
      </p>
    );
  if (profile.error || account.error)
    return (
      <div className="flex flex-col items-start gap-3" role="alert">
        <p className="text-sm text-app-danger">
          {formatSafeUiError(
            profile.error ?? account.error,
            t(teamHubErrorMessages.unavailable),
          )}
        </p>
        <Button
          size="compact"
          tone="secondary"
          onClick={() => {
            void profile.refetch();
            void account.refetch();
          }}
        >
          {t(m.retryProfile)}
        </Button>
      </div>
    );
  const profileData =
    profile.data &&
    typeof profile.data === "object" &&
    !Array.isArray(profile.data)
      ? profile.data
      : null;
  const current = profileData?.current;
  const building = Boolean(profileData?.building_since);
  const person =
    account.data &&
    typeof account.data === "object" &&
    !Array.isArray(account.data)
      ? account.data
      : null;
  const personName = typeof person?.name === "string" ? person.name : "";
  const personAvatar =
    typeof person?.avatar_image === "string" ? person.avatar_image : "";
  const parts = current ? profileArticleParts(current.profile, t) : [];
  // The infobox title already names the person.
  const details = [
    { key: "organization", label: m.organization, value: person?.organization },
    { key: "email", label: m.email, value: person?.email },
  ].filter(
    (detail): detail is { key: string; label: typeof m.email; value: string } =>
      typeof detail.value === "string" && detail.value.length > 0,
  );
  return (
    <div className="wiki-profile mx-auto w-full max-w-[1000px] pb-4">
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px] xl:gap-8">
        <aside
          aria-label={t(m.profileDetails)}
          className="wiki-profile-infobox xl:sticky xl:top-6 xl:order-2"
        >
          <div className="flex items-center gap-3 border-b border-border px-4 py-3.5">
            <div className="wiki-profile-infobox-avatar shrink-0">
              {personAvatar ? (
                <img
                  alt={t(commonMessages.avatar, { name: personName })}
                  className="size-10 rounded-lg object-cover"
                  src={personAvatar}
                />
              ) : (
                <ActorAvatar
                  actorId={actorId}
                  kind="human"
                  name={personName}
                  size="md"
                />
              )}
            </div>
            <h2 className="wiki-profile-infobox-title min-w-0 truncate">
              {personName}
            </h2>
          </div>
          <dl className="divide-y divide-border/70">
            {details.map((detail) => (
              <div className="wiki-profile-infobox-row" key={detail.key}>
                <dt>{t(detail.label)}</dt>
                <dd>{detail.value}</dd>
              </div>
            ))}
            <WikiProfileSourcesRow
              client={client}
              tenantId={tenantId}
              sourcePicker={sourcePicker}
            />
          </dl>
        </aside>
        <div className="wiki-profile-body min-w-0 xl:order-1">
          {current ? (
            <p className="mb-4 flex flex-wrap gap-x-4 gap-y-1">
              <Link
                className="text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={rememberedPath(tenantId)}
              >
                {t(m.whatAnotherMeRemembers)}
              </Link>
              <Link
                className="text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={introductionPath(tenantId)}
              >
                {t(m.howAnotherMeIntroducesYou)}
              </Link>
              {Array.isArray(current.profile?.background?.timeline) &&
              current.profile.background.timeline.length > 0 ? (
                <Link
                  className="text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={lifePath(tenantId)}
                >
                  {t(m.howAnotherMeTellsYourLife)}
                </Link>
              ) : null}
            </p>
          ) : null}
          {building && parts.length ? (
            <WikiWorkingLine
              actorId={anotherMe}
              className="mb-6"
              text={
                writingSection
                  ? t(m.writingProfileSection, {
                      section: profileSectionLabel(writingSection, t),
                    })
                  : t(m.updatingProfile)
              }
            />
          ) : null}
          {current && editing ? (
            <WikiProfileEditor
              error={saveError}
              markdown={current.markdown}
              onCancel={() => {
                save.reset();
                setEditing(false);
              }}
              onSave={(markdown) => {
                if (savePendingRef.current || save.isPending) return;
                savePendingRef.current = true;
                save.mutate({ base_revision_id: current.id, markdown });
              }}
              pending={save.isPending}
            />
          ) : parts.length ? (
            <div
              aria-label={t(m.profileContent)}
              className="wiki-profile-article"
              data-editable="false"
              role="article"
            >
              {parts.map((part, index) => (
                <ProfileSection
                  id={sectionAnchor(parts, index)}
                  key={part.key}
                  part={part}
                />
              ))}
            </div>
          ) : building ? (
            <WikiWorkingCenter
              actorId={anotherMe}
              title={t(m.gettingToKnowYou)}
            />
          ) : sourcePicker.pending ? null : sourcePicker.needsFirstSource ? (
            <WikiProfileIntro
              accounts={sourcePicker.sources.length > 0}
              onPick={(pane) => sourcePicker.setView({ kind: "add", pane })}
              tenantId={tenantId}
            />
          ) : (
            <div className="rounded-xl border border-border bg-muted/25 p-6">
              <p className="text-sm leading-relaxed text-app-muted">
                {t(m.profileEmpty)}
              </p>
            </div>
          )}
          <div className="mt-6">
            <Suspense fallback={null}>
              <PersonalStyleProfileCard tenantId={tenantId} />
            </Suspense>
          </div>
        </div>
      </div>
    </div>
  );
}
