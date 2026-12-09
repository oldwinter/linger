package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ATTACHMENT_FULL_MAX_SIDE
import dev.oldwinter.lingerx.core.ATTACHMENT_THUMB_MAX_SIDE
import dev.oldwinter.lingerx.core.AttachmentImageLoader
import dev.oldwinter.lingerx.core.MessageAttachmentDto
import dev.oldwinter.lingerx.core.formatAttachmentSize
import dev.oldwinter.lingerx.ui.theme.TownTheme

private const val LIGHTBOX_MAX_SCALE = 5f
private const val LIGHTBOX_DOUBLE_TAP_SCALE = 2.5f

/**
 * Message attachments: raster images render inline (authenticated `media.fetch`,
 * cached) and open a pinch-to-zoom lightbox; other files render as a name / size row.
 * [ink] and [muted] are the text colors of the bubble the attachments sit in.
 */
@Composable
fun MessageAttachments(
    attachments: List<MessageAttachmentDto>,
    ink: Color,
    muted: Color,
    tileBackground: Color,
    modifier: Modifier = Modifier,
    onShareAttachment: ((MessageAttachmentDto) -> Unit)? = null,
    sharingAttachmentIds: Set<String> = emptySet(),
) {
    var lightbox by remember { mutableStateOf<Pair<MessageAttachmentDto, ImageBitmap?>?>(null) }
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        attachments.forEach { att ->
            val path = att.contentPath
            val attKey = att.documentVersionId.ifBlank { att.documentId }
            if (att.isImage && path != null) {
                AttachmentImage(
                    attachment = att,
                    url = path,
                    placeholderColor = tileBackground,
                    muted = muted,
                    onOpen = { bitmap -> lightbox = att to bitmap },
                )
            } else {
                AttachmentFileRow(
                    attachment = att,
                    ink = ink,
                    muted = muted,
                    tileBackground = tileBackground,
                    isSharing = attKey in sharingAttachmentIds,
                    onShare = if (onShareAttachment != null && path != null) {
                        { onShareAttachment(att) }
                    } else {
                        null
                    },
                )
            }
        }
    }
    lightbox?.let { (att, preview) ->
        att.contentPath?.let { url ->
            val attKey = att.documentVersionId.ifBlank { att.documentId }
            AttachmentLightbox(
                url = url,
                filename = att.filename,
                preview = preview,
                isSharing = attKey in sharingAttachmentIds,
                onShare = onShareAttachment?.let { share -> { share(att) } },
                onDismiss = { lightbox = null },
            )
        }
    }
}

@Composable
private fun AttachmentImage(
    attachment: MessageAttachmentDto,
    url: String,
    placeholderColor: Color,
    muted: Color,
    onOpen: (ImageBitmap) -> Unit,
) {
    var bitmap by remember(url) { mutableStateOf(AttachmentImageLoader.cached(url, ATTACHMENT_THUMB_MAX_SIDE)) }
    var failed by remember(url) { mutableStateOf(false) }
    var attempt by remember(url) { mutableIntStateOf(0) }

    LaunchedEffect(url, attempt) {
        if (bitmap != null) return@LaunchedEffect
        failed = false
        AttachmentImageLoader.load(url, ATTACHMENT_THUMB_MAX_SIDE, forceRefresh = attempt > 0)
            .onSuccess { bitmap = it }
            .onFailure { failed = true }
    }

    val shape = RoundedCornerShape(8.dp)
    val loaded = bitmap
    val openLabel = stringResource(R.string.attachment_open_image_a11y, attachment.filename)
    if (loaded != null) {
        val ratio = (loaded.width.toFloat() / loaded.height.coerceAtLeast(1)).coerceIn(0.5f, 2.5f)
        Image(
            bitmap = loaded,
            contentDescription = openLabel,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 280.dp)
                .aspectRatio(ratio)
                .clip(shape)
                .clickable(role = Role.Button, onClickLabel = openLabel) { onOpen(loaded) },
        )
    } else {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(140.dp)
                .clip(shape)
                .background(placeholderColor)
                .then(
                    if (failed) Modifier.clickable(role = Role.Button) { attempt++ } else Modifier,
                ),
            contentAlignment = Alignment.Center,
        ) {
            if (failed) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.padding(12.dp),
                ) {
                    TownIcon(resId = R.drawable.ic_town_image, contentDescription = null, size = 20.dp, tint = muted)
                    Text(
                        text = stringResource(R.string.attachment_image_failed),
                        style = TownTheme.typography.badge,
                        color = muted,
                    )
                }
            } else {
                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 1.8.dp, color = muted)
            }
        }
    }
}

