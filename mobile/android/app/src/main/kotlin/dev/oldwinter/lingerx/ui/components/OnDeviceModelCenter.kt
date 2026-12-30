package dev.oldwinter.lingerx.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.ExperimentalFoundationApi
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
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import dev.oldwinter.lingerx.core.INFER_PACK_BASE_PINNED_ENGINE_VERSION
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ondevice.DownloadMirrorSource
import dev.oldwinter.lingerx.ondevice.DownloadPhase
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.ModelArtifactRole
import dev.oldwinter.lingerx.ondevice.ModelDownloadProgress
import dev.oldwinter.lingerx.ondevice.OnDeviceModelCatalog
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ondevice.UfsReadSpeedTier
import dev.oldwinter.lingerx.ui.screens.SettingsDepthCard
import dev.oldwinter.lingerx.ui.screens.SettingsDepthEyebrow
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * Module 2: Android On-Device Model Center catalog card + Pre-download & Pre-launch Preflight Sheets.
 *
 * Phase 2 Track A upgrades:
 * - Formally activates `MiniCPM5-15B-A2.5B Q4` (~9.1 GB) and `Qwen4-35B-A3B Q4` (~35.2 GB, 2-split + optional draft)
 * - Enforces strict 8 GB gentle hardware gate + one-tap jump & highlight to `Spark-X2.6-4B`
 * - Enforces 12 GB Q4 primary lock, honest >=40 GB & streaming speed advisory, `MiniCPM5-15B` daily pick,
 *   and folds `Qwen4-35B-A3B Q3_K` (~30.9 GB) inside a "More versions" drawer requiring explicit checkbox confirmation
 * - Surfaces `v0.1.0`/`v0.2.0 -> v0.3.0` engine pack upgrade guidance inline on MoE cards and preflight sheets
 * - Surfaces native ABI v3 `IQ4_NL` Engram UFS offload status honestly on `Qwen4-35B-A3B` (never on `MiniCPM5` or dense models)
 */
