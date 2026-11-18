package com.questmdm.agent.ipc

import android.util.Log
import com.questmdm.agent.protocol.Protocol
import com.questmdm.agent.protocol.Protocol.stringOrNull
import org.json.JSONObject
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Unity 앱(QuestMdmClient.cs) 과의 로컬 IPC 서버. 127.0.0.1:29000, 줄 단위(\n) JSON.
 *
 *  Unity → Agent : {"type":"HELLO","packageName":"...","sdkVersion":"1.0"}
 *                  {"type":"PING","timestamp":...}            (2초 주기)
 *  Agent → Unity : {"type":"PONG","timestamp":...}
 *                  {"type":"LOAD_SCENE","sceneIndex":1}
 *                  {"type":"QUIT"}
 *
 * 동시에 1개 클라이언트(=현재 실행 중인 콘텐츠 앱)만 유지. 새 연결이 오면 기존 연결을 끊는다.
 * 6초간 아무 메시지가 없으면(Ping 3회 누락) 연결 종료 → sdkConnected=false.
 */
class LocalSdkServer(
    private val port: Int = Protocol.LOCAL_SDK_PORT,
    private val listener: Listener,
) {

    interface Listener {
        /** SDK 스레드에서 호출됨 */
        fun onSdkConnectionChanged(connected: Boolean, packageName: String?)
        fun onSdkFrame(width: Int, height: Int, data: String, timestamp: Long)
    }

    companion object {
        private const val TAG = "QMdmSdk"
        private const val CLIENT_READ_TIMEOUT_MS = 6_000
        private const val BIND_RETRY_MS = 3_000L
    }

    @Volatile private var running = false
    @Volatile private var serverSocket: ServerSocket? = null
    @Volatile private var session: Session? = null

    /** 앱이 아직 SDK 연결 전일 때 요청된 씬 전환 (packageName → sceneIndex). HELLO 수신 시 전달 */
    private val pendingScenes = ConcurrentHashMap<String, Int>()

    /** 미러링 설정 (활성 시 앱이 재시작/HELLO 할 때도 자동 적용) */
    @Volatile private var mirrorConfig: JSONObject? = null

    val isConnected: Boolean get() = session != null
    val connectedPackage: String? get() = session?.packageName

    fun start() {
        if (running) return
        running = true
        thread(name = "questmdm-sdk-accept", isDaemon = true) { acceptLoop() }
    }

    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: IOException) {}
        session?.close("server stopped")
    }

    /**
     * 씬 전환 요청. 해당 패키지의 SDK 가 연결되어 있으면 즉시 전송,
     * 아니면 보류했다가 그 앱이 HELLO 를 보내는 순간 전달한다.
     * @return 즉시 전송했으면 true
     */
    fun requestScene(packageName: String, sceneIndex: Int): Boolean {
        val s = session
        if (s != null && s.packageName == packageName &&
            s.send(JSONObject().put("type", Protocol.Sdk.LOAD_SCENE).put("sceneIndex", sceneIndex))
        ) {
            pendingScenes.remove(packageName)
            return true
        }
        pendingScenes[packageName] = sceneIndex
        Log.i(TAG, "LOAD_SCENE($sceneIndex) queued until $packageName connects")
        return false
    }

    /** 연결된 SDK 앱에 정상 종료(Application.Quit) 요청. packageName 이 다르면 false */
    fun sendQuit(packageName: String?): Boolean {
        val s = session ?: return false
        if (packageName != null && s.packageName != null && s.packageName != packageName) return false
        return s.send(JSONObject().put("type", Protocol.Sdk.QUIT))
    }

    /** 미러링 설정 전달. enabled=true 면 기억해 두었다가 다음 HELLO 시에도 자동 적용한다. */
    fun setMirror(enabled: Boolean, fps: Int, width: Int, height: Int, quality: Int): Boolean {
        val payload = JSONObject()
            .put("type", Protocol.Sdk.SET_MIRROR)
            .put("enabled", enabled)
            .put("fps", fps)
            .put("width", width)
            .put("height", height)
            .put("quality", quality)
        mirrorConfig = if (enabled) payload else null
        return session?.send(payload) ?: false
    }

    // ─────────────────────────────────────────── internals

    private fun acceptLoop() {
        while (running) {
            try {
                ServerSocket().use { ss ->
                    ss.reuseAddress = true
                    ss.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port))
                    serverSocket = ss
                    Log.i(TAG, "Listening on 127.0.0.1:$port")
                    while (running) {
                        val socket = ss.accept()
                        attach(socket)
                    }
                }
            } catch (e: IOException) {
                if (running) {
                    Log.w(TAG, "Server socket error: ${e.message}; retry in ${BIND_RETRY_MS}ms")
                    try { Thread.sleep(BIND_RETRY_MS) } catch (_: InterruptedException) { return }
                }
            } finally {
                serverSocket = null
            }
        }
    }

    private fun attach(socket: Socket) {
        session?.close("replaced by new client")
        val s = Session(socket)
        session = s
        s.start()
    }

    private inner class Session(private val socket: Socket) {
        @Volatile var packageName: String? = null
        private val closed = AtomicBoolean(false)
        private val writer = BufferedWriter(OutputStreamWriter(socket.getOutputStream(), Charsets.UTF_8))

        fun start() {
            socket.soTimeout = CLIENT_READ_TIMEOUT_MS
            socket.tcpNoDelay = true
            Log.i(TAG, "SDK client connected from ${socket.remoteSocketAddress}")
            listener.onSdkConnectionChanged(true, null)
            thread(name = "questmdm-sdk-client", isDaemon = true) { readLoop() }
        }

        private fun readLoop() {
            try {
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                while (!closed.get()) {
                    val line = reader.readLine() ?: break
                    if (line.isNotBlank()) handle(line)
                }
            } catch (e: SocketTimeoutException) {
                Log.w(TAG, "SDK client ping timeout (${CLIENT_READ_TIMEOUT_MS}ms)")
            } catch (e: IOException) {
                if (!closed.get()) Log.w(TAG, "SDK client read error: ${e.message}")
            } finally {
                close("read loop ended")
            }
        }

        private fun handle(line: String) {
            val json = try { JSONObject(line) } catch (e: Exception) {
                Log.w(TAG, "Invalid JSON from SDK: $line")
                return
            }
            when (json.optString("type")) {
                Protocol.Sdk.HELLO -> {
                    packageName = json.stringOrNull("packageName")
                    Log.i(TAG, "HELLO from $packageName (sdk ${json.stringOrNull("sdkVersion")})")
                    listener.onSdkConnectionChanged(true, packageName)
                    packageName?.let { pkg ->
                        pendingScenes.remove(pkg)?.let { idx ->
                            send(JSONObject().put("type", Protocol.Sdk.LOAD_SCENE).put("sceneIndex", idx))
                        }
                    }
                    mirrorConfig?.let { send(it) }
                }
                Protocol.Sdk.PING -> send(
                    JSONObject().put("type", Protocol.Sdk.PONG).put("timestamp", Protocol.nowEpochSeconds())
                )
                Protocol.Sdk.FRAME -> {
                    val data = json.stringOrNull("data") ?: return
                    val w = json.optInt("width", 0)
                    val h = json.optInt("height", 0)
                    val ts = json.optLong("timestamp", Protocol.nowEpochSeconds())
                    if (w > 0 && h > 0) listener.onSdkFrame(w, h, data, ts)
                }
                else -> Log.d(TAG, "Unhandled SDK message: $line")
            }
        }

        @Synchronized
        fun send(json: JSONObject): Boolean {
            if (closed.get()) return false
            return try {
                writer.write(json.toString())
                writer.write("\n")
                writer.flush()
                true
            } catch (e: IOException) {
                close("write failed: ${e.message}")
                false
            }
        }

        fun close(reason: String) {
            if (!closed.compareAndSet(false, true)) return
            try { socket.close() } catch (_: IOException) {}
            Log.i(TAG, "SDK session closed ($packageName): $reason")
            if (session === this) {
                session = null
                listener.onSdkConnectionChanged(false, packageName)
            }
        }
    }
}
