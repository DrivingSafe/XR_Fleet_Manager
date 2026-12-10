import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import cors from 'cors';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { AdbBackupExecutor } from './adb/AdbBackupExecutor';
import { AdbMirrorManager } from './adb/AdbMirrorManager';
import { installApkBatch, resolveBundledAgentApk } from './adb/ApkInstaller';
import { BATTERY_POWER_SHELL, parseAdbBatteryPower } from './adb/BatteryPower';
import { detectHostWifi, type WifiSecurity } from './adb/HostWifi';
import { applyWifiBatch, NetworkPresetsStore } from './adb/NetworkPresets';
import {
  AGENT_PKG,
  buildSavedWifiGuardInstallCmd,
  buildWifiGuardInstallCmd,
  connectUsbDeviceWifi,
  listLanIps,
  OFFLINE_WIFI_SHELL,
  parseConnectedWifiSsid,
  pickMatchingLanIp,
  provisionUsbQuest,
  type WifiSyncOptions,
} from './adb/UsbProvisioner';
import { WirelessAdbManager } from './adb/WirelessAdbManager';
import { CommandRouter } from './core/CommandRouter';
import { DeviceRegistry } from './core/DeviceRegistry';
import { DeviceProfileRegistry } from './devices/profiles';
import {
  isCommandRequest,
  parseAgentMessage,
  QUEST_WAKE_SHELL,
  type CommandParams,
  type DashboardMessage,
  type DeviceSnapshot,
  type MirrorStatusInfo,
} from './types/protocol';

const WS_PORT = Number(process.env.WS_PORT ?? 8080);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 3000);
const WEB_PORT = Number(process.env.WEB_PORT ?? 5173);
const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT ?? 29001);
const ADB_DEVICE_PORT = Number(process.env.ADB_DEVICE_PORT ?? 5555);
const ADB_SERVER_HOST = process.env.ADB_SERVER_HOST ?? '127.0.0.1';
const ADB_SERVER_PORT = Number(process.env.ADB_SERVER_PORT ?? 5037);

const SERVER_STARTED_AT = Date.now();
const recentLogs: Array<{ ts: string; line: string }> = [];
const log = (msg: string) => {
  const ts = new Date().toISOString().slice(11, 23);
  recentLogs.push({ ts, line: msg });
  if (recentLogs.length > 200) recentLogs.shift();
  console.log(`${ts} ${msg}`);
};

process.on('uncaughtException', (err) => {
  log(`[fatal-guard] uncaughtException (kept alive): ${err?.stack ?? err}`);
});
process.on('unhandledRejection', (reason) => {
  log(`[fatal-guard] unhandledRejection (kept alive): ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
});

const profiles = new DeviceProfileRegistry(path.resolve(__dirname, '../data/device-profiles.json'), log);
const registry = new DeviceRegistry(undefined, path.resolve(__dirname, '../data/devices.json'), profiles);
const networkPresets = new NetworkPresetsStore(path.resolve(__dirname, '../data/network-presets.json'));
networkPresets.syncCurrentHostPc(WS_PORT);
void detectHostWifi()
  .then((info) => {
    if (info.ok && info.ssid) {
      networkPresets.upsertWifiPreset({
        label: info.source === 'hotspot' ? `핫스팟 (${info.ssid})` : info.ssid,
        ssid: info.ssid,
        password: info.password ?? '',
        security: info.security ?? 'wpa2',
        isHotspot: info.source === 'hotspot',
      });
    }
  })
  .catch(() => {});
const adb = new AdbBackupExecutor({
  adbServerHost: ADB_SERVER_HOST,
  adbServerPort: ADB_SERVER_PORT,
  devicePort: ADB_DEVICE_PORT,
});
const router = new CommandRouter(registry, adb, { log }, profiles);
const wirelessAdb = new WirelessAdbManager(log);
wirelessAdb.startAutoWireless(8_000, (serial) => Boolean(registry.get(serial)?.agentConnected));
const BINARY_FRAME_MAGIC = 0x01;
const BINARY_FLAG_SINGLE_EYE = 0x02;
const BINARY_HEADER_FIXED_BYTES = 15; // magic(1) + flags(1) + serialLen(1) + width(2) + height(2) + timestamp(8)

function encodeBinaryFrame(
  serial: string,
  timestamp: number,
  width: number,
  height: number,
  mimeType: 'image/jpeg' | 'image/png',
  payload: Buffer,
  singleEye = false,
): Buffer {
  const serialBuf = Buffer.from(serial, 'utf8');
  const serialLen = Math.min(255, serialBuf.length);
  const out = Buffer.allocUnsafe(BINARY_HEADER_FIXED_BYTES + serialLen + payload.length);
  out[0] = BINARY_FRAME_MAGIC;
  out[1] = (mimeType === 'image/png' ? 1 : 0) | (singleEye ? BINARY_FLAG_SINGLE_EYE : 0);
  out[2] = serialLen;
  out.writeUInt16BE(Math.max(0, Math.min(65535, width)), 3);
  out.writeUInt16BE(Math.max(0, Math.min(65535, height)), 5);
  out.writeDoubleBE(timestamp, 7);
  serialBuf.copy(out, BINARY_HEADER_FIXED_BYTES, 0, serialLen);
  payload.copy(out, BINARY_HEADER_FIXED_BYTES + serialLen);
  return out;
}

function parseBinaryFrameSerial(buf: Buffer): string | null {
  if (buf.length < BINARY_HEADER_FIXED_BYTES || buf[0] !== BINARY_FRAME_MAGIC) return null;
  const serialLen = buf[2];
  if (serialLen === 0 || buf.length <= BINARY_HEADER_FIXED_BYTES + serialLen) return null;
  return buf.toString('utf8', BINARY_HEADER_FIXED_BYTES, BINARY_HEADER_FIXED_BYTES + serialLen);
}

const FRAME_BACKPRESSURE_BYTES = 512 * 1024;
const FRAME_MIN_INTERVAL_MS = 30;
const lastForwardedAt = new Map<string, number>();
const lastFrameAtBySerial = new Map<string, number>();
const mirrorRetryState = new Map<string, { attempts: number; lastRetryAt: number }>();
const mirrorStatusBySerial = new Map<string, MirrorStatusInfo>();
const lastPolicySyncBySerial = new Map<string, number>();
const lastBatteryPollBySerial = new Map<string, number>();
const lastChargingBySerial = new Map<string, boolean>();

function setMirrorStatus(info: Omit<MirrorStatusInfo, 'updatedAt'>): void {
  const prev = mirrorStatusBySerial.get(info.serial);
  if (
    prev &&
    prev.stage === info.stage &&
    prev.method === info.method &&
    prev.detail === info.detail &&
    prev.attempt === info.attempt
  ) {
    return;
  }
  const entry: MirrorStatusInfo = { ...info, updatedAt: Date.now() };
  mirrorStatusBySerial.set(info.serial, entry);
  pushToDashboards({ type: 'MIRROR_STATUS', statuses: [entry] });
}

let desiredGridMirror: { enabled: true; params: CommandParams; enabledAt: number } | null = null;
let inspectActiveSerial: string | null = null;
const pausedMirrorSerials = new Set<string>();

const adbMirror = new AdbMirrorManager(
  adb,
  (f) => {
    if (dashboards.size === 0) return;
    lastFrameAtBySerial.set(f.serial, Date.now());
    mirrorRetryState.delete(f.serial);
    pushBinaryFrameToDashboards(
      encodeBinaryFrame(f.serial, f.timestamp, f.width, f.height, f.mimeType, f.data, f.singleEye === true),
      f.serial,
    );
  },
  log,
  (status) => setMirrorStatus(status),
);
registry.start();

// ═══════════════════════════════════════════ WebSocket :8080
//   /dashboard      → 관리자 대시보드 (서버→클라이언트 푸시)
//   /questmdm-ping  → Agent 방화벽/서브넷 자동 탐색용 경량 HTTP 검증 응답
//   그 외 경로       → Quest Agent

const wsHttpServer = http.createServer((req, res) => {
  if ((req.url ?? '').startsWith('/questmdm-ping')) {
    const remoteIp = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    const serverIp = pickMatchingLanIp(remoteIp || undefined);
    const body = serverIp ? `QUESTMDM_PONG ws://${serverIp}:${WS_PORT}` : 'QUESTMDM_PONG';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
    return;
  }
  res.writeHead(426, { 'Content-Type': 'text/plain' });
  res.end('Upgrade Required');
});
wsHttpServer.on('error', (err: NodeJS.ErrnoException) => {
  log(`[ws-http] :${WS_PORT} error: ${err.message}`);
});
const wss = new WebSocketServer({ server: wsHttpServer, perMessageDeflate: false });
const dashboards = new Set<WebSocket>();
const missedPings = new WeakMap<WebSocket, number>();

