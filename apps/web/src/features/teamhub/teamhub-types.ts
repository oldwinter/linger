import type { components } from "@linger/wire-contracts/teamhub-public/types";
export type TeamHubActor = components["schemas"]["Actor"];
export type TeamHubActorRef = components["schemas"]["ActorRef"];
export type TeamHubTeamMdDocument = components["schemas"]["TeamMdDocument"];
export type TeamHubTeamMdParticipant =
  components["schemas"]["TeamMdParticipant"];
export type TeamHubAgentReasoningEffort =
  components["schemas"]["AgentReasoningEffort"];
export type TeamHubRoomBackgroundTask =
  components["schemas"]["RoomBackgroundTask"];
export type TeamHubRoomBackgroundTaskStatus =
  components["schemas"]["RoomBackgroundTaskStatus"];
export type TeamHubRoomBackgroundTaskActivityPhase =
  components["schemas"]["RoomBackgroundTaskActivityPhase"];
export type TeamHubRoomBackgroundTaskActivityKind = NonNullable<
  TeamHubRoomBackgroundTask["activity_kind"]
>;
export type TeamHubRoomRunCancelResult =
  components["schemas"]["RoomRunCancelResult"];
export type TeamHubRoomRunRedeliverResult =
  components["schemas"]["RoomRunRedeliverResult"];
export type TeamHubRoomRunRecoveryOrigin =
  components["schemas"]["RoomRunRecoveryOrigin"];
export type TeamHubRoomRunResumeResult =
  components["schemas"]["RoomRunResumeResult"];
export type TeamHubRestartResumeSettings =
  components["schemas"]["RestartResumeSettings"];
export type TeamHubRestartResumeSettingsUpdateRequest =
  components["schemas"]["RestartResumeSettingsUpdateRequest"];
export type TeamHubRoomQueuedMessage =
  components["schemas"]["RoomQueuedMessage"];
export type TeamHubRoomQueuedMessageList =
  components["schemas"]["RoomQueuedMessageList"];
export type TeamHubRoomQueuedMessageSteerResult =
  components["schemas"]["RoomQueuedMessageSteerResult"];
export type TeamHubRoomQueuedMessageCancelResult =
  components["schemas"]["RoomQueuedMessageCancelResult"];
export type TeamHubRoomContextTelemetryList =
  components["schemas"]["RoomContextTelemetryList"];
export type TeamHubTenantUsageSummaryRange =
  components["schemas"]["TenantUsageSummaryRange"];
export type TeamHubTenantUsageKpiSummary =
  components["schemas"]["TenantUsageKpiSummary"];
export type TeamHubTenantUsageDailyBucket =
  components["schemas"]["TenantUsageDailyBucket"];
export type TeamHubTenantUsageAgentBreakdown =
  components["schemas"]["TenantUsageAgentBreakdown"];
export type TeamHubTenantUsageModelBreakdown =
  components["schemas"]["TenantUsageModelBreakdown"];
export type TeamHubTenantUsageFailureCodeCount =
  components["schemas"]["TenantUsageFailureCodeCount"];
export type TeamHubTenantUsageRecentRun =
  components["schemas"]["TenantUsageRecentRun"];
export type TeamHubTenantUsageHeatmapDay =
  components["schemas"]["TenantUsageHeatmapDay"];
export type TeamHubTenantUsageTokenComposition =
  components["schemas"]["TenantUsageTokenComposition"];
export type TeamHubTenantUsageSummary =
  components["schemas"]["TenantUsageSummary"];
export type TeamHubUsageUpdatedEvent =
  components["schemas"]["AgentRuntimeUsageUpdatedEvent"];
export type TeamHubMessageReplyTelemetry =
  components["schemas"]["MessageReplyTelemetry"];
export type TeamHubRoomAgentContextTelemetry =
  components["schemas"]["RoomAgentContextTelemetry"];
export type TeamHubRoomContextEstimatedBreakdown =
  components["schemas"]["RoomContextEstimatedBreakdown"];
export type TeamHubRoomContextLastUsage =
  components["schemas"]["RoomContextLastUsage"];
export type TeamHubRoomContextSessionUsage =
  components["schemas"]["RoomContextSessionUsage"];
export type TeamHubRoomContextCompactionState =
  components["schemas"]["RoomContextCompactionState"];
export type TeamHubRoomRunUsageSummary =
  components["schemas"]["RoomRunUsageSummary"];
export type TeamHubCreatableAgentType =
  components["schemas"]["CreatableAgentType"];
export type TeamHubMessageActivityLog =
  components["schemas"]["MessageActivityLog"];
export type TeamHubMessageActivityInstructions =
  components["schemas"]["MessageActivityInstructions"];
export type TeamHubMessageActivityRecord =
  components["schemas"]["MessageActivityRecord"];
export type TeamHubAnotherMe = components["schemas"]["AnotherMe"];
export type TeamHubSystemWorkloadKind =
  components["schemas"]["SystemWorkloadKind"];
export type TeamHubSystemModelRouteMode =
  components["schemas"]["SystemModelRouteMode"];
export type TeamHubSystemModelRouteSource =
  components["schemas"]["SystemModelRouteSource"];
export type TeamHubSystemModelReasoningEffort =
  components["schemas"]["SystemModelReasoningEffort"];
export type TeamHubSystemModelRouteOverride =
  components["schemas"]["SystemModelRouteOverride"];
export type TeamHubSystemModelRouteEffective =
  components["schemas"]["SystemModelRouteEffective"];
export type TeamHubSystemModelRouteAnotherMeSummary =
  components["schemas"]["SystemModelRouteAnotherMeSummary"];
export type TeamHubSystemModelRouteItem =
  components["schemas"]["SystemModelRouteItem"];