@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
fun OnDeviceModelCenterCard(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    onSelectMirror: (DownloadMirrorSource) -> Unit,
    onRequestDownload: (spec: OnDeviceModelSpec, explicitStorageSaverOptIn: Boolean) -> Unit,
    onRetryWithMirror: (OnDeviceModelSpec, DownloadMirrorSource) -> Unit,
    onPauseDownload: (String) -> Unit,
    onCancelDownload: (OnDeviceModelSpec) -> Unit,
    onLoadModel: (OnDeviceModelSpec) -> Unit,
    onDeleteModel: (OnDeviceModelSpec) -> Unit,
    onImportSingleFile: () -> Unit,
    onImportBundleFolder: () -> Unit,
    onUpgradeInferPack: () -> Unit = {},
    onCancelInferPack: () -> Unit = {},
    onInstallStagedInferPack: () -> Unit = {},
    onOpenInstallPermission: () -> Unit = {},
    highlightedModelIdExternal: String? = null,
    onClearExternalHighlight: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val scope = rememberCoroutineScope()
    var activeFilter by rememberSaveable { mutableStateOf(OnDeviceUiProjections.ModelCatalogFilter.FITS_PHONE) }
    var showSecondaryVersions by rememberSaveable { mutableStateOf(false) }
    var highlightedModelId by rememberSaveable { mutableStateOf<String?>(null) }
    val bringIntoViewRequesters = remember { mutableStateMapOf<String, BringIntoViewRequester>() }

    val packGuidance = OnDeviceUiProjections.projectInferPackGuidance(state.hardware, state.inferPack)

    fun jumpToModel(targetModelId: String) {
        val targetSpec = state.allModels.firstOrNull { it.id == targetModelId }
        val targetCard = targetSpec?.let { OnDeviceUiProjections.projectModelCard(it, state.hardware, state.allModels) }
        activeFilter = if (targetCard != null && targetCard.fitsThisPhone) {
            OnDeviceUiProjections.ModelCatalogFilter.FITS_PHONE
        } else {
            OnDeviceUiProjections.ModelCatalogFilter.ALL
        }
        if (targetCard?.isSecondaryVariant == true) {
            showSecondaryVersions = true
        }
        highlightedModelId = targetModelId
        scope.launch {
            delay(140L)
            runCatching { bringIntoViewRequesters[targetModelId]?.bringIntoView() }
        }
    }

    LaunchedEffect(highlightedModelIdExternal) {
        if (!highlightedModelIdExternal.isNullOrBlank()) {
            jumpToModel(highlightedModelIdExternal)
            onClearExternalHighlight()
        }
    }

    val grouped = OnDeviceUiProjections.filterAndGroupModels(
        models = state.allModels,
        hardware = state.hardware,
        filter = activeFilter,
        showSecondaryInSimple = showSecondaryVersions,
        interfaceMode = interfaceMode,
        inferPack = state.inferPack,
    )
    val hiddenSecondaryCount = if (interfaceMode == InterfaceMode.SIMPLE) {
        OnDeviceUiProjections.countHiddenSecondaryModels(state.allModels, state.hardware, activeFilter)
    } else {
        0
    }

    val catalogSubtitle = if (interfaceMode == InterfaceMode.SIMPLE) {
        stringResource(R.string.ondevice_catalog_sub_simple, formatByteSize(state.totalModelsDiskBytes))
    } else {
        stringResource(R.string.ondevice_catalog_sub, formatByteSize(state.totalModelsDiskBytes))
    }

    Box(modifier = modifier) {
        SettingsDepthCard(
            title = stringResource(R.string.ondevice_catalog_title),
            subtitle = catalogSubtitle,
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
                    OnDeviceUiProjections.ModelCatalogFilter.ULTRA_35B to R.string.ondevice_scenario_ultra_35b,
                    OnDeviceUiProjections.ModelCatalogFilter.VISION_OCR to R.string.ondevice_scenario_vision_ocr,
                    OnDeviceUiProjections.ModelCatalogFilter.FAST_LIGHT to R.string.ondevice_scenario_fast_light,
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
                        val requester = bringIntoViewRequesters.getOrPut(card.spec.id) { BringIntoViewRequester() }
                        val progress = state.downloads[card.spec.id] ?: ModelDownloadProgress(
                            modelId = card.spec.id,
                            phase = if (card.spec.isImported) DownloadPhase.DOWNLOADED else DownloadPhase.NOT_DOWNLOADED,
                            totalBytes = card.spec.expectedSizeBytes,
                        )
                        val variantProgress = card.storageSaverVariant?.let { variant ->
                            state.downloads[variant.id] ?: ModelDownloadProgress(
                                modelId = variant.id,
                                phase = DownloadPhase.NOT_DOWNLOADED,
                                totalBytes = variant.expectedSizeBytes,
                            )
                        }
                        ModelCenterRow(
                            card = card,
                            progress = progress,
                            storageSaverProgress = variantProgress,
                            state = state,
                            packGuidance = packGuidance,
                            interfaceMode = interfaceMode,
                            isHighlighted = highlightedModelId == card.spec.id,
                            isLoaded = state.loadedModelId == card.spec.id,
                            isLoading = state.enginePhase == EngineRuntimePhase.LOADING &&
                                state.config.selectedModelId == card.spec.id,
                            onDownload = { spec, explicitOptIn -> onRequestDownload(spec, explicitOptIn) },
                            onRetryWithMirror = { spec, mirror -> onRetryWithMirror(spec, mirror) },
                            onPause = { modelId -> onPauseDownload(modelId) },
                            onCancel = { spec -> onCancelDownload(spec) },
                            onLoad = { spec -> onLoadModel(spec) },
                            onDelete = { spec -> onDeleteModel(spec) },
                            onJumpToModel = { targetId -> jumpToModel(targetId) },
                            onUpgradeInferPack = onUpgradeInferPack,
                            onCancelInferPack = onCancelInferPack,
                            onInstallStagedInferPack = onInstallStagedInferPack,
                            onOpenInstallPermission = onOpenInstallPermission,
                            modifier = Modifier.bringIntoViewRequester(requester),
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
    storageSaverProgress: ModelDownloadProgress?,
    state: OnDeviceUiState,
    packGuidance: OnDeviceUiProjections.InferPackGuidanceProjection,
    interfaceMode: InterfaceMode,
    isHighlighted: Boolean,
    isLoaded: Boolean,
    isLoading: Boolean,
    onDownload: (OnDeviceModelSpec, Boolean) -> Unit,
    onRetryWithMirror: (OnDeviceModelSpec, DownloadMirrorSource) -> Unit,
    onPause: (String) -> Unit,
    onCancel: (OnDeviceModelSpec) -> Unit,
    onLoad: (OnDeviceModelSpec) -> Unit,
    onDelete: (OnDeviceModelSpec) -> Unit,
    onJumpToModel: (String) -> Unit,
    onUpgradeInferPack: () -> Unit,
    onCancelInferPack: () -> Unit,
    onInstallStagedInferPack: () -> Unit,
    onOpenInstallPermission: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val spec = card.spec
    val activeMirror = state.config.downloadMirror
    val dlProjection = OnDeviceUiProjections.projectDownloadProgress(progress)

    var q3kDrawerExpanded by rememberSaveable(spec.id) { mutableStateOf(false) }
    var q3kOptInConfirmed by rememberSaveable(spec.id) { mutableStateOf(false) }

    val (fluencyRes, fluencyDot) = when (card.fluency) {
        OnDeviceUiProjections.FluencyTier.SILKY -> R.string.ondevice_fluency_silky to colors.successDot
        OnDeviceUiProjections.FluencyTier.SMOOTH -> R.string.ondevice_fluency_smooth to colors.successDot
        OnDeviceUiProjections.FluencyTier.USABLE -> R.string.ondevice_fluency_usable to colors.infoDot
        OnDeviceUiProjections.FluencyTier.SLOW -> R.string.ondevice_fluency_slow to colors.warn
        OnDeviceUiProjections.FluencyTier.TOO_LARGE -> R.string.ondevice_fluency_too_large to colors.dangerDot
    }

    val fidelityLabelRes = when (card.fidelityBadge) {
        OnDeviceUiProjections.FidelityBadgeKind.HIGH_FIDELITY_PICK -> R.string.ondevice_fidelity_high_pick
        OnDeviceUiProjections.FidelityBadgeKind.DAILY_FLAGSHIP_PICK ->
            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_fidelity_daily_flagship_simple
            else R.string.ondevice_fidelity_daily_flagship_expert
        OnDeviceUiProjections.FidelityBadgeKind.FLAGSHIP_MOE_Q4 ->
            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_fidelity_flagship_moe_simple
            else R.string.ondevice_fidelity_flagship_moe_expert
        OnDeviceUiProjections.FidelityBadgeKind.MULTIMODAL_PICK -> R.string.ondevice_fidelity_multimodal_pick
        OnDeviceUiProjections.FidelityBadgeKind.ULTRA_Q4_PREVIEW -> R.string.ondevice_fidelity_ultra_preview
        OnDeviceUiProjections.FidelityBadgeKind.IMPORTED_LOCAL -> R.string.ondevice_fidelity_imported
        OnDeviceUiProjections.FidelityBadgeKind.STANDARD_OPTION -> null
    }

    val highlightShape = RoundedCornerShape(10.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .then(
                if (isHighlighted) {
                    Modifier
                        .clip(highlightShape)
                        .background(colors.selectedRow)
                        .border(1.dp, colors.ink, highlightShape)
                        .padding(horizontal = 10.dp, vertical = 10.dp)
                } else {
                    Modifier.padding(vertical = 8.dp)
                },
            ),
        verticalArrangement = Arrangement.spacedBy(7.dp),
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
                    if (isHighlighted) {
                        TownBadge(
                            label = stringResource(R.string.ondevice_model_recommended_highlight_badge),
                            dotColor = colors.successDot,
                        )
                    }
                    if (interfaceMode == InterfaceMode.EXPERT) {
                        TownBadge(label = card.expertEngineLabel)
                    }
                    val rowPackCue = OnDeviceUiProjections.resolveModelRowPackCue(
                        spec = spec,
                        isDownloaded = progress.phase == DownloadPhase.DOWNLOADED,
                        isLoaded = isLoaded,
                        hardware = state.hardware,
                        inferPack = state.inferPack,
                    )
                    when (rowPackCue) {
                        OnDeviceUiProjections.ModelRowPackCue.UNSUPPORTED_API -> {
                            TownBadge(
                                label = stringResource(
                                    if (interfaceMode == InterfaceMode.SIMPLE) {
                                        R.string.ondevice_model_api_unsupported_badge_simple
                                    } else {
                                        R.string.ondevice_model_api_unsupported_badge_expert
                                    },
                                ),
                                dotColor = colors.dangerDot,
                            )
                        }
                        OnDeviceUiProjections.ModelRowPackCue.NEEDS_PACK_INSTALL -> {
                            TownBadge(
                                label = if (interfaceMode == InterfaceMode.SIMPLE) {
                                    stringResource(R.string.ondevice_model_needs_pack_badge_simple)
                                } else {
                                    stringResource(R.string.ondevice_model_needs_pack_badge_expert, state.inferPack.splitName)
                                },
                                dotColor = colors.warn,
                            )
                        }
                        OnDeviceUiProjections.ModelRowPackCue.NONE -> Unit
                    }
                }
            }

            // Right-aligned action controls (NEVER show a fake Download button on 8 GB hardware-blocked 35B)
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
                    card.blockOnLowRam8Gb && progress.phase != DownloadPhase.DOWNLOADED -> {
                        // Gentle hardware gate rendered in full card below — no misleading Download button here.
                        Unit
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
                                onClick = { onLoad(spec) },
                            )
                        }
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_trash,
                            contentDescription = stringResource(R.string.ondevice_model_delete_a11y),
                            tint = colors.inkMuted,
                            iconSize = 16.dp,
                            onClick = { onDelete(spec) },
                        )
                    }
                    progress.phase == DownloadPhase.DOWNLOADING -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_pause_btn),
                            fillWidth = false,
                            onClick = { onPause(spec.id) },
                        )
                    }
                    progress.phase == DownloadPhase.PAUSED -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_resume_btn),
                            primary = true,
                            fillWidth = false,
                            onClick = { onDownload(spec, false) },
                        )
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_trash,
                            contentDescription = stringResource(R.string.ondevice_model_delete_a11y),
                            tint = colors.inkMuted,
                            iconSize = 16.dp,
                            onClick = { onDelete(spec) },
                        )
                    }
                    else -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_download_btn),
                            primary = card.isPrimaryRecommended && card.fitsThisPhone,
                            fillWidth = false,
                            onClick = { onDownload(spec, false) },
                        )
                    }
                }
            }
        }

        // 8 GB Gentle Hardware Gate + One-tap jump to Spark-X2.6-4B
        if (card.blockOnLowRam8Gb) {
            val gateShape = RoundedCornerShape(10.dp)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(gateShape)
                    .background(colors.warnSoft)
                    .border(0.5.dp, colors.borderHairline, gateShape)
                    .padding(horizontal = 11.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = stringResource(R.string.ondevice_model_8gb_gate_title),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.warnText,
                )
                Text(
                    text = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_8gb_gate_simple_body
                        else R.string.ondevice_model_8gb_gate_expert_body,
                    ),
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkSecondary,
                )
                TownCompactButton(
                    label = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_8gb_jump_spark_simple
                        else R.string.ondevice_model_8gb_jump_spark_expert,
                    ),
                    primary = true,
                    fillWidth = true,
                    onClick = {
                        onJumpToModel(card.recommendedAlternativeModelId ?: OnDeviceModelCatalog.SPARK_X2_6_4B_ID)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        } else if (card.show12GbElasticStreamingNotice) {
            // 12 GB Honest Q4 Primary Lock + >=40 GB & elastic streaming speed + MiniCPM5 daily pick
            val noteShape = RoundedCornerShape(9.dp)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(noteShape)
                    .background(colors.canvas)
                    .border(0.5.dp, colors.borderHairline, noteShape)
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_12gb_q4_simple_note
                        else R.string.ondevice_model_12gb_q4_expert_note,
                    ),
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.warnText,
                )
                TownCompactButton(
                    label = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_12gb_jump_minicpm5_simple
                        else R.string.ondevice_model_12gb_jump_minicpm5_expert,
                    ),
                    fillWidth = false,
                    onClick = { onJumpToModel(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID) },
                )
            }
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

        // Inline v0.1.0/v0.2.0 -> v0.3.0 engine pack upgrade guidance on active MoE cards
        if (card.isPhase2MoeFlagship &&
            !card.blockOnLowRam8Gb &&
            packGuidance.needsInstallOrUpgradeForPhase2Moe
        ) {
            InferPackUpgradeBanner(
                guidance = packGuidance,
                pack = state.inferPack,
                interfaceMode = interfaceMode,
                onUpgrade = onUpgradeInferPack,
                onCancel = onCancelInferPack,
                onInstallStaged = onInstallStagedInferPack,
                onOpenPermission = onOpenInstallPermission,
            )
        }

        // Honest native IQ4_NL Engram UFS offload status (strictly ONLY for Qwen4-35B-A3B, never MiniCPM5/dense)
        if (card.engramOffload.isApplicable && !card.blockOnLowRam8Gb) {
            val engram = card.engramOffload
            when (engram.status) {
                OnDeviceUiProjections.EngramOffloadUiStatus.ACTIVE_ABI_V3 -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.canvas)
                            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                            .padding(horizontal = 9.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(6.dp)
                                .clip(RoundedCornerShape(3.dp))
                                .background(colors.successDot),
                        )
                        Text(
                            text = if (interfaceMode == InterfaceMode.SIMPLE) {
                                stringResource(R.string.ondevice_engram_active_simple)
                            } else {
                                stringResource(R.string.ondevice_engram_active_expert_fmt, engram.installedEngineVersion)
                            },
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Medium),
                            color = colors.inkSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                OnDeviceUiProjections.EngramOffloadUiStatus.UPGRADE_FOR_IQ4_NL -> {
                    Text(
                        text = if (interfaceMode == InterfaceMode.SIMPLE) {
                            stringResource(R.string.ondevice_engram_upgrade_simple)
                        } else {
                            stringResource(
                                R.string.ondevice_engram_upgrade_expert_fmt,
                                engram.installedEngineVersion,
                                engram.targetEngineVersion,
                            )
                        },
                        style = TownTheme.typography.badge.tabular(),
                        color = colors.warnText,
                    )
                }
                OnDeviceUiProjections.EngramOffloadUiStatus.ENGINE_PACK_MISSING -> Unit
                OnDeviceUiProjections.EngramOffloadUiStatus.NOT_APPLICABLE -> Unit
            }
        }

        // Multi-file manifest display:
        // - Simple mode: concise jargon-free summary for multi-artifact bundles
        // - Expert mode: structured role-badged file manifest (WEIGHTS / SHARD / DRAFT Optional / MMPROJ)
        if (spec.artifacts.size > 1) {
            if (interfaceMode == InterfaceMode.SIMPLE) {
                val summary = if (card.optionalArtifactCount > 0) {
                    stringResource(
                        R.string.ondevice_model_simple_parts_with_opt_fmt,
                        card.requiredArtifactCount,
                        card.optionalArtifactCount,
                    )
                } else {
                    stringResource(R.string.ondevice_model_simple_parts_fmt, card.requiredArtifactCount)
                }
                Text(
                    text = summary,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                )
            } else {
                ArtifactManifestBox(spec = spec)
            }
        }

        // Folded "More versions" manual opt-in Q3_K drawer (strictly opt-in via explicit checkbox)
        val q3kVariant = card.storageSaverVariant
        if (q3kVariant != null && !card.blockOnLowRam8Gb) {
            val q3kProj = OnDeviceUiProjections.projectQ3kManualOptIn(
                variantSpec = q3kVariant,
                hardware = state.hardware,
                confirmedByUser = q3kOptInConfirmed,
            )
            val vProgress = storageSaverProgress ?: ModelDownloadProgress(
                modelId = q3kVariant.id,
                phase = DownloadPhase.NOT_DOWNLOADED,
                totalBytes = q3kVariant.expectedSizeBytes,
            )
            val vIsLoaded = state.loadedModelId == q3kVariant.id
            val vIsLoading = state.enginePhase == EngineRuntimePhase.LOADING &&
                state.config.selectedModelId == q3kVariant.id

            val drawerToggleLabel = if (q3kDrawerExpanded) {
                stringResource(R.string.ondevice_model_q3k_drawer_hide)
            } else if (interfaceMode == InterfaceMode.SIMPLE) {
                stringResource(R.string.ondevice_model_q3k_drawer_show_simple)
            } else {
                stringResource(R.string.ondevice_model_q3k_drawer_show_expert)
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .defaultMinSize(minHeight = TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) { q3kDrawerExpanded = !q3kDrawerExpanded }
                    .padding(horizontal = 4.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = drawerToggleLabel,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                    color = colors.inkSecondary,
                )
                TownIcon(
                    resId = if (q3kDrawerExpanded) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                    contentDescription = null,
                    size = 14.dp,
                    tint = colors.inkMuted,
                )
            }

            AnimatedVisibility(visible = q3kDrawerExpanded) {
                val boxShape = RoundedCornerShape(10.dp)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(boxShape)
                        .background(colors.canvas)
                        .border(0.5.dp, colors.borderHairline, boxShape)
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = if (interfaceMode == InterfaceMode.SIMPLE) {
                            stringResource(R.string.ondevice_model_q3k_title_simple, q3kProj.storageSummaryGb)
                        } else {
                            stringResource(R.string.ondevice_model_q3k_title_expert, q3kProj.storageSummaryGb)
                        },
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                    Text(
                        text = if (interfaceMode == InterfaceMode.SIMPLE) {
                            stringResource(R.string.ondevice_model_q3k_tradeoff_simple, q3kProj.savingsApproxGb)
                        } else {
                            stringResource(R.string.ondevice_model_q3k_tradeoff_expert, q3kProj.savingsApproxGb)
                        },
                        style = TownTheme.typography.meta.tabular(),
                        color = colors.inkSecondary,
                    )

                    if (interfaceMode == InterfaceMode.EXPERT && q3kVariant.artifacts.size > 1) {
                        ArtifactManifestBox(spec = q3kVariant)
                    }

                    when (vProgress.phase) {
                        DownloadPhase.DOWNLOADED -> {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                if (vIsLoaded) {
                                    TownBadge(
                                        label = stringResource(R.string.ondevice_model_loaded_badge),
                                        dotColor = colors.successDot,
                                    )
                                } else {
                                    TownCompactButton(
                                        label = stringResource(R.string.ondevice_model_load_btn),
                                        primary = true,
                                        loading = vIsLoading,
                                        enabled = !vIsLoading,
                                        fillWidth = true,
                                        onClick = { onLoad(q3kVariant) },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                                TownCompactIconButton(
                                    iconRes = R.drawable.ic_town_trash,
                                    contentDescription = stringResource(R.string.ondevice_model_delete_a11y),
                                    tint = colors.inkMuted,
                                    iconSize = 16.dp,
                                    onClick = { onDelete(q3kVariant) },
                                )
                            }
                        }
                        DownloadPhase.DOWNLOADING -> {
                            DownloadProgressBlock(
                                spec = q3kVariant,
                                progress = vProgress,
                                interfaceMode = interfaceMode,
                                activeMirror = activeMirror,
                                onCancel = { onCancel(q3kVariant) },
                                onRetryWithMirror = { m -> onRetryWithMirror(q3kVariant, m) },
                            )
                            TownCompactButton(
                                label = stringResource(R.string.ondevice_model_pause_btn),
                                fillWidth = true,
                                onClick = { onPause(q3kVariant.id) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        DownloadPhase.PAUSED -> {
                            DownloadProgressBlock(
                                spec = q3kVariant,
                                progress = vProgress,
                                interfaceMode = interfaceMode,
                                activeMirror = activeMirror,
                                onCancel = { onCancel(q3kVariant) },
                                onRetryWithMirror = { m -> onRetryWithMirror(q3kVariant, m) },
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                TownCompactButton(
                                    label = stringResource(R.string.ondevice_model_resume_btn),
                                    primary = true,
                                    fillWidth = true,
                                    onClick = { onDownload(q3kVariant, true) },
                                    modifier = Modifier.weight(1f),
                                )
                                TownCompactButton(
                                    label = stringResource(R.string.ondevice_dl_cancel_btn),
                                    fillWidth = true,
                                    onClick = { onCancel(q3kVariant) },
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                        DownloadPhase.FAILED -> {
                            DownloadProgressBlock(
                                spec = q3kVariant,
                                progress = vProgress,
                                interfaceMode = interfaceMode,
                                activeMirror = activeMirror,
                                onCancel = { onCancel(q3kVariant) },
                                onRetryWithMirror = { m -> onRetryWithMirror(q3kVariant, m) },
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                TownCompactButton(
                                    label = stringResource(R.string.ondevice_hw_pack_retry_btn),
                                    primary = true,
                                    fillWidth = true,
                                    onClick = { onDownload(q3kVariant, true) },
                                    modifier = Modifier.weight(1f),
                                )
                                if (vProgress.downloadedBytes > 0L) {
                                    TownCompactButton(
                                        label = stringResource(R.string.ondevice_dl_cancel_btn),
                                        fillWidth = true,
                                        onClick = { onCancel(q3kVariant) },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                        DownloadPhase.NOT_DOWNLOADED -> {
                            // Explicit manual confirmation checkbox (48dp accessible hit target)
                            ManualOptInCheckboxRow(
                                checked = q3kOptInConfirmed,
                                label = stringResource(
                                    if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_q3k_confirm_checkbox_simple
                                    else R.string.ondevice_model_q3k_confirm_checkbox_expert,
                                ),
                                onToggle = { q3kOptInConfirmed = !q3kOptInConfirmed },
                            )
                            TownCompactButton(
                                label = stringResource(
                                    if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_q3k_download_btn
                                    else R.string.ondevice_model_q3k_download_expert_btn,
                                ),
                                primary = q3kProj.canProceed,
                                enabled = q3kProj.canProceed,
                                fillWidth = true,
                                onClick = { onDownload(q3kVariant, true) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        }

        // Active staged download progress / paused / failed state
        DownloadProgressBlock(
            spec = spec,
            progress = progress,
            interfaceMode = interfaceMode,
            activeMirror = activeMirror,
            onCancel = { onCancel(spec) },
            onRetryWithMirror = { mirror -> onRetryWithMirror(spec, mirror) },
        )
    }
}

@Composable
private fun ArtifactManifestBox(spec: OnDeviceModelSpec) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.canvas)
            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = stringResource(R.string.ondevice_model_manifest_files_fmt, spec.artifacts.size),
            style = TownTheme.typography.navLabel.tabular(),
            color = colors.inkMuted,
        )
        spec.artifacts.forEach { artifact ->
            val roleLabel = when (artifact.role) {
                ModelArtifactRole.WEIGHTS -> stringResource(R.string.ondevice_artifact_role_weights)
                ModelArtifactRole.SHARD -> stringResource(R.string.ondevice_artifact_role_shard)
                ModelArtifactRole.DRAFT -> stringResource(R.string.ondevice_artifact_role_draft)
                ModelArtifactRole.MMPROJ -> stringResource(R.string.ondevice_artifact_role_mmproj)
                ModelArtifactRole.ENGRAM_PLE -> stringResource(R.string.ondevice_artifact_role_engram)
                ModelArtifactRole.EXPERTS_INDEX -> stringResource(R.string.ondevice_artifact_role_experts)
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .background(colors.muted)
                        .border(0.5.dp, colors.borderHairline, RoundedCornerShape(4.dp))
                        .padding(horizontal = 5.dp, vertical = 1.dp),
                ) {
                    Text(
                        text = roleLabel,
                        style = TownTheme.typography.navLabel.copy(fontWeight = FontWeight.SemiBold),
                        color = if (artifact.optional) colors.inkMuted else colors.inkSecondary,
                        maxLines = 1,
                    )
                }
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

@Composable
private fun ManualOptInCheckboxRow(
    checked: Boolean,
    label: String,
    onToggle: () -> Unit,
) {
    val colors = TownTheme.colors
    val boxShape = RoundedCornerShape(5.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = TownTheme.spacing.touchTarget)
            .clip(RoundedCornerShape(8.dp))
            .toggleable(
                value = checked,
                role = Role.Checkbox,
                onValueChange = { onToggle() },
            )
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(20.dp)
                .clip(boxShape)
                .background(if (checked) colors.ink else colors.surface)
                .border(
                    width = 1.dp,
                    color = if (checked) colors.ink else colors.borderStrong,
                    shape = boxShape,
                ),
            contentAlignment = Alignment.Center,
        ) {
            if (checked) {
                TownIcon(
                    resId = R.drawable.ic_town_check,
                    contentDescription = null,
                    size = 13.dp,
                    tint = colors.onPrimary,
                )
            }
        }
        Text(
            text = label,
            style = TownTheme.typography.meta,
            color = colors.ink,
            modifier = Modifier.weight(1f),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DownloadProgressBlock(
    spec: OnDeviceModelSpec,
    progress: ModelDownloadProgress,
    interfaceMode: InterfaceMode,
    activeMirror: DownloadMirrorSource,
    onCancel: () -> Unit,
    onRetryWithMirror: (DownloadMirrorSource) -> Unit,
) {
    val colors = TownTheme.colors
    val dlProjection = OnDeviceUiProjections.projectDownloadProgress(progress)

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
        val pausedFrac = progress.fraction
        if (pausedFrac != null) {
            LinearProgressIndicator(
                progress = { pausedFrac },
                modifier = Modifier.fillMaxWidth(),
                color = colors.warn,
                trackColor = colors.muted,
            )
        }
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
        val failedFrac = progress.fraction
        if (progress.downloadedBytes > 0L && failedFrac != null) {
            LinearProgressIndicator(
                progress = { failedFrac },
                modifier = Modifier.fillMaxWidth(),
                color = colors.danger,
                trackColor = colors.muted,
            )
            Text(
                text = stringResource(
                    R.string.ondevice_download_paused_fmt,
                    formatByteSize(progress.downloadedBytes),
                    formatByteSize(progress.totalBytes),
                ),
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
        }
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

/**
 * Pre-Download Preflight Sheet wired asynchronously to B4 `evaluateDownloadPreflight`:
 * - Engine pack `v0.1.0`/`v0.2.0 -> v0.3.0` upgrade guidance for MoE models
 * - Native ABI v3 `IQ4_NL` Engram UFS offload check on `Qwen4-35B-A3B`
 * - RAM gate / 8 GB gentle jump to `Spark-X2.6-4B` / 12 GB >=40 GB & elastic streaming honesty
 * - Storage headroom, UFS read speed tier (with benchmark trigger), battery & thermal, network
 */
@Composable
fun DownloadPreflightSheet(
    spec: OnDeviceModelSpec,
    preflight: OnDeviceUiProjections.PreflightCheckProjection?,
    hardwareUfsReadMbPerSec: Double,
    inferPack: NativePackUiState,
    interfaceMode: InterfaceMode,
    onConfirmDownload: () -> Unit,
    onDownloadMeteredOnce: () -> Unit,
    onUpgradeInferPack: () -> Unit = {},
    onCancelInferPack: () -> Unit = {},
    onInstallStagedInferPack: () -> Unit = {},
    onOpenInstallPermission: () -> Unit = {},
    onRunUfsBenchmark: () -> Unit = {},
    onJumpToRecommended: (String) -> Unit = {},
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
            // 0A. Engine pack v0.1.0/v0.2.0 -> v0.3.0 upgrade guidance when needed for MoE
            val packGuidance = preflight.inferPackGuidance
            if (packGuidance != null &&
                OnDeviceUiProjections.isPhase2MoeFlagshipSpec(spec) &&
                packGuidance.needsInstallOrUpgradeForPhase2Moe
            ) {
                InferPackUpgradeBanner(
                    guidance = packGuidance,
                    pack = inferPack,
                    interfaceMode = interfaceMode,
                    onUpgrade = onUpgradeInferPack,
                    onCancel = onCancelInferPack,
                    onInstallStaged = onInstallStagedInferPack,
                    onOpenPermission = onOpenInstallPermission,
                )
            }

            // 0A-2. Honest native IQ4_NL Engram UFS offload status (Qwen4-35B-A3B only)
            if (preflight.engramOffload.isApplicable) {
                EngramOffloadPreflightRow(
                    engram = preflight.engramOffload,
                    interfaceMode = interfaceMode,
                )
            }

            // 0B. Prominent RAM gate / 8 GB block or 12 GB >=40 GB streaming honesty
            if (!preflight.ramOk) {
                PreflightCheckRow(
                    title = stringResource(R.string.ondevice_model_8gb_gate_title),
                    detail = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_8gb_gate_simple_body
                        else R.string.ondevice_model_8gb_gate_expert_body,
                    ),
                    dotColor = colors.dangerDot,
                )
                preflight.recommendedAlternativeModelId?.let { altId ->
                    TownCompactButton(
                        label = stringResource(
                            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_8gb_jump_spark_simple
                            else R.string.ondevice_model_8gb_jump_spark_expert,
                        ),
                        primary = true,
                        fillWidth = true,
                        onClick = { onJumpToRecommended(altId) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            } else if (preflight.isTooLargeForRam) {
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

            // 1. Unified Storage headroom card (merges >=40 GB / 12 GB streaming advisory cleanly with headroom)
            val freeText = if (preflight.availableFreeBytes == Long.MAX_VALUE) {
                "--"
            } else {
                formatByteSize(preflight.availableFreeBytes)
            }
            val reqText = formatByteSize(preflight.requiredFreeBytes)
            val baseStorageDetail = if (preflight.storageOk) {
                stringResource(R.string.ondevice_preflight_storage_ok_fmt, freeText, reqText)
            } else {
                stringResource(R.string.ondevice_preflight_storage_low_fmt, freeText, reqText)
            }
            val storageDetail = if (preflight.requires40GbNotice && preflight.show12GbElasticStreamingNotice) {
                val streamingNote = stringResource(
                    if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_preflight_40gb_simple_note
                    else R.string.ondevice_preflight_40gb_expert_note,
                )
                "$baseStorageDetail\n$streamingNote"
            } else {
                baseStorageDetail
            }
            val storageDotColor = when {
                !preflight.storageOk -> colors.dangerDot
                preflight.requires40GbNotice && preflight.show12GbElasticStreamingNotice -> colors.warn
                else -> colors.successDot
            }
            PreflightCheckRow(
                title = stringResource(R.string.ondevice_preflight_storage_title),
                detail = storageDetail,
                dotColor = storageDotColor,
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
                OnDeviceUiProjections.UfsSpeedTier.FAST_UFS4 -> colors.successDot
                OnDeviceUiProjections.UfsSpeedTier.GOOD_UFS3 -> colors.infoDot
                OnDeviceUiProjections.UfsSpeedTier.MODERATE -> colors.warn
                OnDeviceUiProjections.UfsSpeedTier.UNTESTED -> colors.warn
            }
            PreflightCheckRow(
                title = speedTitle,
                detail = speedDetail,
                dotColor = speedDot,
            )
            if (preflight.b4UfsTier == UfsReadSpeedTier.UNTESTED && spec.requiresFastUfs) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_preflight_test_speed_btn),
                    fillWidth = false,
                    onClick = onRunUfsBenchmark,
                )
            }

            // 3. Battery & thermal guardrails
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

            if (!preflight.allowed && !preflight.canOverrideMeteredOnce) {
                val safeBlockMsg = if (interfaceMode == InterfaceMode.SIMPLE) {
                    when (preflight.blockKind) {
                        OnDeviceUiProjections.PreflightBlockKind.INSUFFICIENT_STORAGE ->
                            stringResource(R.string.ondevice_preflight_block_storage_simple)
                        OnDeviceUiProjections.PreflightBlockKind.INSUFFICIENT_RAM ->
                            stringResource(R.string.ondevice_preflight_block_ram_simple)
                        OnDeviceUiProjections.PreflightBlockKind.LOW_BATTERY ->
                            stringResource(R.string.ondevice_preflight_block_battery_simple)
                        OnDeviceUiProjections.PreflightBlockKind.THERMAL_HOT ->
                            stringResource(R.string.ondevice_preflight_block_thermal_simple)
                        OnDeviceUiProjections.PreflightBlockKind.WIFI_ONLY ->
                            stringResource(R.string.ondevice_preflight_network_blocked)
                        OnDeviceUiProjections.PreflightBlockKind.MANUAL_OPT_IN_REQUIRED ->
                            stringResource(R.string.ondevice_preflight_block_optin_simple)
                        OnDeviceUiProjections.PreflightBlockKind.COMING_SOON ->
                            stringResource(R.string.ondevice_preflight_block_coming_soon_simple)
                        else ->
                            stringResource(R.string.ondevice_preflight_block_generic_simple)
                    }
                } else {
                    preflight.blockReason.orEmpty().ifBlank {
                        stringResource(R.string.ondevice_preflight_block_generic_simple)
                    }
                }
                if (safeBlockMsg.isNotBlank()) {
                    TownNoticeBanner(message = safeBlockMsg, isError = true)
                }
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

/**
 * Pre-Launch Preflight Sheet shown before loading a large downloaded model whenever
 * UFS read speed is slow/untested, available RAM is tight, infer pack needs v0.3.0 upgrade,
 * or 8 GB hardware blocks 35B. Prevents blind OOM loads while giving clear user choices.
 */
@Composable
fun LaunchPreflightSheet(
    projection: OnDeviceUiProjections.LaunchPreflightProjection,
    hardwareUfsReadMbPerSec: Double,
    inferPack: NativePackUiState,
    interfaceMode: InterfaceMode,
    onContinueLoad: () -> Unit,
    onFreeMemory: () -> Unit,
    onChooseLighterModel: (String) -> Unit,
    onUpgradeInferPack: () -> Unit,
    onCancelInferPack: () -> Unit,
    onInstallStagedInferPack: () -> Unit,
    onOpenInstallPermission: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val spec = projection.spec
    val titleName = if (interfaceMode == InterfaceMode.SIMPLE) {
        OnDeviceUiProjections.sanitizeSimpleModelName(spec.displayName)
    } else {
        spec.displayName
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ondevice_launch_preflight_title, titleName),
        subtitle = if (interfaceMode == InterfaceMode.SIMPLE) {
            stringResource(R.string.ondevice_launch_preflight_subtitle_simple)
        } else {
            stringResource(
                R.string.ondevice_launch_preflight_subtitle_expert,
                INFER_PACK_BASE_PINNED_ENGINE_VERSION,
            )
        },
        scrollable = true,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (projection.blockedByLowRam8Gb) {
                PreflightCheckRow(
                    title = stringResource(R.string.ondevice_model_8gb_gate_title),
                    detail = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_model_8gb_gate_simple_body
                        else R.string.ondevice_model_8gb_gate_expert_body,
                    ),
                    dotColor = colors.dangerDot,
                )
            }

            if (projection.unsupportedApiForFastGgml) {
                PreflightCheckRow(
                    title = stringResource(R.string.ondevice_launch_preflight_api_title),
                    detail = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_api_below_simple_notice
                        else R.string.ondevice_hw_api_below_notice,
                    ),
                    dotColor = colors.dangerDot,
                )
            } else if ((projection.missingInferPackBase || projection.needsInferPackUpgrade) &&
                projection.inferPackGuidance != null
            ) {
                InferPackUpgradeBanner(
                    guidance = projection.inferPackGuidance,
                    pack = inferPack,
                    interfaceMode = interfaceMode,
                    onUpgrade = onUpgradeInferPack,
                    onCancel = onCancelInferPack,
                    onInstallStaged = onInstallStagedInferPack,
                    onOpenPermission = onOpenInstallPermission,
                )
            }

            if (projection.engramOffload.isApplicable) {
                EngramOffloadPreflightRow(
                    engram = projection.engramOffload,
                    interfaceMode = interfaceMode,
                )
            }

            // Available memory row
            val ramDetail = if (interfaceMode == InterfaceMode.SIMPLE) {
                stringResource(
                    if (projection.tightMemoryWarning) R.string.ondevice_launch_preflight_ram_tight_simple
                    else R.string.ondevice_launch_preflight_ram_ok_simple,
                )
            } else {
                stringResource(
                    R.string.ondevice_launch_preflight_ram_expert_fmt,
                    projection.availableRamMb.toInt(),
                    projection.estimatedRamMb,
                )
            }
            PreflightCheckRow(
                title = stringResource(R.string.ondevice_launch_preflight_ram_title),
                detail = ramDetail,
                dotColor = when {
                    projection.blockedByLowRam8Gb -> colors.dangerDot
                    projection.tightMemoryWarning -> colors.warn
                    else -> colors.successDot
                },
            )

            // UFS speed warning row
            if (projection.ufsWarning) {
                val ufsDetail = if (interfaceMode == InterfaceMode.SIMPLE) {
                    if (projection.ufsTier == UfsReadSpeedTier.UNTESTED) {
                        stringResource(R.string.ondevice_launch_preflight_ufs_untested_simple)
                    } else {
                        stringResource(R.string.ondevice_launch_preflight_ufs_slow_simple)
                    }
                } else {
                    if (projection.ufsTier == UfsReadSpeedTier.UNTESTED) {
                        stringResource(R.string.ondevice_launch_preflight_ufs_untested_expert)
                    } else {
                        val localizedTier = when (projection.ufsTier) {
                            UfsReadSpeedTier.FAST_UFS4 -> stringResource(R.string.ondevice_ufs_tier_fast_ufs4)
                            UfsReadSpeedTier.GOOD_UFS3 -> stringResource(R.string.ondevice_ufs_tier_good_ufs3)
                            UfsReadSpeedTier.SLOW_UFS2 -> stringResource(R.string.ondevice_ufs_tier_slow_ufs2)
                            UfsReadSpeedTier.UNTESTED -> stringResource(R.string.ondevice_ufs_tier_untested)
                        }
                        stringResource(
                            R.string.ondevice_launch_preflight_ufs_expert_fmt,
                            localizedTier,
                            hardwareUfsReadMbPerSec.roundToInt(),
                        )
                    }
                }
                PreflightCheckRow(
                    title = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_preflight_speed_title_simple
                        else R.string.ondevice_preflight_speed_title_expert,
                    ),
                    detail = ufsDetail,
                    dotColor = colors.warn,
                )
            }

            // Recovery options: free cache / unload current model, or switch to a lighter model
            if (projection.canFreeMemoryAction) {
                TownSecondaryButton(
                    label = stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_launch_preflight_free_cache_simple
                        else R.string.ondevice_launch_preflight_free_cache_expert,
                    ),
                    onClick = onFreeMemory,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            val altId = projection.recommendedAlternativeModelId
            if (!altId.isNullOrBlank()) {
                val altLabel = if (interfaceMode == InterfaceMode.SIMPLE) {
                    if (projection.blockedByLowRam8Gb) {
                        stringResource(R.string.ondevice_model_8gb_jump_spark_simple)
                    } else {
                        stringResource(R.string.ondevice_launch_preflight_lighter_simple)
                    }
                } else {
                    val altName = OnDeviceModelCatalog.findById(altId)?.displayName ?: altId
                    stringResource(R.string.ondevice_launch_preflight_lighter_expert, altName)
                }
                if (projection.blockedByLowRam8Gb) {
                    TownPrimaryButton(
                        label = altLabel,
                        onClick = { onChooseLighterModel(altId) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    TownSecondaryButton(
                        label = altLabel,
                        onClick = { onChooseLighterModel(altId) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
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
                if (projection.allowed) {
                    TownPrimaryButton(
                        label = stringResource(R.string.ondevice_launch_preflight_continue_btn),
                        onClick = onContinueLoad,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
private fun EngramOffloadPreflightRow(
    engram: OnDeviceUiProjections.EngramOffloadProjection,
    interfaceMode: InterfaceMode,
) {
    if (!engram.isApplicable) return
    val colors = TownTheme.colors
    val title = stringResource(
        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_engram_preflight_title_simple
        else R.string.ondevice_engram_preflight_title_expert,
    )
    val (detail, dotColor) = when (engram.status) {
        OnDeviceUiProjections.EngramOffloadUiStatus.ACTIVE_ABI_V3 -> {
            val text = if (interfaceMode == InterfaceMode.SIMPLE) {
                stringResource(R.string.ondevice_engram_active_simple)
            } else {
                stringResource(R.string.ondevice_engram_active_expert_fmt, engram.installedEngineVersion)
            }
            text to colors.successDot
        }
        OnDeviceUiProjections.EngramOffloadUiStatus.UPGRADE_FOR_IQ4_NL -> {
            val text = if (interfaceMode == InterfaceMode.SIMPLE) {
                stringResource(R.string.ondevice_engram_upgrade_simple)
            } else {
                stringResource(
                    R.string.ondevice_engram_upgrade_expert_fmt,
                    engram.installedEngineVersion,
                    engram.targetEngineVersion,
                )
            }
            text to colors.warn
        }
        OnDeviceUiProjections.EngramOffloadUiStatus.ENGINE_PACK_MISSING -> {
            val text = if (interfaceMode == InterfaceMode.SIMPLE) {
                stringResource(R.string.ondevice_engram_missing_simple)
            } else {
                stringResource(R.string.ondevice_engram_missing_expert_fmt, engram.targetEngineVersion)
            }
            text to colors.warn
        }
        OnDeviceUiProjections.EngramOffloadUiStatus.NOT_APPLICABLE -> return
    }
    PreflightCheckRow(
        title = title,
        detail = detail,
        dotColor = dotColor,
    )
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
