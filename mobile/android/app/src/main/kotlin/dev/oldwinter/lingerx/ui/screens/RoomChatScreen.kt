package dev.oldwinter.lingerx.ui.screens

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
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
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.ChatActionsController
import dev.oldwinter.lingerx.core.ChatActionsUiState
import dev.oldwinter.lingerx.core.ContextGaugeMapper
import dev.oldwinter.lingerx.core.ContextGaugePresentation
import dev.oldwinter.lingerx.core.CoreBridge
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.DecisionKind
import dev.oldwinter.lingerx.core.DecisionSubmission
import dev.oldwinter.lingerx.core.DecisionVerb
import dev.oldwinter.lingerx.core.JuryRunnerController
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.MailCanvasController
import dev.oldwinter.lingerx.core.MailCanvasDetector
import dev.oldwinter.lingerx.core.MessageAttachmentDto
import dev.oldwinter.lingerx.core.MessageDto
import dev.oldwinter.lingerx.core.MessageReactionDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomAgentContextTelemetryDto
import dev.oldwinter.lingerx.core.RoomContextTelemetryResponseDto
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomParticipation
import dev.oldwinter.lingerx.core.SkillManifestDto
import dev.oldwinter.lingerx.core.SkillPickerLogic
import dev.oldwinter.lingerx.core.TelemetryPreviewFixtures
import dev.oldwinter.lingerx.core.isComposerSendEnabled
import dev.oldwinter.lingerx.core.parseJurySlashTopic
import dev.oldwinter.lingerx.core.runCoreGateway
import dev.oldwinter.lingerx.core.sanitizeCliActionSingleLine
import dev.oldwinter.lingerx.ui.components.ComposerUploadChipRow
import dev.oldwinter.lingerx.ui.components.ContextRingComposerPill
import dev.oldwinter.lingerx.ui.components.DecisionCardView
import dev.oldwinter.lingerx.ui.components.HtmlFragmentPreviewSheet
import dev.oldwinter.lingerx.ui.components.HtmlPreviewTarget
import dev.oldwinter.lingerx.ui.components.InlineSkillSuggestionStrip
import dev.oldwinter.lingerx.ui.components.JuryRunnerSheet
import dev.oldwinter.lingerx.ui.components.JurySlashQuickBar
import dev.oldwinter.lingerx.ui.components.MailCanvasReviewSheet
import dev.oldwinter.lingerx.ui.components.MessageAttachments
import dev.oldwinter.lingerx.ui.components.MessageDecisionSurfaces
import dev.oldwinter.lingerx.ui.components.RoomContextBreakdownContent
import dev.oldwinter.lingerx.ui.components.SkillPickerSheet
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownAvatars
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
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.components.rememberComposerAttachmentPickers
import dev.oldwinter.lingerx.ui.theme.BotBubblePalette
import dev.oldwinter.lingerx.ui.theme.BotBubbleTheme
import dev.oldwinter.lingerx.ui.theme.TownAdaptiveLayout
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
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
 * Flush chat canvas (#FFFFFF / #161614), grouped consecutive same-author messages with
 * 32dp .webp avatars, borderless uniform 12dp peer bubbles, warm ink own bubbles with
 * @mention tint and long-press copy, collapsible inline approval row with localized outcome
 * badges and 44dp action targets, Room Options and Attach/Reference bottom sheets, and
 * Desktop minimal floating composer with AnimatedContent voice/send transition.
 */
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
    rooms: List<RoomListItemDto> = emptyList(),
    currentActorId: String = "",
    parentRoomId: String? = null,
    parentRoomName: String? = null,
    onOpenThread: (threadRoomId: String) -> Unit = {},
    onOpenParentRoom: (parentRoomId: String) -> Unit = {},
    onSendMessageWithUploads: ((text: String, uploadIds: List<String>) -> Unit)? = null,
    onSubmitDecision: ((decisionId: String, submission: DecisionSubmission, onDone: (Boolean, String?) -> Unit) -> Unit)? = null,
    nativeCoreActive: Boolean = false,
    skillManifests: List<SkillManifestDto> = emptyList(),
    focusMessageId: String? = null,
    onOpenInspector: () -> Unit = {},
    showBackButton: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current

    val fallbackActionsFlow = remember { MutableStateFlow(ChatActionsUiState()) }
    val chatActionsState by (chatActions?.uiState ?: fallbackActionsFlow).collectAsState()

    var draft by remember(detail.roomId) { mutableStateOf(detail.draft) }
    var showOptionsSheet by remember { mutableStateOf(false) }
    var showAttachSheet by remember { mutableStateOf(false) }
    var showSkillPicker by remember { mutableStateOf(false) }
    var skillPickerInitialQuery by remember { mutableStateOf("") }
    var showLeaveConfirm by remember { mutableStateOf(false) }
    var actionTargetMessage by remember(detail.roomId) { mutableStateOf<MessageDto?>(null) }
    var forwardTargetMessage by remember(detail.roomId) { mutableStateOf<MessageDto?>(null) }
    var htmlPreviewTarget by remember { mutableStateOf<HtmlPreviewTarget?>(null) }
    var showJurySheet by remember { mutableStateOf(false) }
    var contextTelemetryItems by remember(detail.roomId) { mutableStateOf<List<RoomAgentContextTelemetryDto>>(emptyList()) }
    var showContextSheet by remember(detail.roomId) { mutableStateOf(false) }
    val mailController = remember(nativeCoreActive) { MailCanvasController(coroutineScope, runCoreGateway(nativeCoreActive)) }
    val mailUi by mailController.state.collectAsState()
    val juryController = remember(nativeCoreActive) { JuryRunnerController(coroutineScope, runCoreGateway(nativeCoreActive)) }
    val juryUi by juryController.state.collectAsState()
    val listState = rememberLazyListState()

    val mailSentToast = stringResource(R.string.decisions_mail_sent_toast)
    val mailDeclinedToast = stringResource(R.string.decisions_mail_declined_toast)
    val juryPostedToast = stringResource(R.string.decisions_jury_posted_toast)

    val justNowLabel = stringResource(R.string.common_just_now)
    val copiedToast = stringResource(R.string.common_copied)
    val longPressHint = stringResource(R.string.chat_actions_long_press_hint)

    val activeRunSignature = remember(detail.runStatuses) {
        detail.runStatuses.joinToString("|") { "${it.runId}:${it.status}:${it.eventOrdinal}" }
    }
    LaunchedEffect(detail.roomId, detail.room?.sideChatOfRoomId, detail.messages.size, activeRunSignature, nativeCoreActive) {
        if (detail.roomId.isBlank()) {
            contextTelemetryItems = emptyList()
            return@LaunchedEffect
        }
        if (!nativeCoreActive) {
            contextTelemetryItems = TelemetryPreviewFixtures.roomContextItems()
            return@LaunchedEffect
        }
        val parentSideChatRoomId = detail.room?.sideChatOfRoomId?.trim().orEmpty()
        val payload = buildJsonObject {
            if (parentSideChatRoomId.isNotEmpty()) {
                put("room_id", parentSideChatRoomId)
                put("side_chat_id", detail.roomId)
            } else {
                put("room_id", detail.roomId)
            }
        }
        val fetched = withContext(Dispatchers.IO) {
            val resp = CoreBridge.dispatch("rooms.contextTelemetry", payload)
            if (resp.ok && resp.data != null) {
                runCatching {
                    CoreBridgeJson.decodeFromJsonElement<RoomContextTelemetryResponseDto>(resp.data)
                }.getOrNull()
            } else {
                null
            }
        }
        if (fetched != null) {
            contextTelemetryItems = if (fetched.supported) fetched.items else emptyList()
        }
    }
    val composerContextGauge = remember(contextTelemetryItems) {
        ContextGaugeMapper.selectPrimaryAgent(contextTelemetryItems)?.let { ContextGaugeMapper.fromAgent(it) }
    }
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
    val rejoinedToastFmt = stringResource(R.string.participation_rejoined_toast)
    val undoLabel = stringResource(R.string.common_undo)
    val pinNotLoadedToast = stringResource(R.string.room_admin_pins_not_loaded_toast)
    var consumedFocusId by remember(detail.roomId) { mutableStateOf<String?>(null) }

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
    var hasInitialScrolled by remember(detail.roomId) { mutableStateOf(false) }
    var lastSeenMessageCount by remember(detail.roomId) { mutableIntStateOf(0) }
    var lastMessageId by remember(detail.roomId) { mutableStateOf<String?>(null) }
    var forceScrollOnNextMessage by remember(detail.roomId) { mutableStateOf(false) }
    var unseenBelowCount by remember(detail.roomId) { mutableIntStateOf(0) }

    LaunchedEffect(isNearBottom) {
        if (isNearBottom) {
            unseenBelowCount = 0
        }
    }

    LaunchedEffect(detail.roomId, detail.messages.size, detail.messages.lastOrNull()?.id, focusMessageId) {
        val newestId = detail.messages.lastOrNull()?.id
        val pendingFocus = focusMessageId?.takeIf { it.isNotBlank() && it != consumedFocusId }
        if (pendingFocus != null) {
            val targetIdx = detail.messages.indexOfFirst { it.id == pendingFocus }
            if (targetIdx >= 0) {
                consumedFocusId = pendingFocus
                hasInitialScrolled = true
                lastSeenMessageCount = detail.messages.size
                lastMessageId = newestId
                unseenBelowCount = 0
                listState.animateScrollToItem(targetIdx)
                return@LaunchedEffect
            } else if (detail.messages.isNotEmpty()) {
                consumedFocusId = pendingFocus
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
            listState.animateScrollToItem(detail.messages.lastIndex)
        } else if (hasNewTail) {
            if (isNearBottom) {
                unseenBelowCount = 0
                listState.animateScrollToItem(detail.messages.lastIndex)
            } else {
                unseenBelowCount += delta.coerceAtLeast(1)
            }
        }
        lastSeenMessageCount = detail.messages.size
        lastMessageId = newestId
    }

    val room = detail.room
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

    val memberCount = remember(room) {
        when {
            room == null -> 1
            room.memberPreview.isNotEmpty() -> room.memberPreview.size
            room.directPeer != null -> 2
            else -> 1
        }
    }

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

    fun sendCurrentDraft() {
        val toSend = draft.trim()
        if (!isComposerSendEnabled(toSend, roomUploads)) return
        val uploadIds = chatActions?.takeReadyUploadIds(detail.roomId).orEmpty()
        if (toSend.isEmpty() && uploadIds.isEmpty()) return
        draft = ""
        forceScrollOnNextMessage = true
        unseenBelowCount = 0
        if (detail.messages.isNotEmpty()) {
            coroutineScope.launch {
                listState.animateScrollToItem(detail.messages.lastIndex)
            }
        }
        if (onSendMessageWithUploads != null) {
            onSendMessageWithUploads(toSend, uploadIds)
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

    val chatHeaderAndStream: @Composable (Modifier) -> Unit = { containerMod ->
        Column(modifier = containerMod.fillMaxWidth()) {
            // Flush Desktop-style header
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(
                        start = if (showBackButton) 4.dp else 14.dp,
                        end = 6.dp,
                        top = 4.dp,
                        bottom = 6.dp,
                    ),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (showBackButton) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_back,
                        contentDescription = stringResource(R.string.chat_back_a11y),
                        onClick = {
                            haptics?.tick()
                            onBack()
                        },
                    )
                }
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(RoundedCornerShape(10.dp))
                        .clickable(role = Role.Button) {
                            haptics?.tick()
                            onOpenInspector()
                        }
                        .padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (room != null) {
                        TownRoomAvatar(
                            room = room,
                            actorAvatars = detail.actorAvatars,
                            size = 30.dp,
                            cutoutColor = colors.canvasChat,
                        )
                        Spacer(Modifier.width(10.dp))
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = if (isThreadView && room == null) {
                                stringResource(R.string.chat_actions_thread_title)
                            } else {
                                room?.name ?: detail.roomId
                            },
                            style = TownTheme.typography.subScreenTitle,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = stringResource(R.string.chat_members_count, memberCount),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                            maxLines = 1,
                        )
                    }
                }
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_waveform,
                    contentDescription = stringResource(R.string.chat_voice_a11y),
                    onClick = {
                        haptics?.tick()
                        onStartVoice()
                    },
                )
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_more_horiz,
                    contentDescription = stringResource(R.string.chat_more_a11y),
                    onClick = {
                        haptics?.tick()
                        showOptionsSheet = true
                    },
                )
            }
            TownHairline(color = colors.borderHairline)
            if (isThreadView && !effectiveParentId.isNullOrBlank() && !resolvedParentName.isNullOrBlank()) {
                ThreadParentBanner(
                    parentRoomName = resolvedParentName,
                    onOpenParentRoom = { onOpenParentRoom(effectiveParentId) },
                )
            }
            RunWatchChatBanner(runs = detail.runStatuses, onOpenRunWatch = onOpenRunWatch)

            // Message stream or quiet empty-room state (proportionally bounded for foldables)
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
            ) {
                val effectiveStreamWidth = maxWidth.coerceAtMost(adaptive.readableMaxWidth)
                val bubbleMaxWidth = TownAdaptiveLayout.chatBubbleMaxWidth(effectiveStreamWidth)
                val streamHorizontalPadding = if (maxWidth >= 600.dp) 22.dp else 16.dp

                if (detail.messages.isEmpty()) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 32.dp, vertical = 24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.chat_empty_room),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                            textAlign = TextAlign.Center,
                        )
                    }
                } else {
                    TownReadableContainer(
                        maxWidth = adaptive.readableMaxWidth,
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(horizontal = streamHorizontalPadding, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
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

                                if (showTimeDivider && msg.createdAt.isNotBlank()) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(top = if (index == 0) 0.dp else 6.dp, bottom = 6.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            text = formatCompactTimestamp(msg.createdAt, justNowLabel = justNowLabel),
                                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                            color = colors.inkSubtle,
                                        )
                                    }
                                }

                                val isOwn = msg.author.kind.equals("human", ignoreCase = true)
                                when {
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
                                                        if (ok) {
                                                            val toast = if (submission.decision == DecisionVerb.DENY || submission.decision == DecisionVerb.SKIPPED) {
                                                                skippedToast
                                                            } else {
                                                                approvedToast
                                                            }
                                                            onShowToast(toast, null, null)
                                                        }
                                                    }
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
                                        val targetBotId = remember(detail.room?.directPeer, msg.segments) {
                                            BotBubbleTheme.resolveTargetBotActorId(
                                                directPeer = detail.room?.directPeer,
                                                segments = msg.segments,
                                            )
                                        }
                                        val targetBotHex = remember(targetBotId, detail.actorAvatars) {
                                            targetBotId?.let { botId ->
                                                val resolved = detail.actorAvatars[botId]
                                                resolved?.bgHex?.takeIf { it.isNotBlank() }
                                                    ?: TownAvatars.resolveEntry(null, botId).first.let { entry ->
                                                        val argb = entry.defaultBg
                                                        String.format(
                                                            java.util.Locale.ROOT,
                                                            "#%02X%02X%02X",
                                                            (argb.red * 255f).toInt(),
                                                            (argb.green * 255f).toInt(),
                                                            (argb.blue * 255f).toInt(),
                                                        )
                                                    }
                                            }
                                        }
                                        val botBubblePalette = remember(targetBotHex, colors.isDark) {
                                            BotBubbleTheme.computePalette(targetBotHex, colors.isDark)
                                        }
                                        OwnMessageBubble(
                                            message = msg,
                                            botPalette = botBubblePalette,
                                            bubbleMaxWidth = bubbleMaxWidth,
                                            reactions = chatActionsState.effectiveReactions(msg),
                                            isThreadView = isThreadView,
                                            currentActorId = currentActorId,
                                            showTimestamp = showOwnTimestamp,
                                            justNowLabel = justNowLabel,
                                            longPressHint = longPressHint,
                                            onLongPress = {
                                                haptics?.confirm()
                                                actionTargetMessage = msg
                                            },
                                            onToggleReaction = { reactionId ->
                                                chatActions?.toggleReaction(
                                                    roomId = detail.roomId,
                                                    message = msg,
                                                    reactionId = reactionId,
                                                    currentActorId = currentActorId,
                                                    onError = { err -> onShowToast(err.ifBlank { actionFailedToast }, null, null) },
                                                )
                                            },
                                            onOpenThread = onOpenThread,
                                            onShareAttachment = { att -> shareAttachment(att) },
                                            sharingAttachmentIds = chatActionsState.sharingAttachmentIds,
                                            onOpenMailCanvas = { mailController.open(it) },
                                            onOpenHtmlPreview = { htmlPreviewTarget = it },
                                        )
                                    }

                                    else -> {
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
                                                actionTargetMessage = msg
                                            },
                                            onToggleReaction = { reactionId ->
                                                chatActions?.toggleReaction(
                                                    roomId = detail.roomId,
                                                    message = msg,
                                                    reactionId = reactionId,
                                                    currentActorId = currentActorId,
                                                    onError = { err -> onShowToast(err.ifBlank { actionFailedToast }, null, null) },
                                                )
                                            },
                                            onOpenThread = onOpenThread,
                                            onShareAttachment = { att -> shareAttachment(att) },
                                            sharingAttachmentIds = chatActionsState.sharingAttachmentIds,
                                            onOpenMailCanvas = { mailController.open(it) },
                                            onOpenHtmlPreview = { htmlPreviewTarget = it },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    androidx.compose.animation.AnimatedVisibility(
                        visible = !isNearBottom && detail.messages.isNotEmpty(),
                        enter = fadeIn(tween(150)) + scaleIn(initialScale = 0.90f, animationSpec = tween(150)),
                        exit = fadeOut(tween(120)) + scaleOut(targetScale = 0.90f, animationSpec = tween(120)),
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .padding(bottom = 10.dp),
                    ) {
                        val pillShape = TownTheme.shapes.pill
                        Box(
                            modifier = Modifier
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
                                            listState.animateScrollToItem(detail.messages.lastIndex)
                                        }
                                    }
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Row(
                                modifier = Modifier
                                    .height(34.dp)
                                    .shadow(
                                        elevation = if (colors.isDark) 6.dp else 3.dp,
                                        shape = pillShape,
                                        ambientColor = colors.ink.copy(alpha = 0.08f),
                                        spotColor = colors.ink.copy(alpha = 0.08f),
                                    )
                                    .clip(pillShape)
                                    .background(colors.surface)
                                    .border(0.75.dp, colors.borderHairline, pillShape)
                                    .padding(horizontal = if (unseenBelowCount > 0) 12.dp else 10.dp),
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
            Column(modifier = Modifier.fillMaxWidth()) {
                when {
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
                                onShowToast(rejoinedToastFmt.format(room.name), null, null)
                            },
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        )
                    }
                }

                // Pending photo/file upload chips directly above the floating composer
                ComposerUploadChipRow(
                    uploads = roomUploads,
                    onCancelOrRemove = { localId -> chatActions?.cancelOrRemoveUpload(detail.roomId, localId) },
                    onRetry = { localId -> chatActions?.retryUpload(detail.roomId, localId) },
                )

                val (isJurySlash, jurySlashTopic) = remember(draft) { parseJurySlashTopic(draft) }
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

                // Desktop-minimal floating composer (16dp radius, single animated voice/send circle)
                DesktopMinimalComposer(
                    draft = draft,
                    canSend = canSendNow,
                    returnKeySends = returnKeySends,
                    onDraftChange = {
                        draft = it
                        onDraftChange(it)
                    },
                    onOpenAttach = { showAttachSheet = true },
                    onStartVoice = onStartVoice,
                    onSend = { sendCurrentDraft() },
                    contextGauge = composerContextGauge,
                    onOpenContextSheet = { showContextSheet = true },
                    modifier = Modifier
                        .fillMaxWidth()
                        .navigationBarsPadding()
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                )
            }
        }
    }

    val tabletopTop = adaptive.tabletopTopHeight
    if (adaptive.isTabletop && tabletopTop != null && !adaptive.supportsTwoPane) {
        TownTabletopLayout(
            topHalfHeight = tabletopTop,
            hingeGap = adaptive.tabletopHingeGap,
            seamColor = colors.canvas,
            modifier = modifier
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
            modifier = modifier
                .fillMaxSize()
                .background(colors.canvasChat)
                .imePadding(),
        ) {
            chatHeaderAndStream(Modifier.weight(1f))
            composerDeck()
        }
    }

    if (showContextSheet && contextTelemetryItems.isNotEmpty()) {
        TownModalSheet(
            onDismissRequest = { showContextSheet = false },
            title = stringResource(R.string.telemetry_context_sheet_title),
            subtitle = room?.name?.takeIf { it.isNotBlank() },
            scrollable = true,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                RoomContextBreakdownContent(items = contextTelemetryItems)
                TownSecondaryButton(
                    label = stringResource(R.string.telemetry_context_open_inspector),
                    onClick = {
                        showContextSheet = false
                        onOpenInspector()
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    if (showOptionsSheet) {
        RoomOptionsSheet(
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
                val nextPinned = !(room?.isPinned == true)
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
                if (room?.isLeft == true) {
                    onSetParticipation(RoomParticipation.JOINED)
                    onShowToast(rejoinedToastFmt.format(room.name), null, null)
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

    if (showAttachSheet) {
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
            onOpenJury = {
                showAttachSheet = false
                juryController.open("")
                showJurySheet = true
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

    actionTargetMessage?.let { target ->
        val pinned = chatActionsState.isPinned(detail.roomId, target.id)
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

    if (showJurySheet) {
        JuryRunnerSheet(
            uiState = juryUi,
            nativeCoreActive = nativeCoreActive,
            onTopicChange = { juryController.setTopic(it) },
            onContextChange = { juryController.setContextNote(it) },
            onHybridChange = { juryController.setHybridMode(it) },
            onTogglePreset = { juryController.togglePreset(it) },
            onRunDebate = { reqErr, longErr, minErr -> juryController.runDebate(reqErr, longErr, minErr) },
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
    ) {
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
    onOpenJury: () -> Unit,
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
            QuickInsertChip(
                label = stringResource(R.string.decisions_jury_chip_btn),
                isCode = true,
                onClick = {
                    haptics?.tick()
                    onOpenJury()
                },
            )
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
    botPalette: BotBubblePalette?,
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
    onShareAttachment: (MessageAttachmentDto) -> Unit,
    sharingAttachmentIds: Set<String>,
    onOpenMailCanvas: (String) -> Unit,
    onOpenHtmlPreview: (HtmlPreviewTarget) -> Unit,
) {
    val colors = TownTheme.colors
    val mentions = remember(message.segments) { messageMentions(message) }
    val bubbleBg = botPalette?.background ?: colors.bubbleOwn
    val bubbleInk = botPalette?.ink ?: colors.bubbleOwnInk
    val bubbleBorder = botPalette?.borderColor

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.End,
    ) {
        Column(
            horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box(
                modifier = Modifier
                    .widthIn(max = bubbleMaxWidth)
                    .clip(TownTheme.shapes.bubble) // Uniform 12dp radius per DESIGN.md 8.1
                    .background(bubbleBg)
                    .then(
                        if (bubbleBorder != null) {
                            Modifier.border(0.75.dp, bubbleBorder, TownTheme.shapes.bubble)
                        } else {
                            Modifier
                        },
                    )
                    .combinedClickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                        onLongClickLabel = longPressHint,
                        onLongClick = onLongPress,
                    )
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                MessageBody(
                    message = message,
                    markdownStyle = TownMarkdownDefaults.own(
                        bubbleBg = botPalette?.background,
                        bubbleInk = botPalette?.ink,
                        isLightSurface = botPalette?.isLightSurface,
                    ),
                    mentions = mentions,
                    attachmentTile = bubbleInk.copy(alpha = 0.12f),
                    onShareAttachment = onShareAttachment,
                    sharingAttachmentIds = sharingAttachmentIds,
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
                    color = colors.inkSubtle,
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
    onShareAttachment: (MessageAttachmentDto) -> Unit,
    sharingAttachmentIds: Set<String>,
    onOpenMailCanvas: (String) -> Unit,
    onOpenHtmlPreview: (HtmlPreviewTarget) -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (groupedWithPrevious) {
            Spacer(Modifier.width(32.dp))
        } else {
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
                    Text(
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
                            color = colors.inkSubtle,
                        )
                    }
                }
            }

            // Borderless warm stone peer bubble (uniform 12dp radius) with long-press message actions
            Box(
                modifier = Modifier
                    .widthIn(max = bubbleMaxWidth)
                    .clip(TownTheme.shapes.bubble)
                    .background(colors.bubblePeer)
                    .combinedClickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                        onLongClickLabel = longPressHint,
                        onLongClick = onLongPress,
                    )
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                MessageBody(
                    message = message,
                    markdownStyle = TownMarkdownDefaults.peer(),
                    mentions = remember(message.segments) { messageMentions(message) },
                    attachmentTile = colors.muted,
                    onShareAttachment = onShareAttachment,
                    sharingAttachmentIds = sharingAttachmentIds,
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
    onShareAttachment: (MessageAttachmentDto) -> Unit,
    sharingAttachmentIds: Set<String>,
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
            MessageAttachments(
                attachments = regularAttachments,
                ink = markdownStyle.ink,
                muted = markdownStyle.muted,
                tileBackground = attachmentTile,
                onShareAttachment = onShareAttachment,
                sharingAttachmentIds = sharingAttachmentIds,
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
                    color = colors.inkSubtle,
                )
            }

            DecisionCardView(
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

@Composable
private fun DesktopMinimalComposer(
    draft: String,
    canSend: Boolean,
    returnKeySends: Boolean,
    onDraftChange: (String) -> Unit,
    onOpenAttach: () -> Unit,
    onStartVoice: () -> Unit,
    onSend: () -> Unit,
    modifier: Modifier = Modifier,
    contextGauge: ContextGaugePresentation? = null,
    onOpenContextSheet: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.composer

    Column(
        modifier = modifier
            .shadow(
                elevation = if (colors.isDark) 6.dp else 3.dp,
                shape = shape,
                ambientColor = colors.ink.copy(alpha = 0.08f),
                spotColor = colors.ink.copy(alpha = 0.08f),
            )
            .clip(shape)
            .background(colors.surface)
            .border(1.dp, colors.borderHairline, shape)
            .padding(start = 14.dp, end = 6.dp, top = 11.dp, bottom = 4.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(end = 8.dp),
        ) {
            if (draft.isEmpty()) {
                Text(
                    text = stringResource(R.string.chat_composer_placeholder),
                    style = TownTheme.typography.body,
                    color = colors.inkSubtle,
                )
            }
            BasicTextField(
                value = draft,
                onValueChange = onDraftChange,
                textStyle = TownTheme.typography.body.copy(color = colors.ink),
                cursorBrush = SolidColor(colors.ink),
                maxLines = 5,
                // Return sends only when the user opted in (prefs.composer_return_sends);
                // otherwise Return inserts a newline and the send button sends.
                keyboardOptions = KeyboardOptions(
                    imeAction = if (returnKeySends) ImeAction.Send else ImeAction.Default,
                ),
                keyboardActions = KeyboardActions(
                    onSend = {
                        if (canSend) {
                            haptics?.tick()
                            onSend()
                        }
                    },
                ),
                modifier = Modifier.fillMaxWidth(),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ComposerCircleButton(
                iconRes = R.drawable.ic_town_plus,
                contentDescription = stringResource(R.string.chat_attach_a11y),
                containerColor = colors.muted,
                tint = colors.ink,
                onClick = onOpenAttach,
            )

            Spacer(Modifier.weight(1f))

            if (contextGauge != null && onOpenContextSheet != null) {
                ContextRingComposerPill(
                    presentation = contextGauge,
                    onClick = onOpenContextSheet,
                )
            }

            // Single dark circular waveform smoothly morphing into solid-ink send arrow when drafting or attached.
            Box(
                modifier = Modifier
                    .size(TownTheme.spacing.touchTarget)
                    .clip(CircleShape)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        if (canSend) onSend() else onStartVoice()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(colors.ink),
                    contentAlignment = Alignment.Center,
                ) {
                    AnimatedContent(
                        targetState = canSend,
                        transitionSpec = {
                            (fadeIn(tween(130)) + scaleIn(initialScale = 0.82f, animationSpec = tween(130)))
                                .togetherWith(fadeOut(tween(100)) + scaleOut(targetScale = 0.82f, animationSpec = tween(100)))
                        },
                        label = "composer_primary_action",
                    ) { sending ->
                        TownIcon(
                            resId = if (sending) R.drawable.ic_town_send_up else R.drawable.ic_town_waveform,
                            contentDescription = stringResource(
                                if (sending) R.string.chat_send_a11y else R.string.chat_voice_a11y,
                            ),
                            size = 17.dp,
                            tint = colors.onPrimary,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ComposerCircleButton(
    @DrawableRes iconRes: Int,
    contentDescription: String,
    containerColor: Color,
    tint: Color,
    onClick: () -> Unit,
) {
    val haptics = TownTheme.haptics
    Box(
        modifier = Modifier
            .size(TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(containerColor),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = contentDescription,
                size = 17.dp,
                tint = tint,
            )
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
