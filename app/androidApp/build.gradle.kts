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
        versionCode = 1
        versionName = "0.1.0"
        // AppAuth's redirect activity takes the scheme of the app's private-use redirect.
        manifestPlaceholders["appAuthRedirectScheme"] = "io.github.kbirger.clauderc"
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

    buildFeatures {
        compose = true
    }
}

dependencies {
    implementation(project(":shared"))
    implementation(libs.activity.compose)
    implementation(libs.fragment)
}
