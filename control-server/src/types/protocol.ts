/**
 * Meta Quest 원격 관제 시스템 v1.0 — 공통 통신 프로토콜 정의
 *
 * 이 파일이 Control Server 측의 단일 진실 공급원(Single Source of Truth)이다.
 * Quest Agent(Kotlin) 측 대응 파일: quest-agent/app/src/main/java/com/questmdm/agent/protocol/Protocol.kt
 * 상세 명세: docs/ARCHITECTURE.md
 *
 * 전송 방식: WebSocket Text Frame, 1 frame = 1 JSON object (UTF-8)
 */

// ─────────────────────────────────────────────────────────────
// 공통 상수
// ─────────────────────────────────────────────────────────────

export const PROTOCOL_VERSION = '1.0' as const;

/** Agent → Server Telemetry 송신 주기 */
export const TELEMETRY_INTERVAL_MS = 3_000;

/** CommandRouter: Agent ACK 대기 시간. 초과 시 ADB 폴백 */
export const COMMAND_ACK_TIMEOUT_MS = 3_000;

/** 마지막 통신(Telemetry·프레임·Pong) 수신 후 이 시간이 지나면 OFFLINE 판정 */
export const DEVICE_OFFLINE_TIMEOUT_MS = 20_000;

/** 전체 기기 대상 지정자 */
export const TARGET_ALL = 'ALL' as const;

/** Wi-Fi RSSI 측정 불가 시 Agent 가 보내는 값 (Android WifiInfo.INVALID_RSSI) */
export const INVALID_RSSI = -127;

/** Agent ↔ Unity 앱 로컬 IPC 포트 (127.0.0.1 전용) */
export const LOCAL_SDK_PORT = 29000;

// ─────────────────────────────────────────────────────────────
// 1. TELEMETRY (Quest Agent → Control Server, 3초 주기)
// ─────────────────────────────────────────────────────────────

export interface DeviceInfo {
  /** ADB 시리얼 (예: "1WMHH812345678"). ADB 폴백 시 기기 식별 키 */
  serial: string;
  /** 현재 Wi-Fi IPv4. 무선 ADB 접속 주소로 사용 */
  ip: string;
  /** 관리자 지정 별칭 (예: "Quest-01") */
  alias: string;
  /** 배터리 잔량 0~100 (%) */
  battery: number;
  isCharging: boolean;
  /** 실시간 충전 전력 (W) */
  chargeWatts?: number;
  /** 충전기 협상 최대 전력 (W) */
  chargeMaxWatts?: number;
  /** 충전 전원 종류 */
  chargeSource?: 'AC' | 'USB' | 'WIRELESS';
  /** 배터리 변화 속도 (%/시간, 양수=충전, 음수=방전) */
  batteryRatePerHour?: number;
  /** 배터리 온도 (°C, 소수점 1자리) */
  temperature: number;
  /** Wi-Fi 신호 세기 (dBm). 측정 불가 시 INVALID_RSSI(-127) */
  wifiRssi: number;
  /** 화면 켜짐(착용/활성) 여부 */
  screenOn?: boolean;
  /** 메모리 사용률 (%) */
  ramUsedPct?: number;
  /** 내부 저장공간 여유 용량 (GB) */
  storageFreeGb?: number;
  /** Wi-Fi 링크 속도 (Mbps) */
  wifiLinkMbps?: number;
  /** Wi-Fi 주파수 (MHz, 5000대=5GHz, 2400대=2.4GHz) */
  wifiFreqMhz?: number;
  /** 미디어 볼륨 (%) */
  volumePct?: number;
  /** 화면 밝기 (%) */
  brightnessPct?: number;
  /** 제조사 (Build.MANUFACTURER) */
  manufacturer?: string;
  /** 모델명 (Build.MODEL) */
  model?: string;
  /** 프로비저닝으로 명시 지정된 기기 종류 */
  deviceType?: string;
  /** 설치된 Agent 앱 버전 (예: 1.1.0) */
  agentVersion?: string;
}

