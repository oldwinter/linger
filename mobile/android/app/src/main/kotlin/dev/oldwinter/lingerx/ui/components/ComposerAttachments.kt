package dev.oldwinter.lingerx.ui.components

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ComposerUploadItem
import dev.oldwinter.lingerx.core.ComposerUploadStatus
import dev.oldwinter.lingerx.core.formatAttachmentSize
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/** Holders for Android Photo Picker (no storage permission) and SAF document picker. */
class ComposerAttachmentPickers(
    val launchPhotoPicker: () -> Unit,
    val launchFilePicker: () -> Unit,
)

@Composable
fun rememberComposerAttachmentPickers(
    onPickedPhoto: (Uri) -> Unit,
    onPickedFile: (Uri) -> Unit,
): ComposerAttachmentPickers {
    val photoLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        if (uri != null) onPickedPhoto(uri)
    }
    val fileLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null) onPickedFile(uri)
    }
    return remember(photoLauncher, fileLauncher) {
        ComposerAttachmentPickers(
            launchPhotoPicker = {
                photoLauncher.launch(
                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                )
            },
            launchFilePicker = {
                fileLauncher.launch(arrayOf("*/*"))
            },
        )
    }
}

/**
 * Horizontal upload-chip strip docked directly above the Room Chat floating composer.
 * Each chip surfaces upload progress, cancel, retry (on failure), and remove controls.
 */
@Composable
fun ComposerUploadChipRow(
    uploads: List<ComposerUploadItem>,
    onCancelOrRemove: (localId: String) -> Unit,
    onRetry: (localId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (uploads.isEmpty()) return
    Row(
        modifier = modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        uploads.forEach { item ->
            ComposerUploadChip(
                item = item,
                onCancelOrRemove = { onCancelOrRemove(item.localId) },
                onRetry = { onRetry(item.localId) },
            )
        }
    }
}

@Composable
private fun ComposerUploadChip(
    item: ComposerUploadItem,
    onCancelOrRemove: () -> Unit,
    onRetry: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val isFailed = item.status == ComposerUploadStatus.FAILED
    val isUploading = item.status == ComposerUploadStatus.UPLOADING

    val shape = RoundedCornerShape(10.dp)
    val bgColor = if (isFailed) colors.dangerSoft else colors.surface
    val borderColor = if (isFailed) colors.danger.copy(alpha = 0.28f) else colors.borderHairline

    val subtitle = when (item.status) {
        ComposerUploadStatus.UPLOADING -> stringResource(R.string.chat_actions_uploading)
        ComposerUploadStatus.UPLOADED -> formatAttachmentSize(item.sizeBytes)
        ComposerUploadStatus.FAILED -> item.errorMessage?.takeIf { it.isNotBlank() }
            ?: stringResource(R.string.chat_actions_upload_failed)
    }

    Row(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(shape)
            .background(bgColor)
            .border(0.75.dp, borderColor, shape)
            .padding(start = 10.dp, end = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier.size(20.dp),
            contentAlignment = Alignment.Center,
        ) {
            when (item.status) {
                ComposerUploadStatus.UPLOADING -> CircularProgressIndicator(
                    modifier = Modifier.size(15.dp),
                    strokeWidth = 1.8.dp,
                    color = colors.inkMuted,
                )

                ComposerUploadStatus.UPLOADED -> TownIcon(
                    resId = if (item.isImage) R.drawable.ic_town_image else R.drawable.ic_town_folder,
                    contentDescription = null,
                    size = 16.dp,
                    tint = colors.ink,
                )

                ComposerUploadStatus.FAILED -> TownIcon(
                    resId = R.drawable.ic_town_alert,
                    contentDescription = null,
                    size = 16.dp,
                    tint = colors.danger,
                )
            }
        }

        Column(
            modifier = Modifier.widthIn(min = 48.dp, max = 160.dp),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = item.filename,
                style = TownTheme.typography.badge.copy(fontSize = 12.sp),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                style = TownTheme.typography.badge.tabular().copy(fontSize = 10.5.sp),
                color = if (isFailed) colors.danger else colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            if (isFailed) {
                ChipIconAction(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.chat_actions_upload_retry_a11y, item.filename),
                    tint = colors.ink,
                    onClick = {
                        haptics?.tick()
                        onRetry()
                    },
                )
            }
            ChipIconAction(
                iconRes = R.drawable.ic_town_close,
                contentDescription = stringResource(
                    if (isUploading) {
                        R.string.chat_actions_upload_cancel_a11y
                    } else {
                        R.string.chat_actions_upload_remove_a11y
                    },
                    item.filename,
                ),
                tint = if (isFailed) colors.danger else colors.inkMuted,
                onClick = {
                    haptics?.tick()
                    onCancelOrRemove()
                },
            )
        }
    }
}

@Composable
private fun ChipIconAction(
    iconRes: Int,
    contentDescription: String,
    tint: androidx.compose.ui.graphics.Color,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier.size(30.dp),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = contentDescription,
                size = 15.dp,
                tint = tint,
            )
        }
    }
}
