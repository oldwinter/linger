package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.INFER_PACK_BASE_PINNED_ENGINE_VERSION
import dev.oldwinter.lingerx.core.INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackErrorCode
import dev.oldwinter.lingerx.core.NativePackInstallSource
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackSpec
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.ondevice.DeviceHardwareProfile
import dev.oldwinter.lingerx.ondevice.DownloadPhase
import dev.oldwinter.lingerx.ondevice.DownloadPreflightResult
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.ExpertMemoryParkResult
import dev.oldwinter.lingerx.ondevice.HudSamplePhase
import dev.oldwinter.lingerx.ondevice.LiveInferenceHudSample
import dev.oldwinter.lingerx.ondevice.LocalChatMessage
import dev.oldwinter.lingerx.ondevice.LocalChatSession
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.LocalImageAttachment
import dev.oldwinter.lingerx.ondevice.LocalInferenceMetrics
import dev.oldwinter.lingerx.ondevice.ModelArtifactFormat
import dev.oldwinter.lingerx.ondevice.ModelArtifactRole
import dev.oldwinter.lingerx.ondevice.ModelArtifactSpec
import dev.oldwinter.lingerx.ondevice.ModelDownloadProgress
import dev.oldwinter.lingerx.ondevice.ModelTierBadge
import dev.oldwinter.lingerx.ondevice.OnDeviceEngineFamily
import dev.oldwinter.lingerx.ondevice.OnDeviceModelCatalog
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.OnDeviceSettingsConfig
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ondevice.ThinkingEffort
import dev.oldwinter.lingerx.ondevice.UfsReadSpeedTier
import dev.oldwinter.lingerx.ui.theme.TownDarkColors
import dev.oldwinter.lingerx.ui.theme.TownLightColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.file.Files
import javax.xml.parsers.DocumentBuilderFactory

class OnDeviceUiProjectionsTest {

    private fun gib(count: Long): Long = count * 1024L * 1024L * 1024L

    private fun parseStringsXml(relativePath: String): Map<String, String> {
        val candidates = listOf(
            File(relativePath),
            File("app/$relativePath"),
            File("mobile/android/app/$relativePath"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: error("Could not locate $relativePath from cwd=${File(".").absolutePath}")
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = doc.getElementsByTagName("string")
        val result = LinkedHashMap<String, String>()
        for (i in 0 until nodes.length) {
            val el = nodes.item(i)
            val name = el.attributes?.getNamedItem("name")?.nodeValue ?: continue
            result[name] = el.textContent.orEmpty()
        }
        return result
    }

    @Test
    fun `Simple mode strings across EN and zh-rCN contain zero forbidden geek jargon and zero legacy mode names`() {
        val enStrings = parseStringsXml("src/main/res/values/strings_ondevice.xml")
        val zhStrings = parseStringsXml("src/main/res/values-zh-rCN/strings_ondevice.xml")

        val simpleModeKeys = listOf(
            // Hardware Health Card (Simple)
            "ondevice_hw_card_title",
            "ondevice_hw_tier_flagship",
            "ondevice_hw_tier_high_mem",
            "ondevice_hw_tier_standard",
            "ondevice_hw_tier_constrained",
            "ondevice_hw_tier_engine_needed",
            "ondevice_hw_tier_engine_unavailable",
            "ondevice_hw_simple_line1_flagship",
            "ondevice_hw_simple_line1_high_mem",
            "ondevice_hw_simple_line1_standard",
            "ondevice_hw_simple_line1_constrained",
            "ondevice_hw_simple_line2_storage",
            "ondevice_hw_simple_line2_thermal",
            "ondevice_hw_simple_pack_cta",
            "ondevice_hw_simple_pack_ready",
            "ondevice_hw_simple_pack_busy",
            "ondevice_hw_simple_pack_install_ready",
            "ondevice_hw_simple_pack_permission",
            "ondevice_hw_simple_pack_retry",
            // Model Center (Simple)
            "ondevice_filter_fits",
            "ondevice_filter_all",
            "ondevice_scenario_fast_light",
            "ondevice_scenario_vision_ocr",
            "ondevice_scenario_flagship",
            "ondevice_scenario_ultra_35b",
            "ondevice_fluency_silky",
            "ondevice_fluency_smooth",
            "ondevice_fluency_usable",
            "ondevice_fluency_slow",
            "ondevice_fluency_too_large",
            "ondevice_fidelity_high_pick",
            "ondevice_fidelity_multimodal_pick",
            "ondevice_fidelity_ultra_preview",
            "ondevice_fidelity_imported",
            "ondevice_more_versions_show",
            "ondevice_more_versions_hide",
            "ondevice_model_simple_meta_fmt",
            "ondevice_model_simple_vision_meta_fmt",
            "ondevice_model_35b_12gb_simple_note",
            "ondevice_model_35b_8gb_simple_note",
            "ondevice_model_phase2_simple_note",
            "ondevice_dl_stage_weights",
            "ondevice_dl_stage_verifying",
            "ondevice_dl_stage_ready",
            "ondevice_dl_simple_progress_fmt",
            "ondevice_dl_simple_eta_fmt",
            "ondevice_dl_checksum_failed_simple",
            "ondevice_dl_failed_simple",
            "ondevice_dl_cancel_confirm_title",
            "ondevice_dl_cancel_confirm_body",
            "ondevice_dl_cancel_confirm_btn",
            // Preflight (Simple)
            "ondevice_preflight_title",
            "ondevice_preflight_subtitle",
            "ondevice_preflight_checking",
            "ondevice_preflight_storage_title",
            "ondevice_preflight_speed_title_simple",
            "ondevice_preflight_speed_fast_simple",
            "ondevice_preflight_speed_moderate_simple",
            "ondevice_preflight_speed_untested_simple",
            "ondevice_preflight_power_title",
            "ondevice_preflight_power_ok",
            "ondevice_preflight_battery_low_fmt",
            "ondevice_preflight_thermal_hot",
            "ondevice_preflight_ram_warn_title",
            "ondevice_preflight_ram_warn_simple",
            "ondevice_preflight_network_title",
            "ondevice_preflight_network_wifi",
            "ondevice_preflight_network_metered",
            "ondevice_preflight_network_blocked",
            // Live HUD & Load Stages (Simple)
            "ondevice_hud_simple_offline",
            "ondevice_hud_simple_thermal",
            "ondevice_hud_simple_loading",
            "ondevice_hud_simple_generating",
            "ondevice_hud_simple_no_model",
            "ondevice_load_stage_reading",
            "ondevice_load_stage_accel",
            "ondevice_load_stage_memory",
            "ondevice_chat_metrics_simple_done",
            "ondevice_chat_empty_simple_ready_tip",
            "ondevice_chat_empty_simple_import_btn",
            "ondevice_chat_source_switch_stopped",
            // Composer Thinking & VLM (Simple)
            "ondevice_thinking_capsule_prefix",
            "ondevice_thinking_off",
            "ondevice_thinking_light",
            "ondevice_thinking_standard",
            "ondevice_thinking_deep",
            "ondevice_vlm_res_256",
            "ondevice_vlm_res_512",
            "ondevice_vlm_res_1024",
            "ondevice_vlm_res_label",
            "ondevice_vlm_image_copy_error",
            "ondevice_vlm_image_too_large",
            "ondevice_vlm_image_invalid",
            // Boundary & Status Notice
            "ondevice_boundary_note",
            "ondevice_status_notice_storage_simple",
            "ondevice_edge_card_sub",
            "ondevice_edge_boundary_badge",
            // Phase 2 Track A Simple-mode keys (100% jargon-free)
            "ondevice_catalog_sub_simple",
            "ondevice_fidelity_daily_flagship_simple",
            "ondevice_fidelity_flagship_moe_simple",
            "ondevice_model_recommended_highlight_badge",
            "ondevice_model_8gb_gate_title",
            "ondevice_model_8gb_gate_simple_body",
            "ondevice_model_8gb_jump_spark_simple",
            "ondevice_model_12gb_q4_simple_note",
            "ondevice_model_12gb_jump_minicpm5_simple",
            "ondevice_model_q3k_drawer_show_simple",
            "ondevice_model_q3k_drawer_hide",
            "ondevice_model_q3k_title_simple",
            "ondevice_model_q3k_tradeoff_simple",
            "ondevice_model_q3k_confirm_checkbox_simple",
            "ondevice_model_q3k_download_btn",
            "ondevice_model_simple_parts_fmt",
            "ondevice_model_simple_parts_with_opt_fmt",
            "ondevice_preflight_40gb_simple_note",
            "ondevice_preflight_test_speed_btn",
            "ondevice_preflight_block_storage_simple",
            "ondevice_preflight_block_ram_simple",
            "ondevice_preflight_block_battery_simple",
            "ondevice_preflight_block_thermal_simple",
            "ondevice_preflight_block_optin_simple",
            "ondevice_preflight_block_coming_soon_simple",
            "ondevice_preflight_block_generic_simple",
            "ondevice_launch_preflight_title",
            "ondevice_launch_preflight_subtitle_simple",
            "ondevice_launch_preflight_ram_title",
            "ondevice_launch_preflight_ram_ok_simple",
            "ondevice_launch_preflight_ram_tight_simple",
            "ondevice_launch_preflight_ufs_slow_simple",
            "ondevice_launch_preflight_ufs_untested_simple",
            "ondevice_launch_preflight_continue_btn",
            "ondevice_launch_preflight_free_cache_simple",
            "ondevice_launch_preflight_lighter_simple",
            "ondevice_pack_upgrade_simple_title",
            "ondevice_pack_upgrade_simple_body",
            "ondevice_pack_upgrade_simple_btn",
            "ondevice_pack_upgrade_simple_busy",
            "ondevice_pack_upgrade_bundled_simple_body",
            "ondevice_pack_missing_moe_simple",
            "ondevice_hud_simple_memory_protected",
            // Phase 3 Track A Simple-mode keys (100% jargon-free)
            "ondevice_hw_unload_simple_btn",
            "ondevice_hw_dimensity_accel_simple",
            "ondevice_hex_pack_simple_title",
            "ondevice_hex_pack_simple_desc",
            "ondevice_hex_pack_simple_install_btn",
            "ondevice_hex_pack_simple_busy_fmt",
            "ondevice_hex_pack_simple_busy",
            "ondevice_hex_pack_simple_removing",
            "ondevice_hex_pack_simple_installed",
            "ondevice_hex_pack_simple_bundled",
            "ondevice_hex_pack_simple_remove_btn",
            "ondevice_hex_pack_simple_retry_btn",
            "ondevice_hex_pack_simple_err_network",
            "ondevice_hex_pack_simple_err_unsupported",
            "ondevice_hex_pack_simple_err_generic",
            "ondevice_htp_safe_simple_body",
            "ondevice_htp_safe_simple_btn",
            "ondevice_htp_safe_simple_busy",
            "ondevice_htp_safe_simple_recovered",
            "ondevice_htp_safe_simple_still_tripped",
            "ondevice_htp_safe_simple_failed",
            "ondevice_htp_safe_dismiss_a11y",
            "ondevice_engram_preflight_title_simple",
            "ondevice_engram_active_simple",
            "ondevice_engram_upgrade_simple",
            // Item 1666 infer_pack_base_arm64 missing-pack, removal, load-error & API 29 Simple-mode keys
            "ondevice_hw_api_below_simple_notice",
            "ondevice_launch_preflight_api_title",
            "ondevice_model_api_unsupported_badge_simple",
            "ondevice_model_needs_pack_badge_simple",
            "ondevice_pack_missing_simple_title",
            "ondevice_pack_missing_simple_body",
            "ondevice_pack_removing_simple_title",
            "ondevice_pack_removing_simple_body",
            "ondevice_pack_removing_simple_busy",
            "ondevice_pack_load_failed_simple_body",
            "ondevice_engram_missing_simple",
        )

        // Ensure all forbidden geek jargon tokens are caught by Simple-mode guard.
        for (jargonSample in listOf(
            "HTP active",
            "FastRPC session",
            "Hexagon accelerator",
            "IQ4_NL weights",
            "Engram offload",
            "Split APK install",
            "UFS 4 speed",
            "Use Q4 edition",
            "Use Q3 option",
            "Never Q2 downgrade",
            "12 GB RAM",
            "Avoid OOM crash",
            "MoE model",
            "25 tok/s",
            "SME2 enabled",
            "Vulkan GPU",
            "Android SDK",
            "ABI v3",
            "NPU backend",
            "KleidiAI kernel",
        )) {
            assertTrue(
                "Expected forbidden jargon to be caught in '$jargonSample'",
                OnDeviceUiProjections.findForbiddenSimpleJargon(jargonSample).isNotEmpty(),
            )
        }

        // Full 1:1 EN/zh-rCN key parity + 0 raw CJK in EN XML.
        assertEquals("EN and zh-rCN keys must match in order", enStrings.keys.toList(), zhStrings.keys.toList())
        val cjkRegex = Regex("""[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]""")
        for ((k, v) in enStrings) {
            assertFalse("EN key '$k' must contain 0 raw CJK characters: $v", cjkRegex.containsMatchIn(v))
        }

        // Scan ALL keys with `_simple` in their name plus explicit simpleModeKeys for 0 forbidden jargon.
        val allSimpleKeys = (simpleModeKeys + enStrings.keys.filter { it.contains("simple", ignoreCase = true) }).distinct()
        for (key in allSimpleKeys) {
            val enVal = enStrings[key]
            val zhVal = zhStrings[key]
            assertNotNull("Missing EN key $key", enVal)
            assertNotNull("Missing ZH key $key", zhVal)
            val enHits = OnDeviceUiProjections.findForbiddenSimpleJargon(enVal!!)
            val zhHits = OnDeviceUiProjections.findForbiddenSimpleJargon(zhVal!!)
            assertTrue("EN Simple key '$key' leaked jargon $enHits in: $enVal", enHits.isEmpty())
            assertTrue("ZH Simple key '$key' leaked jargon $zhHits in: $zhVal", zhHits.isEmpty())
        }

        // Verify sanitized model names leak ZERO technical jargon in Simple mode (including Q3_K).
        for (model in OnDeviceModelCatalog.curatedModels) {
            val simpleName = OnDeviceUiProjections.sanitizeSimpleModelName(model.displayName)
            val hits = OnDeviceUiProjections.findForbiddenSimpleJargon(simpleName)
            assertTrue("Sanitized name '$simpleName' leaked jargon $hits", hits.isEmpty())
        }

        // Verify neither locale hardcodes legacy Chinese mode labels (must use Daily / Engineering labels).
        val legacyModeNames = listOf("\u6781\u7B80\u6A21\u5F0F", "\u4E13\u5BB6\u6A21\u5F0F")
        for ((k, v) in enStrings + zhStrings) {
            for (legacy in legacyModeNames) {
                assertFalse("Key '$k' must not hardcode legacy mode label '$legacy'", v.contains(legacy))
            }
        }
    }

    @Test
    fun `Hardware health card projects flagship Dimensity, Vulkan fallback, and API below 29 accurately`() {
        val flagshipHw = DeviceHardwareProfile(
            totalRamBytes = gib(16),
            availableRamBytes = gib(9),
            socModel = "MT6993",
            isMediaTek = true,
            isDimensityFlagship = true,
            dimensityTier = "9500",
            hasSme2 = true,
            hasI8mm = true,
            hasDotProd = true,
            vulkanSupported = true,
            vulkanBlacklisted = false,
            totalStorageBytes = gib(512),
            availableStorageBytes = gib(180),
            ufsSequentialReadMbPerSec = 3850.0,
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val notInstalledPack = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)

        val proj = OnDeviceUiProjections.projectHardwareHealth(flagshipHw, notInstalledPack)
        assertEquals(OnDeviceUiProjections.HardwareHealthTier.FLAGSHIP, proj.tier)
        assertEquals("Dimensity 9500", proj.socDisplayLabel)
        assertEquals(listOf("Vulkan", "SME2", "i8mm", "dotprod"), proj.isaBadges)
        assertEquals(OnDeviceUiProjections.UfsSpeedTier.FAST_UFS4, proj.ufsTier)
        assertTrue(proj.showInferPackCtaInSimple)
        assertFalse(proj.vulkanSafeFallbackNotice)
        assertFalse(proj.apiBelowMinNotice)

        val installedPack = notInstalledPack.copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
        )
        val readyProj = OnDeviceUiProjections.projectHardwareHealth(flagshipHw, installedPack)
        assertTrue(readyProj.inferPackReady)
        assertFalse(readyProj.showInferPackCtaInSimple)

        val fallbackHw = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            availableRamBytes = gib(6),
            socModel = "SM8850",
            isQualcomm = true,
            isSnapdragonFlagship = true,
            hexagonHtpGeneration = "v81",
            vulkanSupported = true,
            vulkanBlacklisted = true,
            androidApiLevel = 28,
            supportsFastGgmlEngine = false,
        )
        val fallbackProj = OnDeviceUiProjections.projectHardwareHealth(fallbackHw, notInstalledPack)
        assertTrue(fallbackProj.vulkanSafeFallbackNotice)
        assertTrue(fallbackProj.apiBelowMinNotice)
        assertFalse(fallbackProj.showInferPackCtaInSimple)
        assertTrue(fallbackProj.isaBadges.contains("Vulkan Safe"))
        assertTrue(fallbackProj.isaBadges.contains("HTP v81"))
    }