function pushToDashboards(msg: DashboardMessage): void {
  const text = JSON.stringify(msg);
  for (const ws of dashboards) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(text);
      } catch {
        /* ignore closing socket */
      }
    }
  }
}

function pushBinaryFrameToDashboards(packet: Buffer, serial?: string): void {
  if (serial && inspectActiveSerial !== serial) {
    const now = Date.now();
    const prev = lastForwardedAt.get(serial) ?? 0;
    if (now - prev < FRAME_MIN_INTERVAL_MS) return;
    lastForwardedAt.set(serial, now);
  }
  for (const ws of dashboards) {
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < FRAME_BACKPRESSURE_BYTES) {
      try {
        ws.send(packet, { binary: true });
      } catch {
        /* ignore closing socket */
      }
    }
  }
}

async function startMirrorForSingleDevice(device: DeviceSnapshot, params: CommandParams): Promise<void> {
  if (device.screenOn === false) {
    setMirrorStatus({ serial: device.serial, stage: 'sleeping', detail: '슬립(화면 꺼짐) — 깨우면 자동 수신' });
    return;
  }
  setMirrorStatus({ serial: device.serial, stage: 'requesting_agent', detail: 'Agent 화면 캡처 요청 중…' });
  const mirrorParams: CommandParams = { ...params, enabled: true, stereo: false };
  const results = await router.dispatch({
    target: device.serial,
    action: 'SET_MIRROR',
    params: mirrorParams,
  });
  const agentOk = results.some((r) => r.route === 'AGENT' && r.success);
  if (agentOk) {
    adbMirror.stop(device.serial, true);
    setMirrorStatus({ serial: device.serial, stage: 'requesting_agent', detail: 'Agent 첫 프레임 수신 대기 중…' });
    return;
  }
  if (profiles.get(device.deviceType).capabilities.mirror) {
    adbMirror.syncDevices([device], true, {
      fps: mirrorParams.fps,
      width: mirrorParams.width,
      height: mirrorParams.height,
      quality: mirrorParams.quality,
    });
  } else {
    setMirrorStatus({ serial: device.serial, stage: 'error', detail: '미러링 미지원 기기' });
  }
}

function cleanupDeviceState(serial: string): void {
  adbMirror.stop(serial, true);
  lastForwardedAt.delete(serial);
  lastFrameAtBySerial.delete(serial);
  mirrorRetryState.delete(serial);
  mirrorStatusBySerial.delete(serial);
  lastPolicySyncBySerial.delete(serial);
  lastBatteryPollBySerial.delete(serial);
  lastChargingBySerial.delete(serial);
  lastOnlineBySerial.delete(serial);
  pausedMirrorSerials.delete(serial);
}

async function syncOfflinePolicyAndGuard(
  device: DeviceSnapshot,
): Promise<{ policyOk: boolean; guardDeployed: boolean }> {
  if (!device.ip || device.ip === '0.0.0.0') {
    return { policyOk: false, guardDeployed: false };
  }
  const target = { serial: device.serial, ip: device.ip };
  const policyShell =
    `dumpsys deviceidle whitelist +${AGENT_PKG} >/dev/null 2>&1 || true; ` +
    `${OFFLINE_WIFI_SHELL}; ` +
    `if kill -0 "$(cat /data/local/tmp/questmdm_wifi_guard.pid 2>/dev/null)" 2>/dev/null; then echo __GUARD_ALIVE__; else echo __GUARD_DEAD__; fi; ` +
    `cmd wifi status 2>/dev/null || true`;
  const out = await adb.run(target, policyShell);
  log(`[wifi-policy] synced offline Wi-Fi & Light-Sleep policy on ${device.alias} (${device.ip})`);
  if (out.includes('__GUARD_DEAD__')) {
    const currentSsid = parseConnectedWifiSsid(out);
    const preset = currentSsid ? networkPresets.findWifiPresetBySsid(currentSsid) : undefined;
    const guardCmd = preset
      ? buildWifiGuardInstallCmd({
          ssid: preset.ssid,
          password: preset.password,
          security: preset.security,
          lockWifi: true,
        })
      : buildSavedWifiGuardInstallCmd(currentSsid ?? undefined);
    await adb.run(target, guardCmd);
    log(
      `[wifi-guard] auto-deployed on ${device.alias} (ssid=${currentSsid ?? 'saved'}, mode=${preset ? 'credentials' : 'saved-radio-reset'})`,
    );
    return { policyOk: true, guardDeployed: true };
  }
  return { policyOk: true, guardDeployed: false };
}

let autoDisableGuardian = process.env.AUTO_DISABLE_GUARDIAN !== '0';
let autoKeepAwake = false;
const QUEST_KEEP_AWAKE_ON_SHELL =
  'am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null 2>&1 || true; am broadcast -a com.oculus.vrpowermanager.automation_disable >/dev/null 2>&1 || true; settings put global stay_on_while_plugged_in 7; settings put system screen_off_timeout 86400000; settings put secure sleep_timeout 86400000';
const QUEST_KEEP_AWAKE_OFF_SHELL =
  'am broadcast -a com.oculus.vrpowermanager.automation_enable >/dev/null 2>&1 || true; am broadcast -a com.oculus.vrpowermanager.prox_open >/dev/null 2>&1 || true; settings put global stay_on_while_plugged_in 0; settings put system screen_off_timeout 180000; settings put secure sleep_timeout 180000';
const lastOnlineBySerial = new Map<string, boolean>();

