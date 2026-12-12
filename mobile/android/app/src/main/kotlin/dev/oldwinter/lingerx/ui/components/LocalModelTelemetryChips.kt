package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.LocalModelViewDto
import dev.oldwinter.lingerx.core.TelemetryFormat
import dev.oldwinter.lingerx.ui.theme.TownTheme
import java.util.Locale

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LocalModelSpecChips(item: LocalModelViewDto) {
    val colors = TownTheme.colors
    val mod = item.model
    val specChips = buildList<Pair<String, Color>> {
        if (mod.isMoE) {
            val activeP = mod.activeParameters?.takeIf { it.isNotBlank() } ?: "?"
            val totalP = mod.parameters?.takeIf { it.isNotBlank() } ?: "?"
            add(stringResource(R.string.telemetry_model_moe_chip, activeP, totalP) to TownTheme.telemetry.compute)
        }
        val bpw = mod.bitsPerWeight
        if (bpw != null && bpw > 0.0) {
            val bpwText = String.format(Locale.US, "%.1f", bpw).trimEnd('0').trimEnd('.')
            add(
                stringResource(
                    R.string.telemetry_model_bpw_chip,
                    mod.quant.ifBlank { "-" },
                    bpwText,
                ) to TownTheme.telemetry.weights,
            )
        }
        val prefill = mod.promptTokensPerSecond?.toDouble()?.takeIf { it > 0.0 }
        val decode = mod.tokensPerSecond?.toDouble()?.takeIf { it > 0.0 }
            ?: mod.estimatedTokensPerSecond?.takeIf { it > 0.0 }
        if (prefill != null && decode != null) {
            add(
                stringResource(
                    R.string.telemetry_model_speed_chip,
                    TelemetryFormat.tokPerSec(prefill),
                    TelemetryFormat.tokPerSec(decode),
                ) to TownTheme.telemetry.kv,
            )
        } else if (decode != null) {
            add(
                stringResource(
                    R.string.telemetry_model_decode_chip,
                    TelemetryFormat.tokPerSec(decode),
                ) to TownTheme.telemetry.kv,
            )
        }
        mod.qualityScore?.takeIf { it > 0 }?.let { q ->
            add(stringResource(R.string.telemetry_model_quality_chip, q) to TownTheme.telemetry.pinned)
        }
        if (item.usedBy.isNotEmpty()) {
            add(stringResource(R.string.telemetry_model_used_by_count, item.usedBy.size) to colors.inkMuted)
        }
    }
    if (specChips.isNotEmpty()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            specChips.forEach { (label, dot) ->
                TownBadge(label = label, dotColor = dot)
            }
        }
    }

    val caps = mod.effectiveCapabilities
    if (caps.isNotEmpty()) {
        val orderedCaps = listOf(
            "vision" to R.string.telemetry_model_cap_vision,
            "tool_use" to R.string.telemetry_model_cap_tools,
            "reasoning" to R.string.telemetry_model_cap_reasoning,
            "coding" to R.string.telemetry_model_cap_coding,
            "multilingual" to R.string.telemetry_model_cap_multilingual,
        ).filter { (key, _) ->
            caps.contains(key) ||
                (key == "tool_use" && caps.contains("tools")) ||
                (key == "reasoning" && caps.contains("thinking"))
        }
        if (orderedCaps.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                orderedCaps.forEach { (_, resId) ->
                    Text(
                        text = stringResource(resId),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                        color = colors.inkSecondary,
                        modifier = Modifier
                            .clip(TownTheme.shapes.badge)
                            .background(colors.muted)
                            .border(0.5.dp, colors.borderHairline, TownTheme.shapes.badge)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
        }
    }
}

fun inferLocalByokBackend(baseUrl: String?): String? {
    val raw = baseUrl?.trim()?.lowercase(Locale.ROOT).orEmpty()
    return when {
        raw.contains(":11434") -> "ollama"
        raw.contains(":1234") -> "lmstudio"
        else -> null
    }
}

fun formatByokBackendLabel(raw: String): String = when (raw.trim().lowercase(Locale.ROOT)) {
    "ollama" -> "Ollama"
    "lmstudio" -> "LM Studio"
    "llama-server", "llama_cpp" -> "llama.cpp"
    "omlx" -> "oMLX"
    else -> raw.replace('_', ' ').replaceFirstChar { it.uppercase() }
}