    @Test
    fun dimensity9500AccelerationRequiresReadyEngine() {
        val hardware = DeviceHardwareProfile(
            totalRamBytes = gib(12), androidApiLevel = 35, supportsFastGgmlEngine = true,
            isMediaTek = true, isDimensityFlagship = true, dimensityTier = "9500", vulkanSupported = true,
        )
        val missing = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        val ready = missing.copy(phase = NativePackPhase.READY, installSource = NativePackInstallSource.SPLIT_INSTALLED)
        for (pack in listOf(
            missing, missing.copy(phase = NativePackPhase.DOWNLOADING),
            ready.copy(phase = NativePackPhase.DOWNLOADING), ready.copy(phase = NativePackPhase.REMOVING),
            ready.copy(engineVersion = "0.2.0"),
        )) {
            val card = OnDeviceUiProjections.projectHardwareHealth(hardware, pack)
            assertFalse(pack.phase.name, card.inferPackReady)
            assertFalse(pack.phase.name, card.isDimensityParallelAccelActive)
            for (colors in listOf(TownLightColors, TownDarkColors)) {
                val summary = resolveHardwareHealthSummary(card, colors)
                assertEquals(R.string.ondevice_hw_tier_engine_needed, summary.badgeRes)
                assertEquals(R.string.ondevice_hw_simple_line1_flagship_pending, summary.line1Res)
                assertEquals(colors.warn, summary.dotColor)
            }
        }
        val card = OnDeviceUiProjections.projectHardwareHealth(hardware, ready)
        assertTrue(card.inferPackReady)
        assertTrue(card.isDimensityParallelAccelActive)
        for (colors in listOf(TownLightColors, TownDarkColors)) {
            val summary = resolveHardwareHealthSummary(card, colors)
            assertEquals(R.string.ondevice_hw_tier_flagship, summary.badgeRes)
            assertEquals(R.string.ondevice_hw_simple_line1_flagship, summary.line1Res)
            assertEquals(colors.successDot, summary.dotColor)
        }
    }

    @Test
    fun hardwareTierCopyAndBadgeFollowPackReadiness() {
        val hardware = DeviceHardwareProfile(androidApiLevel = 35, supportsFastGgmlEngine = true)
        val missing = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        val ready = missing.copy(phase = NativePackPhase.READY, installSource = NativePackInstallSource.BUNDLED)
        for (colors in listOf(TownLightColors, TownDarkColors)) {
            fun checkTier(ramGb: Long, pendingLine: Int, installed: HardwareHealthSummary) {
                val phone = hardware.copy(totalRamBytes = gib(ramGb))
                fun summary(pack: NativePackUiState) =
                    resolveHardwareHealthSummary(OnDeviceUiProjections.projectHardwareHealth(phone, pack), colors)
                for (phase in NativePackPhase.entries) {
                    if (phase == NativePackPhase.READY || phase == NativePackPhase.UNSUPPORTED_DEVICE) continue
                    val pack = if (phase == NativePackPhase.REMOVING) ready.copy(phase = phase) else missing.copy(phase = phase)
                    assertEquals(
                        phase.name,
                        HardwareHealthSummary(R.string.ondevice_hw_tier_engine_needed, pendingLine, colors.warn),
                        summary(pack),
                    )
                }
                assertEquals(installed, summary(ready))
            }
            checkTier(12, R.string.ondevice_hw_simple_line1_high_mem_pending, HardwareHealthSummary(
                R.string.ondevice_hw_tier_high_mem, R.string.ondevice_hw_simple_line1_high_mem, colors.successDot,
            ))
            checkTier(8, R.string.ondevice_hw_simple_line1_standard_pending, HardwareHealthSummary(
                R.string.ondevice_hw_tier_standard, R.string.ondevice_hw_simple_line1_standard, colors.infoDot,
            ))
            checkTier(4, R.string.ondevice_hw_simple_line1_constrained_pending, HardwareHealthSummary(
                R.string.ondevice_hw_tier_constrained, R.string.ondevice_hw_simple_line1_constrained, colors.warn,
            ))
        }
    }

    @Test
    fun unsupportedHardwareShowsNeitherReadyNorInstallAdvice() {
        val hardware = DeviceHardwareProfile(totalRamBytes = gib(16), androidApiLevel = 35, supportsFastGgmlEngine = true)
        val missing = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        for ((phone, pack) in listOf(
            hardware.copy(androidApiLevel = 28, supportsFastGgmlEngine = false) to missing,
            hardware to missing.copy(phase = NativePackPhase.UNSUPPORTED_DEVICE),
        )) {
            val card = OnDeviceUiProjections.projectHardwareHealth(phone, pack)
            val summary = resolveHardwareHealthSummary(card, TownLightColors)
            assertEquals(R.string.ondevice_hw_tier_engine_unavailable, summary.badgeRes)
            assertEquals(R.string.ondevice_hw_simple_line1_engine_unavailable, summary.line1Res)
            assertEquals(TownLightColors.infoDot, summary.dotColor)
            assertFalse(card.showInferPackCtaInSimple)
        }
    }

    @Test
    fun `5-tier fluency and Q4-first honesty behave accurately across 8GB, 12GB, and 16GB devices`() {
        val spark4b = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
        val minicpmV = OnDeviceModelCatalog.findById("minicpm-v-4.7-1b-q4km")!!
        val minicpm5 = OnDeviceModelCatalog.findById("minicpm5-15b-a2.5b-q4")!!
        val qwen35b = OnDeviceModelCatalog.findById("qwen4-35b-a3b-q4")!!

        val phone8Gb = DeviceHardwareProfile(totalRamBytes = gib(8), availableRamBytes = gib(4))
        val phone12Gb = DeviceHardwareProfile(totalRamBytes = gib(12), availableRamBytes = gib(6))
        val phone16Gb = DeviceHardwareProfile(
            totalRamBytes = gib(16),
            availableRamBytes = gib(10),
            ufsSequentialReadMbPerSec = 3600.0,
        )

        // 8 GB phone: Spark 4B & MiniCPM-V fit; 35B Q4 is TOO_LARGE and explicitly blocked.
        val card8Spark = OnDeviceUiProjections.projectModelCard(spark4b, phone8Gb)
        val card8Vlm = OnDeviceUiProjections.projectModelCard(minicpmV, phone8Gb)
        val card8Qwen35 = OnDeviceUiProjections.projectModelCard(qwen35b, phone8Gb)
        assertTrue(card8Spark.fitsThisPhone)
        assertTrue(card8Vlm.fitsThisPhone)
        assertEquals(OnDeviceUiProjections.FluencyTier.TOO_LARGE, card8Qwen35.fluency)
        assertTrue(card8Qwen35.blockOnLowRam8Gb)
        assertFalse(card8Qwen35.show12GbElasticStreamingNotice)

        // 12 GB phone: 35B Q4 stays Q4 with honest ~35.2 GB / >=40 GB notice and 12 GB streaming window.
        val card12Mini15 = OnDeviceUiProjections.projectModelCard(minicpm5, phone12Gb)
        val card12Qwen35 = OnDeviceUiProjections.projectModelCard(qwen35b, phone12Gb)
        assertEquals(OnDeviceUiProjections.FluencyTier.USABLE, card12Mini15.fluency)
        assertEquals(OnDeviceUiProjections.FidelityBadgeKind.DAILY_FLAGSHIP_PICK, card12Mini15.fidelityBadge)
        assertEquals("~9.1 GB", card12Mini15.expectedStorageSummaryGb)
        assertEquals(OnDeviceUiProjections.FluencyTier.SLOW, card12Qwen35.fluency)
        assertEquals(OnDeviceUiProjections.FidelityBadgeKind.FLAGSHIP_MOE_Q4, card12Qwen35.fidelityBadge)
        assertTrue(card12Qwen35.show12GbElasticStreamingNotice)
        assertEquals("~35.2 GB", card12Qwen35.expectedStorageSummaryGb)
        assertEquals(40, card12Qwen35.recommendedFreeStorageGb)
        assertEquals(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID, card12Qwen35.recommendedAlternativeModelId)
        assertEquals(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID, card12Qwen35.storageSaverVariant?.id)

        // 16 GB flagship + fast UFS: 35B Q4 is SMOOTH.
        val card16Qwen35 = OnDeviceUiProjections.projectModelCard(qwen35b, phone16Gb)
        assertEquals(OnDeviceUiProjections.FluencyTier.SMOOTH, card16Qwen35.fluency)
        assertFalse(card16Qwen35.show12GbElasticStreamingNotice)
        assertFalse(card16Qwen35.blockOnLowRam8Gb)

        // Simple mode hides secondary variants behind disclosure while showing primary Q4 recommendations.
        val simpleDefault = OnDeviceUiProjections.filterAndGroupModels(
            models = OnDeviceModelCatalog.curatedModels,
            hardware = phone12Gb,
            filter = OnDeviceUiProjections.ModelCatalogFilter.FITS_PHONE,
            showSecondaryInSimple = false,
            interfaceMode = InterfaceMode.SIMPLE,
        ).flatMap { it.second }
        assertTrue(simpleDefault.any { it.spec.id == "spark-x2.6-4b-q4km" })
        assertTrue(simpleDefault.any { it.spec.id == "minicpm-v-4.7-1b-q4km" })
        assertTrue(simpleDefault.none { it.isSecondaryVariant })
        assertTrue(simpleDefault.all { it.fitsThisPhone })
        val fits8Gb = OnDeviceUiProjections.filterAndGroupModels(
            models = OnDeviceModelCatalog.curatedModels,
            hardware = phone8Gb,
            filter = OnDeviceUiProjections.ModelCatalogFilter.FITS_PHONE,
            showSecondaryInSimple = false,
            interfaceMode = InterfaceMode.SIMPLE,
        ).flatMap { it.second }
        assertTrue("8 GB Fits-this-phone must exclude TOO_LARGE 35B model", fits8Gb.none { it.spec.id == "qwen4-35b-a3b-q4" })
        assertTrue(
            OnDeviceUiProjections.countHiddenSecondaryModels(
                OnDeviceModelCatalog.curatedModels,
                phone12Gb,
                OnDeviceUiProjections.ModelCatalogFilter.FITS_PHONE,
            ) > 0,
        )
    }

    @Test
    fun `Download progress and 3-part preflight projections classify stages, checksum errors, and guardrails`() {
        val downloading = ModelDownloadProgress(
            modelId = "minicpm-v-4.7-1b-q4km",
            phase = DownloadPhase.DOWNLOADING,
            downloadedBytes = 850L * 1024L * 1024L,
            totalBytes = 1700L * 1024L * 1024L,
            bytesPerSecond = 25L * 1024L * 1024L,
            etaSeconds = 34L,
            completedArtifactCount = 0,
            totalArtifactCount = 2,
            verifyingChecksum = false,
        )
        val dlProj = OnDeviceUiProjections.projectDownloadProgress(downloading)
        assertEquals(OnDeviceUiProjections.DownloadStageKind.DOWNLOADING_WEIGHTS, dlProj.stage)
        assertEquals(1, dlProj.activeArtifactIndex)
        assertEquals(2, dlProj.totalArtifacts)
        assertEquals(50, dlProj.percent)
        assertEquals("34s", dlProj.etaLabel)
        assertEquals("25 MB/s", dlProj.expertSpeedLabel)

        val verifying = downloading.copy(verifyingChecksum = true)
        assertEquals(
            OnDeviceUiProjections.DownloadStageKind.VERIFYING_INTEGRITY,
            OnDeviceUiProjections.projectDownloadProgress(verifying).stage,
        )

        val checksumErr = ModelDownloadProgress(
            modelId = "spark-x2.6-4b-q4km",
            phase = DownloadPhase.FAILED,
            errorMessage = "SHA-256 verification failed; purged corrupt file",
        )
        val errProj = OnDeviceUiProjections.projectDownloadProgress(checksumErr)
        assertEquals(OnDeviceUiProjections.DownloadStageKind.FAILED_CHECKSUM, errProj.stage)
        assertTrue(errProj.isChecksumFailure)

        val preflightResult = DownloadPreflightResult(
            allowed = false,
            requiredFreeBytes = gib(8),
            availableFreeBytes = gib(20),
            blockReason = "Wi-Fi-only downloads enabled",
            ufsAdvisory = "Below 2500 MB/s",
        )
        val preflightProj = OnDeviceUiProjections.projectPreflight(
            result = preflightResult,
            hardware = DeviceHardwareProfile(ufsSequentialReadMbPerSec = 1600.0),
            isMeteredNetwork = true,
            wifiOnlyEnabled = true,
        )
        assertTrue(preflightProj.storageOk)
        assertEquals(OnDeviceUiProjections.UfsSpeedTier.GOOD_UFS3, preflightProj.ufsTier)
        assertTrue(preflightProj.isMeteredNetwork)
        assertTrue(preflightProj.wifiOnlyEnabled)
        assertFalse(preflightProj.allowed)
    }

    @Test
    fun `Live HUD projections format real-time samples, idle metrics fallback, thermal pacing, and staged load`() {
        val hwWarm = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            availableRamBytes = gib(6),
            thermalStatus = "fair",
            vulkanSupported = true,
            hasSme2 = true,
        )
        val liveState = OnDeviceUiState(
            hardware = hwWarm,
            loadedModelId = OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
            activeEngineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            activeBackendLabel = "Vulkan + SME2",
            liveHud = LiveInferenceHudSample(
                phase = HudSamplePhase.DECODE,
                ttftMs = 420L,
                prefillTokPerSec = 285.4,
                decodeTokPerSec = 26.8,
                promptTokens = 512,
                generatedTokens = 128,
                contextCapacityTokens = 8192,
                rssMb = 3680,
                kvCacheMb = 320,
                activeBackendDetail = "Vulkan + SME2",
                thermalStatus = "fair",
                flashMoeCacheHitRate = 0.87,
                ioStallMs = 2.4,
                residentExpertsMb = 2100,
                parkedExpertsMb = 520,
                specAcceptRate = 0.76,
                memoryTrimState = "normal",
                lastParkElapsedMs = 8L,
            ),
        )

        // Simple mode detects warm thermal state and shows auto-pacing reassurance.
        assertEquals(
            OnDeviceUiProjections.LiveHudSimpleStatus.THERMAL_PACING,
            OnDeviceUiProjections.projectLiveHudSimple(liveState),
        )

        // Expert mode exposes exact tabular telemetry & MoE hit-rate % for elastic MoE.
        val expert = OnDeviceUiProjections.projectLiveHudExpert(liveState)
        assertEquals("0.42s", expert.ttftLabel)
        assertEquals("285.4", expert.prefillTokSecLabel)
        assertEquals("26.8", expert.decodeTokSecLabel)
        assertEquals("Vulkan + SME2", expert.backendPill)
        assertEquals(3680, expert.rssMb)
        assertEquals(320, expert.kvCacheMb)
        assertEquals(640, expert.contextUsedTokens)
        assertEquals(8192, expert.contextCapacityTokens)
        assertTrue(expert.isElasticMoeActive)
        assertEquals(87, expert.flashMoeHitRatePct)
        assertEquals(2100, expert.residentExpertsMb)
        assertEquals(520, expert.parkedExpertsMb)
        assertEquals(76, expert.specAcceptRatePct)
        assertEquals(8L, expert.lastParkElapsedMs)
        assertTrue(expert.canManualParkExpertMemory)
        assertTrue(expert.hasTelemetrySample)