export type TeamHubSystemModelRouteList =
  components["schemas"]["SystemModelRouteList"];
export type TeamHubUpdateSystemModelRouteRequest =
  components["schemas"]["UpdateSystemModelRouteRequest"];
export type TeamHubSystemModelRoutePresetKind =
  components["schemas"]["SystemModelRoutePresetKind"];
export type TeamHubApplySystemModelRoutePresetRequest =
  components["schemas"]["ApplySystemModelRoutePresetRequest"];
export type TeamHubApplySystemModelRoutePresetResponse =
  components["schemas"]["ApplySystemModelRoutePresetResponse"];
export type TeamHubPocketNote = components["schemas"]["PocketNote"];
export type TeamHubPocketNotePage = components["schemas"]["PocketNotePage"];
export type TeamHubProactiveRuleBook =
  components["schemas"]["ProactiveRuleBook"];
export type TeamHubProactiveRule = components["schemas"]["ProactiveRule"];
export type TeamHubProactiveAction = components["schemas"]["ProactiveAction"];
export type TeamHubProactiveMandate = components["schemas"]["ProactiveMandate"];
export type TeamHubTaskSubscription = components["schemas"]["TaskSubscription"];
export type TeamHubTaskSubscriptionSourceType =
  components["schemas"]["TaskSubscriptionSourceType"];
export type TeamHubLocalRuntimeType = components["schemas"]["LocalRuntimeType"];
export type TeamHubRuntimeCommand = components["schemas"]["RuntimeCommand"];
export type TeamHubRuntimeDirectives =
  components["schemas"]["RuntimeDirectives"];
export type TeamHubLocalRuntimeHealth =
  components["schemas"]["LocalRuntimeHealth"];
export type TeamHubLocalRuntimeHealthObservation =
  components["schemas"]["LocalRuntimeHealthObservation"];
export type TeamHubLocalComputer = components["schemas"]["LocalComputer"];
export type TeamHubLocalComputerPage =
  components["schemas"]["LocalComputerPage"];
export type TeamHubLocalComputerPlugin =
  components["schemas"]["LocalComputerPlugin"];
export type TeamHubPluginEnvKeySpec = components["schemas"]["PluginEnvKeySpec"];
export type TeamHubPluginConfigureRequest =
  components["schemas"]["PluginConfigureRequest"];
export type TeamHubPluginConfigureView =
  components["schemas"]["PluginConfigureView"];
export type TeamHubPluginCapability = components["schemas"]["PluginCapability"];
export type TeamHubPluginConnector = components["schemas"]["PluginConnector"];
export type TeamHubLocalComputerAppGrant =
  components["schemas"]["LocalComputerAppGrant"];
export type TeamHubLocalComputerAppGrantList =
  components["schemas"]["LocalComputerAppGrantList"];
export type TeamHubBrowserConnectionStatus =
  components["schemas"]["BrowserConnectionStatus"];
export type TeamHubTenantAgent = components["schemas"]["TenantAgent"];
export type TeamHubTenantAgentPage = components["schemas"]["TenantAgentPage"];
export type TeamHubTenantAgentAvailabilitySnapshot =
  components["schemas"]["TenantAgentAvailabilitySnapshot"];
export type TeamHubTenantAgentCreateInput =
  components["schemas"]["TenantAgentCreateRequest"];
export type TeamHubTenantAgentUpdateInput =
  components["schemas"]["TenantAgentUpdateRequest"];
export type TeamHubAgentVisibilityScope =
  components["schemas"]["AgentVisibilityScope"];
export type TeamHubAgentTemplateCategory =
  components["schemas"]["AgentTemplateCategory"];
export type TeamHubAgentTemplatePresetSchedule =
  components["schemas"]["AgentTemplatePresetSchedule"];
export type TeamHubAgentTemplatePackage =
  components["schemas"]["AgentTemplatePackage"];
export type TeamHubAgentTemplateListResponse =
  components["schemas"]["AgentTemplateListResponse"];
export type TeamHubAgentMemoryJournalMonth =
  components["schemas"]["AgentMemoryJournalMonth"];
export type TeamHubAgentMemoryState = components["schemas"]["AgentMemoryState"];
export type TeamHubAgentMemoryRevisionSource =
  components["schemas"]["AgentMemoryRevisionSource"];
export type TeamHubAgentMemoryRevision =
  components["schemas"]["AgentMemoryRevision"];
export type TeamHubAgentMemoryUpdateRequest =
  components["schemas"]["AgentMemoryUpdateRequest"];
export type TeamHubAgentMemoryUpdateResponse =
  components["schemas"]["AgentMemoryUpdateResponse"];
export type TeamHubAgentMemoryHistoryResponse =
  components["schemas"]["AgentMemoryHistoryResponse"];
export type TeamHubAgentMemoryUndoResponse =
  components["schemas"]["AgentMemoryUndoResponse"];
export type TeamHubSkillManifest = components["schemas"]["SkillManifest"];
export type TeamHubSkillManifestContent =
  components["schemas"]["SkillManifestContent"];
export type TeamHubSkillManifestFileEntry =
  components["schemas"]["SkillManifestFileEntry"];
export type TeamHubAgentSkillBinding =
  components["schemas"]["AgentSkillBinding"];
export type TeamHubAgentSkillBindingList =
  components["schemas"]["AgentSkillBindingList"];
export type TeamHubAgentSkillBindingPutRequest =
  components["schemas"]["AgentSkillBindingPutRequest"];
export type TeamHubLocalSkillScan = components["schemas"]["LocalSkillScan"];
export type TeamHubLocalSkillCandidate =
  components["schemas"]["LocalSkillCandidate"];
