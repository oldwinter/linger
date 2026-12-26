package dev.oldwinter.lingerx.ui.components

import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.imageSampleSize
import dev.oldwinter.lingerx.ondevice.LocalImageAttachment
import dev.oldwinter.lingerx.ondevice.ThinkingEffort
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

/**
 * Module 4: Orca-style Thinking Depth Capsule (`Off / Light / Standard / Deep`) mapped 1:1
 * to B2 [ThinkingEffort] (`NONE / LOW / MEDIUM / HIGH`).
 */
@Composable
fun ThinkingDepthCapsuleBar(
    effort: ThinkingEffort,
    onSelectEffort: (ThinkingEffort) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val capsuleA11y = stringResource(R.string.ondevice_thinking_capsule_a11y)
    var expanded by remember { mutableStateOf(false) }

    Row(
        modifier = modifier
            .horizontalScroll(rememberScrollState())
            .semantics { contentDescription = capsuleA11y },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (!expanded) {
            val active = effort != ThinkingEffort.NONE
            Row(
                modifier = Modifier
                    .heightIn(min = 32.dp)
                    .clip(TownTheme.shapes.pill)
                    .background(if (active) colors.ink else colors.muted)
                    .border(
                        width = 0.5.dp,
                        color = if (active) colors.ink else colors.borderHairline,
                        shape = TownTheme.shapes.pill,
                    )
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        expanded = true
                    }
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_sparkles,
                    contentDescription = null,
                    size = 13.dp,
                    tint = if (active) colors.onPrimary else colors.inkMuted,
                )
                Text(
                    text = "${stringResource(R.string.ondevice_thinking_capsule_prefix)} · ${thinkingEffortLabel(effort)}",
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                    color = if (active) colors.onPrimary else colors.inkSecondary,
                    maxLines = 1,
                )
            }
        } else {
            val options = listOf(
                ThinkingEffort.NONE,
                ThinkingEffort.LOW,
                ThinkingEffort.MEDIUM,
                ThinkingEffort.HIGH,
            )
            Row(
                modifier = Modifier
                    .clip(TownTheme.shapes.pill)
                    .background(colors.muted)
                    .border(0.5.dp, colors.borderHairline, TownTheme.shapes.pill)
                    .padding(3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                options.forEach { option ->
                    val selected = option == effort
                    Box(
                        modifier = Modifier
                            .clip(TownTheme.shapes.pill)
                            .background(if (selected) colors.ink else colors.muted)
                            .clickable(role = Role.RadioButton) {
                                haptics?.tick()
                                onSelectEffort(option)
                                expanded = false
                            }
                            .padding(horizontal = 9.dp, vertical = 4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = thinkingEffortLabel(option),
                            style = TownTheme.typography.badge.copy(
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = if (selected) colors.onPrimary else colors.inkSecondary,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun thinkingEffortLabel(effort: ThinkingEffort): String = when (effort) {
    ThinkingEffort.NONE -> stringResource(R.string.ondevice_thinking_off)
    ThinkingEffort.LOW -> stringResource(R.string.ondevice_thinking_light)
    ThinkingEffort.MEDIUM -> stringResource(R.string.ondevice_thinking_standard)
    ThinkingEffort.HIGH -> stringResource(R.string.ondevice_thinking_deep)
}

/**
 * VLM Image Preview Strip + instant zero-reload resolution tier selector (`256 / 512 / 1024`)
 * shown above the composer input whenever the user attaches image(s) for a vision model.
 */
@Composable
fun VlmAttachmentPreviewStrip(
    attachments: List<LocalImageAttachment>,
    visionResolutionEdge: Int,
    onSelectVisionResolution: (Int) -> Unit,
    onRemoveAttachment: (LocalImageAttachment) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (attachments.isEmpty()) return
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val activeTier = OnDeviceUiProjections.VisionResolutionTier.fromEdge(visionResolutionEdge)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.surface)
            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Selected image thumbnail chips
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            attachments.forEach { attachment ->
                VlmThumbnailChip(
                    attachment = attachment,
                    onRemove = { onRemoveAttachment(attachment) },
                )
            }
        }

        // Instant zero-reload resolution tier pills: Standard (256) / Balanced (512) / HD OCR (1024)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = stringResource(R.string.ondevice_vlm_res_label),
                style = TownTheme.typography.navLabel,
                color = colors.inkMuted,
            )
            val tiers = listOf(
                OnDeviceUiProjections.VisionResolutionTier.STANDARD_256 to R.string.ondevice_vlm_res_256,
                OnDeviceUiProjections.VisionResolutionTier.BALANCED_512 to R.string.ondevice_vlm_res_512,
                OnDeviceUiProjections.VisionResolutionTier.HD_OCR_1024 to R.string.ondevice_vlm_res_1024,
            )
            tiers.forEach { (tier, labelRes) ->
                val selected = tier == activeTier
                Box(
                    modifier = Modifier
                        .clip(TownTheme.shapes.pill)
                        .background(if (selected) colors.ink else colors.muted)
                        .border(
                            width = 0.5.dp,
                            color = if (selected) colors.ink else colors.borderHairline,
                            shape = TownTheme.shapes.pill,
                        )
                        .clickable(role = Role.RadioButton) {
                            haptics?.tick()
                            onSelectVisionResolution(tier.maxEdge)
                        }
                        .padding(horizontal = 9.dp, vertical = 4.dp),
                ) {
                    Text(
                        text = stringResource(labelRes),
                        style = TownTheme.typography.navLabel.tabular().copy(
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        ),
                        color = if (selected) colors.onPrimary else colors.inkSecondary,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

@Composable
private fun VlmThumbnailChip(
    attachment: LocalImageAttachment,
    onRemove: () -> Unit,
) {
    val colors = TownTheme.colors
    val bitmap = rememberLocalImageBitmap(attachment.path, maxSide = 256)

    Box(
        modifier = Modifier
            .size(64.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(colors.muted)
            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp)),
    ) {
        if (bitmap != null) {
            Image(
                bitmap = bitmap,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                TownIcon(
                    resId = R.drawable.ic_town_image,
                    contentDescription = null,
                    size = 20.dp,
                    tint = colors.inkMuted,
                )
            }
        }
        Box(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .padding(3.dp)
                .size(20.dp)
                .clip(CircleShape)
                .background(colors.scrim)
                .clickable(role = Role.Button, onClick = onRemove),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_close,
                contentDescription = stringResource(R.string.ondevice_vlm_remove_image_a11y),
                size = 11.dp,
                tint = colors.onFill,
            )
        }
    }
}

/**
 * Renders attached local images cleanly inside user message bubbles alongside text.
 */
@Composable
fun LocalImageAttachmentBubbleRow(
    attachments: List<LocalImageAttachment>,
    modifier: Modifier = Modifier,
) {
    if (attachments.isEmpty()) return
    val colors = TownTheme.colors
    Row(
        modifier = modifier.horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        attachments.forEach { attachment ->
            val bitmap = rememberLocalImageBitmap(attachment.path, maxSide = 512)
            Box(
                modifier = Modifier
                    .widthIn(min = 120.dp, max = 220.dp)
                    .height(140.dp)
                    .clip(RoundedCornerShape(9.dp))
                    .background(colors.muted)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(9.dp)),
                contentAlignment = Alignment.Center,
            ) {
                if (bitmap != null) {
                    Image(
                        bitmap = bitmap,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier.padding(10.dp),
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_image,
                            contentDescription = null,
                            size = 22.dp,
                            tint = colors.inkMuted,
                        )
                        Text(
                            text = File(attachment.path).name,
                            style = TownTheme.typography.navLabel,
                            color = colors.inkMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(5.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(colors.scrim)
                        .padding(horizontal = 5.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = "${attachment.maxEdge}px",
                        style = TownTheme.typography.navLabel.tabular(),
                        color = colors.onFill,
                    )
                }
            }
        }
    }
}

@Composable
private fun rememberLocalImageBitmap(path: String, maxSide: Int): ImageBitmap? {
    var bitmap by remember(path, maxSide) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(path, maxSide) {
        bitmap = withContext(Dispatchers.IO) {
            runCatching {
                val file = File(path)
                if (!file.isFile || file.length() <= 0L) return@runCatching null
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeFile(file.absolutePath, bounds)
                val opts = BitmapFactory.Options().apply {
                    inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, maxSide)
                }
                BitmapFactory.decodeFile(file.absolutePath, opts)?.asImageBitmap()
            }.getOrNull()
        }
    }
    return bitmap
}

/**
 * Safely copies a content URI picked from Android Photo Picker / GetContent into app-private cache
 * so [LocalImageAttachment] holds a durable readable file path for on-device vision inference.
 */
suspend fun copyPickedImageToLocalCache(
    context: Context,
    uri: Uri,
    maxEdge: Int,
): LocalImageAttachment? = withContext(Dispatchers.IO) {
    runCatching {
        val resolver = context.contentResolver
        val mime = resolver.getType(uri)?.takeIf { it.startsWith("image/") } ?: "image/jpeg"
        val ext = when {
            mime.contains("png", ignoreCase = true) -> "png"
            mime.contains("webp", ignoreCase = true) -> "webp"
            else -> "jpg"
        }
        val dir = File(context.cacheDir, "ondevice-images").apply { mkdirs() }
        val target = File(dir, "img_${UUID.randomUUID().toString().take(10)}.$ext")
        resolver.openInputStream(uri)?.use { input ->
            FileOutputStream(target).use { output ->
                input.copyTo(output)
            }
        } ?: return@runCatching null
        if (!target.isFile || target.length() <= 0L) return@runCatching null
        LocalImageAttachment(
            path = target.absolutePath,
            mimeType = mime,
            maxEdge = maxEdge,
        )
    }.getOrNull()
}
