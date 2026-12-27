import { useQuery } from "@tanstack/react-query";
import {
  Fragment,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useNavigate } from "react-router";
import {
  AlarmClockIcon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  BookOpen01Icon,
  Cancel01Icon,
  CheckListIcon,
  Download04Icon,
  FileAddIcon,
  Message01Icon,
  Search01Icon,
  SparklesIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useKnowledgeTranslation } from "@/components/use-knowledge-translation";
import { ReadOnlyBlockNoteDocumentLoader } from "@/components/read-only-blocknote-document-loader";
import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { DocumentBodySkeleton } from "@/features/rooms/documents/document-body-skeleton";
import { ArtifactContentRendererLoader } from "@/features/rooms/files/artifact-content-renderer-loader";
import {
  downloadArtifactPreview,
  formatSafePreviewLoadError,
  isRawJsRuntimeError,
  loadArtifactPreview,
  triggerArtifactDownload,
  type LoadedArtifactPreview,
} from "@/features/rooms/files/artifact-preview-loader";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
} from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { MeetingAudioPlayer } from "./meeting-audio-player";
import { timedTranscriptTurns, wordsInTopic } from "./topic-words";
import {
  carriedMeetingFromLeave,
  carryMeeting,
  currentMeetingPlaybackSession,
  useCarriedMeeting,
} from "./meeting-carry";
import { meetingPace, type MeetingPacePoint } from "./meeting-pace";
import {
  copiedMeetingLine,
  copiedMeetingLineText,
  meetingCopiedLines,
  meetingLineOpenUrl,
} from "./meeting-copied-line";
import { carryDecisionPath, meetingDecisions } from "./carry-decision";
import {
  meetingOpensOnLastWords,
  meetingReadingTab,
} from "./meeting-without-decision";
import {
  formatDownloadableMeetingSummary,
  parseMeetingSummary,
  TODO_LIST_TITLE,
} from "./meeting-overview";
import {
  MeetingKeywords,
  MeetingNextSteps,
  MeetingOutcomes,
  MeetingOverviewCard,
} from "./meeting-overview-card";
import { askMeetingPath } from "./ask-meeting";
import { HideMeetingDialog } from "./hide-meeting-dialog";
import { followUpTexts, useMeetingFollowUps } from "./meeting-follow-ups";
import { meetingRemindersPath, meetingTodoTexts } from "./meeting-reminders";
import {
  meetingStoryBeats,
  meetingStoryPath,
  storySentence,
} from "./meeting-story";
import { useMeetingToldPart } from "./meeting-told-part";
import {
  meetingSummaryStatus,
  useIsRegeneratingMeeting,
  useRegenerateMeetingSummary,
} from "./memory-queries";
import {
  formatMeetingWhen,
  meetingTitle,
  meetingWhen,
} from "./meetings-calendar";
import { meetingsExtrasMessages } from "./meetings-extras.messages";
import { meetingsMessages as m } from "./meetings.messages";
import { keepMeetingPath } from "./keep-meeting";
import { meetingPath } from "./meeting-routes";
import { MeetingShareAction } from "./meeting-share-action";
import {
  applyMeetingTranscriptMarks,
  markSpokenTurn,
  scrollMeetingTranscriptTurn,
} from "./meeting-transcript-highlight";
import {
  nextMatchPosition,
  previousMatchPosition,
  searchMeetingTranscript,
} from "./meeting-transcript-search";
import { MeetingFloorStrip } from "./meeting-floor-strip";
import { meetingFloor } from "./meeting-floor";
import { MeetingSpeakerPart } from "./meeting-speaker-part";
import { MeetingTranscriptEditor } from "./meeting-transcript-editor-view";
import {
  meetingSpeakerPart,
  meetingSpeakerPartText,
  meetingSpeakers,
  meetingTranscriptCues,
  meetingTranscriptText,
  meetingTranscriptTurns,
  spokenTurnIndex,
} from "./meeting-transcript-text";
import { scrollKeepingTheRecording } from "./scroll-keeping-the-recording";
import { useMeetingActionTrack } from "./use-meeting-action-track";
import { nameTranscriptSpeakers } from "./name-transcript";
import { useSpeakerNames } from "@/features/rooms/voice-control/speaker-names";
import { meetingWorkspaceEntryMessages as mwEntry } from "./meeting-workspace-lingerx/meeting-workspace-entry.messages";
import {
  LazyMeetingMemoPanel,
  LazyMeetingPrivacyShareDialog,
  LazyMeetingSummaryControls,
  LazyMeetingTranscriptCorrector,
} from "./meeting-workspace-lingerx/meeting-workspace-lazy";

const meetingSummaryHiddenSectionTitles = [
  "CRM Evidence Cache",
  "Workflow Evidence Cache",
  "Runtime Evidence",
  "Subject Relation Note",
] as const;

/** Long enough to read, matching the message menu's Copied tick. */
const LINK_COPIED_MS = 1200;