export type TeamHubLocalSkillImportRequest =
  components["schemas"]["LocalSkillImportRequest"];
export type TeamHubLocalSkillImportResult =
  components["schemas"]["LocalSkillImportResult"];
export type TeamHubDocument = components["schemas"]["Document"];
export type TeamHubDocumentContentRole =
  components["schemas"]["DocumentContentRoleV2"];
export type TeamHubDocumentAgentMentionCandidate =
  components["schemas"]["DocumentAgentMentionCandidateV1"];
export type TeamHubDocumentPage = components["schemas"]["DocumentPage"];
export type TeamHubDocumentHistoryContent =
  components["schemas"]["DocumentHistoryContent"];
export type TeamHubDocumentHistoryEntry =
  components["schemas"]["DocumentHistoryEntry"];
export interface TeamHubDocumentUpload {
  file: File;
  parentId?: string;
  representationFormat: string;
}
export type TeamHubDocumentVersion = components["schemas"]["DocumentVersion"];
export type TeamHubDocumentPreviewSession =
  components["schemas"]["DocumentPreviewSession"];
export interface TeamHubDocumentVersionUpload {
  expectedCurrentVersionId: string;
  file: File;
  representationFormat: string;
}
export type TeamHubMyDocumentTree = components["schemas"]["MyDocumentTree"];
export type TeamHubDocumentPlacementFolder =
  components["schemas"]["DocumentPlacementFolder"];
export type TeamHubDocumentPlacementNode =
  components["schemas"]["DocumentPlacementNode"];
export type TeamHubDocumentTreeSummary =
  components["schemas"]["DocumentTreeSummary"];
export type TeamHubDocumentFolderSummary =
  components["schemas"]["DocumentFolderSummary"];
export type TeamHubDocumentFolderDeleteResult =
  components["schemas"]["DocumentFolderDeleteResult"];
export type TeamHubDocumentBatchTrashResult =
  components["schemas"]["DocumentBatchTrashResult"];
export type TeamHubLibraryTrashDocument =
  components["schemas"]["LibraryTrashDocument"];
export type TeamHubLibraryTrashPage = components["schemas"]["LibraryTrashPage"];
export type TeamHubLibraryTrashPurgeResult =
  components["schemas"]["LibraryTrashPurgeResult"];
export type TeamHubTenantStorageSummary =
  components["schemas"]["TenantStorageSummary"];
export type TeamHubStorageLargeDocument =
  components["schemas"]["StorageLargeDocument"];
export type TeamHubStorageOwnerBreakdown =
  components["schemas"]["StorageOwnerBreakdown"];
export type TeamHubVoiceSession = components["schemas"]["VoiceSession"];
export type TeamHubVoiceMediaPolicy = components["schemas"]["VoiceMediaPolicy"];
export type TeamHubVoiceSpeechProvider =
  components["schemas"]["VoiceSpeechProvider"];
export type TeamHubVoiceSettings = components["schemas"]["VoiceSettings"];
export type TeamHubUpdateVoiceSettingsRequest =
  components["schemas"]["UpdateVoiceSettingsRequest"];
export type TeamHubVoiceTtsEngine = components["schemas"]["VoiceTtsEngine"];
export type TeamHubVoiceTtsCoexistPolicy =
  components["schemas"]["VoiceTtsCoexistPolicy"];
export type TeamHubLocalSpeechView = components["schemas"]["LocalSpeechView"];
export type TeamHubLocalSpeechModel = components["schemas"]["LocalSpeechModel"];
export type TeamHubLocalSpeechRuntime =
  components["schemas"]["LocalSpeechRuntime"];
export type TeamHubLocalSpeechActionRequest =
  components["schemas"]["LocalSpeechActionRequest"];
export type TeamHubLocalSpeechFallbackReason =
  components["schemas"]["LocalSpeechFallbackReason"];
export type TeamHubLocalSpeechEffectiveDevice =
  components["schemas"]["LocalSpeechEffectiveDevice"];
export type TeamHubLocalSpeechErrorCode =
  components["schemas"]["LocalSpeechErrorCode"];
export type TeamHubLocalTtsView = components["schemas"]["LocalTtsView"];
export type TeamHubLocalTtsModel = components["schemas"]["LocalTtsModel"];
export type TeamHubLocalTtsVoice = components["schemas"]["LocalTtsVoice"];
export type TeamHubLocalTtsRuntime = components["schemas"]["LocalTtsRuntime"];
export type TeamHubLocalTtsActionRequest =
  components["schemas"]["LocalTtsActionRequest"];
export type TeamHubLocalTtsFallbackReason =
  components["schemas"]["LocalTtsFallbackReason"];
export type TeamHubLocalTtsErrorCode =
  components["schemas"]["LocalTtsErrorCode"];
export type TeamHubLocalTtsSynthesizeRequest =
  components["schemas"]["LocalTtsSynthesizeRequest"];
export type TeamHubLocalTtsSynthesizeResponse =
  components["schemas"]["LocalTtsSynthesizeResponse"];
export type TeamHubVoiceProvider = components["schemas"]["VoiceProvider"];
export type TeamHubVoiceProviderKeyStatus =
  components["schemas"]["VoiceProviderKeyStatus"];
export type TeamHubVoiceConnectionCredential =
  components["schemas"]["VoiceConnectionCredential"];
export type TeamHubVoiceCapture = components["schemas"]["VoiceCapture"];
export type TeamHubVoiceCaptureQuestion =
  components["schemas"]["VoiceCaptureQuestion"];
export type TeamHubVoiceTranscriptEvent =
  components["schemas"]["VoiceTranscriptEvent"];
export type TeamHubVoiceTranscriptEventPage =
  components["schemas"]["VoiceTranscriptEventPage"];
