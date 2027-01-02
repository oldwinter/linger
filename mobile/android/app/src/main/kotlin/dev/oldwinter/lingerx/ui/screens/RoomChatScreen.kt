package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.canStartRoutine
import dev.oldwinter.lingerx.core.receipt
import dev.oldwinter.lingerx.ui.components.AnswerBubble
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeNestedScroll
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.AdvancedAction
import dev.oldwinter.lingerx.core.AttachmentDownloadSession
import dev.oldwinter.lingerx.core.ChatActionsController
import dev.oldwinter.lingerx.core.ChatActionsUiState
import dev.oldwinter.lingerx.core.ContextGaugeMapper
import dev.oldwinter.lingerx.core.ContextOccupancyTone
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.DecisionKind
import dev.oldwinter.lingerx.core.DecisionSubmission
import dev.oldwinter.lingerx.core.DecisionVerb
import dev.oldwinter.lingerx.core.DirectReplyRecoveryStatus
import dev.oldwinter.lingerx.core.ExperimentalFeatureId
import dev.oldwinter.lingerx.core.JuryRunnerController
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.MailCanvasController
import dev.oldwinter.lingerx.core.MailCanvasDetector
import dev.oldwinter.lingerx.core.MessageAttachmentDto
import dev.oldwinter.lingerx.core.ActionResponseDto
import dev.oldwinter.lingerx.core.ComposerReplyQuoteTarget
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.MessageDto
import dev.oldwinter.lingerx.core.MessageReactionDto
import dev.oldwinter.lingerx.core.PendingDirectReplyConfirmation
import dev.oldwinter.lingerx.core.PendingTargetComputerSwitch
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RetractedQuoteNoticeState
import dev.oldwinter.lingerx.core.TargetComputerGuard
import dev.oldwinter.lingerx.core.TargetComputerOptionDto
import dev.oldwinter.lingerx.core.TargetComputerSwitchDecision
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomParticipation
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.SkillManifestDto
import dev.oldwinter.lingerx.core.SkillPickerLogic
import dev.oldwinter.lingerx.core.isComposerSendEnabled
import dev.oldwinter.lingerx.core.parseJurySlashTopic
import dev.oldwinter.lingerx.core.runCoreGateway
import dev.oldwinter.lingerx.core.sanitizeCliActionSingleLine
import dev.oldwinter.lingerx.ui.components.ChatStatus
import dev.oldwinter.lingerx.ui.components.ComposerReplyQuoteBanner
import dev.oldwinter.lingerx.ui.components.ComposerUploadChipRow
import dev.oldwinter.lingerx.ui.components.DecisionCardView
import dev.oldwinter.lingerx.ui.components.DesktopMinimalComposer
import dev.oldwinter.lingerx.ui.components.MessageTargetComputerPill
import dev.oldwinter.lingerx.ui.components.RetractedQuoteNoticeBanner
import dev.oldwinter.lingerx.ui.components.TargetComputerChip
import dev.oldwinter.lingerx.ui.components.TargetComputerNoticeBanner
import dev.oldwinter.lingerx.ui.components.TargetComputerPickerSheet
import dev.oldwinter.lingerx.ui.components.TargetComputerSwitchConfirmDialog
import dev.oldwinter.lingerx.ui.components.HtmlFragmentPreviewSheet
import dev.oldwinter.lingerx.ui.components.HtmlPreviewTarget
import dev.oldwinter.lingerx.ui.components.InlineSkillSuggestionStrip
import dev.oldwinter.lingerx.ui.components.JuryRunnerSheet
import dev.oldwinter.lingerx.ui.components.JurySlashQuickBar
import dev.oldwinter.lingerx.ui.components.LocalExperimentalFeatures
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.MailCanvasReviewSheet
import dev.oldwinter.lingerx.ui.components.AttachmentCards
import dev.oldwinter.lingerx.ui.components.AttachmentSourceLabel
import dev.oldwinter.lingerx.ui.components.attachmentSource
import dev.oldwinter.lingerx.ui.components.MessageDecisionSurfaces
import dev.oldwinter.lingerx.ui.components.MobileEmptyChatStarters
import dev.oldwinter.lingerx.ui.components.ModeMenuRow
import dev.oldwinter.lingerx.ui.components.PredictiveBackContainer
import dev.oldwinter.lingerx.ui.components.RoomContextSheet
import dev.oldwinter.lingerx.ui.components.SkillPickerSheet
import dev.oldwinter.lingerx.ui.components.StatusAction
import dev.oldwinter.lingerx.ui.components.StreamTransitionHapticEffect
import dev.oldwinter.lingerx.ui.components.SwipeToReplyMessageContainer
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownMarkdownStyle
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownRoomAvatar
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.components.isRoomDetailSettledForStreamHaptics
import dev.oldwinter.lingerx.ui.components.rememberComposerAttachmentPickers
import dev.oldwinter.lingerx.ui.components.rememberRoomContextTelemetry
import dev.oldwinter.lingerx.ui.theme.ChatTimelineRhythm
import dev.oldwinter.lingerx.ui.theme.TownAdaptiveLayout
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.Locale
import kotlin.math.abs

/** Active trailing `@query` token detected in a composer draft. */
internal data class AtMentionQuery(
    val startIndex: Int,
    val query: String,
)

/**
 * Detects a trailing `@...` mention trigger token when `@` is at the start of [draft]
 * or preceded by whitespace, and contains no whitespace after `@`.
 * Email addresses like `user@example.com` return null because `@` is not preceded by whitespace.
 */
internal fun findActiveMentionQuery(draft: String): AtMentionQuery? {
    if (draft.isEmpty()) return null
    var i = draft.lastIndex
    while (i >= 0 && !draft[i].isWhitespace()) {
        i--
    }
    val tokenStart = i + 1
    if (tokenStart >= draft.length || draft[tokenStart] != '@') return null
    val query = draft.substring(tokenStart + 1)
    if (query.contains('@')) return null
    return AtMentionQuery(startIndex = tokenStart, query = query)
}

internal fun filterMentionMembers(members: List<ActorRefDto>, query: String): List<ActorRefDto> {
    val needle = query.trim().lowercase(Locale.ROOT)
    val nonBlank = members.filter { it.displayName.isNotBlank() }
    if (needle.isEmpty()) return nonBlank
    return nonBlank
        .filter { it.displayName.lowercase(Locale.ROOT).contains(needle) }
        .sortedWith(
            compareByDescending<ActorRefDto> {
                it.displayName.trim().lowercase(Locale.ROOT).startsWith(needle)
            }.thenBy { it.displayName.lowercase(Locale.ROOT) },
        )
}

internal fun insertMentionIntoDraft(
    draft: String,
    displayName: String,
    activeQuery: AtMentionQuery,
): String {
    val start = activeQuery.startIndex.coerceIn(0, draft.length)
    val prefix = draft.substring(0, start)
    return "$prefix@$displayName "
}

