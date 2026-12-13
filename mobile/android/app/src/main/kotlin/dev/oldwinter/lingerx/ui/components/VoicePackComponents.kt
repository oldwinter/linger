package dev.oldwinter.lingerx.ui.components

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.VoicePackCatalog
import dev.oldwinter.lingerx.core.VoicePackErrorCode
import dev.oldwinter.lingerx.core.VoicePackInstallSource
import dev.oldwinter.lingerx.core.VoicePackManager
import dev.oldwinter.lingerx.core.VoicePackPhase
import dev.oldwinter.lingerx.core.VoicePackUiState
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/** Callbacks shared across VoiceScreen and MoreScreen for on-demand Voice Pack controls. */
data class VoicePackActions(
    val onDownload: () -> Unit = {},
    val onCancel: () -> Unit = {},
    val onInstall: () -> Unit = {},
    val onOpenPermission: () -> Unit = {},
    val onRemove: () -> Unit = {},
    val onClearCache: () -> Unit = {},
    val onReady: () -> Unit = {},
)

fun VoicePackManager.toActions(
    pendingRoomId: String? = null,
    onReady: () -> Unit = {},
): VoicePackActions = VoicePackActions(
    onDownload = { startDownloadAndInstall(pendingRoomId = pendingRoomId) },
    onCancel = { cancelDownload() },
    onInstall = { installStagedVoicePack(pendingRoomId = pendingRoomId) },
    onOpenPermission = { openInstallPermissionSettings() },
    onRemove = { removeVoicePack() },
    onClearCache = { clearDownloadCache() },
    onReady = onReady,
)

