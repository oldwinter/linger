package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.CompanionHealthDto
import dev.oldwinter.lingerx.core.CompanionStatusDto
import dev.oldwinter.lingerx.core.ForceLoadDialogState
import dev.oldwinter.lingerx.core.LocalComputerDto
import dev.oldwinter.lingerx.core.LocalModelDto
import dev.oldwinter.lingerx.core.LocalModelPoolDto
import dev.oldwinter.lingerx.core.LocalModelViewDto
import dev.oldwinter.lingerx.core.LocalModelsViewDto
import dev.oldwinter.lingerx.core.MakeRoomDialogState
import dev.oldwinter.lingerx.core.MemoryLedgerMapper
import dev.oldwinter.lingerx.core.OpsController
import dev.oldwinter.lingerx.core.OpsMemoryMath
import dev.oldwinter.lingerx.core.OpsModelSourceHelper
import dev.oldwinter.lingerx.core.OpsUiState
import dev.oldwinter.lingerx.core.RemoveModelDialogState
import dev.oldwinter.lingerx.core.SystemTelemetryViewDto
import dev.oldwinter.lingerx.core.TelemetryFormat
import dev.oldwinter.lingerx.ui.components.HardwareMemoryLedgerSection
import dev.oldwinter.lingerx.ui.components.LocalModelSpecChips
import dev.oldwinter.lingerx.ui.components.OmlxCacheStrip
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.UsageSummaryStrip
import dev.oldwinter.lingerx.ui.components.formatByokBackendLabel
import dev.oldwinter.lingerx.ui.components.inferLocalByokBackend
import dev.oldwinter.lingerx.ui.theme.TownNaturePalette
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale
import kotlin.math.roundToInt

