package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ExperimentalFeaturesTest {
    private val hostA = HostProfileDto(id = "host-a", accountId = "acct-alpha", tenantId = "t-1")
    private val hostB = HostProfileDto(id = "host-b", accountId = "acct-beta", tenantId = "t-1")
    private val coreA = CoreScopeDto(phase = "connected", activeHost = hostA, tenantId = "t-1")
    private val coreB = CoreScopeDto(phase = "connected", activeHost = hostB, tenantId = "t-1")

    @Test
    fun allFeaturesDefaultOffAndMatchCanonicalWireIds() {
        val backing = mutableMapOf<String, String>()
        val store = ExperimentalFeaturesStore(
            readRaw = { backing[it] },
            writeRaw = { k, v -> if (v == null) backing.remove(k) else backing[k] = v },
        )

        val session = store.bind(coreA)
        assertEquals(0, session.enabledCount)
        for (id in ExperimentalFeatureId.entries) {
            assertFalse(session.isRawEnabled(id))
            assertFalse(session.isEffectiveEnabled(id, simple = false))
            assertFalse(session.isEffectiveEnabled(id, simple = true))
        }

        assertEquals("tear-off-pinned-cards", ExperimentalFeatureId.TEAR_OFF_PINNED_CARDS.wireId)
        assertEquals("local-jury", ExperimentalFeatureId.LOCAL_JURY.wireId)
        assertEquals("voice-companion-bot-fm", ExperimentalFeatureId.VOICE_COMPANION_BOT_FM.wireId)
        assertEquals("instant-replay", ExperimentalFeatureId.INSTANT_REPLAY.wireId)
        assertTrue(ExperimentalFeatureId.INSTANT_REPLAY.isDiagnostic)
    }

    @Test
    fun isolatesFlagsPerAccountAndEnforcesSimpleModeOrthogonality() {
        val backing = mutableMapOf<String, String>()
        val store = ExperimentalFeaturesStore(
            readRaw = { backing[it] },
            writeRaw = { k, v -> if (v == null) backing.remove(k) else backing[k] = v },
        )

        val sessionA = store.bind(coreA)
        sessionA.setEnabled(ExperimentalFeatureId.INSTANT_REPLAY, true)
        sessionA.setEnabled(ExperimentalFeatureId.LOCAL_JURY, true)

        assertTrue(sessionA.isRawEnabled(ExperimentalFeatureId.INSTANT_REPLAY))
        assertTrue(sessionA.isEffectiveEnabled(ExperimentalFeatureId.INSTANT_REPLAY, simple = false))
        assertFalse(sessionA.isEffectiveEnabled(ExperimentalFeatureId.INSTANT_REPLAY, simple = true))
        assertFalse(sessionA.isEffectiveEnabled(ExperimentalFeatureId.LOCAL_JURY, simple = true))

        val sessionB = store.bind(coreB)
        assertEquals(0, sessionB.enabledCount)
        assertFalse(sessionB.isRawEnabled(ExperimentalFeatureId.INSTANT_REPLAY))
        assertFalse(sessionB.isRawEnabled(ExperimentalFeatureId.LOCAL_JURY))

        // Re-binding account A restores persisted flags cleanly.
        val storeReloaded = ExperimentalFeaturesStore(
            readRaw = { backing[it] },
            writeRaw = { k, v -> if (v == null) backing.remove(k) else backing[k] = v },
        )
        val restoredA = storeReloaded.bind(coreA)
        assertTrue(restoredA.isRawEnabled(ExperimentalFeatureId.INSTANT_REPLAY))
        assertTrue(restoredA.isRawEnabled(ExperimentalFeatureId.LOCAL_JURY))
        assertEquals(2, restoredA.enabledCount)
    }

    @Test
    fun disableAllAndRestoreRoundTripPreservesUnknownFutureWireIds() {
        val backing = mutableMapOf<String, String>()
        val owner = coreA.modeAccount()!!
        val storageKey = "flags.$owner"
        backing[storageKey] = """{"version":1,"enabled":{"local-jury":true,"instant-replay":true,"future-lab-x":true}}"""

        val store = ExperimentalFeaturesStore(
            readRaw = { backing[it] },
            writeRaw = { k, v -> if (v == null) backing.remove(k) else backing[k] = v },
        )
        val session = store.bind(coreA)
        assertEquals(2, session.enabledCount)

        val previous = session.disableAll()
        assertEquals(setOf(ExperimentalFeatureId.LOCAL_JURY, ExperimentalFeatureId.INSTANT_REPLAY), previous)
        assertEquals(0, session.enabledCount)

        // Unknown future wire ID remains preserved on disk.
        val afterDisable = backing[storageKey]
        assertNotNull(afterDisable)
        assertTrue(afterDisable!!.contains("future-lab-x"))
        assertFalse(afterDisable.contains("local-jury"))

        // Undo restores exact prior known flags.
        session.restore(previous)
        assertEquals(2, session.enabledCount)
        assertTrue(session.isRawEnabled(ExperimentalFeatureId.LOCAL_JURY))
        assertTrue(session.isRawEnabled(ExperimentalFeatureId.INSTANT_REPLAY))

        // Corrupted JSON falls back cleanly to empty defaults.
        assertTrue(ExperimentalFeaturesStore.parsePayload("{not-valid-json").isEmpty())
        assertNull(ExperimentalFeatureId.fromWireId("unknown-id"))
    }
}
