import { errorMessage } from "@linger/service-kit";
import {
  HeadphonesIcon,
  Mic01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { createTeamHubMessageContent } from "@/features/teamhub/teamhub-message-content";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubPocketNotePage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { createVoiceCompanionClient, type VoiceCompanionClient } from "./api";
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
  useToggleCoachQuietModeMutation,
  useVoiceRegistry,
} from "./queries";
import type {
  BargeInHandoffPayload,
  BriefingInput,
  BriefingPodcastStyle,
  MeetingCoachStateSnapshot,
  PlaybackCommandRequest,
  RegisterVoiceProfileRequest,
  VoiceProfileRole,
} from "./types";
import { VoiceCloneStudio } from "./voice-clone-studio";
import { voiceCompanionStrings as m } from "./voice-companion.messages";

type PrimaryWorkspaceTab = "briefing" | "studio";

export interface VoiceCompanionPageProps {
  /** Injectable client override for embedded hosts or unit tests. */
  readonly client?: VoiceCompanionClient;
  /** Optional TanStack Query cache scope (e.g. tenant or computer ID). */
  readonly scope?: string;
  /** Structured briefing source items provided by workspace context. */
  readonly briefingInput?: BriefingInput;
  /** Callback fired when the listener interrupts playback to ask Another Me. */
  readonly onBargeInHandoff?: (handoff: BargeInHandoffPayload) => void;
}

