package dev.oldwinter.lingerx.ui.screens

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.AgentAvailabilitySnapshotDto
import dev.oldwinter.lingerx.core.AgentDraft
import dev.oldwinter.lingerx.core.AgentSkillBindingDto
import dev.oldwinter.lingerx.core.AgentStarterTemplate
import dev.oldwinter.lingerx.core.AgentTemplateCatalog
import dev.oldwinter.lingerx.core.OpsAgentDto
import dev.oldwinter.lingerx.core.OpsAgentSkillsHelper
import dev.oldwinter.lingerx.core.OpsController
import dev.oldwinter.lingerx.core.OpsStatusTone
import dev.oldwinter.lingerx.core.OpsUiState
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.SkillManifestDto
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownAvatars
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.util.Locale
import kotlin.math.roundToInt

@Composable
fun LiveAgentsSection(
    ui: OpsUiState,
    controller: OpsController,
    onOpenDirectAgent: (agentId: String, agentName: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
        item(key = "agents_header") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = stringResource(R.string.ops_agents_title, ui.agents.size),
                    style = TownTheme.typography.eyebrow.tabular(),
                    color = colors.inkMuted,
                    modifier = Modifier.weight(1f),
                )
                TownCompactButton(
                    label = stringResource(R.string.ops_agents_new_short),
                    leadingIconRes = R.drawable.ic_town_plus,
                    primary = true,
                    onClick = { controller.openCreateAgent() },
                )
            }
            TownHairline(color = colors.borderHairline)
        }

        if (!ui.agentsError.isNullOrBlank()) {
            item(key = "agents_error") {
                TownNoticeBanner(
                    message = ui.agentsError,
                    isError = true,
                    actionLabel = stringResource(R.string.ops_agents_retry),
                    onAction = { controller.refreshAgents() },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                )
            }
        }

        if (ui.agentsLoading && !ui.agentsLoaded && ui.agents.isEmpty()) {
            item(key = "agents_loading") {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 48.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(24.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            }
        } else if (ui.agents.isEmpty()) {
            item(key = "agents_empty") {
                TownEmptyState(
                    iconRes = R.drawable.ic_town_sparkles,
                    title = stringResource(R.string.ops_agents_empty_title),
                    subtitle = stringResource(R.string.ops_agents_empty_body),
                    actionLabel = stringResource(R.string.ops_agents_create_btn),
                    onAction = { controller.openCreateAgent() },
                    primaryAction = true,
                )
            }
        } else {
            itemsIndexed(
                items = ui.agents,
                key = { _, agent -> "ops_agent_${agent.id}" },
            ) { index, agent ->
                val availability = ui.agentAvailability[agent.id]
                OpsAgentRow(
                    agent = agent,
                    availability = availability,
                    avatar = ui.actorAvatars[agent.id],
                    onOpenDetail = { controller.openAgentDetail(agent) },
                    onOpenDm = { onOpenDirectAgent(agent.id, agent.displayName) },
                )
                if (index < ui.agents.lastIndex) {
                    TownHairline(startInset = 70.dp, endInset = 16.dp)
                }
            }
        }
    }

    AgentSheets(ui, controller, onOpenDirectAgent)
}

