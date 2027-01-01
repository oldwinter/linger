package dev.oldwinter.lingerx.core

import android.content.pm.PackageInstaller
import dev.oldwinter.lingerx.ondevice.DeviceHardwareProfile
import dev.oldwinter.lingerx.ui.components.OnDeviceUiProjections
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class NativePackManagerTest {

    private val validSha = "9c791807fa4018ce7237871467650d55e2bab86b27d9a7a6c4bf4bca830b0c5a"
    private val validHexSha = "1168cba5690f2b6c63c460210302328e06d3ddc939d7b50f2566978f7436cfd0"
    private val validCert = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    private val wrongCert = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    private fun sampleInferManifest(
        splitName: String = INFER_PACK_BASE_SPLIT_NAME,
        pkg: String = "dev.oldwinter.lingerx.mobile",
        versionCode: Long = 1000100L,
        abi: String = "arm64-v8a",
        minApi: Int = 29,
        engineVersion: String = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
        upstreamArchiveSha: String = INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_SHA256,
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
        engineVersion = engineVersion,
        upstreamArchiveSha256 = upstreamArchiveSha,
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

    private fun synthElf64(ptLoadAlignBytes: Long): ByteArray {
        val total = 64 + 56
        val buf = ByteBuffer.allocate(total).order(ByteOrder.LITTLE_ENDIAN)
        buf.put(0, 0x7f.toByte())
        buf.put(1, 'E'.code.toByte())
        buf.put(2, 'L'.code.toByte())
        buf.put(3, 'F'.code.toByte())
        buf.put(4, 2.toByte()) // ELFCLASS64
        buf.put(5, 1.toByte()) // ELFDATA2LSB
        buf.putLong(32, 64L) // e_phoff
        buf.putShort(54, 56.toShort()) // e_phentsize
        buf.putShort(56, 1.toShort()) // e_phnum
        buf.putInt(64, 1) // PT_LOAD
        buf.putLong(64 + 48, ptLoadAlignBytes) // p_align
        return buf.array()
    }

    private fun writeSplitApkZip(file: File, entries: Map<String, ByteArray>) {
        ZipOutputStream(FileOutputStream(file)).use { zos ->
            for ((name, data) in entries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(data)
                zos.closeEntry()
            }
        }
    }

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

        // 0, negative, and 4 KB page alignments must all be rejected; 16 KB passes.
        for (badAlign in listOf(0, -1, 4096, 20000)) {
            val alignErr = runCatching {
                NativePackCatalog.validateManifest(
                    spec = spec,
                    manifest = sampleInferManifest(pageAlign = badAlign),
                    expectedPackageName = "dev.oldwinter.lingerx.mobile",
                    expectedVersionCode = 1000100L,
                    expectedAbi = "arm64-v8a",
                    deviceSdkInt = 35,
                    installedCertSha256 = validCert,
                )
            }.exceptionOrNull() as? NativePackException
            assertEquals("minPageAlignBytes=$badAlign must fail closed", NativePackErrorCode.MANIFEST_INVALID, alignErr?.code)
        }

        // Omitting min_page_align_bytes in JSON (DTO default = 0) must fail closed.
        val missingAlignManifest = NativePackCatalog.decodeManifest(
            """
            {
              "schema_version": 1,
              "split_name": "infer_pack_base_arm64",
              "package_name": "dev.oldwinter.lingerx.mobile",
              "version_name": "0.1.0",
              "version_code": 1000100,
              "abi": "arm64-v8a",
              "min_android_api": 29,
              "engine_version": "0.3.0",
              "upstream_archive_sha256": "$validSha",
              "apk_filename": "infer-pack.apk",
              "apk_size_bytes": 1024,
              "apk_sha256": "$validSha",
              "cert_sha256": "$validCert"
            }
            """.trimIndent(),
        )
        val omittedAlignErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = missingAlignManifest,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 35,
                installedCertSha256 = validCert,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.MANIFEST_INVALID, omittedAlignErr?.code)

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

        // Dual-empty cert sets MUST fail closed (never allow unsigned APK when host cert lookup failed).
        val dualEmpty = runCatching {
            NativePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = "dev.oldwinter.lingerx.mobile",
                archiveVersionCode = 1000100L,
                archiveCertDigests = emptySet(),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                installedCertDigests = emptySet(),
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.SIGNATURE_MISMATCH, dualEmpty?.code)

        // Empty installedCertDigests even with a signed archive MUST fail closed.
        val missingInstalledCerts = runCatching {
            NativePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = "dev.oldwinter.lingerx.mobile",
                archiveVersionCode = 1000100L,
                archiveCertDigests = setOf(validCert),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                installedCertDigests = emptySet(),
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.SIGNATURE_MISMATCH, missingInstalledCerts?.code)

        // installedInfo lookup failure / missing host cert MUST terminate verification fail-closed.
        val nullHostInfo = runCatching {
            NativePackCatalog.requireInstalledHostIdentity(
                installedVersionCode = null,
                installedCertDigests = setOf(validCert),
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.SIGNATURE_MISMATCH, nullHostInfo?.code)

        val emptyHostCerts = runCatching {
            NativePackCatalog.requireInstalledHostIdentity(
                installedVersionCode = 1000100L,
                installedCertDigests = emptySet(),
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.SIGNATURE_MISMATCH, emptyHostCerts?.code)

        val validHost = NativePackCatalog.requireInstalledHostIdentity(
            installedVersionCode = 1000100L,
            installedCertDigests = setOf(validCert.uppercase()),
        )
        assertEquals(1000100L, validHost.versionCode)
        assertEquals(validCert, validHost.primaryCertSha256)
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
              "engine_version": "0.3.0",
              "upstream_archive_sha256": "$validSha",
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
    fun `infer_pack_base_arm64 pins v0_3_0 engineVersion and upstreamArchiveSha256 fail-closed`() {
        val spec = NativePackSpec.INFER_PACK_BASE_ARM64
        assertEquals("0.3.0", spec.pinnedEngineVersion)
        assertEquals(
            "https://github.com/oldwinter/linger-infer-android/releases/download/v0.3.0/linger-infer-android-0.3.0-arm64-v8a.tar.gz",
            spec.pinnedUpstreamArchiveUrl,
        )
        assertEquals(
            "9c791807fa4018ce7237871467650d55e2bab86b27d9a7a6c4bf4bca830b0c5a",
            spec.pinnedUpstreamArchiveSha256,
        )
        assertEquals(65_194_896L, spec.estimatedBytes)

        // Uppercase pinned upstream SHA is accepted and normalized.
        val normalized = NativePackCatalog.validateManifest(
            spec = spec,
            manifest = sampleInferManifest(upstreamArchiveSha = validSha.uppercase()),
            expectedPackageName = "dev.oldwinter.lingerx.mobile",
            expectedVersionCode = 1000100L,
            expectedAbi = "arm64-v8a",
            deviceSdkInt = 35,
            installedCertSha256 = validCert,
        )
        assertEquals(validSha, normalized.upstreamArchiveSha256)

        // Wrong or blank engineVersion (including stale v0.1.0 and v0.2.0) must be rejected with VERSION_MISMATCH.
        for (badVer in listOf("", "0.1.0", "0.2.0", "0.3.1", "0.4.0")) {
            val err = runCatching {
                NativePackCatalog.validateManifest(
                    spec = spec,
                    manifest = sampleInferManifest(engineVersion = badVer),
                    expectedPackageName = "dev.oldwinter.lingerx.mobile",
                    expectedVersionCode = 1000100L,
                    expectedAbi = "arm64-v8a",
                    deviceSdkInt = 35,
                    installedCertSha256 = validCert,
                )
            }.exceptionOrNull() as? NativePackException
            assertEquals("engineVersion='$badVer' must be rejected", NativePackErrorCode.VERSION_MISMATCH, err?.code)
        }

        // Blank or malformed upstreamArchiveSha256 must be rejected with MANIFEST_INVALID.
        for (badSha in listOf("", "not-a-sha256")) {
            val err = runCatching {
                NativePackCatalog.validateManifest(
                    spec = spec,
                    manifest = sampleInferManifest(upstreamArchiveSha = badSha),
                    expectedPackageName = "dev.oldwinter.lingerx.mobile",
                    expectedVersionCode = 1000100L,
                    expectedAbi = "arm64-v8a",
                    deviceSdkInt = 35,
                    installedCertSha256 = validCert,
                )
            }.exceptionOrNull() as? NativePackException
            assertEquals("upstreamArchiveSha256='$badSha' must fail closed", NativePackErrorCode.MANIFEST_INVALID, err?.code)
        }

        // Valid-hex but wrong upstreamArchiveSha256 must be rejected with CHECKSUM_MISMATCH.
        val wrongUpstreamErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = sampleInferManifest(upstreamArchiveSha = wrongCert),
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 35,
                installedCertSha256 = validCert,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.CHECKSUM_MISMATCH, wrongUpstreamErr?.code)
    }

    @Test
    fun `verifySplitApkElfAlignment enforces 16KB ELF64 PT_LOAD alignment on downloaded Split APKs`() {
        val dir = Files.createTempDirectory("linger-split-elf").toFile()
        try {
            val spec = NativePackSpec.INFER_PACK_BASE_ARM64
            val elf16k = synthElf64(16384L)
            val elf4k = synthElf64(4096L)

            val goodApk = File(dir, "good.apk")
            writeSplitApkZip(
                goodApk,
                mapOf(
                    "lib/arm64-v8a/liblinger_infer.so" to elf16k,
                    "lib/arm64-v8a/liblinger_infer_jni.so" to elf16k,
                ),
            )
            NativePackCatalog.verifySplitApkElfAlignment(goodApk, spec, "arm64-v8a")

            // Invalid minPageAlignBytes parameters (0, negative, 4096, non-16KB multiple) MUST fail closed upfront.
            for (badMinAlign in listOf(0, -1, 4096, 20000)) {
                val apkParamErr = runCatching {
                    NativePackCatalog.verifySplitApkElfAlignment(
                        apkFile = goodApk,
                        spec = spec,
                        expectedAbi = "arm64-v8a",
                        minPageAlignBytes = badMinAlign,
                    )
                }.exceptionOrNull() as? NativePackException
                assertEquals(
                    "verifySplitApkElfAlignment(minPageAlignBytes=$badMinAlign) must fail closed",
                    NativePackErrorCode.MANIFEST_INVALID,
                    apkParamErr?.code,
                )

                val elfParamErr = runCatching {
                    NativePackCatalog.verifyElf64PageAlignment(
                        elfBytes = elf16k,
                        entryName = "lib/arm64-v8a/liblinger_infer.so",
                        minPageAlignBytes = badMinAlign,
                    )
                }.exceptionOrNull() as? NativePackException
                assertEquals(
                    "verifyElf64PageAlignment(minPageAlignBytes=$badMinAlign) must fail closed",
                    NativePackErrorCode.MANIFEST_INVALID,
                    elfParamErr?.code,
                )
            }

            // 64 KiB page alignment parameter passes for a 64 KiB-aligned ELF.
            NativePackCatalog.verifyElf64PageAlignment(
                elfBytes = synthElf64(65536L),
                entryName = "lib/arm64-v8a/liblinger_infer.so",
                minPageAlignBytes = 65536,
            )

            val badAlignApk = File(dir, "bad-align.apk")
            writeSplitApkZip(
                badAlignApk,
                mapOf(
                    "lib/arm64-v8a/liblinger_infer.so" to elf16k,
                    "lib/arm64-v8a/liblinger_infer_jni.so" to elf4k,
                ),
            )
            val alignErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(badAlignApk, spec, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, alignErr?.code)

            val libompApk = File(dir, "with-libomp.apk")
            writeSplitApkZip(
                libompApk,
                mapOf(
                    "lib/arm64-v8a/liblinger_infer.so" to elf16k,
                    "lib/arm64-v8a/liblinger_infer_jni.so" to elf16k,
                    "lib/arm64-v8a/libomp.so" to elf16k,
                ),
            )
            val ompErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(libompApk, spec, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, ompErr?.code)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `infer_pack_hexagon_arm64 pins v0_3_0, validates 16KB ELF plugin and signed assets_htp skels`() {
        val hex = NativePackSpec.INFER_PACK_HEXAGON_ARM64
        assertEquals(INFER_PACK_HEXAGON_SPLIT_NAME, hex.splitName)
        assertTrue(hex.availableInCurrentPhase)
        assertTrue(hex.requiresQualcommSnapdragon)
        assertEquals(29, hex.minAndroidApi)
        assertEquals("0.3.0", hex.pinnedEngineVersion)
        assertEquals(
            "https://github.com/oldwinter/linger-infer-android/releases/download/v0.3.0/linger-infer-hexagon-0.3.0-arm64-v8a.tar.gz",
            hex.pinnedUpstreamArchiveUrl,
        )
        assertEquals(validHexSha, hex.pinnedUpstreamArchiveSha256)
        assertEquals(7_759_802L, hex.estimatedBytes)
        assertEquals(listOf("ggml-hexagon"), hex.requiredLibraryNames)
        assertEquals(NativePackPhase.NOT_INSTALLED, NativePackUiState.initial(hex).phase)

        val manifest = sampleInferManifest(
            splitName = INFER_PACK_HEXAGON_SPLIT_NAME,
            engineVersion = INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION,
            upstreamArchiveSha = validHexSha,
            apkFilename = "lingerx-android-infer-pack-hexagon-arm64-v8a-v0.3.0.apk",
        )
        val validated = NativePackCatalog.validateManifest(
            spec = hex,
            manifest = manifest,
            expectedPackageName = "dev.oldwinter.lingerx.mobile",
            expectedVersionCode = 1000100L,
            expectedAbi = "arm64-v8a",
            deviceSdkInt = 35,
            installedCertSha256 = validCert,
        )
        assertEquals(INFER_PACK_HEXAGON_SPLIT_NAME, validated.splitName)
        assertEquals(validHexSha, validated.upstreamArchiveSha256)

        val dir = Files.createTempDirectory("linger-hex-split").toFile()
        try {
            val elf16k = synthElf64(16384L)
            val skelPayload = "QDSP6-SKEL".toByteArray(StandardCharsets.UTF_8)
            val validEntries = linkedMapOf(
                "lib/arm64-v8a/libggml-hexagon.so" to elf16k,
                "assets/htp/libggml-htp-v73.so" to skelPayload,
                "assets/htp/libggml-htp-v75.so" to skelPayload,
                "assets/htp/libggml-htp-v79.so" to skelPayload,
                "assets/htp/libggml-htp-v81.so" to skelPayload,
                "assets/htp/libggml-htp-v85.so" to skelPayload,
                "assets/htp/manifest.json" to """{"abi_version":3}""".toByteArray(StandardCharsets.UTF_8),
            )
            val goodHexApk = File(dir, "hex-good.apk")
            writeSplitApkZip(goodHexApk, validEntries)
            NativePackCatalog.verifySplitApkElfAlignment(goodHexApk, hex, "arm64-v8a")

            // Misplaced QDSP6 skel under lib/arm64-v8a/ MUST fail closed.
            val misplacedApk = File(dir, "hex-misplaced.apk")
            writeSplitApkZip(
                misplacedApk,
                validEntries + ("lib/arm64-v8a/libggml-htp-v79.so" to skelPayload),
            )
            val misplacedErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(misplacedApk, hex, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, misplacedErr?.code)

            // Missing any required assets/htp/ skel MUST fail closed.
            val missingSkelApk = File(dir, "hex-missing-skel.apk")
            writeSplitApkZip(missingSkelApk, validEntries - "assets/htp/libggml-htp-v85.so")
            val missingErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(missingSkelApk, hex, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, missingErr?.code)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `NativePackManager boundary enforces requiresQualcommSnapdragon for Hexagon pack and allows Base pack on non-Qualcomm`() {
        val hex = NativePackSpec.INFER_PACK_HEXAGON_ARM64
        val base = NativePackSpec.INFER_PACK_BASE_ARM64

        // Non-Qualcomm (e.g. MediaTek Dimensity) rejects Hexagon pack with UNSUPPORTED_SOC.
        val socErr = runCatching {
            NativePackCatalog.requireDeviceEligibility(
                spec = hex,
                deviceSdkInt = 35,
                isQualcommDevice = false,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.UNSUPPORTED_SOC, socErr?.code)

        // Qualcomm Snapdragon API 29+ passes Hexagon pack eligibility.
        NativePackCatalog.requireDeviceEligibility(
            spec = hex,
            deviceSdkInt = 29,
            isQualcommDevice = true,
        )

        // Qualcomm API 28 fails with UNSUPPORTED_ANDROID_API.
        val apiErr = runCatching {
            NativePackCatalog.requireDeviceEligibility(
                spec = hex,
                deviceSdkInt = 28,
                isQualcommDevice = true,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.UNSUPPORTED_ANDROID_API, apiErr?.code)

        // Base inference pack does NOT require Qualcomm and passes on Dimensity API 29+.
        NativePackCatalog.requireDeviceEligibility(
            spec = base,
            deviceSdkInt = 35,
            isQualcommDevice = false,
        )
    }

    private fun writeZipWithDuplicateEntry(
        file: File,
        firstEntries: List<Pair<String, ByteArray>>,
        duplicateTargetName: String,
        duplicatePayload: ByteArray,
    ) {
        // Build a valid ZIP using a same-length placeholder for the duplicate entry, then
        // rewrite both local header and central directory name bytes to duplicateTargetName.
        val placeholderName = duplicateTargetName.dropLast(1) + if (duplicateTargetName.endsWith("X")) "Y" else "X"
        require(placeholderName.toByteArray(StandardCharsets.UTF_8).size == duplicateTargetName.toByteArray(StandardCharsets.UTF_8).size)
        val baos = ByteArrayOutputStream()
        ZipOutputStream(baos).use { zos ->
            for ((name, data) in firstEntries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(data)
                zos.closeEntry()
            }
            zos.putNextEntry(ZipEntry(placeholderName))
            zos.write(duplicatePayload)
            zos.closeEntry()
        }
        val raw = baos.toByteArray()
        val needle = placeholderName.toByteArray(StandardCharsets.UTF_8)
        val replacement = duplicateTargetName.toByteArray(StandardCharsets.UTF_8)
        var replacements = 0
        var i = 0
        while (i <= raw.size - needle.size) {
            var matched = true
            for (j in needle.indices) {
                if (raw[i + j] != needle[j]) {
                    matched = false
                    break
                }
            }
            if (matched) {
                System.arraycopy(replacement, 0, raw, i, replacement.size)
                replacements += 1
                i += needle.size
            } else {
                i += 1
            }
        }
        assertEquals("Expected placeholder replacement in local header and central directory", 2, replacements)
        file.writeBytes(raw)
    }

    @Test
    fun `verifySplitApkElfAlignment rejects exact duplicate ZIP entries, non-canonical paths, and uses bounded ELF reader`() {
        val dir = Files.createTempDirectory("linger-split-dup-zip").toFile()
        try {
            val baseSpec = NativePackSpec.INFER_PACK_BASE_ARM64
            val hexSpec = NativePackSpec.INFER_PACK_HEXAGON_ARM64
            val elf16k = synthElf64(16384L)
            val elf4k = synthElf64(4096L)

            // 1. Exact duplicate entry: first entry is 4 KiB-aligned, second shadowing entry is 16 KiB-aligned -> MUST fail closed!
            val dupSoApk = File(dir, "dup-4k-16k.apk")
            writeZipWithDuplicateEntry(
                file = dupSoApk,
                firstEntries = listOf(
                    "lib/arm64-v8a/liblinger_infer.so" to elf4k,
                    "lib/arm64-v8a/liblinger_infer_jni.so" to elf16k,
                ),
                duplicateTargetName = "lib/arm64-v8a/liblinger_infer.so",
                duplicatePayload = elf16k,
            )
            val dupSoErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(dupSoApk, baseSpec, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, dupSoErr?.code)
            assertTrue(dupSoErr?.message.orEmpty().contains("duplicate", ignoreCase = true))

            // 2. Duplicate forbidden libomp.so or Hexagon asset entry -> MUST fail closed!
            val dupHexApk = File(dir, "dup-hex-asset.apk")
            val skelPayload = "QDSP6-SKEL".toByteArray(StandardCharsets.UTF_8)
            writeZipWithDuplicateEntry(
                file = dupHexApk,
                firstEntries = listOf(
                    "lib/arm64-v8a/libggml-hexagon.so" to elf16k,
                    "assets/htp/libggml-htp-v73.so" to skelPayload,
                    "assets/htp/libggml-htp-v75.so" to skelPayload,
                    "assets/htp/libggml-htp-v79.so" to skelPayload,
                    "assets/htp/libggml-htp-v81.so" to skelPayload,
                    "assets/htp/libggml-htp-v85.so" to skelPayload,
                    "assets/htp/manifest.json" to """{"abi_version":3}""".toByteArray(StandardCharsets.UTF_8),
                ),
                duplicateTargetName = "assets/htp/manifest.json",
                duplicatePayload = """{"abi_version":3,"shadow":true}""".toByteArray(StandardCharsets.UTF_8),
            )
            val dupHexErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(dupHexApk, hexSpec, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, dupHexErr?.code)

            // 3. Non-canonical / normalized-duplicate path (e.g. ./lib/arm64-v8a/...) -> MUST fail closed!
            val nonCanonicalApk = File(dir, "non-canonical.apk")
            writeSplitApkZip(
                nonCanonicalApk,
                linkedMapOf(
                    "lib/arm64-v8a/liblinger_infer.so" to elf16k,
                    "./lib/arm64-v8a/liblinger_infer.so" to elf4k,
                    "lib/arm64-v8a/liblinger_infer_jni.so" to elf16k,
                ),
            )
            val nonCanonErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(nonCanonicalApk, baseSpec, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, nonCanonErr?.code)

            // 3b. Case-variant duplicate ZIP entries MUST fail closed across ALL entries (native libs & assets)!
            val caseCollideSoApk = File(dir, "case-collide-so.apk")
            writeSplitApkZip(
                caseCollideSoApk,
                linkedMapOf(
                    "lib/arm64-v8a/liblinger_infer.so" to elf16k,
                    "lib/arm64-v8a/LibLinger_Infer.so" to elf16k,
                    "lib/arm64-v8a/liblinger_infer_jni.so" to elf16k,
                ),
            )
            val caseSoErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(caseCollideSoApk, baseSpec, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, caseSoErr?.code)

            val caseCollideAssetApk = File(dir, "case-collide-asset.apk")
            writeSplitApkZip(
                caseCollideAssetApk,
                linkedMapOf(
                    "lib/arm64-v8a/libggml-hexagon.so" to elf16k,
                    "assets/htp/libggml-htp-v73.so" to skelPayload,
                    "assets/htp/libggml-htp-v75.so" to skelPayload,
                    "assets/htp/libggml-htp-v79.so" to skelPayload,
                    "assets/htp/libggml-htp-v81.so" to skelPayload,
                    "assets/htp/libggml-htp-v85.so" to skelPayload,
                    "assets/htp/manifest.json" to """{"abi_version":3}""".toByteArray(StandardCharsets.UTF_8),
                    "assets/htp/Manifest.JSON" to """{"abi_version":3,"shadow":true}""".toByteArray(StandardCharsets.UTF_8),
                ),
            )
            val caseAssetErr = runCatching {
                NativePackCatalog.verifySplitApkElfAlignment(caseCollideAssetApk, hexSpec, "arm64-v8a")
            }.exceptionOrNull() as? NativePackException
            assertEquals(NativePackErrorCode.INVALID_APK, caseAssetErr?.code)

            // 4. Bounded stream reader verifies a huge virtual 64 MiB .so while reading only the 120-byte header + PHT!
            val bytesRead = AtomicLong(0L)
            val virtual64MiB = 64L * 1024L * 1024L
            val countingStream = object : InputStream() {
                private var pos = 0L
                override fun read(): Int {
                    if (pos >= virtual64MiB) return -1
                    val b = if (pos < elf16k.size) elf16k[pos.toInt()].toInt() and 0xff else 0
                    pos += 1
                    bytesRead.incrementAndGet()
                    return b
                }

                override fun read(b: ByteArray, off: Int, len: Int): Int {
                    if (pos >= virtual64MiB) return -1
                    val avail = minOf(len.toLong(), virtual64MiB - pos).toInt()
                    for (idx in 0 until avail) {
                        val p = pos + idx
                        b[off + idx] = if (p < elf16k.size) elf16k[p.toInt()] else 0
                    }
                    pos += avail
                    bytesRead.addAndGet(avail.toLong())
                    return avail
                }
            }
            NativePackCatalog.verifyElf64PageAlignment(countingStream, "lib/arm64-v8a/liblinger_infer.so")
            assertEquals("Bounded ELF reader must only read 64B header + 56B PHT", 120L, bytesRead.get())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `verifyElf64PageAlignment handles Long overflow e_phoff and invalid PHT bounds without IndexOutOfBoundsException`() {
        fun craftElf(ePhoff: Long, ePhentsize: Int = 56, ePhnum: Int = 1): ByteArray {
            val buf = ByteBuffer.allocate(64 + 56).order(ByteOrder.LITTLE_ENDIAN)
            buf.put(0, 0x7f.toByte())
            buf.put(1, 'E'.code.toByte())
            buf.put(2, 'L'.code.toByte())
            buf.put(3, 'F'.code.toByte())
            buf.put(4, 2.toByte())
            buf.put(5, 1.toByte())
            buf.putLong(32, ePhoff)
            buf.putShort(54, ePhentsize.toShort())
            buf.putShort(56, ePhnum.toShort())
            buf.putInt(64, 1)
            buf.putLong(64 + 48, 16384L)
            return buf.array()
        }

        val malformedCases = listOf(
            "e_phoff=Long.MAX_VALUE-55" to craftElf(ePhoff = Long.MAX_VALUE - 55L),
            "e_phoff=Long.MAX_VALUE" to craftElf(ePhoff = Long.MAX_VALUE),
            "e_phoff=Long.MIN_VALUE" to craftElf(ePhoff = Long.MIN_VALUE),
            "e_phoff=-1" to craftElf(ePhoff = -1L),
            "e_phoff=32_overlap_ehdr" to craftElf(ePhoff = 32L),
            "e_phentsize=2048_too_large" to craftElf(ePhoff = 64L, ePhentsize = 2048),
            "e_phentsize=55_too_small" to craftElf(ePhoff = 64L, ePhentsize = 55),
            "e_phnum=0" to craftElf(ePhoff = 64L, ePhnum = 0),
            "e_phnum=5000_too_large" to craftElf(ePhoff = 64L, ePhnum = 5000),
            "e_phoff_beyond_window" to craftElf(ePhoff = 512L * 1024L),
        )
        for ((label, bytes) in malformedCases) {
            val arrayErr = runCatching {
                NativePackCatalog.verifyElf64PageAlignment(bytes, "lib/arm64-v8a/libtest.so")
            }.exceptionOrNull()
            assertTrue(
                "$label (ByteArray) must throw NativePackException(INVALID_APK), got $arrayErr",
                arrayErr is NativePackException && arrayErr.code == NativePackErrorCode.INVALID_APK,
            )

            val streamErr = runCatching {
                NativePackCatalog.verifyElf64PageAlignment(bytes.inputStream(), "lib/arm64-v8a/libtest.so")
            }.exceptionOrNull()
            assertTrue(
                "$label (InputStream) must throw NativePackException(INVALID_APK), got $streamErr",
                streamErr is NativePackException && streamErr.code == NativePackErrorCode.INVALID_APK,
            )
        }
    }

    @Test
    fun `validateManifest fails closed when non-empty SHA256SUMS omits target apkFilename or has conflicting duplicates`() {
        val spec = NativePackSpec.INFER_PACK_BASE_ARM64
        val manifest = sampleInferManifest()

        // 1. Non-empty SHA256SUMS.txt listing only an unrelated file MUST fail closed with CHECKSUM_MISMATCH.
        val missingEntrySums = "$validSha  some-other-unrelated.apk\n"
        val missingErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = manifest,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 35,
                installedCertSha256 = validCert,
                checksumsContent = missingEntrySums,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.CHECKSUM_MISMATCH, missingErr?.code)

        // 2. Non-empty SHA256SUMS.txt with conflicting duplicate digests for manifest.apkFilename MUST fail closed.
        val conflictingSums = "$validSha  ${manifest.apkFilename}\n$wrongCert  ${manifest.apkFilename}\n"
        val conflictErr = runCatching {
            NativePackCatalog.validateManifest(
                spec = spec,
                manifest = manifest,
                expectedPackageName = "dev.oldwinter.lingerx.mobile",
                expectedVersionCode = 1000100L,
                expectedAbi = "arm64-v8a",
                deviceSdkInt = 35,
                installedCertSha256 = validCert,
                checksumsContent = conflictingSums,
            )
        }.exceptionOrNull() as? NativePackException
        assertEquals(NativePackErrorCode.CHECKSUM_MISMATCH, conflictErr?.code)

        // 2b. Non-null empty or whitespace-only SHA256SUMS.txt MUST fail closed with CHECKSUM_MISMATCH.
        for (blankSums in listOf("", "   \n", "\t \r\n", "# comment only\n")) {
            val blankErr = runCatching {
                NativePackCatalog.validateManifest(
                    spec = spec,
                    manifest = manifest,
                    expectedPackageName = "dev.oldwinter.lingerx.mobile",
                    expectedVersionCode = 1000100L,
                    expectedAbi = "arm64-v8a",
                    deviceSdkInt = 35,
                    installedCertSha256 = validCert,
                    checksumsContent = blankSums,
                )
            }.exceptionOrNull() as? NativePackException
            assertEquals(
                "Non-null blank SHA256SUMS.txt ('$blankSums') must fail closed",
                NativePackErrorCode.CHECKSUM_MISMATCH,
                blankErr?.code,
            )
        }

        // 3. Omitting checksumsContent (null) still passes cleanly when optional checksums file is absent.
        val withoutSums = NativePackCatalog.validateManifest(
            spec = spec,
            manifest = manifest,
            expectedPackageName = "dev.oldwinter.lingerx.mobile",
            expectedVersionCode = 1000100L,
            expectedAbi = "arm64-v8a",
            deviceSdkInt = 35,
            installedCertSha256 = validCert,
            checksumsContent = null,
        )
        assertEquals(validSha, withoutSums.apkSha256)
    }

    @Test
    fun `resolveSplitNamesFromLookup trusts successful null splitNames over stale process cache and keeps exception fallback`() {
        val staleCached = arrayOf(INFER_PACK_BASE_SPLIT_NAME)

        // Successful PackageManager lookup with null splitNames means zero splits installed -> MUST NOT fall back to stale cache.
        val freshNullSplits = NativePackManager.resolveSplitNamesFromLookup(
            freshLookup = { null },
            fallbackSplits = { staleCached },
        )
        assertTrue("Successful null splitNames must yield empty splits", freshNullSplits.isEmpty())
        assertEquals(
            "Resolvable base libs with fresh null splits must classify as BUNDLED, not SPLIT_INSTALLED",
            NativePackInstallSource.BUNDLED,
            NativePackManager.classifyInstallSource(
                splitInstalled = freshNullSplits.contains(INFER_PACK_BASE_SPLIT_NAME),
                libsResolvable = true,
            ),
        )

        // PackageManager lookup throwing exception keeps fallback to process applicationInfo.splitNames.
        val fallbackOnError = NativePackManager.resolveSplitNamesFromLookup(
            freshLookup = { throw RuntimeException("NameNotFoundException") },
            fallbackSplits = { staleCached },
        )
        assertEquals(listOf(INFER_PACK_BASE_SPLIT_NAME), fallbackOnError)
        assertEquals(
            NativePackInstallSource.SPLIT_INSTALLED,
            NativePackManager.classifyInstallSource(
                splitInstalled = fallbackOnError.contains(INFER_PACK_BASE_SPLIT_NAME),
                libsResolvable = true,
            ),
        )
    }

    @Test
    fun refreshCannotFinishRemovalBeforeTheInstallerResult() {
        val ready = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64).copy(
            phase = NativePackPhase.READY, installSource = NativePackInstallSource.SPLIT_INSTALLED,
        )
        val removing = ready.copy(phase = NativePackPhase.REMOVING)
        val flow = MutableStateFlow(ready)
        NativePackManager.refreshPackState(flow) {
            flow.value = removing
            ready
        }
        assertEquals(removing, flow.value)
        flow.value = NativePackManager.resolveRemovalResult(flow.value, PackageInstaller.STATUS_PENDING_USER_ACTION, "", 0L)
        val pending = OnDeviceUiProjections.PendingPackUpgradeState.REMOVING
        for (observed in listOf(ready, NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64))) {
            NativePackManager.refreshPackState(flow) { observed }
            assertEquals(removing, flow.value)
            assertFalse(NativePackManager.isPhaseReadyForLoad(flow.value.phase, observed.installSource))
            val (next, action) = OnDeviceUiProjections.advancePendingPackUpgradeState(pending, flow.value.phase)
            assertEquals(pending, next)
            assertEquals(OnDeviceUiProjections.PendingPackUpgradeAction.NONE, action)
        }
        val removed = NativePackManager.resolveRemovalResult(removing, PackageInstaller.STATUS_SUCCESS, "", 0L)
        assertEquals(NativePackPhase.NOT_INSTALLED, removed.phase)
        assertFalse(NativePackManager.isPhaseReadyForLoad(removed.phase, NativePackInstallSource.SPLIT_INSTALLED))
        val (done, action) = OnDeviceUiProjections.advancePendingPackUpgradeState(pending, removed.phase)
        assertEquals(OnDeviceUiProjections.PendingPackUpgradeAction.START_INSTALL_AND_CLEAR, action)
        assertEquals(
            OnDeviceUiProjections.PendingPackUpgradeAction.NONE,
            OnDeviceUiProjections.advancePendingPackUpgradeState(done, removed.phase).second,
        )
        val aborted = NativePackManager.resolveRemovalResult(removing, PackageInstaller.STATUS_FAILURE_ABORTED, "", 0L)
        assertEquals(ready, aborted)
        val failed = NativePackManager.resolveRemovalResult(removing, PackageInstaller.STATUS_FAILURE, "failed", 0L)
        assertEquals(NativePackPhase.ERROR, failed.phase)
        assertEquals(NativePackErrorCode.REMOVE_FAILED, failed.errorCode)
        for (phase in listOf(aborted.phase, failed.phase)) {
            assertEquals(
                OnDeviceUiProjections.PendingPackUpgradeAction.CLEAR_ONLY,
                OnDeviceUiProjections.advancePendingPackUpgradeState(pending, phase).second,
            )
        }
    }

    @Test
    fun permissionGrantAfterStagedApkEvictionOffersDownloadAgain() {
        val waiting = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64).copy(
            phase = NativePackPhase.PERMISSION_REQUIRED, cachedApkBytes = 4L, downloadedBytes = 4L, totalBytes = 4L,
        )
        val apk = Files.createTempFile("infer-pack", ".apk").toFile()
        try {
            apk.writeBytes(ByteArray(4))
            assertEquals(NativePackPhase.READY_TO_INSTALL, NativePackManager.afterInstallPermissionGranted(waiting, apk, 4L).phase)
            assertTrue(apk.delete())
            val retry = NativePackManager.afterInstallPermissionGranted(waiting, apk, 0L)
            assertEquals(NativePackPhase.NOT_INSTALLED, retry.phase)
            assertEquals(0L, retry.cachedApkBytes)
            assertEquals(0L, retry.downloadedBytes)
            assertEquals(retry, NativePackManager.resolveNextStateWhenNotInstalled(retry, 0L))
            val guidance = OnDeviceUiProjections.projectInferPackGuidance(
                DeviceHardwareProfile(androidApiLevel = 35, supportsFastGgmlEngine = true), retry,
            )
            assertEquals(
                OnDeviceUiProjections.InlineInferPackActionKind.START_INSTALL,
                OnDeviceUiProjections.resolveInlineInferPackAction(retry, guidance),
            )
        } finally {
            apk.delete()
        }
    }

    @Test
    fun `NativePackManager blocks load readiness during REMOVING and transitions completed removal to NOT_INSTALLED`() {
        // Even while split .so files remain resolvable on disk, REMOVING and other busy/unsupported phases MUST NOT be ready for load.
        for (blockedPhase in listOf(
            NativePackPhase.REMOVING,
            NativePackPhase.RESOLVING,
            NativePackPhase.DOWNLOADING,
            NativePackPhase.VERIFYING,
            NativePackPhase.INSTALLING,
            NativePackPhase.UNSUPPORTED_DEVICE,
            NativePackPhase.COMING_SOON,
        )) {
            assertFalse(
                "Phase $blockedPhase must report not ready even while split libs are still on disk",
                NativePackManager.isPhaseReadyForLoad(blockedPhase, NativePackInstallSource.SPLIT_INSTALLED),
            )
        }
        assertTrue(
            NativePackManager.isPhaseReadyForLoad(NativePackPhase.READY, NativePackInstallSource.SPLIT_INSTALLED),
        )
        assertFalse(
            NativePackManager.isPhaseReadyForLoad(NativePackPhase.READY, NativePackInstallSource.NOT_INSTALLED),
        )

        // After split removal succeeds (installSource == NOT_INSTALLED), refreshStatus MUST clear REMOVING -> NOT_INSTALLED
        // so pending upgrades advance cleanly instead of staying stuck in REMOVING.
        val removingState = NativePackUiState(
            packId = NativePackId.INFER_PACK_BASE_ARM64,
            splitName = INFER_PACK_BASE_SPLIT_NAME,
            phase = NativePackPhase.REMOVING,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            installedSha256 = validSha,
            installedBytes = 14_000_000L,
            installedVersion = "0.1.0",
            installedAtEpochMs = 12345L,
        )
        val afterRemoval = NativePackManager.resolveNextStateWhenNotInstalled(removingState, cachedBytes = 0L)
        assertEquals(NativePackPhase.NOT_INSTALLED, afterRemoval.phase)
        assertEquals(NativePackInstallSource.NOT_INSTALLED, afterRemoval.installSource)
        assertEquals(null, afterRemoval.installedSha256)
        assertEquals(0L, afterRemoval.installedBytes)
        assertEquals(null, afterRemoval.installedVersion)

        // Other busy/action phases (DOWNLOADING, INSTALLING, PERMISSION_REQUIRED, READY_TO_INSTALL) MUST stay intact.
        for (preservedPhase in listOf(
            NativePackPhase.DOWNLOADING,
            NativePackPhase.VERIFYING,
            NativePackPhase.INSTALLING,
            NativePackPhase.PERMISSION_REQUIRED,
            NativePackPhase.READY_TO_INSTALL,
        )) {
            val state = NativePackUiState(
                packId = NativePackId.INFER_PACK_BASE_ARM64,
                splitName = INFER_PACK_BASE_SPLIT_NAME,
                phase = preservedPhase,
                installSource = NativePackInstallSource.NOT_INSTALLED,
            )
            val updated = NativePackManager.resolveNextStateWhenNotInstalled(state, cachedBytes = 4096L)
            assertEquals("Phase $preservedPhase must remain unchanged when not yet installed", preservedPhase, updated.phase)
            assertEquals(4096L, updated.cachedApkBytes)
        }
    }
}
