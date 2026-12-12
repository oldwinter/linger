package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PersonalInsightDto
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsProfileState
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Account Profile, Personal Profile Markdown viewer/editor, and Personal Insights list + delete.
 * Ports legacy `screens/settings/profile.go`.
 */
@Composable
fun SettingsProfileScreen(
    state: SettingsProfileState,
    controller: SettingsDepthController,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors

    var accountInitialized by remember { mutableStateOf(false) }
    var nameDraft by remember { mutableStateOf("") }
    var orgDraft by remember { mutableStateOf("") }
    var bioDraft by remember { mutableStateOf("") }

    var editingPersonal by remember { mutableStateOf(false) }
    var personalMarkdownDraft by remember { mutableStateOf("") }
    var confirmDeleteInsight by remember { mutableStateOf<PersonalInsightDto?>(null) }

    val acctSavedToast = stringResource(R.string.sdepth_profile_toast_account_saved)
    val personalSavedToast = stringResource(R.string.sdepth_profile_toast_personal_saved)
    val prunedToast = stringResource(R.string.sdepth_profile_toast_pruned)

    LaunchedEffect(controller) {
        if (!state.loaded) controller.loadProfile()
    }
    LaunchedEffect(state.account) {
        val acct = state.account
        if (acct != null && !accountInitialized) {
            nameDraft = acct.name
            orgDraft = acct.organization
            bioDraft = acct.bio
            accountInitialized = true
        }
    }

    val accountDirty = state.account?.let { acct ->
        nameDraft.trim() != acct.name.trim() ||
            orgDraft.trim() != acct.organization.trim() ||
            bioDraft.trim() != acct.bio.trim()
    } ?: (nameDraft.isNotBlank() || orgDraft.isNotBlank() || bioDraft.isNotBlank())

    SettingsDepthScaffold(
        title = stringResource(R.string.sdepth_profile_title),
        subtitle = state.account?.email?.takeIf { it.isNotBlank() },
        loading = state.loading,
        onBack = onBack,
        onRefresh = {
            accountInitialized = false
            controller.loadProfile()
        },
        modifier = modifier,
    ) {
        if (!state.error.isNullOrBlank()) {
            TownNoticeBanner(
                message = state.error,
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadProfile() },
            )
        }

        // 1. Account Profile
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_profile_account_title),
            subtitle = state.account?.email?.takeIf { it.isNotBlank() }
                ?: stringResource(R.string.sdepth_profile_account_sub),
        ) {
            TownTextField(
                value = nameDraft,
                onValueChange = { nameDraft = it },
                label = stringResource(R.string.sdepth_profile_display_name),
                placeholder = stringResource(R.string.sdepth_profile_display_name_ph),
                enabled = !state.savingAccount,
            )
            TownTextField(
                value = orgDraft,
                onValueChange = { orgDraft = it },
                label = stringResource(R.string.sdepth_profile_org),
                placeholder = stringResource(R.string.sdepth_profile_org_ph),
                enabled = !state.savingAccount,
            )
            TownTextField(
                value = bioDraft,
                onValueChange = { bioDraft = it },
                label = stringResource(R.string.sdepth_profile_bio),
                placeholder = stringResource(R.string.sdepth_profile_bio_ph),
                singleLine = false,
                maxLines = 4,
                showClearButton = false,
                enabled = !state.savingAccount,
            )
            TownPrimaryButton(
                label = stringResource(R.string.sdepth_profile_save_account),
                loading = state.savingAccount,
                enabled = !state.savingAccount && accountDirty,
                onClick = {
                    controller.saveAccountProfile(
                        name = nameDraft,
                        organization = orgDraft,
                        bio = bioDraft,
                        successToast = acctSavedToast,
                    )
                },
                modifier = Modifier.fillMaxWidth(),
            )
        }

        // 2. Personal Profile Markdown viewer / editor
        val currentRev = state.personal?.current
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_profile_personal_title),
            subtitle = stringResource(R.string.sdepth_profile_personal_sub),
            trailingHeader = {
                if (currentRev != null) {
                    TownCompactButton(
                        label = stringResource(
                            if (editingPersonal) R.string.common_cancel else R.string.sdepth_common_edit,
                        ),
                        fillWidth = false,
                        onClick = {
                            editingPersonal = !editingPersonal
                            if (editingPersonal) {
                                personalMarkdownDraft = currentRev.markdown
                            }
                        },
                    )
                }
            },
        ) {
            if (currentRev == null) {
                Text(
                    text = stringResource(R.string.sdepth_profile_personal_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else if (editingPersonal) {
                TownTextField(
                    value = personalMarkdownDraft,
                    onValueChange = { personalMarkdownDraft = it },
                    label = stringResource(R.string.sdepth_profile_markdown_label),
                    singleLine = false,
                    maxLines = 12,
                    showClearButton = false,
                    enabled = !state.savingPersonal,
                )
                TownPrimaryButton(
                    label = stringResource(R.string.sdepth_profile_publish_revision),
                    loading = state.savingPersonal,
                    enabled = !state.savingPersonal && personalMarkdownDraft.trim().isNotEmpty(),
                    onClick = {
                        controller.savePersonalProfile(
                            baseRevisionId = currentRev.id,
                            markdown = personalMarkdownDraft,
                            successToast = personalSavedToast,
                        ) {
                            editingPersonal = false
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            } else {
                val mdStyle = TownMarkdownDefaults.peer().copy(surface = colors.surface)
                TownMarkdown(
                    markdown = currentRev.markdown,
                    style = mdStyle,
                    modifier = Modifier.fillMaxWidth(),
                )
                val historyCount = state.personal.history.size
                if (historyCount > 0) {
                    Text(
                        text = stringResource(R.string.sdepth_profile_prev_revisions, historyCount),
                        style = TownTheme.typography.badge.tabular(),
                        color = colors.inkSubtle,
                    )
                }
            }
        }

        // 3. Personal Insights — clean flush rows separated by hairlines
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_profile_insights_title, state.insights.size),
            subtitle = stringResource(R.string.sdepth_profile_insights_sub),
            spacing = 8.dp,
        ) {
            if (state.insights.isEmpty()) {
                Text(
                    text = stringResource(R.string.sdepth_profile_insights_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                Column(modifier = Modifier.fillMaxWidth()) {
                    state.insights.forEachIndexed { index, insight ->
                        if (index > 0) {
                            TownHairline()
                        }
                        val busy = state.deletingInsightId == insight.id
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                TownBadge(
                                    label = insight.dimension.ifBlank { stringResource(R.string.sdepth_profile_insight_general) },
                                    dotColor = colors.infoDot,
                                )
                                Text(
                                    text = insight.statement,
                                    style = TownTheme.typography.body,
                                    color = colors.ink,
                                )
                            }
                            TownCompactButton(
                                label = stringResource(R.string.sdepth_profile_prune),
                                destructive = true,
                                loading = busy,
                                enabled = !busy && state.deletingInsightId == null,
                                fillWidth = false,
                                onClick = { confirmDeleteInsight = insight },
                            )
                        }
                    }
                }
            }
        }
    }

    confirmDeleteInsight?.let { insight ->
        SettingsDepthAsyncConfirmSheet(
            sheetKey = "insight:${insight.id}",
            title = stringResource(R.string.sdepth_profile_prune_title),
            body = insight.statement,
            confirmLabel = stringResource(R.string.sdepth_profile_prune_confirm),
            destructive = true,
            isBusy = state.deletingInsightId == insight.id,
            isStillBusyNow = { controller.state.value.profile.deletingInsightId == insight.id },
            onDismiss = { confirmDeleteInsight = null },
            onConfirm = { controller.deleteInsight(insight.id, prunedToast) },
        )
    }
}
