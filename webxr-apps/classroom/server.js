import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import selfsigned from 'selfsigned';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const HTTP_PORT = Number(process.env.HTTP_PORT || 8081);

process.on('uncaughtException', (err) => {
  console.error('[webxr-server] uncaughtException (kept alive):', err?.stack || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[webxr-server] unhandledRejection (kept alive):', reason);
});

function getLocalIPv4Addresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push({ interface: name, address: net.address });
      }
    }
  }
  // Prefer typical Wi-Fi / LAN ranges first (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
  ips.sort((a, b) => {
    const score = (ip) => {
      if (ip.startsWith('192.168.')) return 0;
      if (ip.startsWith('10.')) return 1;
      if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return 2;
      return 3;
    };
    return score(a.address) - score(b.address);
  });
  return ips;
}

function ensureLocalCertificate(lanIps) {
  const certDir = path.join(__dirname, 'certs');
  const certPath = path.join(certDir, 'cert.pem');
  const keyPath = path.join(certDir, 'key.pem');
  const metaPath = path.join(certDir, 'ips.json');

  const ipList = ['127.0.0.1', ...lanIps.map((i) => i.address)];
  fs.mkdirSync(certDir, { recursive: true });

  let reuse = false;
  if (fs.existsSync(certPath) && fs.existsSync(keyPath) && fs.existsSync(metaPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (ipList.every((ip) => saved.includes(ip))) {
        reuse = true;
      }
    } catch {
      reuse = false;
    }
  }

  if (reuse) {
    return {
      cert: fs.readFileSync(certPath, 'utf8'),
      key: fs.readFileSync(keyPath, 'utf8')
    };
  }

  const altNames = [
    { type: 2, value: 'localhost' },
    ...ipList.map((ip) => ({ type: 7, ip }))
  ];

  const pems = selfsigned.generate(
    [
      { name: 'commonName', value: lanIps[0]?.address || 'localhost' },
      { name: 'organizationName', value: 'XR Classroom Local LAN' }
    ],
    {
      keySize: 2048,
      days: 3650,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: true },
        {
          name: 'keyUsage',
          keyCertSign: true,
          digitalSignature: true,
          keyEncipherment: true
        },
        {
          name: 'extKeyUsage',
          serverAuth: true,
          clientAuth: true
        },
        { name: 'subjectAltName', altNames }
      ]
    }
  );

  fs.writeFileSync(certPath, pems.cert, 'utf8');
  fs.writeFileSync(keyPath, pems.private, 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify(ipList, null, 2), 'utf8');

  return { cert: pems.cert, key: pems.private };
}

// --- Authoritative Classroom State ---
const STAGES = [
  {
    id: 'lobby',
    step: 1,
    title: '대기 및 장비 점검',
    instruction: '마이크 소리와 컨트롤러 포인터를 점검하세요. 내 네모의 색상과 위치를 확인합니다.'
  },
  {
    id: 'practice',
    step: 2,
    title: '개인 네모 조작 실습',
    instruction: '컨트롤러 트리거로 자신의 네모를 집어 옮기거나 스틱/키보드로 이동·회전해 보세요.'
  },
  {
    id: 'collab',
    step: 3,
    title: '협동 배치 미션',
    instruction: '동료 교육생과 대화하며 중앙 기준 물체 주변으로 각자의 네모를 맞춰 배치하세요.'
  },
  {
    id: 'review',
    step: 4,
    title: '발표 및 강평',
    instruction: '강사의 설명에 집중해 주세요. 질문이 있으면 손들기 신호를 보내세요.'
  }
];

const PALETTE = [
  '#2563EB',
  '#D97706',
  '#059669',
  '#DC2626',
  '#7C3AED',
  '#0891B2',
  '#DB2777',
  '#65A30D',
  '#EA580C',
  '#4F46E5'
];