/**
 * Locked Hybrid v2 Room Chat screen (Arm A — pure Desktop Town faithful):
 * Flush chat canvas (#FFFFFF / #07080A), grouped consecutive same-author messages with
 * 32dp .webp avatars, borderless uniform 12dp peer bubbles, outgoing bubbles with
 * @mention tint and long-press copy, collapsible inline approval row with localized outcome
 * badges and 44dp action targets, Room Options and Attach/Reference bottom sheets, and
 * Desktop minimal floating composer with AnimatedContent voice/send transition.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun RoomChatScreen(
    detail: RoomDetailScopeDto,
    onBack: () -> Unit,
    onStartVoice: () -> Unit,
    onDraftChange: (String) -> Unit,
    onSendMessage: (String) -> Unit,
    onDecideCard: (decisionId: String, decision: String, expectedVersion: Long) -> Unit,
    onTogglePin: (pinned: Boolean) -> Unit,
    onSetParticipation: (status: String) -> Unit,
    onMarkRead: () -> Unit,
    onShowToast: (message: String, actionLabel: String?, onAction: (() -> Unit)?) -> Unit,
    modifier: Modifier = Modifier,
    onOpenRunWatch: (runId: String) -> Unit = {},
    returnKeySends: Boolean = false,
    chatActions: ChatActionsController? = null,
    downloadSession: AttachmentDownloadSession? = null,
    onDraftRoutine: ((String) -> Unit)? = null,
    onTearOff: ((String, String, dev.oldwinter.lingerx.core.CommuteSettings) -> Unit)? = null,
    rooms: List<RoomListItemDto> = emptyList(),
    currentActorId: String = "",
    checkingAccount: Boolean = false,
    canWrite: Boolean = detail.room != null,
    parentRoomId: String? = null,
    parentRoomName: String? = null,
    onOpenThread: (threadRoomId: String) -> Unit = {},
    onOpenParentRoom: (parentRoomId: String) -> Unit = {},
    onSendMessageWithUploads: ((text: String, uploadIds: List<String>, observe: ((ActionResponseDto) -> Unit)?) -> Unit)? = null,
    onSubmitDecision: ((decisionId: String, submission: DecisionSubmission, onDone: (Boolean, String?) -> Unit) -> Unit)? = null,
    nativeCoreActive: Boolean = false,
    detailHydrated: Boolean = true,
    skillManifests: List<SkillManifestDto> = emptyList(),
    focusMessageId: String? = null,
    focusRequest: Long = 0L,
    onOpenInspector: () -> Unit = {},
    showBackButton: Boolean = true,
    replayCore: CoreScopeDto? = null,
    scopedDraft: MutableState<String>? = null,
    helpersController: dev.oldwinter.lingerx.core.HelpersController? = null,
    onOpenQuickTalk: (() -> Unit)? = null,
    topBanner: (@Composable () -> Unit)? = null,
    desktopModelUnavailableOverride: Boolean? = null,
    header: (@Composable (options: () -> Unit) -> Unit)? = null,
    onStopRun: (() -> Unit)? = null,
    stopControl: dev.oldwinter.lingerx.ui.components.RoomStopControlState? = null,
    pendingDirectReply: PendingDirectReplyConfirmation? = null,
    onConfirmDirectReply: (String) -> Unit = {},
    onDiscardDirectReply: (String) -> Unit = {},
    replyTarget: ComposerReplyQuoteTarget? = null,
    hasActiveInlineQuotes: Boolean = false,
    workspaceScopeKey: String = "",
    retractedNotice: RetractedQuoteNoticeState? = null,
    onQuoteReplyMessage: ((MessageDto) -> Unit)? = null,
    onClearReplyTarget: () -> Unit = {},
    onDismissRetractedNotice: () -> Unit = {},
    targetComputers: List<TargetComputerOptionDto> = emptyList(),
    targetComputersLoaded: Boolean = false,
    selectedTargetComputerId: String? = null,
    targetComputerErrorCode: String? = null,
    targetComputerNoticeDismissed: Boolean = false,
    onSelectTargetComputer: (String?) -> Unit = {},
    onDismissTargetComputerNotice: () -> Unit = {},
    onRefreshTargetComputers: () -> Unit = {},
    onRetryTargetComputer: () -> Unit = {},
) {
    val modes = LocalModes.current
    val layoutPolicy = modes?.session?.policy ?: dev.oldwinter.lingerx.core.InterfaceLayoutPolicy.ENGINEERING
    val simple = layoutPolicy.isEveryday
    val labs = LocalExperimentalFeatures.current
    val instantReplayEnabled = labs?.isEffectiveEnabled(ExperimentalFeatureId.INSTANT_REPLAY, simple) == true
    val tearOffEnabled = labs?.isEffectiveEnabled(ExperimentalFeatureId.TEAR_OFF_PINNED_CARDS, simple) == true
    val localJuryEnabled = labs?.isEffectiveEnabled(ExperimentalFeatureId.LOCAL_JURY, simple) == true
    val replay = rememberReplay(replayCore, detail, enabled = instantReplayEnabled)
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val uxPrefs = TownTheme.uxPrefs
    val context = LocalContext.current

    val hasActiveRun = remember(detail.runStatuses) { detail.runStatuses.any { it.isActive } }
    val isDetailSettled = isRoomDetailSettledForStreamHaptics(
        nativeCoreActive = nativeCoreActive,
        detailHydrated = detailHydrated,
    )
    StreamTransitionHapticEffect(
        scopeKey = detail.roomId,
        isStreaming = hasActiveRun,
        ready = isDetailSettled,
    )
    val coroutineScope = rememberCoroutineScope()
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current

    val fallbackActionsFlow = remember { MutableStateFlow(ChatActionsUiState()) }
    val chatActionsState by (chatActions?.uiState ?: fallbackActionsFlow).collectAsState()

    val draftState: MutableState<String> = scopedDraft ?: remember(detail.roomId) { mutableStateOf(detail.draft) }
    var draft by draftState
    var showOptionsSheet by remember { mutableStateOf(false) }
    var showAttachSheet by remember { mutableStateOf(false) }
    var showSkillPicker by remember { mutableStateOf(false) }
    var skillPickerInitialQuery by remember { mutableStateOf("") }
    var showLeaveConfirm by remember { mutableStateOf(false) }
    var actionTargetMessage by remember(detail.roomId) { mutableStateOf<MessageDto?>(null) }
    var forwardTargetMessage by remember(detail.roomId) { mutableStateOf<MessageDto?>(null) }
    var saveToHelperMessage by remember(detail.roomId) { mutableStateOf<MessageDto?>(null) }
    var htmlPreviewTarget by remember { mutableStateOf<HtmlPreviewTarget?>(null) }
    var showJurySheet by remember { mutableStateOf(false) }
    var showContextSheet by remember(detail.roomId) { mutableStateOf(false) }
    var showTargetComputerSheet by remember(detail.roomId, workspaceScopeKey) { mutableStateOf(false) }
    var pendingTargetComputerSwitch by remember(detail.roomId, workspaceScopeKey) {
        mutableStateOf<PendingTargetComputerSwitch?>(null)
    }
    LaunchedEffect(detail.roomId, workspaceScopeKey) {
        showTargetComputerSheet = false
        pendingTargetComputerSwitch = null
    }
    val contextTelemetryItems = rememberRoomContextTelemetry(detail = detail, nativeCoreActive = nativeCoreActive)
    val composerContextGauge = remember(contextTelemetryItems) {
        ContextGaugeMapper.selectPrimaryAgent(contextTelemetryItems)?.let { ContextGaugeMapper.fromAgent(it) }
    }
    val mailController = remember(nativeCoreActive) { MailCanvasController(coroutineScope, runCoreGateway(nativeCoreActive)) }
    val mailUi by mailController.state.collectAsState()
    val juryController = remember(nativeCoreActive) { JuryRunnerController(coroutineScope, runCoreGateway(nativeCoreActive)) }
    val juryUi by juryController.state.collectAsState()
    val listState = rememberLazyListState()
    val reduceMotion = rememberUpdatedState(TownTheme.powerState.reduceMotion)
    val composerFocusRequester = remember { FocusRequester() }

    val mailSentToast = stringResource(R.string.decisions_mail_sent_toast)
    val mailDeclinedToast = stringResource(R.string.decisions_mail_declined_toast)
    val juryPostedToast = stringResource(R.string.decisions_jury_posted_toast)

    val justNowLabel = stringResource(R.string.common_just_now)
    val copiedToast = stringResource(R.string.common_copied)
    val longPressHint = stringResource(R.string.chat_actions_long_press_hint)
    val draftUnavailable = stringResource(R.string.graphite_draft_stale)
    val approvedToast = stringResource(R.string.chat_approval_approved_toast)
    val skippedToast = stringResource(R.string.chat_approval_skipped_toast)
    val pinnedToast = stringResource(R.string.rooms_pinned_toast)
    val unpinnedToast = stringResource(R.string.rooms_unpinned_toast)
    val markedReadToast = stringResource(R.string.rooms_marked_read_toast)
    val msgPinnedToast = stringResource(R.string.chat_actions_pinned_toast)
    val msgUnpinnedToast = stringResource(R.string.chat_actions_unpinned_toast)
    val forwardedToastFmt = stringResource(R.string.chat_actions_forwarded_toast)
    val actionFailedToast = stringResource(R.string.chat_actions_action_failed)
    val uploadTooLargeToast = stringResource(R.string.chat_actions_upload_too_large)
    val uploadReadFailedToast = stringResource(R.string.chat_actions_upload_read_failed)
    val shareChooserTitle = stringResource(R.string.chat_actions_share_chooser_title)
    val shareUnavailableToast = stringResource(R.string.chat_actions_share_unavailable)
    val shareFailedToast = stringResource(R.string.chat_actions_share_failed)
    val leftToastFmt = stringResource(R.string.participation_left_toast)
    val undoLabel = stringResource(R.string.common_undo)
    val pinNotLoadedToast = stringResource(R.string.room_admin_pins_not_loaded_toast)
    var consumedFocusId by rememberSaveable(detail.roomId) { mutableStateOf<String?>(null) }

    val isNearBottom by remember(listState) {
        derivedStateOf {
            val layoutInfo = listState.layoutInfo
            val totalItems = layoutInfo.totalItemsCount
            if (totalItems == 0) {
                true
            } else {
                val lastVisible = layoutInfo.visibleItemsInfo.lastOrNull()
                lastVisible != null && lastVisible.index >= totalItems - 2
            }
        }
    }
    var hasInitialScrolled by rememberSaveable(detail.roomId) { mutableStateOf(false) }
    var lastSeenMessageCount by rememberSaveable(detail.roomId) { mutableIntStateOf(0) }
    var lastMessageId by rememberSaveable(detail.roomId) { mutableStateOf<String?>(null) }
    var forceScrollOnNextMessage by remember(detail.roomId) { mutableStateOf(false) }
    var unseenBelowCount by remember(detail.roomId) { mutableIntStateOf(0) }

    LaunchedEffect(isNearBottom) {
        if (isNearBottom) {
            unseenBelowCount = 0
        }
    }

    LaunchedEffect(detail.roomId, detail.messages, detail.retractedMessageIds) {
        val visibleIds = detail.messages.mapTo(hashSetOf()) { it.id }
        val retractedIds = detail.retractedMessageIds.toSet()
        actionTargetMessage?.let { target ->
            if (target.id in retractedIds || target.id !in visibleIds) {
                actionTargetMessage = null
            }
        }
        forwardTargetMessage?.let { target ->
            if (target.id in retractedIds || target.id !in visibleIds) {
                forwardTargetMessage = null
            }
        }
        saveToHelperMessage?.let { target ->
            if (target.id in retractedIds || target.id !in visibleIds) {
                saveToHelperMessage = null
            }
        }
    }

    LaunchedEffect(detail.roomId, detail.messages.size, detail.messages.lastOrNull()?.id, focusMessageId, focusRequest) {
        val newestId = detail.messages.lastOrNull()?.id
        val pendingFocus = focusMessageId?.takeIf { it.isNotBlank() && "$focusRequest:$it" != consumedFocusId }
        if (pendingFocus != null) {
            val targetIdx = detail.messages.indexOfFirst { it.id == pendingFocus && it.roomId == detail.roomId }
            if (targetIdx >= 0) {
                consumedFocusId = "$focusRequest:$pendingFocus"
                hasInitialScrolled = true
                lastSeenMessageCount = detail.messages.size
                lastMessageId = newestId
                unseenBelowCount = 0
                listState.scrollToDestination(reduceMotion, targetIdx)
                return@LaunchedEffect
            } else if (detail.messages.isNotEmpty()) {
                consumedFocusId = "$focusRequest:$pendingFocus"
                onShowToast(pinNotLoadedToast, null, null)
            }
        }
        if (detail.messages.isEmpty()) {
            lastSeenMessageCount = 0
            lastMessageId = null
            unseenBelowCount = 0
            return@LaunchedEffect
        }
        if (!hasInitialScrolled) {
            listState.scrollToItem(detail.messages.lastIndex)
            hasInitialScrolled = true
            lastSeenMessageCount = detail.messages.size
            lastMessageId = newestId
            unseenBelowCount = 0
            forceScrollOnNextMessage = false
            return@LaunchedEffect
        }
        val delta = (detail.messages.size - lastSeenMessageCount).coerceAtLeast(0)
        val hasNewTail = newestId != lastMessageId || delta > 0
        if (forceScrollOnNextMessage) {
            forceScrollOnNextMessage = false
            unseenBelowCount = 0
            listState.scrollToDestination(reduceMotion, detail.messages.lastIndex)
        } else if (hasNewTail) {
            if (isNearBottom) {
                unseenBelowCount = 0
                listState.scrollToDestination(reduceMotion, detail.messages.lastIndex)
            } else {
                unseenBelowCount += delta.coerceAtLeast(1)
            }
        }
        lastSeenMessageCount = detail.messages.size
        lastMessageId = newestId
    }

    val room = detail.room
    val waitingForIdentity = nativeCoreActive && currentActorId.isBlank()
    val readOnly = !canWrite || waitingForIdentity || room == null || room.isLeft || room.isArchived
    val mentionableMembers = remember(room, currentActorId) {
        buildList {
            room?.memberPreview?.forEach { if (it.displayName.isNotBlank()) add(it) }
            room?.directPeer?.takeIf { it.displayName.isNotBlank() }?.let { add(it) }
        }
            .distinctBy { it.id.ifBlank { it.displayName } }
            .filter { currentActorId.isBlank() || it.id != currentActorId }
            .sortedBy { if (it.kind.equals("human", ignoreCase = true)) 1 else 0 }
    }
    val effectiveParentId = parentRoomId ?: room?.parentRoomId
    val isThreadView = !effectiveParentId.isNullOrBlank() || room?.kind.equals("thread", ignoreCase = true)
    val resolvedParentName = parentRoomName
        ?: effectiveParentId?.let { pid -> rooms.firstOrNull { it.id == pid }?.name?.takeIf(String::isNotBlank) }
        ?: effectiveParentId
    val roomUploads = chatActionsState.uploadsFor(detail.roomId)
    val canSendNow = isComposerSendEnabled(draft, roomUploads)

    val pickers = rememberComposerAttachmentPickers(
        onPickedPhoto = { uri ->
            chatActions?.stageAndUploadUri(
                context = context,
                roomId = detail.roomId,
                uri = uri,
                defaultMediaType = "image/jpeg",
                tooLargeMessage = uploadTooLargeToast,
                readFailedMessage = uploadReadFailedToast,
                onError = { err -> onShowToast(err, null, null) },
            )
        },
        onPickedFile = { uri ->
            chatActions?.stageAndUploadUri(
                context = context,
                roomId = detail.roomId,
                uri = uri,
                defaultMediaType = "application/octet-stream",
                tooLargeMessage = uploadTooLargeToast,
                readFailedMessage = uploadReadFailedToast,
                onError = { err -> onShowToast(err, null, null) },
            )
        },
    )

    fun copyMessageText(message: MessageDto) {
        val text = message.rawMessage.ifBlank { message.segments.orEmpty().joinToString("") { it.content } }
        if (text.isBlank()) return
        clipboard.setText(AnnotatedString(text))
        haptics?.confirm()
        onShowToast(copiedToast, null, null)
    }

    fun shareAttachment(attachment: MessageAttachmentDto) {
        val controller = chatActions
        if (controller == null) {
            onShowToast(shareUnavailableToast, null, null)
            return
        }
        controller.shareAttachment(
            context = context,
            attachment = attachment,
            chooserTitle = shareChooserTitle,
            unavailableMessage = shareUnavailableToast,
            failedMessage = shareFailedToast,
            onError = { err -> onShowToast(err, null, null) },
        )
    }

    val switchComputer = {
        onRefreshTargetComputers()
        showTargetComputerSheet = true
    }
    val attachmentCards = AttachmentCards(
        downloadSession, targetComputers, targetComputersLoaded, if (readOnly) null else switchComputer,
        ::shareAttachment, chatActionsState.sharingAttachmentIds,
    )
    val targetComputerProblem = remember(
        selectedTargetComputerId,
        targetComputers,
        targetComputersLoaded,
        targetComputerErrorCode,
    ) {
        TargetComputerGuard.evaluateTargetProblem(
            targetComputerId = selectedTargetComputerId,
            computers = targetComputers,
            computersLoaded = targetComputersLoaded,
            serverErrorCode = targetComputerErrorCode,
        )
    }
    val showTargetComputerSelector = remember(
        room,
        mentionableMembers,
        selectedTargetComputerId,
        targetComputers,
    ) {
        !readOnly && TargetComputerGuard.shouldShowSelector(
            room = room,
            mentionableMembers = mentionableMembers,
            targetComputerId = selectedTargetComputerId,
            computers = targetComputers,
        )
    }

    fun requestTargetComputerSelection(nextId: String?) {
        val decision = TargetComputerGuard.decideTargetSwitch(
            currentTargetId = selectedTargetComputerId,
            nextTargetId = nextId,
            draftBody = draft,
            hasFiles = roomUploads.isNotEmpty(),
            hasReplyOrQuotes = (replyTarget != null) || hasActiveInlineQuotes,
        )
        when (decision) {
            TargetComputerSwitchDecision.NO_OP -> showTargetComputerSheet = false
            TargetComputerSwitchDecision.APPLY_IMMEDIATELY -> {
                showTargetComputerSheet = false
                onSelectTargetComputer(nextId)
            }
            TargetComputerSwitchDecision.CONFIRM_BINDINGS -> {
                showTargetComputerSheet = false
                pendingTargetComputerSwitch = PendingTargetComputerSwitch(
                    roomId = detail.roomId,
                    nextComputerId = nextId,
                    workspaceScopeKey = workspaceScopeKey,
                )
            }
        }
    }

    fun sendCurrentDraft() {
        if (readOnly) return
        if (targetComputerProblem != null) {
            onRefreshTargetComputers()
            return
        }
        val toSend = draft.trim()
        if (!isComposerSendEnabled(toSend, roomUploads)) return
        val uploadIds = chatActions?.takeReadyUploadIds(detail.roomId).orEmpty()
        if (toSend.isEmpty() && uploadIds.isEmpty()) return
        if (scopedDraft == null) draft = ""
        forceScrollOnNextMessage = true
        unseenBelowCount = 0
        if (detail.messages.isNotEmpty()) {
            coroutineScope.launch {
                listState.scrollToDestination(reduceMotion, detail.messages.lastIndex)
            }
        }
        if (onSendMessageWithUploads != null) {
            val observe = replay?.takeIf { it.active }?.send(
                maxOf(room.latestRoomSeq, detail.messages.maxOfOrNull { it.roomSeq ?: 0L } ?: 0L),
            )
            onSendMessageWithUploads(toSend, uploadIds, observe)
        } else {
            onSendMessage(toSend)
        }
    }

    fun insertDraftToken(token: String) {
        val prefix = if (draft.isNotEmpty() && !draft.endsWith(" ") && !draft.endsWith("\n")) {
            "$draft "
        } else {
            draft
        }
        val updated = "$prefix$token "
        draft = updated
        onDraftChange(updated)
        showAttachSheet = false
    }

    fun replyToMessage(target: MessageDto) {
        if (readOnly) return
        val existingThreadId = target.thread?.threadRoomId?.takeIf { it.isNotBlank() }
        if (!isThreadView && (existingThreadId != null || chatActions != null)) {
            if (existingThreadId != null) {
                onOpenThread(existingThreadId)
            } else {
                chatActions?.openThread(
                    roomId = detail.roomId,
                    messageId = target.id,
                    onOpened = onOpenThread,
                    onError = { err -> onShowToast(err.ifBlank { actionFailedToast }, null, null) },
                )
            }
            return
        }
        val authorName = target.author.displayName.trim()
        if (authorName.isNotEmpty()) {
            insertDraftToken("@$authorName")
        }
        runCatching { composerFocusRequester.requestFocus() }
    }

    val swipeReplyEnabled = !readOnly && uxPrefs.swipeToReplyEnabled

    val chatHeaderAndStream: @Composable (Modifier) -> Unit = { containerMod ->
        Column(modifier = containerMod.fillMaxWidth()) {
            if (header != null) {
                header { showOptionsSheet = true }
            } else {
                Row(Modifier.statusBarsPadding(), verticalAlignment = Alignment.CenterVertically) {
                    if (showBackButton) BotButton(R.drawable.ic_town_back, R.string.chat_back_a11y, action = onBack)
                    BotText(room?.title().orEmpty(), Modifier.weight(1f), 17)
                    BotButton(R.drawable.ic_town_more_horiz, R.string.chat_more_a11y) { showOptionsSheet = true }
                }
            }
            TownHairline(color = colors.dividerInset)
            if (layoutPolicy.showChatStatusTelemetry) ChatStatus(contextTelemetryItems) { showContextSheet = true }
            BotRunSummary(detail.runStatuses, onOpenRunWatch)
            if (!readOnly) topBanner?.invoke()
            val roomScopedPendingReply = pendingDirectReply?.takeIf { !readOnly && it.roomId == detail.roomId }
            if (roomScopedPendingReply != null) {
                DirectReplyRecoveryBanner(
                    pending = roomScopedPendingReply,
                    onConfirmSend = { onConfirmDirectReply(roomScopedPendingReply.replyId) },
                    onDiscard = { onDiscardDirectReply(roomScopedPendingReply.replyId) },
                )
            }
            if (isThreadView && !effectiveParentId.isNullOrBlank() && !resolvedParentName.isNullOrBlank()) {
                ThreadParentBanner(
                    parentRoomName = resolvedParentName,
                    onOpenParentRoom = { onOpenParentRoom(effectiveParentId) },
                )
            }
            RunWatchChatBanner(runs = detail.runStatuses, onOpenRunWatch = onOpenRunWatch, nativeCoreActive = nativeCoreActive, onShowToast = { onShowToast(it, null, null) })

            if (replay != null && replay.active) ReplayEntry(replay, detail, currentActorId)

            // Message stream or quiet empty-room state (proportionally bounded for foldables)
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
            ) {
                val effectiveStreamWidth = maxWidth.coerceAtMost(adaptive.readableMaxWidth)
                val bubbleMaxWidth = TownAdaptiveLayout.chatBubbleMaxWidth(effectiveStreamWidth)
                val streamHorizontalPadding = if (maxWidth >= 600.dp) 22.dp else 16.dp

                if (detail.messages.isEmpty() && !readOnly) {
                    MobileEmptyChatStarters(
                        roomId = detail.roomId,
                        nativeCoreActive = nativeCoreActive,
                        desktopModelUnavailableOverride = desktopModelUnavailableOverride,
                        onOpenQuickTalk = onOpenQuickTalk,
                        onSendStarterPrompt = { p -> if (onSendMessageWithUploads != null) onSendMessageWithUploads(p, emptyList(), null) else onSendMessage(p) },
                        onPrefillAndFocusComposer = { p -> draft = p; onDraftChange(p); runCatching { composerFocusRequester.requestFocus() } },
                    )
                } else {
                    TownReadableContainer(
                        maxWidth = adaptive.readableMaxWidth,
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .fillMaxSize()
                                .imeNestedScroll(),
                            contentPadding = PaddingValues(horizontal = streamHorizontalPadding, vertical = 16.dp),
                            verticalArrangement = Arrangement.spacedBy(0.dp),
                        ) {
                            itemsIndexed(
                                items = detail.messages,
                                key = { _, msg -> msg.id },
                            ) { index, msg ->
                                val prev = detail.messages.getOrNull(index - 1)
                                val next = detail.messages.getOrNull(index + 1)
                                val showTimeDivider = shouldShowTimeDivider(
                                    index = index,
                                    prev = prev,
                                    current = msg,
                                    justNowLabel = justNowLabel,
                                )
                                val sameAuthor = !showTimeDivider &&
                                    prev != null &&
                                    prev.author.id == msg.author.id &&
                                    prev.card == null &&
                                    msg.card == null
                                val topSpacing = ChatTimelineRhythm.topSpacing(
                                    isFirst = index == 0,
                                    groupedWithPrevious = sameAuthor,
                                )
                                if (topSpacing > 0.dp) {
                                    Spacer(Modifier.height(topSpacing))
                                }
                                if (focusRequest > 0 && msg.id == focusMessageId && msg.roomId == detail.roomId) {
                                    Text(stringResource(R.string.graphite_located),
                                        Modifier.fillMaxWidth().padding(bottom = 8.dp)
                                            .background(colors.attentionSurface, TownTheme.shapes.control)
                                            .padding(horizontal = 12.dp, vertical = 6.dp),
                                        style = TownTheme.typography.meta, color = colors.inkSecondary)
                                }
                                msg.replyToMessageId?.let { reply ->
                                    val target = detail.messages.indexOfFirst { it.id == reply && it.roomId == msg.roomId }
                                    if (target >= 0) {
                                        val original = detail.messages[target]
                                        Column(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                            .background(colors.muted, TownTheme.shapes.control)
                                            .clickable(role = Role.Button) { coroutineScope.launch { listState.scrollToItem(target) } }
                                            .padding(horizontal = 12.dp, vertical = 6.dp)) {
                                            BotText(original.author.displayName, size = 13, color = colors.info)
                                            val preview = original.rawMessage.ifBlank { original.card?.title.orEmpty() }
                                                .ifBlank { original.cardTitle.orEmpty() }
                                                .ifBlank { original.attachments.firstOrNull()?.filename.orEmpty() }
                                            BotText(preview.ifBlank { stringResource(R.string.bot_file) },
                                                size = 14, color = colors.inkMuted, lines = 2)
                                        }
                                        Spacer(Modifier.height(5.dp))
                                    }
                                }

                                val isOwn = currentActorId.isNotBlank() && msg.author.id == currentActorId
                                val receipt = remember(msg.card, currentActorId) { msg.card?.receipt(currentActorId) }
                                // Conversation and card rows already render their timestamps inline.
                                if (showTimeDivider && receipt != null) {
                                    Box(Modifier.fillMaxWidth().padding(vertical = 6.dp), contentAlignment = Alignment.Center) {
                                        Text(formatCompactTimestamp(msg.createdAt, justNowLabel = justNowLabel),
                                            style = TownTheme.typography.badge.tabular(), color = colors.inkMuted)
                                    }
                                }
                                when {
                                    receipt != null -> AnswerBubble(msg.id, receipt)
                                    msg.card != null && readOnly -> {
                                        Text(msg.card.title.ifBlank { msg.rawMessage }, Modifier.padding(vertical = 12.dp),
                                            color = colors.inkSecondary, style = TownTheme.typography.body)
                                    }
                                    msg.card != null -> {
                                        InlineApprovalMessageRow(
                                            message = msg,
                                            card = msg.card,
                                            actorAvatars = detail.actorAvatars,
                                            currentActorId = currentActorId,
                                            justNowLabel = justNowLabel,
                                            onSubmitDecision = { submission, onDone ->
                                                val submitHandler = onSubmitDecision
                                                if (submitHandler != null) {
                                                    submitHandler(msg.card.decisionId, submission) { ok, err ->
                                                        onDone(ok, err)
                                                        if (ok && !submission.outbound) {
                                                            val toast = if (submission.decision == DecisionVerb.DENY || submission.decision == DecisionVerb.SKIPPED) {
                                                                skippedToast
                                                            } else {
                                                                approvedToast
                                                            }
                                                            onShowToast(toast, null, null)
                                                        }
                                                    }
                                                } else if (submission.outbound) {
                                                    onDone(false, draftUnavailable)
                                                } else {
                                                    onDecideCard(msg.card.decisionId, submission.decision, submission.expectedVersion)
                                                    onDone(true, null)
                                                    val isDeny = submission.decision == DecisionVerb.DENY || submission.decision == DecisionVerb.SKIPPED
                                                    onShowToast(if (isDeny) skippedToast else approvedToast, null, null)
                                                }
                                            },
                                            onOpenConfigureHint = { hint -> onShowToast(hint, null, null) },
                                        )
                                    }

                                    isOwn -> {
                                        val nextStartsNewDivider = next != null && shouldShowTimeDivider(
                                            index = index + 1,
                                            prev = msg,
                                            current = next,
                                            justNowLabel = justNowLabel,
                                        )
                                        val showOwnTimestamp = next == null ||
                                            nextStartsNewDivider ||
                                            next.author.id != msg.author.id ||
                                            next.card != null
                                        SwipeToReplyMessageContainer(
                                            enabled = swipeReplyEnabled,
                                            onReply = { replyToMessage(msg) },
                                        ) {
                                            OwnMessageBubble(
                                                message = msg,
                                                targetComputers = targetComputers,
                                                bubbleMaxWidth = bubbleMaxWidth,
                                                reactions = chatActionsState.effectiveReactions(msg),
                                                isThreadView = isThreadView,
                                                currentActorId = currentActorId,
                                                showTimestamp = showOwnTimestamp,
                                                justNowLabel = justNowLabel,
                                                longPressHint = longPressHint,
                                                onLongPress = {
                                                    haptics?.confirm()
                                                    if (!readOnly) actionTargetMessage = msg
                                                },
                                                onToggleReaction = { reactionId ->
                                                    if (!readOnly) chatActions?.toggleReaction(
                                                        roomId = detail.roomId,
                                                        message = msg,
                                                        reactionId = reactionId,
                                                        currentActorId = currentActorId,
                                                        onError = { err -> onShowToast(err.ifBlank { actionFailedToast }, null, null) },
                                                    )
                                                },
                                                onOpenThread = onOpenThread,
                                                attachmentCards = attachmentCards,
                                                onOpenMailCanvas = { mailController.open(it) },
                                                onOpenHtmlPreview = { htmlPreviewTarget = it },
                                            )
                                        }
                                    }

                                    else -> {
                                        SwipeToReplyMessageContainer(
                                            enabled = swipeReplyEnabled,
                                            onReply = { replyToMessage(msg) },
                                        ) {
                                            PeerMessageRow(
                                                message = msg,
                                                bubbleMaxWidth = bubbleMaxWidth,
                                                reactions = chatActionsState.effectiveReactions(msg),
                                                isThreadView = isThreadView,
                                                currentActorId = currentActorId,
                                                actorAvatars = detail.actorAvatars,
                                                groupedWithPrevious = sameAuthor,
                                                justNowLabel = justNowLabel,
                                                longPressHint = longPressHint,
                                                onLongPress = {
                                                    haptics?.confirm()
                                                    if (!readOnly) actionTargetMessage = msg
                                                },
                                                onToggleReaction = { reactionId ->
                                                    if (!readOnly) chatActions?.toggleReaction(
                                                        roomId = detail.roomId,
                                                        message = msg,
                                                        reactionId = reactionId,
                                                        currentActorId = currentActorId,
                                                        onError = { err -> onShowToast(err.ifBlank { actionFailedToast }, null, null) },
                                                    )
                                                },
                                                onOpenThread = onOpenThread,
                                                attachmentCards = attachmentCards,
                                                onOpenMailCanvas = { mailController.open(it) },
                                                onOpenHtmlPreview = { htmlPreviewTarget = it },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    androidx.compose.animation.AnimatedVisibility(
                        visible = !isNearBottom && detail.messages.isNotEmpty(),
                        enter = if (reduceMotion.value) fadeIn(tween(80)) else fadeIn(tween(150)) + scaleIn(initialScale = 0.92f, animationSpec = tween(150)),
                        exit = if (reduceMotion.value) fadeOut(tween(80)) else fadeOut(tween(120)) + scaleOut(targetScale = 0.92f, animationSpec = tween(120)),
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .padding(bottom = 10.dp),
                    ) {
                        val pillShape = TownTheme.shapes.pill
                        Box(
                            modifier = Modifier
                                .widthIn(min = TownTheme.spacing.touchTarget)
                                .heightIn(min = TownTheme.spacing.touchTarget)
                                .clip(pillShape)
                                .clickable(
                                    role = Role.Button,
                                    onClickLabel = stringResource(R.string.chat_actions_scroll_to_bottom_a11y),
                                ) {
                                    haptics?.tick()
                                    unseenBelowCount = 0
                                    coroutineScope.launch {
                                        if (detail.messages.isNotEmpty()) {
                                            listState.scrollToDestination(reduceMotion, detail.messages.lastIndex)
                                        }
                                    }
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Row(
                                modifier = Modifier
                                    .height(36.dp)
                                    .shadow(
                                        elevation = if (colors.isDark) 0.dp else 3.dp,
                                        shape = pillShape,
                                        ambientColor = colors.ink.copy(alpha = 0.08f),
                                        spotColor = colors.ink.copy(alpha = 0.08f),
                                    )
                                    .clip(pillShape)
                                    .background(colors.surfaceElevated)
                                    .border(
                                        width = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline,
                                        color = colors.borderStrong,
                                        shape = pillShape,
                                    )
                                    .padding(horizontal = if (unseenBelowCount > 0) 13.dp else 11.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                if (unseenBelowCount > 0) {
                                    Text(
                                        text = stringResource(R.string.chat_actions_new_messages_count, unseenBelowCount),
                                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.ink,
                                        maxLines = 1,
                                    )
                                }
                                TownIcon(
                                    resId = R.drawable.ic_town_chevron_down,
                                    contentDescription = if (unseenBelowCount > 0) {
                                        null
                                    } else {
                                        stringResource(R.string.chat_actions_scroll_to_bottom_a11y)
                                    },
                                    size = 15.dp,
                                    tint = colors.ink,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    val composerDeck: @Composable () -> Unit = {
        TownReadableContainer(maxWidth = adaptive.readableMaxWidth) {
            Column(Modifier.fillMaxWidth().then(if (readOnly) Modifier.navigationBarsPadding() else Modifier)) {
                when {
                    waitingForIdentity -> TownNoticeBanner(
                        message = stringResource(if (checkingAccount) R.string.bot_checking_account else R.string.bot_cached_history),
                        isError = false,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                    room?.isArchived == true -> {
                        TownNoticeBanner(
                            message = stringResource(R.string.chat_actions_archived_banner),
                            isError = false,
                            isWarning = true,
                            actionLabel = stringResource(R.string.room_admin_inspector_open_action),
                            onAction = onOpenInspector,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        )
                    }
                    room?.isLeft == true -> {
                        TownNoticeBanner(
                            message = stringResource(R.string.chat_actions_left_banner),
                            isError = false,
                            isWarning = false,
                            actionLabel = stringResource(R.string.participation_swipe_rejoin),
                            onAction = {
                                onSetParticipation(RoomParticipation.JOINED)
                            },
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        )
                    }
                    readOnly -> TownNoticeBanner(
                        message = stringResource(R.string.bot_room_unconfirmed),
                        isError = false,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                }

                if (readOnly) return@Column

                TownHairline(color = colors.dividerInset)
                Spacer(Modifier.height(6.dp))

                if (roomUploads.isNotEmpty()) {
                    AttachmentSourceLabel(
                        attachmentSource(selectedTargetComputerId, targetComputers, targetComputerProblem),
                        colors.inkMuted, switchComputer, Modifier.padding(horizontal = 12.dp),
                    )
                }
                ComposerUploadChipRow(
                    uploads = roomUploads,
                    onCancelOrRemove = { localId -> chatActions?.cancelOrRemoveUpload(detail.roomId, localId) },
                    onRetry = { localId -> chatActions?.retryUpload(detail.roomId, localId) },
                )

                val (isJurySlash, jurySlashTopic) = remember(draft, localJuryEnabled) {
                    if (localJuryEnabled) parseJurySlashTopic(draft) else (false to "")
                }
                if (isJurySlash) {
                    JurySlashQuickBar(
                        topic = jurySlashTopic,
                        onOpenJury = {
                            juryController.open(jurySlashTopic)
                            showJurySheet = true
                        },
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                    )
                } else {
                    InlineMentionSuggestionStrip(
                        draft = draft,
                        members = mentionableMembers,
                        actorAvatars = detail.actorAvatars,
                        onSelectMember = { member, activeQuery ->
                            val updated = insertMentionIntoDraft(draft, member.displayName, activeQuery)
                            draft = updated
                            onDraftChange(updated)
                        },
                    )
                    InlineSkillSuggestionStrip(
                        draft = draft,
                        skills = skillManifests,
                        onSelectSkill = { skill, activeQuery ->
                            val updated = SkillPickerLogic.insertSkillIntoDraft(draft, skill, activeQuery)
                            draft = updated
                            onDraftChange(updated)
                        },
                        onOpenPicker = { query ->
                            skillPickerInitialQuery = query
                            showSkillPicker = true
                        },
                    )
                }

                if (composerContextGauge?.tone == ContextOccupancyTone.BAD) {
                    Row(Modifier.padding(horizontal = 12.dp)) {
                        StatusAction(stringResource(R.string.mode_context_warn)) { showContextSheet = true }
                    }
                }
                if (targetComputerProblem != null && !targetComputerNoticeDismissed) {
                    TargetComputerNoticeBanner(
                        problem = targetComputerProblem,
                        onSwitchComputer = switchComputer,
                        onKeepDraft = onDismissTargetComputerNotice,
                        onRetryComputer = onRetryTargetComputer,
                    )
                }
                if (showTargetComputerSelector) {
                    TargetComputerChip(
                        selectedComputerId = selectedTargetComputerId,
                        computers = targetComputers,
                        problem = targetComputerProblem,
                        onClick = switchComputer,
                    )
                }
                retractedNotice?.let { activeNotice ->
                    RetractedQuoteNoticeBanner(
                        notice = activeNotice,
                        onDismiss = onDismissRetractedNotice,
                    )
                }
                replyTarget?.let { activeReply ->
                    ComposerReplyQuoteBanner(
                        target = activeReply,
                        onClear = onClearReplyTarget,
                    )
                }
                DesktopMinimalComposer(
                    onStop = onStopRun,
                    stopControl = stopControl,
                    draft = draft,
                    canSend = canSendNow && targetComputerProblem == null,
                    returnKeySends = returnKeySends,
                    onDraftChange = {
                        draft = it
                        onDraftChange(it)
                    },
                    onOpenAttach = { showAttachSheet = true },
                    onStartVoice = onStartVoice,
                    onSend = { sendCurrentDraft() },
                    contextGauge = if (layoutPolicy.showChatStatusTelemetry) composerContextGauge else null,
                    onOpenContextSheet = { showContextSheet = true },
                    focusRequester = composerFocusRequester,
                    modifier = Modifier
                        .fillMaxWidth()
                        .navigationBarsPadding()
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                )
            }
        }
    }

    val tabletopTop = adaptive.tabletopTopHeight
    PredictiveBackContainer(
        enabled = showBackButton,
        onBack = onBack,
        modifier = modifier,
    ) {
        if (adaptive.isTabletop && tabletopTop != null && !adaptive.supportsTwoPane) {
            TownTabletopLayout(
                topHalfHeight = tabletopTop,
                hingeGap = adaptive.tabletopHingeGap,
                seamColor = colors.canvas,
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.canvasChat)
                    .imePadding(),
                topPane = {
                    chatHeaderAndStream(Modifier.fillMaxSize())
                },
                bottomPane = {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(colors.canvas),
                        contentAlignment = Alignment.BottomCenter,
                    ) {
                        composerDeck()
                    }
                },
            )
        } else {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.canvasChat)
                    .imePadding(),
            ) {
                chatHeaderAndStream(Modifier.weight(1f))
                composerDeck()
            }
        }
    }

    if (showContextSheet) {
        RoomContextSheet(
            roomName = room?.name,
            items = contextTelemetryItems,
            onDismiss = { showContextSheet = false },
            onOpenInspector = onOpenInspector,
        )
    }

    if (showOptionsSheet && !readOnly) {
        RoomOptionsSheet(
            replayEntry = {
                if (replay != null && !replay.active) ReplayEntry(replay, detail, currentActorId)
            },
            room = room,
            actorAvatars = detail.actorAvatars,
            onDismiss = { showOptionsSheet = false },
            onOpenInspector = {
                showOptionsSheet = false
                onOpenInspector()
            },
            onStartVoice = {
                showOptionsSheet = false
                onStartVoice()
            },
            onTogglePin = {
                val nextPinned = !room.isPinned
                showOptionsSheet = false
                onTogglePin(nextPinned)
                onShowToast(if (nextPinned) pinnedToast else unpinnedToast, null, null)
            },
            onMarkRead = {
                showOptionsSheet = false
                onMarkRead()
                onShowToast(markedReadToast, null, null)
            },
            onParticipation = {
                showOptionsSheet = false
                if (room.isLeft) {
                    onSetParticipation(RoomParticipation.JOINED)
                } else {
                    showLeaveConfirm = true
                }
            },
        )
    }

    if (showLeaveConfirm && room != null) {
        LeaveRoomConfirmSheet(
            room = room,
            onDismiss = { showLeaveConfirm = false },
            onConfirm = {
                showLeaveConfirm = false
                onSetParticipation(RoomParticipation.LEFT)
                onShowToast(leftToastFmt.format(room.name), undoLabel) {
                    onSetParticipation(RoomParticipation.JOINED)
                }
            },
        )
    }

    if (showTargetComputerSheet && !readOnly) {
        TargetComputerPickerSheet(
            computers = targetComputers,
            selectedComputerId = selectedTargetComputerId,
            onSelect = { nextId -> requestTargetComputerSelection(nextId) },
            onDismiss = { showTargetComputerSheet = false },
        )
    }

    pendingTargetComputerSwitch?.let { pending ->
        TargetComputerSwitchConfirmDialog(
            onConfirmSwitch = {
                pendingTargetComputerSwitch = null
                if (pending.matches(currentRoomId = detail.roomId, currentWorkspaceScopeKey = workspaceScopeKey)) {
                    onSelectTargetComputer(pending.nextComputerId)
                }
            },
            onDismiss = { pendingTargetComputerSwitch = null },
        )
    }

    if (showAttachSheet && !readOnly) {
        ComposerAttachSheet(
            room = room,
            actorAvatars = detail.actorAvatars,
            skillManifests = skillManifests,
            onDismiss = { showAttachSheet = false },
            onInsertMention = { name -> insertDraftToken("@$name") },
            onInsertSkill = { skill ->
                val updated = SkillPickerLogic.insertSkillIntoDraft(draft, skill)
                draft = updated
                onDraftChange(updated)
                showAttachSheet = false
            },
            onOpenSkillPicker = {
                showAttachSheet = false
                skillPickerInitialQuery = ""
                showSkillPicker = true
            },
            onOpenJury = if (localJuryEnabled) {
                {
                    showAttachSheet = false
                    juryController.open("")
                    showJurySheet = true
                }
            } else {
                null
            },
            onPickPhoto = {
                showAttachSheet = false
                pickers.launchPhotoPicker()
            },
            onPickFile = {
                showAttachSheet = false
                pickers.launchFilePicker()
            },
        )
    }

    actionTargetMessage?.takeUnless { readOnly }?.let { target ->
        val pinned = chatActionsState.isPinned(detail.roomId, target.id)
        val briefingTitle = stringResource(R.string.commute_title)
        val unsupported = stringResource(R.string.commute_unsupported)
        MessageActionsSheet(
            message = target,
            effectiveReactions = chatActionsState.effectiveReactions(target),
            currentActorId = currentActorId,
            isPinned = pinned,
            isThreadView = isThreadView,
            onDismiss = { actionTargetMessage = null },
            onReact = { reactionId ->
                actionTargetMessage = null
                chatActions?.toggleReaction(
                    roomId = detail.roomId,
                    message = target,
                    reactionId = reactionId,
                    currentActorId = currentActorId,
                    onError = { err -> onShowToast(err.ifBlank { actionFailedToast }, null, null) },
                )
            },
            onTogglePin = {
                actionTargetMessage = null
                chatActions?.togglePinMessage(detail.roomId, target.id) { nowPinned, err ->
                    if (err != null) {
                        onShowToast(err.ifBlank { actionFailedToast }, null, null)
                    } else {
                        onShowToast(if (nowPinned) msgPinnedToast else msgUnpinnedToast, null, null)
                    }
                }
            },
            onRoutine = if (onDraftRoutine != null && target.canStartRoutine(room, currentActorId)) {
                {
                    actionTargetMessage = null
                    onDraftRoutine(target.id)
                }
            } else null,
            onTearOff = if (tearOffEnabled) {
                onTearOff?.let { open ->
                    {
                        actionTargetMessage = null
                        val settings = readCommuteSettings(target.rawMessage, detail.roomId)
                        if (settings == null) onShowToast(unsupported, null, null)
                        else open(target.id, briefingTitle, settings)
                    }
                }
            } else {
                null
            },
            onSaveToHelper = helpersController?.let {
                {
                    actionTargetMessage = null
                    it.loadHelpers(refresh = false)
                    saveToHelperMessage = target
                }
            },
            onQuoteReply = onQuoteReplyMessage?.let { quoteAction ->
                {
                    actionTargetMessage = null
                    quoteAction(target)
                    runCatching { composerFocusRequester.requestFocus() }
                }
            },
            onForward = {
                actionTargetMessage = null
                forwardTargetMessage = target
            },
            onReplyInThread = {
                actionTargetMessage = null
                val existingThreadId = target.thread?.threadRoomId?.takeIf { it.isNotBlank() }
                if (existingThreadId != null) {
                    onOpenThread(existingThreadId)
                } else {
                    chatActions?.openThread(
                        roomId = detail.roomId,
                        messageId = target.id,
                        onOpened = onOpenThread,
                        onError = { err -> onShowToast(err.ifBlank { actionFailedToast }, null, null) },
                    )
                }
            },
            onCopyText = {
                actionTargetMessage = null
                copyMessageText(target)
            },
        )
    }

    saveToHelperMessage?.let { target ->
        val hc = helpersController
        if (hc != null) {
            val helpersUi by hc.state.collectAsState()
            val activeHelpers = remember(helpersUi.scope.helpers) {
                helpersUi.scope.helpers.filter { !it.isArchived }
            }
            val snippet = target.rawMessage.ifBlank {
                target.segments.orEmpty().joinToString("") { it.content }
            }
            SaveSnippetToHelperSheet(
                snippetText = snippet,
                activeHelpers = activeHelpers,
                busy = helpersUi.busyAction == "save_snippet",
                onSaveToExisting = { helperId, title, content ->
                    hc.saveConversationSnippet(
                        action = "reuse_helper",
                        sourceRoomId = detail.roomId,
                        sourceMessageId = target.id,
                        confirmedSummary = content,
                        targetHelperId = helperId,
                        noteTitle = title,
                    ) { saveToHelperMessage = null }
                },
                onCreateNewFromSnippet = { name, kind, content ->
                    hc.saveConversationSnippet(
                        action = "create_helper",
                        sourceRoomId = detail.roomId,
                        sourceMessageId = target.id,
                        confirmedSummary = content,
                        newHelperName = name,
                        newHelperKind = kind,
                    ) { saveToHelperMessage = null }
                },
                onDismiss = { saveToHelperMessage = null },
            )
        }
    }

    forwardTargetMessage?.let { target ->
        ForwardRoomPickerSheet(
            rooms = rooms,
            currentRoomId = detail.roomId,
            actorAvatars = detail.actorAvatars,
            onDismiss = { forwardTargetMessage = null },
            onSelectRoom = { destRoom ->
                forwardTargetMessage = null
                chatActions?.forwardMessage(detail.roomId, target.id, destRoom.id) { ok, err ->
                    if (ok) {
                        onShowToast(forwardedToastFmt.format(destRoom.name.ifBlank { destRoom.id }), null, null)
                    } else {
                        onShowToast(err?.takeIf { it.isNotBlank() } ?: actionFailedToast, null, null)
                    }
                }
            },
        )
    }

    if (mailUi.documentId.isNotBlank()) {
        MailCanvasReviewSheet(
            uiState = mailUi,
            onRetry = { mailController.open(mailUi.documentId) },
            onArmSend = { mailController.armSend(it) },
            onDisarmSend = { mailController.disarmSend() },
            onConfirmSend = {
                mailController.send { ok, _ ->
                    if (ok) onShowToast(mailSentToast, null, null)
                }
            },
            onDecline = {
                mailController.decline { ok, _ ->
                    if (ok) onShowToast(mailDeclinedToast, null, null)
                }
            },
            onDismiss = { mailController.close() },
        )
    }

    htmlPreviewTarget?.let { target ->
        HtmlFragmentPreviewSheet(
            target = target,
            onDismiss = { htmlPreviewTarget = null },
        )
    }

    if (localJuryEnabled && showJurySheet) {
        JuryRunnerSheet(
            uiState = juryUi,
            nativeCoreActive = nativeCoreActive,
            onTopicChange = { juryController.setTopic(it) },
            onContextChange = { juryController.setContextNote(it) },
            onHybridChange = { juryController.setHybridMode(it) },
            onTogglePreset = { juryController.togglePreset(it) },
            onRunDebate = { reqErr, longErr, minErr -> juryController.runDebate(reqErr, longErr, minErr, modes?.begin?.invoke(AdvancedAction.JURY)) },
            onPostVerdict = {
                juryController.postVerdict(detail.roomId) {
                    showJurySheet = false
                    if (parseJurySlashTopic(draft).first) {
                        draft = ""
                        onDraftChange("")
                    }
                    onShowToast(juryPostedToast, null, null)
                }
            },
            onDismiss = { showJurySheet = false },
        )
    }

    if (showSkillPicker) {
        SkillPickerSheet(
            skills = skillManifests,
            initialQuery = skillPickerInitialQuery,
            onDismiss = { showSkillPicker = false },
            onSelectSkill = { skill ->
                val activeQuery = SkillPickerLogic.findActiveSlashQuery(draft)
                val updated = SkillPickerLogic.insertSkillIntoDraft(draft, skill, activeQuery)
                draft = updated
                onDraftChange(updated)
                showSkillPicker = false
            },
        )
    }
}

@Composable
private fun RoomOptionsSheet(
    replayEntry: @Composable () -> Unit,
    room: RoomListItemDto?,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onDismiss: () -> Unit,
    onOpenInspector: () -> Unit,
    onStartVoice: () -> Unit,
    onTogglePin: () -> Unit,
    onMarkRead: () -> Unit,
    onParticipation: () -> Unit,
) {
    val colors = TownTheme.colors
    val members = remember(room) {
        buildList {
            room?.memberPreview?.let { addAll(it) }
            if (isEmpty()) {
                room?.directPeer?.let { add(it) }
            }
        }.distinctBy { it.id.ifBlank { it.displayName } }
    }
    val isPinned = room?.isPinned == true

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.chat_options_title),
        subtitle = room?.name?.takeIf { it.isNotBlank() },
        contentPadding = PaddingValues(top = 8.dp, bottom = 12.dp),
        scrollable = true,
    ) {
        val modes = LocalModes.current
        ModeMenuRow(onDismiss)
        replayEntry()
        if (modes != null) {
            TownSheetActionRow(R.drawable.ic_town_live, stringResource(R.string.mode_live), {
                onDismiss()
                modes.tool(RootTab.LIVE)
            })
            TownSheetActionRow(R.drawable.ic_town_work, stringResource(R.string.mode_work), {
                onDismiss()
                modes.tool(RootTab.WORK)
            })
            TownSheetActionRow(R.drawable.ic_town_more, stringResource(R.string.tab_more), {
                onDismiss()
                modes.tool(RootTab.MORE)
            })
        }
        if (members.isNotEmpty()) {
            Text(
                text = stringResource(R.string.chat_options_members),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                members.forEach { member ->
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                        modifier = Modifier.widthIn(min = 48.dp, max = 72.dp),
                    ) {
                        TownActorAvatar(
                            actor = member,
                            actorAvatars = actorAvatars,
                            size = 36.dp,
                            cutoutColor = colors.surface,
                        )
                        Text(
                            text = member.displayName,
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }
            TownHairline(
                color = colors.dividerInset,
                modifier = Modifier.padding(top = 10.dp, bottom = 4.dp),
            )
        }

        TownSheetActionRow(
            iconRes = R.drawable.ic_town_info,
            label = stringResource(R.string.room_admin_inspector_open_action),
            onClick = onOpenInspector,
        )
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_waveform,
            label = stringResource(R.string.chat_options_voice),
            onClick = onStartVoice,
        )
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_pin,
            label = stringResource(if (isPinned) R.string.chat_options_unpin else R.string.chat_options_pin),
            showChevron = false,
            onClick = onTogglePin,
        )
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_check,
            label = stringResource(R.string.chat_options_mark_read),
            showChevron = false,
            onClick = onMarkRead,
        )
        if (room != null) {
            TownSheetActionRow(
                iconRes = if (room.isLeft) R.drawable.ic_town_refresh else R.drawable.ic_town_leave,
                label = stringResource(
                    if (room.isLeft) R.string.participation_rejoin_action else R.string.participation_leave_action,
                ),
                showChevron = false,
                destructive = !room.isLeft,
                onClick = onParticipation,
            )
        }
    }
}

@Composable
private fun ComposerAttachSheet(
    room: RoomListItemDto?,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    skillManifests: List<SkillManifestDto>,
    onDismiss: () -> Unit,
    onInsertMention: (String) -> Unit,
    onInsertSkill: (SkillManifestDto) -> Unit,
    onOpenSkillPicker: () -> Unit,
    onOpenJury: (() -> Unit)?,
    onPickPhoto: () -> Unit,
    onPickFile: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    val agentMembers = remember(room) {
        buildList {
            room?.memberPreview
                ?.filter { !it.kind.equals("human", ignoreCase = true) && it.displayName.isNotBlank() }
                ?.let { addAll(it) }
            room?.directPeer
                ?.takeIf { !it.kind.equals("human", ignoreCase = true) && it.displayName.isNotBlank() }
                ?.let { add(it) }
        }.distinctBy { it.id.ifBlank { it.displayName } }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.chat_attach_title),
        contentPadding = PaddingValues(top = 8.dp, bottom = 12.dp),
    ) {
        // Quick @Mention row backed strictly by real room agent members
        if (agentMembers.isNotEmpty()) {
            Text(
                text = stringResource(R.string.chat_attach_mention),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                agentMembers.forEach { agent ->
                    QuickInsertChip(
                        label = "@${agent.displayName}",
                        isCode = false,
                        leading = {
                            TownActorAvatar(
                                actor = agent,
                                actorAvatars = actorAvatars,
                                size = 20.dp,
                                cornerRadius = 5.dp,
                                cutoutColor = colors.muted,
                            )
                        },
                        onClick = {
                            haptics?.tick()
                            onInsertMention(agent.displayName)
                        },
                    )
                }
            }

            Spacer(Modifier.height(10.dp))
        }

        // Quick /Skill row backed by libraryScope.skillManifests
        Text(
            text = stringResource(R.string.chat_attach_skill),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (onOpenJury != null) {
                QuickInsertChip(
                    label = stringResource(R.string.decisions_jury_chip_btn),
                    isCode = true,
                    onClick = {
                        haptics?.tick()
                        onOpenJury()
                    },
                )
            }
            skillManifests.take(6).forEach { skill ->
                QuickInsertChip(
                    label = SkillPickerLogic.formatSkillToken(skill),
                    isCode = true,
                    onClick = {
                        haptics?.tick()
                        onInsertSkill(skill)
                    },
                )
            }
        }
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_sparkles,
            label = stringResource(R.string.room_admin_skill_picker_browse, skillManifests.size),
            onClick = onOpenSkillPicker,
        )

        TownHairline(
            color = colors.dividerInset,
            modifier = Modifier.padding(top = 14.dp, bottom = 4.dp),
        )

        TownSheetActionRow(
            iconRes = R.drawable.ic_town_image,
            label = stringResource(R.string.chat_attach_photo),
            subtitle = stringResource(R.string.chat_actions_attach_photo_subtitle),
            showChevron = true,
            onClick = onPickPhoto,
        )
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_folder,
            label = stringResource(R.string.chat_attach_file),
            subtitle = stringResource(R.string.chat_actions_attach_file_subtitle),
            showChevron = true,
            onClick = onPickFile,
        )
    }
}

@Composable
private fun QuickInsertChip(
    label: String,
    isCode: Boolean,
    onClick: () -> Unit,
    leading: (@Composable () -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(shape)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 34.dp)
                .clip(shape)
                .background(colors.muted)
                .border(0.75.dp, colors.borderHairline, shape)
                .padding(horizontal = 11.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (leading != null) {
                leading()
            }
            Text(
                text = label,
                style = if (isCode) {
                    TownTheme.typography.code.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium)
                } else {
                    TownTheme.typography.badge.copy(fontSize = 12.5.sp)
                },
                color = colors.ink,
                maxLines = 1,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun OwnMessageBubble(
    message: MessageDto,
    targetComputers: List<TargetComputerOptionDto> = emptyList(),
    bubbleMaxWidth: Dp,
    reactions: List<MessageReactionDto>,
    isThreadView: Boolean,
    currentActorId: String,
    showTimestamp: Boolean,
    justNowLabel: String,
    longPressHint: String,
    onLongPress: () -> Unit,
    onToggleReaction: (String) -> Unit,
    onOpenThread: (String) -> Unit,
    attachmentCards: AttachmentCards,
    onOpenMailCanvas: (String) -> Unit,
    onOpenHtmlPreview: (HtmlPreviewTarget) -> Unit,
) {
    val colors = TownTheme.colors
    val mentions = remember(message.segments) { messageMentions(message) }
    val bubbleBg = colors.bubbleOwn
    val bubbleInk = colors.bubbleOwnInk

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.End,
    ) {
        Column(
            horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (message.targetComputerId.isNotBlank()) {
                MessageTargetComputerPill(
                    computerId = message.targetComputerId,
                    computers = targetComputers,
                )
            }
            val bubbleShape = TownTheme.shapes.bubbleOwn
            Box(
                modifier = Modifier
                    .widthIn(max = bubbleMaxWidth)
                    .clip(bubbleShape)
                    .background(bubbleBg)
                    .border(TownTheme.spacing.hairline, colors.bubbleOwnBorder, bubbleShape)
                    .combinedClickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                        onLongClickLabel = longPressHint,
                        onLongClick = onLongPress,
                    )
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            ) {
                MessageBody(
                    message = message,
                    markdownStyle = TownMarkdownDefaults.own(
                        bubbleBg = bubbleBg,
                        bubbleInk = bubbleInk,
                        isLightSurface = !colors.isDark,
                    ),
                    mentions = mentions,
                    attachmentTile = bubbleInk.copy(alpha = 0.12f),
                    attachmentCards = attachmentCards,
                    onOpenMailCanvas = onOpenMailCanvas,
                    onOpenHtmlPreview = onOpenHtmlPreview,
                )
            }

            MessageReactionsAndThreadRow(
                reactions = reactions,
                thread = message.thread,
                isThreadView = isThreadView,
                isOwn = true,
                currentActorId = currentActorId,
                onToggleReaction = onToggleReaction,
                onOpenThread = onOpenThread,
            )

            if (showTimestamp && message.createdAt.isNotBlank()) {
                Text(
                    text = formatCompactTimestamp(message.createdAt, justNowLabel = justNowLabel),
                    style = TownTheme.typography.badge.tabular().copy(
                        fontWeight = FontWeight.Normal,
                        fontSize = 10.5.sp,
                    ),
                    color = colors.inkMuted,
                    modifier = Modifier.padding(end = 2.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PeerMessageRow(
    message: MessageDto,
    bubbleMaxWidth: Dp,
    reactions: List<MessageReactionDto>,
    isThreadView: Boolean,
    currentActorId: String,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    groupedWithPrevious: Boolean,
    justNowLabel: String,
    longPressHint: String,
    onLongPress: () -> Unit,
    onToggleReaction: (String) -> Unit,
    onOpenThread: (String) -> Unit,
    attachmentCards: AttachmentCards,
    onOpenMailCanvas: (String) -> Unit,
    onOpenHtmlPreview: (HtmlPreviewTarget) -> Unit,
) {
    val colors = TownTheme.colors
    val assistant = message.author.kind == "agent"
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (!assistant && groupedWithPrevious) {
            Spacer(Modifier.width(32.dp))
        } else if (!assistant) {
            TownActorAvatar(
                actor = message.author,
                actorAvatars = actorAvatars,
                size = 32.dp,
                cutoutColor = colors.canvasChat,
            )
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (!groupedWithPrevious) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (assistant) TownAgentAvatar(actorAvatars[message.author.id], message.author.id, null, 22.dp, 11.dp)
                    Text(
                        modifier = Modifier.weight(1f, fill = false),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        text = message.author.displayName,
                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                        color = colors.inkSecondary,
                    )
                    if (message.createdAt.isNotBlank()) {
                        Text(
                            text = formatCompactTimestamp(message.createdAt, justNowLabel = justNowLabel),
                            style = TownTheme.typography.badge.tabular().copy(
                                fontWeight = FontWeight.Normal,
                                fontSize = 11.sp,
                            ),
                            color = colors.inkMuted,
                        )
                    }
                }
            }

            Box(
                modifier = Modifier
                    .then(
                        if (assistant) {
                            Modifier.fillMaxWidth()
                        } else {
                            Modifier
                                .widthIn(max = bubbleMaxWidth)
                                .clip(TownTheme.shapes.bubbleOwn)
                                .background(colors.bubblePeer)
                        },
                    )
                    .combinedClickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                        onLongClickLabel = longPressHint,
                        onLongClick = onLongPress,
                    )
                    .padding(
                        horizontal = if (assistant) 0.dp else 13.dp,
                        vertical = if (assistant) 2.dp else 9.dp,
                    ),
            ) {
                MessageBody(
                    message = message,
                    markdownStyle = TownMarkdownDefaults.peer(),
                    mentions = remember(message.segments) { messageMentions(message) },
                    attachmentTile = colors.muted,
                    attachmentCards = attachmentCards,
                    onOpenMailCanvas = onOpenMailCanvas,
                    onOpenHtmlPreview = onOpenHtmlPreview,
                )
            }

            MessageReactionsAndThreadRow(
                reactions = reactions,
                thread = message.thread,
                isThreadView = isThreadView,
                isOwn = false,
                currentActorId = currentActorId,
                onToggleReaction = onToggleReaction,
                onOpenThread = onOpenThread,
            )
        }
    }
}

/** Mention tokens from structured segments, highlighted inside the Markdown body. */
private fun messageMentions(message: MessageDto): List<String> =
    message.segments.orEmpty().filter { it.type == "mention" && it.content.isNotBlank() }.map { it.content }