@Composable
fun LiveComputeSection(
    ui: OpsUiState,
    controller: OpsController,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    val modelTargetId = ui.modelTargetId
    val scanDonePattern = stringResource(R.string.ops_compute_scan_done)
    val removedComputerPattern = stringResource(R.string.ops_compute_toast_computer_removed)
    val sourceUpdatedPattern = stringResource(R.string.ops_compute_toast_source_updated)
    val modelAcceptedPattern = stringResource(R.string.ops_models_toast_accepted)
    val recheckDoneToast = stringResource(R.string.ops_models_recheck_done)
    val grantRevokedToast = stringResource(R.string.ops_grants_revoked_toast)
    val pairingStartedNotice = stringResource(R.string.ops_browser_notice_pairing_started)
    val browserConnectedNotice = stringResource(R.string.ops_browser_notice_connected)

    val sourceLocalLabel = stringResource(R.string.ops_compute_source_local)
    val sourceSubLabel = stringResource(R.string.ops_compute_source_subscription)
    val sourceByokLabel = stringResource(R.string.ops_compute_source_byok)
    val checkupDoneToast = stringResource(R.string.local_health_run_done_toast)
    val checkupAppliedToast = stringResource(R.string.local_health_applied_toast)
    val checkupRolledBackToast = stringResource(R.string.local_health_rolled_back_toast)
    val checkupDismissedToast = stringResource(R.string.local_health_dismissed_toast)
    val checkupCmdCopiedToast = stringResource(R.string.local_health_cmd_copied_toast)

    LazyColumn(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (!ui.computeError.isNullOrBlank()) {
            item(key = "compute_error") {
                TownNoticeBanner(
                    message = if (ui.selectedComputerId.isBlank()) ui.computeError else stringResource(
                        R.string.ops_compute_target_error,
                        ui.activeComputer?.displayName?.ifBlank { null } ?: ui.selectedComputerId,
                    ),
                    isError = true,
                    actionLabel = stringResource(R.string.ops_agents_retry),
                    onAction = { controller.refreshCompute() },
                )
            }
        }

        if (ui.computeLoading && !ui.computeLoaded && ui.computers.isEmpty() && ui.companionStatus == null) {
            item(key = "compute_loading") {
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
        } else {
            // 1. Desktop Companion Host Health Summary
            if (ui.companionStatus != null || ui.companionHealth != null) {
                item(key = "companion_host") {
                    DesktopCompanionHostCard(
                        status = ui.companionStatus,
                        health = ui.companionHealth,
                        rttMs = ui.rttMs,
                    )
                }
            }

            // 1b. 7-Day Usage & Local Savings Summary Strip
            ui.usageSummary?.let { summary ->
                item(key = "usage_summary") {
                    UsageSummaryStrip(summary = summary)
                }
            }

            // 2. Local Computers Selector & Cards
            item(key = "local_computers") {
                LocalComputersCard(
                    computers = ui.computers,
                    selectedComputerId = ui.activeComputerId,
                    scanBusyComputerId = ui.scanBusyComputerId,
                    scanResultComputerId = ui.scanResultComputerId,
                    scanResultCount = ui.scanResultCount,
                    onSelectComputer = {
                        haptics?.tick()
                        controller.selectComputer(it)
                    },
                    onOpenPermissions = { controller.openPermissionsSheet(it) },
                    onOpenBrowser = { controller.openBrowserSheet(it) },
                    onScanSkills = { cid ->
                        controller.scanComputerSkills(cid) { count ->
                            String.format(scanDonePattern, count)
                        }
                    },
                    onRemoveComputer = { controller.requestRemoveComputer(it) },
                )
            }

            // 3. Model Source & BYOK Switcher
            if (ui.computeLoading) {
                item(key = "models_loading") {
                    Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp, color = colors.ink)
                    }
                }
            } else if (modelTargetId != null && ui.modelSource != null) {
                item(key = "model_source") {
                    ModelSourceCard(
                        ui = ui,
                        onSwitchLocal = {
                            controller.switchModelSource(
                                computerId = modelTargetId,
                                mode = "local",
                                runtime = "pi",
                                successToast = String.format(sourceUpdatedPattern, sourceLocalLabel),
                            )
                        },
                        onSwitchSubscription = { rt ->
                            controller.switchModelSource(
                                computerId = modelTargetId,
                                mode = "subscription",
                                runtime = rt,
                                successToast = String.format(sourceUpdatedPattern, sourceSubLabel),
                            )
                        },
                        onOpenByok = { controller.openByokSheet(modelTargetId) },
                    )
                }
            }

            // 3b. Proactive Local Model Health Checkup Card
            val healthOverview = ui.localHealthOverview
            if (modelTargetId != null && healthOverview != null) {
                item(key = "local_health_checkup") {
                    LocalModelCheckupCard(
                        overview = healthOverview,
                        modelSource = ui.modelSource,
                        localModels = ui.localModels,
                        computerOnline = ui.activeComputer?.isOnline ?: healthOverview.online,
                        runBusy = ui.localHealthRunBusy,
                        rollbackBusy = ui.localHealthRollbackBusy,
                        onOpenSheet = { controller.openLocalHealthSheet(modelTargetId) },
                        onRunNow = { force ->
                            controller.runLocalHealthCheckup(
                                computerId = modelTargetId,
                                force = force,
                                doneToast = checkupDoneToast,
                            )
                        },
                        onQuickRollback = { snapshotId ->
                            controller.rollbackLocalHealthTuning(
                                computerId = modelTargetId,
                                snapshotId = snapshotId,
                                rolledBackToast = checkupRolledBackToast,
                            )
                        },
                    )
                }
            }

            // 4. Local Models Manager
            val localModels = ui.localModels
            if (modelTargetId != null && localModels != null) {
                item(key = "local_models") {
                    LocalModelsCard(
                        view = localModels,
                        systemTelemetry = ui.systemTelemetry,
                        recheckBusy = ui.recheckBusy,
                        modelBusyActions = ui.modelBusyActions,
                        onRecheck = {
                            controller.recheckLocalModels(
                                computerId = modelTargetId,
                                doneToast = recheckDoneToast,
                            )
                        },
                        onModelAction = { mod, action ->
                            controller.actOnLocalModel(
                                computerId = modelTargetId,
                                modelId = mod.id,
                                modelName = mod.displayName,
                                action = action,
                                acceptedToast = { name -> String.format(modelAcceptedPattern, name) },
                            )
                        },
                        onRequestMakeRoom = { mod, unloadIds, unloadNames, shortfall ->
                            controller.openMakeRoomDialog(
                                MakeRoomDialogState(
                                    computerId = modelTargetId,
                                    modelId = mod.id,
                                    modelName = mod.displayName,
                                    unloadIds = unloadIds,
                                    unloadNames = unloadNames,
                                    shortfallBytes = shortfall,
                                ),
                            )
                        },
                        onRequestForceLoad = { mod ->
                            controller.openForceLoadDialog(
                                ForceLoadDialogState(
                                    computerId = modelTargetId,
                                    modelId = mod.id,
                                    modelName = mod.displayName,
                                    shortfallBytes = mod.errorShortfallBytes,
                                    pool = mod.error?.pool.orEmpty(),
                                ),
                            )
                        },
                        onRequestRemove = { mod ->
                            controller.openRemoveModelDialog(
                                RemoveModelDialogState(
                                    computerId = modelTargetId,
                                    modelId = mod.id,
                                    modelName = mod.displayName,
                                ),
                            )
                        },
                    )
                }
            }
        }
    }

    // --- Modal Sheets ---

    val permCid = ui.permissionsComputerId
    if (permCid != null) {
        ComputerPermissionsSheet(
            computerId = permCid,
            loading = ui.permissionsLoading,
            status = ui.permissionsStatus,
            busyKey = ui.permissionsBusyKey,
            appGrants = ui.appGrants,
            revokingGrantId = ui.revokingGrantId,
            error = ui.permissionsError,
            onDismiss = { controller.dismissPermissionsSheet() },
            onActPermission = { subj, permId, action ->
                controller.actOnPermission(permCid, subj, permId, action)
            },
            onRevokeGrant = { grantId ->
                controller.revokeAppGrant(permCid, grantId, grantRevokedToast)
            },
        )
    }

    val browserCid = ui.browserComputerId
    if (browserCid != null) {
        ComputerBrowserSheet(
            computerId = browserCid,
            loading = ui.browserLoading,
            status = ui.browserStatus,
            busy = ui.browserBusy,
            error = ui.browserError,
            notice = ui.browserNotice,
            onDismiss = { controller.dismissBrowserSheet() },
            onRefresh = { controller.refreshBrowserStatus(browserCid) },
            onStartPairing = { prof ->
                controller.startBrowserPairing(browserCid, prof, pairingStartedNotice)
            },
            onCancelPairing = { controller.cancelBrowserPairing(browserCid) },
            onConnectToken = { tok, prof ->
                controller.connectBrowserWithToken(browserCid, tok, prof, browserConnectedNotice)
            },
            onDisconnect = { controller.disconnectBrowser(browserCid) },
            onDismissBanners = { controller.clearBrowserBanners() },
        )
    }

    if (ui.byokSheetOpen && modelTargetId != null) {
        ByokConfigSheet(
            status = ui.modelSource?.status,
            busy = ui.byokBusy,
            testResult = ui.byokTestResult,
            error = ui.byokError,
            providerModels = ui.byokProviderModels,
            detectedBackend = ui.byokDetectedBackend,
            browserOpen = ui.byokBrowserSheetOpen,
            onDismiss = { controller.dismissByokSheet() },
            onDismissBrowser = { controller.dismissByokBrowserSheet() },
            onTestConnection = { draft ->
                controller.testByokConnection(modelTargetId, draft)
            },
            onBrowseModels = { draft ->
                controller.fetchByokProviderModels(modelTargetId, draft)
            },
            onApplyByok = { draft ->
                controller.switchModelSource(
                    computerId = modelTargetId,
                    mode = "byok",
                    runtime = draft.runtime,
                    byok = draft.toByokInput(),
                    closeByokOnSuccess = true,
                    successToast = String.format(sourceUpdatedPattern, sourceByokLabel),
                )
            },
        )
    }

    ui.makeRoomDialog?.takeIf { it.computerId == modelTargetId }?.let { dlg ->
        MakeRoomLoadSheet(
            dialog = dlg,
            busy = ui.modelBusyActions.containsKey(dlg.modelId),
            onDismiss = { controller.dismissMakeRoomDialog() },
            onConfirm = {
                controller.actOnLocalModel(
                    computerId = dlg.computerId,
                    modelId = dlg.modelId,
                    modelName = dlg.modelName,
                    action = "load",
                    unloadFirst = dlg.unloadIds,
                    force = false,
                    acceptedToast = { name -> String.format(modelAcceptedPattern, name) },
                )
            },
        )
    }

    ui.forceLoadDialog?.takeIf { it.computerId == modelTargetId }?.let { dlg ->
        ForceLoadConfirmSheet(
            dialog = dlg,
            busy = ui.modelBusyActions.containsKey(dlg.modelId),
            onDismiss = { controller.dismissForceLoadDialog() },
            onConfirm = {
                controller.actOnLocalModel(
                    computerId = dlg.computerId,
                    modelId = dlg.modelId,
                    modelName = dlg.modelName,
                    action = "load",
                    unloadFirst = emptyList(),
                    force = true,
                    acceptedToast = { name -> String.format(modelAcceptedPattern, name) },
                )
            },
        )
    }

    ui.removeModelDialog?.takeIf { it.computerId == modelTargetId }?.let { dlg ->
        RemoveModelConfirmSheet(
            dialog = dlg,
            busy = ui.modelBusyActions.containsKey(dlg.modelId),
            onDismiss = { controller.dismissRemoveModelDialog() },
            onConfirm = {
                controller.actOnLocalModel(
                    computerId = dlg.computerId,
                    modelId = dlg.modelId,
                    modelName = dlg.modelName,
                    action = "remove",
                    acceptedToast = { name -> String.format(modelAcceptedPattern, name) },
                )
            },
        )
    }

    ui.removeComputerTarget?.let { comp ->
        RemoveComputerConfirmSheet(
            computer = comp,
            busy = ui.removeComputerBusy,
            onDismiss = { controller.dismissRemoveComputer() },
            onConfirm = {
                controller.confirmRemoveComputer { name ->
                    String.format(removedComputerPattern, name)
                }
            },
        )
    }

    val sheetHealthOverview = ui.localHealthOverview
    if (ui.localHealthSheetOpen && modelTargetId != null && sheetHealthOverview != null) {
        LocalModelCheckupSheet(
            overview = sheetHealthOverview,
            computerOnline = ui.activeComputer?.isOnline ?: sheetHealthOverview.online,
            loading = ui.localHealthLoading,
            runBusy = ui.localHealthRunBusy,
            applyBusy = ui.localHealthApplyBusy,
            applyStage = ui.localHealthApplyStage,
            rollbackBusy = ui.localHealthRollbackBusy,
            dismissBusy = ui.localHealthDismissBusy,
            error = ui.localHealthError,
            applyConflict = ui.localHealthApplyConflict,
            driftDialog = ui.localHealthRollbackDriftDialog,
            onDismiss = { controller.dismissLocalHealthSheet() },
            onRunCheckup = { force ->
                controller.runLocalHealthCheckup(
                    computerId = modelTargetId,
                    force = force,
                    doneToast = checkupDoneToast,
                )
            },
            onApplyFindings = { reportId, findingIds, expectedGen ->
                controller.applyLocalHealthTuning(
                    computerId = modelTargetId,
                    reportId = reportId,
                    findingIds = findingIds,
                    expectedDaemonConfigGen = expectedGen,
                    appliedToast = checkupAppliedToast,
                )
            },
            onRollbackSnapshot = { snapshotId, force, skipDrifted ->
                controller.rollbackLocalHealthTuning(
                    computerId = modelTargetId,
                    snapshotId = snapshotId,
                    force = force,
                    skipDriftedKeys = skipDrifted,
                    rolledBackToast = checkupRolledBackToast,
                )
            },
            onDismissRollbackDriftDialog = { controller.dismissLocalHealthRollbackDriftDialog() },
            onDismissFinding = { reportId, action, findingId, ruleId, dedup, snoozeDays ->
                controller.dismissLocalHealthFinding(
                    computerId = modelTargetId,
                    reportId = reportId,
                    action = action,
                    findingId = findingId,
                    ruleId = ruleId,
                    dedupFingerprint = dedup,
                    snoozeDays = snoozeDays,
                    doneToast = checkupDismissedToast,
                )
            },
            onCopyCommandToast = { controller.toastCallback(checkupCmdCopiedToast) },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DesktopCompanionHostCard(
    status: CompanionStatusDto?,
    health: CompanionHealthDto?,
    rttMs: Int,
) {
    val colors = TownTheme.colors
    val hostName = status?.hostName?.takeIf { it.isNotBlank() }
        ?: health?.hostName.orEmpty()
    val rawVer = status?.desktopVersion?.takeIf { it.isNotBlank() }
        ?: health?.desktopVersion.orEmpty()
    val formattedVer = if (rawVer.isNotEmpty() && rawVer[0].isDigit()) "v$rawVer" else rawVer
    val subtitleParts = buildList {
        if (hostName.isNotBlank()) add(hostName)
        if (formattedVer.isNotBlank()) add(formattedVer)
        if (rttMs > 0) add(stringResource(R.string.ops_compute_rtt_ms, rttMs))
    }

    val daemonOk = status?.isDaemonConnected ?: (health?.ok == true)
    val degraded = status?.localModelsDegraded == true
    val badgeDot = if (degraded || !daemonOk) colors.warn else colors.successDot
    val runtimeLabel = status?.runtimeState?.takeIf { it.isNotBlank() }
        ?: if (health?.ok == true) stringResource(R.string.ops_compute_status_online) else stringResource(R.string.ops_compute_status_offline)

    OpsComputeCard(
        title = stringResource(R.string.ops_compute_desktop_title),
        subtitle = subtitleParts.joinToString(" · "),
        trailing = {
            TownBadge(label = runtimeLabel, dotColor = badgeDot)
        },
    ) {
        if (status != null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.muted)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp)),
            ) {
                Row(modifier = Modifier.fillMaxWidth()) {
                    TelemetryCell(
                        text = stringResource(R.string.ops_compute_daemon_label, status.daemonConnection.ifBlank { "-" }),
                        dotColor = if (daemonOk) colors.successDot else colors.warn,
                        modifier = Modifier.weight(1f),
                    )
                    Box(
                        modifier = Modifier
                            .width(0.5.dp)
                            .height(36.dp)
                            .background(colors.borderHairline),
                    )
                    TelemetryCell(
                        text = stringResource(R.string.ops_compute_server_label, status.localServerPhase.ifBlank { "-" }),
                        dotColor = colors.infoDot,
                        modifier = Modifier.weight(1f),
                    )
                }
                TownHairline(color = colors.borderHairline)
                Row(modifier = Modifier.fillMaxWidth()) {
                    TelemetryCell(
                        text = stringResource(R.string.ops_compute_active_ops, status.activeOperations),
                        dotColor = colors.ink,
                        modifier = Modifier.weight(1f),
                    )
                    Box(
                        modifier = Modifier
                            .width(0.5.dp)
                            .height(36.dp)
                            .background(colors.borderHairline),
                    )
                    TelemetryCell(
                        text = stringResource(R.string.ops_compute_url_label, serverUrlModeLabel(status.serverUrlMode)),
                        dotColor = colors.inkSubtle,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        val tel = health?.hostTelemetry
        if (tel != null && (tel.cpuCount > 0 || tel.memoryTotalBytes > 0L)) {
            Text(
                text = stringResource(
                    R.string.ops_compute_host_telemetry,
                    tel.cpuCount,
                    String.format(Locale.US, "%.2f", tel.loadAvg1m),
                    OpsMemoryMath.formatBytes(tel.memoryUsedBytes),
                    OpsMemoryMath.formatBytes(tel.memoryTotalBytes),
                ),
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
        }

        if (status?.preventSleep == true || degraded) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (status?.preventSleep == true) {
                    TownBadge(
                        label = stringResource(R.string.ops_compute_awake_guard),
                        dotColor = colors.successDot,
                    )
                }
                if (degraded) {
                    TownBadge(
                        label = stringResource(R.string.ops_compute_models_degraded),
                        dotColor = colors.warn,
                    )
                }
            }
        }

        val pairedCount = status?.pairedDevicesCount ?: 0
        if (pairedCount > 0) {
            Text(
                text = stringResource(
                    if (pairedCount == 1) R.string.ops_compute_paired_device_one else R.string.ops_compute_paired_devices,
                    pairedCount,
                ),
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkSubtle,
            )
        }
    }
}

@Composable
private fun TelemetryCell(
    text: String,
    dotColor: Color,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Row(
        modifier = modifier.padding(horizontal = 10.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = text,
            style = TownTheme.typography.badge.tabular(),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LocalComputersCard(
    computers: List<LocalComputerDto>,
    selectedComputerId: String,
    scanBusyComputerId: String?,
    scanResultComputerId: String?,
    scanResultCount: Int?,
    onSelectComputer: (String) -> Unit,
    onOpenPermissions: (String) -> Unit,
    onOpenBrowser: (String) -> Unit,
    onScanSkills: (String) -> Unit,
    onRemoveComputer: (LocalComputerDto) -> Unit,
) {
    val colors = TownTheme.colors

    OpsComputeCard(
        title = stringResource(R.string.ops_compute_computers_title, computers.size),
        subtitle = stringResource(R.string.ops_compute_computers_subtitle),
    ) {
        if (computers.isEmpty()) {
            Text(
                text = stringResource(R.string.ops_compute_computers_empty),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
            return@OpsComputeCard
        }

        if (computers.size > 1) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                computers.forEach { comp ->
                    TownFilterChip(
                        label = comp.displayName.ifBlank { comp.computerId },
                        selected = comp.computerId == selectedComputerId,
                        onClick = { onSelectComputer(comp.computerId) },
                    )
                }
            }
        }

        computers.forEachIndexed { idx, comp ->
            if (idx > 0) {
                TownHairline(color = colors.borderHairline)
            }
            val isSelected = comp.computerId == selectedComputerId
            val scanning = scanBusyComputerId == comp.computerId

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(if (isSelected) colors.muted.copy(alpha = 0.7f) else Color.Transparent)
                    .clickable(role = Role.Button) { onSelectComputer(comp.computerId) }
                    .padding(vertical = 8.dp, horizontal = if (isSelected) 8.dp else 0.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(RoundedCornerShape(9.dp))
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(9.dp)),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_cpu,
                            contentDescription = null,
                            size = 17.dp,
                            tint = colors.ink,
                        )
                    }
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = comp.displayName.ifBlank { comp.computerId },
                            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val computerMetaRes = when {
                            comp.activeOperations == 1 && comp.runtimes.size == 1 ->
                                R.string.ops_compute_computer_meta_singular
                            comp.activeOperations == 1 ->
                                R.string.ops_compute_computer_meta_task_singular_runtime_plural
                            comp.runtimes.size == 1 ->
                                R.string.ops_compute_computer_meta_task_plural_runtime_singular
                            else -> R.string.ops_compute_computer_meta
                        }
                        Text(
                            text = stringResource(
                                computerMetaRes,
                                comp.activeOperations,
                                comp.runtimes.size,
                            ),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    TownBadge(
                        label = stringResource(
                            if (comp.isOnline) R.string.ops_compute_status_online else R.string.ops_compute_status_offline,
                        ),
                        dotColor = if (comp.isOnline) colors.successDot else colors.warn,
                    )
                }

                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    TownCompactButton(
                        label = stringResource(R.string.ops_compute_permissions_btn),
                        leadingIconRes = R.drawable.ic_town_shield,
                        onClick = { onOpenPermissions(comp.computerId) },
                    )
                    TownCompactButton(
                        label = stringResource(R.string.ops_compute_chrome_link_btn),
                        leadingIconRes = R.drawable.ic_town_globe,
                        onClick = { onOpenBrowser(comp.computerId) },
                    )
                    TownCompactButton(
                        label = stringResource(
                            if (scanning) R.string.ops_compute_scanning_skills else R.string.ops_compute_scan_skills_btn,
                        ),
                        leadingIconRes = R.drawable.ic_town_sparkles,
                        loading = scanning,
                        enabled = !scanning,
                        onClick = { onScanSkills(comp.computerId) },
                    )
                    TownCompactButton(
                        label = stringResource(R.string.ops_compute_remove_computer_btn),
                        leadingIconRes = R.drawable.ic_town_trash,
                        destructive = true,
                        onClick = { onRemoveComputer(comp) },
                    )
                }

                if (scanResultComputerId == comp.computerId && scanResultCount != null) {
                    Text(
                        text = stringResource(R.string.ops_compute_scan_done, scanResultCount),
                        style = TownTheme.typography.badge,
                        color = colors.successText,
                    )
                }
            }
        }
    }
}

