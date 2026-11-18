plugins {
    id("com.android.application")
}

android {
    namespace = "com.questmdm.agent"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.questmdm.agent"
        // Quest 2/3/3S/Pro: Horizon OS 는 Android 12L(API 32) 이상 기반
        minSdk = 29
        // Meta Horizon OS 사이드로드 앱 표준 타깃. 34로 올려도 동작하도록 Manifest 에
        // specialUse FGS 타입/권한을 미리 선언해 두었다.
        targetSdk = 32
        versionCode = 1
        versionName = "1.0.0-poc"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // 사내 사이드로드 전용 APK — Play 스토어 targetSdk 정책 미적용
        disable += setOf("ExpiredTargetSdkVersion", "OldTargetApi")
        abortOnError = false
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