/** Markdown text followed by decision surfaces (Jury, HTML, Mail Canvas) and attachments. */
@Composable
private fun MessageBody(
    message: MessageDto,
    markdownStyle: TownMarkdownStyle,
    mentions: List<String>,
    attachmentTile: Color,
    attachmentCards: AttachmentCards,
    onOpenMailCanvas: (String) -> Unit,
    onOpenHtmlPreview: (HtmlPreviewTarget) -> Unit,
) {
    val text = message.rawMessage.ifBlank {
        message.segments.orEmpty()
            .filter { it.type != "html_fragment" && !it.type.equals("mail_canvas", ignoreCase = true) }
            .joinToString("") { it.content }
    }
    val regularAttachments = remember(message.attachments) {
        message.attachments.filterNot { MailCanvasDetector.isMailCanvasAttachment(it) }
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (text.isNotBlank()) {
            TownMarkdown(markdown = text, style = markdownStyle, mentions = mentions)
        }
        MessageDecisionSurfaces(
            message = message,
            onOpenMailCanvas = onOpenMailCanvas,
            onOpenHtmlPreview = onOpenHtmlPreview,
        )
        if (regularAttachments.isNotEmpty()) {
            attachmentCards.Content(
                attachments = regularAttachments,
                target = message.targetComputerId,
                ink = markdownStyle.ink,
                muted = markdownStyle.muted,
                tileBackground = attachmentTile,
            )
        }
    }
}