export interface AppState {
  /** 현재 최상단(포그라운드) 패키지명. 판정 불가 시 "" */
  foregroundPackage: string;
  /** Soft Kiosk 활성화 여부 */
  kioskLocked: boolean;
  /** Unity SDK(QuestMdmClient) 가 127.0.0.1:29000에 연결되어 Ping 중인지 여부 */
  sdkConnected: boolean;
}

export interface TelemetryMessage {
  type: 'TELEMETRY';
  /** Unix epoch **초** 단위 */
  timestamp: number;
  device: DeviceInfo;
  appState: AppState;
}

// ─────────────────────────────────────────────────────────────
// 2. COMMAND (Control Server → Quest Agent)
// ─────────────────────────────────────────────────────────────

export const COMMAND_ACTIONS = [
  'LAUNCH_APP',
  'OPEN_URL',
  'STOP_APP',
  'SET_KIOSK',
  'SET_MIRROR',
  'SET_ALIAS',
  'SET_VOLUME',
  'SET_BRIGHTNESS',
  'LIST_APPS',
  'CLEAR_MEMORY',
  'WAKE_UP',
  'SLEEP',
  'SET_KEEP_AWAKE',
  'SET_GUARDIAN',
  'SET_ATTENTION',
  'CONFIGURE_SERVER',
  'CLOSE_POPUPS',
  'REBOOT_DEVICE',
  'SHUTDOWN_DEVICE',
] as const;

export type CommandAction = (typeof COMMAND_ACTIONS)[number];

/**
 * 명령 대상.
 *  - "ALL"               : 연결된 전체 기기
 *  - "<serial>"          : 단일 기기
 *  - ["<serial>", ...]   : 복수 기기
 */
export type CommandTarget = typeof TARGET_ALL | string | string[];

export interface CommandParams {
  /** LAUNCH_APP / STOP_APP / SET_KIOSK 대상 패키지 */
  packageName?: string;
  /** SET_KIOSK: 필수. LAUNCH_APP: 선택 (true=실행과 동시에 Kiosk 고정, false=Kiosk 해제) */
  enableKiosk?: boolean;
  /** LAUNCH_APP: 선택. Unity SDK 연결 시 해당 씬 인덱스로 전환 */
  sceneIndex?: number;
  /** OPEN_URL: 브라우저로 열 WebXR / 웹 주소 (예: https://10.130.45.137:8443) */
  url?: string;
  /** OPEN_URL: Agent 내장 http://localhost:29080 보안 터널로 자체서명 인증서 경고 우회 여부 (기본 true) */
  useLocalTunnel?: boolean;
  /** OPEN_URL: URL 쿼리에 ?name=<기기별칭>&autojoin=1 자동 부착 여부 (기본 true) */
  appendAlias?: boolean;
  /** SET_MIRROR: 미러링 활성 여부 */
  enabled?: boolean;
  /** SET_MIRROR: 초당 프레임 (기본 1, 집중 보기 10) */
  fps?: number;
  /** SET_MIRROR: 가로 해상도 (기본 320, 집중 보기 640) */
  width?: number;
  /** SET_MIRROR: 세로 해상도 (기본 180, 집중 보기 360) */
  height?: number;
  /** SET_MIRROR: JPEG 품질 1~100 (기본 50) */
  quality?: number;
  /** SET_MIRROR: 양안(true) 전송 여부. 기본 false(좌안 단안만 크롭 전송해 대역폭 절감) */
  stereo?: boolean;
  /** SET_ALIAS: 기기 별칭 변경 */
  alias?: string;
  /** SET_VOLUME: 미디어 볼륨 0~100 (%) */
  volumePct?: number;
  /** SET_BRIGHTNESS: 화면 밝기 0~100 (%) */
  brightnessPct?: number;
  /** SET_ATTENTION: 강사 안내/일시정지 오버레이 문구 */
  message?: string;
  /** CLOSE_POPUPS: true 면 홈 화면으로 이동 */
  goHome?: boolean;
  /** CONFIGURE_SERVER: 기본 관제 PC WebSocket URL */
  serverUrl?: string;
  /** CONFIGURE_SERVER: 기기에 기억시킬 다중 관제 PC WebSocket URL 목록 */
  serverHistory?: string[];
  /** CONFIGURE_SERVER: serverUrl 변경 시 즉시 재접속 여부 */
  reconnect?: boolean;
}

