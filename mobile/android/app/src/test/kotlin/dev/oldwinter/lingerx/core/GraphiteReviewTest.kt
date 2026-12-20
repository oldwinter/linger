package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GraphiteReviewTest {
    private val actor = ActorDto("me", "t", "human", "Sample name")
    private val core = CoreScopeDto(
        tenantId = "t", phase = "connected",
        activeHost = HostProfileDto(id = "h", accountId = "a", tenantId = "t"),
        identity = CurrentIdentityDto(listOf(actor), AccountRefDto("a")),
    )

    @Test
    fun retainEditsOnlyInSameSessionRoomAndCardVersion() {
        val state = LingerUiState(nativeCoreActive = true, core = core)
        val reviews = ReviewEdits()
        val card = DecisionCardDto(
            decisionId = "weekly", decisionOwner = MessageCardActorRefDto(id = actor.id), payloadDigest = "digest",
        )
        val session = requireNotNull(reviews.session(state))
        val edit = requireNotNull(session.editor("room", card, true))
        edit.revised.value = "updated"
        edit.editing.value = true
        val restored = requireNotNull(reviews.session(state.copy())?.editor("room", card.copy(), true))
        assertEquals("updated", restored.revised.value)
        assertTrue(restored.editing.value)
        assertNull(session.editor("other", card, true)?.revised?.value)
        assertNull(session.editor("room", card.copy(payloadDigest = "changed"), true)?.revised?.value)
        session.editor("room", card, true)?.revised?.value = "changed"
        assertNull(session.editor("room", card.copy(version = 2), true)?.revised?.value)
        assertNull(session.editor("room", card, false))
        assertNull(session.editor("room", card.copy(decisionOwner = MessageCardActorRefDto(id = "peer")), true))
        for (other in listOf(core.copy(online = false), core.copy(biometricLocked = true),
            core.copy(activeHost = core.activeHost?.copy(id = "another")),
            core.copy(identity = CurrentIdentityDto(listOf(actor), AccountRefDto("new"))))) {
            reviews.session(state)?.editor("room", card, true)?.revised?.value = "private"
            assertNull(reviews.session(state.copy(core = other))?.editor("room", card, true)?.revised?.value)
            assertNull(reviews.session(state)?.editor("room", card, true)?.revised?.value)
        }
    }
}