internal fun resolveInlineApprovalAuthorLabel(
    card: DecisionCardDto,
    authorDisplayName: String,
): String = if (DecisionKind.fromWire(card.kind) == DecisionKind.CLI_ACTION_CONFIRMATION) {
    sanitizeCliActionSingleLine(authorDisplayName, 80)
} else {
    authorDisplayName.trim()
}

/**
 * Quiet single-hairline inline decision card row backed by [DecisionCardView].
 */
@Composable
fun InlineApprovalMessageRow(
    message: MessageDto,
    card: DecisionCardDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onSubmitDecision: (DecisionSubmission, (Boolean, String?) -> Unit) -> Unit,
    currentActorId: String = "",
    justNowLabel: String = "",
    onOpenConfigureHint: ((String) -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val authorLabel = remember(card.kind, message.author.displayName) {
        resolveInlineApprovalAuthorLabel(card, message.author.displayName)
    }
    val safeAvatarActor = remember(message.author, authorLabel) {
        if (authorLabel == message.author.displayName) {
            message.author
        } else {
            message.author.copy(displayName = authorLabel)
        }
    }
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownActorAvatar(
            actor = safeAvatarActor,
            actorAvatars = actorAvatars,
            size = 32.dp,
            cutoutColor = colors.canvasChat,
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (authorLabel.isNotEmpty()) {
                    Text(
                        text = authorLabel,
                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                        color = colors.inkSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }
                Text(
                    text = formatCompactTimestamp(message.createdAt, justNowLabel = justNowLabel),
                    style = TownTheme.typography.badge.tabular().copy(
                        fontWeight = FontWeight.Normal,
                        fontSize = 11.sp,
                    ),
                    color = colors.inkMuted,
                )
            }

            DecisionCardView(
                roomId = message.roomId,
                card = card,
                currentActorId = currentActorId,
                onSubmit = onSubmitDecision,
                onOpenConfigureHint = onOpenConfigureHint,
            )
        }
    }
}

