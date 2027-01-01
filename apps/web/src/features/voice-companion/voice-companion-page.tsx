import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  AudioWave01Icon,
  Globe02Icon,
  HeadphonesIcon,
  Mic01Icon,
} from "@hugeicons/core-free-icons";
import {
  isCancelledError,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Link,
  useInRouterContext,
  useParams,
  useSearchParams,
} from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { BotFmControls } from "@/features/bot-fm/bot-fm-controls";
import { registerBotFmExclusiveAudioListener } from "@/features/bot-fm/store";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import {
  anotherMeQueryKey,
  anotherMeQueryOptions,
  invalidateRoutineQueries,
  roomRoutinesQueryKey,
  roomRoutinesQueryOptions,
} from "@/features/rooms/room-queries";
import {
  setMeetingCoachEnabled,
  useMeetingCoachEnabled,
} from "./meeting-coach-toggle";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { createTeamHubMessageContent } from "@/features/teamhub/teamhub-message-content";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubPocketNotePage,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { getLanguage } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  createVoiceCompanionClient,
  VoiceCompanionApiError,
  type VoiceCompanionClient,
} from "./api";
import { CommutePodcastPlayer } from "./commute-podcast-player";
import { MeetingCoachSidebar } from "./meeting-coach-sidebar";
import {
  useAssignVoiceRoleMutation,
  useDeleteVoiceMutation,
  useGenerateBriefingMutation,
  useLatestBriefing,
  useMeetingCoachState,
  usePinCoachCardMutation,
  usePlaybackControlMutation,
  useRegisterVoiceMutation,
  useResetMeetingCoachMutation,
  useToggleCoachQuietModeMutation,
  useVoiceRegistry,
} from "./queries";
import type {
  BargeInHandoffPayload,
  BargeInReceipt,
  BriefingContextCounts,
  BriefingInput,
  BriefingPodcastStyle,
  BriefingRoutineState,
  MeetingCoachStateSnapshot,
  PlaybackCommandRequest,
  RegisterVoiceProfileRequest,
  VoiceProfileRole,
  VoiceRegistrySnapshot,
} from "./types";
import { VoiceCloneStudio } from "./voice-clone-studio";
import { voiceCompanionStrings as m } from "./voice-companion.messages";
import { voiceCompanionUxMessages as ux } from "./voice-companion-ux.messages";

const LazyWorldRadioStage = lazy(() =>
  import("@/features/world-radio/world-radio-page").then((mod) => ({
    default: mod.WorldRadioPage,
  })),
);
const LazyBriefingActionHomeBar = lazy(() =>
  import("@/features/action-home/action-home-hosts").then((mod) => ({
    default: mod.BriefingActionHomeBar,
  })),
);

type PrimaryWorkspaceTab = "briefing" | "bot-fm" | "studio" | "world-radio";

function parseWorkspaceTab(raw: string | null): PrimaryWorkspaceTab {
  if (
    raw === "bot-fm" ||
    raw === "briefing" ||
    raw === "studio" ||
    raw === "world-radio"
  ) {
    return raw;
  }
  return "briefing";
}

type ServerBriefingContext =
  components["schemas"]["VoiceCompanionBriefingContextResponse"];

const CANONICAL_MORNING_ROUTINE_NAME = "Morning Commute Briefing";

export interface VoiceCompanionPageProps {
  /** Injectable client override for embedded hosts or unit tests. */
  readonly client?: VoiceCompanionClient;
  /** Optional TanStack Query cache scope (e.g. tenant or computer ID). */
  readonly scope?: string;
  /** Structured briefing source items provided by workspace context. */
  readonly briefingInput?: BriefingInput;
  /** Callback fired when the listener interrupts playback to ask Another Me. */
  readonly onBargeInHandoff?: (
    handoff: BargeInHandoffPayload,
  ) => Promise<BargeInReceipt | void> | BargeInReceipt | void;
}

const EMPTY_BRIEFING_INPUT: BriefingInput = {
  awayRecap: [],
  calendarEvents: [],
  meetingFollowUps: [],
  pocketNotes: [],
  highlights: [],
};

const EMPTY_VOICE_REGISTRY: VoiceRegistrySnapshot = {
  profiles: [],
  assignments: {
    another_me: null,
    podcast_host: null,
    co_host: null,
  },
};

const FALLBACK_COACH_STATE: MeetingCoachStateSnapshot = {
  privacy: {
    localOnly: true,
    cloudUploadBlocked: true,
    asrEndpointHost: "127.0.0.1",
    llmEndpointHost: null,
  },
  quietMode: false,
  cards: [],
  pinnedCardIds: [],
  windowChunkCount: 0,
};

interface HydratedBriefingContext {
  readonly input: BriefingInput;
  readonly counts: BriefingContextCounts;
}

function countsFromInput(input: BriefingInput): BriefingContextCounts {
  return {
    awayRecap: Array.isArray(input.awayRecap) ? input.awayRecap.length : 0,
    calendarEvents: Array.isArray(input.calendarEvents)
      ? input.calendarEvents.length
      : 0,
    meetingFollowUps: Array.isArray(input.meetingFollowUps)
      ? input.meetingFollowUps.length
      : 0,
    pocketNotes: Array.isArray(input.pocketNotes)
      ? input.pocketNotes.length
      : 0,
    highlights: Array.isArray(input.highlights) ? input.highlights.length : 0,
  };
}

function safeArray<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? value : [];
}

