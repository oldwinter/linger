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
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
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
    fun `resolveEndpoints builds version-pinned GitHub URLs and enforces HTTPS`() {
        val ep = VoicePackCatalog.resolveEndpoints(
            repo = "oldwinter/linger",
            versionName = "0.5.1",
            abi = "arm64-v8a",
        )
        assertEquals("github.com", ep.sourceHost)
        assertEquals(
            "https://github.com/oldwinter/linger/releases/download/v0.5.1/voice-pack-manifest-arm64-v8a.json",
            ep.manifestUrl,
        )
        assertEquals(
            "https://github.com/oldwinter/linger/releases/download/v0.5.1/SHA256SUMS.txt",
            ep.checksumsUrl,
        )
        assertEquals(
            "https://github.com/oldwinter/linger/releases/download/v0.5.1/lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk",
            ep.assetUrl("lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk"),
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
        val serverThread = thread(isDaemon = true, name = "voice-pack-test-http") {
            while (running.get()) {
                val sock = try {
                    server.accept()
                } catch (_: Exception) {
                    break
                }
                sock.use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                    val reqLine = reader.readLine().orEmpty()
                    while (true) {
                        val hdr = reader.readLine()
                        if (hdr.isNullOrEmpty()) break
                    }
                    val path = reqLine.split(" ").getOrNull(1).orEmpty()
                    val out = s.getOutputStream()
                    when (path) {
                        "/voice-pack.apk" -> {
                            out.write(
                                (
                                    "HTTP/1.1 200 OK\r\n" +
                                        "Content-Length: ${payload.size}\r\n" +
                                        "Connection: close\r\n\r\n"
                                    ).toByteArray(Charsets.US_ASCII),
                            )
                            out.write(payload)
                        }

                        "/missing.json" -> {
                            out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
                        }

                        "/bad-redirect" -> {
                            out.write(
                                (
                                    "HTTP/1.1 302 Found\r\n" +
                                        "Location: http://evil.example.com/voice-pack.apk\r\n" +
                                        "Content-Length: 0\r\n" +
                                        "Connection: close\r\n\r\n"
                                    ).toByteArray(Charsets.US_ASCII),
                            )
                        }

                        else -> {
                            out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
                        }
                    }
                    out.flush()
                }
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
}