@Composable
private fun InlineMentionSuggestionStrip(
    draft: String,
    members: List<ActorRefDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onSelectMember: (ActorRefDto, AtMentionQuery) -> Unit,
    modifier: Modifier = Modifier,
) {
    val activeQuery = remember(draft) { findActiveMentionQuery(draft) }
    val matches = remember(members, activeQuery) {
        if (activeQuery == null) emptyList() else filterMentionMembers(members, activeQuery.query)
    }
    val visible = activeQuery != null && matches.isNotEmpty()

    AnimatedVisibility(visible = visible, modifier = modifier.fillMaxWidth()) {
        val colors = TownTheme.colors
        val haptics = TownTheme.haptics
        val query = activeQuery ?: return@AnimatedVisibility
        val shape = RoundedCornerShape(12.dp)

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp)
                .clip(shape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, shape)
                .padding(vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = stringResource(R.string.chat_actions_mention_inline_label),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                matches.take(8).forEach { member ->
                    QuickInsertChip(
                        label = "@${member.displayName}",
                        isCode = false,
                        leading = {
                            TownActorAvatar(
                                actor = member,
                                actorAvatars = actorAvatars,
                                size = 20.dp,
                                cornerRadius = 5.dp,
                                cutoutColor = colors.muted,
                            )
                        },
                        onClick = {
                            haptics?.tick()
                            onSelectMember(member, query)
                        },
                    )
                }
            }
        }
    }
}

