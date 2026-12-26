package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class DeviceHardwareInspectorV2Test {

    @Test
    fun `detects Snapdragon flagship SoCs and Hexagon HTP generations accurately`() {
        val cases = listOf(
            "SM8550" to "v73",
            "SM8650" to "v75",
            "SM8750" to "v79",
            "SM8850" to "v81",
            "SM8950" to "v85",
        )
        for ((soc, expectedHtp) in cases) {
            val profile = DeviceHardwareInspector.computeProfileV2(
                totalRamBytes = 16L * 1024L * 1024L * 1024L,
                availableRamBytes = 9L * 1024L * 1024L * 1024L,
                lowMemory = false,
                socModel = soc,
                hardware = "qcom",
                deviceModel = "Flagship $soc",
                cpuCores = 8,
                batteryPercent = 90,
                charging = false,
                thermalStatus = "nominal",
                vulkanSupported = true,
                ufsSequentialReadMbPerSec = 3800.0,
                androidApiLevel = 35,
            )
            assertTrue("Expected Qualcomm for $soc", profile.isQualcomm)
            assertTrue("Expected Snapdragon flagship for $soc", profile.isSnapdragonFlagship)
            assertFalse("Must not misclassify $soc as MediaTek", profile.isMediaTek)
            assertEquals(expectedHtp, profile.hexagonHtpGeneration)
            assertEquals(8192, profile.recommendedMaxContext)
            assertEquals(6, profile.optimalCpuThreads)
            assertTrue(profile.supportsFastGgmlEngine)
        }
    }

    @Test
    fun `detects Dimensity 9300 9400 9500 all-big-core flagships and 24GB RAM context tier`() {
        val dimensity9500 = DeviceHardwareInspector.computeProfileV2(
            totalRamBytes = 24L * 1024L * 1024L * 1024L,
            availableRamBytes = 14L * 1024L * 1024L * 1024L,
            lowMemory = false,
            socModel = "MT6993",
            hardware = "mt6993",
            deviceModel = "Dimensity 9500 Ultra",
            cpuCores = 8,
            batteryPercent = 82,
            charging = false,
            thermalStatus = "nominal",
            cpuInfoText = """
                processor	: 0
                Features	: fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics fphp asimdhp cpuid asimdrdm jscvt fcma lrcpc dcpop sha3 sm3 sm4 asimddp sha512 sve asimdfhm dit uscat ilrcpc flagm sb paca pacg dcpodp sve2 sveaes svepmull svebitperm svesha3 svesm4 flagm2 frint svei8mm svebf16 i8mm bf16 dgh bti sme sme2
            """.trimIndent(),
            nativeProbe = NativeHardwareProbeInfo(
                cpuIsa = "sme2 i8mm asimddp bf16",
                vulkanDeviceName = "Mali-G1 Ultra",
                vulkanAvailable = true,
                vulkanBlacklisted = false,
                recommendedCpuThreads = 6,
            ),
            totalStorageBytes = 512L * 1024L * 1024L * 1024L,
            availableStorageBytes = 210L * 1024L * 1024L * 1024L,
            ufsSequentialReadMbPerSec = 4150.0,
            androidApiLevel = 36,
        )

        assertTrue(dimensity9500.isMediaTek)
        assertTrue(dimensity9500.isDimensityFlagship)
        assertEquals("9500", dimensity9500.dimensityTier)
        assertTrue(dimensity9500.hasSme2)
        assertTrue(dimensity9500.hasI8mm)
        assertTrue(dimensity9500.hasDotProd)
        assertTrue(dimensity9500.hasBf16)
        assertEquals(listOf("sme2", "i8mm", "asimddp", "bf16"), dimensity9500.cpuIsaFeatures)
        assertTrue(dimensity9500.vulkanSupported)
        assertEquals("Mali-G1 Ultra", dimensity9500.vulkanDeviceName)
        assertFalse(dimensity9500.vulkanBlacklisted)
        assertEquals(16384, dimensity9500.recommendedMaxContext)
        assertEquals(6, dimensity9500.optimalCpuThreads)
    }

    @Test
    fun `cpuinfo parser uses exact whole-word matching and rejects substring false positives`() {
        val cpuInfo = """
            processor : 0
            BogoMIPS  : 26.00
            Features  : fp asimd svei8mm svebf16 asimddp_fake sme2_draft
            CPU part  : 0xd85
        """.trimIndent()
        val parsed = DeviceHardwareInspector.parseCpuInfoFeatures(cpuInfo)
        assertTrue("Substring tokens must not match exact ISA flags: $parsed", parsed.isEmpty())

        val valid = DeviceHardwareInspector.parseCpuInfoFeatures("Features : fp i8mm asimddp")
        assertEquals(setOf("i8mm", "asimddp"), valid)
    }

    @Test
    fun `UFS sequential read microbenchmark persists cache and invalidates on storage change`() = runBlocking {
        val dir = Files.createTempDirectory("linger-ufs-bench").toFile()
        try {
            val invocations = AtomicInteger(0)
            val runner = UfsSequentialReadRunner { _, _ ->
                invocations.incrementAndGet()
                3420.5
            }

            val first = UfsReadSpeedBenchmark.getOrMeasure(
                cacheDir = dir,
                fingerprint = "build-fp-1",
                totalStorageBytes = 256L * 1024L * 1024L * 1024L,
                sampleSizeBytes = 1024L * 1024L,
                runner = runner,
            )
            assertEquals(3420.5, first, 0.01)
            assertEquals(1, invocations.get())

            // Second call with identical fingerprint & storage hits cache without rerunning.
            val second = UfsReadSpeedBenchmark.getOrMeasure(
                cacheDir = dir,
                fingerprint = "build-fp-1",
                totalStorageBytes = 256L * 1024L * 1024L * 1024L,
                sampleSizeBytes = 1024L * 1024L,
                runner = runner,
            )
            assertEquals(3420.5, second, 0.01)
            assertEquals(1, invocations.get())

            // Fingerprint change invalidates cache and reruns benchmark.
            UfsReadSpeedBenchmark.getOrMeasure(
                cacheDir = dir,
                fingerprint = "build-fp-2",
                totalStorageBytes = 256L * 1024L * 1024L * 1024L,
                sampleSizeBytes = 1024L * 1024L,
                runner = runner,
            )
            assertEquals(2, invocations.get())
        } finally {
            dir.deleteRecursively()
        }
    }
}
