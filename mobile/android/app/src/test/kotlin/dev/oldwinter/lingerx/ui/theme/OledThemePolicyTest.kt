package dev.oldwinter.lingerx.ui.theme

import androidx.compose.ui.graphics.Color
import dev.oldwinter.lingerx.core.UxPreferencesStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OledThemePolicyTest {

    @Test
    fun oledDarkMode_mapsBaseSurfacesToPureBlackAndElevatedCardsToSubtleDarkTones() {
        val colors = OledThemePolicy.resolveTownColors(darkTheme = true, oledTrueBlackEnabled = true)
        assertTrue(colors.isDark)
        assertEquals(Color(0xFF000000), colors.canvas)
        assertEquals(Color(0xFF000000), colors.canvasFlush)
        assertEquals(Color(0xFF000000), colors.canvasChat)
        assertEquals(Color(0xFF000000), colors.sidebar)
        assertEquals(Color(0xFF0A0A0D), colors.surface)
        assertEquals(Color(0xFF121216), colors.surfaceElevated)
        assertEquals(Color(0xFF1F2128), colors.borderHairline)
        assertEquals(Color(0xFF1F2128), colors.dividerInset)

        val scheme = OledThemePolicy.resolveMaterialColorScheme(
            darkTheme = true,
            oledTrueBlackEnabled = true,
            colors = colors,
        )
        assertEquals(Color(0xFF000000), scheme.background)
        assertEquals(Color(0xFF000000), scheme.surface)
        assertEquals(Color(0xFF0A0A0D), scheme.surfaceContainerLow)
        assertEquals(Color(0xFF121216), scheme.surfaceContainer)
        assertEquals(Color(0xFF1F2128), scheme.outline)
        assertEquals(Color.Transparent, scheme.surfaceTint)
    }

    @Test
    fun oledDarkMode_preservesAccessibleContrastAcrossAllTextAndElevatedSurfaces() {
        val oled = OledThemePolicy.resolveTownColors(darkTheme = true, oledTrueBlackEnabled = true)
        val backgrounds = listOf(oled.canvas, oled.sidebar, oled.surface, oled.surfaceElevated, oled.selectedRow)
        val inks = listOf(oled.ink, oled.inkSecondary, oled.inkMuted, oled.inkSubtle, oled.focus)
        for (bg in backgrounds) {
            for (fg in inks) {
                val ratio = BotBubbleTheme.contrastRatio(fg, bg)
                assertTrue("Expected >= 4.5 contrast for $fg on $bg, got $ratio", ratio >= 4.5)
            }
        }
        assertTrue(BotBubbleTheme.contrastRatio(oled.bubbleOwnInk, oled.bubbleOwn) >= 4.5)
        assertTrue(BotBubbleTheme.contrastRatio(oled.ink, oled.bubblePeer) >= 4.5)
    }

    @Test
    fun lightModeAndDisabledToggle_remainCompletelyUntouched() {
        assertEquals(
            TownLightColors,
            OledThemePolicy.resolveTownColors(darkTheme = false, oledTrueBlackEnabled = true),
        )
        assertEquals(
            TownLightColors,
            OledThemePolicy.resolveTownColors(darkTheme = false, oledTrueBlackEnabled = false),
        )
        assertEquals(
            TownDarkColors,
            OledThemePolicy.resolveTownColors(darkTheme = true, oledTrueBlackEnabled = false),
        )

        val lightSchemeOn = OledThemePolicy.resolveMaterialColorScheme(darkTheme = false, oledTrueBlackEnabled = true)
        val lightSchemeOff = OledThemePolicy.resolveMaterialColorScheme(darkTheme = false, oledTrueBlackEnabled = false)
        assertEquals(lightSchemeOff.background, lightSchemeOn.background)
        assertEquals(lightSchemeOff.surface, lightSchemeOn.surface)
    }

    @Test
    fun uxPreferencesStore_defaultsOledOffAndPersistsToggle() {
        val backing = mutableMapOf<String, Boolean>()
        val store1 = UxPreferencesStore(
            readBool = { key, def -> backing[key] ?: def },
            writeBool = { key, value -> backing[key] = value },
        )
        assertFalse(store1.state.value.oledTrueBlackEnabled)

        store1.setOledTrueBlackEnabled(true)
        assertTrue(store1.state.value.oledTrueBlackEnabled)
        assertEquals(true, backing[UxPreferencesStore.KEY_OLED_TRUE_BLACK])

        val store2 = UxPreferencesStore(
            readBool = { key, def -> backing[key] ?: def },
            writeBool = { key, value -> backing[key] = value },
        )
        assertTrue(store2.state.value.oledTrueBlackEnabled)

        store2.setOledTrueBlackEnabled(false)
        assertFalse(store2.state.value.oledTrueBlackEnabled)
        assertEquals(false, backing[UxPreferencesStore.KEY_OLED_TRUE_BLACK])
    }
}