@Composable
fun VoicePackSetupCard(
    state: VoicePackUiState,
    actions: VoicePackActions,
    onSwitchToChat: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(14.dp)
    val displayBytes = if (state.totalBytes > 0L) state.totalBytes else state.estimatedBytes
    val sizeText = formatByteSize(displayBytes)
    val verifyText = state.expectedSha256?.let { sha ->
        stringResource(R.string.voice_pack_meta_verify_hash, VoicePackCatalog.shortFingerprint(sha))
    } ?: stringResource(R.string.voice_pack_meta_verify_value)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .clip(shape)
            .background(colors.surface)
            .border(0.5.dp, colors.borderHairline, shape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = if (state.phase == VoicePackPhase.ERROR) R.drawable.ic_town_alert else R.drawable.ic_town_waveform,
                contentDescription = null,
                size = 18.dp,
                tint = if (state.phase == VoicePackPhase.ERROR) colors.danger else colors.ink,
            )
            Text(
                text = stringResource(R.string.voice_pack_card_title),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
            )
        }

        val bodyText = when (state.phase) {
            VoicePackPhase.PERMISSION_REQUIRED -> stringResource(R.string.voice_pack_permission_body)
            VoicePackPhase.READY_TO_INSTALL -> stringResource(
                R.string.voice_pack_ready_to_install_body,
                VoicePackCatalog.shortFingerprint(state.expectedSha256),
            )
            VoicePackPhase.INSTALLING -> stringResource(R.string.voice_pack_progress_installing)
            VoicePackPhase.VERIFYING -> stringResource(R.string.voice_pack_progress_verifying)
            VoicePackPhase.RESOLVING -> stringResource(R.string.voice_pack_progress_resolving, state.sourceHost)
            VoicePackPhase.DOWNLOADING -> voicePackDownloadingLabel(state)
            else -> stringResource(R.string.voice_pack_card_body)
        }
        Text(
            text = bodyText,
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
        )

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.muted)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            VoicePackMetaRow(label = stringResource(R.string.voice_pack_meta_source), value = state.sourceHost)
            TownHairline()
            VoicePackMetaRow(label = stringResource(R.string.voice_pack_meta_size), value = sizeText)
            TownHairline()
            VoicePackMetaRow(label = stringResource(R.string.voice_pack_meta_verify), value = verifyText)
        }

        VoicePackProgressIndicatorIfActive(state)

        if (state.errorCode != null) {
            Text(
                text = stringResource(voicePackErrorMessageRes(state.errorCode)),
                style = TownTheme.typography.meta,
                color = colors.danger,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when (state.phase) {
                VoicePackPhase.RESOLVING, VoicePackPhase.DOWNLOADING -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.common_cancel),
                        onClick = actions.onCancel,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                VoicePackPhase.VERIFYING, VoicePackPhase.INSTALLING -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.voice_live_switch_to_chat),
                        onClick = onSwitchToChat,
                        modifier = Modifier.weight(1f),
                    )
                    TownPrimaryButton(
                        label = stringResource(
                            if (state.phase == VoicePackPhase.VERIFYING) {
                                R.string.voice_pack_status_verifying
                            } else {
                                R.string.voice_pack_status_installing
                            },
                        ),
                        loading = true,
                        onClick = {},
                        modifier = Modifier.weight(1f),
                    )
                }

                VoicePackPhase.PERMISSION_REQUIRED -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.voice_live_switch_to_chat),
                        onClick = onSwitchToChat,
                        modifier = Modifier.weight(1f),
                    )
                    TownPrimaryButton(
                        label = stringResource(R.string.voice_pack_action_allow_install),
                        onClick = actions.onOpenPermission,
                        modifier = Modifier.weight(1f),
                    )
                }

                VoicePackPhase.READY_TO_INSTALL -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.voice_live_switch_to_chat),
                        onClick = onSwitchToChat,
                        modifier = Modifier.weight(1f),
                    )
                    TownPrimaryButton(
                        label = stringResource(R.string.voice_pack_action_install),
                        onClick = actions.onInstall,
                        modifier = Modifier.weight(1f),
                    )
                }

                else -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.voice_live_switch_to_chat),
                        onClick = onSwitchToChat,
                        modifier = Modifier.weight(1f),
                    )
                    TownPrimaryButton(
                        label = stringResource(
                            if (state.phase == VoicePackPhase.ERROR) {
                                R.string.common_retry
                            } else {
                                R.string.voice_pack_action_download
                            },
                        ),
                        onClick = actions.onDownload,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
fun VoicePackSettingsSection(
    state: VoicePackUiState,
    actions: VoicePackActions,
    onRequestDownload: () -> Unit,
    onRequestRemove: () -> Unit,
) {
    val colors = TownTheme.colors
    val badgeLabel = when {
        state.phase == VoicePackPhase.DOWNLOADING || state.phase == VoicePackPhase.RESOLVING ->
            stringResource(R.string.voice_pack_status_downloading)
        state.phase == VoicePackPhase.VERIFYING ->
            stringResource(R.string.voice_pack_status_verifying)
        state.phase == VoicePackPhase.INSTALLING ->
            stringResource(R.string.voice_pack_status_installing)
        state.phase == VoicePackPhase.REMOVING ->
            stringResource(R.string.voice_pack_status_removing)
        state.installSource == VoicePackInstallSource.BUNDLED ->
            stringResource(R.string.voice_pack_badge_bundled)
        state.installSource == VoicePackInstallSource.SPLIT_INSTALLED ->
            stringResource(R.string.voice_pack_badge_installed)
        else ->
            stringResource(R.string.voice_pack_badge_not_installed)
    }
    val badgeDot = when {
        state.phase == VoicePackPhase.ERROR -> colors.dangerDot
        state.isBusy -> colors.warn
        state.isReady -> colors.successDot
        else -> colors.inkSubtle
    }
    val subtitle = when {
        state.phase == VoicePackPhase.RESOLVING ->
            stringResource(R.string.voice_pack_progress_resolving, state.sourceHost)
        state.phase == VoicePackPhase.DOWNLOADING ->
            voicePackDownloadingLabel(state)
        state.phase == VoicePackPhase.VERIFYING ->
            stringResource(R.string.voice_pack_progress_verifying)
        state.phase == VoicePackPhase.INSTALLING ->
            stringResource(R.string.voice_pack_progress_installing)
        state.phase == VoicePackPhase.REMOVING ->
            stringResource(R.string.voice_pack_progress_removing)
        state.phase == VoicePackPhase.PERMISSION_REQUIRED ->
            stringResource(R.string.voice_pack_permission_body)
        state.phase == VoicePackPhase.READY_TO_INSTALL ->
            stringResource(
                R.string.voice_pack_ready_to_install_body,
                VoicePackCatalog.shortFingerprint(state.expectedSha256),
            )
        state.installSource == VoicePackInstallSource.BUNDLED ->
            stringResource(R.string.voice_pack_settings_bundled_desc)
        state.installSource == VoicePackInstallSource.SPLIT_INSTALLED -> {
            if (state.installedBytes > 0L) {
                stringResource(
                    R.string.voice_pack_settings_installed_desc,
                    state.sourceHost,
                    formatByteSize(state.installedBytes),
                )
            } else {
                stringResource(R.string.voice_pack_settings_installed_plain)
            }
        }
        else ->
            stringResource(
                R.string.voice_pack_settings_not_installed_desc,
                formatByteSize(state.estimatedBytes),
                state.sourceHost,
            )
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_waveform,
            contentDescription = null,
            size = 18.dp,
            tint = colors.ink,
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            val hashStyle = TownTheme.typography.badge.tabular().copy(
                fontWeight = FontWeight.Normal,
            )
            Text(
                text = stringResource(R.string.voice_pack_section_title),
                style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
            val hash = state.installedSha256 ?: state.expectedSha256
            if (!hash.isNullOrBlank()) {
                Text(
                    text = stringResource(R.string.voice_pack_meta_verify_hash, VoicePackCatalog.shortFingerprint(hash)),
                    style = hashStyle,
                    color = colors.inkSubtle,
                )
            }
        }
        TownBadge(label = badgeLabel, dotColor = badgeDot)
    }

    VoicePackProgressIndicatorIfActive(state)

    if (state.errorCode != null) {
        Text(
            text = stringResource(voicePackErrorMessageRes(state.errorCode)),
            style = TownTheme.typography.meta,
            color = colors.danger,
        )
    }

    when {
        state.phase == VoicePackPhase.RESOLVING || state.phase == VoicePackPhase.DOWNLOADING -> {
            TownSecondaryButton(
                label = stringResource(R.string.common_cancel),
                onClick = actions.onCancel,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        state.phase == VoicePackPhase.PERMISSION_REQUIRED -> {
            TownPrimaryButton(
                label = stringResource(R.string.voice_pack_action_allow_install),
                onClick = actions.onOpenPermission,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        state.phase == VoicePackPhase.READY_TO_INSTALL -> {
            TownPrimaryButton(
                label = stringResource(R.string.voice_pack_action_install),
                onClick = actions.onInstall,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        state.installSource == VoicePackInstallSource.SPLIT_INSTALLED -> {
            TownCompactButton(
                label = stringResource(R.string.voice_pack_action_remove),
                destructive = true,
                enabled = !state.isBusy,
                loading = state.phase == VoicePackPhase.REMOVING,
                fillWidth = true,
                onClick = onRequestRemove,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        state.installSource == VoicePackInstallSource.NOT_INSTALLED -> {
            TownSecondaryButton(
                label = stringResource(R.string.voice_pack_action_download),
                onClick = onRequestDownload,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }

    if (state.cachedApkBytes > 0L && !state.isBusy) {
        TownCompactButton(
            label = "${stringResource(R.string.voice_pack_action_clear_cache)} (${formatByteSize(state.cachedApkBytes)})",
            destructive = false,
            fillWidth = true,
            onClick = actions.onClearCache,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun VoicePackMetaRow(
    label: String,
    value: String,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
            color = colors.inkMuted,
        )
        Text(
            text = value,
            style = TownTheme.typography.badge.tabular(),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun VoicePackProgressIndicatorIfActive(state: VoicePackUiState) {
    if (state.phase != VoicePackPhase.DOWNLOADING &&
        state.phase != VoicePackPhase.RESOLVING &&
        state.phase != VoicePackPhase.VERIFYING
    ) {
        return
    }
    val colors = TownTheme.colors
    val fraction = if (state.phase == VoicePackPhase.DOWNLOADING) state.downloadFraction else null
    if (fraction != null) {
        LinearProgressIndicator(
            progress = { fraction },
            modifier = Modifier
                .fillMaxWidth()
                .height(4.dp)
                .clip(RoundedCornerShape(2.dp)),
            color = colors.ink,
            trackColor = colors.muted,
            drawStopIndicator = {},
        )
    } else {
        LinearProgressIndicator(
            modifier = Modifier
                .fillMaxWidth()
                .height(4.dp)
                .clip(RoundedCornerShape(2.dp)),
            color = colors.ink,
            trackColor = colors.muted,
        )
    }
}

@Composable
private fun voicePackDownloadingLabel(state: VoicePackUiState): String {
    val dl = formatByteSize(state.downloadedBytes)
    val progressStr = if (state.totalBytes > 0L) "$dl / ${formatByteSize(state.totalBytes)}" else dl
    val frac = state.downloadFraction
    return if (frac != null) {
        stringResource(R.string.voice_pack_progress_downloading_pct, progressStr, (frac * 100f).toInt())
    } else {
        stringResource(R.string.voice_pack_progress_downloading, progressStr)
    }
}

@StringRes
fun voicePackErrorMessageRes(code: VoicePackErrorCode): Int = when (code) {
    VoicePackErrorCode.NETWORK -> R.string.voice_pack_err_network
    VoicePackErrorCode.NOT_PUBLISHED -> R.string.voice_pack_err_not_published
    VoicePackErrorCode.INSECURE_URL -> R.string.voice_pack_err_insecure_url
    VoicePackErrorCode.MANIFEST_INVALID -> R.string.voice_pack_err_manifest_invalid
    VoicePackErrorCode.CHECKSUM_MISMATCH -> R.string.voice_pack_err_checksum
    VoicePackErrorCode.VERSION_MISMATCH -> R.string.voice_pack_err_version_mismatch
    VoicePackErrorCode.PACKAGE_MISMATCH -> R.string.voice_pack_err_package_mismatch
    VoicePackErrorCode.SIGNATURE_MISMATCH -> R.string.voice_pack_err_signature_mismatch
    VoicePackErrorCode.INVALID_APK -> R.string.voice_pack_err_invalid_apk
    VoicePackErrorCode.UNSUPPORTED_ABI -> R.string.voice_pack_err_unsupported_abi
    VoicePackErrorCode.INSTALL_DECLINED -> R.string.voice_pack_err_install_declined
    VoicePackErrorCode.FILE_TOO_LARGE -> R.string.voice_pack_err_file_too_large
    VoicePackErrorCode.REMOVE_FAILED -> R.string.voice_pack_err_remove_failed
    VoicePackErrorCode.INSTALL_FAILED -> R.string.voice_pack_err_install_failed
}
