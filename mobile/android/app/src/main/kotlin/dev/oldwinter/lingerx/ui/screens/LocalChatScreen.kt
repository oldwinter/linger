package dev.oldwinter.lingerx.ui.screens

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ApkInstaller
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.ExpertMemoryParkResult
import dev.oldwinter.lingerx.ondevice.LocalChatMessage
import dev.oldwinter.lingerx.ondevice.LocalChatSession
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.LocalImageAttachment
import dev.oldwinter.lingerx.ondevice.LocalInferenceMetrics
import dev.oldwinter.lingerx.ondevice.LocalToolCallEvent
import dev.oldwinter.lingerx.ondevice.OnDeviceController
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ui.components.LaunchPreflightSheet
import dev.oldwinter.lingerx.ui.components.LocalImageAttachmentBubbleRow
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.OnDeviceLiveHudCapsule
import dev.oldwinter.lingerx.ui.components.OnDeviceUiProjections
import dev.oldwinter.lingerx.ui.components.PickedImageCopyResult
import dev.oldwinter.lingerx.ui.components.StreamTransitionHapticEffect
import dev.oldwinter.lingerx.ui.components.ThinkingDepthCapsuleBar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.VlmAttachmentPreviewStrip
import dev.oldwinter.lingerx.ui.components.copyPickedImageToLocalCache
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.Locale

/**
 * Native on-device streaming chat surface (Item 717 Phase 1 Track A):
 * - Top integrated collapsible Live Performance HUD & 3-stage model load feedback
 * - Orca-style Thinking Depth Capsule (`Off / Light / Standard / Deep`)
 * - VLM Image Attachment picker + zero-reload `256 / 512 / 1024` HD OCR resolution switcher
 * - Mixed image + text message bubbles & strict Simple-mode zero-jargon enforcement
 */
