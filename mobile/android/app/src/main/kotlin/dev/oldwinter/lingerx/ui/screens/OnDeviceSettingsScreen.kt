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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ApkInstaller
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.ondevice.AcceleratorPreference
import dev.oldwinter.lingerx.ondevice.DownloadPreflightResult
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.KvCacheQuantization
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.LoopbackUrlGuard
import dev.oldwinter.lingerx.ondevice.OnDeviceController
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.TermuxCommandTemplates
import dev.oldwinter.lingerx.ondevice.ThinkingEffort
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ui.components.DownloadPreflightSheet
import dev.oldwinter.lingerx.ui.components.LaunchPreflightSheet
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.OnDeviceHardwareHealthCard
import dev.oldwinter.lingerx.ui.components.OnDeviceModelCenterCard
import dev.oldwinter.lingerx.ui.components.OnDeviceUiProjections
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import androidx.compose.runtime.rememberCoroutineScope

/**
 * On-Device Models & Settings screen (Item 717 Phase 1 Track A):
 * 1. Automatic Device Hardware Health Card (Simple plain-language vs Expert 4-tile telemetry grid)
 * 2. Android On-Device Model Center (Fits-this-phone default filter, scenario grouping, 5-tier fluency,
 *    3-part preflight sheet, staged multi-artifact downloads, single-file + bundle-folder SAF import)
 * 3. Inference Preferences & Download Guardrails (bounded context tiers, engine/KV quant, thinking effort)
 * 4. Collapsed-by-default Advanced section for Phone Pi Agent & Loopback OpenAI server
 */
