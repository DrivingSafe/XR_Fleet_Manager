package com.questmdm.agent.watchdog

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Handler
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import android.util.Log
import com.questmdm.agent.config.AgentConfig

/**
 * UsageStatsManager 기반 Soft Kiosk.
 *
 * - 1초 주기로 UsageEvents 를 증분 조회하여 최상단(Resumed) 패키지를 추적한다.
 * - Kiosk 활성 + 화면 활성(isInteractive) 상태에서 타깃 앱을 이탈하면
 *   FLAG_ACTIVITY_NEW_TASK 로 즉시 재실행한다. (감지 ≤1s + 실행 → 2초 내 복귀)
 * - 슬립(헤드셋 벗음) 중에는 강제하지 않는다 — 수면 진입과 싸우지 않기 위함.
 * - 무한 재실행 루프 방지: 최소 간격 1.5s, 30s 내 8회 초과 시 15s 쿨다운.
 *
 * 스레드 모델: 모든 메서드는 생성자로 받은 [handler] 의 스레드에서 호출되어야 한다.
 *             (currentForeground 만 다른 스레드에서 읽기 가능)
 *
 * 필요 권한 (ADB 로 부여):
 *   appops set <pkg> GET_USAGE_STATS allow       — 포그라운드 조회
 *   appops set <pkg> SYSTEM_ALERT_WINDOW allow   — 백그라운드 Activity 시작 허용
 */