@Composable
fun LocalChatScreen(
    controller: OnDeviceController,
    onBack: () -> Unit,
    onOpenSettings: () -> Unit,
    returnKeySends: Boolean = false,
    modifier: Modifier = Modifier,
    interfaceModeOverride: InterfaceMode? = null,
) {
    val state by controller.state.collectAsState()
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    StreamTransitionHapticEffect(scopeKey = state.activeSessionId, isStreaming = state.isGenerating)
    val modeControls = LocalModes.current
    val interfaceMode = interfaceModeOverride
        ?: if (modeControls?.session?.simple == false) InterfaceMode.EXPERT else InterfaceMode.SIMPLE

    var draft by rememberSaveable(state.activeSessionId) { mutableStateOf("") }
    var pendingImages by remember(state.activeSessionId) { mutableStateOf<List<LocalImageAttachment>>(emptyList()) }
    var imagePickError by remember { mutableStateOf<String?>(null) }
    var sourceSwitchNotice by remember { mutableStateOf<String?>(null) }
    var showModeSwitcher by remember { mutableStateOf(false) }
    var showSessionsSheet by remember { mutableStateOf(false) }
    var parkingInProgress by remember { mutableStateOf(false) }
    var freeingMemoryInProgress by remember { mutableStateOf(false) }
    var htpResetState by remember { mutableStateOf(OnDeviceUiProjections.HtpSafeModeRecoveryState()) }
    var lastParkResult by remember(state.loadedModelId) { mutableStateOf<ExpertMemoryParkResult?>(null) }
    var launchPreflightTarget by remember { mutableStateOf<OnDeviceModelSpec?>(null) }
    var pendingUpgradeState by remember { mutableStateOf(OnDeviceUiProjections.PendingPackUpgradeState()) }
    val latestLoadedModelId by rememberUpdatedState(state.loadedModelId)

    val packGuidance = OnDeviceUiProjections.projectInferPackGuidance(state.hardware, state.inferPack)
    fun triggerInferPackUpgrade() {
        val (nextPending, action) = OnDeviceUiProjections.beginInferPackUpgrade(
            guidance = packGuidance,
            canRequestInstalls = ApkInstaller.canRequestInstalls(context),
        )
        pendingUpgradeState = nextPending
        when (action) {
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.NO_OP_BUNDLED_APP_UPDATE_REQUIRED -> Unit
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.OPEN_INSTALL_PERMISSION ->
                ApkInstaller.openUnknownSourcesSettings(context)
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.REMOVE_THEN_INSTALL ->
                controller.removeInferPackBase()
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.START_INSTALL_DIRECT ->
                controller.installInferPackBase()
        }
    }

    fun cancelInferPackUpgrade() {
        pendingUpgradeState = OnDeviceUiProjections.PendingPackUpgradeState()
        controller.cancelInferPackBaseDownload()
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

    LaunchedEffect(state.inferPack.phase, pendingUpgradeState) {
        val (nextState, action) = OnDeviceUiProjections.advancePendingPackUpgradeState(
            state = pendingUpgradeState,
            phase = state.inferPack.phase,
        )
        if (nextState != pendingUpgradeState) {
            pendingUpgradeState = nextState
        }
        when (action) {
            OnDeviceUiProjections.PendingPackUpgradeAction.START_INSTALL_AND_CLEAR ->
                controller.installInferPackBase()
            OnDeviceUiProjections.PendingPackUpgradeAction.CLEAR_ONLY -> Unit
            OnDeviceUiProjections.PendingPackUpgradeAction.NONE -> {
                if (pendingUpgradeState.pendingAfterRemove && !pendingUpgradeState.observedRemoving) {
                    delay(1_500L)
                    if (pendingUpgradeState.pendingAfterRemove && !pendingUpgradeState.observedRemoving) {
                        pendingUpgradeState = OnDeviceUiProjections.PendingPackUpgradeState()
                    }
                }
            }
        }
    }

    fun triggerManualParkExpertMemory(refreshHardwareAfter: Boolean = false) {
        if (parkingInProgress) return
        if (!OnDeviceUiProjections.isElasticMoeActive(state)) return
        val expectedModelId = state.loadedModelId ?: return
        parkingInProgress = true
        scope.launch {
            try {
                val result = try {
                    withContext(Dispatchers.IO) { controller.parkExpertMemory(0L) }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: Throwable) {
                    ExpertMemoryParkResult(ok = false, error = err.message ?: "Failed to release cache")
                }
                if (latestLoadedModelId == expectedModelId) {
                    lastParkResult = result
                }
                if (refreshHardwareAfter) {
                    controller.refreshHardwareAndDisk()
                }
            } finally {
                parkingInProgress = false
            }
        }
    }

    fun triggerFreeMemoryForPreflight(elasticLoaded: Boolean) {
        if (elasticLoaded) {
            triggerManualParkExpertMemory(refreshHardwareAfter = true)
            return
        }
        if (freeingMemoryInProgress) return
        freeingMemoryInProgress = true
        scope.launch {
            try {
                controller.unloadModel()
                withTimeoutOrNull(5_000L) {
                    controller.state.first {
                        it.loadedModelId == null && it.enginePhase != EngineRuntimePhase.LOADING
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

    val imageCopyErrorText = stringResource(R.string.ondevice_vlm_image_copy_error)
    val imageTooLargeText = stringResource(R.string.ondevice_vlm_image_too_large)
    val imageInvalidText = stringResource(R.string.ondevice_vlm_image_invalid)
    val sourceSwitchStoppedText = stringResource(R.string.ondevice_chat_source_switch_stopped)

    fun cleanupUnreferencedImagesAsync(
        candidates: List<LocalImageAttachment>,
        retained: List<LocalImageAttachment> = emptyList(),
    ) {
        if (candidates.isEmpty()) return
        val referenced = OnDeviceUiProjections.collectReferencedHistoryImagePaths(state.sessions)
        val retainedPaths = retained.map { it.path }.toSet()
        scope.launch {
            withContext(Dispatchers.IO) {
                OnDeviceUiProjections.deleteUnreferencedCachedImages(
                    candidates = candidates,
                    referencedHistoryPaths = referenced,
                    retainedPaths = retainedPaths,
                )
            }
        }
    }

    val importLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null) {
            controller.importLocalModel(uri)
        }
    }

    val imagePickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.GetContent(),
    ) { uri ->
        if (uri != null) {
            scope.launch {
                when (
                    val result = copyPickedImageToLocalCache(
                        context = context,
                        uri = uri,
                        maxEdge = state.config.visionResolution,
                    )
                ) {
                    is PickedImageCopyResult.Success -> {
                        imagePickError = null
                        val (retained, evicted) = OnDeviceUiProjections.appendPendingAttachmentBounded(
                            current = pendingImages,
                            added = result.attachment,
                        )
                        pendingImages = retained
                        cleanupUnreferencedImagesAsync(evicted, retained)
                    }
                    PickedImageCopyResult.TooLarge -> imagePickError = imageTooLargeText
                    PickedImageCopyResult.InvalidImage -> imagePickError = imageInvalidText
                    PickedImageCopyResult.IoError -> imagePickError = imageCopyErrorText
                }
            }
        }
    }

    val lifecycleOwner = LocalLifecycleOwner.current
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

    val activeSession = state.activeSession
    val messages = activeSession?.messages.orEmpty()
    val listState = rememberLazyListState()

    LaunchedEffect(messages.size, messages.lastOrNull()?.content?.length) {
        if (messages.isNotEmpty()) {
            runCatching { listState.scrollToItem(messages.lastIndex) }
        }
    }

    val headerPillLabel = resolveActiveModePillLabel(state, interfaceMode)
    val headerDotColor = when {
        state.config.activeSource == LocalExecutionSource.ON_DEVICE_LITERT && state.loadedModelId != null -> colors.successDot
        state.config.activeSource == LocalExecutionSource.ON_DEVICE_LITERT && state.downloadedModels.isNotEmpty() -> colors.infoDot
        state.config.activeSource == LocalExecutionSource.LOCAL_OPENAI_SERVER && state.localServerProbe.reachable -> colors.successDot
        state.config.activeSource == LocalExecutionSource.PHONE_PI_AGENT && state.phonePiProbe.reachable -> colors.successDot
        else -> colors.warn
    }

    val supportsVision = OnDeviceUiProjections.activeModelSupportsVision(state)
    val supportsThinking = OnDeviceUiProjections.activeModelSupportsThinking(state)
    val effectiveThinkingEffort = OnDeviceUiProjections.resolveEffectiveThinkingEffort(state)
    val activePendingImages = if (supportsVision) pendingImages else emptyList()
    val canSend = (draft.trim().isNotEmpty() || activePendingImages.isNotEmpty()) && !state.isGenerating

    // Automatically clear unsent VLM attachments and delete their temp cache files when leaving vision mode.
    LaunchedEffect(supportsVision) {
        if (!supportsVision && pendingImages.isNotEmpty()) {
            val toCleanup = pendingImages
            pendingImages = emptyList()
            imagePickError = null
            cleanupUnreferencedImagesAsync(toCleanup)
        }
    }

    fun submitDraft() {
        val trimmed = draft.trim()
        val imagesToSend = if (supportsVision) {
            pendingImages.map { it.copy(maxEdge = state.config.visionResolution) }
        } else {
            emptyList()
        }
        if ((trimmed.isEmpty() && imagesToSend.isEmpty()) || state.isGenerating) return
        draft = ""
        pendingImages = emptyList()
        imagePickError = null
        sourceSwitchNotice = null
        controller.sendMessage(
            rawText = trimmed,
            images = imagesToSend,
            thinkingEffortOverride = effectiveThinkingEffort,
        )
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasChat)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
    ) {
        // Top header bar with clickable execution-mode & privacy capsule
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.chat_back_a11y),
                onClick = {
                    haptics?.tick()
                    onBack()
                },
            )

            Column(
                modifier = Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        showModeSwitcher = true
                    }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(headerDotColor),
                    )
                    Text(
                        text = headerPillLabel,
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    TownIcon(
                        resId = R.drawable.ic_town_chevron_down,
                        contentDescription = null,
                        size = 14.dp,
                        tint = colors.inkMuted,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_shield,
                        contentDescription = null,
                        size = 11.dp,
                        tint = colors.successText,
                    )
                    Text(
                        text = stringResource(R.string.ondevice_chat_privacy_badge),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            TownCompactIconButton(
                iconRes = R.drawable.ic_town_history,
                contentDescription = stringResource(R.string.ondevice_chat_sessions_a11y),
                onClick = {
                    haptics?.tick()
                    showSessionsSheet = true
                },
            )
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_settings,
                contentDescription = stringResource(R.string.ondevice_chat_settings_a11y),
                onClick = {
                    haptics?.tick()
                    onOpenSettings()
                },
            )
        }

        TownHairline(color = colors.borderHairline)

        // Module 3: Lightweight collapsible Live Performance HUD + staged model load feedback
        OnDeviceLiveHudCapsule(
            state = state,
            interfaceMode = interfaceMode,
            parkingInProgress = parkingInProgress,
            lastParkResult = lastParkResult,
            onParkExpertMemory = { triggerManualParkExpertMemory() },
            htpResetState = htpResetState,
            onResetHtpSafeMode = { triggerResetHtpSafeMode() },
            onDismissHtpRecovered = { htpResetState = OnDeviceUiProjections.HtpSafeModeRecoveryState() },
        )

        if (state.enginePhase != EngineRuntimePhase.LOADING && !state.engineError.isNullOrBlank()) {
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
            Box(modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp)) {
                TownNoticeBanner(
                    message = displayEngineErr,
                    isError = true,
                    actionLabel = if (canInstallFromBanner) stringResource(R.string.ondevice_hw_pack_install_btn) else null,
                    onAction = if (canInstallFromBanner) ({ triggerInferPackUpgrade() }) else null,
                )
            }
        }
        if (!imagePickError.isNullOrBlank()) {
            Box(modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp)) {
                TownNoticeBanner(message = imagePickError!!, isError = true)
            }
        }
        if (!sourceSwitchNotice.isNullOrBlank()) {
            Box(modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp)) {
                TownNoticeBanner(message = sourceSwitchNotice!!, isError = false)
            }
        }

        // Message timeline or empty onboarding state
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            TownReadableContainer {
                if (messages.isEmpty()) {
                    LocalChatEmptyState(
                        state = state,
                        interfaceMode = interfaceMode,
                        onOpenSettings = onOpenSettings,
                        onImportModel = { importLauncher.launch(arrayOf("*/*")) },
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = adaptive.pageHorizontalPadding, vertical = 20.dp),
                    )
                } else {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(
                            horizontal = adaptive.pageHorizontalPadding,
                            vertical = 14.dp,
                        ),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        items(items = messages, key = { it.id }) { msg ->
                            LocalChatMessageBubble(
                                message = msg,
                                interfaceMode = interfaceMode,
                            )
                        }
                    }
                }
            }
        }

        TownHairline(color = colors.borderHairline)

        // Module 4: Composer with VLM attachment strip, HD OCR resolution tiers, and Thinking Depth Capsule
        TownReadableContainer {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = adaptive.pageHorizontalPadding, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                if (supportsVision && pendingImages.isNotEmpty()) {
                    VlmAttachmentPreviewStrip(
                        attachments = pendingImages,
                        visionResolutionEdge = state.config.visionResolution,
                        onSelectVisionResolution = { edge ->
                            controller.setVisionResolution(edge)
                            pendingImages = pendingImages.map { it.copy(maxEdge = edge) }
                        },
                        onRemoveAttachment = { target ->
                            val next = pendingImages.filterNot { it.path == target.path }
                            pendingImages = next
                            cleanupUnreferencedImagesAsync(listOf(target), next)
                        },
                    )
                }

                if (supportsThinking) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.End,
                    ) {
                        ThinkingDepthCapsuleBar(
                            effort = effectiveThinkingEffort,
                            onSelectEffort = { effort -> controller.setThinkingEffort(effort) },
                        )
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (supportsVision) {
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_image,
                            contentDescription = stringResource(R.string.ondevice_vlm_pick_image_a11y),
                            tint = if (pendingImages.isNotEmpty()) colors.ink else colors.inkSecondary,
                            containerColor = colors.muted,
                            iconSize = 18.dp,
                            onClick = {
                                haptics?.tick()
                                imagePickerLauncher.launch("image/*")
                            },
                        )
                    }

                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(TownTheme.shapes.composer)
                            .background(colors.muted)
                            .border(0.5.dp, colors.borderHairline, TownTheme.shapes.composer)
                            .padding(horizontal = 14.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (draft.isEmpty()) {
                            Text(
                                text = stringResource(
                                    if (state.config.activeSource == LocalExecutionSource.PHONE_PI_AGENT) {
                                        R.string.ondevice_chat_composer_placeholder_pi
                                    } else {
                                        R.string.ondevice_chat_composer_placeholder
                                    },
                                ),
                                style = TownTheme.typography.body,
                                color = colors.inkSubtle,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        BasicTextField(
                            value = draft,
                            onValueChange = { draft = it },
                            textStyle = TownTheme.typography.body.copy(color = colors.ink),
                            cursorBrush = SolidColor(colors.focus),
                            maxLines = 5,
                            keyboardOptions = KeyboardOptions(
                                imeAction = if (returnKeySends) ImeAction.Send else ImeAction.Default,
                            ),
                            keyboardActions = KeyboardActions(
                                onSend = {
                                    if (canSend) {
                                        haptics?.tick()
                                        submitDraft()
                                    }
                                },
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 11.dp),
                        )
                    }

                    Box(
                        modifier = Modifier
                            .size(TownTheme.spacing.touchTarget)
                            .clip(CircleShape)
                            .clickable(
                                enabled = state.isGenerating || canSend,
                                role = Role.Button,
                            ) {
                                haptics?.tick()
                                if (state.isGenerating) {
                                    controller.stopGeneration()
                                } else {
                                    submitDraft()
                                }
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .background(
                                    when {
                                        state.isGenerating -> colors.danger
                                        canSend -> colors.ink
                                        else -> colors.muted
                                    },
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            TownIcon(
                                resId = if (state.isGenerating) R.drawable.ic_town_close else R.drawable.ic_town_send_up,
                                contentDescription = stringResource(
                                    if (state.isGenerating) R.string.ondevice_chat_stop_a11y else R.string.chat_send_a11y,
                                ),
                                size = 17.dp,
                                tint = when {
                                    state.isGenerating -> colors.onFill
                                    canSend -> colors.onPrimary
                                    else -> colors.inkSubtle
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    if (showModeSwitcher) {
        ExecutionSourceSwitcherSheet(
            state = state,
            interfaceMode = interfaceMode,
            onDismiss = { showModeSwitcher = false },
            onSelectSource = { source ->
                if (state.isGenerating && source != state.config.activeSource) {
                    sourceSwitchNotice = sourceSwitchStoppedText
                }
                controller.selectExecutionSource(source)
                showModeSwitcher = false
            },
            onSelectAndLoadModel = { modelId ->
                showModeSwitcher = false
                val targetSpec = state.allModels.firstOrNull { it.id == modelId }
                val loadedSpec = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
                val launchProj = targetSpec?.let {
                    OnDeviceUiProjections.projectLaunchPreflight(
                        spec = it,
                        hardware = state.hardware,
                        inferPack = state.inferPack,
                        loadedModelSpec = loadedSpec,
                        isElasticMoeCurrentlyLoaded = OnDeviceUiProjections.isElasticMoeActive(state),
                    )
                }
                if (targetSpec != null && launchProj?.requiresConfirmation == true) {
                    launchPreflightTarget = targetSpec
                } else {
                    if (state.isGenerating && state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT) {
                        sourceSwitchNotice = sourceSwitchStoppedText
                    }
                    controller.selectExecutionSource(LocalExecutionSource.ON_DEVICE_LITERT)
                    controller.selectModel(modelId, explicitStorageSaverOptIn = targetSpec?.manualOptInOnly == true)
                    controller.loadModel(modelId)
                }
            },
            onOpenSettings = {
                showModeSwitcher = false
                onOpenSettings()
            },
        )
    }

    if (showSessionsSheet) {
        LocalSessionsSheet(
            sessions = state.sessions,
            activeSessionId = state.activeSessionId,
            onDismiss = { showSessionsSheet = false },
            onCreate = {
                controller.createSession()
                showSessionsSheet = false
            },
            onSelect = { id ->
                controller.selectSession(id)
                showSessionsSheet = false
            },
            onClearCurrent = {
                val toCleanup = pendingImages
                pendingImages = emptyList()
                cleanupUnreferencedImagesAsync(toCleanup)
                controller.clearActiveSession()
                showSessionsSheet = false
            },
            onDelete = { id ->
                controller.deleteSession(id)
            },
        )
    }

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
                if (state.isGenerating && state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT) {
                    sourceSwitchNotice = sourceSwitchStoppedText
                }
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
                if (OnDeviceUiProjections.isModelDownloadedForQuickSwitch(state, altId)) {
                    val altSpec = state.allModels.firstOrNull { it.id == altId }
                    val altLaunchProj = altSpec?.let {
                        OnDeviceUiProjections.projectLaunchPreflight(
                            spec = it,
                            hardware = state.hardware,
                            inferPack = state.inferPack,
                            loadedModelSpec = loadedSpec,
                            isElasticMoeCurrentlyLoaded = elasticLoaded,
                        )
                    }
                    if (altSpec != null && altLaunchProj?.requiresConfirmation == true) {
                        launchPreflightTarget = altSpec
                    } else {
                        if (state.isGenerating && state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT) {
                            sourceSwitchNotice = sourceSwitchStoppedText
                        }
                        controller.selectExecutionSource(LocalExecutionSource.ON_DEVICE_LITERT)
                        controller.selectModel(altId, explicitStorageSaverOptIn = altSpec?.manualOptInOnly == true)
                        controller.loadModel(altId)
                    }
                } else {
                    onOpenSettings()
                }
            },
            onUpgradeInferPack = { triggerInferPackUpgrade() },
            onCancelInferPack = { cancelInferPackUpgrade() },
            onInstallStagedInferPack = { controller.installStagedInferPackBase() },
            onOpenInstallPermission = { ApkInstaller.openUnknownSourcesSettings(context) },
            onDismiss = { launchPreflightTarget = null },
        )
    }
}

@Composable
private fun resolveActiveModePillLabel(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
): String = when (state.config.activeSource) {
    LocalExecutionSource.ON_DEVICE_LITERT -> {
        val loaded = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
        when {
            loaded != null && interfaceMode == InterfaceMode.SIMPLE ->
                stringResource(
                    R.string.ondevice_chat_pill_litert_unloaded,
                    OnDeviceUiProjections.sanitizeSimpleModelName(loaded.displayName),
                )
            loaded != null -> stringResource(
                R.string.ondevice_chat_pill_litert_loaded,
                loaded.displayName,
                OnDeviceUiProjections.formatHonestActiveBackend(
                    hardware = state.hardware,
                    hexagonPack = state.hexagonPack,
                    activeBackend = state.activeBackendLabel,
                    engineFamily = state.activeEngineFamily,
                ),
            )
            state.downloadedModels.isNotEmpty() -> {
                val selected = state.selectedModel ?: state.downloadedModels.first()
                val label = if (interfaceMode == InterfaceMode.SIMPLE) {
                    OnDeviceUiProjections.sanitizeSimpleModelName(selected.displayName)
                } else {
                    selected.displayName
                }
                stringResource(R.string.ondevice_chat_pill_litert_unloaded, label)
            }
            else -> stringResource(R.string.ondevice_chat_pill_litert_empty)
        }
    }
    LocalExecutionSource.LOCAL_OPENAI_SERVER -> stringResource(R.string.ondevice_chat_pill_local_server)
    LocalExecutionSource.PHONE_PI_AGENT -> stringResource(R.string.ondevice_chat_pill_phone_pi)
}

@Composable
private fun LocalChatEmptyState(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    onOpenSettings: () -> Unit,
    onImportModel: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card

    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 420.dp)
                .clip(shape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, shape)
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted),
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = when (state.config.activeSource) {
                            LocalExecutionSource.PHONE_PI_AGENT -> R.drawable.ic_town_terminal
                            else -> R.drawable.ic_town_cpu
                        },
                        contentDescription = null,
                        size = 19.dp,
                        tint = colors.ink,
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    val titleRes = when {
                        state.config.activeSource == LocalExecutionSource.LOCAL_OPENAI_SERVER -> R.string.ondevice_chat_empty_server_title
                        state.config.activeSource == LocalExecutionSource.PHONE_PI_AGENT -> R.string.ondevice_chat_empty_pi_title
                        state.downloadedModels.isEmpty() -> R.string.ondevice_chat_empty_no_model_title
                        else -> R.string.ondevice_chat_empty_ready_title
                    }
                    Text(
                        text = stringResource(titleRes),
                        style = TownTheme.typography.cardTitle,
                        color = colors.ink,
                    )
                }
            }

            val bodyText = when {
                state.config.activeSource == LocalExecutionSource.LOCAL_OPENAI_SERVER ->
                    stringResource(R.string.ondevice_chat_empty_server_body, state.config.localServerUrl)
                state.config.activeSource == LocalExecutionSource.PHONE_PI_AGENT ->
                    stringResource(R.string.ondevice_chat_empty_pi_body)
                state.downloadedModels.isEmpty() ->
                    stringResource(R.string.ondevice_chat_empty_no_model_body)
                else ->
                    stringResource(R.string.ondevice_chat_empty_ready_body)
            }
            Text(
                text = bodyText,
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )

            if (interfaceMode == InterfaceMode.SIMPLE) {
                TownBadge(
                    label = stringResource(R.string.ondevice_chat_empty_simple_ready_tip),
                    dotColor = colors.successDot,
                )
            } else if (state.hardware.totalRamBytes > 0L) {
                val chipLabel = state.hardware.socModel.ifBlank { state.hardware.deviceModel }.ifBlank { "Android" }
                TownBadge(
                    label = stringResource(
                        R.string.ondevice_chat_empty_hw_tip,
                        chipLabel,
                        formatByteSize(state.hardware.totalRamBytes),
                        state.hardware.recommendedMaxContext,
                    ),
                    dotColor = if (state.hardware.isHighMemoryTier) colors.successDot else colors.infoDot,
                )
            }

            when {
                state.config.activeSource == LocalExecutionSource.ON_DEVICE_LITERT && state.downloadedModels.isEmpty() -> {
                    TownPrimaryButton(
                        label = stringResource(R.string.ondevice_chat_empty_download_btn),
                        onClick = onOpenSettings,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    TownSecondaryButton(
                        label = stringResource(
                            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_chat_empty_simple_import_btn
                            else R.string.ondevice_import_btn,
                        ),
                        loading = state.importingModel,
                        onClick = onImportModel,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.ondevice_chat_configure_btn),
                        onClick = onOpenSettings,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }
}

@Composable
private fun LocalChatMessageBubble(
    message: LocalChatMessage,
    interfaceMode: InterfaceMode,
) {
    val colors = TownTheme.colors
    val isUser = message.role == "user"

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (!isUser && message.toolCalls.isNotEmpty()) {
            Column(
                modifier = Modifier.widthIn(max = 340.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                message.toolCalls.forEach { call ->
                    LocalToolCallCard(call = call)
                }
            }
        }

        if (!isUser && message.thinking.isNotBlank()) {
            var expanded by remember(message.id) { mutableStateOf(false) }
            Column(
                modifier = Modifier
                    .widthIn(max = 340.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.muted)
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 11.dp, vertical = 7.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_sparkles,
                        contentDescription = null,
                        size = 13.dp,
                        tint = colors.inkMuted,
                    )
                    Text(
                        text = stringResource(R.string.ondevice_chat_thinking_label),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                    Spacer(Modifier.weight(1f))
                    TownIcon(
                        resId = if (expanded) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                        contentDescription = null,
                        size = 13.dp,
                        tint = colors.inkMuted,
                    )
                }
                AnimatedVisibility(visible = expanded) {
                    Text(
                        text = message.thinking,
                        style = TownTheme.typography.meta,
                        color = colors.inkSecondary,
                    )
                }
            }
        }

        Box(
            modifier = Modifier
                .widthIn(max = 340.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(if (isUser) colors.bubbleOwn else colors.bubblePeer)
                .padding(horizontal = 13.dp, vertical = 10.dp),
        ) {
            when {
                isUser -> {
                    Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
                        if (message.imageAttachments.isNotEmpty()) {
                            LocalImageAttachmentBubbleRow(attachments = message.imageAttachments)
                        }
                        if (message.content.isNotBlank()) {
                            TownMarkdown(
                                markdown = message.content,
                                style = TownMarkdownDefaults.own(),
                            )
                        }
                    }
                }
                !message.error.isNullOrBlank() && message.content.isBlank() -> {
                    Text(
                        text = message.error,
                        style = TownTheme.typography.meta,
                        color = colors.danger,
                    )
                }
                message.content.isBlank() && message.streaming -> {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(13.dp),
                            strokeWidth = 1.6.dp,
                            color = colors.inkMuted,
                        )
                        Text(
                            text = stringResource(R.string.ondevice_chat_generating_placeholder),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    }
                }
                else -> {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        TownMarkdown(
                            markdown = message.content,
                            style = TownMarkdownDefaults.peer(),
                        )
                        if (!message.error.isNullOrBlank()) {
                            Text(
                                text = message.error,
                                style = TownTheme.typography.badge,
                                color = colors.danger,
                            )
                        }
                    }
                }
            }
        }

        if (!isUser && message.metrics != null) {
            val metricsLabel = if (interfaceMode == InterfaceMode.SIMPLE) {
                if (message.metrics.aborted) {
                    stringResource(R.string.ondevice_chat_metrics_aborted)
                } else {
                    stringResource(R.string.ondevice_chat_metrics_simple_done)
                }
            } else {
                formatMetricsLabel(message.metrics)
            }
            Text(
                text = metricsLabel,
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkSubtle,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }
    }
}