        // Idle fallback to last assistant message metrics when liveHud is null.
        val idleSession = LocalChatSession(
            id = "local_chat_1",
            title = "Test",
            createdAtMs = 1L,
            updatedAtMs = 2L,
            messages = listOf(
                LocalChatMessage(
                    id = "a1",
                    role = "assistant",
                    content = "Hello",
                    metrics = LocalInferenceMetrics(
                        ttftMs = 310L,
                        prefillTokensPerSecond = 210.0,
                        tokensPerSecond = 22.5,
                        rssMb = 3100,
                        kvCacheMb = 240,
                        backendLabel = "LiteRT GPU",
                    ),
                ),
            ),
        )
        val idleState = OnDeviceUiState(
            hardware = DeviceHardwareProfile(totalRamBytes = gib(12), thermalStatus = "nominal"),
            loadedModelId = "spark-x2.6-4b-q4km",
            sessions = listOf(idleSession),
            activeSessionId = "local_chat_1",
            liveHud = null,
        )
        val idleExpert = OnDeviceUiProjections.projectLiveHudExpert(idleState)
        assertEquals("0.31s", idleExpert.ttftLabel)
        assertEquals("210.0", idleExpert.prefillTokSecLabel)
        assertEquals("22.5", idleExpert.decodeTokSecLabel)
        assertEquals("LiteRT GPU", idleExpert.backendPill)
        assertNull(idleExpert.flashMoeHitRatePct)

