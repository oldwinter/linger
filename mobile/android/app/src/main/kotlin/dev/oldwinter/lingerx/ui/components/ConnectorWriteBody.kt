package dev.oldwinter.lingerx.ui.components

import androidx.compose.runtime.staticCompositionLocalOf
import dev.oldwinter.lingerx.core.ReviewEdits
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.DecisionCardPayload
import dev.oldwinter.lingerx.core.DecisionSubmission
import dev.oldwinter.lingerx.core.DecisionVerb
import dev.oldwinter.lingerx.core.deliveryLabel
import dev.oldwinter.lingerx.core.hasRecipient
import dev.oldwinter.lingerx.core.validDigest
import dev.oldwinter.lingerx.ui.theme.TownTheme

internal val LocalReviewEdits = staticCompositionLocalOf<ReviewEdits.Session?> { null }

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ConnectorWriteBody(
    roomId: String,
    actorId: String,
    card: DecisionCardDto,
    payload: DecisionCardPayload.ConnectorWrite,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    defaultExpanded: Boolean,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    val outbound = payload.kind == "message"
    val original = payload.message
    val editable = outbound && pending && payload.editableBody && card.validDigest() &&
        actorId.isNotBlank() && actorId == card.decisionOwner.id && payload.hasRecipient()
    var expanded by remember(card) { mutableStateOf(defaultExpanded || outbound) }
    val session = LocalReviewEdits.current
    val editor = remember(session, roomId, card, actorId, editable) {
        session?.editor(roomId, card, editable) ?: ReviewEdits.Editor(card.version, card.payloadDigest)
    }
    var editing by editor.editing
    var revised by editor.revised
    val msg = original?.copy(body = revised ?: original.body)
    if (outbound && !card.isPending) {
        Text(stringResource(deliveryLabel(card.status)), color = colors.ink, style = TownTheme.typography.rowTitle)
    }

    if (payload.app.isNotBlank() || payload.account.isNotBlank()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (payload.app.isNotBlank()) {
                TownBadge(label = payload.app, dotColor = colors.infoDot)
            }
            if (payload.account.isNotBlank()) {
                TownBadge(label = payload.account)
            }
        }
    }

    val hasExpandableMsg = msg != null && (
        msg.body.isNotBlank() || msg.cc.isNotEmpty() || msg.bcc.isNotEmpty()
    )
    val hasExpandableFields = payload.fields.size > 1 || payload.fields.any {
        it.value.length > 48 || it.value.contains('\n')
    }
    val hasExpandableInput = msg == null &&
        payload.fields.isEmpty() &&
        payload.input.isNotBlank() &&
        (payload.input.contains('\n') || payload.input.length > 48)
    val hasDetails = outbound || hasExpandableMsg || hasExpandableFields || hasExpandableInput

    if (outbound) {
        if (revised != null && !editing) Text(stringResource(R.string.graphite_draft_changed), color = colors.ink)
    } else if (msg != null) {
        val summaryLine = when {
            !msg.subject.isNullOrBlank() && msg.to.isNotEmpty() ->
                "${msg.subject} · ${stringResource(R.string.decisions_email_to, msg.to.joinToString(", "))}"
            !msg.subject.isNullOrBlank() && !msg.destination.isNullOrBlank() ->
                "${msg.subject} · ${stringResource(R.string.decisions_email_channel, msg.destination)}"
            !msg.subject.isNullOrBlank() -> stringResource(R.string.decisions_email_subject, msg.subject)
            msg.to.isNotEmpty() -> stringResource(R.string.decisions_email_to, msg.to.joinToString(", "))
            !msg.destination.isNullOrBlank() -> stringResource(R.string.decisions_email_channel, msg.destination)
            else -> msg.body.replace('\n', ' ').trim()
        }
        if (summaryLine.isNotBlank()) {
            Text(
                text = summaryLine,
                style = TownTheme.typography.meta,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.muted)
                    .padding(horizontal = 10.dp, vertical = 7.dp),
            )
        }
    } else if (payload.fields.isNotEmpty()) {
        val firstField = payload.fields.first()
        val summaryText = if (payload.fields.size > 1) {
            "${firstField.label}: ${firstField.value} (+${payload.fields.size - 1})"
        } else {
            "${firstField.label}: ${firstField.value}"
        }
        Text(
            text = summaryText,
            style = TownTheme.typography.meta,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
        )
    } else if (payload.input.isNotBlank()) {
        Text(
            text = payload.input,
            style = TownTheme.typography.code,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
        )
    }

    if (hasDetails) {
        if (!outbound) DecisionDetailsToggleRow(
            label = stringResource(R.string.decisions_details),
            expanded = expanded,
            onToggle = { expanded = !expanded },
        )
        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                msg?.let { m ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.muted)
                            .padding(11.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (m.to.isNotEmpty()) {
                            Text(
                                text = stringResource(R.string.decisions_email_to, m.to.joinToString(", ")),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (m.cc.isNotEmpty()) {
                            Text(
                                text = stringResource(R.string.decisions_email_cc, m.cc.joinToString(", ")),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (m.bcc.isNotEmpty()) {
                            Text(
                                text = stringResource(R.string.decisions_email_bcc, m.bcc.joinToString(", ")),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (!m.destination.isNullOrBlank()) {
                            Text(
                                text = stringResource(R.string.decisions_email_channel, m.destination),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (!m.subject.isNullOrBlank()) {
                            Text(
                                text = stringResource(R.string.decisions_email_subject, m.subject),
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                            )
                        }
                        if (m.attachments.isNotEmpty()) {
                            Text(stringResource(R.string.graphite_draft_files, m.attachments.joinToString(", ")),
                                style = TownTheme.typography.meta, color = colors.ink)
                        }
                        if (editing) {
                            TownTextField(m.body, { if (it.length <= 20_000) revised = it },
                                label = stringResource(R.string.graphite_draft_label), singleLine = false, maxLines = 10)
                        } else if (m.body.isNotBlank()) {
                            Text(
                                text = m.body,
                                style = TownTheme.typography.meta.copy(fontSize = 13.sp),
                                color = colors.ink,
                            )
                        }
                    }
                }
                if (payload.fields.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        payload.fields.forEach { f ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "${f.label}:",
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.inkMuted,
                                )
                                Text(
                                    text = f.value,
                                    style = TownTheme.typography.badge,
                                    color = colors.ink,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
                if (hasExpandableInput) {
                    Text(
                        text = payload.input,
                        style = TownTheme.typography.code,
                        color = colors.ink,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.muted)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }

    if (outbound && pending) {
        if (actorId.isBlank() || actorId != card.decisionOwner.id) {
            Text(stringResource(R.string.graphite_access), color = colors.inkMuted)
            return
        }
        if (!payload.hasRecipient() || (card.payloadDigest != null && !card.validDigest())) {
            Text(stringResource(if (!payload.hasRecipient()) R.string.graphite_draft_missing else R.string.graphite_draft_stale))
            TownSecondaryButton(stringResource(R.string.decisions_email_dont_send), {
                onDispatch("deny", DecisionSubmission(DecisionVerb.DENY, card.version))
            }, enabled = !busy)
            return
        }
        if (editable) {
            if (editing) {
                TownSecondaryButton(stringResource(R.string.graphite_draft_preview), {
                    if (revised == original?.body) revised = null
                    editing = false
                }, enabled = !msg?.body.isNullOrBlank())
                TownSecondaryButton(stringResource(R.string.graphite_draft_cancel), {
                    revised = null
                    editing = false
                })
                return
            }
            TownSecondaryButton(stringResource(R.string.graphite_draft_edit), { editing = true }, enabled = !busy)
        }
    }

    val approveLbl = stringResource(
        if (payload.kind.equals("message", ignoreCase = true)) {
            R.string.decisions_email_send_approve
        } else {
            R.string.decisions_approve
        },
    )
    val denyLbl = stringResource(R.string.decisions_email_dont_send)
    ApproveDenyActionBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        approveLabel = approveLbl,
        denyLabel = denyLbl,
        requireDenyReason = false,
        onDispatch = { action, submission ->
            onDispatch(action, submission.copy(editedBody = revised?.takeIf { submission.decision == DecisionVerb.APPROVE }))
        },
    )

    if (pending && payload.canRemember && revised == null) {
        TownSecondaryButton(
            label = stringResource(
                if (busyAction == "approve_remember") R.string.decisions_approving else R.string.decisions_approve_always,
            ),
            enabled = !busy,
            loading = busyAction == "approve_remember",
            onClick = {
                onDispatch(
                    "approve_remember",
                    DecisionSubmission(
                        decision = DecisionVerb.APPROVE,
                        expectedVersion = card.version,
                        remember = true,
                    ),
                )
            },
            modifier = Modifier.fillMaxWidth(),
        )
    }
}
