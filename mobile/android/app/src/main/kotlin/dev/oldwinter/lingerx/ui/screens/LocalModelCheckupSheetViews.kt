package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.Canvas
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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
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
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.LocalHealthApplyStage
import dev.oldwinter.lingerx.core.LocalHealthConflictCode
import dev.oldwinter.lingerx.core.LocalHealthConflictDto
import dev.oldwinter.lingerx.core.LocalHealthDismissVerb
import dev.oldwinter.lingerx.core.LocalHealthFindingDto
import dev.oldwinter.lingerx.core.LocalHealthManualCommandDto
import dev.oldwinter.lingerx.core.LocalHealthMetricDeltaDto
import dev.oldwinter.lingerx.core.LocalHealthOverviewDto
import dev.oldwinter.lingerx.core.LocalHealthParamDiffDto
import dev.oldwinter.lingerx.core.LocalHealthProjection
import dev.oldwinter.lingerx.core.LocalHealthRollbackDriftDialogState
import dev.oldwinter.lingerx.core.LocalHealthTuningSnapshotDto
import dev.oldwinter.lingerx.core.LocalHealthVerificationDto
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale

/**
 * Expert Mode checkup workbench content: evidence micro-sparklines, Before->After Diff,
 * benefit/cost matrix, risk & future auto-apply badges, apply progress, 48h verification,
 * rollback snapshots, and read-only external engine command copy.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun LocalModelCheckupExpertView(
    overview: LocalHealthOverviewDto,
    computerOnline: Boolean,
    loading: Boolean,
    runBusy: Boolean,
    applyBusy: Boolean,
    applyStage: LocalHealthApplyStage,
    rollbackBusy: Boolean,
    dismissBusy: Boolean,
    onRunCheckup: (force: Boolean) -> Unit,
    onApplyFindings: (
        String,
        List<String>,
        Long,
    ) -> Unit,
    onRollbackSnapshot: (snapshotId: String) -> Unit,
    onDismissFinding: (
        String,
        String,
        String?,
        String?,
        String?,
        Int?,
    ) -> Unit,
    onCopyCommandToast: () -> Unit,
) {
    val colors = TownTheme.colors
    val caps = remember(overview, computerOnline) {
        LocalHealthProjection.assessCapabilities(overview, computerOnline)
    }
    val cardKind = remember(overview) { LocalHealthProjection.resolveCardKind(overview) }
    val activeFindings = remember(overview) { LocalHealthProjection.activeFindings(overview) }
    val selectableIds = remember(activeFindings) {
        activeFindings.filter { it.canApplyDirectly }.map { it.findingId }
    }
    var selectedIds by remember(overview.latestReport?.reportId) {
        mutableStateOf(selectableIds.toSet())
    }
    LaunchedEffect(selectableIds) {
        selectedIds = selectedIds.intersect(selectableIds.toSet()).ifEmpty { selectableIds.toSet() }
    }

    LocalHealthGateBanner(gateReason = caps.gateReason)

    if (overview.latestReport?.lowSampleWarning == true) {
        TownNoticeBanner(
            message = stringResource(
                R.string.local_health_low_sample_banner,
                overview.samplingProgress.validTurns,
                overview.samplingProgress.minSampleTurns,
            ),
            isError = false,
            isWarning = true,
        )
    }

    // Header overview strip
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TownBadge(
                    label = checkupStatusLabel(cardKind),
                    dotColor = checkupStatusDotColor(cardKind),
                )
                val bottleneck = overview.latestReport?.primaryBottleneckCode.orEmpty()
                if (bottleneck.isNotBlank()) {
                    TownBadge(label = bottleneckLabel(bottleneck))
                }
            }
            val decodeText = LocalHealthProjection.formatTokPerSec(overview.currentMetrics.decodeTokSAvg)
            val ttftText = LocalHealthProjection.formatTtftSeconds(overview.currentMetrics.ttftMsP50)
            Text(
                text = "$decodeText · TTFT $ttftText",
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkMuted,
            )
        }
        TownCompactButton(
            label = stringResource(if (runBusy) R.string.local_health_running else R.string.local_health_run_now),
            loading = runBusy || loading,
            enabled = caps.canRunCheckup && !runBusy,
            onClick = { onRunCheckup(true) },
        )
    }

    // Active apply progress feedback
    if (applyStage != LocalHealthApplyStage.IDLE) {
        ApplyStageBanner(stage = applyStage)
    }

    // Findings list
    val reportId = overview.latestReport?.reportId.orEmpty()
    if (activeFindings.isEmpty()) {
        Text(
            text = stringResource(R.string.local_health_no_findings_body),
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
        )
    } else {
        Text(
            text = stringResource(R.string.local_health_section_findings, activeFindings.size),
            style = TownTheme.typography.eyebrow.tabular(),
            color = colors.inkMuted,
        )
        activeFindings.forEach { finding ->
            val canSelect = finding.canApplyDirectly && caps.canApplyTuning
            val isChecked = canSelect && finding.findingId in selectedIds
            ExpertFindingCard(
                finding = finding,
                canSelect = canSelect,
                selected = isChecked,
                canDismiss = caps.canDismiss && reportId.isNotBlank() && !dismissBusy,
                onToggleSelect = {
                    if (canSelect) {
                        selectedIds = if (isChecked) {
                            selectedIds - finding.findingId
                        } else {
                            selectedIds + finding.findingId
                        }
                    }
                },
                onIgnore = {
                    onDismissFinding(
                        reportId,
                        LocalHealthDismissVerb.DISMISS,
                        finding.findingId,
                        finding.ruleId,
                        finding.dedupFingerprint,
                        null,
                    )
                },
                onCopyCommandToast = onCopyCommandToast,
            )
        }

        // Apply confirmation bar for writable findings
        val chosenFindings = activeFindings.filter { it.findingId in selectedIds && it.canApplyDirectly }
        if (caps.canApplyTuning && chosenFindings.isNotEmpty() && reportId.isNotBlank()) {
            val requiresReload = chosenFindings.any { it.requiresReload }
            val maxReloadSec = chosenFindings.maxOfOrNull { it.estimatedReloadSec } ?: 0
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(TownTheme.shapes.card)
                    .background(colors.muted)
                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = if (requiresReload) {
                        stringResource(R.string.local_health_apply_reload_hint, maxReloadSec.coerceAtLeast(3))
                    } else {
                        stringResource(R.string.local_health_apply_hot_hint)
                    },
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TownPrimaryButton(
                        label = stringResource(R.string.local_health_apply_selected, chosenFindings.size),
                        loading = applyBusy,
                        enabled = !applyBusy,
                        modifier = Modifier.weight(1f),
                        onClick = {
                            onApplyFindings(
                                reportId,
                                chosenFindings.map { it.findingId },
                                overview.daemonConfigGen,
                            )
                        },
                    )
                    TownCompactButton(
                        label = stringResource(R.string.local_health_snooze_7d),
                        enabled = caps.canDismiss && !dismissBusy,
                        onClick = {
                            onDismissFinding(reportId, LocalHealthDismissVerb.SNOOZE, null, null, null, 7)
                        },
                    )
                }
            }
        }
    }

    // 48h post-tuning verification comparison
    overview.activeVerification?.let { ver ->
        TownHairline(color = colors.borderHairline)
        VerificationComparisonCard(
            verification = ver,
            canRollback = caps.canRollback,
            rollbackBusy = rollbackBusy,
            onRollback = { onRollbackSnapshot(ver.snapshotId) },
        )
    }

    // Snapshots history
    if (overview.snapshots.isNotEmpty()) {
        TownHairline(color = colors.borderHairline)
        Text(
            text = stringResource(R.string.local_health_section_snapshots, overview.snapshots.size),
            style = TownTheme.typography.eyebrow.tabular(),
            color = colors.inkMuted,
        )
        overview.snapshots.take(5).forEach { snap ->
            SnapshotLedgerRow(
                snapshot = snap,
                canRollback = caps.canRollback && snap.canRollback,
                rollbackBusy = rollbackBusy,
                onRollback = { onRollbackSnapshot(snap.snapshotId) },
            )
        }
    }

    // Quiet future auto-apply policy notice
    val policyCopy = if (overview.policy.mode.equals("auto_safe", ignoreCase = true)) {
        stringResource(R.string.local_health_policy_footer_auto)
    } else {
        stringResource(R.string.local_health_policy_footer)
    }
    Text(
        text = policyCopy,
        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
        color = colors.inkSubtle,
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.control)
            .background(colors.muted.copy(alpha = 0.65f))
            .padding(horizontal = 12.dp, vertical = 8.dp),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ExpertFindingCard(
    finding: LocalHealthFindingDto,
    canSelect: Boolean,
    selected: Boolean,
    canDismiss: Boolean,
    onToggleSelect: () -> Unit,
    onIgnore: () -> Unit,
    onCopyCommandToast: () -> Unit,
) {
    val colors = TownTheme.colors
    val context = LocalContext.current

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surfaceElevated)
            .border(
                width = if (selected) 1.dp else 0.75.dp,
                color = if (selected) colors.ink.copy(alpha = 0.45f) else colors.borderHairline,
                shape = TownTheme.shapes.card,
            )
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Header row: selection checkbox + rule title + badges
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (canSelect) Modifier.clickable(role = Role.Checkbox, onClick = onToggleSelect) else Modifier),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (canSelect) {
                Box(
                    modifier = Modifier
                        .size(20.dp)
                        .clip(RoundedCornerShape(5.dp))
                        .background(if (selected) colors.ink else colors.muted)
                        .border(1.dp, if (selected) colors.ink else colors.borderStrong, RoundedCornerShape(5.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) {
                        TownIcon(
                            resId = R.drawable.ic_town_check,
                            contentDescription = null,
                            size = 13.dp,
                            tint = colors.onPrimary,
                        )
                    }
                }
            }
            Text(
                text = ruleExpertTitle(finding.ruleId),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
        }

        // Risk & future auto-apply badges
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownBadge(
                label = if (finding.isCritical) {
                    stringResource(R.string.local_health_status_critical)
                } else {
                    stringResource(R.string.local_health_status_advisory)
                },
                dotColor = if (finding.isCritical) colors.dangerDot else colors.warn,
            )
            TownBadge(label = riskLevelLabel(finding.riskLevel))
            TownBadge(
                label = stringResource(
                    if (finding.isAutoEligible) {
                        R.string.local_health_policy_auto_eligible
                    } else {
                        R.string.local_health_policy_confirm_required
                    },
                ),
                dotColor = if (finding.isAutoEligible) colors.successDot else colors.inkSubtle,
            )
        }

        // Evidence sparkline & numeric chips
        if (finding.sparklinePoints.size >= 2) {
            EvidenceMiniSparkline(
                points = finding.sparklinePoints,
                threshold = finding.sparklineThreshold,
                strokeColor = if (finding.isCritical) colors.danger else colors.warn,
            )
        }
        if (finding.evidenceMetrics.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                finding.evidenceMetrics.forEach { metric ->
                    val label = healthMetricLabel(metric.key)
                    val formatted = LocalHealthProjection.formatMetricValue(metric.value, metric.unit)
                    TownBadge(label = "$label: $formatted")
                }
            }
        }
        if (finding.externalHolders.isNotEmpty()) {
            val holders = finding.externalHolders.joinToString(", ") { h ->
                String.format(Locale.US, "%s (%.1f GiB)", h.name, h.memoryGb)
            }
            Text(
                text = stringResource(R.string.local_health_external_holders, holders),
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkMuted,
            )
        }

        // Before -> After parameter Diff using TownTheme diff semantic tokens
        if (finding.paramDiffs.isNotEmpty()) {
            Text(
                text = stringResource(R.string.local_health_section_diff),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                finding.paramDiffs.forEach { diff ->
                    ParamDiffBlock(diff = diff)
                }
            }
        }

        // Benefit & Cost summary
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .clip(TownTheme.shapes.control)
                    .background(colors.successSoft.copy(alpha = 0.55f))
                    .padding(8.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = stringResource(R.string.local_health_benefit_label),
                    style = TownTheme.typography.badge,
                    color = colors.successText,
                )
                Text(
                    text = benefitLabel(finding.benefitCode),
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkSecondary,
                )
            }
            Column(
                modifier = Modifier
                    .weight(1f)
                    .clip(TownTheme.shapes.control)
                    .background(colors.warnSoft.copy(alpha = 0.55f))
                    .padding(8.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = stringResource(R.string.local_health_cost_label),
                    style = TownTheme.typography.badge,
                    color = colors.warnText,
                )
                Text(
                    text = costLabel(finding.costCode),
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkSecondary,
                )
            }
        }

        // Read-only external engine manual commands or localized UI instructions
        if (finding.manualCommands.isNotEmpty()) {
            val hasShellCommands = finding.manualCommands.any { !it.isUiInstruction }
            Text(
                text = stringResource(
                    if (hasShellCommands) {
                        R.string.local_health_manual_commands_title
                    } else {
                        R.string.local_health_manual_guide_title
                    },
                ),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            finding.manualCommands.forEach { cmd ->
                if (cmd.isUiInstruction) {
                    Text(
                        text = manualInstructionText(cmd),
                        style = TownTheme.typography.meta,
                        color = colors.inkSecondary,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.control)
                            .background(colors.muted.copy(alpha = 0.65f))
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.control)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                } else {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.control)
                            .background(colors.codePlateBg)
                            .border(0.75.dp, colors.codePlateBorder, TownTheme.shapes.control)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = cmd.command,
                            style = TownTheme.typography.meta.copy(fontFamily = FontFamily.Monospace),
                            color = colors.codePlateInk,
                            modifier = Modifier.weight(1f),
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                        TownCompactButton(
                            label = stringResource(R.string.local_health_copy_cmd_btn),
                            onClick = {
                                copyTextToClipboard(context, cmd.command)
                                onCopyCommandToast()
                            },
                        )
                    }
                }
            }
        }

        if (canDismiss) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                TownCompactButton(
                    label = stringResource(R.string.local_health_dismiss_finding),
                    onClick = onIgnore,
                )
            }
        }
    }
}

@Composable
private fun ParamDiffBlock(diff: LocalHealthParamDiffDto) {
    val colors = TownTheme.colors
    val beforeFormatted = LocalHealthProjection.formatDiffValueWithUnit(diff.beforeValue, diff.unit)
    val afterFormatted = LocalHealthProjection.formatDiffValueWithUnit(diff.afterValue, diff.unit)
    val monoStyle = TownTheme.typography.meta.tabular().copy(fontFamily = FontFamily.Monospace)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.control)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.control),
    ) {
        Text(
            text = "- ${diff.knobKey}: $beforeFormatted",
            style = monoStyle,
            color = colors.diffDel,
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.diffDelBg)
                .padding(horizontal = 10.dp, vertical = 4.dp),
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = "+ ${diff.knobKey}: $afterFormatted",
            style = monoStyle,
            color = colors.diffAdd,
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.diffAddBg)
                .padding(horizontal = 10.dp, vertical = 4.dp),
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun EvidenceMiniSparkline(
    points: List<Double>,
    threshold: Double?,
    strokeColor: Color,
) {
    val colors = TownTheme.colors
    Canvas(
        modifier = Modifier
            .fillMaxWidth()
            .height(32.dp)
            .clip(TownTheme.shapes.control)
            .background(colors.muted.copy(alpha = 0.55f))
            .padding(horizontal = 6.dp, vertical = 4.dp),
    ) {
        val allValues = if (threshold != null) points + threshold else points
        val minVal = allValues.minOrNull() ?: 0.0
        val maxVal = allValues.maxOrNull() ?: 1.0
        val span = (maxVal - minVal).takeIf { it > 1e-6 } ?: 1.0

        fun yFor(v: Double): Float {
            val norm = ((v - minVal) / span).toFloat().coerceIn(0f, 1f)
            return size.height * (1f - norm)
        }

        if (threshold != null) {
            val ty = yFor(threshold)
            drawLine(
                color = colors.danger.copy(alpha = 0.55f),
                start = Offset(0f, ty),
                end = Offset(size.width, ty),
                strokeWidth = 1.dp.toPx(),
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 6f), 0f),
            )
        }

        val path = Path()
        val step = size.width / (points.size - 1).coerceAtLeast(1)
        points.forEachIndexed { idx, value ->
            val x = idx * step
            val y = yFor(value)
            if (idx == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(
            path = path,
            color = strokeColor,
            style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round),
        )
    }
}

@Composable
private fun ApplyStageBanner(stage: LocalHealthApplyStage) {
    val colors = TownTheme.colors
    val label = when (stage) {
        LocalHealthApplyStage.SNAPSHOT -> stringResource(R.string.local_health_apply_stage_snapshot)
        LocalHealthApplyStage.WRITING -> stringResource(R.string.local_health_apply_stage_writing)
        LocalHealthApplyStage.RELOADING -> stringResource(R.string.local_health_apply_stage_reloading)
        LocalHealthApplyStage.DONE -> stringResource(R.string.local_health_apply_stage_done)
        LocalHealthApplyStage.IDLE -> return
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.control)
            .background(if (stage == LocalHealthApplyStage.DONE) colors.successSoft else colors.muted)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (stage != LocalHealthApplyStage.DONE) {
            CircularProgressIndicator(
                modifier = Modifier.size(14.dp),
                strokeWidth = 1.8.dp,
                color = colors.ink,
            )
        }
        Text(
            text = label,
            style = TownTheme.typography.meta,
            color = if (stage == LocalHealthApplyStage.DONE) colors.successText else colors.ink,
        )
    }
}

@Composable
internal fun LocalHealthApplyConflictBanner(
    conflict: LocalHealthConflictDto,
    runBusy: Boolean,
    onRerun: () -> Unit,
) {
    val message = when (conflict.code.uppercase(Locale.ROOT)) {
        LocalHealthConflictCode.APPLY_IN_PROGRESS ->
            stringResource(R.string.local_health_conflict_apply_in_progress)
        LocalHealthConflictCode.CONFIG_DRIFTED -> {
            val keys = conflict.driftedKeys.joinToString(", ").ifBlank { "-" }
            stringResource(R.string.local_health_conflict_config_drifted, keys)
        }
        LocalHealthConflictCode.ROLLBACK_IN_PROGRESS ->
            stringResource(R.string.local_health_conflict_rollback_in_progress)
        else -> conflict.message.ifBlank { conflict.code }
    }
    val offerRerun = conflict.code.equals(LocalHealthConflictCode.CONFIG_DRIFTED, ignoreCase = true)
    TownNoticeBanner(
        message = message,
        isError = true,
        actionLabel = if (offerRerun && !runBusy) stringResource(R.string.local_health_run_now) else null,
        onAction = if (offerRerun && !runBusy) onRerun else null,
    )
}

@Composable
private fun VerificationComparisonCard(
    verification: LocalHealthVerificationDto,
    canRollback: Boolean,
    rollbackBusy: Boolean,
    onRollback: () -> Unit,
) {
    val colors = TownTheme.colors
    val verdictLower = verification.verdict.trim().lowercase(Locale.ROOT)
    val isRegressed = verdictLower == "regressed" || verification.rollbackRecommended
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(if (isRegressed) colors.dangerSoft.copy(alpha = 0.45f) else colors.muted)
            .border(
                0.75.dp,
                if (isRegressed) colors.danger.copy(alpha = 0.45f) else colors.borderHairline,
                TownTheme.shapes.card,
            )
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.local_health_section_verification),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            TownBadge(
                label = verificationVerdictLabel(verification),
                dotColor = when (verdictLower) {
                    "improved" -> colors.successDot
                    "regressed" -> colors.dangerDot
                    "collecting" -> colors.infoDot
                    else -> colors.inkSubtle
                },
            )
        }
        verification.deltas.forEach { delta ->
            VerificationDeltaRow(delta = delta)
        }
        if (isRegressed && canRollback) {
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
                onClick = onRollback,
            )
        }
    }
}

@Composable
private fun VerificationDeltaRow(delta: LocalHealthMetricDeltaDto) {
    val colors = TownTheme.colors
    val dir = delta.direction.trim().lowercase(Locale.ROOT)
    val deltaColor = when (dir) {
        "improved" -> colors.successText
        "regressed" -> colors.danger
        else -> colors.inkMuted
    }
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = healthMetricLabel(delta.metricKey),
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        val beforeStr = LocalHealthProjection.formatMetricValue(delta.beforeValue, delta.unit)
        val afterStr = LocalHealthProjection.formatMetricValue(delta.afterValue, delta.unit)
        Text(
            text = "$beforeStr -> $afterStr",
            style = TownTheme.typography.badge.tabular(),
            color = colors.inkMuted,
        )
        val deltaTextStyle = TownTheme.typography.badge.tabular()
        Text(
            text = LocalHealthProjection.formatDeltaPercent(delta.deltaPct),
            style = deltaTextStyle.copy(fontWeight = FontWeight.SemiBold),
            color = deltaColor,
        )
    }
}

@Composable
private fun SnapshotLedgerRow(
    snapshot: LocalHealthTuningSnapshotDto,
    canRollback: Boolean,
    rollbackBusy: Boolean,
    onRollback: () -> Unit,
) {
    val colors = TownTheme.colors
    val statusLower = snapshot.status.trim().lowercase(Locale.ROOT)
    val statusLabel = when (statusLower) {
        "applied" -> stringResource(R.string.local_health_snapshot_status_applied)
        "rolled_back", "rolled_back_on_error" -> stringResource(R.string.local_health_snapshot_status_rolled_back)
        "failed_needs_reconcile" -> stringResource(R.string.local_health_snapshot_status_failed)
        else -> snapshot.status
    }
    val keysSummary = snapshot.paramDiffs.joinToString(", ") { it.knobKey }.ifBlank { snapshot.snapshotId }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.control)
            .background(colors.surfaceElevated)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.control)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = keysSummary,
                style = TownTheme.typography.meta.copy(fontFamily = FontFamily.Monospace),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            TownBadge(
                label = statusLabel,
                dotColor = when (statusLower) {
                    "applied" -> colors.successDot
                    "failed_needs_reconcile" -> colors.dangerDot
                    else -> colors.inkSubtle
                },
            )
        }
        if (canRollback) {
            TownCompactButton(
                label = stringResource(
                    if (rollbackBusy) {
                        R.string.local_health_snapshot_rolling_back
                    } else {
                        R.string.local_health_snapshot_rollback_btn
                    },
                ),
                destructive = true,
                loading = rollbackBusy,
                enabled = !rollbackBusy,
                onClick = onRollback,
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LocalHealthManualDriftConfirmSheet(
    dialog: LocalHealthRollbackDriftDialogState,
    busy: Boolean,
    onDismiss: () -> Unit,
    onSkipDrifted: () -> Unit,
    onForceRestoreAll: () -> Unit,
) {
    val colors = TownTheme.colors
    val keysLabel = dialog.driftedKeys.joinToString(", ").ifBlank { "-" }
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.local_health_conflict_manual_drift_title),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                text = stringResource(R.string.local_health_conflict_manual_drift_body, keysLabel),
                style = TownTheme.typography.body,
                color = colors.inkSecondary,
            )
            TownPrimaryButton(
                label = stringResource(R.string.local_health_conflict_skip_drifted_btn),
                loading = busy,
                enabled = !busy,
                modifier = Modifier.fillMaxWidth(),
                onClick = onSkipDrifted,
            )
            TownDestructiveButton(
                label = stringResource(R.string.local_health_conflict_force_rollback_btn),
                loading = busy,
                enabled = !busy,
                modifier = Modifier.fillMaxWidth(),
                onClick = onForceRestoreAll,
            )
            TownSecondaryButton(
                label = stringResource(R.string.common_cancel),
                enabled = !busy,
                modifier = Modifier.fillMaxWidth(),
                onClick = onDismiss,
            )
        }
    }
}

@Composable
private fun bottleneckLabel(code: String): String = when (code.trim().lowercase(Locale.ROOT)) {
    "kv_cache_bound", "kv_cache_thrash" -> stringResource(R.string.local_health_bottleneck_kv_cache_bound)
    "memory_bw_bound", "decode_too_slow" -> stringResource(R.string.local_health_bottleneck_memory_bw_bound)
    "vram_pressure", "vram_contention", "oom_stepdown", "external_vram_contention", "idle_memory_pressure" ->
        stringResource(R.string.local_health_bottleneck_vram_pressure)
    "thermal_throttled", "thermal_throttle", "thermal_throttling" ->
        stringResource(R.string.local_health_bottleneck_thermal_throttled)
    "prefill_compute_bound", "reasoning_bloat" ->
        stringResource(R.string.local_health_bottleneck_prefill_compute_bound)
    "queue_contention", "cold_load_churn", "standby_starvation", "engine_stall_or_errors" ->
        stringResource(R.string.local_health_bottleneck_queue_contention)
    "healthy", "headroom_upgrade" -> stringResource(R.string.local_health_bottleneck_healthy)
    "idle" -> stringResource(R.string.local_health_bottleneck_idle)
    else -> stringResource(R.string.local_health_bottleneck_unknown)
}

@Composable
private fun riskLevelLabel(level: String): String = when (level.trim().lowercase(Locale.ROOT)) {
    "high" -> stringResource(R.string.local_health_risk_high)
    "medium" -> stringResource(R.string.local_health_risk_medium)
    else -> stringResource(R.string.local_health_risk_low)
}

@Composable
private fun verificationVerdictLabel(ver: LocalHealthVerificationDto): String =
    when (ver.verdict.trim().lowercase(Locale.ROOT)) {
        "collecting" -> stringResource(
            R.string.local_health_verify_collecting,
            ver.postValidTurns,
            ver.minPostTurns.coerceAtLeast(1),
        )
        "improved" -> stringResource(R.string.local_health_verify_improved)
        "neutral" -> stringResource(R.string.local_health_verify_neutral)
        "regressed" -> stringResource(R.string.local_health_verify_regressed)
        "rolled_back" -> stringResource(R.string.local_health_verify_rolled_back)
        else -> stringResource(R.string.local_health_verify_inconclusive)
    }

@Composable
private fun benefitLabel(code: String): String = when (code.trim().lowercase(Locale.ROOT)) {
    "local_health.benefit.reduce_oom_stepdowns", "eliminate_oom_stepdown", "free_unified_memory" ->
        stringResource(R.string.local_health_benefit_reduce_oom_stepdowns)
    "local_health.benefit.reclaim_shared_memory", "reduce_vram_contention" ->
        stringResource(R.string.local_health_benefit_reclaim_shared_memory)
    "local_health.benefit.reduce_foreground_queue_wait", "reduce_queue_wait" ->
        stringResource(R.string.local_health_benefit_reduce_foreground_queue_wait)
    "local_health.benefit.improve_kv_prefix_reuse", "improve_kv_hit" ->
        stringResource(R.string.local_health_benefit_improve_kv_prefix_reuse)
    "local_health.benefit.faster_decode_speed", "boost_decode_speed" ->
        stringResource(R.string.local_health_benefit_faster_decode_speed)
    "local_health.benefit.reduce_reasoning_latency", "trim_reasoning" ->
        stringResource(R.string.local_health_benefit_reduce_reasoning_latency)
    "local_health.benefit.reduce_cold_reload_wait", "reduce_cold_loads" ->
        stringResource(R.string.local_health_benefit_reduce_cold_reload_wait)
    "local_health.benefit.release_idle_memory", "reclaim_idle_memory" ->
        stringResource(R.string.local_health_benefit_release_idle_memory)
    "local_health.benefit.restore_background_tasks", "fix_standby_starvation" ->
        stringResource(R.string.local_health_benefit_restore_background_tasks)
    "local_health.benefit.stabilize_inference_engine", "recover_engine_stability" ->
        stringResource(R.string.local_health_benefit_stabilize_inference_engine)
    "local_health.benefit.prevent_thermal_throttling", "mitigate_thermal" ->
        stringResource(R.string.local_health_benefit_prevent_thermal_throttling)
    "local_health.benefit.higher_model_quality", "upgrade_headroom" ->
        stringResource(R.string.local_health_benefit_higher_model_quality)
    else -> stringResource(R.string.local_health_benefit_generic)
}

@Composable
private fun costLabel(code: String): String = when (code.trim().lowercase(Locale.ROOT)) {
    "local_health.cost.lower_parallelism_or_context", "shorter_context_window", "lower_concurrency" ->
        stringResource(R.string.local_health_cost_lower_parallelism_or_context)
    "local_health.cost.close_heavy_apps_or_shorter_ttl" ->
        stringResource(R.string.local_health_cost_close_heavy_apps_or_shorter_ttl)
    "local_health.cost.background_staggered" ->
        stringResource(R.string.local_health_cost_background_staggered)
    "local_health.cost.earlier_soft_compaction", "slight_context_precision", "minor_long_ctx_precision" ->
        stringResource(R.string.local_health_cost_earlier_soft_compaction)
    "local_health.cost.lighter_model_precision" ->
        stringResource(R.string.local_health_cost_lighter_model_precision)
    "local_health.cost.shorter_chain_of_thought", "lighter_reasoning_default" ->
        stringResource(R.string.local_health_cost_shorter_chain_of_thought)
    "local_health.cost.longer_idle_memory_hold", "longer_idle_retention" ->
        stringResource(R.string.local_health_cost_longer_idle_memory_hold)
    "local_health.cost.occasional_cold_reload", "faster_idle_unload" ->
        stringResource(R.string.local_health_cost_occasional_cold_reload)
    "local_health.cost.wake_or_reroute_background" ->
        stringResource(R.string.local_health_cost_wake_or_reroute_background)
    "local_health.cost.single_slot_or_restart", "engine_reload_required" ->
        stringResource(R.string.local_health_cost_single_slot_or_restart)
    "local_health.cost.longer_cooldown_between_jobs" ->
        stringResource(R.string.local_health_cost_longer_cooldown_between_jobs)
    "local_health.cost.larger_model_footprint", "more_memory_used" ->
        stringResource(R.string.local_health_cost_larger_model_footprint)
    else -> stringResource(R.string.local_health_cost_generic)
}

@Composable
private fun healthMetricLabel(key: String): String = when (key.trim().lowercase(Locale.ROOT)) {
    "oom_stepdown_24h", "oom_stepdown_count" -> stringResource(R.string.local_health_metric_oom_stepdown)
    "eviction_count_24h" -> stringResource(R.string.local_health_metric_eviction_24h)
    "external_vram_share_pct" -> stringResource(R.string.local_health_metric_external_vram_share)
    "external_vram_gb" -> stringResource(R.string.local_health_metric_external_vram_gb)
    "queued_ms_p95" -> stringResource(R.string.local_health_metric_queued_p95)
    "queue_yield_count" -> stringResource(R.string.local_health_metric_queue_yields)
    "cache_hit_rate_pct" -> stringResource(R.string.local_health_metric_cache_hit)
    "kv_used_pct" -> stringResource(R.string.local_health_metric_kv_used)
    "kv_degraded_pct" -> stringResource(R.string.local_health_metric_kv_degraded)
    "decode_tok_s_p50", "decode_tok_s_p50_14d", "decode_tok_s_avg" ->
        stringResource(R.string.local_health_metric_decode_speed)
    "user_cancel_rate_pct" -> stringResource(R.string.local_health_metric_cancel_rate)
    "reasoning_token_ratio_pct" -> stringResource(R.string.local_health_metric_reasoning_share)
    "ttft_ms_p50" -> stringResource(R.string.local_health_metric_ttft_p50)
    "ttft_ms_p95" -> stringResource(R.string.local_health_metric_ttft_p95)
    "cold_load_rate_pct" -> stringResource(R.string.local_health_metric_cold_load_rate)
    "avg_cold_load_ms" -> stringResource(R.string.local_health_metric_avg_cold_load)
    "mem_pressure_hours" -> stringResource(R.string.local_health_metric_mem_pressure_hours)
    "swap_mb" -> stringResource(R.string.local_health_metric_swap_mb)
    "standby_reject_count_7d", "standby_reject_count" ->
        stringResource(R.string.local_health_metric_standby_rejects)
    "standby_reject_rate_6h_pct" -> stringResource(R.string.local_health_metric_standby_reject_rate)
    "omlx_stall_24h", "omlx_stall_count" -> stringResource(R.string.local_health_metric_omlx_stalls)
    "error_rate_24h_pct", "error_rate_pct" -> stringResource(R.string.local_health_metric_error_rate)
    "thermal_throttle_7d", "thermal_throttle_count" ->
        stringResource(R.string.local_health_metric_thermal_throttles)
    "decode_decay_pct" -> stringResource(R.string.local_health_metric_decode_decay)
    "quality_gain" -> stringResource(R.string.local_health_metric_quality_gain)
    else -> stringResource(R.string.local_health_metric_generic)
}

@Composable
internal fun manualInstructionText(cmd: LocalHealthManualCommandDto): String {
    val target = cmd.command.trim().ifBlank { "-" }
    return when (cmd.labelCode.trim().lowercase(Locale.ROOT)) {
        "local_health.manual.lmstudio_reduce_context" ->
            stringResource(R.string.local_health_manual_instruction_lmstudio_ctx, target)
        "local_health.manual.download_lighter_variant" ->
            stringResource(R.string.local_health_manual_instruction_download_lighter, target)
        "local_health.manual.choose_lighter_quant" ->
            stringResource(R.string.local_health_manual_instruction_choose_lighter_quant)
        "local_health.manual.upgrade_higher_quality_variant" ->
            stringResource(R.string.local_health_manual_instruction_upgrade_quality, target)
        else -> target
    }
}
