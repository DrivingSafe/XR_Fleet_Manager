import * as THREE from 'three';

const SIGNAL_META = {
  hand: { badge: '✋ 질문/손들기', bg: '#D97706' },
  check: { badge: '✓ 실습 완료', bg: '#15803D' },
  help: { badge: '! 도움 요청', bg: '#DC2626' }
};

export const ENV_PRESETS = {
  studio: {
    label: '스튜디오 그리드',
    sky: '#DCE4EE',
    fog: '#DCE4EE',
    floor: '#C8D3E0',
    gridMain: '#64748B',
    gridSub: '#94A3B8',
    hemiSky: '#FFFFFF',
    hemiGround: '#94A3B8',
    hemiIntensity: 1.05,
    dirColor: '#FFFFFF',
    dirIntensity: 1.25,
    stars: false,
    transparent: false
  },
  space: {
    label: '우주 무중력장',
    sky: '#070B14',
    fog: '#070B14',
    floor: '#0F172A',
    gridMain: '#1D4ED8',
    gridSub: '#1E293B',
    hemiSky: '#93C5FD',
    hemiGround: '#0F172A',
    hemiIntensity: 0.85,
    dirColor: '#E0F2FE',
    dirIntensity: 1.35,
    stars: true,
    transparent: false
  },
  cyber: {
    label: '다크 블루프린트',
    sky: '#0D131A',
    fog: '#0D131A',
    floor: '#111923',
    gridMain: '#0EA5E9',
    gridSub: '#1E293B',
    hemiSky: '#BAE6FD',
    hemiGround: '#0F172A',
    hemiIntensity: 0.9,
    dirColor: '#F8FAFC',
    dirIntensity: 1.2,
    stars: false,
    transparent: false
  },
  meadow: {
    label: '야외 잔디 광장',
    sky: '#CBE4FF',
    fog: '#CBE4FF',
    floor: '#7FA66D',
    gridMain: '#527344',
    gridSub: '#6B8F5B',
    hemiSky: '#FFFBEB',
    hemiGround: '#4D6B3C',
    hemiIntensity: 1.1,
    dirColor: '#FFF7ED',
    dirIntensity: 1.35,
    stars: false,
    transparent: false
  },
  passthrough: {
    label: 'MR 패스스루 (투명)',
    sky: '#11161D',
    fog: null,
    floor: '#1E293B',
    gridMain: '#38BDF8',
    gridSub: '#334155',
    hemiSky: '#FFFFFF',
    hemiGround: '#64748B',
    hemiIntensity: 1.15,
    dirColor: '#FFFFFF',
    dirIntensity: 1.25,
    stars: false,
    transparent: true
  }
};

function createCenterGeometry(shape) {
  switch (shape) {
    case 'sphere':
      return new THREE.SphereGeometry(0.48, 36, 24);
    case 'cylinder':
      return new THREE.CylinderGeometry(0.42, 0.42, 0.86, 32);
    case 'torus':
      return new THREE.TorusGeometry(0.42, 0.16, 20, 48);
    case 'cone':
      return new THREE.ConeGeometry(0.48, 0.92, 28);
    case 'octahedron':
      return new THREE.OctahedronGeometry(0.54, 0);
    case 'box':
    default:
      return new THREE.BoxGeometry(0.76, 0.76, 0.76);
  }
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function createLabelSprite() {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 160;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.95, 0.3, 1);
  sprite.renderOrder = 10;
  sprite.userData.canvas = canvas;
  sprite.userData.texture = texture;
  sprite.userData.lastKey = '';
  return sprite;
}

