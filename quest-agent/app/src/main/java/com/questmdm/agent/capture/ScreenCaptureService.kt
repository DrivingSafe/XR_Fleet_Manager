package com.questmdm.agent.capture

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Android 14+(API 34+) 에서 MediaProjection.getMediaProjection() 호출 전에
 * foregroundServiceType="mediaProjection" 포그라운드 서비스가 먼저 실행 중이어야 한다.
 */
class ScreenCaptureService : Service() {

    companion object {
        private const val CHANNEL_ID = "questmdm_capture"
        private const val NOTIFICATION_ID = 2

        @Volatile
        private var onReadyCallback: (() -> Unit)? = null

        fun start(context: Context, onReady: () -> Unit) {
            onReadyCallback = onReady
            val intent = Intent(context, ScreenCaptureService::class.java)
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            onReadyCallback = null
            context.stopService(Intent(context, ScreenCaptureService::class.java))
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureNotificationChannel()
        val notification = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("XR Fleet 화면 미러링 중")
            .setContentText("관제 대시보드로 화면을 전송하고 있습니다.")
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        val cb = onReadyCallback
        onReadyCallback = null
        cb?.invoke()
        return START_NOT_STICKY
    }

    private fun ensureNotificationChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val ch = NotificationChannel(CHANNEL_ID, "화면 미러링", NotificationManager.IMPORTANCE_LOW)
        ch.setShowBadge(false)
        nm.createNotificationChannel(ch)
    }
}