@Composable
private fun AttachmentFileRow(
    attachment: MessageAttachmentDto,
    ink: Color,
    muted: Color,
    tileBackground: Color,
    isSharing: Boolean = false,
    onShare: (() -> Unit)? = null,
) {
    val detail = listOf(attachment.mediaType.trim(), formatAttachmentSize(attachment.sizeBytes))
        .filter { it.isNotEmpty() }
        .joinToString(" · ")
    val shareLabel = stringResource(
        R.string.chat_actions_share_attachment_a11y,
        attachment.filename.ifBlank { attachment.documentId },
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(tileBackground)
            .then(
                if (onShare != null) {
                    Modifier.clickable(
                        enabled = !isSharing,
                        role = Role.Button,
                        onClickLabel = shareLabel,
                        onClick = onShare,
                    )
                } else {
                    Modifier
                },
            )
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_folder,
            contentDescription = stringResource(R.string.attachment_file_a11y, attachment.filename),
            size = 18.dp,
            tint = muted,
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = attachment.filename.ifBlank { attachment.documentId },
                style = TownTheme.typography.meta,
                color = ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = detail,
                style = TownTheme.typography.badge,
                color = muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (onShare != null) {
            if (isSharing) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 1.8.dp,
                    color = muted,
                )
            } else {
                TownIcon(
                    resId = R.drawable.ic_town_send_up,
                    contentDescription = shareLabel,
                    size = 15.dp,
                    tint = muted,
                )
            }
        }
    }
}

/** Full-screen pinch-to-zoom viewer; double tap toggles zoom. */
@Composable
private fun AttachmentLightbox(
    url: String,
    filename: String,
    preview: ImageBitmap?,
    isSharing: Boolean = false,
    onShare: (() -> Unit)? = null,
    onDismiss: () -> Unit,
) {
    TownImageLightbox(
        title = filename,
        preview = preview,
        initialFull = remember(url) { AttachmentImageLoader.cached(url, ATTACHMENT_FULL_MAX_SIDE) },
        loadFull = { AttachmentImageLoader.load(url, ATTACHMENT_FULL_MAX_SIDE) },
        onDismiss = onDismiss,
        cacheKey = url,
        isSharing = isSharing,
        onShare = onShare,
    )
}

/**
 * Reusable full-screen pinch-to-zoom image lightbox shared by message attachments
 * and `runtime_permission` decision screenshots. Double tap toggles zoom.
 */
@Composable
fun TownImageLightbox(
    title: String,
    preview: ImageBitmap?,
    loadFull: suspend () -> Result<ImageBitmap>,
    onDismiss: () -> Unit,
    cacheKey: Any = title,
    initialFull: ImageBitmap? = null,
    isSharing: Boolean = false,
    onShare: (() -> Unit)? = null,
) {
    var full by remember(cacheKey) { mutableStateOf(initialFull) }
    LaunchedEffect(cacheKey) {
        if (full == null) loadFull().onSuccess { full = it }
    }
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    val transformState = rememberTransformableState { zoomChange, panChange, _ ->
        scale = (scale * zoomChange).coerceIn(1f, LIGHTBOX_MAX_SCALE)
        offset = if (scale <= 1f) Offset.Zero else offset + panChange * scale
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black),
            contentAlignment = Alignment.Center,
        ) {
            val shown = full ?: preview
            if (shown != null) {
                Image(
                    bitmap = shown,
                    contentDescription = title,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .fillMaxSize()
                        .pointerInput(Unit) {
                            detectTapGestures(
                                onDoubleTap = {
                                    if (scale > 1f) {
                                        scale = 1f
                                        offset = Offset.Zero
                                    } else {
                                        scale = LIGHTBOX_DOUBLE_TAP_SCALE
                                    }
                                },
                            )
                        }
                        .transformable(state = transformState)
                        .graphicsLayer {
                            scaleX = scale
                            scaleY = scale
                            translationX = offset.x
                            translationY = offset.y
                        },
                )
            } else {
                CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp, color = Color.White)
            }
            Row(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .statusBarsPadding()
                    .padding(8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (onShare != null) {
                    if (isSharing) {
                        Box(
                            modifier = Modifier.size(TownTheme.spacing.touchTarget),
                            contentAlignment = Alignment.Center,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = Color.White,
                            )
                        }
                    } else {
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_send_up,
                            contentDescription = stringResource(R.string.chat_actions_share_attachment_a11y, title),
                            tint = Color.White,
                            onClick = onShare,
                        )
                    }
                }
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_close,
                    contentDescription = stringResource(R.string.attachment_lightbox_close_a11y),
                    tint = Color.White,
                    onClick = onDismiss,
                )
            }
        }
    }
}
