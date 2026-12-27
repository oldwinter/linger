package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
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
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ondevice.DownloadMirrorSource
import dev.oldwinter.lingerx.ondevice.DownloadPhase
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.ModelDownloadProgress
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ui.screens.SettingsDepthCard
import dev.oldwinter.lingerx.ui.screens.SettingsDepthEyebrow
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlin.math.roundToInt

/**
 * Module 2: Android On-Device Model Center catalog card + 3-part Pre-download Preflight Sheet.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OnDeviceModelCenterCard(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    onSelectMirror: (DownloadMirrorSource) -> Unit,
    onRequestDownload: (OnDeviceModelSpec) -> Unit,
    onRetryWithMirror: (OnDeviceModelSpec, DownloadMirrorSource) -> Unit,
    onPauseDownload: (String) -> Unit,
    onCancelDownload: (OnDeviceModelSpec) -> Unit,
    onLoadModel: (String) -> Unit,
    onDeleteModel: (OnDeviceModelSpec) -> Unit,
    onImportSingleFile: () -> Unit,
    onImportBundleFolder: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var activeFilter by rememberSaveable { mutableStateOf(OnDeviceUiProjections.ModelCatalogFilter.FITS_PHONE) }
    var showSecondaryVersions by rememberSaveable { mutableStateOf(false) }

    val grouped = OnDeviceUiProjections.filterAndGroupModels(
        models = state.allModels,
        hardware = state.hardware,
        filter = activeFilter,
        showSecondaryInSimple = showSecondaryVersions,
        interfaceMode = interfaceMode,
    )
    val hiddenSecondaryCount = if (interfaceMode == InterfaceMode.SIMPLE) {
        OnDeviceUiProjections.countHiddenSecondaryModels(state.allModels, state.hardware, activeFilter)
    } else {
        0
    }

    Box(modifier = modifier) {
    SettingsDepthCard(
        title = stringResource(R.string.ondevice_catalog_title),
        subtitle = stringResource(R.string.ondevice_catalog_sub, formatByteSize(state.totalModelsDiskBytes)),
        spacing = 10.dp,
    ) {
        // Filter pills defaulting to "Fits this phone"
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val filters = listOf(
                OnDeviceUiProjections.ModelCatalogFilter.FITS_PHONE to R.string.ondevice_filter_fits,
                OnDeviceUiProjections.ModelCatalogFilter.ALL to R.string.ondevice_filter_all,
                OnDeviceUiProjections.ModelCatalogFilter.FLAGSHIP_REASONING to R.string.ondevice_scenario_flagship,
                OnDeviceUiProjections.ModelCatalogFilter.VISION_OCR to R.string.ondevice_scenario_vision_ocr,
                OnDeviceUiProjections.ModelCatalogFilter.FAST_LIGHT to R.string.ondevice_scenario_fast_light,
                OnDeviceUiProjections.ModelCatalogFilter.ULTRA_35B to R.string.ondevice_scenario_ultra_35b,
            )
            filters.forEach { (filter, labelRes) ->
                val selected = activeFilter == filter
                FilterPillChip(
                    label = stringResource(labelRes),
                    selected = selected,
                    onClick = { activeFilter = filter },
                )
            }
        }

        // Download source mirror selector
        SettingsDepthEyebrow(stringResource(R.string.ondevice_mirror_label))
        TownSegmentedPill(
            options = listOf(
                DownloadMirrorSource.HUGGINGFACE.name to stringResource(R.string.ondevice_mirror_hf),
                DownloadMirrorSource.HF_MIRROR.name to stringResource(R.string.ondevice_mirror_cn),
                DownloadMirrorSource.MODELSCOPE.name to stringResource(R.string.ondevice_mirror_modelscope),
            ),
            selectedKey = state.config.downloadMirror.name,
            onSelect = { key ->
                DownloadMirrorSource.entries.firstOrNull { it.name == key }?.let(onSelectMirror)
            },
            width = null,
            modifier = Modifier.fillMaxWidth(),
        )

        // Dual local import controls (single .gguf / .litertlm file + bundle folder via OpenDocumentTree)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownCompactButton(
                label = stringResource(
                    if (state.importingModel) R.string.ondevice_importing_btn else R.string.ondevice_import_btn,
                ),
                loading = state.importingModel,
                enabled = !state.importingModel,
                leadingIconRes = R.drawable.ic_town_folder,
                fillWidth = true,
                onClick = onImportSingleFile,
                modifier = Modifier.weight(1f),
            )
            TownCompactButton(
                label = stringResource(R.string.ondevice_import_folder_btn),
                enabled = !state.importingModel,
                leadingIconRes = R.drawable.ic_town_library,
                fillWidth = true,
                onClick = onImportBundleFolder,
                modifier = Modifier.weight(1f),
            )
        }

        // Scenario-grouped model cards
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            grouped.forEachIndexed { groupIdx, (scenario, cards) ->
                if (groupIdx > 0) TownHairline()
                val scenarioTitleRes = when (scenario) {
                    OnDeviceUiProjections.ModelScenarioGroup.FAST_LIGHT -> R.string.ondevice_scenario_fast_light
                    OnDeviceUiProjections.ModelScenarioGroup.VISION_OCR -> R.string.ondevice_scenario_vision_ocr
                    OnDeviceUiProjections.ModelScenarioGroup.FLAGSHIP_REASONING -> R.string.ondevice_scenario_flagship
                    OnDeviceUiProjections.ModelScenarioGroup.ULTRA_35B -> R.string.ondevice_scenario_ultra_35b
                }
                SettingsDepthEyebrow(stringResource(scenarioTitleRes))
                cards.forEachIndexed { cardIdx, card ->
                    if (cardIdx > 0) TownHairline()
                    val progress = state.downloads[card.spec.id] ?: ModelDownloadProgress(
                        modelId = card.spec.id,
                        phase = if (card.spec.isImported) DownloadPhase.DOWNLOADED else DownloadPhase.NOT_DOWNLOADED,
                        totalBytes = card.spec.expectedSizeBytes,
                    )
                    ModelCenterRow(
                        card = card,
                        progress = progress,
                        interfaceMode = interfaceMode,
                        activeMirror = state.config.downloadMirror,
                        isLoaded = state.loadedModelId == card.spec.id,
                        isLoading = state.enginePhase == EngineRuntimePhase.LOADING &&
                            state.config.selectedModelId == card.spec.id,
                        onDownload = { onRequestDownload(card.spec) },
                        onRetryWithMirror = { mirror -> onRetryWithMirror(card.spec, mirror) },
                        onPause = { onPauseDownload(card.spec.id) },
                        onCancel = { onCancelDownload(card.spec) },
                        onLoad = { onLoadModel(card.spec.id) },
                        onDelete = { onDeleteModel(card.spec) },
                    )
                }
            }
        }

        // Simple-mode disclosure for secondary versions
        if (interfaceMode == InterfaceMode.SIMPLE && hiddenSecondaryCount > 0) {
            TownHairline()
            TownCompactButton(
                label = if (showSecondaryVersions) {
                    stringResource(R.string.ondevice_more_versions_hide)
                } else {
                    stringResource(R.string.ondevice_more_versions_show, hiddenSecondaryCount)
                },
                leadingIconRes = if (showSecondaryVersions) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                fillWidth = true,
                onClick = { showSecondaryVersions = !showSecondaryVersions },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ModelCenterRow(
    card: OnDeviceUiProjections.ModelCardProjection,
    progress: ModelDownloadProgress,
    interfaceMode: InterfaceMode,
    activeMirror: DownloadMirrorSource,
    isLoaded: Boolean,
    isLoading: Boolean,
    onDownload: () -> Unit,
    onRetryWithMirror: (DownloadMirrorSource) -> Unit,
    onPause: () -> Unit,
    onCancel: () -> Unit,
    onLoad: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = TownTheme.colors
    val spec = card.spec
    val dlProjection = OnDeviceUiProjections.projectDownloadProgress(progress)

    val (fluencyRes, fluencyDot) = when (card.fluency) {
        OnDeviceUiProjections.FluencyTier.SILKY -> R.string.ondevice_fluency_silky to colors.successDot
        OnDeviceUiProjections.FluencyTier.SMOOTH -> R.string.ondevice_fluency_smooth to colors.successDot
        OnDeviceUiProjections.FluencyTier.USABLE -> R.string.ondevice_fluency_usable to colors.infoDot
        OnDeviceUiProjections.FluencyTier.SLOW -> R.string.ondevice_fluency_slow to colors.warn
        OnDeviceUiProjections.FluencyTier.TOO_LARGE -> R.string.ondevice_fluency_too_large to colors.dangerDot
    }

    val fidelityLabelRes = when (card.fidelityBadge) {
        OnDeviceUiProjections.FidelityBadgeKind.HIGH_FIDELITY_PICK -> R.string.ondevice_fidelity_high_pick
        OnDeviceUiProjections.FidelityBadgeKind.MULTIMODAL_PICK -> R.string.ondevice_fidelity_multimodal_pick
        OnDeviceUiProjections.FidelityBadgeKind.ULTRA_Q4_PREVIEW -> R.string.ondevice_fidelity_ultra_preview
        OnDeviceUiProjections.FidelityBadgeKind.IMPORTED_LOCAL -> R.string.ondevice_fidelity_imported
        OnDeviceUiProjections.FidelityBadgeKind.STANDARD_OPTION -> null
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = if (interfaceMode == InterfaceMode.SIMPLE) card.simpleDisplayName else spec.displayName,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                val metaText = if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(
                        if (spec.supportsVision) R.string.ondevice_model_simple_vision_meta_fmt
                        else R.string.ondevice_model_simple_meta_fmt,
                        card.expectedStorageSummaryGb,
                    )
                } else {
                    stringResource(
                        R.string.ondevice_model_expert_meta_fmt,
                        spec.quantization,
                        card.expertArchitectureLabel,
                        card.expertParamSummary,
                        card.expectedStorageSummaryGb,
                    )
                }
                Text(
                    text = metaText,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    TownBadge(label = stringResource(fluencyRes), dotColor = fluencyDot)
                    if (fidelityLabelRes != null) {
                        TownBadge(label = stringResource(fidelityLabelRes))
                    }
                    if (interfaceMode == InterfaceMode.EXPERT) {
                        TownBadge(label = card.expertEngineLabel)
                    }
                }
            }

            // Right-aligned action controls
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                when {
                    spec.comingSoon -> {
                        TownBadge(
                            label = stringResource(R.string.ondevice_model_phase2_badge),
                            dotColor = colors.inkSubtle,
                        )
                    }
                    progress.phase == DownloadPhase.DOWNLOADED -> {
                        if (isLoaded) {
                            TownBadge(
                                label = stringResource(R.string.ondevice_model_loaded_badge),
                                dotColor = colors.successDot,
                            )
                        } else {
                            TownCompactButton(
                                label = stringResource(R.string.ondevice_model_load_btn),
                                primary = true,
                                loading = isLoading,
                                enabled = !isLoading,
                                fillWidth = false,
                                onClick = onLoad,
                            )
                        }
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_trash,
                            contentDescription = stringResource(R.string.ondevice_model_delete_a11y),
                            tint = colors.inkMuted,
                            iconSize = 16.dp,
                            onClick = onDelete,
                        )
                    }
                    progress.phase == DownloadPhase.DOWNLOADING -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_pause_btn),
                            fillWidth = false,
                            onClick = onPause,
                        )
                    }
                    progress.phase == DownloadPhase.PAUSED -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_resume_btn),
                            primary = true,
                            fillWidth = false,
                            onClick = onDownload,
                        )
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_trash,
                            contentDescription = stringResource(R.string.ondevice_model_delete_a11y),
                            tint = colors.inkMuted,
                            iconSize = 16.dp,
                            onClick = onDelete,
                        )
                    }
                    else -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_download_btn),
                            primary = card.isPrimaryRecommended && card.fitsThisPhone,
                            fillWidth = false,
                            onClick = onDownload,
                        )
                    }
                }
            }
        }

        // Honest 35B / Phase 2 advisory (12 GB elastic streaming window & >=40 GB storage, no silent Q2 downgrade)
        if (card.show12GbElasticStreamingNotice) {
            Text(
                text = stringResource(
                    if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_35b_12gb_simple_note
                    else R.string.ondevice_model_35b_12gb_expert_note,
                ),
                style = TownTheme.typography.meta,
                color = colors.warnText,
            )
        } else if (card.blockOnLowRam8Gb) {
            Text(
                text = stringResource(
                    if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_35b_8gb_simple_note
                    else R.string.ondevice_model_35b_8gb_expert_note,
                ),
                style = TownTheme.typography.meta,
                color = colors.danger,
            )
        } else if (spec.comingSoon) {
            Text(
                text = if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_model_phase2_simple_note, card.expectedStorageSummaryGb)
                } else {
                    stringResource(
                        R.string.ondevice_model_phase2_expert_note,
                        card.expectedStorageSummaryGb,
                        card.recommendedFreeStorageGb,
                    )
                },
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkMuted,
            )
        }

        // Expert-only multi-file artifact manifest breakdown
        if (interfaceMode == InterfaceMode.EXPERT && spec.artifacts.size > 1) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.canvas)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = stringResource(R.string.ondevice_model_manifest_files_fmt, spec.artifacts.size),
                    style = TownTheme.typography.navLabel.tabular(),
                    color = colors.inkMuted,
                )
                spec.artifacts.forEach { artifact ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = artifact.fileName,
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            text = formatByteSize(artifact.expectedSizeBytes),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkSubtle,
                        )
                    }
                }
            }
        }

        // Active staged download progress
        if (progress.phase == DownloadPhase.DOWNLOADING) {
            val stageLabel = when (dlProjection.stage) {
                OnDeviceUiProjections.DownloadStageKind.VERIFYING_INTEGRITY ->
                    stringResource(R.string.ondevice_dl_stage_verifying)
                OnDeviceUiProjections.DownloadStageKind.READY ->
                    stringResource(R.string.ondevice_dl_stage_ready)
                else ->
                    stringResource(
                        R.string.ondevice_dl_stage_weights,
                        dlProjection.activeArtifactIndex,
                        dlProjection.totalArtifacts,
                    )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stageLabel,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Medium),
                    color = colors.inkSecondary,
                )
                TownCompactButton(
                    label = stringResource(R.string.ondevice_dl_cancel_btn),
                    fillWidth = false,
                    onClick = onCancel,
                )
            }
            val frac = progress.fraction
            if (frac != null && !progress.verifyingChecksum) {
                LinearProgressIndicator(
                    progress = { frac },
                    modifier = Modifier.fillMaxWidth(),
                    color = colors.ink,
                    trackColor = colors.muted,
                )
            } else {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth(),
                    color = colors.ink,
                    trackColor = colors.muted,
                )
            }
            val statsLine = if (interfaceMode == InterfaceMode.SIMPLE) {
                val base = stringResource(
                    R.string.ondevice_dl_simple_progress_fmt,
                    formatByteSize(progress.downloadedBytes),
                    formatByteSize(progress.totalBytes),
                    dlProjection.percent ?: 0,
                )
                if (dlProjection.etaLabel != null) {
                    "$base · ${stringResource(R.string.ondevice_dl_simple_eta_fmt, dlProjection.etaLabel)}"
                } else {
                    base
                }
            } else {
                stringResource(
                    R.string.ondevice_dl_expert_progress_fmt,
                    formatByteSize(progress.downloadedBytes),
                    formatByteSize(progress.totalBytes),
                    dlProjection.expertSpeedLabel ?: "--",
                    dlProjection.etaLabel ?: "--",
                )
            }
            Text(
                text = statsLine,
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
        } else if (progress.phase == DownloadPhase.PAUSED) {
            Text(
                text = stringResource(
                    R.string.ondevice_download_paused_fmt,
                    formatByteSize(progress.downloadedBytes),
                    formatByteSize(progress.totalBytes),
                ),
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.warnText,
            )
        } else if (progress.phase == DownloadPhase.FAILED) {
            val errMsg = when {
                dlProjection.isChecksumFailure && interfaceMode == InterfaceMode.SIMPLE ->
                    stringResource(R.string.ondevice_dl_checksum_failed_simple)
                dlProjection.isChecksumFailure ->
                    stringResource(R.string.ondevice_dl_checksum_failed_expert)
                interfaceMode == InterfaceMode.SIMPLE ->
                    stringResource(R.string.ondevice_dl_failed_simple)
                else -> progress.errorMessage.orEmpty()
            }
            if (errMsg.isNotBlank()) {
                Text(
                    text = errMsg,
                    style = TownTheme.typography.badge,
                    color = colors.danger,
                )
            }
            // One-tap mirror switch recovery on failure (only mirrors with valid URLs for this model)
            val validAltMirrors = DownloadMirrorSource.entries
                .filter { it != activeMirror && spec.downloadUrl(it).isNotBlank() }
            if (validAltMirrors.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = stringResource(R.string.ondevice_dl_switch_mirror_label),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                        modifier = Modifier.align(Alignment.CenterVertically),
                    )
                    validAltMirrors.forEach { altMirror ->
                        val mirrorLabel = when (altMirror) {
                            DownloadMirrorSource.MODELSCOPE -> stringResource(R.string.ondevice_mirror_modelscope)
                            DownloadMirrorSource.HF_MIRROR -> stringResource(R.string.ondevice_mirror_cn)
                            DownloadMirrorSource.HUGGINGFACE -> stringResource(R.string.ondevice_mirror_hf)
                        }
                        TownCompactButton(
                            label = mirrorLabel,
                            fillWidth = false,
                            onClick = { onRetryWithMirror(altMirror) },
                        )
                    }
                }
            }
        }
    }
}

/**
 * Pre-Download Preflight Sheet wired asynchronously to B2 `evaluateDownloadPreflightAsync`:
 * - Optional TOO_LARGE memory advisory when model exceeds phone memory capacity
 * - (1) Storage headroom check, (2) Storage / UFS speed advisory,
 * - (3) Battery & thermal guardrail check, (4) Network / metered one-time override confirmation.
 */
