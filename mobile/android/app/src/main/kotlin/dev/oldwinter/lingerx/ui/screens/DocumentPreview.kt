package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ATTACHMENT_THUMB_MAX_SIDE
import dev.oldwinter.lingerx.core.AttachmentImageLoader
import dev.oldwinter.lingerx.core.DocItemDto
import dev.oldwinter.lingerx.core.DocMediaKind
import dev.oldwinter.lingerx.core.RecentImage
import dev.oldwinter.lingerx.core.mediaKind
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.theme.TownNaturePalette
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
private fun DocMediaKind.accent() = when (this) {
    DocMediaKind.IMAGE -> TownNaturePalette.Bubblegum
    DocMediaKind.HTML -> TownNaturePalette.Lake
    DocMediaKind.CODE -> TownNaturePalette.Lavender
    DocMediaKind.MARKDOWN -> TownNaturePalette.Acorn
    DocMediaKind.BINARY -> TownTheme.colors.inkSecondary
}

@Composable
internal fun DocumentMark(kind: DocMediaKind) {
    val icon = when (kind) {
        DocMediaKind.IMAGE -> R.drawable.ic_town_image
        DocMediaKind.HTML -> R.drawable.ic_town_globe
        DocMediaKind.CODE -> R.drawable.ic_town_terminal
        DocMediaKind.MARKDOWN, DocMediaKind.BINARY -> R.drawable.ic_town_library
    }
    val tint = kind.accent()
    Box(Modifier.size(38.dp).background(tint.copy(alpha = 0.16f), RoundedCornerShape(10.dp)),
        contentAlignment = Alignment.Center) {
        TownIcon(icon, null, 21.dp, tint)
    }
}

@Composable
internal fun RecentDocument(doc: DocItemDto, image: RecentImage?, onClick: () -> Unit) {
    val colors = TownTheme.colors
    val kind = doc.mediaKind()
    val title = doc.title.ifBlank { doc.id }
    val thumbnail = image?.takeIf { kind == DocMediaKind.IMAGE && it.matches(doc) }?.let {
        if (it.localPath.isNotBlank()) AttachmentImageLoader.cachedLocalFile(it.localPath, ATTACHMENT_THUMB_MAX_SIDE)
        else AttachmentImageLoader.cached("/v0/document-versions/" + it.versionId + "/content", ATTACHMENT_THUMB_MAX_SIDE)
    }
    Column(
        Modifier.width(172.dp).clip(TownTheme.shapes.control)
            .clickable(role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = title },
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(Modifier.fillMaxWidth().height(94.dp).clip(TownTheme.shapes.card).background(colors.surface)) {
            if (thumbnail != null) {
                Image(thumbnail, null, Modifier.matchParentSize(), contentScale = ContentScale.Crop)
            } else {
                val tint = kind.accent()
                Box(Modifier.matchParentSize().background(Brush.linearGradient(
                    listOf(tint.copy(alpha = .23f), tint.copy(alpha = .055f)),
                )).padding(12.dp)) {
                    DocumentMark(kind)
                    Text(doc.displayFormat.uppercase(), Modifier.align(Alignment.BottomEnd),
                        maxLines = 1, overflow = TextOverflow.Ellipsis, color = colors.inkSecondary,
                        style = TownTheme.typography.badge)
                }
            }
        }
        Text(title, style = TownTheme.typography.rowTitle, color = colors.ink,
            maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
    }
}
