package dev.oldwinter.lingerx.ui.components

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.AttachmentCommand
import dev.oldwinter.lingerx.core.AttachmentDownloadSession
import dev.oldwinter.lingerx.core.AttachmentTransfer
import dev.oldwinter.lingerx.core.MessageAttachmentDto
import dev.oldwinter.lingerx.core.TargetComputerGuard
import dev.oldwinter.lingerx.core.TargetComputerOptionDto
import dev.oldwinter.lingerx.core.TargetComputerProblem
import dev.oldwinter.lingerx.core.TransferPhase
import dev.oldwinter.lingerx.core.downloadable
import dev.oldwinter.lingerx.core.formatAttachmentSize
import dev.oldwinter.lingerx.ui.theme.TownTheme

internal data class AttachmentSource(
    val execution: String?,
    val offline: Boolean,
    val hostingLabel: Int = R.string.attachment_transfer_source,
)

internal fun attachmentSource(
    target: String?,
    computers: List<TargetComputerOptionDto>,
    problem: TargetComputerProblem?,
): AttachmentSource {
    val id = target?.trim()?.takeIf { it.isNotEmpty() }
    val computer = computers.firstOrNull { it.computerId == id }
    return AttachmentSource(
        execution = computer?.let { TargetComputerGuard.disambiguatedLabel(it, computers) }
            ?: id?.let { TargetComputerGuard.shortId(it, computers) },
        offline = id != null && (problem == TargetComputerProblem.OFFLINE || problem == TargetComputerProblem.UNAVAILABLE),
    )
}

@Composable
internal fun AttachmentSourceLabel(
    source: AttachmentSource,
    ink: Color,
    onSwitch: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        val label = source.execution ?: stringResource(R.string.attachment_transfer_automatic)
        Text(stringResource(R.string.attachment_transfer_execution, label), color = ink, style = TownTheme.typography.badge)
        Text(stringResource(source.hostingLabel), color = ink, style = TownTheme.typography.badge)
        if (source.offline) {
            Text(stringResource(R.string.attachment_transfer_fallback), color = ink, style = TownTheme.typography.meta)
            if (onSwitch != null) TransferAction(R.string.chat_target_computer_switch_action, ink, onSwitch)
        }
    }
}

internal val MessageAttachmentDto.usePreviewControls: Boolean
    get() = (sha256.isEmpty() && available != true) || (isImage && available == true && contentPath != null)

internal class AttachmentCards(
    private val session: AttachmentDownloadSession?,
    private val computers: List<TargetComputerOptionDto>,
    private val loaded: Boolean,
    private val onSwitch: (() -> Unit)?,
    private val onShare: (MessageAttachmentDto) -> Unit,
    private val sharing: Set<String>,
) {
    @Composable
    fun Content(
        attachments: List<MessageAttachmentDto>,
        target: String,
        ink: Color,
        muted: Color,
        tileBackground: Color,
    ) {
        val problem = TargetComputerGuard.evaluateTargetProblem(target, computers, loaded)
        AttachmentSourceLabel(attachmentSource(target, computers, problem), muted, onSwitch)
        attachments.forEach { file ->
            if (file.usePreviewControls) {
                MessageAttachments(
                    listOf(file), ink, muted, tileBackground,
                    onShareAttachment = onShare, sharingAttachmentIds = sharing,
                )
            } else {
                DownloadCard(file, session, ink, muted, tileBackground)
            }
        }
    }
}

@Composable
private fun DownloadCard(
    file: MessageAttachmentDto,
    session: AttachmentDownloadSession?,
    ink: Color,
    muted: Color,
    background: Color,
) {
    val snapshot = session?.book?.snapshot?.collectAsState()?.value
    val row = snapshot?.transfers?.get(file.documentVersionId)
    val context = LocalContext.current
    val available = file.downloadable && snapshot?.revoked?.contains(file.documentVersionId) != true &&
        row?.matches(file) != false
    val open = {
        if (session?.open(context, file) != true) {
            Toast.makeText(context, R.string.attachment_transfer_open_failed, Toast.LENGTH_SHORT).show()
        }
    }
    val cached = available && row?.phase == TransferPhase.CACHED
    Column(
        Modifier.fillMaxWidth().background(background, RoundedCornerShape(10.dp))
            .then(if (cached) Modifier.clickable(role = Role.Button, onClick = open) else Modifier)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            file.filename.ifBlank { file.documentId }, color = ink, style = TownTheme.typography.meta,
            fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis,
        )
        if (row == null || !row.phase.active) {
            Text(formatAttachmentSize(file.sizeBytes), color = muted, style = TownTheme.typography.badge)
        }
        when {
            !available -> TransferStatus(R.string.attachment_transfer_unavailable, muted)
            session == null -> TransferStatus(R.string.attachment_transfer_offline, muted)
            cached -> {
                TransferStatus(R.string.attachment_transfer_cached, ink)
                TransferAction(R.string.attachment_transfer_open, ink, open)
            }
            row != null && (row.phase.active || row.phase == TransferPhase.PAUSED) ->
                TransferControls(row, ink, muted) { session.send(file, it) }
            else -> {
                val failed = row?.phase == TransferPhase.FAILED
                if (failed) TransferStatus(R.string.attachment_transfer_failed, muted)
                TransferAction(if (failed) R.string.common_retry else R.string.attachment_transfer_download, ink) {
                    session.send(file, AttachmentCommand.DOWNLOAD)
                }
            }
        }
    }
}

@Composable
private fun TransferControls(row: AttachmentTransfer, ink: Color, muted: Color, send: (AttachmentCommand) -> Unit) {
    val paused = row.phase == TransferPhase.PAUSED
    when (row.phase) {
        TransferPhase.QUEUED -> TransferStatus(R.string.attachment_transfer_queued, muted)
        TransferPhase.VERIFYING -> TransferStatus(R.string.attachment_transfer_verifying, muted)
        TransferPhase.PAUSED -> TransferStatus(R.string.attachment_transfer_paused, ink)
        else -> Unit
    }
    if (!paused) {
        val track = ink.copy(alpha = 0.16f)
        if (row.total > 0) {
            LinearProgressIndicator(
                progress = { row.percent / 100f }, modifier = Modifier.fillMaxWidth(),
                color = ink, trackColor = track, drawStopIndicator = {},
            )
        } else {
            // Material 3's indeterminate overload has no stop marker.
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = ink, trackColor = track)
        }
    }
    val bytes = formatAttachmentSize(row.downloaded)
    val detail = if (row.total > 0) {
        stringResource(R.string.attachment_transfer_progress, bytes, formatAttachmentSize(row.total), row.percent)
    } else bytes
    Text(detail, color = muted, style = TownTheme.typography.badge)
    Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        if (paused) TransferAction(R.string.attachment_transfer_resume, ink) { send(AttachmentCommand.RESUME) }
        else TransferAction(R.string.attachment_transfer_pause, ink) { send(AttachmentCommand.PAUSE) }
        TransferAction(R.string.common_cancel, ink) { send(AttachmentCommand.CANCEL) }
    }
}

@Composable
private fun TransferStatus(label: Int, ink: Color) {
    Text(stringResource(label), color = ink, style = TownTheme.typography.meta)
}

@Composable
private fun TransferAction(label: Int, ink: Color, onClick: () -> Unit) {
    Row(
        modifier = Modifier.clickable(role = Role.Button, onClick = onClick).heightIn(min = 44.dp).padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(stringResource(label), color = ink, style = TownTheme.typography.meta, fontWeight = FontWeight.SemiBold)
    }
}
