package dev.oldwinter.lingerx.core

import android.content.ComponentCallbacks2
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@Suppress("DEPRECATION")
class AttachmentImageTrimTest {

    private class FakeTrimCache(override val maxBytes: Int) : TrimCapableCache {
        val trimCalls = mutableListOf<Int>()
        var evictAllCount = 0

        override fun trimToBytes(maxSize: Int) {
            trimCalls += maxSize
        }

        override fun evictAll() {
            evictAllCount += 1
        }
    }

    @Test
    fun `trim policy ignores running levels, trims to 25 percent on UI hidden, and evicts all at background or higher`() {
        for (runningLevel in listOf(
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE,
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW,
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL,
        )) {
            assertEquals(MemoryTrimAction.NONE, AttachmentImageTrimPolicy.resolveAction(runningLevel))
            assertNull(AttachmentImageTrimPolicy.targetMaxBytes(16 * 1024 * 1024, runningLevel))
        }

        assertEquals(
            MemoryTrimAction.TRIM_QUARTER,
            AttachmentImageTrimPolicy.resolveAction(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN),
        )
        assertEquals(
            4 * 1024 * 1024,
            AttachmentImageTrimPolicy.targetMaxBytes(16 * 1024 * 1024, ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN),
        )

        for (bgLevel in listOf(
            ComponentCallbacks2.TRIM_MEMORY_BACKGROUND,
            ComponentCallbacks2.TRIM_MEMORY_MODERATE,
            ComponentCallbacks2.TRIM_MEMORY_COMPLETE,
        )) {
            assertEquals(MemoryTrimAction.EVICT_ALL, AttachmentImageTrimPolicy.resolveAction(bgLevel))
            assertEquals(0, AttachmentImageTrimPolicy.targetMaxBytes(16 * 1024 * 1024, bgLevel))
        }
    }

    @Test
    fun `applyTrim dispatches exact trimToBytes and evictAll operations on cache`() {
        val cache = FakeTrimCache(maxBytes = 20 * 1024 * 1024)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(emptyList<Int>(), cache.trimCalls)
        assertEquals(0, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(listOf(5 * 1024 * 1024), cache.trimCalls)
        assertEquals(0, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
        assertEquals(listOf(5 * 1024 * 1024), cache.trimCalls)
        assertEquals(1, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
        assertEquals(2, cache.evictAllCount)
    }
}
