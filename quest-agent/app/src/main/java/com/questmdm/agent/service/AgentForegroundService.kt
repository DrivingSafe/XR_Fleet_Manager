package com.questmdm.agent.service

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.PixelFormat
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.StatFs
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.questmdm.agent.R
import com.questmdm.agent.capture.ScreenCapture
import com.questmdm.agent.config.AgentConfig
import com.questmdm.agent.ipc.LocalSdkServer
import com.questmdm.agent.protocol.Protocol
import com.questmdm.agent.protocol.Protocol.booleanOrNull
import com.questmdm.agent.protocol.Protocol.intOrNull
import com.questmdm.agent.protocol.Protocol.stringOrNull
import com.questmdm.agent.watchdog.SoftKioskManager
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/**
 * Quest MDM Agent 상주 서비스.
 *
 *  - PARTIAL_WAKE_LOCK + WifiLock(HIGH_PERF): 슬립 중에도 CPU / Wi-Fi 유지
 *  - OkHttp WebSocket: 지수 백오프(1s→30s) 자동 재연결, 10s ping, 네트워크 복귀 시 즉시 재연결
 *  - 3초 주기 TELEMETRY 송신 (+ 연결 직후 / 상태 변화 즉시 송신)
 *  - COMMAND 수신 → 처리 → COMMAND_ACK 응답 (서버 CommandRouter 의 ADB 폴백 판정 근거)
 *
 * 스레드 모델: 웹소켓/명령/Kiosk/Telemetry 는 전부 단일 워커 스레드(HandlerThread)에서 직렬 처리.
 */