export type TeamHubPersonalWiki = components["schemas"]["PersonalWiki"];
export type TeamHubPersonalWikiDiagnostics =
  components["schemas"]["PersonalWikiDiagnostics"];
export type TeamHubPersonalWikiDispatchFailureReason =
  components["schemas"]["PersonalWikiDispatchFailureReason"];
export type TeamHubPersonalWikiSourceRejectionReason =
  components["schemas"]["PersonalWikiSourceRejectionReason"];
export type TeamHubPersonalWikiRefresh =
  components["schemas"]["PersonalWikiRefresh"];
export type TeamHubPersonalWikiRefreshOutcome =
  components["schemas"]["PersonalWikiRefreshOutcome"];
export type TeamHubPersonalWikiRefreshRequest =
  components["schemas"]["PersonalWikiRefreshRequest"];
export type TeamHubWikiPageDisplayState =
  components["schemas"]["WikiPageDisplayState"];
export type TeamHubWikiPageDisplayStateEntry =
  components["schemas"]["WikiPageDisplayStateEntry"];
export type TeamHubWikiPageDisplayStatesResponse =
  components["schemas"]["WikiPageDisplayStatesResponse"];
export type TeamHubWikiPageAnnotationKind =
  components["schemas"]["WikiPageAnnotationKind"];
export type TeamHubWikiPageAnnotation =
  components["schemas"]["WikiPageAnnotation"];
export type TeamHubWikiPageAnnotationListResponse =
  components["schemas"]["WikiPageAnnotationListResponse"];
export type TeamHubWikiDevSourceKind =
  components["schemas"]["WikiDevSourceKind"];
export type TeamHubWikiDevSourcePolicy =
  components["schemas"]["WikiDevSourcePolicy"];
export type TeamHubUpdateWikiDevSourcePolicyRequest =
  components["schemas"]["UpdateWikiDevSourcePolicyRequest"];
export type TeamHubIngestWikiDevSourceRequest =
  components["schemas"]["IngestWikiDevSourceRequest"];
export type TeamHubIngestWikiDevSourceResponse =
  components["schemas"]["IngestWikiDevSourceResponse"];
export type TeamHubWikiProposalKind = components["schemas"]["WikiProposalKind"];
export type TeamHubWikiProposalStatus =
  components["schemas"]["WikiProposalStatus"];
export type TeamHubWikiProposal = components["schemas"]["WikiProposal"];
export type TeamHubWikiProposalListResponse =
  components["schemas"]["WikiProposalListResponse"];
export type TeamHubDecideWikiProposalRequest =
  components["schemas"]["DecideWikiProposalRequest"];
export type TeamHubDecideWikiProposalResponse =
  components["schemas"]["DecideWikiProposalResponse"];
export type TeamHubMemoryEntry = components["schemas"]["MemoryEntry"];
export type TeamHubExternalConnection =
  components["schemas"]["ExternalConnection"];
export type TeamHubExternalApp = components["schemas"]["ExternalApp"];
export type TeamHubWebSearchBackend = components["schemas"]["WebSearchBackend"];
export type TeamHubWebSearchKeyBackend =
  components["schemas"]["WebSearchKeyBackend"];
export type TeamHubWebSearchSearchBackend =
  components["schemas"]["WebSearchSearchBackend"];
export type TeamHubWebSearchBackendList =
  components["schemas"]["WebSearchBackendList"];
export type TeamHubExternalAppKey = components["schemas"]["ExternalAppKey"];
export type TeamHubExternalAppList = components["schemas"]["ExternalAppList"];
export type TeamHubExternalProviderKeyStatus =
  components["schemas"]["ExternalProviderKeyStatus"];
export type TeamHubExternalConnectionList =
  components["schemas"]["ExternalConnectionList"];
export type TeamHubExternalConnectionWritePolicy =
  components["schemas"]["ExternalConnectionWritePolicy"];
export type TeamHubExternalConnectionAgentAccess =
  components["schemas"]["ExternalConnectionAgentAccess"];
export type TeamHubExternalConnectionAgentAccessList =
  components["schemas"]["ExternalConnectionAgentAccessList"];
export type TeamHubDisconnectExternalConnectionInput =
  components["schemas"]["DisconnectExternalConnectionRequest"];
export type TeamHubSlackConversation =
  components["schemas"]["SlackConversation"];
export type TeamHubSlackConversationPage =
  components["schemas"]["SlackConversationPage"];
export type TeamHubDiscordChannel = components["schemas"]["DiscordChannel"];
export type TeamHubDiscordChannelList =
  components["schemas"]["DiscordChannelList"];
export type TeamHubGoogleCalendar = components["schemas"]["GoogleCalendar"];
export type TeamHubGoogleCalendarPage =
  components["schemas"]["GoogleCalendarPage"];
export type TeamHubGitHubRepository = components["schemas"]["GitHubRepository"];
export type TeamHubGitHubRepositoryPage =
  components["schemas"]["GitHubRepositoryPage"];
export type TeamHubNotionResource = components["schemas"]["NotionResource"];
export type TeamHubNotionResourcePage =
  components["schemas"]["NotionResourcePage"];
export type TeamHubPersonalProfileSourceSelection =
  components["schemas"]["PersonalProfileSourceSelection"];
export type TeamHubPersonalProfile = components["schemas"]["PersonalProfile"];
export type TeamHubPersonalProfileRevision =
  components["schemas"]["PersonalProfileRevision"];
export type TeamHubPersonalProfileDocument =
  components["schemas"]["PersonalProfileDocument"];
export type TeamHubPersonalProfileReplaceInput =
  components["schemas"]["PersonalProfileReplaceRequest"];