registry.onUpdate((device, shouldBroadcast) => {
  const wasOnline = lastOnlineBySerial.get(device.serial) === true;
  const isOnline = device.status === 'ONLINE';
  lastOnlineBySerial.set(device.serial, isOnline);

  const wasCharging = lastChargingBySerial.get(device.serial) === true;
  lastChargingBySerial.set(device.serial, device.isCharging);
  if (isOnline && device.isCharging && !wasCharging && device.ip && device.ip !== '0.0.0.0') {
    lastBatteryPollBySerial.set(device.serial, Date.now());
    const target = { serial: device.serial, ip: device.ip };
    setTimeout(() => {
      void adb
        .run(target, BATTERY_POWER_SHELL)
        .then((out) => registry.updateChargeMetrics(target.serial, parseAdbBatteryPower(out)))
        .catch(() => {});
    }, 1_500).unref();
  }

  // Quest 재부팅 시 debug.oculus.guardian_pause 가 0으로 초기화되므로, 오프라인→온라인 전환 시 자동 재적용
  if (!wasOnline && isOnline && autoDisableGuardian && device.deviceType === 'QUEST' && device.ip && device.ip !== '0.0.0.0') {
    const target = { serial: device.serial, ip: device.ip };
    setTimeout(() => {
      void adb
        .run(target, 'setprop debug.oculus.guardian_pause 1')
        .then(() => log(`[guardian] auto-disabled on ${device.alias} (${device.ip})`))
        .catch(() => {});
    }, 1_500 + Math.floor(Math.random() * 2_000)).unref();
  }

  // 온라인 전환 시 관제 서버에 등록된 다중 관제 PC 주소 목록을 기기 Agent 에 자동 동기화
  if (!wasOnline && isOnline && device.agentConnected) {
    const knownUrls = networkPresets.getAllKnownServerUrls(WS_PORT);
    if (knownUrls.length > 0) {
      setTimeout(() => {
        void router
          .dispatch({
            target: device.serial,
            action: 'CONFIGURE_SERVER',
            params: { serverHistory: knownUrls },
          })
          .catch(() => {});
      }, 1_200 + Math.floor(Math.random() * 1_500)).unref();
    }
  }

  // 온라인 전환 시 무선 ADB 연결 자동 재수립 (이미 tcpip 5555가 열린 기기 즉시 연결)
  if (!wasOnline && isOnline && device.ip && device.ip !== '0.0.0.0') {
    const devIp = device.ip;
    setTimeout(() => {
      void wirelessAdb.tryConnectIp(devIp);
    }, 1_000 + Math.floor(Math.random() * 2_000)).unref();
  }

  // 온라인 전환 시 폐쇄망 Wi-Fi 유지 · Light-Sleep 정책 및 Wi-Fi 끊김 자동 복구 가드를 무선 ADB로 자동 동기화
  if (!wasOnline && isOnline && device.ip && device.ip !== '0.0.0.0') {
    const now = Date.now();
    const lastSync = lastPolicySyncBySerial.get(device.serial) ?? 0;
    if (now - lastSync > 10 * 60_000) {
      lastPolicySyncBySerial.set(device.serial, now);
      setTimeout(() => {
        void syncOfflinePolicyAndGuard(device).catch(() => {});
      }, 2_200 + Math.floor(Math.random() * 2_000)).unref();
    }
  }

  if (!wasOnline && isOnline && autoKeepAwake && device.deviceType === 'QUEST' && device.ip && device.ip !== '0.0.0.0') {
    const target = { serial: device.serial, ip: device.ip };
    setTimeout(() => {
      void adb.run(target, QUEST_KEEP_AWAKE_ON_SHELL).catch(() => {});
    }, 2_800 + Math.floor(Math.random() * 1_500)).unref();
  }

  if (!isOnline) {
    mirrorStatusBySerial.delete(device.serial);
  } else if (desiredGridMirror?.enabled && device.screenOn === false) {
    setMirrorStatus({ serial: device.serial, stage: 'sleeping', detail: '슬립(화면 꺼짐) — 깨우면 자동 수신' });
  }

  // 모니터링이 켜진 상태에서 새로 연결되거나 재연결된 기기의 화면 미러링을 자동 시작
  if (
    !wasOnline &&
    isOnline &&
    desiredGridMirror?.enabled &&
    dashboards.size > 0 &&
    !inspectActiveSerial &&
    !pausedMirrorSerials.has(device.serial)
  ) {
    const mirrorSnapshot = desiredGridMirror.params;
    setTimeout(() => {
      if (!desiredGridMirror?.enabled || dashboards.size === 0 || inspectActiveSerial) return;
      const latest = registry.get(device.serial);
      if (!latest || latest.status !== 'ONLINE') return;
      void startMirrorForSingleDevice(latest, mirrorSnapshot);
    }, 1_200 + Math.floor(Math.random() * 1_400)).unref();
  }

  adbMirror.onDeviceUpdate(device);
  if (shouldBroadcast) {
    pushToDashboards({ type: 'DEVICE_UPDATE', device });
  }
});

let dashboardStopTimer: NodeJS.Timeout | null = null;

wss.on('connection', (ws, req) => {
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true, 15_000);
  const isDashboard = (req.url ?? '').startsWith('/dashboard');
  missedPings.set(ws, 0);
  ws.on('pong', () => {
    missedPings.set(ws, 0);
    if (!isDashboard) registry.touchBySocket(ws);
  });

  if (isDashboard) {
    if (dashboardStopTimer) {
      clearTimeout(dashboardStopTimer);
      dashboardStopTimer = null;
    }
    dashboards.add(ws);
    log(`[ws] dashboard connected (${dashboards.size})`);
    ws.send(JSON.stringify({ type: 'SNAPSHOT', devices: registry.list() } satisfies DashboardMessage));
    if (mirrorStatusBySerial.size > 0) {
      ws.send(JSON.stringify({ type: 'MIRROR_STATUS', statuses: [...mirrorStatusBySerial.values()] } satisfies DashboardMessage));
    }
    const onDashboardGone = () => {
      if (!dashboards.delete(ws)) return;
      if (dashboards.size === 0 && !dashboardStopTimer) {
        // 새로고침(F5) 등 일시적 재접속 동안은 미러링을 끊지 않고 3.5초 유예한다
        dashboardStopTimer = setTimeout(() => {
          dashboardStopTimer = null;
          if (dashboards.size > 0) return;
          desiredGridMirror = null;
          inspectActiveSerial = null;
          mirrorRetryState.clear();
          mirrorStatusBySerial.clear();
          pausedMirrorSerials.clear();
          adbMirror.stopAll();
          if (registry.list().some((d) => d.agentConnected)) {
            log('[ws] last dashboard disconnected; stopping mirror on active devices');
            void router.dispatch({ target: 'ALL', action: 'SET_MIRROR', params: { enabled: false } });
          }
        }, 3_500);
      }
    };
    ws.on('close', onDashboardGone);
    ws.on('error', onDashboardGone);
    return;
  }

  log(`[ws] agent socket opened from ${req.socket.remoteAddress}`);
  ws.on('message', (data, isBinary) => {
    missedPings.set(ws, 0);
    if (isBinary) {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const serial = parseBinaryFrameSerial(buf);
      if (!serial) return;
      registry.touchBySocket(ws);
      lastFrameAtBySerial.set(serial, Date.now());
      mirrorRetryState.delete(serial);
      setMirrorStatus({ serial, stage: 'streaming', method: 'AGENT', detail: '수신 중 (Agent)' });
      adbMirror.notifyAgentFrame(serial);
      if (dashboards.size > 0) {
        pushBinaryFrameToDashboards(buf, serial);
      }
      return;
    }
    const msg = parseAgentMessage(data.toString());
    if (!msg) {
      log('[ws] invalid agent message dropped');
      return;
    }
    if (msg.type === 'TELEMETRY') {
      registry.upsertTelemetry(msg, ws);
    } else if (msg.type === 'FRAME') {
      registry.touchBySocket(ws);
      lastFrameAtBySerial.set(msg.serial, Date.now());
      mirrorRetryState.delete(msg.serial);
      setMirrorStatus({ serial: msg.serial, stage: 'streaming', method: 'AGENT', detail: '수신 중 (Agent)' });
      adbMirror.notifyAgentFrame(msg.serial);
      if (dashboards.size > 0) {
        const jpeg = Buffer.from(msg.data, 'base64');
        pushBinaryFrameToDashboards(
          encodeBinaryFrame(msg.serial, msg.timestamp, msg.width, msg.height, 'image/jpeg', jpeg),
          msg.serial,
        );
      }
    } else {
      registry.touchBySocket(ws);
      log(`[ws] ACK ${msg.serial} ${msg.action} ${msg.status}: ${msg.message}`);
      router.handleAck(msg);
    }
  });
  ws.on('close', () => registry.detachSocket(ws));
  ws.on('error', () => registry.detachSocket(ws));
});