function mapServerBriefingContext(
  ctx: ServerBriefingContext | null | undefined,
): HydratedBriefingContext {
  const trimmedDateLabel =
    typeof ctx?.date_label === "string" ? ctx.date_label.trim() : "";
  const listenerName =
    typeof ctx?.listener_name === "string" && ctx.listener_name
      ? ctx.listener_name
      : undefined;
  const input: BriefingInput = {
    ...(trimmedDateLabel ? { dateLabel: trimmedDateLabel } : {}),
    ...(listenerName ? { listenerName } : {}),
    awayRecap: safeArray(ctx?.away_recap)
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .map((item) => ({
        roomName: typeof item.room_name === "string" ? item.room_name : "",
        summary: typeof item.summary === "string" ? item.summary : "",
        ...(typeof item.unread_count === "number"
          ? { unreadCount: item.unread_count }
          : {}),
        ...(typeof item.highlighted_by === "string" && item.highlighted_by
          ? { highlightedBy: item.highlighted_by }
          : {}),
      })),
    calendarEvents: safeArray(ctx?.calendar_events)
      .filter((event): event is NonNullable<typeof event> => Boolean(event))
      .map((event) => ({
        title: typeof event.title === "string" ? event.title : "",
        startTime: typeof event.start_time === "string" ? event.start_time : "",
        ...(typeof event.end_time === "string" && event.end_time
          ? { endTime: event.end_time }
          : {}),
        ...(typeof event.location === "string" && event.location
          ? { location: event.location }
          : {}),
        ...(Array.isArray(event.attendees)
          ? (() => {
              const safeAttendees = event.attendees.filter(
                (attendee): attendee is string => typeof attendee === "string",
              );
              return safeAttendees.length > 0
                ? { attendees: safeAttendees }
                : {};
            })()
          : {}),
        ...(typeof event.notes === "string" && event.notes
          ? { notes: event.notes }
          : {}),
      })),
    meetingFollowUps: safeArray(ctx?.meeting_follow_ups)
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .map((item) => ({
        meetingTitle:
          typeof item.meeting_title === "string" ? item.meeting_title : "",
        action: typeof item.action === "string" ? item.action : "",
        ...(typeof item.owner === "string" && item.owner
          ? { owner: item.owner }
          : {}),
        ...(typeof item.due_at === "string" && item.due_at
          ? { dueAt: item.due_at }
          : {}),
        ...(typeof item.status === "string" && item.status
          ? { status: item.status }
          : {}),
      })),
    pocketNotes: safeArray(ctx?.pocket_notes)
      .filter((note): note is NonNullable<typeof note> => Boolean(note))
      .map((note) => ({
        ...(typeof note.id === "string" && note.id ? { id: note.id } : {}),
        ...(typeof note.title === "string" && note.title
          ? { title: note.title }
          : {}),
        content: typeof note.content === "string" ? note.content : "",
        ...(typeof note.created_at === "string" && note.created_at
          ? { createdAt: note.created_at }
          : {}),
      })),
    highlights: safeArray(ctx?.highlights)
      .filter((hl): hl is NonNullable<typeof hl> => Boolean(hl))
      .map((hl) => ({
        source: typeof hl.source === "string" ? hl.source : "",
        summary: typeof hl.summary === "string" ? hl.summary : "",
        ...(typeof hl.importance === "string" && hl.importance
          ? { importance: hl.importance }
          : {}),
      })),
  };

  const serverCounts = ctx?.counts;
  return {
    input,
    counts: {
      awayRecap:
        typeof serverCounts?.away_recap === "number"
          ? serverCounts.away_recap
          : input.awayRecap.length,
      calendarEvents:
        typeof serverCounts?.calendar_events === "number"
          ? serverCounts.calendar_events
          : input.calendarEvents.length,
      meetingFollowUps:
        typeof serverCounts?.meeting_follow_ups === "number"
          ? serverCounts.meeting_follow_ups
          : input.meetingFollowUps.length,
      pocketNotes:
        typeof serverCounts?.pocket_notes === "number"
          ? serverCounts.pocket_notes
          : input.pocketNotes.length,
      highlights:
        typeof serverCounts?.highlights === "number"
          ? serverCounts.highlights
          : input.highlights.length,
    },
  };
}

function mapPocketNotesFallback(
  page: TeamHubPocketNotePage | null | undefined,
): HydratedBriefingContext {
  const trimmedDateLabel =
    typeof page?.today === "string" ? page.today.trim() : "";
  const input: BriefingInput = {
    ...EMPTY_BRIEFING_INPUT,
    ...(trimmedDateLabel ? { dateLabel: trimmedDateLabel } : {}),
    pocketNotes: safeArray(page?.items)
      .filter(
        (item): item is NonNullable<typeof item> =>
          typeof item?.text === "string" && item.text.trim().length > 0,
      )
      .slice(0, 5)
      .map((item) => {
        const safeDate = typeof item.date === "string" ? item.date : "";
        return {
          ...(safeDate ? { id: safeDate, title: safeDate } : {}),
          content: item.text.trim(),
          ...(typeof item.updated_at === "string" && item.updated_at
            ? { createdAt: item.updated_at }
            : {}),
        };
      }),
  };
  return {
    input,
    counts: countsFromInput(input),
  };
}

function findMorningBriefingRoutine(
  routines: readonly TeamHubRoutine[] | null | undefined,
  localizedName: string,
): TeamHubRoutine | undefined {
  if (!Array.isArray(routines)) return undefined;
  const normalizedLocalizedName = (localizedName ?? "").trim().toLowerCase();
  return routines.find((routine) => {
    if (!routine) return false;
    const nameLower = (typeof routine.name === "string" ? routine.name : "")
      .trim()
      .toLowerCase();
    const instructionLower = (
      typeof routine.instruction === "string" ? routine.instruction : ""
    ).toLowerCase();
    return (
      nameLower === CANONICAL_MORNING_ROUTINE_NAME.toLowerCase() ||
      (normalizedLocalizedName.length > 0 &&
        nameLower === normalizedLocalizedName) ||
      instructionLower.includes("morning commute briefing") ||
      (normalizedLocalizedName.length > 0 &&
        instructionLower.includes(normalizedLocalizedName))
    );
  });
}

function isVoicePackUnavailableError(error: unknown): boolean {
  if (!(error instanceof VoiceCompanionApiError)) return false;
  const code = error.code?.toUpperCase();
  return code === "VOICE_COMPANION_UNAVAILABLE" || error.status === 503;
}

function formatVoiceCompanionError(
  error: unknown,
  t: ReturnType<typeof useTranslation>["t"],
): string | null {
  if (!error) return null;
  if (error instanceof VoiceCompanionApiError) {
    const code = error.code?.toUpperCase();
    if (code === "VOICE_COMPANION_UNAVAILABLE" || error.status === 503) {
      return t(m.voicePackGuidanceBody);
    }
    if (code === "VOICE_COMPANION_UPSTREAM_TIMEOUT" || error.status === 504) {
      return t(m.serviceTimeoutError);
    }
    if (
      code === "VOICE_COMPANION_UPSTREAM_FAILED" ||
      code === "NETWORK_ERROR" ||
      error.status >= 500 ||
      error.status === 0
    ) {
      return t(m.errorLoadingState);
    }
  }
  return formatSafeUiError(error, t(m.errorLoadingState));
}

interface VoiceCompanionPageContentProps extends VoiceCompanionPageProps {
  readonly activeTab: PrimaryWorkspaceTab;
  readonly onSelectTab: (nextTab: PrimaryWorkspaceTab) => void;
}