private fun shouldShowTimeDivider(
    index: Int,
    prev: MessageDto?,
    current: MessageDto,
    justNowLabel: String,
): Boolean {
    if (current.createdAt.isBlank()) return false
    if (index == 0 || prev == null) return true
    val prevStamp = formatCompactTimestamp(prev.createdAt, justNowLabel = justNowLabel)
    val currStamp = formatCompactTimestamp(current.createdAt, justNowLabel = justNowLabel)
    if (currStamp.isBlank() || currStamp == prevStamp) return false

    val prevInstant = parseIsoInstantOrNull(prev.createdAt)
    val currInstant = parseIsoInstantOrNull(current.createdAt)
    if (prevInstant != null && currInstant != null) {
        val zone = ZoneId.systemDefault()
        if (prevInstant.atZone(zone).toLocalDate() != currInstant.atZone(zone).toLocalDate()) {
            return true
        }
        return abs(Duration.between(prevInstant, currInstant).toMinutes()) >= 10L
    }

    val prevMins = parseClockMinutesOrNull(prevStamp)
    val currMins = parseClockMinutesOrNull(currStamp)
    if (prevMins != null && currMins != null) {
        return abs(currMins - prevMins) >= 10
    }

    return true
}

private fun parseIsoInstantOrNull(raw: String): Instant? {
    val trimmed = raw.trim()
    if (!trimmed.contains('T')) return null
    return runCatching { OffsetDateTime.parse(trimmed).toInstant() }
        .getOrElse { runCatching { Instant.parse(trimmed) }.getOrNull() }
}

