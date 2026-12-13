export {
  createVoiceCompanionClient,
  VoiceCompanionApiError,
  type VoiceCompanionClient,
  type VoiceCompanionClientOptions,
} from "./api";
export {
  CommutePodcastPlayer,
  type CommutePodcastPlayerProps,
} from "./commute-podcast-player";
export {
  MeetingCoachSidebar,
  type MeetingCoachSidebarProps,
} from "./meeting-coach-sidebar";
export {
  latestBriefingQueryOptions,
  meetingCoachQueryOptions,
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
  voiceCompanionBriefingKey,
  voiceCompanionCoachKey,
  voiceCompanionVoicesKey,
  voiceRegistryQueryOptions,
} from "./queries";
export {
  VoiceCloneStudio,
  type VoiceCloneStudioProps,
} from "./voice-clone-studio";
export {
  VoiceCompanionPage,
  type VoiceCompanionPageProps,
} from "./voice-companion-page";
export { voiceCompanionStrings } from "./voice-companion.messages";
export type {
  AudioTranscribeRequest,
  AudioTranscribeResponse,
  BargeInHandoffPayload,
  BargeInReceipt,
  BriefingAwayRecapItem,
  BriefingCalendarEvent,
  BriefingChapterManifest,
  BriefingContextCounts,
  BriefingHighlight,
  BriefingInput,
  BriefingMeetingFollowUp,
  BriefingPocketNote,
  BriefingPodcastManifest,
  BriefingPodcastStyle,
  BriefingRoutineState,
  BriefingSessionView,
  CoachCard,
  CoachCardCategory,
  DjSpeakRequest,
  DjSpeakResponse,
  GenerateBriefingRequest,
  MeetingCoachStateSnapshot,
  MeetingPrivacyStatus,
  PlaybackCommandRequest,
  PlaybackCommandResponse,
  PlaybackState,
  RegisterVoiceProfileRequest,
  VoiceClipQualityMetrics,
  VoiceProfile,
  VoiceProfileRole,
  VoiceQualityWarning,
  VoiceRegistrySnapshot,
  VoiceRoleAssignments,
} from "./types";
