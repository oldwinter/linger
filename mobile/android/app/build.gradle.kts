import org.gradle.api.DefaultTask
import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.provider.Property
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputFiles
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.io.File
import java.util.zip.ZipFile

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

abstract class ExtractVoicePackNativeLibsTask : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val aarFiles: ConfigurableFileCollection

    @get:Input
    abstract val targetAbi: Property<String>

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun extract() {
        val abi = targetAbi.get().trim()
        val requiredLibs = setOf(
            "liblkjingle_peerconnection_so.so",
            "liblivekit_ffi.so",
            "libjnidispatch.so",
        )
        val outRoot = outputDir.get().asFile
        if (outRoot.exists()) {
            outRoot.deleteRecursively()
        }
        val abiDir = File(outRoot, abi).apply { mkdirs() }
        val extracted = mutableSetOf<String>()
        val entryPrefix = "jni/$abi/"

        for (artifact in aarFiles.files.sortedBy { it.name }) {
            if (!artifact.isFile || !artifact.name.endsWith(".aar", ignoreCase = true)) {
                continue
            }
            ZipFile(artifact).use { zip ->
                val entries = zip.entries()
                while (entries.hasMoreElements()) {
                    val entry = entries.nextElement()
                    if (entry.isDirectory || !entry.name.startsWith(entryPrefix)) continue
                    val libName = entry.name.removePrefix(entryPrefix)
                    if (libName !in requiredLibs || libName in extracted) continue
                    val dst = File(abiDir, libName)
                    zip.getInputStream(entry).use { input ->
                        dst.outputStream().use { output -> input.copyTo(output) }
                    }
                    extracted += libName
                }
            }
        }

        val missing = requiredLibs - extracted
        check(missing.isEmpty()) {
            "Failed to extract required Voice Pack native libraries for ABI $abi: missing=${missing.sorted()}"
        }
    }
}

val hasPrebuiltCore = file("src/main/jniLibs/arm64-v8a/liblingercore.so").exists() ||
    file("src/main/jniLibs/x86_64/liblingercore.so").exists()

val releaseVersionName: String = (findProperty("lingerVersionName") as String?)
    ?.trim()
    ?.takeIf { it.isNotEmpty() }
    ?: "0.1.0"

fun computeVersionCode(version: String): Int {
    val core = version.substringBefore('-').substringBefore('+')
    val parts = core.split('.').mapNotNull { it.toIntOrNull() }
    val major = parts.getOrElse(0) { 0 }.coerceIn(0, 999)
    val minor = parts.getOrElse(1) { 0 }.coerceIn(0, 99)
    val patch = parts.getOrElse(2) { 0 }.coerceIn(0, 99)
    // Offset above legacy MyGo builds so existing installations upgrade in place.
    return 1_000_000 + major * 10_000 + minor * 100 + patch
}

val releaseVersionCode: Int = (findProperty("lingerVersionCode") as String?)
    ?.trim()
    ?.toIntOrNull()
    ?.takeIf { it > 0 }
    ?: computeVersionCode(releaseVersionName)

val releaseKeystorePath: String = System.getenv("ANDROID_KEYSTORE_PATH").orEmpty().trim()
val hasReleaseKeystore: Boolean = releaseKeystorePath.isNotEmpty() && file(releaseKeystorePath).isFile
val uncompressedNativeLibs: Boolean = providers
    .gradleProperty("linger.uncompressedNativeLibs")
    .map { it.trim().equals("true", ignoreCase = true) }
    .getOrElse(false)

// Two-tier Android packaging switch:
// - false (default): slim companion APK (~10.7 MB) excluding the 3 LiveKit WebRTC native libraries,
//   which are delivered on demand via the signed voice_pack Split APK.
// - true: full offline APK (~17.5 MB) with LiveKit WebRTC native libraries bundled inline.
val bundleVoiceNativeLibs: Boolean = providers
    .gradleProperty("linger.bundleVoiceNativeLibs")
    .map { it.trim().equals("true", ignoreCase = true) }
    .getOrElse(false)