// 반개방(half-open) 소켓 정리: 10초마다 ping, 연속 2회(20초+) 무응답 시 terminate
setInterval(() => {
  for (const ws of wss.clients) {
    const missed = missedPings.get(ws) ?? 0;
    if (missed >= 2) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      continue;
    }
    missedPings.set(ws, missed + 1);
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, 10_000).unref();

wss.on('error', (err) => {
  log(`[ws] server error: ${err.message}`);
});

// 미러링 자가 복구 워치독: 5초마다 프레임이 없는 온라인 기기를 감지해 재시도 및 ADB 폴백 전환
setInterval(() => {
  if (!desiredGridMirror?.enabled || dashboards.size === 0 || inspectActiveSerial) return;
  const now = Date.now();
  if (now - desiredGridMirror.enabledAt < 6_000) return;

  let recovered = 0;
  for (const d of registry.list()) {
    if (d.status !== 'ONLINE' || d.screenOn === false) continue;
    if (pausedMirrorSerials.has(d.serial)) continue;
    if (!profiles.get(d.deviceType).capabilities.mirror) continue;
    const lastFrame = lastFrameAtBySerial.get(d.serial) ?? 0;
    if (now - lastFrame < 10_000) continue;

    const prev = mirrorRetryState.get(d.serial) ?? { attempts: 0, lastRetryAt: 0 };
    const cooldown = prev.attempts === 0 ? 0 : prev.attempts === 1 ? 12_000 : prev.attempts === 2 ? 25_000 : 45_000;
    if (now - prev.lastRetryAt < cooldown) continue;

    mirrorRetryState.set(d.serial, { attempts: prev.attempts + 1, lastRetryAt: now });
    if (prev.attempts === 0) {
      log(`[mirror-watchdog] retrying Agent/ADB mirror for ${d.alias} (${d.serial})`);
      setMirrorStatus({
        serial: d.serial,
        stage: 'retrying',
        detail: '응답 지연 — 화면 재요청 중…',
        attempt: 1,
      });
      void startMirrorForSingleDevice(d, desiredGridMirror.params);
    } else {
      log(`[mirror-watchdog] forcing ADB mirror fallback for ${d.alias} (${d.serial}, attempt=${prev.attempts + 1})`);
      setMirrorStatus({
        serial: d.serial,
        stage: 'retrying',
        detail: `ADB 캡처로 강제 전환 중… (${prev.attempts + 1}회차)`,
        attempt: prev.attempts + 1,
      });
      adbMirror.forceStart(d, {
        fps: desiredGridMirror.params.fps,
        width: desiredGridMirror.params.width,
        height: desiredGridMirror.params.height,
        quality: desiredGridMirror.params.quality,
      });
    }
    recovered++;
    if (recovered >= 3) break;
  }
}, 5_000).unref();

// 충전 중 기기 실시간 전력(W) 경량 폴링: 대시보드 접속 중에만 25초 주기로 최대 4대씩 조회
setInterval(() => {
  if (dashboards.size === 0) return;
  const now = Date.now();
  let queued = 0;
  for (const d of registry.list()) {
    if (d.status !== 'ONLINE' || !d.isCharging || !d.ip || d.ip === '0.0.0.0') continue;
    const prevPoll = lastBatteryPollBySerial.get(d.serial) ?? 0;
    if (now - prevPoll < 25_000) continue;
    lastBatteryPollBySerial.set(d.serial, now);
    const target = { serial: d.serial, ip: d.ip };
    setTimeout(() => {
      void adb
        .run(target, BATTERY_POWER_SHELL)
        .then((out) => registry.updateChargeMetrics(target.serial, parseAdbBatteryPower(out)))
        .catch(() => {});
    }, queued * 200).unref();
    queued++;
    if (queued >= 4) break;
  }
}, 25_000).unref();

// ═══════════════════════════════════════════ HTTP API :3000

const app = express();
app.use(cors());
app.use(express.json({ limit: '32kb' }));

const asyncRoute =
  (fn: (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<void>): express.RequestHandler =>
  (req, res, next) => {
    void fn(req, res, next).catch(next);
  };

function readLatestAgentVersion(): string {
  try {
    const gradle = fs.readFileSync(path.resolve(__dirname, '../../quest-agent/app/build.gradle.kts'), 'utf8');
    const m = gradle.match(/versionName\s*=\s*"([^"]+)"/);
    if (m?.[1]) return m[1];
  } catch {
    /* ignore */
  }
  return '1.3.0';
}

function readServerVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as { version?: string };
    if (pkg.version) return pkg.version;
  } catch {
    /* ignore */
  }
  return '1.4.0';
}

function readGitCommit(): string {
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: path.resolve(__dirname, '../..'),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
      .toString('utf8')
      .trim();
  } catch {
    return '';
  }
}

const LATEST_AGENT_VERSION = readLatestAgentVersion();
const SERVER_VERSION = readServerVersion();
const SERVER_COMMIT = readGitCommit();

app.get('/api/health', (_req, res) => {
  const devices = registry.list();
  res.json({
    ok: true,
    devices: devices.length,
    online: devices.filter((d) => d.status === 'ONLINE').length,
    dashboards: dashboards.size,
    latestAgentVersion: LATEST_AGENT_VERSION,
    serverVersion: SERVER_VERSION,
    serverCommit: SERVER_COMMIT || undefined,
  });
});

app.get('/api/devices', (_req, res) => {
  res.json({ devices: registry.list() });
});

app.get('/api/device-profiles', (_req, res) => {
  res.json({ profiles: profiles.list() });
});

app.get('/api/webxr-apps', (_req, res) => {
  const rootDir = path.resolve(__dirname, '../../webxr-apps');
  const apps: Array<{
    id: string;
    name: string;
    description?: string;
    url: string;
    adminUrl?: string;
    httpsPort: number;
    httpPort: number;
  }> = [];
  try {
    if (fs.existsSync(rootDir)) {
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const appPath = path.join(rootDir, entry.name);
        const metaPath = path.join(appPath, 'webxr.json');
        const pkgPath = path.join(appPath, 'package.json');
        if (!fs.existsSync(metaPath) && !fs.existsSync(pkgPath)) continue;
        let meta: Record<string, unknown> = {};
        if (fs.existsSync(metaPath)) {
          try {
            meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
          } catch {
            /* ignore invalid webxr.json */
          }
        }
        const id = typeof meta.id === 'string' && meta.id ? meta.id : entry.name;
        const name = typeof meta.name === 'string' && meta.name ? meta.name : entry.name;
        const httpsPort = typeof meta.httpsPort === 'number' ? meta.httpsPort : 8443;
        const httpPort = typeof meta.httpPort === 'number' ? meta.httpPort : 8081;
        const entryPath = typeof meta.entryPath === 'string' ? meta.entryPath : '/';
        const adminPath = typeof meta.adminPath === 'string' ? meta.adminPath : undefined;
        apps.push({
          id,
          name,
          description: typeof meta.description === 'string' ? meta.description : undefined,
          url: `https://localhost:${httpsPort}${entryPath === '/' ? '' : entryPath}`,
          adminUrl: adminPath ? `http://localhost:${httpPort}${adminPath}` : undefined,
          httpsPort,
          httpPort,
        });
      }
    }
  } catch {
    /* ignore */
  }
  res.json({ apps });
});

app.delete('/api/devices/:serial', (req, res) => {
  const ok = registry.remove(req.params.serial);
  if (!ok) {
    res.status(404).json({ error: 'device not found' });
    return;
  }
  cleanupDeviceState(req.params.serial);
  pushToDashboards({ type: 'SNAPSHOT', devices: registry.list() });
  res.json({ ok: true });
});