export interface CommandMessage {
  type: 'COMMAND';
  /** UUID v4. ACK 매칭 키 */
  commandId: string;
  target: CommandTarget;
  action: CommandAction;
  params: CommandParams;
}

// ─────────────────────────────────────────────────────────────
// 3. COMMAND_ACK (Quest Agent → Control Server) — v1.0 확장 메시지
//    CommandRouter 의 "Agent 우선 → 3초 타임아웃 시 ADB 폴백" 판정에 필수.
// ─────────────────────────────────────────────────────────────

/**
 * SUCCESS     : Agent 가 처리 완료
 * FAILED      : Agent 가 시도했으나 실패 → Router 가 ADB 폴백 가능 여부 판단
 * UNSUPPORTED : Agent 권한으로 불가능 (force-stop, reboot 등) → 즉시 ADB 폴백
 * (ACK 미수신 3초 경과 = TIMEOUT → ADB 폴백)
 */
export type CommandAckStatus = 'SUCCESS' | 'FAILED' | 'UNSUPPORTED';

export interface CommandAckMessage {
  type: 'COMMAND_ACK';
  commandId: string;
  serial: string;
  action: CommandAction | string;
  status: CommandAckStatus;
  message: string;
  /** Unix epoch 초 */
  timestamp: number;
}

export interface FrameMessage {
  type: 'FRAME';
  serial: string;
  timestamp: number;
  width: number;
  height: number;
  /** Base64 인코딩된 JPEG 이미지 */
  data: string;
}

// ─────────────────────────────────────────────────────────────
// 메시지 유니온
// ─────────────────────────────────────────────────────────────

export type AgentToServerMessage = TelemetryMessage | CommandAckMessage | FrameMessage;
export type ServerToAgentMessage = CommandMessage;

// ─────────────────────────────────────────────────────────────
// 실행 경로 매트릭스 (CommandRouter 가 참조)
// ─────────────────────────────────────────────────────────────

export type ExecutionPath =
  /** Agent 전용. ADB 대체 수단 없음 */
  | 'AGENT_ONLY'
  /** Agent 우선, TIMEOUT/FAILED/UNSUPPORTED 시 ADB 폴백 */
  | 'AGENT_THEN_ADB'
  /** Agent 에 ACK 만 받고(UNSUPPORTED 예상) 즉시 ADB 실행 */
  | 'ADB_PREFERRED';

export const EXECUTION_MATRIX: Record<CommandAction, ExecutionPath> = {
  LAUNCH_APP: 'AGENT_THEN_ADB',
  OPEN_URL: 'AGENT_THEN_ADB',
  STOP_APP: 'AGENT_THEN_ADB',
  SET_KIOSK: 'AGENT_ONLY',
  SET_MIRROR: 'AGENT_ONLY',
  SET_ALIAS: 'AGENT_ONLY',
  SET_VOLUME: 'AGENT_THEN_ADB',
  SET_BRIGHTNESS: 'AGENT_THEN_ADB',
  LIST_APPS: 'AGENT_ONLY',
  CLEAR_MEMORY: 'AGENT_ONLY',
  WAKE_UP: 'AGENT_THEN_ADB',
  SLEEP: 'AGENT_THEN_ADB',
  SET_KEEP_AWAKE: 'AGENT_THEN_ADB',
  SET_GUARDIAN: 'ADB_PREFERRED',
  SET_ATTENTION: 'AGENT_ONLY',
  CONFIGURE_SERVER: 'AGENT_THEN_ADB',
  CLOSE_POPUPS: 'ADB_PREFERRED',
  REBOOT_DEVICE: 'ADB_PREFERRED',
  SHUTDOWN_DEVICE: 'ADB_PREFERRED',
};