@Composable
internal fun AgentSheets(
    ui: OpsUiState,
    controller: OpsController,
    onOpenDirectAgent: (String, String) -> Unit,
) {
    val createdToastPattern = stringResource(R.string.ops_agents_toast_created)
    val savedToastPattern = stringResource(R.string.ops_agents_toast_saved)
    val avatarSavedToastPattern = stringResource(R.string.ops_agents_toast_avatar_saved)
    val deletedToastPattern = stringResource(R.string.ops_agents_toast_deleted)
    var avatarEditorOpen by remember { mutableStateOf(false) }

    val selectedAgent = ui.selectedAgent
    if (selectedAgent != null) {
        AgentDetailEditorSheet(
            agent = selectedAgent,
            avatar = ui.actorAvatars[selectedAgent.id],
            skillManifests = ui.skillManifests,
            fetchedBindings = ui.selectedAgentBindings,
            bindingsLoading = ui.bindingsLoading,
            togglingSkillIds = ui.togglingSkillIds,
            busy = ui.agentBusy,
            error = ui.agentSheetError,
            onDismiss = { controller.dismissAgentDetail() },
            onOpenDm = {
                controller.dismissAgentDetail()
                onOpenDirectAgent(selectedAgent.id, selectedAgent.displayName)
            },
            onSave = { name, desc, model, instructions ->
                controller.updateAgent(
                    agent = selectedAgent,
                    name = name,
                    description = desc,
                    model = model,
                    instructions = instructions,
                    successToast = { String.format(savedToastPattern, it) },
                )
            },
            onEditAvatar = { avatarEditorOpen = true },
            onToggleSkill = { skill, enable ->
                controller.toggleAgentSkill(selectedAgent, skill, enable)
            },
            onRequestDelete = { controller.setDeleteAgentConfirmOpen(true) },
        )
    }

    if (avatarEditorOpen && selectedAgent != null) {
        AgentAvatarPickerSheet(
            agent = selectedAgent,
            currentAvatar = ui.actorAvatars[selectedAgent.id],
            busy = ui.agentBusy,
            onDismiss = { avatarEditorOpen = false },
            onSave = { avatarKey, avatarImage ->
                avatarEditorOpen = false
                controller.updateAgentAvatar(
                    agent = selectedAgent,
                    avatarKey = avatarKey,
                    avatarImage = avatarImage,
                    successToast = { String.format(avatarSavedToastPattern, it) },
                )
            },
        )
    }

    if (ui.deleteAgentConfirmOpen && selectedAgent != null) {
        TownConfirmSheet(
            title = stringResource(R.string.ops_agents_delete_title, selectedAgent.displayName),
            body = stringResource(R.string.ops_agents_delete_body),
            confirmLabel = stringResource(R.string.ops_agents_delete_btn),
            cancelLabel = stringResource(R.string.ops_agents_cancel),
            destructive = true,
            loading = ui.agentBusy,
            onDismiss = { controller.setDeleteAgentConfirmOpen(false) },
            onConfirm = {
                controller.deleteSelectedAgent(
                    successToast = { String.format(deletedToastPattern, it) },
                )
            },
        )
    }

    if (ui.createAgentOpen) {
        CreateAgentSheet(
            busy = ui.agentBusy,
            error = ui.agentSheetError,
            onDismiss = { controller.dismissCreateAgent() },
            onCreate = { draft ->
                controller.createAgent(
                    draft = draft,
                    successToast = { String.format(createdToastPattern, it) },
                )
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun OpsAgentRow(
    agent: OpsAgentDto,
    availability: AgentAvailabilitySnapshotDto?,
    avatar: ResolvedAvatarDto?,
    onOpenDetail: () -> Unit,
    onOpenDm: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val currentOpenDm by rememberUpdatedState(onOpenDm)

    val statusCode = availability?.availability?.status?.ifBlank { "ready" } ?: "ready"
    val statusTone = OpsAgentSkillsHelper.availabilityTone(statusCode)
    val statusDotColor = opsToneDotColor(statusTone)
    val statusLabel = opsAgentStatusLabel(statusCode, availability?.availability?.label)

    val dismissState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            if (value == SwipeToDismissBoxValue.EndToStart) {
                haptics?.tick()
                currentOpenDm()
            }
            false
        },
    )

    SwipeToDismissBox(
        state = dismissState,
        enableDismissFromStartToEnd = false,
        enableDismissFromEndToStart = true,
        backgroundContent = {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.swipeRead)
                    .padding(horizontal = 20.dp),
                contentAlignment = Alignment.CenterEnd,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_rooms,
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.onFill,
                    )
                    Text(
                        text = stringResource(R.string.ops_agents_dm_btn),
                        style = TownTheme.typography.button.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.onFill,
                    )
                }
            }
        },
    ) {
        val rowInteraction = remember { MutableInteractionSource() }
        val rowBg = rememberRowPressBackground(rowInteraction, baseColor = colors.canvasFlush)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(rowBg)
                .clickable(
                    interactionSource = rowInteraction,
                    indication = null,
                    role = Role.Button,
                ) {
                    haptics?.tick()
                    onOpenDetail()
                }
                .padding(start = 16.dp, end = 10.dp, top = 12.dp, bottom = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TownAgentAvatar(
                resolved = avatar,
                fallbackSeed = agent.id.ifBlank { agent.displayName },
                contentDescription = agent.displayName,
                size = TownTheme.spacing.rowIconWell,
                cornerRadius = 11.dp,
            )

            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = agent.displayName,
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    TownBadge(
                        label = statusLabel,
                        dotColor = statusDotColor,
                        borderColor = colors.borderHairline,
                    )
                }

                if (agent.description.isNotBlank()) {
                    Text(
                        text = agent.description,
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                val metaParts = buildList {
                    if (agent.runtime.model.isNotBlank()) {
                        add(agent.runtime.model.removePrefix("localmodels/"))
                    }
                    if (agent.enabledSkillCount > 0) {
                        add(stringResource(R.string.ops_agents_skills_count, agent.enabledSkillCount))
                    }
                }
                if (metaParts.isNotEmpty()) {
                    Text(
                        text = metaParts.joinToString(" · "),
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onOpenDm()
                    }
                    .padding(horizontal = 4.dp),
                contentAlignment = Alignment.Center,
            ) {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(7.dp))
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, RoundedCornerShape(7.dp))
                        .padding(horizontal = 9.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_rooms,
                        contentDescription = stringResource(R.string.ops_agents_open_dm_cd, agent.displayName),
                        size = 13.dp,
                        tint = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.ops_agents_dm_btn),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AgentDetailEditorSheet(
    agent: OpsAgentDto,
    avatar: ResolvedAvatarDto?,
    skillManifests: List<SkillManifestDto>,
    fetchedBindings: List<AgentSkillBindingDto>?,
    bindingsLoading: Boolean,
    togglingSkillIds: Set<String>,
    busy: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onOpenDm: () -> Unit,
    onSave: (name: String, desc: String, model: String, instructions: String) -> Unit,
    onEditAvatar: () -> Unit,
    onToggleSkill: (SkillManifestDto, Boolean) -> Unit,
    onRequestDelete: () -> Unit,
) {
    val colors = TownTheme.colors
    var editName by remember(agent.id) { mutableStateOf(agent.displayName) }
    var editDesc by remember(agent.id) { mutableStateOf(agent.description) }
    var editModel by remember(agent.id) { mutableStateOf(agent.runtime.model) }
    var editInstructions by remember(agent.id) { mutableStateOf(agent.instructions) }
    var dirty by remember(agent.id) { mutableStateOf(false) }
    var awaitingSaveReset by remember(agent.id) { mutableStateOf(false) }
    var sawBusyWhileSaving by remember(agent.id) { mutableStateOf(false) }

    // Only sync server fields into local draft when the user has no unsaved edits,
    // or right after a save completes cleanly, so live skill toggles never wipe edits.
    LaunchedEffect(agent.id, agent.configurationRevision, busy, error) {
        if (awaitingSaveReset && busy) {
            sawBusyWhileSaving = true
        } else if (awaitingSaveReset && sawBusyWhileSaving && !busy) {
            awaitingSaveReset = false
            sawBusyWhileSaving = false
            if (error.isNullOrBlank()) {
                dirty = false
                editName = agent.displayName
                editDesc = agent.description
                editModel = agent.runtime.model
                editInstructions = agent.instructions
            }
        } else if (!dirty) {
            editName = agent.displayName
            editDesc = agent.description
            editModel = agent.runtime.model
            editInstructions = agent.instructions
        }
    }

    val enabledSkills = remember(agent, fetchedBindings) {
        OpsAgentSkillsHelper.effectiveEnabledSkillIds(agent, fetchedBindings)
    }
    val agentTypeLabel = if (agent.agentType.isBlank() || agent.agentType.equals("specialist", ignoreCase = true)) {
        stringResource(R.string.ops_agents_type_specialist)
    } else {
        agent.agentType
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = agent.displayName,
        subtitle = stringResource(R.string.ops_agents_editor_subtitle),
        trailingHeader = {
            TownCompactButton(
                label = stringResource(R.string.ops_agents_dm_btn),
                leadingIconRes = R.drawable.ic_town_rooms,
                primary = true,
                onClick = onOpenDm,
            )
        },
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TownAgentAvatar(
                    resolved = avatar,
                    fallbackSeed = agent.id,
                    contentDescription = agent.displayName,
                    size = 48.dp,
                    cornerRadius = 11.dp,
                    modifier = Modifier.clickable(
                        enabled = !busy,
                        role = Role.Button,
                        onClick = onEditAvatar,
                    ),
                )
                Column(
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    TownBadge(label = agentTypeLabel)
                    if (enabledSkills.isNotEmpty()) {
                        Text(
                            text = stringResource(R.string.ops_agents_skills_count, enabledSkills.size),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                        )
                    }
                }
                TownCompactButton(
                    label = stringResource(R.string.ops_agents_avatar_edit_btn),
                    leadingIconRes = R.drawable.ic_town_image,
                    enabled = !busy,
                    onClick = onEditAvatar,
                )
            }

            if (!error.isNullOrBlank()) {
                TownNoticeBanner(message = error, isError = true)
            }

            TownTextField(
                value = editName,
                onValueChange = {
                    editName = it
                    dirty = true
                },
                label = stringResource(R.string.ops_agents_name_label),
                placeholder = stringResource(R.string.ops_agents_name_placeholder),
                enabled = !busy,
            )

            TownTextField(
                value = editDesc,
                onValueChange = {
                    editDesc = it
                    dirty = true
                },
                label = stringResource(R.string.ops_agents_desc_label),
                placeholder = stringResource(R.string.ops_agents_desc_placeholder),
                enabled = !busy,
            )

            TownTextField(
                value = editModel,
                onValueChange = {
                    editModel = it
                    dirty = true
                },
                label = stringResource(R.string.ops_agents_model_label),
                placeholder = stringResource(R.string.ops_agents_model_placeholder),
                enabled = !busy,
            )

            TownTextField(
                value = editInstructions,
                onValueChange = {
                    editInstructions = it
                    dirty = true
                },
                label = stringResource(R.string.ops_agents_instructions_label),
                placeholder = stringResource(R.string.ops_agents_instructions_placeholder),
                singleLine = false,
                maxLines = 6,
                showClearButton = false,
                enabled = !busy,
            )

            TownPrimaryButton(
                label = stringResource(
                    if (busy) R.string.ops_agents_saving else R.string.ops_agents_save_changes,
                ),
                loading = busy,
                enabled = !busy && editName.trim().isNotEmpty(),
                onClick = {
                    awaitingSaveReset = true
                    sawBusyWhileSaving = false
                    onSave(editName, editDesc, editModel, editInstructions)
                },
                modifier = Modifier.fillMaxWidth(),
            )

            TownHairline(color = colors.borderHairline)

            // Skill Manifest Bindings
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = stringResource(R.string.ops_agents_skills_title, skillManifests.size),
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                )
                Text(
                    text = stringResource(R.string.ops_agents_skills_subtitle),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )

                if (bindingsLoading) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.padding(vertical = 8.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 1.8.dp,
                            color = colors.ink,
                        )
                        Text(
                            text = stringResource(R.string.ops_agents_skills_loading),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    }
                } else if (skillManifests.isEmpty()) {
                    Text(
                        text = stringResource(R.string.ops_agents_skills_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkSubtle,
                        modifier = Modifier.padding(vertical = 4.dp),
                    )
                } else {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card),
                    ) {
                        skillManifests.forEachIndexed { idx, skill ->
                            if (idx > 0) {
                                TownHairline(startInset = 12.dp, endInset = 12.dp, color = colors.borderHairline)
                            }
                            val checked = enabledSkills.contains(skill.skillId)
                            val toggling = togglingSkillIds.contains(skill.skillId)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 52.dp)
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = skill.name.ifBlank { skill.skillId },
                                            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                            color = colors.ink,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        if (skill.manifestVersion.isNotBlank()) {
                                            Text(
                                                text = "v${skill.manifestVersion}",
                                                style = TownTheme.typography.code,
                                                color = colors.inkSubtle,
                                            )
                                        }
                                    }
                                    if (skill.description.isNotBlank()) {
                                        Text(
                                            text = skill.description,
                                            style = TownTheme.typography.meta,
                                            color = colors.inkMuted,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                if (toggling) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(18.dp),
                                        strokeWidth = 1.8.dp,
                                        color = colors.ink,
                                    )
                                } else {
                                    Switch(
                                        checked = checked,
                                        enabled = !busy,
                                        onCheckedChange = { next -> onToggleSkill(skill, next) },
                                        colors = SwitchDefaults.colors(
                                            checkedThumbColor = colors.onPrimary,
                                            checkedTrackColor = colors.ink,
                                            uncheckedThumbColor = colors.surface,
                                            uncheckedTrackColor = colors.borderHairline,
                                            uncheckedBorderColor = colors.borderHairline,
                                        ),
                                    )
                                }
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(4.dp))

            TownDestructiveButton(
                label = stringResource(R.string.ops_agents_delete_btn),
                leadingIconRes = R.drawable.ic_town_trash,
                enabled = !busy,
                onClick = onRequestDelete,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CreateAgentSheet(
    busy: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onCreate: (AgentDraft) -> Unit,
) {
    val colors = TownTheme.colors
    var draft by remember { mutableStateOf(AgentDraft()) }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ops_agents_create_title),
        subtitle = stringResource(R.string.ops_agents_create_subtitle),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!error.isNullOrBlank()) {
                TownNoticeBanner(message = error, isError = true)
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.ops_agents_templates_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    AgentTemplateCatalog.templates.forEach { tpl ->
                        val selected = draft.templateId == tpl.id
                        TownFilterChip(
                            label = agentTemplateLabel(tpl),
                            selected = selected,
                            onClick = {
                                draft = AgentTemplateCatalog.applyTemplate(tpl)
                            },
                        )
                    }
                }
            }

            TownTextField(
                value = draft.name,
                onValueChange = { draft = draft.copy(name = it) },
                label = stringResource(R.string.ops_agents_name_label),
                placeholder = stringResource(R.string.ops_agents_create_name_placeholder),
                enabled = !busy,
            )

            TownTextField(
                value = draft.description,
                onValueChange = { draft = draft.copy(description = it) },
                label = stringResource(R.string.ops_agents_desc_label),
                placeholder = stringResource(R.string.ops_agents_create_desc_placeholder),
                enabled = !busy,
            )

            TownTextField(
                value = draft.model,
                onValueChange = { draft = draft.copy(model = it) },
                label = stringResource(R.string.ops_agents_create_model_label),
                placeholder = stringResource(R.string.ops_agents_model_placeholder),
                enabled = !busy,
            )

            TownTextField(
                value = draft.instructions,
                onValueChange = { draft = draft.copy(instructions = it) },
                label = stringResource(R.string.ops_agents_instructions_label),
                placeholder = stringResource(R.string.ops_agents_create_instructions_placeholder),
                singleLine = false,
                maxLines = 6,
                showClearButton = false,
                enabled = !busy,
            )

            TownPrimaryButton(
                label = stringResource(
                    if (busy) R.string.ops_agents_creating else R.string.ops_agents_create_btn,
                ),
                loading = busy,
                enabled = !busy && draft.canCreate,
                onClick = { onCreate(draft) },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun agentTemplateLabel(tpl: AgentStarterTemplate): String = when (tpl.id) {
    AgentTemplateCatalog.RELEASE_REVIEWER_ID -> stringResource(R.string.ops_agents_tpl_release_reviewer)
    AgentTemplateCatalog.RESEARCH_ANALYST_ID -> stringResource(R.string.ops_agents_tpl_research_analyst)
    AgentTemplateCatalog.NOTES_CLERK_ID -> stringResource(R.string.ops_agents_tpl_notes_clerk)
    AgentTemplateCatalog.INCIDENT_TRIAGE_ID -> stringResource(R.string.ops_agents_tpl_incident_triage)
    else -> stringResource(R.string.ops_agents_tpl_blank)
}

@Composable
private fun opsAgentStatusLabel(status: String, customLabel: String?): String {
    if (!customLabel.isNullOrBlank()) return customLabel
    return when (status.trim().lowercase(Locale.ROOT)) {
        "working" -> stringResource(R.string.ops_agents_status_working)
        "busy" -> stringResource(R.string.ops_agents_status_busy)
        "offline", "unavailable" -> stringResource(R.string.ops_agents_status_offline)
        "error", "failed" -> stringResource(R.string.ops_agents_status_error)
        else -> stringResource(R.string.ops_agents_status_ready)
    }
}

@Composable
internal fun opsToneDotColor(tone: OpsStatusTone): Color {
    val colors = TownTheme.colors
    return when (tone) {
        OpsStatusTone.SUCCESS -> colors.successDot
        OpsStatusTone.INFO -> colors.infoDot
        OpsStatusTone.WARN -> colors.warn
        OpsStatusTone.DANGER -> colors.dangerDot
        OpsStatusTone.NEUTRAL -> colors.inkSubtle
    }
}

private const val AVATAR_UPLOAD_EDGE_PX = 256
private const val AVATAR_DATA_URL_MAX_CHARS = 131_072
private const val AVATAR_GRID_COLUMNS = 5

private enum class AvatarFamilyFilter(val familyKey: String?) {
    ALL(null),
    NOTES("note"),
    BEATS("beat"),
    BAND("band"),
}

@Composable
private fun avatarFamilyLabel(filter: AvatarFamilyFilter): String = when (filter) {
    AvatarFamilyFilter.ALL -> stringResource(R.string.avatar_family_all)
    AvatarFamilyFilter.NOTES -> stringResource(R.string.avatar_family_note)
    AvatarFamilyFilter.BEATS -> stringResource(R.string.avatar_family_beat)
    AvatarFamilyFilter.BAND -> stringResource(R.string.avatar_family_band)
}

private fun Color.toUpperHex6(): String = String.format(
    Locale.ROOT,
    "%02X%02X%02X",
    (red * 255f).roundToInt().coerceIn(0, 255),
    (green * 255f).roundToInt().coerceIn(0, 255),
    (blue * 255f).roundToInt().coerceIn(0, 255),
)

@Composable
private fun AgentAvatarPickerSheet(
    agent: OpsAgentDto,
    currentAvatar: ResolvedAvatarDto?,
    busy: Boolean,
    onDismiss: () -> Unit,
    onSave: (avatarKey: String, avatarImage: String?) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val readErrorText = stringResource(R.string.ops_agents_avatar_read_error)

    val (initialEntry, initialColor) = remember(currentAvatar, agent.id) {
        TownAvatars.resolveEntry(currentAvatar, agent.id)
    }
    val initialHex = remember(currentAvatar, initialColor) {
        currentAvatar?.bgHex?.trim()?.removePrefix("#")?.uppercase(Locale.ROOT)
            ?.takeIf { it.length == 6 }
            ?: initialColor.toUpperHex6()
    }
    val colorSwatches = remember {
        TownAvatars.paletteSwatches
            .map { swatch -> swatch.toUpperHex6() to swatch }
    }
    var selectedFamily by remember(agent.id) { mutableStateOf(AvatarFamilyFilter.ALL) }
    val filteredGallery = remember(selectedFamily) {
        val familyKey = selectedFamily.familyKey
        if (familyKey == null) TownAvatars.gallery else TownAvatars.gallery.filter { it.family == familyKey }
    }
    val gridState = rememberLazyGridState()
    LaunchedEffect(selectedFamily) {
        gridState.scrollToItem(0)
    }
    var selectedFigure by remember(agent.id) { mutableStateOf(initialEntry.figure) }
    var selectedHex by remember(agent.id) { mutableStateOf(initialHex) }
    var useCustomImage by remember(agent.id) {
        mutableStateOf(
            currentAvatar?.kind.equals("image", ignoreCase = true) &&
                !currentAvatar?.imageUrl.isNullOrBlank(),
        )
    }
    var uploadedImageDataUrl by remember(agent.id) { mutableStateOf<String?>(null) }
    var imageReadError by remember(agent.id) { mutableStateOf<String?>(null) }

    val imagePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.GetContent(),
    ) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        imageReadError = null
        scope.launch {
            val encoded = withContext(Dispatchers.IO) { encodePickedAvatarDataUrl(context, uri) }
            if (encoded != null) {
                uploadedImageDataUrl = encoded
                useCustomImage = true
            } else {
                imageReadError = readErrorText
            }
        }
    }

    val previewResolved = remember(useCustomImage, selectedFigure, selectedHex, uploadedImageDataUrl, currentAvatar) {
        val activeImageUrl = uploadedImageDataUrl ?: currentAvatar?.imageUrl.orEmpty()
        if (useCustomImage && activeImageUrl.isNotBlank()) {
            ResolvedAvatarDto(
                key = "image:$selectedHex",
                kind = "image",
                figure = selectedFigure,
                drawable = "avatar_$selectedFigure",
                bgHex = "#$selectedHex",
                imageUrl = activeImageUrl,
            )
        } else {
            ResolvedAvatarDto(
                key = "figure:$selectedFigure:$selectedHex",
                kind = "figure",
                figure = selectedFigure,
                drawable = "avatar_$selectedFigure",
                bgHex = "#$selectedHex",
                imageUrl = "",
            )
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ops_agents_avatar_sheet_title),
        subtitle = stringResource(R.string.ops_agents_avatar_sheet_subtitle),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                TownAgentAvatar(
                    resolved = previewResolved,
                    fallbackSeed = agent.id,
                    contentDescription = agent.displayName,
                    size = 64.dp,
                    cornerRadius = 14.dp,
                )
                Column(
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    TownSecondaryButton(
                        label = stringResource(R.string.ops_agents_avatar_upload_btn),
                        enabled = !busy,
                        onClick = { imagePicker.launch("image/*") },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (useCustomImage) {
                        TownSecondaryButton(
                            label = stringResource(R.string.ops_agents_avatar_clear_photo_btn),
                            enabled = !busy,
                            onClick = {
                                useCustomImage = false
                                uploadedImageDataUrl = null
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }

            if (!imageReadError.isNullOrBlank()) {
                TownNoticeBanner(message = imageReadError!!, isError = true)
            }

            // Primary color swatches from canonical TownAvatars gallery inside 44dp hit targets
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.ops_agents_avatar_color_label),
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                ) {
                    colorSwatches.forEach { (hex, swatchColor) ->
                        val isSelected = selectedHex.equals(hex, ignoreCase = true)
                        Box(
                            modifier = Modifier
                                .size(TownTheme.spacing.touchTarget)
                                .clip(CircleShape)
                                .clickable(enabled = !busy, role = Role.RadioButton) {
                                    haptics?.tick()
                                    selectedHex = hex
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(30.dp)
                                    .clip(CircleShape)
                                    .background(swatchColor)
                                    .then(
                                        if (isSelected) {
                                            Modifier.border(2.5.dp, colors.ink, CircleShape)
                                        } else {
                                            Modifier.border(0.75.dp, colors.borderHairline, CircleShape)
                                        },
                                    ),
                            )
                        }
                    }
                }
            }

            // 81 curated music characters with family filters in a scrollable 5-column grid
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = stringResource(R.string.ops_agents_avatar_figures_label),
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    AvatarFamilyFilter.entries.forEach { filter ->
                        val count = if (filter.familyKey == null) {
                            TownAvatars.gallery.size
                        } else {
                            TownAvatars.gallery.count { it.family == filter.familyKey }
                        }
                        TownFilterChip(
                            label = avatarFamilyLabel(filter),
                            selected = selectedFamily == filter,
                            count = count,
                            onClick = { selectedFamily = filter },
                        )
                    }
                }
                LazyVerticalGrid(
                    columns = GridCells.Fixed(AVATAR_GRID_COLUMNS),
                    state = gridState,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 200.dp, max = 280.dp),
                ) {
                    items(
                        items = filteredGallery,
                        key = { it.figure },
                    ) { entry ->
                        val entryHex = entry.defaultBg.toUpperHex6()
                        val isSelected = !useCustomImage && selectedFigure == entry.figure
                        BoxWithConstraints(
                            modifier = Modifier
                                .fillMaxWidth()
                                .aspectRatio(1f)
                                .clip(RoundedCornerShape(10.dp))
                                .then(
                                    if (isSelected) {
                                        Modifier.border(2.dp, colors.ink, RoundedCornerShape(10.dp))
                                    } else {
                                        Modifier
                                    },
                                )
                                .clickable(enabled = !busy, role = Role.RadioButton) {
                                    haptics?.tick()
                                    selectedFigure = entry.figure
                                    selectedHex = entryHex
                                    useCustomImage = false
                                    uploadedImageDataUrl = null
                                }
                                .padding(3.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            val tileSize = minOf(maxWidth, maxHeight).coerceAtLeast(32.dp)
                            TownAgentAvatar(
                                resolved = ResolvedAvatarDto(
                                    key = "figure:${entry.figure}:$entryHex",
                                    kind = "figure",
                                    figure = entry.figure,
                                    drawable = "avatar_${entry.figure}",
                                    bgHex = "#$entryHex",
                                ),
                                fallbackSeed = entry.figure,
                                contentDescription = entry.figure,
                                size = tileSize,
                                cornerRadius = 9.dp,
                            )
                        }
                    }
                }
            }

            TownPrimaryButton(
                label = stringResource(R.string.ops_agents_avatar_save_btn),
                loading = busy,
                enabled = !busy,
                onClick = {
                    if (useCustomImage) {
                        onSave("image:$selectedHex", uploadedImageDataUrl)
                    } else {
                        val clearExisting = currentAvatar?.imageUrl?.isNotBlank() == true
                        onSave(
                            "figure:$selectedFigure:$selectedHex",
                            if (clearExisting) "" else null,
                        )
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

private fun encodePickedAvatarDataUrl(context: android.content.Context, uri: Uri): String? =
    runCatching {
        val rawBitmap = context.contentResolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream)
        } ?: return@runCatching null
        val side = minOf(rawBitmap.width, rawBitmap.height)
        if (side <= 0) {
            rawBitmap.recycle()
            return@runCatching null
        }
        val cropX = (rawBitmap.width - side) / 2
        val cropY = (rawBitmap.height - side) / 2
        val cropped = Bitmap.createBitmap(rawBitmap, cropX, cropY, side, side)
        if (cropped !== rawBitmap) rawBitmap.recycle()

        val scaled = if (side > AVATAR_UPLOAD_EDGE_PX) {
            Bitmap.createScaledBitmap(cropped, AVATAR_UPLOAD_EDGE_PX, AVATAR_UPLOAD_EDGE_PX, true).also {
                if (it !== cropped) cropped.recycle()
            }
        } else {
            cropped
        }

        try {
            for (quality in intArrayOf(88, 76, 65, 52)) {
                val out = ByteArrayOutputStream()
                scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)
                val url = "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
                if (url.length <= AVATAR_DATA_URL_MAX_CHARS) {
                    return@runCatching url
                }
            }
            null
        } finally {
            scaled.recycle()
        }
    }.getOrNull()