@Composable
private fun LocalToolCallCard(call: LocalToolCallEvent) {
    val colors = TownTheme.colors
    val dotColor = when (call.status) {
        "ok" -> colors.successDot
        "error" -> colors.dangerDot
        else -> colors.warn
    }
    val statusText = when (call.status) {
        "ok" -> stringResource(R.string.ondevice_chat_tool_done)
        "error" -> stringResource(R.string.ondevice_chat_tool_error)
        else -> stringResource(R.string.ondevice_chat_tool_running)
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_terminal,
                contentDescription = null,
                size = 13.dp,
                tint = colors.inkMuted,
            )
            Text(
                text = call.name,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TownBadge(label = statusText, dotColor = dotColor)
        }
        if (call.argsPreview.isNotBlank()) {
            Text(
                text = call.argsPreview,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (call.resultPreview.isNotBlank()) {
            Text(
                text = call.resultPreview,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun formatMetricsLabel(metrics: LocalInferenceMetrics): String {
    if (metrics.aborted && metrics.ttftMs == 0L && metrics.tokensPerSecond <= 0.0) {
        return stringResource(R.string.ondevice_chat_metrics_aborted)
    }
    val backend = metrics.backendLabel.ifBlank { "On-device" }
    val ttftSec = String.format(Locale.US, "%.2fs", metrics.ttftMs / 1000.0)
    val base = if (metrics.tokensPerSecond > 0.05) {
        val tps = String.format(Locale.US, "%.1f", metrics.tokensPerSecond)
        stringResource(R.string.ondevice_chat_metrics_fmt, backend, ttftSec, tps)
    } else {
        stringResource(R.string.ondevice_chat_metrics_ttft_only, backend, ttftSec)
    }
    return if (metrics.aborted) {
        "$base · ${stringResource(R.string.ondevice_chat_metrics_aborted)}"
    } else {
        base
    }
}

@Composable
private fun ExecutionSourceSwitcherSheet(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    onDismiss: () -> Unit,
    onSelectSource: (LocalExecutionSource) -> Unit,
    onSelectAndLoadModel: (String) -> Unit,
    onOpenSettings: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ondevice_switcher_title),
        subtitle = stringResource(R.string.ondevice_switcher_subtitle),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val sources = listOf(
                Triple(
                    LocalExecutionSource.ON_DEVICE_LITERT,
                    R.string.ondevice_source_litert_title to R.string.ondevice_source_litert_sub,
                    R.drawable.ic_town_cpu,
                ),
                Triple(
                    LocalExecutionSource.LOCAL_OPENAI_SERVER,
                    R.string.ondevice_source_server_title to R.string.ondevice_source_server_sub,
                    R.drawable.ic_town_globe,
                ),
                Triple(
                    LocalExecutionSource.PHONE_PI_AGENT,
                    R.string.ondevice_source_pi_title to R.string.ondevice_source_pi_sub,
                    R.drawable.ic_town_terminal,
                ),
            )
            sources.forEach { (source, textPair, iconRes) ->
                val selected = state.config.activeSource == source
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (selected) colors.selectedRow else colors.surface)
                        .border(
                            width = if (selected) 1.dp else 0.75.dp,
                            color = if (selected) colors.ink else colors.borderHairline,
                            shape = RoundedCornerShape(10.dp),
                        )
                        .clickable(role = Role.Button) { onSelectSource(source) }
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    TownIcon(resId = iconRes, contentDescription = null, size = 18.dp, tint = colors.ink)
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = stringResource(textPair.first),
                            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.ink,
                        )
                        Text(
                            text = stringResource(textPair.second),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                        )
                    }
                    if (selected) {
                        TownIcon(resId = R.drawable.ic_town_check, contentDescription = null, size = 16.dp, tint = colors.ink)
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
            Text(
                text = stringResource(R.string.ondevice_switcher_downloaded_eyebrow),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )

            if (state.downloadedModels.isEmpty()) {
                Text(
                    text = stringResource(R.string.ondevice_switcher_no_models),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                state.downloadedModels.forEach { model ->
                    val isLoaded = state.loadedModelId == model.id
                    val displayName = if (interfaceMode == InterfaceMode.SIMPLE) {
                        OnDeviceUiProjections.sanitizeSimpleModelName(model.displayName)
                    } else {
                        model.displayName
                    }
                    val subtitle = if (interfaceMode == InterfaceMode.SIMPLE) {
                        formatByteSize(model.expectedSizeBytes)
                    } else {
                        "${model.quantization} · ${formatByteSize(model.expectedSizeBytes)}"
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.muted)
                            .clickable(role = Role.Button) { onSelectAndLoadModel(model.id) }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = displayName,
                                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.Medium),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = subtitle,
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                            )
                        }
                        if (isLoaded) {
                            TownBadge(
                                label = stringResource(R.string.ondevice_model_loaded_badge),
                                dotColor = colors.successDot,
                            )
                        } else {
                            TownCompactButton(
                                label = stringResource(R.string.ondevice_model_load_btn),
                                fillWidth = false,
                                onClick = { onSelectAndLoadModel(model.id) },
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
            TownSecondaryButton(
                label = stringResource(R.string.ondevice_switcher_manage_btn),
                onClick = onOpenSettings,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun LocalSessionsSheet(
    sessions: List<LocalChatSession>,
    activeSessionId: String,
    onDismiss: () -> Unit,
    onCreate: () -> Unit,
    onSelect: (String) -> Unit,
    onClearCurrent: () -> Unit,
    onDelete: (String) -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ondevice_sessions_title),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_sessions_new_btn),
                    primary = true,
                    fillWidth = true,
                    onClick = onCreate,
                    modifier = Modifier.weight(1f),
                )
                TownCompactButton(
                    label = stringResource(R.string.ondevice_sessions_clear_btn),
                    fillWidth = true,
                    onClick = onClearCurrent,
                    modifier = Modifier.weight(1f),
                )
            }
            TownHairline()
            sessions.forEach { sess ->
                val active = sess.id == activeSessionId
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (active) colors.selectedRow else colors.surface)
                        .clickable(role = Role.Button) { onSelect(sess.id) }
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = sess.title,
                                style = TownTheme.typography.rowTitle.copy(
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                    fontSize = 14.5.sp,
                                ),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            if (active) {
                                TownBadge(
                                    label = stringResource(R.string.ondevice_sessions_active_badge),
                                    dotColor = colors.successDot,
                                )
                            }
                        }
                        Text(
                            text = stringResource(R.string.ondevice_sessions_msg_count, sess.messages.size),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                        )
                    }
                    if (sessions.size > 1) {
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_trash,
                            contentDescription = stringResource(R.string.ondevice_sessions_delete_a11y),
                            tint = colors.danger,
                            iconSize = 16.dp,
                            onClick = { onDelete(sess.id) },
                        )
                    }
                }
            }
        }
    }
}