export const QUEST_WAKE_SHELL =
  'am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null 2>&1 || true; ' +
  'am broadcast -a com.oculus.vrpowermanager.automation_disable >/dev/null 2>&1 || true; ' +
  'settings put global stay_on_while_plugged_in 7; ' +
  'settings put system screen_off_timeout 86400000; ' +
  'settings put secure sleep_timeout 86400000; ' +
  'input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true; ' +
  'sleep 0.3; ' +
  'if dumpsys power 2>/dev/null | grep -Eq "mWakefulness=(Asleep|Dozing)"; then input keyevent KEYCODE_POWER >/dev/null 2>&1 || true; fi';

/** ADB 폴백 시 실행할 shell 명령 (Phase 2 AdbBackupExecutor 에서 사용) */
export function adbFallbackShell(action: CommandAction, params: CommandParams): string | null {
  const pkg = params.packageName;
  switch (action) {
    case 'LAUNCH_APP':
      return pkg ? `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1` : null;
    case 'OPEN_URL': {
      const rawUrl = params.url?.trim();
      if (!rawUrl || !/^https?:\/\/[^\s'"]+$/i.test(rawUrl)) return null;
      const safe = rawUrl.replace(/'/g, `'\\''`);
      const postLaunch = /^https:/i.test(rawUrl)
        ? '; (sleep 2.2; input text thisisunsafe; sleep 2.0; input keyevent 62; sleep 1.8; input keyevent 62) >/dev/null 2>&1 &'
        : '; (sleep 2.2; input keyevent 62; sleep 2.0; input keyevent 62) >/dev/null 2>&1 &';
      return `am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null 2>&1; input keyevent KEYCODE_WAKEUP; am start -a android.intent.action.VIEW -d '${safe}' --es com.android.browser.application_id com.questmdm.agent com.oculus.browser${postLaunch}`;
    }
    case 'STOP_APP':
      return pkg ? `am force-stop ${pkg}` : null;
    case 'SET_VOLUME': {
      if (params.volumePct === undefined || !Number.isFinite(params.volumePct)) return null;
      const clamped = Math.min(100, Math.max(0, params.volumePct));
      const step = Math.round((clamped / 100) * 15);
      return `cmd media_session volume --stream 3 --set ${step}`;
    }
    case 'SET_BRIGHTNESS': {
      if (params.brightnessPct === undefined || !Number.isFinite(params.brightnessPct)) return null;
      const clamped = Math.min(100, Math.max(0, params.brightnessPct));
      const raw = Math.round((clamped / 100) * 255);
      const frac = (clamped / 100).toFixed(2);
      return `cmd display set-brightness ${frac} 2>/dev/null; settings put system screen_brightness_mode 0 && settings put system screen_brightness ${raw} && settings put system screen_brightness_float ${frac}`;
    }
    case 'WAKE_UP':
      return QUEST_WAKE_SHELL;
    case 'SLEEP':
      return 'am broadcast -a com.oculus.vrpowermanager.prox_open >/dev/null 2>&1; input keyevent KEYCODE_SLEEP';
    case 'SET_KEEP_AWAKE':
      return params.enabled === false
        ? 'am broadcast -a com.oculus.vrpowermanager.automation_enable >/dev/null 2>&1 || true; am broadcast -a com.oculus.vrpowermanager.prox_open >/dev/null 2>&1 || true; settings put global stay_on_while_plugged_in 0; settings put system screen_off_timeout 180000; settings put secure sleep_timeout 180000'
        : QUEST_WAKE_SHELL;
    case 'SET_GUARDIAN':
      return params.enabled === false
        ? 'setprop debug.oculus.guardian_pause 1 && echo "guardian=off (pause=$(getprop debug.oculus.guardian_pause))"'
        : 'setprop debug.oculus.guardian_pause 0 && echo "guardian=on (pause=$(getprop debug.oculus.guardian_pause))"';
    case 'CLOSE_POPUPS':
      return params.goHome
        ? 'am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1; input keyevent KEYCODE_HOME'
        : 'am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1; input keyevent KEYCODE_BACK';
    case 'CONFIGURE_SERVER': {
      const url = params.serverUrl?.trim();
      const hist = Array.isArray(params.serverHistory)
        ? params.serverHistory.filter((u) => /^wss?:\/\/[^\s'"]+$/i.test(u)).join(',')
        : '';
      if (!url && !hist) return null;
      if (url && !/^wss?:\/\/[^\s'"]+$/i.test(url)) return null;
      const urlArg = url ? ` --es serverUrl '${url.replace(/'/g, `'\\''`)}'` : '';
      const histArg = hist ? ` --es serverHistory '${hist.replace(/'/g, `'\\''`)}'` : '';
      return `am broadcast -a com.questmdm.agent.action.PROVISION -n com.questmdm.agent/.receiver.BootReceiver -f 0x00000020${urlArg}${histArg}`;
    }
    case 'REBOOT_DEVICE':
      return 'reboot';
    case 'SHUTDOWN_DEVICE':
      return 'svc power shutdown 2>/dev/null || reboot -p 2>/dev/null || setprop sys.powerctl shutdown';
    case 'SET_KIOSK':
    case 'SET_MIRROR':
    case 'SET_ALIAS':
    case 'SET_ATTENTION':
    case 'LIST_APPS':
    case 'CLEAR_MEMORY':
      return null; // Agent 전용 — ADB 대체 불가
  }
}

// ─────────────────────────────────────────────────────────────
// 런타임 검증 (신뢰할 수 없는 WebSocket 입력 파싱용)
// ─────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

export function isCommandAction(v: unknown): v is CommandAction {
  return isStr(v) && (COMMAND_ACTIONS as readonly string[]).includes(v);
}

export function isTelemetryMessage(v: unknown): v is TelemetryMessage {
  if (!isObj(v) || v.type !== 'TELEMETRY' || !isNum(v.timestamp)) return false;
  const d = v.device;
  const a = v.appState;
  return (
    isObj(d) &&
    isStr(d.serial) && d.serial.length > 0 &&
    isStr(d.ip) &&
    isStr(d.alias) &&
    isNum(d.battery) &&
    isBool(d.isCharging) &&
    isNum(d.temperature) &&
    isNum(d.wifiRssi) &&
    (d.screenOn === undefined || isBool(d.screenOn)) &&
    (d.ramUsedPct === undefined || isNum(d.ramUsedPct)) &&
    (d.storageFreeGb === undefined || isNum(d.storageFreeGb)) &&
    (d.wifiLinkMbps === undefined || isNum(d.wifiLinkMbps)) &&
    (d.wifiFreqMhz === undefined || isNum(d.wifiFreqMhz)) &&
    (d.volumePct === undefined || isNum(d.volumePct)) &&
    (d.brightnessPct === undefined || isNum(d.brightnessPct)) &&
    (d.manufacturer === undefined || isStr(d.manufacturer)) &&
    (d.model === undefined || isStr(d.model)) &&
    (d.deviceType === undefined || isStr(d.deviceType)) &&
    (d.agentVersion === undefined || isStr(d.agentVersion)) &&
    isObj(a) &&
    isStr(a.foregroundPackage) &&
    isBool(a.kioskLocked) &&
    isBool(a.sdkConnected)
  );
}

export function isCommandAckMessage(v: unknown): v is CommandAckMessage {
  return (
    isObj(v) &&
    v.type === 'COMMAND_ACK' &&
    isStr(v.commandId) &&
    isStr(v.serial) &&
    isStr(v.action) &&
    (v.status === 'SUCCESS' || v.status === 'FAILED' || v.status === 'UNSUPPORTED') &&
    isStr(v.message) &&
    isNum(v.timestamp)
  );
}

export function isFrameMessage(v: unknown): v is FrameMessage {
  return (
    isObj(v) &&
    v.type === 'FRAME' &&
    isStr(v.serial) && v.serial.length > 0 &&
    isNum(v.timestamp) &&
    isNum(v.width) &&
    isNum(v.height) &&
    isStr(v.data)
  );
}

function isParamsObj(p: unknown): boolean {
  return (
    isObj(p) &&
    (p.packageName === undefined || isStr(p.packageName)) &&
    (p.enableKiosk === undefined || isBool(p.enableKiosk)) &&
    (p.sceneIndex === undefined || (isNum(p.sceneIndex) && Number.isInteger(p.sceneIndex))) &&
    (p.enabled === undefined || isBool(p.enabled)) &&
    (p.fps === undefined || isNum(p.fps)) &&
    (p.width === undefined || isNum(p.width)) &&
    (p.height === undefined || isNum(p.height)) &&
    (p.quality === undefined || isNum(p.quality)) &&
    (p.stereo === undefined || isBool(p.stereo)) &&
    (p.alias === undefined || isStr(p.alias)) &&
    (p.url === undefined || isStr(p.url)) &&
    (p.useLocalTunnel === undefined || isBool(p.useLocalTunnel)) &&
    (p.appendAlias === undefined || isBool(p.appendAlias)) &&
    (p.serverUrl === undefined || isStr(p.serverUrl)) &&
    (p.serverHistory === undefined || (Array.isArray(p.serverHistory) && p.serverHistory.every(isStr))) &&
    (p.reconnect === undefined || isBool(p.reconnect))
  );
}

export function isCommandMessage(v: unknown): v is CommandMessage {
  if (!isObj(v) || v.type !== 'COMMAND' || !isStr(v.commandId) || !isCommandAction(v.action)) {
    return false;
  }
  const t = v.target;
  const targetOk = isStr(t) || (Array.isArray(t) && t.every(isStr));
  return targetOk && isParamsObj(v.params);
}

/** Agent 로부터 수신한 raw 문자열을 파싱. 규격 위반 시 null */
export function parseAgentMessage(raw: string): AgentToServerMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (isTelemetryMessage(data)) return data;
  if (isCommandAckMessage(data)) return data;
  if (isFrameMessage(data)) return data;
  return null;
}

/** 대상 판정 헬퍼 (Agent 측 로직과 동일 규칙) */
export function isTargeted(target: CommandTarget, serial: string): boolean {
  if (Array.isArray(target)) return target.includes(TARGET_ALL) || target.includes(serial);
  return target === TARGET_ALL || target === serial;
}

// ─────────────────────────────────────────────────────────────
// Local SDK IPC (Quest Agent ↔ Unity 앱, 127.0.0.1:29000, 줄 단위 JSON)
// ─────────────────────────────────────────────────────────────

export type SdkToAgentMessage =
  | { type: 'HELLO'; packageName: string; sdkVersion: string }
  | { type: 'PING'; timestamp: number }
  | { type: 'FRAME'; timestamp: number; width: number; height: number; data: string };

export type AgentToSdkMessage =
  | { type: 'PONG'; timestamp: number }
  | { type: 'LOAD_SCENE'; sceneIndex: number }
  | { type: 'SET_MIRROR'; enabled: boolean; fps?: number; width?: number; height?: number; quality?: number }
  | { type: 'QUIT' };

// ─────────────────────────────────────────────────────────────
// Dashboard 채널 (Control Server ↔ Admin Dashboard)
//   WS  : ws://<server>:8080/dashboard   (서버 → 대시보드 푸시 전용)
//   HTTP: http://<server>:3000/api/...   (대시보드 → 서버 명령/조회)
// ─────────────────────────────────────────────────────────────

export type DeviceStatus = 'ONLINE' | 'OFFLINE';

/** Telemetry 를 평탄화 + 서버 판정 필드(status/lastSeen/agentConnected)를 덧붙인 UI 용 기기 상태 */
export interface DeviceSnapshot {
  serial: string;
  ip: string;
  alias: string;
  battery: number;
  isCharging: boolean;
  /** 실시간 충전 전력 (W) */
  chargeWatts?: number;
  /** 충전기 협상 최대 전력 (W) */
  chargeMaxWatts?: number;
  /** 충전 전원 종류 */
  chargeSource?: 'AC' | 'USB' | 'WIRELESS';
  /** 배터리 변화 속도 (%/시간, 양수=충전, 음수=방전) */
  batteryRatePerHour?: number;
  temperature: number;
  wifiRssi: number;
  screenOn?: boolean;
  ramUsedPct?: number;
  storageFreeGb?: number;
  wifiLinkMbps?: number;
  wifiFreqMhz?: number;
  volumePct?: number;
  brightnessPct?: number;
  deviceType: string;
  agentVersion?: string;
  manufacturer?: string;
  model?: string;
  foregroundPackage: string;
  kioskLocked: boolean;
  sdkConnected: boolean;
  /** 마지막 TELEMETRY 수신 후 DEVICE_OFFLINE_TIMEOUT_MS 이내면 ONLINE */
  status: DeviceStatus;
  /** 서버 수신 시각 (epoch ms) */
  lastSeen: number;
  /** Agent WebSocket 이 현재 열려 있는지 */
  agentConnected: boolean;
}

/** 실제로 명령을 수행한 경로 */
export type ExecutionRoute = 'AGENT' | 'ADB' | 'NONE';

/** Agent 단계 결과. TIMEOUT=ACK 3초 무응답, OFFLINE=Agent 소켓 없음, null=Agent 를 거치지 않음 */
export type AgentOutcome = CommandAckStatus | 'TIMEOUT' | 'OFFLINE' | null;

export interface DeviceCommandResult {
  serial: string;
  alias: string;
  action: CommandAction;
  route: ExecutionRoute;
  success: boolean;
  agentOutcome: AgentOutcome;
  message: string;
  durationMs: number;
}

/** POST /api/commands 요청 본문 */
export interface CommandRequest {
  target: CommandTarget;
  action: CommandAction;
  params?: CommandParams;
}

export type ProvisionProgressPhase =
  | 'check'
  | 'wifi'
  | 'info'
  | 'install'
  | 'permissions'
  | 'provision'
  | 'verify'
  | 'done'
  | 'error';

export interface ProvisionProgressEvent {
  jobId: string;
  serial?: string;
  alias?: string;
  stepIndex: number;
  totalSteps: number;
  percent: number;
  phase: ProvisionProgressPhase;
  message: string;
  timestamp: number;
}

export type MirrorStage =
  | 'idle'
  | 'requesting_agent'
  | 'adb_connecting'
  | 'h264_starting'
  | 'screencap_starting'
  | 'streaming'
  | 'sleeping'
  | 'retrying'
  | 'error';

export interface MirrorStatusInfo {
  serial: string;
  stage: MirrorStage;
  method?: 'AGENT' | 'H264' | 'SCREENCAP';
  detail: string;
  attempt?: number;
  updatedAt: number;
}

export type ApkInstallPhase =
  | 'queued'
  | 'connecting'
  | 'installing'
  | 'configuring'
  | 'done'
  | 'error';

export interface ApkInstallDeviceProgress {
  serial: string;
  alias: string;
  transport: 'USB' | 'WIFI_ADB' | 'NONE';
  phase: ApkInstallPhase;
  message: string;
  durationMs?: number;
}

export interface ApkInstallProgressEvent {
  jobId: string;
  isAgentUpdate: boolean;
  label: string;
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  percent: number;
  devices: ApkInstallDeviceProgress[];
  timestamp: number;
}

export type DashboardMessage =
  | { type: 'SNAPSHOT'; devices: DeviceSnapshot[] }
  | { type: 'DEVICE_UPDATE'; device: DeviceSnapshot }
  | {
      type: 'DEVICE_FRAME';
      serial: string;
      timestamp: number;
      width: number;
      height: number;
      mimeType?: 'image/jpeg' | 'image/png';
      data: string;
    }
  | { type: 'COMMAND_RESULT'; action: CommandAction; results: DeviceCommandResult[] }
  | { type: 'PROVISION_PROGRESS'; progress: ProvisionProgressEvent }
  | { type: 'MIRROR_STATUS'; statuses: MirrorStatusInfo[] }
  | { type: 'APK_PROGRESS'; progress: ApkInstallProgressEvent };

export function isCommandRequest(v: unknown): v is CommandRequest {
  if (!isObj(v) || !isCommandAction(v.action)) return false;
  const t = v.target;
  if (!(isStr(t) || (Array.isArray(t) && t.length > 0 && t.every(isStr)))) return false;
  if (v.params === undefined) return true;
  return isParamsObj(v.params);
}
