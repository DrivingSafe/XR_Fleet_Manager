package com.questmdm.agent.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.questmdm.agent.service.AgentForegroundService

/**
 * 부팅 완료 / APK 업데이트 시 AgentForegroundService 자동 기동.
 *
 * 주의: 설치 직후 한 번도 실행되지 않은 앱은 'stopped state' 라서 BOOT_COMPLETED 를 받지 못한다.
 *       설치 후 반드시 MainActivity 를 1회 실행(프로비저닝 명령)할 것.
 */
class BootReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "QMdmBoot"
        private val HANDLED_ACTIONS = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            "android.intent.action.QUICKBOOT_POWERON",
            "com.htc.intent.action.QUICKBOOT_POWERON",
        )
    }

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action !in HANDLED_ACTIONS) return

        Log.i(TAG, "Received $action → starting AgentForegroundService")
        try {
            // BOOT_COMPLETED / MY_PACKAGE_REPLACED 는 Android 12+ 백그라운드 FGS 시작 제한의 예외 대상.
            // SYSTEM_ALERT_WINDOW 권한 보유 앱도 예외이므로 이중으로 보장된다.
            AgentForegroundService.start(context)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to start AgentForegroundService on $action", e)
        }
    }
}