private fun parseClockMinutesOrNull(stamp: String): Int? {
    val parts = stamp.split(':')
    if (parts.size != 2) return null
    val hour = parts[0].toIntOrNull() ?: return null
    val minute = parts[1].toIntOrNull() ?: return null
    if (hour !in 0..23 || minute !in 0..59) return null
    return hour * 60 + minute
}

@Composable
private fun DirectReplyRecoveryBanner(
    pending: PendingDirectReplyConfirmation,
    onConfirmSend: () -> Unit,
    onDiscard: () -> Unit,
) {
    val colors = TownTheme.colors
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .clip(shape)
            .background(colors.attentionSurface)
            .border(1.dp, colors.borderHairline, shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = stringResource(R.string.notif_reply_banner_title, pending.roomTitle),
            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = pending.replyText,
            style = TownTheme.typography.body,
            color = colors.inkSecondary,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
        )
        when (pending.status) {
            DirectReplyRecoveryStatus.SENDING,
            DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN,
            -> {
                val isSending = pending.status == DirectReplyRecoveryStatus.SENDING
                Text(
                    text = stringResource(
                        if (isSending) R.string.notif_reply_sending_status else R.string.notif_reply_uncertain_banner,
                    ),
                    style = TownTheme.typography.meta,
                    color = if (isSending) colors.info else colors.danger,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(TownTheme.shapes.control)
                            .border(1.dp, colors.borderHairline, TownTheme.shapes.control)
                            .clickable(role = Role.Button) {
                                clipboard.setText(AnnotatedString(pending.replyText))
                            }
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.notif_reply_copy_action),
                            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                            color = colors.inkSecondary,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(TownTheme.shapes.control)
                            .border(1.dp, colors.borderHairline, TownTheme.shapes.control)
                            .clickable(role = Role.Button, onClick = onDiscard)
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.notif_reply_dismiss_action),
                            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.ink,
                        )
                    }
                }
            }

            DirectReplyRecoveryStatus.READY_TO_SEND -> {
                pending.errorMessage?.takeIf { it.isNotBlank() }?.let { err ->
                    Text(
                        text = err,
                        style = TownTheme.typography.meta,
                        color = colors.danger,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(TownTheme.shapes.control)
                            .border(1.dp, colors.borderHairline, TownTheme.shapes.control)
                            .clickable(role = Role.Button, onClick = onDiscard)
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.notif_reply_discard_action),
                            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                            color = colors.inkSecondary,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(TownTheme.shapes.control)
                            .background(colors.bubbleOwn)
                            .clickable(role = Role.Button, onClick = onConfirmSend)
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.notif_reply_send_action),
                            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.bubbleOwnInk,
                        )
                    }
                }
            }
        }
    }
}

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun RoomChatScreenPreview() {
    val seed = LingerAppViewModel.seedPreviewState(osDark = false)
    val room = seed.roomsScope.rooms.first()
    TownTheme(darkTheme = false) {
        RoomChatScreen(
            detail = RoomDetailScopeDto(
                roomId = room.id,
                room = room,
                messages = emptyList(),
                actorAvatars = seed.roomsScope.actorAvatars,
            ),
            onBack = {},
            onStartVoice = {},
            onDraftChange = {},
            onSendMessage = {},
            onDecideCard = { _, _, _ -> },
            onTogglePin = {},
            onSetParticipation = {},
            onMarkRead = {},
            onShowToast = { _, _, _ -> },
        )
    }
}
