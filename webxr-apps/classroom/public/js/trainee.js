import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ClassroomWorld } from './scene-shared.js';
import { LanVoiceManager } from './voice.js';

const SWATCH_COLORS = [
  '#2563EB',
  '#D97706',
  '#059669',
  '#DC2626',
  '#7C3AED',
  '#0891B2',
  '#DB2777',
  '#65A30D'
];

// --- DOM Elements ---
const canvasWrap = document.getElementById('xr-canvas-wrap');
const stageBannerEl = document.getElementById('stage-banner');
const stepChipEl = document.getElementById('ui-step-chip');
const freezeChipEl = document.getElementById('ui-freeze-chip');
const stageTitleEl = document.getElementById('ui-stage-title');
const stageNoticeEl = document.getElementById('ui-stage-notice');
const connDotEl = document.getElementById('conn-dot');
const connTextEl = document.getElementById('conn-text');

const joinBackdrop = document.getElementById('join-backdrop');
const joinForm = document.getElementById('join-form');
const inputName = document.getElementById('input-name');
const swatchesWrap = document.getElementById('join-color-swatches');
const httpsWarningEl = document.getElementById('https-warning');
const httpsRedirectLink = document.getElementById('https-redirect-link');

const btnEnterVr = document.getElementById('btn-enter-vr');
const btnMic = document.getElementById('btn-mic');
const micLabel = document.getElementById('mic-label');
const micMeterFill = document.getElementById('mic-meter-fill');
const btnSigHand = document.getElementById('btn-sig-hand');
const btnSigCheck = document.getElementById('btn-sig-check');
const btnSigHelp = document.getElementById('btn-sig-help');
const btnSummonCube = document.getElementById('btn-summon-cube');
const toastEl = document.getElementById('toast');

let toastTimer = null;
function showToast(text, duration = 2600) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, duration);
}

// Check HTTPS requirement for non-localhost LAN devices (Meta Quest)
if (!window.isSecureContext) {
  httpsWarningEl.hidden = false;
  const targetHttps = `https://${window.location.hostname}:8443${window.location.pathname}`;
  httpsRedirectLink.href = targetHttps;
  fetch('/api/network')
    .then((r) => r.json())
    .then((info) => {
      if (info.httpsPort) {
        httpsRedirectLink.href = `https://${window.location.hostname}:${info.httpsPort}${window.location.pathname}`;
      }
    })
    .catch(() => {});
}

// --- Color Swatch Picker ---
let selectedColor = SWATCH_COLORS[Math.floor(Math.random() * SWATCH_COLORS.length)];
function renderSwatches() {
  swatchesWrap.innerHTML = '';
  for (const hex of SWATCH_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `swatch-btn${hex === selectedColor ? ' selected' : ''}`;
    b.style.backgroundColor = hex;
    b.setAttribute('aria-label', `색상 ${hex}`);
    b.addEventListener('click', () => {
      selectedColor = hex;
      renderSwatches();
    });
    swatchesWrap.appendChild(b);
  }
}
renderSwatches();

// --- Three.js & WebXR Scene Setup ---
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
canvasWrap.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(
  65,
  window.innerWidth / window.innerHeight,
  0.05,
  80
);
camera.position.set(0, 1.65, 2.7);

// Player Rig holds XR Camera + Controllers + In-VR Quick Action Deck
const playerRig = new THREE.Group();
playerRig.position.set(0, 0, 2.2);
playerRig.add(camera);
scene.add(playerRig);

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.target.set(0, 1.1, -1.2);
orbit.enableDamping = true;
orbit.maxPolarAngle = Math.PI * 0.495;
orbit.minDistance = 0.8;
orbit.maxDistance = 14;
orbit.update();

const world = new ClassroomWorld(renderer, scene);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// --- State ---
const urlQuery = new URLSearchParams(window.location.search);
const presetName = (urlQuery.get('name') || '').trim().slice(0, 16);
const presetColor = (urlQuery.get('color') || '').trim();
const autoJoinRequested = urlQuery.get('autojoin') === '1' || urlQuery.get('autojoin') === 'true';
const hasCustomColor = /^#[0-9A-Fa-f]{6}$/.test(presetColor);

if (presetName) {
  inputName.value = presetName;
}
if (hasCustomColor) {
  selectedColor = presetColor;
  renderSwatches();
}

let ws = null;
let selfId = null;
let roomState = null;
let participantsMap = new Map();
let currentSignal = null;
let joined = autoJoinRequested;

if (autoJoinRequested) {
  joinBackdrop.hidden = true;
}

