package com.questmdm.agent.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.questmdm.agent.config.AgentConfig
import com.questmdm.agent.service.AgentForegroundService

/**
 * 부팅 완료 / APK 업데이트 / USB 프로비저닝 브로드캐스트 수신 시 AgentForegroundService 자동 기동.
 *
 * Quest(Horizon OS)는 헤드셋 미착용(슬립) 상태에서 Activity(MainActivity) 시작이 보류되므로,
 * USB 프로비저닝 시 명시적 브로드캐스트(ACTION_PROVISION + FLAG_INCLUDE_STOPPED_PACKAGES)를 보내면
 * 헤드셋을 착용하지 않아도 즉시 설정 저장 + stopped 상태 해제 + 서비스 재연결이 수행된다.
 */
class BootReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "QMdmBoot"
        const val ACTION_PROVISION = "com.questmdm.agent.action.PROVISION"

        private val HANDLED_ACTIONS = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            "android.intent.action.QUICKBOOT_POWERON",
            "com.htc.intent.action.QUICKBOOT_POWERON",
            ACTION_PROVISION,
        )
    }

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action !in HANDLED_ACTIONS) return

        var serviceAction = AgentForegroundService.ACTION_START
        if (action == ACTION_PROVISION) {
            val config = AgentConfig(context)
            intent.getStringExtra("serverUrl")?.takeIf { it.isNotBlank() }?.let {
                config.serverUrl = it
                Log.i(TAG, "Provisioned serverUrl = $it")
            }
            intent.getStringExtra("serverHistory")?.takeIf { it.isNotBlank() }?.let { raw ->
                config.rememberServers(raw.split(',', '\n'))
                Log.i(TAG, "Provisioned serverHistory (${config.serverHistory.size} urls)")
            }
            intent.getStringExtra("alias")?.takeIf { it.isNotBlank() }?.let {
                config.alias = it
                Log.i(TAG, "Provisioned alias = $it")
            }
            intent.getStringExtra("serial")?.takeIf { it.isNotBlank() }?.let {
                config.provisionedSerial = it
                Log.i(TAG, "Provisioned serial = $it")
            }
            intent.getStringExtra("deviceType")?.takeIf { it.isNotBlank() }?.let {
                config.deviceType = it
                Log.i(TAG, "Provisioned deviceType = $it")
            }
            if (intent.getBooleanExtra("kioskOff", false)) {
                config.kioskEnabled = false
            }
            serviceAction = AgentForegroundService.ACTION_RECONNECT
        }

        Log.i(TAG, "Received $action → starting AgentForegroundService ($serviceAction)")
        try {
            AgentForegroundService.start(context, serviceAction)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to start AgentForegroundService on $action", e)
        }
    }
}
