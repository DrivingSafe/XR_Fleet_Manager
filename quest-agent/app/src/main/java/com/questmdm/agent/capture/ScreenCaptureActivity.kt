package com.questmdm.agent.capture

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.os.Bundle
import android.util.Log

/**
 * MediaProjection 동의(createScreenCaptureIntent)를 받기 위한 투명 Activity.
 * PROJECT_MEDIA appop 이 부여된 기기에서는 사용자 팝업 없이 즉시 RESULT_OK 로 응답된다.
 */
class ScreenCaptureActivity : Activity() {

    companion object {
        private const val TAG = "QMdmCaptureAct"
        private const val REQ_CAPTURE = 9101

        fun launch(context: Context) {
            val intent = Intent(context, ScreenCaptureActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
            }
            context.startActivity(intent)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            val mgr = getSystemService(MediaProjectionManager::class.java)
            @Suppress("DEPRECATION")
            startActivityForResult(mgr.createScreenCaptureIntent(), REQ_CAPTURE)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to request MediaProjection", e)
            ScreenCapture.onPermissionDenied("request failed: ${e.message}")
            finish()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_CAPTURE) return
        if (resultCode == RESULT_OK && data != null) {
            val appCtx = applicationContext
            ScreenCaptureService.start(appCtx) {
                ScreenCapture.onPermissionGranted(appCtx, resultCode, data)
            }
        } else {
            Log.w(TAG, "MediaProjection denied (resultCode=$resultCode)")
            ScreenCapture.onPermissionDenied("user denied or cancelled (code=$resultCode)")
        }
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }
}