@Composable
fun DownloadPreflightSheet(
    spec: OnDeviceModelSpec,
    preflight: OnDeviceUiProjections.PreflightCheckProjection?,
    hardwareUfsReadMbPerSec: Double,
    interfaceMode: InterfaceMode,
    onConfirmDownload: () -> Unit,
    onDownloadMeteredOnce: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val titleName = if (interfaceMode == InterfaceMode.SIMPLE) {
        OnDeviceUiProjections.sanitizeSimpleModelName(spec.displayName)
    } else {
        spec.displayName
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ondevice_preflight_title, titleName),
        subtitle = stringResource(R.string.ondevice_preflight_subtitle),
        scrollable = true,
    ) {
        if (preflight == null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                    color = colors.ink,
                )
                Text(
                    text = stringResource(R.string.ondevice_preflight_checking),
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                )
            }
            return@TownModalSheet
        }

        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // 0. Prominent TOO_LARGE phone memory advisory
            if (preflight.isTooLargeForRam) {
                val ramWarnBody = if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_preflight_ram_warn_simple)
                } else {
                    stringResource(
                        R.string.ondevice_preflight_ram_warn_expert_fmt,
                        preflight.estimatedRamMb,
                        formatByteSize(preflight.deviceTotalRamBytes),
                    )
                }
                PreflightCheckRow(
                    title = stringResource(R.string.ondevice_preflight_ram_warn_title),
                    detail = ramWarnBody,
                    dotColor = colors.warn,
                )
            }

            // 1. Storage headroom
            val freeText = if (preflight.availableFreeBytes == Long.MAX_VALUE) {
                "--"
            } else {
                formatByteSize(preflight.availableFreeBytes)
            }
            val reqText = formatByteSize(preflight.requiredFreeBytes)
            PreflightCheckRow(
                title = stringResource(R.string.ondevice_preflight_storage_title),
                detail = if (preflight.storageOk) {
                    stringResource(R.string.ondevice_preflight_storage_ok_fmt, freeText, reqText)
                } else {
                    stringResource(R.string.ondevice_preflight_storage_low_fmt, freeText, reqText)
                },
                dotColor = if (preflight.storageOk) colors.successDot else colors.dangerDot,
            )

            // 2. Storage / UFS speed advisory
            val speedTitle = stringResource(
                if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_preflight_speed_title_simple
                else R.string.ondevice_preflight_speed_title_expert,
            )
            val speedDetail = if (interfaceMode == InterfaceMode.SIMPLE) {
                when (preflight.ufsTier) {
                    OnDeviceUiProjections.UfsSpeedTier.FAST_UFS4,
                    OnDeviceUiProjections.UfsSpeedTier.GOOD_UFS3,
                    -> stringResource(R.string.ondevice_preflight_speed_fast_simple)
                    OnDeviceUiProjections.UfsSpeedTier.MODERATE ->
                        stringResource(R.string.ondevice_preflight_speed_moderate_simple)
                    OnDeviceUiProjections.UfsSpeedTier.UNTESTED ->
                        stringResource(R.string.ondevice_preflight_speed_untested_simple)
                }
            } else {
                preflight.ufsAdvisory ?: if (hardwareUfsReadMbPerSec > 0.0) {
                    stringResource(
                        R.string.ondevice_preflight_speed_expert_fmt,
                        hardwareUfsReadMbPerSec.roundToInt(),
                    )
                } else {
                    stringResource(R.string.ondevice_hw_ufs_untested)
                }
            }
            val speedDot = when (preflight.ufsTier) {
                OnDeviceUiProjections.UfsSpeedTier.FAST_UFS4,
                OnDeviceUiProjections.UfsSpeedTier.GOOD_UFS3,
                -> colors.successDot
                OnDeviceUiProjections.UfsSpeedTier.MODERATE -> colors.warn
                OnDeviceUiProjections.UfsSpeedTier.UNTESTED -> colors.infoDot
            }
            PreflightCheckRow(
                title = speedTitle,
                detail = speedDetail,
                dotColor = speedDot,
            )

            // 3. Battery & thermal guardrails (always evaluated even when metered)
            val powerOk = preflight.batteryOk && preflight.thermalOk
            val powerDetail = when {
                !preflight.batteryOk -> stringResource(
                    R.string.ondevice_preflight_battery_low_fmt,
                    preflight.batteryPercent,
                )
                !preflight.thermalOk -> stringResource(R.string.ondevice_preflight_thermal_hot)
                else -> stringResource(R.string.ondevice_preflight_power_ok)
            }
            PreflightCheckRow(
                title = stringResource(R.string.ondevice_preflight_power_title),
                detail = powerDetail,
                dotColor = if (powerOk) colors.successDot else colors.dangerDot,
            )

            // 4. Metered / non-Wi-Fi network check
            val netDetail = when {
                preflight.wifiBlocked -> stringResource(R.string.ondevice_preflight_network_blocked)
                preflight.isMeteredNetwork -> stringResource(R.string.ondevice_preflight_network_metered)
                else -> stringResource(R.string.ondevice_preflight_network_wifi)
            }
            PreflightCheckRow(
                title = stringResource(R.string.ondevice_preflight_network_title),
                detail = netDetail,
                dotColor = when {
                    preflight.wifiBlocked -> colors.dangerDot
                    preflight.isMeteredNetwork -> colors.warn
                    else -> colors.successDot
                },
            )

            if (!preflight.allowed && !preflight.canOverrideMeteredOnce && !preflight.blockReason.isNullOrBlank()) {
                val safeBlockMsg = if (interfaceMode == InterfaceMode.SIMPLE &&
                    OnDeviceUiProjections.statusNoticeContainsTechnicalJargon(preflight.blockReason)
                ) {
                    stringResource(R.string.ondevice_dl_failed_simple)
                } else {
                    preflight.blockReason
                }
                TownNoticeBanner(message = safeBlockMsg, isError = true)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.ondevice_preflight_cancel_btn),
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                if (preflight.wifiBlocked) {
                    TownPrimaryButton(
                        label = stringResource(R.string.ondevice_preflight_start_metered_btn),
                        enabled = preflight.canOverrideMeteredOnce,
                        onClick = onDownloadMeteredOnce,
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    TownPrimaryButton(
                        label = stringResource(
                            if (preflight.isMeteredNetwork) R.string.ondevice_preflight_start_metered_btn
                            else R.string.ondevice_preflight_start_btn,
                        ),
                        enabled = preflight.allowed,
                        onClick = onConfirmDownload,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
private fun PreflightCheckRow(
    title: String,
    detail: String,
    dotColor: Color,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.muted)
            .border(0.5.dp, colors.borderHairline, shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(4.dp))
                .background(dotColor)
                .padding(4.dp),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = title,
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
            )
            Text(
                text = detail,
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkSecondary,
            )
        }
    }
}

@Composable
private fun FilterPillChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.pill
    // Full 48dp touch target height wrapping the compact 34dp visual pill
    Box(
        modifier = Modifier
            .defaultMinSize(minWidth = TownTheme.spacing.touchTarget, minHeight = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Tab, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .heightIn(min = 34.dp)
                .clip(shape)
                .background(if (selected) colors.ink else colors.muted)
                .border(
                    width = 0.5.dp,
                    color = if (selected) colors.ink else colors.borderHairline,
                    shape = shape,
                )
                .padding(horizontal = 12.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = if (selected) colors.onPrimary else colors.inkSecondary,
                maxLines = 1,
            )
        }
    }
}
