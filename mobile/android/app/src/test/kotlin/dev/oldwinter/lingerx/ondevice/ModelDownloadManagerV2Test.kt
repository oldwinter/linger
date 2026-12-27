package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class ModelDownloadManagerV2Test {

    private data class Req(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val rawTarget: String = path,
    )

    private class LocalHttpFixture(
        private val handler: (Req, OutputStream) -> Unit,
    ) : Closeable {
        private val running = AtomicBoolean(true)
        private val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val port: Int get() = server.localPort

        private val thread = Thread {
            while (running.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { conn ->
                        val reader = BufferedReader(InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))
                        val line0 = reader.readLine() ?: return@use
                        val parts = line0.split(' ')
                        val method = parts.getOrElse(0) { "GET" }
                        val rawTarget = parts.getOrElse(1) { "/" }
                        val path = rawTarget.substringBefore('?')
                        val headers = mutableMapOf<String, String>()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            val idx = line.indexOf(':')
                            if (idx > 0) {
                                headers[line.substring(0, idx).trim().lowercase(Locale.US)] =
                                    line.substring(idx + 1).trim()
                            }
                        }
                        val out = conn.getOutputStream()
                        handler(Req(method, path, headers, rawTarget), out)
                        out.flush()
                    }
                }.apply { isDaemon = true }.start()
            }
        }.apply { isDaemon = true; start() }

        override fun close() {
            running.set(false)
            runCatching { server.close() }
            runCatching { thread.join(300) }
        }
    }

    private fun respond(
        out: OutputStream,
        status: Int,
        body: ByteArray,
        extraHeaders: Map<String, String> = emptyMap(),
    ) {
        val headers = buildString {
            append("HTTP/1.1 $status Status\r\n")
            append("Content-Type: application/octet-stream\r\n")
            append("Content-Length: ${body.size}\r\n")
            extraHeaders.forEach { (k, v) -> append("$k: $v\r\n") }
            append("Connection: close\r\n\r\n")
        }
        out.write(headers.toByteArray(StandardCharsets.US_ASCII))
        out.write(body)
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }

    @Test
    fun `HTTP 416 never bypasses SHA-256 verification and purges corrupted partial file`() = runBlocking {
        val validPayload = ByteArray(8192) { i -> (i % 199).toByte() }
        val corruptPayload = ByteArray(8192) { i -> ((i + 7) % 199).toByte() }
        val expectedHash = sha256(validPayload)

        LocalHttpFixture { _, out ->
            respond(
                out,
                416,
                ByteArray(0),
                extraHeaders = mapOf("Content-Range" to "bytes */${validPayload.size}"),
            )
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-416").toFile()
            try {
                val storage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )
                val spec = OnDeviceModelSpec(
                    id = "spark-416-test",
                    displayName = "Spark 416",
                    family = "Spark",
                    fileName = "spark.gguf",
                    expectedSizeBytes = validPayload.size.toLong(),
                    estimatedRamMb = 1024,
                    defaultContextTokens = 4096,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.FLAGSHIP_RECOMMENDED,
                    engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
                    artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
                    sha256 = expectedHash,
                )

                // Seed a corrupted .part file of the EXACT expected size!
                storage.partialFile(spec).writeBytes(corruptPayload)

                var failedWithChecksum = false
                try {
                    storage.downloadModel(
                        spec = spec,
                        mirror = DownloadMirrorSource.HUGGINGFACE,
                        onProgress = {},
                        urlResolver = { m, _ ->
                            if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/spark.gguf" else ""
                        },
                    )
                } catch (err: IOException) {
                    failedWithChecksum = err.message.orEmpty().contains("SHA-256")
                }
                assertTrue("Corrupted 416 partial must fail SHA-256 check", failedWithChecksum)
                assertFalse("Corrupted partial must be purged", storage.partialFile(spec).exists())
                assertFalse("Corrupted file must not be promoted", storage.isDownloaded(spec))

                // Now seed the VALID .part file of exact size; HTTP 416 verifies SHA-256 and promotes cleanly!
                storage.partialFile(spec).writeBytes(validPayload)
                val finalFile = storage.downloadModel(
                    spec = spec,
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/spark.gguf" else ""
                    },
                )
                assertTrue(finalFile.isFile)
                assertEquals(expectedHash, OnDeviceModelStorage.computeFileSha256(finalFile))
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `ETag change returning HTTP 200 truncates stale partial and restarts cleanly from byte 0`() = runBlocking {
        val oldStale = ByteArray(2048) { 0x5A.toByte() }
        val newPayload = ByteArray(6144) { i -> ((i * 3) % 251).toByte() }
        val newHash = sha256(newPayload)
        var observedIfRange: String? = null

        LocalHttpFixture { req, out ->
            observedIfRange = req.headers["if-range"]
            // Remote ETag changed from "v1" to "v2", so server responds 200 OK with full new file.
            respond(
                out,
                200,
                newPayload,
                extraHeaders = mapOf("ETag" to "\"v2\""),
            )
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-etag").toFile()
            try {
                val storage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )
                val spec = OnDeviceModelSpec(
                    id = "etag-test",
                    displayName = "ETag Model",
                    family = "Test",
                    fileName = "etag.gguf",
                    expectedSizeBytes = newPayload.size.toLong(),
                    estimatedRamMb = 1024,
                    defaultContextTokens = 4096,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.ULTRA_FAST,
                    sha256 = newHash,
                )
                storage.partialFile(spec).writeBytes(oldStale)
                storage.artifactMetaFile(spec, spec.resolvedArtifacts().first()).writeText(
                    """{"etag":"\"v1\"","totalBytes":6144,"mirror":"HUGGINGFACE","updatedAtMs":1}""",
                )

                val file = storage.downloadModel(
                    spec = spec,
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/etag.gguf" else ""
                    },
                )
                assertEquals("\"v1\"", observedIfRange)
                assertEquals(newPayload.size.toLong(), file.length())
                assertEquals(newHash, OnDeviceModelStorage.computeFileSha256(file))
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `three-source failover recovers when ModelScope and HF-Mirror fail and HuggingFace succeeds`() = runBlocking {
        val payload = ByteArray(4096) { i -> (i % 137).toByte() }
        val expectedHash = sha256(payload)
        val attemptedPaths = mutableListOf<String>()

        LocalHttpFixture { req, out ->
            attemptedPaths += req.path
            when (req.path) {
                "/modelscope/file.gguf" -> respond(out, 503, ByteArray(0))
                "/hfmirror/file.gguf" -> respond(out, 404, ByteArray(0))
                "/hf/file.gguf" -> respond(out, 200, payload, extraHeaders = mapOf("ETag" to "\"ok\""))
                else -> respond(out, 404, ByteArray(0))
            }
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-failover").toFile()
            try {
                val storage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )
                val spec = OnDeviceModelSpec(
                    id = "failover-test",
                    displayName = "Failover Model",
                    family = "Test",
                    fileName = "file.gguf",
                    expectedSizeBytes = payload.size.toLong(),
                    estimatedRamMb = 1024,
                    defaultContextTokens = 4096,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.ULTRA_FAST,
                    sha256 = expectedHash,
                )

                val file = storage.downloadModel(
                    spec = spec,
                    mirror = DownloadMirrorSource.MODELSCOPE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        when (m) {
                            DownloadMirrorSource.MODELSCOPE -> "http://127.0.0.1:${server.port}/modelscope/file.gguf"
                            DownloadMirrorSource.HF_MIRROR -> "http://127.0.0.1:${server.port}/hfmirror/file.gguf"
                            DownloadMirrorSource.HUGGINGFACE -> "http://127.0.0.1:${server.port}/hf/file.gguf"
                        }
                    },
                )
                assertEquals(
                    listOf("/modelscope/file.gguf", "/hfmirror/file.gguf", "/hf/file.gguf"),
                    attemptedPaths,
                )
                assertEquals(expectedHash, OnDeviceModelStorage.computeFileSha256(file))
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `multi-file manifest bundle commits atomically only after all artifacts verify`() = runBlocking {
        val weights = ByteArray(4096) { 0x11 }
        val mmproj = ByteArray(2048) { 0x22 }
        val weightsHash = sha256(weights)
        val mmprojHash = sha256(mmproj)
        var failMmproj = true

        LocalHttpFixture { req, out ->
            when (req.path) {
                "/weights.gguf" -> respond(out, 200, weights)
                "/mmproj.gguf" -> {
                    if (failMmproj) respond(out, 500, ByteArray(0)) else respond(out, 200, mmproj)
                }
                else -> respond(out, 404, ByteArray(0))
            }
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-bundle").toFile()
            try {
                val storage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )
                val spec = OnDeviceModelSpec(
                    id = "minicpm-bundle-test",
                    displayName = "MiniCPM Bundle",
                    family = "MiniCPM-V",
                    fileName = "weights.gguf",
                    expectedSizeBytes = (weights.size + mmproj.size).toLong(),
                    estimatedRamMb = 2048,
                    defaultContextTokens = 8192,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.VISION_MULTIMODAL,
                    engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
                    artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
                    supportsVision = true,
                    artifacts = listOf(
                        ModelArtifactSpec(ModelArtifactRole.WEIGHTS, "weights.gguf", weights.size.toLong(), weightsHash),
                        ModelArtifactSpec(ModelArtifactRole.MMPROJ, "mmproj.gguf", mmproj.size.toLong(), mmprojHash),
                    ),
                )

                // First run: weights succeeds, mmproj fails -> bundle MUST NOT be marked downloaded!
                var failed = false
                try {
                    storage.downloadModel(
                        spec = spec,
                        mirror = DownloadMirrorSource.HUGGINGFACE,
                        onProgress = {},
                        urlResolver = { m, art ->
                            if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/${art.fileName}" else ""
                        },
                    )
                } catch (_: IOException) {
                    failed = true
                }
                assertTrue(failed)
                assertFalse(storage.isDownloaded(spec))
                assertEquals(DownloadPhase.PAUSED, storage.currentDownloadState(spec).phase)

                // Second run: mmproj succeeds -> bundle commits atomically and resolves both files!
                failMmproj = false
                storage.downloadModel(
                    spec = spec,
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, art ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/${art.fileName}" else ""
                    },
                )
                assertTrue(storage.isDownloaded(spec))
                val bundle = storage.resolveBundle(spec)
                assertNotNull(bundle)
                assertEquals("weights.gguf", bundle!!.primaryFile.name)
                assertEquals("mmproj.gguf", bundle.mmprojFile?.name)
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `SteadyDownloadTracker keeps progress monotonic and computes finite speed and ETA`() {
        val now = AtomicLong(1_000L)
        val tracker = SteadyDownloadTracker(initialTotalBytes = 10_000L, initialBytes = 1_000L, clockMs = { now.get() })

        now.addAndGet(1_000L)
        val s1 = tracker.update(3_000L)
        assertEquals(3_000L, s1.downloadedBytes)
        assertTrue(s1.bytesPerSecond > 0L)
        assertNotNull(s1.etaSeconds)

        // Simulated reconnect reporting a lower byte offset must NOT regress progress.
        now.addAndGet(500L)
        val s2 = tracker.update(2_000L)
        assertEquals(3_000L, s2.downloadedBytes)

        // Explicit restart resets high-water mark cleanly.
        tracker.resetForRestart(10_000L)
        val s3 = tracker.update(500L)
        assertEquals(500L, s3.downloadedBytes)
    }

    @Test
    fun `preflight enforces 2x remaining or 2 GiB headroom, Wi-Fi-only, battery, thermal, and folder import`() {
        val dir = Files.createTempDirectory("linger-preflight").toFile()
        try {
            val lowDiskStorage = OnDeviceModelStorage(
                dir,
                availableStorageProvider = { 1024L * 1024L * 1024L }, // 1 GiB free (< 2 GiB min)
                enforceTwoGiBHeadroom = true,
            )
            val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            val diskRes = lowDiskStorage.evaluatePreflight(spark, DeviceHardwareProfile())
            assertFalse(diskRes.allowed)
            assertTrue(diskRes.blockReason.orEmpty().contains("storage"))

            val plentyStorage = OnDeviceModelStorage(
                dir,
                availableStorageProvider = { 50L * 1024L * 1024L * 1024L },
                enforceTwoGiBHeadroom = true,
            )
            val wifiBlocked = plentyStorage.evaluatePreflight(
                spec = spark,
                hardware = DeviceHardwareProfile(),
                policy = DownloadPreflightPolicy(wifiOnly = true),
                isMeteredNetwork = true,
            )
            assertFalse(wifiBlocked.allowed)

            val batteryBlocked = plentyStorage.evaluatePreflight(
                spec = spark,
                hardware = DeviceHardwareProfile(batteryPercent = 10, charging = false),
                policy = DownloadPreflightPolicy(pauseOnLowBattery = true),
            )
            assertFalse(batteryBlocked.allowed)

            val thermalBlocked = plentyStorage.evaluatePreflight(
                spec = spark,
                hardware = DeviceHardwareProfile(thermalStatus = "critical"),
                policy = DownloadPreflightPolicy(pauseOnThermalThrottling = true),
            )
            assertFalse(thermalBlocked.allowed)

            // Multi-file GGUF folder import classifies primary + shard + mmproj cleanly.
            val bundleFolder = File(dir, "my-vlm-bundle").apply { mkdirs() }
            File(bundleFolder, "model-00001-of-00002.gguf").writeBytes(ByteArray(1024))
            File(bundleFolder, "model-00002-of-00002.gguf").writeBytes(ByteArray(1024))
            File(bundleFolder, "mmproj-f16.gguf").writeBytes(ByteArray(512))

            val imported = plentyStorage.importBundleFromLocalDir("My VLM Bundle", bundleFolder)
            assertEquals(OnDeviceEngineFamily.LINGER_FAST_GGML, imported.engineFamily)
            assertEquals(ModelArtifactFormat.GGUF_SHARDED, imported.artifactFormat)
            assertTrue(imported.supportsVision)
            assertEquals(3, imported.artifacts.size)
            assertEquals("model-00001-of-00002.gguf", imported.fileName)
            assertTrue("Local SAF-imported bundle stays usable without remote SHA-256", plentyStorage.isDownloaded(imported))
            assertNotNull("Local SAF-imported bundle resolves cleanly", plentyStorage.resolveBundle(imported))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `tampered existing final file is intercepted and purged by downloadModel and resolveBundle`() = runBlocking {
        val validPayload = ByteArray(4096) { i -> (i % 173).toByte() }
        val tamperedPayload = validPayload.copyOf().also { it[0] = (it[0].toInt() xor 0xFF).toByte() }
        val expectedHash = sha256(validPayload)

        LocalHttpFixture { _, out ->
            respond(out, 200, validPayload, extraHeaders = mapOf("ETag" to "\"v1\""))
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-tamper").toFile()
            try {
                val storage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )
                val spec = OnDeviceModelSpec(
                    id = "tamper-test",
                    displayName = "Tamper Test",
                    family = "Test",
                    fileName = "tamper.gguf",
                    expectedSizeBytes = validPayload.size.toLong(),
                    estimatedRamMb = 1024,
                    defaultContextTokens = 4096,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.ULTRA_FAST,
                    sha256 = expectedHash,
                )

                val downloaded = storage.downloadModel(
                    spec = spec,
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/tamper.gguf" else ""
                    },
                )
                assertTrue(storage.isDownloaded(spec))
                assertNotNull(storage.resolveBundle(spec))

                // Tamper with final file bytes while leaving the verified .sha256 marker untouched.
                downloaded.writeBytes(tamperedPayload)

                // downloadModel cache-hit path MUST recompute SHA-256, intercept tamper, and delete file + marker.
                var caughtDownloadTamper = false
                try {
                    storage.downloadModel(
                        spec = spec,
                        mirror = DownloadMirrorSource.HUGGINGFACE,
                        onProgress = {},
                        urlResolver = { m, _ ->
                            if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/tamper.gguf" else ""
                        },
                    )
                } catch (err: IOException) {
                    caughtDownloadTamper = err.message.orEmpty().contains("SHA-256")
                }
                assertTrue("Tampered existing final file must be intercepted on downloadModel", caughtDownloadTamper)
                assertFalse("Tampered final file must be deleted", downloaded.exists())
                assertFalse("Verified marker must be purged", storage.artifactVerifiedMarkerFile(spec, spec.resolvedArtifacts().first()).exists())
                assertFalse("isDownloaded must become false after purge", storage.isDownloaded(spec))

                // Re-download cleanly, tamper again, and verify resolveBundle also catches and purges it.
                val fresh = storage.downloadModel(
                    spec = spec,
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/tamper.gguf" else ""
                    },
                )
                assertTrue(storage.isDownloaded(spec))
                fresh.writeBytes(tamperedPayload)

                assertNull("resolveBundle must refuse tampered final file", storage.resolveBundle(spec))
                assertFalse("resolveBundle must delete tampered final file", fresh.exists())
                assertFalse("isDownloaded must become false after resolveBundle purge", storage.isDownloaded(spec))
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `missing or invalid sha256 fails closed across fresh download, HTTP 416, and pre-existing file paths`() = runBlocking {
        val payload = ByteArray(4096) { i -> (i % 109).toByte() }
        var return416 = false

        LocalHttpFixture { _, out ->
            if (return416) {
                respond(out, 416, ByteArray(0), extraHeaders = mapOf("Content-Range" to "bytes */${payload.size}"))
            } else {
                respond(out, 200, payload)
            }
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-missing-sha").toFile()
            try {
                val storage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )
                val invalidHashes = listOf("", "   ", "deadbeef", "g".repeat(64))

                for ((idx, badHash) in invalidHashes.withIndex()) {
                    val spec = OnDeviceModelSpec(
                        id = "invalid-sha-$idx",
                        displayName = "Invalid SHA $idx",
                        family = "Test",
                        fileName = "model_$idx.gguf",
                        expectedSizeBytes = payload.size.toLong(),
                        estimatedRamMb = 1024,
                        defaultContextTokens = 4096,
                        quantization = "Q4_K_M",
                        tier = ModelTierBadge.ULTRA_FAST,
                        sha256 = badHash,
                    )

                    // 1. Fresh download fails closed.
                    return416 = false
                    val freshErr = runCatching {
                        storage.downloadModel(
                            spec = spec,
                            mirror = DownloadMirrorSource.HUGGINGFACE,
                            onProgress = {},
                            urlResolver = { m, _ ->
                                if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/m.gguf" else ""
                            },
                        )
                    }.exceptionOrNull()
                    assertTrue("Fresh download with sha='$badHash' must fail closed", freshErr is IOException)
                    assertFalse(storage.isDownloaded(spec))

                    // 2. HTTP 416 with exact-size partial file fails closed and never promotes.
                    return416 = true
                    storage.partialFile(spec).writeBytes(payload)
                    val err416 = runCatching {
                        storage.downloadModel(
                            spec = spec,
                            mirror = DownloadMirrorSource.HUGGINGFACE,
                            onProgress = {},
                            urlResolver = { m, _ ->
                                if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/m.gguf" else ""
                            },
                        )
                    }.exceptionOrNull()
                    assertTrue("HTTP 416 with sha='$badHash' must fail closed", err416 is IOException)
                    assertFalse(storage.modelFile(spec).exists())
                    assertFalse(storage.isDownloaded(spec))
                    storage.partialFile(spec).delete()

                    // 3. Pre-existing on-disk file without valid expected SHA-256 is rejected.
                    storage.modelFile(spec).writeBytes(payload)
                    assertFalse("Unverified pre-existing file must not pass isDownloaded", storage.isDownloaded(spec))
                    assertNull("Unverified pre-existing file must not resolve", storage.resolveBundle(spec))
                    val reuseErr = runCatching {
                        storage.downloadModel(
                            spec = spec,
                            mirror = DownloadMirrorSource.HUGGINGFACE,
                            onProgress = {},
                            urlResolver = { m, _ ->
                                if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/m.gguf" else ""
                            },
                        )
                    }.exceptionOrNull()
                    assertTrue("Cache reuse with sha='$badHash' must fail closed", reuseErr is IOException)
                    storage.modelFile(spec).delete()
                }

                // 4. Legacy size:<len> bundle marker is never trusted.
                val validSha = sha256(payload)
                val multiSpec = OnDeviceModelSpec(
                    id = "legacy-size-marker",
                    displayName = "Legacy Size Marker",
                    family = "Test",
                    fileName = "w.gguf",
                    expectedSizeBytes = payload.size.toLong() * 2,
                    estimatedRamMb = 1024,
                    defaultContextTokens = 4096,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.VISION_MULTIMODAL,
                    artifacts = listOf(
                        ModelArtifactSpec(ModelArtifactRole.WEIGHTS, "w.gguf", payload.size.toLong(), validSha),
                        ModelArtifactSpec(ModelArtifactRole.MMPROJ, "m.gguf", payload.size.toLong(), validSha),
                    ),
                )
                storage.bundleDir(multiSpec).mkdirs()
                storage.artifactFile(multiSpec, multiSpec.artifacts[0]).writeBytes(payload)
                storage.artifactFile(multiSpec, multiSpec.artifacts[1]).writeBytes(payload)
                File(storage.bundleDir(multiSpec), ".bundle-complete.json").writeText(
                    """{"modelId":"legacy-size-marker","artifacts":{"w.gguf":"size:${payload.size}","m.gguf":"size:${payload.size}"},"committedAtMs":1}""",
                )
                assertFalse("Legacy size:<len> marker must be rejected", storage.isDownloaded(multiSpec))
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `OnDeviceController routes startDownload and cancelDownload exclusively to ForegroundService dispatcher`() = runBlocking {
        val root = Files.createTempDirectory("linger-ctrl-dl").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        ModelDownloadServiceBus.clearStateForTesting()
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(
                File(root, "models"),
                availableStorageProvider = { 50L * 1024L * 1024L * 1024L },
                enforceTwoGiBHeadroom = true,
            )
            val started = CopyOnWriteArrayList<Pair<String, DownloadMirrorSource>>()
            val cancelled = CopyOnWriteArrayList<String>()
            val dispatcher = object : ModelDownloadDispatcher {
                override fun startDownload(modelId: String, mirror: DownloadMirrorSource) {
                    started += modelId to mirror
                }

                override fun cancelDownload(modelId: String) {
                    cancelled += modelId
                }
            }
            val fakeEngine = object : OnDeviceInferenceEngine {
                override val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.AUTO
                override val loadedModelId: String? = null
                override val loadedModelName: String? = null
                override val activeBackendLabel: String = ""
                override suspend fun loadModel(
                    spec: OnDeviceModelSpec,
                    modelFile: File,
                    accelerator: AcceleratorPreference,
                    maxContextTokens: Int,
                    cpuThreads: Int,
                ): EngineLoadResult = error("unused")

                override suspend fun generateChatTurn(
                    sessionId: String,
                    historyBeforePrompt: List<LocalChatMessage>,
                    userPrompt: String,
                    systemInstruction: String,
                    enableThinking: Boolean,
                    enableLocalTools: Boolean,
                    callbacks: GenerationChunkCallbacks,
                ): LocalInferenceMetrics = error("unused")

                override suspend fun generateStatelessCompletion(
                    messages: List<Pair<String, String>>,
                    temperature: Double?,
                    maxTokens: Int?,
                    onDelta: (String) -> Unit,
                ): LocalInferenceMetrics = error("unused")

                override fun cancelActiveGeneration() = Unit
                override fun resetConversation(sessionId: String?) = Unit
                override suspend fun unload() = Unit
                override fun handleTrimMemory(level: Int) = Unit
                override fun close() = Unit
            }

            val toasts = CopyOnWriteArrayList<Pair<String, Boolean>>()
            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = { DeviceHardwareProfile(batteryPercent = 90, charging = true) },
                desktopNotesProvider = { emptyList() },
                engineOverride = fakeEngine,
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = dispatcher,
                isMeteredNetworkProvider = { false },
                onShowToast = { msg, err -> toasts += msg to err },
                token = OnDeviceControllerInternalToken,
            )

            controller.setDownloadMirror(DownloadMirrorSource.MODELSCOPE)
            controller.startDownload("spark-x2.6-4b-q4km")

            assertEquals(listOf("spark-x2.6-4b-q4km" to DownloadMirrorSource.MODELSCOPE), started.toList())
            assertEquals(DownloadPhase.DOWNLOADING, controller.state.value.downloads["spark-x2.6-4b-q4km"]?.phase)
            // Duplicate startDownload while active must be ignored.
            controller.startDownload("spark-x2.6-4b-q4km")
            assertEquals(1, started.size)

            // Progress broadcast from ForegroundService drives OnDeviceUiState reactively.
            ModelDownloadServiceBus.emit(
                ModelDownloadProgress(
                    modelId = "spark-x2.6-4b-q4km",
                    phase = DownloadPhase.DOWNLOADING,
                    downloadedBytes = 1024L,
                    totalBytes = 4096L,
                    bytesPerSecond = 512L,
                    activeMirror = DownloadMirrorSource.MODELSCOPE,
                ),
            )
            assertEquals(1024L, controller.state.value.downloads["spark-x2.6-4b-q4km"]?.downloadedBytes)

            // Cancel routes to ForegroundService cancel dispatcher and exits DOWNLOADING state.
            controller.cancelDownload("spark-x2.6-4b-q4km")
            assertEquals(listOf("spark-x2.6-4b-q4km"), cancelled.toList())
            assertEquals(DownloadPhase.NOT_DOWNLOADED, controller.state.value.downloads["spark-x2.6-4b-q4km"]?.phase)

            // AndroidModelDownloadDispatcher wires ACTION_START to foregroundStarter and ACTION_CANCEL to workCanceller + serviceStarter.
            val builtCommands = CopyOnWriteArrayList<ModelDownloadCommand>()
            val fgStarts = AtomicInteger(0)
            val svcStarts = AtomicInteger(0)
            val workCancels = CopyOnWriteArrayList<String>()
            val androidDispatcher = AndroidModelDownloadDispatcher(
                foregroundStarter = { cmd ->
                    fgStarts.incrementAndGet()
                    builtCommands += cmd
                },
                serviceStarter = { cmd ->
                    svcStarts.incrementAndGet()
                    builtCommands += cmd
                },
                workCanceller = { id -> workCancels += id },
            )
            androidDispatcher.startDownload("spark-x2.6-4b-q4km", DownloadMirrorSource.HF_MIRROR)
            androidDispatcher.cancelDownload("spark-x2.6-4b-q4km")
            assertEquals(1, fgStarts.get())
            assertEquals(1, svcStarts.get())
            assertEquals(listOf("spark-x2.6-4b-q4km"), workCancels.toList())
            assertEquals(
                listOf(
                    ModelDownloadCommand(ModelDownloadForegroundService.ACTION_START, "spark-x2.6-4b-q4km", DownloadMirrorSource.HF_MIRROR),
                    ModelDownloadCommand(ModelDownloadForegroundService.ACTION_CANCEL, "spark-x2.6-4b-q4km", null),
                ),
                builtCommands.toList(),
            )

            controller.close()
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `ModelDownloadServiceCoordinator hands off active downloads to WorkManager on Android 15 onTimeout and cancels cleanly`() = runBlocking {
        val root = Files.createTempDirectory("linger-fgs-coord").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        ModelDownloadServiceBus.clearStateForTesting()
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { Long.MAX_VALUE })
            store.saveConfig(store.loadConfig(DeviceHardwareProfile()).copy(wifiOnlyDownloads = true))

            val enqueuedResumes = CopyOnWriteArrayList<Triple<String, DownloadMirrorSource, Boolean>>()
            val cancelledResumes = CopyOnWriteArrayList<String>()
            val idleStops = AtomicInteger(0)
            val startedSignal = CompletableDeferred<Unit>()
            val cancelledSignal = CompletableDeferred<Unit>()

            val coordinator = ModelDownloadServiceCoordinator(
                scope = scope,
                store = store,
                storage = storage,
                hardwareProvider = { DeviceHardwareProfile() },
                isMeteredNetworkProvider = { false },
                enqueueResume = { id, mirror, wifiOnly -> enqueuedResumes += Triple(id, mirror, wifiOnly) },
                cancelResume = { id -> cancelledResumes += id },
                onIdleStop = { idleStops.incrementAndGet() },
                downloadRunner = { spec, mirror, _, _, _, onProgress ->
                    // Persist a .part checkpoint and suspend until timeout or cancel.
                    storage.partialFile(spec).apply {
                        parentFile?.mkdirs()
                        writeBytes(ByteArray(2048) { 0x42 })
                    }
                    onProgress(
                        ModelDownloadProgress(
                            modelId = spec.id,
                            phase = DownloadPhase.DOWNLOADING,
                            downloadedBytes = 2048L,
                            totalBytes = spec.expectedSizeBytes,
                            activeMirror = mirror,
                        ),
                    )
                    startedSignal.complete(Unit)
                    try {
                        while (true) delay(50L)
                    } finally {
                        cancelledSignal.complete(Unit)
                    }
                    @Suppress("UNREACHABLE_CODE")
                    storage.modelFile(spec)
                },
            )

            assertTrue(coordinator.startDownload("spark-x2.6-4b-q4km", DownloadMirrorSource.MODELSCOPE))
            startedSignal.await()
            assertTrue(coordinator.hasActiveDownloads())

            // Simulate Android 15+ dataSync FGS timeout: active job cancels, .part stays on disk, WorkManager enqueued, service stops.
            coordinator.handleTimeout()
            cancelledSignal.await()
            assertFalse(coordinator.hasActiveDownloads())
            assertEquals(1, idleStops.get())
            assertEquals(
                listOf(Triple("spark-x2.6-4b-q4km", DownloadMirrorSource.MODELSCOPE, true)),
                enqueuedResumes.toList(),
            )
            val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            assertTrue("Timeout must preserve .part checkpoint on disk", storage.partialFile(spark).isFile)

            // Explicit user cancel cancels WorkManager resume work and emits PAUSED state.
            coordinator.cancelDownload("spark-x2.6-4b-q4km")
            assertEquals(listOf("spark-x2.6-4b-q4km"), cancelledResumes.toList())
            assertEquals(DownloadPhase.PAUSED, ModelDownloadServiceBus.current("spark-x2.6-4b-q4km")?.phase)

            coordinator.destroy()
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `SAF directory bundle persists across LocalChatStore restart, resolves for load, deletes cleanly, and rejects unsafe paths`() {
        val root = Files.createTempDirectory("linger-saf-restart").toFile()
        try {
            val modelsRoot = File(root, "models")
            val storage1 = OnDeviceModelStorage(modelsRoot, availableStorageProvider = { Long.MAX_VALUE })
            val store1 = LocalChatStore(root)

            // Simulate SAF tree import staging under <root>/models/imported/bundle_vlm.
            val bundleFolder = File(storage1.importedModelsDir(), "bundle_vlm_1").apply { mkdirs() }
            File(bundleFolder, "model-00001-of-00002.gguf").writeBytes(ByteArray(1024) { 1 })
            File(bundleFolder, "model-00002-of-00002.gguf").writeBytes(ByteArray(1024) { 2 })
            File(bundleFolder, "mmproj-f16.gguf").writeBytes(ByteArray(512) { 3 })

            val singleFile = File(storage1.importedModelsDir(), "single.gguf").apply {
                parentFile?.mkdirs()
                writeBytes(ByteArray(1024) { 4 })
            }
            val singleSpec = OnDeviceModelSpec(
                id = "imported_single",
                displayName = "Single GGUF",
                family = "Local GGUF",
                fileName = singleFile.name,
                expectedSizeBytes = singleFile.length(),
                estimatedRamMb = 1024,
                defaultContextTokens = 8192,
                quantization = "GGUF",
                tier = ModelTierBadge.IMPORTED,
                isImported = true,
                localPathOverride = singleFile.absolutePath,
                engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
                artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
            )

            // Unsafe directory outside app-private imported root must be filtered out on reload.
            val outsideDir = File(root, "outside_bundle").apply { mkdirs() }
            File(outsideDir, "evil.gguf").writeBytes(ByteArray(1024) { 5 })
            val outsideSpec = storage1.importBundleFromLocalDir("Outside Evil", outsideDir)

            // Sibling directory sharing prefix ("imported_evil") must not bypass root containment.
            val siblingPrefixDir = File(modelsRoot, "imported_evil").apply { mkdirs() }
            File(siblingPrefixDir, "evil.gguf").writeBytes(ByteArray(1024) { 6 })
            val siblingSpec = storage1.importBundleFromLocalDir("Sibling Prefix", siblingPrefixDir)

            // Empty directory inside imported root without valid GGUF must be filtered out.
            val emptyDir = File(storage1.importedModelsDir(), "bundle_empty").apply { mkdirs() }
            File(emptyDir, "readme.txt").writeText("not a gguf")
            val emptyDirSpec = singleSpec.copy(
                id = "imported_empty_dir",
                localPathOverride = emptyDir.absolutePath,
            )

            // Imported root itself must not be accepted as a bundle directory.
            val rootDirSpec = singleSpec.copy(
                id = "imported_root_itself",
                localPathOverride = storage1.importedModelsDir().absolutePath,
            )

            val importedBundle = storage1.importBundleFromLocalDir("My VLM Bundle", bundleFolder)
            store1.saveImportedModels(listOf(importedBundle, singleSpec, outsideSpec, siblingSpec, emptyDirSpec, rootDirSpec))

            // Re-instantiate LocalChatStore and OnDeviceModelStorage to simulate process restart.
            val store2 = LocalChatStore(root)
            val storage2 = OnDeviceModelStorage(modelsRoot, availableStorageProvider = { Long.MAX_VALUE })
            val reloaded = store2.loadImportedModels()
            assertEquals(setOf(importedBundle.id, singleSpec.id), reloaded.map { it.id }.toSet())

            val reloadedBundle = reloaded.first { it.id == importedBundle.id }
            assertTrue("Reloaded directory bundle must be downloaded", storage2.isDownloaded(reloadedBundle))
            val resolved = storage2.resolveBundle(reloadedBundle)
            assertNotNull("Reloaded directory bundle must resolve for load", resolved)
            assertEquals("model-00001-of-00002.gguf", resolved!!.primaryFile.name)
            assertEquals(listOf("model-00002-of-00002.gguf"), resolved.shardFiles.map { it.name })
            assertEquals("mmproj-f16.gguf", resolved.mmprojFile?.name)

            // Deleting the reloaded directory bundle removes all files and its folder cleanly.
            assertTrue(storage2.deleteModel(reloadedBundle))
            assertFalse("Deleted bundle directory must not remain orphaned", bundleFolder.exists())
            assertFalse(storage2.isDownloaded(reloadedBundle))
            assertNull(storage2.resolveBundle(reloadedBundle))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun `validateDownloadUrl rejects plaintext HTTP prefix bypasses, userInfo tricks, and non-loopback HTTP`() {
        // Valid HTTPS URLs pass regardless of allowLoopbackHttpForTest.
        assertEquals(
            "huggingface.co",
            OnDeviceModelStorage.validateDownloadUrl("https://huggingface.co/org/model.gguf", allowLoopbackHttpForTest = false).host,
        )
        assertEquals(
            "HUGGINGFACE.CO",
            OnDeviceModelStorage.validateDownloadUrl("HTTPS://HUGGINGFACE.CO/org/model.gguf?download=true", allowLoopbackHttpForTest = false).host,
        )

        // Exact loopback 127.0.0.1 HTTP is allowed ONLY when allowLoopbackHttpForTest is enabled.
        val loopbackBlocked = runCatching {
            OnDeviceModelStorage.validateDownloadUrl("http://127.0.0.1:8080/model.gguf", allowLoopbackHttpForTest = false)
        }.exceptionOrNull()
        assertTrue("Production default must reject http://127.0.0.1", loopbackBlocked is IOException)
        assertEquals(
            "127.0.0.1",
            OnDeviceModelStorage.validateDownloadUrl("http://127.0.0.1:8080/model.gguf", allowLoopbackHttpForTest = true).host,
        )

        // Prefix bypasses, userInfo confusion, other loopback aliases, and non-HTTPS schemes MUST fail closed.
        val rejectedUrls = listOf(
            "",
            "   ",
            "http://127.0.0.1.invalid/model.gguf",
            "http://127.0.0.1.attacker.com/model.gguf",
            "http://127.0.0.1@evil.invalid/model.gguf",
            "http://127.0.0.1:pass@evil.invalid/model.gguf",
            "https://user@huggingface.co/model.gguf",
            "https://user:pass@huggingface.co/model.gguf",
            "https://@huggingface.co/model.gguf",
            "http://localhost:8080/model.gguf",
            "http://[::1]:8080/model.gguf",
            "http://127.0.0.2/model.gguf",
            "http://127.0.0.1\\@evil.invalid/model.gguf",
            "ftp://huggingface.co/model.gguf",
            "file:///etc/passwd",
            "https:///missing-host.gguf",
            "https://huggingface.co/model.gguf\r\nX-Test: 1",
        )
        for (badUrl in rejectedUrls) {
            for (allowLoopback in listOf(false, true)) {
                val err = runCatching {
                    OnDeviceModelStorage.validateDownloadUrl(badUrl, allowLoopbackHttpForTest = allowLoopback)
                }.exceptionOrNull()
                assertTrue(
                    "URL '$badUrl' (allowLoopback=$allowLoopback) must be rejected with IOException, got $err",
                    err is IOException,
                )
            }
        }
    }

    @Test
    fun `downloadModel enforces strict URL validation on initial URLs and every redirect hop without network dials`() = runBlocking {
        val payload = ByteArray(2048) { i -> (i % 151).toByte() }
        val expectedHash = sha256(payload)
        val requestCount = AtomicInteger(0)

        LocalHttpFixture { req, out ->
            requestCount.incrementAndGet()
            when (req.path) {
                "/redirect-prefix-bypass" -> respond(
                    out,
                    302,
                    ByteArray(0),
                    extraHeaders = mapOf("Location" to "http://127.0.0.1.invalid/evil.gguf"),
                )
                "/redirect-userinfo-bypass" -> respond(
                    out,
                    302,
                    ByteArray(0),
                    extraHeaders = mapOf("Location" to "http://127.0.0.1@evil.invalid/evil.gguf"),
                )
                "/redirect-https-userinfo" -> respond(
                    out,
                    302,
                    ByteArray(0),
                    extraHeaders = mapOf("Location" to "https://user:pass@evil.invalid/evil.gguf"),
                )
                "/redirect-relative" -> respond(
                    out,
                    302,
                    ByteArray(0),
                    extraHeaders = mapOf("Location" to "/real-model.gguf"),
                )
                "/redirect-loop" -> respond(
                    out,
                    302,
                    ByteArray(0),
                    extraHeaders = mapOf("Location" to "/redirect-loop"),
                )
                "/real-model.gguf" -> respond(out, 200, payload, extraHeaders = mapOf("ETag" to "\"ok\""))
                else -> respond(out, 404, ByteArray(0))
            }
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-url-guard").toFile()
            try {
                fun makeSpec(id: String) = OnDeviceModelSpec(
                    id = id,
                    displayName = "URL Guard $id",
                    family = "Test",
                    fileName = "$id.gguf",
                    expectedSizeBytes = payload.size.toLong(),
                    estimatedRamMb = 1024,
                    defaultContextTokens = 4096,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.ULTRA_FAST,
                    sha256 = expectedHash,
                )

                // 1. Default production storage refuses http://127.0.0.1 before opening any socket.
                val prodStorage = OnDeviceModelStorage(dir, availableStorageProvider = { Long.MAX_VALUE })
                val prodErr = runCatching {
                    prodStorage.downloadModel(
                        spec = makeSpec("prod-http"),
                        mirror = DownloadMirrorSource.HUGGINGFACE,
                        onProgress = {},
                        urlResolver = { m, _ ->
                            if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/real-model.gguf" else ""
                        },
                    )
                }.exceptionOrNull()
                assertTrue("Production storage must refuse plaintext loopback HTTP", prodErr is IOException)
                assertEquals("Refused initial URL must open zero connections", 0, requestCount.get())

                val testStorage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )

                // 2. Initial URL prefix bypass and userInfo bypass fail immediately without hitting network.
                for (badInitial in listOf("http://127.0.0.1.invalid/m.gguf", "http://127.0.0.1@evil.invalid/m.gguf")) {
                    val err = runCatching {
                        testStorage.downloadModel(
                            spec = makeSpec("bad-init-${badInitial.hashCode()}"),
                            mirror = DownloadMirrorSource.HUGGINGFACE,
                            onProgress = {},
                            urlResolver = { m, _ -> if (m == DownloadMirrorSource.HUGGINGFACE) badInitial else "" },
                        )
                    }.exceptionOrNull()
                    assertTrue("Initial URL '$badInitial' must fail closed", err is IOException)
                }

                // 3. 302 redirects to http://127.0.0.1.invalid, http://127.0.0.1@evil.invalid, and https://user:pass@... fail closed.
                for (path in listOf("/redirect-prefix-bypass", "/redirect-userinfo-bypass", "/redirect-https-userinfo")) {
                    val err = runCatching {
                        testStorage.downloadModel(
                            spec = makeSpec("redir-${path.hashCode()}"),
                            mirror = DownloadMirrorSource.HUGGINGFACE,
                            onProgress = {},
                            urlResolver = { m, _ ->
                                if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}$path" else ""
                            },
                        )
                    }.exceptionOrNull()
                    assertTrue("Redirect $path must throw IOException, got $err", err is IOException)
                    assertTrue(
                        "Redirect $path error must mention refusing insecure redirect, got ${err?.message}",
                        err?.message.orEmpty().contains("Refusing insecure redirect"),
                    )
                }

                // 4. Relative redirect within exact 127.0.0.1 loopback succeeds and verifies SHA-256.
                val okFile = testStorage.downloadModel(
                    spec = makeSpec("redir-relative-ok"),
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/redirect-relative" else ""
                    },
                )
                assertEquals(expectedHash, OnDeviceModelStorage.computeFileSha256(okFile))

                // 5. Redirect loop hits hop limit cleanly.
                val loopErr = runCatching {
                    testStorage.downloadModel(
                        spec = makeSpec("redir-loop"),
                        mirror = DownloadMirrorSource.HUGGINGFACE,
                        onProgress = {},
                        urlResolver = { m, _ ->
                            if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/redirect-loop" else ""
                        },
                    )
                }.exceptionOrNull()
                assertTrue("Redirect loop must throw IOException", loopErr is IOException)
                assertTrue(loopErr?.message.orEmpty().contains("Too many redirects"))
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `validateDownloadUrl rejects private, link-local, ULA, metadata, and IPv4-mapped numeric IPs on HTTPS while allowing public IPs`() {
        // Public HTTPS IPv4 and IPv6 literals MUST pass.
        assertEquals(
            "93.184.216.34",
            OnDeviceModelStorage.validateDownloadUrl("https://93.184.216.34/model.gguf", allowLoopbackHttpForTest = false).host,
        )
        assertEquals(
            "[2606:2800:220:1::1]",
            OnDeviceModelStorage.validateDownloadUrl("https://[2606:2800:220:1::1]/model.gguf", allowLoopbackHttpForTest = false).host,
        )
        assertEquals(
            "[2606:2800:220:1:248:1893:25c8:1946]",
            OnDeviceModelStorage.validateDownloadUrl(
                "https://[2606:2800:220:1:248:1893:25c8:1946]/model.gguf",
                allowLoopbackHttpForTest = false,
            ).host,
        )

        // Private, loopback, CGNAT, link-local/metadata, multicast, reserved, ULA, and embedded private IPv6 literals MUST fail closed.
        val blockedHttpsUrls = listOf(
            "https://10.0.0.1/model.gguf",
            "https://172.16.0.5/model.gguf",
            "https://192.168.1.10/model.gguf",
            "https://169.254.169.254/latest/meta-data",
            "https://100.64.0.1/model.gguf",
            "https://0.0.0.1/model.gguf",
            "https://0.0.0.0/model.gguf",
            "https://127.0.0.1/model.gguf",
            "https://224.0.0.1/model.gguf",
            "https://240.0.0.1/model.gguf",
            "https://0x7f000001/model.gguf",
            "https://2130706433/model.gguf",
            "https://0177.0.0.1/model.gguf",
            "https://[fc00::1]/model.gguf",
            "https://[fd00::1]/model.gguf",
            "https://[fd12:3456::1]/model.gguf",
            "https://[fe80::1]/model.gguf",
            "https://[fe80::1%25eth0]/model.gguf",
            "https://[fec0::1]/model.gguf",
            "https://[ff02::1]/model.gguf",
            "https://[::]/model.gguf",
            "https://[::1]/model.gguf",
            "https://[::ffff:192.168.1.1]/model.gguf",
            "https://[::ffff:10.0.0.1]/model.gguf",
            "https://[::ffff:169.254.169.254]/model.gguf",
            "https://[::ffff:0a00:0001]/model.gguf",
            "https://[::10.0.0.1]/model.gguf",
            "https://[64:ff9b::10.0.0.1]/model.gguf",
            "https://localhost/model.gguf",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://127.0.0.1.invalid/model.gguf",
            "https://127.0.0.1.invalid./model.gguf",
            "https://foo.invalid/model.gguf",
            "https://invalid/model.gguf",
        )
        for (badUrl in blockedHttpsUrls) {
            for (allowLoopback in listOf(false, true)) {
                val err = runCatching {
                    OnDeviceModelStorage.validateDownloadUrl(badUrl, allowLoopbackHttpForTest = allowLoopback)
                }.exceptionOrNull()
                assertTrue(
                    "Blocked HTTPS URL '$badUrl' (allowLoopback=$allowLoopback) must throw IOException, got $err",
                    err is IOException,
                )
            }
        }
    }

    @Test
    fun `downloadModel rejects 302 redirects to private HTTPS IPv4 and IPv6 literals and preserves filename on query-only relative redirects`() = runBlocking {
        val payload = ByteArray(2048) { i -> ((i * 7) % 251).toByte() }
        val expectedHash = sha256(payload)
        val observedTargets = CopyOnWriteArrayList<String>()

        val privateRedirectTargets = mapOf(
            "/redir-v4-10" to "https://10.0.0.1/secret.gguf",
            "/redir-v4-172" to "https://172.16.0.5/secret.gguf",
            "/redir-v4-192" to "https://192.168.1.10/secret.gguf",
            "/redir-v4-imds" to "https://169.254.169.254/latest/meta-data",
            "/redir-v4-cgnat" to "https://100.64.0.1/secret.gguf",
            "/redir-v4-zero" to "https://0.0.0.1/secret.gguf",
            "/redir-v6-fc00" to "https://[fc00::1]/secret.gguf",
            "/redir-v6-fd00" to "https://[fd00::1]/secret.gguf",
            "/redir-v6-fe80" to "https://[fe80::1]/secret.gguf",
            "/redir-v6-unspec" to "https://[::]/secret.gguf",
            "/redir-v6-v4mapped" to "https://[::ffff:192.168.1.1]/secret.gguf",
            "/redir-https-invalid" to "https://127.0.0.1.invalid/model.gguf",
            "/redir-https-invalid-dot" to "https://127.0.0.1.invalid./model.gguf",
            "/redir-https-foo-invalid" to "https://foo.invalid/model.gguf",
        )

        LocalHttpFixture { req, out ->
            observedTargets.add(req.rawTarget)
            val privateLoc = privateRedirectTargets[req.path]
            when {
                privateLoc != null -> respond(
                    out,
                    302,
                    ByteArray(0),
                    extraHeaders = mapOf("Location" to privateLoc),
                )
                req.rawTarget == "/models/model.gguf" -> respond(
                    out,
                    302,
                    ByteArray(0),
                    extraHeaders = mapOf("Location" to "?download=1"),
                )
                req.rawTarget == "/models/model.gguf?download=1" -> respond(
                    out,
                    200,
                    payload,
                    extraHeaders = mapOf("ETag" to "\"q-ok\""),
                )
                else -> respond(out, 404, ByteArray(0))
            }
        }.use { server ->
            val dir = Files.createTempDirectory("linger-dl-private-and-query-redir").toFile()
            try {
                fun makeSpec(id: String) = OnDeviceModelSpec(
                    id = id,
                    displayName = "Guard $id",
                    family = "Test",
                    fileName = "$id.gguf",
                    expectedSizeBytes = payload.size.toLong(),
                    estimatedRamMb = 1024,
                    defaultContextTokens = 4096,
                    quantization = "Q4_K_M",
                    tier = ModelTierBadge.ULTRA_FAST,
                    sha256 = expectedHash,
                )

                val storage = OnDeviceModelStorage(
                    dir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )

                // Initial reserved .invalid HTTPS URLs MUST fail closed before dialing.
                for (badInitialHttps in listOf(
                    "https://127.0.0.1.invalid/model.gguf",
                    "https://127.0.0.1.invalid./model.gguf",
                )) {
                    val err = runCatching {
                        storage.downloadModel(
                            spec = makeSpec("init-invalid-${badInitialHttps.hashCode()}"),
                            mirror = DownloadMirrorSource.HUGGINGFACE,
                            onProgress = {},
                            urlResolver = { m, _ ->
                                if (m == DownloadMirrorSource.HUGGINGFACE) badInitialHttps else ""
                            },
                        )
                    }.exceptionOrNull()
                    assertTrue("Initial HTTPS URL '$badInitialHttps' must throw IOException, got $err", err is IOException)
                }

                // Every 302 redirect to a private/ULA/link-local/metadata numeric HTTPS IP or reserved .invalid host MUST fail closed.
                for (path in privateRedirectTargets.keys) {
                    val err = runCatching {
                        storage.downloadModel(
                            spec = makeSpec("priv-${path.hashCode()}"),
                            mirror = DownloadMirrorSource.HUGGINGFACE,
                            onProgress = {},
                            urlResolver = { m, _ ->
                                if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}$path" else ""
                            },
                        )
                    }.exceptionOrNull()
                    assertTrue("Redirect $path must throw IOException, got $err", err is IOException)
                    assertTrue(
                        "Redirect $path error must mention refusing insecure redirect, got ${err?.message}",
                        err?.message.orEmpty().contains("Refusing insecure redirect"),
                    )
                }

                // Query-only relative redirect (?download=1) MUST preserve /models/model.gguf (not /models/?download=1).
                observedTargets.clear()
                val okFile = storage.downloadModel(
                    spec = makeSpec("query-redir-ok"),
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) {
                            "http://127.0.0.1:${server.port}/models/model.gguf"
                        } else {
                            ""
                        }
                    },
                )
                assertEquals(expectedHash, OnDeviceModelStorage.computeFileSha256(okFile))
                assertEquals(
                    listOf("/models/model.gguf", "/models/model.gguf?download=1"),
                    observedTargets.toList(),
                )
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun `resolveRedirectUri follows RFC 3986 section 5_2_2 for query-only, fragment-only, and path relative redirects`() {
        val base = URI("https://cdn.example.com/models/model.gguf")
        assertEquals(
            "https://cdn.example.com/models/model.gguf?download=1",
            OnDeviceModelStorage.resolveRedirectUri(base, "?download=1").toASCIIString(),
        )

        val baseWithQuery = URI("https://cdn.example.com/models/model.gguf?old=1&sig=abc#top")
        assertEquals(
            "https://cdn.example.com/models/model.gguf?download=1",
            OnDeviceModelStorage.resolveRedirectUri(baseWithQuery, "?download=1").toASCIIString(),
        )
        assertEquals(
            "https://cdn.example.com/models/model.gguf?old=1&sig=abc#part2",
            OnDeviceModelStorage.resolveRedirectUri(baseWithQuery, "#part2").toASCIIString(),
        )

        val encodedBase = URI("https://cdn.example.com:8443/models/my%20model.gguf?old=1")
        assertEquals(
            "https://cdn.example.com:8443/models/my%20model.gguf?download=1&token=a%2Fb",
            OnDeviceModelStorage.resolveRedirectUri(encodedBase, "?download=1&token=a%2Fb").toASCIIString(),
        )

        // Regular relative and absolute path redirects continue to resolve cleanly.
        assertEquals(
            "https://cdn.example.com/v2/model.gguf",
            OnDeviceModelStorage.resolveRedirectUri(base, "../v2/model.gguf").toASCIIString(),
        )
        assertEquals(
            "https://cdn.example.com/alt/model.gguf?download=1",
            OnDeviceModelStorage.resolveRedirectUri(base, "/alt/model.gguf?download=1").toASCIIString(),
        )
    }
}