@Composable
private fun ModelSourceCard(
    ui: OpsUiState,
    onSwitchLocal: () -> Unit,
    onSwitchSubscription: (String) -> Unit,
    onOpenByok: () -> Unit,
) {
    val colors = TownTheme.colors
    val activeCid = ui.activeComputerId
    val msMode = ui.modelSource?.status?.mode?.lowercase(Locale.ROOT)?.ifBlank { "local" } ?: "local"
    val notConfigured = stringResource(R.string.ops_compute_not_configured)
    val msModel = OpsMemoryMath.resolveFriendlyModelName(
        raw = ui.modelSource?.status?.runtimeModel.orEmpty(),
        localModels = ui.localModels,
        fallback = notConfigured,
    )
    val modeLabel = when (msMode) {
        "subscription" -> stringResource(R.string.ops_compute_source_subscription)
        "byok" -> stringResource(R.string.ops_compute_source_byok)
        else -> stringResource(R.string.ops_compute_source_local)
    }

    val effectiveSubRt = remember(ui.modelSource, ui.computers, activeCid, ui.savedSubscriptionRuntime) {
        OpsModelSourceHelper.effectiveSubscriptionRuntime(
            modelSource = ui.modelSource,
            computers = ui.computers,
            selectedComputerId = activeCid,
            savedRuntime = ui.savedSubscriptionRuntime,
        )
    }

    OpsComputeCard(
        title = stringResource(R.string.ops_compute_source_title),
        subtitle = stringResource(R.string.ops_compute_source_active, modeLabel, msModel),
        trailing = {
            TownBadge(label = modeLabel, dotColor = colors.ink)
        },
    ) {
        TownSegmentedPill(
            options = listOf(
                "local" to stringResource(R.string.ops_compute_source_local),
                "subscription" to stringResource(R.string.ops_compute_source_subscription),
                "byok" to stringResource(R.string.ops_compute_source_byok),
            ),
            selectedKey = msMode,
            onSelect = { next ->
                if (activeCid.isBlank() || ui.modelSourceBusy) return@TownSegmentedPill
                when (next) {
                    "byok" -> onOpenByok()
                    "subscription" -> if (msMode != "subscription") onSwitchSubscription(effectiveSubRt)
                    else -> if (msMode != "local") onSwitchLocal()
                }
            },
            width = null,
            modifier = Modifier.fillMaxWidth(),
        )

        if (msMode == "subscription") {
            TownSegmentedPill(
                options = listOf(
                    "claude" to stringResource(R.string.ops_compute_harness_claude),
                    "codex" to stringResource(R.string.ops_compute_harness_codex),
                ),
                selectedKey = effectiveSubRt,
                onSelect = { nextRt ->
                    if (activeCid.isNotBlank() && !ui.modelSourceBusy && nextRt != effectiveSubRt) {
                        onSwitchSubscription(nextRt)
                    }
                },
                width = null,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        if (msMode == "byok") {
            val detected = ui.byokDetectedBackend?.takeIf { it.isNotBlank() }
                ?: inferLocalByokBackend(ui.modelSource?.status?.byok?.baseUrl)
            if (!detected.isNullOrBlank()) {
                TownBadge(
                    label = stringResource(R.string.telemetry_byok_backend_badge, formatByokBackendLabel(detected)),
                    dotColor = TownTheme.telemetry.weights,
                )
            }
        }

        TownSecondaryButton(
            label = stringResource(R.string.ops_compute_configure_byok),
            leadingIconRes = R.drawable.ic_town_settings,
            enabled = activeCid.isNotBlank() && !ui.modelSourceBusy,
            loading = ui.modelSourceBusy,
            onClick = onOpenByok,
            modifier = Modifier.fillMaxWidth(),
        )

        if (!ui.modelSourceError.isNullOrBlank()) {
            TownNoticeBanner(message = ui.modelSourceError, isError = true)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LocalModelsCard(
    view: LocalModelsViewDto,
    systemTelemetry: SystemTelemetryViewDto?,
    recheckBusy: Boolean,
    modelBusyActions: Map<String, String>,
    onRecheck: () -> Unit,
    onModelAction: (LocalModelDto, String) -> Unit,
    onRequestMakeRoom: (LocalModelDto, List<String>, List<String>, Long) -> Unit,
    onRequestForceLoad: (LocalModelDto) -> Unit,
    onRequestRemove: (LocalModelDto) -> Unit,
) {
    val colors = TownTheme.colors
    val loadedModels = remember(view) { OpsMemoryMath.loadedModels(view) }
    val memoryLedger = remember(systemTelemetry, view.pools) {
        val hw = systemTelemetry?.telemetry?.hardware
        val isUnifiedHint = hw?.architecture.equals("unified", ignoreCase = true) ||
            view.pools.firstOrNull()?.kind.equals("unified", ignoreCase = true)
        MemoryLedgerMapper.build(
            memory = hw?.memory,
            pools = view.pools,
            isUnifiedHint = isUnifiedHint,
        )
    }
    val omlxModels = remember(systemTelemetry) {
        systemTelemetry?.telemetry?.inference?.loadedModels
            .orEmpty()
            .filter { it.hasOmlxCacheTelemetry }
    }

    OpsComputeCard(
        title = stringResource(R.string.ops_models_title),
        subtitle = stringResource(
            R.string.ops_models_subtitle,
            view.computer.displayName.ifBlank { view.computer.computerId },
            view.models.size,
        ),
        trailing = {
            TownCompactButton(
                label = stringResource(
                    if (recheckBusy) R.string.ops_models_checking else R.string.ops_models_recheck,
                ),
                leadingIconRes = R.drawable.ic_town_refresh,
                loading = recheckBusy,
                enabled = !recheckBusy,
                onClick = onRecheck,
            )
        },
    ) {
        val showHardwareTelemetry = dev.oldwinter.lingerx.ui.components.LocalModes.current?.session?.policy?.showHardwareTelemetry != false

        // Reconciled Hardware & Unified Memory / VRAM SegmentedBar (Engineering Mode only)
        if (showHardwareTelemetry) {
            if (memoryLedger != null) {
                HardwareMemoryLedgerSection(ledger = memoryLedger)
                if (view.pools.size > 1) {
                    view.pools.drop(1).forEach { pool ->
                        MemoryPoolBar(pool = pool)
                    }
                }
            } else {
                view.pools.forEach { pool ->
                    MemoryPoolBar(pool = pool)
                }
            }

            // Live oMLX Prefix Cache & Accelerator Telemetry
            omlxModels.forEach { omlx ->
                OmlxCacheStrip(model = omlx)
            }
        }

        if (view.models.isEmpty()) {
            Text(
                text = stringResource(R.string.ops_models_empty),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
            return@OpsComputeCard
        }

        if (showHardwareTelemetry && (memoryLedger != null || view.pools.isNotEmpty() || omlxModels.isNotEmpty())) {
            TownHairline(color = colors.borderHairline)
        }

        Column(modifier = Modifier.fillMaxWidth()) {
            view.models.forEachIndexed { idx, mv ->
                if (idx > 0) {
                    TownHairline(color = colors.dividerInset)
                }
                LocalModelItemRow(
                    item = mv,
                    pools = view.pools,
                    loadedModels = loadedModels,
                    inFlightAction = modelBusyActions[mv.model.id],
                    onAction = { action -> onModelAction(mv.model, action) },
                    onRequestMakeRoom = { ids, names, shortfall ->
                        onRequestMakeRoom(mv.model, ids, names, shortfall)
                    },
                    onRequestForceLoad = { onRequestForceLoad(mv.model) },
                    onRequestRemove = { onRequestRemove(mv.model) },
                )
            }
        }
    }
}

@Composable
private fun MemoryPoolBar(pool: LocalModelPoolDto) {
    val colors = TownTheme.colors
    val frac = OpsMemoryMath.poolUtilization(pool)
    val pct = (frac * 100f).roundToInt().coerceIn(0, 100)
    val fillColor = when {
        frac >= 0.90f -> colors.danger
        frac >= 0.75f -> colors.warn
        else -> TownNaturePalette.Lake
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = pool.label.ifBlank { pool.id },
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = "${
                    stringResource(
                        R.string.ops_models_mem_used,
                        OpsMemoryMath.formatBytes(pool.usedBytes),
                        OpsMemoryMath.formatBytes(pool.totalBytes),
                    )
                } \u00B7 $pct%",
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(6.dp)
                .clip(CircleShape)
                .background(colors.muted),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth(frac)
                    .fillMaxHeight()
                    .clip(CircleShape)
                    .background(fillColor),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LocalModelItemRow(
    item: LocalModelViewDto,
    pools: List<LocalModelPoolDto>,
    loadedModels: List<LocalModelDto>,
    inFlightAction: String?,
    onAction: (String) -> Unit,
    onRequestMakeRoom: (List<String>, List<String>, Long) -> Unit,
    onRequestForceLoad: () -> Unit,
    onRequestRemove: () -> Unit,
) {
    val colors = TownTheme.colors
    val mod = item.model
    val busy = !inFlightAction.isNullOrBlank()
    val fit = remember(mod, pools, loadedModels) {
        OpsMemoryMath.assessMemoryFit(mod, pools, loadedModels)
    }

    val stateDot = when (mod.state.lowercase(Locale.ROOT)) {
        "loaded" -> colors.successDot
        "downloading", "loading" -> colors.infoDot
        "idle" -> colors.warn
        "failed" -> colors.dangerDot
        else -> colors.inkSubtle
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = mod.displayName,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = stringResource(
                        R.string.ops_models_specs,
                        mod.quant.ifBlank { "-" },
                        OpsMemoryMath.formatBytes(mod.downloadBytes),
                        OpsMemoryMath.formatBytes(mod.memoryBytes),
                    ),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TownBadge(
                label = localModelStateLabel(mod.state),
                dotColor = stateDot,
            )
        }

        LocalModelSpecChips(item = item)

        if (item.usedBy.isNotEmpty()) {
            Text(
                text = stringResource(
                    R.string.ops_models_used_by,
                    item.usedBy.joinToString(", ") { it.name.ifBlank { it.agentId } },
                ),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkSubtle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        val hasDegraded = mod.hasPostureStepDown
        val hasForced = mod.forced == true
        val hasPressure = mod.memoryPressureWarning != null
        if (hasDegraded || hasForced || hasPressure) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (hasDegraded) {
                    val reqCtx = mod.requestedPosture?.contextTokens ?: 0L
                    val effCtx = mod.effectivePosture?.contextTokens ?: 0L
                    val lbl = when {
                        reqCtx > 0L && effCtx > 0L && reqCtx > effCtx -> stringResource(
                            R.string.telemetry_model_posture_stepdown,
                            TelemetryFormat.compactTokens(reqCtx),
                            TelemetryFormat.compactTokens(effCtx),
                        )
                        effCtx > 0L -> stringResource(R.string.ops_models_badge_degraded_ctx, effCtx)
                        else -> stringResource(R.string.ops_models_badge_degraded)
                    }
                    TownBadge(
                        label = lbl,
                        dotColor = colors.warn,
                    )
                }
                if (hasForced) {
                    TownBadge(
                        label = stringResource(R.string.ops_models_badge_forced),
                        dotColor = colors.warn,
                    )
                }
                if (hasPressure) {
                    TownBadge(
                        label = stringResource(R.string.ops_models_badge_mem_pressure),
                        dotColor = colors.dangerDot,
                    )
                }
            }
        }

        val dl = mod.download
        if (dl != null && dl.totalBytes > 0L) {
            val frac = OpsMemoryMath.downloadFraction(dl)
            val pct = OpsMemoryMath.downloadPercent(dl)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(CircleShape)
                        .background(colors.muted),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth(frac)
                            .fillMaxHeight()
                            .clip(CircleShape)
                            .background(colors.info),
                    )
                }
                Text(
                    text = stringResource(
                        R.string.ops_models_downloading_pct,
                        pct,
                        OpsMemoryMath.formatBytes(dl.doneBytes),
                        OpsMemoryMath.formatBytes(dl.totalBytes),
                    ),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                    color = colors.info,
                )
            }
        }

        if (mod.error != null && mod.error.displayMessage.isNotBlank()) {
            TownNoticeBanner(message = mod.error.displayMessage, isError = true)
        }

        if (mod.state.equals("idle", ignoreCase = true) && !fit.fitsDirectly) {
            val hint = if (fit.makeRoomUnloadIds.isNotEmpty()) {
                stringResource(
                    R.string.ops_models_mem_make_room_hint,
                    OpsMemoryMath.formatBytes(mod.memoryBytes),
                    OpsMemoryMath.formatBytes(fit.maxFreeBytes),
                )
            } else {
                stringResource(
                    R.string.ops_models_mem_tight_hint,
                    OpsMemoryMath.formatBytes(mod.memoryBytes),
                    OpsMemoryMath.formatBytes(fit.maxFreeBytes),
                )
            }
            Text(
                text = hint,
                style = TownTheme.typography.badge.tabular(),
                color = colors.warnText,
            )
        }

        // State-specific action buttons
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            when (mod.state.lowercase(Locale.ROOT)) {
                "absent" -> {
                    TownPrimaryButton(
                        label = stringResource(
                            if (inFlightAction == "download") R.string.ops_models_downloading else R.string.ops_models_download,
                        ),
                        loading = inFlightAction == "download",
                        enabled = !busy,
                        onClick = { onAction("download") },
                    )
                }
                "downloading" -> {
                    TownDestructiveButton(
                        label = stringResource(
                            if (inFlightAction == "cancel") R.string.ops_models_canceling else R.string.ops_models_cancel_download,
                        ),
                        loading = inFlightAction == "cancel",
                        enabled = !busy,
                        onClick = { onAction("cancel") },
                    )
                }
                "loading" -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 1.8.dp,
                            color = colors.infoDot,
                        )
                        Text(
                            text = stringResource(R.string.ops_models_loading_status),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    }
                }
                "idle" -> {
                    TownPrimaryButton(
                        label = stringResource(
                            if (inFlightAction == "load") R.string.ops_models_loading else R.string.ops_models_load,
                        ),
                        loading = inFlightAction == "load",
                        enabled = !busy,
                        onClick = { onAction("load") },
                    )
                    if (fit.makeRoomUnloadIds.isNotEmpty()) {
                        TownSecondaryButton(
                            label = stringResource(
                                if (inFlightAction == "make_room_load") R.string.ops_models_loading else R.string.ops_models_make_room_load,
                            ),
                            loading = inFlightAction == "make_room_load",
                            enabled = !busy,
                            onClick = {
                                onRequestMakeRoom(fit.makeRoomUnloadIds, fit.makeRoomUnloadNames, fit.shortfallBytes)
                            },
                        )
                    }
                    if (mod.canForceLoad) {
                        TownSecondaryButton(
                            label = stringResource(
                                if (inFlightAction == "force_load") R.string.ops_models_loading else R.string.ops_models_load_anyway,
                            ),
                            loading = inFlightAction == "force_load",
                            enabled = !busy,
                            onClick = onRequestForceLoad,
                        )
                    }
                    TownDestructiveButton(
                        label = stringResource(R.string.ops_models_remove),
                        enabled = !busy,
                        onClick = onRequestRemove,
                    )
                }
                "failed" -> {
                    val filesPresent = mod.storage?.filesPresent == true
                    val retryAction = if (filesPresent) "load" else "download"
                    val retryLabel = when {
                        inFlightAction == "load" -> stringResource(R.string.ops_models_loading)
                        inFlightAction == "download" -> stringResource(R.string.ops_models_downloading)
                        filesPresent -> stringResource(R.string.ops_models_retry_load)
                        else -> stringResource(R.string.ops_models_retry_download)
                    }
                    TownPrimaryButton(
                        label = retryLabel,
                        loading = inFlightAction == retryAction,
                        enabled = !busy,
                        onClick = { onAction(retryAction) },
                    )
                    if (mod.canForceLoad) {
                        TownSecondaryButton(
                            label = stringResource(
                                if (inFlightAction == "force_load") R.string.ops_models_loading else R.string.ops_models_load_anyway,
                            ),
                            loading = inFlightAction == "force_load",
                            enabled = !busy,
                            onClick = onRequestForceLoad,
                        )
                    }
                    if (mod.storage != null) {
                        TownDestructiveButton(
                            label = stringResource(R.string.ops_models_remove),
                            enabled = !busy,
                            onClick = onRequestRemove,
                        )
                    }
                }
                "loaded" -> {
                    TownSecondaryButton(
                        label = stringResource(
                            if (inFlightAction == "unload") R.string.ops_models_unloading else R.string.ops_models_unload,
                        ),
                        loading = inFlightAction == "unload",
                        enabled = !busy,
                        onClick = { onAction("unload") },
                    )
                    TownDestructiveButton(
                        label = stringResource(R.string.ops_models_remove),
                        enabled = !busy,
                        onClick = onRequestRemove,
                    )
                }
            }
        }
    }
}

