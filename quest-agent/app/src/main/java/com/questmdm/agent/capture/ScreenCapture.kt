package com.questmdm.agent.capture

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.PixelFormat
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import java.io.ByteArrayOutputStream

/**
 * MediaProjection + VirtualDisplay + ImageReader 기반 기기 전체 화면 캡처.
 * Unity SDK 미러링이 없는 외부 앱이나 시스템 홈 화면도 관제 대시보드에 JPEG 프레임으로 전송한다.
 */
class ScreenCapture(
    private val context: Context,
    private val listener: Listener,
    private val canSendFrame: () -> Boolean,
) {

    interface Listener {
        fun onCaptureStarted(width: Int, height: Int, fps: Int)
        fun onCaptureFailed(reason: String)
        fun onFrame(width: Int, height: Int, jpegBytes: ByteArray, timestamp: Long)
    }

    companion object {
        private const val TAG = "QMdmCapture"
        private const val VIRTUAL_DISPLAY_DPI = 320

        @Volatile
        private var activeInstance: ScreenCapture? = null

        fun onPermissionGranted(context: Context, resultCode: Int, data: Intent) {
            activeInstance?.handlePermissionGranted(context, resultCode, data)
        }

        fun onPermissionDenied(reason: String) {
            activeInstance?.handlePermissionDenied(reason)
        }
    }

    private val captureThread = HandlerThread("QMdmCapture").apply { start() }
    private val captureHandler = Handler(captureThread.looper)

    @Volatile
    private var targetFps = 10

    @Volatile
    private var targetWidth = 640

    @Volatile
    private var targetHeight = 360

    @Volatile
    private var targetQuality = 50

    @Volatile
    private var running = false

    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var reusableRawBitmap: Bitmap? = null
    private var reusableCroppedBitmap: Bitmap? = null
    private var reusableCroppedCanvas: Canvas? = null
    private val reusableOut = ByteArrayOutputStream(32 * 1024)
    private val cropRect = Rect()
    private var lastFrameAtMs = 0L
    private var requestingPermission = false

    fun start(fps: Int, width: Int, height: Int, quality: Int) {
        activeInstance = this
        val sizeChanged = width != targetWidth || height != targetHeight
        targetFps = fps.coerceIn(1, 30)
        targetWidth = width.coerceIn(160, 1920)
        targetHeight = height.coerceIn(90, 1080)
        targetQuality = quality.coerceIn(10, 95)
        running = true

        captureHandler.post {
            val proj = mediaProjection
            if (proj != null) {
                if (virtualDisplay == null || imageReader == null || sizeChanged) {
                    recreateSurface(proj)
                }
                listener.onCaptureStarted(targetWidth, targetHeight, targetFps)
                return@post
            }
            if (!requestingPermission) {
                requestingPermission = true
                ScreenCaptureActivity.launch(context)
            }
        }
    }

    fun stop() {
        running = false
        requestingPermission = false
        captureHandler.post {
            releaseAll()
            ScreenCaptureService.stop(context)
        }
    }

    fun release() {
        running = false
        requestingPermission = false
        if (activeInstance === this) activeInstance = null
        captureHandler.post {
            releaseAll()
            ScreenCaptureService.stop(context)
            captureThread.quitSafely()
        }
    }

    private fun handlePermissionGranted(appCtx: Context, resultCode: Int, data: Intent) {
        captureHandler.post {
            requestingPermission = false
            if (!running) {
                ScreenCaptureService.stop(appCtx)
                return@post
            }
            try {
                val mgr = appCtx.getSystemService(MediaProjectionManager::class.java)
                val proj = mgr.getMediaProjection(resultCode, data)
                if (proj == null) {
                    listener.onCaptureFailed("getMediaProjection returned null")
                    ScreenCaptureService.stop(appCtx)
                    return@post
                }
                proj.registerCallback(object : MediaProjection.Callback() {
                    override fun onStop() {
                        captureHandler.post {
                            Log.i(TAG, "MediaProjection stopped by system")
                            releaseAll()
                            running = false
                            ScreenCaptureService.stop(appCtx)
                        }
                    }
                }, captureHandler)
                mediaProjection = proj
                recreateSurface(proj)
                listener.onCaptureStarted(targetWidth, targetHeight, targetFps)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to start MediaProjection", e)
                releaseAll()
                ScreenCaptureService.stop(appCtx)
                listener.onCaptureFailed("${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    private fun handlePermissionDenied(reason: String) {
        captureHandler.post {
            requestingPermission = false
            running = false
            listener.onCaptureFailed(reason)
        }
    }

    private fun recreateSurface(proj: MediaProjection) {
        virtualDisplay?.release()
        virtualDisplay = null
        imageReader?.close()
        imageReader = null

        val w = targetWidth
        val h = targetHeight
        val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
        reader.setOnImageAvailableListener({ r ->
            val image = try { r.acquireLatestImage() } catch (_: Exception) { null } ?: return@setOnImageAvailableListener
            try {
                if (!running) return@setOnImageAvailableListener
                val now = System.currentTimeMillis()
                val minInterval = (1000L / targetFps.coerceAtLeast(1))
                if (now - lastFrameAtMs < minInterval) return@setOnImageAvailableListener
                if (!canSendFrame()) return@setOnImageAvailableListener
                lastFrameAtMs = now

                val plane = image.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * w
                val rawWidth = w + (if (pixelStride > 0) rowPadding / pixelStride else 0)

                var rawBitmap = reusableRawBitmap
                if (rawBitmap == null || rawBitmap.isRecycled || rawBitmap.width != rawWidth || rawBitmap.height != h) {
                    runCatching { rawBitmap?.recycle() }
                    rawBitmap = Bitmap.createBitmap(rawWidth, h, Bitmap.Config.ARGB_8888)
                    reusableRawBitmap = rawBitmap
                }
                rawBitmap.copyPixelsFromBuffer(buffer)

                val finalBitmap = if (rawWidth != w) {
                    var cropped = reusableCroppedBitmap
                    if (cropped == null || cropped.isRecycled || cropped.width != w || cropped.height != h) {
                        runCatching { cropped?.recycle() }
                        cropped = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                        reusableCroppedBitmap = cropped
                        reusableCroppedCanvas = Canvas(cropped)
                    }
                    cropRect.set(0, 0, w, h)
                    reusableCroppedCanvas?.drawBitmap(rawBitmap, cropRect, cropRect, null)
                    cropped
                } else {
                    rawBitmap
                }

                reusableOut.reset()
                finalBitmap.compress(Bitmap.CompressFormat.JPEG, targetQuality, reusableOut)
                listener.onFrame(w, h, reusableOut.toByteArray(), now)
            } catch (e: Exception) {
                Log.w(TAG, "Frame encode failed: ${e.message}")
            } finally {
                image.close()
            }
        }, captureHandler)

        imageReader = reader
        virtualDisplay = proj.createVirtualDisplay(
            "QMdmMirror",
            w,
            h,
            VIRTUAL_DISPLAY_DPI,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface,
            null,
            captureHandler,
        )
    }

    private fun releaseAll() {
        runCatching { virtualDisplay?.release() }
        virtualDisplay = null
        runCatching { imageReader?.close() }
        imageReader = null
        runCatching { mediaProjection?.stop() }
        mediaProjection = null
        runCatching { reusableRawBitmap?.recycle() }
        reusableRawBitmap = null
        runCatching { reusableCroppedBitmap?.recycle() }
        reusableCroppedBitmap = null
        reusableCroppedCanvas = null
    }
}
