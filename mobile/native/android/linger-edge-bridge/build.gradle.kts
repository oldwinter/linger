plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.oldwinter.lingerx.edge"
    compileSdk = 35

    defaultConfig {
        minSdk = 26
        consumerProguardFiles("consumer-rules.pro")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-common:2.8.7")

    // Optional on-device LiteRT / MediaPipe Tasks GenAI & Text Embedder runtimes.
    // Declared compileOnly so host apps opt in to native .so AARs explicitly:
    //   implementation("com.google.mediapipe:tasks-genai:0.10.22")
    //   implementation("com.google.mediapipe:tasks-text:0.10.21")
    compileOnly("com.google.mediapipe:tasks-genai:0.10.22")
    compileOnly("com.google.mediapipe:tasks-text:0.10.21")
}
