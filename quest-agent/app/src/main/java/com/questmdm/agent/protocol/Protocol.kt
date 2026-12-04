package com.questmdm.agent.protocol

import org.json.JSONObject

/**
 * 공통 통신 프로토콜 v1.0 — Agent 측 정의.
 * 서버 측 대응: control-server/src/types/protocol.ts (필드명/값 변경 시 반드시 동시 수정)
 */
object Protocol {
    const val VERSION = "1.0"

    const val TYPE_TELEMETRY = "TELEMETRY"
    const val TYPE_COMMAND = "COMMAND"
    const val TYPE_COMMAND_ACK = "COMMAND_ACK"
    const val TYPE_FRAME = "FRAME"

    const val TARGET_ALL = "ALL"

    const val TELEMETRY_INTERVAL_MS = 3_000L
    const val LOCAL_SDK_PORT = 29000
    const val INVALID_RSSI = -127

    object Action {
        const val LAUNCH_APP = "LAUNCH_APP"
        const val OPEN_URL = "OPEN_URL"
        const val STOP_APP = "STOP_APP"
        const val SET_KIOSK = "SET_KIOSK"
        const val SET_MIRROR = "SET_MIRROR"
        const val SET_ALIAS = "SET_ALIAS"
        const val SET_VOLUME = "SET_VOLUME"
        const val SET_BRIGHTNESS = "SET_BRIGHTNESS"
        const val LIST_APPS = "LIST_APPS"
        const val CLEAR_MEMORY = "CLEAR_MEMORY"
        const val WAKE_UP = "WAKE_UP"
        const val SLEEP = "SLEEP"
        const val SET_KEEP_AWAKE = "SET_KEEP_AWAKE"
        const val SET_ATTENTION = "SET_ATTENTION"
        const val CLOSE_POPUPS = "CLOSE_POPUPS"
        const val CONFIGURE_SERVER = "CONFIGURE_SERVER"
        const val REBOOT_DEVICE = "REBOOT_DEVICE"
        const val SHUTDOWN_DEVICE = "SHUTDOWN_DEVICE"
    }

    object AckStatus {
        const val SUCCESS = "SUCCESS"
        const val FAILED = "FAILED"
        const val UNSUPPORTED = "UNSUPPORTED"
    }

    /** Agent ↔ Unity SDK (127.0.0.1:29000, 줄 단위 JSON) */
    object Sdk {
        const val HELLO = "HELLO"
        const val PING = "PING"
        const val PONG = "PONG"
        const val LOAD_SCENE = "LOAD_SCENE"
        const val SET_MIRROR = "SET_MIRROR"
        const val FRAME = "FRAME"
        const val QUIT = "QUIT"
    }

    fun nowEpochSeconds(): Long = System.currentTimeMillis() / 1000L

    fun telemetry(
        serial: String,
        ip: String,
        alias: String,
        battery: Int,
        isCharging: Boolean,
        temperature: Double,
        wifiRssi: Int,
        screenOn: Boolean,
        ramUsedPct: Int,
        storageFreeGb: Double,
        wifiLinkMbps: Int,
        wifiFreqMhz: Int,
        volumePct: Int,
        brightnessPct: Int,
        manufacturer: String,
        model: String,
        deviceType: String?,
        agentVersion: String,
        foregroundPackage: String,
        kioskLocked: Boolean,
        sdkConnected: Boolean,
    ): JSONObject {
        val deviceObj = JSONObject()
            .put("serial", serial)
            .put("ip", ip)
            .put("alias", alias)
            .put("battery", battery)
            .put("isCharging", isCharging)
            .put("temperature", temperature)
            .put("wifiRssi", wifiRssi)
            .put("screenOn", screenOn)
            .put("ramUsedPct", ramUsedPct)
            .put("storageFreeGb", storageFreeGb)
            .put("wifiLinkMbps", wifiLinkMbps)
            .put("wifiFreqMhz", wifiFreqMhz)
            .put("volumePct", volumePct)
            .put("brightnessPct", brightnessPct)
            .put("manufacturer", manufacturer)
            .put("model", model)
            .put("agentVersion", agentVersion)
        if (!deviceType.isNullOrBlank()) {
            deviceObj.put("deviceType", deviceType)
        }
        return JSONObject()
            .put("type", TYPE_TELEMETRY)
            .put("timestamp", nowEpochSeconds())
            .put("device", deviceObj)
            .put(
                "appState", JSONObject()
                    .put("foregroundPackage", foregroundPackage)
                    .put("kioskLocked", kioskLocked)
                    .put("sdkConnected", sdkConnected)
            )
    }

    fun commandAck(
        commandId: String,
        serial: String,
        action: String,
        status: String,
        message: String,
    ): JSONObject = JSONObject()
        .put("type", TYPE_COMMAND_ACK)
        .put("commandId", commandId)
        .put("serial", serial)
        .put("action", action)
        .put("status", status)
        .put("message", message)
        .put("timestamp", nowEpochSeconds())

    fun frame(
        serial: String,
        width: Int,
        height: Int,
        data: String,
        timestamp: Long = nowEpochSeconds(),
    ): JSONObject = JSONObject()
        .put("type", TYPE_FRAME)
        .put("serial", serial)
        .put("timestamp", timestamp)
        .put("width", width)
        .put("height", height)
        .put("data", data)

    // ── JSON 파라미터 헬퍼 (org.json 의 optString 은 null 을 "null" 문자열로 반환하므로 직접 처리) ──

    fun JSONObject.stringOrNull(key: String): String? =
        if (!has(key) || isNull(key)) null else optString(key).takeIf { it.isNotBlank() }

    fun JSONObject.booleanOrNull(key: String): Boolean? =
        if (!has(key) || isNull(key)) null else (opt(key) as? Boolean)

    fun JSONObject.intOrNull(key: String): Int? =
        if (!has(key) || isNull(key)) null else (opt(key) as? Number)?.toInt()
}