export type TeamHubPersonalProfileModule =
  components["schemas"]["PersonalProfileModule"];
export type TeamHubPersonalProfileTimelineEntry =
  components["schemas"]["PersonalProfileTimelineEntry"];
export type TeamHubAccountProfile = components["schemas"]["AccountProfile"];
export type TeamHubAccountProfileUpdate =
  components["schemas"]["AccountProfileUpdateRequest"];
export type TeamHubPersonalProfileGeneration =
  components["schemas"]["PersonalProfileGeneration"];
export type TeamHubPersonalProfileGenerationList =
  components["schemas"]["PersonalProfileGenerationList"];
export type TeamHubPersonalProfileGenerationCreateInput =
  components["schemas"]["PersonalProfileGenerationCreateRequest"];
export type TeamHubPersonalProfileGenerationSourceInput =
  components["schemas"]["PersonalProfileGenerationSourceInput"];
export type TeamHubCurrentIdentity = components["schemas"]["CurrentIdentity"];
export type TeamHubErrorResponse = components["schemas"]["ErrorResponse"];
export type TeamHubMessage = components["schemas"]["Message"];
export type TeamHubMessageDeliveryMode =
  components["schemas"]["MessageDeliveryMode"];
export type TeamHubMessageReactionId =
  components["schemas"]["MessageReactionId"];
export type TeamHubMessageReaction = components["schemas"]["MessageReaction"];
export type TeamHubMessageAttachmentUpload =
  components["schemas"]["MessageAttachmentUpload"];
export type TeamHubMessageCard =
  components["schemas"]["DecisionRequestedMessageCard"];
export type TeamHubMessageCardHumanActorRef =
  components["schemas"]["MessageCardHumanActorRef"];
export type TeamHubWorkItem = components["schemas"]["WorkItem"];
export type TeamHubWorkItemCreateInput =
  components["schemas"]["WorkItemCreateRequest"];
export type TeamHubWorkItemPage = components["schemas"]["WorkItemPage"];
export type TeamHubWorkItemComment = components["schemas"]["WorkItemComment"];
export type TeamHubWorkItemTimelineEntry =
  components["schemas"]["WorkItemTimelineEntry"];
export type TeamHubWorkItemPriority = components["schemas"]["WorkItemPriority"];
export type TeamHubTaskExecution =
  components["schemas"]["TaskExecutionProjection"];
export type TeamHubTaskActivityPage = Omit<
  components["schemas"]["TaskRuntimePresentationRunPage"],
  "active_items" | "history_items"
> & {
  active_items: TeamHubRunStatus[];
  history_items: TeamHubRunStatus[];
};
export type TeamHubRoutine = components["schemas"]["Routine"];
export type TeamHubRoutineBacktest = components["schemas"]["RoutineBacktest"];
export type TeamHubRoutineCadence = components["schemas"]["RoutineCadence"];
export type TeamHubRoutineEventRule = components["schemas"]["RoutineEventRule"];
export type TeamHubRoutineRun = components["schemas"]["RoutineRun"];
export type TeamHubRoutineRunPage = components["schemas"]["RoutineRunPage"];
export type TeamHubRoutineRunStatus = components["schemas"]["RoutineRunStatus"];
export type TeamHubRoutineRunTriggerKind =
  components["schemas"]["RoutineRunTriggerKind"];
export type TeamHubRoutineReasoningEffort =
  components["schemas"]["RoutineReasoningEffort"];
export type TeamHubRoutineRunsInMode =
  components["schemas"]["RoutineRunsInMode"];
export type TeamHubRoutineResultsToMode =
  components["schemas"]["RoutineResultsToMode"];
export type TeamHubRoutineExternalDeliveryStatus =
  components["schemas"]["RoutineExternalDeliveryStatus"];
export type TeamHubRoutineWebhookProvisioningSummary =
  components["schemas"]["RoutineWebhookProvisioningSummary"];
export type TeamHubRoutineWatchPrRequest =
  components["schemas"]["RoutineWatchPrRequest"];
export type TeamHubRoutineUpdateRequest =
  components["schemas"]["RoutineUpdateRequest"];
export type TeamHubRoutineWatchPrState =
  components["schemas"]["RoutineWatchPrState"];
export type TeamHubRoutineEventUpgradeSuggestion =
  components["schemas"]["RoutineEventUpgradeSuggestion"];
export type TeamHubRoutineEventUpgradeReasonCode =
  components["schemas"]["RoutineEventUpgradeReasonCode"];
export type TeamHubRoutineEventUpgradeActionRequest =
  components["schemas"]["RoutineEventUpgradeActionRequest"];
export type TeamHubRoutineWaitEventSource =
  components["schemas"]["RoutineWaitEventSource"];
export type TeamHubWorkItemActiveAutomation =
  components["schemas"]["WorkItemActiveAutomation"];
/** A Routine on a cadence; an app listener Routine has none. */
export type TeamHubScheduledRoutine = TeamHubRoutine & {
  cadence: TeamHubRoutineCadence;
};
export type TeamHubMessageCreateInput =
  components["schemas"]["MessageCreateRequest"];
export type TeamHubMessageFileSegment = components["schemas"]["FileSegment"];
export type TeamHubArtifactTreePreviewItem =
  components["schemas"]["ArtifactTreePreviewItem"];
export type TeamHubDocumentPublicationGroupItemsResponse =
  components["schemas"]["DocumentPublicationGroupItemsResponse"];
export type TeamHubMessageArtifactTreeSegment =
  components["schemas"]["ArtifactTreeSegment"];
export type TeamHubMessageHtmlFragmentSegment =
  components["schemas"]["HtmlFragmentSegment"];
