package com.questmdm.agent

import android.app.Activity
import android.os.Bundle
import android.util.Log
import com.questmdm.agent.config.AgentConfig
import com.questmdm.agent.service.AgentForegroundService

/**
 * 화면 없는 프로비저닝/기동 Activity (Theme.NoDisplay → onCreate 에서 즉시 finish).
 *
 * 지원 extra:
 *   --es serverUrl ws://192.168.0.10:8080   관제 서버 주소 (변경 시 즉시 재연결)
 *   --es alias     Quest-01                 기기 별칭
 *   --es serial    1WMHH812345678           ADB 시리얼 (adb get-serialno 값)
 *   --ez kioskOff  true                     [비상] Kiosk 즉시 해제
 */
class MainActivity : Activity() {

    companion object {
        private const val TAG = "QMdmMain"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val config = AgentConfig(this)
        var reconnect = false

        intent?.getStringExtra("serverUrl")?.takeIf { it.isNotBlank() }?.let {
            if (it != config.serverUrl) reconnect = true
            config.serverUrl = it
            Log.i(TAG, "serverUrl = $it")
        }
        intent?.getStringExtra("serverHistory")?.takeIf { it.isNotBlank() }?.let { raw ->
            config.rememberServers(raw.split(',', '\n'))
        }
        intent?.getStringExtra("alias")?.takeIf { it.isNotBlank() }?.let {
            config.alias = it
            Log.i(TAG, "alias = $it")
        }
        intent?.getStringExtra("serial")?.takeIf { it.isNotBlank() }?.let {
            config.provisionedSerial = it
            Log.i(TAG, "serial = $it")
        }
        intent?.getStringExtra("deviceType")?.takeIf { it.isNotBlank() }?.let {
            config.deviceType = it
            Log.i(TAG, "deviceType = $it")
        }
        if (intent?.getBooleanExtra("kioskOff", false) == true) {
            config.kioskEnabled = false
            Log.w(TAG, "Kiosk disabled via MainActivity extra")
        }

        AgentForegroundService.start(
            this,
            if (reconnect) AgentForegroundService.ACTION_RECONNECT else AgentForegroundService.ACTION_START,
        )
        finish()
    }
}