val voicePackReleaseRepo: String = providers
    .gradleProperty("linger.voicePackRepo")
    .map { it.trim() }
    .filter { it.isNotEmpty() }
    .getOrElse("oldwinter/linger")

val voicePackBaseUrl: String = providers
    .gradleProperty("linger.voicePackBaseUrl")
    .map { it.trim().trimEnd('/') }
    .getOrElse("")

val voicePackMirrorUrls: String = providers
    .gradleProperty("linger.voicePackMirrors")
    .map { it.trim() }
    .getOrElse("")

val voicePackTargetAbi: String = providers
    .gradleProperty("linger.voicePackAbi")
    .map { it.trim() }
    .filter { it.isNotEmpty() }
    .getOrElse("arm64-v8a")

// Build-time App Store 5.2.3 guard:
// - true (default): enables bundled curated public HTTPS radio directory alongside BYO HTTPS streams.
// - false: disables public catalog and allows user BYO HTTPS M3U/stream URLs only.
val enablePublicRadioDirectory: Boolean = providers
    .gradleProperty("linger.enablePublicRadioDirectory")
    .orElse(providers.gradleProperty("ENABLE_PUBLIC_RADIO_DIRECTORY"))
    .map { !it.trim().equals("false", ignoreCase = true) }
    .getOrElse(true)

val voiceNativeLibExcludes = listOf(
    "**/liblkjingle_peerconnection_so.so",
    "**/liblivekit_ffi.so",
    "**/libjnidispatch.so",
)

fun String.escapeBuildConfig(): String =
    replace("\\", "\\\\").replace("\"", "\\\"")

