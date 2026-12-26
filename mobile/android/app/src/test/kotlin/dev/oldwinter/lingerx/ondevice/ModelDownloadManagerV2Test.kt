package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class ModelDownloadManagerV2Test {

    private data class Req(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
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
                        val path = parts.getOrElse(1) { "/" }.substringBefore('?')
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
                        handler(Req(method, path, headers), out)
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
                val storage = OnDeviceModelStorage(dir, availableStorageProvider = { Long.MAX_VALUE })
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
                val storage = OnDeviceModelStorage(dir, availableStorageProvider = { Long.MAX_VALUE })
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
                val storage = OnDeviceModelStorage(dir, availableStorageProvider = { Long.MAX_VALUE })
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
                val storage = OnDeviceModelStorage(dir, availableStorageProvider = { Long.MAX_VALUE })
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
        } finally {
            dir.deleteRecursively()
        }
    }
}
