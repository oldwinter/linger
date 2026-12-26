package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.Closeable
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean

class NativePackManagerTest {

    private val validSha = "0c0ba94ec9b2b3bdd3ee74eadc608bcaf49583253c55c10db08e738b7a087a02"
    private val validCert = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    private val wrongCert = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    private fun sampleInferManifest(
        splitName: String = INFER_PACK_BASE_SPLIT_NAME,
        pkg: String = "dev.oldwinter.lingerx.mobile",
        versionCode: Long = 1000100L,
        abi: String = "arm64-v8a",
        minApi: Int = 29,
        pageAlign: Int = 16384,
        certSha: String = validCert,
        apkSha: String = validSha,
        apkSize: Long = 14_000_000L,
        apkFilename: String = "lingerx-android-infer-pack-base-arm64-v8a-v0.1.0.apk",
    ): NativePackManifestDto = NativePackManifestDto(
        schemaVersion = 1,
        splitName = splitName,
        packageName = pkg,
        versionName = "0.1.0",
        versionCode = versionCode,
        abi = abi,
        minAndroidApi = minApi,
        engineVersion = "0.1.0",
        upstreamArchiveSha256 = validSha,
        apkFilename = apkFilename,
        apkSizeBytes = apkSize,
        apkSha256 = apkSha,
        certSha256 = certSha,
        minPageAlignBytes = pageAlign,
        libraries = listOf(
            NativePackLibraryEntryDto("liblinger_infer.so", 10_000_000L, validSha),
            NativePackLibraryEntryDto("liblinger_infer_jni.so", 200_000L, validSha),
        ),
    )

    @Test
    fun `validates infer_pack_base_arm64 manifest and enforces API 29, 16KB page align, cert, and SHA256SUMS`() {
        val spec = NativePackSpec.INFER_PACK_BASE_ARM64
        val manifest = sampleInferManifest()
        val sums = "$validSha  ${manifest.apkFilename}\n"

        val validated = NativePackCatalog.validateManifest(
            spec = spec,
            manifest = manifest,
            expectedPackageName = "dev.oldwinter.lingerx.mobile",
            expectedVersionCode = 1000100L,
            expectedAbi = "arm64-v8a",
            deviceSdkInt = 29,
            installedCertSha256 = validCert,
            checksumsContent = sums,
        )
        assertEquals(INFER_PACK_BASE_SPLIT_NAME, validated.splitName)
        assertEquals(29, validated.minAndroidApi)

        // API 28 device must be rejected cleanly with UNSUPPORTED_ANDROID_API.
        val apiErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = manifest,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 28,
                installedCertSha256 = validCert,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.UNSUPPORTED_ANDROID_API, apiErr?.code)