class AgentForegroundService :
    Service(),
    SoftKioskManager.Listener,
    LocalSdkServer.Listener,
    ScreenCapture.Listener {

    companion object {
        private const val TAG = "QMdmAgent"

        const val ACTION_START = "com.questmdm.agent.action.START"
        const val ACTION_RECONNECT = "com.questmdm.agent.action.RECONNECT"

        private const val NOTIFICATION_CHANNEL_ID = "questmdm_agent"
        private const val NOTIFICATION_ID = 1001

        private const val RECONNECT_BASE_MS = 1_000L
        private const val RECONNECT_MAX_MS = 30_000L
        /** LAUNCH_APP 실행 후 Resumed 확인 폴링 (총 대기는 서버 ACK 타임아웃 3s 이내) */
        private const val LAUNCH_VERIFY_INTERVAL_MS = 300L
        private const val LAUNCH_VERIFY_DEADLINE_MS = 2_400L
        /** 프레임 송신 큐 상한 (192KB): 핫스팟 지연 시 제어 명령/텔레메트리 블로킹 방지 */
        private const val MAX_FRAME_QUEUE_BYTES = 196_608L
        private const val BINARY_FRAME_MAGIC: Byte = 0x01
        private const val BINARY_MIME_JPEG: Byte = 0x00

        fun start(context: Context, action: String = ACTION_START) {
            val intent = Intent(context, AgentForegroundService::class.java).setAction(action)
            ContextCompat.startForegroundService(context, intent)
        }
    }

    private data class CommandResult(val status: String, val message: String) {
        companion object {
            fun success(msg: String = "ok") = CommandResult(Protocol.AckStatus.SUCCESS, msg)
            fun failed(msg: String) = CommandResult(Protocol.AckStatus.FAILED, msg)
            fun unsupported(msg: String) = CommandResult(Protocol.AckStatus.UNSUPPORTED, msg)
        }
    }

    private lateinit var config: AgentConfig
    private lateinit var workerThread: HandlerThread
    private lateinit var worker: Handler
    private lateinit var kiosk: SoftKioskManager
    private lateinit var sdkServer: LocalSdkServer
    private lateinit var screenCapture: ScreenCapture

    private lateinit var connectivity: ConnectivityManager
    private lateinit var wifiManager: WifiManager
    private lateinit var powerManager: PowerManager
    private lateinit var activityManager: ActivityManager
    private lateinit var audioManager: AudioManager
    private lateinit var windowManager: WindowManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private var attentionOverlay: View? = null
    private var keepAwakeAnchor: View? = null
    private var sleepOverlay: View? = null
    @Volatile private var softSleeping = false

    private var wakeLock: PowerManager.WakeLock? = null
    private var keepAwakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private val okHttp: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .writeTimeout(5, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)      // WebSocket: 무제한 (ping 으로 생존 확인)
        .pingInterval(10, TimeUnit.SECONDS)         // 응답 없으면 onFailure → 재연결
        .retryOnConnectionFailure(true)
        .build()

    // ── 워커 스레드 전용 상태 ──
    private var webSocket: WebSocket? = null
    private var connectionGeneration = 0
    private var reconnectAttempt = 0
    private var reconnectScheduled = false
    private var mirrorGen = 0
    private var mirrorDesired = false
    private var mirrorFps = 10
    private var mirrorWidth = 640
    private var mirrorHeight = 360
    private var mirrorQuality = 50
    private var pendingMirrorReply: ((CommandResult) -> Unit)? = null

    @Volatile private var wsConnected = false

    private val telemetryTick = object : Runnable {
        override fun run() {
            sendTelemetry()
            worker.postDelayed(this, Protocol.TELEMETRY_INTERVAL_MS)
        }
    }

    private val reconnectRunnable = Runnable {
        reconnectScheduled = false
        connect()
    }

    // ═══════════════════════════════════════════ Service lifecycle

    override fun onCreate() {
        super.onCreate()
        config = AgentConfig(this)
        connectivity = getSystemService(ConnectivityManager::class.java)
        wifiManager = applicationContext.getSystemService(WifiManager::class.java)
        powerManager = getSystemService(PowerManager::class.java)
        activityManager = getSystemService(ActivityManager::class.java)
        audioManager = getSystemService(AudioManager::class.java)
        windowManager = getSystemService(WindowManager::class.java)

        startInForeground()
        acquireLocks()
        syncPowerState()

        workerThread = HandlerThread("questmdm-agent").apply { start() }
        worker = Handler(workerThread.looper)

        kiosk = SoftKioskManager(this, worker, config, this)
        sdkServer = LocalSdkServer(Protocol.LOCAL_SDK_PORT, this)
        screenCapture = ScreenCapture(this, this) {
            wsConnected && (webSocket?.queueSize() ?: Long.MAX_VALUE) < MAX_FRAME_QUEUE_BYTES
        }

        sdkServer.start()
        worker.post { kiosk.start() }
        registerNetworkCallback()
        worker.post { connect() }
        worker.postDelayed(telemetryTick, Protocol.TELEMETRY_INTERVAL_MS)

        Log.i(TAG, "Agent started: serial=${config.serial}, alias=${config.alias}, server=${config.serverUrl}")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // startForegroundService() 호출마다 startForeground() 가 보장되어야 함 (중복 호출 무해)
        startInForeground()
        if (intent?.action == ACTION_RECONNECT) {
            Log.i(TAG, "Reconnect requested (server=${config.serverUrl})")
            worker.post { reconnectNow() }
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        Log.w(TAG, "Agent service destroyed")
        worker.removeCallbacksAndMessages(null)
        hideAttentionOverlay()
        clearPowerOverlays()
        screenCapture.release()
        kiosk.stop()
        sdkServer.stop()
        networkCallback?.let { runCatching { connectivity.unregisterNetworkCallback(it) } }

        val ws = webSocket
        connectionGeneration++              // 이후 콜백 무시
        webSocket = null
        wsConnected = false
        ws?.close(1001, "agent service stopped")

        workerThread.quitSafely()
        releaseLocks()
        super.onDestroy()
    }

    // ═══════════════════════════════════════════ Foreground / Locks

    private fun startInForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply { setShowBadge(false) }
        )
        val notification: Notification = NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else 0
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireLocks() {
        if (wakeLock == null) {
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "QuestMdm:AgentCpu").apply {
                setReferenceCounted(false)
                acquire()   // 서비스 생존 기간 동안 유지 (onDestroy 에서 해제)
            }
        }
        if (wifiLock == null) {
            @Suppress("DEPRECATION")
            wifiLock = wifiManager.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "QuestMdm:AgentWifi").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
        Log.i(TAG, "WakeLock held=${wakeLock?.isHeld}, WifiLock held=${wifiLock?.isHeld}, " +
            "ignoringBatteryOpt=${powerManager.isIgnoringBatteryOptimizations(packageName)}")
    }

    private fun releaseLocks() {
        runCatching { keepAwakeLock?.takeIf { it.isHeld }?.release() }
        runCatching { wakeLock?.takeIf { it.isHeld }?.release() }
        runCatching { wifiLock?.takeIf { it.isHeld }?.release() }
        keepAwakeLock = null
        wakeLock = null
        wifiLock = null
    }

    private fun registerNetworkCallback() {
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                Log.i(TAG, "Network available: $network")
                worker.post { if (!wsConnected) reconnectNow() }
            }

            override fun onLost(network: Network) {
                Log.w(TAG, "Network lost: $network")
            }
        }
        connectivity.registerDefaultNetworkCallback(cb)
        networkCallback = cb
    }

    // ═══════════════════════════════════════════ WebSocket (worker thread)

    private fun connect() {
        if (webSocket != null) return     // 연결 중이거나 연결됨
        val url = config.serverUrl
        val request = try {
            Request.Builder().url(url).build()
        } catch (e: IllegalArgumentException) {
            Log.e(TAG, "Invalid serverUrl: $url")
            scheduleReconnect()
            return
        }
        val gen = ++connectionGeneration
        Log.i(TAG, "Connecting to $url (gen=$gen, attempt=$reconnectAttempt)")
        webSocket = okHttp.newWebSocket(request, SocketListener(gen))
    }

    private fun reconnectNow() {
        worker.removeCallbacks(reconnectRunnable)
        reconnectScheduled = false
        reconnectAttempt = 0
        val old = webSocket
        connectionGeneration++              // 기존 소켓 콜백 무효화
        webSocket = null
        wsConnected = false
        old?.cancel()
        connect()
    }

    private fun scheduleReconnect() {
        if (reconnectScheduled) return
        val exp = RECONNECT_BASE_MS shl reconnectAttempt.coerceAtMost(5)
        val delay = exp.coerceAtMost(RECONNECT_MAX_MS) + Random.nextLong(0, 500)
        reconnectAttempt++
        reconnectScheduled = true
        Log.i(TAG, "Reconnect in ${delay}ms")
        worker.postDelayed(reconnectRunnable, delay)
    }

    private fun onSocketDown(gen: Int, reason: String) {
        if (gen != connectionGeneration) return
        Log.w(TAG, "WebSocket down: $reason")
        wsConnected = false
        webSocket = null
        mirrorGen++
        mirrorDesired = false
        pendingMirrorReply = null
        screenCapture.stop()
        sdkServer.setMirror(false, mirrorFps, mirrorWidth, mirrorHeight, mirrorQuality)
        scheduleReconnect()
    }

    private inner class SocketListener(private val gen: Int) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            worker.post {
                if (gen != connectionGeneration) return@post
                Log.i(TAG, "WebSocket connected (gen=$gen)")
                wsConnected = true
                reconnectAttempt = 0
                sendTelemetry()             // 연결 즉시 1회 송신 → 서버에 기기 등록
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            worker.post {
                if (gen != connectionGeneration) return@post
                handleServerMessage(text)
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            worker.post { onSocketDown(gen, "closed code=$code reason=$reason") }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            worker.post { onSocketDown(gen, "failure ${t.javaClass.simpleName}: ${t.message}") }
        }
    }

    private fun send(json: JSONObject): Boolean {
        val ws = webSocket ?: return false
        if (!wsConnected) return false
        return ws.send(json.toString())
    }

    private fun sendBinaryFrame(width: Int, height: Int, jpegBytes: ByteArray, timestamp: Long): Boolean {
        val ws = webSocket ?: return false
        if (!wsConnected) return false
        val serialBytes = config.serial.toByteArray(Charsets.UTF_8)
        val serialLen = serialBytes.size.coerceAtMost(255)
        val buf = ByteBuffer.allocate(15 + serialLen + jpegBytes.size)
        buf.put(BINARY_FRAME_MAGIC)
        buf.put(BINARY_MIME_JPEG)
        buf.put(serialLen.toByte())
        buf.putShort(width.coerceIn(0, 65535).toShort())
        buf.putShort(height.coerceIn(0, 65535).toShort())
        buf.putDouble(timestamp.toDouble())
        buf.put(serialBytes, 0, serialLen)
        buf.put(jpegBytes)
        return ws.send(ByteString.of(buf.array(), 0, buf.position()))
    }

    // ═══════════════════════════════════════════ Telemetry

    private fun sendTelemetry() {
        if (!wsConnected) return
        try {
            send(buildTelemetry())
        } catch (e: Exception) {
            Log.e(TAG, "Telemetry build/send failed", e)
        }
    }

    private fun buildTelemetry(): JSONObject {
        val batteryIntent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val battery = if (level >= 0 && scale > 0) (level * 100 / scale) else -1
        val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val plugged = batteryIntent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL || plugged != 0
        val tempTenths = batteryIntent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) ?: 0

        val mem = ActivityManager.MemoryInfo()
        activityManager.getMemoryInfo(mem)
        val ramUsedPct = if (mem.totalMem > 0L) (((mem.totalMem - mem.availMem) * 100L) / mem.totalMem).toInt() else -1

        val stat = StatFs(Environment.getDataDirectory().path)
        val storageFreeGb = Math.round((stat.availableBytes / 1_073_741_824.0) * 10.0) / 10.0

        @Suppress("DEPRECATION")
        val wifiInfo = wifiManager.connectionInfo
        val wifiLinkMbps = wifiInfo?.linkSpeed ?: -1
        val wifiFreqMhz = wifiInfo?.frequency ?: -1

        val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        val curVol = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
        val volumePct = if (maxVol > 0) (curVol * 100 / maxVol) else -1
        val rawBrightness = runCatching {
            Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, -1)
        }.getOrDefault(-1)
        val brightnessPct = if (rawBrightness in 0..255) (rawBrightness * 100 / 255) else -1

        val agentVersion = runCatching {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "unknown"
        }.getOrDefault("unknown")

        return Protocol.telemetry(
            serial = config.serial,
            ip = currentIpv4(),
            alias = config.alias,
            battery = battery,
            isCharging = isCharging,
            temperature = tempTenths / 10.0,
            wifiRssi = currentRssi(),
            screenOn = powerManager.isInteractive && !softSleeping,
            ramUsedPct = ramUsedPct,
            storageFreeGb = storageFreeGb,
            wifiLinkMbps = wifiLinkMbps,
            wifiFreqMhz = wifiFreqMhz,
            volumePct = volumePct,
            brightnessPct = brightnessPct,
            manufacturer = Build.MANUFACTURER ?: "",
            model = Build.MODEL ?: "",
            deviceType = config.deviceType,
            agentVersion = agentVersion,
            foregroundPackage = kiosk.currentForeground ?: "",
            kioskLocked = kiosk.isLocked,
            sdkConnected = sdkServer.isConnected,
        )
    }

    private fun currentIpv4(): String {
        val network = connectivity.activeNetwork ?: return "0.0.0.0"
        val props = connectivity.getLinkProperties(network) ?: return "0.0.0.0"
        return props.linkAddresses
            .map { it.address }
            .firstOrNull { it is Inet4Address && !it.isLoopbackAddress }
            ?.hostAddress ?: "0.0.0.0"
    }

    @Suppress("DEPRECATION")
    private fun currentRssi(): Int {
        val rssi = wifiManager.connectionInfo?.rssi ?: return Protocol.INVALID_RSSI
        return if (rssi <= Protocol.INVALID_RSSI || rssi >= 0) Protocol.INVALID_RSSI else rssi
    }

    // ═══════════════════════════════════════════ Command handling (worker thread)

    private fun handleServerMessage(text: String) {
        val json = try { JSONObject(text) } catch (e: Exception) {
            Log.w(TAG, "Non-JSON message ignored: $text")
            return
        }
        when (json.optString("type")) {
            Protocol.TYPE_COMMAND -> handleCommand(json)
            else -> Log.d(TAG, "Unhandled message type: ${json.optString("type")}")
        }
    }

    private fun isTargeted(target: Any?): Boolean {
        val serial = config.serial
        return when (target) {
            null, JSONObject.NULL -> true
            is String -> target == Protocol.TARGET_ALL || target == serial
            is JSONArray -> (0 until target.length()).any {
                val t = target.optString(it)
                t == Protocol.TARGET_ALL || t == serial
            }
            else -> false
        }
    }

    private fun handleCommand(json: JSONObject) {
        val commandId = json.stringOrNull("commandId") ?: run {
            Log.w(TAG, "COMMAND without commandId ignored")
            return
        }
        if (!isTargeted(json.opt("target"))) return

        val action = json.optString("action")
        val params = json.optJSONObject("params") ?: JSONObject()
        Log.i(TAG, "COMMAND $commandId: $action $params")

        val reply: (CommandResult) -> Unit = { result ->
            Log.i(TAG, "ACK $commandId: ${result.status} (${result.message})")
            send(Protocol.commandAck(commandId, config.serial, action, result.status, result.message))
            sendTelemetry()     // 상태 변화 즉시 반영
        }

        try {
            when (action) {
                Protocol.Action.LAUNCH_APP -> doLaunchApp(params, reply)
                Protocol.Action.STOP_APP -> reply(doStopApp(params))
                Protocol.Action.SET_KIOSK -> reply(doSetKiosk(params))
                Protocol.Action.SET_MIRROR -> doSetMirror(params, reply)
                Protocol.Action.SET_ALIAS -> reply(doSetAlias(params))
                Protocol.Action.SET_VOLUME -> reply(doSetVolume(params))
                Protocol.Action.SET_BRIGHTNESS -> reply(doSetBrightness(params))
                Protocol.Action.LIST_APPS -> reply(doListApps())
                Protocol.Action.CLEAR_MEMORY -> reply(doClearMemory())
                Protocol.Action.WAKE_UP -> reply(doWakeUp())
                Protocol.Action.SLEEP -> reply(doSleep())
                Protocol.Action.SET_KEEP_AWAKE -> reply(doSetKeepAwake(params))
                Protocol.Action.SET_ATTENTION -> reply(doSetAttention(params))
                Protocol.Action.CLOSE_POPUPS ->
                    reply(CommandResult.unsupported("closing system popups requires ADB privilege; use ADB fallback"))
                Protocol.Action.REBOOT_DEVICE ->
                    reply(CommandResult.unsupported("reboot requires system privilege; use ADB fallback"))
                Protocol.Action.SHUTDOWN_DEVICE ->
                    reply(CommandResult.unsupported("shutdown requires system privilege; use ADB fallback"))
                else -> reply(CommandResult.failed("unknown action: $action"))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Command $commandId failed", e)
            reply(CommandResult.failed("exception: ${e.javaClass.simpleName}: ${e.message}"))
        }
    }

    /**
     * LAUNCH_APP
     *  - enableKiosk=true  → Kiosk 를 해당 앱으로 고정
     *  - enableKiosk=false → Kiosk 해제
     *  - 생략 + Kiosk 활성 중 → Kiosk 타깃을 새 앱으로 전환 (구 타깃으로 되돌아가는 것 방지)
     *  - sceneIndex       → SDK 연결 시 즉시 / 미연결 시 HELLO 수신 후 LOAD_SCENE
     *  실행 후 1.8초 뒤 실제 Resumed 여부를 확인하여 ACK (차단 시 FAILED → 서버 ADB 폴백)
     */
    private fun doLaunchApp(params: JSONObject, reply: (CommandResult) -> Unit) {
        val pkg = params.stringOrNull("packageName")
            ?: return reply(CommandResult.failed("packageName required"))
        if (!kiosk.isInstalled(pkg)) return reply(CommandResult.failed("package not installed: $pkg"))

        when (params.booleanOrNull("enableKiosk")) {
            true -> kiosk.setKiosk(true, pkg)
            false -> kiosk.setKiosk(false, null)
            null -> if (kiosk.isLocked && config.kioskPackage != pkg) kiosk.setKiosk(true, pkg)
        }
        params.intOrNull("sceneIndex")?.let { sdkServer.requestScene(pkg, it) }

        if (!kiosk.launchApp(pkg)) return reply(CommandResult.failed("no launchable activity / startActivity failed"))

        verifyLaunch(pkg, System.currentTimeMillis(), reply)
    }

    /**
     * Resumed 될 때까지 300ms 간격 확인. 마감 시점에 Horizon OS 전환 화면(voidactivity)이면
     * 실행이 진행 중인 것이므로 SUCCESS (실기: 전환 화면 → 앱 RESUMED 까지 약 3초).
     */
    private fun verifyLaunch(pkg: String, startedAt: Long, reply: (CommandResult) -> Unit) {
        worker.postDelayed({
            kiosk.refreshForeground()
            val elapsed = System.currentTimeMillis() - startedAt
            when {
                kiosk.isResumed(pkg) -> reply(CommandResult.success("launched $pkg (${elapsed}ms)"))
                elapsed < LAUNCH_VERIFY_DEADLINE_MS -> verifyLaunch(pkg, startedAt, reply)
                kiosk.isTransitioning() -> reply(CommandResult.success("launching $pkg (OS transition screen)"))
                else -> reply(CommandResult.failed(
                    "$pkg not foreground after ${elapsed}ms " +
                        "(fg=${kiosk.currentForeground}, interactive=${powerManager.isInteractive})"
                ))
            }
        }, LAUNCH_VERIFY_INTERVAL_MS)
    }

    /**
     * STOP_APP
     *  일반 앱은 force-stop 권한이 없으므로:
     *   1) 대상이 Kiosk 타깃이면 Kiosk 먼저 해제 (ADB force-stop 후 자동 복귀되는 것 방지)
     *   2) SDK 연결 앱이면 QUIT 전송 → Application.Quit()  ⇒ SUCCESS
     *   3) 그 외 ⇒ UNSUPPORTED (서버가 ADB `am force-stop` 폴백)
     */
    private fun doStopApp(params: JSONObject): CommandResult {
        val pkg = params.stringOrNull("packageName")
            ?: config.kioskPackage?.takeIf { kiosk.isLocked }
            ?: kiosk.currentForeground
            ?: return CommandResult.failed("packageName required (no foreground app known)")

        if (kiosk.isLocked && config.kioskPackage == pkg) kiosk.setKiosk(false, null)

        return if (sdkServer.connectedPackage == pkg && sdkServer.sendQuit(pkg)) {
            CommandResult.success("QUIT sent to $pkg via SDK")
        } else {
            CommandResult.unsupported("kiosk released; $pkg has no SDK link — use ADB force-stop")
        }
    }

    /** SET_KIOSK: enableKiosk 필수. 활성화 시 packageName 생략하면 기존 타깃 → 현재 포그라운드 순 */
    private fun doSetKiosk(params: JSONObject): CommandResult {
        val enable = params.booleanOrNull("enableKiosk")
            ?: return CommandResult.failed("enableKiosk (boolean) required")

        if (!enable) {
            kiosk.setKiosk(false, null)
            return CommandResult.success("kiosk disabled")
        }
        val pkg = params.stringOrNull("packageName")
            ?: config.kioskPackage
            ?: kiosk.currentForeground?.takeIf { it != packageName }
            ?: return CommandResult.failed("packageName required")
        if (!kiosk.isInstalled(pkg)) return CommandResult.failed("package not installed: $pkg")

        kiosk.setKiosk(true, pkg)
        kiosk.enforceNow()
        return CommandResult.success("kiosk locked to $pkg")
    }

    /** SET_ALIAS: 기기 별칭 변경 (SharedPreferences 영속 저장) */
    private fun doSetAlias(params: JSONObject): CommandResult {
        val next = params.stringOrNull("alias")?.trim()
            ?: return CommandResult.failed("alias (non-empty string) required")
        config.alias = next
        return CommandResult.success("alias updated to $next")
    }

    /** SET_VOLUME: 미디어 볼륨(STREAM_MUSIC) 0~100% 설정 */
    private fun doSetVolume(params: JSONObject): CommandResult {
        val pct = params.intOrNull("volumePct")?.coerceIn(0, 100)
            ?: return CommandResult.failed("volumePct (0..100) required")
        val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        if (maxVol <= 0) return CommandResult.failed("audio stream unavailable")
        val target = Math.round((pct / 100.0) * maxVol).toInt().coerceIn(0, maxVol)
        audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
        return CommandResult.success("volume set to ${pct}% ($target/$maxVol)")
    }

    /** SET_BRIGHTNESS: 화면 밝기 0~100% 설정 (WRITE_SETTINGS 미부여 시 FAILED → ADB 폴백) */
    private fun doSetBrightness(params: JSONObject): CommandResult {
        val pct = params.intOrNull("brightnessPct")?.coerceIn(0, 100)
            ?: return CommandResult.failed("brightnessPct (0..100) required")
        if (!Settings.System.canWrite(this)) {
            return CommandResult.failed("WRITE_SETTINGS not granted; fallback required")
        }
        val raw = Math.round((pct / 100.0) * 255).toInt().coerceIn(0, 255)
        Settings.System.putInt(
            contentResolver,
            Settings.System.SCREEN_BRIGHTNESS_MODE,
            Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL,
        )
        Settings.System.putInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, raw)
        if (pct > 0 && softSleeping) {
            softSleeping = false
            config.savedBrightnessBeforeSleep = -1
            syncPowerState()
        }
        return CommandResult.success("brightness set to ${pct}% ($raw/255)")
    }

    /** LIST_APPS: 실행 가능한 앱(LAUNCHER + VR) 목록을 JSON 배열로 반환 */
    private fun doListApps(): CommandResult {
        val pm = packageManager
        val seen = linkedMapOf<String, String>()
        val categories = listOf(Intent.CATEGORY_LAUNCHER, "com.oculus.intent.category.VR")
        for (cat in categories) {
            val intent = Intent(Intent.ACTION_MAIN).addCategory(cat)
            val resolved = pm.queryIntentActivities(intent, 0)
            for (ri in resolved) {
                val pkg = ri.activityInfo?.packageName ?: continue
                if (pkg == packageName || seen.containsKey(pkg)) continue
                val label = runCatching { ri.loadLabel(pm).toString() }.getOrDefault(pkg)
                seen[pkg] = label
            }
        }
        val arr = JSONArray()
        seen.entries
            .sortedBy { it.value.lowercase() }
            .forEach { (pkg, label) ->
                arr.put(JSONObject().put("packageName", pkg).put("label", label))
            }
        return CommandResult.success(arr.toString())
    }

    /** CLEAR_MEMORY: 백그라운드에 남은 이전 교육 앱 프로세스 정리 */
    @SuppressLint("MissingPermission")
    private fun doClearMemory(): CommandResult {
        val mem = ActivityManager.MemoryInfo()
        activityManager.getMemoryInfo(mem)
        val beforePct = if (mem.totalMem > 0L) (((mem.totalMem - mem.availMem) * 100L) / mem.totalMem).toInt() else -1

        val fg = kiosk.currentForeground
        val apps = packageManager.getInstalledApplications(0)
        var killed = 0
        for (app in apps) {
            val pkg = app.packageName
            if (pkg == packageName || pkg == fg) continue
            if (pkg.startsWith("com.android.") || pkg.startsWith("com.oculus.") || pkg.startsWith("com.meta.")) continue
            runCatching {
                activityManager.killBackgroundProcesses(pkg)
                killed++
            }
        }
        System.gc()

        activityManager.getMemoryInfo(mem)
        val afterPct = if (mem.totalMem > 0L) (((mem.totalMem - mem.availMem) * 100L) / mem.totalMem).toInt() else -1
        return CommandResult.success("메모리 정리 완료 (RAM ${beforePct}% → ${afterPct}%, 대상 ${killed}개)")
    }

    /**
     * SET_MIRROR:
     *  - 기본은 MediaProjection 기반 기기 전체 화면 캡처(10fps 640x360).
     *  - 2.4초 안에 캡처 시작이 안 되면 Unity SDK 미러링으로 폴백하고, 둘 다 불가 시 FAILED(→ 서버 ADB 폴백).
     *  - 실패 시에도 6초 뒤 1회 캡처 재시도 (mirrorGen 으로 구 세대 타이머 무효화).
     */
    private fun doSetMirror(params: JSONObject, reply: (CommandResult) -> Unit) {
        val enabled = params.booleanOrNull("enabled")
            ?: return reply(CommandResult.failed("enabled (boolean) required"))
        val fps = (params.intOrNull("fps") ?: 10).coerceIn(1, 30)
        val width = (params.intOrNull("width") ?: 640).coerceIn(160, 1920)
        val height = (params.intOrNull("height") ?: 360).coerceIn(90, 1080)
        val quality = (params.intOrNull("quality") ?: 50).coerceIn(10, 95)

        val gen = ++mirrorGen
        pendingMirrorReply = null

        if (!enabled) {
            mirrorDesired = false
            screenCapture.stop()
            sdkServer.setMirror(false, fps, width, height, quality)
            return reply(CommandResult.success("mirror disabled"))
        }

        mirrorDesired = true
        mirrorFps = fps
        mirrorWidth = width
        mirrorHeight = height
        mirrorQuality = quality
        pendingMirrorReply = reply

        screenCapture.start(fps, width, height, quality)

        worker.postDelayed({
            if (gen != mirrorGen) return@postDelayed
            val pending = pendingMirrorReply ?: return@postDelayed
            pendingMirrorReply = null
            if (sdkServer.setMirror(true, fps, width, height, quality)) {
                pending(CommandResult.success("mirror enabled via SDK fallback (${width}x${height}@${fps}fps)"))
            } else {
                pending(CommandResult.failed("screen capture unavailable; fallback required"))
                worker.postDelayed({
                    if (gen == mirrorGen && mirrorDesired && wsConnected) {
                        screenCapture.start(mirrorFps, mirrorWidth, mirrorHeight, mirrorQuality)
                    }
                }, 6_000L)
            }
        }, 2_400L)
    }

    /** SET_ATTENTION: 교육생 화면에 전체 안내/일시정지 오버레이 표시 또는 해제 */
    private fun doSetAttention(params: JSONObject): CommandResult {
        val enabled = params.booleanOrNull("enabled")
            ?: return CommandResult.failed("enabled (boolean) required")
        if (!enabled) {
            hideAttentionOverlay()
            return CommandResult.success("attention overlay hidden")
        }
        if (!Settings.canDrawOverlays(this)) {
            return CommandResult.failed("SYSTEM_ALERT_WINDOW permission not granted")
        }
        val msg = params.stringOrNull("message")?.takeIf { it.isNotBlank() }
            ?: "잠시 대기해 주세요\n강사의 안내를 따라주세요"
        showAttentionOverlay(msg)
        return CommandResult.success("attention overlay shown")
    }

    private fun showAttentionOverlay(message: String) {
        mainHandler.post {
            hideAttentionOverlayImmediate()
            val container = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setBackgroundColor(Color.argb(230, 8, 18, 36))
                setPadding(64, 64, 64, 64)
                val title = TextView(context).apply {
                    text = "⏸ 교육 일시정지"
                    setTextColor(Color.rgb(56, 189, 248))
                    textSize = 22f
                    gravity = Gravity.CENTER
                }
                val body = TextView(context).apply {
                    text = message
                    setTextColor(Color.WHITE)
                    textSize = 26f
                    gravity = Gravity.CENTER
                    setPadding(0, 24, 0, 0)
                }
                addView(title)
                addView(body)
            }
            val lp = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                    WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
                PixelFormat.TRANSLUCENT,
            )
            runCatching {
                windowManager.addView(container, lp)
                attentionOverlay = container
            }.onFailure { e ->
                Log.w(TAG, "Failed to show attention overlay: ${e.message}")
            }
        }
    }

    private fun hideAttentionOverlay() {
        mainHandler.post { hideAttentionOverlayImmediate() }
    }

    private fun hideAttentionOverlayImmediate() {
        val v = attentionOverlay ?: return
        attentionOverlay = null
        runCatching { windowManager.removeView(v) }
    }

    /**
     * SLEEP: OS 깊은 슬립 대신 화면 백라이트 최저 + 검정 오버레이로 절전 대기.
     * Quest 3S 에서 OS 슬립 복귀 시 센서 확인 팝업이 뜨는 현상을 방지한다.
     */
    private fun doSleep(): CommandResult {
        if (!Settings.canDrawOverlays(this)) {
            return CommandResult.unsupported("SYSTEM_ALERT_WINDOW not granted; fallback required")
        }
        if (!softSleeping && Settings.System.canWrite(this)) {
            val cur = runCatching {
                Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, -1)
            }.getOrDefault(-1)
            if (cur in 15..255) {
                config.savedBrightnessBeforeSleep = cur
            }
        }
        softSleeping = true
        if (Settings.System.canWrite(this)) {
            Settings.System.putInt(
                contentResolver,
                Settings.System.SCREEN_BRIGHTNESS_MODE,
                Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL,
            )
            Settings.System.putInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 0)
        }
        syncPowerState()
        return CommandResult.success("소프트 절전(암전) 전환 완료")
    }

    /** SET_KEEP_AWAKE: 상시 화면 유지 ON/OFF */
    private fun doSetKeepAwake(params: JSONObject): CommandResult {
        val enabled = params.booleanOrNull("enabled") ?: true
        config.keepAwake = enabled
        if (!enabled) {
            softSleeping = false
        }
        syncPowerState()
        return CommandResult.success(if (enabled) "슬립 방지 켜짐 (Agent 상시 화면 유지)" else "슬립 방지 해제됨")
    }

    /**
     * WAKE_UP: 소프트 절전 해제 및 화면 깨우기.
     * 이미 OS 가 깨어 있는 상태(소프트 절전 포함)라면 오버레이 제거 + 밝기 복원만으로 즉시 완료하고,
     * OS 깊은 슬립 상태였다면 무선 ADB 폴백을 함께 실행한다.
     */
    @Suppress("DEPRECATION")
    private fun doWakeUp(): CommandResult {
        val wasInteractive = powerManager.isInteractive
        softSleeping = false
        if (Settings.System.canWrite(this)) {
            val cur = runCatching {
                Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, -1)
            }.getOrDefault(-1)
            val saved = config.savedBrightnessBeforeSleep
            val restoreRaw = when {
                saved in 15..255 -> saved
                cur in 0..14 -> 180
                else -> -1
            }
            if (restoreRaw >= 0) {
                Settings.System.putInt(
                    contentResolver,
                    Settings.System.SCREEN_BRIGHTNESS_MODE,
                    Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL,
                )
                Settings.System.putInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, restoreRaw)
            }
        }
        config.savedBrightnessBeforeSleep = -1
        syncPowerState()

        val wl = powerManager.newWakeLock(
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
                PowerManager.ACQUIRE_CAUSES_WAKEUP or
                PowerManager.ON_AFTER_RELEASE,
            "QuestMdm:WakeUp",
        )
        wl.acquire(5_000L)

        return if (wasInteractive) {
            CommandResult.success("화면 깨우기 완료 (암전 해제)")
        } else {
            CommandResult.unsupported("OS 슬립 상태 — 무선 ADB 깨우기 폴백 실행")
        }
    }

    @Suppress("DEPRECATION")
    @SuppressLint("WakelockTimeout")
    private fun syncPowerState() {
        val needLock = config.keepAwake || softSleeping
        if (needLock) {
            if (keepAwakeLock == null) {
                keepAwakeLock = powerManager.newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK, "QuestMdm:KeepAwake").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } else {
            runCatching { keepAwakeLock?.takeIf { it.isHeld }?.release() }
            keepAwakeLock = null
        }

        mainHandler.post {
            if (!Settings.canDrawOverlays(this)) return@post
            if (softSleeping) {
                removeViewSafe(keepAwakeAnchor)
                keepAwakeAnchor = null
                if (sleepOverlay == null) {
                    val v = View(this).apply { setBackgroundColor(Color.BLACK) }
                    val lp = WindowManager.LayoutParams(
                        WindowManager.LayoutParams.MATCH_PARENT,
                        WindowManager.LayoutParams.MATCH_PARENT,
                        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                        PixelFormat.OPAQUE,
                    ).apply {
                        screenBrightness = 0.0f
                    }
                    runCatching {
                        windowManager.addView(v, lp)
                        sleepOverlay = v
                    }
                }
            } else {
                removeViewSafe(sleepOverlay)
                sleepOverlay = null
                if (config.keepAwake) {
                    if (keepAwakeAnchor == null) {
                        val v = View(this).apply { setBackgroundColor(Color.TRANSPARENT) }
                        val lp = WindowManager.LayoutParams(
                            1,
                            1,
                            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
                            PixelFormat.TRANSLUCENT,
                        )
                        runCatching {
                            windowManager.addView(v, lp)
                            keepAwakeAnchor = v
                        }
                    }
                } else {
                    removeViewSafe(keepAwakeAnchor)
                    keepAwakeAnchor = null
                }
            }
        }
    }

    private fun clearPowerOverlays() {
        mainHandler.post {
            removeViewSafe(sleepOverlay)
            sleepOverlay = null
            removeViewSafe(keepAwakeAnchor)
            keepAwakeAnchor = null
        }
    }

    private fun removeViewSafe(v: View?) {
        if (v != null) runCatching { windowManager.removeView(v) }
    }

    // ═══════════════════════════════════════════ Listeners

    override fun onForegroundChanged(packageName: String?) {
        // kiosk 는 워커 스레드에서 동작 → 그대로 즉시 송신
        sendTelemetry()
    }

    override fun onKioskRelaunch(fromPackage: String?, targetPackage: String) {
        Log.w(TAG, "Kiosk relaunch: $fromPackage → $targetPackage")
    }

    override fun onSdkConnectionChanged(connected: Boolean, packageName: String?) {
        Log.i(TAG, "SDK connected=$connected package=$packageName")
        worker.post { sendTelemetry() }
    }

    override fun onSdkFrame(width: Int, height: Int, data: String, timestamp: Long) {
        worker.post {
            if (wsConnected && (webSocket?.queueSize() ?: Long.MAX_VALUE) < MAX_FRAME_QUEUE_BYTES) {
                send(Protocol.frame(config.serial, width, height, data, timestamp))
            }
        }
    }

    override fun onCaptureStarted(width: Int, height: Int, fps: Int) {
        worker.post {
            val pending = pendingMirrorReply
            pendingMirrorReply = null
            pending?.invoke(CommandResult.success("screen capture enabled (${width}x${height}@${fps}fps)"))
        }
    }

    override fun onCaptureFailed(reason: String) {
        worker.post {
            val pending = pendingMirrorReply ?: return@post
            pendingMirrorReply = null
            if (mirrorDesired && sdkServer.setMirror(true, mirrorFps, mirrorWidth, mirrorHeight, mirrorQuality)) {
                pending(CommandResult.success("mirror enabled via SDK fallback ($reason)"))
            } else {
                pending(CommandResult.failed("screen capture failed: $reason"))
            }
        }
    }

    override fun onFrame(width: Int, height: Int, jpegBytes: ByteArray, timestamp: Long) {
        worker.post {
            if (wsConnected && mirrorDesired && (webSocket?.queueSize() ?: Long.MAX_VALUE) < MAX_FRAME_QUEUE_BYTES) {
                sendBinaryFrame(width, height, jpegBytes, timestamp)
            }
        }
    }
}
