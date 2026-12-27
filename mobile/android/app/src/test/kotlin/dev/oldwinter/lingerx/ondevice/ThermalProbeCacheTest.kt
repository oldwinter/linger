package dev.oldwinter.lingerx.ondevice

import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNativeBridge
import dev.oldwinter.lingerx.ondevice.nativebridge.NativeLibraryLoadResult
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class ThermalProbeCacheTest {

    @Test
    fun `thermal probe cache serves TTL hits and refreshes at exact expiry boundary`() {
        var now = 1_000L
        var probes = 0
        var nextStatus = "fair"
        val cache = ThermalProbeCache(
            ttlMs = 2_500L,
            nowMs = { now },
            isMainThread = { false },
            probe = {
                probes += 1
                nextStatus
            },
        )

        // Initial miss probes once
        assertEquals("fair", cache.get())
        assertEquals(1, probes)

        // Within TTL (t = 1000..3499) -> cache hits, zero extra probes
        nextStatus = "serious"
        now = 2_000L
        assertEquals("fair", cache.get())
        now = 3_499L
        assertEquals("fair", cache.get())
        assertEquals(1, probes)

        // Exact TTL boundary (t = 1000 + 2500 = 3500) -> expires and refreshes!
        now = 3_500L
        assertEquals("serious", cache.get())
        assertEquals(2, probes)

        // Cached again until 6000
        nextStatus = "critical"
        now = 5_999L
        assertEquals("serious", cache.get())
        assertEquals(2, probes)

        // Manual invalidate forces immediate refresh
        cache.invalidate()
        assertEquals("critical", cache.get())
        assertEquals(3, probes)
    }

    @Test
    fun `thermal probe cache falls back gracefully on IO errors and blank responses`() {
        var now = 10_000L
        var probes = 0
        var shouldFail = true
        var nextStatus = "fair"
        val cache = ThermalProbeCache(
            ttlMs = 2_500L,
            fallbackStatus = "nominal",
            nowMs = { now },
            isMainThread = { false },
            probe = {
                probes += 1
                if (shouldFail) throw IOException("sysfs unreadable")
                nextStatus
            },
        )

        // Initial error falls back to "nominal" and caches for TTL (no exception storm)
        assertEquals("nominal", cache.get())
        assertEquals(1, probes)
        now = 11_000L
        assertEquals("nominal", cache.get())
        assertEquals(1, probes)

        // After TTL expiry, successful probe updates to "serious"
        shouldFail = false
        nextStatus = "serious"
        now = 12_500L
        assertEquals("serious", cache.get())
        assertEquals(2, probes)

        // Subsequent transient error after TTL expiry preserves last valid "serious"
        shouldFail = true
        now = 15_000L
        assertEquals("serious", cache.get())
        assertEquals(3, probes)

        // Blank string also preserves last valid value
        shouldFail = false
        nextStatus = "   "
        now = 17_500L
        assertEquals("serious", cache.get())
        assertEquals(4, probes)
    }

    @Test
    fun `thermal probe cache handles backward clock jumps and blocks main-thread IO`() {
        var now = 5_000L
        var onMain = true
        var probes = 0
        val cache = ThermalProbeCache(
            ttlMs = 2_500L,
            nowMs = { now },
            isMainThread = { onMain },
            probe = {
                probes += 1
                "fair"
            },
        )

        // Calling on Main thread before warm-up returns fallback without touching probe
        assertEquals("nominal", cache.get())
        assertEquals(0, probes)

        // Off-main call warms the cache
        onMain = false
        assertEquals("fair", cache.get())
        assertEquals(1, probes)

        // Expired read on Main thread still avoids blocking IO and returns cached value
        onMain = true
        now = 9_000L
        assertEquals("fair", cache.get())
        assertEquals(1, probes)

        // Off-main backward clock jump refreshes safely without negative-elapsed bug
        onMain = false
        now = 4_000L
        assertEquals("fair", cache.get())
        assertEquals(2, probes)
    }

    @Test
    fun `LingerFastEngineManager caches thermal probe across per-token onHudSample bursts`() = runBlocking {
        val dir = Files.createTempDirectory("linger-thermal-cache").toFile()
        try {
            val gguf = File(dir, "model.gguf").apply { writeBytes(ByteArray(256) { 7 }) }
            val clockMs = AtomicLong(10_000L)
            val hwProbes = AtomicInteger(0)
            var currentThermal = "nominal"
            val hudJson = """{"phase":2,"ttft_ms":50,"prefill_tok_per_sec":200.0,"decode_tok_per_sec":30.0,"prompt_tokens":16,"generated_tokens":8,"context_capacity_tokens":4096,"rss_mb":1200,"kv_cache_mb":64,"active_backend_detail":"CPU"}"""

            val fakeBridge = object : LingerInferNativeBridge {
                override fun ensureAvailable(): NativeLibraryLoadResult =
                    NativeLibraryLoadResult(loaded = true, apiSupported = true)
                override fun abiVersion(): Int = 1
                override fun engineVersion(): String = "0.1.0"
                override fun probeHardware(blacklistPath: String?): String = "{}"
                override fun create(kvCacheDir: String?, blacklistPath: String?): Long = 101L
                override fun loadModel(
                    handle: Long,
                    model: String,
                    mmproj: String?,
                    context: Int,
                    threads: Int,
                    accelerator: Int,
                    kvQuant: Int,
                    visionResolution: Int,
                ): Int = 0
                override fun unload(handle: Long) = Unit
                override fun destroy(handle: Long) = Unit
                override fun setVisionResolution(handle: Long, maxEdge: Int): Int = 0
                override fun trimMemory(handle: Long, level: Int): Int = 0
                override fun parkExpertMemory(handle: Long, targetFreeMb: Int): String = """{"ok":true}"""
                override fun cancel(handle: Long, requestSeq: Long): Int = 0
                override fun generateTurn(
                    handle: Long,
                    requestSeq: Long,
                    sessionId: String?,
                    prompt: String,
                    thinking: Int,
                    temperature: Float,
                    topP: Float,
                    maxTokens: Int,
                    modelFamily: String?,
                    callback: LingerInferNative.Callbacks,
                ): Int {
                    // 6 rapid HUD samples within 2500ms TTL window
                    repeat(6) { idx ->
                        clockMs.addAndGet(100L)
                        if (idx == 2) currentThermal = "fair"
                        callback.onHudSample(hudJson)
                    }
                    // Advance past 2500ms TTL -> triggers exactly 1 refresh
                    clockMs.addAndGet(3_000L)
                    currentThermal = "serious"
                    callback.onHudSample(hudJson)
                    callback.onTextChunk("ok")
                    return 0
                }
            }

            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv-cache"),
                blacklistSentinelFile = File(dir, "vulkan_blacklist.sentinel"),
                hardwareProvider = {
                    hwProbes.incrementAndGet()
                    DeviceHardwareProfile(thermalStatus = currentThermal)
                },
                bridge = fakeBridge,
                sdkIntProvider = { 35 },
                nowMsProvider = { clockMs.get() },
                thermalProbeTtlMs = 2_500L,
            )
            val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            mgr.loadModel(spark, gguf, AcceleratorPreference.AUTO, 4096, 4)
            // Reset counter after loadModel's single upfront hardware check
            hwProbes.set(0)

            val huds = mutableListOf<LiveInferenceHudSample>()
            mgr.generateChatTurnV2(
                sessionId = "s1",
                historyBeforePrompt = emptyList(),
                userPrompt = "hi",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.NONE,
                enableLocalTools = false,
                callbacks = GenerationChunkCallbacks(onTextDelta = {}, onHudSample = { huds += it }),
            )

            assertEquals(7, huds.size)
            // 6 rapid callbacks within TTL used 1 probe; 7th callback after TTL used 1 refresh = 2 total!
            assertEquals(2, hwProbes.get())
            assertEquals("nominal", huds[0].thermalStatus)
            assertEquals("nominal", huds[5].thermalStatus)
            assertEquals("serious", huds[6].thermalStatus)
            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `main thread read stays lock-free while slow background probe holds refresh lock`() {
        val probeStarted = java.util.concurrent.CountDownLatch(1)
        val releaseProbe = java.util.concurrent.CountDownLatch(1)
        var clockMs = 1_000L
        val onMain = java.util.concurrent.atomic.AtomicBoolean(false)

        val cache = ThermalProbeCache(
            ttlMs = 2_500L,
            fallbackStatus = "nominal",
            nowMs = { clockMs },
            isMainThread = { onMain.get() },
            probe = {
                probeStarted.countDown()
                releaseProbe.await(2, java.util.concurrent.TimeUnit.SECONDS)
                "moderate"
            },
        )

        val bgThread = Thread {
            cache.get()
        }
        bgThread.start()
        assertTrue("background probe did not start", probeStarted.await(1, java.util.concurrent.TimeUnit.SECONDS))

        // While background probe is blocked holding lock for ~150ms, Main-thread get() MUST return
        // immediately (< 50ms) without blocking on lock!
        onMain.set(true)
        val startNs = System.nanoTime()
        val mainValue = cache.get()
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        assertEquals("nominal", mainValue)
        assertTrue("Main-thread read blocked on slow background probe (${elapsedMs}ms)", elapsedMs < 50L)

        // Let background probe finish and verify Main-thread read sees fresh cached value lock-free
        releaseProbe.countDown()
        bgThread.join(1_000L)
        assertEquals("moderate", cache.get())
    }

    @Test
    fun `atomic CAS publication prevents mid-probe invalidate from resurrecting a stale snapshot`() {
        val probeEntered = java.util.concurrent.CountDownLatch(1)
        val releaseFirstProbe = java.util.concurrent.CountDownLatch(1)
        val probeCalls = AtomicInteger(0)
        var clockMs = 1_000L

        val cache = ThermalProbeCache(
            ttlMs = 2_500L,
            fallbackStatus = "nominal",
            nowMs = { clockMs },
            isMainThread = { false },
            probe = {
                val n = probeCalls.incrementAndGet()
                if (n == 1) {
                    probeEntered.countDown()
                    releaseFirstProbe.await(2, java.util.concurrent.TimeUnit.SECONDS)
                    "stale_fair"
                } else {
                    "fresh_serious"
                }
            },
        )

        var firstResult: String? = null
        val t1 = Thread { firstResult = cache.get() }
        t1.start()
        assertTrue("first probe did not start", probeEntered.await(1, java.util.concurrent.TimeUnit.SECONDS))

        // Invalidate while probe #1 is in flight -> bumps CAS epoch and clears snapshot
        cache.invalidate()
        releaseFirstProbe.countDown()
        t1.join(1_000L)
        assertEquals("stale_fair", firstResult)

        // Because invalidate() bumped epoch before probe #1 published, CAS MUST have rejected
        // publishing "stale_fair"; next get() within TTL MUST probe fresh value ("fresh_serious")!
        clockMs = 1_100L
        assertEquals("fresh_serious", cache.get())
        assertEquals(2, probeCalls.get())
    }
}