class SoftKioskManager(
    private val context: Context,
    private val handler: Handler,
    private val config: AgentConfig,
    private val listener: Listener? = null,
) {

    interface Listener {
        fun onForegroundChanged(packageName: String?)
        fun onKioskRelaunch(fromPackage: String?, targetPackage: String)
    }

    companion object {
        private const val TAG = "QMdmKiosk"

        const val POLL_INTERVAL_MS = 1_000L
        private const val INITIAL_LOOKBACK_MS = 60 * 60 * 1_000L
        /** 타깃 앱이 Paused 상태로 이 시간 이상 유지되면 이탈로 판정 (Activity 전환 중 오탐 방지) */
        private const val PAUSE_GRACE_MS = 1_500L
        private const val MIN_RELAUNCH_INTERVAL_MS = 1_500L
        private const val BURST_WINDOW_MS = 30_000L
        private const val BURST_LIMIT = 8
        private const val BURST_COOLDOWN_MS = 15_000L

        /** Quest VR 앱 런처 카테고리 (일부 VR 앱은 LAUNCHER 대신 이 카테고리만 가짐) */
        private const val OCULUS_VR_CATEGORY = "com.oculus.intent.category.VR"

        /**
         * Horizon OS 가 몰입형 앱 실행 직전 띄우는 전환 화면 (실기 확인: 실행 후 ~2s 표시, ~3s 에 앱 RESUMED).
         * 이 동안은 이탈로 보지 않고, [TRANSITION_GRACE_MS] 를 넘겨 머무를 때만 이탈로 판정.
         */
        val TRANSITION_PACKAGES = setOf("com.oculus.os.voidactivity")
        private const val TRANSITION_GRACE_MS = 5_000L

        /** UsageEvents.Event.ACTIVITY_DESTROYED (@hide, API 29+) */
        private const val EVENT_ACTIVITY_DESTROYED = 24
    }

    private val usageStats = context.getSystemService(UsageStatsManager::class.java)
    private val powerManager = context.getSystemService(PowerManager::class.java)
    private val pm: PackageManager = context.packageManager

    /** 현재 최상단 패키지 (판정 불가 시 null). 다른 스레드에서 읽기 가능 */
    @Volatile
    var currentForeground: String? = null
        private set

    /**
     * 현재 RESUMED 상태인 Activity 집합 ("pkg/class" → RESUMED 시각).
     * Horizon OS 는 다중 Resumed(시스템 패널 + 몰입형 앱 동시)이므로 '마지막 RESUMED 패키지' 하나로는
     * 판정이 틀린다 (실기 확인: vrshell 패널이 RESUMED→PAUSED 돼도 아래 앱은 재-RESUMED 이벤트가 없음).
     * 최상단 = 집합 내 가장 최근 RESUMED 항목.
     */
    private val resumedActivities = HashMap<String, Long>()
    private var foregroundSince = 0L
    private var lastQueryFrom = 0L

    private var running = false
    private var lastRelaunchAttemptAt = 0L
    private val relaunchHistory = ArrayDeque<Long>()
    private var cooldownUntil = 0L
    private var permissionWarned = false

    val isLocked: Boolean
        get() = config.kioskEnabled && !config.kioskPackage.isNullOrBlank()

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!running) return
            try {
                updateForeground()
                enforce(System.currentTimeMillis())
            } catch (e: Exception) {
                Log.e(TAG, "Kiosk poll error", e)
            }
            handler.postDelayed(this, POLL_INTERVAL_MS)
        }
    }

    // ─────────────────────────────────────────── lifecycle

    fun start() {
        if (running) return
        running = true
        lastQueryFrom = System.currentTimeMillis() - INITIAL_LOOKBACK_MS
        checkPermissions()
        handler.post(pollRunnable)
        Log.i(TAG, "Started (kioskLocked=$isLocked, target=${config.kioskPackage})")
    }

    fun stop() {
        running = false
        handler.removeCallbacks(pollRunnable)
    }

    // ─────────────────────────────────────────── public API

    /**
     * Kiosk 상태 변경 (영속 저장). 실행 자체는 하지 않는다 — 다음 poll 또는 [enforceNow] 에서 강제.
     * 비활성화 시 kioskPackage 는 유지 (재활성화 시 packageName 생략 가능).
     */
    fun setKiosk(enabled: Boolean, packageName: String?) {
        if (enabled) {
            requireNotNull(packageName) { "packageName required to enable kiosk" }
            config.kioskPackage = packageName
        }
        config.kioskEnabled = enabled
        relaunchHistory.clear()
        cooldownUntil = 0L
        lastRelaunchAttemptAt = 0L
        Log.i(TAG, "Kiosk ${if (enabled) "ENABLED → $packageName" else "DISABLED"}")
    }

    /** 즉시 포그라운드 갱신 후 Kiosk 강제 (SET_KIOSK 직후 호출) */
    fun enforceNow() {
        updateForeground()
        enforce(System.currentTimeMillis())
    }

    /** 즉시 포그라운드 재조회 후 반환 */
    fun refreshForeground(): String? {
        updateForeground()
        return currentForeground
    }

    /** 대상 패키지가 현재 Resumed 상태인지 */
    fun isResumed(packageName: String): Boolean =
        resumedActivities.keys.any { it.startsWith("$packageName/") }

    /** 최상단이 Horizon OS 앱 전환 화면인지 (앱 실행 진행 중) */
    fun isTransitioning(): Boolean = currentForeground in TRANSITION_PACKAGES

    fun isInstalled(packageName: String): Boolean = try {
        pm.getPackageInfo(packageName, 0)
        true
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    /**
     * 앱 실행 (Kiosk 복귀 / LAUNCH_APP 공용).
     * @return Intent 를 dispatch 했으면 true. 단, BAL 제한으로 OS 가 조용히 차단할 수 있으므로
     *         실제 실행 여부는 [isResumed] 로 사후 확인할 것.
     */
    fun launchApp(packageName: String): Boolean {
        val intent = buildLaunchIntent(packageName)
        if (intent == null) {
            Log.w(TAG, "No launchable activity for $packageName")
            return false
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)

        if (!Settings.canDrawOverlays(context)) {
            Log.w(TAG, "SYSTEM_ALERT_WINDOW not granted — background activity start may be blocked by OS")
        }
        return try {
            context.startActivity(intent)
            Log.i(TAG, "startActivity dispatched: ${intent.component ?: packageName}")
            true
        } catch (e: Exception) {
            Log.e(TAG, "startActivity failed for $packageName", e)
            false
        }
    }

    fun hasUsageAccess(): Boolean {
        val appOps = context.getSystemService(AppOpsManager::class.java)
        val mode = appOps.unsafeCheckOpNoThrow(
            AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName,
        )
        return mode == AppOpsManager.MODE_ALLOWED
    }

    // ─────────────────────────────────────────── internals

    private fun checkPermissions() {
        if (!hasUsageAccess()) {
            Log.e(TAG, "GET_USAGE_STATS not granted → foreground detection disabled. " +
                "Run: adb shell appops set ${context.packageName} GET_USAGE_STATS allow")
        }
        if (!Settings.canDrawOverlays(context)) {
            Log.e(TAG, "SYSTEM_ALERT_WINDOW not granted → kiosk relaunch will be blocked. " +
                "Run: adb shell appops set ${context.packageName} SYSTEM_ALERT_WINDOW allow")
        }
    }

    /**
     * UsageEvents 증분 조회로 최상단 패키지 상태 갱신.
     * 이벤트는 수 ms~수백 ms 지연 기록될 수 있으므로 조회 시작점은 '마지막 이벤트 시각' 기준으로 잡는다.
     */
    private fun updateForeground() {
        val now = System.currentTimeMillis()
        val events = try {
            usageStats.queryEvents(lastQueryFrom, now)
        } catch (e: Exception) {
            if (!permissionWarned) {
                Log.e(TAG, "queryEvents failed", e)
                permissionWarned = true
            }
            return
        } ?: return

        val previous = currentForeground
        val event = UsageEvents.Event()
        var latestTs = -1L

        while (events.hasNextEvent()) {
            events.getNextEvent(event)
            if (event.timeStamp > latestTs) latestTs = event.timeStamp
            val key = "${event.packageName}/${event.className}"
            when (event.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED -> resumedActivities[key] = event.timeStamp
                UsageEvents.Event.ACTIVITY_PAUSED,
                UsageEvents.Event.ACTIVITY_STOPPED,
                EVENT_ACTIVITY_DESTROYED -> resumedActivities.remove(key)
            }
        }
        if (latestTs >= 0) lastQueryFrom = latestTs + 1

        currentForeground = resumedActivities.maxByOrNull { it.value }?.key?.substringBefore('/')

        if (previous != currentForeground) {
            foregroundSince = now
            Log.i(TAG, "Foreground: $previous → $currentForeground (resumed=${resumedActivities.keys})")
            listener?.onForegroundChanged(currentForeground)
        }
    }

    private fun enforce(now: Long) {
        if (!isLocked) return
        val target = config.kioskPackage ?: return

        // 슬립/디스플레이 OFF 중에는 강제하지 않음
        if (!powerManager.isInteractive) return

        val fg = currentForeground
        val deviated = when {
            // 아무것도 RESUMED 아님 (타깃 종료/크래시 등). Activity 전환 순간의 공백은 유예
            fg == null -> now - foregroundSince > PAUSE_GRACE_MS
            fg == target -> false
            fg in TRANSITION_PACKAGES -> now - foregroundSince > TRANSITION_GRACE_MS
            fg in config.kioskExemptPackages -> false
            else -> true
        }
        if (!deviated) return

        if (now < cooldownUntil) return
        if (now - lastRelaunchAttemptAt < MIN_RELAUNCH_INTERVAL_MS) return
        lastRelaunchAttemptAt = now

        while (relaunchHistory.isNotEmpty() && now - relaunchHistory.first() > BURST_WINDOW_MS) {
            relaunchHistory.removeFirst()
        }
        if (relaunchHistory.size >= BURST_LIMIT) {
            cooldownUntil = now + BURST_COOLDOWN_MS
            relaunchHistory.clear()
            Log.w(TAG, "Relaunch burst limit hit ($BURST_LIMIT/${BURST_WINDOW_MS}ms) → cooldown ${BURST_COOLDOWN_MS}ms")
            return
        }

        if (!isInstalled(target)) {
            Log.w(TAG, "Kiosk target not installed: $target")
            return
        }

        Log.w(TAG, "KIOSK VIOLATION: foreground=$fg (resumed=${resumedActivities.keys}) → relaunch $target")
        if (launchApp(target)) {
            relaunchHistory.addLast(now)
            listener?.onKioskRelaunch(fg, target)
        }
    }

    @Suppress("DEPRECATION")
    private fun buildLaunchIntent(packageName: String): Intent? {
        pm.getLaunchIntentForPackage(packageName)?.let { return it }

        val vrQuery = Intent(Intent.ACTION_MAIN)
            .addCategory(OCULUS_VR_CATEGORY)
            .setPackage(packageName)
        val info = pm.queryIntentActivities(vrQuery, 0).firstOrNull()?.activityInfo ?: return null
        return Intent(Intent.ACTION_MAIN)
            .addCategory(OCULUS_VR_CATEGORY)
            .setComponent(ComponentName(info.packageName, info.name))
    }
}
