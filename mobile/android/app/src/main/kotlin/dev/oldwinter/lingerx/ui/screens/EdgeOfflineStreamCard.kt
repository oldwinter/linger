package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.EdgeOfflineStreamState
import dev.oldwinter.lingerx.core.EdgeOfflineStreamStatus
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Interactive Offline Emergency live-streaming card backed by Go CoreBridge
 * `edge.streamOfflineEmergency` / `edge.cancelOfflineEmergencyStream` / `edge.stream`.
 */
@Composable
fun EdgeOfflineStreamCard(
    streamState: EdgeOfflineStreamState,
    assistEnabled: Boolean,
    onStartStream: (question: String, sourceHint: String) -> Unit,
    onStopStream: () -> Unit,
    onRetryStream: () -> Unit,
    onClearStream: () -> Unit,
) {
    val colors = TownTheme.colors
    var promptDraft by rememberSaveable { mutableStateOf("") }
    var selectedSource by rememberSaveable { mutableStateOf("") }

    DisposableEffect(Unit) {
        onDispose {
            onStopStream()
        }
    }

    val (statusLabel, statusDot) = when (streamState.status) {
        EdgeOfflineStreamStatus.STARTING ->
            stringResource(R.string.sdepth_edge_stream_status_starting) to colors.infoDot
        EdgeOfflineStreamStatus.STREAMING ->
            stringResource(R.string.sdepth_edge_stream_status_streaming) to colors.successDot
        EdgeOfflineStreamStatus.CANCELED ->
            stringResource(R.string.sdepth_edge_stream_status_stopped) to colors.warn
        EdgeOfflineStreamStatus.COMPLETED ->
            stringResource(R.string.sdepth_edge_stream_status_completed) to colors.successDot
        EdgeOfflineStreamStatus.FAILED ->
            stringResource(R.string.sdepth_edge_stream_status_failed) to colors.danger
        EdgeOfflineStreamStatus.IDLE -> null to colors.inkSubtle
    }

    SettingsDepthCard(
        title = stringResource(R.string.sdepth_edge_stream_title),
        subtitle = stringResource(R.string.sdepth_edge_stream_subtitle),
        trailingHeader = if (statusLabel != null) {
            { TownBadge(label = statusLabel, dotColor = statusDot) }
        } else {
            null
        },
    ) {
        if (!assistEnabled) {
            Text(
                text = stringResource(R.string.sdepth_edge_stream_disabled_hint),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
            return@SettingsDepthCard
        }

        TownSegmentedPill(
            options = listOf(
                "" to stringResource(R.string.sdepth_edge_stream_source_all),
                "memory" to stringResource(R.string.sdepth_edge_stream_source_memory),
                "wiki" to stringResource(R.string.sdepth_edge_stream_source_wiki),
                "routine" to stringResource(R.string.sdepth_edge_stream_source_routine),
                "pocket_note" to stringResource(R.string.sdepth_edge_stream_source_note),
            ),
            selectedKey = selectedSource,
            onSelect = { next ->
                if (!streamState.isStreaming) {
                    selectedSource = next
                }
            },
            width = null,
            modifier = Modifier.fillMaxWidth(),
        )

        TownTextField(
            value = promptDraft,
            onValueChange = { promptDraft = it },
            label = stringResource(R.string.sdepth_edge_stream_prompt_label),
            placeholder = stringResource(R.string.sdepth_edge_stream_prompt_placeholder),
            singleLine = false,
            maxLines = 3,
            enabled = !streamState.isStreaming,
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (streamState.isStreaming) {
                TownCompactButton(
                    label = stringResource(R.string.sdepth_edge_stream_stop_btn),
                    destructive = true,
                    fillWidth = true,
                    onClick = onStopStream,
                    modifier = Modifier.weight(1f),
                )
            } else {
                TownCompactButton(
                    label = stringResource(R.string.sdepth_edge_stream_ask_btn),
                    primary = true,
                    enabled = promptDraft.trim().isNotEmpty(),
                    fillWidth = true,
                    onClick = { onStartStream(promptDraft.trim(), selectedSource) },
                    modifier = Modifier.weight(1f),
                )
                if (streamState.hasOutput || streamState.status == EdgeOfflineStreamStatus.FAILED) {
                    TownCompactButton(
                        label = stringResource(R.string.sdepth_edge_stream_clear_btn),
                        fillWidth = false,
                        onClick = onClearStream,
                    )
                }
            }
        }

        if (streamState.status == EdgeOfflineStreamStatus.FAILED) {
            val resolvedError = edgeStreamLocalizedError(
                errorCode = streamState.errorCode,
                rawMessage = streamState.errorMessage,
            )
            TownNoticeBanner(
                message = resolvedError,
                isError = true,
                actionLabel = stringResource(R.string.sdepth_edge_stream_retry_btn),
                onAction = onRetryStream,
            )
        }

        if (streamState.isStreaming || streamState.hasOutput || streamState.wasCanceled) {
            EdgeOfflineStreamResponseBubble(streamState = streamState)
        }
    }
}

@Composable
private fun EdgeOfflineStreamResponseBubble(
    streamState: EdgeOfflineStreamState,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.control

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.muted, shape)
            .border(1.dp, colors.borderHairline, shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (streamState.engineKind.isNotBlank() || streamState.usedFallback) {
            val engineLabel = if (streamState.usedFallback) {
                stringResource(R.string.sdepth_edge_stream_engine_fallback)
            } else {
                val tag = streamState.modelId.ifBlank { streamState.engineKind }
                stringResource(R.string.sdepth_edge_stream_engine_bridge, tag)
            }
            TownBadge(
                label = engineLabel,
                dotColor = if (streamState.usedFallback) colors.infoDot else colors.successDot,
            )
        }

        if (streamState.hasOutput) {
            Text(
                text = streamState.text,
                style = TownTheme.typography.body,
                color = colors.ink,
            )
        } else if (streamState.isStreaming) {
            Text(
                text = stringResource(R.string.sdepth_edge_stream_status_starting),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }

        if (streamState.wasCanceled) {
            Text(
                text = stringResource(R.string.sdepth_edge_stream_stopped_note),
                style = TownTheme.typography.badge,
                color = colors.warn,
            )
        }

        if (streamState.citations.isNotEmpty()) {
            TownHairline()
            Text(
                text = stringResource(R.string.sdepth_edge_stream_citations_title, streamState.citations.size),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.inkSecondary,
            )
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                streamState.citations.forEachIndexed { idx, cite ->
                    Text(
                        text = "[${idx + 1}] ${cite.title.ifBlank { cite.sourceId }}",
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        if (streamState.accumulatedChars > 0 && streamState.latencyMs > 0L) {
            Text(
                text = stringResource(
                    R.string.sdepth_edge_stream_latency_meta,
                    streamState.accumulatedChars,
                    streamState.latencyMs,
                ),
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkSubtle,
            )
        }
    }
}

@Composable
private fun edgeStreamLocalizedError(
    errorCode: String?,
    rawMessage: String?,
): String = when (errorCode?.trim()?.uppercase()) {
    "EDGE_SSE_INCOMPLETE" -> stringResource(R.string.sdepth_edge_stream_err_incomplete)
    "EDGE_SSE_LINE_TOO_LARGE", "EDGE_SSE_RESPONSE_TOO_LARGE" ->
        stringResource(R.string.sdepth_edge_stream_err_line_too_large)
    "EDGE_STREAM_TIMEOUT" -> stringResource(R.string.sdepth_edge_stream_err_timeout)
    "EDGE_STREAM_ABORTED" -> stringResource(R.string.sdepth_edge_stream_err_aborted)
    "EDGE_UNAVAILABLE", "EDGE_BRIDGE_UNAVAILABLE" ->
        stringResource(R.string.sdepth_edge_stream_err_unavailable)
    else -> rawMessage?.takeIf { it.isNotBlank() }
        ?: stringResource(R.string.sdepth_edge_stream_err_generic)
}
