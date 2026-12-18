plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.compose.compiler)
}

kotlin {
    jvmToolchain(21)
}

android {
    namespace = "io.github.kbirger.clauderc"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.kbirger.clauderc"
        minSdk = 30
        targetSdk = 36
        // The release workflow sets both from the release tag (scripts/ci/build-apk.sh).
        versionCode = System.getenv("APP_VERSION_CODE")?.toInt() ?: 1
        versionName = System.getenv("APP_VERSION_NAME") ?: "0.1.0"
    }

    // CI signs test builds with one key from the repository's secrets (see .github/workflows/app.yml), so a new build
    // installs over the last one. A local build keeps the usual debug key.
    System.getenv("APP_DEBUG_KEYSTORE_FILE")?.let { keystorePath ->
        signingConfigs.getByName("debug") {
            storeFile = file(keystorePath)
            storePassword = System.getenv("APP_DEBUG_KEYSTORE_PASSWORD")
            keyAlias = "clauderc-debug"
            keyPassword = System.getenv("APP_DEBUG_KEYSTORE_PASSWORD")
        }
    }

    // The release APK is signed with the app's release key, from the repository's secrets (scripts/ci/build-apk.sh).
    // Without it, the release build is unsigned and cannot be installed.
    System.getenv("ANDROID_KEYSTORE_FILE")?.let { keystorePath ->
        val release =
            signingConfigs.create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        buildTypes.getByName("release").signingConfig = release
    }

    buildFeatures {
        compose = true
    }

    // Android Lint runs in `check`, over this module and the shared module, and any warning fails the build. Suppress a
    // finding only where it is on purpose, with the reason next to it.
    lint {
        checkDependencies = true
        warningsAsErrors = true
        abortOnError = true
        // Checks of newer versions (also of the newest Android API on the machine) depend on the day's releases, not on
        // the change: they would fail a build at random.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
}

dependencies {
    implementation(project(":shared"))
    implementation(libs.activity.compose)
    implementation(libs.fragment)
}