export type TeamHubMessageDocumentSegment =
  components["schemas"]["DocumentSegment"];
export type TeamHubMessageMeetingNotesSegment =
  components["schemas"]["MeetingNotesSegment"];
export type TeamHubMessageSegment = components["schemas"]["MessageSegment"];
export type TeamHubMessagePage = components["schemas"]["MessagePage"];
export type TeamHubMessagePinList = components["schemas"]["MessagePinList"];
export type TeamHubMessageSearchHit = components["schemas"]["MessageSearchHit"];
export type TeamHubMessageThreadSummary =
  components["schemas"]["MessageThreadSummary"];
export type TeamHubRoomRunStatus = components["schemas"]["RoomRunStatus"];
export type TeamHubGoalState = components["schemas"]["GoalState"];
export type TeamHubGoalStateStatus = components["schemas"]["GoalStateStatus"];
export type TeamHubRunVisibilityKind =
  components["schemas"]["RoomRunVisibilityKind"];
export type TeamHubRuntimeExecutionFailure =
  components["schemas"]["AgentRuntimeExecutionFailure"];
export type TeamHubTenantFailedRoomRun =
  components["schemas"]["TenantFailedRoomRun"];
/**
 * A Run status as the Room UI keys it: id is the Run ID, and revision is the
 * Run's last event ordinal, which only grows.
 */
export interface TeamHubRunStatus {
  id: string;
  run_id: string;
  room_id: string;
  agent: TeamHubRoomRunStatus["agent"];
  status: TeamHubRoomRunStatus["status"];
  /** TeamHub's judgment that an active Run's Agent has replied and is no longer working. */
  replied: boolean;
  revision: number;
  queued?: boolean;
  stop_reason?: string;
  attempt_count?: number;
  finished_at?: string;
  failure?: TeamHubRuntimeExecutionFailure;
  goal_state?: TeamHubGoalState;
  visibility_kind?: TeamHubRunVisibilityKind;
  queue_ahead?: number;
  visibility_title?: string;
  recovery_origin?: TeamHubRoomRunRecoveryOrigin;
  resumed_from_run_id?: string;
  resume_available?: boolean;
  recovery_suppression_reason?: string;
  recovery_interrupted_cause?: string;
  recovery_attempt_number?: number;
  recovery_max_attempts?: number;
  created_at: string;
  updated_at: string;
}
export interface TeamHubRunStatusList {
  items: TeamHubRunStatus[];
}
export type TeamHubRuntimePresentationEventRecord =
  components["schemas"]["RuntimePresentationEventRecord"];
export type TeamHubRuntimePresentationEventPage =
  components["schemas"]["RuntimePresentationEventPage"];

export type TeamHubRoom = components["schemas"]["Room"];
export type TeamHubChatBranchComparison =
  components["schemas"]["ChatBranchComparison"];
export type TeamHubSideChatRunState = components["schemas"]["SideChatRunState"];
export type TeamHubSideChatSummary = components["schemas"]["SideChatSummary"];
export type TeamHubSideChatList = components["schemas"]["SideChatList"];
export type TeamHubSideChatCreateInput =
  components["schemas"]["SideChatCreateRequest"];
export type TeamHubSideChatUpdateInput =
  components["schemas"]["SideChatUpdateRequest"];
export type TeamHubSideChatRecapInput =
  components["schemas"]["SideChatRecapRequest"];
export type TeamHubSideChatRecapResult =
  components["schemas"]["SideChatRecapResult"];
export type TeamHubDocumentOpenResult =
  components["schemas"]["DocumentOpenResult"];
export type TeamHubRoomDocumentAsset = components["schemas"]["DocumentAsset"];
export type TeamHubRoomDocumentAssetUploadInput =
  components["schemas"]["DocumentAssetUploadRequest"];
export type TeamHubDocumentComment = components["schemas"]["DocumentComment"];
export type TeamHubDocumentCommentAnchorInput =
  components["schemas"]["DocumentCommentAnchorInput"];
export type TeamHubDocumentCommentDurableHead =
  components["schemas"]["DocumentCommentDurableHeadSelector"];
export type TeamHubDocumentCommentCurrentContext =
  components["schemas"]["DocumentCommentCurrentContextSelector"];
export type TeamHubDocumentCommentReplyInput =
  components["schemas"]["DocumentCommentReplyCreateRequest"];
export type TeamHubDocumentCommentThread =
  components["schemas"]["DocumentCommentThread"];
export type TeamHubDocumentCommentThreadCreateInput =
  components["schemas"]["DocumentCommentThreadCreateRequest"];
export type TeamHubDocumentCommentThreadResolutionInput =
  components["schemas"]["DocumentCommentThreadResolutionRequest"];
export type TeamHubDocumentCommentUpdateInput =
  components["schemas"]["DocumentCommentUpdateRequest"];
export type TeamHubDocumentCommentVersionInput =
  components["schemas"]["DocumentCommentVersionRequest"];
export type TeamHubRoomListItem = components["schemas"]["RoomListItem"];
export type TeamHubRoomCreateInput =
  components["schemas"]["HumanRoomCreateRequest"];
type TeamHubGeneratedRoomEvent = components["schemas"]["RoomEventEnvelope"];
type TeamHubRoomSnapshotPayload = Omit<
  components["schemas"]["RoomSnapshotPayload"],
  "kind"
> & { kind: "room.created" | "room.updated" };
type TeamHubRoomDeletedPayload = Omit<
  components["schemas"]["RoomDeletedPayload"],
  "kind"
> & { kind: "room.deleted" };
type TeamHubRoomHistoryCompactedPayload = Omit<
  components["schemas"]["RoomHistoryCompactedPayload"],
  "kind"
