package dev.oldwinter.lingerx.ui.screens

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorDto
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.DecisionKind
import dev.oldwinter.lingerx.core.MessageDto
import dev.oldwinter.lingerx.core.RemoteDocumentDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomAdminController
import dev.oldwinter.lingerx.core.RoomContextTelemetryListDto
import dev.oldwinter.lingerx.core.RoomHistoryShareDto
import dev.oldwinter.lingerx.core.RoomInspectDto
import dev.oldwinter.lingerx.core.RoomInspectorUiState
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomMemberDto
import dev.oldwinter.lingerx.core.RoomOrganizationEngine
import dev.oldwinter.lingerx.core.TeamMdDocumentDto
import dev.oldwinter.lingerx.core.decodeTyped
import dev.oldwinter.lingerx.core.sanitizeCliActionSingleLine
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.RoomContextBreakdownContent
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownRoomAvatar
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.decisionCardDisplayTitle
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private enum class InspectorTab(@param:StringRes val labelRes: Int) {
    SETTINGS(R.string.room_admin_tab_settings),
    MEMBERS(R.string.room_admin_tab_members),
    PINS_DOCS(R.string.room_admin_tab_pins_docs),
    CHARTER(R.string.room_admin_tab_charter_shares),
}

@Composable
fun RoomInspectorScreen(
    roomId: String,
    fallbackRoom: RoomListItemDto?,
    availableActors: List<ActorDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    currentActorId: String?,
    demoMode: Boolean,
    controller: RoomAdminController,
    onBack: () -> Unit,
    onJumpToMessage: (messageId: String) -> Unit,
    onShowToast: (message: String) -> Unit,
    modifier: Modifier = Modifier,
    onOpenDocument: (docId: String, title: String) -> Unit = { _, _ -> },
    onUnpinPin: ((messageId: String) -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val ui by controller.inspector.collectAsState()

    var selectedTab by remember(roomId) { mutableStateOf(InspectorTab.SETTINGS) }
    var removeMemberTarget by remember { mutableStateOf<RoomMemberDto?>(null) }
    var revokeShareTarget by remember { mutableStateOf<RoomHistoryShareDto?>(null) }

    LaunchedEffect(roomId) {
        controller.loadInspector(roomId)
    }

    val inspect = ui.inspect?.takeIf { it.roomId == roomId }
    val room = inspect?.room ?: fallbackRoom

    // Hoisted so switching between Inspector tabs preserves unsaved settings edits.
    var editName by remember(roomId) { mutableStateOf(room?.name.orEmpty()) }
    var editDesc by remember(roomId) { mutableStateOf(room?.description.orEmpty()) }
    var seededSettings by remember(roomId) { mutableStateOf(room != null) }
    var lastSyncedName by remember(roomId) { mutableStateOf(room?.name.orEmpty()) }
    var lastSyncedDesc by remember(roomId) { mutableStateOf(room?.description.orEmpty()) }
    LaunchedEffect(roomId, room?.name, room?.description) {
        val currentRoom = room ?: return@LaunchedEffect
        val remoteName = currentRoom.name
        val remoteDesc = currentRoom.description.orEmpty()
        if (!seededSettings) {
            editName = remoteName
            editDesc = remoteDesc
            lastSyncedName = remoteName
            lastSyncedDesc = remoteDesc
            seededSettings = true
        } else if (remoteName != lastSyncedName || remoteDesc != lastSyncedDesc) {
            if (editName == lastSyncedName) editName = remoteName
            if (editDesc == lastSyncedDesc) editDesc = remoteDesc
            lastSyncedName = remoteName
            lastSyncedDesc = remoteDesc
        }
    }
    val mergedAvatars = remember(actorAvatars, inspect?.actorAvatars) {
        actorAvatars + inspect?.actorAvatars.orEmpty()
    }
    val copiedToast = stringResource(R.string.common_copied)

    fun copyText(text: String) {
        if (text.isBlank()) return
        clipboard.setText(AnnotatedString(text))
        haptics?.confirm()
        onShowToast(copiedToast)
    }

    val tabs = listOf(
        TownTabItem(InspectorTab.SETTINGS.name, stringResource(InspectorTab.SETTINGS.labelRes)),
        TownTabItem(
            InspectorTab.MEMBERS.name,
            stringResource(InspectorTab.MEMBERS.labelRes),
            count = inspect?.members?.size?.takeIf { it > 0 },
        ),
        TownTabItem(
            InspectorTab.PINS_DOCS.name,
            stringResource(InspectorTab.PINS_DOCS.labelRes),
            count = inspect?.let { it.pins.size + it.documents.size }?.takeIf { it > 0 },
        ),
        TownTabItem(
            InspectorTab.CHARTER.name,
            stringResource(InspectorTab.CHARTER.labelRes),
            count = inspect?.shares?.count { !it.revoked }?.takeIf { it > 0 },
        ),
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas),
    ) {
        // Header bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.canvasFlush)
                .statusBarsPadding()
                .padding(start = 4.dp, end = 6.dp, top = 4.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.chat_back_a11y),
                onClick = {
                    haptics?.tick()
                    onBack()
                },
            )
            if (room != null) {
                TownRoomAvatar(
                    room = room,
                    actorAvatars = mergedAvatars,
                    size = 30.dp,
                    cutoutColor = colors.canvasFlush,
                )
                Spacer(Modifier.width(10.dp))
            }
            Column(modifier = Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = room?.name?.ifBlank { roomId } ?: stringResource(R.string.room_admin_inspector_title),
                        style = TownTheme.typography.subScreenTitle,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (room?.isArchived == true) {
                        TownBadge(label = stringResource(R.string.room_admin_archived_badge))
                    }
                }
                Text(
                    text = stringResource(R.string.room_admin_inspector_title),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                )
            }
            if (ui.loading) {
                Box(
                    modifier = Modifier.size(TownTheme.spacing.touchTarget),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.inkMuted,
                    )
                }
            } else {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.common_refresh),
                    onClick = {
                        haptics?.tick()
                        controller.loadInspector(roomId, preserveCreatedShare = true)
                    },
                )
            }
        }

        Box(modifier = Modifier.background(colors.canvasFlush)) {
            TownUnderlineTabs(
                tabs = tabs,
                selectedKey = selectedTab.name,
                onSelect = { key ->
                    selectedTab = InspectorTab.entries.firstOrNull { it.name == key } ?: InspectorTab.SETTINGS
                },
            )
        }

        TownReadableContainer(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .navigationBarsPadding(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(
                    horizontal = TownTheme.adaptive.pageHorizontalPadding,
                    vertical = 14.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
            if (!ui.error.isNullOrBlank()) {
                item(key = "inspector_error") {
                    InspectorErrorBanner(
                        message = ui.error.orEmpty(),
                        onRetry = { controller.loadInspector(roomId, preserveCreatedShare = true) },
                    )
                }
            }

            if (ui.loading && inspect == null) {
                item(key = "inspector_loading") {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 32.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.room_admin_inspector_loading),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    }
                }
            } else {
                when (selectedTab) {
                    InspectorTab.SETTINGS -> {
                        item(key = "settings_tab") {
                            SettingsTabContent(
                                room = room,
                                contextTelemetry = inspect?.contextTelemetry,
                                editName = editName,
                                editDesc = editDesc,
                                onEditNameChange = { editName = it },
                                onEditDescChange = { editDesc = it },
                                members = inspect?.members.orEmpty(),
                                roomError = inspect?.errors?.room.orEmpty(),
                                ui = ui,
                                currentActorId = currentActorId,
                                demoMode = demoMode,
                                onRetry = { controller.loadInspector(roomId, preserveCreatedShare = true) },
                                onSave = { name, desc -> controller.updateRoom(roomId, name, desc) },
                                onToggleArchive = { archived ->
                                    val label = room?.name?.ifBlank { roomId } ?: roomId
                                    controller.setRoomArchive(roomId, label, archived = archived)
                                },
                            )
                        }
                    }

                    InspectorTab.MEMBERS -> {
                        item(key = "members_tab") {
                            MembersTabContent(
                                members = inspect?.members.orEmpty(),
                                availableActors = availableActors,
                                actorAvatars = mergedAvatars,
                                membersError = inspect?.errors?.members.orEmpty(),
                                busyActorId = ui.memberBusyId,
                                onRetry = { controller.loadInspector(roomId, preserveCreatedShare = true) },
                                onAddMember = { actor ->
                                    controller.addMember(roomId, actor.id, actor.displayName)
                                },
                                onRequestRemove = { member -> removeMemberTarget = member },
                            )
                        }
                    }

                    InspectorTab.PINS_DOCS -> {
                        item(key = "pins_docs_tab") {
                            PinsAndDocsTabContent(
                                pins = inspect?.pins.orEmpty(),
                                pinsError = inspect?.errors?.pins.orEmpty(),
                                documents = inspect?.documents.orEmpty(),
                                docsError = inspect?.errors?.documents.orEmpty(),
                                onRetry = { controller.loadInspector(roomId, preserveCreatedShare = true) },
                                onCopyPin = { pin -> copyText(pin.rawMessage) },
                                onJumpPin = { pin -> onJumpToMessage(pin.id) },
                                onUnpinPin = onUnpinPin,
                                onClickDoc = { doc -> onOpenDocument(doc.id, doc.title) },
                            )
                        }
                    }

                    InspectorTab.CHARTER -> {
                        item(key = "charter_shares_tab") {
                            CharterAndSharesTabContent(
                                teamMd = inspect?.teamMd,
                                teamMdError = inspect?.errors?.teamMd.orEmpty(),
                                shares = inspect?.shares.orEmpty(),
                                sharesError = inspect?.errors?.shares.orEmpty(),
                                createdShareUrl = ui.createdShareUrl,
                                shareBusy = ui.shareBusy,
                                onRetry = { controller.loadInspector(roomId, preserveCreatedShare = true) },
                                onCreateShare = { controller.createShare(roomId) },
                                onCopyUrl = { url -> copyText(url) },
                                onDismissCreated = { controller.dismissCreatedShare() },
                                onRequestRevoke = { share -> revokeShareTarget = share },
                            )
                        }
                    }
                }
            }
            }
        }
    }

    removeMemberTarget?.let { target ->
        val name = target.actor.displayName.ifBlank { target.actor.id }
        InspectorConfirmSheet(
            title = stringResource(R.string.room_admin_members_remove_title, name),
            body = stringResource(R.string.room_admin_members_remove_body, name),
            confirmLabel = stringResource(R.string.room_admin_members_remove_confirm),
            onDismiss = { removeMemberTarget = null },
            onConfirm = {
                removeMemberTarget = null
                controller.removeMember(roomId, target.actor.id)
            },
        )
    }

    revokeShareTarget?.let { target ->
        val label = target.roomName.ifBlank { target.id }
        InspectorConfirmSheet(
            title = stringResource(R.string.room_admin_shares_revoke_title),
            body = stringResource(R.string.room_admin_shares_revoke_body, label),
            confirmLabel = stringResource(R.string.room_admin_shares_revoke_confirm),
            onDismiss = { revokeShareTarget = null },
            onConfirm = {
                revokeShareTarget = null
                controller.revokeShare(roomId, target.id)
            },
        )
    }
}

