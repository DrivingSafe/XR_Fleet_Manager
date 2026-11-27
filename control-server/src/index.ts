import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { AdbBackupExecutor } from './adb/AdbBackupExecutor';
import { AdbMirrorManager } from './adb/AdbMirrorManager';
import { provisionUsbQuest } from './adb/UsbProvisioner';
import { WirelessAdbManager } from './adb/WirelessAdbManager';
import { CommandRouter } from './core/CommandRouter';
import { DeviceRegistry } from './core/DeviceRegistry';
import { DeviceProfileRegistry } from './devices/profiles';
import { isCommandRequest, parseAgentMessage, type DashboardMessage } from './types/protocol';

const WS_PORT = Number(process.env.WS_PORT ?? 8080);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 3000);
const ADB_DEVICE_PORT = Number(process.env.ADB_DEVICE_PORT ?? 5555);
const ADB_SERVER_HOST = process.env.ADB_SERVER_HOST ?? '127.0.0.1';
const ADB_SERVER_PORT = Number(process.env.ADB_SERVER_PORT ?? 5037);

const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${msg}`);

const profiles = new DeviceProfileRegistry(path.resolve(__dirname, '../data/device-profiles.json'), log);
const registry = new DeviceRegistry(undefined, path.resolve(__dirname, '../data/devices.json'), profiles);
const adb = new AdbBackupExecutor({
  adbServerHost: ADB_SERVER_HOST,
  adbServerPort: ADB_SERVER_PORT,
  devicePort: ADB_DEVICE_PORT,
});
const router = new CommandRouter(registry, adb, { log }, profiles);
const wirelessAdb = new WirelessAdbManager(log);
wirelessAdb.startAutoWireless();
const BINARY_FRAME_MAGIC = 0x01;
const BINARY_HEADER_FIXED_BYTES = 15; // magic(1) + mime(1) + serialLen(1) + width(2) + height(2) + timestamp(8)

function encodeBinaryFrame(
  serial: string,
  timestamp: number,
  width: number,
  height: number,
  mimeType: 'image/jpeg' | 'image/png',
  payload: Buffer,
): Buffer {
  const serialBuf = Buffer.from(serial, 'utf8');
  const serialLen = Math.min(255, serialBuf.length);
  const out = Buffer.allocUnsafe(BINARY_HEADER_FIXED_BYTES + serialLen + payload.length);
  out[0] = BINARY_FRAME_MAGIC;
  out[1] = mimeType === 'image/png' ? 1 : 0;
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

const adbMirror = new AdbMirrorManager(
  adb,
  (f) => {
    if (dashboards.size === 0) return;
    pushBinaryFrameToDashboards(
      encodeBinaryFrame(f.serial, f.timestamp, f.width, f.height, f.mimeType, f.data),
    );
  },
  log,
);
registry.start();

// ═══════════════════════════════════════════ WebSocket :8080
//   /dashboard  → 관리자 대시보드 (서버→클라이언트 푸시)
//   그 외 경로   → Quest Agent

const wss = new WebSocketServer({ port: WS_PORT });
const dashboards = new Set<WebSocket>();
const alive = new WeakMap<WebSocket, boolean>();

const FRAME_BACKPRESSURE_BYTES = 256 * 1024;

function pushToDashboards(msg: DashboardMessage): void {
  const text = JSON.stringify(msg);
  for (const ws of dashboards) {
    if (ws.readyState === WebSocket.OPEN) ws.send(text);
  }
}

function pushBinaryFrameToDashboards(packet: Buffer): void {
  for (const ws of dashboards) {
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < FRAME_BACKPRESSURE_BYTES) {
      ws.send(packet, { binary: true });
    }
  }
}

registry.onUpdate((device) => {
  adbMirror.onDeviceUpdate(device);
  pushToDashboards({ type: 'DEVICE_UPDATE', device });
});

let dashboardStopTimer: NodeJS.Timeout | null = null;

wss.on('connection', (ws, req) => {
  const isDashboard = (req.url ?? '').startsWith('/dashboard');
  alive.set(ws, true);
  ws.on('pong', () => alive.set(ws, true));

  if (isDashboard) {
    if (dashboardStopTimer) {
      clearTimeout(dashboardStopTimer);
      dashboardStopTimer = null;
    }
    dashboards.add(ws);
    log(`[ws] dashboard connected (${dashboards.size})`);
    ws.send(JSON.stringify({ type: 'SNAPSHOT', devices: registry.list() } satisfies DashboardMessage));
    const onDashboardGone = () => {
      if (!dashboards.delete(ws)) return;
      if (dashboards.size === 0 && !dashboardStopTimer) {
        // 새로고침(F5) 등 일시적 재접속 동안은 미러링을 끊지 않고 3.5초 유예한다
        dashboardStopTimer = setTimeout(() => {
          dashboardStopTimer = null;
          if (dashboards.size > 0) return;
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
    if (isBinary) {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const serial = parseBinaryFrameSerial(buf);
      if (!serial) return;
      adbMirror.stop(serial);
      if (dashboards.size > 0) {
        pushBinaryFrameToDashboards(buf);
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
      adbMirror.stop(msg.serial);
      if (dashboards.size > 0) {
        const jpeg = Buffer.from(msg.data, 'base64');
        pushBinaryFrameToDashboards(
          encodeBinaryFrame(msg.serial, msg.timestamp, msg.width, msg.height, 'image/jpeg', jpeg),
        );
      }
    } else {
      log(`[ws] ACK ${msg.serial} ${msg.action} ${msg.status}: ${msg.message}`);
      router.handleAck(msg);
    }
  });
  ws.on('close', () => registry.detachSocket(ws));
  ws.on('error', () => registry.detachSocket(ws));
});

// 반개방(half-open) 소켓 정리: 10초마다 ping, 직전 ping 에 pong 이 없으면 terminate
setInterval(() => {
  for (const ws of wss.clients) {
    if (alive.get(ws) === false) {
      ws.terminate();
      continue;
    }
    alive.set(ws, false);
    ws.ping();
  }
}, 10_000).unref();

// ═══════════════════════════════════════════ HTTP API :3000

const app = express();
app.use(cors());
app.use(express.json({ limit: '32kb' }));

function readLatestAgentVersion(): string {
  try {
    const gradle = fs.readFileSync(path.resolve(__dirname, '../../quest-agent/app/build.gradle.kts'), 'utf8');
    const m = gradle.match(/versionName\s*=\s*"([^"]+)"/);
    if (m?.[1]) return m[1];
  } catch {
    /* ignore */
  }
  return '1.1.0';
}

const LATEST_AGENT_VERSION = readLatestAgentVersion();

app.get('/api/health', (_req, res) => {
  const devices = registry.list();
  res.json({
    ok: true,
    devices: devices.length,
    online: devices.filter((d) => d.status === 'ONLINE').length,
    dashboards: dashboards.size,
    latestAgentVersion: LATEST_AGENT_VERSION,
  });
});

app.get('/api/devices', (_req, res) => {
  res.json({ devices: registry.list() });
});

app.get('/api/device-profiles', (_req, res) => {
  res.json({ profiles: profiles.list() });
});

app.delete('/api/devices/:serial', (req, res) => {
  const ok = registry.remove(req.params.serial);
  if (!ok) {
    res.status(404).json({ error: 'device not found' });
    return;
  }
  pushToDashboards({ type: 'SNAPSHOT', devices: registry.list() });
  res.json({ ok: true });
});

/**
 * POST /api/provision  { alias?: string }
 * USB로 연결된 Quest 1대에 Agent 설치 · 권한 부여 · 서버 주소/별칭 등록을 수행한다.
 */
app.post('/api/provision', async (req, res) => {
  const alias = typeof req.body?.alias === 'string' ? req.body.alias : undefined;
  const serial = typeof req.body?.serial === 'string' ? req.body.serial : undefined;
  log(`[api] provision USB Quest (serial=${serial ?? 'auto'}, alias=${alias ?? 'auto'})`);
  const result = await provisionUsbQuest(
    WS_PORT,
    alias,
    (s) => registry.get(s)?.agentConnected === true,
    profiles,
    serial,
  );
  res.status(result.ok ? 200 : 400).json(result);
});

app.get('/api/adb/status', async (_req, res) => {
  res.json(await wirelessAdb.getStatus());
});

app.post('/api/adb/connect', async (req, res) => {
  const serial = typeof req.body?.serial === 'string' ? req.body.serial : undefined;
  const result = await wirelessAdb.connectUsbWireless(serial);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/adb/disconnect', async (req, res) => {
  const target = typeof req.body?.target === 'string' ? req.body.target : '';
  if (!target) {
    res.status(400).json({ ok: false, message: 'target required' });
    return;
  }
  res.json(await wirelessAdb.disconnectWireless(target));
});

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
app.post('/api/commands', async (req, res) => {
  if (!isCommandRequest(req.body)) {
    res.status(400).json({ error: 'invalid command request' });
    return;
  }
  const body = req.body;
  const targets = registry.resolveTargets(body.target);
  if (targets.length === 0) {
    res.status(404).json({ error: 'no matching devices', results: [] });
    return;
  }
  log(`[api] ${body.action} → ${targets.length} device(s) ${JSON.stringify(body.params ?? {})}`);
  if (body.action === 'SET_MIRROR' && body.params?.enabled === false) {
    adbMirror.syncDevices(targets, false);
  }
  const results = await router.dispatch(body);
  // Quest 3 의 하드웨어 근접 센서도 무선 ADB 가 열려 있을 때 보조로 동기화 (실패해도 명령 결과에는 영향 없음)
  if (body.action === 'WAKE_UP' || body.action === 'SET_KEEP_AWAKE') {
    const shell =
      body.action === 'SET_KEEP_AWAKE' && body.params?.enabled === false
        ? 'am broadcast -a com.oculus.vrpowermanager.prox_open >/dev/null 2>&1; settings put global stay_on_while_plugged_in 0; settings put system screen_off_timeout 180000'
        : 'am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null 2>&1; settings put global stay_on_while_plugged_in 7; settings put system screen_off_timeout 86400000';
    for (const d of targets) {
      if (d.deviceType === 'QUEST' && d.ip && d.ip !== '0.0.0.0') {
        void adb.run({ serial: d.serial, ip: d.ip }, shell).catch(() => {});
      }
    }
  }
  if (body.action === 'SET_MIRROR' && body.params?.enabled === true) {
    const succeeded = new Set(results.filter((r) => r.route === 'AGENT' && r.success).map((r) => r.serial));
    for (const s of succeeded) adbMirror.stop(s);
    const fallback = targets.filter(
      (d) => !succeeded.has(d.serial) && profiles.get(d.deviceType).capabilities.mirror,
    );
    if (fallback.length > 0) {
      adbMirror.syncDevices(fallback, true, {
        fps: body.params?.fps,
        width: body.params?.width,
        height: body.params?.height,
        quality: body.params?.quality,
      });
    }
  }
  pushToDashboards({ type: 'COMMAND_RESULT', action: body.action, results });
  const failed = results.filter((r) => !r.success).length;
  log(`[api] ${body.action} done: ${results.length - failed} ok, ${failed} failed`);
  res.json({ results });
});

const server = http.createServer(app);
server.listen(HTTP_PORT, () => log(`HTTP API  :${HTTP_PORT}`));
wss.on('listening', () => log(`WebSocket :${WS_PORT} (agents) / :${WS_PORT}/dashboard`));

function shutdown(): void {
  log('shutting down');
  wirelessAdb.stopAutoWireless();
  wirelessAdb.stopAllPreviews();
  adbMirror.stopAll();
  registry.stop();
  wss.close();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