> & { kind: "room.history.compacted" };
type TeamHubMessageSnapshotPayload = Omit<
  components["schemas"]["MessageSnapshotPayload"],
  "kind"
> & { kind: "message.created" };
type TeamHubMessageHiddenPayload = Omit<
  components["schemas"]["MessageHiddenPayload"],
  "kind"
> & { kind: "message.hidden" };
type TeamHubMessageThreadSummaryUpdatedPayload = Omit<
  components["schemas"]["MessageThreadSummaryUpdatedPayload"],
  "kind"
> & { kind: "message.thread_summary.updated" };
type TeamHubMessageReactionsChangedPayload = Omit<
  components["schemas"]["MessageReactionsChangedPayload"],
  "kind"
> & { kind: "message.reactions.changed" };
type TeamHubMessageNoticeUpdatedPayload = Omit<
  components["schemas"]["MessageNoticeUpdatedPayload"],
  "kind"
> & { kind: "message.notice.updated" };
type TeamHubCardChangedPayload = Omit<
  components["schemas"]["CardChangedPayload"],
  "kind"
> & { kind: "card.changed" };
type TeamHubRoomDocumentChangedPayload = Omit<
  components["schemas"]["RoomDocumentChangedPayload"],
  "kind"
> & { kind: "document.created" };
type TeamHubRoomMemberSnapshotPayload = Omit<
  components["schemas"]["RoomMemberSnapshotPayload"],
  "kind"
> & {
  kind:
    | "room.member.added"
    | "room.member.removed"
    | "room.member.role_changed";
};
type TeamHubWorkItemChangedPayload = Omit<
  components["schemas"]["WorkItemChangedPayload"],
  "kind"
> & { kind: "work_item.changed" };
type TeamHubDocumentCommentChangedPayload = Omit<
  components["schemas"]["DocumentCommentChangedPayload"],
  "kind"
> & { kind: "document.comment.changed" };
type TeamHubRoutineChangedPayload = Omit<
  components["schemas"]["RoutineChangedPayload"],
  "kind"
> & { kind: "routine.changed" };
type TeamHubCaptureSessionChangedPayload = Omit<
  components["schemas"]["CaptureSessionChangedPayload"],
  "kind"
> & { kind: "capture.session.changed" };
type TeamHubAgentRunStatusChangedPayload = Omit<
  components["schemas"]["AgentRunStatusChangedPayload"],
  "kind"
> & { kind: "agent_run.status_changed" };
type TeamHubTeamMdPublishedPayload = Omit<
  components["schemas"]["TeamMdPublishedPayload"],
  "kind"
> & { kind: "team_md.published" };

// openapi-typescript rewrites discriminator values to schema names. TeamHub's
// wire contract uses semantic event names, so keep that correction in one type.
export type TeamHubRoomEvent = Omit<TeamHubGeneratedRoomEvent, "payload"> & {
  payload:
    | TeamHubRoomDocumentChangedPayload
    | TeamHubCardChangedPayload
    | TeamHubWorkItemChangedPayload
    | TeamHubDocumentCommentChangedPayload
    | TeamHubMessageSnapshotPayload
    | TeamHubMessageHiddenPayload
    | TeamHubMessageThreadSummaryUpdatedPayload
    | TeamHubMessageReactionsChangedPayload
    | TeamHubMessageNoticeUpdatedPayload
    | TeamHubRoomHistoryCompactedPayload
    | TeamHubRoomMemberSnapshotPayload
    | TeamHubRoomDeletedPayload
    | (Omit<
        components["schemas"]["RoomParticipationChangedPayload"],
        "kind"
      > & { kind: "room.participation.changed" })
    | TeamHubRoomSnapshotPayload
    | TeamHubWorkItemChangedPayload
    | TeamHubRoutineChangedPayload
    | TeamHubCaptureSessionChangedPayload
    | TeamHubAgentRunStatusChangedPayload
    | TeamHubTeamMdPublishedPayload;
};
export type TeamHubRoomMember = components["schemas"]["RoomMember"];
export type TeamHubRoomMemberPage = components["schemas"]["RoomMemberPage"];
export type TeamHubRoomPage = components["schemas"]["RoomPage"];
export type TeamHubRoomUpdateInput = components["schemas"]["RoomUpdateRequest"];
export type TeamHubSession = components["schemas"]["Session"];
export type TeamHubTenant = components["schemas"]["Tenant"];
// The /v0/events hint and resync payloads. The SSE event schemas
// are not referenced by a path response, so the generator emits no type.
export type TeamHubInvalidationResource =
  | "room"
  | "room-run-status"
  | "room-activity-summaries"
  | "room-background-tasks"
  | "directory"
  | "agents"
  | "another-me"
  | "meetings"
  | "computers"
  | "connections"
  | "work-items"
  | "document"
  | "document-access"
  | "herdr-core"
  | "local-models"
  | "local-speech"
  | "local-tts"
  | "sidebar-organization"
  | "ops-canvas";
export interface TeamHubResourceInvalidation {
  id: string;
  resource: TeamHubInvalidationResource;
  room_seq?: number;
  tenant_id: string;
}

export interface TeamHubRoomResync {
  reason: "replay_limit";
  room_id: string;
  room_seq: number;
  tenant_id: string;
}

export interface TeamHubPageInput {
  cursor?: string;
  limit?: number;
}

