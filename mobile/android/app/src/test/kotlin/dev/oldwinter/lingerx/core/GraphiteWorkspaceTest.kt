package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GraphiteWorkspaceTest {
    private val actor = ActorDto("me", "t", "human", "Sample name")
    private val core = CoreScopeDto(
        tenantId = "t", phase = "connected",
        activeHost = HostProfileDto(id = "h", accountId = "a", tenantId = "t"),
        identity = CurrentIdentityDto(listOf(actor), AccountRefDto("a")),
    )

    @Test
    fun appearanceSearchDoesNotIncludeItsSiblings() {
        for (term in listOf("Appearance", "\u5916\u89c2")) {
            val hit = visiblePreferences(" " + term.lowercase() + " ", true, true) {
                if (it == R.string.connect_theme_label) term else "Unrelated"
            }
            assertEquals(listOf(PreferenceItem.APPEARANCE), hit)
        }
        assertTrue(visiblePreferences("unknown", true, true) { "Other" }.isEmpty())
        assertEquals(PreferenceItem.entries, visiblePreferences("", true, true) { "" })
    }

    @Test
    fun searchNeverEnablesHiddenOrUnavailableRows() {
        val matches = visiblePreferences("match", false, false) { "Match" }
        assertFalse(PreferenceItem.MODE in matches)
        assertFalse(PreferenceItem.LOCK in matches)
        assertTrue(PreferenceItem.LOCK in visiblePreferences("", false, false) { "Match" })
    }

    @Test
    fun profileRequiresSafeCurrentHuman() {
        assertEquals(actor, core.settingsActor())
        assertNull(core.copy(biometricLocked = true).settingsActor())
        assertNull(core.copy(identity = null).settingsActor())
        assertNull(core.copy(activeHost = core.activeHost?.copy(accountId = "b")).settingsActor())
        assertNull(core.copy(tenantId = "other").settingsActor())
        for (unsafe in listOf(actor.copy(kind = "agent"), actor.copy(displayName = "a@example.test"),
            actor.copy(displayName = " "), actor.copy(tenantId = "other"))) {
            assertNull(core.copy(identity = CurrentIdentityDto(listOf(unsafe), AccountRefDto("a"))).settingsActor())
        }
    }

    @Test
    fun recentThumbnailMustMatchVisibleVersionAndTenant() {
        val image = RecentImage("v", "cached", "t")
        val doc = DocItemDto(id = "d", tenantId = "t", title = "file.png", currentVersionId = "v")
        assertEquals(DocMediaKind.IMAGE, doc.mediaKind())
        assertEquals(DocMediaKind.HTML, doc.copy(title = "release-report.html").mediaKind())
        assertTrue(image.matches(doc))
        assertFalse(image.matches(doc.copy(tenantId = "other")))
        assertFalse(image.matches(doc.copy(currentVersionId = null)))
        assertFalse(image.matches(doc.copy(currentVersionId = "changed")))
    }

    @Test
    fun routineSourceIsBoundToTheOriginatingSession() {
        val room = RoomListItemDto(id = "r", tenantId = "t")
        val initial = LingerUiState(nativeCoreActive = true, core = core, roomsScope = RoomsScopeDto(rooms = listOf(room)))
        val run = RoutineRunDto(messageId = "m", roomId = room.id, tenantId = room.tenantId)
        assertNull(run.source().unavailableReason(initial))
        assertEquals(R.string.graphite_missing, run.copy(messageId = null).source().unavailableReason(initial))
        assertFalse(run.source().matches(MessageDto(id = "m", roomId = "other"), room))
        assertEquals(R.string.graphite_offline, run.source().unavailableReason(initial.copy(core = core.copy(online = false))))
        assertEquals(R.string.graphite_access, run.source().unavailableReason(initial.copy(core = core.copy(identity = null))))
        assertFalse(initial.identityKey() == initial.copy(core = core.copy(activeHost = core.activeHost?.copy(id = "h2"))).identityKey())
    }
}