function updateLabelSprite(sprite, { name, color, isSelf, speaking, signal, inVR }) {
  const sigInfo = signal ? SIGNAL_META[signal] : null;
  const cacheKey = `${name}|${color}|${isSelf}|${speaking}|${signal || ''}|${inVR}`;
  if (sprite.userData.lastKey === cacheKey) return;
  sprite.userData.lastKey = cacheKey;

  const canvas = sprite.userData.canvas;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Optional signal pill on top row
  if (sigInfo) {
    ctx.fillStyle = sigInfo.bg;
    drawRoundedRect(ctx, 116, 8, 280, 50, 25);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 26px "Malgun Gothic", "Apple SD Gothic Neo", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(sigInfo.badge, 256, 34);
  }

  // Name badge pill
  const pillY = sigInfo ? 68 : 48;
  ctx.fillStyle = isSelf ? '#0F172A' : 'rgba(15, 23, 42, 0.88)';
  drawRoundedRect(ctx, 46, pillY, 420, 72, 18);
  ctx.fill();

  ctx.lineWidth = speaking ? 6 : 3;
  ctx.strokeStyle = speaking ? '#22C55E' : color;
  ctx.stroke();

  // Color dot
  ctx.beginPath();
  ctx.arc(88, pillY + 36, 13, 0, Math.PI * 2);
  ctx.fillStyle = speaking ? '#22C55E' : color;
  ctx.fill();

  // Label text
  const tag = isSelf ? `${name} (나)` : name;
  const suffix = inVR ? ' · VR' : '';
  ctx.fillStyle = '#F8FAFC';
  ctx.font = '700 28px "Malgun Gothic", "Apple SD Gothic Neo", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${tag}${suffix}`, 114, pillY + 37, 330);

  sprite.userData.texture.needsUpdate = true;
}

export class ClassroomWorld {
  constructor(renderer, scene) {
    this.renderer = renderer;
    this.scene = scene;
    this.selfId = null;

    this.root = new THREE.Group();
    this.scene.add(this.root);

    // Lighting
    this.hemiLight = new THREE.HemisphereLight('#FFFFFF', '#94A3B8', 1.05);
    this.hemiLight.position.set(0, 8, 0);
    this.scene.add(this.hemiLight);

    this.dirLight = new THREE.DirectionalLight('#FFFFFF', 1.25);
    this.dirLight.position.set(4, 8, 5);
    this.scene.add(this.dirLight);

    // Floor & Spatial Grid
    const floorGeo = new THREE.CircleGeometry(16, 64);
    floorGeo.rotateX(-Math.PI / 2);
    this.floorMat = new THREE.MeshStandardMaterial({
      color: '#C8D3E0',
      roughness: 0.88,
      metalness: 0.05
    });
    this.floorMesh = new THREE.Mesh(floorGeo, this.floorMat);
    this.floorMesh.position.y = -0.005;
    this.root.add(this.floorMesh);

    this.gridHelper = new THREE.GridHelper(24, 24, '#64748B', '#94A3B8');
    this.gridHelper.position.y = 0.002;
    this.root.add(this.gridHelper);

    // Starfield for 'space' preset (procedural, offline)
    this.starPoints = this.#createStarfield();
    this.starPoints.visible = false;
    this.root.add(this.starPoints);

    // Central Stage Pedestal at (0, 0, -1.2)
    this.stageCenter = new THREE.Vector3(0, 0, -1.2);
    this.#buildPedestal();

    // Controllable Center Object
    this.centerState = {
      shape: 'box',
      color: '#0969DA',
      scale: 1.0,
      wireframe: false,
      autoRotate: true,
      height: 1.35
    };
    this.centerMesh = null;
    this.centerOutline = null;
    this.#rebuildCenterObject();

    // Floating 3D Classroom Stage Board at (0, 2.75, -3.5)
    this.boardCanvas = document.createElement('canvas');
    this.boardCanvas.width = 1024;
    this.boardCanvas.height = 360;
    this.boardTexture = new THREE.CanvasTexture(this.boardCanvas);
    this.boardTexture.colorSpace = THREE.SRGBColorSpace;
    const boardGeo = new THREE.PlaneGeometry(3.4, 1.2);
    const boardMat = new THREE.MeshBasicMaterial({
      map: this.boardTexture,
      transparent: true
    });
    this.boardMesh = new THREE.Mesh(boardGeo, boardMat);
    this.boardMesh.position.set(0, 2.72, -3.5);
    this.root.add(this.boardMesh);

    // Participant Visual Entities: id -> { cubeGroup, cubeMesh, cubeEdges, speakingRing, dropLine, labelSprite, headGroup, laserLine, data }
    this.entities = new Map();
    this.currentPreset = 'studio';
    this.applyEnvironment('studio');
  }

