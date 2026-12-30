package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ComposerReplyQuoteTarget
import dev.oldwinter.lingerx.core.RetractedQuoteNoticeKind
import dev.oldwinter.lingerx.core.RetractedQuoteNoticeState
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Compact reply/quote bar displayed directly above the floating Room composer when the user
 * stages a quote reply to a message. Cleared synchronously if the quoted message is withdrawn.
 */
@Composable
fun ComposerReplyQuoteBanner(
    target: ComposerReplyQuoteTarget,
    onClear: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = RoundedCornerShape(12.dp)
    val clearA11y = stringResource(R.string.chat_composer_clear_reply_a11y)

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(shape)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .width(2.5.dp)
                .height(30.dp)
                .clip(RoundedCornerShape(2.dp))
                .background(colors.inkSecondary),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = stringResource(R.string.chat_composer_replying_to, target.authorName),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (target.previewText.isNotBlank()) {
                Text(
                    text = target.previewText,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Box(
            modifier = Modifier
                .size(TownTheme.spacing.touchTarget)
                .clip(RoundedCornerShape(10.dp))
                .semantics { contentDescription = clearA11y }
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    onClear()
                },
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_close,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkMuted,
            )
        }
    }
}

/**
 * Non-intrusive inline notice informing the user that a withdrawn message's quote was
 * automatically removed from their room draft or offline outbox.
 */
@Composable
fun RetractedQuoteNoticeBanner(
    notice: RetractedQuoteNoticeState,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = RoundedCornerShape(12.dp)
    val dismissA11y = stringResource(R.string.chat_retracted_notice_dismiss_a11y)
    val message = when (notice.kind) {
        RetractedQuoteNoticeKind.DRAFT_QUOTE_CLEARED ->
            stringResource(R.string.chat_retracted_quote_cleared_notice)
        RetractedQuoteNoticeKind.OUTBOX_QUOTE_CLEARED ->
            stringResource(R.string.chat_retracted_outbox_cleared_notice)
        RetractedQuoteNoticeKind.OUTBOX_ITEM_DROPPED ->
            stringResource(R.string.chat_retracted_outbox_dropped_notice)
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(shape)
            .background(colors.attentionSurface)
            .border(0.75.dp, colors.warn.copy(alpha = 0.35f), shape)
            .padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = colors.ink,
            modifier = Modifier.weight(1f),
        )
        Box(
            modifier = Modifier
                .size(TownTheme.spacing.touchTarget)
                .clip(RoundedCornerShape(10.dp))
                .semantics { contentDescription = dismissA11y }
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    onDismiss()
                },
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_close,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkMuted,
            )
        }
    }
}
