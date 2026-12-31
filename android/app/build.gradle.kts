import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.exists()) {
        keystorePropsFile.inputStream().use { load(it) }
    }
}

android {
    namespace = "com.saydralink.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.saydralink.app"
        minSdk = 26
        targetSdk = 34
        versionCode = 10
        versionName = "0.7.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        val hasCustomReleaseKey = keystorePropsFile.exists() && !keystoreProps.getProperty("storeFile").isNullOrBlank()
        buildConfigField("boolean", "IS_LEGACY_COMPAT_SIGNING", (!hasCustomReleaseKey || keystoreProps.getProperty("legacy") == "true").toString())
    }

    signingConfigs {
        if (keystorePropsFile.exists() && !keystoreProps.getProperty("storeFile").isNullOrBlank()) {
            create("releaseCustom") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            // 安全修复（风险 1）：禁止在未配置正式 keystore 时静默回退 Debug 签名！
            // - 配置了 android/keystore.properties 时使用正式发布签名；
            // - 如确需兼容 v0.3.0/v0.4.x 已安装旧版直接覆盖升级，须显式传入 -PallowDebugReleaseSigning=true
            //   （或环境变量 SAYDRA_ALLOW_DEBUG_RELEASE_SIGNING=true），否则 release 组装任务将报错拦截。
            val customSigning = signingConfigs.findByName("releaseCustom")
            val allowLegacyCompat =
                (project.findProperty("allowDebugReleaseSigning")?.toString()?.equals("true", ignoreCase = true) == true) ||
                System.getenv("SAYDRA_ALLOW_DEBUG_RELEASE_SIGNING")?.equals("true", ignoreCase = true) == true
            if (customSigning != null) {
                signingConfig = customSigning
            } else if (allowLegacyCompat) {
                signingConfig = signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

gradle.taskGraph.whenReady {
    val wantsReleasePackage = allTasks.any {
        it.name.equals("assembleRelease", ignoreCase = true) ||
            it.name.equals("bundleRelease", ignoreCase = true) ||
            it.name.equals("packageRelease", ignoreCase = true)
    }
    if (wantsReleasePackage) {
        val hasCustomReleaseKey = keystorePropsFile.exists() && !keystoreProps.getProperty("storeFile").isNullOrBlank()
        val allowLegacyCompat =
            (project.findProperty("allowDebugReleaseSigning")?.toString()?.equals("true", ignoreCase = true) == true) ||
                System.getenv("SAYDRA_ALLOW_DEBUG_RELEASE_SIGNING")?.equals("true", ignoreCase = true) == true
        if (!hasCustomReleaseKey && !allowLegacyCompat) {
            throw org.gradle.api.GradleException(
                "安全拦截（风险 1 修复）：未检测到 android/keystore.properties，已禁止静默回退 Debug 签名或产出未签名 Release APK。" +
                    "请配置正式 keystore.properties；如确需兼容 v0.3.0~v0.4.x 已安装旧版直接覆盖升级，请显式传入 -PallowDebugReleaseSigning=true。"
            )
        }
    }
}

dependencyLocking {
    lockAllConfigurations()
}

// v0.6.0 双端规则单一权威源自动同步：构建与单测前自动从 ../../shared-rules/subject-rules.json 同步至 Android assets
val syncSharedSubjectRules = tasks.register<Copy>("syncSharedSubjectRules") {
    val sharedRulesFile = rootProject.file("../shared-rules/subject-rules.json")
    onlyIf { sharedRulesFile.exists() }
    from(sharedRulesFile)
    into(layout.projectDirectory.dir("src/main/assets/rules"))
}

tasks.matching { it.name == "preBuild" }.configureEach {
    dependsOn(syncSharedSubjectRules)
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.09.00")
    implementation(composeBom)
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.6")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.6")
    implementation("androidx.activity:activity-compose:1.9.2")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    // 成熟标准库：TLS 1.3 + WebSocket、Android Keystore 加密存储、离线二维码扫描
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
