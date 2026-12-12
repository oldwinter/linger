package dev.oldwinter.lingerx.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.SkillManifestDto
import dev.oldwinter.lingerx.core.SkillPickerLogic
import dev.oldwinter.lingerx.core.SlashSkillQuery
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Searchable modal bottom sheet listing workspace skills from `libraryScope.skillManifests`.
 * Selecting a skill inserts the legacy `/<name> ` token into the composer draft.
 */
@Composable
fun SkillPickerSheet(
    skills: List<SkillManifestDto>,
    onDismiss: () -> Unit,
    onSelectSkill: (SkillManifestDto) -> Unit,
    initialQuery: String = "",
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var query by remember(initialQuery) { mutableStateOf(initialQuery) }
    val searchFocusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        runCatching { searchFocusRequester.requestFocus() }
    }
    val filtered = remember(skills, query) { SkillPickerLogic.filterSkills(skills, query) }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.room_admin_skill_picker_title),
        contentPadding = PaddingValues(top = 10.dp, bottom = 16.dp),
    ) {
        TownTextField(
            value = query,
            onValueChange = { query = it },
            placeholder = stringResource(R.string.room_admin_skill_picker_search),
            leadingIconRes = R.drawable.ic_town_search,
            singleLine = true,
            showClearButton = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            modifier = Modifier
                .padding(horizontal = 20.dp, vertical = 4.dp)
                .focusRequester(searchFocusRequester),
        )

        if (filtered.isEmpty()) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 28.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = stringResource(R.string.room_admin_skill_picker_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp),
                contentPadding = PaddingValues(top = 6.dp, bottom = 4.dp),
            ) {
                itemsIndexed(
                    items = filtered,
                    key = { index, sk -> sk.skillId.ifBlank { "${sk.name}_$index" } },
                ) { index, skill ->
                    if (index > 0) TownHairline(startInset = 20.dp, color = colors.dividerInset)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 52.dp)
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                onSelectSkill(skill)
                            }
                            .padding(horizontal = 20.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = SkillPickerLogic.formatSkillToken(skill),
                                    style = TownTheme.typography.code.copy(
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    ),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                if (skill.accessScope.isNotBlank()) {
                                    TownBadge(label = skill.accessScope)
                                }
                            }
                            val desc = skill.description.ifBlank { skill.packageName }
                            if (desc.isNotBlank()) {
                                Text(
                                    text = desc,
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        TownIcon(
                            resId = R.drawable.ic_town_sparkles,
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

/**
 * Quiet inline `/Skill` suggestion bar docked directly above the composer when the user
 * types a trailing `/` token in [draft].
 */
@Composable
fun InlineSkillSuggestionStrip(
    draft: String,
    skills: List<SkillManifestDto>,
    onSelectSkill: (SkillManifestDto, SlashSkillQuery) -> Unit,
    onOpenPicker: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val activeQuery = remember(draft) { SkillPickerLogic.findActiveSlashQuery(draft) }
    val matches = remember(skills, activeQuery) {
        if (activeQuery == null) emptyList() else SkillPickerLogic.filterSkills(skills, activeQuery.query)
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
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.room_admin_skill_picker_inline_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                if (matches.size > 4) {
                    Box(
                        modifier = Modifier
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                onOpenPicker(query.query)
                            }
                            .padding(horizontal = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.room_admin_skill_picker_browse, matches.size),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                            color = colors.inkSecondary,
                        )
                    }
                }
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                matches.take(6).forEach { skill ->
                    val chipShape = RoundedCornerShape(10.dp)
                    Box(
                        modifier = Modifier
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(chipShape)
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                onSelectSkill(skill, query)
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(
                            modifier = Modifier
                                .widthIn(max = 220.dp)
                                .clip(chipShape)
                                .background(colors.muted)
                                .border(0.5.dp, colors.borderHairline, chipShape)
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(1.dp),
                        ) {
                            Text(
                                text = SkillPickerLogic.formatSkillToken(skill),
                                style = TownTheme.typography.code.copy(
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                color = colors.ink,
                                maxLines = 1,
                            )
                            if (skill.description.isNotBlank()) {
                                Text(
                                    text = skill.description,
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
