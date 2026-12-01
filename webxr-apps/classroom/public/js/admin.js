import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ClassroomWorld, ENV_PRESETS } from './scene-shared.js';
import { LanVoiceManager } from './voice.js';

const ENV_OPTIONS = [
  { id: 'studio', label: '스튜디오 그리드', swatch: '#DCE4EE' },
  { id: 'space', label: '우주 무중력장', swatch: '#070B14' },
  { id: 'cyber', label: '다크 블루프린트', swatch: '#0EA5E9' },
  { id: 'meadow', label: '야외 잔디 광장', swatch: '#7FA66D' },
  { id: 'passthrough', label: 'MR 패스스루', swatch: '#334155' }
];

const SHAPE_OPTIONS = [
  { id: 'box', label: '정육면체 (네모)' },
  { id: 'sphere', label: '구체' },
  { id: 'cylinder', label: '원기둥' },
  { id: 'torus', label: '도넛 (토러스)' },
  { id: 'cone', label: '원뿔 (피라미드)' },
  { id: 'octahedron', label: '팔면체' },
  { id: 'none', label: '물체 숨김' }
];

const CENTER_COLORS = [
  '#0969DA',
  '#DC2626',
  '#16A34A',
  '#D97706',
  '#7C3AED',
  '#0891B2',
  '#DB2777',
  '#F8FAFC'
];

// --- DOM Elements ---
const connDotEl = document.getElementById('admin-conn-dot');
const questUrlText = document.getElementById('quest-url-text');
const btnCopyUrl = document.getElementById('btn-copy-url');
const stageStepperEl = document.getElementById('stage-stepper');
const btnFreeze = document.getElementById('btn-freeze');

const viewportBox = document.getElementById('admin-viewport');
const vpEnvTag = document.getElementById('vp-env-tag');
const vpCountTag = document.getElementById('vp-count-tag');
const btnCamIso = document.getElementById('btn-cam-iso');
const btnCamTop = document.getElementById('btn-cam-top');

const noticeForm = document.getElementById('notice-form');
const noticeInput = document.getElementById('notice-input');

const envGridEl = document.getElementById('env-grid');
const shapeGridEl = document.getElementById('shape-grid');
const centerColorPaletteEl = document.getElementById('center-color-palette');
const rangeScale = document.getElementById('range-scale');
const valScale = document.getElementById('val-scale');
const rangeHeight = document.getElementById('range-height');
const valHeight = document.getElementById('val-height');
const btnAutoRotate = document.getElementById('btn-autorotate');
const btnWireframe = document.getElementById('btn-wireframe');

const btnResetCircle = document.getElementById('btn-reset-circle');
const btnResetLine = document.getElementById('btn-reset-line');
const btnClearSignals = document.getElementById('btn-clear-signals');

const btnAdminMic = document.getElementById('btn-admin-mic');
const adminMicLabel = document.getElementById('admin-mic-label');
const btnMuteAll = document.getElementById('btn-mute-all');
const rosterListEl = document.getElementById('roster-list');
const toastEl = document.getElementById('admin-toast');

let toastTimer = null;
function showToast(text, duration = 2400) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, duration);
}

// --- Fetch Network Info for Quest URL Display ---
let questUrl = `https://${window.location.hostname}:8443`;
fetch('/api/network')
  .then((r) => r.json())
  .then((info) => {
    questUrl = info.traineeUrl || questUrl;
    questUrlText.textContent = questUrl;
  })
  .catch(() => {
    questUrlText.textContent = questUrl;
  });

btnCopyUrl.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(questUrl);
    showToast(`접속 주소를 복사했습니다: ${questUrl}`);
  } catch {
    showToast(`메타 퀘스트 주소: ${questUrl}`);
  }
});

// --- 3D Live Monitor Viewport ---
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(viewportBox.clientWidth, viewportBox.clientHeight);
viewportBox.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(
  56,
  viewportBox.clientWidth / viewportBox.clientHeight,
  0.1,
  90
);
camera.position.set(0, 4.6, 5.4);

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.target.set(0, 0.9, -1.2);
orbit.enableDamping = true;
orbit.maxPolarAngle = Math.PI * 0.49;
orbit.update();

const world = new ClassroomWorld(renderer, scene);

function resizeViewport() {
  const w = viewportBox.clientWidth || 640;
  const h = viewportBox.clientHeight || 410;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}
window.addEventListener('resize', resizeViewport);