function VoiceCompanionPageContent({
  activeTab,
  briefingInput: briefingInputProp,
  client: clientProp,
  onBargeInHandoff,
  onSelectTab,
  scope: scopeProp,
}: VoiceCompanionPageContentProps) {
  const { language, t } = useTranslation();
  const inRouter = useInRouterContext();
  const labs = useExperimentalFeaturesControl();
  const worldRadioEnabled = labs.isRawEnabled("voice-companion-bot-fm");
  const effectiveTab: PrimaryWorkspaceTab =
    activeTab === "world-radio" && !worldRadioEnabled ? "briefing" : activeTab;
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const params = useParams();
  const tenantId = params.tenantId;
  const scope = scopeProp ?? tenantId ?? "local";
  const client = useMemo(
    () => clientProp ?? createVoiceCompanionClient(),
    [clientProp],
  );

  const showMeetingCoach = useMeetingCoachEnabled();
  const briefingQuery = useLatestBriefing(client, scope);
  const voiceRegistryQuery = useVoiceRegistry(client, scope);
  const coachQuery = useMeetingCoachState(client, scope, showMeetingCoach);

  const currentBriefingId = briefingQuery.data?.briefing?.manifest?.id ?? null;
  const receiptScopeKey = `${scope}:${tenantId ?? ""}:${currentBriefingId ?? ""}`;
  const latestReceiptScopeKeyRef = useRef(receiptScopeKey);
  useEffect(() => {
    latestReceiptScopeKeyRef.current = receiptScopeKey;
  }, [receiptScopeKey]);

  const [scopedHandoff, setScopedHandoff] = useState<{
    readonly key: string;
    readonly error: string | null;
    readonly receipt: BargeInReceipt | null;
  }>({ key: receiptScopeKey, error: null, receipt: null });

  const handoffError =
    scopedHandoff.key === receiptScopeKey ? scopedHandoff.error : null;
  const bargeInReceipt =
    scopedHandoff.key === receiptScopeKey ? scopedHandoff.receipt : null;

  const setHandoffErrorForScope = useCallback(
    (nextError: string | null, scopeKey: string) => {
      if (latestReceiptScopeKeyRef.current !== scopeKey) return;
      setScopedHandoff((prev) => ({
        key: scopeKey,
        error: nextError,
        receipt: prev.key === scopeKey ? prev.receipt : null,
      }));
    },
    [],
  );

  const setBargeInReceiptForScope = useCallback(
    (nextReceipt: BargeInReceipt | null, scopeKey: string) => {
      if (latestReceiptScopeKeyRef.current !== scopeKey) return;
      setScopedHandoff((prev) => ({
        key: scopeKey,
        error: prev.key === scopeKey ? prev.error : null,
        receipt: nextReceipt,
      }));
    },
    [],
  );

  const shouldLoadBriefingContext = Boolean(
    !briefingInputProp && runtime && tenantId,
  );
  const briefingContextQuery = useQuery({
    queryKey: [
      "teamhub",
      tenantId ?? "none",
      "voice-companion-briefing-context",
    ] as const,
    queryFn: async (): Promise<HydratedBriefingContext | null> => {
      if (!runtime || !tenantId) return null;
      try {
        const context = await teamHubData(
          runtime.client.api.GET(
            "/v0/tenants/{tenantId}/voice-companion/briefing-context",
            {
              params: { path: { tenantId } },
            },
          ),
        );
        return mapServerBriefingContext(context);
      } catch {
        // Fallback cleanly to Pocket Notes when briefing-context returns 501 or is unavailable.
        try {
          const page = await teamHubData(
            runtime.client.api.GET("/v0/tenants/{tenantId}/me/pocket-notes", {
              params: { path: { tenantId }, query: { limit: 7 } },
            }),
          );
          return mapPocketNotesFallback(page);
        } catch {
          return null;
        }
      }
    },
    enabled: shouldLoadBriefingContext,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const anotherMeQuery = useQuery({
    ...(runtime && tenantId
      ? anotherMeQueryOptions(runtime.client, tenantId)
      : {
          queryKey: anotherMeQueryKey(tenantId ?? ""),
          queryFn: () =>
            Promise.reject(new Error("TeamHub runtime unavailable")),
        }),
    enabled: Boolean(runtime && tenantId),
    refetchOnWindowFocus: false,
    retry: false,
  });

  const anotherMeRoomId = anotherMeQuery.data?.room_id;

  const routinesQuery = useQuery({
    ...(runtime && tenantId && anotherMeRoomId
      ? roomRoutinesQueryOptions(runtime.client, tenantId, anotherMeRoomId)
      : {
          queryKey: roomRoutinesQueryKey(tenantId ?? "", anotherMeRoomId ?? ""),
          queryFn: async () => ({
            items: [] as TeamHubRoutine[],
            page: { has_more: false },
          }),
        }),
    enabled: Boolean(runtime && tenantId && anotherMeRoomId),
    refetchOnWindowFocus: false,
    retry: false,
  });

  const localizedMorningRoutineName = t(m.morningRoutineName);
  const localizedMorningRoutineInstruction = t(m.morningRoutineInstruction);

  const existingMorningRoutine = useMemo(
    () =>
      findMorningBriefingRoutine(
        routinesQuery.data?.items,
        localizedMorningRoutineName,
      ),
    [localizedMorningRoutineName, routinesQuery.data?.items],
  );

  const schedulingRef = useRef(false);
  const generatingRef = useRef(false);
  const quietModeInFlightRef = useRef(false);
  const pinInFlightRef = useRef(new Set<string>());
  const resetCoachInFlightRef = useRef(false);
  const scheduleMorningRoutineMutation = useMutation({
    mutationFn: async () => {
      if (!runtime || !tenantId || !anotherMeRoomId) {
        throw new Error(t(m.anotherMeUnavailableError));
      }
      // Cancel any pre-click in-flight room routines GET and run a fresh
      // TanStack-managed fetchQuery so we never coalesce onto a stale snapshot
      // and automatically abort if logout, remount, or external cancellation hits.
      const options = roomRoutinesQueryOptions(
        runtime.client,
        tenantId,
        anotherMeRoomId,
      );
      await queryClient.cancelQueries({
        exact: true,
        queryKey: options.queryKey,
      });
      const beforeUpdateCount =
        queryClient.getQueryState(options.queryKey)?.dataUpdateCount ?? 0;
      const baseQueryFn = options.queryFn;
      let runSignal: AbortSignal | undefined;
      let resolvedFromOwnFetch = false;
      let latest;
      try {
        latest = await queryClient.fetchQuery({
          ...options,
          queryFn: async (ctx) => {
            runSignal = ctx.signal;
            if (typeof baseQueryFn !== "function") {
              throw new Error("Missing room routines queryFn");
            }
            const result = await baseQueryFn(ctx);
            if (!ctx.signal.aborted) {
              resolvedFromOwnFetch = true;
            }
            return result;
          },
          retry: false,
          staleTime: 0,
        });
      } catch (error) {
        if (isCancelledError(error)) {
          return {
            kind: "unchanged" as const,
            roomId: anotherMeRoomId,
            tenantId,
          };
        }
        throw error;
      }
      const afterState = queryClient.getQueryState(options.queryKey);
      if (
        !afterState ||
        afterState.dataUpdateCount <= beforeUpdateCount ||
        (runSignal !== undefined &&
          (runSignal.aborted || !resolvedFromOwnFetch))
      ) {
        return {
          kind: "unchanged" as const,
          roomId: anotherMeRoomId,
          tenantId,
        };
      }
      const existing = findMorningBriefingRoutine(
        safeArray(latest?.items),
        localizedMorningRoutineName,
      );
      if (existing) {
        if (!existing.enabled) {
          const resumed = await teamHubData(
            runtime.client.api.PATCH("/v0/routines/{routineId}", {
              params: { path: { routineId: existing.id } },
              body: {
                expected_revision: existing.revision,
                name: existing.name,
                instruction: existing.instruction,
                cadence: existing.cadence,
                mention_actor_id: existing.mention_actor_id ?? null,
                enabled: true,
              },
            }),
          );
          return {
            kind: "updated" as const,
            roomId: anotherMeRoomId,
            routineId: resumed?.id || existing.id,
            tenantId,
          };
        }
        return {
          kind: "unchanged" as const,
          roomId: anotherMeRoomId,
          tenantId,
        };
      }

      const timezone =
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const created = await teamHubData(
        runtime.client.api.POST("/v0/rooms/{roomId}/routines", {
          params: { path: { roomId: anotherMeRoomId } },
          body: {
            name: localizedMorningRoutineName,
            instruction: localizedMorningRoutineInstruction,
            mention_actor_id: anotherMeQuery.data?.agent_actor_id,
            cadence: {
              kind: "daily",
              timezone,
              hour: 7,
              minute: 30,
            },
          },
        }),
      );
      return {
        kind: "updated" as const,
        roomId: anotherMeRoomId,
        routineId: created.id,
        tenantId,
      };
    },
    onSuccess: async (result) => {
      if (result.kind !== "updated") {
        return;
      }
      await invalidateRoutineQueries(
        queryClient,
        result.tenantId,
        result.roomId,
        result.routineId,
      );
    },
  });

  const defaultDateLabel = t(m.defaultDateLabel);
  const briefingLocale = language.toLowerCase().startsWith("zh") ? "zh" : "en";

  const briefingInput = useMemo<BriefingInput>(() => {
    const base =
      briefingInputProp ??
      briefingContextQuery.data?.input ??
      EMPTY_BRIEFING_INPUT;
    return {
      ...base,
      dateLabel: base.dateLabel?.trim() || defaultDateLabel,
      locale: base.locale ?? briefingLocale,
    };
  }, [
    briefingContextQuery.data,
    briefingInputProp,
    briefingLocale,
    defaultDateLabel,
  ]);

  const contextCounts = useMemo<BriefingContextCounts>(() => {
    if (briefingInputProp) return countsFromInput(briefingInputProp);
    return (
      briefingContextQuery.data?.counts ?? countsFromInput(EMPTY_BRIEFING_INPUT)
    );
  }, [briefingContextQuery.data, briefingInputProp]);

  const handleDefaultBargeInHandoff = useCallback(
    async (handoff: BargeInHandoffPayload): Promise<BargeInReceipt | void> => {
      if (!runtime || !tenantId) return;
      const requestScopeKey = `${scope}:${tenantId}:${handoff.briefingId}`;
      setHandoffErrorForScope(null, requestScopeKey);
      try {
        const response = await teamHubData(
          runtime.client.api.POST(
            "/v0/tenants/{tenantId}/voice-companion/barge-in",
            {
              params: { path: { tenantId } },
              body: {
                briefing_id: handoff.briefingId,
                chapter_title: handoff.chapterTitle,
                utterance: handoff.userUtterance,
                include_audio: true,
              },
            },
          ),
        );
        const receipt: BargeInReceipt = {
          roomId: response.room_id,
          messageId: response.message_id,
          ...(response.run_id ? { runId: response.run_id } : {}),
          utterance: handoff.userUtterance,
          acknowledgementText: response.acknowledgement_text,
          ...(response.acknowledgement_audio_base64
            ? {
                acknowledgementAudioBase64:
                  response.acknowledgement_audio_base64,
              }
            : {}),
          ...(response.content_type
            ? { contentType: response.content_type }
            : {}),
        };
        if (latestReceiptScopeKeyRef.current !== requestScopeKey) return;
        setBargeInReceiptForScope(receipt, requestScopeKey);
        return receipt;
      } catch {
        // Fall back to direct Another Me room message when the barge-in endpoint returns 501.
        try {
          const anotherMe =
            anotherMeQuery.data ??
            (await teamHubData(
              runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
                params: { path: { tenantId } },
              }),
            ));
          if (!anotherMe.room_id) {
            throw new Error(t(m.anotherMeUnavailableError));
          }
          const content = createTeamHubMessageContent({
            files: [],
            mentions: [],
            text: t(ux.bargeInMessagePrefix, {
              chapter: handoff.chapterTitle,
              utterance: handoff.userUtterance,
            }),
          });
          const created = await teamHubData(
            runtime.client.api.POST("/v0/rooms/{roomId}/messages", {
              body: content,
              params: {
                header: idempotencyHeader(createTeamHubIdempotencyKey()),
                path: { roomId: anotherMe.room_id },
              },
            }),
          );
          const fallbackReceipt: BargeInReceipt = {
            roomId: anotherMe.room_id,
            messageId: created.id,
            utterance: handoff.userUtterance,
            acknowledgementText: t(m.bargeInFallbackAck),
          };
          if (latestReceiptScopeKeyRef.current !== requestScopeKey) return;
          setBargeInReceiptForScope(fallbackReceipt, requestScopeKey);
          return fallbackReceipt;
        } catch (fallbackError) {
          setHandoffErrorForScope(
            formatSafeUiError(fallbackError, t(m.errorLoadingState)),
            requestScopeKey,
          );
          throw fallbackError;
        }
      }
    },
    [
      anotherMeQuery.data,
      runtime,
      scope,
      setBargeInReceiptForScope,
      setHandoffErrorForScope,
      t,
      tenantId,
    ],
  );

  const resolvedBargeInHandoff =
    onBargeInHandoff ??
    (runtime && tenantId ? handleDefaultBargeInHandoff : undefined);

  const handleTranscribeAudio = useCallback(
    async (wavBase64: string): Promise<string> => {
      const response = await client.transcribeAudio({
        audio_wav_base64: wavBase64,
        language: getLanguage(),
        mime_type: "audio/wav",
      });
      return response.transcript;
    },
    [client],
  );

  const chapterAudioUrl = useCallback(
    (briefingId: string, chapterIndex: number) =>
      client.getChapterAudioUrl(briefingId, chapterIndex),
    [client],
  );

  const registerVoice = useRegisterVoiceMutation(client, scope);
  const assignVoiceRole = useAssignVoiceRoleMutation(client, scope);
  const deleteVoice = useDeleteVoiceMutation(client, scope);
  const generateBriefing = useGenerateBriefingMutation(client, scope);
  const controlPlayback = usePlaybackControlMutation(client, scope);
  const toggleQuietMode = useToggleCoachQuietModeMutation(client, scope);
  const pinCoachCard = usePinCoachCardMutation(client, scope);
  const resetCoach = useResetMeetingCoachMutation(client, scope);

  const backgroundBriefingRef = useRef<{
    readonly activeTab: PrimaryWorkspaceTab;
    readonly briefingId: string | null;
    readonly isPlaying: boolean;
    readonly pauseBriefing: (briefingId: string) => void;
  }>({
    activeTab: effectiveTab,
    briefingId: briefingQuery.data?.briefing?.manifest?.id ?? null,
    isPlaying: briefingQuery.data?.briefing?.playback?.kind === "playing",
    pauseBriefing: (briefingId) => {
      controlPlayback.mutate({ briefingId, command: { action: "pause" } });
    },
  });

  useEffect(() => {
    backgroundBriefingRef.current = {
      activeTab: effectiveTab,
      briefingId: briefingQuery.data?.briefing?.manifest?.id ?? null,
      isPlaying: briefingQuery.data?.briefing?.playback?.kind === "playing",
      pauseBriefing: (briefingId) => {
        controlPlayback.mutate({ briefingId, command: { action: "pause" } });
      },
    };
  }, [effectiveTab, briefingQuery.data?.briefing, controlPlayback]);

  // When the user starts Bot FM from another tab while the briefing session is
  // marked playing, pause the briefing session so returning to the Briefing tab
  // never auto-resumes over Bot FM.
  useEffect(() => {
    return registerBotFmExclusiveAudioListener(() => {
      const current = backgroundBriefingRef.current;
      if (
        current.activeTab !== "briefing" &&
        current.isPlaying &&
        current.briefingId
      ) {
        current.pauseBriefing(current.briefingId);
      }
    });
  }, []);

  const workspaceTabs: readonly SegmentedTab<PrimaryWorkspaceTab>[] = [
    {
      id: "briefing",
      label: (
        <>
          <Icon icon={HeadphonesIcon} size={14} />
          <span>{t(m.tabBriefing)}</span>
        </>
      ),
    },
    {
      id: "bot-fm",
      label: (
        <>
          <Icon icon={AudioWave01Icon} size={14} />
          <span>{t(m.tabBotFm)}</span>
        </>
      ),
    },
    {
      id: "studio",
      label: (
        <>
          <Icon icon={Mic01Icon} size={14} />
          <span>{t(m.tabVoiceStudio)}</span>
        </>
      ),
    },
    ...(worldRadioEnabled
      ? [
          {
            id: "world-radio" as const,
            label: (
              <>
                <Icon icon={Globe02Icon} size={14} />
                <span>{t(m.tabWorldRadio)}</span>
              </>
            ),
          },
        ]
      : []),
  ];

  const briefingErrored = briefingQuery.isError;
  const briefingLoadError = formatVoiceCompanionError(briefingQuery.error, t);
  const isBriefingOptionalVoicePackUnavailable =
    briefingErrored && isVoicePackUnavailableError(briefingQuery.error);

  const studioErrored = voiceRegistryQuery.isError;
  const studioLoadError = formatVoiceCompanionError(
    voiceRegistryQuery.error,
    t,
  );
  const isStudioOptionalVoicePackUnavailable =
    studioErrored && isVoicePackUnavailableError(voiceRegistryQuery.error);

  const activeTabErrored =
    effectiveTab === "briefing"
      ? briefingErrored
      : effectiveTab === "studio"
        ? studioErrored
        : false;
  const activeTabOptionalVoicePackUnavailable =
    effectiveTab === "briefing"
      ? isBriefingOptionalVoicePackUnavailable
      : effectiveTab === "studio"
        ? isStudioOptionalVoicePackUnavailable
        : false;

  const coachErrored = showMeetingCoach && coachQuery.isError;
  const coachErrorObj = coachQuery.error ?? briefingQuery.error;
  const coachLoadError = formatVoiceCompanionError(coachErrorObj, t);
  const isCoachOptionalVoicePackUnavailable =
    (coachErrored && isVoicePackUnavailableError(coachQuery.error)) ||
    (showMeetingCoach &&
      !coachQuery.data &&
      isBriefingOptionalVoicePackUnavailable);
  const isCoachUnavailable =
    coachErrored || (showMeetingCoach && !coachQuery.data && briefingErrored);

  const morningRoutineState: BriefingRoutineState | undefined = anotherMeRoomId
    ? {
        supported: true,
        scheduled: Boolean(existingMorningRoutine?.enabled),
        isPending: scheduleMorningRoutineMutation.isPending,
        errorMessage: formatVoiceCompanionError(
          scheduleMorningRoutineMutation.error,
          t,
        ),
      }
    : undefined;

  async function handleRegisterVoice(request: RegisterVoiceProfileRequest) {
    await registerVoice.mutateAsync(request);
  }

  async function handleAssignVoiceRole(
    role: VoiceProfileRole,
    profileId: string | null,
  ) {
    try {
      await assignVoiceRole.mutateAsync({ role, profileId });
    } catch {
      // Surfaced via assignVoiceRole.error.
    }
  }

  async function handleDeleteVoice(profileId: string) {
    try {
      await deleteVoice.mutateAsync(profileId);
    } catch {
      // Surfaced via deleteVoice.error.
    }
  }

  async function handleScheduleMorningRoutine() {
    if (schedulingRef.current || existingMorningRoutine?.enabled) return;
    schedulingRef.current = true;
    try {
      await scheduleMorningRoutineMutation.mutateAsync();
    } catch {
      // Surfaced via morningRoutine.errorMessage.
    } finally {
      schedulingRef.current = false;
    }
  }

  async function handleGenerateBriefing(style: BriefingPodcastStyle) {
    if (generatingRef.current) return;
    generatingRef.current = true;
    setScopedHandoff({ key: receiptScopeKey, error: null, receipt: null });
    try {
      await generateBriefing.mutateAsync({
        style,
        input: briefingInput,
        synthesizeAudio: true,
      });
    } catch {
      // Surfaced via generateBriefing.error.
    } finally {
      generatingRef.current = false;
    }
  }

  async function handleControlPlayback(
    briefingId: string,
    command: PlaybackCommandRequest,
  ): Promise<BargeInHandoffPayload | undefined> {
    try {
      const response = await controlPlayback.mutateAsync({
        briefingId,
        command,
      });
      return response.handoff;
    } catch (error) {
      // Barge-in submission catches failures inline to preserve the user's draft.
      if (command.action === "barge_in") {
        throw error;
      }
      return undefined;
    }
  }

  async function handleToggleQuietMode(quietMode: boolean) {
    if (quietModeInFlightRef.current) return;
    quietModeInFlightRef.current = true;
    try {
      await toggleQuietMode.mutateAsync(quietMode);
    } catch {
      // Surfaced via toggleQuietMode.error.
    } finally {
      quietModeInFlightRef.current = false;
    }
  }

  async function handleTogglePinCard(cardId: string, pinned: boolean) {
    if (pinInFlightRef.current.has(cardId)) return;
    pinInFlightRef.current.add(cardId);
    try {
      await pinCoachCard.mutateAsync({ cardId, pinned });
    } catch {
      // Surfaced via pinCoachCard.error.
    } finally {
      pinInFlightRef.current.delete(cardId);
    }
  }

  async function handleResetCoach() {
    if (resetCoachInFlightRef.current) return;
    resetCoachInFlightRef.current = true;
    try {
      await resetCoach.mutateAsync();
    } catch {
      // Surfaced via resetCoach.error.
    } finally {
      resetCoachInFlightRef.current = false;
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 sm:px-8 sm:py-7">
      {/* Top header */}
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-app-border pb-5">
        <div>
          <h1 className="text-2xl font-medium tracking-tight text-app-ink">
            {t(m.pageTitle)}
          </h1>
          <p className="mt-1.5 text-sm text-app-muted">{t(m.pageSubtitle)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            aria-pressed={showMeetingCoach}
            data-meeting-coach-toggle="true"
            onClick={() => setMeetingCoachEnabled(!showMeetingCoach)}
            size="compact"
            tone={showMeetingCoach ? "primary" : "secondary"}
          >
            {t(m.tabMeetingCoach)}
          </Button>
          {activeTabErrored ? (
            activeTabOptionalVoicePackUnavailable ? (
              <span data-testid="voice-pack-optional-badge">
                <StatusPill tone="neutral">
                  {t(m.voicePackOptionalBadge)}
                </StatusPill>
              </span>
            ) : (
              <StatusPill tone="danger">
                {t(m.serviceUnavailableBadge)}
              </StatusPill>
            )
          ) : (
            <div
              className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-app-border bg-app-surface-soft px-2.5 py-1.5 text-xs text-app-muted"
              data-testid="local-only-privacy-badge"
            >
              <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-app-ink whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-app-success"
                />
                <span>
                  {t(
                    effectiveTab === "world-radio"
                      ? m.worldRadioPrivacyBadge
                      : m.localPrivacyBadge,
                  )}
                </span>
              </span>
              <span className="min-w-0 text-app-muted [overflow-wrap:anywhere]">
                {t(
                  effectiveTab === "world-radio"
                    ? m.worldRadioPrivacyDetail
                    : m.localPrivacyDetail,
                )}
              </span>
            </div>
          )}
        </div>
      </header>

      <div
        className={
          showMeetingCoach
            ? "grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_23rem]"
            : "flex min-w-0 flex-col gap-4"
        }
      >
        {/* Primary workspace: Briefing Player, Bot FM Radio, Voice Studio & World Radio Stage */}
        <div className="flex min-w-0 flex-col gap-4">
          <SegmentedTabs
            items={workspaceTabs}
            label={t(m.pageTitle)}
            layout="responsive"
            onChange={onSelectTab}
            value={effectiveTab}
          />

          {effectiveTab === "bot-fm" ? (
            <BotFmControls />
          ) : effectiveTab === "world-radio" ? (
            <Suspense
              fallback={<Skeleton className="h-[620px] w-full rounded-2xl" />}
            >
              <LazyWorldRadioStage embedded tenantId={tenantId} />
            </Suspense>
          ) : effectiveTab === "briefing" ? (
            <div className="flex min-w-0 flex-col gap-4">
              {briefingQuery.isLoading ? (
                <Skeleton
                  className="h-80 w-full rounded-xl"
                  data-testid="briefing-loading-skeleton"
                />
              ) : briefingErrored ? (
                isBriefingOptionalVoicePackUnavailable ? (
                  <section
                    className="flex flex-col gap-3 rounded-xl border border-app-border bg-card p-5"
                    data-testid="voice-pack-guidance-card"
                    role="status"
                  >
                    <div className="space-y-1">
                      <h2 className="text-sm font-semibold text-app-ink">
                        {t(m.voicePackGuidanceTitle)}
                      </h2>
                      <p className="text-xs leading-relaxed text-app-muted">
                        {t(m.voicePackGuidanceBody)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {tenantId && inRouter ? (
                        <>
                          <Link
                            className={buttonClassName({
                              size: "compact",
                              tone: "primary",
                            })}
                            data-testid="voice-pack-open-voice-settings"
                            to={`/t/${encodeURIComponent(tenantId)}/settings/voice`}
                          >
                            {t(m.openVoiceSettingsLink)}
                          </Link>
                          <Link
                            className={buttonClassName({
                              size: "compact",
                              tone: "secondary",
                            })}
                            data-testid="voice-pack-open-core-modules"
                            to={`/t/${encodeURIComponent(tenantId)}/settings/modules`}
                          >
                            {t(m.openCoreModulesLink)}
                          </Link>
                        </>
                      ) : null}
                      <Button
                        data-testid="voice-pack-switch-bot-fm"
                        onClick={() => onSelectTab("bot-fm")}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        <Icon icon={AudioWave01Icon} size={13} />
                        {t(m.switchToBotFmAction)}
                      </Button>
                      {worldRadioEnabled ? (
                        <Button
                          data-testid="voice-pack-switch-world-radio"
                          onClick={() => onSelectTab("world-radio")}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          <Icon icon={Globe02Icon} size={13} />
                          {t(m.switchToWorldRadioAction)}
                        </Button>
                      ) : null}
                      <Button
                        data-voice-risk="confirm"
                        onClick={() => {
                          void briefingQuery.refetch();
                          void voiceRegistryQuery.refetch();
                          if (showMeetingCoach) {
                            void coachQuery.refetch();
                          }
                        }}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        {t(m.retryButton)}
                      </Button>
                    </div>
                  </section>
                ) : (
                  <div className="flex flex-col items-start gap-3">
                    <FormFeedback tone="danger">
                      {briefingLoadError || t(m.errorLoadingState)}
                    </FormFeedback>
                    <Button
                      data-voice-risk="confirm"
                      onClick={() => {
                        void briefingQuery.refetch();
                        if (showMeetingCoach) {
                          void coachQuery.refetch();
                        }
                      }}
                      tone="secondary"
                    >
                      {t(m.retryButton)}
                    </Button>
                  </div>
                )
              ) : (
                <CommutePodcastPlayer
                  bargeInReceipt={bargeInReceipt}
                  chapterAudioUrl={chapterAudioUrl}
                  contextCounts={contextCounts}
                  errorMessage={
                    handoffError ??
                    formatVoiceCompanionError(generateBriefing.error, t) ??
                    formatVoiceCompanionError(controlPlayback.error, t) ??
                    formatVoiceCompanionError(briefingQuery.error, t)
                  }
                  isControlling={controlPlayback.isPending}
                  isGenerating={generateBriefing.isPending}
                  isHydratingContext={
                    shouldLoadBriefingContext && briefingContextQuery.isPending
                  }
                  key={receiptScopeKey}
                  morningRoutine={morningRoutineState}
                  onBargeInHandoff={resolvedBargeInHandoff}
                  onClearBargeInReceipt={() => {
                    setScopedHandoff({
                      key: receiptScopeKey,
                      error: null,
                      receipt: null,
                    });
                  }}
                  onControlPlayback={handleControlPlayback}
                  onGenerateBriefing={handleGenerateBriefing}
                  onScheduleMorningRoutine={
                    anotherMeRoomId ? handleScheduleMorningRoutine : undefined
                  }
                  onTranscribeAudio={handleTranscribeAudio}
                  session={briefingQuery.data?.briefing ?? null}
                  simpleMode={labs.isSimpleMode}
                  tenantId={tenantId}
                />
              )}
              {tenantId ? (
                <Suspense fallback={null}>
                  <LazyBriefingActionHomeBar tenantId={tenantId} />
                </Suspense>
              ) : null}
            </div>
          ) : voiceRegistryQuery.isLoading ? (
            <Skeleton
              className="h-72 w-full rounded-xl"
              data-testid="voice-studio-loading-skeleton"
            />
          ) : studioErrored ? (
            isStudioOptionalVoicePackUnavailable ? (
              <section
                className="flex flex-col gap-3 rounded-xl border border-app-border bg-card p-5"
                data-testid="voice-pack-guidance-card"
                role="status"
              >
                <div className="space-y-1">
                  <h2 className="text-sm font-semibold text-app-ink">
                    {t(m.voicePackGuidanceTitle)}
                  </h2>
                  <p className="text-xs leading-relaxed text-app-muted">
                    {t(m.voicePackGuidanceBody)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {tenantId && inRouter ? (
                    <>
                      <Link
                        className={buttonClassName({
                          size: "compact",
                          tone: "primary",
                        })}
                        data-testid="voice-pack-open-voice-settings"
                        to={`/t/${encodeURIComponent(tenantId)}/settings/voice`}
                      >
                        {t(m.openVoiceSettingsLink)}
                      </Link>
                      <Link
                        className={buttonClassName({
                          size: "compact",
                          tone: "secondary",
                        })}
                        data-testid="voice-pack-open-core-modules"
                        to={`/t/${encodeURIComponent(tenantId)}/settings/modules`}
                      >
                        {t(m.openCoreModulesLink)}
                      </Link>
                    </>
                  ) : null}
                  <Button
                    data-testid="voice-pack-switch-bot-fm"
                    onClick={() => onSelectTab("bot-fm")}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={AudioWave01Icon} size={13} />
                    {t(m.switchToBotFmAction)}
                  </Button>
                  {worldRadioEnabled ? (
                    <Button
                      data-testid="voice-pack-switch-world-radio"
                      onClick={() => onSelectTab("world-radio")}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={Globe02Icon} size={13} />
                      {t(m.switchToWorldRadioAction)}
                    </Button>
                  ) : null}
                  <Button
                    data-voice-risk="confirm"
                    onClick={() => {
                      void voiceRegistryQuery.refetch();
                      void briefingQuery.refetch();
                      if (showMeetingCoach) {
                        void coachQuery.refetch();
                      }
                    }}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    {t(m.retryButton)}
                  </Button>
                </div>
              </section>
            ) : (
              <div className="flex flex-col items-start gap-3">
                <FormFeedback tone="danger">
                  {studioLoadError || t(m.errorLoadingState)}
                </FormFeedback>
                <Button
                  data-voice-risk="confirm"
                  onClick={() => {
                    void voiceRegistryQuery.refetch();
                  }}
                  tone="secondary"
                >
                  {t(m.retryButton)}
                </Button>
              </div>
            )
          ) : (
            <VoiceCloneStudio
              assignments={
                voiceRegistryQuery.data?.assignments ??
                EMPTY_VOICE_REGISTRY.assignments
              }
              errorMessage={
                formatVoiceCompanionError(registerVoice.error, t) ??
                formatVoiceCompanionError(assignVoiceRole.error, t) ??
                formatVoiceCompanionError(deleteVoice.error, t) ??
                formatVoiceCompanionError(voiceRegistryQuery.error, t)
              }
              isAssigning={assignVoiceRole.isPending}
              isDeleting={deleteVoice.isPending}
              isRegistering={registerVoice.isPending}
              onAssignRole={handleAssignVoiceRole}
              onDeleteVoice={handleDeleteVoice}
              onRegisterVoice={handleRegisterVoice}
              profiles={
                Array.isArray(voiceRegistryQuery.data?.profiles)
                  ? voiceRegistryQuery.data.profiles
                  : EMPTY_VOICE_REGISTRY.profiles
              }
              simpleMode={labs.isSimpleMode}
            />
          )}
        </div>

        {/* Right docked Live Private Meeting Coach sidebar (toggled inline in the Briefing header) */}
        {showMeetingCoach ? (
          isCoachOptionalVoicePackUnavailable ? (
            <aside
              aria-label={t(m.coachHeading)}
              className="flex flex-col gap-3 rounded-xl border border-app-border bg-card p-4 shadow-sm"
              data-testid="meeting-coach-voice-pack-guidance"
              data-voice-companion-section="meeting-coach-sidebar"
              role="status"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-app-ink">
                    {t(m.coachHeading)}
                  </h2>
                  <p className="text-xs text-app-muted">{t(m.coachSubtitle)}</p>
                </div>
                <StatusPill tone="neutral">
                  {t(m.voicePackOptionalBadge)}
                </StatusPill>
              </div>
              <div className="space-y-1">
                <p className="text-xs font-medium text-app-ink">
                  {t(m.voicePackGuidanceTitle)}
                </p>
                <p className="text-xs leading-relaxed text-app-muted">
                  {t(m.coachVoicePackGuidanceBody)}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {tenantId && inRouter ? (
                  <>
                    <Link
                      className={buttonClassName({
                        size: "compact",
                        tone: "primary",
                      })}
                      data-testid="meeting-coach-open-voice-settings"
                      to={`/t/${encodeURIComponent(tenantId)}/settings/voice`}
                    >
                      {t(m.openVoiceSettingsLink)}
                    </Link>
                    <Link
                      className={buttonClassName({
                        size: "compact",
                        tone: "secondary",
                      })}
                      data-testid="meeting-coach-open-core-modules"
                      to={`/t/${encodeURIComponent(tenantId)}/settings/modules`}
                    >
                      {t(m.openCoreModulesLink)}
                    </Link>
                  </>
                ) : null}
                <Button
                  data-voice-risk="confirm"
                  onClick={() => {
                    void coachQuery.refetch();
                    if (briefingErrored) {
                      void briefingQuery.refetch();
                      void voiceRegistryQuery.refetch();
                    }
                  }}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(m.retryButton)}
                </Button>
              </div>
            </aside>
          ) : isCoachUnavailable ? (
            <aside
              aria-label={t(m.coachHeading)}
              className="flex flex-col gap-3 rounded-xl border border-app-border bg-card p-4 shadow-sm"
              data-testid="meeting-coach-unavailable-card"
              data-voice-companion-section="meeting-coach-sidebar"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-app-ink">
                    {t(m.coachHeading)}
                  </h2>
                  <p className="text-xs text-app-muted">{t(m.coachSubtitle)}</p>
                </div>
                <StatusPill tone="danger">
                  {t(m.serviceUnavailableBadge)}
                </StatusPill>
              </div>
              <FormFeedback tone="danger">
                {coachLoadError || t(m.errorLoadingState)}
              </FormFeedback>
              <div>
                <Button
                  data-voice-risk="confirm"
                  onClick={() => {
                    void coachQuery.refetch();
                    if (briefingErrored) {
                      void briefingQuery.refetch();
                      void voiceRegistryQuery.refetch();
                    }
                  }}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.retryButton)}
                </Button>
              </div>
            </aside>
          ) : coachQuery.isLoading && !coachQuery.data ? (
            <Skeleton
              className="h-80 w-full rounded-xl"
              data-testid="meeting-coach-loading-skeleton"
            />
          ) : (
            <MeetingCoachSidebar
              errorMessage={
                formatVoiceCompanionError(toggleQuietMode.error, t) ??
                formatVoiceCompanionError(pinCoachCard.error, t) ??
                formatVoiceCompanionError(resetCoach.error, t) ??
                formatVoiceCompanionError(coachQuery.error, t)
              }
              isUpdating={
                toggleQuietMode.isPending ||
                pinCoachCard.isPending ||
                resetCoach.isPending
              }
              onReset={handleResetCoach}
              onTogglePinCard={handleTogglePinCard}
              onToggleQuietMode={handleToggleQuietMode}
              state={coachQuery.data ?? FALLBACK_COACH_STATE}
            />
          )
        ) : null}
      </div>
    </div>
  );
}

function RouterAwareVoiceCompanionPage(props: VoiceCompanionPageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = parseWorkspaceTab(searchParams.get("tab"));
  const handleSelectTab = useCallback(
    (nextTab: PrimaryWorkspaceTab) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextTab === "briefing") {
            next.delete("tab");
          } else {
            next.set("tab", nextTab);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  return (
    <VoiceCompanionPageContent
      {...props}
      activeTab={activeTab}
      onSelectTab={handleSelectTab}
    />
  );
}

function StandaloneVoiceCompanionPage(props: VoiceCompanionPageProps) {
  const [activeTab, setActiveTab] = useState<PrimaryWorkspaceTab>(() =>
    typeof window !== "undefined"
      ? parseWorkspaceTab(
          new URLSearchParams(window.location.search).get("tab"),
        )
      : "briefing",
  );
  return (
    <VoiceCompanionPageContent
      {...props}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
    />
  );
}

/**
 * Lazy-loadable Bot FM & Briefing workspace combining the Daily Commute
 * Briefing Podcast Player, Bot FM Three-Track Radio controls, Local Voice
 * Cloning Studio, and Private Live Meeting Coach Sidebar.
 */
export function VoiceCompanionPage(props: VoiceCompanionPageProps = {}) {
  const inRouter = useInRouterContext();
  return inRouter ? (
    <RouterAwareVoiceCompanionPage {...props} />
  ) : (
    <StandaloneVoiceCompanionPage {...props} />
  );
}

/**
 * Top-level `/t/:tenantId/briefing` route wrapper rendered directly inside
 * `RoomShell`. Provides the single scrollable `<main>` landmark that
 * `SettingsPage` supplies for `/settings/voice-companion`, preventing bottom
 * clipping on desktop and mobile while avoiding nested `<main>` landmarks.
 */
export function BriefingRoutePage(props: VoiceCompanionPageProps = {}) {
  const { t } = useTranslation();
  return (
    <main
      aria-label={t(m.pageTitle)}
      className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto bg-app-canvas [scrollbar-gutter:stable]"
      data-testid="briefing-route-main"
    >
      <VoiceCompanionPage {...props} />
    </main>
  );
}

export default VoiceCompanionPage;
