package dev.oldwinter.lingerx.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ondevice.AcceleratorPreference
import dev.oldwinter.lingerx.ondevice.DownloadMirrorSource
import dev.oldwinter.lingerx.ondevice.DownloadPhase
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.LoopbackUrlGuard
import dev.oldwinter.lingerx.ondevice.ModelDownloadProgress
import dev.oldwinter.lingerx.ondevice.ModelTierBadge
import dev.oldwinter.lingerx.ondevice.OnDeviceController
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.TermuxCommandTemplates
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * On-Device Models & Settings screen:
 * - Default primary sections stay beginner-friendly (device readiness, curated 5-model
 *   download catalog with HF / hf-mirror toggle + SAF `.litertlm` import, accelerator & tools).
 * - Technical loopback server & Termux Phone Pi controls stay collapsed by default under
 *   "Advanced: Phone Pi Assistant & Local Service" (honoring PR #581).
 */
@Composable
fun OnDeviceSettingsScreen(
    controller: OnDeviceController,
    onBack: () -> Unit,
    onOpenLocalChat: () -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by controller.state.collectAsState()
    val colors = TownTheme.colors
    val context = LocalContext.current

    var deleteTarget by remember { mutableStateOf<OnDeviceModelSpec?>(null) }
    var advancedExpanded by rememberSaveable { mutableStateOf(false) }

    var extUrlDraft by rememberSaveable { mutableStateOf(state.config.localServerUrl) }
    var extModelDraft by rememberSaveable { mutableStateOf(state.config.localServerModel) }
    var extTokenDraft by rememberSaveable { mutableStateOf(controller.getLocalServerToken()) }

    var piUrlDraft by rememberSaveable { mutableStateOf(state.config.phonePiUrl) }
    var piTokenDraft by rememberSaveable { mutableStateOf(controller.getPhonePiToken()) }
    var piCwdDraft by rememberSaveable { mutableStateOf(state.config.phonePiWorkspaceHint) }
    var piModelDraft by rememberSaveable { mutableStateOf(state.config.phonePiModelOverride) }

    val copiedTokenToast = stringResource(R.string.ondevice_toast_copied_token)
    val rotatedTokenToast = stringResource(R.string.ondevice_toast_rotated_token)
    val copiedCmdToast = stringResource(R.string.ondevice_toast_copied_cmd)
    val copiedJsonToast = stringResource(R.string.ondevice_toast_copied_json)

    val importLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null) controller.importLocalModel(uri)
    }

    LaunchedEffect(Unit) {
        controller.refreshHardwareAndDisk()
    }
    LaunchedEffect(state.config.localServerModel) {
        if (state.config.localServerModel.isNotBlank() && extModelDraft.isBlank()) {
            extModelDraft = state.config.localServerModel
        }
    }

    SettingsDepthScaffold(
        title = stringResource(R.string.ondevice_settings_title),
        subtitle = stringResource(R.string.ondevice_settings_subtitle),
        loading = state.enginePhase == EngineRuntimePhase.LOADING || state.importingModel,
        onBack = onBack,
        onRefresh = { controller.refreshHardwareAndDisk() },
        modifier = modifier,
    ) {
        if (!state.engineError.isNullOrBlank()) {
            TownNoticeBanner(message = state.engineError!!, isError = true)
        }

        // 1. Hardware Readiness & Active Model Status
        val hw = state.hardware
        val hwBadgeLabel = when {
            hw.isDimensityFlagship -> stringResource(R.string.ondevice_hw_badge_dimensity)
            hw.isMediaTek -> stringResource(R.string.ondevice_hw_badge_mediatek)
            hw.isHighMemoryTier -> stringResource(R.string.ondevice_hw_badge_high_ram)
            else -> stringResource(R.string.ondevice_hw_badge_standard_ram)
        }
        SettingsDepthCard(
            title = stringResource(R.string.ondevice_hw_card_title),
            trailingHeader = {
                TownBadge(
                    label = hwBadgeLabel,
                    dotColor = if (hw.isHighMemoryTier || hw.isDimensityFlagship) colors.successDot else colors.infoDot,
                )
            },
        ) {
            val chipLabel = hw.socModel.ifBlank { hw.deviceModel }.ifBlank { "Android" }
            Text(
                text = stringResource(
                    R.string.ondevice_hw_summary,
                    chipLabel,
                    formatByteSize(hw.totalRamBytes),
                    formatByteSize(hw.availableRamBytes),
                    hw.recommendedMaxContext,
                ),
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkSecondary,
            )

            val loadedModel = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
            val runtimeLine = when {
                state.enginePhase == EngineRuntimePhase.LOADING ->
                    stringResource(R.string.ondevice_hw_loading_status)
                loadedModel != null ->
                    stringResource(
                        R.string.ondevice_hw_loaded_status,
                        loadedModel.displayName,
                        state.activeBackendLabel.ifBlank { "CPU" },
                    )
                else ->
                    stringResource(R.string.ondevice_hw_unloaded_status)
            }
            Text(
                text = runtimeLine,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = if (loadedModel != null) colors.successText else colors.inkMuted,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownPrimaryButton(
                    label = stringResource(R.string.ondevice_hw_open_chat_btn),
                    onClick = onOpenLocalChat,
                    modifier = Modifier.weight(1f),
                )
                if (loadedModel != null) {
                    TownSecondaryButton(
                        label = stringResource(R.string.ondevice_hw_unload_btn),
                        onClick = { controller.unloadModel() },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        // 2. Curated Model Catalog + Download Mirror + Local .litertlm Import
        SettingsDepthCard(
            title = stringResource(R.string.ondevice_catalog_title),
            subtitle = stringResource(R.string.ondevice_catalog_sub, formatByteSize(state.totalModelsDiskBytes)),
            spacing = 10.dp,
        ) {
            SettingsDepthEyebrow(stringResource(R.string.ondevice_mirror_label))
            TownSegmentedPill(
                options = listOf(
                    DownloadMirrorSource.HUGGINGFACE.name to stringResource(R.string.ondevice_mirror_hf),
                    DownloadMirrorSource.HF_MIRROR.name to stringResource(R.string.ondevice_mirror_cn),
                    DownloadMirrorSource.MODELSCOPE.name to stringResource(R.string.ondevice_mirror_modelscope),
                ),
                selectedKey = state.config.downloadMirror.name,
                onSelect = { key ->
                    DownloadMirrorSource.entries.firstOrNull { it.name == key }?.let {
                        controller.setDownloadMirror(it)
                    }
                },
                width = null,
                modifier = Modifier.fillMaxWidth(),
            )

            TownSecondaryButton(
                label = stringResource(
                    if (state.importingModel) R.string.ondevice_importing_btn else R.string.ondevice_import_btn,
                ),
                loading = state.importingModel,
                enabled = !state.importingModel,
                leadingIconRes = R.drawable.ic_town_folder,
                onClick = { importLauncher.launch(arrayOf("*/*")) },
                modifier = Modifier.fillMaxWidth(),
            )

            Column(modifier = Modifier.fillMaxWidth()) {
                state.allModels.forEachIndexed { index, spec ->
                    if (index > 0) TownHairline()
                    val progress = state.downloads[spec.id] ?: ModelDownloadProgress(
                        modelId = spec.id,
                        phase = if (spec.isImported) DownloadPhase.DOWNLOADED else DownloadPhase.NOT_DOWNLOADED,
                        totalBytes = spec.expectedSizeBytes,
                    )
                    ModelCatalogRow(
                        spec = spec,
                        progress = progress,
                        isLoaded = state.loadedModelId == spec.id,
                        isLoading = state.enginePhase == EngineRuntimePhase.LOADING && state.config.selectedModelId == spec.id,
                        onDownload = { controller.startDownload(spec.id) },
                        onPause = { controller.cancelDownload(spec.id) },
                        onLoad = {
                            controller.selectExecutionSource(LocalExecutionSource.ON_DEVICE_LITERT)
                            controller.loadModel(spec.id)
                        },
                        onDelete = { deleteTarget = spec },
                    )
                }
            }
        }

        // 3. Inference & Accelerator Preferences
        SettingsDepthCard(
            title = stringResource(R.string.ondevice_runtime_card_title),
        ) {
            SettingsDepthEyebrow(stringResource(R.string.ondevice_accel_label))
            TownSegmentedPill(
                options = listOf(
                    AcceleratorPreference.AUTO.name to stringResource(R.string.ondevice_accel_auto),
                    AcceleratorPreference.GPU.name to stringResource(R.string.ondevice_accel_gpu),
                    AcceleratorPreference.CPU.name to stringResource(R.string.ondevice_accel_cpu),
                    AcceleratorPreference.NPU.name to stringResource(R.string.ondevice_accel_npu),
                ),
                selectedKey = state.config.accelerator.name,
                onSelect = { key ->
                    AcceleratorPreference.entries.firstOrNull { it.name == key }?.let {
                        controller.setAccelerator(it)
                    }
                },
                width = null,
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                text = stringResource(R.string.ondevice_accel_hint),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )

            TownHairline()
            SettingsDepthEyebrow(stringResource(R.string.ondevice_context_label))
            val activeCtx = if (state.config.maxContextTokens >= 4096) "4096" else "2048"
            TownSegmentedPill(
                options = listOf("2048" to "2048", "4096" to "4096"),
                selectedKey = activeCtx,
                onSelect = { key ->
                    key.toIntOrNull()?.let { controller.setMaxContextTokens(it) }
                },
                width = null,
                modifier = Modifier.fillMaxWidth(),
            )

            TownHairline()
            SettingsDepthToggleRow(
                label = stringResource(R.string.ondevice_tools_toggle_label),
                subtitle = stringResource(R.string.ondevice_tools_toggle_sub),
                checked = state.config.enableLocalTools,
                onCheckedChange = { controller.setLocalToolsEnabled(it) },
            )
            TownHairline()
            SettingsDepthToggleRow(
                label = stringResource(R.string.ondevice_thinking_toggle_label),
                subtitle = stringResource(R.string.ondevice_thinking_toggle_sub),
                checked = state.config.enableThinking,
                onCheckedChange = { controller.setThinkingEnabled(it) },
            )
        }

        // 4. Collapsible Advanced Section: Phone Pi Assistant & Local Service (collapsed by default)
        SettingsDepthCard(spacing = 10.dp) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) { advancedExpanded = !advancedExpanded }
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = stringResource(R.string.ondevice_advanced_title),
                        style = TownTheme.typography.cardTitle,
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.ondevice_advanced_sub),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
                TownIcon(
                    resId = if (advancedExpanded) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                    contentDescription = null,
                    size = 18.dp,
                    tint = colors.inkMuted,
                )
            }

            AnimatedVisibility(visible = advancedExpanded) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    TownHairline()

                    // 4A. In-app Loopback OpenAI Share Server (OFF by default)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.ondevice_share_title),
                            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.ink,
                            modifier = Modifier.weight(1f),
                        )
                        TownBadge(
                            label = if (state.shareServer.running) {
                                stringResource(R.string.ondevice_share_status_on, state.shareServer.baseUrl)
                            } else {
                                stringResource(R.string.ondevice_share_status_off)
                            },
                            dotColor = if (state.shareServer.running) colors.successDot else colors.inkSubtle,
                        )
                    }
                    Text(
                        text = stringResource(R.string.ondevice_share_sub),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                    SettingsDepthToggleRow(
                        label = stringResource(R.string.ondevice_share_toggle_label),
                        checked = state.shareServer.running,
                        onCheckedChange = { on -> controller.setShareServerEnabled(on) },
                    )
                    Text(
                        text = stringResource(R.string.ondevice_share_token_label, state.shareServer.tokenPreview),
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkSecondary,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_share_copy_token),
                            fillWidth = true,
                            onClick = {
                                copyPlainText(context, "LingerX token", controller.getShareServerToken())
                                onShowToast(copiedTokenToast)
                            },
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_share_rotate_token),
                            fillWidth = true,
                            onClick = {
                                controller.rotateShareServerToken()
                                onShowToast(rotatedTokenToast)
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    TownCompactButton(
                        label = stringResource(R.string.ondevice_share_copy_models_json),
                        fillWidth = true,
                        leadingIconRes = R.drawable.ic_town_copy,
                        onClick = {
                            val snippet = TermuxCommandTemplates.piModelsJsonSnippet(
                                baseUrl = state.shareServer.baseUrl.ifBlank { "http://127.0.0.1:${state.config.shareServerPort}/v1" },
                                apiKey = controller.getShareServerToken(),
                                modelId = state.loadedModelId ?: state.config.selectedModelId,
                            )
                            copyPlainText(context, "Pi models.json", snippet)
                            onShowToast(copiedJsonToast)
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )

                    TownHairline()

                    // 4B. External Local OpenAI-Compatible Server (Termux llama-server / mnn-llm)
                    Text(
                        text = stringResource(R.string.ondevice_ext_server_title),
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.ondevice_ext_server_sub),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                    val extUrlValid = LoopbackUrlGuard.isStrictLoopback(extUrlDraft)
                    TownTextField(
                        value = extUrlDraft,
                        onValueChange = { extUrlDraft = it },
                        label = stringResource(R.string.ondevice_ext_server_url_label),
                        placeholder = "http://127.0.0.1:8080/v1",
                        isError = !extUrlValid,
                    )
                    if (!extUrlValid) {
                        Text(
                            text = stringResource(R.string.ondevice_loopback_only_error),
                            style = TownTheme.typography.badge,
                            color = colors.danger,
                        )
                    }
                    TownTextField(
                        value = extModelDraft,
                        onValueChange = { extModelDraft = it },
                        label = stringResource(R.string.ondevice_ext_server_model_label),
                        placeholder = "qwen3.5-4b",
                    )
                    TownTextField(
                        value = extTokenDraft,
                        onValueChange = { extTokenDraft = it },
                        label = stringResource(R.string.ondevice_ext_server_token_label),
                        placeholder = stringResource(R.string.ondevice_placeholder_optional),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(
                                if (state.localServerProbe.probing) R.string.ondevice_probing_btn else R.string.ondevice_probe_btn,
                            ),
                            loading = state.localServerProbe.probing,
                            enabled = extUrlValid && !state.localServerProbe.probing,
                            fillWidth = true,
                            onClick = {
                                controller.updateLocalServerSettings(extUrlDraft, extModelDraft, extTokenDraft)
                                controller.probeLocalOpenAiServer()
                            },
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_use_server_chat_btn),
                            primary = true,
                            enabled = extUrlValid,
                            fillWidth = true,
                            onClick = {
                                controller.updateLocalServerSettings(extUrlDraft, extModelDraft, extTokenDraft)
                                controller.selectExecutionSource(LocalExecutionSource.LOCAL_OPENAI_SERVER)
                                onOpenLocalChat()
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (state.localServerProbe.reachable) {
                        TownBadge(
                            label = stringResource(
                                R.string.ondevice_probe_ok_fmt,
                                state.localServerProbe.detail,
                                state.localServerProbe.latencyMs,
                            ),
                            dotColor = colors.successDot,
                        )
                    } else if (!state.localServerProbe.error.isNullOrBlank()) {
                        Text(
                            text = state.localServerProbe.error!!,
                            style = TownTheme.typography.badge,
                            color = colors.danger,
                        )
                    }
                    TownCompactButton(
                        label = stringResource(R.string.ondevice_copy_llama_cmd_btn),
                        fillWidth = true,
                        leadingIconRes = R.drawable.ic_town_copy,
                        onClick = {
                            copyPlainText(context, "llama-server", TermuxCommandTemplates.termuxLlamaServerCommand())
                            onShowToast(copiedCmdToast)
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )

                    TownHairline()

                    // 4C. Phone Pi Agent Bridge (Termux android-pi-bridge.mjs)
                    Text(
                        text = stringResource(R.string.ondevice_pi_title),
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.ondevice_pi_sub),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                    val piUrlValid = LoopbackUrlGuard.isStrictLoopback(piUrlDraft)
                    TownTextField(
                        value = piUrlDraft,
                        onValueChange = { piUrlDraft = it },
                        label = stringResource(R.string.ondevice_pi_url_label),
                        placeholder = "http://127.0.0.1:11438",
                        isError = !piUrlValid,
                    )
                    if (!piUrlValid) {
                        Text(
                            text = stringResource(R.string.ondevice_loopback_only_error),
                            style = TownTheme.typography.badge,
                            color = colors.danger,
                        )
                    }
                    TownTextField(
                        value = piTokenDraft,
                        onValueChange = { piTokenDraft = it },
                        label = stringResource(R.string.ondevice_pi_token_label),
                        placeholder = stringResource(R.string.ondevice_pi_token_placeholder),
                    )
                    TownTextField(
                        value = piCwdDraft,
                        onValueChange = { piCwdDraft = it },
                        label = stringResource(R.string.ondevice_pi_cwd_label),
                        placeholder = stringResource(R.string.ondevice_placeholder_optional),
                    )
                    TownTextField(
                        value = piModelDraft,
                        onValueChange = { piModelDraft = it },
                        label = stringResource(R.string.ondevice_pi_model_label),
                        placeholder = stringResource(R.string.ondevice_placeholder_optional),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(
                                if (state.phonePiProbe.probing) R.string.ondevice_probing_btn else R.string.ondevice_probe_btn,
                            ),
                            loading = state.phonePiProbe.probing,
                            enabled = piUrlValid && !state.phonePiProbe.probing,
                            fillWidth = true,
                            onClick = {
                                controller.updatePhonePiSettings(piUrlDraft, piTokenDraft, piCwdDraft, piModelDraft)
                                controller.probePhonePiBridge()
                            },
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_pi_open_chat_btn),
                            primary = true,
                            enabled = piUrlValid,
                            fillWidth = true,
                            onClick = {
                                controller.updatePhonePiSettings(piUrlDraft, piTokenDraft, piCwdDraft, piModelDraft)
                                controller.selectExecutionSource(LocalExecutionSource.PHONE_PI_AGENT)
                                onOpenLocalChat()
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (state.phonePiProbe.reachable) {
                        TownBadge(
                            label = stringResource(
                                R.string.ondevice_probe_ok_fmt,
                                state.phonePiProbe.detail,
                                state.phonePiProbe.latencyMs,
                            ),
                            dotColor = if (state.phonePiProbe.error == null) colors.successDot else colors.warn,
                        )
                    }
                    if (!state.phonePiProbe.error.isNullOrBlank()) {
                        Text(
                            text = state.phonePiProbe.error!!,
                            style = TownTheme.typography.badge,
                            color = colors.danger,
                        )
                    }
                    TownCompactButton(
                        label = stringResource(R.string.ondevice_pi_copy_setup_btn),
                        fillWidth = true,
                        leadingIconRes = R.drawable.ic_town_copy,
                        onClick = {
                            val bridgeToken = piTokenDraft.trim().ifBlank {
                                val generated = dev.oldwinter.lingerx.ondevice.LocalChatStore.generateRandomToken()
                                piTokenDraft = generated
                                controller.updatePhonePiSettings(piUrlDraft, generated, piCwdDraft, piModelDraft)
                                generated
                            }
                            val modelUrl = if (state.shareServer.running) {
                                state.shareServer.baseUrl
                            } else {
                                extUrlDraft.ifBlank { "http://127.0.0.1:${state.config.shareServerPort}/v1" }
                            }
                            val modelToken = if (state.shareServer.running) {
                                controller.getShareServerToken()
                            } else {
                                extTokenDraft.ifBlank { controller.getShareServerToken() }
                            }
                            val cmd = TermuxCommandTemplates.termuxPiSetupCommand(
                                bridgePort = 11438,
                                bridgeToken = bridgeToken,
                                modelEndpointUrl = modelUrl,
                                modelEndpointToken = modelToken,
                                modelId = state.loadedModelId ?: state.config.selectedModelId,
                            )
                            copyPlainText(context, "Termux Pi Setup", cmd)
                            onShowToast(copiedCmdToast)
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }

    deleteTarget?.let { target ->
        TownConfirmSheet(
            title = stringResource(R.string.ondevice_model_delete_title, target.displayName),
            body = stringResource(R.string.ondevice_model_delete_body),
            confirmLabel = stringResource(R.string.ondevice_model_delete_confirm),
            destructive = true,
            onDismiss = { deleteTarget = null },
            onConfirm = {
                controller.deleteModel(target.id)
                deleteTarget = null
            },
        )
    }
}

@Composable
private fun ModelCatalogRow(
    spec: OnDeviceModelSpec,
    progress: ModelDownloadProgress,
    isLoaded: Boolean,
    isLoading: Boolean,
    onDownload: () -> Unit,
    onPause: () -> Unit,
    onLoad: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = TownTheme.colors
    val tierLabelRes = when (spec.tier) {
        ModelTierBadge.FLAGSHIP_RECOMMENDED -> R.string.ondevice_tier_flagship_rec
        ModelTierBadge.FAST_FIRST_TEST -> R.string.ondevice_tier_fast_test
        ModelTierBadge.LIGHTWEIGHT -> R.string.ondevice_tier_lightweight
        ModelTierBadge.FLAGSHIP_GOOGLE -> R.string.ondevice_tier_flagship_google
        ModelTierBadge.ULTRA_FAST -> R.string.ondevice_tier_ultra_fast
        ModelTierBadge.VISION_MULTIMODAL -> R.string.ondevice_tier_vision_multimodal
        ModelTierBadge.COMING_SOON -> R.string.ondevice_tier_coming_soon
        ModelTierBadge.IMPORTED -> R.string.ondevice_tier_imported
    }
    val tierDot = when (spec.tier) {
        ModelTierBadge.FLAGSHIP_RECOMMENDED, ModelTierBadge.FLAGSHIP_GOOGLE -> colors.successDot
        ModelTierBadge.FAST_FIRST_TEST, ModelTierBadge.ULTRA_FAST -> colors.infoDot
        else -> colors.inkSubtle
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = spec.displayName,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = stringResource(
                        R.string.ondevice_model_meta_fmt,
                        spec.quantization,
                        formatByteSize(spec.expectedSizeBytes),
                        spec.estimatedRamMb,
                    ),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                TownBadge(label = stringResource(tierLabelRes), dotColor = tierDot)
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                when (progress.phase) {
                    DownloadPhase.DOWNLOADED -> {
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
                    DownloadPhase.DOWNLOADING -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_pause_btn),
                            fillWidth = false,
                            onClick = onPause,
                        )
                    }
                    DownloadPhase.PAUSED -> {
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
                    DownloadPhase.NOT_DOWNLOADED, DownloadPhase.FAILED -> {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_model_download_btn),
                            fillWidth = false,
                            onClick = onDownload,
                        )
                    }
                }
            }
        }

        if (progress.phase == DownloadPhase.DOWNLOADING) {
            val frac = progress.fraction
            if (frac != null) {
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
            Text(
                text = stringResource(
                    R.string.ondevice_download_progress_fmt,
                    formatByteSize(progress.downloadedBytes),
                    formatByteSize(progress.totalBytes),
                    formatByteSize(progress.bytesPerSecond),
                ),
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
        } else if (progress.phase == DownloadPhase.FAILED && !progress.errorMessage.isNullOrBlank()) {
            Text(
                text = progress.errorMessage,
                style = TownTheme.typography.badge,
                color = colors.danger,
            )
        }
    }
}

private fun copyPlainText(context: Context, label: String, text: String) {
    runCatching {
        context.getSystemService(ClipboardManager::class.java)
            ?.setPrimaryClip(ClipData.newPlainText(label, text))
    }
}