  setSelfId(id) {
    this.selfId = id;
  }

  #createStarfield() {
    const count = 700;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const r = 18 + Math.random() * 28;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = Math.abs(r * Math.cos(phi)) + 1.5;
      positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      color: '#E2E8F0',
      size: 0.14,
      sizeAttenuation: true
    });
    return new THREE.Points(geo, mat);
  }

  #buildPedestal() {
    const pedGroup = new THREE.Group();
    pedGroup.position.copy(this.stageCenter);

    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(0.85, 0.95, 0.14, 40),
      new THREE.MeshStandardMaterial({
        color: '#1E293B',
        roughness: 0.45,
        metalness: 0.3
      })
    );
    base.position.y = 0.07;
    pedGroup.add(base);

    // Alignment collaboration ring (2.1m radius) so trainees can align cubes around it
    const ringGeo = new THREE.RingGeometry(2.05, 2.13, 64);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#0969DA',
      transparent: true,
      opacity: 0.35,
      side: THREE.DoubleSide
    });
    const collabRing = new THREE.Mesh(ringGeo, ringMat);
    collabRing.position.y = 0.008;
    pedGroup.add(collabRing);

    this.pedestalGroup = pedGroup;
    this.root.add(pedGroup);
  }

  applyEnvironment(presetKey) {
    const cfg = ENV_PRESETS[presetKey] || ENV_PRESETS.studio;
    this.currentPreset = presetKey;

    if (cfg.transparent) {
      this.scene.background = null;
      this.scene.fog = null;
      this.renderer.setClearColor('#0F172A', 0);
      this.floorMesh.material.transparent = true;
      this.floorMesh.material.opacity = 0.22;
    } else {
      this.scene.background = new THREE.Color(cfg.sky);
      this.scene.fog = cfg.fog ? new THREE.Fog(cfg.fog, 14, 34) : null;
      this.renderer.setClearColor(cfg.sky, 1);
      this.floorMesh.material.transparent = false;
      this.floorMesh.material.opacity = 1;
    }

    this.floorMesh.material.color.set(cfg.floor);
    this.floorMesh.material.needsUpdate = true;

    this.hemiLight.color.set(cfg.hemiSky);
    this.hemiLight.groundColor.set(cfg.hemiGround);
    this.hemiLight.intensity = cfg.hemiIntensity;

    this.dirLight.color.set(cfg.dirColor);
    this.dirLight.intensity = cfg.dirIntensity;

    this.root.remove(this.gridHelper);
    this.gridHelper.geometry.dispose();
    this.gridHelper = new THREE.GridHelper(24, 24, cfg.gridMain, cfg.gridSub);
    this.gridHelper.position.y = 0.002;
    this.root.add(this.gridHelper);

    this.starPoints.visible = cfg.stars;
  }

  updateCenterObject(nextState) {
    const shapeChanged = this.centerState.shape !== nextState.shape;
    this.centerState = { ...this.centerState, ...nextState };

    if (shapeChanged || !this.centerMesh) {
      this.#rebuildCenterObject();
      return;
    }

    if (this.centerState.shape === 'none') {
      this.centerMesh.visible = false;
      return;
    }

    this.centerMesh.visible = true;
    this.centerMesh.material.color.set(this.centerState.color);
    this.centerMesh.material.wireframe = Boolean(this.centerState.wireframe);
    this.centerMesh.scale.setScalar(this.centerState.scale);
    this.centerMesh.position.set(
      this.stageCenter.x,
      this.centerState.height,
      this.stageCenter.z
    );
  }

  #rebuildCenterObject() {
    if (this.centerMesh) {
      this.root.remove(this.centerMesh);
      this.centerMesh.geometry.dispose();
      this.centerMesh.material.dispose();
      this.centerMesh = null;
    }

    if (this.centerState.shape === 'none') return;

    const geo = createCenterGeometry(this.centerState.shape);
    const mat = new THREE.MeshStandardMaterial({
      color: this.centerState.color,
      roughness: 0.28,
      metalness: 0.18,
      wireframe: Boolean(this.centerState.wireframe)
    });
    this.centerMesh = new THREE.Mesh(geo, mat);
    this.centerMesh.position.set(
      this.stageCenter.x,
      this.centerState.height,
      this.stageCenter.z
    );
    this.centerMesh.scale.setScalar(this.centerState.scale);
    this.root.add(this.centerMesh);
  }

  updateStageBoard(room) {
    if (!room) return;
    const stage =
      room.stages?.find((s) => s.id === room.stageId) || {
        step: 1,
        title: '실습 대기',
        instruction: ''
      };

    const ctx = this.boardCanvas.getContext('2d');
    const w = this.boardCanvas.width;
    const h = this.boardCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Panel background
    ctx.fillStyle = 'rgba(15, 23, 42, 0.94)';
    drawRoundedRect(ctx, 8, 8, w - 16, h - 16, 26);
    ctx.fill();

    ctx.lineWidth = 4;
    ctx.strokeStyle = room.frozen ? '#EF4444' : '#38BDF8';
    ctx.stroke();

    // Step pill
    ctx.fillStyle = '#0969DA';
    drawRoundedRect(ctx, 42, 38, 210, 52, 12);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 26px "Malgun Gothic", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`단계 ${stage.step} / ${room.stages?.length || 4}`, 147, 65);

    // Stage Title
    ctx.fillStyle = '#F8FAFC';
    ctx.font = '700 40px "Malgun Gothic", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(stage.title, 274, 65);

    // Status Pills (Right side)
    const freezeText = room.frozen ? '조작 일시정지' : '네모 조작 가능';
    ctx.fillStyle = room.frozen ? '#DC2626' : '#15803D';
    drawRoundedRect(ctx, w - 260, 38, 218, 52, 12);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 24px "Malgun Gothic", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(freezeText, w - 151, 65);

    // Divider
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.26)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(42, 114);
    ctx.lineTo(w - 42, 114);
    ctx.stroke();

    // Instructor live notice (2-line wrap)
    const notice = room.notice || stage.instruction || '';
    ctx.fillStyle = '#E2E8F0';
    ctx.font = '600 31px "Malgun Gothic", sans-serif';
    ctx.textAlign = 'left';
    const maxWidth = w - 88;
    const chars = Array.from(notice);
    let line1 = '';
    let line2 = '';
    for (const ch of chars) {
      if (!line2 && ctx.measureText(line1 + ch).width < maxWidth) {
        line1 += ch;
      } else {
        line2 += ch;
      }
    }
    ctx.fillText(line1, 44, 176);
    if (line2) {
      ctx.fillText(line2, 44, 224, maxWidth);
    }

    // Bottom hint bar
    ctx.fillStyle = '#94A3B8';
    ctx.font = '500 23px "Malgun Gothic", sans-serif';
    const micHint = room.muteAll
      ? '현재 강사가 전체 음소거 모드를 활성화했습니다.'
      : '트리거로 내 네모를 집어 이동 · 스틱으로 회전/이동 · 마이크로 동료와 대화';
    ctx.fillText(micHint, 44, 306);

    this.boardTexture.needsUpdate = true;
  }

  syncParticipants(participants) {
    const activeIds = new Set();
    for (const p of participants) {
      activeIds.add(p.id);
      this.upsertParticipant(p);
    }
    for (const existingId of this.entities.keys()) {
      if (!activeIds.has(existingId)) {
        this.removeParticipant(existingId);
      }
    }
  }

  upsertParticipant(p) {
    // Instructor does not need a trainee practice cube, only voice/presence
    if (p.role === 'instructor') {
      if (this.entities.has(p.id)) {
        this.removeParticipant(p.id);
      }
      return;
    }

    let ent = this.entities.get(p.id);
    if (!ent) {
      ent = this.#createParticipantEntity(p);
      this.entities.set(p.id, ent);
    }

    ent.data = p;
    const isSelf = p.id === this.selfId;

    // Cube appearance & target transform
    ent.cubeMat.color.set(p.color);
    ent.edgeMat.color.set(p.cube?.grabbed ? '#FFFFFF' : isSelf ? '#F8FAFC' : p.color);
    ent.targetCubePos.set(
      p.cube?.pos?.[0] ?? 0,
      p.cube?.pos?.[1] ?? 0.95,
      p.cube?.pos?.[2] ?? 0
    );
    ent.targetCubeRotY = p.cube?.rotY ?? 0;
    ent.targetCubeScale = p.cube?.scale ?? 1.0;

    if (!ent.initialized) {
      ent.cubeGroup.position.copy(ent.targetCubePos);
      ent.cubeMesh.rotation.y = ent.targetCubeRotY;
      ent.initialized = true;
    }

    // Head avatar (hidden for self in 1st-person view so it never blocks camera)
    ent.headGroup.visible = !isSelf;
    if (p.head?.pos) {
      ent.targetHeadPos.set(p.head.pos[0], p.head.pos[1], p.head.pos[2]);
    }
    if (p.head?.quat) {
      ent.targetHeadQuat.set(
        p.head.quat[0],
        p.head.quat[1],
        p.head.quat[2],
        p.head.quat[3]
      );
    }
    ent.headMat.color.set(p.color);

    // Remote controller pointer laser
    const showRemoteLaser = !isSelf && Boolean(p.laser?.active);
    ent.laserLine.visible = showRemoteLaser;
    if (showRemoteLaser && p.laser?.origin && p.laser?.target) {
      const posArr = ent.laserLine.geometry.attributes.position.array;
      posArr[0] = p.laser.origin[0];
      posArr[1] = p.laser.origin[1];
      posArr[2] = p.laser.origin[2];
      posArr[3] = p.laser.target[0];
      posArr[4] = p.laser.target[1];
      posArr[5] = p.laser.target[2];
      ent.laserLine.geometry.attributes.position.needsUpdate = true;
      ent.laserLine.material.color.set(p.color);
    }

    // Speaking ring & nameplate
    ent.speakingRing.visible = Boolean(p.speaking);
    updateLabelSprite(ent.labelSprite, {
      name: p.name,
      color: p.color,
      isSelf,
      speaking: Boolean(p.speaking),
      signal: p.signal,
      inVR: Boolean(p.inVR)
    });
  }

  #createParticipantEntity(p) {
    const cubeGroup = new THREE.Group();
    const cubeGeo = new THREE.BoxGeometry(0.42, 0.42, 0.42);
    const cubeMat = new THREE.MeshStandardMaterial({
      color: p.color,
      roughness: 0.32,
      metalness: 0.12
    });
    const cubeMesh = new THREE.Mesh(cubeGeo, cubeMat);
    cubeMesh.userData.ownerId = p.id;
    cubeGroup.add(cubeMesh);

    const edgesGeo = new THREE.EdgesGeometry(cubeGeo);
    const edgeMat = new THREE.LineBasicMaterial({ color: '#FFFFFF' });
    const cubeEdges = new THREE.LineSegments(edgesGeo, edgeMat);
    cubeMesh.add(cubeEdges);

    // Speaking ring around the personal cube
    const ringGeo = new THREE.RingGeometry(0.34, 0.41, 36);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#22C55E',
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.88
    });
    const speakingRing = new THREE.Mesh(ringGeo, ringMat);
    speakingRing.position.y = -0.22;
    speakingRing.visible = false;
    cubeGroup.add(speakingRing);

    const labelSprite = createLabelSprite();
    labelSprite.position.set(0, 0.44, 0);
    cubeGroup.add(labelSprite);

    this.root.add(cubeGroup);

    // Vertical floor drop-line for crisp depth perception in VR
    const dropPositions = new Float32Array([0, 0, 0, 0, 0, 0]);
    const dropGeo = new THREE.BufferGeometry();
    dropGeo.setAttribute('position', new THREE.BufferAttribute(dropPositions, 3));
    const dropLine = new THREE.Line(
      dropGeo,
      new THREE.LineBasicMaterial({
        color: p.color,
        transparent: true,
        opacity: 0.42
      })
    );
    this.root.add(dropLine);

    // Head / Visor Avatar for remote participants
    const headGroup = new THREE.Group();
    const headMat = new THREE.MeshStandardMaterial({
      color: p.color,
      roughness: 0.4,
      metalness: 0.15
    });
    const headShell = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.14, 0.18), headMat);
    const visor = new THREE.Mesh(
      new THREE.BoxGeometry(0.2, 0.07, 0.03),
      new THREE.MeshBasicMaterial({ color: '#0F172A' })
    );
    visor.position.set(0, 0.01, -0.095);
    headGroup.add(headShell, visor);
    this.root.add(headGroup);

    // Remote controller pointer laser
    const laserPositions = new Float32Array(6);
    const laserGeo = new THREE.BufferGeometry();
    laserGeo.setAttribute('position', new THREE.BufferAttribute(laserPositions, 3));
    const laserLine = new THREE.Line(
      laserGeo,
      new THREE.LineBasicMaterial({
        color: p.color,
        transparent: true,
        opacity: 0.85
      })
    );
    laserLine.visible = false;
    laserLine.frustumCulled = false;
    this.root.add(laserLine);

    return {
      data: p,
      initialized: false,
      cubeGroup,
      cubeMesh,
      cubeMat,
      cubeEdges,
      edgeMat,
      speakingRing,
      labelSprite,
      dropLine,
      headGroup,
      headMat,
      laserLine,
      targetCubePos: new THREE.Vector3(),
      targetCubeRotY: 0,
      targetCubeScale: 1,
      targetHeadPos: new THREE.Vector3(0, 1.6, 1.5),
      targetHeadQuat: new THREE.Quaternion()
    };
  }

  getSelfEntity() {
    if (!this.selfId) return null;
    return this.entities.get(this.selfId) || null;
  }

  removeParticipant(id) {
    const ent = this.entities.get(id);
    if (!ent) return;
    this.root.remove(ent.cubeGroup);
    this.root.remove(ent.dropLine);
    this.root.remove(ent.headGroup);
    this.root.remove(ent.laserLine);
    this.entities.delete(id);
  }

  tick(dt, elapsed, localControlActive = false) {
    if (this.centerMesh && this.centerMesh.visible && this.centerState.autoRotate) {
      this.centerMesh.rotation.y += dt * 0.65;
      this.centerMesh.rotation.x = Math.sin(elapsed * 0.9) * 0.14;
    }

    const lerpAlpha = Math.min(1, dt * 14);
    for (const [id, ent] of this.entities.entries()) {
      const isLocalDragging = id === this.selfId && localControlActive;
      if (!isLocalDragging) {
        ent.cubeGroup.position.lerp(ent.targetCubePos, lerpAlpha);
        ent.cubeMesh.rotation.y +=
          (ent.targetCubeRotY - ent.cubeMesh.rotation.y) * lerpAlpha;
        const nextScale =
          ent.cubeMesh.scale.x +
          (ent.targetCubeScale - ent.cubeMesh.scale.x) * lerpAlpha;
        ent.cubeMesh.scale.setScalar(nextScale);
      }

      // Update floor drop-line
      const cp = ent.cubeGroup.position;
      const arr = ent.dropLine.geometry.attributes.position.array;
      arr[0] = cp.x;
      arr[1] = cp.y - 0.21;
      arr[2] = cp.z;
      arr[3] = cp.x;
      arr[4] = 0.01;
      arr[5] = cp.z;
      ent.dropLine.geometry.attributes.position.needsUpdate = true;

      if (ent.speakingRing.visible) {
        const pulse = 1 + Math.sin(elapsed * 9) * 0.12;
        ent.speakingRing.scale.setScalar(pulse);
      }

      if (ent.headGroup.visible) {
        ent.headGroup.position.lerp(ent.targetHeadPos, lerpAlpha);
        ent.headGroup.quaternion.slerp(ent.targetHeadQuat, lerpAlpha);
      }
    }
  }
}