const roomState = {
  stageId: 'practice',
  stages: STAGES,
  notice: '환영합니다! 메타 퀘스트에서 VR 모드를 시작하고 내 네모를 움직여 보세요.',
  frozen: false,
  muteAll: false,
  environment: {
    preset: 'studio' // 'studio' | 'space' | 'cyber' | 'meadow' | 'passthrough'
  },
  centerObject: {
    shape: 'box', // 'box' | 'sphere' | 'cylinder' | 'torus' | 'cone' | 'octahedron' | 'none'
    color: '#0969DA',
    scale: 1.0,
    wireframe: false,
    autoRotate: true,
    height: 1.35
  }
};

const clients = new Map(); // id -> { ws, participant }
let traineeCounter = 0;

const SPAWN_OFFSETS = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5];

function computeSpawnSlot(index) {
  const radius = 2.15;
  // Center-outward arc around the central pedestal so first trainees appear centered
  const slot = SPAWN_OFFSETS[index % SPAWN_OFFSETS.length];
  const angle = slot * 0.42;
  const x = Number((Math.sin(angle) * radius).toFixed(3));
  const z = Number((Math.cos(angle) * radius - 1.05).toFixed(3));
  return { x, y: 0.95, z };
}

function serializeParticipants() {
  const list = [];
  for (const { participant } of clients.values()) {
    list.push(participant);
  }
  return list;
}

function getFullSnapshot() {
  return {
    room: roomState,
    participants: serializeParticipants()
  };
}

function broadcast(payload, excludeId = null) {
  const raw = JSON.stringify(payload);
  for (const [id, entry] of clients.entries()) {
    if (id === excludeId) continue;
    if (entry.ws.readyState === 1) {
      try {
        entry.ws.send(raw);
      } catch {
        /* ignore closing socket */
      }
    }
  }
}

function sendTo(targetId, payload) {
  const entry = clients.get(targetId);
  if (entry && entry.ws.readyState === 1) {
    try {
      entry.ws.send(JSON.stringify(payload));
    } catch {
      /* ignore closing socket */
    }
  }
}

function clamp(val, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function resetAllTraineeCubes(pattern = 'circle') {
  const trainees = [];
  for (const entry of clients.values()) {
    if (entry.participant.role === 'trainee') {
      trainees.push(entry.participant);
    }
  }
  const count = Math.max(trainees.length, 1);
  trainees.forEach((p, idx) => {
    if (pattern === 'line') {
      const span = (count - 1) * 0.85;
      p.cube.pos = [Number((-span / 2 + idx * 0.85).toFixed(3)), 0.95, 0.9];
      p.cube.rotY = 0;
    } else {
      const angle = (idx / count) * Math.PI * 2;
      const radius = 2.1;
      p.cube.pos = [
        Number((Math.sin(angle) * radius).toFixed(3)),
        0.95,
        Number((Math.cos(angle) * radius - 1.2).toFixed(3))
      ];
      p.cube.rotY = Number((-angle).toFixed(3));
    }
    p.cube.scale = 1.0;
    p.cube.grabbed = false;
  });
}

// --- Express App Setup ---
const lanIps = getLocalIPv4Addresses();
const credentials = ensureLocalCertificate(lanIps);

const app = express();
app.use(express.json());

// Serve Three.js locally from node_modules for 100% offline operation
app.use(
  '/vendor/three',
  express.static(path.join(__dirname, 'node_modules', 'three'), {
    maxAge: '1h'
  })
);

app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/cert.pem', (_req, res) => {
  res.setHeader('Content-Type', 'application/x-pem-file');
  res.setHeader('Content-Disposition', 'attachment; filename="xr-classroom-cert.pem"');
  res.send(credentials.cert);
});

app.get('/api/network', (_req, res) => {
  const currentIps = getLocalIPv4Addresses();
  const primaryIp = currentIps[0]?.address || 'localhost';
  res.json({
    httpsPort: HTTPS_PORT,
    httpPort: HTTP_PORT,
    primaryIp,
    traineeUrl: `https://${primaryIp}:${HTTPS_PORT}`,
    adminUrl: `https://${primaryIp}:${HTTPS_PORT}/admin`,
    interfaces: currentIps,
    room: roomState,
    participantCount: clients.size
  });
});