const DEFAULT_BRIEFING_INPUT: BriefingInput = {
  dateLabel: "Today",
  awayRecap: [],
  calendarEvents: [],
  meetingFollowUps: [],
  pocketNotes: [],
  highlights: [],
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

function formatError(error: unknown): string | null {
  if (!error) return null;
  return errorMessage(error);
}

/**
 * Lazy-loadable Offline Local Voice Companion page combining the Daily Commute
 * Briefing Podcast Player, Local Voice Cloning Studio, and Private Live Meeting
 * Coach Sidebar.
 */
export function VoiceCompanionPage({
  briefingInput: briefingInputProp,
  client: clientProp,
  onBargeInHandoff,
  scope: scopeProp,
}: VoiceCompanionPageProps = {}) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const params = useParams();
  const tenantId = params.tenantId;
  const scope = scopeProp ?? tenantId ?? "local";
  const client = useMemo(
    () => clientProp ?? createVoiceCompanionClient(),
    [clientProp],
  );
  const [activeTab, setActiveTab] = useState<PrimaryWorkspaceTab>("briefing");
  const [handoffError, setHandoffError] = useState<string | null>(null);

  const shouldLoadPocketNotes = Boolean(
    !briefingInputProp && runtime && tenantId,
  );
  const pocketNotesQuery = useQuery({
    queryKey: [
      "teamhub",
      tenantId ?? "none",
      "voice-companion-pocket-notes",
    ] as const,
    queryFn: async (): Promise<TeamHubPocketNotePage | null> => {
      if (!runtime || !tenantId) return null;
      return teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/me/pocket-notes", {
          params: { path: { tenantId }, query: { limit: 7 } },
        }),
      );
    },
    enabled: shouldLoadPocketNotes,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const briefingInput = useMemo<BriefingInput>(() => {
    if (briefingInputProp) return briefingInputProp;
    const page = pocketNotesQuery.data;
    if (!page) return DEFAULT_BRIEFING_INPUT;
    return {
      ...DEFAULT_BRIEFING_INPUT,
      dateLabel: page.today || DEFAULT_BRIEFING_INPUT.dateLabel,
      pocketNotes: page.items
        .filter((item) => item.text.trim().length > 0)
        .slice(0, 5)
        .map((item) => ({
          id: item.date,
          title: item.date,
          content: item.text.trim(),
          createdAt: item.updated_at,
        })),
    };
  }, [briefingInputProp, pocketNotesQuery.data]);

  const handleDefaultBargeInHandoff = useCallback(
    async (handoff: BargeInHandoffPayload) => {
      if (!runtime || !tenantId) return;
      setHandoffError(null);
      try {
        const anotherMe = await teamHubData(
          runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
            params: { path: { tenantId } },
          }),
        );
        if (!anotherMe.room_id) {
          throw new Error("Another Me room is unavailable in this workspace.");
        }
        const content = createTeamHubMessageContent({
          files: [],
          mentions: [],
          text: `[Voice Briefing · ${handoff.chapterTitle}] ${handoff.userUtterance}`,
        });
        await teamHubData(
          runtime.client.api.POST("/v0/rooms/{roomId}/messages", {
            body: content,
            params: {
              header: idempotencyHeader(createTeamHubIdempotencyKey()),
              path: { roomId: anotherMe.room_id },
            },
          }),
        );
      } catch (error) {
        setHandoffError(errorMessage(error));
      }
    },
    [runtime, tenantId],
  );

  const resolvedBargeInHandoff =
    onBargeInHandoff ??
    (runtime && tenantId
      ? (handoff: BargeInHandoffPayload) => {
          void handleDefaultBargeInHandoff(handoff);
        }
      : undefined);

  const voicesQuery = useVoiceRegistry(client, scope);
  const briefingQuery = useLatestBriefing(client, scope);
  const coachQuery = useMeetingCoachState(client, scope);

  const registerVoice = useRegisterVoiceMutation(client, scope);
  const assignRole = useAssignVoiceRoleMutation(client, scope);
  const deleteVoice = useDeleteVoiceMutation(client, scope);
  const generateBriefing = useGenerateBriefingMutation(client, scope);
  const controlPlayback = usePlaybackControlMutation(client, scope);
  const toggleQuietMode = useToggleCoachQuietModeMutation(client, scope);
  const pinCoachCard = usePinCoachCardMutation(client, scope);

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
      id: "studio",
      label: (
        <>
          <Icon icon={Mic01Icon} size={14} />
          <span>{t(m.tabVoiceStudio)}</span>
        </>
      ),
    },
  ];

  const privacyHost =
    coachQuery.data?.privacy.asrEndpointHost ??
    FALLBACK_COACH_STATE.privacy.asrEndpointHost;

  const isLoadingInitial =
    voicesQuery.isLoading && briefingQuery.isLoading && coachQuery.isLoading;
  const allErrored =
    voicesQuery.isError && briefingQuery.isError && coachQuery.isError;
  const primaryLoadError =
    formatError(voicesQuery.error) ??
    formatError(briefingQuery.error) ??
    formatError(coachQuery.error);

  async function handleRegisterVoice(request: RegisterVoiceProfileRequest) {
    await registerVoice.mutateAsync(request);
  }

  async function handleAssignRole(
    role: VoiceProfileRole,
    profileId: string | null,
  ) {
    await assignRole.mutateAsync({ role, profileId });
  }

  async function handleDeleteVoice(profileId: string) {
    await deleteVoice.mutateAsync(profileId);
  }

  async function handleGenerateBriefing(style: BriefingPodcastStyle) {
    await generateBriefing.mutateAsync({
      style,
      input: briefingInput,
      synthesizeAudio: true,
    });
  }

  async function handleControlPlayback(
    briefingId: string,
    command: PlaybackCommandRequest,
  ): Promise<BargeInHandoffPayload | undefined> {
    const response = await controlPlayback.mutateAsync({ briefingId, command });
    return response.handoff;
  }

  async function handleToggleQuietMode(quietMode: boolean) {
    await toggleQuietMode.mutateAsync(quietMode);
  }

  async function handleTogglePinCard(cardId: string, pinned: boolean) {
    await pinCoachCard.mutateAsync({ cardId, pinned });
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6 sm:px-6">
      {/* Top header */}
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-app-border pb-4">
        <div>
          <h1 className="text-xl font-semibold text-app-ink">
            {t(m.pageTitle)}
          </h1>
          <p className="mt-1 text-sm text-app-muted">{t(m.pageSubtitle)}</p>
        </div>
        {allErrored ? (
          <StatusPill tone="danger">{t(m.serviceUnavailableBadge)}</StatusPill>
        ) : (
          <div className="inline-flex items-center gap-1.5 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-1 text-xs font-medium text-(--app-status-success-text)">
            <Icon icon={Shield01Icon} size={14} />
            <span>{t(m.localPrivacyBadge)}</span>
            <span className="opacity-75">
              {t(m.localPrivacyDetail, { host: privacyHost })}
            </span>
          </div>
        )}
      </header>

      {isLoadingInitial ? (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <Skeleton className="h-80 w-full rounded-xl" />
          <Skeleton className="h-80 w-full rounded-xl" />
        </div>
      ) : allErrored ? (
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">
            {primaryLoadError || t(m.errorLoadingState)}
          </FormFeedback>
          <Button
            onClick={() => {
              void voicesQuery.refetch();
              void briefingQuery.refetch();
              void coachQuery.refetch();
            }}
            tone="secondary"
          >
            {t(m.retryButton)}
          </Button>
        </div>
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_23rem]">
          {/* Primary workspace: Briefing Player & Voice Cloning Studio */}
          <div className="flex min-w-0 flex-col gap-4">
            <SegmentedTabs
              items={workspaceTabs}
              label={t(m.pageTitle)}
              onChange={(next) => setActiveTab(next)}
              value={activeTab}
            />

            {activeTab === "briefing" ? (
              <CommutePodcastPlayer
                errorMessage={
                  handoffError ??
                  formatError(generateBriefing.error) ??
                  formatError(controlPlayback.error) ??
                  formatError(briefingQuery.error)
                }
                isControlling={controlPlayback.isPending}
                isGenerating={generateBriefing.isPending}
                onBargeInHandoff={resolvedBargeInHandoff}
                onControlPlayback={handleControlPlayback}
                onGenerateBriefing={handleGenerateBriefing}
                session={briefingQuery.data?.briefing ?? null}
              />
            ) : (
              <VoiceCloneStudio
                assignments={
                  voicesQuery.data?.assignments ?? {
                    another_me: null,
                    podcast_host: null,
                    co_host: null,
                  }
                }
                errorMessage={
                  formatError(registerVoice.error) ??
                  formatError(assignRole.error) ??
                  formatError(deleteVoice.error) ??
                  formatError(voicesQuery.error)
                }
                isAssigning={assignRole.isPending}
                isDeleting={deleteVoice.isPending}
                isRegistering={registerVoice.isPending}
                onAssignRole={handleAssignRole}
                onDeleteVoice={handleDeleteVoice}
                onRegisterVoice={handleRegisterVoice}
                profiles={voicesQuery.data?.profiles ?? []}
              />
            )}
          </div>

          {/* Right docked Live Private Meeting Coach sidebar */}
          <MeetingCoachSidebar
            errorMessage={
              formatError(toggleQuietMode.error) ??
              formatError(pinCoachCard.error) ??
              formatError(coachQuery.error)
            }
            isUpdating={toggleQuietMode.isPending || pinCoachCard.isPending}
            onTogglePinCard={handleTogglePinCard}
            onToggleQuietMode={handleToggleQuietMode}
            state={coachQuery.data ?? FALLBACK_COACH_STATE}
          />
        </div>
      )}
    </div>
  );
}

export default VoiceCompanionPage;