app.get(
  '/api/diagnostics',
  asyncRoute(async (_req, res) => {
    const adbStatus = await wirelessAdb.getStatus(false);
    const devices = registry.list();
    const wirelessByIp = new Map(adbStatus.wirelessDevices.map((w) => [w.ip, w]));
    const issues: Array<{ serial: string; alias: string; severity: 'error' | 'warn'; reason: string }> = [];

    let online = 0;
    let offline = 0;
    let sleeping = 0;
    let outdatedAgent = 0;
    let wirelessAdbConnected = 0;

    for (const d of devices) {
      if (d.status !== 'ONLINE') {
        offline++;
        issues.push({ serial: d.serial, alias: d.alias, severity: 'error', reason: '오프라인 (Wi-Fi 또는 전원 꺼짐)' });
        continue;
      }
      online++;
      if (d.screenOn === false) sleeping++;
      if (d.agentConnected && LATEST_AGENT_VERSION && d.agentVersion !== LATEST_AGENT_VERSION) {
        outdatedAgent++;
        issues.push({
          serial: d.serial,
          alias: d.alias,
          severity: 'warn',
          reason: `구버전 Agent (${d.agentVersion ? `v${d.agentVersion}` : '구버전'} → v${LATEST_AGENT_VERSION})`,
        });
      }
      const wAdb = d.ip && d.ip !== '0.0.0.0' ? wirelessByIp.get(d.ip) : undefined;
      if (wAdb?.state === 'device') {
        wirelessAdbConnected++;
      } else {
        issues.push({
          serial: d.serial,
          alias: d.alias,
          severity: 'warn',
          reason: '무선 ADB(5555) 미연결 — 화면 폴백/원격 Wi-Fi 가드 제한',
        });
      }
      if (d.wifiFreqMhz !== undefined && d.wifiFreqMhz > 0 && d.wifiFreqMhz < 3000) {
        issues.push({
          serial: d.serial,
          alias: d.alias,
          severity: 'warn',
          reason: '2.4GHz Wi-Fi 연결 — 5GHz 공유기 대역 권장',
        });
      }
      if (d.temperature >= 45) {
        issues.push({
          serial: d.serial,
          alias: d.alias,
          severity: 'warn',
          reason: `고온 (${d.temperature.toFixed(1)}°C)`,
        });
      }
      if (d.battery >= 0 && d.battery < 20 && !d.isCharging) {
        issues.push({
          serial: d.serial,
          alias: d.alias,
          severity: 'warn',
          reason: `배터리 부족 (${d.battery}%)`,
        });
      }
    }

    res.json({
      ok: true,
      serverVersion: SERVER_VERSION,
      serverCommit: SERVER_COMMIT || undefined,
      latestAgentVersion: LATEST_AGENT_VERSION,
      uptimeSec: Math.floor((Date.now() - SERVER_STARTED_AT) / 1000),
      ports: { ws: WS_PORT, http: HTTP_PORT, web: WEB_PORT, discovery: DISCOVERY_PORT },
      lanIps: listLanIps(),
      tools: adbStatus.tools,
      summary: {
        total: devices.length,
        online,
        offline,
        sleeping,
        outdatedAgent,
        wirelessAdbConnected,
        usbConnected: adbStatus.usbDevices.length,
      },
      issues,
      recentLogs: [...recentLogs].reverse(),
    });
  }),
);

app.post(
  '/api/diagnostics/heal-all',
  asyncRoute(async (_req, res) => {
    const onlineDevices = registry.list().filter((d) => d.status === 'ONLINE' && d.ip && d.ip !== '0.0.0.0');
    let policySynced = 0;
    let guardDeployed = 0;
    let failed = 0;

    for (let i = 0; i < onlineDevices.length; i += 4) {
      const batch = onlineDevices.slice(i, i + 4);
      await Promise.all(
        batch.map(async (d) => {
          try {
            await wirelessAdb.tryConnectIp(d.ip);
            const r = await syncOfflinePolicyAndGuard(d);
            if (r.policyOk) {
              policySynced++;
              lastPolicySyncBySerial.set(d.serial, Date.now());
            }
            if (r.guardDeployed) guardDeployed++;
          } catch {
            failed++;
          }
        }),
      );
    }

    res.json({
      ok: true,
      total: onlineDevices.length,
      policySynced,
      guardDeployed,
      failed,
      message:
        onlineDevices.length === 0
          ? '점검할 온라인 기기가 없습니다.'
          : `온라인 ${onlineDevices.length}대 점검 완료: 정책·팝업 정리 ${policySynced}대 · Wi-Fi 가드 신규 설치 ${guardDeployed}대${failed > 0 ? ` · 무선 ADB 미응답 ${failed}대` : ''}`,
    });
  }),
);

function parseWifiOptions(raw: unknown): WifiSyncOptions | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const ssid = typeof obj.ssid === 'string' ? obj.ssid.trim() : '';
  if (!ssid) return undefined;
  const password = typeof obj.password === 'string' ? obj.password : '';
  const sec = obj.security;
  const security: WifiSecurity = sec === 'open' || sec === 'wpa3' ? sec : 'wpa2';
  const lockWifi = obj.lockWifi === false ? false : true;
  return { ssid, password, security, lockWifi };
}

app.get(
  '/api/wifi/host',
  asyncRoute(async (_req, res) => {
    const info = await detectHostWifi();
    if (info.ok && info.ssid) {
      networkPresets.upsertWifiPreset({
        label: info.source === 'hotspot' ? `핫스팟 (${info.ssid})` : info.ssid,
        ssid: info.ssid,
        password: info.password ?? '',
        security: info.security ?? 'wpa2',
        isHotspot: info.source === 'hotspot',
      });
    }
    res.json(info);
  }),
);

app.post(
  '/api/wifi/sync',
  asyncRoute(async (req, res) => {
    const wifi = parseWifiOptions(req.body?.wifi ?? req.body);
    if (!wifi) {
      res.status(400).json({ ok: false, message: 'Wi-Fi 이름(SSID)이 필요합니다.' });
      return;
    }
    networkPresets.upsertWifiPreset(wifi);
    const serial = typeof req.body?.serial === 'string' ? req.body.serial : undefined;
    const jobId = typeof req.body?.jobId === 'string' && req.body.jobId.trim() ? req.body.jobId.trim() : randomUUID();
    log(`[api] sync USB Quest Wi-Fi → '${wifi.ssid}' (serial=${serial ?? 'auto'})`);
    const releaseUsb = wirelessAdb.pauseUsb(serial);
    try {
      const result = await connectUsbDeviceWifi(wifi, serial, (ev) => {
        pushToDashboards({
          type: 'PROVISION_PROGRESS',
          progress: { ...ev, jobId, timestamp: Date.now() },
        });
      });
      res.status(result.ok ? 200 : 400).json(result);
    } finally {
      releaseUsb();
    }
  }),
);

// ═══════════════════════════════════════════ 망(Wi-Fi/핫스팟) · 관제 PC 프리셋 API

app.get('/api/presets', (_req, res) => {
  res.json(networkPresets.snapshot(WS_PORT));
});

app.post('/api/presets/wifi', (req, res) => {
  const wifi = parseWifiOptions(req.body);
  if (!wifi) {
    res.status(400).json({ ok: false, message: 'Wi-Fi 이름(SSID)을 입력해 주세요.' });
    return;
  }
  const saved = networkPresets.upsertWifiPreset({
    id: typeof req.body?.id === 'string' ? req.body.id : undefined,
    label: typeof req.body?.label === 'string' ? req.body.label : undefined,
    ...wifi,
    isHotspot: typeof req.body?.isHotspot === 'boolean' ? req.body.isHotspot : undefined,
  });
  res.json({ ok: true, preset: saved, snapshot: networkPresets.snapshot(WS_PORT) });
});

app.delete('/api/presets/wifi/:id', (req, res) => {
  const ok = networkPresets.deleteWifiPreset(req.params.id);
  res.status(ok ? 200 : 404).json({ ok, snapshot: networkPresets.snapshot(WS_PORT) });
});

