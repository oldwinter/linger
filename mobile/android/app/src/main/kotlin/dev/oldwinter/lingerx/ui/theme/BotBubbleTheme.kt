package dev.oldwinter.lingerx.ui.theme

import androidx.compose.ui.graphics.Color
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.MessageSegmentDto
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * Calibrated outgoing message bubble palette derived from a bot's primary brand
 * color, mirroring apps/web/src/features/rooms/chat/bot-bubble-theme.ts so Web,
 * Desktop, and Mobile maintain WCAG AA (>= 4.5:1) contrast in Light and Dark mode.
 */
data class BotBubblePalette(
    val background: Color,
    val ink: Color,
    val borderColor: Color?,
    val isLightSurface: Boolean,
)

object BotBubbleTheme {
    private const val MIN_AA_CONTRAST = 4.5

    private val lightDarkInk = TownLightColors.ink
    private val lightWhiteInk = TownLightColors.onPrimary
    private val darkWhiteInk = TownLightColors.canvas
    private val darkDarkInk = TownDarkColors.onPrimary

    private val darkSurfaceRgb = doubleArrayOf(24.0, 24.0, 21.0)
    private val darkNeonMixRgb = doubleArrayOf(30.0, 30.0, 27.0)
    private val darkLiftRgb = doubleArrayOf(58.0, 58.0, 53.0)

    /**
     * Resolves the recipient Agent Actor ID for an outgoing Human message:
     * - Direct Room / Side Chat peer when it is an Agent.
     * - Otherwise the first mentioned Agent in message segments.
     */
    fun resolveTargetBotActorId(
        directPeer: ActorRefDto?,
        segments: List<MessageSegmentDto>?,
    ): String? {
        if (directPeer != null && directPeer.kind.equals("agent", ignoreCase = true) && directPeer.id.isNotBlank()) {
            return directPeer.id
        }
        segments?.forEach { seg ->
            val actor = seg.actor
            if (actor != null && actor.kind.equals("agent", ignoreCase = true) && actor.id.isNotBlank()) {
                return actor.id
            }
            if (seg.targetType.equals("agent", ignoreCase = true) && !seg.target.isNullOrBlank()) {
                return seg.target
            }
        }
        return null
    }

    fun computePalette(hexColor: String?, isDark: Boolean): BotBubblePalette? {
        val rgb = parseHexRgb(hexColor) ?: return null
        val lum = relativeLuminance(rgb[0], rgb[1], rgb[2])

        if (!isDark) {
            val darkInkLum = relativeLuminance(26.0, 26.0, 22.0)
            val whiteInkLum = 1.0
            val isLight = contrastRatio(lum, darkInkLum) >= contrastRatio(lum, whiteInkLum)
            var finalRgb = rgb
            var finalLum = lum
            val targetInkLum = if (isLight) darkInkLum else whiteInkLum
            val nudgeTarget = if (isLight) doubleArrayOf(255.0, 255.0, 255.0) else doubleArrayOf(26.0, 26.0, 22.0)
            var step = 0
            while (step < 8 && contrastRatio(finalLum, targetInkLum) < MIN_AA_CONTRAST) {
                finalRgb = mixRgb(finalRgb, nudgeTarget, 0.92)
                finalLum = relativeLuminance(finalRgb[0], finalRgb[1], finalRgb[2])
                step++
            }
            return BotBubblePalette(
                background = rgbToColor(finalRgb),
                ink = if (isLight) lightDarkInk else lightWhiteInk,
                borderColor = if (finalLum > 0.78) TownLightColors.ink.copy(alpha = 0.12f) else null,
                isLightSurface = isLight,
            )
        }

        var calibrated = when {
            lum > 0.25 -> mixRgb(rgb, darkNeonMixRgb, 0.56)
            lum < 0.04 -> mixRgb(rgb, darkLiftRgb, 0.82)
            else -> mixRgb(rgb, darkSurfaceRgb, 0.78)
        }
        val lightInkLum = relativeLuminance(247.0, 247.0, 243.0)
        var darkLum = relativeLuminance(calibrated[0], calibrated[1], calibrated[2])
        var step = 0
        while (step < 12 && contrastRatio(darkLum, lightInkLum) < MIN_AA_CONTRAST) {
            calibrated = mixRgb(calibrated, darkSurfaceRgb, 0.86)
            darkLum = relativeLuminance(calibrated[0], calibrated[1], calibrated[2])
            step++
        }
        val darkInkLum = relativeLuminance(22.0, 22.0, 20.0)
        val isLight = contrastRatio(darkLum, darkInkLum) > contrastRatio(darkLum, lightInkLum)

        return BotBubblePalette(
            background = rgbToColor(calibrated),
            ink = if (isLight) darkDarkInk else darkWhiteInk,
            borderColor = TownLightColors.onPrimary.copy(alpha = 0.10f),
            isLightSurface = isLight,
        )
    }

    internal fun contrastRatio(colorA: Color, colorB: Color): Double {
        val lumA = relativeLuminance(colorA.red * 255.0, colorA.green * 255.0, colorA.blue * 255.0)
        val lumB = relativeLuminance(colorB.red * 255.0, colorB.green * 255.0, colorB.blue * 255.0)
        return contrastRatio(lumA, lumB)
    }

    private fun contrastRatio(bgLum: Double, fgLum: Double): Double {
        val lighter = max(bgLum, fgLum)
        val darker = min(bgLum, fgLum)
        return (lighter + 0.05) / (darker + 0.05)
    }

    private fun parseHexRgb(raw: String?): DoubleArray? {
        if (raw.isNullOrBlank()) return null
        val hex = raw.trim().removePrefix("#")
        if (hex.length != 6) return null
        val r = hex.substring(0, 2).toIntOrNull(16) ?: return null
        val g = hex.substring(2, 4).toIntOrNull(16) ?: return null
        val b = hex.substring(4, 6).toIntOrNull(16) ?: return null
        return doubleArrayOf(r.toDouble(), g.toDouble(), b.toDouble())
    }

    private fun relativeLuminance(r: Double, g: Double, b: Double): Double {
        fun linear(ch: Double): Double {
            val s = ch / 255.0
            return if (s <= 0.04045) s / 12.92 else ((s + 0.055) / 1.055).pow(2.4)
        }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }

    private fun mixRgb(base: DoubleArray, target: DoubleArray, baseWeight: Double): DoubleArray {
        val targetWeight = 1.0 - baseWeight
        return doubleArrayOf(
            base[0] * baseWeight + target[0] * targetWeight,
            base[1] * baseWeight + target[1] * targetWeight,
            base[2] * baseWeight + target[2] * targetWeight,
        )
    }

    private fun rgbToColor(rgb: DoubleArray): Color {
        val r = rgb[0].roundToInt().coerceIn(0, 255)
        val g = rgb[1].roundToInt().coerceIn(0, 255)
        val b = rgb[2].roundToInt().coerceIn(0, 255)
        return Color(red = r, green = g, blue = b)
    }
}
