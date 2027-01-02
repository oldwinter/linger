package dev.oldwinter.lingerx.ui.theme

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color

/**
 * Pure OLED True-Black `#000000` palette and Material 3 color-scheme policy.
 *
 * Invariants:
 * - Active ONLY when `darkTheme == true && oledTrueBlackEnabled == true`.
 * - Zero effect when light theme is active or when the OLED toggle is off.
 * - Maps base canvas/background/surface to pure `#000000`, elevated cards to `#0A0A0D` / `#121216`,
 *   and hairline borders/dividers to `#1F2128` while preserving >= 4.5:1 text & chip contrast.
 */
object OledThemePolicy {
    val PureBlack: Color = Color(0xFF000000)
    val ElevatedCardLow: Color = Color(0xFF0A0A0D)
    val ElevatedCardHigh: Color = Color(0xFF121216)
    val ElevatedHover: Color = Color(0xFF1A1B22)
    val HairlineBorder: Color = Color(0xFF1F2128)
    val StrongBorder: Color = Color(0xFF2E313B)

    val TownOledDarkColors: TownColors = TownDarkColors.copy(
        isDark = true,
        canvasFlush = PureBlack,
        canvasChat = PureBlack,
        canvas = PureBlack,
        sidebar = PureBlack,
        selectedRow = ElevatedCardHigh,
        surface = ElevatedCardLow,
        surfaceElevated = ElevatedCardHigh,
        muted = ElevatedCardHigh,
        mutedHover = ElevatedHover,
        bubblePeer = Color(0xFF0F1014),
        bubbleOwn = Color(0xFF16181F),
        borderHairline = HairlineBorder,
        borderStrong = StrongBorder,
        dividerInset = HairlineBorder,
        codePlateBg = Color(0xFF050507),
        codePlateHeader = Color(0xFF0E0F13),
        codePlateBorder = HairlineBorder,
        dockGlass = Color(0xF0050507),
        attentionSurface = Color(0xFF141821),
        composerSurface = ElevatedCardHigh,
        composerBorder = Color(0xFF262933),
        composerActionBg = ElevatedHover,
        bubbleOwnBorder = Color(0x16FFFFFF),
        rowPressed = ElevatedCardHigh,
    )

    fun resolveTownColors(
        darkTheme: Boolean,
        oledTrueBlackEnabled: Boolean,
    ): TownColors = when {
        !darkTheme -> TownLightColors
        oledTrueBlackEnabled -> TownOledDarkColors
        else -> TownDarkColors
    }

    fun resolveMaterialColorScheme(
        darkTheme: Boolean,
        oledTrueBlackEnabled: Boolean,
        colors: TownColors = resolveTownColors(darkTheme, oledTrueBlackEnabled),
    ): ColorScheme = when {
        !darkTheme -> lightColorScheme(
            primary = colors.ink,
            onPrimary = colors.onPrimary,
            secondary = colors.muted,
            onSecondary = colors.ink,
            tertiary = colors.ok,
            background = colors.canvas,
            onBackground = colors.ink,
            surface = colors.surface,
            onSurface = colors.ink,
            surfaceVariant = colors.muted,
            onSurfaceVariant = colors.inkMuted,
            surfaceTint = Color.Transparent,
            outline = colors.borderHairline,
            outlineVariant = colors.dividerInset,
            error = colors.danger,
            onError = colors.onPrimary,
        )

        oledTrueBlackEnabled -> darkColorScheme(
            surfaceDim = PureBlack,
            surfaceBright = ElevatedHover,
            surfaceContainerLowest = PureBlack,
            surfaceContainerLow = ElevatedCardLow,
            surfaceContainer = ElevatedCardHigh,
            surfaceContainerHigh = ElevatedCardHigh,
            surfaceContainerHighest = ElevatedHover,
            primaryContainer = ElevatedCardHigh,
            onPrimaryContainer = colors.ink,
            secondaryContainer = ElevatedCardHigh,
            onSecondaryContainer = colors.ink,
            primary = colors.ink,
            onPrimary = colors.onPrimary,
            secondary = ElevatedCardHigh,
            onSecondary = colors.ink,
            tertiary = colors.ok,
            background = PureBlack,
            onBackground = colors.ink,
            surface = PureBlack,
            onSurface = colors.ink,
            surfaceVariant = ElevatedCardHigh,
            onSurfaceVariant = colors.inkMuted,
            surfaceTint = Color.Transparent,
            outline = HairlineBorder,
            outlineVariant = HairlineBorder,
            error = colors.danger,
            onError = colors.onPrimary,
        )

        else -> darkColorScheme(
            surfaceDim = colors.canvas,
            surfaceBright = colors.mutedHover,
            surfaceContainerLowest = colors.canvas,
            surfaceContainerLow = colors.surface,
            surfaceContainer = colors.surfaceElevated,
            surfaceContainerHigh = colors.muted,
            surfaceContainerHighest = colors.mutedHover,
            primaryContainer = colors.muted,
            onPrimaryContainer = colors.ink,
            secondaryContainer = colors.muted,
            onSecondaryContainer = colors.ink,
            primary = colors.ink,
            onPrimary = colors.onPrimary,
            secondary = colors.muted,
            onSecondary = colors.ink,
            tertiary = colors.ok,
            background = colors.canvas,
            onBackground = colors.ink,
            surface = colors.surface,
            onSurface = colors.ink,
            surfaceVariant = colors.muted,
            onSurfaceVariant = colors.inkMuted,
            surfaceTint = Color.Transparent,
            outline = colors.borderHairline,
            outlineVariant = colors.dividerInset,
            error = colors.danger,
            onError = colors.onPrimary,
        )
    }
}
