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
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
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
import android.provider.Browser
import android.provider.Settings
import android.util.Base64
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
import com.questmdm.agent.webxr.WebXrTunnelServer
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.SocketFactory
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
        private const val BINARY_FLAG_SINGLE_EYE = 0x02
        private const val DISCOVERY_PORT = 29001
        private const val DISCOVERY_REQ = "QUESTMDM_DISCOVER_V1"
        private const val DISCOVERY_RES_PREFIX = "QUESTMDM_HERE "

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
    private val webXrTunnel = WebXrTunnelServer()

    private lateinit var connectivity: ConnectivityManager
    private lateinit var wifiManager: WifiManager
    private lateinit var powerManager: PowerManager
    private lateinit var activityManager: ActivityManager
    private lateinit var audioManager: AudioManager
    private lateinit var windowManager: WindowManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private var attentionOverlay: View? = null
    @Volatile private var softSleeping = false

    private var wakeLock: PowerManager.WakeLock? = null
    private var keepAwakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private val noDelaySocketFactory = object : SocketFactory() {
        override fun createSocket(): Socket = Socket().apply { tcpNoDelay = true }
        override fun createSocket(host: String?, port: Int): Socket = Socket(host, port).apply { tcpNoDelay = true }
        override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket =
            Socket(host, port, localHost, localPort).apply { tcpNoDelay = true }
        override fun createSocket(host: InetAddress?, port: Int): Socket = Socket(host, port).apply { tcpNoDelay = true }
        override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
            Socket(address, port, localAddress, localPort).apply { tcpNoDelay = true }
    }

    private val okHttp: OkHttpClient = OkHttpClient.Builder()
        .socketFactory(noDelaySocketFactory)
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
    private var mirrorStereo = false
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
        if (reconnectAttempt >= 1) {
            val scanSubnet = reconnectAttempt == 1 || reconnectAttempt % 3 == 0
            discoverServerUrl(scanSubnet = scanSubnet)?.let { found ->
                if (found != config.serverUrl) {
                    Log.i(TAG, "Auto-discovered control server: ${config.serverUrl} → $found")
                    config.serverUrl = found
                }
            }
        }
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
        restoreBrightnessIfStuck()
        syncPowerState()

        workerThread = HandlerThread("questmdm-agent").apply { start() }
        worker = Handler(workerThread.looper)

        kiosk = SoftKioskManager(this, worker, config, this)
        sdkServer = LocalSdkServer(Protocol.LOCAL_SDK_PORT, this)
        val isQuestStereo = (config.deviceType ?: "QUEST").equals("QUEST", ignoreCase = true) ||
            Build.MANUFACTURER.contains("Meta", ignoreCase = true) ||
            Build.MANUFACTURER.contains("Oculus", ignoreCase = true)
        screenCapture = ScreenCapture(this, config.serial, isQuestStereo, this) {
            wsConnected &&
                powerManager.isInteractive &&
                !softSleeping &&
                (webSocket?.queueSize() ?: Long.MAX_VALUE) < MAX_FRAME_QUEUE_BYTES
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
        webXrTunnel.stop()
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
            // Android 10+(API 29+) 에서 WIFI_MODE_FULL_HIGH_PERF 는 동작하지 않는 구버전 상수이므로
            // 실제 802.11 PS-Poll 절전 지연을 억제하는 WIFI_MODE_FULL_LOW_LATENCY 를 사용한다.
            wifiLock = wifiManager.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "QuestMdm:AgentWifi").apply {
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
                Log.i(TAG, "Wi-Fi network available: $network")
                worker.post {
                    if (!wsConnected) {
                        discoverServerUrl(scanSubnet = true)?.let { found ->
                            if (found != config.serverUrl) {
                                Log.i(TAG, "Auto-discovered control server on network change: ${config.serverUrl} → $found")
                                config.serverUrl = found
                            }
                        }
                        reconnectNow()
                    }
                }
            }

            override fun onLost(network: Network) {
                Log.w(TAG, "Wi-Fi network lost: $network")
            }
        }
        // 인터넷 없는 오프라인(폐쇄망) 공유기에서도 onAvailable 이 누락되지 않도록 NET_CAPABILITY_VALIDATED 없이 Wi-Fi 만 감시
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .build()
        runCatching {
            connectivity.registerNetworkCallback(req, cb)
        }.onFailure {
            connectivity.registerDefaultNetworkCallback(cb)
        }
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
        webSocket = okHttp.newWebSocket(request, SocketListener(gen, url))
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
        // 관제 서버와 연결이 끊긴 동안 오버레이나 암전 상태로 기기 조작이 막히지 않도록 즉시 복원
        hideAttentionOverlay()
        if (softSleeping) {
            softSleeping = false
            restoreBrightnessIfStuck()
            syncPowerState()
        }
        screenCapture.stop()
        sdkServer.setMirror(false, mirrorFps, mirrorWidth, mirrorHeight, mirrorQuality)
        scheduleReconnect()
    }

    private inner class SocketListener(
        private val gen: Int,
        private val connectedUrl: String,
    ) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            worker.post {
                if (gen != connectionGeneration) return@post
                Log.i(TAG, "WebSocket connected to $connectedUrl (gen=$gen)")
                wsConnected = true
                reconnectAttempt = 0
                config.rememberServer(connectedUrl)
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

    /**
     * 관제 PC WebSocket 포트(:8080)에 경량 HTTP 검증을 수행해 실제 XR Fleet 관제 서버인지 확인한다.
     * - 신버전 서버: GET /questmdm-ping → "QUESTMDM_PONG ws://<ip>:<port>"
     * - 구버전 서버 폴백: :8080 에서 426 Upgrade Required 수신 시 :3000/api/health 의 latestAgentVersion 확인
     */
    private fun probeControlServerHost(host: String, wsPort: Int = 8080, timeoutMs: Int = 320): String? {
        if (host.isBlank() || host == "0.0.0.0") return null
        try {
            Socket().use { sock ->
                sock.tcpNoDelay = true
                sock.soTimeout = timeoutMs
                sock.connect(InetSocketAddress(host, wsPort), timeoutMs)
                val req = "GET /questmdm-ping HTTP/1.1\r\nHost: $host\r\nConnection: close\r\n\r\n"
                sock.getOutputStream().write(req.toByteArray(Charsets.UTF_8))
                sock.getOutputStream().flush()
                val buf = ByteArray(512)
                val n = sock.getInputStream().read(buf)
                if (n <= 0) return null
                val resp = String(buf, 0, n, Charsets.UTF_8)
                val pongIdx = resp.indexOf("QUESTMDM_PONG")
                if (pongIdx >= 0) {
                    val tail = resp.substring(pongIdx + "QUESTMDM_PONG".length).trim()
                    val firstToken = tail.lineSequence().firstOrNull()?.trim().orEmpty()
                    if (firstToken.startsWith("ws://") || firstToken.startsWith("wss://")) {
                        return firstToken
                    }
                    return "ws://$host:$wsPort"
                }
                if (!resp.contains("426 Upgrade Required", ignoreCase = true)) {
                    return null
                }
            }
            // 구버전 서버 호환: :3000/api/health 확인
            Socket().use { sock ->
                sock.tcpNoDelay = true
                sock.soTimeout = timeoutMs
                sock.connect(InetSocketAddress(host, 3000), timeoutMs)
                val req = "GET /api/health HTTP/1.1\r\nHost: $host\r\nConnection: close\r\n\r\n"
                sock.getOutputStream().write(req.toByteArray(Charsets.UTF_8))
                sock.getOutputStream().flush()
                val buf = ByteArray(512)
                val n = sock.getInputStream().read(buf)
                if (n > 0) {
                    val resp = String(buf, 0, n, Charsets.UTF_8)
                    if (resp.contains("latestAgentVersion") || resp.contains("\"devices\"")) {
                        return "ws://$host:$wsPort"
                    }
                }
            }
        } catch (_: Exception) {
            return null
        }
        return null
    }

    private fun discoverViaUdpBroadcast(localIp: String): String? {
        val targets = linkedSetOf("255.255.255.255")
        val parts = localIp.split('.')
        if (parts.size == 4) targets.add("${parts[0]}.${parts[1]}.${parts[2]}.255")

        return try {
            DatagramSocket().use { sock ->
                sock.broadcast = true
                sock.soTimeout = 650
                val reqBytes = DISCOVERY_REQ.toByteArray(Charsets.UTF_8)
                for (attempt in 0..1) {
                    for (host in targets) {
                        runCatching {
                            val addr = InetAddress.getByName(host)
                            sock.send(DatagramPacket(reqBytes, reqBytes.size, addr, DISCOVERY_PORT))
                        }
                    }
                    try {
                        val buf = ByteArray(256)
                        val pkt = DatagramPacket(buf, buf.size)
                        sock.receive(pkt)
                        val reply = String(pkt.data, 0, pkt.length, Charsets.UTF_8).trim()
                        if (!reply.startsWith(DISCOVERY_RES_PREFIX)) continue
                        val candidate = reply.removePrefix(DISCOVERY_RES_PREFIX).trim()
                        val uri = URI(candidate)
                        if ((uri.scheme == "ws" || uri.scheme == "wss") && !uri.host.isNullOrBlank()) {
                            return candidate
                        }
                    } catch (_: Exception) {
                        if (attempt == 0) Thread.sleep(100)
                    }
                }
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * 다단계 관제 PC 탐색:
     *  1) 기억된 serverHistory 중 현재 서브넷(/24) 일치 주소 + 핫스팟/게이트웨이(.1, 192.168.137.1) 우선 확인
     *  2) 나머지 기억된 serverHistory 주소 순회 확인 (라우팅된 사내망 대응)
     *  3) UDP 브로드캐스트(:29001) 탐색
     *  4) 방화벽이 UDP를 차단한 새 관제 PC까지 찾기 위한 현재 /24 대역 병렬 TCP(:8080) 고속 스캔
     */
    private fun discoverServerUrl(scanSubnet: Boolean = false): String? {
        val localIp = currentIpv4()
        if (localIp == "0.0.0.0") return null
        val parts = localIp.split('.')
        val subnetPrefix = if (parts.size == 4) "${parts[0]}.${parts[1]}.${parts[2]}." else null

        val priorityCandidates = linkedSetOf<Pair<String, Int>>()
        val otherHistoryCandidates = linkedSetOf<Pair<String, Int>>()

        for (savedUrl in config.serverHistory) {
            val parsed = runCatching { URI(savedUrl) }.getOrNull() ?: continue
            val host = parsed.host?.takeIf { it.isNotBlank() } ?: continue
            val port = if (parsed.port > 0) parsed.port else 8080
            if (subnetPrefix != null && host.startsWith(subnetPrefix)) {
                priorityCandidates.add(host to port)
            } else {
                otherHistoryCandidates.add(host to port)
            }
        }

        // Windows 모바일 핫스팟 기본 게이트웨이(192.168.137.1) 및 현재 대역 게이트웨이(.1) 최우선 후보 추가
        if (subnetPrefix != null) {
            priorityCandidates.add("${subnetPrefix}1" to 8080)
        }
        priorityCandidates.add("192.168.137.1" to 8080)

        for ((host, port) in priorityCandidates) {
            if (host == localIp) continue
            probeControlServerHost(host, port, 320)?.let { return it }
        }
        for ((host, port) in otherHistoryCandidates) {
            if (host == localIp) continue
            probeControlServerHost(host, port, 350)?.let { return it }
        }

        discoverViaUdpBroadcast(localIp)?.let { return it }

        if (!scanSubnet || subnetPrefix == null) return null

        // UDP 브로드캐스트가 차단된 환경에서도 같은 Wi-Fi 의 새 관제 PC를 자동 발견 (병렬 TCP 프로브)
        val foundRef = AtomicReference<String?>(null)
        val pool = Executors.newFixedThreadPool(16)
        try {
            val tasks = ArrayList<Future<*>>(253)
            for (lastOctet in 2..254) {
                val host = "$subnetPrefix$lastOctet"
                if (host == localIp) continue
                tasks.add(
                    pool.submit {
                        if (foundRef.get() != null) return@submit
                        probeControlServerHost(host, 8080, 260)?.let { url ->
                            foundRef.compareAndSet(null, url)
                        }
                    }
                )
            }
            val deadline = System.currentTimeMillis() + 3_200L
            for (f in tasks) {
                if (foundRef.get() != null) break
                val remain = deadline - System.currentTimeMillis()
                if (remain <= 0) break
                runCatching { f.get(remain, TimeUnit.MILLISECONDS) }
            }
        } finally {
            pool.shutdownNow()
        }
        return foundRef.get()
    }

    private fun sendBinaryFrame(
        width: Int,
        height: Int,
        jpegBytes: ByteArray,
        timestamp: Long,
        singleEye: Boolean = false,
    ): Boolean {
        val ws = webSocket ?: return false
        if (!wsConnected) return false
        val serialBytes = config.serial.toByteArray(Charsets.UTF_8)
        val serialLen = serialBytes.size.coerceAtMost(255)
        val flags = (if (singleEye) BINARY_FLAG_SINGLE_EYE else 0).toByte()
        val buf = ByteBuffer.allocate(15 + serialLen + jpegBytes.size)
        buf.put(BINARY_FRAME_MAGIC)
        buf.put(flags)
        buf.put(serialLen.toByte())
        buf.putShort(width.coerceIn(0, 65535).toShort())
        buf.putShort(height.coerceIn(0, 65535).toShort())
        buf.putDouble(timestamp.toDouble())
        buf.put(serialBytes, 0, serialLen)
        buf.put(jpegBytes)
        return ws.send(buf.array().toByteString(0, buf.position()))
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

    @Suppress("DEPRECATION")
    private fun currentIpv4(): String {
        val active = connectivity.activeNetwork
        if (active != null) {
            connectivity.getLinkProperties(active)?.linkAddresses
                ?.map { it.address }
                ?.firstOrNull { it is Inet4Address && !it.isLoopbackAddress }
                ?.hostAddress?.let { return it }
        }
        // 인터넷 없는 오프라인 공유기에서는 activeNetwork 가 null 일 수 있으므로 TRANSPORT_WIFI 네트워크를 직접 조회
        for (net in connectivity.allNetworks) {
            val caps = connectivity.getNetworkCapabilities(net) ?: continue
            if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) continue
            connectivity.getLinkProperties(net)?.linkAddresses
                ?.map { it.address }
                ?.firstOrNull { it is Inet4Address && !it.isLoopbackAddress }
                ?.hostAddress?.let { return it }
        }
        return "0.0.0.0"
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
                Protocol.Action.OPEN_URL -> reply(doOpenUrl(params))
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
                Protocol.Action.CONFIGURE_SERVER -> reply(doConfigureServer(params))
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
     * OPEN_URL
     *  - 기본값으로 WebXrTunnelServer(http://localhost:29080)를 통해 자체 서명 HTTPS 인증서 경고를 우회하고
     *    Meta Quest 브라우저(com.oculus.browser)에서 WebXR 보안 컨텍스트(localhost)로 즉시 진입한다.
     *  - appendAlias=true 시 URL 쿼리에 `?name=<기기별칭>&autojoin=1` 을 자동 부착한다.
     */
    private fun doOpenUrl(params: JSONObject): CommandResult {
        val rawUrl = params.stringOrNull("url")
            ?: return CommandResult.failed("url required")
        val parsed = try {
            URI(rawUrl.trim())
        } catch (e: Exception) {
            return CommandResult.failed("invalid url: ${e.message}")
        }
        val scheme = parsed.scheme?.lowercase() ?: ""
        val host = parsed.host
        if ((scheme != "http" && scheme != "https") || host.isNullOrBlank()) {
            return CommandResult.failed("http/https url with host required: $rawUrl")
        }

        val useTunnel = params.booleanOrNull("useLocalTunnel") ?: true
        val appendAlias = params.booleanOrNull("appendAlias") ?: true

        val pathPart = parsed.rawPath?.takeIf { it.isNotEmpty() } ?: "/"
        var queryPart = parsed.rawQuery ?: ""
        if (appendAlias && config.alias.isNotBlank() && !Regex("(^|&)name=").containsMatchIn(queryPart)) {
            val encodedName = URLEncoder.encode(config.alias, "UTF-8")
            val extra = "name=$encodedName&autojoin=1"
            queryPart = if (queryPart.isEmpty()) extra else "$queryPart&$extra"
        }
        val fullPath = if (queryPart.isEmpty()) pathPart else "$pathPart?$queryPart"
        val fragment = parsed.rawFragment?.let { "#$it" } ?: ""

        val launchUrl = if (useTunnel && host != "localhost" && host != "127.0.0.1") {
            val isTls = scheme == "https"
            val port = if (parsed.port > 0) parsed.port else if (isTls) 443 else 80
            if (webXrTunnel.configureUpstream(host, port, isTls)) {
                "http://localhost:${webXrTunnel.localPort}$fullPath$fragment"
            } else {
                "$scheme://${parsed.rawAuthority}$fullPath$fragment"
            }
        } else {
            "$scheme://${parsed.rawAuthority}$fullPath$fragment"
        }

        if (softSleeping) {
            doWakeUp()
        }

        val browserPkg = listOf("com.oculus.browser", "com.android.chrome")
            .firstOrNull { kiosk.isInstalled(it) }

        when (params.booleanOrNull("enableKiosk")) {
            true -> if (browserPkg != null) kiosk.setKiosk(true, browserPkg)
            false -> kiosk.setKiosk(false, null)
            null -> if (kiosk.isLocked && config.kioskPackage != browserPkg) kiosk.setKiosk(false, null)
        }

        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(launchUrl)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(Browser.EXTRA_APPLICATION_ID, packageName)
            if (browserPkg != null) setPackage(browserPkg)
        }

        return try {
            startActivity(intent)
            if (!Settings.canDrawOverlays(this)) {
                CommandResult.failed("SYSTEM_ALERT_WINDOW missing — fallback to ADB")
            } else {
                CommandResult.success("opened $launchUrl (${browserPkg ?: "browser"})")
            }
        } catch (e: Exception) {
            Log.e(TAG, "OPEN_URL startActivity failed: $launchUrl", e)
            CommandResult.failed("startActivity failed: ${e.message}")
        }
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

    /** CONFIGURE_SERVER: 관제 PC 히스토리 동기화 및 필요 시 다른 관제 PC로 즉시 전환 */
    private fun doConfigureServer(params: JSONObject): CommandResult {
        val urls = mutableListOf<String>()
        params.optJSONArray("serverHistory")?.let { arr ->
            for (i in 0 until arr.length()) {
                arr.optString(i).takeIf { it.isNotBlank() }?.let { urls.add(it) }
            }
        }
        if (urls.isNotEmpty()) {
            config.rememberServers(urls)
        }
        val targetUrl = params.stringOrNull("serverUrl")
        val shouldSwitch = params.booleanOrNull("reconnect") ?: false
        if (targetUrl != null) {
            val changed = targetUrl != config.serverUrl
            config.serverUrl = targetUrl
            if (shouldSwitch && changed) {
                worker.postDelayed({ reconnectNow() }, 250L)
            }
        }
        return CommandResult.success("remembered=${config.serverHistory.size}, primary=${config.serverUrl}")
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

    /** SET_BRIGHTNESS: 화면 밝기 0~100% 설정 (Android 12L+ screen_brightness_float 동시 반영) */
    private fun doSetBrightness(params: JSONObject): CommandResult {
        val pct = params.intOrNull("brightnessPct")?.coerceIn(0, 100)
            ?: return CommandResult.failed("brightnessPct (0..100) required")
        if (!Settings.System.canWrite(this)) {
            return CommandResult.failed("WRITE_SETTINGS not granted; fallback required")
        }
        val raw = Math.round((pct / 100.0) * 255).toInt().coerceIn(0, 255)
        val floatVal = (pct / 100.0f).coerceIn(0.0f, 1.0f)
        Settings.System.putInt(
            contentResolver,
            Settings.System.SCREEN_BRIGHTNESS_MODE,
            Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL,
        )
        Settings.System.putInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, raw)
        runCatching {
            Settings.System.putFloat(contentResolver, "screen_brightness_float", floatVal)
        }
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
        val stereo = params.booleanOrNull("stereo") ?: false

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
        mirrorStereo = stereo
        pendingMirrorReply = reply

        screenCapture.start(fps, width, height, quality, stereo)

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
                        screenCapture.start(mirrorFps, mirrorWidth, mirrorHeight, mirrorQuality, mirrorStereo)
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
                    WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                    WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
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
     * SLEEP: OS 깊은 슬립 대신 시스템 백라이트 최저(0) + SCREEN_DIM_WAKE_LOCK 으로 절전 대기.
     * Quest 3/3S Horizon OS 에서 TYPE_APPLICATION_OVERLAY 상시 창이 vrshell(유니버설 메뉴) 포커스를
     * 가로막아 손만 보이고 메뉴가 안 뜨는 현상을 방지하기 위해 오버레이 창을 사용하지 않는다.
     */
    private fun doSleep(): CommandResult {
        if (!Settings.System.canWrite(this)) {
            return CommandResult.unsupported("WRITE_SETTINGS not granted; fallback required")
        }
        if (!softSleeping) {
            val cur = runCatching {
                Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, -1)
            }.getOrDefault(-1)
            if (cur in 15..255) {
                config.savedBrightnessBeforeSleep = cur
            }
        }
        softSleeping = true
        Settings.System.putInt(
            contentResolver,
            Settings.System.SCREEN_BRIGHTNESS_MODE,
            Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL,
        )
        Settings.System.putInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 0)
        runCatching {
            Settings.System.putFloat(contentResolver, "screen_brightness_float", 0.0f)
        }
        syncPowerState()
        return CommandResult.success("소프트 절전(백라이트 최저) 전환 완료")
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
                runCatching {
                    Settings.System.putFloat(contentResolver, "screen_brightness_float", restoreRaw / 255.0f)
                }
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
        // 미착용 상태에서도 바로 다시 꺼지지 않도록 60초간 화면 유지
        wl.acquire(60_000L)

        return if (wasInteractive) {
            CommandResult.success("화면 깨우기 완료 (암전 해제)")
        } else {
            CommandResult.unsupported("OS 슬립 상태 — 무선 ADB 깨우기 폴백 실행")
        }
    }

    private fun restoreBrightnessIfStuck() {
        if (!Settings.System.canWrite(this)) return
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
        config.savedBrightnessBeforeSleep = -1
    }

    @Suppress("DEPRECATION")
    @SuppressLint("WakelockTimeout")
    private fun syncPowerState() {
        // Quest Horizon OS 에서 상시 TYPE_APPLICATION_OVERLAY 창을 띄우면 vrshell 메뉴가 차단되므로
        // 오버레이 없이 순수 SCREEN_DIM_WAKE_LOCK 만으로 슬립 방지를 유지한다.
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
    }

    private fun clearPowerOverlays() {
        // 하위 호환 정리용 (상시 전원 오버레이는 더 이상 사용하지 않음)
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
            if (!wsConnected || !powerManager.isInteractive || softSleeping) return@post
            if ((webSocket?.queueSize() ?: Long.MAX_VALUE) >= MAX_FRAME_QUEUE_BYTES) return@post
            val jpegBytes = runCatching { Base64.decode(data, Base64.DEFAULT) }.getOrNull()
            if (jpegBytes != null && jpegBytes.isNotEmpty()) {
                val tsMs = if (timestamp < 10_000_000_000L) timestamp * 1000L else timestamp
                // Unity SDK Camera 캡처는 이미 단안 16:9 뷰이므로 singleEye=true 로 표시
                sendBinaryFrame(width, height, jpegBytes, tsMs, singleEye = true)
            } else {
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

    override fun onFrame(width: Int, height: Int, jpegBytes: ByteArray, timestamp: Long, singleEye: Boolean) {
        worker.post {
            if (wsConnected && mirrorDesired && (webSocket?.queueSize() ?: Long.MAX_VALUE) < MAX_FRAME_QUEUE_BYTES) {
                sendBinaryFrame(width, height, jpegBytes, timestamp, singleEye)
            }
        }
    }
}
