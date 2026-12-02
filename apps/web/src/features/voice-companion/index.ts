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
  BargeInHandoffPayload,
  BriefingAwayRecapItem,
  BriefingCalendarEvent,
  BriefingChapterManifest,
  BriefingHighlight,
  BriefingInput,
  BriefingMeetingFollowUp,
  BriefingPocketNote,
  BriefingPodcastManifest,
  BriefingPodcastStyle,
  BriefingSessionView,
  CoachCard,
  CoachCardCategory,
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
