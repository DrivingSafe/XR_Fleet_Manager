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
import { detectHostWifi, type WifiSecurity } from './adb/HostWifi';
import { connectUsbDeviceWifi, pickMatchingLanIp, provisionUsbQuest, type WifiSyncOptions } from './adb/UsbProvisioner';
import { WirelessAdbManager } from './adb/WirelessAdbManager';
import { CommandRouter } from './core/CommandRouter';
import { DeviceRegistry } from './core/DeviceRegistry';
import { DeviceProfileRegistry } from './devices/profiles';
import { isCommandRequest, parseAgentMessage, type DashboardMessage } from './types/protocol';

const WS_PORT = Number(process.env.WS_PORT ?? 8080);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 3000);
const WEB_PORT = Number(process.env.WEB_PORT ?? 5173);
const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT ?? 29001);
const ADB_DEVICE_PORT = Number(process.env.ADB_DEVICE_PORT ?? 5555);
const ADB_SERVER_HOST = process.env.ADB_SERVER_HOST ?? '127.0.0.1';
const ADB_SERVER_PORT = Number(process.env.ADB_SERVER_PORT ?? 5037);

const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${msg}`);

process.on('uncaughtException', (err) => {
  log(`[fatal-guard] uncaughtException (kept alive): ${err?.stack ?? err}`);
});
process.on('unhandledRejection', (reason) => {
  log(`[fatal-guard] unhandledRejection (kept alive): ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
});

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

const adbMirror = new AdbMirrorManager(
  adb,
  (f) => {
    if (dashboards.size === 0) return;
    pushBinaryFrameToDashboards(
      encodeBinaryFrame(f.serial, f.timestamp, f.width, f.height, f.mimeType, f.data, f.singleEye === true),
    );
  },
  log,
);
registry.start();

// ═══════════════════════════════════════════ WebSocket :8080
//   /dashboard  → 관리자 대시보드 (서버→클라이언트 푸시)
//   그 외 경로   → Quest Agent

const wss = new WebSocketServer({ port: WS_PORT, perMessageDeflate: false });
const dashboards = new Set<WebSocket>();
const alive = new WeakMap<WebSocket, boolean>();

const FRAME_BACKPRESSURE_BYTES = 256 * 1024;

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

function pushBinaryFrameToDashboards(packet: Buffer): void {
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

let autoDisableGuardian = process.env.AUTO_DISABLE_GUARDIAN !== '0';
const lastOnlineBySerial = new Map<string, boolean>();

registry.onUpdate((device, shouldBroadcast) => {
  const wasOnline = lastOnlineBySerial.get(device.serial) === true;
  const isOnline = device.status === 'ONLINE';
  lastOnlineBySerial.set(device.serial, isOnline);

  // Quest 재부팅 시 debug.oculus.guardian_pause 가 0으로 초기화되므로, 오프라인→온라인 전환 시 자동 재적용
  if (!wasOnline && isOnline && autoDisableGuardian && device.deviceType === 'QUEST' && device.ip && device.ip !== '0.0.0.0') {
    const target = { serial: device.serial, ip: device.ip };
    setTimeout(() => {
      void adb
        .run(target, 'setprop debug.oculus.guardian_pause 1')
        .then(() => log(`[guardian] auto-disabled on ${device.alias} (${device.ip})`))
        .catch(() => {});
    }, 1_500).unref();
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
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      continue;
    }
    alive.set(ws, false);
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
  pushToDashboards({ type: 'SNAPSHOT', devices: registry.list() });
  res.json({ ok: true });
});

function parseWifiOptions(raw: unknown): WifiSyncOptions | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const ssid = typeof obj.ssid === 'string' ? obj.ssid.trim() : '';
  if (!ssid) return undefined;
  const password = typeof obj.password === 'string' ? obj.password : '';
  const sec = obj.security;
  const security: WifiSecurity = sec === 'open' || sec === 'wpa3' ? sec : 'wpa2';
  return { ssid, password, security };
}

app.get(
  '/api/wifi/host',
  asyncRoute(async (_req, res) => {
    res.json(await detectHostWifi());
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
    const serial = typeof req.body?.serial === 'string' ? req.body.serial : undefined;
    log(`[api] sync USB Quest Wi-Fi → '${wifi.ssid}' (serial=${serial ?? 'auto'})`);
    const result = await connectUsbDeviceWifi(wifi, serial);
    res.status(result.ok ? 200 : 400).json(result);
  }),
);

/**
 * POST /api/provision  { alias?: string, serial?: string, wifi?: { ssid, password?, security? } }
 * USB로 연결된 Quest 1대에 (선택) Wi-Fi 동기화 · Agent 설치 · 권한 부여 · 서버 주소/별칭 등록을 수행한다.
 */
app.post(
  '/api/provision',
  asyncRoute(async (req, res) => {
    const alias = typeof req.body?.alias === 'string' ? req.body.alias : undefined;
    const serial = typeof req.body?.serial === 'string' ? req.body.serial : undefined;
    const wifi = parseWifiOptions(req.body?.wifi);
    log(
      `[api] provision USB Quest (serial=${serial ?? 'auto'}, alias=${alias ?? 'auto'}, wifi=${wifi?.ssid ?? 'keep'})`,
    );
    const result = await provisionUsbQuest(
      WS_PORT,
      alias,
      (s) => registry.get(s)?.agentConnected === true,
      profiles,
      serial,
      wifi,
    );
    res.status(result.ok ? 200 : 400).json(result);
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
        wsPort: WS_PORT,
        log,
      });
      res.status(summary.succeeded > 0 ? 200 : 400).json(summary);
    } finally {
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

    log(`[api] batch APK install from path '${apkPath}' (targets=${selectedSerials ? selectedSerials.length : 'ALL'})`);
    const summary = await installApkBatch({
      apkPath,
      devices: registry.list(),
      selectedSerials,
      reinstallOnConflict,
      wifiConcurrency,
      wsPort: WS_PORT,
      log,
    });
    res.status(summary.succeeded > 0 ? 200 : 400).json(summary);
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

    log(`[api] batch Agent APK update (v${LATEST_AGENT_VERSION}, targets=${selectedSerials ? selectedSerials.length : 'ALL'})`);
    const summary = await installApkBatch({
      apkPath: agentApk,
      devices: registry.list(),
      selectedSerials,
      reinstallOnConflict: true,
      isAgentUpdate: true,
      wsPort: WS_PORT,
      log,
    });
    res.status(summary.succeeded > 0 ? 200 : 400).json(summary);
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
    if (targets.length === 0) {
      res.status(404).json({ error: 'no matching devices', results: [] });
      return;
    }
    log(`[api] ${body.action} → ${targets.length} device(s) ${JSON.stringify(body.params ?? {})}`);
    if (body.action === 'SET_MIRROR' && body.params?.enabled === false) {
      adbMirror.syncDevices(targets, false);
    }
    if (body.action === 'SET_GUARDIAN' && body.target === 'ALL') {
      autoDisableGuardian = body.params?.enabled === false;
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
          stereo: body.params?.stereo,
        });
      }
    }
    pushToDashboards({ type: 'COMMAND_RESULT', action: body.action, results });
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

wss.on('listening', () => log(`WebSocket :${WS_PORT} (agents) / :${WS_PORT}/dashboard`));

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
  webServer?.close();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