app.post(
  '/api/presets/wifi/apply',
  asyncRoute(async (req, res) => {
    const mode = req.body?.mode === 'connect_now' ? 'connect_now' : 'save_only';
    const selectedSerials = Array.isArray(req.body?.targets)
      ? (req.body.targets as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
      : undefined;

    const snap = networkPresets.snapshot(WS_PORT);
    const wifiList: WifiSyncOptions[] = [];

    if (Array.isArray(req.body?.presetIds) && req.body.presetIds.length > 0) {
      for (const id of req.body.presetIds as unknown[]) {
        if (typeof id !== 'string') continue;
        const found = snap.wifiPresets.find((w) => w.id === id);
        if (found) wifiList.push({ ssid: found.ssid, password: found.password, security: found.security });
      }
    } else if (req.body?.wifi) {
      const direct = parseWifiOptions(req.body.wifi);
      if (direct) {
        networkPresets.upsertWifiPreset({
          label: typeof req.body.wifi.label === 'string' ? req.body.wifi.label : undefined,
          ...direct,
        });
        wifiList.push(direct);
      }
    } else if (mode === 'save_only') {
      for (const w of snap.wifiPresets) {
        wifiList.push({ ssid: w.ssid, password: w.password, security: w.security });
      }
    }

    const releaseUsb = wirelessAdb.pauseUsb();
    try {
      const summary = await applyWifiBatch({
        wifiList,
        mode,
        devices: registry.list(),
        selectedSerials,
        serverHistoryUrls: snap.allKnownServerUrls,
        lockWifi: req.body?.lockWifi !== false,
        log,
      });
      res.status(summary.succeeded > 0 ? 200 : 400).json(summary);
    } finally {
      releaseUsb();
    }
  }),
);

app.post('/api/presets/pc', (req, res) => {
  const urls = Array.isArray(req.body?.urls)
    ? (req.body.urls as unknown[]).filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    : typeof req.body?.url === 'string'
      ? [req.body.url]
      : [];
  const saved = networkPresets.upsertPcPreset({
    id: typeof req.body?.id === 'string' ? req.body.id : undefined,
    label: typeof req.body?.label === 'string' ? req.body.label : undefined,
    hostName: typeof req.body?.hostName === 'string' ? req.body.hostName : undefined,
    urls,
  });
  if (!saved) {
    res.status(400).json({ ok: false, message: '관제 PC 주소(예: 192.168.0.10 또는 ws://192.168.0.10:8080)를 입력해 주세요.' });
    return;
  }
  res.json({ ok: true, preset: saved, snapshot: networkPresets.snapshot(WS_PORT) });
});

app.delete('/api/presets/pc/:id', (req, res) => {
  const ok = networkPresets.deletePcPreset(req.params.id);
  res.status(ok ? 200 : 400).json({ ok, snapshot: networkPresets.snapshot(WS_PORT) });
});

app.post(
  '/api/presets/pc/sync',
  asyncRoute(async (req, res) => {
    const target =
      Array.isArray(req.body?.targets) && req.body.targets.length > 0
        ? (req.body.targets as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
        : 'ALL';
    const serverUrl = typeof req.body?.serverUrl === 'string' && req.body.serverUrl.trim() ? req.body.serverUrl.trim() : undefined;
    const reconnect = req.body?.reconnect === true;
    const serverHistory = networkPresets.getAllKnownServerUrls(WS_PORT);

    const results = await router.dispatch({
      target,
      action: 'CONFIGURE_SERVER',
      params: { serverUrl, serverHistory, reconnect },
    });
    const succeeded = results.filter((r) => r.success).length;
    res.json({
      ok: succeeded > 0,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      results,
      message: serverUrl
        ? `관제 PC 전환/지정 (${succeeded}/${results.length}대 적용)`
        : `관제 PC 목록(${serverHistory.length}개 주소) 기기 동기화 (${succeeded}/${results.length}대 적용)`,
    });
  }),
);

app.get('/api/presets/export', (_req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="xr-fleet-presets.json"');
  res.json(networkPresets.exportBundle(WS_PORT));
});

app.post('/api/presets/import', (req, res) => {
  const counts = networkPresets.importBundle(req.body);
  res.json({
    ok: true,
    ...counts,
    snapshot: networkPresets.snapshot(WS_PORT),
    message: `Wi-Fi 프리셋 ${counts.wifiAdded}개 · 관제 PC ${counts.pcAdded}개를 가져왔습니다.`,
  });
});

/**
 * POST /api/provision  { alias?: string, serial?: string, wifi?: { ssid, password?, security? } }
 * USB로 연결된 Quest 1대에 (선택) Wi-Fi 동기화 · Agent 설치 · 권한 부여 · 서버 주소/별칭 등록을 수행한다.
 */
app.post(
  '/api/provision',
  asyncRoute(async (req, res) => {
    const alias = typeof req.body?.alias === 'string' ? req.body.alias : undefined;
    const serial = typeof req.body?.serial === 'string' ? req.body.serial : undefined;
    const jobId = typeof req.body?.jobId === 'string' && req.body.jobId.trim() ? req.body.jobId.trim() : randomUUID();
    const wifi = parseWifiOptions(req.body?.wifi);
    if (wifi) {
      networkPresets.upsertWifiPreset(wifi);
    }
    log(
      `[api] provision USB Quest (serial=${serial ?? 'auto'}, alias=${alias ?? 'auto'}, wifi=${wifi?.ssid ?? 'keep'})`,
    );
    const releaseUsb = wirelessAdb.pauseUsb(serial);
    try {
      const result = await provisionUsbQuest(
        WS_PORT,
        alias,
        (s) => registry.get(s)?.agentConnected === true,
        profiles,
        serial,
        wifi,
        (ev) => {
          pushToDashboards({
            type: 'PROVISION_PROGRESS',
            progress: { ...ev, jobId, timestamp: Date.now() },
          });
        },
      );
      if (result.ok && result.serial) {
        wirelessAdb.markAutoDone(result.serial);
      }
      res.status(result.ok ? 200 : 400).json(result);
    } finally {
      releaseUsb();
    }
  }),
);

/**
 * POST /api/apk/install?filename=app.apk&targets=S1,S2&reinstall=1&wifiConcurrency=3
 * 대용량 .apk 바이너리를 디스크 임시 파일로 스트리밍 수신 후 USB(우선) + 무선 ADB로 병렬 일괄 설치한다.
 */
app.post(
  '/api/apk/install',
  asyncRoute(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const rawName = typeof req.query.filename === 'string' ? req.query.filename : 'upload.apk';
    const cleanBase = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeName = cleanBase.toLowerCase().endsWith('.apk') ? cleanBase : `${cleanBase}.apk`;
    const tmpApk = path.join(os.tmpdir(), `questmdm-${randomUUID()}-${safeName}`);

    const targetsRaw = typeof req.query.targets === 'string' ? req.query.targets.trim() : '';
    const selectedSerials = targetsRaw
      ? targetsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const reinstallOnConflict = req.query.reinstall !== '0';
    const wifiConcurrency = Math.max(1, Math.min(8, Number(req.query.wifiConcurrency ?? 3) || 3));
    const jobId = typeof req.query.jobId === 'string' && req.query.jobId.trim() ? req.query.jobId.trim() : randomUUID();

    const releaseUsb = wirelessAdb.pauseUsb();
    try {
      await pipeline(req, fs.createWriteStream(tmpApk));
      const stat = fs.statSync(tmpApk);
      if (stat.size < 1024) {
        res.status(400).json({ ok: false, message: '업로드된 APK 파일이 비어 있거나 유효하지 않습니다.' });
        return;
      }
      log(
        `[api] batch APK install '${safeName}' (${(stat.size / (1024 * 1024)).toFixed(1)} MB, targets=${
          selectedSerials ? selectedSerials.length : 'ALL'
        })`,
      );
      const summary = await installApkBatch({
        apkPath: tmpApk,
        devices: registry.list(),
        selectedSerials,
        reinstallOnConflict,
        wifiConcurrency,
        jobId,
        label: safeName,
        onProgress: (progress) => pushToDashboards({ type: 'APK_PROGRESS', progress }),
        wsPort: WS_PORT,
        log,
      });
      res.status(summary.succeeded > 0 ? 200 : 400).json(summary);
    } finally {
      releaseUsb();
      try {
        fs.rmSync(tmpApk, { force: true });
      } catch {
        /* ignore */
      }
    }
  }),
);

/**
 * POST /api/apk/install-path  { apkPath: string, targets?: string[], reinstallOnConflict?: boolean, wifiConcurrency?: number }
 * 관제 서버 PC 로컬 디스크의 .apk 경로를 직접 지정해 일괄 설치한다.
 */
app.post(
  '/api/apk/install-path',
  asyncRoute(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const apkPath = typeof req.body?.apkPath === 'string' ? req.body.apkPath.trim().replace(/^"+|"+$/g, '') : '';
    if (!apkPath || !apkPath.toLowerCase().endsWith('.apk') || !fs.existsSync(apkPath)) {
      res.status(400).json({ ok: false, message: '유효한 로컬 .apk 파일 경로를 입력해 주세요.' });
      return;
    }
    const selectedSerials = Array.isArray(req.body?.targets)
      ? (req.body.targets as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
      : undefined;
    const reinstallOnConflict = req.body?.reinstallOnConflict !== false;
    const wifiConcurrency = Math.max(1, Math.min(8, Number(req.body?.wifiConcurrency ?? 3) || 3));
    const jobId = typeof req.body?.jobId === 'string' && req.body.jobId.trim() ? req.body.jobId.trim() : randomUUID();

    log(`[api] batch APK install from path '${apkPath}' (targets=${selectedSerials ? selectedSerials.length : 'ALL'})`);
    const releaseUsb = wirelessAdb.pauseUsb();
    try {
      const summary = await installApkBatch({
        apkPath,
        devices: registry.list(),
        selectedSerials,
        reinstallOnConflict,
        wifiConcurrency,
        jobId,
        label: path.basename(apkPath),
        onProgress: (progress) => pushToDashboards({ type: 'APK_PROGRESS', progress }),
        wsPort: WS_PORT,
        log,
      });
      res.status(summary.succeeded > 0 ? 200 : 400).json(summary);
    } finally {
      releaseUsb();
    }
  }),
);

/**
 * POST /api/apk/install-agent  { targets?: string[] }
 * USB + 무선 ADB 전체(또는 선택) 기기에 최신 Quest Agent APK를 일괄 업데이트한다.
 */
app.post(
  '/api/apk/install-agent',
  asyncRoute(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const agentApk = resolveBundledAgentApk();
    if (!agentApk) {
      res.status(404).json({ ok: false, message: '관제 서버에서 prebuilt/quest-agent-debug.apk 를 찾을 수 없습니다.' });
      return;
    }
    const selectedSerials = Array.isArray(req.body?.targets)
      ? (req.body.targets as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
      : undefined;
    const jobId = typeof req.body?.jobId === 'string' && req.body.jobId.trim() ? req.body.jobId.trim() : randomUUID();

    log(`[api] batch Agent APK update (v${LATEST_AGENT_VERSION}, targets=${selectedSerials ? selectedSerials.length : 'ALL'})`);
    const releaseUsb = wirelessAdb.pauseUsb();
    try {
      const summary = await installApkBatch({
        apkPath: agentApk,
        devices: registry.list(),
        selectedSerials,
        reinstallOnConflict: true,
        isAgentUpdate: true,
        jobId,
        label: `Quest Agent v${LATEST_AGENT_VERSION} 원격 업데이트`,
        onProgress: (progress) => pushToDashboards({ type: 'APK_PROGRESS', progress }),
        wsPort: WS_PORT,
        log,
      });
      res.status(summary.succeeded > 0 ? 200 : 400).json(summary);
    } finally {
      releaseUsb();
    }
  }),
);

app.get(
  '/api/adb/status',
  asyncRoute(async (req, res) => {
    res.json(await wirelessAdb.getStatus(req.query.force === '1'));
  }),
);

app.post(
  '/api/adb/connect',
  asyncRoute(async (req, res) => {
    const serial = typeof req.body?.serial === 'string' ? req.body.serial : undefined;
    const result = await wirelessAdb.connectUsbWireless(serial);
    res.status(result.ok ? 200 : 400).json(result);
  }),
);

app.post(
  '/api/adb/disconnect',
  asyncRoute(async (req, res) => {
    const target = typeof req.body?.target === 'string' ? req.body.target : '';
    if (!target) {
      res.status(400).json({ ok: false, message: 'target required' });
      return;
    }
    res.json(await wirelessAdb.disconnectWireless(target));
  }),
);

app.post(
  '/api/adb/restart',
  asyncRoute(async (_req, res) => {
    const release = wirelessAdb.pauseUsb();
    try {
      const status = await wirelessAdb.restartServer();
      adb.resetConnections();
      res.json({ ok: true, status });
    } finally {
      release();
    }
  }),
);

app.post('/api/adb/preview/start', (req, res) => {
  const target = typeof req.body?.target === 'string' ? req.body.target : '';
  const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
  if (!target) {
    res.status(400).json({ ok: false, message: 'target required' });
    return;
  }
  const result = wirelessAdb.startPreview(target, title);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/adb/preview/stop', (req, res) => {
  const target = typeof req.body?.target === 'string' ? req.body.target : '';
  if (!target) {
    res.status(400).json({ ok: false, message: 'target required' });
    return;
  }
  res.json(wirelessAdb.stopPreview(target));
});

/**
 * POST /api/commands  { target, action, params? }
 * 모든 대상 기기의 처리(Agent → 필요 시 ADB 폴백)가 끝나면 기기별 결과 배열을 반환한다.
 */
app.post(
  '/api/commands',
  asyncRoute(async (req, res) => {
    if (!isCommandRequest(req.body)) {
      res.status(400).json({ error: 'invalid command request' });
      return;
    }
    const body = req.body;
    const targets = registry.resolveTargets(body.target);
    if (body.action === 'SET_MIRROR') {
      if (body.target === 'ALL') {
        pausedMirrorSerials.clear();
        if (body.params?.enabled === true) {
          desiredGridMirror = { enabled: true, params: { ...body.params, stereo: false }, enabledAt: Date.now() };
          inspectActiveSerial = null;
          mirrorRetryState.clear();
        } else if (body.params?.enabled === false) {
          desiredGridMirror = null;
          inspectActiveSerial = null;
          mirrorRetryState.clear();
        }
        if (targets.length === 0) {
          res.json({ results: [] });
          return;
        }
      } else if (typeof body.target === 'string') {
        mirrorRetryState.delete(body.target);
        if (body.params?.enabled === false) {
          pausedMirrorSerials.add(body.target);
        } else if (body.params?.enabled === true) {
          pausedMirrorSerials.delete(body.target);
        }
        if (body.params?.enabled === true && (body.params?.width ?? 0) >= 960) {
          inspectActiveSerial = body.target;
        } else if (body.params?.enabled === false && inspectActiveSerial === body.target) {
          inspectActiveSerial = null;
        }
      }
    }
    if (targets.length === 0) {
      res.status(404).json({ error: 'no matching devices', results: [] });
      return;
    }
    log(`[api] ${body.action} → ${targets.length} device(s) ${JSON.stringify(body.params ?? {})}`);
    if (body.action === 'SET_MIRROR' && body.params?.enabled === true) {
      for (const d of targets) {
        if (d.status !== 'ONLINE') continue;
        if (d.screenOn === false) {
          setMirrorStatus({ serial: d.serial, stage: 'sleeping', detail: '슬립(화면 꺼짐) — 깨우면 자동 수신' });
        } else {
          setMirrorStatus({ serial: d.serial, stage: 'requesting_agent', detail: 'Agent 화면 캡처 요청 중…' });
        }
      }
    }
    if (body.action === 'SET_MIRROR' && body.params?.enabled === false) {
      adbMirror.syncDevices(targets, false);
      if (body.target === 'ALL') {
        const cleared = targets.map((d) => ({
          serial: d.serial,
          stage: 'idle' as const,
          detail: '모니터링 꺼짐',
          updatedAt: Date.now(),
        }));
        mirrorStatusBySerial.clear();
        if (cleared.length > 0) {
          pushToDashboards({ type: 'MIRROR_STATUS', statuses: cleared });
        }
      } else {
        for (const d of targets) {
          setMirrorStatus({ serial: d.serial, stage: 'idle', detail: '모니터링 꺼짐' });
        }
      }
    }
    if (body.action === 'SET_GUARDIAN' && body.target === 'ALL') {
      autoDisableGuardian = body.params?.enabled === false;
    }
    if (body.action === 'SET_KEEP_AWAKE' && body.target === 'ALL') {
      autoKeepAwake = body.params?.enabled !== false;
    }
    const results = await router.dispatch(body);
    if (body.action === 'SHUTDOWN_DEVICE' || body.action === 'REBOOT_DEVICE') {
      for (const r of results) {
        if (!r.success) continue;
        registry.markOffline(r.serial);
        adbMirror.stop(r.serial);
      }
    }
    // Quest 3 / 3S 의 하드웨어 근접 센서·자동 절전(automation_disable)도 무선 ADB 가 열려 있을 때 보조로 동기화
    if (body.action === 'WAKE_UP' || body.action === 'SET_KEEP_AWAKE') {
      const shell =
        body.action === 'SET_KEEP_AWAKE' && body.params?.enabled === false
          ? QUEST_KEEP_AWAKE_OFF_SHELL
          : QUEST_WAKE_SHELL;
      for (const d of targets) {
        if (d.deviceType === 'QUEST' && d.ip && d.ip !== '0.0.0.0') {
          void adb.run({ serial: d.serial, ip: d.ip }, shell).catch(() => {});
        }
      }
    }
    // WebXR 일괄 실행 시: 무선 ADB 가 연결된 기기는 근접센서 깨우기 + KEYCODE_SPACE(62) 자동 입력으로
    // 브라우저 User Activation 을 만족시켜 컨트롤러 조작 없이도 곧바로 360° VR 몰입 모드로 진입시킨다.
    if (body.action === 'OPEN_URL') {
      const agentRouted = new Set(results.filter((r) => r.route === 'AGENT' && r.success).map((r) => r.serial));
      const autoVrShell =
        'am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null 2>&1; input keyevent KEYCODE_WAKEUP; (sleep 2.2; input keyevent 62; sleep 2.0; input keyevent 62) >/dev/null 2>&1 &';
      for (const d of targets) {
        if (agentRouted.has(d.serial) && d.deviceType === 'QUEST' && d.ip && d.ip !== '0.0.0.0') {
          void adb.run({ serial: d.serial, ip: d.ip }, autoVrShell).catch(() => {});
        }
      }
    }
    if (body.action === 'SET_MIRROR' && body.params?.enabled === true) {
      const succeeded = new Set(results.filter((r) => r.route === 'AGENT' && r.success).map((r) => r.serial));
      for (const s of succeeded) {
        adbMirror.stop(s, true);
        const cur = mirrorStatusBySerial.get(s);
        if (!cur || cur.stage !== 'streaming') {
          setMirrorStatus({ serial: s, stage: 'requesting_agent', detail: 'Agent 첫 프레임 수신 대기 중…' });
        }
      }
      const fallback = targets.filter(
        (d) => !succeeded.has(d.serial) && profiles.get(d.deviceType).capabilities.mirror,
      );
      if (fallback.length > 0) {
        adbMirror.syncDevices(fallback, true, {
          fps: body.params?.fps,
          width: body.params?.width,
          height: body.params?.height,
          quality: body.params?.quality,
          stereo: body.params?.stereo,
        });
      }
    }
    if (results.length > 0) {
      pushToDashboards({ type: 'COMMAND_RESULT', action: body.action, results });
    }
    const failed = results.filter((r) => !r.success).length;
    log(`[api] ${body.action} done: ${results.length - failed} ok, ${failed} failed`);
    res.json({ results });
  }),
);

// 프로덕션 대시보드 정적 번들 통합 서빙 (별도 vite 프로세스 없이 단일 서버로 구동 가능)
const dashboardDist = path.resolve(__dirname, '../../admin-dashboard/dist');
const hasDashboardDist = fs.existsSync(path.join(dashboardDist, 'index.html'));
if (hasDashboardDist) {
  app.use(express.static(dashboardDist));
}

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const msg = err instanceof Error ? err.message : String(err);
  log(`[api-error] ${msg}`);
  if (!res.headersSent) {
    res.status(500).json({ ok: false, error: msg, message: msg });
  }
});