function hasNonEmptyId(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export type MeetingTab = "summary" | "transcript" | "memo";

const MEETING_TABS: readonly { id: MeetingTab; label: Message<string> }[] = [
  { id: "summary", label: m.summary },
  { id: "transcript", label: m.transcript },
  { id: "memo", label: mwEntry.memoTab },
];

/**
 * One page per meeting: Summary and Transcript share the reading area as two
 * tabs, and the recording player closes the Summary tab. Summary opens first
 * once it exists; until then the transcript is shown. Reading that transcript
 * keeps it in place when the summary arrives.
 */
export function MeetingReader({
  continueRecording,
  entry,
  file,
  onAskAnotherMe,
  onHidden,
  onRecordingEnded,
  onSelectTab,
  resolveLink,
  startAt,
  tenantId,
}: {
  /** This recording is the next one from the day, so it starts playing. */
  continueRecording?: boolean;
  entry: TeamHubMemoryEntry;
  /** The `file` URL parameter; "recording" and none choose the default tab. */
  file: string | null;
  /** Opens Another Me's chat with a follow-up draft for this meeting. */
  onAskAnotherMe?: () => void;
  /** Leaves the page once the meeting is deleted from the reader's Meetings. */
  onHidden: () => void;
  /** The recording reached its end, so the day can continue. */
  onRecordingEnded?: () => void;
  onSelectTab: (tab: MeetingTab) => void;
  resolveLink?: (reference: string) => string | null | undefined;
  /** Where a copied line opens the recording, in seconds. */
  startAt?: number;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const navigate = useNavigate();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const meeting = entry.meeting!;
  const recordingDocumentId = hasNonEmptyId(meeting.recording_document_id)
    ? meeting.recording_document_id
    : undefined;
  const recordingVersionId = hasNonEmptyId(meeting.recording_version_id)
    ? meeting.recording_version_id
    : undefined;
  const hasRecording =
    recordingDocumentId !== undefined && recordingVersionId !== undefined;
  const recordingFilename = hasNonEmptyId(meeting.recording_filename)
    ? meeting.recording_filename
    : "recording";
  const transcriptDocumentId = hasNonEmptyId(meeting.transcript_document_id)
    ? meeting.transcript_document_id
    : undefined;
  const transcriptVersionId = hasNonEmptyId(meeting.transcript_version_id)
    ? meeting.transcript_version_id
    : undefined;
  const hasTranscript =
    transcriptDocumentId !== undefined && transcriptVersionId !== undefined;
  const summaryStatus = meetingSummaryStatus(meeting);
  // The shell already cached this identity, so the reader adds no request; the
  // listening position belongs to the signed-in Account.
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identity.data?.account.id;
  const anotherMe = useQuery(anotherMeQueryOptions(client, tenantId));
  const toldPart = useMeetingToldPart(entry.id, true);
  const pageT = useKnowledgeTranslation(
    meeting.summary_ready ? entry.content : "",
  );
  const [deleting, setDeleting] = useState(false);
  const regenerate = useRegenerateMeetingSummary(tenantId, meeting.capture_id);
  const isRegenerating = useIsRegeneratingMeeting(tenantId, meeting.capture_id);
  const regeneratingThis = regenerate.isPending || isRegenerating;
  const regenerateFailed = regenerate.isError;
  // Each click is its own request, so playing the same topic again seeks again.
  const [playFromState, setPlayFromState] = useState<
    { at: number; entryId: string; request: number } | undefined
  >();
  const playFrom =
    playFromState?.entryId === entry.id ? playFromState : undefined;
  const [spokenState, setSpokenState] = useState<{
    entryId: string;
    seconds: number;
  }>();
  const spokenSeconds =
    spokenState?.entryId === entry.id ? spokenState.seconds : undefined;
  const [pace, setPace] = useState<readonly MeetingPacePoint[]>();
  const [hearingPace, setHearingPace] = useState(false);
  const [paceBusy, setPaceBusy] = useState(false);
  const [paceOffer, setPaceOffer] = useState(true);
  const [transcriptEditorOpen, setTranscriptEditorOpen] = useState(false);
  const paceAbort = useRef<AbortController | undefined>(undefined);
  const transcriptText = useRef<Promise<string> | undefined>(undefined);
  useEffect(() => {
    setPace(undefined);
    setHearingPace(false);
    setPaceBusy(false);
    setPaceOffer(true);
    transcriptText.current = undefined;
    paceAbort.current?.abort();
    return () => paceAbort.current?.abort();
  }, [entry.id]);
  useEffect(() => setTranscriptEditorOpen(false), [entry.id]);
  function hearPace() {
    if (hearingPace) {
      paceAbort.current?.abort();
      setHearingPace(false);
      return;
    }
    if (!transcriptDocumentId || !transcriptVersionId) {
      setPaceOffer(false);
      return;
    }
    paceAbort.current?.abort();
    const controller = new AbortController();
    paceAbort.current = controller;
    setPaceBusy(true);
    void loadArtifactPreview({
      client,
      documentId: transcriptDocumentId,
      signal: controller.signal,
      versionId: transcriptVersionId,
    })
      .then((preview) => {
        const points = meetingPace(preview.textContent ?? "");
        preview.dispose();
        if (controller.signal.aborted) return;
        if (!points) {
          setPaceOffer(false);
          return;
        }
        setPace(points);
        setHearingPace(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPaceOffer(false);
      })
      .finally(() => {
        if (!controller.signal.aborted) setPaceBusy(false);
      });
  }
  const entryContent = typeof entry.content === "string" ? entry.content : "";
  const tab = meetingReadingTab(file, meeting.summary_ready, entryContent);
  const opensOnLastWords = meetingOpensOnLastWords(
    file,
    meeting.summary_ready,
    entryContent,
  );
  const articleRef = useRef<HTMLElement>(null);
  const heldTranscript = useRef(false);
  // The transcript is what this page shows until the summary exists. Reading
  // it pins that tab, so the summary arriving does not take the place.
  useEffect(() => {
    if (meeting.summary_ready || file === "summary" || file === "transcript")
      return;
    const article = articleRef.current;
    if (!article) return;
    const hold = (event: Event) => {
      if (heldTranscript.current) return;
      const panel = article.querySelector("#meeting-transcript");
      if (!(event.target instanceof Node) || !panel?.contains(event.target))
        return;
      heldTranscript.current = true;
      onSelectTab("transcript");
    };
    article.addEventListener("wheel", hold, { passive: true });
    article.addEventListener("pointerdown", hold);
    article.addEventListener("keydown", hold);
    return () => {
      article.removeEventListener("wheel", hold);
      article.removeEventListener("pointerdown", hold);
      article.removeEventListener("keydown", hold);
    };
  }, [file, meeting.summary_ready, onSelectTab]);
  // A meeting that ended with no decision opens on the last words said.
  useEffect(() => {
    if (!opensOnLastWords) return;
    const article = articleRef.current;
    const scroller = article?.closest<HTMLElement>("[data-meeting-scroll]");
    if (!article || !scroller) return;
    let landed = false;
    const land = () => {
      if (landed) return;
      const panel = article.querySelector("#meeting-transcript");
      if (!panel?.textContent?.trim()) return;
      scroller.scrollTop = scroller.scrollHeight;
      landed = true;
      observer.disconnect();
    };
    const observer = new MutationObserver(land);
    observer.observe(article, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    land();
    return () => observer.disconnect();
  }, [opensOnLastWords, entry.id]);
  const playerHold = useRef<HTMLDivElement>(null);
  const playerTop = useRef<number | undefined>(undefined);
  // The summary is inserted above the recording. A recording already playing
  // stays at the same place on screen; a recording that is waiting does not
  // pull the new summary away.
  useLayoutEffect(() => {
    const player = playerHold.current;
    if (!player) {
      playerTop.current = undefined;
      return;
    }
    const top = player.getBoundingClientRect().top;
    const scroller = player.closest<HTMLElement>("[data-meeting-scroll]");
    if (!meeting.summary_ready) {
      playerTop.current = top;
      return;
    }
    const playing = [...player.querySelectorAll("audio")].some(
      (audio) => !audio.paused && audio.currentTime > 0,
    );
    if (scroller)
      scroller.scrollTop = scrollKeepingTheRecording(
        scroller.scrollTop,
        playerTop.current,
        top,
        playing,
      );
    playerTop.current = undefined;
  }, [meeting.summary_ready]);
  const when = meetingWhen(entry.path);
  const title = meetingTitle(entry, t, locale);
  const whenLabel = when
    ? formatMeetingWhen(when.date, when.time, t, locale)
    : undefined;
  const generatedTitle = meeting.title?.trim() || undefined;
  const heading =
    generatedTitle ??
    (whenLabel ? t(m.meetingHeading, { when: whenLabel }) : entry.title);
  const displayName =
    generatedTitle ??
    (whenLabel ? t(m.meetingNamed, { when: whenLabel }) : entry.title);
  // The bar already owns this recording, so the page must not start a second one.
  const soundStayed = useCarriedMeeting()?.meetingId === entry.id;
  const trackAction = useMeetingActionTrack({
    meetingId: entry.id,
    meetingTitle: title,
    tenantId,
  });
  // Link feedback follows the meeting showing now; switching meetings drops it
  // with the old entry.
  const [linkCopy, setLinkCopy] = useState<{
    entryId: string;
    state: "copied" | "failed";
  }>();
  const linkCopyTimer = useRef<number | undefined>(undefined);
  const summaryCopyTimer = useRef<number | undefined>(undefined);
  function readSpoken(range: string) {
    if (!transcriptDocumentId || !transcriptVersionId) {
      return Promise.resolve([]);
    }
    if (!transcriptText.current) {
      transcriptText.current = loadArtifactPreview({
        client,
        documentId: transcriptDocumentId,
        signal: new AbortController().signal,
        versionId: transcriptVersionId,
      })
        .then((preview) => {
          const text = preview.textContent ?? "";
          preview.dispose();
          return text;
        })
        .catch((error: unknown) => {
          transcriptText.current = undefined;
          throw error;
        });
    }
    return transcriptText.current.then((text) =>
      wordsInTopic(timedTranscriptTurns(text), range),
    );
  }
  const actionsCopyTimer = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(linkCopyTimer.current);
      window.clearTimeout(summaryCopyTimer.current);
      window.clearTimeout(actionsCopyTimer.current);
    };
  }, []);
  function copyLink() {
    window.clearTimeout(linkCopyTimer.current);
    setLinkCopy(undefined);
    void import("@/lib/clipboard")
      .then(({ writeClipboardText }) =>
        writeClipboardText(
          new URL(
            meetingPath(tenantId, entry.id),
            window.location.origin,
          ).toString(),
        ),
      )
      .then(() => {
        setLinkCopy({ entryId: entry.id, state: "copied" });
        linkCopyTimer.current = window.setTimeout(
          () => setLinkCopy(undefined),
          LINK_COPIED_MS,
        );
      })
      .catch(() => setLinkCopy({ entryId: entry.id, state: "failed" }));
  }
  const linkCopyState =
    linkCopy?.entryId === entry.id ? linkCopy.state : undefined;
  // Copy feedback belongs to the section that raised it and to the meeting
  // showing now; switching meetings drops it with the old entry.
  const [actionsCopy, setActionsCopy] = useState<{
    entryId: string;
    index: number;
    state: "copied" | "failed";
  }>();
  // The summary's feedback follows the meeting showing now, as the link's does.
  const [summaryCopy, setSummaryCopy] = useState<{
    entryId: string;
    state: "copied" | "failed";
  }>();
  async function copyActions(index: number, checklist: string) {
    const entryId = entry.id;
    window.clearTimeout(actionsCopyTimer.current);
    setActionsCopy(undefined);
    try {
      const { writeClipboardText } = await import("@/lib/clipboard");
      await writeClipboardText(checklist);
      if (!mountedRef.current) return;
      setActionsCopy({ entryId, index, state: "copied" });
      actionsCopyTimer.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setActionsCopy((current) =>
            current?.entryId === entryId && current.index === index
              ? undefined
              : current,
          );
        }
      }, LINK_COPIED_MS);
    } catch {
      if (mountedRef.current) {
        setActionsCopy({ entryId, index, state: "failed" });
      }
    }
  }
  // The Session page's H1 is a generated recording ID, not a reader title.
  const summaryMarkdown = useMemo(
    () => entryContent.replace(/^#[ \t]+[^\n]*\n?/mu, ""),
    [entryContent],
  );
  const summaryCopyState =
    summaryCopy?.entryId === entry.id ? summaryCopy.state : undefined;
  // Copies the Markdown the summary is rendered from, never a second reading
  // of `entry.content`, so the clipboard says what the view shows.
  function copySummary() {
    window.clearTimeout(summaryCopyTimer.current);
    setSummaryCopy(undefined);
    void import("@/lib/clipboard")
      .then(({ writeClipboardText }) => writeClipboardText(summaryMarkdown))
      .then(() => {
        setSummaryCopy({ entryId: entry.id, state: "copied" });
        summaryCopyTimer.current = window.setTimeout(
          () => setSummaryCopy(undefined),
          LINK_COPIED_MS,
        );
      })
      .catch(() => setSummaryCopy({ entryId: entry.id, state: "failed" }));
  }
  // Keywords, Meeting Summary topics and the outcome lists are shown in
  // place; the rest stays the knowledge document around them.
  const blocks = useMemo(
    () => parseMeetingSummary(summaryMarkdown),
    [summaryMarkdown],
  );
  const followUps = useMemo(
    () =>
      blocks.flatMap((block) =>
        block.kind === "outcomes" && block.title === "To-do list"
          ? followUpTexts(block.outcomes)
          : [],
      ),
    [blocks],
  );
  const followUpChecks = useMeetingFollowUps(
    meeting.capture_id,
    followUps.length > 0,
  );
  const todos = useMemo(
    () => meetingTodoTexts(summaryMarkdown),
    [summaryMarkdown],
  );
  const story = useMemo(
    () => meetingStoryBeats(summaryMarkdown),
    [summaryMarkdown],
  );
  const toldSentence =
    toldPart.sentence && story.map(storySentence).includes(toldPart.sentence)
      ? toldPart.sentence
      : undefined;
  const decisions = useMemo(
    () => meetingDecisions(summaryMarkdown),
    [summaryMarkdown],
  );
  const summaryDocument = (markdown: string) => (
    <ReadOnlyBlockNoteDocumentLoader
      ariaLabel={t(m.summaryDocument)}
      hiddenSectionTitles={meetingSummaryHiddenSectionTitles}
      markdown={markdown}
      presentation="knowledge"
      resolveLink={resolveLink}
    />
  );
  const validCaptureId =
    typeof meeting.capture_id === "string" &&
    meeting.capture_id.trim().length > 0
      ? meeting.capture_id.trim()
      : undefined;
  const [splitMemoOpen, setSplitMemoOpen] = useState(false);
  const [privacyShareOpen, setPrivacyShareOpen] = useState(false);
  const [transcriptMode, setTranscriptMode] = useState<
    "reading" | "correcting"
  >("reading");
  const [workspaceEntryId, setWorkspaceEntryId] = useState(entry.id);
  if (workspaceEntryId !== entry.id) {
    setWorkspaceEntryId(entry.id);
    setPrivacyShareOpen(false);
    setTranscriptMode("reading");
  }
  const tabs = MEETING_TABS;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  function handleTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = tabs[nextIndex];
    if (!next) return;
    onSelectTab(next.id);
    tabRefs.current[nextIndex]?.focus();
  }
  const aiFollowUpItems: ActionMenuItem[] = [
    {
      icon: <Icon icon={Message01Icon} size={14} />,
      id: "meeting-ask-recording",
      label: t(m.askRecording),
      onSelect: () => void navigate(askMeetingPath(tenantId, entry.id)),
    },
    ...(todos.length > 0 && anotherMe.data?.room_id
      ? [
          {
            icon: <Icon icon={AlarmClockIcon} size={14} />,
            id: "meeting-todos-reminders",
            label: t(m.turnTodosIntoReminders),
            onSelect: () =>
              void navigate(meetingRemindersPath(tenantId, entry.id)),
          },
        ]
      : []),
    ...(meeting.summary_ready && story.length > 0
      ? [
          {
            icon: <Icon icon={BookOpen01Icon} size={14} />,
            id: "meeting-tell-story",
            label: t(m.tellThisStory),
            onSelect: () => void navigate(meetingStoryPath(tenantId, entry.id)),
          },
        ]
      : []),
    ...(meeting.summary_ready && decisions.length > 0
      ? [
          {
            icon: <Icon icon={CheckListIcon} size={14} />,
            id: "meeting-carry-decision",
            label: t(m.carryDecision),
            onSelect: () =>
              void navigate(carryDecisionPath(tenantId, entry.id)),
          },
        ]
      : []),
  ];

  const aiSectionItems: ActionMenuItem[] =
    aiFollowUpItems.length > 1
      ? [
          {
            children: aiFollowUpItems,
            icon: <Icon icon={SparklesIcon} size={14} />,
            id: "meeting-ai-follow-ups",
            label: t(m.meetingAiFollowUps),
          },
        ]
      : aiFollowUpItems;

  const saveAndDownloadItems: ActionMenuItem[] = meeting.summary_ready
    ? [
        {
          icon: <Icon icon={FileAddIcon} size={14} />,
          id: "meeting-keep-as-page",
          label: t(m.keepAsPage),
          onSelect: () => void navigate(keepMeetingPath(tenantId, entry.id)),
        },
        {
          icon: <Icon icon={Download04Icon} size={14} />,
          id: "meeting-download-summary",
          label: t(m.downloadSummary),
          onSelect: () => {
            const content = formatDownloadableMeetingSummary({
              rawContent: entryContent,
              summaryMarkdown,
              title: heading,
              whenLabel,
              labels: {
                nextSteps: t(meetingsExtrasMessages.nextSteps),
                formatMeta: (meta) =>
                  t(meetingsExtrasMessages.nextStepMeta, { meta }),
                metaSeparator: t(meetingsExtrasMessages.nextStepMetaSeparator),
              },
            });
            triggerArtifactDownload(
              new Blob([content], {
                type: "text/markdown;charset=utf-8",
              }),
              "summary.md",
            );
          },
        },
      ]
    : [];

  const actionMenuSections: MenuSection[] = [
    ...(aiSectionItems.length > 0 ? [{ items: aiSectionItems }] : []),
    ...(saveAndDownloadItems.length > 0
      ? [
          {
            items: saveAndDownloadItems,
            label: t(m.meetingSaveAndDownloadSection),
          },
        ]
      : []),
    {
      danger: true,
      items: [
        {
          danger: true,
          description: t(m.hideThisMeetingDescription),
          icon: <Icon icon={ViewOffIcon} size={14} />,
          id: "meeting-hide",
          label: t(m.hideThisMeeting),
          onSelect: () => setDeleting(true),
          voiceRisk: "never",
        },
      ],
    },
  ];
  return (
    <article
      aria-label={t(m.meeting)}
      className={`meeting-document mx-auto w-full px-5 py-7 md:px-10 ${splitMemoOpen && tab !== "memo" ? "max-w-6xl" : "max-w-4xl"}`}
      data-meeting-surface
      ref={articleRef}
    >
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-[12rem] flex-1">
          <h2 className="break-words text-[20px] font-semibold leading-[1.3] tracking-[-0.015em] text-app-ink">
            {heading}
          </h2>
          <p className="mt-1 text-xs text-app-muted">
            {generatedTitle && whenLabel
              ? `${whenLabel} · ${t(m.readOnly)}`
              : t(m.readOnly)}
          </p>
          {toldSentence ? (
            <p className="mt-3 text-sm text-app-ink">
              <span className="text-app-muted">
                {t(m.partYouWouldTellSentence)}{" "}
              </span>
              {toldSentence}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {linkCopyState === "copied" ? (
            <span className="text-xs leading-4 text-app-muted" role="status">
              {t(commonMessages.copied)}
            </span>
          ) : null}
          {linkCopyState === "failed" ? (
            <span className="text-xs leading-4 text-app-danger" role="alert">
              {t(m.copyFailed)}
            </span>
          ) : null}
          <Button onClick={copyLink} size="compact" tone="ghost">
            {t(m.copyLink)}
          </Button>
          {meeting.summary_ready ? (
            <>
              {validCaptureId ? (
                <Button
                  onClick={() => setPrivacyShareOpen(true)}
                  size="compact"
                  tone="ghost"
                >
                  {t(mwEntry.shareAction)}
                </Button>
              ) : null}
              <MeetingShareAction
                entry={entry}
                key={entry.id}
                tenantId={tenantId}
              />
            </>
          ) : null}
          {onAskAnotherMe ? (
            <Button onClick={onAskAnotherMe} size="compact" tone="secondary">
              {t(m.askAnotherMe)}
            </Button>
          ) : null}
          <ActionMenu
            label={t(m.meetingActions)}
            menuClassName="app-popover-card fixed z-[100] w-[252px] p-1"
            sections={actionMenuSections}
          />
        </div>
      </header>
      {deleting ? (
        <HideMeetingDialog
          captureId={meeting.capture_id}
          name={displayName}
          onClose={() => setDeleting(false)}
          onHidden={onHidden}
          tenantId={tenantId}
        />
      ) : null}
      {privacyShareOpen && validCaptureId ? (
        <Suspense fallback={null}>
          <LazyMeetingPrivacyShareDialog
            captureId={validCaptureId}
            onClose={() => setPrivacyShareOpen(false)}
            summaryMarkdown={summaryMarkdown}
            tenantId={tenantId}
            title={heading}
          />
        </Suspense>
      ) : null}
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-app-border">
        <div
          aria-label={t(m.views)}
          className="flex items-center gap-5"
          role="tablist"
        >
          {tabs.map((item, index) => (
            <button
              aria-controls={`meeting-${item.id}`}
              aria-selected={tab === item.id}
              className={`-mb-px border-b-2 px-0 pb-2.5 pt-1 text-[14px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
                tab === item.id
                  ? "border-app-ink text-app-ink"
                  : "border-transparent text-app-muted hover:text-app-ink"
              }`}
              id={`meeting-tab-${item.id}`}
              key={item.id}
              onClick={() => onSelectTab(item.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              role="tab"
              tabIndex={tab === item.id ? 0 : -1}
              type="button"
            >
              {t(item.label)}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 pb-1.5">
          {tab !== "memo" && validCaptureId ? (
            <span className="hidden lg:inline-flex">
              <Button
                aria-pressed={splitMemoOpen}
                data-voice-readonly=""
                onClick={() => setSplitMemoOpen((current) => !current)}
                size="compact"
                tone={splitMemoOpen ? "secondary" : "ghost"}
              >
                {t(
                  splitMemoOpen
                    ? mwEntry.splitViewExit
                    : mwEntry.splitViewToggle,
                )}
              </Button>
            </span>
          ) : null}
          {tab === "summary" && meeting.summary_ready && pageT ? (
            <Button
              size="compact"
              tone="secondary"
              onClick={() => {
                const content = formatDownloadableMeetingSummary({
                  rawContent: entryContent,
                  summaryMarkdown,
                  title: heading,
                  whenLabel,
                  labels: {
                    nextSteps: pageT(meetingsExtrasMessages.nextSteps),
                    formatMeta: (meta) =>
                      pageT(meetingsExtrasMessages.nextStepMeta, { meta }),
                    metaSeparator: pageT(
                      meetingsExtrasMessages.nextStepMetaSeparator,
                    ),
                  },
                });
                triggerArtifactDownload(
                  new Blob([content], {
                    type: "text/markdown;charset=utf-8",
                  }),
                  "summary.md",
                );
              }}
            >
              {t(m.downloadSummary)}
            </Button>
          ) : null}
        </div>
      </div>
      <div
        aria-labelledby={`meeting-tab-${tab}`}
        className={
          splitMemoOpen && tab !== "memo" && validCaptureId
            ? "relative min-h-96 pt-5 lg:pr-96"
            : "pt-5"
        }
        id={`meeting-${tab}`}
        role="tabpanel"
      >
        {tab === "summary" && validCaptureId ? (
          <Suspense fallback={null}>
            <LazyMeetingSummaryControls
              captureId={validCaptureId}
              entryId={entry.id}
              key={`${tenantId}:${validCaptureId}`}
              summaryReady={meeting.summary_ready}
              tenantId={tenantId}
            />
          </Suspense>
        ) : null}
        {tab === "memo" && validCaptureId ? (
          <Suspense fallback={null}>
            <LazyMeetingMemoPanel
              captureId={validCaptureId}
              key={`${tenantId}:${validCaptureId}`}
              tenantId={tenantId}
            />
          </Suspense>
        ) : null}
        {tab === "summary" ? (
          meeting.summary_ready && !pageT ? (
            <DocumentBodySkeleton />
          ) : meeting.summary_ready ? (
            <>
              {summaryMarkdown.trim() || summaryCopyState ? (
                <div className="mb-3 flex flex-wrap items-center justify-end gap-2">
                  {summaryCopyState === "copied" ? (
                    <span
                      className="text-xs leading-4 text-app-muted"
                      role="status"
                    >
                      {t(commonMessages.copied)}
                    </span>
                  ) : null}
                  {summaryCopyState === "failed" ? (
                    <span
                      className="text-xs leading-4 text-app-danger"
                      role="alert"
                    >
                      {t(m.copyFailed)}
                    </span>
                  ) : null}
                  {summaryMarkdown.trim() ? (
                    <Button
                      onClick={copySummary}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.copySummary)}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {/* One reading surface: the table of contents reads every
                  heading inside it, the card's included. */}
              <article
                aria-label={t(m.meetingSummary)}
                className="[&>article:not(:first-child)]:pt-0 [&>article:not(:last-child)]:pb-0"
                data-content-renderer="blocknote"
                data-editable="false"
              >
                {blocks.map((block, index) =>
                  block.kind === "overview" ? (
                    <div
                      className="meeting-lead-overview mb-5 rounded-r-lg border-l-[3px] border-lake-500 bg-lake-500/8 px-3.5 py-2.5"
                      key={index}
                    >
                      {summaryDocument(block.markdown)}
                    </div>
                  ) : block.kind === "markdown" ? (
                    <Fragment key={index}>
                      {summaryDocument(block.markdown)}
                    </Fragment>
                  ) : block.kind === "keywords" ? (
                    <MeetingKeywords
                      key={index}
                      keywords={block.keywords}
                      title={block.title}
                    />
                  ) : block.kind === "topics" ? (
                    <MeetingOverviewCard
                      pageT={pageT ?? undefined}
                      key={index}
                      onPlayTopic={
                        hasRecording
                          ? (at) =>
                              setPlayFromState((current) => ({
                                at,
                                entryId: entry.id,
                                request: (current?.request ?? 0) + 1,
                              }))
                          : undefined
                      }
                      onReadSpoken={hasTranscript ? readSpoken : undefined}
                      topics={block.topics}
                    />
                  ) : block.kind === "nextSteps" ? (
                    <MeetingNextSteps
                      key={index}
                      steps={block.steps}
                      pageT={pageT}
                    />
                  ) : (
                    <MeetingOutcomes
                      checks={
                        block.title === TODO_LIST_TITLE && followUps.length > 0
                          ? {
                              checked: followUpChecks.checked,
                              onToggle: followUpChecks.toggle,
                              ready: followUpChecks.ready,
                            }
                          : undefined
                      }
                      copyStatus={
                        actionsCopy?.entryId === entry.id &&
                        actionsCopy.index === index
                          ? actionsCopy.state
                          : undefined
                      }
                      key={index}
                      onCopyActions={(checklist) =>
                        void copyActions(index, checklist)
                      }
                      onTrack={trackAction}
                      outcomes={block.outcomes}
                      title={
                        block.title === TODO_LIST_TITLE
                          ? (pageT?.(meetingsExtrasMessages.todoList) ??
                            block.title)
                          : block.title
                      }
                    />
                  ),
                )}
              </article>
            </>
          ) : summaryStatus === "unavailable" ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-app-muted">
                  {t(m.summaryUnavailable)}
                </p>
                {meeting.can_regenerate ? (
                  <Button
                    disabled={regeneratingThis}
                    onClick={() => {
                      if (regeneratingThis) return;
                      regenerate.mutate({ entryId: entry.id });
                    }}
                    size="compact"
                    tone="secondary"
                  >
                    {t(
                      regeneratingThis
                        ? m.regeneratingSummary
                        : m.regenerateSummary,
                    )}
                  </Button>
                ) : null}
              </div>
              {regenerateFailed ? (
                <p className="text-sm text-app-danger" role="alert">
                  {t(m.regenerateSummaryFailed)}
                </p>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-app-muted" role="status">
              {t(m.summaryPending)}
            </p>
          )
        ) : null}
        {/* Keep a single mounted player across tab switches so playback and
            transcript time sync are never interrupted. */}
        {soundStayed || !recordingDocumentId || !recordingVersionId ? null : (
          <div
            className={tab === "summary" ? "mt-8" : "mb-4"}
            data-meeting-player
            ref={playerHold}
          >
            <MeetingVersionReader
              key={`${recordingDocumentId}:${recordingVersionId}`}
              accountId={accountId}
              carry={{
                href: meetingPath(tenantId, entry.id),
                title,
              }}
              continueRecording={continueRecording}
              documentId={recordingDocumentId}
              filename={recordingFilename}
              hearingPace={hearingPace}
              meetingId={entry.id}
              onHearPace={paceOffer && hasTranscript ? hearPace : undefined}
              onRecordingEnded={onRecordingEnded}
              onTime={(seconds) =>
                setSpokenState({ entryId: entry.id, seconds })
              }
              pace={hearingPace ? pace : undefined}
              paceBusy={paceBusy}
              playFrom={playFrom}
              sessionTitle={title}
              startAt={startAt}
              variant="player"
              versionId={recordingVersionId}
            />
          </div>
        )}
        {tab === "transcript" ? (
          <>
            {validCaptureId ? (
              <Suspense fallback={null}>
                <LazyMeetingTranscriptCorrector
                  captureId={validCaptureId}
                  key={`${tenantId}:${validCaptureId}`}
                  mode={transcriptMode}
                  onModeChange={setTranscriptMode}
                  onSeek={
                    hasRecording
                      ? (seconds) =>
                          setPlayFromState((current) => ({
                            at: seconds,
                            entryId: entry.id,
                            request: (current?.request ?? 0) + 1,
                          }))
                      : undefined
                  }
                  spokenSeconds={spokenSeconds}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {transcriptDocumentId && transcriptVersionId ? (
              <>
                {transcriptMode === "reading" || !validCaptureId ? (
                  <MeetingVersionReader
                    key={`${transcriptDocumentId}:${transcriptVersionId}`}
                    captureId={meeting.capture_id}
                    documentId={transcriptDocumentId}
                    filename="transcript.md"
                    meetingLineUrl={(seconds) =>
                      new URL(
                        meetingLineOpenUrl(
                          meetingPath(tenantId, entry.id),
                          seconds,
                        ),
                        window.location.origin,
                      ).toString()
                    }
                    onEditTranscript={() =>
                      setTranscriptEditorOpen((open) => !open)
                    }
                    spokenSeconds={spokenSeconds}
                    transcriptEditorOpen={transcriptEditorOpen}
                    variant="document"
                    versionId={transcriptVersionId}
                  />
                ) : null}
                {transcriptEditorOpen ? (
                  <MeetingTranscriptEditor
                    client={client}
                    recordingDocumentId={
                      hasRecording ? recordingDocumentId : undefined
                    }
                    recordingFilename={recordingFilename}
                    recordingVersionId={
                      hasRecording ? recordingVersionId : undefined
                    }
                    transcriptDocumentId={transcriptDocumentId}
                    transcriptVersionId={transcriptVersionId}
                  />
                ) : null}
              </>
            ) : (
              <p className="text-sm text-app-muted">{t(m.fileUnavailable)}</p>
            )}
          </>
        ) : null}
        {splitMemoOpen && tab !== "memo" && validCaptureId ? (
          <div className="hidden lg:absolute lg:top-5 lg:right-0 lg:block lg:w-80">
            <Suspense fallback={null}>
              <LazyMeetingMemoPanel
                captureId={validCaptureId}
                compact
                key={`${tenantId}:${validCaptureId}`}
                tenantId={tenantId}
              />
            </Suspense>
          </div>
        ) : null}
      </div>
    </article>
  );
}

/**
 * A meeting file read from its exact Version: the recording as a player row,
 * the transcript as the tab's document, each with its own download.
 */
function MeetingVersionReader({
  accountId,
  captureId,
  carry,
  continueRecording,
  documentId,
  versionId,
  filename,
  hearingPace,
  meetingId,
  onRecordingEnded,
  onTime,
  playFrom,
  spokenSeconds,
  onHearPace,
  pace,
  paceBusy,
  sessionTitle,
  meetingLineUrl,
  onEditTranscript,
  startAt,
  transcriptEditorOpen,
  variant,
}: {
  /** Whose listening positions the player remembers. */
  accountId?: string;
  /** The recording whose named voices replace Speaker N in the transcript. */
  captureId?: string;
  /** Where a playing recording can keep going once this page closes. */
  carry?: { href: string; title: string };
  /** This recording is the next one from the day, so it starts playing. */
  continueRecording?: boolean;
  documentId: string;
  versionId: string;
  filename: string;
  /** The recording is following how densely the room spoke. */
  hearingPace?: boolean;
  /** Tells the player which meeting it is playing, so its speed starts over. */
  meetingId?: string;
  /** The recording reached its end, so the day can continue. */
  onRecordingEnded?: () => void;
  onTime?: (seconds: number) => void;
  /** A topic asked the recording to start at this moment. */
  playFrom?: { at: number; request: number };
  /** Playhead on the transcript tab, so the spoken turn can be marked. */
  spokenSeconds?: number;
  /** Starts or stops hearing the recording at the pace the room spoke. */
  onHearPace?: () => void;
  pace?: readonly MeetingPacePoint[];
  paceBusy?: boolean;
  /** The meeting's name for the browser's media controls. */
  sessionTitle?: string;
  /** Where a copied spoken line can be opened, given its recording offset. */
  meetingLineUrl?: (startSeconds: number) => string;
  /** Opens the recording at a copied line instead of the remembered place. */
  startAt?: number;
  onEditTranscript?: () => void;
  transcriptEditorOpen?: boolean;
  variant: "player" | "document";
}) {
  const { client } = useTeamHubRuntime();
  const speakerNames = useSpeakerNames(captureId);
  const [carrySession] = useState(currentMeetingPlaybackSession);
  const t = useT();
  const [preview, setPreview] = useState<LoadedArtifactPreview>();
  const previewRef = useRef(preview);
  const carriedPreviewRef = useRef<LoadedArtifactPreview | undefined>(
    undefined,
  );
  const carryRef = useRef(carry);
  useEffect(() => {
    previewRef.current = preview;
    carryRef.current = carry;
  });
  const [loadFailure, setLoadFailure] = useState<{
    action: "load" | "download";
    failure: unknown;
  }>();
  const error = loadFailure
    ? formatMeetingPreviewError(
        loadFailure.failure,
        variant,
        loadFailure.action,
      )
    : undefined;
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  // Copying needs the transcript's text, not just its Version metadata; the
  // Download control takes the raw body instead.
  const transcriptText =
    variant === "document" && preview?.textContent
      ? nameTranscriptSpeakers(preview.textContent, speakerNames)
      : undefined;
  const transcriptRoot = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState(0);
  const turns = useMemo(
    () => (transcriptText ? meetingTranscriptTurns(transcriptText) : []),
    [transcriptText],
  );
  const cues = useMemo(
    () => (transcriptText ? meetingTranscriptCues(transcriptText) : []),
    [transcriptText],
  );
  const spokenIndex =
    spokenSeconds === undefined
      ? undefined
      : spokenTurnIndex(cues, spokenSeconds);
  const speakers = useMemo(
    () => (transcriptText ? meetingSpeakers(transcriptText) : []),
    [transcriptText],
  );
  const [partSpeaker, setPartSpeaker] = useState<string>();
  const partLines = useMemo(
    () =>
      transcriptText && partSpeaker
        ? meetingSpeakerPart(transcriptText, partSpeaker, t)
        : [],
    [partSpeaker, t, transcriptText],
  );
  useEffect(() => setPartSpeaker(undefined), [transcriptText]);
  const floor = useMemo(
    () => (transcriptText ? meetingFloor(transcriptText) : undefined),
    [transcriptText],
  );
  const match = useMemo(
    () => searchMeetingTranscript(turns, query),
    [query, turns],
  );
  const searching = query.trim() !== "";
  useEffect(() => {
    if (variant !== "document") return;
    const root = transcriptRoot.current;
    if (!root) return;
    const apply = () => markSpokenTurn(root, spokenIndex, turns.length);
    apply();
    // The transcript renders after this effect, so the mark follows the blocks.
    const observer = new MutationObserver(apply);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [spokenIndex, turns.length, variant]);
  useEffect(() => {
    if (variant !== "document" || spokenIndex === undefined || searching)
      return;
    const root = transcriptRoot.current;
    if (!root) return;
    const frame = requestAnimationFrame(() =>
      scrollMeetingTranscriptTurn(root, spokenIndex, turns.length),
    );
    return () => cancelAnimationFrame(frame);
  }, [searching, spokenIndex, turns.length, variant]);
  // A new query starts at its first match; a shorter result list clamps a
  // position left over from the previous query.
  const current = match.count ? Math.min(position, match.count - 1) : 0;
  useEffect(() => setPosition(0), [query]);
  useEffect(() => {
    if (!searching || !match.count) return;
    const root = transcriptRoot.current;
    if (!root) return;
    let cleanup = () => {};
    const apply = () => {
      cleanup();
      cleanup = applyMeetingTranscriptMarks({
        current,
        match,
        root,
        turns,
      });
    };
    apply();
    // The document renders lazily, so the marks follow its blocks appearing.
    const observer = new MutationObserver(apply);
    observer.observe(root, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    return () => {
      observer.disconnect();
      cleanup();
    };
  }, [current, match, searching, turns]);
  const currentTurn = match.count ? match.indices[current] : undefined;
  useEffect(() => {
    if (!searching || currentTurn === undefined) return;
    const root = transcriptRoot.current;
    if (!root) return;
    const frame = requestAnimationFrame(() =>
      scrollMeetingTranscriptTurn(root, currentTurn, turns.length),
    );
    return () => cancelAnimationFrame(frame);
  }, [currentTurn, searching, turns.length]);
  const [copyState, setCopyState] = useState<"copied" | "failed">();
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  function copyTranscript() {
    if (!transcriptText) return;
    window.clearTimeout(copyTimer.current);
    setCopyState(undefined);
    const copied = partSpeaker
      ? meetingSpeakerPartText(partLines)
      : meetingTranscriptText(transcriptText);
    void import("@/lib/clipboard")
      .then(({ writeClipboardText }) => writeClipboardText(copied))
      .then(() => {
        setCopyState("copied");
        copyTimer.current = window.setTimeout(
          () => setCopyState(undefined),
          LINK_COPIED_MS,
        );
      })
      .catch(() => setCopyState("failed"));
  }
  const transfer = useRef<AbortController | null>(null);
  const siblingRetries = useRef(0);
  useEffect(() => {
    if (!hasNonEmptyId(documentId) || !hasNonEmptyId(versionId)) {
      setPreview(undefined);
      setCopyState(undefined);
      setLoadFailure(undefined);
      return;
    }
    const controller = new AbortController();
    transfer.current = controller;
    let loadedPreview: LoadedArtifactPreview | undefined;
    setPreview(undefined);
    setCopyState(undefined);
    setLoadFailure(undefined);
    void loadArtifactPreview({
      client,
      documentId,
      versionId,
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) {
          result.dispose();
          return;
        }
        loadedPreview = result;
        setPreview(result);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        // The preview cache drops every load when another file is refused,
        // and the recording and transcript load side by side here. A load
        // cancelled by its sibling retries instead of showing an error.
        if (
          failure instanceof DOMException &&
          failure.name === "AbortError" &&
          siblingRetries.current < 2
        ) {
          siblingRetries.current += 1;
          setAttempt((value) => value + 1);
          return;
        }
        setLoadFailure({ action: "load", failure });
      });
    return () => {
      controller.abort();
      if (loadedPreview !== carriedPreviewRef.current) loadedPreview?.dispose();
    };
  }, [client, documentId, variant, versionId, attempt]);
  async function download() {
    const signal = transfer.current?.signal;
    if (!preview || !signal || signal.aborted) return;
    setDownloading(true);
    try {
      triggerArtifactDownload(
        await downloadArtifactPreview({
          client,
          preview,
          signal,
        }),
        filename,
      );
    } catch (failure) {
      if (!signal.aborted) setLoadFailure({ action: "download", failure });
    } finally {
      if (!signal.aborted) setDownloading(false);
    }
  }
  const header = (
    <div className="mb-3 flex flex-wrap items-center justify-end gap-2">
      {variant === "document" ? (
        <>
          {copyState === "copied" ? (
            <span className="text-xs leading-4 text-app-muted" role="status">
              {t(commonMessages.copied)}
            </span>
          ) : null}
          {copyState === "failed" ? (
            <span className="text-xs leading-4 text-app-danger" role="alert">
              {t(m.copyFailed)}
            </span>
          ) : null}
          <Button
            disabled={!transcriptText}
            onClick={copyTranscript}
            size="compact"
            tone="secondary"
          >
            {partSpeaker ? t(m.copyThisPart) : t(m.copyTranscript)}
          </Button>
          {onEditTranscript ? (
            <Button
              data-voice-close={transcriptEditorOpen || undefined}
              onClick={onEditTranscript}
              size="compact"
              tone={transcriptEditorOpen ? "secondary" : "ghost"}
            >
              {t(
                transcriptEditorOpen
                  ? m.closeTranscriptEditor
                  : m.editTranscript,
              )}
            </Button>
          ) : null}
        </>
      ) : null}
      <Button
        aria-label={t(m.downloadFile, { filename })}
        size="compact"
        tone="secondary"
        disabled={!preview || downloading}
        onClick={() => void download()}
      >
        {t(variant === "player" ? m.downloadRecording : m.downloadTranscript)}
      </Button>
    </div>
  );
  const body = error ? (
    <div className="text-sm text-app-danger" role="alert">
      {error}{" "}
      <Button
        onClick={() => setAttempt((value) => value + 1)}
        size="compact"
        tone="secondary"
      >
        {t(commonMessages.retry)}
      </Button>
    </div>
  ) : !preview ? (
    <p className="text-sm text-app-muted" role="status">
      {t(variant === "player" ? m.loadingRecording : m.loadingTranscript)}
    </p>
  ) : preview.decision.kind === "download" ? (
    <p className="text-sm text-app-muted">{t(m.previewUnavailable)}</p>
  ) : (
    <ArtifactContentRendererLoader
      kind={preview.decision.kind}
      filename={filename}
      mediaType={preview.version.media_type}
      blob={preview.blob}
      objectUrl={preview.objectUrl}
      previewUrl={preview.previewUrl}
      textContent={transcriptText ?? preview.textContent}
      sourceSizeBytes={preview.sourceSizeBytes}
      presentation="knowledge"
    />
  );
  const searchBar =
    variant === "document" ? (
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="flex h-8 min-w-0 flex-1 basis-56 items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-muted-foreground transition-colors hover:border-border-hover focus-within:border-foreground focus-within:ring-2 focus-within:ring-ring/40">
          <Icon icon={Search01Icon} size={14} />
          <input
            aria-label={t(m.searchTranscript)}
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder disabled:opacity-60"
            disabled={!transcriptText}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (event.key !== "Escape" || !query) return;
              event.preventDefault();
              setQuery("");
            }}
            placeholder={t(m.searchTranscript)}
            role="searchbox"
            type="text"
            value={query}
          />
          {query ? (
            <button
              aria-label={t(m.clearTranscriptSearch)}
              className="flex size-8 shrink-0 items-center justify-center rounded-full hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => setQuery("")}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </label>
        {searching ? (
          <span className="text-xs tabular-nums text-app-muted" role="status">
            {match.count
              ? t(m.matchCount, { count: match.count })
              : t(m.noMatches)}
          </span>
        ) : null}
        {searching && match.count ? (
          <span className="text-xs tabular-nums text-app-muted">
            {t(m.matchPosition, { current: current + 1, count: match.count })}
          </span>
        ) : null}
        <Button
          aria-label={t(m.previousMatch)}
          disabled={!match.count}
          onClick={() =>
            setPosition(previousMatchPosition(current, match.count))
          }
          size="compactIcon"
          tone="ghost"
        >
          <Icon icon={ArrowUp01Icon} size={14} />
        </Button>
        <Button
          aria-label={t(m.nextMatch)}
          disabled={!match.count}
          onClick={() => setPosition(nextMatchPosition(current, match.count))}
          size="compactIcon"
          tone="ghost"
        >
          <Icon icon={ArrowDown01Icon} size={14} />
        </Button>
      </div>
    ) : null;
  function onCopyTranscript(event: ClipboardEvent<HTMLDivElement>) {
    if (!transcriptText || !meetingLineUrl) return;
    const line = copiedMeetingLine(
      meetingCopiedLines(transcriptText),
      window.getSelection()?.toString() ?? "",
    );
    if (!line) return;
    event.preventDefault();
    event.clipboardData.setData(
      "text/plain",
      copiedMeetingLineText(line, meetingLineUrl(line.startSeconds)),
    );
  }
  if (variant === "player") {
    if (error)
      return (
        <section
          aria-label={t(m.recording)}
          className="flex items-center gap-3 rounded-xl border border-app-border bg-app-surface px-3 py-2.5 text-sm"
        >
          <span className="min-w-0 flex-1 text-app-danger" role="alert">
            {error}
          </span>
          <Button
            onClick={() => setAttempt((value) => value + 1)}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </section>
      );
    const playable =
      preview?.objectUrl &&
      preview.decision.kind === "media" &&
      preview.version.media_type.toLowerCase().startsWith("audio/");
    return (
      <MeetingAudioPlayer
        accountId={accountId}
        downloadDisabled={!preview || downloading}
        filename={filename}
        hearingPace={hearingPace}
        mediaType={preview?.version.media_type}
        meetingId={meetingId}
        onDownload={() => void download()}
        onLeavePlayback={(leave) => {
          const request = carryRef.current;
          const loaded = previewRef.current;
          if (!request || !meetingId) return;
          const draft = carriedMeetingFromLeave(
            {
              accountId,
              filename,
              href: request.href,
              mediaType: loaded?.version.media_type,
              meetingId,
              playback: loaded?.objectUrl
                ? { dispose: loaded.dispose, url: loaded.objectUrl }
                : undefined,
              title: request.title,
            },
            leave,
          );
          if (draft && carryMeeting(draft, carrySession)) {
            carriedPreviewRef.current = loaded;
          }
        }}
        onRecordingEnded={onRecordingEnded}
        onTime={onTime}
        playFrom={playFrom}
        onHearPace={onHearPace}
        pace={pace}
        paceBusy={paceBusy}
        sessionTitle={sessionTitle}
        startAt={startAt}
        src={playable ? preview.objectUrl : undefined}
        startAtBeginning={continueRecording}
        status={
          !preview
            ? t(commonMessages.loading)
            : playable
              ? undefined
              : t(m.previewUnavailableListen)
        }
      />
    );
  }
  return (
    <>
      {partSpeaker ? null : searchBar}
      {header}
      {floor ? <MeetingFloorStrip floor={floor} /> : null}
      <MeetingSpeakerPart
        lines={partLines}
        onSelect={setPartSpeaker}
        speaker={partSpeaker}
        speakers={speakers}
      />
      {partSpeaker ? null : (
        <div onCopy={onCopyTranscript} ref={transcriptRoot}>
          {body}
        </div>
      )}
    </>
  );
}

const RAW_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,}$/u;

function isNotFoundArtifactFailure(failure: unknown): boolean {
  if (failure instanceof TeamHubError) {
    const code = failure.code.trim().toUpperCase();
    if (
      failure.status === 404 ||
      code === "NOT_FOUND" ||
      code === "RESOURCE_NOT_FOUND"
    ) {
      return true;
    }
  }
  if (failure instanceof Error) {
    const trimmed = failure.message.trim();
    return trimmed === "NOT_FOUND" || trimmed === "RESOURCE_NOT_FOUND";
  }
  return false;
}

function formatMeetingPreviewError(
  failure: unknown,
  variant: "document" | "player",
  action: "load" | "download" = "load",
): string {
  if (isNotFoundArtifactFailure(failure)) {
    return translate(
      variant === "player" ? m.recordingNotFound : m.fileNotFound,
    );
  }
  const fallback =
    action === "download"
      ? translate(m.downloadFailed)
      : translate(
          variant === "player" ? m.recordingUnavailable : m.fileUnavailable,
        );
  return formatSafePreviewLoadError(failure, fallback);
}

/** Maps raw backend codes (such as 404 / NOT_FOUND) to localized reader copy. */
export function formatMeetingArtifactError(
  failure: unknown,
  variant: "document" | "player",
  action: "load" | "download" = "load",
): string {
  if (isNotFoundArtifactFailure(failure)) {
    return translate(
      variant === "player" ? m.recordingNotFound : m.fileNotFound,
    );
  }
  const fallback =
    action === "download"
      ? translate(m.downloadFailed)
      : translate(
          variant === "player" ? m.recordingUnavailable : m.fileUnavailable,
        );
  if (isRawJsRuntimeError(failure)) {
    return fallback;
  }
  if (failure instanceof TeamHubError) {
    return formatSafePreviewLoadError(failure, fallback);
  }
  if (failure instanceof Error) {
    const trimmed = failure.message.trim();
    if (trimmed.length > 0 && !RAW_ERROR_CODE_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}
