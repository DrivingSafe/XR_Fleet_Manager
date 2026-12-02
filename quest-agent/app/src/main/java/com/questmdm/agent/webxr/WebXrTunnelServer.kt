package com.questmdm.agent.webxr

import android.annotation.SuppressLint
import android.util.Log
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * 기기 내부 `http://localhost:29080` ↔ 관제/실습 PC WebXR 서버(HTTPS 자체서명 또는 HTTP) 양방향 터널.
 *
 * Meta Quest 브라우저(Chromium)는 `http://localhost:<port>` 를 HTTPS 없이도
 * 신뢰된 보안 컨텍스트(isSecureContext = true)로 취급하므로:
 *  - 자체 서명 인증서 경고(`고급 → 안전하지 않음으로 이동`)가 아예 뜨지 않고,
 *  - WebXR(`navigator.xr`), 마이크(`getUserMedia`), WebSocket(`ws://localhost:29080/...`)이 모두 즉시 동작한다.
 */
class WebXrTunnelServer(val localPort: Int = DEFAULT_LOCAL_PORT) {

    data class Upstream(
        val host: String,
        val port: Int,
        val tls: Boolean,
    )

    companion object {
        private const val TAG = "QMdmWebXrTunnel"
        const val DEFAULT_LOCAL_PORT = 29080
        private const val CONNECT_TIMEOUT_MS = 5_000
        private const val BUFFER_BYTES = 16 * 1024
    }

    @Volatile
    private var upstream: Upstream? = null

    @Volatile
    private var running = false

    private var serverSocket: ServerSocket? = null

    private val pool = Executors.newCachedThreadPool { r ->
        Thread(r, "qmdm-webxr-tunnel").apply { isDaemon = true }
    }

    private val trustAllSslFactory: SSLSocketFactory by lazy {
        @SuppressLint("CustomX509TrustManager")
        val trustAll = arrayOf<TrustManager>(
            object : X509TrustManager {
                @SuppressLint("TrustAllX509TrustManager")
                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit

                @SuppressLint("TrustAllX509TrustManager")
                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit

                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
        )
        SSLContext.getInstance("TLS").apply {
            init(null, trustAll, SecureRandom())
        }.socketFactory
    }

    @Synchronized
    fun configureUpstream(host: String, port: Int, tls: Boolean): Boolean {
        upstream = Upstream(host = host, port = port, tls = tls)
        if (!running) {
            if (!startServer()) return false
        }
        Log.i(TAG, "Configured tunnel http://localhost:$localPort -> ${if (tls) "https" else "http"}://$host:$port")
        return true
    }

    @Synchronized
    private fun startServer(): Boolean {
        if (running) return true
        return try {
            val srv = ServerSocket().apply {
                reuseAddress = true
                bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), localPort), 128)
            }
            serverSocket = srv
            running = true
            pool.execute { acceptLoop(srv) }
            true
        } catch (e: Exception) {
            Log.e(TAG, "Failed to bind 127.0.0.1:$localPort", e)
            false
        }
    }

    @Synchronized
    fun stop() {
        running = false
        runCatching { serverSocket?.close() }
        serverSocket = null
    }

    private fun acceptLoop(srv: ServerSocket) {
        while (running && !srv.isClosed) {
            val client = try {
                srv.accept()
            } catch (_: Exception) {
                if (!running || srv.isClosed) break
                continue
            }
            val target = upstream
            if (target == null) {
                runCatching { client.close() }
                continue
            }
            pool.execute { handleConnection(client, target) }
        }
    }

    private fun handleConnection(client: Socket, target: Upstream) {
        var remote: Socket? = null
        try {
            client.tcpNoDelay = true
            client.keepAlive = true
            remote = openUpstreamSocket(target)

            val rSock = remote
            val downFuture = pool.submit {
                pump(rSock.inputStream, client.outputStream)
                runCatching { client.close() }
                runCatching { rSock.close() }
            }

            pump(client.inputStream, rSock.outputStream)
            runCatching { rSock.close() }
            runCatching { client.close() }
            runCatching { downFuture.get(5, java.util.concurrent.TimeUnit.SECONDS) }
                .onFailure { downFuture.cancel(true) }
        } catch (e: Exception) {
            Log.d(TAG, "Tunnel connection closed (${target.host}:${target.port}): ${e.message}")
        } finally {
            runCatching { remote?.close() }
            runCatching { client.close() }
        }
    }

    private fun openUpstreamSocket(target: Upstream): Socket {
        val raw = Socket()
        raw.tcpNoDelay = true
        raw.keepAlive = true
        raw.connect(InetSocketAddress(target.host, target.port), CONNECT_TIMEOUT_MS)
        if (!target.tls) return raw

        return try {
            raw.soTimeout = CONNECT_TIMEOUT_MS
            val ssl = trustAllSslFactory.createSocket(raw, target.host, target.port, true) as SSLSocket
            ssl.tcpNoDelay = true
            ssl.startHandshake()
            ssl.soTimeout = 0
            ssl
        } catch (e: Exception) {
            runCatching { raw.close() }
            throw e
        }
    }

    private fun pump(input: InputStream, output: OutputStream) {
        val buf = ByteArray(BUFFER_BYTES)
        try {
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                if (n > 0) {
                    output.write(buf, 0, n)
                    output.flush()
                }
            }
        } catch (_: Exception) {
            // 소켓 종료 시 정상 탈출
        }
    }
}