@Composable
private fun SettingsTabContent(
    room: RoomListItemDto?,
    contextTelemetry: RoomContextTelemetryListDto?,
    editName: String,
    editDesc: String,
    onEditNameChange: (String) -> Unit,
    onEditDescChange: (String) -> Unit,
    members: List<RoomMemberDto>,
    roomError: String,
    ui: RoomInspectorUiState,
    currentActorId: String?,
    demoMode: Boolean,
    onRetry: () -> Unit,
    onSave: (name: String, description: String) -> Unit,
    onToggleArchive: (archived: Boolean) -> Unit,
) {
    val colors = TownTheme.colors
    val isArchived = room?.isArchived == true
    val canArchive = remember(currentActorId, demoMode, room, members) {
        RoomOrganizationEngine.canManageRoomArchive(currentActorId, demoMode, room, members)
    }
    val hasChanges = editName.trim() != room?.name.orEmpty().trim() ||
        editDesc.trim() != room?.description.orEmpty().trim()

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (roomError.isNotBlank()) {
            InspectorErrorBanner(message = roomError, onRetry = onRetry)
        }

        val contextItems = contextTelemetry?.items.orEmpty()
        if (contextItems.isNotEmpty()) {
            InspectorSectionCard(title = stringResource(R.string.telemetry_context_card_title)) {
                RoomContextBreakdownContent(items = contextItems)
            }
        }

        InspectorSectionCard(title = stringResource(R.string.room_admin_settings_section)) {
            TownTextField(
                value = editName,
                onValueChange = onEditNameChange,
                label = stringResource(R.string.room_admin_settings_name_label),
                placeholder = stringResource(R.string.room_admin_settings_name_placeholder),
                singleLine = true,
                enabled = !ui.savingSettings && !isArchived,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            )
            TownTextField(
                value = editDesc,
                onValueChange = onEditDescChange,
                label = stringResource(R.string.room_admin_settings_topic_label),
                placeholder = stringResource(R.string.room_admin_settings_topic_placeholder),
                singleLine = false,
                maxLines = 4,
                enabled = !ui.savingSettings && !isArchived,
            )
            TownPrimaryButton(
                label = stringResource(R.string.room_admin_settings_save),
                enabled = !isArchived && editName.isNotBlank() && hasChanges,
                loading = ui.savingSettings,
                onClick = { onSave(editName, editDesc) },
                modifier = Modifier.fillMaxWidth(),
            )
        }

        if (canArchive) {
            InspectorSectionCard(title = stringResource(R.string.room_admin_settings_lifecycle_section)) {
                Text(
                    text = stringResource(
                        if (isArchived) {
                            R.string.room_admin_settings_archived_hint
                        } else {
                            R.string.room_admin_settings_archive_hint
                        },
                    ),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
                if (isArchived) {
                    TownPrimaryButton(
                        label = stringResource(R.string.room_admin_restore_action),
                        loading = ui.archiveBusy,
                        leadingIconRes = R.drawable.ic_town_refresh,
                        onClick = { onToggleArchive(false) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    TownSecondaryButton(
                        label = stringResource(R.string.room_admin_archive_action),
                        loading = ui.archiveBusy,
                        leadingIconRes = R.drawable.ic_town_archive,
                        onClick = { onToggleArchive(true) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }
}

@Composable
private fun MembersTabContent(
    members: List<RoomMemberDto>,
    availableActors: List<ActorDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    membersError: String,
    busyActorId: String?,
    onRetry: () -> Unit,
    onAddMember: (ActorDto) -> Unit,
    onRequestRemove: (RoomMemberDto) -> Unit,
) {
    val colors = TownTheme.colors
    var candidateQuery by remember { mutableStateOf("") }

    val memberIds = remember(members) { members.map { it.actor.id }.toSet() }
    val allCandidates = remember(availableActors, memberIds) {
        availableActors
            .distinctBy { it.id }
            .filter { it.id.isNotBlank() && !memberIds.contains(it.id) }
            .sortedBy { it.displayName.lowercase() }
    }
    val filteredCandidates = remember(allCandidates, candidateQuery) {
        val needle = candidateQuery.trim().lowercase()
        if (needle.isEmpty()) {
            allCandidates
        } else {
            allCandidates.filter {
                it.displayName.lowercase().contains(needle) || it.kind.lowercase().contains(needle)
            }
        }
    }

    val humanKind = stringResource(R.string.room_admin_kind_human)
    val agentKind = stringResource(R.string.room_admin_kind_agent)
    val ownerRole = stringResource(R.string.room_admin_role_owner)
    val memberRole = stringResource(R.string.room_admin_role_member)

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (membersError.isNotBlank()) {
            InspectorErrorBanner(message = membersError, onRetry = onRetry)
        }

        InspectorSectionCard(title = stringResource(R.string.room_admin_members_title, members.size)) {
            if (members.isEmpty()) {
                Text(
                    text = stringResource(R.string.room_admin_members_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                members.forEachIndexed { idx, member ->
                    if (idx > 0) TownHairline(color = colors.dividerInset)
                    val kindLabel = if (member.actor.kind.equals("human", ignoreCase = true)) humanKind else agentKind
                    val roleLabel = if (member.isOwner) ownerRole else memberRole
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        TownActorAvatar(
                            actor = member.actor,
                            actorAvatars = actorAvatars,
                            size = 34.dp,
                            cutoutColor = colors.surface,
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = member.actor.displayName.ifBlank { member.actor.id },
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = "$kindLabel · $roleLabel",
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                                maxLines = 1,
                            )
                        }
                        if (!member.isOwner) {
                            CompactPillButton(
                                label = stringResource(R.string.room_admin_members_remove_btn),
                                destructive = true,
                                enabled = busyActorId == null,
                                loading = busyActorId == member.actor.id,
                                onClick = { onRequestRemove(member) },
                            )
                        }
                    }
                }
            }
        }

        if (allCandidates.isNotEmpty()) {
            InspectorSectionCard(title = stringResource(R.string.room_admin_members_add_title)) {
                if (allCandidates.size > 5) {
                    TownTextField(
                        value = candidateQuery,
                        onValueChange = { candidateQuery = it },
                        placeholder = stringResource(R.string.room_admin_members_add_search),
                        leadingIconRes = R.drawable.ic_town_search,
                        singleLine = true,
                    )
                }
                if (filteredCandidates.isEmpty()) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_search,
                        title = stringResource(R.string.room_admin_members_search_empty),
                        actionLabel = if (candidateQuery.isNotBlank()) stringResource(R.string.common_clear) else null,
                        onAction = if (candidateQuery.isNotBlank()) ({ candidateQuery = "" }) else null,
                    )
                }
                filteredCandidates.forEachIndexed { idx, actor ->
                    if (idx > 0) TownHairline(color = colors.dividerInset)
                    val kindLabel = if (actor.kind.equals("human", ignoreCase = true)) humanKind else agentKind
                    val actorRef = ActorRefDto(
                        id = actor.id,
                        tenantId = actor.tenantId,
                        kind = actor.kind,
                        displayName = actor.displayName,
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        TownActorAvatar(
                            actor = actorRef,
                            actorAvatars = actorAvatars,
                            size = 32.dp,
                            cutoutColor = colors.surface,
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = actor.displayName.ifBlank { actor.id },
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = kindLabel,
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                                maxLines = 1,
                            )
                        }
                        CompactPillButton(
                            label = stringResource(R.string.room_admin_members_add_btn),
                            destructive = false,
                            enabled = busyActorId == null,
                            loading = busyActorId == actor.id,
                            onClick = { onAddMember(actor) },
                        )
                    }
                }
            }
        }
    }
}

internal fun isCliActionPinnedMessage(pin: MessageDto): Boolean {
    val wireKind = pin.card?.kind?.takeIf { it.isNotBlank() } ?: pin.cardKind.orEmpty()
    return DecisionKind.fromWire(wireKind) == DecisionKind.CLI_ACTION_CONFIRMATION
}

internal fun resolvePinnedMessageAuthorLabel(pin: MessageDto): String {
    if (isCliActionPinnedMessage(pin)) {
        val display = sanitizeCliActionSingleLine(pin.author.displayName, 80)
        if (display.isNotEmpty()) return display
        return sanitizeCliActionSingleLine(pin.author.id, 80)
    }
    return pin.author.displayName.trim().ifEmpty { pin.author.id.trim() }
}

internal fun resolvePinnedMessageBodyOrNull(pin: MessageDto): String? {
    if (isCliActionPinnedMessage(pin)) return null
    return pin.rawMessage.ifBlank { pin.cardTitle.orEmpty() }
}

@Composable
private fun PinsAndDocsTabContent(
    pins: List<MessageDto>,
    pinsError: String,
    documents: List<RemoteDocumentDto>,
    docsError: String,
    onRetry: () -> Unit,
    onCopyPin: (MessageDto) -> Unit,
    onJumpPin: (MessageDto) -> Unit,
    onUnpinPin: ((messageId: String) -> Unit)?,
    onClickDoc: (RemoteDocumentDto) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val justNowLabel = stringResource(R.string.common_just_now)

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (pinsError.isNotBlank()) {
            InspectorErrorBanner(message = pinsError, onRetry = onRetry)
        }

        InspectorSectionCard(title = stringResource(R.string.room_admin_pins_title, pins.size)) {
            if (pins.isEmpty()) {
                Text(
                    text = stringResource(R.string.room_admin_pins_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                pins.forEachIndexed { idx, pin ->
                    if (idx > 0) TownHairline(color = colors.dividerInset)
                    val isCliPin = remember(pin.card, pin.cardKind) { isCliActionPinnedMessage(pin) }
                    val authorLabel = remember(pin.author, isCliPin) { resolvePinnedMessageAuthorLabel(pin) }
                    val pinBodyText = if (isCliPin) {
                        val cliCard = pin.card
                        if (cliCard != null) {
                            val decodedPin = remember(cliCard) { cliCard.decodeTyped() }
                            decisionCardDisplayTitle(decodedPin)
                        } else {
                            stringResource(R.string.decisions_cli_fallback_title_empty)
                        }
                    } else {
                        resolvePinnedMessageBodyOrNull(pin).orEmpty()
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                onJumpPin(pin)
                            }
                            .padding(vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            if (authorLabel.isNotEmpty() || pin.createdAt.isNotBlank()) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    if (authorLabel.isNotEmpty()) {
                                        Text(
                                            text = authorLabel,
                                            style = TownTheme.typography.badge,
                                            color = colors.inkSecondary,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                    }
                                    if (pin.createdAt.isNotBlank()) {
                                        Text(
                                            text = formatCompactTimestamp(pin.createdAt, justNowLabel = justNowLabel),
                                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                            color = colors.inkSubtle,
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                            Text(
                                text = pinBodyText,
                                style = TownTheme.typography.body.copy(fontSize = 13.5.sp),
                                color = colors.ink,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (!isCliPin && pin.rawMessage.isNotBlank()) {
                            TownCompactIconButton(
                                iconRes = R.drawable.ic_town_copy,
                                contentDescription = stringResource(R.string.room_admin_pins_copy_a11y),
                                iconSize = 16.dp,
                                tint = colors.inkMuted,
                                onClick = { onCopyPin(pin) },
                            )
                        }
                        if (onUnpinPin != null) {
                            CompactPillButton(
                                label = stringResource(R.string.room_admin_pins_unpin),
                                destructive = true,
                                enabled = true,
                                loading = false,
                                onClick = { onUnpinPin(pin.id) },
                            )
                        } else {
                            TownIcon(
                                resId = R.drawable.ic_town_chevron_right,
                                contentDescription = stringResource(R.string.room_admin_pins_jump),
                                size = 15.dp,
                                tint = colors.inkSubtle,
                            )
                        }
                    }
                }
            }
        }

        if (docsError.isNotBlank()) {
            InspectorErrorBanner(message = docsError, onRetry = onRetry)
        }

        InspectorSectionCard(title = stringResource(R.string.room_admin_docs_title, documents.size)) {
            if (documents.isEmpty()) {
                Text(
                    text = stringResource(R.string.room_admin_docs_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                documents.forEachIndexed { idx, doc ->
                    if (idx > 0) TownHairline(color = colors.dividerInset)
                    val format = doc.format.ifBlank { doc.representationFormat }.ifBlank { "doc" }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                onClickDoc(doc)
                            }
                            .padding(vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = doc.title.ifBlank { doc.id },
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (doc.updatedAt.isNotBlank()) {
                                Text(
                                    text = formatCompactTimestamp(doc.updatedAt, justNowLabel = justNowLabel),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkSubtle,
                                    maxLines = 1,
                                )
                            }
                        }
                        TownBadge(label = format)
                        TownIcon(
                            resId = R.drawable.ic_town_chevron_right,
                            contentDescription = null,
                            size = 15.dp,
                            tint = colors.inkSubtle,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CharterAndSharesTabContent(
    teamMd: TeamMdDocumentDto?,
    teamMdError: String,
    shares: List<RoomHistoryShareDto>,
    sharesError: String,
    createdShareUrl: String?,
    shareBusy: Boolean,
    onRetry: () -> Unit,
    onCreateShare: () -> Unit,
    onCopyUrl: (String) -> Unit,
    onDismissCreated: () -> Unit,
    onRequestRevoke: (RoomHistoryShareDto) -> Unit,
) {
    val colors = TownTheme.colors
    val charterStyle = TownMarkdownDefaults.peer().copy(surface = colors.surface)

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (!createdShareUrl.isNullOrBlank()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(TownTheme.shapes.card)
                    .background(colors.successSoft)
                    .border(0.75.dp, colors.ok.copy(alpha = 0.28f), TownTheme.shapes.card)
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = stringResource(R.string.room_admin_shares_created_title),
                        style = TownTheme.typography.cardTitle.copy(fontSize = 14.sp),
                        color = colors.successText,
                    )
                    CompactPillButton(
                        label = stringResource(R.string.room_admin_shares_dismiss),
                        destructive = false,
                        enabled = true,
                        loading = false,
                        onClick = onDismissCreated,
                    )
                }
                Text(
                    text = createdShareUrl,
                    style = TownTheme.typography.code,
                    color = colors.ink,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
                TownPrimaryButton(
                    label = stringResource(R.string.room_admin_shares_copy_link),
                    leadingIconRes = R.drawable.ic_town_copy,
                    onClick = { onCopyUrl(createdShareUrl) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        if (teamMdError.isNotBlank()) {
            InspectorErrorBanner(message = teamMdError, onRetry = onRetry)
        }

        InspectorSectionCard(title = stringResource(R.string.room_admin_charter_title)) {
            if (teamMd == null || (teamMd.rawMarkdown.isBlank() && teamMd.taskGoal.isBlank())) {
                Text(
                    text = stringResource(R.string.room_admin_charter_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                if (teamMd.collaboratePattern.isNotBlank()) {
                    Text(
                        text = stringResource(R.string.room_admin_charter_pattern, teamMd.collaboratePattern),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                }
                if (teamMd.taskGoal.isNotBlank()) {
                    Text(
                        text = stringResource(R.string.room_admin_charter_goal, teamMd.taskGoal),
                        style = TownTheme.typography.meta,
                        color = colors.inkSecondary,
                    )
                }
                if (teamMd.orchestrator.name.isNotBlank()) {
                    Text(
                        text = stringResource(R.string.room_admin_charter_orchestrator, teamMd.orchestrator.name),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                }
                if (teamMd.rawMarkdown.isNotBlank()) {
                    TownHairline(color = colors.dividerInset)
                    TownMarkdown(
                        markdown = teamMd.rawMarkdown,
                        style = charterStyle,
                    )
                }
            }
        }

        if (sharesError.isNotBlank()) {
            InspectorErrorBanner(message = sharesError, onRetry = onRetry)
        }

        InspectorSectionCard(title = stringResource(R.string.room_admin_shares_title, shares.size)) {
            TownSecondaryButton(
                label = stringResource(R.string.room_admin_shares_create_btn),
                leadingIconRes = R.drawable.ic_town_plus,
                loading = shareBusy,
                onClick = onCreateShare,
                modifier = Modifier.fillMaxWidth(),
            )
            if (shares.isEmpty()) {
                Text(
                    text = stringResource(R.string.room_admin_shares_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                shares.forEachIndexed { idx, share ->
                    TownHairline(color = colors.dividerInset)
                    val title = share.roomName.ifBlank { share.id }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = title,
                                    style = TownTheme.typography.rowTitle,
                                    color = if (share.revoked) colors.inkMuted else colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                TownBadge(
                                    label = stringResource(
                                        if (share.revoked) {
                                            R.string.room_admin_shares_status_revoked
                                        } else {
                                            R.string.room_admin_shares_status_active
                                        },
                                    ),
                                    dotColor = if (share.revoked) colors.inkSubtle else colors.successDot,
                                )
                            }
                            Text(
                                text = stringResource(R.string.room_admin_shares_msg_count, share.messageCount),
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                            )
                        }
                        if (!share.revoked && share.shareUrl.isNotBlank()) {
                            TownCompactIconButton(
                                iconRes = R.drawable.ic_town_copy,
                                contentDescription = stringResource(R.string.room_admin_shares_copy_link),
                                iconSize = 16.dp,
                                tint = colors.inkMuted,
                                onClick = { onCopyUrl(share.shareUrl) },
                            )
                        }
                        if (!share.revoked) {
                            CompactPillButton(
                                label = stringResource(R.string.room_admin_shares_revoke_btn),
                                destructive = true,
                                enabled = !shareBusy,
                                loading = false,
                                onClick = { onRequestRevoke(share) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun InspectorSectionCard(
    title: String,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = title,
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
        )
        content()
    }
}

@Composable
private fun InspectorErrorBanner(
    message: String,
    onRetry: () -> Unit,
) {
    TownNoticeBanner(
        message = message,
        isError = true,
        actionLabel = stringResource(R.string.common_retry),
        onAction = onRetry,
    )
}

@Composable
private fun CompactPillButton(
    label: String,
    destructive: Boolean,
    enabled: Boolean,
    loading: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val bg = if (destructive) colors.dangerSoft else colors.muted
    val fg = when {
        !enabled -> colors.inkSubtle
        destructive -> colors.danger
        else -> colors.ink
    }
    val shape = RoundedCornerShape(8.dp)

    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(shape)
            .clickable(enabled = enabled && !loading, role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .height(32.dp)
                .clip(shape)
                .background(bg)
                .border(0.5.dp, if (destructive) colors.danger.copy(alpha = 0.22f) else colors.borderHairline, shape)
                .padding(horizontal = 11.dp),
            contentAlignment = Alignment.Center,
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 1.6.dp,
                    color = fg,
                )
            } else {
                Text(
                    text = label,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                    color = fg,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun InspectorConfirmSheet(
    title: String,
    body: String,
    confirmLabel: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    TownConfirmSheet(
        title = title,
        body = body,
        confirmLabel = confirmLabel,
        onDismiss = onDismiss,
        onConfirm = onConfirm,
        destructive = true,
    )
}