@Composable
private fun OpsComputeCard(
    title: String,
    subtitle: String? = null,
    trailing: (@Composable () -> Unit)? = null,
    content: @Composable () -> Unit,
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
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = title,
                    style = TownTheme.typography.cardTitle.tabular(),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!subtitle.isNullOrBlank()) {
                    Text(
                        text = subtitle,
                        style = TownTheme.typography.meta.tabular(),
                        color = colors.inkMuted,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (trailing != null) {
                trailing()
            }
        }
        content()
    }
}

@Composable
private fun serverUrlModeLabel(mode: String): String = when (mode.trim().lowercase(Locale.ROOT)) {
    "local" -> stringResource(R.string.ops_compute_url_local)
    "remote" -> stringResource(R.string.ops_compute_url_remote)
    else -> stringResource(R.string.ops_compute_url_unconfigured)
}

@Composable
private fun localModelStateLabel(state: String): String = when (state.trim().lowercase(Locale.ROOT)) {
    "loaded" -> stringResource(R.string.ops_models_state_loaded)
    "loading" -> stringResource(R.string.ops_models_state_loading)
    "downloading" -> stringResource(R.string.ops_models_state_downloading)
    "idle" -> stringResource(R.string.ops_models_state_idle)
    "failed" -> stringResource(R.string.ops_models_state_failed)
    else -> stringResource(R.string.ops_models_state_absent)
}