        // Certificate mismatch must fail closed with SIGNATURE_MISMATCH.
        val certErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = sampleInferManifest(certSha = wrongCert),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 35,
                installedCertSha256 = validCert,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.SIGNATURE_MISMATCH, certErr?.code)

        // 4 KB page alignment must be rejected.
        val alignErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = sampleInferManifest(pageAlign = 4096),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 35,
                installedCertSha256 = validCert,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.MANIFEST_INVALID, alignErr?.code)

        // Conflicting SHA256SUMS.txt entry must fail closed with CHECKSUM_MISMATCH.
        val badSums = "$wrongCert  ${manifest.apkFilename}\n"
        val sumsErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = manifest,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 35,
                installedCertSha256 = validCert,
                checksumsContent = badSums,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.CHECKSUM_MISMATCH, sumsErr?.code)
    }

    @Test
    fun `verifySplitArchiveIdentity enforces package, versionCode, and signing certificate match`() {
        // Matching identity succeeds.
        NativePackCatalog.verifySplitArchiveIdentity(
            archivePackageName = "dev.oldwinter.lingerx.mobile",
            archiveVersionCode = 1000100L,
            archiveCertDigests = setOf(validCert),
            expectedPackageName = "dev.oldwinter.lingerx.mobile",
            expectedVersionCode = 1000100L,
            installedCertDigests = setOf(validCert),
        )

        val mismatch = runCatching {
            NativePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = "dev.oldwinter.lingerx.mobile",
                archiveVersionCode = 1000100L,
                archiveCertDigests = setOf(wrongCert),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                installedCertDigests = setOf(validCert),
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.SIGNATURE_MISMATCH, mismatch?.code)

        val missingCerts = runCatching {
            NativePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = "dev.oldwinter.lingerx.mobile",
                archiveVersionCode = 1000100L,
                archiveCertDigests = emptySet(),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                installedCertDigests = setOf(validCert),
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.SIGNATURE_MISMATCH, missingCerts?.code)
    }

    @Test
    fun `NativePackDownloader verifies APK SHA-256 over loopback HTTP and rejects tampered bytes`() {
        val apkBytes = "FAKE-SPLIT-APK-PAYLOAD-FOR-SHA-VERIFY".toByteArray(StandardCharsets.UTF_8)
        val apkSha = VoicePackCatalog.sha256Hex(apkBytes)
        val manifestJson = """
            {
              "schema_version": 1,
              "split_name": "infer_pack_base_arm64",
              "package_name": "dev.oldwinter.lingerx.mobile",
              "version_name": "0.1.0",
              "version_code": 1000100,
              "abi": "arm64-v8a",
              "min_android_api": 29,
              "engine_version": "0.1.0",
              "apk_filename": "infer-pack.apk",
              "apk_size_bytes": ${apkBytes.size},
              "apk_sha256": "$apkSha",
              "cert_sha256": "$validCert",
              "min_page_align_bytes": 16384
            }
        """.trimIndent()

        var tamperApk = false
        val running = AtomicBoolean(true)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val t = Thread {
            while (running.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                sock.use { conn ->
                    val reader = BufferedReader(InputStreamReader(conn.getInputStream()))
                    val path = reader.readLine()?.split(' ')?.getOrElse(1) { "/" } ?: "/"
                    while (true) {
                        val l = reader.readLine() ?: break
                        if (l.isEmpty()) break
                    }
                    val out: OutputStream = conn.getOutputStream()
                    val body = when (path) {
                        "/infer-pack-base-manifest-arm64-v8a.json" -> manifestJson.toByteArray()
                        "/SHA256SUMS.txt" -> "$apkSha  infer-pack.apk\n".toByteArray()
                        "/infer-pack.apk" -> if (tamperApk) "TAMPERED".toByteArray() else apkBytes
                        else -> ByteArray(0)
                    }
                    val code = if (body.isEmpty()) 404 else 200
                    out.write("HTTP/1.1 $code OK\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray())
                    out.write(body)
                    out.flush()
                }
            }
        }.apply { isDaemon = true; start() }

        val tempDir = Files.createTempDirectory("linger-native-pack").toFile()
        try {
            val baseUrl = "http://127.0.0.1:${server.localPort}"
            val endpoints = NativePackCatalog.resolveEndpointCandidates(
                spec = NativePackSpec.INFER_PACK_BASE_ARM64,
                repo = "oldwinter/linger",
                versionName = "0.1.0",
                abi = "arm64-v8a",
                customBaseUrl = baseUrl,
                allowLoopbackHttp = true,
            )
            val fetched = NativePackDownloader.fetchManifestWithFailover(
                spec = NativePackSpec.INFER_PACK_BASE_ARM64,
                endpoints = endpoints,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 34,
                installedCertSha256 = validCert,
            )
            assertEquals("infer-pack.apk", fetched.manifest.apkFilename)

            val sources = NativePackCatalog.resolveApkDownloadSources(
                winningEndpoint = fetched.endpoint,
                manifest = fetched.manifest,
                allEndpoints = endpoints,
                allowLoopbackHttp = true,
            )
            val dst = File(tempDir, "infer-pack.apk")
            val dl = NativePackDownloader.downloadVerifiedFileWithFailover(
                sources = sources,
                destFile = dst,
                expectedSha256 = fetched.manifest.apkSha256,
                expectedSizeBytes = fetched.manifest.apkSizeBytes,
            )
            assertEquals(apkSha, dl.sha256)
            assertTrue(dst.isFile)

            // Tampered APK bytes must fail closed with CHECKSUM_MISMATCH and leave no corrupt file.
            tamperApk = true
            val tamperedDst = File(tempDir, "tampered.apk")
            val tamperErr = runCatching {
                NativePackDownloader.downloadVerifiedFileWithFailover(
                    sources = sources,
                    destFile = tamperedDst,
                    expectedSha256 = fetched.manifest.apkSha256,
                    expectedSizeBytes = fetched.manifest.apkSizeBytes,
                )
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.CHECKSUM_MISMATCH, tamperErr?.code)
            assertFalse(tamperedDst.exists())
        } finally {
            running.set(false)
            runCatching { server.close() }
            runCatching { t.join(300) }
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `Phase 2 Hexagon pack slot is cleanly reserved without blocking Phase 1`() {
        val hex = NativePackSpec.INFER_PACK_HEXAGON_ARM64
        assertEquals(INFER_PACK_HEXAGON_SPLIT_NAME, hex.splitName)
        assertFalse(hex.availableInCurrentPhase)
        assertEquals(31, hex.minAndroidApi)
        assertEquals(NativePackPhase.COMING_SOON, NativePackUiState.initial(hex).phase)
    }
}