android {
    namespace = "dev.oldwinter.lingerx"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    ndkVersion = "27.2.12479018"

    defaultConfig {
        applicationId = "dev.oldwinter.lingerx.mobile"
        minSdk = 26
        targetSdk = 36
        versionCode = releaseVersionCode
        versionName = releaseVersionName

        buildConfigField("boolean", "VOICE_NATIVE_LIBS_BUNDLED", bundleVoiceNativeLibs.toString())
        buildConfigField("String", "VOICE_PACK_SPLIT_NAME", "\"voice_pack\"")
        buildConfigField("String", "INFER_PACK_BASE_SPLIT_NAME", "\"infer_pack_base_arm64\"")
        buildConfigField("String", "INFER_PACK_HEXAGON_SPLIT_NAME", "\"infer_pack_hexagon_arm64\"")
        buildConfigField("String", "INFER_ENGINE_VERSION", "\"0.3.0\"")
        buildConfigField(
            "String",
            "VOICE_PACK_RELEASE_REPO",
            "\"${voicePackReleaseRepo.escapeBuildConfig()}\"",
        )
        buildConfigField(
            "String",
            "VOICE_PACK_BASE_URL",
            "\"${voicePackBaseUrl.escapeBuildConfig()}\"",
        )
        buildConfigField(
            "String",
            "VOICE_PACK_MIRROR_URLS",
            "\"${voicePackMirrorUrls.escapeBuildConfig()}\"",
        )
        buildConfigField("boolean", "ENABLE_PUBLIC_RADIO_DIRECTORY", enablePublicRadioDirectory.toString())

        vectorDrawables {
            useSupportLibrary = false
        }

        if (hasPrebuiltCore) {
            ndk {
                if (file("src/main/jniLibs/arm64-v8a/liblingercore.so").exists()) {
                    abiFilters += "arm64-v8a"
                }
                if (file("src/main/jniLibs/x86_64/liblingercore.so").exists()) {
                    abiFilters += "x86_64"
                }
            }
            externalNativeBuild {
                cmake {
                    arguments += listOf("-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON")
                }
            }
        }
    }

    signingConfigs {
        if (hasReleaseKeystore) {
            create("release") {
                storeFile = file(releaseKeystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD").orEmpty()
                keyAlias = System.getenv("ANDROID_KEY_ALIAS").orEmpty().ifBlank { "lingerx" }
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                    ?.takeIf { it.isNotEmpty() }
                    ?: System.getenv("ANDROID_KEYSTORE_PASSWORD").orEmpty()
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            resValue("string", "shortcut_target_package", "dev.oldwinter.lingerx.mobile.debug")
            isMinifyEnabled = false
        }
        release {
            resValue("string", "shortcut_target_package", "dev.oldwinter.lingerx.mobile")
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = if (hasReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    if (hasPrebuiltCore) {
        externalNativeBuild {
            cmake {
                path = file("src/main/cpp/CMakeLists.txt")
                version = "3.22.1"
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    androidResources {
        // Retain only LingerX's supported languages (default English + Simplified Chinese)
        // and drop unused Material/AndroidX locale entries from resources.arsc.
        localeFilters += listOf("en", "zh-rCN")
    }

    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }

    packaging {
        jniLibs {
            // Compress .so libraries in direct-install APKs; Android extracts them on install
            // and mmaps their 16 KB PT_LOAD-aligned ELF segments from file offset 0.
            // Pass -Plinger.uncompressedNativeLibs=true for Play Store AAB / uncompressed builds.
            useLegacyPackaging = !uncompressedNativeLibs
            if (!bundleVoiceNativeLibs) {
                excludes += voiceNativeLibExcludes
            }
        }
        resources {
            excludes += listOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "/META-INF/*.version",
                "/META-INF/androidx/**/LICENSE.txt",
                "/DebugProbesKt.bin",
                "/kotlin-tooling-metadata.json",
                "/google/protobuf/*.proto",
            )
        }
    }
}

tasks.register<ExtractVoicePackNativeLibsTask>("extractVoicePackNativeLibs") {
    group = "build"
    description = "Extracts the 3 LiveKit WebRTC native libraries for packaging the signed voice_pack Split APK."
    targetAbi.set(voicePackTargetAbi)
    outputDir.set(layout.buildDirectory.dir("intermediates/voice-pack-libs"))
    aarFiles.from(
        configurations.named("releaseRuntimeClasspath").map { cfg ->
            cfg.incoming.artifactView {
                attributes.attribute(
                    org.gradle.api.attributes.Attribute.of("artifactType", String::class.java),
                    "aar",
                )
                lenient(true)
            }.files
        },
    )
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        freeCompilerArgs.addAll(
            "-opt-in=androidx.compose.material3.ExperimentalMaterial3Api",
            "-opt-in=kotlinx.serialization.ExperimentalSerializationApi",
        )
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material3)
    debugImplementation(libs.androidx.compose.ui.tooling)

    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)

    // Optional CameraX preview surface for Connect QR pairing (graceful fallback without camera).
    implementation(libs.androidx.camera.core)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)

    // Biometric / device-credential App Lock (pin Fragment >= 1.3.0 for ActivityResult).
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.fragment.ktx)

    // Foldable hinge & posture detection (book / tabletop / cover transitions, zero GMS).
    implementation(libs.androidx.window)

    // Native LiveKit WebRTC SDK for Live Voice microphone streaming (16 KB ELF aligned).
    implementation(libs.livekit.android)

    // Pure Java/Kotlin Media3 ExoPlayer + MediaSession for World Radio HTTPS audio streaming.
    implementation(libs.androidx.media3.common)
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.exoplayer.hls)
    implementation(libs.androidx.media3.session)

    // Native LiteRT-LM on-device LLM runtime (zero model weights bundled in APK).
    implementation(libs.litertlm.android)

    // WorkManager for Android 15+ ForegroundService dataSync timeout checkpoint handoff.
    implementation(libs.androidx.work.runtime.ktx)

    testImplementation(libs.junit)
}