btnCamIso.addEventListener('click', () => {
  camera.position.set(0, 4.6, 5.4);
  orbit.target.set(0, 0.9, -1.2);
  orbit.update();
});

btnCamTop.addEventListener('click', () => {
  camera.position.set(0, 9.2, -1.15);
  orbit.target.set(0, 0, -1.2);
  orbit.update();
});

// --- State ---
let ws = null;
let selfId = null;
let roomState = null;
const participantsMap = new Map();

const voice = new LanVoiceManager({
  sendSignal: (payload) => wsSend(payload),
  onStatusChange: ({ enabled, error }) => {
    if (error) showToast(error, 3400);
    adminMicLabel.textContent = enabled
      ? '강사 방송 마이크 켜짐 (송출 중)'
      : '강사 방송 마이크 켜기';
    btnAdminMic.classList.toggle('btn-danger', enabled);
    btnAdminMic.classList.toggle('btn-primary', !enabled);
    wsSend({ type: 'profile:update', micEnabled: enabled });
  },
  onSpeakingChange: ({ speaking }) => {
    wsSend({ type: 'voice:speaking', speaking });
  }
});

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
  });

  ws.addEventListener('close', () => {
    connDotEl.className = 'status-dot error';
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

      // Register this session as Instructor so it doesn't spawn a trainee cube
      wsSend({
        type: 'profile:update',
        name: '강사 (진행자)',
        role: 'instructor'
      });

      participantsMap.clear();
      for (const p of msg.snapshot.participants) {
        participantsMap.set(p.id, p);
      }

      applyRoomToUI(msg.snapshot.room);
      refreshParticipantsView();
      break;
    }

    case 'room:updated': {
      applyRoomToUI(msg.room);
      if (Array.isArray(msg.participants)) {
        participantsMap.clear();
        for (const p of msg.participants) {
          participantsMap.set(p.id, p);
        }
        refreshParticipantsView();
      }
      break;
    }

    case 'participant:joined':
    case 'participant:updated': {
      participantsMap.set(msg.participant.id, msg.participant);
      world.upsertParticipant(msg.participant);
      renderRoster();
      voice.syncPeers(Array.from(participantsMap.keys()));
      break;
    }

    case 'participant:left': {
      participantsMap.delete(msg.id);
      world.removeParticipant(msg.id);
      voice.removePeer(msg.id);
      renderRoster();
      break;
    }

    case 'pose:sync': {
      const p = participantsMap.get(msg.id);
      if (p) {
        p.head = msg.head;
        p.laser = msg.laser;
        const vrChanged = p.inVR !== msg.inVR;
        p.inVR = msg.inVR;
        world.upsertParticipant(p);
        if (vrChanged) renderRoster();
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
      refreshParticipantsView();
      break;
    }

    case 'voice:state': {
      const p = participantsMap.get(msg.id);
      if (p) {
        p.speaking = msg.speaking;
        p.micEnabled = msg.micEnabled;
        p.forceMuted = msg.forceMuted;
        world.upsertParticipant(p);
        renderRoster();
      }
      break;
    }

    case 'signal:sync': {
      const p = participantsMap.get(msg.id);
      if (p) {
        p.signal = msg.signal;
        p.signalAt = msg.signalAt;
        world.upsertParticipant(p);
        renderRoster();
        if (msg.signal === 'hand') {
          showToast(`${p.name} 교육생이 질문 손들기를 보냈습니다.`);
        } else if (msg.signal === 'help') {
          showToast(`${p.name} 교육생이 도움을 요청했습니다.`);
        }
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

function refreshParticipantsView() {
  const all = Array.from(participantsMap.values());
  world.syncParticipants(all);
  voice.syncPeers(all.map((p) => p.id));
  renderRoster();
}

// --- Render Control Grids & Sync State ---
function renderStaticControlGrids() {
  envGridEl.innerHTML = '';
  for (const item of ENV_OPTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tile-btn';
    btn.dataset.env = item.id;
    btn.innerHTML = `<span class="tile-swatch" style="background:${item.swatch}"></span><span>${item.label}</span>`;
    btn.addEventListener('click', () => {
      voice.unlockRemoteAudioPlayback();
      wsSend({ type: 'admin:setEnvironment', preset: item.id });
    });
    envGridEl.appendChild(btn);
  }

  shapeGridEl.innerHTML = '';
  for (const item of SHAPE_OPTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tile-btn';
    btn.dataset.shape = item.id;
    btn.textContent = item.label;
    btn.addEventListener('click', () => {
      voice.unlockRemoteAudioPlayback();
      wsSend({ type: 'admin:updateCenterObject', shape: item.id });
    });
    shapeGridEl.appendChild(btn);
  }

  centerColorPaletteEl.innerHTML = '';
  for (const hex of CENTER_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'color-dot-btn';
    b.dataset.color = hex;
    b.style.backgroundColor = hex;
    b.style.border = hex === '#F8FAFC' ? '1px solid #94A3B8' : '2px solid transparent';
    b.setAttribute('aria-label', `중앙 물체 색상 ${hex}`);
    b.addEventListener('click', () => {
      wsSend({ type: 'admin:updateCenterObject', color: hex });
    });
    centerColorPaletteEl.appendChild(b);
  }
}
renderStaticControlGrids();

function applyRoomToUI(room) {
  roomState = room;

  // Stage Stepper
  stageStepperEl.innerHTML = '';
  for (const st of room.stages) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `stage-step-btn${st.id === room.stageId ? ' active' : ''}`;
    b.textContent = `${st.step}. ${st.title}`;
    b.addEventListener('click', () => {
      voice.unlockRemoteAudioPlayback();
      wsSend({ type: 'admin:setStage', stageId: st.id, autoNotice: true });
    });
    stageStepperEl.appendChild(b);
  }

  // Freeze button
  btnFreeze.textContent = room.frozen ? '조작 잠금 해제' : '조작 일시정지 (집중)';
  btnFreeze.classList.toggle('btn-danger', Boolean(room.frozen));
  btnFreeze.classList.toggle('btn-dark', !room.frozen);

  // Notice input (only overwrite if not actively focused)
  if (document.activeElement !== noticeInput) {
    noticeInput.value = room.notice || '';
  }

  // Environment buttons
  for (const el of envGridEl.querySelectorAll('.tile-btn')) {
    el.classList.toggle('active', el.dataset.env === room.environment.preset);
  }
  const presetMeta = ENV_PRESETS[room.environment.preset] || ENV_PRESETS.studio;
  vpEnvTag.textContent = `배경: ${presetMeta.label}`;

  // Center object controls
  const co = room.centerObject;
  for (const el of shapeGridEl.querySelectorAll('.tile-btn')) {
    el.classList.toggle('active', el.dataset.shape === co.shape);
  }
  for (const el of centerColorPaletteEl.querySelectorAll('.color-dot-btn')) {
    el.classList.toggle('active', el.dataset.color.toLowerCase() === co.color.toLowerCase());
  }

  rangeScale.value = String(co.scale);
  valScale.textContent = `${Number(co.scale).toFixed(1)}x`;

  rangeHeight.value = String(co.height);
  valHeight.textContent = `${Number(co.height).toFixed(2)}m`;

  btnAutoRotate.classList.toggle('active', Boolean(co.autoRotate));
  btnAutoRotate.textContent = co.autoRotate ? '자동 회전 켜짐' : '자동 회전 꺼짐';

  btnWireframe.classList.toggle('active', Boolean(co.wireframe));
  btnWireframe.textContent = co.wireframe ? '와이어프레임 켜짐' : '와이어프레임 꺼짐';

  // Mute All button
  btnMuteAll.classList.toggle('btn-danger', Boolean(room.muteAll));
  btnMuteAll.textContent = room.muteAll ? '전체 음소거 해제' : '전체 교육생 음소거';

  // Apply to 3D world
  if (world.currentPreset !== room.environment.preset) {
    world.applyEnvironment(room.environment.preset);
  }
  world.updateCenterObject(co);
  world.updateStageBoard(room);
}

// --- Event Listeners for Instructor Controls ---
btnFreeze.addEventListener('click', () => {
  if (!roomState) return;
  wsSend({ type: 'admin:setFreeze', frozen: !roomState.frozen });
});

noticeForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  wsSend({ type: 'admin:setNotice', notice: noticeInput.value });
  showToast('VR 전광판 안내 문구를 업데이트했습니다.');
});

for (const qBtn of document.querySelectorAll('.quick-notice-btn')) {
  qBtn.addEventListener('click', () => {
    const msg = qBtn.dataset.msg || '';
    noticeInput.value = msg;
    wsSend({ type: 'admin:setNotice', notice: msg });
    showToast('안내 문구를 송출했습니다.');
  });
}

rangeScale.addEventListener('input', () => {
  const s = Number(rangeScale.value);
  valScale.textContent = `${s.toFixed(1)}x`;
  wsSend({ type: 'admin:updateCenterObject', scale: s });
});

rangeHeight.addEventListener('input', () => {
  const h = Number(rangeHeight.value);
  valHeight.textContent = `${h.toFixed(2)}m`;
  wsSend({ type: 'admin:updateCenterObject', height: h });
});

btnAutoRotate.addEventListener('click', () => {
  if (!roomState) return;
  wsSend({
    type: 'admin:updateCenterObject',
    autoRotate: !roomState.centerObject.autoRotate
  });
});

btnWireframe.addEventListener('click', () => {
  if (!roomState) return;
  wsSend({
    type: 'admin:updateCenterObject',
    wireframe: !roomState.centerObject.wireframe
  });
});

btnResetCircle.addEventListener('click', () => {
  wsSend({ type: 'admin:resetCubes', pattern: 'circle' });
  showToast('모든 교육생의 네모를 중앙 기준 원형으로 정렬했습니다.');
});

btnResetLine.addEventListener('click', () => {
  wsSend({ type: 'admin:resetCubes', pattern: 'line' });
  showToast('모든 교육생의 네모를 일렬로 정렬했습니다.');
});

btnClearSignals.addEventListener('click', () => {
  wsSend({ type: 'admin:clearSignals' });
});

btnAdminMic.addEventListener('click', async () => {
  voice.unlockRemoteAudioPlayback();
  if (voice.isActive()) {
    voice.disableMic();
  } else {
    await voice.enableMic();
  }
});

btnMuteAll.addEventListener('click', () => {
  if (!roomState) return;
  wsSend({ type: 'admin:muteAll', muteAll: !roomState.muteAll });
});

// --- Trainee Roster Rendering ---
function renderRoster() {
  const trainees = Array.from(participantsMap.values()).filter(
    (p) => p.role === 'trainee'
  );
  const vrCount = trainees.filter((p) => p.inVR).length;
  vpCountTag.textContent = `교육생 ${trainees.length}명 (VR ${vrCount}명)`;

  if (trainees.length === 0) {
    rosterListEl.innerHTML =
      '<div class="roster-empty">아직 접속한 교육생이 없습니다. 위 퀘스트 접속 주소로 입장하면 여기에 실시간 표시됩니다.</div>';
    return;
  }

  rosterListEl.innerHTML = '';
  for (const t of trainees) {
    const row = document.createElement('div');
    row.className = `roster-item${t.speaking ? ' is-speaking' : ''}`;

    const badges = [];
    if (t.inVR) badges.push('<span class="badge badge-vr">Quest VR</span>');
    if (t.signal === 'hand') badges.push('<span class="badge badge-hand">✋ 질문</span>');
    if (t.signal === 'check') badges.push('<span class="badge badge-check">✓ 완료</span>');
    if (t.signal === 'help') badges.push('<span class="badge badge-help">! 도움요청</span>');

    const pos = t.cube?.pos || [0, 0, 0];
    const micStateText = t.forceMuted
      ? '강사 음소거'
      : t.speaking
      ? '발화 중'
      : t.micEnabled
      ? '마이크 켜짐'
      : '마이크 꺼짐';

    row.innerHTML = `
      <div class="roster-meta">
        <span class="cube-badge" style="background:${t.color}"></span>
        <div>
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            <span class="roster-name"></span>
            ${badges.join('')}
          </div>
          <div class="roster-sub">네모 (${pos[0].toFixed(1)}, ${pos[1].toFixed(1)}, ${pos[2].toFixed(1)}) · ${micStateText}</div>
        </div>
      </div>
      <div style="display:flex; gap:6px;">
        <button type="button" class="btn btn-mute-one" style="min-height:36px; padding:0 10px; font-size:0.8rem;">
          ${t.forceMuted ? '음소거 해제' : '개별 음소거'}
        </button>
      </div>
    `;

    row.querySelector('.roster-name').textContent = t.name;
    const muteBtn = row.querySelector('.btn-mute-one');
    if (t.forceMuted) muteBtn.classList.add('btn-danger');
    muteBtn.addEventListener('click', () => {
      wsSend({
        type: 'admin:muteParticipant',
        targetId: t.id,
        forceMuted: !t.forceMuted
      });
    });

    rosterListEl.appendChild(row);
  }
}

// --- Render Loop ---
const clock = new THREE.Clock();
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.1);
  orbit.update();
  world.tick(dt, clock.elapsedTime, false);
  renderer.render(scene, camera);
}
animate();

connectWebSocket();
