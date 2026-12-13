package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

private class InMemoryOnboardingStore : OnboardingKeyValueStore {
    private val map = mutableMapOf<String, Boolean>()
    override fun getBoolean(key: String, defaultValue: Boolean): Boolean = map[key] ?: defaultValue
    override fun putBoolean(key: String, value: Boolean) {
        map[key] = value
    }
}

class MobileOnboardingStateTest {

    @Test
    fun connectIcebreaker_onlyAppearsAfter3sWhenNoDesktopAndNoPendingRelay() {
        assertEquals(3_000L, CONNECT_ICEBREAKER_DELAY_MS)
        // Before 3s timer completes -> hidden
        assertFalse(
            shouldShowConnectIcebreaker(
                discoveredCount = 0,
                relayPendingCode = "",
                waitElapsed = false,
            ),
        )
        // After 3s with 0 nearby desktops -> shown
        assertTrue(
            shouldShowConnectIcebreaker(
                discoveredCount = 0,
                relayPendingCode = "",
                waitElapsed = true,
            ),
        )
        // As soon as mDNS discovers a desktop -> yields immediately
        assertFalse(
            shouldShowConnectIcebreaker(
                discoveredCount = 1,
                relayPendingCode = "",
                waitElapsed = true,
            ),
        )
        // Pending Relay confirmation card -> icebreaker stays hidden
        assertFalse(
            shouldShowConnectIcebreaker(
                discoveredCount = 0,
                relayPendingCode = "886200",
                waitElapsed = true,
            ),
        )
    }

    @Test
    fun notificationCard_enforcesAndroid13PairedUngrantedUndismissedGates() {
        // Android 12 (API 32) -> hidden
        assertFalse(
            shouldShowNotificationOnboardingCard(
                sdkInt = 32,
                notificationsGranted = false,
                dismissed = false,
                isPairedHost = true,
            ),
        )
        // Already granted (including upgraded users) -> hidden
        assertFalse(
            shouldShowNotificationOnboardingCard(
                sdkInt = 33,
                notificationsGranted = true,
                dismissed = false,
                isPairedHost = true,
            ),
        )
        // Previously dismissed via "Later" -> hidden
        assertFalse(
            shouldShowNotificationOnboardingCard(
                sdkInt = 35,
                notificationsGranted = false,
                dismissed = true,
                isPairedHost = true,
            ),
        )
        // Offline demo / unpaired -> hidden
        assertFalse(
            shouldShowNotificationOnboardingCard(
                sdkInt = 35,
                notificationsGranted = false,
                dismissed = false,
                isPairedHost = false,
            ),
        )
        // Android 13+ paired real host, not granted, not dismissed -> shown
        assertTrue(
            shouldShowNotificationOnboardingCard(
                sdkInt = 33,
                notificationsGranted = false,
                dismissed = false,
                isPairedHost = true,
            ),
        )
    }

    @Test
    fun notificationPrefs_persistsDismissalAcrossInstances() {
        val store = InMemoryOnboardingStore()
        val prefsA = MobileOnboardingPrefs(store)
        assertFalse(prefsA.isNotificationPromptDismissed())
        assertFalse(prefsA.notificationPromptDismissed.value)

        prefsA.dismissNotificationPrompt()
        assertTrue(prefsA.isNotificationPromptDismissed())
        assertTrue(prefsA.notificationPromptDismissed.value)

        // Fresh prefs instance backed by the same store remembers dismissal
        val prefsB = MobileOnboardingPrefs(store)
        assertTrue(prefsB.isNotificationPromptDismissed())
    }

    @Test
    fun desktopModelUnavailable_usesStructuredRuntimeAndDegradedFields() {
        assertFalse(isDesktopModelUnavailable(null))
        assertFalse(isDesktopModelUnavailable(OpsComputeSnapshotDto(demo = true)))
        assertFalse(isDesktopModelUnavailable(OpsComputeSnapshotDto(offline = true)))

        // Online computer with no ready runtimes -> unavailable
        val noModelSnapshot = OpsComputeSnapshotDto(
            computers = listOf(
                LocalComputerDto(
                    computerId = "comp_1",
                    displayName = "Studio Mac",
                    status = "online",
                    runtimes = listOf(
                        LocalComputerRuntimeDto(type = "local", status = "missing"),
                    ),
                ),
            ),
        )
        assertTrue(isDesktopModelUnavailable(noModelSnapshot))

        // Degraded local models with no other ready runtime -> unavailable
        val degradedOnly = OpsComputeSnapshotDto(
            companionStatus = CompanionStatusDto(localModelsDegraded = true),
        )
        assertTrue(isDesktopModelUnavailable(degradedOnly))

        // Degraded local models BUT external CLI / BYOK runtime is ready -> available
        val readyExternalRuntime = OpsComputeSnapshotDto(
            companionStatus = CompanionStatusDto(localModelsDegraded = true),
            computers = listOf(
                LocalComputerDto(
                    computerId = "comp_1",
                    displayName = "Studio Mac",
                    status = "online",
                    runtimes = listOf(
                        LocalComputerRuntimeDto(type = "claude", status = "ready"),
                    ),
                ),
            ),
        )
        assertFalse(isDesktopModelUnavailable(readyExternalRuntime))
    }

