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
    fun `trim policy handles foreground running pressure, UI hidden quarter trim, and background eviction`() {
        assertEquals(
            MemoryTrimAction.NONE,
            AttachmentImageTrimPolicy.resolveAction(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE),
        )
        assertNull(
            AttachmentImageTrimPolicy.targetMaxBytes(16 * 1024 * 1024, ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE),
        )

        assertEquals(
            MemoryTrimAction.TRIM_HALF,
            AttachmentImageTrimPolicy.resolveAction(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW),
        )
        assertEquals(
            8 * 1024 * 1024,
            AttachmentImageTrimPolicy.targetMaxBytes(16 * 1024 * 1024, ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW),
        )

        assertEquals(
            MemoryTrimAction.EVICT_ALL,
            AttachmentImageTrimPolicy.resolveAction(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL),
        )
        assertEquals(
            0,
            AttachmentImageTrimPolicy.targetMaxBytes(16 * 1024 * 1024, ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL),
        )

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

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE)
        assertEquals(emptyList<Int>(), cache.trimCalls)
        assertEquals(0, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(listOf(10 * 1024 * 1024), cache.trimCalls)
        assertEquals(0, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
        assertEquals(listOf(10 * 1024 * 1024), cache.trimCalls)
        assertEquals(1, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(listOf(10 * 1024 * 1024, 5 * 1024 * 1024), cache.trimCalls)
        assertEquals(1, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
        assertEquals(2, cache.evictAllCount)

        AttachmentImageTrimPolicy.applyTrim(cache, ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
        assertEquals(3, cache.evictAllCount)
    }
}
