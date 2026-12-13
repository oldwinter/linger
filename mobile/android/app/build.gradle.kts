import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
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
            isMinifyEnabled = false
        }
        release {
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

    packaging {
        jniLibs {
            // Compress .so libraries in direct-install APKs; Android extracts them on install
            // and mmaps their 16 KB PT_LOAD-aligned ELF segments from file offset 0.
            // Pass -Plinger.uncompressedNativeLibs=true for Play Store AAB / uncompressed builds.
            useLegacyPackaging = !uncompressedNativeLibs
        }
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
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

    testImplementation(libs.junit)
}
