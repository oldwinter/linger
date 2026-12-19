package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.AnswerReceipt
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun AnswerBubble(id: String, receipt: AnswerReceipt) {
    val colors = TownTheme.colors
    val ink = if (receipt.own) colors.bubbleOwnInk else colors.ink
    var expanded by rememberSaveable(id) { mutableStateOf(false) }
    val action = stringResource(if (expanded) R.string.graphite_answer_less else R.string.graphite_answer_more)
    val label = when {
        receipt.own -> stringResource(R.string.graphite_answer_self)
        receipt.responder != null -> stringResource(R.string.graphite_answer_name, receipt.responder)
        else -> stringResource(R.string.graphite_answer_unknown)
    }
    Box(Modifier.fillMaxWidth(), contentAlignment = if (receipt.own) Alignment.CenterEnd else Alignment.CenterStart) {
        Column(
            Modifier.fillMaxWidth(0.88f).heightIn(min = 48.dp)
                .background(if (receipt.own) colors.bubbleOwn else colors.bubblePeer, TownTheme.shapes.bubble)
                .clickable(role = Role.Button, onClickLabel = action) { expanded = !expanded }
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(label, color = ink, style = TownTheme.typography.rowTitle)
            for (line in receipt.lines) {
                if (expanded) Text(line.prompt, style = TownTheme.typography.meta, color = ink)
                for (value in if (expanded) line.values else line.values.take(3)) {
                    Text(value, style = TownTheme.typography.body, color = ink)
                }
                if (!expanded && line.values.size > 3) {
                    Text(stringResource(R.string.graphite_extra, line.values.size - 3), color = ink)
                }
            }
            receipt.note?.let { Text(it, style = TownTheme.typography.body, color = ink) }
            Text(action, style = TownTheme.typography.meta, color = ink)
        }
    }
}
