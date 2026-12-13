package dev.oldwinter.lingerx.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import dev.oldwinter.lingerx.core.LocalHealthApplyStage
import dev.oldwinter.lingerx.core.LocalHealthCardKind
import dev.oldwinter.lingerx.core.LocalHealthCardProjection
import dev.oldwinter.lingerx.core.LocalHealthConflictDto
import dev.oldwinter.lingerx.core.LocalHealthDismissVerb
import dev.oldwinter.lingerx.core.LocalHealthGateReason
import dev.oldwinter.lingerx.core.LocalHealthOverviewDto
import dev.oldwinter.lingerx.core.LocalHealthProjection
import dev.oldwinter.lingerx.core.LocalHealthRollbackDriftDialogState
import dev.oldwinter.lingerx.core.LocalHealthRuleCode
import dev.oldwinter.lingerx.core.LocalHealthSimpleSummaryKind
import dev.oldwinter.lingerx.core.LocalModelsViewDto
import dev.oldwinter.lingerx.core.ModelSourceViewDto
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale

/**
 * Proactive Local Model Health Checkup card placed between ModelSourceCard
 * and LocalModelsCard in LiveComputeSection.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LocalModelCheckupCard(
    overview: LocalHealthOverviewDto?,
    modelSource: ModelSourceViewDto?,
    localModels: LocalModelsViewDto?,
    computerOnline: Boolean,
    runBusy: Boolean,
    rollbackBusy: Boolean,
    onOpenSheet: () -> Unit,
    onRunNow: (force: Boolean) -> Unit,
    onQuickRollback: (snapshotId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val projection = remember(overview, modelSource, localModels, computerOnline) {
        LocalHealthProjection.projectCard(
            overview = overview,
            modelSource = modelSource,
            localModels = localModels,
            computerOnline = computerOnline,
        )
    }
    if (!projection.visible) return

    val simpleMode = LocalModes.current?.session?.simple == true
    val colors = TownTheme.colors
    val telemetry = TownTheme.telemetry
    val haptics = TownTheme.haptics

    if (projection.kind == LocalHealthCardKind.HEALTHY) {
        HealthyCheckupCompactRow(
            projection = projection,
            simpleMode = simpleMode,
            runBusy = runBusy,
            onOpenSheet = onOpenSheet,
            onRunNow = { onRunNow(true) },
            modifier = modifier,
        )
        return
    }

    val isAlertTone = projection.kind == LocalHealthCardKind.CRITICAL ||
        projection.kind == LocalHealthCardKind.REGRESSED
    val surfaceBg = if (isAlertTone) colors.dangerSoft.copy(alpha = 0.45f) else colors.surface
    val borderColor = if (isAlertTone) colors.danger.copy(alpha = 0.45f) else colors.borderHairline

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(surfaceBg)
            .border(0.75.dp, borderColor, TownTheme.shapes.card)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onOpenSheet()
            }
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.local_health_card_title),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            TownBadge(
                label = checkupStatusLabel(projection.kind),
                dotColor = checkupStatusDotColor(projection.kind),
            )
        }

        when (projection.kind) {
            LocalHealthCardKind.COLLECTING -> {
                val summary = if (simpleMode) {
                    stringResource(
                        R.string.local_health_card_collecting_simple,
                        projection.sampleTurns,
                        projection.minSampleTurns,
                    )
                } else {
                    stringResource(
                        R.string.local_health_card_collecting_summary,
                        projection.sampleTurns,
                        projection.minSampleTurns,
                    )
                }
                Text(
                    text = summary,
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                )
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(colors.muted),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth(projection.sampleProgress.coerceAtLeast(0.04f))
                            .fillMaxHeight()
                            .clip(CircleShape)
                            .background(telemetry.weights),
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                ) {
                    TownCompactButton(
                        label = stringResource(
                            if (runBusy) R.string.local_health_running else R.string.local_health_card_try_now,
                        ),
                        loading = runBusy,
                        enabled = projection.capabilities.canRunCheckup && !runBusy,
                        onClick = { onRunNow(true) },
                    )
                }
            }

            LocalHealthCardKind.REGRESSED -> {
                Text(
                    text = stringResource(
                        if (simpleMode) {
                            R.string.local_health_card_regressed_simple
                        } else {
                            R.string.local_health_card_regressed_summary
                        },
                    ),
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val rollbackId = projection.rollbackSnapshotId
                    if (rollbackId != null && projection.capabilities.canRollback) {
                        TownDestructiveButton(
                            label = stringResource(
                                if (rollbackBusy) {
                                    R.string.local_health_snapshot_rolling_back
                                } else {
                                    R.string.local_health_card_one_click_rollback
                                },
                            ),
                            loading = rollbackBusy,
                            enabled = !rollbackBusy,
                            onClick = { onQuickRollback(rollbackId) },
                        )
                    }
                    TownSecondaryButton(
                        label = stringResource(R.string.local_health_card_view_details),
                        onClick = onOpenSheet,
                    )
                }
            }

            LocalHealthCardKind.ADVISORY, LocalHealthCardKind.CRITICAL -> {
                val summaryText = if (simpleMode) {
                    stringResource(
                        R.string.local_health_card_findings_simple,
                        projection.actionableCount.coerceAtLeast(1),
                    )
                } else {
                    stringResource(
                        R.string.local_health_card_findings_summary,
                        projection.actionableCount.coerceAtLeast(1),
                        projection.healthScore,
                    )
                }
                Text(
                    text = summaryText,
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkSecondary,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TownPrimaryButton(
                        label = stringResource(
                            R.string.local_health_card_view_plan,
                            projection.actionableCount.coerceAtLeast(1),
                        ),
                        onClick = onOpenSheet,
                    )
                }
            }

            LocalHealthCardKind.HEALTHY -> Unit
        }
    }
}

@Composable
private fun HealthyCheckupCompactRow(
    projection: LocalHealthCardProjection,
    simpleMode: Boolean,
    runBusy: Boolean,
    onOpenSheet: () -> Unit,
    onRunNow: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val detailLine = if (simpleMode) {
        stringResource(R.string.local_health_card_healthy_simple)
    } else {
        stringResource(
            R.string.local_health_card_healthy_expert,
            projection.windowDays,
            LocalHealthProjection.formatTokPerSec(projection.decodeTokSAvg),
            LocalHealthProjection.formatTtftSeconds(projection.ttftMsP50),
        )
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onOpenSheet()
            }
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(colors.successDot),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = stringResource(R.string.local_health_status_healthy),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = detailLine,
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TownCompactButton(
            label = stringResource(
                if (runBusy) R.string.local_health_running else R.string.local_health_card_manual_checkup,
            ),
            loading = runBusy,
            enabled = projection.capabilities.canRunCheckup && !runBusy,
            onClick = onRunNow,
        )
    }
}

/**
 * Full Local Model Checkup ModalBottomSheet supporting Simple and Expert modes.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LocalModelCheckupSheet(
    overview: LocalHealthOverviewDto,
    computerOnline: Boolean,
    loading: Boolean,
    runBusy: Boolean,
    applyBusy: Boolean,
    applyStage: LocalHealthApplyStage,
    rollbackBusy: Boolean,
    dismissBusy: Boolean,
    error: String?,
    applyConflict: LocalHealthConflictDto?,
    driftDialog: LocalHealthRollbackDriftDialogState?,
    onDismiss: () -> Unit,
    onRunCheckup: (force: Boolean) -> Unit,
    onApplyFindings: (
        reportId: String,
        findingIds: List<String>,
        expectedGen: Long,
    ) -> Unit,
    onRollbackSnapshot: (snapshotId: String, force: Boolean, skipDrifted: Boolean) -> Unit,
    onDismissRollbackDriftDialog: () -> Unit,
    onDismissFinding: (
        reportId: String,
        action: String,
        findingId: String?,
        ruleId: String?,
        dedup: String?,
        snoozeDays: Int?,
    ) -> Unit,
    onCopyCommandToast: () -> Unit,
) {
    val isGlobalSimple = LocalModes.current?.session?.simple == true
    var revealExpertInSimple by remember(overview.computerId) { mutableStateOf(false) }
    val showSimpleView = isGlobalSimple && !revealExpertInSimple

    val subtitle = if (showSimpleView) {
        stringResource(R.string.local_health_sheet_subtitle_simple)
    } else {
        stringResource(
            R.string.local_health_sheet_subtitle_expert,
            overview.healthScore,
            overview.samplingProgress.validTurns,
            overview.samplingProgress.windowDays.coerceAtLeast(1),
        )
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.local_health_sheet_title),
        subtitle = subtitle,
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (!error.isNullOrBlank()) {
                TownNoticeBanner(message = error, isError = true)
            }

            if (applyConflict != null) {
                LocalHealthApplyConflictBanner(
                    conflict = applyConflict,
                    runBusy = runBusy,
                    onRerun = { onRunCheckup(true) },
                )
            }

            if (showSimpleView) {
                LocalModelCheckupSimpleView(
                    overview = overview,
                    computerOnline = computerOnline,
                    runBusy = runBusy,
                    applyBusy = applyBusy,
                    rollbackBusy = rollbackBusy,
                    dismissBusy = dismissBusy,
                    onRunCheckup = onRunCheckup,
                    onApplyFinding = { reportId, findingId ->
                        onApplyFindings(reportId, listOf(findingId), overview.daemonConfigGen)
                    },
                    onRollbackSnapshot = { snapId ->
                        onRollbackSnapshot(snapId, false, false)
                    },
                    onSnoozeReport = { reportId ->
                        onDismissFinding(reportId, LocalHealthDismissVerb.SNOOZE, null, null, null, 7)
                    },
                    onExpandExpert = { revealExpertInSimple = true },
                    onCopyCommandToast = onCopyCommandToast,
                )
            } else {
                if (isGlobalSimple) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                    ) {
                        TownCompactButton(
                            label = stringResource(R.string.local_health_simple_hide_expert),
                            onClick = { revealExpertInSimple = false },
                        )
                    }
                }
                LocalModelCheckupExpertView(
                    overview = overview,
                    computerOnline = computerOnline,
                    loading = loading,
                    runBusy = runBusy,
                    applyBusy = applyBusy,
                    applyStage = applyStage,
                    rollbackBusy = rollbackBusy,
                    dismissBusy = dismissBusy,
                    onRunCheckup = onRunCheckup,
                    onApplyFindings = onApplyFindings,
                    onRollbackSnapshot = { snapId ->
                        onRollbackSnapshot(snapId, false, false)
                    },
                    onDismissFinding = onDismissFinding,
                    onCopyCommandToast = onCopyCommandToast,
                )
            }
        }
    }

    if (driftDialog != null) {
        LocalHealthManualDriftConfirmSheet(
            dialog = driftDialog,
            busy = rollbackBusy,
            onDismiss = onDismissRollbackDriftDialog,
            onSkipDrifted = {
                onRollbackSnapshot(driftDialog.snapshotId, false, true)
            },
            onForceRestoreAll = {
                onRollbackSnapshot(driftDialog.snapshotId, true, false)
            },
        )
    }
}

@Composable
private fun LocalModelCheckupSimpleView(
    overview: LocalHealthOverviewDto,
    computerOnline: Boolean,
    runBusy: Boolean,
    applyBusy: Boolean,
    rollbackBusy: Boolean,
    dismissBusy: Boolean,
    onRunCheckup: (force: Boolean) -> Unit,
    onApplyFinding: (reportId: String, findingId: String) -> Unit,
    onRollbackSnapshot: (snapshotId: String) -> Unit,
    onSnoozeReport: (reportId: String) -> Unit,
    onExpandExpert: () -> Unit,
    onCopyCommandToast: () -> Unit,
) {
    val colors = TownTheme.colors
    val context = LocalContext.current
    val simple = remember(overview, computerOnline) {
        LocalHealthProjection.projectSimpleSheet(overview, computerOnline)
    }

    LocalHealthGateBanner(gateReason = simple.gateReason)

    // 1. Plain-language overall assessment card
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownBadge(
            label = checkupStatusLabel(simple.cardKind),
            dotColor = checkupStatusDotColor(simple.cardKind),
        )
        Text(
            text = simpleSummaryCopy(simple.summaryKind, simple.sampleTurns, simple.minSampleTurns),
            style = TownTheme.typography.body,
            color = colors.ink,
        )
        if (simple.cardKind == LocalHealthCardKind.COLLECTING) {
            TownSecondaryButton(
                label = stringResource(
                    if (runBusy) R.string.local_health_running else R.string.local_health_card_try_now,
                ),
                loading = runBusy,
                enabled = computerOnline && overview.online && overview.viewerIsOwner && !runBusy,
                onClick = { onRunCheckup(true) },
            )
        }
    }

    // 2. Recent verification & one-click undo
    val rollbackId = simple.rollbackSnapshotId
    val verdict = simple.verificationVerdict?.lowercase(Locale.ROOT)
    if (rollbackId != null && (verdict != null || simple.cardKind == LocalHealthCardKind.REGRESSED)) {
        val isRegressed = simple.cardKind == LocalHealthCardKind.REGRESSED || verdict == "regressed"
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(TownTheme.shapes.card)
                .background(if (isRegressed) colors.dangerSoft.copy(alpha = 0.5f) else colors.muted)
                .border(
                    0.75.dp,
                    if (isRegressed) colors.danger.copy(alpha = 0.45f) else colors.borderHairline,
                    TownTheme.shapes.card,
                )
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val verifyCopy = when {
                isRegressed -> stringResource(R.string.local_health_simple_summary_regressed)
                verdict == "improved" -> stringResource(R.string.local_health_simple_verify_improved)
                verdict == "collecting" -> stringResource(R.string.local_health_simple_verify_collecting)
                else -> stringResource(R.string.local_health_simple_verify_neutral)
            }
            Text(
                text = verifyCopy,
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )
            if (simple.canMutate) {
                TownDestructiveButton(
                    label = stringResource(
                        if (rollbackBusy) {
                            R.string.local_health_snapshot_rolling_back
                        } else {
                            R.string.local_health_simple_restore_btn
                        },
                    ),
                    loading = rollbackBusy,
                    enabled = !rollbackBusy,
                    onClick = { onRollbackSnapshot(rollbackId) },
                )
            }
        }
    }

    // 3. Up to 2 intuitive one-click optimization cards
    val reportId = overview.latestReport?.reportId.orEmpty()
    simple.actionCards.forEach { card ->
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(TownTheme.shapes.card)
                .background(colors.surfaceElevated)
                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = ruleSimpleTitle(card.ruleId),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
            )
            Text(
                text = ruleSimpleCost(card.ruleId),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
            if (card.writable && reportId.isNotBlank()) {
                TownPrimaryButton(
                    label = stringResource(
                        if (applyBusy) R.string.local_health_simple_applying_btn else R.string.local_health_simple_apply_btn,
                    ),
                    loading = applyBusy,
                    enabled = !applyBusy,
                    onClick = { onApplyFinding(reportId, card.findingId) },
                )
                Text(
                    text = stringResource(R.string.local_health_simple_backup_note),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                )
            } else if (card.manualCommands.isNotEmpty()) {
                val firstShell = card.manualCommands.firstOrNull { !it.isUiInstruction }
                if (firstShell != null) {
                    TownSecondaryButton(
                        label = stringResource(R.string.local_health_copy_cmd_btn),
                        leadingIconRes = R.drawable.ic_town_copy,
                        onClick = {
                            copyTextToClipboard(context, firstShell.command)
                            onCopyCommandToast()
                        },
                    )
                } else {
                    Text(
                        text = manualInstructionText(card.manualCommands.first()),
                        style = TownTheme.typography.meta,
                        color = colors.inkSecondary,
                    )
                }
            }
        }
    }

    // 4. Snooze & progressive disclosure to Expert details
    TownHairline(color = colors.borderHairline)
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (reportId.isNotBlank() && simple.actionCards.isNotEmpty() && overview.viewerIsOwner && computerOnline) {
            TownCompactButton(
                label = stringResource(R.string.local_health_simple_snooze_btn),
                enabled = !dismissBusy,
                loading = dismissBusy,
                onClick = { onSnoozeReport(reportId) },
            )
        } else {
            Box(Modifier.size(1.dp))
        }
        TownCompactButton(
            label = stringResource(R.string.local_health_simple_show_expert),
            onClick = onExpandExpert,
        )
    }
}

// --- Shared Resource Lookups ---

internal fun copyTextToClipboard(context: android.content.Context, text: String) {
    val cm = context.getSystemService(ClipboardManager::class.java) ?: return
    cm.setPrimaryClip(ClipData.newPlainText("tuning_command", text))
}

@Composable
internal fun checkupStatusLabel(kind: LocalHealthCardKind): String = when (kind) {
    LocalHealthCardKind.COLLECTING -> stringResource(R.string.local_health_status_collecting)
    LocalHealthCardKind.HEALTHY -> stringResource(R.string.local_health_status_healthy)
    LocalHealthCardKind.ADVISORY -> stringResource(R.string.local_health_status_advisory)
    LocalHealthCardKind.CRITICAL -> stringResource(R.string.local_health_status_critical)
    LocalHealthCardKind.REGRESSED -> stringResource(R.string.local_health_status_regressed)
}

@Composable
internal fun checkupStatusDotColor(kind: LocalHealthCardKind): Color {
    val colors = TownTheme.colors
    val telemetry = TownTheme.telemetry
    return when (kind) {
        LocalHealthCardKind.COLLECTING -> telemetry.weights
        LocalHealthCardKind.HEALTHY -> colors.successDot
        LocalHealthCardKind.ADVISORY -> colors.warn
        LocalHealthCardKind.CRITICAL, LocalHealthCardKind.REGRESSED -> colors.dangerDot
    }
}

@Composable
internal fun LocalHealthGateBanner(gateReason: LocalHealthGateReason) {
    val msg = when (gateReason) {
        LocalHealthGateReason.NONE -> return
        LocalHealthGateReason.OFFLINE -> stringResource(R.string.local_health_gate_offline)
        LocalHealthGateReason.NON_OWNER -> stringResource(R.string.local_health_gate_non_owner)
        LocalHealthGateReason.EXTERNAL_READ_ONLY -> stringResource(R.string.local_health_gate_external_readonly)
    }
    TownNoticeBanner(
        message = msg,
        isError = false,
        isWarning = gateReason == LocalHealthGateReason.OFFLINE,
    )
}

@Composable
private fun simpleSummaryCopy(
    kind: LocalHealthSimpleSummaryKind,
    sampleTurns: Int,
    minSampleTurns: Int,
): String = when (kind) {
    LocalHealthSimpleSummaryKind.COLLECTING ->
        stringResource(R.string.local_health_simple_summary_collecting, sampleTurns, minSampleTurns)
    LocalHealthSimpleSummaryKind.HEALTHY -> stringResource(R.string.local_health_simple_summary_healthy)
    LocalHealthSimpleSummaryKind.REGRESSED -> stringResource(R.string.local_health_simple_summary_regressed)
    LocalHealthSimpleSummaryKind.MEMORY_TIGHT -> stringResource(R.string.local_health_simple_summary_memory)
    LocalHealthSimpleSummaryKind.SPEED_SLOW -> stringResource(R.string.local_health_simple_summary_speed)
    LocalHealthSimpleSummaryKind.STABILITY_ISSUE -> stringResource(R.string.local_health_simple_summary_stability)
    LocalHealthSimpleSummaryKind.QUALITY_UPGRADE -> stringResource(R.string.local_health_simple_summary_quality)
}

@Composable
internal fun ruleExpertTitle(ruleId: String): String = when (ruleId.trim().uppercase(Locale.ROOT)) {
    LocalHealthRuleCode.R01_OOM_STEPDOWN -> stringResource(R.string.local_health_rule_r01_expert)
    LocalHealthRuleCode.R02_EXTERNAL_VRAM_CONTENTION -> stringResource(R.string.local_health_rule_r02_expert)
    LocalHealthRuleCode.R03_QUEUE_CONTENTION -> stringResource(R.string.local_health_rule_r03_expert)
    LocalHealthRuleCode.R04_KV_CACHE_THRASH -> stringResource(R.string.local_health_rule_r04_expert)
    LocalHealthRuleCode.R05_DECODE_TOO_SLOW_FOR_TIER -> stringResource(R.string.local_health_rule_r05_expert)
    LocalHealthRuleCode.R06_REASONING_BLOAT -> stringResource(R.string.local_health_rule_r06_expert)
    LocalHealthRuleCode.R07_TTL_TOO_SHORT_COLD_CHURN -> stringResource(R.string.local_health_rule_r07_expert)
    LocalHealthRuleCode.R08_TTL_TOO_LONG_MEM_PRESSURE -> stringResource(R.string.local_health_rule_r08_expert)
    LocalHealthRuleCode.R09_STANDBY_BG_STARVATION -> stringResource(R.string.local_health_rule_r09_expert)
    LocalHealthRuleCode.R10_OMLX_STALL_OR_ERROR_SPIKE -> stringResource(R.string.local_health_rule_r10_expert)
    LocalHealthRuleCode.R11_THERMAL_THROTTLE_SUSTAINED -> stringResource(R.string.local_health_rule_r11_expert)
    LocalHealthRuleCode.R12_HEADROOM_UPGRADE_OPPORTUNITY -> stringResource(R.string.local_health_rule_r12_expert)
    else -> stringResource(R.string.local_health_rule_fallback_expert)
}

@Composable
internal fun ruleSimpleTitle(ruleId: String): String = when (ruleId.trim().uppercase(Locale.ROOT)) {
    LocalHealthRuleCode.R01_OOM_STEPDOWN -> stringResource(R.string.local_health_rule_r01_simple_title)
    LocalHealthRuleCode.R02_EXTERNAL_VRAM_CONTENTION -> stringResource(R.string.local_health_rule_r02_simple_title)
    LocalHealthRuleCode.R03_QUEUE_CONTENTION -> stringResource(R.string.local_health_rule_r03_simple_title)
    LocalHealthRuleCode.R04_KV_CACHE_THRASH -> stringResource(R.string.local_health_rule_r04_simple_title)
    LocalHealthRuleCode.R05_DECODE_TOO_SLOW_FOR_TIER -> stringResource(R.string.local_health_rule_r05_simple_title)
    LocalHealthRuleCode.R06_REASONING_BLOAT -> stringResource(R.string.local_health_rule_r06_simple_title)
    LocalHealthRuleCode.R07_TTL_TOO_SHORT_COLD_CHURN -> stringResource(R.string.local_health_rule_r07_simple_title)
    LocalHealthRuleCode.R08_TTL_TOO_LONG_MEM_PRESSURE -> stringResource(R.string.local_health_rule_r08_simple_title)
    LocalHealthRuleCode.R09_STANDBY_BG_STARVATION -> stringResource(R.string.local_health_rule_r09_simple_title)
    LocalHealthRuleCode.R10_OMLX_STALL_OR_ERROR_SPIKE -> stringResource(R.string.local_health_rule_r10_simple_title)
    LocalHealthRuleCode.R11_THERMAL_THROTTLE_SUSTAINED -> stringResource(R.string.local_health_rule_r11_simple_title)
    LocalHealthRuleCode.R12_HEADROOM_UPGRADE_OPPORTUNITY -> stringResource(R.string.local_health_rule_r12_simple_title)
    else -> stringResource(R.string.local_health_rule_fallback_simple_title)
}

@Composable
internal fun ruleSimpleCost(ruleId: String): String = when (ruleId.trim().uppercase(Locale.ROOT)) {
    LocalHealthRuleCode.R01_OOM_STEPDOWN -> stringResource(R.string.local_health_rule_r01_simple_cost)
    LocalHealthRuleCode.R02_EXTERNAL_VRAM_CONTENTION -> stringResource(R.string.local_health_rule_r02_simple_cost)
    LocalHealthRuleCode.R03_QUEUE_CONTENTION -> stringResource(R.string.local_health_rule_r03_simple_cost)
    LocalHealthRuleCode.R04_KV_CACHE_THRASH -> stringResource(R.string.local_health_rule_r04_simple_cost)
    LocalHealthRuleCode.R05_DECODE_TOO_SLOW_FOR_TIER -> stringResource(R.string.local_health_rule_r05_simple_cost)
    LocalHealthRuleCode.R06_REASONING_BLOAT -> stringResource(R.string.local_health_rule_r06_simple_cost)
    LocalHealthRuleCode.R07_TTL_TOO_SHORT_COLD_CHURN -> stringResource(R.string.local_health_rule_r07_simple_cost)
    LocalHealthRuleCode.R08_TTL_TOO_LONG_MEM_PRESSURE -> stringResource(R.string.local_health_rule_r08_simple_cost)
    LocalHealthRuleCode.R09_STANDBY_BG_STARVATION -> stringResource(R.string.local_health_rule_r09_simple_cost)
    LocalHealthRuleCode.R10_OMLX_STALL_OR_ERROR_SPIKE -> stringResource(R.string.local_health_rule_r10_simple_cost)
    LocalHealthRuleCode.R11_THERMAL_THROTTLE_SUSTAINED -> stringResource(R.string.local_health_rule_r11_simple_cost)
    LocalHealthRuleCode.R12_HEADROOM_UPGRADE_OPPORTUNITY -> stringResource(R.string.local_health_rule_r12_simple_cost)
    else -> stringResource(R.string.local_health_rule_fallback_simple_cost)
}