export interface TeamHubArtifactUploadOptions {
  onProgress?: (progress: number) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TeamHubArtifactDownloadProgress {
  loadedBytes: number;
  phase: "preparing" | "downloading";
  progress?: number;
  totalBytes?: number;
}

export interface TeamHubArtifactDownloadOptions {
  expectedSizeBytes?: number;
  onProgress?: (progress: TeamHubArtifactDownloadProgress) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TeamHubArtifactContent {
  blob: Blob;
  mediaType: string;
  sha256?: string;
}

export type TeamHubArtifactRangeOptions = TeamHubArtifactDownloadOptions & {
  endInclusive: number;
  expectedSha256: string;
  expectedTotalSize: number;
  start?: number;
};

export interface TeamHubArtifactRangeContent {
  blob: Blob;
  endInclusive: number;
  mediaType: string;
  start: number;
  totalSize: number;
}

export interface TeamHubArtifactContentLocation {
  dispose: () => void;
  url: string;
}

export type TeamHubVoiceEventPage = components["schemas"]["VoiceEventPage"];

export type TeamHubVoiceLiveTurnMarker =
  components["schemas"]["VoiceLiveTurnMarker"];
export type TeamHubVoiceLiveClientEvent =
  components["schemas"]["VoiceLiveClientEvent"];
export type TeamHubVoiceLiveAudioStats =
  components["schemas"]["VoiceLiveAudioStats"];
export type TeamHubVoiceLiveRuntimeEvent =
  components["schemas"]["VoiceLiveRuntimeEvent"];
export type TeamHubWorkItemExternalLink =
  components["schemas"]["WorkItemExternalLink"];
export type TeamHubWorkItemExternalLinkKind =
  components["schemas"]["WorkItemExternalLinkKind"];
export type TeamHubWorkItemDeliverable =
  components["schemas"]["WorkItemDeliverable"];
export type TeamHubWorkItemDeliverableKind =
  components["schemas"]["WorkItemDeliverableKind"];
export type TeamHubWorkItemHierarchyRef =
  components["schemas"]["WorkItemHierarchyRef"];
export type TeamHubNeedsYouInbox =
  components["schemas"]["NeedsYouInboxResponse"];
export type TeamHubNeedsYouCounts =
  components["schemas"]["NeedsYouInboxCounts"];
export type TeamHubNeedsYouDecisionItem =
  components["schemas"]["NeedsYouInboxDecisionItem"];
export type TeamHubNeedsYouWorkItemEntry =
  components["schemas"]["NeedsYouInboxWorkItemEntry"];
export type TeamHubNeedsYouHerdrTerminalItem =
  components["schemas"]["NeedsYouInboxHerdrTerminalItem"];
export type TeamHubNeedsYouTrackingItem =
  components["schemas"]["NeedsYouInboxTrackingItem"];
export type TeamHubNeedsYouItemKind =
  components["schemas"]["NeedsYouInboxItemKind"];
export type TeamHubNeedsYouSnoozeResponse =
  components["schemas"]["NeedsYouInboxSnoozeResponse"];
export type TeamHubHelperPurpose = components["schemas"]["HelperPurpose"];
export type TeamHubTenantAgentStatus =
  components["schemas"]["TenantAgentStatus"];
export type TeamHubHelperOverview = components["schemas"]["HelperOverview"];
export type TeamHubHelperGoalSummary =
  components["schemas"]["HelperGoalSummary"];
export type TeamHubHelperPendingDecision =
  components["schemas"]["HelperPendingDecision"];
export type TeamHubHelperKnowledgeSource =
  components["schemas"]["HelperKnowledgeSource"];
export type TeamHubHelperKnowledgeSourceCreateRequest =
  components["schemas"]["HelperKnowledgeSourceCreateRequest"];
export type TeamHubAgentArchivePreview =
  components["schemas"]["AgentArchivePreview"];
export type TeamHubAgentArchiveRequest =
  components["schemas"]["AgentArchiveRequest"];
export type TeamHubAgentArchiveResponse =
  components["schemas"]["AgentArchiveResponse"];
export type TeamHubAgentRestoreResponse =
  components["schemas"]["AgentRestoreResponse"];
export type TeamHubHelperGoalCompleteResponse =
  components["schemas"]["HelperGoalCompleteResponse"];
export type TeamHubHelperHandoffPreview =
  components["schemas"]["HelperHandoffPreview"];
export type TeamHubHelperHandoffItemInput =
  components["schemas"]["HelperHandoffItemInput"];
export type TeamHubHelperHandoffCommitRequest =
  components["schemas"]["HelperHandoffCommitRequest"];
export type TeamHubHelperHandoffCommitResponse =
  components["schemas"]["HelperHandoffCommitResponse"];
export type TeamHubHelperIntakePlanResponse =
  components["schemas"]["HelperIntakePlanResponse"];
export type TeamHubHelperFromConversationRequest =
  components["schemas"]["HelperFromConversationRequest"];
export type TeamHubHelperFromConversationResponse =
  components["schemas"]["HelperFromConversationResponse"];
export type TeamHubLibraryGalleryOriginFilter =
  components["schemas"]["LibraryGalleryOriginFilter"];
export type TeamHubLibraryGalleryItemOrigin =
  components["schemas"]["LibraryGalleryItemOrigin"];
export type TeamHubLibraryGalleryRoomSummary =
  components["schemas"]["LibraryGalleryRoomSummary"];
export type TeamHubLibraryGalleryItem =
  components["schemas"]["LibraryGalleryItem"];
export type TeamHubLibraryGalleryPage =
  components["schemas"]["LibraryGalleryPage"];
export type TeamHubLibraryGalleryClearRequest =
  components["schemas"]["LibraryGalleryClearRequest"];
export type TeamHubLibraryGalleryClearResult =
  components["schemas"]["LibraryGalleryClearResult"];
export type TeamHubLibraryGalleryRestoreResult =
  components["schemas"]["LibraryGalleryRestoreResult"];
export type TeamHubLibraryGalleryRestoreAllResult =
  components["schemas"]["LibraryGalleryRestoreAllResult"];
