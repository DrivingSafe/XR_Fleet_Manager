package com.questmdm.agent.config

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.provider.Settings
import android.util.Log

/**
 * Agent 영속 설정 (SharedPreferences).
 * Kiosk 상태도 여기에 저장되므로 재부팅/프로세스 재시작 후에도 Kiosk 가 유지된다.
 *
 * 프로비저닝: MainActivity 에 intent extra 로 전달
 *   adb shell am start -n com.questmdm.agent/.MainActivity \
 *       --es serverUrl ws://192.168.0.10:8080 --es alias Quest-01 --es serial <ADB_SERIAL>
 */
class AgentConfig(context: Context) {

    companion object {
        private const val TAG = "QMdmConfig"
        private const val PREFS = "questmdm_agent"

        private const val KEY_SERVER_URL = "serverUrl"
        private const val KEY_SERVER_HISTORY = "serverHistory"
        private const val KEY_ALIAS = "alias"
        private const val KEY_SERIAL = "serial"
        private const val KEY_KIOSK_ENABLED = "kioskEnabled"
        private const val KEY_KIOSK_PACKAGE = "kioskPackage"
        private const val KEY_KIOSK_EXEMPT = "kioskExempt"
        private const val KEY_DEVICE_TYPE = "deviceType"
        private const val KEY_KEEP_AWAKE = "keepAwake"
        private const val KEY_SAVED_BRIGHTNESS = "savedBrightness"
        private const val MAX_SERVER_HISTORY = 12

        const val DEFAULT_SERVER_URL = "ws://192.168.0.10:8080"

        /** Kiosk 이탈로 간주하지 않는 패키지 (자기 자신은 항상 포함) */
        val DEFAULT_KIOSK_EXEMPT = setOf(
            "com.android.systemui",
            "com.android.permissioncontroller",
            "com.oculus.guardian",          // 경계(Guardian) 재설정 화면과 싸우지 않도록
        )
    }

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, null) ?: DEFAULT_SERVER_URL
        set(value) {
            val clean = value.trim()
            if (clean.isEmpty()) return
            prefs.edit().putString(KEY_SERVER_URL, clean).apply()
            rememberServer(clean)
        }

    /** 최근 접속/등록된 관제 PC WebSocket URL 목록 (현재 serverUrl 우선, 최대 12개 유지) */
    val serverHistory: List<String>
        get() {
            val ordered = linkedSetOf<String>()
            val primary = serverUrl.trim()
            if (primary.startsWith("ws://") || primary.startsWith("wss://")) {
                ordered.add(primary)
            }
            val raw = prefs.getString(KEY_SERVER_HISTORY, null).orEmpty()
            for (item in raw.split('\n', ',')) {
                val u = item.trim()
                if (u.startsWith("ws://") || u.startsWith("wss://")) {
                    ordered.add(u)
                }
            }
            return ordered.take(MAX_SERVER_HISTORY)
        }

    fun rememberServer(url: String) {
        val clean = url.trim()
        if (!clean.startsWith("ws://") && !clean.startsWith("wss://")) return
        val merged = linkedSetOf(clean)
        merged.addAll(serverHistory)
        prefs.edit()
            .putString(KEY_SERVER_HISTORY, merged.take(MAX_SERVER_HISTORY).joinToString("\n"))
            .apply()
    }

    fun rememberServers(urls: Collection<String>) {
        val merged = linkedSetOf<String>()
        merged.addAll(serverHistory)
        for (raw in urls) {
            val clean = raw.trim()
            if (clean.startsWith("ws://") || clean.startsWith("wss://")) {
                merged.add(clean)
            }
        }
        prefs.edit()
            .putString(KEY_SERVER_HISTORY, merged.take(MAX_SERVER_HISTORY).joinToString("\n"))
            .apply()
    }

    var alias: String
        get() = prefs.getString(KEY_ALIAS, null) ?: "Quest-${serial.takeLast(4)}"
        set(value) = prefs.edit().putString(KEY_ALIAS, value.trim()).apply()

    /** ADB 프로비저닝으로 주입된 시리얼 (adb get-serialno 와 동일해야 ADB 폴백 매핑이 성립) */
    var provisionedSerial: String?
        get() = prefs.getString(KEY_SERIAL, null)
        set(value) {
            prefs.edit().putString(KEY_SERIAL, value?.trim()).apply()
            cachedSerial = null
        }

    var kioskEnabled: Boolean
        get() = prefs.getBoolean(KEY_KIOSK_ENABLED, false)
        set(value) {
            prefs.edit().putBoolean(KEY_KIOSK_ENABLED, value).apply()
        }

    var kioskPackage: String?
        get() = prefs.getString(KEY_KIOSK_PACKAGE, null)
        set(value) {
            prefs.edit().putString(KEY_KIOSK_PACKAGE, value).apply()
        }

    /** 프로비저닝으로 명시 지정된 기기 종류 (예: QUEST, XREAL_AURA) */
    var deviceType: String?
        get() = prefs.getString(KEY_DEVICE_TYPE, null)?.takeIf { it.isNotBlank() }
        set(value) {
            prefs.edit().putString(KEY_DEVICE_TYPE, value?.trim()).apply()
        }

    /** OS 깊은 슬립(Quest 3S SensorLockActivity 유발) 진입을 막기 위한 상시 화면 유지 여부 (기본 true) */
    var keepAwake: Boolean
        get() = prefs.getBoolean(KEY_KEEP_AWAKE, true)
        set(value) {
            prefs.edit().putBoolean(KEY_KEEP_AWAKE, value).apply()
        }

    /** 소프트 절전(암전) 진입 직전의 시스템 밝기(0..255). 미저장 시 -1 */
    var savedBrightnessBeforeSleep: Int
        get() = prefs.getInt(KEY_SAVED_BRIGHTNESS, -1)
        set(value) {
            prefs.edit().putInt(KEY_SAVED_BRIGHTNESS, value).apply()
        }

    val kioskExemptPackages: Set<String>
        get() = (prefs.getStringSet(KEY_KIOSK_EXEMPT, null) ?: DEFAULT_KIOSK_EXEMPT) + appContext.packageName

    @Volatile
    private var cachedSerial: String? = null

    /**
     * 기기 시리얼 결정 순서:
     *  1) ADB 프로비저닝 값 (권장 — 일반 앱은 Android 10+ 에서 하드웨어 시리얼 접근 불가)
     *  2) Build.getSerial() (권한 없으면 SecurityException)
     *  3) ANDROID_ID 기반 대체 식별자 ("AID-..."): ADB 폴백 매핑 불가 → 경고 로그
     */
    val serial: String
        get() {
            cachedSerial?.let { return it }
            val resolved = provisionedSerial?.takeIf { it.isNotBlank() }
                ?: tryHardwareSerial()
                ?: fallbackSerial()
            cachedSerial = resolved
            return resolved
        }

    @SuppressLint("MissingPermission", "HardwareIds")
    private fun tryHardwareSerial(): String? = try {
        Build.getSerial().takeIf { it.isNotBlank() && it != Build.UNKNOWN }
    } catch (e: SecurityException) {
        null
    } catch (e: Exception) {
        null
    }

    @SuppressLint("HardwareIds")
    private fun fallbackSerial(): String {
        val androidId = Settings.Secure.getString(appContext.contentResolver, Settings.Secure.ANDROID_ID) ?: "unknown"
        Log.w(TAG, "ADB serial not provisioned; using ANDROID_ID fallback. ADB fallback mapping will use IP only.")
        return "AID-${androidId.uppercase()}"
    }
}
