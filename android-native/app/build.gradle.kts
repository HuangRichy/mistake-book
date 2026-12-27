plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

val signingStore = System.getenv("ANDROID_SIGNING_KEY")?.let { file(it) }?.takeIf { it.exists() }

android {
    namespace = "com.local.mistakebook.nativeapp"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.local.mistakebook.nativeapp"
        minSdk = 23
        targetSdk = 36
        versionCode = 40160
        versionName = "0.4.2-beta.1"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    signingConfigs {
        if (signingStore != null) {
            create("release") {
                storeFile = signingStore
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = when {
                signingStore != null -> signingConfigs.getByName("release")
                System.getenv("ANDROID_UNSIGNED_RELEASE") == "true" -> null
                else -> signingConfigs.getByName("debug")
            }
        }
        debug {
            isMinifyEnabled = false
        }
    }

    androidResources {
        // Low-latency audio assets used by mochi-compose are memory-mapped directly from the APK.
        noCompress += listOf("wav")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += listOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "META-INF/versions/9/OSGI-INF/MANIFEST.MF",
            )
        }
    }

    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.mochi.compose)
    implementation(libs.mochi.icons)
    implementation(libs.mochi.nav.typed)

    // UniFFI Kotlin bindings runtime (JNA AAR)
    implementation("net.java.dev.jna:jna:${libs.versions.jna.get()}@aar")

    // On-device Chinese OCR & 4-tier PP-DocLayout ONNX inference
    implementation(libs.mlkit.text.recognition.chinese)
    implementation(libs.onnxruntime.android)

    // Fold / hinge crease observation & EXIF rotation normalization
    implementation(libs.androidx.window)
    implementation(libs.androidx.exifinterface)

    // AndroidX & Compose foundation
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)

    // Async, serialization & immutable collections used by Mochi APIs
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.collections.immutable)
}
