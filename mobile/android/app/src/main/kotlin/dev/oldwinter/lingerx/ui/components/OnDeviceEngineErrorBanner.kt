package dev.oldwinter.lingerx.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.ondevice.EngineErrorKind
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative

/**
 * Shared inline engine-error banner used on both Local Chat and On-Device Settings.
 * - Renders localized Simple/Expert copy for structured [EngineErrorKind] values.
 * - Routes missing-pack recovery CTAs through [OnDeviceUiProjections.resolveInlineInferPackAction]
 *   so `PERMISSION_REQUIRED` opens Unknown Sources settings, `READY_TO_INSTALL` finishes installing
 *   the staged APK, and busy phases never restart an in-flight download.
 */
@Composable
fun OnDeviceEngineErrorBanner(
    state: OnDeviceUiState,
    packGuidance: OnDeviceUiProjections.InferPackGuidanceProjection,
    interfaceMode: InterfaceMode,
    onInstallOrUpgrade: () -> Unit,
    onInstallStaged: () -> Unit,
    onOpenPermission: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val rawEngineErr = state.engineError?.takeIf { it.isNotBlank() } ?: return
    val effectiveKind = state.engineErrorKind ?: when (rawEngineErr) {
        LingerInferNative.MISSING_INFER_PACK_MESSAGE -> EngineErrorKind.MISSING_INFER_PACK_BASE
        LingerInferNative.FAILED_INFER_PACK_LOAD_MESSAGE -> EngineErrorKind.INFER_PACK_LOAD_FAILED
        else -> EngineErrorKind.GENERIC
    }

    val displayMessage = when (effectiveKind) {
        EngineErrorKind.MISSING_INFER_PACK_BASE -> when {
            state.inferPack.phase == NativePackPhase.REMOVING ->
                if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_pack_removing_simple_busy)
                } else {
                    stringResource(R.string.ondevice_pack_removing_expert_busy, packGuidance.splitName)
                }
            state.inferPack.isBusy ->
                if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_hw_simple_pack_busy)
                } else {
                    stringResource(
                        R.string.ondevice_pack_installing_expert_busy,
                        packGuidance.splitName,
                        packGuidance.targetEngineVersion,
                    )
                }
            interfaceMode == InterfaceMode.SIMPLE ->
                stringResource(R.string.ondevice_pack_missing_simple_body)
            else ->
                stringResource(
                    R.string.ondevice_pack_missing_expert_body,
                    packGuidance.splitName,
                    packGuidance.targetEngineVersion,
                    packGuidance.pageAlignKb,
                )
        }
        EngineErrorKind.UNSUPPORTED_API_FOR_FAST_GGML ->
            if (interfaceMode == InterfaceMode.SIMPLE) {
                stringResource(R.string.ondevice_hw_api_below_simple_notice)
            } else {
                stringResource(R.string.ondevice_hw_api_below_notice)
            }
        EngineErrorKind.INFER_PACK_LOAD_FAILED ->
            if (interfaceMode == InterfaceMode.SIMPLE) {
                stringResource(R.string.ondevice_pack_load_failed_simple_body)
            } else {
                stringResource(R.string.ondevice_pack_load_failed_expert_body, packGuidance.splitName)
            }
        EngineErrorKind.LAUNCH_PREFLIGHT_BLOCKED,
        EngineErrorKind.GENERIC,
        -> rawEngineErr
    }

    val inlineAction = if (effectiveKind == EngineErrorKind.MISSING_INFER_PACK_BASE) {
        OnDeviceUiProjections.resolveInlineInferPackAction(state.inferPack, packGuidance)
    } else {
        OnDeviceUiProjections.InlineInferPackActionKind.NONE
    }

    val actionLabel = when (inlineAction) {
        OnDeviceUiProjections.InlineInferPackActionKind.NONE -> null
        OnDeviceUiProjections.InlineInferPackActionKind.OPEN_INSTALL_PERMISSION ->
            stringResource(
                if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_simple_pack_permission
                else R.string.ondevice_hw_pack_allow_btn,
            )
        OnDeviceUiProjections.InlineInferPackActionKind.INSTALL_STAGED ->
            stringResource(
                if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_simple_pack_install_ready
                else R.string.ondevice_hw_pack_finish_btn,
            )
        OnDeviceUiProjections.InlineInferPackActionKind.RETRY_INSTALL ->
            stringResource(
                if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_simple_pack_retry
                else R.string.ondevice_hw_pack_retry_btn,
            )
        OnDeviceUiProjections.InlineInferPackActionKind.START_INSTALL ->
            stringResource(
                if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_simple_pack_cta
                else R.string.ondevice_hw_pack_install_btn,
            )
    }

    val actionCallback: (() -> Unit)? = when (inlineAction) {
        OnDeviceUiProjections.InlineInferPackActionKind.NONE -> null
        OnDeviceUiProjections.InlineInferPackActionKind.OPEN_INSTALL_PERMISSION -> onOpenPermission
        OnDeviceUiProjections.InlineInferPackActionKind.INSTALL_STAGED -> onInstallStaged
        OnDeviceUiProjections.InlineInferPackActionKind.RETRY_INSTALL,
        OnDeviceUiProjections.InlineInferPackActionKind.START_INSTALL,
        -> onInstallOrUpgrade
    }

    TownNoticeBanner(
        message = displayMessage,
        isError = true,
        actionLabel = actionLabel,
        onAction = actionCallback,
        modifier = modifier,
    )
}