const server = http.createServer(app);
server.on('error', (err: NodeJS.ErrnoException) => {
  log(`[http] :${HTTP_PORT} server error: ${err.message}`);
});
server.listen(HTTP_PORT, () => log(`HTTP API  :${HTTP_PORT}${hasDashboardDist ? ' (+ static dashboard)' : ''}`));

let webServer: http.Server | null = null;
if (hasDashboardDist && WEB_PORT > 0 && WEB_PORT !== HTTP_PORT) {
  webServer = http.createServer(app);
  webServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      log(`Web UI    :${WEB_PORT} already in use (external dev server active)`);
    } else {
      log(`Web UI    :${WEB_PORT} error: ${err.message}`);
    }
    webServer = null;
  });
  webServer.listen(WEB_PORT, () => log(`Web UI    :${WEB_PORT} (unified static)`));
}

wsHttpServer.listen(WS_PORT, () => log(`WebSocket :${WS_PORT} (agents + /questmdm-ping) / :${WS_PORT}/dashboard`));

// 로컬 서브넷 UDP 서버 자동 탐색 응답기 (평시 트래픽 0B, 기기 재연결 3회 실패 시에만 1회 응답)
let discoverySocket: dgram.Socket | null = null;
if (DISCOVERY_PORT > 0) {
  try {
    const udp = dgram.createSocket('udp4');
    udp.on('error', (err) => {
      log(`[discovery] UDP :${DISCOVERY_PORT} disabled (${err.message})`);
      try {
        udp.close();
      } catch {
        /* ignore */
      }
      discoverySocket = null;
    });
    udp.on('message', (msg, rinfo) => {
      if (msg.toString('utf8').trim() !== 'QUESTMDM_DISCOVER_V1') return;
      const serverIp = pickMatchingLanIp(rinfo.address);
      if (!serverIp) return;
      const reply = Buffer.from(`QUESTMDM_HERE ws://${serverIp}:${WS_PORT}`, 'utf8');
      udp.send(reply, rinfo.port, rinfo.address, () => undefined);
    });
    udp.bind(DISCOVERY_PORT, () => {
      log(`Discovery :${DISCOVERY_PORT}/udp`);
    });
    udp.unref();
    discoverySocket = udp;
  } catch {
    discoverySocket = null;
  }
}

function shutdown(): void {
  log('shutting down');
  wirelessAdb.stopAutoWireless();
  wirelessAdb.stopAllPreviews();
  adbMirror.stopAll();
  registry.stop();
  try {
    discoverySocket?.close();
  } catch {
    /* ignore */
  }
  wss.close();
  wsHttpServer.close();
  webServer?.close();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
