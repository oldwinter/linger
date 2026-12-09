package dev.oldwinter.lingerx.ui.theme

import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.MessageSegmentDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BotBubbleThemeTest {

    private val curatedHexColors = listOf(
        "#3B6969", "#3D618B", "#AC5E4F", "#5A7D7B", "#BA8C3E", "#BA4734",
        "#4E6488", "#356B70", "#35558A", "#415E4A", "#576C88", "#3C5C44",
        "#4B6188", "#744C3B", "#317277", "#69898C", "#7C4B56", "#8B4543",
        "#D2A356", "#216A7A", "#A6483D", "#4D747B", "#3A629A", "#4A644E",
    )

    @Test
    fun resolveTargetBotActorId_prefersDirectPeerThenMentionedAgent() {
        val botPeer = ActorRefDto(id = "act_bot_1", kind = "agent", displayName = "Fox")
        val humanPeer = ActorRefDto(id = "act_human_1", kind = "human", displayName = "Alex")

        assertEquals(
            "act_bot_1",
            BotBubbleTheme.resolveTargetBotActorId(directPeer = botPeer, segments = null),
        )

        assertEquals(
            "act_bot_2",
            BotBubbleTheme.resolveTargetBotActorId(
                directPeer = null,
                segments = listOf(
                    MessageSegmentDto(type = "text", content = "Ask "),
                    MessageSegmentDto(
                        type = "reference",
                        content = "@Pelican",
                        targetType = "agent",
                        target = "act_bot_2",
                    ),
                ),
            ),
        )

        assertEquals(
            "act_bot_3",
            BotBubbleTheme.resolveTargetBotActorId(
                directPeer = humanPeer,
                segments = listOf(
                    MessageSegmentDto(
                        type = "reference",
                        content = "@Whale",
                        actor = ActorRefDto(id = "act_bot_3", kind = "agent", displayName = "Whale"),
                    ),
                ),
            ),
        )

        assertNull(
            BotBubbleTheme.resolveTargetBotActorId(
                directPeer = humanPeer,
                segments = listOf(MessageSegmentDto(type = "text", content = "Plain group note")),
            ),
        )
    }

    @Test
    fun computePalette_meetsWcagAAAcrossAllCuratedColorsAndExtremes() {
        val candidates = curatedHexColors + listOf("#FFFFFF", "#000000", "#F5E663", "#777777")
        for (hex in candidates) {
            for (isDark in listOf(false, true)) {
                val palette = BotBubbleTheme.computePalette(hex, isDark)
                assertNotNull("Expected palette for $hex (isDark=$isDark)", palette)
                val ratio = BotBubbleTheme.contrastRatio(palette!!.background, palette.ink)
                assertTrue(
                    "Contrast ratio too low for $hex (isDark=$isDark): $ratio",
                    ratio >= 4.5,
                )
            }
        }
    }
}
