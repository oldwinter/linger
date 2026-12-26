package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.file.Files
import java.util.Collections
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class VoicePackManagerTest {

    private fun validManifest(
        sha256: String = "a".repeat(64),
        certSha256: String = "b".repeat(64),
    ): VoicePackManifestDto = VoicePackManifestDto(
        schemaVersion = 1,
        splitName = VOICE_PACK_SPLIT_NAME,
        packageName = "dev.oldwinter.lingerx.mobile",
        versionName = "0.5.1",
        versionCode = 1_000_501L,
        abi = "arm64-v8a",
        apkFilename = "lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk",
        apkSizeBytes = 6_713_936L,
        apkSha256 = sha256,
        certSha256 = certSha256,
        minPageAlignBytes = 16_384,
        libraries = listOf(
            VoicePackLibraryEntryDto("liblkjingle_peerconnection_so.so", 12_269_984L, "1".repeat(64)),
            VoicePackLibraryEntryDto("liblivekit_ffi.so", 1_593_568L, "2".repeat(64)),
            VoicePackLibraryEntryDto("libjnidispatch.so", 165_992L, "3".repeat(64)),
        ),
    )

    @Test
    fun `selectSupportedAbi chooses arm64-v8a or x86_64 and rejects unsupported ABIs`() {
        assertEquals("arm64-v8a", VoicePackCatalog.selectSupportedAbi(listOf("arm64-v8a", "armeabi-v7a")))
        assertEquals("x86_64", VoicePackCatalog.selectSupportedAbi(listOf("x86_64", "x86")))
        assertNull(VoicePackCatalog.selectSupportedAbi(listOf("armeabi-v7a", "x86")))
        assertNull(VoicePackCatalog.selectSupportedAbi(emptyList()))
    }

    @Test
    fun `resolveEndpoints builds version-pinned packs-vX_Y_Z primary URLs with vX_Y_Z fallback and enforces HTTPS`() {
        val ep = VoicePackCatalog.resolveEndpoints(
            repo = "oldwinter/linger",
            versionName = "0.5.1",
            abi = "arm64-v8a",
        )
        assertEquals("github.com", ep.sourceHost)
        assertEquals(
            "https://github.com/oldwinter/linger/releases/download/packs-v0.5.1/voice-pack-manifest-arm64-v8a.json",
            ep.manifestUrl,
        )
        assertEquals(
            "https://github.com/oldwinter/linger/releases/download/packs-v0.5.1/SHA256SUMS.txt",
            ep.checksumsUrl,
        )
        assertEquals(
            "https://github.com/oldwinter/linger/releases/download/packs-v0.5.1/lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk",
            ep.assetUrl("lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk"),
        )

        val candidates = VoicePackCatalog.resolveEndpointCandidates(
            repo = "oldwinter/linger",
            versionName = "0.5.1",
            abi = "arm64-v8a",
            includeBuiltInMirrors = false,
        )
        assertEquals(
            listOf(
                "https://github.com/oldwinter/linger/releases/download/packs-v0.5.1/voice-pack-manifest-arm64-v8a.json",
                "https://github.com/oldwinter/linger/releases/download/v0.5.1/voice-pack-manifest-arm64-v8a.json",
            ),
            candidates.map { it.manifestUrl },
        )

        // Custom remote HTTP URL must be rejected even if allowLoopbackHttp is true.
        try {
            VoicePackCatalog.resolveEndpoints(
                repo = "oldwinter/linger",
                versionName = "0.5.1",
                abi = "arm64-v8a",
                customBaseUrl = "http://mirror.example.com/releases",
                allowLoopbackHttp = true,
            )
            fail("Expected INSECURE_URL for non-loopback HTTP mirror")
        } catch (err: VoicePackException) {
            assertEquals(VoicePackErrorCode.INSECURE_URL, err.code)
        }

        // Credentials embedded in URL must be rejected.
        try {
            VoicePackCatalog.validateUrl("https://user:pass@github.com/oldwinter/linger")
            fail("Expected INSECURE_URL for URL with embedded credentials")
        } catch (err: VoicePackException) {
            assertEquals(VoicePackErrorCode.INSECURE_URL, err.code)
        }
    }

    @Test
    fun `parseSha256Sums matches standard entries and fails closed on traversal or conflicts`() {
        val hashA = "a".repeat(64)
        val hashB = "b".repeat(64)
        val sums = """
            # voice pack release sums
            ${hashA.uppercase()}  lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk
            $hashB *./voice-pack-manifest-arm64-v8a.json
            $hashA  ../traversal.apk
        """.trimIndent()

        assertEquals(hashA, VoicePackCatalog.parseSha256Sums(sums, "lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk"))
        assertEquals(hashB, VoicePackCatalog.parseSha256Sums(sums, "voice-pack-manifest-arm64-v8a.json"))
        assertNull(VoicePackCatalog.parseSha256Sums(sums, "../traversal.apk"))

        val conflicting = """
            $hashA  pack.apk
            $hashB  pack.apk
        """.trimIndent()
        assertNull(VoicePackCatalog.parseSha256Sums(conflicting, "pack.apk"))
    }

    @Test
    fun `validateManifest enforces package, versionCode, ABI, alignment, cert, and SHA256SUMS parity`() {
        val m = validManifest()
        val sums = "${m.apkSha256}  ${m.apkFilename}\n"
        val validated = VoicePackCatalog.validateManifest(
            manifest = m,
            expectedPackageName = "dev.oldwinter.lingerx.mobile",
            expectedVersionCode = 1_000_501L,
            expectedAbi = "arm64-v8a",
            installedCertSha256 = m.certSha256,
            checksumsContent = sums,
        )
        assertEquals(m.apkSha256, validated.apkSha256)

        fun assertRejected(expected: VoicePackErrorCode, block: () -> Unit) {
            try {
                block()
                fail("Expected $expected")
            } catch (err: VoicePackException) {
                assertEquals(expected, err.code)
            }
        }

        assertRejected(VoicePackErrorCode.PACKAGE_MISMATCH) {
            VoicePackCatalog.validateManifest(m, "dev.other.app", 1_000_501L, "arm64-v8a")
        }
        assertRejected(VoicePackErrorCode.VERSION_MISMATCH) {
            VoicePackCatalog.validateManifest(m, "dev.oldwinter.lingerx.mobile", 1_000_502L, "arm64-v8a")
        }
        assertRejected(VoicePackErrorCode.UNSUPPORTED_ABI) {
            VoicePackCatalog.validateManifest(m, "dev.oldwinter.lingerx.mobile", 1_000_501L, "x86_64")
        }
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.validateManifest(
                m,
                "dev.oldwinter.lingerx.mobile",
                1_000_501L,
                "arm64-v8a",
                installedCertSha256 = "c".repeat(64),
            )
        }
        assertRejected(VoicePackErrorCode.CHECKSUM_MISMATCH) {
            VoicePackCatalog.validateManifest(
                m,
                "dev.oldwinter.lingerx.mobile",
                1_000_501L,
                "arm64-v8a",
                checksumsContent = "${"f".repeat(64)}  ${m.apkFilename}\n",
            )
        }
        assertRejected(VoicePackErrorCode.MANIFEST_INVALID) {
            VoicePackCatalog.validateManifest(
                m.copy(apkFilename = "../escape.apk"),
                "dev.oldwinter.lingerx.mobile",
                1_000_501L,
                "arm64-v8a",
            )
        }
        assertRejected(VoicePackErrorCode.MANIFEST_INVALID) {
            VoicePackCatalog.validateManifest(
                m.copy(minPageAlignBytes = 4096),
                "dev.oldwinter.lingerx.mobile",
                1_000_501L,
                "arm64-v8a",
            )
        }
        assertRejected(VoicePackErrorCode.FILE_TOO_LARGE) {
            VoicePackCatalog.validateManifest(
                m.copy(apkSizeBytes = VOICE_PACK_MAX_DOWNLOAD_BYTES + 1L),
                "dev.oldwinter.lingerx.mobile",
                1_000_501L,
                "arm64-v8a",
            )
        }
    }

    @Test
    fun `downloader verifies SHA-256, tracks progress, cleans up on mismatch and cancel, and reports 404`() {
        val payload = ByteArray(192 * 1024) { idx -> ((idx * 31) and 0xff).toByte() }
        val expectedSha = VoicePackCatalog.sha256Hex(payload)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val serverThread = startMockHttpServerWithHeaders(server, running, "voice-pack-test-http") { path ->
            when (path) {
                "/voice-pack.apk" -> Triple("200 OK", emptyList<String>(), payload)
                "/missing.json" -> Triple("404 Not Found", emptyList<String>(), ByteArray(0))
                "/bad-redirect" -> Triple(
                    "302 Found",
                    listOf("Location: http://evil.example.com/voice-pack.apk"),
                    ByteArray(0),
                )

                else -> Triple("404 Not Found", emptyList<String>(), ByteArray(0))
            }
        }
        val tmpDir = Files.createTempDirectory("voice-pack-dl-test").toFile()
        try {
            val base = "http://127.0.0.1:${server.localPort}"

            // 1. Valid download verifies SHA-256 and leaves no .part file.
            val okFile = File(tmpDir, "ok.apk")
            var lastBytes = 0L
            val gotSha = VoicePackDownloader.downloadVerifiedFile(
                url = "$base/voice-pack.apk",
                destFile = okFile,
                expectedSha256 = expectedSha,
                expectedSizeBytes = payload.size.toLong(),
                allowLoopbackHttp = true,
                onProgress = { dl, _ -> lastBytes = dl },
            )
            assertEquals(expectedSha, gotSha)
            assertEquals(payload.size.toLong(), lastBytes)
            assertTrue(okFile.isFile)
            assertEquals(payload.size.toLong(), okFile.length())
            assertFalse(File(tmpDir, "ok.apk.part").exists())

            // 2. Checksum mismatch fails closed and deletes partial file automatically.
            val badFile = File(tmpDir, "corrupt.apk")
            try {
                VoicePackDownloader.downloadVerifiedFile(
                    url = "$base/voice-pack.apk",
                    destFile = badFile,
                    expectedSha256 = "0".repeat(64),
                    expectedSizeBytes = payload.size.toLong(),
                    allowLoopbackHttp = true,
                )
                fail("Expected CHECKSUM_MISMATCH")
            } catch (err: VoicePackException) {
                assertEquals(VoicePackErrorCode.CHECKSUM_MISMATCH, err.code)
            }
            assertFalse(badFile.exists())
            assertFalse(File(tmpDir, "corrupt.apk.part").exists())

            // 3. Cancellation aborts and cleans up .part file.
            val canceledFile = File(tmpDir, "canceled.apk")
            val cancelFlag = AtomicBoolean(true)
            try {
                VoicePackDownloader.downloadVerifiedFile(
                    url = "$base/voice-pack.apk",
                    destFile = canceledFile,
                    expectedSha256 = expectedSha,
                    expectedSizeBytes = payload.size.toLong(),
                    allowLoopbackHttp = true,
                    isCancelled = { cancelFlag.get() },
                )
                fail("Expected InterruptedException on cancel")
            } catch (_: InterruptedException) {
                // expected
            }
            assertFalse(canceledFile.exists())
            assertFalse(File(tmpDir, "canceled.apk.part").exists())

            // 4. Missing remote manifest returns NOT_PUBLISHED.
            try {
                VoicePackDownloader.fetchText("$base/missing.json", allowLoopbackHttp = true)
                fail("Expected NOT_PUBLISHED")
            } catch (err: VoicePackException) {
                assertEquals(VoicePackErrorCode.NOT_PUBLISHED, err.code)
            }

            // 5. Redirect to non-loopback HTTP is rejected.
            try {
                VoicePackDownloader.fetchText("$base/bad-redirect", allowLoopbackHttp = true)
                fail("Expected INSECURE_URL on redirect to remote HTTP")
            } catch (err: VoicePackException) {
                assertEquals(VoicePackErrorCode.INSECURE_URL, err.code)
            }
        } finally {
            running.set(false)
            runCatching { server.close() }
            serverThread.join(1_000L)
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun `pending voice resume respects TTL and rejects stale or empty entries`() {
        val now = 1_700_000_000_000L
        assertTrue(PendingVoiceResume("room_1", now - 10_000L).isFresh(now))
        assertTrue(PendingVoiceResume("room_1", now - VOICE_PACK_RESUME_TTL_MS).isFresh(now))
        assertFalse(PendingVoiceResume("room_1", now - VOICE_PACK_RESUME_TTL_MS - 1L).isFresh(now))
        assertFalse(PendingVoiceResume("room_1", now + 1000L).isFresh(now))
        assertFalse(PendingVoiceResume("   ", now - 1000L).isFresh(now))
    }

    @Test
    fun `LiveKitVoiceMediaController fails cleanly with VOICE_PACK_MISSING when native pack is absent and allows demo`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = LiveKitVoiceMediaController(
            appContext = null,
            scope = scope,
            hasMicPermission = { true },
            isVoicePackReady = { false },
        )

        // Real LiveKit session without voice pack transitions to ERROR(VOICE_PACK_MISSING), never throws.
        controller.connect(
            VoicePreparedSessionDto(
                allowed = true,
                sessionId = "vs_missing_1",
                roomId = "room_1",
                purpose = "chat_live",
                endpoint = "wss://livekit.example.com",
                token = "jwt_tok",
                demo = false,
            ),
        )
        assertEquals(VoiceSessionPhase.ERROR, controller.state.value.phase)
        assertEquals("VOICE_PACK_MISSING", controller.state.value.errorCode)
        assertFalse(controller.state.value.connected)

        // Demo preview continues working with zero LiveKit native dependency.
        controller.connect(
            VoicePreparedSessionDto(
                allowed = true,
                sessionId = "vs_demo_1",
                roomId = "room_demo",
                purpose = "live",
                demo = true,
            ),
        )
        assertEquals(VoiceSessionPhase.CONNECTED, controller.state.value.phase)
        assertTrue(controller.state.value.connected)
        assertTrue(controller.state.value.isDemo)
        assertNotNull(controller.state.value.sessionId)
        controller.disconnect()
    }

    @Test
    fun `resolveEndpointCandidates honors BuildConfig override priority and orders mirrors by region`() {
        // 1. GLOBAL region keeps github.com first and appends built-in HTTPS fallback mirrors.
        val globalCandidates = VoicePackCatalog.resolveEndpointCandidates(
            repo = "oldwinter/linger",
            versionName = "0.6.0",
            abi = "arm64-v8a",
            mirrorBaseUrls = listOf("https://cdn.npmmirror.com/linger/releases/{tag}"),
            region = VoicePackMirrorRegion.GLOBAL,
        )
        assertEquals("github.com", globalCandidates.first().sourceHost)
        assertEquals(
            "https://github.com/oldwinter/linger/releases/download/packs-v0.6.0/voice-pack-manifest-arm64-v8a.json",
            globalCandidates.first().manifestUrl,
        )
        assertTrue(globalCandidates.any { it.sourceHost == "cdn.npmmirror.com" })
        assertTrue(globalCandidates.any { it.sourceHost == "gh-proxy.com" })
        assertTrue(globalCandidates.any { it.sourceHost == "ghfast.top" })
        assertEquals(
            "https://cdn.npmmirror.com/linger/releases/packs-v0.6.0/voice-pack-manifest-arm64-v8a.json",
            globalCandidates.first { it.sourceHost == "cdn.npmmirror.com" }.manifestUrl,
        )
        assertTrue(
            globalCandidates.any {
                it.manifestUrl == "https://github.com/oldwinter/linger/releases/download/v0.6.0/voice-pack-manifest-arm64-v8a.json"
            },
        )
        assertTrue(
            globalCandidates.any {
                it.manifestUrl == "https://cdn.npmmirror.com/linger/releases/v0.6.0/voice-pack-manifest-arm64-v8a.json"
            },
        )

        // 2. CN region prioritizes mainland China mirrors first while keeping github.com as fallback.
        val cnCandidates = VoicePackCatalog.resolveEndpointCandidates(
            repo = "oldwinter/linger",
            versionName = "0.6.0",
            abi = "arm64-v8a",
            mirrorBaseUrls = listOf("https://cdn.npmmirror.com/linger/releases/{tag}"),
            region = VoicePackMirrorRegion.CN,
        )
        assertEquals("cdn.npmmirror.com", cnCandidates.first().sourceHost)
        assertEquals("github.com", cnCandidates.last().sourceHost)

        // 3. Explicit customBaseUrl (BuildConfig.VOICE_PACK_BASE_URL) always keeps priority 0,
        //    even in CN region, and never leaks requests to built-in public proxies.
        val customCandidates = VoicePackCatalog.resolveEndpointCandidates(
            repo = "oldwinter/linger",
            versionName = "0.6.0",
            abi = "arm64-v8a",
            customBaseUrl = "https://intranet.corp.example/voice-pack/v0.6.0/",
            mirrorBaseUrls = listOf(
                "https://cdn.npmmirror.com/linger/releases/{tag}",
                "http://insecure.example.com/voice-pack",
            ),
            region = VoicePackMirrorRegion.CN,
        )
        assertEquals(listOf("intranet.corp.example", "cdn.npmmirror.com"), customCandidates.map { it.sourceHost })
        assertFalse(customCandidates.any { it.sourceHost == "github.com" })
        assertFalse(customCandidates.any { it.sourceHost == "gh-proxy.com" })
        assertFalse(customCandidates.any { it.sourceHost == "insecure.example.com" })

        // 4. Region detection handles CN locale & timezone vs global.
        assertEquals(VoicePackMirrorRegion.CN, VoicePackCatalog.detectRegion(Locale.CHINA, "UTC"))
        assertEquals(VoicePackMirrorRegion.CN, VoicePackCatalog.detectRegion(Locale.US, "Asia/Shanghai"))
        assertEquals(VoicePackMirrorRegion.GLOBAL, VoicePackCatalog.detectRegion(Locale.US, "America/Los_Angeles"))
    }

    @Test
    fun `validateManifest validates manifest mirrors and resolveApkDownloadSources orders failover chain`() {
        val good = validManifest().copy(
            mirrors = listOf(
                "https://cdn.npmmirror.com/linger/v0.5.1/lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk",
                "https://mirror.global.example/linger/v0.5.1",
            ),
        )
        val validated = VoicePackCatalog.validateManifest(
            manifest = good,
            expectedPackageName = "dev.oldwinter.lingerx.mobile",
            expectedVersionCode = 1_000_501L,
            expectedAbi = "arm64-v8a",
            installedCertSha256 = good.certSha256,
        )
        assertEquals(2, validated.mirrors.size)

        // Insecure HTTP mirror in manifest fails closed.
        try {
            VoicePackCatalog.validateManifest(
                manifest = good.copy(mirrors = listOf("http://evil.example.com/pack.apk")),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1_000_501L,
                expectedAbi = "arm64-v8a",
            )
            fail("Expected INSECURE_URL for non-HTTPS manifest mirror")
        } catch (err: VoicePackException) {
            assertEquals(VoicePackErrorCode.INSECURE_URL, err.code)
        }

        val epPrimary = VoicePackCatalog.resolveEndpoints("oldwinter/linger", "0.5.1", "arm64-v8a")
        val epFallback = VoicePackEndpoints(
            baseUrl = "https://gh-proxy.com/https://github.com/oldwinter/linger/releases/download/v0.5.1",
            sourceHost = "gh-proxy.com",
            manifestUrl = "https://gh-proxy.com/https://github.com/oldwinter/linger/releases/download/v0.5.1/voice-pack-manifest-arm64-v8a.json",
            checksumsUrl = "https://gh-proxy.com/https://github.com/oldwinter/linger/releases/download/v0.5.1/SHA256SUMS.txt",
        )
        val cnSources = VoicePackCatalog.resolveApkDownloadSources(
            winningEndpoint = epPrimary,
            manifest = validated,
            allEndpoints = listOf(epPrimary, epFallback),
            region = VoicePackMirrorRegion.CN,
        )
        assertEquals(
            listOf("github.com", "cdn.npmmirror.com", "mirror.global.example", "gh-proxy.com"),
            cnSources.map { it.sourceHost },
        )
        assertEquals(
            "https://mirror.global.example/linger/v0.5.1/lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk",
            cnSources[2].url,
        )
    }

    private fun startMockHttpServer(
        srv: ServerSocket,
        running: AtomicBoolean,
        name: String,
        handler: (String) -> Pair<String, ByteArray>,
    ): Thread = startMockHttpServerWithHeaders(srv, running, name) { path ->
        val (statusLine, body) = handler(path)
        Triple(statusLine, emptyList(), body)
    }

    private fun startMockHttpServerWithHeaders(
        srv: ServerSocket,
        running: AtomicBoolean,
        name: String,
        handler: (String) -> Triple<String, List<String>, ByteArray>,
    ): Thread {
        val workerIds = AtomicInteger(0)
        val workers = Executors.newCachedThreadPool { runnable ->
            Thread(runnable, "$name-worker-${workerIds.incrementAndGet()}").apply { isDaemon = true }
        }
        val activeSockets = Collections.newSetFromMap(ConcurrentHashMap<Socket, Boolean>())
        return thread(isDaemon = true, name = name) {
            try {
                while (running.get()) {
                    val sock = try {
                        srv.accept()
                    } catch (_: Exception) {
                        break
                    }
                    activeSockets.add(sock)
                    try {
                        workers.execute {
                            try {
                                sock.use { s ->
                                    s.soTimeout = 5_000
                                    val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                                    val reqLine = reader.readLine().orEmpty()
                                    if (reqLine.isEmpty()) return@use
                                    while (true) {
                                        val hdr = reader.readLine()
                                        if (hdr.isNullOrEmpty()) break
                                    }
                                    val path = reqLine.split(" ").getOrNull(1).orEmpty()
                                    val (statusLine, extraHeaders, body) = handler(path)
                                    val out = s.getOutputStream()
                                    val headers = buildString {
                                        append("HTTP/1.1 ").append(statusLine).append("\r\n")
                                        for (header in extraHeaders) {
                                            append(header).append("\r\n")
                                        }
                                        append("Content-Length: ").append(body.size).append("\r\n")
                                        append("Connection: close\r\n\r\n")
                                    }
                                    out.write(headers.toByteArray(Charsets.US_ASCII))
                                    if (body.isNotEmpty()) out.write(body)
                                    out.flush()
                                }
                            } catch (_: IOException) {
                                // Ignore per-connection peer reset/broken pipe so mock servers stay alive.
                            } finally {
                                activeSockets.remove(sock)
                            }
                        }
                    } catch (_: RejectedExecutionException) {
                        activeSockets.remove(sock)
                        runCatching { sock.close() }
                    }
                }
            } finally {
                workers.shutdownNow()
                activeSockets.forEach { runCatching { it.close() } }
                workers.awaitTermination(1_000L, TimeUnit.MILLISECONDS)
            }
        }
    }

    @Test
    fun `multi-mirror failover recovers from failed primary manifest and tampered APK mirror`() {
        val goodPayload = ByteArray(128 * 1024) { idx -> ((idx * 17 + 9) and 0xff).toByte() }
        val tamperedPayload = ByteArray(128 * 1024) { idx -> ((idx * 29 + 3) and 0xff).toByte() }
        val expectedSha = VoicePackCatalog.sha256Hex(goodPayload)
        val apkName = "lingerx-android-voice-pack-arm64-v8a-v0.6.0.apk"
        val certSha = "b".repeat(64)

        val primaryServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val secondaryServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val primaryHits = AtomicInteger(0)
        val secondaryHits = AtomicInteger(0)

        val secondaryBase = "http://127.0.0.1:${secondaryServer.localPort}"
        val manifestJson = """
            {
              "schema_version": 1,
              "split_name": "voice_pack",
              "package_name": "dev.oldwinter.lingerx.mobile",
              "version_name": "0.6.0",
              "version_code": 1000600,
              "abi": "arm64-v8a",
              "apk_filename": "$apkName",
              "apk_size_bytes": ${goodPayload.size},
              "apk_sha256": "$expectedSha",
              "cert_sha256": "$certSha",
              "min_page_align_bytes": 16384,
              "libraries": [],
              "mirrors": ["$secondaryBase/$apkName"]
            }
        """.trimIndent()

        val t1 = startMockHttpServer(primaryServer, running, "voice-pack-failover-primary") { path ->
            primaryHits.incrementAndGet()
            when (path) {
                "/voice-pack-manifest-arm64-v8a.json" -> "503 Service Unavailable" to ByteArray(0)
                "/$apkName" -> "200 OK" to tamperedPayload // corrupt mirror!
                else -> "404 Not Found" to ByteArray(0)
            }
        }
        val t2 = startMockHttpServer(secondaryServer, running, "voice-pack-failover-secondary") { path ->
            secondaryHits.incrementAndGet()
            when (path) {
                "/voice-pack-manifest-arm64-v8a.json" -> "200 OK" to manifestJson.toByteArray(Charsets.UTF_8)
                "/SHA256SUMS.txt" -> "200 OK" to "$expectedSha  $apkName\n".toByteArray(Charsets.UTF_8)
                "/$apkName" -> "200 OK" to goodPayload
                else -> "404 Not Found" to ByteArray(0)
            }
        }

        val tmpDir = Files.createTempDirectory("voice-pack-failover-test").toFile()
        try {
            val primaryBase = "http://127.0.0.1:${primaryServer.localPort}"
            val endpoints = VoicePackCatalog.resolveEndpointCandidates(
                repo = "oldwinter/linger",
                versionName = "0.6.0",
                abi = "arm64-v8a",
                customBaseUrl = primaryBase,
                mirrorBaseUrls = listOf(secondaryBase),
                allowLoopbackHttp = true,
            )
            assertEquals(2, endpoints.size)

            // 1. Primary manifest returns 503 -> fails over cleanly to secondary mirror.
            val fetchRes = VoicePackDownloader.fetchManifestWithFailover(
                endpoints = endpoints,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1_000_600L,
                expectedAbi = "arm64-v8a",
                installedCertSha256 = certSha,
            )
            assertEquals(secondaryBase, fetchRes.endpoint.baseUrl)
            assertEquals(2, fetchRes.attemptedHosts.size)
            assertEquals(expectedSha, fetchRes.manifest.apkSha256)

            // 2. Primary APK mirror serves tampered bytes (SHA-256 mismatch) -> deletes .part
            //    and fails over to secondary mirror which passes strict SHA-256 verification.
            val destFile = File(tmpDir, apkName)
            val dlSources = listOf(
                VoicePackApkSource("$primaryBase/$apkName", "127.0.0.1", allowLoopbackHttp = true),
                VoicePackApkSource("$secondaryBase/$apkName", "127.0.0.1", allowLoopbackHttp = true),
            )
            val dlRes = VoicePackDownloader.downloadVerifiedFileWithFailover(
                sources = dlSources,
                destFile = destFile,
                expectedSha256 = expectedSha,
                expectedSizeBytes = goodPayload.size.toLong(),
            )
            assertEquals(expectedSha, dlRes.sha256)
            assertEquals("$secondaryBase/$apkName", dlRes.url)
            assertEquals(2, dlRes.attemptedHosts.size)
            assertTrue(destFile.isFile)
            assertEquals(goodPayload.size.toLong(), destFile.length())
            assertFalse(File(tmpDir, "$apkName.part").exists())

            // 3. Cancellation immediately halts failover without dialing any mirror.
            val hitsBeforeCancel = primaryHits.get() + secondaryHits.get()
            try {
                VoicePackDownloader.downloadVerifiedFileWithFailover(
                    sources = dlSources,
                    destFile = File(tmpDir, "canceled.apk"),
                    expectedSha256 = expectedSha,
                    expectedSizeBytes = goodPayload.size.toLong(),
                    isCancelled = { true },
                )
                fail("Expected InterruptedException on pre-canceled failover")
            } catch (_: InterruptedException) {
                // expected
            }
            assertEquals(hitsBeforeCancel, primaryHits.get() + secondaryHits.get())
        } finally {
            running.set(false)
            runCatching { primaryServer.close() }
            runCatching { secondaryServer.close() }
            t1.join(1_000L)
            t2.join(1_000L)
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun `header read timeout wraps as NETWORK and triggers manifest and APK mirror failover`() {
        val goodPayload = ByteArray(64 * 1024) { idx -> ((idx * 13 + 7) and 0xff).toByte() }
        val expectedSha = VoicePackCatalog.sha256Hex(goodPayload)
        val apkName = "lingerx-android-voice-pack-arm64-v8a-v0.8.0.apk"
        val certSha = "d".repeat(64)

        val silentPrimaryServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val secondaryServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val primaryHits = AtomicInteger(0)
        val secondaryHits = AtomicInteger(0)
        val silentSockets = Collections.synchronizedList(mutableListOf<Socket>())

        val primaryBase = "http://127.0.0.1:${silentPrimaryServer.localPort}"
        val secondaryBase = "http://127.0.0.1:${secondaryServer.localPort}"
        val manifestJson = """
            {
              "schema_version": 1,
              "split_name": "voice_pack",
              "package_name": "dev.oldwinter.lingerx.mobile",
              "version_name": "0.8.0",
              "version_code": 1000800,
              "abi": "arm64-v8a",
              "apk_filename": "$apkName",
              "apk_size_bytes": ${goodPayload.size},
              "apk_sha256": "$expectedSha",
              "cert_sha256": "$certSha",
              "min_page_align_bytes": 16384,
              "libraries": [],
              "mirrors": ["$secondaryBase/$apkName"]
            }
        """.trimIndent()

        // Primary server accepts TCP connections and intentionally sends no HTTP headers,
        // forcing SocketTimeoutException inside openValidatedConnection (conn.responseCode).
        val silentThread = thread(isDaemon = true, name = "voice-pack-timeout-primary") {
            while (running.get()) {
                val sock = try {
                    silentPrimaryServer.accept()
                } catch (_: Exception) {
                    break
                }
                primaryHits.incrementAndGet()
                silentSockets.add(sock)
            }
        }
        val secondaryThread = startMockHttpServer(secondaryServer, running, "voice-pack-timeout-secondary") { path ->
            secondaryHits.incrementAndGet()
            when (path) {
                "/voice-pack-manifest-arm64-v8a.json" -> "200 OK" to manifestJson.toByteArray(Charsets.UTF_8)
                "/SHA256SUMS.txt" -> "200 OK" to "$expectedSha  $apkName\n".toByteArray(Charsets.UTF_8)
                "/$apkName" -> "200 OK" to goodPayload
                else -> "404 Not Found" to ByteArray(0)
            }
        }

        val tmpDir = Files.createTempDirectory("voice-pack-timeout-failover-test").toFile()
        try {
            // 1. Direct fetchText timeout during response headers wraps into VoicePackException(NETWORK),
            //    never leaking raw SocketTimeoutException.
            try {
                VoicePackDownloader.fetchText(
                    url = "$primaryBase/voice-pack-manifest-arm64-v8a.json",
                    allowLoopbackHttp = true,
                    connectTimeoutMs = 1_000,
                    readTimeoutMs = 300,
                )
                fail("Expected VoicePackException(NETWORK) on primary timeout")
            } catch (err: VoicePackException) {
                assertEquals(VoicePackErrorCode.NETWORK, err.code)
                assertTrue(
                    "Expected SocketTimeoutException cause, got ${err.cause}",
                    err.cause is SocketTimeoutException,
                )
            }

            // 2. Manifest failover catches wrapped timeout from primary and recovers via secondary mirror.
            val endpoints = VoicePackCatalog.resolveEndpointCandidates(
                repo = "oldwinter/linger",
                versionName = "0.8.0",
                abi = "arm64-v8a",
                customBaseUrl = primaryBase,
                mirrorBaseUrls = listOf(secondaryBase),
                allowLoopbackHttp = true,
            )
            val fetchRes = VoicePackDownloader.fetchManifestWithFailover(
                endpoints = endpoints,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1_000_800L,
                expectedAbi = "arm64-v8a",
                installedCertSha256 = certSha,
                connectTimeoutMs = 1_000,
                readTimeoutMs = 400,
            )
            assertEquals(secondaryBase, fetchRes.endpoint.baseUrl)
            assertEquals(2, fetchRes.attemptedHosts.size)
            assertEquals(expectedSha, fetchRes.manifest.apkSha256)

            // 3. APK download failover catches wrapped timeout from primary, leaves no .part file,
            //    and completes verified SHA-256 download from secondary mirror.
            val destFile = File(tmpDir, apkName)
            val dlSources = listOf(
                VoicePackApkSource("$primaryBase/$apkName", "127.0.0.1", allowLoopbackHttp = true),
                VoicePackApkSource("$secondaryBase/$apkName", "127.0.0.1", allowLoopbackHttp = true),
            )
            val dlRes = VoicePackDownloader.downloadVerifiedFileWithFailover(
                sources = dlSources,
                destFile = destFile,
                expectedSha256 = expectedSha,
                expectedSizeBytes = goodPayload.size.toLong(),
                connectTimeoutMs = 1_000,
                readTimeoutMs = 400,
            )
            assertEquals(expectedSha, dlRes.sha256)
            assertEquals("$secondaryBase/$apkName", dlRes.url)
            assertEquals(2, dlRes.attemptedHosts.size)
            assertTrue(destFile.isFile)
            assertEquals(goodPayload.size.toLong(), destFile.length())
            assertFalse(File(tmpDir, "$apkName.part").exists())
            assertTrue("Primary server should have been hit at least 3 times", primaryHits.get() >= 3)
            assertTrue("Secondary server should have served manifest + APK", secondaryHits.get() >= 2)
        } finally {
            running.set(false)
            runCatching { silentPrimaryServer.close() }
            runCatching { secondaryServer.close() }
            synchronized(silentSockets) {
                silentSockets.forEach { s -> runCatching { s.close() } }
                silentSockets.clear()
            }
            silentThread.join(1_000L)
            secondaryThread.join(1_000L)
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun `installStagedVoicePack state machine blocks concurrent re-entrancy and busy phases`() {
        val gate = VoicePackOperationGate()
        val readyToInstallState = VoicePackUiState(
            phase = VoicePackPhase.READY_TO_INSTALL,
            installSource = VoicePackInstallSource.NOT_INSTALLED,
        )

        // 1. Concurrent rapid taps race on installStagedVoicePack -> exactly 1 acquires commit token.
        val threads = 8
        val startLatch = CountDownLatch(1)
        val doneLatch = CountDownLatch(threads)
        val commits = AtomicInteger(0)
        val blocked = AtomicInteger(0)
        val wonToken = java.util.concurrent.atomic.AtomicLong(0L)

        repeat(threads) {
            thread {
                startLatch.await()
                val (action, token) = VoicePackInstallStateMachine.decideStagedInstall(
                    currentState = readyToInstallState,
                    gate = gate,
                    isReady = false,
                    hasValidStagedApk = true,
                    hasInstallPermission = true,
                )
                when (action) {
                    StagedInstallAction.COMMIT_STAGED -> {
                        commits.incrementAndGet()
                        if (token != null) wonToken.set(token)
                    }
                    StagedInstallAction.BLOCKED_BUSY -> blocked.incrementAndGet()
                    else -> fail("Unexpected staged install action: $action")
                }
                doneLatch.countDown()
            }
        }
        startLatch.countDown()
        doneLatch.await()

        assertEquals(1, commits.get())
        assertEquals(threads - 1, blocked.get())
        assertTrue(wonToken.get() > 0L)
        assertTrue(gate.hasActiveOperation())

        // 2. Finishing the coroutine token while phase is still INSTALLING (OS PackageInstaller prompt open)
        //    must STILL block re-entrant calls via isBusy.
        gate.finish(wonToken.get())
        assertFalse(gate.hasActiveOperation())
        val busyPhases = listOf(
            VoicePackPhase.RESOLVING,
            VoicePackPhase.DOWNLOADING,
            VoicePackPhase.VERIFYING,
            VoicePackPhase.INSTALLING,
            VoicePackPhase.REMOVING,
        )
        for (busyPhase in busyPhases) {
            val (action, token) = VoicePackInstallStateMachine.decideStagedInstall(
                currentState = readyToInstallState.copy(phase = busyPhase),
                gate = gate,
                isReady = false,
                hasValidStagedApk = true,
                hasInstallPermission = true,
            )
            assertEquals("Phase $busyPhase must block re-entrancy", StagedInstallAction.BLOCKED_BUSY, action)
            assertNull(token)
        }

        // 3. After returning to READY_TO_INSTALL (e.g., user dismissed prompt), retry succeeds.
        val (retryAction, retryToken) = VoicePackInstallStateMachine.decideStagedInstall(
            currentState = readyToInstallState,
            gate = gate,
            isReady = false,
            hasValidStagedApk = true,
            hasInstallPermission = true,
        )
        assertEquals(StagedInstallAction.COMMIT_STAGED, retryAction)
        assertNotNull(retryToken)
        gate.reset()

        // 4. Non-busy boundary checks: already ready, missing staged file, missing permission.
        assertEquals(
            StagedInstallAction.ALREADY_READY,
            VoicePackInstallStateMachine.decideStagedInstall(
                readyToInstallState, gate, isReady = true, hasValidStagedApk = true, hasInstallPermission = true,
            ).first,
        )
        assertEquals(
            StagedInstallAction.FALLBACK_DOWNLOAD,
            VoicePackInstallStateMachine.decideStagedInstall(
                readyToInstallState, gate, isReady = false, hasValidStagedApk = false, hasInstallPermission = true,
            ).first,
        )
        assertEquals(
            StagedInstallAction.NEED_PERMISSION,
            VoicePackInstallStateMachine.decideStagedInstall(
                readyToInstallState, gate, isReady = false, hasValidStagedApk = true, hasInstallPermission = false,
            ).first,
        )
    }

    @Test
    fun `VoicePackInstallReceiver plan handles Android 10-16 BAL cold restart, cleanup, and error recovery`() {
        // 1. Cold restart on Android 14 (API 34) with fresh pending resume and notifications enabled:
        //    posts BAL-safe high-priority notification instead of relying on blocked startActivity.
        val balSuccess = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_INSTALL,
            status = VoicePackInstallReceiver.STATUS_SUCCESS,
            statusMessage = "",
            hasConfirmIntent = false,
            hasPendingResume = true,
            isPendingResumeFresh = true,
            hasActiveInProcessListener = false,
            sdkInt = 34,
            notificationsEnabled = true,
        )
        assertTrue(balSuccess.promoteStagedToInstalled)
        assertTrue(balSuccess.clearCacheDir)
        assertTrue(balSuccess.clearLastOutcome)
        assertFalse(balSuccess.clearPendingResume)
        assertTrue(balSuccess.postResumeNotification)
        assertFalse(balSuccess.attemptDirectActivityLaunch)
        assertFalse(balSuccess.persistOutcomeForColdStart)

        // 2. Cold restart with expired pending resume cleans up stale resume marker & notification.
        val staleResume = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_INSTALL,
            status = VoicePackInstallReceiver.STATUS_SUCCESS,
            statusMessage = "",
            hasConfirmIntent = false,
            hasPendingResume = true,
            isPendingResumeFresh = false,
            hasActiveInProcessListener = false,
            sdkInt = 35,
            notificationsEnabled = true,
        )
        assertTrue(staleResume.promoteStagedToInstalled)
        assertTrue(staleResume.clearPendingResume)
        assertTrue(staleResume.cancelResumeNotification)
        assertFalse(staleResume.postResumeNotification)
        assertFalse(staleResume.attemptDirectActivityLaunch)

        // 3. Cold restart on Android 9 (API 28, pre-BAL) still allows direct activity launch.
        val preBalSuccess = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_INSTALL,
            status = VoicePackInstallReceiver.STATUS_SUCCESS,
            statusMessage = "",
            hasConfirmIntent = false,
            hasPendingResume = true,
            isPendingResumeFresh = true,
            hasActiveInProcessListener = false,
            sdkInt = 28,
            notificationsEnabled = true,
        )
        assertFalse(preBalSuccess.postResumeNotification)
        assertTrue(preBalSuccess.attemptDirectActivityLaunch)

        // 4. STATUS_PENDING_USER_ACTION with missing confirmIntent fails closed and persists cold outcome.
        val missingConfirm = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_INSTALL,
            status = VoicePackInstallReceiver.STATUS_PENDING_USER_ACTION,
            statusMessage = "",
            hasConfirmIntent = false,
            hasPendingResume = true,
            isPendingResumeFresh = true,
            hasActiveInProcessListener = false,
            sdkInt = 34,
            notificationsEnabled = true,
        )
        assertFalse(missingConfirm.launchConfirmIntent)
        assertTrue(missingConfirm.clearStagedMetadata)
        assertTrue(missingConfirm.clearPendingResume)
        assertTrue(missingConfirm.persistOutcomeForColdStart)
        assertEquals(VoicePackInstallReceiver.STATUS_FAILURE, missingConfirm.effectiveStatus)

        // 5. STATUS_FAILURE_ABORTED on cold restart clears staged metadata & pending resume,
        //    preserves cached APK for instant retry, and persists outcome for cold recovery.
        val aborted = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_INSTALL,
            status = VoicePackInstallReceiver.STATUS_FAILURE_ABORTED,
            statusMessage = "User canceled",
            hasConfirmIntent = false,
            hasPendingResume = true,
            isPendingResumeFresh = true,
            hasActiveInProcessListener = false,
            sdkInt = 34,
            notificationsEnabled = true,
        )
        assertTrue(aborted.clearStagedMetadata)
        assertTrue(aborted.clearPendingResume)
        assertFalse(aborted.clearCacheDir)
        assertTrue(aborted.persistOutcomeForColdStart)

        // 6. STATUS_FAILURE on cold restart clears corrupt cache dir and persists outcome.
        val failed = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_INSTALL,
            status = VoicePackInstallReceiver.STATUS_FAILURE,
            statusMessage = "INSTALL_FAILED_VERIFICATION_FAILURE",
            hasConfirmIntent = false,
            hasPendingResume = true,
            isPendingResumeFresh = true,
            hasActiveInProcessListener = false,
            sdkInt = 34,
            notificationsEnabled = true,
        )
        assertTrue(failed.clearStagedMetadata)
        assertTrue(failed.clearPendingResume)
        assertTrue(failed.clearCacheDir)
        assertTrue(failed.persistOutcomeForColdStart)

        // 7. OP_REMOVE success clears installed + staged + pending + cache + outcome + notification.
        val removed = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_REMOVE,
            status = VoicePackInstallReceiver.STATUS_SUCCESS,
            statusMessage = "",
            hasConfirmIntent = false,
            hasPendingResume = false,
            isPendingResumeFresh = false,
            hasActiveInProcessListener = true,
            sdkInt = 34,
            notificationsEnabled = true,
        )
        assertTrue(removed.clearInstalledMetadata)
        assertTrue(removed.clearStagedMetadata)
        assertTrue(removed.clearPendingResume)
        assertTrue(removed.clearCacheDir)
        assertTrue(removed.clearLastOutcome)
        assertTrue(removed.cancelResumeNotification)

        // 8. PersistedInstallOutcome TTL boundary check.
        val now = 1_700_000_000_000L
        assertTrue(PersistedInstallOutcome(VoicePackInstallReceiver.OP_INSTALL, 1, "err", now - 5_000L).isWithinTtl(now))
        assertFalse(PersistedInstallOutcome(VoicePackInstallReceiver.OP_INSTALL, 1, "err", now - VOICE_PACK_RESUME_TTL_MS - 1L).isWithinTtl(now))
        assertFalse(PersistedInstallOutcome(VoicePackInstallReceiver.OP_INSTALL, 1, "err", 0L).isWithinTtl(now))
    }

    @Test
    fun `fetchManifestWithFailover resolves packs-vX_Y_Z primary and falls back to legacy vX_Y_Z on 404`() {
        val payload = ByteArray(64 * 1024) { idx -> ((idx * 13 + 7) and 0xff).toByte() }
        val expectedSha = VoicePackCatalog.sha256Hex(payload)
        val apkName = "LingerX-0.9.0-android-arm64-voice-pack.apk"
        val certSha = "c".repeat(64)
        val manifestJson = """
            {
              "schema_version": 1,
              "split_name": "voice_pack",
              "package_name": "dev.oldwinter.lingerx.mobile",
              "version_name": "0.9.0",
              "version_code": 1000900,
              "abi": "arm64-v8a",
              "apk_filename": "$apkName",
              "apk_size_bytes": ${payload.size},
              "apk_sha256": "$expectedSha",
              "cert_sha256": "$certSha",
              "min_page_align_bytes": 16384,
              "libraries": []
            }
        """.trimIndent()

        val serveOnPacksTag = AtomicBoolean(true)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val serverThread = startMockHttpServer(server, running, "voice-pack-split-tag") { path ->
            val activePrefix = if (serveOnPacksTag.get()) "/download/packs-v0.9.0" else "/download/v0.9.0"
            when (path) {
                "$activePrefix/voice-pack-manifest-arm64-v8a.json" -> "200 OK" to manifestJson.toByteArray(Charsets.UTF_8)
                "$activePrefix/SHA256SUMS.txt" -> "200 OK" to "$expectedSha  $apkName\n".toByteArray(Charsets.UTF_8)
                "$activePrefix/$apkName" -> "200 OK" to payload
                else -> "404 Not Found" to ByteArray(0)
            }
        }
        val tmpDir = Files.createTempDirectory("voice-pack-split-tag-test").toFile()
        try {
            val base = "http://127.0.0.1:${server.localPort}"
            val endpoints = listOf(
                VoicePackEndpoints(
                    baseUrl = "$base/download/packs-v0.9.0",
                    sourceHost = "127.0.0.1",
                    manifestUrl = "$base/download/packs-v0.9.0/voice-pack-manifest-arm64-v8a.json",
                    checksumsUrl = "$base/download/packs-v0.9.0/SHA256SUMS.txt",
                    allowLoopbackHttp = true,
                ),
                VoicePackEndpoints(
                    baseUrl = "$base/download/v0.9.0",
                    sourceHost = "127.0.0.1",
                    manifestUrl = "$base/download/v0.9.0/voice-pack-manifest-arm64-v8a.json",
                    checksumsUrl = "$base/download/v0.9.0/SHA256SUMS.txt",
                    allowLoopbackHttp = true,
                ),
            )

            // 1. Plan A split tag (`packs-v0.9.0`) resolves immediately on attempt 1.
            val packsFetch = VoicePackDownloader.fetchManifestWithFailover(
                endpoints = endpoints,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1_000_900L,
                expectedAbi = "arm64-v8a",
                installedCertSha256 = certSha,
            )
            assertEquals("$base/download/packs-v0.9.0", packsFetch.endpoint.baseUrl)
            assertEquals(1, packsFetch.attemptedHosts.size)

            // 2. Legacy release where assets live only on `v0.9.0` seamlessly falls back after 404.
            serveOnPacksTag.set(false)
            val legacyFetch = VoicePackDownloader.fetchManifestWithFailover(
                endpoints = endpoints,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1_000_900L,
                expectedAbi = "arm64-v8a",
                installedCertSha256 = certSha,
            )
            assertEquals("$base/download/v0.9.0", legacyFetch.endpoint.baseUrl)
            assertEquals(2, legacyFetch.attemptedHosts.size)

            val apkSources = VoicePackCatalog.resolveApkDownloadSources(
                winningEndpoint = legacyFetch.endpoint,
                manifest = legacyFetch.manifest,
                allEndpoints = endpoints,
                allowLoopbackHttp = true,
            )
            val destApk = File(tmpDir, apkName)
            val dl = VoicePackDownloader.downloadVerifiedFileWithFailover(
                sources = apkSources,
                destFile = destApk,
                expectedSha256 = expectedSha,
                expectedSizeBytes = payload.size.toLong(),
            )
            assertEquals(expectedSha, dl.sha256)
            assertEquals("$base/download/v0.9.0/$apkName", dl.url)
        } finally {
            running.set(false)
            runCatching { server.close() }
            serverThread.join(1_000L)
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun `requireInstalledHostIdentity and verifySplitArchiveIdentity fail closed on missing or mismatched certs`() {
        val certA = "a".repeat(64)
        val certB = "b".repeat(64)
        val pkg = "dev.oldwinter.lingerx.mobile"

        fun assertRejected(expected: VoicePackErrorCode, block: () -> Unit) {
            try {
                block()
                fail("Expected VoicePackException($expected)")
            } catch (err: VoicePackException) {
                assertEquals(expected, err.code)
            }
        }

        // Valid host identity normalizes SHA-256 digests.
        val host = VoicePackCatalog.requireInstalledHostIdentity(1_000_900L, setOf(certA.uppercase()))
        assertEquals(1_000_900L, host.versionCode)
        assertEquals(setOf(certA), host.signingCertDigests)

        // Missing versionCode or empty/malformed host certs fail closed.
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.requireInstalledHostIdentity(null, setOf(certA))
        }
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.requireInstalledHostIdentity(0L, setOf(certA))
        }
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.requireInstalledHostIdentity(1_000_900L, emptySet())
        }
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.requireInstalledHostIdentity(1_000_900L, setOf("not-a-sha256"))
        }

        // Valid split archive matches package, versionCode, and cert.
        VoicePackCatalog.verifySplitArchiveIdentity(
            archivePackageName = pkg,
            archiveVersionCode = 1_000_900L,
            archiveCertDigests = setOf(certA),
            expectedPackageName = pkg,
            expectedVersionCode = 1_000_900L,
            installedCertDigests = setOf(certA),
        )

        // Unsigned split archive (empty archive certs) fails closed.
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_900L,
                archiveCertDigests = emptySet(),
                expectedPackageName = pkg,
                expectedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }

        // Missing installed host certs fail closed.
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_900L,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                expectedVersionCode = 1_000_900L,
                installedCertDigests = emptySet(),
            )
        }

        // Mismatched cert, multi-signer subset, package mismatch, and version mismatch fail closed.
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_900L,
                archiveCertDigests = setOf(certB),
                expectedPackageName = pkg,
                expectedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }
        assertRejected(VoicePackErrorCode.SIGNATURE_MISMATCH) {
            VoicePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_900L,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                expectedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA, certB),
                requireAllSignersMatch = true,
            )
        }
        assertRejected(VoicePackErrorCode.PACKAGE_MISMATCH) {
            VoicePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = "com.example.other",
                archiveVersionCode = 1_000_900L,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                expectedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }
        assertRejected(VoicePackErrorCode.VERSION_MISMATCH) {
            VoicePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                expectedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }
    }

    @Test
    fun `verifyStagedApkDigest detects tampered or missing staged voice pack prior to install`() {
        val tmpDir = Files.createTempDirectory("voice-pack-staged-verify-test").toFile()
        try {
            val payload = ByteArray(16 * 1024) { idx -> ((idx * 17 + 3) and 0xff).toByte() }
            val expectedSha = VoicePackCatalog.sha256Hex(payload)
            val staged = File(tmpDir, "voice-pack.apk").apply { writeBytes(payload) }

            // Intact staged APK passes digest verification.
            VoicePackCatalog.verifyStagedApkDigest(staged, expectedSha)

            // Tampering a single byte in the staged cache file before commit fails closed.
            payload[42] = (payload[42].toInt() xor 0x01).toByte()
            staged.writeBytes(payload)
            try {
                VoicePackCatalog.verifyStagedApkDigest(staged, expectedSha)
                fail("Expected CHECKSUM_MISMATCH for tampered staged APK")
            } catch (err: VoicePackException) {
                assertEquals(VoicePackErrorCode.CHECKSUM_MISMATCH, err.code)
            }

            // Deleted staged file fails closed.
            staged.delete()
            try {
                VoicePackCatalog.verifyStagedApkDigest(staged, expectedSha)
                fail("Expected CHECKSUM_MISMATCH for missing staged APK")
            } catch (err: VoicePackException) {
                assertEquals(VoicePackErrorCode.CHECKSUM_MISMATCH, err.code)
            }
        } finally {
            tmpDir.deleteRecursively()
        }
    }
}