// --- Voice Manager ---
const voice = new LanVoiceManager({
  sendSignal: (payload) => wsSend(payload),
  onStatusChange: ({ enabled, forceMuted, error }) => {
    if (error) showToast(error, 3400);
    if (forceMuted) {
      micLabel.textContent = '강사 음소거됨';
      btnMic.classList.remove('is-active');
      btnMic.disabled = true;
    } else {
      btnMic.disabled = false;
      micLabel.textContent = enabled ? '마이크 켜짐' : '마이크 켜기';
      btnMic.classList.toggle('is-active', enabled);
    }
    wsSend({ type: 'profile:update', micEnabled: enabled });
    refreshVrDeckLabels();
  },
  onSpeakingChange: ({ speaking, level }) => {
    micMeterFill.style.width = `${Math.round((level || 0) * 100)}%`;
    wsSend({ type: 'voice:speaking', speaking });
  }
});

// --- WebSocket Connection with Auto-Reconnect ---
function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function connectWebSocket() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${window.location.host}/ws`);

  ws.addEventListener('open', () => {
    connDotEl.className = 'status-dot online';
    connTextEl.textContent = '실시간 연결됨';
  });

  ws.addEventListener('close', () => {
    connDotEl.className = 'status-dot error';
    connTextEl.textContent = '재연결 중...';
    setTimeout(connectWebSocket, 1800);
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'welcome': {
      selfId = msg.selfId;
      world.setSelfId(selfId);
      voice.setIdentity(selfId);

      participantsMap.clear();
      for (const p of msg.snapshot.participants) {
        participantsMap.set(p.id, p);
      }

      const me = participantsMap.get(selfId);
      if (me) {
        if (!inputName.value) {
          inputName.value = me.name;
        }
        if (!hasCustomColor) {
          selectedColor = me.color;
          renderSwatches();
        }
        // Position VR rig comfortably behind own cube facing the stage
        playerRig.position.set(me.cube.pos[0], 0, me.cube.pos[2] + 1.25);
        voice.setForceMuted(Boolean(me.forceMuted));
      }

      applyRoomState(msg.snapshot.room);
      world.syncParticipants(Array.from(participantsMap.values()));
      syncVoicePeers();

      if (joined) {
        wsSend({
          type: 'profile:update',
          name: inputName.value.trim(),
          color: selectedColor,
          role: 'trainee',
          inVR: renderer.xr.isPresenting
        });
      }
      break;
    }

    case 'room:updated': {
      const prevFrozen = roomState?.frozen;
      applyRoomState(msg.room);
      if (!prevFrozen && msg.room.frozen) {
        releaseAllGrabs();
        showToast('강사가 네모 조작을 일시정지했습니다.');
      } else if (prevFrozen && !msg.room.frozen) {
        showToast('네모 조작 잠금이 해제되었습니다.');
      }
      if (Array.isArray(msg.participants)) {
        participantsMap.clear();
        for (const p of msg.participants) {
          participantsMap.set(p.id, p);
        }
        const me = participantsMap.get(selfId);
        if (me) voice.setForceMuted(Boolean(me.forceMuted));
        world.syncParticipants(msg.participants);
      }
      break;
    }

    case 'participant:joined':
    case 'participant:updated': {
      participantsMap.set(msg.participant.id, msg.participant);
      if (msg.participant.id === selfId) {
        voice.setForceMuted(Boolean(msg.participant.forceMuted));
        currentSignal = msg.participant.signal;
        updateSignalButtonsUI();
      }
      world.upsertParticipant(msg.participant);
      syncVoicePeers();
      break;
    }

    case 'participant:left': {
      participantsMap.delete(msg.id);
      world.removeParticipant(msg.id);
      voice.removePeer(msg.id);
      break;
    }

    case 'pose:sync': {
      const p = participantsMap.get(msg.id);
      if (p) {
        p.head = msg.head;
        p.laser = msg.laser;
        p.inVR = msg.inVR;
        world.upsertParticipant(p);
      }
      break;
    }

    case 'cube:sync': {
      const p = participantsMap.get(msg.id);
      if (p) {
        p.cube = msg.cube;
        world.upsertParticipant(p);
      }
      break;
    }

    case 'cubes:bulkSync': {
      participantsMap.clear();
      for (const p of msg.participants) {
        participantsMap.set(p.id, p);
      }
      const me = participantsMap.get(selfId);
      if (me) {
        currentSignal = me.signal;
        updateSignalButtonsUI();
      }
      world.syncParticipants(msg.participants);
      showToast('강사가 실습 구성을 정렬했습니다.');
      break;
    }

    case 'voice:state': {
      const p = participantsMap.get(msg.id);
      if (p) {
        p.speaking = msg.speaking;
        p.micEnabled = msg.micEnabled;
        p.forceMuted = msg.forceMuted;
        world.upsertParticipant(p);
      }
      break;
    }

    case 'signal:sync': {
      const p = participantsMap.get(msg.id);
      if (p) {
        p.signal = msg.signal;
        p.signalAt = msg.signalAt;
        world.upsertParticipant(p);
      }
      if (msg.id === selfId) {
        currentSignal = msg.signal;
        updateSignalButtonsUI();
      }
      break;
    }

    case 'rtc:offer':
    case 'rtc:answer':
    case 'rtc:ice': {
      voice.handleSignal(msg);
      break;
    }

    default:
      break;
  }
}

function syncVoicePeers() {
  const allIds = Array.from(participantsMap.keys());
  voice.syncPeers(allIds);
}

function applyRoomState(room) {
  roomState = room;
  const stage =
    room.stages.find((s) => s.id === room.stageId) || room.stages[0];

  stepChipEl.textContent = `단계 ${stage.step} / ${room.stages.length}`;
  stageTitleEl.textContent = stage.title;
  stageNoticeEl.textContent = room.notice || stage.instruction;

  freezeChipEl.hidden = !room.frozen;
  stageBannerEl.classList.toggle('is-frozen', Boolean(room.frozen));

  if (world.currentPreset !== room.environment.preset) {
    world.applyEnvironment(room.environment.preset);
  }
  world.updateCenterObject(room.centerObject);
  world.updateStageBoard(room);
}

// --- Join Form ---
joinForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  joined = true;
  joinBackdrop.hidden = true;
  voice.unlockRemoteAudioPlayback();

  const cleanName = inputName.value.trim() || '교육생';
  wsSend({
    type: 'profile:update',
    name: cleanName,
    color: selectedColor,
    role: 'trainee',
    inVR: renderer.xr.isPresenting
  });
});

// --- UI Dock Controls ---
btnMic.addEventListener('click', async () => {
  voice.unlockRemoteAudioPlayback();
  if (voice.isActive()) {
    voice.disableMic();
  } else {
    await voice.enableMic();
  }
});

function toggleSignal(sigType) {
  const next = currentSignal === sigType ? null : sigType;
  currentSignal = next;
  updateSignalButtonsUI();
  wsSend({ type: 'signal:send', signal: next });
}

function updateSignalButtonsUI() {
  btnSigHand.classList.toggle('is-warn', currentSignal === 'hand');
  btnSigCheck.classList.toggle('is-active', currentSignal === 'check');
  btnSigHelp.classList.toggle('btn-danger', currentSignal === 'help');
  refreshVrDeckLabels();
}

btnSigHand.addEventListener('click', () => toggleSignal('hand'));
btnSigCheck.addEventListener('click', () => toggleSignal('check'));
btnSigHelp.addEventListener('click', () => toggleSignal('help'));

function summonMyCubeInFront() {
  if (roomState?.frozen) {
    showToast('현재 강사가 조작을 일시정지한 상태입니다.');
    return;
  }
  const ent = world.getSelfEntity();
  if (!ent) return;

  const worldPos = new THREE.Vector3();
  const worldDir = new THREE.Vector3();
  const activeCam = renderer.xr.isPresenting ? renderer.xr.getCamera() : camera;
  activeCam.getWorldPosition(worldPos);
  activeCam.getWorldDirection(worldDir);
  worldDir.y = 0;
  if (worldDir.lengthSq() < 0.001) worldDir.set(0, 0, -1);
  worldDir.normalize();

  const target = worldPos.clone().addScaledVector(worldDir, 1.25);
  target.y = Math.max(0.45, Math.min(2.2, worldPos.y - 0.35));

  ent.cubeGroup.position.copy(target);
  ent.targetCubePos.copy(target);
  sendCubeTransform(false);
  showToast('내 네모를 눈앞으로 호출했습니다.');
}

btnSummonCube.addEventListener('click', summonMyCubeInFront);

// --- WebXR Session Management (Meta Quest VR & Passthrough AR) ---
let vrSupported = false;
let arSupported = false;
let currentXrSession = null;

let quickVrOverlay = null;
function ensureQuickVrOverlay() {
  if (quickVrOverlay || !autoJoinRequested) return;
  const wrap = document.createElement('div');
  wrap.style.cssText =
    'position:fixed;inset:0;z-index:40;display:grid;place-items:center;background:rgba(6,15,31,0.55);backdrop-filter:blur(4px);padding:24px;';
  const card = document.createElement('div');
  card.style.cssText =
    'display:flex;flex-direction:column;align-items:center;gap:14px;background:rgba(15,23,42,0.95);border:2px solid rgba(56,189,248,0.6);border-radius:24px;padding:32px 44px;box-shadow:0 24px 60px rgba(0,0,0,0.5);text-align:center;color:#f8fafc;max-width:520px;';
  const title = document.createElement('div');
  title.style.cssText = 'font-size:22px;font-weight:700;color:#7dd3fc;';
  title.textContent = `${presetName || '교육생'} 준비 완료`;
  const desc = document.createElement('div');
  desc.style.cssText = 'font-size:15px;color:#cbd5e1;line-height:1.5;';
  desc.textContent = '키 입력 또는 화면/컨트롤러를 한 번 누르면 바로 VR 실습 공간으로 입장합니다.';
  const bigBtn = document.createElement('button');
  bigBtn.type = 'button';
  bigBtn.style.cssText =
    'margin-top:6px;padding:20px 44px;font-size:22px;font-weight:800;color:#020617;background:linear-gradient(135deg,#38bdf8,#34d399);border:none;border-radius:16px;cursor:pointer;box-shadow:0 10px 30px rgba(56,189,248,0.4);';
  bigBtn.textContent = '🥽 메타 퀘스트 VR 시작';
  bigBtn.addEventListener('click', () => btnEnterVr.click());
  card.append(title, desc, bigBtn);
  wrap.appendChild(card);
  document.body.appendChild(wrap);
  quickVrOverlay = wrap;
}

async function detectWebXR() {
  if (!('xr' in navigator)) {
    btnEnterVr.textContent = window.isSecureContext
      ? 'PC 3D 조작 모드 (WebXR 미지원 브라우저)'
      : 'HTTPS 접속 시 VR 활성화';
    btnEnterVr.disabled = true;
    return;
  }

  try {
    vrSupported = await navigator.xr.isSessionSupported('immersive-vr');
  } catch {
    vrSupported = false;
  }
  try {
    arSupported = await navigator.xr.isSessionSupported('immersive-ar');
  } catch {
    arSupported = false;
  }

  if (vrSupported || arSupported) {
    btnEnterVr.disabled = false;
    btnEnterVr.textContent = '메타 퀘스트 VR 시작';
    ensureQuickVrOverlay();
  } else {
    btnEnterVr.disabled = true;
    btnEnterVr.textContent = 'PC 3D 모드 (퀘스트 접속 시 VR 활성)';
  }
}
detectWebXR();

let xrEntering = false;
let xrStartedAt = 0;

async function enterVrSession() {
  if (currentXrSession || xrEntering) return;
  xrEntering = true;

  const preferAr = roomState?.environment?.preset === 'passthrough' && arSupported;
  const mode = preferAr ? 'immersive-ar' : vrSupported ? 'immersive-vr' : 'immersive-ar';

  try {
    const session = await navigator.xr.requestSession(mode, {
      optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking']
    });
    currentXrSession = session;
    xrStartedAt = performance.now();
    if (quickVrOverlay) quickVrOverlay.style.display = 'none';
    await renderer.xr.setSession(session);
    btnEnterVr.textContent = 'VR 모드 종료';
    vrDeckGroup.visible = true;
    wsSend({ type: 'profile:update', inVR: true });

    session.addEventListener('end', () => {
      currentXrSession = null;
      xrEntering = false;
      if (quickVrOverlay) quickVrOverlay.style.display = 'grid';
      btnEnterVr.textContent = '메타 퀘스트 VR 시작';
      vrDeckGroup.visible = false;
      releaseAllGrabs();
      wsSend({ type: 'profile:update', inVR: false });
    });
  } catch (err) {
    showToast(`VR 세션을 시작할 수 없습니다: ${err.message || err.name}`);
  } finally {
    if (!currentXrSession) xrEntering = false;
    else xrEntering = false;
  }
}

btnEnterVr.addEventListener('click', async () => {
  voice.unlockRemoteAudioPlayback();
  if (currentXrSession) {
    // 자동 진입 직후 중복 입력(키/트리거)으로 VR 이 바로 꺼지는 것 방지
    if (performance.now() - xrStartedAt < 4000) return;
    try {
      await currentXrSession.end();
    } catch {
      /* ignore */
    }
    return;
  }
  await enterVrSession();
});

// 관제 대시보드 일괄 실행(autojoin=1) 시: 첫 사용자 입력(키/터치/컨트롤러 클릭) 즉시 VR 몰입 진입
if (autoJoinRequested) {
  const autoVrTrigger = () => {
    if (currentXrSession || xrEntering || btnEnterVr.disabled) return;
    btnEnterVr.click();
  };
  const events = ['keydown', 'pointerdown', 'touchstart', 'mousedown', 'click'];
  const onFirstInput = () => {
    if (!(vrSupported || arSupported)) return;
    autoVrTrigger();
    if (currentXrSession || xrEntering) {
      for (const ev of events) window.removeEventListener(ev, onFirstInput, true);
    }
  };
  for (const ev of events) window.addEventListener(ev, onFirstInput, true);
}

// --- Procedural Offline Meta Quest Controllers & In-VR Quick Action Deck ---
const controllers = [];
const raycaster = new THREE.Raycaster();
const tempMatrix = new THREE.Matrix4();

function buildControllerVisual() {
  const group = new THREE.Group();

  // Sleek procedural controller body (zero external GLTF/CDN needed)
  const handle = new THREE.Mesh(
    new THREE.CylinderGeometry(0.016, 0.02, 0.12, 16),
    new THREE.MeshStandardMaterial({ color: '#1E293B', roughness: 0.4 })
  );
  handle.rotation.x = Math.PI / 2;
  handle.position.z = 0.04;
  group.add(handle);

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(0.032, 0.005, 10, 24),
    new THREE.MeshStandardMaterial({ color: '#38BDF8', roughness: 0.3 })
  );
  ring.position.set(0, 0.015, -0.01);
  group.add(ring);

  // Pointer laser line
  const lineGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, 0, -1)
  ]);
  const lineMat = new THREE.LineBasicMaterial({
    color: '#38BDF8',
    transparent: true,
    opacity: 0.9
  });
  const rayLine = new THREE.Line(lineGeo, lineMat);
  rayLine.scale.z = 4.5;
  group.add(rayLine);

  // Hit cursor dot
  const cursor = new THREE.Mesh(
    new THREE.SphereGeometry(0.018, 12, 12),
    new THREE.MeshBasicMaterial({ color: '#FFFFFF' })
  );
  cursor.visible = false;
  group.add(cursor);

  return { group, rayLine, lineMat, cursor };
}

function pulseHaptics(inputSource, strength = 0.55, duration = 35) {
  const actuator = inputSource?.gamepad?.hapticActuators?.[0];
  if (actuator && typeof actuator.pulse === 'function') {
    actuator.pulse(strength, duration).catch(() => {});
  }
}

for (let i = 0; i < 2; i++) {
  const ctrl = renderer.xr.getController(i);
  const vis = buildControllerVisual();
  ctrl.add(vis.group);
  playerRig.add(ctrl);

  const state = {
    index: i,
    controller: ctrl,
    visual: vis,
    inputSource: null,
    grabbingCube: false,
    grabDistance: 1.5,
    snapReady: true
  };

  ctrl.addEventListener('connected', (ev) => {
    state.inputSource = ev.data;
  });
  ctrl.addEventListener('disconnected', () => {
    state.inputSource = null;
    state.grabbingCube = false;
  });

  ctrl.addEventListener('selectstart', () => onControllerTriggerStart(state));
  ctrl.addEventListener('selectend', () => onControllerTriggerEnd(state));
  ctrl.addEventListener('squeezestart', () => onControllerTriggerStart(state));
  ctrl.addEventListener('squeezeend', () => onControllerTriggerEnd(state));

  controllers.push(state);
}

// --- In-VR Floating Action Deck (attached to playerRig waist level) ---
const vrDeckGroup = new THREE.Group();
vrDeckGroup.position.set(0, 0.94, -0.68);
vrDeckGroup.rotation.x = -0.58;
vrDeckGroup.visible = false;
playerRig.add(vrDeckGroup);

const vrDeckButtons = [];
function createVrDeckButton(id, xOffset, getLabel, getColors, onClick) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 96;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;

  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.21, 0.08),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true })
  );
  mesh.position.set(xOffset, 0, 0);
  mesh.userData.vrBtnId = id;
  mesh.userData.onClick = onClick;
  vrDeckGroup.add(mesh);

  const btnObj = { id, canvas, tex, mesh, getLabel, getColors };
  vrDeckButtons.push(btnObj);
  return btnObj;
}

createVrDeckButton(
  'mic',
  -0.34,
  () => (voice.forceMuted ? '음소거 잠김' : voice.isActive() ? '마이크 켜짐' : '마이크 켜기'),
  () => (voice.isActive() ? { bg: '#15803D', border: '#4ADE80' } : { bg: '#1E293B', border: '#475569' }),
  () => btnMic.click()
);

createVrDeckButton(
  'hand',
  -0.11,
  () => (currentSignal === 'hand' ? '✋ 손내리기' : '✋ 질문 손들기'),
  () => (currentSignal === 'hand' ? { bg: '#B45309', border: '#FBBF24' } : { bg: '#1E293B', border: '#475569' }),
  () => toggleSignal('hand')
);

createVrDeckButton(
  'check',
  0.12,
  () => (currentSignal === 'check' ? '✓ 완료 해제' : '✓ 실습 완료'),
  () => (currentSignal === 'check' ? { bg: '#15803D', border: '#4ADE80' } : { bg: '#1E293B', border: '#475569' }),
  () => toggleSignal('check')
);

createVrDeckButton(
  'summon',
  0.35,
  () => '내 네모 호출',
  () => ({ bg: '#0969DA', border: '#60A5FA' }),
  () => summonMyCubeInFront()
);

function refreshVrDeckLabels() {
  for (const b of vrDeckButtons) {
    const ctx = b.canvas.getContext('2d');
    const { bg, border } = b.getColors();
    ctx.clearRect(0, 0, 256, 96);
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(4, 4, 248, 88, 16);
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = border;
    ctx.stroke();

    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 26px "Malgun Gothic", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(b.getLabel(), 128, 50);
    b.tex.needsUpdate = true;
  }
}
refreshVrDeckLabels();

function setRayFromController(ctrl) {
  tempMatrix.identity().extractRotation(ctrl.matrixWorld);
  raycaster.ray.origin.setFromMatrixPosition(ctrl.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tempMatrix);
}

function onControllerTriggerStart(ctrlState) {
  setRayFromController(ctrlState.controller);

  // 1. Check In-VR Quick Action Deck buttons first
  if (vrDeckGroup.visible) {
    const deckHits = raycaster.intersectObjects(
      vrDeckButtons.map((b) => b.mesh),
      false
    );
    if (deckHits.length > 0) {
      pulseHaptics(ctrlState.inputSource, 0.7, 45);
      deckHits[0].object.userData.onClick?.();
      return;
    }
  }

  // 2. Check Personal Cube Grab
  const selfEnt = world.getSelfEntity();
  if (!selfEnt) return;

  const hits = raycaster.intersectObject(selfEnt.cubeMesh, false);
  if (hits.length > 0) {
    if (roomState?.frozen) {
      pulseHaptics(ctrlState.inputSource, 0.9, 80);
      showToast('강사가 현재 네모 조작을 일시정지했습니다.');
      return;
    }
    ctrlState.grabbingCube = true;
    ctrlState.grabDistance = Math.max(0.45, Math.min(8, hits[0].distance));
    pulseHaptics(ctrlState.inputSource, 0.6, 40);
    sendCubeTransform(true);
  }
}

function onControllerTriggerEnd(ctrlState) {
  if (ctrlState.grabbingCube) {
    ctrlState.grabbingCube = false;
    sendCubeTransform(false);
  }
}

function releaseAllGrabs() {
  for (const c of controllers) {
    c.grabbingCube = false;
  }
  mouseDrag.active = false;
  orbit.enabled = true;
}

// --- 2D Mouse / Touch Drag & Keyboard Controls (PC / Tablet Testing) ---
const mouseDrag = {
  active: false,
  plane: new THREE.Plane(),
  offset: new THREE.Vector3(),
  hitPoint: new THREE.Vector3()
};
const pointerNdc = new THREE.Vector2();

function updatePointerNdc(ev) {
  const rect = renderer.domElement.getBoundingClientRect();
  pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
  pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
}

renderer.domElement.addEventListener('pointerdown', (ev) => {
  if (renderer.xr.isPresenting || ev.button !== 0) return;
  const selfEnt = world.getSelfEntity();
  if (!selfEnt) return;

  updatePointerNdc(ev);
  raycaster.setFromCamera(pointerNdc, camera);
  const hits = raycaster.intersectObject(selfEnt.cubeMesh, false);
  if (hits.length > 0) {
    if (roomState?.frozen) {
      showToast('강사가 현재 네모 조작을 일시정지했습니다.');
      return;
    }
    mouseDrag.active = true;
    orbit.enabled = false;

    if (ev.shiftKey) {
      // Vertical plane facing camera for Y height adjustment
      const normal = new THREE.Vector3();
      camera.getWorldDirection(normal);
      normal.y = 0;
      normal.normalize();
      mouseDrag.plane.setFromNormalAndCoplanarPoint(
        normal,
        selfEnt.cubeGroup.position
      );
    } else {
      // Horizontal plane at current cube Y
      mouseDrag.plane.set(
        new THREE.Vector3(0, 1, 0),
        -selfEnt.cubeGroup.position.y
      );
    }

    if (raycaster.ray.intersectPlane(mouseDrag.plane, mouseDrag.hitPoint)) {
      mouseDrag.offset
        .copy(selfEnt.cubeGroup.position)
        .sub(mouseDrag.hitPoint);
    }
    sendCubeTransform(true);
  }
});

window.addEventListener('pointermove', (ev) => {
  if (!mouseDrag.active) return;
  const selfEnt = world.getSelfEntity();
  if (!selfEnt || roomState?.frozen) return;

  updatePointerNdc(ev);
  raycaster.setFromCamera(pointerNdc, camera);
  if (raycaster.ray.intersectPlane(mouseDrag.plane, mouseDrag.hitPoint)) {
    const next = mouseDrag.hitPoint.clone().add(mouseDrag.offset);
    next.x = Math.max(-10, Math.min(10, next.x));
    next.y = Math.max(0.25, Math.min(4.5, next.y));
    next.z = Math.max(-10, Math.min(10, next.z));
    selfEnt.cubeGroup.position.copy(next);
    selfEnt.targetCubePos.copy(next);
  }
});

window.addEventListener('pointerup', () => {
  if (mouseDrag.active) {
    mouseDrag.active = false;
    orbit.enabled = true;
    sendCubeTransform(false);
  }
});

const keysDown = new Set();
window.addEventListener('keydown', (ev) => {
  if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
    return;
  }
  keysDown.add(ev.code);
});
window.addEventListener('keyup', (ev) => {
  keysDown.delete(ev.code);
});

// --- Network Transform Senders (Throttled) ---
let lastCubeSentAt = 0;
let lastPoseSentAt = 0;

function sendCubeTransform(grabbed, force = true) {
  const selfEnt = world.getSelfEntity();
  if (!selfEnt) return;
  const now = performance.now();
  if (!force && now - lastCubeSentAt < 33) return;
  lastCubeSentAt = now;

  const p = selfEnt.cubeGroup.position;
  wsSend({
    type: 'cube:update',
    pos: [
      Number(p.x.toFixed(3)),
      Number(p.y.toFixed(3)),
      Number(p.z.toFixed(3))
    ],
    rotY: Number(selfEnt.cubeMesh.rotation.y.toFixed(3)),
    scale: Number(selfEnt.cubeMesh.scale.x.toFixed(2)),
    grabbed
  });
}

// --- Main Render & XR Input Loop ---
const clock = new THREE.Clock();
const camWorldPos = new THREE.Vector3();
const camWorldQuat = new THREE.Quaternion();
const forwardVec = new THREE.Vector3();
const rightVec = new THREE.Vector3();
const laserTargetWorld = new THREE.Vector3();

function handleKeyboardMovement(dt, selfEnt) {
  if (!selfEnt || roomState?.frozen || keysDown.size === 0) return false;

  let moved = false;
  const speed = 2.4 * dt;

  camera.getWorldDirection(forwardVec);
  forwardVec.y = 0;
  if (forwardVec.lengthSq() < 0.001) forwardVec.set(0, 0, -1);
  forwardVec.normalize();
  rightVec.crossVectors(forwardVec, new THREE.Vector3(0, 1, 0)).normalize();

  const pos = selfEnt.cubeGroup.position;
  if (keysDown.has('KeyW') || keysDown.has('ArrowUp')) {
    pos.addScaledVector(forwardVec, speed);
    moved = true;
  }
  if (keysDown.has('KeyS') || keysDown.has('ArrowDown')) {
    pos.addScaledVector(forwardVec, -speed);
    moved = true;
  }
  if (keysDown.has('KeyA') || keysDown.has('ArrowLeft')) {
    pos.addScaledVector(rightVec, -speed);
    moved = true;
  }
  if (keysDown.has('KeyD') || keysDown.has('ArrowRight')) {
    pos.addScaledVector(rightVec, speed);
    moved = true;
  }
  if (keysDown.has('KeyE')) {
    pos.y += speed;
    moved = true;
  }
  if (keysDown.has('KeyQ')) {
    pos.y -= speed;
    moved = true;
  }
  if (keysDown.has('KeyR')) {
    selfEnt.cubeMesh.rotation.y += 2.1 * dt;
    moved = true;
  }

  if (moved) {
    pos.x = Math.max(-10, Math.min(10, pos.x));
    pos.y = Math.max(0.25, Math.min(4.5, pos.y));
    pos.z = Math.max(-10, Math.min(10, pos.z));
    selfEnt.targetCubePos.copy(pos);
    selfEnt.targetCubeRotY = selfEnt.cubeMesh.rotation.y;
  }
  return moved;
}

function handleXrControllers(dt, selfEnt) {
  let cubeChanged = false;
  let activeLaserPayload = { active: false, origin: [0, 0, 0], target: [0, 0, 0] };

  const xrCam = renderer.xr.getCamera();
  xrCam.getWorldDirection(forwardVec);
  forwardVec.y = 0;
  if (forwardVec.lengthSq() < 0.001) forwardVec.set(0, 0, -1);
  forwardVec.normalize();
  rightVec.crossVectors(forwardVec, new THREE.Vector3(0, 1, 0)).normalize();

  for (const c of controllers) {
    setRayFromController(c.controller);

    // Visual ray hover against personal cube & VR deck
    let hitLen = 4.2;
    let hoveringInteractive = false;
    const targets = [];
    if (selfEnt) targets.push(selfEnt.cubeMesh);
    if (vrDeckGroup.visible) {
      for (const b of vrDeckButtons) targets.push(b.mesh);
    }
    const hits = raycaster.intersectObjects(targets, false);
    if (hits.length > 0) {
      hitLen = hits[0].distance;
      hoveringInteractive = true;
    }

    c.visual.rayLine.scale.z = c.grabbingCube ? c.grabDistance : hitLen;
    c.visual.lineMat.color.set(
      c.grabbingCube ? '#22C55E' : hoveringInteractive ? '#FACC15' : '#38BDF8'
    );
    c.visual.cursor.visible = hoveringInteractive || c.grabbingCube;
    c.visual.cursor.position.set(0, 0, -(c.grabbingCube ? c.grabDistance : hitLen));

    // Broadcast primary controller ray for peer communication
    if (c.inputSource) {
      laserTargetWorld
        .copy(raycaster.ray.origin)
        .addScaledVector(raycaster.ray.direction, c.visual.rayLine.scale.z);
      activeLaserPayload = {
        active: true,
        origin: [
          Number(raycaster.ray.origin.x.toFixed(3)),
          Number(raycaster.ray.origin.y.toFixed(3)),
          Number(raycaster.ray.origin.z.toFixed(3))
        ],
        target: [
          Number(laserTargetWorld.x.toFixed(3)),
          Number(laserTargetWorld.y.toFixed(3)),
          Number(laserTargetWorld.z.toFixed(3))
        ]
      };
    }

    // Grabbing movement
    if (c.grabbingCube && selfEnt && !roomState?.frozen) {
      const gp = c.inputSource?.gamepad;
      if (gp && gp.axes.length >= 4) {
        // Thumbstick push/pull distance & rotate while holding cube
        const stickX = gp.axes[2] || 0;
        const stickY = gp.axes[3] || 0;
        if (Math.abs(stickY) > 0.15) {
          c.grabDistance = Math.max(0.45, Math.min(8, c.grabDistance - stickY * 2.2 * dt));
        }
        if (Math.abs(stickX) > 0.15) {
          selfEnt.cubeMesh.rotation.y += stickX * 2.4 * dt;
        }
      }

      const nextPos = raycaster.ray.origin
        .clone()
        .addScaledVector(raycaster.ray.direction, c.grabDistance);
      nextPos.x = Math.max(-10, Math.min(10, nextPos.x));
      nextPos.y = Math.max(0.25, Math.min(4.5, nextPos.y));
      nextPos.z = Math.max(-10, Math.min(10, nextPos.z));
      selfEnt.cubeGroup.position.copy(nextPos);
      selfEnt.targetCubePos.copy(nextPos);
      selfEnt.targetCubeRotY = selfEnt.cubeMesh.rotation.y;
      cubeChanged = true;
      continue;
    }

    // Non-grabbing thumbstick controls
    const gp = c.inputSource?.gamepad;
    if (gp && gp.axes.length >= 4) {
      const sx = gp.axes[2] || 0;
      const sy = gp.axes[3] || 0;
      const handed = c.inputSource.handedness;

      if (handed === 'left' && selfEnt && !roomState?.frozen) {
        if (Math.abs(sx) > 0.16 || Math.abs(sy) > 0.16) {
          selfEnt.cubeGroup.position.addScaledVector(rightVec, sx * 2.1 * dt);
          selfEnt.cubeGroup.position.addScaledVector(forwardVec, -sy * 2.1 * dt);
          selfEnt.cubeGroup.position.x = Math.max(-10, Math.min(10, selfEnt.cubeGroup.position.x));
          selfEnt.cubeGroup.position.z = Math.max(-10, Math.min(10, selfEnt.cubeGroup.position.z));
          selfEnt.targetCubePos.copy(selfEnt.cubeGroup.position);
          cubeChanged = true;
        }
      } else if (handed === 'right') {
        // Right stick Y: raise/lower personal cube; Right stick X: 30 deg comfort snap turn
        if (selfEnt && !roomState?.frozen && Math.abs(sy) > 0.2) {
          selfEnt.cubeGroup.position.y = Math.max(
            0.25,
            Math.min(4.5, selfEnt.cubeGroup.position.y - sy * 1.8 * dt)
          );
          selfEnt.targetCubePos.copy(selfEnt.cubeGroup.position);
          cubeChanged = true;
        }
        if (Math.abs(sx) > 0.68 && c.snapReady) {
          playerRig.rotation.y -= Math.sign(sx) * (Math.PI / 6);
          c.snapReady = false;
        } else if (Math.abs(sx) < 0.25) {
          c.snapReady = true;
        }
      }
    }
  }

  return { cubeChanged, activeLaserPayload };
}

renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1);
  const elapsed = clock.elapsedTime;
  const selfEnt = world.getSelfEntity();
  const inXr = renderer.xr.isPresenting;

  let localControlActive = mouseDrag.active;
  let laserInfo = { active: false, origin: [0, 0, 0], target: [0, 0, 0] };

  if (inXr) {
    const xrRes = handleXrControllers(dt, selfEnt);
    laserInfo = xrRes.activeLaserPayload;
    const anyGrab = controllers.some((c) => c.grabbingCube);
    localControlActive = anyGrab || xrRes.cubeChanged;
    if (localControlActive) {
      sendCubeTransform(anyGrab, false);
    }
  } else {
    orbit.update();
    const keyMoved = handleKeyboardMovement(dt, selfEnt);
    if (mouseDrag.active || keyMoved) {
      localControlActive = true;
      sendCubeTransform(mouseDrag.active, false);
    }
  }

  world.tick(dt, elapsed, localControlActive);

  // Sync Head / Camera Pose at ~20Hz
  const now = performance.now();
  if (selfId && now - lastPoseSentAt > 50) {
    lastPoseSentAt = now;
    const activeCam = inXr ? renderer.xr.getCamera() : camera;
    activeCam.getWorldPosition(camWorldPos);
    activeCam.getWorldQuaternion(camWorldQuat);

    wsSend({
      type: 'pose:update',
      inVR: inXr,
      headPos: [
        Number(camWorldPos.x.toFixed(3)),
        Number(camWorldPos.y.toFixed(3)),
        Number(camWorldPos.z.toFixed(3))
      ],
      headQuat: [
        Number(camWorldQuat.x.toFixed(3)),
        Number(camWorldQuat.y.toFixed(3)),
        Number(camWorldQuat.z.toFixed(3)),
        Number(camWorldQuat.w.toFixed(3))
      ],
      laser: laserInfo
    });
  }

  renderer.render(scene, camera);
});

connectWebSocket();