    @Test
    fun mobileChatStarters_handleVoiceMemoStatusAndAskSafely() {
        // 1. Voice memo opens QuickTalk when wired
        val voiceWithQuickTalk = resolveMobileChatStarter(
            action = MobileChatStarterAction.VOICE_MEMO,
            hasQuickTalk = true,
            voiceMemoFallbackPrefill = "Quick note: ",
            desktopStatusPrompt = "What is running?",
            askAnythingPrefill = "Help me sort 3 things",
        )
        assertTrue(voiceWithQuickTalk.openQuickTalk)
        assertNull(voiceWithQuickTalk.sendMessage)
        assertNull(voiceWithQuickTalk.prefillDraft)

        // 1b. Voice memo safely falls back to prefill+focus when QuickTalk is absent
        val voiceFallback = resolveMobileChatStarter(
            action = MobileChatStarterAction.VOICE_MEMO,
            hasQuickTalk = false,
            voiceMemoFallbackPrefill = "Quick note: ",
            desktopStatusPrompt = "What is running?",
            askAnythingPrefill = "Help me sort 3 things",
        )
        assertFalse(voiceFallback.openQuickTalk)
        assertEquals("Quick note: ", voiceFallback.prefillDraft)
        assertTrue(voiceFallback.focusComposer)

        // 2. Check desktop status sends immediately
        val statusResult = resolveMobileChatStarter(
            action = MobileChatStarterAction.CHECK_DESKTOP_STATUS,
            hasQuickTalk = true,
            voiceMemoFallbackPrefill = "Quick note: ",
            desktopStatusPrompt = "What is running?",
            askAnythingPrefill = "Help me sort 3 things",
        )
        assertEquals("What is running?", statusResult.sendMessage)

        // 3. Ask anything prefills and focuses composer
        val askResult = resolveMobileChatStarter(
            action = MobileChatStarterAction.ASK_ANYTHING,
            hasQuickTalk = true,
            voiceMemoFallbackPrefill = "Quick note: ",
            desktopStatusPrompt = "What is running?",
            askAnythingPrefill = "Help me sort 3 things",
        )
        assertEquals("Help me sort 3 things", askResult.prefillDraft)
        assertTrue(askResult.focusComposer)
    }

    @Test
    fun onboardingStringResources_haveFullEnglishAndChineseParity() {
        val resRoot = listOf(
            File("src/main/res"),
            File("app/src/main/res"),
            File("mobile/android/app/src/main/res"),
        ).first { it.isDirectory }
        val enFile = File(resRoot, "values/strings_onboarding.xml")
        val zhFile = File(resRoot, "values-zh-rCN/strings_onboarding.xml")
        assertTrue("Expected values/strings_onboarding.xml", enFile.isFile)
        assertTrue("Expected values-zh-rCN/strings_onboarding.xml", zhFile.isFile)

        val pattern = Regex("""<string\s+name="([^"]+)">([^<]+)</string>""")
        val enKeys = pattern.findAll(enFile.readText()).associate { it.groupValues[1] to it.groupValues[2].trim() }
        val zhKeys = pattern.findAll(zhFile.readText()).associate { it.groupValues[1] to it.groupValues[2].trim() }

        assertEquals(enKeys.keys, zhKeys.keys)
        assertTrue("Expected at least 15 onboarding strings", enKeys.size >= 15)
        enKeys.forEach { (key, value) -> assertTrue("Empty EN string: $key", value.isNotEmpty()) }
        zhKeys.forEach { (key, value) -> assertTrue("Empty ZH string: $key", value.isNotEmpty()) }
    }
}