@Composable
fun OnDeviceSettingsScreen(
    controller: OnDeviceController,
    onBack: () -> Unit,
    onOpenLocalChat: () -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
    interfaceModeOverride: InterfaceMode? = null,
) {
    val state by controller.state.collectAsState()
    val colors = TownTheme.colors
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val modeControls = LocalModes.current
    val interfaceMode = interfaceModeOverride
        ?: if (modeControls?.session?.simple == false) InterfaceMode.EXPERT else InterfaceMode.SIMPLE

    var deleteTarget by remember { mutableStateOf<OnDeviceModelSpec?>(null) }
    var cancelDownloadTarget by remember { mutableStateOf<OnDeviceModelSpec?>(null) }
    var preflightRequest by remember { mutableStateOf<Pair<OnDeviceModelSpec, Boolean>?>(null) }
    var preflightEval by remember { mutableStateOf<Pair<DownloadPreflightResult, Boolean>?>(null) }
    var preflightLoading by remember { mutableStateOf(false) }
    var launchPreflightTarget by remember { mutableStateOf<OnDeviceModelSpec?>(null) }
    var externalHighlightModelId by remember { mutableStateOf<String?>(null) }
    var pendingUpgradeState by remember { mutableStateOf(OnDeviceUiProjections.PendingPackUpgradeState()) }
    var upgradeFlowActive by rememberSaveable { mutableStateOf(false) }
    var freeingMemoryInProgress by remember { mutableStateOf(false) }
    var hexagonActionInProgress by remember { mutableStateOf(false) }
    var htpResetState by remember { mutableStateOf(OnDeviceUiProjections.HtpSafeModeRecoveryState()) }
    var advancedExpanded by rememberSaveable { mutableStateOf(false) }

    val packGuidance = OnDeviceUiProjections.projectInferPackGuidance(state.hardware, state.inferPack)
    fun triggerInferPackUpgrade() {
        val (nextPending, action) = OnDeviceUiProjections.beginInferPackUpgrade(
            guidance = packGuidance,
            canRequestInstalls = ApkInstaller.canRequestInstalls(context),
        )
        pendingUpgradeState = nextPending
        when (action) {
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.NO_OP_BUNDLED_APP_UPDATE_REQUIRED -> Unit
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.OPEN_INSTALL_PERMISSION -> {
                upgradeFlowActive = false
                ApkInstaller.openUnknownSourcesSettings(context)
            }
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.REMOVE_THEN_INSTALL -> {
                upgradeFlowActive = true
                controller.removeInferPackBase()
            }
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.START_INSTALL_DIRECT -> {
                upgradeFlowActive = true
                controller.installInferPackBase()
            }
        }
    }

    fun cancelInferPackUpgrade() {
        pendingUpgradeState = OnDeviceUiProjections.PendingPackUpgradeState()
        upgradeFlowActive = false
        controller.cancelInferPackBaseDownload()
    }

    fun triggerHexagonPackAction(action: () -> Unit) {
        if (!OnDeviceUiProjections.canStartHexagonPackAction(
                localActionBusy = hexagonActionInProgress,
                packIsBusy = controller.state.value.hexagonPack.isBusy,
            )
        ) {
            return
        }
        hexagonActionInProgress = true
        scope.launch {
            try {
                action()
            } catch (ce: CancellationException) {
                throw ce
            } finally {
                hexagonActionInProgress = false
            }
        }
    }

    fun triggerResetHtpSafeMode() {
        if (htpResetState.inProgress) return
        scope.launch {
            OnDeviceUiProjections.executeHtpSafeModeReset(
                currentState = htpResetState,
                onStateChange = { htpResetState = it },
                performReset = { controller.resetHtpSafeModeSync() },
                isStillTrippedAfterReset = { controller.state.value.htpSafeModeTripped },
            )
        }
    }

    LaunchedEffect(state.htpSafeModeTripped) {
        if (state.htpSafeModeTripped && !htpResetState.inProgress) {
            htpResetState = OnDeviceUiProjections.HtpSafeModeRecoveryState()
        }
    }

    LaunchedEffect(htpResetState.phase) {
        if (htpResetState.phase == OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED) {
            delay(4_500L)
            if (htpResetState.phase == OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED) {
                htpResetState = OnDeviceUiProjections.HtpSafeModeRecoveryState()
            }
        }
    }

    fun triggerFreeMemoryForPreflight(elasticLoaded: Boolean) {
        if (freeingMemoryInProgress) return
        freeingMemoryInProgress = true
        scope.launch {
            try {
                if (elasticLoaded) {
                    withContext(Dispatchers.IO) { controller.parkExpertMemory(0L) }
                } else {
                    controller.unloadModel()
                    withTimeoutOrNull(5_000L) {
                        controller.state.first {
                            it.loadedModelId == null && it.enginePhase != EngineRuntimePhase.LOADING
                        }
                    }
                }
                controller.refreshHardwareAndDisk()
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Throwable) {
                controller.refreshHardwareAndDisk()
            } finally {
                freeingMemoryInProgress = false
            }
        }
    }

    LaunchedEffect(state.inferPack.phase, pendingUpgradeState) {
        val (nextState, action) = OnDeviceUiProjections.advancePendingPackUpgradeState(
            state = pendingUpgradeState,
            phase = state.inferPack.phase,
        )
        if (nextState != pendingUpgradeState) {
            pendingUpgradeState = nextState
        }
        when (action) {
            OnDeviceUiProjections.PendingPackUpgradeAction.START_INSTALL_AND_CLEAR -> {
                controller.installInferPackBase()
            }
            OnDeviceUiProjections.PendingPackUpgradeAction.CLEAR_ONLY -> {
                if (!state.inferPack.isBusy && state.inferPack.phase == NativePackPhase.READY) {
                    upgradeFlowActive = false
                }
            }
            OnDeviceUiProjections.PendingPackUpgradeAction.NONE -> {
                if (pendingUpgradeState.pendingAfterRemove && !pendingUpgradeState.observedRemoving) {
                    delay(1_500L)
                    if (pendingUpgradeState.pendingAfterRemove && !pendingUpgradeState.observedRemoving) {
                        pendingUpgradeState = OnDeviceUiProjections.PendingPackUpgradeState()
                        upgradeFlowActive = false
                    }
                }
            }
        }
        if (packGuidance.status == OnDeviceUiProjections.InferPackUpgradeStatus.UP_TO_DATE ||
            packGuidance.status == OnDeviceUiProjections.InferPackUpgradeStatus.UNSUPPORTED
        ) {
            upgradeFlowActive = false
        }
    }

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

    val importFileLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null) controller.importLocalModel(uri)
    }

    val importFolderLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocumentTree(),
    ) { treeUri ->
        if (treeUri != null) controller.importLocalModelBundle(treeUri)
    }

    LaunchedEffect(Unit) {
        controller.refreshHardwareAndDisk()
    }
    DisposableEffect(lifecycleOwner, controller) {
        var sawFirstResume = false
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                if (sawFirstResume) {
                    controller.refreshHardwareAndDisk()
                } else {
                    sawFirstResume = true
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(state.config.localServerModel) {
        if (state.config.localServerModel.isNotBlank() && extModelDraft.isBlank()) {
            extModelDraft = state.config.localServerModel
        }
    }
    LaunchedEffect(preflightRequest, state.hardware, state.config) {
        val req = preflightRequest
        if (req == null) {
            preflightEval = null
            preflightLoading = false
        } else {
            val (target, explicitOptIn) = req
            preflightLoading = true
            preflightEval = null
            val res = withContext(Dispatchers.IO) {
                controller.evaluateDownloadPreflight(target.id, explicitStorageSaverOptIn = explicitOptIn)
            }
            if (preflightRequest?.first?.id == target.id) {
                preflightEval = res
                preflightLoading = false
                if (res == null) preflightRequest = null
            }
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
            val rawEngineErr = state.engineError!!
            val isMissingPackErr = rawEngineErr == LingerInferNative.MISSING_INFER_PACK_MESSAGE
            val displayEngineErr = when {
                isMissingPackErr && interfaceMode == InterfaceMode.SIMPLE ->
                    stringResource(R.string.ondevice_pack_missing_simple_body)
                isMissingPackErr ->
                    stringResource(
                        R.string.ondevice_pack_missing_expert_body,
                        packGuidance.splitName,
                        packGuidance.targetEngineVersion,
                        packGuidance.pageAlignKb,
                    )
                else -> rawEngineErr
            }
            val canInstallFromBanner = isMissingPackErr && !state.inferPack.isReady && !state.inferPack.isBusy
            TownNoticeBanner(
                message = displayEngineErr,
                isError = true,
                actionLabel = if (canInstallFromBanner) stringResource(R.string.ondevice_hw_pack_install_btn) else null,
                onAction = if (canInstallFromBanner) ({ triggerInferPackUpgrade() }) else null,
            )
        }
        val rawStatusNotice = state.statusNotice
        if (!rawStatusNotice.isNullOrBlank()) {
            val safeNotice = if (
                interfaceMode == InterfaceMode.SIMPLE &&
                OnDeviceUiProjections.statusNoticeContainsTechnicalJargon(rawStatusNotice)
            ) {
                stringResource(R.string.ondevice_status_notice_storage_simple)
            } else {
                rawStatusNotice
            }
            TownNoticeBanner(message = safeNotice, isError = false)
        }

        // 1. Automatic Device Hardware Health Card
        OnDeviceHardwareHealthCard(
            state = state,
            interfaceMode = interfaceMode,
            upgradeInFlight = upgradeFlowActive || pendingUpgradeState.pendingAfterRemove,
            onInstallInferPack = { controller.installInferPackBase() },
            onUpgradeInferPack = { triggerInferPackUpgrade() },
            onInstallStagedInferPack = { controller.installStagedInferPackBase() },
            onCancelInferPack = { cancelInferPackUpgrade() },
            onRemoveInferPack = { controller.removeInferPackBase() },
            onOpenInstallPermission = { ApkInstaller.openUnknownSourcesSettings(context) },
            onRunUfsBenchmark = { controller.runUfsReadBenchmark(forceRefresh = true) },
            onOpenLocalChat = onOpenLocalChat,
            onUnloadModel = { controller.unloadModel() },
            onInstallHexagonPack = { triggerHexagonPackAction { controller.installHexagonPack() } },
            onInstallStagedHexagonPack = { triggerHexagonPackAction { controller.installStagedHexagonPack() } },
            onCancelHexagonPack = { controller.cancelHexagonPackDownload() },
            onRemoveHexagonPack = { triggerHexagonPackAction { controller.removeHexagonPack() } },
            hexagonActionInProgress = hexagonActionInProgress,
            htpResetState = htpResetState,
            onResetHtpSafeMode = { triggerResetHtpSafeMode() },
            onDismissHtpRecovered = { htpResetState = OnDeviceUiProjections.HtpSafeModeRecoveryState() },
        )

        // 2. Android On-Device Model Center
        OnDeviceModelCenterCard(
            state = state,
            interfaceMode = interfaceMode,
            onSelectMirror = { mirror -> controller.setDownloadMirror(mirror) },
            onRequestDownload = { spec, explicitOptIn -> preflightRequest = spec to explicitOptIn },
            onRetryWithMirror = { spec, mirror ->
                controller.setDownloadMirror(mirror)
                controller.startDownload(spec.id, explicitStorageSaverOptIn = spec.manualOptInOnly)
            },
            onPauseDownload = { modelId -> controller.cancelDownload(modelId) },
            onCancelDownload = { spec -> cancelDownloadTarget = spec },
            onLoadModel = { spec ->
                val loadedSpec = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
                val launchProj = OnDeviceUiProjections.projectLaunchPreflight(
                    spec = spec,
                    hardware = state.hardware,
                    inferPack = state.inferPack,
                    loadedModelSpec = loadedSpec,
                    isElasticMoeCurrentlyLoaded = OnDeviceUiProjections.isElasticMoeActive(state),
                )
                if (launchProj.requiresConfirmation) {
                    launchPreflightTarget = spec
                } else {
                    controller.selectExecutionSource(LocalExecutionSource.ON_DEVICE_LITERT)
                    controller.selectModel(spec.id, explicitStorageSaverOptIn = spec.manualOptInOnly)
                    controller.loadModel(spec.id)
                }
            },
            onDeleteModel = { spec -> deleteTarget = spec },
            onImportSingleFile = { importFileLauncher.launch(arrayOf("*/*")) },
            onImportBundleFolder = { importFolderLauncher.launch(null) },
            onUpgradeInferPack = { triggerInferPackUpgrade() },
            onCancelInferPack = { cancelInferPackUpgrade() },
            onInstallStagedInferPack = { controller.installStagedInferPackBase() },
            onOpenInstallPermission = { ApkInstaller.openUnknownSourcesSettings(context) },
            highlightedModelIdExternal = externalHighlightModelId,
            onClearExternalHighlight = { externalHighlightModelId = null },
        )

        // 3. Inference Preferences & Download Guardrails
        SettingsDepthCard(
            title = stringResource(R.string.ondevice_runtime_card_title),
        ) {
            if (interfaceMode == InterfaceMode.EXPERT) {
                SettingsDepthEyebrow(stringResource(R.string.ondevice_engine_pref_label))
                Text(
                    text = stringResource(R.string.ondevice_engine_routing_value),
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                )

                TownHairline()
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
                SettingsDepthEyebrow(stringResource(R.string.ondevice_kv_quant_label))
                TownSegmentedPill(
                    options = listOf(
                        KvCacheQuantization.F16.name to "F16",
                        KvCacheQuantization.Q8_0.name to "Q8_0",
                        KvCacheQuantization.Q4_0.name to "Q4_0",
                    ),
                    selectedKey = state.config.kvCacheQuant.name,
                    onSelect = { key ->
                        KvCacheQuantization.entries.firstOrNull { it.name == key }?.let {
                            controller.setKvCacheQuantization(it)
                        }
                    },
                    width = null,
                    modifier = Modifier.fillMaxWidth(),
                )

                TownHairline()
                SettingsDepthEyebrow(stringResource(R.string.ondevice_context_label))
                val contextTiers = OnDeviceUiProjections.availableContextTiers(state.hardware)
                val selectedTier = contextTiers.minByOrNull { kotlin.math.abs(it - state.config.maxContextTokens) }
                    ?: contextTiers.first()
                TownSegmentedPill(
                    options = contextTiers.map { tokens ->
                        tokens.toString() to if (tokens >= 1024) "${tokens / 1024}K" else tokens.toString()
                    },
                    selectedKey = selectedTier.toString(),
                    onSelect = { key ->
                        key.toIntOrNull()?.let { controller.setMaxContextTokens(it) }
                    },
                    width = null,
                    modifier = Modifier.fillMaxWidth(),
                )
                TownHairline()
            }

            // Default Thinking Depth (Simple & Expert)
            SettingsDepthEyebrow(stringResource(R.string.ondevice_thinking_effort_label))
            val currentEffort = state.config.effectiveThinkingEffort()
            TownSegmentedPill(
                options = listOf(
                    ThinkingEffort.NONE.name to stringResource(R.string.ondevice_thinking_off),
                    ThinkingEffort.LOW.name to stringResource(R.string.ondevice_thinking_light),
                    ThinkingEffort.MEDIUM.name to stringResource(R.string.ondevice_thinking_standard),
                    ThinkingEffort.HIGH.name to stringResource(R.string.ondevice_thinking_deep),
                ),
                selectedKey = currentEffort.name,
                onSelect = { key ->
                    ThinkingEffort.entries.firstOrNull { it.name == key }?.let {
                        controller.setThinkingEffort(it)
                    }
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
            SettingsDepthEyebrow(stringResource(R.string.ondevice_guardrails_eyebrow))
            SettingsDepthToggleRow(
                label = stringResource(R.string.ondevice_guard_wifi_label),
                subtitle = stringResource(R.string.ondevice_guard_wifi_sub),
                checked = state.config.wifiOnlyDownloads,
                onCheckedChange = { wifiOnly ->
                    controller.setDownloadGuards(
                        wifiOnly = wifiOnly,
                        pauseOnLowBattery = state.config.pauseOnLowBattery,
                        pauseOnThermal = state.config.pauseOnThermalThrottling,
                    )
                },
            )
            TownHairline()
            SettingsDepthToggleRow(
                label = stringResource(R.string.ondevice_guard_battery_label),
                subtitle = stringResource(R.string.ondevice_guard_battery_sub),
                checked = state.config.pauseOnLowBattery,
                onCheckedChange = { lowBat ->
                    controller.setDownloadGuards(
                        wifiOnly = state.config.wifiOnlyDownloads,
                        pauseOnLowBattery = lowBat,
                        pauseOnThermal = state.config.pauseOnThermalThrottling,
                    )
                },
            )
            TownHairline()
            SettingsDepthToggleRow(
                label = stringResource(R.string.ondevice_guard_thermal_label),
                subtitle = stringResource(R.string.ondevice_guard_thermal_sub),
                checked = state.config.pauseOnThermalThrottling,
                onCheckedChange = { thermal ->
                    controller.setDownloadGuards(
                        wifiOnly = state.config.wifiOnlyDownloads,
                        pauseOnLowBattery = state.config.pauseOnLowBattery,
                        pauseOnThermal = thermal,
                    )
                },
            )

            TownHairline()
            Text(
                text = stringResource(R.string.ondevice_boundary_note),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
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

    // Async Pre-Download Preflight Sheet (zero synchronous disk/network I/O on main thread)
    preflightRequest?.let { (target, explicitOptIn) ->
        val projection = if (!preflightLoading && preflightEval != null) {
            val (result, isMetered) = preflightEval!!
            OnDeviceUiProjections.projectPreflight(
                result = result,
                hardware = state.hardware,
                isMeteredNetwork = isMetered,
                wifiOnlyEnabled = state.config.wifiOnlyDownloads,
                spec = target,
                inferPack = state.inferPack,
                manualOptInConfirmed = !target.manualOptInOnly || explicitOptIn,
            )
        } else {
            null
        }
        DownloadPreflightSheet(
            spec = target,
            preflight = projection,
            hardwareUfsReadMbPerSec = state.hardware.ufsSequentialReadMbPerSec,
            inferPack = state.inferPack,
            interfaceMode = interfaceMode,
            onConfirmDownload = {
                preflightRequest = null
                controller.startDownload(
                    modelId = target.id,
                    allowMeteredOnce = false,
                    explicitStorageSaverOptIn = explicitOptIn,
                )
            },
            onDownloadMeteredOnce = {
                preflightRequest = null
                controller.startDownload(
                    modelId = target.id,
                    allowMeteredOnce = true,
                    explicitStorageSaverOptIn = explicitOptIn,
                )
            },
            onUpgradeInferPack = { triggerInferPackUpgrade() },
            onCancelInferPack = { cancelInferPackUpgrade() },
            onInstallStagedInferPack = { controller.installStagedInferPackBase() },
            onOpenInstallPermission = { ApkInstaller.openUnknownSourcesSettings(context) },
            onRunUfsBenchmark = { controller.runUfsReadBenchmark(forceRefresh = true) },
            onJumpToRecommended = { recommendedId ->
                preflightRequest = null
                externalHighlightModelId = recommendedId
            },
            onDismiss = { preflightRequest = null },
        )
    }

    // Pre-Launch Preflight Sheet (UFS read speed / tight RAM / 8 GB block / v0.3.0 pack check)
    launchPreflightTarget?.let { target ->
        val loadedSpec = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
        val elasticLoaded = OnDeviceUiProjections.isElasticMoeActive(state)
        val launchProj = OnDeviceUiProjections.projectLaunchPreflight(
            spec = target,
            hardware = state.hardware,
            inferPack = state.inferPack,
            loadedModelSpec = loadedSpec,
            isElasticMoeCurrentlyLoaded = elasticLoaded,
        )
        LaunchPreflightSheet(
            projection = launchProj,
            hardwareUfsReadMbPerSec = state.hardware.ufsSequentialReadMbPerSec,
            inferPack = state.inferPack,
            interfaceMode = interfaceMode,
            onContinueLoad = {
                launchPreflightTarget = null
                controller.selectExecutionSource(LocalExecutionSource.ON_DEVICE_LITERT)
                controller.selectModel(target.id, explicitStorageSaverOptIn = target.manualOptInOnly)
                controller.loadModel(target.id)
            },
            onFreeMemory = {
                triggerFreeMemoryForPreflight(elasticLoaded = elasticLoaded)
            },
            onChooseLighterModel = { altId ->
                launchPreflightTarget = null
                externalHighlightModelId = altId
            },
            onUpgradeInferPack = { triggerInferPackUpgrade() },
            onCancelInferPack = { cancelInferPackUpgrade() },
            onInstallStagedInferPack = { controller.installStagedInferPackBase() },
            onOpenInstallPermission = { ApkInstaller.openUnknownSourcesSettings(context) },
            onDismiss = { launchPreflightTarget = null },
        )
    }

    cancelDownloadTarget?.let { target ->
        val displayTitle = if (interfaceMode == InterfaceMode.SIMPLE) {
            OnDeviceUiProjections.sanitizeSimpleModelName(target.displayName)
        } else {
            target.displayName
        }
        TownConfirmSheet(
            title = stringResource(R.string.ondevice_dl_cancel_confirm_title, displayTitle),
            body = stringResource(R.string.ondevice_dl_cancel_confirm_body),
            confirmLabel = stringResource(R.string.ondevice_dl_cancel_confirm_btn),
            destructive = true,
            onDismiss = { cancelDownloadTarget = null },
            onConfirm = {
                controller.discardDownload(target.id)
                cancelDownloadTarget = null
            },
        )
    }

    deleteTarget?.let { target ->
        val displayTitle = if (interfaceMode == InterfaceMode.SIMPLE) {
            OnDeviceUiProjections.sanitizeSimpleModelName(target.displayName)
        } else {
            target.displayName
        }
        TownConfirmSheet(
            title = stringResource(R.string.ondevice_model_delete_title, displayTitle),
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

private fun copyPlainText(context: Context, label: String, text: String) {
    runCatching {
        context.getSystemService(ClipboardManager::class.java)
            ?.setPrimaryClip(ClipData.newPlainText(label, text))
    }
}
