package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ApkInstallerTest {

    private val pkg = "dev.oldwinter.lingerx.mobile"
    private val certA = "a".repeat(64)
    private val certB = "b".repeat(64)
    private val certC = "c".repeat(64)

    private fun assertInstallFailure(expectedCode: String, block: () -> Unit) {
        try {
            block()
            fail("Expected InstallFailure($expectedCode)")
        } catch (err: ApkInstaller.InstallFailure) {
            assertEquals(expectedCode, err.code)
        }
    }

    private fun writeZipApk(dir: File, name: String, entries: Map<String, ByteArray>): File {
        val file = File(dir, name)
        ZipOutputStream(file.outputStream()).use { zos ->
            for ((entryName, bytes) in entries) {
                zos.putNextEntry(ZipEntry(entryName))
                zos.write(bytes)
                zos.closeEntry()
            }
        }
        return file
    }

    @Test
    fun `verifyArchiveCompatibility accepts matching upgrade, same-version reinstall, and single-signer key rotation`() {
        // Standard upgrade with matching single signer (case-insensitive normalization).
        ApkInstaller.verifyArchiveCompatibility(
            archivePackageName = pkg,
            archiveVersionCode = 1_000_901L,
            archiveHasCode = true,
            archiveCertDigests = setOf(certA.uppercase()),
            expectedPackageName = pkg,
            installedVersionCode = 1_000_900L,
            installedCertDigests = setOf(certA),
        )

        // Same versionCode repair/reinstall is allowed.
        ApkInstaller.verifyArchiveCompatibility(
            archivePackageName = pkg,
            archiveVersionCode = 1_000_900L,
            archiveHasCode = true,
            archiveCertDigests = setOf(certA),
            expectedPackageName = pkg,
            installedVersionCode = 1_000_900L,
            installedCertDigests = setOf(certA),
        )

        // Single-signer key rotation lineage shares the prior signing certificate.
        ApkInstaller.verifyArchiveCompatibility(
            archivePackageName = pkg,
            archiveVersionCode = 1_001_000L,
            archiveHasCode = true,
            archiveCertDigests = setOf(certA, certB),
            expectedPackageName = pkg,
            installedVersionCode = 1_000_900L,
            installedCertDigests = setOf(certA),
            requireAllSignersMatch = false,
        )

        // Multi-signer exact set match succeeds.
        ApkInstaller.verifyArchiveCompatibility(
            archivePackageName = pkg,
            archiveVersionCode = 1_001_000L,
            archiveHasCode = true,
            archiveCertDigests = setOf(certA, certB),
            expectedPackageName = pkg,
            installedVersionCode = 1_000_900L,
            installedCertDigests = setOf(certA, certB),
            requireAllSignersMatch = true,
        )
    }

    @Test
    fun `verifyArchiveCompatibility fails closed on missing certs, mismatch, multi-signer subset, split APKs, and downgrades`() {
        // Unsigned / missing archive certificate must fail closed.
        assertInstallFailure("SignatureConflict") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = emptySet(),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }

        // Unreadable installed host certificate must fail closed.
        assertInstallFailure("SignatureConflict") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = emptySet(),
            )
        }

        // Malformed non-SHA256 strings must not satisfy certificate checks.
        assertInstallFailure("SignatureConflict") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = setOf("not-a-sha256"),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf("not-a-sha256"),
            )
        }

        // Disjoint signing certificates fail closed.
        assertInstallFailure("SignatureConflict") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certC),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }

        // Multi-signer app rejects an archive missing one of the required signers.
        assertInstallFailure("SignatureConflict") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA, certB),
                requireAllSignersMatch = true,
            )
        }

        // Companion code-less Split APK (android:hasCode="false") rejected even with same package & cert.
        assertInstallFailure("InvalidApk") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = false,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }

        // Version downgrade rejected before launching Android system installer.
        assertInstallFailure("VersionDowngrade") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_899L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }

        // Package mismatch, blank package, and invalid versionCode rejected.
        assertInstallFailure("PackageMismatch") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = "com.example.other",
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }
        assertInstallFailure("InvalidApk") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = null,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }
        assertInstallFailure("InvalidApk") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 0L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = 1_000_900L,
                installedCertDigests = setOf(certA),
            )
        }
        assertInstallFailure("SignatureConflict") {
            ApkInstaller.verifyArchiveCompatibility(
                archivePackageName = pkg,
                archiveVersionCode = 1_000_901L,
                archiveHasCode = true,
                archiveCertDigests = setOf(certA),
                expectedPackageName = pkg,
                installedVersionCode = null,
                installedCertDigests = setOf(certA),
            )
        }
    }

    @Test
    fun `verifyBaseApkStructure accepts full base APKs and rejects split APKs missing classes dex or corrupt archives`() {
        val tmpDir = Files.createTempDirectory("apk-installer-structure-test").toFile()
        try {
            val baseApk = writeZipApk(
                tmpDir,
                "LingerX-0.9.0-android-arm64.apk",
                mapOf(
                    "AndroidManifest.xml" to byteArrayOf(0x03, 0x00, 0x08, 0x00),
                    "classes.dex" to "dex\n035\u0000".toByteArray(),
                    "lib/arm64-v8a/liblingercore.so" to byteArrayOf(0x7f, 'E'.code.toByte(), 'L'.code.toByte(), 'F'.code.toByte()),
                ),
            )
            ApkInstaller.verifyBaseApkStructure(baseApk)

            // Companion infer_pack_base_arm64 / voice_pack Split APK lacks classes.dex.
            val inferSplitApk = writeZipApk(
                tmpDir,
                "LingerX-0.9.0-android-arm64-infer-pack-base.apk",
                mapOf(
                    "AndroidManifest.xml" to byteArrayOf(0x03, 0x00, 0x08, 0x00),
                    "lib/arm64-v8a/liblinger_infer.so" to byteArrayOf(0x7f, 'E'.code.toByte(), 'L'.code.toByte(), 'F'.code.toByte()),
                    "lib/arm64-v8a/liblinger_infer_jni.so" to byteArrayOf(0x7f, 'E'.code.toByte(), 'L'.code.toByte(), 'F'.code.toByte()),
                ),
            )
            assertInstallFailure("InvalidApk") {
                ApkInstaller.verifyBaseApkStructure(inferSplitApk)
            }

            // Empty classes.dex entry rejected.
            val emptyDexApk = writeZipApk(
                tmpDir,
                "empty-dex.apk",
                mapOf(
                    "AndroidManifest.xml" to byteArrayOf(0x03, 0x00, 0x08, 0x00),
                    "classes.dex" to ByteArray(0),
                ),
            )
            assertInstallFailure("InvalidApk") {
                ApkInstaller.verifyBaseApkStructure(emptyDexApk)
            }

            // Missing AndroidManifest.xml rejected.
            val noManifestApk = writeZipApk(
                tmpDir,
                "no-manifest.apk",
                mapOf("classes.dex" to "dex\n035\u0000".toByteArray()),
            )
            assertInstallFailure("InvalidApk") {
                ApkInstaller.verifyBaseApkStructure(noManifestApk)
            }

            // Corrupt non-ZIP payload rejected.
            val corruptFile = File(tmpDir, "corrupt.apk").apply { writeText("not a zip archive") }
            assertInstallFailure("InvalidApk") {
                ApkInstaller.verifyBaseApkStructure(corruptFile)
            }

            // Missing file rejected with FileNotFound.
            assertInstallFailure("FileNotFound") {
                ApkInstaller.verifyBaseApkStructure(File(tmpDir, "missing.apk"))
            }
        } finally {
            tmpDir.deleteRecursively()
        }
    }
}