        // Staged model load progression.
        assertEquals(OnDeviceUiProjections.ModelLoadStage.READING_WEIGHTS, OnDeviceUiProjections.resolveLoadStage(200L))
        assertEquals(OnDeviceUiProjections.ModelLoadStage.INITIALIZING_ACCELERATOR, OnDeviceUiProjections.resolveLoadStage(1800L))
        assertEquals(OnDeviceUiProjections.ModelLoadStage.PREPARING_MEMORY, OnDeviceUiProjections.resolveLoadStage(3200L))
    }

    @Test
    fun `Thinking depth and VLM vision visibility and resolution tiers map cleanly to B2 contracts`() {
        val visionState = OnDeviceUiState(
            config = OnDeviceSettingsConfig(
                activeSource = LocalExecutionSource.ON_DEVICE_LITERT,
                selectedModelId = "minicpm-v-4.7-1b-q4km",
                thinkingEffort = ThinkingEffort.HIGH,
                visionResolution = 1024,
            ),
        )
        assertTrue(OnDeviceUiProjections.activeModelSupportsVision(visionState))
        assertFalse(OnDeviceUiProjections.activeModelSupportsThinking(visionState))
        assertEquals(ThinkingEffort.HIGH, OnDeviceUiProjections.resolveEffectiveThinkingEffort(visionState))

        val sparkState = OnDeviceUiState(
            config = OnDeviceSettingsConfig(
                activeSource = LocalExecutionSource.ON_DEVICE_LITERT,
                selectedModelId = "spark-x2.6-4b-q4km",
                thinkingEffort = ThinkingEffort.LOW,
            ),
        )
        assertFalse(OnDeviceUiProjections.activeModelSupportsVision(sparkState))
        assertTrue(OnDeviceUiProjections.activeModelSupportsThinking(sparkState))
        assertEquals(ThinkingEffort.LOW, OnDeviceUiProjections.resolveEffectiveThinkingEffort(sparkState))

        val serverState = visionState.copy(
            config = visionState.config.copy(activeSource = LocalExecutionSource.LOCAL_OPENAI_SERVER),
        )
        assertFalse(OnDeviceUiProjections.activeModelSupportsVision(serverState))
        assertFalse(OnDeviceUiProjections.activeModelSupportsThinking(serverState))

        // Resolution tier normalization (256 / 512 / 1024)
        assertEquals(
            OnDeviceUiProjections.VisionResolutionTier.STANDARD_256,
            OnDeviceUiProjections.VisionResolutionTier.fromEdge(256),
        )
        assertEquals(
            OnDeviceUiProjections.VisionResolutionTier.BALANCED_512,
            OnDeviceUiProjections.VisionResolutionTier.fromEdge(512),
        )
        assertEquals(
            OnDeviceUiProjections.VisionResolutionTier.HD_OCR_1024,
            OnDeviceUiProjections.VisionResolutionTier.fromEdge(1024),
        )

        // Legacy enableThinking fallback
        val legacyOff = OnDeviceUiState(
            config = OnDeviceSettingsConfig(enableThinking = false, thinkingEffort = null),
        )
        val legacyOn = OnDeviceUiState(
            config = OnDeviceSettingsConfig(enableThinking = true, thinkingEffort = null),
        )
        assertEquals(ThinkingEffort.NONE, OnDeviceUiProjections.resolveEffectiveThinkingEffort(legacyOff))
        assertEquals(ThinkingEffort.MEDIUM, OnDeviceUiProjections.resolveEffectiveThinkingEffort(legacyOn))
    }

    @Test
    fun `copyStreamToLocalImageCache enforces 16MiB bound, non-empty, valid bounds, and cleans temp files on failure`() {
        val dir = Files.createTempDirectory("linger-vlm-img-test").toFile()
        try {
            // 1. Oversize stream (> cap) is aborted and temp file is deleted.
            val overLimitBytes = ByteArray(1024 + 64) { 0x42 }
            val tooLarge = copyStreamToLocalImageCache(
                input = ByteArrayInputStream(overLimitBytes),
                cacheImagesDir = dir,
                mimeType = "image/jpeg",
                maxEdge = 512,
                maxBytes = 1024L,
                boundsDecoder = { 640 to 480 },
            )
            assertEquals(PickedImageCopyResult.TooLarge, tooLarge)
            assertEquals("Oversize failure must leave 0 temp files", 0, dir.listFiles()?.size ?: 0)
            assertEquals(16L * 1024L * 1024L, MAX_PICKED_IMAGE_BYTES)

            // 2. Zero-byte stream is rejected and temp file is deleted.
            val emptyRes = copyStreamToLocalImageCache(
                input = ByteArrayInputStream(ByteArray(0)),
                cacheImagesDir = dir,
                mimeType = "image/png",
                maxEdge = 512,
                boundsDecoder = { 640 to 480 },
            )
            assertEquals(PickedImageCopyResult.InvalidImage, emptyRes)
            assertEquals("Empty stream failure must leave 0 temp files", 0, dir.listFiles()?.size ?: 0)

            // 3. Invalid/non-image file (zero or null bounds) is rejected and temp file is deleted.
            val bogusBytes = "not a real image".toByteArray()
            val badBounds = copyStreamToLocalImageCache(
                input = ByteArrayInputStream(bogusBytes),
                cacheImagesDir = dir,
                mimeType = "image/png",
                maxEdge = 1024,
                boundsDecoder = { null },
            )
            assertEquals(PickedImageCopyResult.InvalidImage, badBounds)
            assertEquals("Invalid image bounds must leave 0 temp files", 0, dir.listFiles()?.size ?: 0)

            val zeroBounds = copyStreamToLocalImageCache(
                input = ByteArrayInputStream(bogusBytes),
                cacheImagesDir = dir,
                mimeType = "image/png",
                maxEdge = 1024,
                boundsDecoder = { 0 to 0 },
            )
            assertEquals(PickedImageCopyResult.InvalidImage, zeroBounds)
            assertEquals(0, dir.listFiles()?.size ?: 0)

            // 4. Valid image succeeds and preserves cached file.
            val validPayload = ByteArray(256) { (it % 127).toByte() }
            val ok = copyStreamToLocalImageCache(
                input = ByteArrayInputStream(validPayload),
                cacheImagesDir = dir,
                mimeType = "image/png",
                maxEdge = 1024,
                boundsDecoder = { 1024 to 768 },
            )
            assertTrue("Expected Success, got $ok", ok is PickedImageCopyResult.Success)
            val saved = File((ok as PickedImageCopyResult.Success).attachment.path)
            assertTrue(saved.isFile)
            assertEquals(256L, saved.length())
            assertEquals("image/png", ok.attachment.mimeType)
            assertEquals(1024, ok.attachment.maxEdge)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `VLM attachment eviction and vision-loss cleanup delete unsent temp files while preserving history`() {
        val dir = Files.createTempDirectory("linger-vlm-evict-test").toFile()
        try {
            val files = (1..5).map { idx ->
                File(dir, "img_$idx.jpg").apply { writeBytes(byteArrayOf(1, 2, 3)) }
            }
            val atts = files.map { LocalImageAttachment(path = it.absolutePath, mimeType = "image/jpeg", maxEdge = 512) }

            // Mark img_1 as referenced in persisted chat history so cleanup must never delete it.
            val historySessions = listOf(
                LocalChatSession(
                    id = "local_chat_h1",
                    title = "History",
                    createdAtMs = 1L,
                    updatedAtMs = 2L,
                    messages = listOf(
                        LocalChatMessage(
                            id = "u1",
                            role = "user",
                            content = "Saved",
                            imageAttachments = listOf(atts[0]),
                        ),
                    ),
                ),
            )
            val referenced = OnDeviceUiProjections.collectReferencedHistoryImagePaths(historySessions)

            // Append 5th image over 4-image cap -> img_1 is evicted from pending list, but kept on disk because in history.
            val (retained1, evicted1) = OnDeviceUiProjections.appendPendingAttachmentBounded(
                current = atts.take(4),
                added = atts[4],
                maxCount = 4,
            )
            assertEquals(4, retained1.size)
            assertEquals(listOf(atts[0]), evicted1)
            OnDeviceUiProjections.deleteUnreferencedCachedImages(evicted1, referenced, retained1.map { it.path }.toSet())
            assertTrue("History-referenced image must not be deleted", files[0].exists())

            // Now clear all remaining unsent images (simulating switch to non-vision model) -> img_2..img_5 deleted!
            val deleted = OnDeviceUiProjections.deleteUnreferencedCachedImages(retained1, referenced)
            assertEquals(4, deleted)
            assertTrue("History image remains intact", files[0].exists())
            for (i in 1..4) {
                assertFalse("Unsent temp file img_${i + 1} must be deleted", files[i].exists())
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `Preflight projection gates one-time cellular override on battery thermal storage and flags TOO_LARGE RAM`() {
        val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
        val phone4Gb = DeviceHardwareProfile(
            totalRamBytes = gib(4),
            availableRamBytes = gib(2),
            batteryPercent = 10,
            charging = false,
            thermalStatus = "nominal",
        )
        // Metered + Wi-Fi-only + low battery -> cellular override MUST be disabled!
        val blockedResult = DownloadPreflightResult(
            allowed = false,
            requiredFreeBytes = gib(6),
            availableFreeBytes = gib(20),
            blockReason = "Battery is low (10%)",
            storageOk = true,
            wifiBlocked = true,
            batteryOk = false,
            thermalOk = true,
        )
        val blockedProj = OnDeviceUiProjections.projectPreflight(
            result = blockedResult,
            hardware = phone4Gb,
            isMeteredNetwork = true,
            wifiOnlyEnabled = true,
            spec = spark,
        )
        assertFalse("Cellular override must stay disabled when battery guard fails", blockedProj.canOverrideMeteredOnce)
        assertTrue("4 GB phone must trigger TOO_LARGE RAM advisory for Spark 4B", blockedProj.isTooLargeForRam)

        // Metered + Wi-Fi-only only (storage, battery, thermal all OK) -> one-time cellular override allowed!
        val wifiOnlyBlocked = DownloadPreflightResult(
            allowed = false,
            requiredFreeBytes = gib(6),
            availableFreeBytes = gib(20),
            blockReason = "Wi-Fi-only downloads enabled",
            storageOk = true,
            wifiBlocked = true,
            batteryOk = true,
            thermalOk = true,
        )
        val okOverrideProj = OnDeviceUiProjections.projectPreflight(
            result = wifiOnlyBlocked,
            hardware = DeviceHardwareProfile(totalRamBytes = gib(12), batteryPercent = 80, thermalStatus = "nominal"),
            isMeteredNetwork = true,
            wifiOnlyEnabled = true,
            spec = spark,
        )
        assertTrue(okOverrideProj.canOverrideMeteredOnce)
        assertFalse(okOverrideProj.isTooLargeForRam)

        // P3-1 statusNotice jargon detection
        assertTrue(OnDeviceUiProjections.statusNoticeContainsTechnicalJargon("Storage speed 900 MB/s below 2500 MB/s for MoE"))
        assertFalse(OnDeviceUiProjections.statusNoticeContainsTechnicalJargon("Ready to chat offline"))
    }

    @Test
    fun `Phase 2 8GB gate recommends Spark-X2_6-4B and 12GB folds Q3_K behind manual opt-in without silent Q2 downgrade`() {
        val phone8Gb = DeviceHardwareProfile(totalRamBytes = gib(8), availableRamBytes = gib(3))
        val phone12Gb = DeviceHardwareProfile(totalRamBytes = gib(12), availableRamBytes = gib(6))
        val qwen4Q4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val qwen4Q3k = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID)!!

        // 8 GB device: Qwen4-35B blocked with Spark-X2.6-4B recommendation and NO Q3_K storage-saver drawer.
        val card8 = OnDeviceUiProjections.projectModelCard(qwen4Q4, phone8Gb)
        assertTrue(card8.blockOnLowRam8Gb)
        assertEquals(OnDeviceModelCatalog.SPARK_X2_6_4B_ID, card8.recommendedAlternativeModelId)
        assertNull("8 GB device must not expose Q3_K opt-in drawer for blocked 35B", card8.storageSaverVariant)

        // Top-level catalog folds manualOptInOnly Q3_K under parent Qwen4-35B Q4 card (never top-level).
        val topLevel12 = OnDeviceUiProjections.filterAndGroupModels(
            models = OnDeviceModelCatalog.curatedModels,
            hardware = phone12Gb,
            filter = OnDeviceUiProjections.ModelCatalogFilter.ALL,
            showSecondaryInSimple = true,
            interfaceMode = InterfaceMode.EXPERT,
        ).flatMap { it.second }
        assertTrue("Q3_K must be folded inside parent card, not top-level", topLevel12.none { it.spec.id == qwen4Q3k.id })
        val parentCard12 = topLevel12.first { it.spec.id == qwen4Q4.id }
        assertEquals(qwen4Q3k.id, parentCard12.storageSaverVariant?.id)
        assertEquals(2, parentCard12.requiredArtifactCount)
        assertEquals(1, parentCard12.optionalArtifactCount)

        // Manual opt-in checkbox is required before proceeding with Q3_K.
        val unchecked = OnDeviceUiProjections.projectQ3kManualOptIn(qwen4Q3k, phone12Gb, confirmedByUser = false)
        assertFalse("Unchecked Q3_K must not allow download/select", unchecked.canProceed)
        val checked12 = OnDeviceUiProjections.projectQ3kManualOptIn(qwen4Q3k, phone12Gb, confirmedByUser = true)
        assertTrue("Checked Q3_K on 12 GB device allows proceeding", checked12.canProceed)
        assertEquals("~30.9 GB", checked12.storageSummaryGb)
        val checked8 = OnDeviceUiProjections.projectQ3kManualOptIn(qwen4Q3k, phone8Gb, confirmedByUser = true)
        assertFalse("Even checked Q3_K remains blocked on 8 GB device", checked8.canProceed)

        // resolveDownloadRequestSpec enforces manual opt-in and blocks Q2/IQ2 fail-closed.
        assertEquals(qwen4Q4.id, OnDeviceUiProjections.resolveDownloadRequestSpec(qwen4Q4.id, explicitOptInConfirmed = false)?.id)
        assertNull("Direct Q3_K request without explicit confirmation must be rejected", OnDeviceUiProjections.resolveDownloadRequestSpec(qwen4Q3k.id, explicitOptInConfirmed = false))
        assertEquals(qwen4Q3k.id, OnDeviceUiProjections.resolveDownloadRequestSpec(qwen4Q3k.id, explicitOptInConfirmed = true)?.id)
        assertNull("Forbidden Q2 quant must be rejected fail-closed", OnDeviceUiProjections.resolveDownloadRequestSpec("qwen4-35b-UD-Q2_K_XL", explicitOptInConfirmed = true))
        assertNull("Forbidden IQ2 quant must be rejected fail-closed", OnDeviceUiProjections.resolveDownloadRequestSpec("qwen4-35b-IQ2_XS", explicitOptInConfirmed = true))
    }

    @Test
    fun `Launch preflight projection flags slow UFS, tight RAM, 8GB block, and outdated v0_1_0 infer pack`() {
        val qwen4Q4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val spark4b = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
        val oldPackV010 = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64).copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = "0.1.0",
            installedSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        val newPackV030 = oldPackV010.copy(engineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION)

        // 1. 12 GB with slow UFS2, tight available RAM, and v0.1.0 pack -> requires confirmation with recovery options.
        val slowTight12Gb = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            availableRamBytes = gib(3),
            ufsSequentialReadMbPerSec = 900.0,
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val launchSlow = OnDeviceUiProjections.projectLaunchPreflight(
            spec = qwen4Q4,
            hardware = slowTight12Gb,
            inferPack = oldPackV010,
            loadedModelSpec = spark4b,
        )
        assertTrue(launchSlow.allowed)
        assertTrue(launchSlow.requiresConfirmation)
        assertEquals(UfsReadSpeedTier.SLOW_UFS2, launchSlow.ufsTier)
        assertTrue(launchSlow.ufsWarning)
        assertTrue(launchSlow.tightMemoryWarning)
        assertTrue(launchSlow.needsInferPackUpgrade)
        assertTrue(launchSlow.canFreeMemoryAction)
        assertEquals(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID, launchSlow.recommendedAlternativeModelId)

        // 2. 8 GB device -> hard blocked on launch, recommending Spark-X2.6-4B.
        val phone8Gb = DeviceHardwareProfile(totalRamBytes = gib(8), availableRamBytes = gib(4), androidApiLevel = 35, supportsFastGgmlEngine = true)
        val launch8 = OnDeviceUiProjections.projectLaunchPreflight(qwen4Q4, phone8Gb, newPackV030)
        assertFalse(launch8.allowed)
        assertTrue(launch8.blockedByLowRam8Gb)
        assertTrue(launch8.requiresConfirmation)
        assertEquals(OnDeviceModelCatalog.SPARK_X2_6_4B_ID, launch8.recommendedAlternativeModelId)

        // 3. 16 GB UFS4 + ample free RAM + v0.3.0 pack -> no confirmation sheet needed!
        val healthy16Gb = DeviceHardwareProfile(
            totalRamBytes = gib(16),
            availableRamBytes = gib(11),
            ufsSequentialReadMbPerSec = 3600.0,
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val launchHealthy = OnDeviceUiProjections.projectLaunchPreflight(qwen4Q4, healthy16Gb, newPackV030)
        assertTrue(launchHealthy.allowed)
        assertFalse(launchHealthy.requiresConfirmation)
        assertFalse(launchHealthy.ufsWarning)
        assertFalse(launchHealthy.tightMemoryWarning)
        assertFalse(launchHealthy.needsInferPackUpgrade)
    }

    @Test
    fun `HUD honesty never fabricates parked state or elastic release button for dense models or MiniCPM5`() {
        val hw12 = DeviceHardwareProfile(totalRamBytes = gib(12), availableRamBytes = gib(6), thermalStatus = "nominal")
        val bogusElasticSample = LiveInferenceHudSample(
            phase = HudSamplePhase.COMPLETE,
            ttftMs = 180L,
            prefillTokPerSec = 310.0,
            decodeTokPerSec = 24.5,
            rssMb = 5400,
            kvCacheMb = 256,
            flashMoeCacheHitRate = 0.88,
            ioStallMs = 3.2,
            residentExpertsMb = 1800,
            parkedExpertsMb = 600,
            specAcceptRate = 0.0,
            memoryTrimState = "budget_parked",
            lastParkElapsedMs = 9L,
        )

        // 1. MiniCPM5-15B-A2.5B (GGUF_SINGLE) MUST NEVER show parked state, elastic expert metrics, or release button,
        //    nor bleed an older assistant turn's specAcceptRate when liveHud reports 0.0.
        val prevSpecSession = LocalChatSession(
            id = "s_prev",
            title = "Prev",
            createdAtMs = 1L,
            updatedAtMs = 2L,
            messages = listOf(
                LocalChatMessage(
                    id = "a_prev",
                    role = "assistant",
                    content = "hi",
                    metrics = LocalInferenceMetrics(specAcceptRate = 0.74),
                ),
            ),
        )
        val miniCpm5State = OnDeviceUiState(
            hardware = hw12,
            loadedModelId = OnDeviceModelCatalog.MINICPM5_15B_Q4_ID,
            sessions = listOf(prevSpecSession),
            activeSessionId = prevSpecSession.id,
            liveHud = bogusElasticSample,
        )
        assertFalse(OnDeviceUiProjections.isElasticMoeActive(miniCpm5State))
        val miniHud = OnDeviceUiProjections.projectLiveHudExpert(miniCpm5State)
        assertFalse(miniHud.isElasticMoeActive)
        assertFalse(miniHud.canManualParkExpertMemory)
        assertNull(miniHud.flashMoeHitRatePct)
        assertNull(miniHud.residentExpertsMb)
        assertNull(miniHud.parkedExpertsMb)
        assertNull(miniHud.ioStallMs)
        assertNull(miniHud.specAcceptRatePct)
        assertNull(miniHud.lastParkElapsedMs)
        assertEquals("normal", miniHud.memoryTrimState)
        assertEquals(
            OnDeviceUiProjections.LiveHudSimpleStatus.OFFLINE_READY,
            OnDeviceUiProjections.projectLiveHudSimple(miniCpm5State),
        )

        // 2. Single-file dense Spark-X2.6-4B MUST NEVER show parked state or release button.
        val sparkState = miniCpm5State.copy(loadedModelId = OnDeviceModelCatalog.SPARK_X2_6_4B_ID)
        assertFalse(OnDeviceUiProjections.isElasticMoeActive(sparkState))
        val sparkHud = OnDeviceUiProjections.projectLiveHudExpert(sparkState)
        assertFalse(sparkHud.canManualParkExpertMemory)
        assertEquals("normal", sparkHud.memoryTrimState)

        // 3. Dedicated Flash-MoE bundle (or sharded Qwen4 emitting real elastic telemetry) DOES enable elastic HUD & Simple memory self-protection!
        val flashMoeSpec = OnDeviceModelSpec(
            id = "imported-flash-moe",
            displayName = "Imported Flash-MoE",
            family = "Qwen4",
            fileName = "qwen4.gguf",
            expectedSizeBytes = gib(30),
            estimatedRamMb = 8000,
            defaultContextTokens = 16384,
            quantization = "Q4_K_M",
            tier = ModelTierBadge.IMPORTED,
            isImported = true,
            artifactFormat = ModelArtifactFormat.GGUF_FLASH_MOE_BUNDLE,
            artifacts = listOf(
                ModelArtifactSpec(role = ModelArtifactRole.WEIGHTS, fileName = "qwen4.gguf"),
                ModelArtifactSpec(role = ModelArtifactRole.EXPERTS_INDEX, fileName = "experts_manifest.json"),
            ),
        )
        val elasticState = OnDeviceUiState(
            hardware = hw12,
            importedModels = listOf(flashMoeSpec),
            loadedModelId = flashMoeSpec.id,
            liveHud = bogusElasticSample.copy(specAcceptRate = 0.72),
        )
        assertTrue(OnDeviceUiProjections.isElasticMoeActive(elasticState))
        val elasticHud = OnDeviceUiProjections.projectLiveHudExpert(elasticState)
        assertTrue(elasticHud.canManualParkExpertMemory)
        assertEquals(88, elasticHud.flashMoeHitRatePct)
        assertEquals(1800, elasticHud.residentExpertsMb)
        assertEquals(600, elasticHud.parkedExpertsMb)
        assertEquals(3.2, elasticHud.ioStallMs!!, 0.01)
        assertEquals(72, elasticHud.specAcceptRatePct)
        assertEquals("budget_parked", elasticHud.memoryTrimState)
        assertEquals(9L, elasticHud.lastParkElapsedMs)
        assertEquals(
            OnDeviceUiProjections.LiveHudSimpleStatus.MEMORY_SELF_PROTECTED,
            OnDeviceUiProjections.projectLiveHudSimple(elasticState),
        )

        // 4. Manual park feedback projection (parking / success / error).
        assertEquals(
            OnDeviceUiProjections.ManualParkFeedbackKind.PARKING,
            OnDeviceUiProjections.projectManualParkFeedback(null, inProgress = true).kind,
        )
        val okPark = OnDeviceUiProjections.projectManualParkFeedback(
            ExpertMemoryParkResult(ok = true, freedMb = 1200, remainingResidentMb = 400, elapsedMs = 7L, evictedSlabs = 48),
            inProgress = false,
        )
        assertEquals(OnDeviceUiProjections.ManualParkFeedbackKind.SUCCESS, okPark.kind)
        assertEquals(1200, okPark.freedMb)
        assertEquals(400, okPark.remainingResidentMb)
        assertEquals(7L, okPark.elapsedMs)
        val errPark = OnDeviceUiProjections.projectManualParkFeedback(
            ExpertMemoryParkResult(ok = false, error = "busy"),
            inProgress = false,
        )
        assertEquals(OnDeviceUiProjections.ManualParkFeedbackKind.ERROR, errPark.kind)
        assertEquals("busy", errPark.errorMessage)
    }

    @Test
    fun `Infer pack v0_1_0 and v0_2_0 to v0_3_0 upgrade guidance detects outdated versions, 16KB alignment, and up-to-date state`() {
        val hwApi35 = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val oldV010 = NativePackUiState(
            packId = NativePackSpec.INFER_PACK_BASE_ARM64.id,
            splitName = NativePackSpec.INFER_PACK_BASE_ARM64.splitName,
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = "0.1.0",
            installedSha256 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        )
        val upgradeFromV010 = OnDeviceUiProjections.projectInferPackGuidance(hwApi35, oldV010)
        assertEquals(OnDeviceUiProjections.InferPackUpgradeStatus.UPGRADE_AVAILABLE, upgradeFromV010.status)
        assertTrue(upgradeFromV010.needsUpgrade)
        assertTrue(upgradeFromV010.needsInstallOrUpgradeForPhase2Moe)
        assertEquals("0.1.0", upgradeFromV010.installedEngineVersion)
        assertEquals(INFER_PACK_BASE_PINNED_ENGINE_VERSION, upgradeFromV010.targetEngineVersion)
        assertEquals("0.3.0", upgradeFromV010.targetEngineVersion)
        assertEquals(16, upgradeFromV010.pageAlignKb)
        assertTrue(upgradeFromV010.signatureVerified)
        assertTrue(upgradeFromV010.canReplaceSplitInPlace)

        // Legacy v0.2.0 seamlessly prompts upgrade to v0.3.0.
        val oldV020 = oldV010.copy(engineVersion = "0.2.0")
        val upgradeFromV020 = OnDeviceUiProjections.projectInferPackGuidance(hwApi35, oldV020)
        assertEquals(OnDeviceUiProjections.InferPackUpgradeStatus.UPGRADE_AVAILABLE, upgradeFromV020.status)
        assertTrue(upgradeFromV020.needsUpgrade)
        assertTrue(upgradeFromV020.needsInstallOrUpgradeForPhase2Moe)
        assertEquals("0.2.0", upgradeFromV020.installedEngineVersion)
        assertEquals("0.3.0", upgradeFromV020.targetEngineVersion)

        val hwProjOld = OnDeviceUiProjections.projectHardwareHealth(hwApi35, oldV020)
        assertTrue(hwProjOld.showInferPackUpgradeInSimple)
        assertFalse(hwProjOld.inferPackReady)

        // Once upgraded to v0.3.0: up-to-date, no upgrade prompt.
        val upToDateV030 = oldV010.copy(engineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION)
        val readyGuidance = OnDeviceUiProjections.projectInferPackGuidance(hwApi35, upToDateV030)
        assertEquals(OnDeviceUiProjections.InferPackUpgradeStatus.UP_TO_DATE, readyGuidance.status)
        assertFalse(readyGuidance.needsUpgrade)
        assertFalse(readyGuidance.needsInstallOrUpgradeForPhase2Moe)
        val hwProjNew = OnDeviceUiProjections.projectHardwareHealth(hwApi35, upToDateV030)
        assertFalse(hwProjNew.showInferPackUpgradeInSimple)
        assertTrue(hwProjNew.inferPackReady)

        // Semver comparator checks.
        assertTrue(OnDeviceUiProjections.compareSemver("0.1.0", "0.3.0") < 0)
        assertTrue(OnDeviceUiProjections.compareSemver("0.2.0", "0.3.0") < 0)
        assertEquals(0, OnDeviceUiProjections.compareSemver("v0.3.0", "0.3.0"))
        assertTrue(OnDeviceUiProjections.compareSemver("0.3.1", "0.3.0") > 0)
    }

    @Test
    fun `Infer pack upgrade state machine keeps IN_PROGRESS alive, resets pending flag on cancel or permission deny, and handles BUNDLED honestly`() {
        val hwApi35 = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val splitV010 = NativePackUiState(
            packId = NativePackSpec.INFER_PACK_BASE_ARM64.id,
            splitName = NativePackSpec.INFER_PACK_BASE_ARM64.splitName,
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = "0.1.0",
            installedSha256 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        )
        val splitGuidance = OnDeviceUiProjections.projectInferPackGuidance(hwApi35, splitV010)
        assertTrue(splitGuidance.canReplaceSplitInPlace)
        assertFalse(splitGuidance.requiresAppPackageUpdate)
        assertTrue(OnDeviceUiProjections.shouldShowHardwareUpgradeBanner(splitGuidance))

        // 1. IN_PROGRESS busy phases (REMOVING / DOWNLOADING / INSTALLING) MUST keep banner mounted.
        for (busyPhase in listOf(
            NativePackPhase.REMOVING,
            NativePackPhase.RESOLVING,
            NativePackPhase.DOWNLOADING,
            NativePackPhase.VERIFYING,
            NativePackPhase.INSTALLING,
        )) {
            val busyPack = splitV010.copy(phase = busyPhase)
            val busyGuidance = OnDeviceUiProjections.projectInferPackGuidance(hwApi35, busyPack)
            assertEquals(OnDeviceUiProjections.InferPackUpgradeStatus.IN_PROGRESS, busyGuidance.status)
            assertTrue("Banner must stay mounted during $busyPhase", busyGuidance.needsInstallOrUpgradeForPhase2Moe)
            assertTrue(
                "Hardware upgrade banner must stay mounted during $busyPhase",
                OnDeviceUiProjections.shouldShowHardwareUpgradeBanner(busyGuidance),
            )
            assertTrue(
                "Simple mode hardware card must keep upgrade banner mounted during $busyPhase",
                OnDeviceUiProjections.projectHardwareHealth(hwApi35, busyPack).showInferPackUpgradeInSimple,
            )
        }

        // 2. Missing unknown-sources install permission opens settings and MUST NOT arm pendingAfterRemove.
        val (permState, permAction) = OnDeviceUiProjections.beginInferPackUpgrade(
            guidance = splitGuidance,
            canRequestInstalls = false,
        )
        assertEquals(OnDeviceUiProjections.InferPackUpgradeTriggerAction.OPEN_INSTALL_PERMISSION, permAction)
        assertFalse("Missing install permission must leave pendingAfterRemove=false", permState.pendingAfterRemove)

        // 3. With permission granted: arm pendingAfterRemove -> REMOVING -> user cancels uninstall (READY) -> MUST reset!
        val (armedState, armedAction) = OnDeviceUiProjections.beginInferPackUpgrade(
            guidance = splitGuidance,
            canRequestInstalls = true,
        )
        assertEquals(OnDeviceUiProjections.InferPackUpgradeTriggerAction.REMOVE_THEN_INSTALL, armedAction)
        assertTrue(armedState.pendingAfterRemove)
        assertFalse(armedState.observedRemoving)

        val (removingState, removingAction) = OnDeviceUiProjections.advancePendingPackUpgradeState(
            armedState,
            NativePackPhase.REMOVING,
        )
        assertTrue(removingState.pendingAfterRemove)
        assertTrue(removingState.observedRemoving)
        assertEquals(OnDeviceUiProjections.PendingPackUpgradeAction.NONE, removingAction)

        // User cancelled uninstall dialog -> phase returns to READY -> pending flag resets so later manual remove won't auto-reinstall!
        val (cancelledState, cancelledAction) = OnDeviceUiProjections.advancePendingPackUpgradeState(
            removingState,
            NativePackPhase.READY,
        )
        assertFalse(cancelledState.pendingAfterRemove)
        assertEquals(OnDeviceUiProjections.PendingPackUpgradeAction.CLEAR_ONLY, cancelledAction)

        // Later manual remove reaching NOT_INSTALLED must NOT auto-reinstall!
        val (laterManualState, laterManualAction) = OnDeviceUiProjections.advancePendingPackUpgradeState(
            cancelledState,
            NativePackPhase.NOT_INSTALLED,
        )
        assertFalse(laterManualState.pendingAfterRemove)
        assertEquals(OnDeviceUiProjections.PendingPackUpgradeAction.NONE, laterManualAction)

        // 4. Successful remove flow: REMOVING -> NOT_INSTALLED -> clears flag and triggers install.
        val (doneState, doneAction) = OnDeviceUiProjections.advancePendingPackUpgradeState(
            removingState,
            NativePackPhase.NOT_INSTALLED,
        )
        assertFalse(doneState.pendingAfterRemove)
        assertEquals(OnDeviceUiProjections.PendingPackUpgradeAction.START_INSTALL_AND_CLEAR, doneAction)

        // 5. ERROR / PERMISSION_REQUIRED also clears pending flag.
        val (errState, errAction) = OnDeviceUiProjections.advancePendingPackUpgradeState(
            removingState,
            NativePackPhase.ERROR,
        )
        assertFalse(errState.pendingAfterRemove)
        assertEquals(OnDeviceUiProjections.PendingPackUpgradeAction.CLEAR_ONLY, errAction)

        // 6. BUNDLED + outdated v0.1.0 -> canReplaceSplitInPlace=false, requiresAppPackageUpdate=true, NO_OP trigger.
        val bundledV010 = splitV010.copy(installSource = NativePackInstallSource.BUNDLED)
        val bundledGuidance = OnDeviceUiProjections.projectInferPackGuidance(hwApi35, bundledV010)
        assertTrue(bundledGuidance.needsUpgrade)
        assertFalse(bundledGuidance.canReplaceSplitInPlace)
        assertTrue(bundledGuidance.requiresAppPackageUpdate)
        val (bundledPending, bundledAction) = OnDeviceUiProjections.beginInferPackUpgrade(
            guidance = bundledGuidance,
            canRequestInstalls = true,
        )
        assertEquals(
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.NO_OP_BUNDLED_APP_UPDATE_REQUIRED,
            bundledAction,
        )
        assertFalse(bundledPending.pendingAfterRemove)
    }

    @Test
    fun `Preflight block kind maps storage, RAM, battery, thermal, opt-in accurately and quick-switch detects downloaded lighter model`() {
        val qwen4Q4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val qwen4Q3k = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID)!!
        val hw12 = DeviceHardwareProfile(totalRamBytes = gib(12), availableRamBytes = gib(6), batteryPercent = 80)

        // Storage block -> INSUFFICIENT_STORAGE (never misclassified as generic network failure).
        val storageBlocked = OnDeviceUiProjections.projectPreflight(
            result = DownloadPreflightResult(
                allowed = false,
                requiredFreeBytes = gib(40),
                availableFreeBytes = gib(15),
                blockReason = "Not enough free storage on device for Qwen4-35B-A3B Q4 (requires >= 40 GB free).",
                storageOk = false,
            ),
            hardware = hw12,
            isMeteredNetwork = false,
            wifiOnlyEnabled = true,
            spec = qwen4Q4,
        )
        assertEquals(OnDeviceUiProjections.PreflightBlockKind.INSUFFICIENT_STORAGE, storageBlocked.blockKind)

        // RAM block -> INSUFFICIENT_RAM.
        val ramBlocked = OnDeviceUiProjections.projectPreflight(
            result = DownloadPreflightResult(
                allowed = false,
                requiredFreeBytes = gib(40),
                availableFreeBytes = gib(80),
                blockReason = "Requires at least 12 GB RAM",
                storageOk = true,
                ramOk = false,
            ),
            hardware = DeviceHardwareProfile(totalRamBytes = gib(8), availableRamBytes = gib(4)),
            isMeteredNetwork = false,
            wifiOnlyEnabled = true,
            spec = qwen4Q4,
        )
        assertEquals(OnDeviceUiProjections.PreflightBlockKind.INSUFFICIENT_RAM, ramBlocked.blockKind)

        // Manual opt-in unconfirmed -> MANUAL_OPT_IN_REQUIRED.
        val optInBlocked = OnDeviceUiProjections.projectPreflight(
            result = DownloadPreflightResult(
                allowed = true,
                requiredFreeBytes = gib(40),
                availableFreeBytes = gib(80),
                storageOk = true,
            ),
            hardware = hw12,
            isMeteredNetwork = false,
            wifiOnlyEnabled = true,
            spec = qwen4Q3k,
            manualOptInConfirmed = false,
        )
        assertFalse(optInBlocked.allowed)
        assertEquals(OnDeviceUiProjections.PreflightBlockKind.MANUAL_OPT_IN_REQUIRED, optInBlocked.blockKind)

        // Quick-switch helper detects downloaded lighter model (MiniCPM5-15B) vs non-downloaded model.
        val stateWithMiniDownloaded = OnDeviceUiState(
            downloads = mapOf(
                OnDeviceModelCatalog.MINICPM5_15B_Q4_ID to ModelDownloadProgress(
                    modelId = OnDeviceModelCatalog.MINICPM5_15B_Q4_ID,
                    phase = DownloadPhase.DOWNLOADED,
                ),
            ),
        )
        assertTrue(
            OnDeviceUiProjections.isModelDownloadedForQuickSwitch(
                stateWithMiniDownloaded,
                OnDeviceModelCatalog.MINICPM5_15B_Q4_ID,
            ),
        )
        assertFalse(
            OnDeviceUiProjections.isModelDownloadedForQuickSwitch(
                stateWithMiniDownloaded,
                OnDeviceModelCatalog.SPARK_X2_6_4B_ID,
            ),
        )
    }

    @Test
    fun `Phase 3 Snapdragon vs Dimensity per-chip routing hides Hexagon on MediaTek and enforces honest HTP badge`() {
        val baseV030 = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64).copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
        )
        val hexNotInstalled = NativePackUiState.initial(NativePackSpec.INFER_PACK_HEXAGON_ARM64)
        val hexInstalledSplit = hexNotInstalled.copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION,
        )
        val hexInstalledBundled = hexNotInstalled.copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.BUNDLED,
            engineVersion = INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION,
        )

        // 1. MediaTek Dimensity 9500: strictly hides Hexagon pack, shows Vulkan + KleidiAI/SME2, zero HTP badges.
        val dimensityHw = DeviceHardwareProfile(
            totalRamBytes = gib(16),
            availableRamBytes = gib(9),
            socModel = "MT6993",
            isMediaTek = true,
            isDimensityFlagship = true,
            dimensityTier = "9500",
            isQualcomm = false,
            hasSme2 = true,
            hasI8mm = true,
            hasDotProd = true,
            vulkanSupported = true,
            vulkanBlacklisted = false,
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
            htpArchDetected = "none",
            hexagonHtpGeneration = "none",
        )
        val dimensityProj = OnDeviceUiProjections.projectHardwareHealth(
            hardware = dimensityHw,
            inferPack = baseV030,
            hexagonPack = hexNotInstalled,
            activeBackend = "",
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
        )
        assertFalse("MediaTek must never show Hexagon pack", dimensityProj.hexagonPackGuidance.visible)
        assertEquals(
            OnDeviceUiProjections.HexagonPackUiStatus.HIDDEN_NON_QUALCOMM,
            dimensityProj.hexagonPackGuidance.status,
        )
        assertTrue(dimensityProj.isDimensityParallelAccelActive)
        assertEquals("Vulkan + KleidiAI/SME2", dimensityProj.socAccelerationBadge)
        assertTrue("Dimensity must never render HTP badge", dimensityProj.isaBadges.none { it.contains("HTP", ignoreCase = true) })
        assertFalse(dimensityProj.socAccelerationBadge.contains("none", ignoreCase = true))

        // 2. Snapdragon SM8850 without Hexagon pack installed: visible install entry, honest Vulkan backend (never fake HTP).
        val snapdragonNoPackHw = DeviceHardwareProfile(
            totalRamBytes = gib(16),
            availableRamBytes = gib(10),
            socModel = "SM8850",
            isQualcomm = true,
            isSnapdragonFlagship = true,
            hexagonHtpGeneration = "v81",
            htpArchDetected = "v81",
            htpAvailable = false,
            vulkanSupported = true,
            vulkanDeviceName = "Adreno 830",
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val snapNoPackProj = OnDeviceUiProjections.projectHardwareHealth(
            hardware = snapdragonNoPackHw,
            inferPack = baseV030,
            hexagonPack = hexNotInstalled,
            activeBackend = "Vulkan (Adreno 830)",
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
        )
        assertTrue(snapNoPackProj.hexagonPackGuidance.visible)
        assertEquals(OnDeviceUiProjections.HexagonPackUiStatus.NOT_INSTALLED, snapNoPackProj.hexagonPackGuidance.status)
        assertEquals("v81", snapNoPackProj.hexagonPackGuidance.detectedArch)
        assertFalse("Uninstalled Hexagon pack must never report HTP active", snapNoPackProj.hexagonPackGuidance.isHtpActive)
        assertEquals("Vulkan (Adreno 830)", snapNoPackProj.socAccelerationBadge)

        // 3. Snapdragon with Hexagon pack installed & activeBackend == "hexagon-htp" + v81: honest "Hexagon HTP (v81)".
        val snapActiveHtpHw = snapdragonNoPackHw.copy(htpAvailable = true, htpSafeModeTripped = false)
        val snapActiveProj = OnDeviceUiProjections.projectHardwareHealth(
            hardware = snapActiveHtpHw,
            inferPack = baseV030,
            hexagonPack = hexInstalledSplit,
            activeBackend = OnDeviceUiProjections.NATIVE_BACKEND_HEXAGON_HTP,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
        )
        assertTrue(snapActiveProj.hexagonPackGuidance.visible)
        assertEquals(OnDeviceUiProjections.HexagonPackUiStatus.INSTALLED, snapActiveProj.hexagonPackGuidance.status)
        assertTrue(snapActiveProj.hexagonPackGuidance.isHtpActive)
        assertTrue(snapActiveProj.hexagonPackGuidance.canRemoveSplit)
        assertFalse(snapActiveProj.hexagonPackGuidance.isBundled)
        assertEquals("Hexagon HTP (v81)", snapActiveProj.socAccelerationBadge)

        val hudActiveHtp = OnDeviceUiProjections.projectLiveHudExpert(
            OnDeviceUiState(
                hardware = snapActiveHtpHw,
                inferPack = baseV030,
                hexagonPack = hexInstalledSplit,
                loadedModelId = OnDeviceModelCatalog.SPARK_X2_6_4B_ID,
                activeEngineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
                activeBackendLabel = OnDeviceUiProjections.NATIVE_BACKEND_HEXAGON_HTP,
            ),
        )
        assertEquals("Hexagon HTP (v81)", hudActiveHtp.backendPill)
        assertEquals("Hexagon HTP (v81)", hudActiveHtp.htpActiveBadge)

        // 4. Snapdragon with Hexagon pack installed, but activeBackend is Vulkan -> MUST stay honest Vulkan, not HTP!
        val snapStandbyProj = OnDeviceUiProjections.projectHardwareHealth(
            hardware = snapActiveHtpHw,
            inferPack = baseV030,
            hexagonPack = hexInstalledSplit,
            activeBackend = "Vulkan (Adreno 830)",
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
        )
        assertFalse(snapStandbyProj.hexagonPackGuidance.isHtpActive)
        assertEquals("Vulkan (Adreno 830)", snapStandbyProj.socAccelerationBadge)

        // 5. Snapdragon with htpArch == "none" -> NEVER renders "HTP none" or "Hexagon HTP (none)" anywhere!
        val snapArchNoneHw = snapActiveHtpHw.copy(htpArchDetected = "none", hexagonHtpGeneration = "none")
        val snapNoneProj = OnDeviceUiProjections.projectHardwareHealth(
            hardware = snapArchNoneHw,
            inferPack = baseV030,
            hexagonPack = hexInstalledSplit,
            activeBackend = "Hexagon HTP (none)",
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
        )
        assertEquals("", snapNoneProj.hexagonPackGuidance.detectedArch)
        assertFalse(snapNoneProj.hexagonPackGuidance.isHtpActive)
        assertFalse(snapNoneProj.socAccelerationBadge.contains("none", ignoreCase = true))
        assertFalse(snapNoneProj.socAccelerationBadge.contains("HTP", ignoreCase = true))
        assertTrue(snapNoneProj.isaBadges.none { it.contains("none", ignoreCase = true) || it.contains("HTP", ignoreCase = true) })

        val hudArchNone = OnDeviceUiProjections.projectLiveHudExpert(
            OnDeviceUiState(
                hardware = snapArchNoneHw,
                inferPack = baseV030,
                hexagonPack = hexInstalledSplit,
                activeBackendLabel = OnDeviceUiProjections.NATIVE_BACKEND_HEXAGON_HTP,
            ),
        )
        assertNull(hudArchNone.htpActiveBadge)
        assertFalse(hudArchNone.backendPill.contains("none", ignoreCase = true))
        assertFalse(hudArchNone.backendPill.contains("HTP", ignoreCase = true))

        // 6. BUNDLED Hexagon pack shows honest bundled flag without remove button; IN_PROGRESS preserves progress %.
        val bundledHex = OnDeviceUiProjections.projectHexagonPackGuidance(snapActiveHtpHw, hexInstalledBundled)
        assertTrue(bundledHex.isBundled)
        assertFalse(bundledHex.canRemoveSplit)

        val downloadingHex = OnDeviceUiProjections.projectHexagonPackGuidance(
            snapActiveHtpHw,
            hexNotInstalled.copy(
                phase = NativePackPhase.DOWNLOADING,
                downloadedBytes = 3_500_000L,
                totalBytes = 7_000_000L,
            ),
        )
        assertEquals(OnDeviceUiProjections.HexagonPackUiStatus.IN_PROGRESS, downloadingHex.status)
        assertEquals(50, downloadingHex.progressPercent)

        // 7. Defensive UNSUPPORTED_SOC / UNSUPPORTED_API hide retry button; transient errors allow retry.
        val errHex = OnDeviceUiProjections.projectHexagonPackGuidance(
            snapActiveHtpHw,
            hexNotInstalled.copy(
                phase = NativePackPhase.ERROR,
                errorCode = NativePackErrorCode.UNSUPPORTED_SOC,
            ),
        )
        assertEquals(OnDeviceUiProjections.HexagonPackUiStatus.ERROR, errHex.status)
        assertEquals(OnDeviceUiProjections.HexagonPackErrorKind.UNSUPPORTED_SOC, errHex.errorKind)
        assertFalse("Terminal UNSUPPORTED_SOC error must hide Retry CTA", errHex.canRetry)

        val errApiHex = OnDeviceUiProjections.projectHexagonPackGuidance(
            snapActiveHtpHw,
            hexNotInstalled.copy(
                phase = NativePackPhase.ERROR,
                errorCode = NativePackErrorCode.UNSUPPORTED_ANDROID_API,
            ),
        )
        assertFalse("Terminal UNSUPPORTED_API error must hide Retry CTA", errApiHex.canRetry)

        val errNetHex = OnDeviceUiProjections.projectHexagonPackGuidance(
            snapActiveHtpHw,
            hexNotInstalled.copy(
                phase = NativePackPhase.ERROR,
                errorCode = NativePackErrorCode.NETWORK,
            ),
        )
        assertTrue("Transient NETWORK error must allow Retry CTA", errNetHex.canRetry)

        // 8. Non-DOWNLOADING busy phases (REMOVING / RESOLVING / VERIFYING / INSTALLING) with stale
        //    downloadedBytes == totalBytes MUST output progressPercent == null (never fake 100%) and
        //    Simple mode REMOVING MUST map to dedicated REMOVING copy + synchronous double-tap guard.
        for (nonDownloadBusyPhase in listOf(
            NativePackPhase.REMOVING,
            NativePackPhase.RESOLVING,
            NativePackPhase.VERIFYING,
            NativePackPhase.INSTALLING,
        )) {
            val staleBytesPack = hexNotInstalled.copy(
                phase = nonDownloadBusyPhase,
                downloadedBytes = 7_759_802L,
                totalBytes = 7_759_802L,
            )
            val busyProj = OnDeviceUiProjections.projectHexagonPackGuidance(snapActiveHtpHw, staleBytesPack)
            assertEquals(OnDeviceUiProjections.HexagonPackUiStatus.IN_PROGRESS, busyProj.status)
            assertNull(
                "Busy phase $nonDownloadBusyPhase must not emit stale 100% progressPercent",
                busyProj.progressPercent,
            )
        }
        assertEquals(
            OnDeviceUiProjections.SimpleHexagonBusyCopyKind.REMOVING,
            OnDeviceUiProjections.resolveSimpleHexagonBusyCopyKind(NativePackPhase.REMOVING, null),
        )
        assertEquals(
            OnDeviceUiProjections.SimpleHexagonBusyCopyKind.DOWNLOADING_WITH_PERCENT,
            OnDeviceUiProjections.resolveSimpleHexagonBusyCopyKind(NativePackPhase.DOWNLOADING, 50),
        )
        assertEquals(
            OnDeviceUiProjections.SimpleHexagonBusyCopyKind.PREPARING_OR_INSTALLING,
            OnDeviceUiProjections.resolveSimpleHexagonBusyCopyKind(NativePackPhase.INSTALLING, null),
        )
        assertTrue(OnDeviceUiProjections.canStartHexagonPackAction(localActionBusy = false, packIsBusy = false))
        assertFalse(OnDeviceUiProjections.canStartHexagonPackAction(localActionBusy = true, packIsBusy = false))
        assertFalse(OnDeviceUiProjections.canStartHexagonPackAction(localActionBusy = false, packIsBusy = true))
    }

    @Test
    fun `Phase 3 HTP safe mode recovery banner and race-guarded reset executor handle recovery, reentrancy, and CancellationException`() {
        val snapTrippedHw = DeviceHardwareProfile(
            totalRamBytes = gib(16),
            availableRamBytes = gib(9),
            socModel = "SM8850",
            isQualcomm = true,
            isSnapdragonFlagship = true,
            hexagonHtpGeneration = "v81",
            htpArchDetected = "v81",
            htpAvailable = false,
            htpSafeModeTripped = true,
            vulkanSupported = true,
            vulkanDeviceName = "Adreno 830",
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val hexInstalled = NativePackUiState.initial(NativePackSpec.INFER_PACK_HEXAGON_ARM64).copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION,
        )
        val trippedState = OnDeviceUiState(
            hardware = snapTrippedHw,
            hexagonPack = hexInstalled,
            loadedModelId = OnDeviceModelCatalog.SPARK_X2_6_4B_ID,
            activeEngineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            activeBackendLabel = OnDeviceUiProjections.NATIVE_BACKEND_HEXAGON_HTP,
        )

        // Simple HUD surfaces HTP_SAFE_MODE_FALLBACK; Expert HUD falls back honestly and shows banner.
        assertEquals(
            OnDeviceUiProjections.LiveHudSimpleStatus.HTP_SAFE_MODE_FALLBACK,
            OnDeviceUiProjections.projectLiveHudSimple(trippedState),
        )
        val expertHud = OnDeviceUiProjections.projectLiveHudExpert(trippedState)
        assertTrue(expertHud.htpSafeModeTripped)
        assertNull("Tripped safe mode must never claim Hexagon HTP active", expertHud.htpActiveBadge)
        assertEquals("Vulkan (Adreno 830)", expertHud.backendPill)

        val banner = OnDeviceUiProjections.projectHtpSafeModeBanner(trippedState)
        assertTrue(banner.visible)
        assertTrue(banner.canReset)
        assertEquals("Vulkan (Adreno 830)", banner.fallbackBackendLabel)

        // Re-tripped safe mode while local resetState is still RECOVERED MUST normalize back to IDLE
        // so UI never displays green "Recovered" copy alongside an active "Reset" button.
        val recoveredResetState = OnDeviceUiProjections.HtpSafeModeRecoveryState(
            phase = OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED,
            inProgress = false,
        )
        val retrippedBanner = OnDeviceUiProjections.projectHtpSafeModeBanner(trippedState, recoveredResetState)
        assertTrue(retrippedBanner.visible)
        assertTrue(retrippedBanner.canReset)
        assertEquals(OnDeviceUiProjections.HtpSafeModeResetPhase.IDLE, retrippedBanner.resetState.phase)

        // Simple-mode HUD yields RECOVERED banner to active runtime statuses (GENERATING / THERMAL / MEMORY_SELF_PROTECTED).
        val recoveredIdleState = trippedState.copy(
            hardware = snapTrippedHw.copy(htpSafeModeTripped = false, htpAvailable = true, thermalStatus = "nominal"),
            isGenerating = false,
        )
        val recoveredBanner = OnDeviceUiProjections.projectHtpSafeModeBanner(recoveredIdleState, recoveredResetState)
        assertTrue(recoveredBanner.visible)
        assertTrue(OnDeviceUiProjections.shouldShowSimpleHudHtpBanner(recoveredIdleState, recoveredBanner))

        val generatingState = recoveredIdleState.copy(isGenerating = true, enginePhase = EngineRuntimePhase.GENERATING)
        assertFalse(
            "RECOVERED banner must yield when Simple HUD enters GENERATING",
            OnDeviceUiProjections.shouldShowSimpleHudHtpBanner(generatingState, recoveredBanner),
        )
        val thermalState = recoveredIdleState.copy(
            hardware = recoveredIdleState.hardware.copy(thermalStatus = "fair"),
        )
        assertFalse(
            "RECOVERED banner must yield when Simple HUD enters THERMAL_PACING",
            OnDeviceUiProjections.shouldShowSimpleHudHtpBanner(thermalState, recoveredBanner),
        )
        val memProtectedState = recoveredIdleState.copy(
            loadedModelId = OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
            liveHud = LiveInferenceHudSample(memoryTrimState = "budget_parked", residentExpertsMb = 1200),
        )
        assertFalse(
            "RECOVERED banner must yield when Simple HUD enters MEMORY_SELF_PROTECTED",
            OnDeviceUiProjections.shouldShowSimpleHudHtpBanner(memProtectedState, recoveredBanner),
        )

        // Non-Qualcomm device hides safe-mode banner even if flag is erroneously true.
        val dimensityBanner = OnDeviceUiProjections.projectHtpSafeModeBanner(
            trippedState.copy(hardware = snapTrippedHw.copy(isQualcomm = false, isMediaTek = true)),
        )
        assertFalse(dimensityBanner.visible)

        // Reset executor: successful recovery transitions IDLE -> RESETTING -> RECOVERED.
        runBlocking {
            val transitions = mutableListOf<OnDeviceUiProjections.HtpSafeModeResetPhase>()
            val result = OnDeviceUiProjections.executeHtpSafeModeReset(
                currentState = OnDeviceUiProjections.HtpSafeModeRecoveryState(),
                onStateChange = { transitions += it.phase },
                performReset = { true },
                isStillTrippedAfterReset = { false },
            )
            assertEquals(OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED, result.phase)
            assertFalse(result.inProgress)
            assertEquals(
                listOf(
                    OnDeviceUiProjections.HtpSafeModeResetPhase.RESETTING,
                    OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED,
                ),
                transitions,
            )

            // Re-entrancy guard ignores duplicate calls while inProgress == true.
            var resetInvocations = 0
            val busyState = OnDeviceUiProjections.HtpSafeModeRecoveryState(
                phase = OnDeviceUiProjections.HtpSafeModeResetPhase.RESETTING,
                inProgress = true,
            )
            val ignored = OnDeviceUiProjections.executeHtpSafeModeReset(
                currentState = busyState,
                onStateChange = { fail("Re-entrant call must not mutate state") },
                performReset = {
                    resetInvocations += 1
                    true
                },
                isStillTrippedAfterReset = { false },
            )
            assertEquals(0, resetInvocations)
            assertTrue(ignored.inProgress)

            // Still tripped after reset -> STILL_TRIPPED.
            val stillTripped = OnDeviceUiProjections.executeHtpSafeModeReset(
                currentState = OnDeviceUiProjections.HtpSafeModeRecoveryState(),
                onStateChange = {},
                performReset = { true },
                isStillTrippedAfterReset = { true },
            )
            assertEquals(OnDeviceUiProjections.HtpSafeModeResetPhase.STILL_TRIPPED, stillTripped.phase)

            // Failed reset -> FAILED.
            val failed = OnDeviceUiProjections.executeHtpSafeModeReset(
                currentState = OnDeviceUiProjections.HtpSafeModeRecoveryState(),
                onStateChange = {},
                performReset = { false },
                isStillTrippedAfterReset = { true },
            )
            assertEquals(OnDeviceUiProjections.HtpSafeModeResetPhase.FAILED, failed.phase)

            // Explicit CancellationException rethrow (never swallowed).
            var cancelledCaught = false
            var stateAfterCancel: OnDeviceUiProjections.HtpSafeModeRecoveryState? = null
            try {
                OnDeviceUiProjections.executeHtpSafeModeReset(
                    currentState = OnDeviceUiProjections.HtpSafeModeRecoveryState(),
                    onStateChange = { stateAfterCancel = it },
                    performReset = { throw CancellationException("cancelled") },
                    isStillTrippedAfterReset = { true },
                )
            } catch (_: CancellationException) {
                cancelledCaught = true
            }
            assertTrue("CancellationException must be rethrown", cancelledCaught)
            assertEquals(OnDeviceUiProjections.HtpSafeModeResetPhase.IDLE, stateAfterCancel?.phase)
            assertFalse(stateAfterCancel?.inProgress == true)

            // Pack action re-entrancy guard & CancellationException rethrow.
            var busyFlag = false
            assertTrue(
                OnDeviceUiProjections.executePackActionGuarded(
                    isBusy = { busyFlag },
                    setBusy = { busyFlag = it },
                    action = {},
                ),
            )
            assertFalse(busyFlag)
            busyFlag = true
            assertFalse(
                OnDeviceUiProjections.executePackActionGuarded(
                    isBusy = { busyFlag },
                    setBusy = { busyFlag = it },
                    action = { fail("Must skip while busy") },
                ),
            )
            busyFlag = false
            var packCancelCaught = false
            try {
                OnDeviceUiProjections.executePackActionGuarded(
                    isBusy = { busyFlag },
                    setBusy = { busyFlag = it },
                    action = { throw CancellationException("pack-cancel") },
                )
            } catch (_: CancellationException) {
                packCancelCaught = true
            }
            assertTrue("Pack action CancellationException must be rethrown", packCancelCaught)
            assertFalse("Busy flag must reset after CancellationException", busyFlag)
        }
    }

    @Test
    fun `Phase 3 native IQ4_NL Engram UFS offload classifies ABI v3 active vs v2 upgrade and strictly hides on MiniCPM5 and dense models`() {
        val qwen4Q4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val qwen4Q3k = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID)!!
        val miniCpm5 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID)!!
        val spark4b = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
        val miniCpmV = OnDeviceModelCatalog.findById("minicpm-v-4.7-1b-q4km")!!
        val liteRtQwen = OnDeviceModelCatalog.findById("qwen3-4b-instruct-2507")!!

        val packV030 = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64).copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = "0.3.0",
        )
        val packV020 = packV030.copy(engineVersion = "0.2.0")
        val packMissing = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)

        // 1. Qwen4-35B-A3B Q4 & Q3_K with v0.3.0 (ABI v3) -> ACTIVE_ABI_V3.
        for (qwenSpec in listOf(qwen4Q4, qwen4Q3k)) {
            val active = OnDeviceUiProjections.projectEngramOffload(qwenSpec, packV030)
            assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.ACTIVE_ABI_V3, active.status)
            assertTrue(active.isApplicable)
            assertTrue(active.isActive)
            assertFalse(active.needsUpgradeToV3)
            assertEquals("0.3.0", active.installedEngineVersion)

            // Legacy v0.2.0 (ABI v2) -> UPGRADE_FOR_IQ4_NL.
            val upgrade = OnDeviceUiProjections.projectEngramOffload(qwenSpec, packV020)
            assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.UPGRADE_FOR_IQ4_NL, upgrade.status)
            assertTrue(upgrade.isApplicable)
            assertFalse(upgrade.isActive)
            assertTrue(upgrade.needsUpgradeToV3)
            assertEquals("0.2.0", upgrade.installedEngineVersion)
            assertEquals("0.3.0", upgrade.targetEngineVersion)

            // Missing base pack -> ENGINE_PACK_MISSING.
            val missing = OnDeviceUiProjections.projectEngramOffload(qwenSpec, packMissing)
            assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.ENGINE_PACK_MISSING, missing.status)
            assertTrue(missing.isApplicable)
            assertFalse(missing.isActive)
        }

        // 2. MiniCPM5-15B-A2.5B and all dense / LiteRT models -> STRICTLY NOT_APPLICABLE even with v0.3.0!
        for (nonEngramSpec in listOf(miniCpm5, spark4b, miniCpmV, liteRtQwen)) {
            assertFalse(
                "${nonEngramSpec.id} must NOT report Engram offload support",
                OnDeviceUiProjections.supportsNativeIq4NlEngramOffload(nonEngramSpec),
            )
            val proj = OnDeviceUiProjections.projectEngramOffload(nonEngramSpec, packV030)
            assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.NOT_APPLICABLE, proj.status)
            assertFalse(proj.isApplicable)
            assertFalse(proj.isActive)
            assertFalse(proj.needsUpgradeToV3)
        }

        // 3. Live HUD projection exposes ACTIVE_ABI_V3 for Qwen4-35B and strictly NOT_APPLICABLE for MiniCPM5.
        val hw16 = DeviceHardwareProfile(totalRamBytes = gib(16), availableRamBytes = gib(10), androidApiLevel = 35, supportsFastGgmlEngine = true)
        val qwenHud = OnDeviceUiProjections.projectLiveHudExpert(
            OnDeviceUiState(
                hardware = hw16,
                inferPack = packV030,
                loadedModelId = qwen4Q4.id,
            ),
        )
        assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.ACTIVE_ABI_V3, qwenHud.engramOffload.status)

        val miniHud = OnDeviceUiProjections.projectLiveHudExpert(
            OnDeviceUiState(
                hardware = hw16,
                inferPack = packV030,
                loadedModelId = miniCpm5.id,
            ),
        )
        assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.NOT_APPLICABLE, miniHud.engramOffload.status)
        assertFalse(miniHud.engramOffload.isApplicable)
    }

    @Test
    fun `Non-zh Kotlin UI files and test files contain zero raw CJK characters`() {
        val cjkRegex = Regex("""[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]""")
        val relativePaths = listOf(
            "src/main/kotlin/dev/oldwinter/lingerx/ui/components/OnDeviceUiProjections.kt",
            "src/main/kotlin/dev/oldwinter/lingerx/ui/components/OnDeviceHardwareCard.kt",
            "src/main/kotlin/dev/oldwinter/lingerx/ui/components/OnDeviceModelCenter.kt",
            "src/main/kotlin/dev/oldwinter/lingerx/ui/components/OnDeviceLiveHud.kt",
            "src/main/kotlin/dev/oldwinter/lingerx/ui/screens/OnDeviceSettingsScreen.kt",
            "src/main/kotlin/dev/oldwinter/lingerx/ui/screens/LocalChatScreen.kt",
            "src/test/kotlin/dev/oldwinter/lingerx/ui/components/OnDeviceUiProjectionsTest.kt",
        )
        for (rel in relativePaths) {
            val candidates = listOf(
                File(rel),
                File("app/$rel"),
                File("mobile/android/app/$rel"),
            )
            val file = candidates.firstOrNull { it.isFile }
                ?: error("Could not locate $rel from cwd=${File(".").absolutePath}")
            val content = file.readText(Charsets.UTF_8)
            assertFalse(
                "Non-zh source file $rel must contain 0 raw CJK characters",
                cjkRegex.containsMatchIn(content),
            )
        }
    }

    @Test
    fun `projectLiveHudExpert and projectHardwareHealth guard non-finite metrics and saturate token sums`() {
        val badValues = listOf(
            Double.POSITIVE_INFINITY,
            Double.NEGATIVE_INFINITY,
            Double.NaN,
            -12.5,
        )
        val pack = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)

        for (bad in badValues) {
            // 1. HardwareHealthProjection degrades non-finite/negative UFS read speed to 0.0 and UNTESTED.
            val hw = DeviceHardwareProfile(
                totalRamBytes = gib(12),
                availableRamBytes = gib(6),
                ufsSequentialReadMbPerSec = bad,
            )
            val hwProj = OnDeviceUiProjections.projectHardwareHealth(hw, pack)
            assertEquals("ufsReadMbPerSec=$bad must degrade to 0.0", 0.0, hwProj.ufsReadMbPerSec, 0.0)
            assertTrue("ufsReadMbPerSec must always be finite", hwProj.ufsReadMbPerSec.isFinite())
            assertEquals(OnDeviceUiProjections.UfsSpeedTier.UNTESTED, hwProj.ufsTier)

            // 2. LiveHudExpertProjection degrades non-finite/negative liveHud metrics to "--" / null.
            val liveState = OnDeviceUiState(
                hardware = hw,
                loadedModelId = OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
                liveHud = LiveInferenceHudSample(
                    phase = HudSamplePhase.DECODE,
                    ttftMs = 150L,
                    prefillTokPerSec = bad,
                    decodeTokPerSec = bad,
                    promptTokens = Int.MAX_VALUE,
                    generatedTokens = 100,
                    contextCapacityTokens = 32768,
                    rssMb = 4096,
                    kvCacheMb = 256,
                    flashMoeCacheHitRate = bad,
                    ioStallMs = bad,
                    residentExpertsMb = 1200,
                    specAcceptRate = bad,
                ),
            )
            val hud = OnDeviceUiProjections.projectLiveHudExpert(liveState)
            assertEquals("prefill=$bad must format as --", "--", hud.prefillTokSecLabel)
            assertEquals("decode=$bad must format as --", "--", hud.decodeTokSecLabel)
            assertNull("flashMoeCacheHitRate=$bad must degrade to null", hud.flashMoeHitRatePct)
            assertNull("ioStallMs=$bad must degrade to null", hud.ioStallMs)
            assertNull("specAcceptRate=$bad must degrade to null", hud.specAcceptRatePct)
            assertEquals(
                "Int.MAX_VALUE + 100 must saturate to Int.MAX_VALUE instead of wrapping negative",
                Int.MAX_VALUE,
                hud.contextUsedTokens,
            )

            // 3. Fallback assistant metrics with Infinity / NaN / negative also degrade safely.
            val fallbackSession = LocalChatSession(
                id = "s_bad",
                title = "Bad Metrics",
                createdAtMs = 1L,
                updatedAtMs = 2L,
                messages = listOf(
                    LocalChatMessage(
                        id = "a_bad",
                        role = "assistant",
                        content = "ok",
                        metrics = LocalInferenceMetrics(
                            ttftMs = 100L,
                            prefillTokensPerSecond = bad,
                            tokensPerSecond = bad,
                            promptTokens = -50,
                            generatedTokens = -20,
                            flashMoeCacheHitRate = bad,
                            ioStallMs = bad,
                            specAcceptRate = bad,
                        ),
                    ),
                ),
            )
            val fallbackState = OnDeviceUiState(
                hardware = hw,
                loadedModelId = OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
                sessions = listOf(fallbackSession),
                activeSessionId = fallbackSession.id,
                liveHud = null,
            )
            val fbHud = OnDeviceUiProjections.projectLiveHudExpert(fallbackState)
            assertEquals("--", fbHud.prefillTokSecLabel)
            assertEquals("--", fbHud.decodeTokSecLabel)
            assertEquals("Negative token counts must clamp to 0", 0, fbHud.contextUsedTokens)
            assertNull(fbHud.flashMoeHitRatePct)
            assertNull(fbHud.ioStallMs)
            assertNull(fbHud.specAcceptRatePct)
        }
    }

    @Test
    fun `compareSemver implements SemVer 2_0_0 pre-release precedence and build metadata rules`() {
        // Pre-release MUST be strictly less than matching release.
        assertTrue(OnDeviceUiProjections.compareSemver("0.2.0-rc.1", "0.2.0") < 0)
        assertTrue(OnDeviceUiProjections.compareSemver("0.2.0", "0.2.0-rc.1") > 0)
        assertTrue(OnDeviceUiProjections.compareSemver("v0.2.0-rc.1+build.9", "0.2.0") < 0)

        // Build metadata (+...) MUST be ignored even if it contains hyphens.
        assertEquals(0, OnDeviceUiProjections.compareSemver("0.2.0+build.1", "0.2.0+build.2"))
        assertEquals(0, OnDeviceUiProjections.compareSemver("0.2.0+build-rc.1", "0.2.0"))
        assertEquals(0, OnDeviceUiProjections.compareSemver("0.2.0-rc.1+sha.aaa", "0.2.0-rc.1+sha.bbb"))

        // SemVer 2.0.0 section 11 canonical precedence chain.
        val chain = listOf(
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
        )
        for (i in 0 until chain.size - 1) {
            assertTrue(
                "Expected ${chain[i]} < ${chain[i + 1]}",
                OnDeviceUiProjections.compareSemver(chain[i], chain[i + 1]) < 0,
            )
            assertTrue(
                "Expected ${chain[i + 1]} > ${chain[i]}",
                OnDeviceUiProjections.compareSemver(chain[i + 1], chain[i]) > 0,
            )
        }

        // Numeric vs numeric and numeric vs alphanumeric pre-release identifiers.
        assertTrue(OnDeviceUiProjections.compareSemver("0.2.0-rc.2", "0.2.0-rc.10") < 0)
        assertTrue(OnDeviceUiProjections.compareSemver("0.2.0-1", "0.2.0-alpha") < 0)

        // projectInferPackGuidance MUST report UPGRADE_AVAILABLE when installed is 0.2.0-rc.1 and target is 0.2.0.
        val hw = DeviceHardwareProfile(totalRamBytes = gib(12), androidApiLevel = 35, supportsFastGgmlEngine = true)
        val rcPack = NativePackUiState(
            packId = NativePackSpec.INFER_PACK_BASE_ARM64.id,
            splitName = NativePackSpec.INFER_PACK_BASE_ARM64.splitName,
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = "0.2.0-rc.1",
            installedSha256 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        )
        val guidance = OnDeviceUiProjections.projectInferPackGuidance(hw, rcPack, targetEngineVersion = "0.2.0")
        assertEquals(OnDeviceUiProjections.InferPackUpgradeStatus.UPGRADE_AVAILABLE, guidance.status)
        assertTrue(guidance.needsUpgrade)

        // Strict SemVer 2.0.0 rejects malformed versions: they MUST compare < 0 against "0.3.0" and NEVER yield UP_TO_DATE.
        val malformedVersions = listOf(
            "0.3.x",
            "0.3.0-",
            "0.3",
            "0.03.0",
            "0.3.0+",
            "0.3.0.1",
            "",
            "bad",
            "0.3.0-01",
            "0.3.0-rc..1",
            "0.3.0+build..1",
            "0.3.0+a+b",
            "vv0.3.0",
            "vV0.3.0",
        )
        for (badVer in malformedVersions) {
            assertNull("parseStrictSemver('$badVer') must return null", OnDeviceUiProjections.parseStrictSemver(badVer))
            assertTrue(
                "compareSemver('$badVer', '0.3.0') must be < 0",
                OnDeviceUiProjections.compareSemver(badVer, "0.3.0") < 0,
            )
            assertTrue(
                "compareSemver('0.3.0', '$badVer') must be > 0",
                OnDeviceUiProjections.compareSemver("0.3.0", badVer) > 0,
            )
            val badPack = rcPack.copy(engineVersion = badVer)
            val badGuidance = OnDeviceUiProjections.projectInferPackGuidance(hw, badPack, targetEngineVersion = "0.3.0")
            assertEquals(
                "Malformed installed version '$badVer' must never yield UP_TO_DATE",
                OnDeviceUiProjections.InferPackUpgradeStatus.UPGRADE_AVAILABLE,
                badGuidance.status,
            )
            assertTrue(badGuidance.needsUpgrade)
        }

        // Valid SemVer 2.0.0 edge cases: zero pre-release, alphanumeric pre-release with leading zero, numeric build metadata with leading zero.
        assertNotNull(OnDeviceUiProjections.parseStrictSemver("0.3.0-0"))
        assertNotNull(OnDeviceUiProjections.parseStrictSemver("0.3.0-0a"))
        assertNotNull(OnDeviceUiProjections.parseStrictSemver("0.3.0+001"))
        assertTrue(OnDeviceUiProjections.compareSemver("0.3.0-0", "0.3.0") < 0)
        assertTrue(OnDeviceUiProjections.compareSemver("0.3.0-0a", "0.3.0") < 0)
        assertEquals(0, OnDeviceUiProjections.compareSemver("0.3.0+001", "0.3.0"))
    }

    @Test
    fun `projectEngramOffload and projectInferPackGuidance agree on strict raw SemVer validation without double v-prefix stripping`() {
        val hw = DeviceHardwareProfile(
            totalRamBytes = gib(16),
            availableRamBytes = gib(10),
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val basePack = NativePackUiState(
            packId = NativePackSpec.INFER_PACK_BASE_ARM64.id,
            splitName = NativePackSpec.INFER_PACK_BASE_ARM64.splitName,
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = "0.3.0",
            installedSha256 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        )

        // Valid single-or-no v-prefix versions yield ACTIVE_ABI_V3 and UP_TO_DATE consistently.
        for (validVer in listOf("0.3.0", "v0.3.0", "V0.3.0")) {
            val pack = basePack.copy(engineVersion = validVer)
            val engram = OnDeviceUiProjections.projectEngramOffload(qwen4, pack, targetEngineVersion = "0.3.0")
            val guidance = OnDeviceUiProjections.projectInferPackGuidance(hw, pack, targetEngineVersion = "0.3.0")
            assertEquals(
                "Valid version '$validVer' must activate Engram ABI v3",
                OnDeviceUiProjections.EngramOffloadUiStatus.ACTIVE_ABI_V3,
                engram.status,
            )
            assertTrue(engram.isActive)
            assertFalse(engram.needsUpgradeToV3)
            assertEquals(
                "Valid version '$validVer' must report UP_TO_DATE",
                OnDeviceUiProjections.InferPackUpgradeStatus.UP_TO_DATE,
                guidance.status,
            )
        }

        // Double v-prefix, pre-release, and malformed versions MUST NEVER report ACTIVE_ABI_V3 or UP_TO_DATE.
        for (badVer in listOf("vv0.3.0", "vV0.3.0", "Vv0.3.0", "0.3.0-rc.1", "0.3.x", "0.3", "")) {
            val pack = basePack.copy(engineVersion = badVer)
            val engram = OnDeviceUiProjections.projectEngramOffload(qwen4, pack, targetEngineVersion = "0.3.0")
            val guidance = OnDeviceUiProjections.projectInferPackGuidance(hw, pack, targetEngineVersion = "0.3.0")
            assertEquals(
                "Malformed/pre-release version '$badVer' must NOT report ACTIVE_ABI_V3",
                OnDeviceUiProjections.EngramOffloadUiStatus.UPGRADE_FOR_IQ4_NL,
                engram.status,
            )
            assertFalse(engram.isActive)
            assertTrue(engram.needsUpgradeToV3)
            assertEquals(
                "Malformed/pre-release version '$badVer' must report UPGRADE_AVAILABLE consistently",
                OnDeviceUiProjections.InferPackUpgradeStatus.UPGRADE_AVAILABLE,
                guidance.status,
            )
            assertTrue(guidance.needsUpgrade)
        }
    }

    @Test
    fun `projectLaunchPreflight blocks uninstalled infer_pack_base_arm64 for Spark 4B, MiniCPM-V, imported GGUF, and MoE models`() {
        val dimensity9500 = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            availableRamBytes = gib(6),
            socModel = "MT6993",
            isMediaTek = true,
            isDimensityFlagship = true,
            dimensityTier = "9500",
            vulkanSupported = true,
            hasSme2 = true,
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val api28Phone = dimensity9500.copy(
            androidApiLevel = 28,
            supportsFastGgmlEngine = false,
        )
        val notInstalledPack = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        val readyPackV030 = notInstalledPack.copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
            installedSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        val readyPackV010 = readyPackV030.copy(engineVersion = "0.1.0")

        val spark4b = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
        val miniCpmV = OnDeviceModelCatalog.findById("minicpm-v-4.7-1b-q4km")!!
        val miniCpm5 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID)!!
        val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val liteRt = OnDeviceModelCatalog.findById("qwen3-1.7b")!!
        val importedGguf = OnDeviceModelSpec(
            id = "imported_custom_gguf",
            displayName = "Custom Local 4B",
            family = "Local GGUF",
            fileName = "custom-4b-q4.gguf",
            expectedSizeBytes = 2_500_000_000L,
            estimatedRamMb = 3_000,
            defaultContextTokens = 8192,
            quantization = "GGUF",
            tier = ModelTierBadge.IMPORTED,
            isImported = true,
            engineFamily = OnDeviceEngineFamily.AUTO,
            artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
        )

        // 1. Any LingerFast / GGUF model MUST be hard-blocked when infer_pack_base_arm64 is NOT_INSTALLED.
        for (ggmlSpec in listOf(spark4b, miniCpmV, importedGguf, miniCpm5, qwen4)) {
            val missingProj = OnDeviceUiProjections.projectLaunchPreflight(
                spec = ggmlSpec,
                hardware = dimensity9500,
                inferPack = notInstalledPack,
            )
            assertFalse("${ggmlSpec.id} must NOT be allowed while infer_pack_base_arm64 is uninstalled", missingProj.allowed)
            assertTrue("${ggmlSpec.id} must open LaunchPreflightSheet when pack is missing", missingProj.requiresConfirmation)
            assertTrue("${ggmlSpec.id} must set missingInferPackBase=true", missingProj.missingInferPackBase)
            assertFalse("${ggmlSpec.id} must not set needsInferPackUpgrade when pack is not installed", missingProj.needsInferPackUpgrade)
            assertFalse(missingProj.unsupportedApiForFastGgml)
            assertNotNull(missingProj.inferPackGuidance)
        }

        // 2. Once infer_pack_base_arm64 v0.3.0 is READY and RAM is healthy, Spark 4B loads directly with no confirmation sheet.
        val sparkReady = OnDeviceUiProjections.projectLaunchPreflight(
            spec = spark4b,
            hardware = dimensity9500,
            inferPack = readyPackV030,
        )
        assertTrue(sparkReady.allowed)
        assertFalse(sparkReady.requiresConfirmation)
        assertFalse(sparkReady.missingInferPackBase)
        assertFalse(sparkReady.needsInferPackUpgrade)

        // 3. Phase 1 Spark 4B still runs on v0.1.0, whereas Phase 2 MoE flags needsInferPackUpgrade (not missingInferPackBase).
        val sparkV010 = OnDeviceUiProjections.projectLaunchPreflight(spark4b, dimensity9500, readyPackV010)
        assertTrue(sparkV010.allowed)
        assertFalse(sparkV010.missingInferPackBase)
        assertFalse(sparkV010.needsInferPackUpgrade)

        val moeV010 = OnDeviceUiProjections.projectLaunchPreflight(miniCpm5, dimensity9500, readyPackV010)
        assertTrue(moeV010.allowed)
        assertFalse(moeV010.missingInferPackBase)
        assertTrue(moeV010.needsInferPackUpgrade)

        // 4. API < 29 blocks LingerFast models cleanly with unsupportedApiForFastGgml=true (and not missingInferPackBase).
        val sparkApi28 = OnDeviceUiProjections.projectLaunchPreflight(spark4b, api28Phone, notInstalledPack)
        assertFalse(sparkApi28.allowed)
        assertTrue(sparkApi28.requiresConfirmation)
        assertTrue(sparkApi28.unsupportedApiForFastGgml)
        assertFalse(sparkApi28.missingInferPackBase)

        // 5. LiteRT-LM models remain completely unaffected by infer_pack_base_arm64 status.
        val liteRtProj = OnDeviceUiProjections.projectLaunchPreflight(liteRt, dimensity9500, notInstalledPack)
        assertTrue(liteRtProj.allowed)
        assertFalse(liteRtProj.missingInferPackBase)
        assertFalse(liteRtProj.unsupportedApiForFastGgml)
        assertNull(liteRtProj.inferPackGuidance)
    }

    @Test
    fun `resolveInferPackBannerMode uses MISSING_INSTALL for NOT_INSTALLED and UPGRADE_EXISTING only for outdated installed packs`() {
        val hw = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            availableRamBytes = gib(6),
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val notInstalled = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        val missingGuidance = OnDeviceUiProjections.projectInferPackGuidance(hw, notInstalled)
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.MISSING_INSTALL,
            OnDeviceUiProjections.resolveInferPackBannerMode(missingGuidance),
        )

        val permissionRequired = notInstalled.copy(phase = NativePackPhase.PERMISSION_REQUIRED)
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.MISSING_INSTALL,
            OnDeviceUiProjections.resolveInferPackBannerMode(
                OnDeviceUiProjections.projectInferPackGuidance(hw, permissionRequired),
            ),
        )

        val downloadingInitial = notInstalled.copy(phase = NativePackPhase.DOWNLOADING)
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.MISSING_INSTALL,
            OnDeviceUiProjections.resolveInferPackBannerMode(
                OnDeviceUiProjections.projectInferPackGuidance(hw, downloadingInitial),
            ),
        )

        val outdatedSplit = notInstalled.copy(
            phase = NativePackPhase.READY,
            installSource = NativePackInstallSource.SPLIT_INSTALLED,
            engineVersion = "0.1.0",
        )
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.UPGRADE_EXISTING,
            OnDeviceUiProjections.resolveInferPackBannerMode(
                OnDeviceUiProjections.projectInferPackGuidance(hw, outdatedSplit),
            ),
        )

        val outdatedBundled = outdatedSplit.copy(installSource = NativePackInstallSource.BUNDLED)
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.BUNDLED_APP_UPDATE,
            OnDeviceUiProjections.resolveInferPackBannerMode(
                OnDeviceUiProjections.projectInferPackGuidance(hw, outdatedBundled),
            ),
        )

        // REMOVING during an upgrade MUST map to REMOVING_PACK (never MISSING_INSTALL).
        val removingOldSplit = outdatedSplit.copy(phase = NativePackPhase.REMOVING)
        val removingGuidance = OnDeviceUiProjections.projectInferPackGuidance(hw, removingOldSplit)
        assertTrue(removingGuidance.isRemoving)
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.REMOVING_PACK,
            OnDeviceUiProjections.resolveInferPackBannerMode(removingGuidance),
        )
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.REMOVING_PACK,
            OnDeviceUiProjections.resolveInferPackBannerMode(
                guidance = removingGuidance,
                packPhase = NativePackPhase.REMOVING,
                upgradeInFlight = true,
            ),
        )

        // Post-remove download with upgradeInFlight=true stays in UPGRADE_EXISTING mode.
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.UPGRADE_EXISTING,
            OnDeviceUiProjections.resolveInferPackBannerMode(
                guidance = OnDeviceUiProjections.projectInferPackGuidance(hw, downloadingInitial),
                packPhase = NativePackPhase.DOWNLOADING,
                upgradeInFlight = true,
            ),
        )
    }

    @Test
    fun `inline infer pack banner and upgrade trigger route PERMISSION_REQUIRED and READY_TO_INSTALL without restarting downloads`() {
        val hw = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            availableRamBytes = gib(6),
            androidApiLevel = 35,
            supportsFastGgmlEngine = true,
        )
        val base = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)

        // 1. NOT_INSTALLED -> START_INSTALL
        assertEquals(
            OnDeviceUiProjections.InlineInferPackActionKind.START_INSTALL,
            OnDeviceUiProjections.resolveInlineInferPackAction(base, OnDeviceUiProjections.projectInferPackGuidance(hw, base)),
        )

        // 2. PERMISSION_REQUIRED -> OPEN_INSTALL_PERMISSION (never restarts download!)
        val permPack = base.copy(phase = NativePackPhase.PERMISSION_REQUIRED)
        val permGuidance = OnDeviceUiProjections.projectInferPackGuidance(hw, permPack)
        assertEquals(
            OnDeviceUiProjections.InlineInferPackActionKind.OPEN_INSTALL_PERMISSION,
            OnDeviceUiProjections.resolveInlineInferPackAction(permPack, permGuidance),
        )
        assertEquals(
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.OPEN_INSTALL_PERMISSION,
            OnDeviceUiProjections.beginInferPackUpgrade(
                guidance = permGuidance,
                canRequestInstalls = false,
                packPhase = permPack.phase,
            ).second,
        )
        assertEquals(
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.INSTALL_STAGED,
            OnDeviceUiProjections.beginInferPackUpgrade(
                guidance = permGuidance,
                canRequestInstalls = true,
                packPhase = permPack.phase,
            ).second,
        )

        // 3. READY_TO_INSTALL -> INSTALL_STAGED (never restarts download!)
        val stagedPack = base.copy(phase = NativePackPhase.READY_TO_INSTALL)
        val stagedGuidance = OnDeviceUiProjections.projectInferPackGuidance(hw, stagedPack)
        assertEquals(
            OnDeviceUiProjections.InlineInferPackActionKind.INSTALL_STAGED,
            OnDeviceUiProjections.resolveInlineInferPackAction(stagedPack, stagedGuidance),
        )
        assertEquals(
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.INSTALL_STAGED,
            OnDeviceUiProjections.beginInferPackUpgrade(
                guidance = stagedGuidance,
                canRequestInstalls = true,
                packPhase = stagedPack.phase,
            ).second,
        )
        assertEquals(
            OnDeviceUiProjections.InferPackUpgradeTriggerAction.OPEN_INSTALL_PERMISSION,
            OnDeviceUiProjections.beginInferPackUpgrade(
                guidance = stagedGuidance,
                canRequestInstalls = false,
                packPhase = stagedPack.phase,
            ).second,
        )

        // 4. ERROR -> RETRY_INSTALL
        val errPack = base.copy(phase = NativePackPhase.ERROR)
        assertEquals(
            OnDeviceUiProjections.InlineInferPackActionKind.RETRY_INSTALL,
            OnDeviceUiProjections.resolveInlineInferPackAction(errPack, OnDeviceUiProjections.projectInferPackGuidance(hw, errPack)),
        )

        // 5. All busy, ready, and unsupported phases -> NONE
        for (noActionPhase in listOf(
            NativePackPhase.RESOLVING,
            NativePackPhase.DOWNLOADING,
            NativePackPhase.VERIFYING,
            NativePackPhase.INSTALLING,
            NativePackPhase.REMOVING,
            NativePackPhase.UNSUPPORTED_DEVICE,
            NativePackPhase.COMING_SOON,
        )) {
            val p = base.copy(phase = noActionPhase)
            assertEquals(
                "Phase $noActionPhase must not offer an inline install CTA",
                OnDeviceUiProjections.InlineInferPackActionKind.NONE,
                OnDeviceUiProjections.resolveInlineInferPackAction(p, OnDeviceUiProjections.projectInferPackGuidance(hw, p)),
            )
        }
        val readyPack = base.copy(phase = NativePackPhase.READY, installSource = NativePackInstallSource.SPLIT_INSTALLED)
        assertEquals(
            OnDeviceUiProjections.InlineInferPackActionKind.NONE,
            OnDeviceUiProjections.resolveInlineInferPackAction(readyPack, OnDeviceUiProjections.projectInferPackGuidance(hw, readyPack)),
        )
    }

    @Test
    fun onlyReplacingAnInstalledSplitShowsUpgradeProgress() {
        val hw = DeviceHardwareProfile(androidApiLevel = 35, supportsFastGgmlEngine = true)
        val missing = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        val downloading = OnDeviceUiProjections.projectInferPackGuidance(hw, missing.copy(phase = NativePackPhase.DOWNLOADING))
        for (phase in listOf(NativePackPhase.NOT_INSTALLED, NativePackPhase.READY_TO_INSTALL, NativePackPhase.ERROR)) {
            val guidance = OnDeviceUiProjections.projectInferPackGuidance(hw, missing.copy(phase = phase))
            val (firstInstall, _) = OnDeviceUiProjections.beginInferPackUpgrade(guidance, true, phase)
            assertEquals(
                OnDeviceUiProjections.InferPackBannerMode.MISSING_INSTALL,
                OnDeviceUiProjections.resolveInferPackBannerMode(downloading, upgradeInFlight = firstInstall.upgradeInFlight),
            )
        }
        val old = missing.copy(
            phase = NativePackPhase.READY, installSource = NativePackInstallSource.SPLIT_INSTALLED, engineVersion = "0.1.0",
        )
        val (pending, _) = OnDeviceUiProjections.beginInferPackUpgrade(OnDeviceUiProjections.projectInferPackGuidance(hw, old), true)
        val (replacement, _) = OnDeviceUiProjections.advancePendingPackUpgradeState(pending, NativePackPhase.NOT_INSTALLED)
        assertEquals(
            OnDeviceUiProjections.InferPackBannerMode.UPGRADE_EXISTING,
            OnDeviceUiProjections.resolveInferPackBannerMode(downloading, upgradeInFlight = replacement.upgradeInFlight),
        )
        val (finished, _) = OnDeviceUiProjections.advancePendingPackUpgradeState(replacement, NativePackPhase.READY)
        assertFalse(finished.upgradeInFlight)
    }

    @Test
    fun manualRemovalDoesNotPromiseAnUpdateInEitherLocale() {
        for (locale in listOf("values", "values-zh-rCN")) {
            val strings = parseStringsXml("src/main/res/$locale/strings_ondevice.xml")
            for (mode in listOf("simple", "expert")) {
                val body = strings.getValue("ondevice_pack_removing_${mode}_body")
                assertFalse(body, body.contains("install", ignoreCase = true))
                assertFalse(body, body.contains("\u5B89\u88C5"))
                assertFalse(body, body.contains("%2\$s"))
            }
        }
    }

    @Test
    fun qwen4SuppressesEngramInstallAdviceOnUnsupportedDevices() {
        val model = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val hw = DeviceHardwareProfile(androidApiLevel = 35, supportsFastGgmlEngine = true, totalRamBytes = gib(16))
        val missing = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        for ((hardware, pack) in listOf(
            hw.copy(androidApiLevel = 28, supportsFastGgmlEngine = false) to missing,
            hw to missing.copy(phase = NativePackPhase.UNSUPPORTED_DEVICE),
        )) {
            val launch = OnDeviceUiProjections.projectLaunchPreflight(model, hardware, pack)
            assertTrue(launch.unsupportedApiForFastGgml)
            val card = OnDeviceUiProjections.projectModelCard(model, hardware, inferPack = pack)
            val download = OnDeviceUiProjections.projectPreflight(
                DownloadPreflightResult(true, 1L, 2L), hardware, false, false, model, pack,
            )
            for (hint in listOf(launch.engramOffload, card.engramOffload, download.engramOffload)) {
                assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.NOT_APPLICABLE, hint.status)
                assertFalse(hint.isApplicable)
            }
        }
        val supported = OnDeviceUiProjections.projectLaunchPreflight(model, hw, missing)
        assertEquals(OnDeviceUiProjections.EngramOffloadUiStatus.ENGINE_PACK_MISSING, supported.engramOffload.status)
        assertTrue(supported.engramOffload.isApplicable)
    }

    @Test
    fun `resolveModelRowPackCue distinguishes API 28 unsupported from missing pack and Engram missing Simple copy says install`() {
        val api28Hw = DeviceHardwareProfile(
            totalRamBytes = gib(12),
            availableRamBytes = gib(6),
            androidApiLevel = 28,
            supportsFastGgmlEngine = false,
        )
        val api35Hw = api28Hw.copy(androidApiLevel = 35, supportsFastGgmlEngine = true)
        val notInstalled = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
        val ready = notInstalled.copy(phase = NativePackPhase.READY, installSource = NativePackInstallSource.SPLIT_INSTALLED)

        val spark = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
        val liteRt = OnDeviceModelCatalog.findById("qwen3-1.7b")!!

        // Downloaded GGUF on API 28 MUST show UNSUPPORTED_API (not NEEDS_PACK_INSTALL).
        assertEquals(
            OnDeviceUiProjections.ModelRowPackCue.UNSUPPORTED_API,
            OnDeviceUiProjections.resolveModelRowPackCue(spark, isDownloaded = true, isLoaded = false, hardware = api28Hw, inferPack = notInstalled),
        )
        // Downloaded GGUF on API 35 without pack -> NEEDS_PACK_INSTALL; with pack READY -> NONE; loaded -> NONE.
        assertEquals(
            OnDeviceUiProjections.ModelRowPackCue.NEEDS_PACK_INSTALL,
            OnDeviceUiProjections.resolveModelRowPackCue(spark, isDownloaded = true, isLoaded = false, hardware = api35Hw, inferPack = notInstalled),
        )
        assertEquals(
            OnDeviceUiProjections.ModelRowPackCue.NONE,
            OnDeviceUiProjections.resolveModelRowPackCue(spark, isDownloaded = true, isLoaded = false, hardware = api35Hw, inferPack = ready),
        )
        assertEquals(
            OnDeviceUiProjections.ModelRowPackCue.NONE,
            OnDeviceUiProjections.resolveModelRowPackCue(spark, isDownloaded = true, isLoaded = true, hardware = api35Hw, inferPack = notInstalled),
        )
        // LiteRT model never gets a GGML pack or API 29 cue.
        assertEquals(
            OnDeviceUiProjections.ModelRowPackCue.NONE,
            OnDeviceUiProjections.resolveModelRowPackCue(liteRt, isDownloaded = true, isLoaded = false, hardware = api28Hw, inferPack = notInstalled),
        )

        // Verify Simple-mode Engram missing copy asks to install (never contradicting install banner with "update/upgrade").
        val enStrings = parseStringsXml("src/main/res/values/strings_ondevice.xml")
        val zhStrings = parseStringsXml("src/main/res/values-zh-rCN/strings_ondevice.xml")
        val enMissing = enStrings["ondevice_engram_missing_simple"].orEmpty()
        val zhMissing = zhStrings["ondevice_engram_missing_simple"].orEmpty()
        assertTrue("EN Engram missing Simple copy must mention install: $enMissing", enMissing.contains("Install", ignoreCase = true))
        assertFalse("EN Engram missing Simple copy must not say update: $enMissing", enMissing.contains("Update", ignoreCase = true))
        assertTrue("ZH Engram missing Simple copy must mention install: $zhMissing", zhMissing.contains("\u5B89\u88C5"))
        assertFalse("ZH Engram missing Simple copy must not say upgrade: $zhMissing", zhMissing.contains("\u5347\u7EA7"))
    }
}