// --- WebSocket Signaling & Sync ---
function attachWebSocketServer(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const alive = new WeakMap();

  wss.on('error', (err) => {
    console.error('[webxr-wss] error:', err?.message || err);
  });

  const pingInterval = setInterval(() => {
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
  }, 15_000);
  pingInterval.unref();

  wss.on('connection', (ws) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    ws.on('error', () => {
      // HMD 슬립/Wi-Fi 재연결로 인한 ECONNRESET 시 프로세스 종료 방지
    });

    const id = crypto.randomUUID().slice(0, 8);
    traineeCounter += 1;
    const slotIndex = traineeCounter - 1;
    const spawn = computeSpawnSlot(slotIndex);

    const participant = {
      id,
      name: `교육생 ${traineeCounter}`,
      role: 'trainee',
      color: PALETTE[slotIndex % PALETTE.length],
      inVR: false,
      micEnabled: false,
      forceMuted: roomState.muteAll,
      speaking: false,
      signal: null,
      signalAt: 0,
      head: {
        pos: [spawn.x, 1.6, spawn.z + 1.1],
        quat: [0, 0, 0, 1]
      },
      laser: {
        active: false,
        origin: [spawn.x, 1.3, spawn.z + 0.9],
        target: [0, 1.2, -1.2]
      },
      cube: {
        pos: [spawn.x, spawn.y, spawn.z],
        rotY: 0,
        scale: 1.0,
        grabbed: false
      }
    };

    clients.set(id, { ws, participant });

    ws.send(
      JSON.stringify({
        type: 'welcome',
        selfId: id,
        snapshot: getFullSnapshot()
      })
    );

    broadcast({ type: 'participant:joined', participant }, id);

    ws.on('message', (rawBuf) => {
      let msg;
      try {
        msg = JSON.parse(rawBuf.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'profile:update': {
          if (typeof msg.name === 'string' && msg.name.trim()) {
            participant.name = msg.name.trim().slice(0, 20);
          }
          if (msg.role === 'instructor' || msg.role === 'trainee') {
            participant.role = msg.role;
            if (msg.role === 'instructor') {
              participant.color = '#0F172A';
              participant.forceMuted = false;
            }
          }
          if (typeof msg.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(msg.color)) {
            participant.color = msg.color;
          }
          if (typeof msg.inVR === 'boolean') {
            participant.inVR = msg.inVR;
          }
          if (typeof msg.micEnabled === 'boolean') {
            participant.micEnabled = participant.forceMuted ? false : msg.micEnabled;
          }
          broadcast({ type: 'participant:updated', participant });
          break;
        }

        case 'pose:update': {
          if (Array.isArray(msg.headPos) && msg.headPos.length === 3) {
            participant.head.pos = msg.headPos.map((v) => clamp(v, -25, 25));
          }
          if (Array.isArray(msg.headQuat) && msg.headQuat.length === 4) {
            participant.head.quat = msg.headQuat.map((v) => clamp(v, -1, 1));
          }
          if (msg.laser && typeof msg.laser === 'object') {
            participant.laser.active = Boolean(msg.laser.active);
            if (Array.isArray(msg.laser.origin) && msg.laser.origin.length === 3) {
              participant.laser.origin = msg.laser.origin.map((v) => clamp(v, -25, 25));
            }
            if (Array.isArray(msg.laser.target) && msg.laser.target.length === 3) {
              participant.laser.target = msg.laser.target.map((v) => clamp(v, -25, 25));
            }
          }
          if (typeof msg.inVR === 'boolean') {
            participant.inVR = msg.inVR;
          }
          broadcast(
            {
              type: 'pose:sync',
              id,
              head: participant.head,
              laser: participant.laser,
              inVR: participant.inVR
            },
            id
          );
          break;
        }

        case 'cube:update': {
          // Trainees cannot move cubes while roomState.frozen is true
          if (roomState.frozen && participant.role !== 'instructor') {
            ws.send(
              JSON.stringify({
                type: 'cube:sync',
                id,
                cube: participant.cube
              })
            );
            return;
          }
          if (Array.isArray(msg.pos) && msg.pos.length === 3) {
            participant.cube.pos = [
              clamp(msg.pos[0], -12, 12),
              clamp(msg.pos[1], 0.22, 6),
              clamp(msg.pos[2], -12, 12)
            ];
          }
          if (typeof msg.rotY === 'number') {
            participant.cube.rotY = clamp(msg.rotY, -Math.PI * 4, Math.PI * 4);
          }
          if (typeof msg.scale === 'number') {
            participant.cube.scale = clamp(msg.scale, 0.5, 2.2);
          }
          if (typeof msg.grabbed === 'boolean') {
            participant.cube.grabbed = msg.grabbed;
          }
          broadcast(
            {
              type: 'cube:sync',
              id,
              cube: participant.cube
            },
            id
          );
          break;
        }

        case 'cube:resetSelf': {
          const spawnPos = computeSpawnSlot(slotIndex);
          participant.cube.pos = [spawnPos.x, spawnPos.y, spawnPos.z];
          participant.cube.rotY = 0;
          participant.cube.scale = 1.0;
          participant.cube.grabbed = false;
          broadcast({
            type: 'cube:sync',
            id,
            cube: participant.cube
          });
          break;
        }

        case 'voice:speaking': {
          const nextSpeaking = participant.forceMuted ? false : Boolean(msg.speaking);
          if (participant.speaking !== nextSpeaking) {
            participant.speaking = nextSpeaking;
            broadcast({
              type: 'voice:state',
              id,
              speaking: participant.speaking,
              micEnabled: participant.micEnabled,
              forceMuted: participant.forceMuted
            });
          }
          break;
        }

        case 'signal:send': {
          const allowed = ['hand', 'check', 'help', null];
          const sig = allowed.includes(msg.signal) ? msg.signal : null;
          participant.signal = sig;
          participant.signalAt = sig ? Date.now() : 0;
          broadcast({
            type: 'signal:sync',
            id,
            signal: participant.signal,
            signalAt: participant.signalAt
          });
          break;
        }

        // --- WebRTC Peer-to-Peer LAN Voice Signaling ---
        case 'rtc:offer':
        case 'rtc:answer':
        case 'rtc:ice': {
          if (typeof msg.targetId === 'string') {
            sendTo(msg.targetId, {
              ...msg,
              fromId: id
            });
          }
          break;
        }

        // --- Instructor / Admin Controls ---
        case 'admin:setStage': {
          const found = STAGES.find((s) => s.id === msg.stageId);
          if (found) {
            roomState.stageId = found.id;
            if (typeof msg.autoNotice === 'boolean' && msg.autoNotice) {
              roomState.notice = found.instruction;
            }
            broadcast({ type: 'room:updated', room: roomState });
          }
          break;
        }

        case 'admin:setNotice': {
          if (typeof msg.notice === 'string') {
            roomState.notice = msg.notice.trim().slice(0, 120);
            broadcast({ type: 'room:updated', room: roomState });
          }
          break;
        }

        case 'admin:setFreeze': {
          roomState.frozen = Boolean(msg.frozen);
          if (roomState.frozen) {
            for (const entry of clients.values()) {
              entry.participant.cube.grabbed = false;
            }
          }
          broadcast({ type: 'room:updated', room: roomState });
          break;
        }

        case 'admin:setEnvironment': {
          const presets = ['studio', 'space', 'cyber', 'meadow', 'passthrough'];
          if (presets.includes(msg.preset)) {
            roomState.environment.preset = msg.preset;
            broadcast({ type: 'room:updated', room: roomState });
          }
          break;
        }

        case 'admin:updateCenterObject': {
          const shapes = ['box', 'sphere', 'cylinder', 'torus', 'cone', 'octahedron', 'none'];
          if (shapes.includes(msg.shape)) {
            roomState.centerObject.shape = msg.shape;
          }
          if (typeof msg.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(msg.color)) {
            roomState.centerObject.color = msg.color;
          }
          if (msg.scale !== undefined) {
            roomState.centerObject.scale = clamp(msg.scale, 0.35, 2.6);
          }
          if (msg.height !== undefined) {
            roomState.centerObject.height = clamp(msg.height, 0.4, 3.2);
          }
          if (typeof msg.wireframe === 'boolean') {
            roomState.centerObject.wireframe = msg.wireframe;
          }
          if (typeof msg.autoRotate === 'boolean') {
            roomState.centerObject.autoRotate = msg.autoRotate;
          }
          broadcast({ type: 'room:updated', room: roomState });
          break;
        }

        case 'admin:resetCubes': {
          resetAllTraineeCubes(msg.pattern === 'line' ? 'line' : 'circle');
          broadcast({
            type: 'cubes:bulkSync',
            participants: serializeParticipants()
          });
          break;
        }

        case 'admin:clearSignals': {
          for (const entry of clients.values()) {
            entry.participant.signal = null;
            entry.participant.signalAt = 0;
          }
          broadcast({
            type: 'cubes:bulkSync',
            participants: serializeParticipants()
          });
          break;
        }

        case 'admin:muteAll': {
          roomState.muteAll = Boolean(msg.muteAll);
          for (const entry of clients.values()) {
            if (entry.participant.role === 'trainee') {
              entry.participant.forceMuted = roomState.muteAll;
              if (roomState.muteAll) {
                entry.participant.micEnabled = false;
                entry.participant.speaking = false;
              }
            }
          }
          broadcast({
            type: 'room:updated',
            room: roomState,
            participants: serializeParticipants()
          });
          break;
        }

        case 'admin:muteParticipant': {
          const target = clients.get(msg.targetId);
          if (target && target.participant.role === 'trainee') {
            target.participant.forceMuted = Boolean(msg.forceMuted);
            if (target.participant.forceMuted) {
              target.participant.micEnabled = false;
              target.participant.speaking = false;
            }
            broadcast({
              type: 'participant:updated',
              participant: target.participant
            });
          }
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', () => {
      clients.delete(id);
      broadcast({ type: 'participant:left', id });
    });
  });
}

const httpsServer = https.createServer(
  { key: credentials.key, cert: credentials.cert },
  app
);
const httpServer = http.createServer(app);

httpsServer.on('error', (err) => {
  console.error('[webxr-https] server error:', err?.message || err);
});
httpsServer.on('tlsClientError', () => {
  // 자체서명 인증서 초기 탐색 시 흔히 발생하는 TLS 핸드셰이크 중단 무시
});
httpServer.on('error', (err) => {
  console.error('[webxr-http] server error:', err?.message || err);
});

attachWebSocketServer(httpsServer);
attachWebSocketServer(httpServer);

httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
  const primaryIp = lanIps[0]?.address || 'localhost';
  console.log('\n============================================================');
  console.log('  XR Classroom Offline LAN Server Ready');
  console.log('============================================================');
  console.log(`  [Meta Quest 교육생 접속 URL (HTTPS 필수)]`);
  console.log(`    https://${primaryIp}:${HTTPS_PORT}`);
  for (const item of lanIps.slice(1)) {
    console.log(`    https://${item.address}:${HTTPS_PORT} (${item.interface})`);
  }
  console.log(`\n  [강사 컨트롤 데스크 (PC / 태블릿)]`);
  console.log(`    https://${primaryIp}:${HTTPS_PORT}/admin`);
  console.log(`    http://localhost:${HTTP_PORT}/admin  (서버 PC 로컬 접속용)`);
  console.log('============================================================\n');
});

httpServer.listen(HTTP_PORT, '0.0.0.0');
