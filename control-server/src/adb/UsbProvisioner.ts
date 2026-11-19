import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DeviceProfileRegistry } from '../devices/profiles';
import { resolveAdbBin } from './AdbBackupExecutor';

const execFileAsync = promisify(execFile);

const AGENT_PKG = 'com.questmdm.agent';

export interface ProvisionResult {
  ok: boolean;
  serial?: string;
  alias?: string;
  serverUrl?: string;
  message: string;
}

function resolveAgentApk(): string | null {
  const root = path.resolve(__dirname, '../../..');
  const candidates = [
    path.join(root, 'quest-agent/app/build/outputs/apk/debug/app-debug.apk'),
    path.join(root, 'prebuilt/quest-agent-debug.apk'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function detectLanIp(): string | null {
  const nets = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs || /vEthernet|WSL|Loopback/i.test(name)) continue;
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
        return a.address;
      }
    }
  }
  return null;
}

async function runAdb(adb: string, args: string[], timeout = 30_000): Promise<string> {
  const { stdout, stderr } = await execFileAsync(adb, args, { timeout });
  return `${stdout}\n${stderr}`.trim();
}

/**
 * USB로 연결된 Quest 1대에 Agent APK 설치 · 권한 부여 · 서버 주소/별칭 주입 · tcpip 5555 활성화를 수행하고,
 * 실제로 관제 서버에 접속(agentConnected)될 때까지 최대 5초 검증한다.
 */
export async function provisionUsbQuest(
  wsPort: number,
  requestedAlias?: string,
  isAgentConnected: (serial: string) => boolean = () => true,
  profiles?: DeviceProfileRegistry,
): Promise<ProvisionResult> {
  const adb = resolveAdbBin() ?? 'adb';
  const apk = resolveAgentApk();
  if (!apk) {
    return {
      ok: false,
      message: 'Agent APK를 찾을 수 없습니다 (quest-agent 빌드 또는 prebuilt/quest-agent-debug.apk 필요).',
    };
  }

  let devicesOut: string;
  try {
    devicesOut = await runAdb(adb, ['devices'], 10_000);
  } catch (e) {
    return { ok: false, message: `adb 실행 실패: ${e instanceof Error ? e.message : String(e)}` };
  }

  const lines = devicesOut
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.includes(':')); // USB 시리얼만 (IP:5555 제외)

  const readySerials = lines.filter((l) => /\sdevice$/.test(l)).map((l) => l.split(/\s+/)[0]);
  if (readySerials.length === 0) {
    const unauth = lines.find((l) => /\sunauthorized$/.test(l));
    if (unauth) {
      return {
        ok: false,
        message: '헤드셋 안에서 "USB 디버깅 허용" 팝업을 허용한 뒤 다시 눌러주세요.',
      };
    }
    return {
      ok: false,
      message: 'USB로 연결된 Quest 기기가 없습니다. 케이블 연결 및 헤드셋 화면을 확인하세요.',
    };
  }

  // 여러 대가 꽂혀 있으면 아직 서버에 미접속인 기기를 우선 선택
  const serial = readySerials.find((s) => !isAgentConnected(s)) ?? readySerials[0];
  const ip = detectLanIp();
  if (!ip) {
    return { ok: false, message: '관제 PC의 Wi-Fi/LAN IP 주소를 찾을 수 없습니다.' };
  }
  const serverUrl = `ws://${ip}:${wsPort}`;
  let prefix = 'Quest';
  if (profiles) {
    const manufacturer = await runAdb(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.manufacturer'], 5_000).catch(() => '');
    const model = await runAdb(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], 5_000).catch(() => '');
    const typeId = profiles.detect({ manufacturer, model });
    prefix = profiles.get(typeId).aliasPrefix || 'Quest';
  }
  const alias = requestedAlias?.trim() || `${prefix}-${serial.slice(-4)}`;

  try {
    await runAdb(adb, ['-s', serial, 'install', '-r', '-g', apk], 60_000);
    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'GET_USAGE_STATS', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'SYSTEM_ALERT_WINDOW', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'RUN_ANY_IN_BACKGROUND', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'dumpsys', 'deviceidle', 'whitelist', `+${AGENT_PKG}`]);
    await runAdb(adb, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    const startOut = await runAdb(adb, [
      '-s',
      serial,
      'shell',
      'am',
      'start',
      '-n',
      `${AGENT_PKG}/.MainActivity`,
      '--es',
      'serverUrl',
      serverUrl,
      '--es',
      'alias',
      alias,
      '--es',
      'serial',
      serial,
    ]);
    if (/Error:/i.test(startOut)) {
      return { ok: false, serial, message: `Agent 실행 실패: ${startOut}` };
    }
    await runAdb(adb, ['-s', serial, 'tcpip', '5555']);
  } catch (e) {
    return {
      ok: false,
      serial,
      message: `등록 중 오류 발생: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  // 실제로 관제 서버 WebSocket에 붙는지 최대 5초 대기하며 검증
  for (let i = 0; i < 10; i++) {
    if (isAgentConnected(serial)) {
      return {
        ok: true,
        serial,
        alias,
        serverUrl,
        message: `'${alias}' (${serial}) 등록 및 서버 접속 확인 완료! 이제 USB 케이블을 뽑으셔도 됩니다.`,
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  return {
    ok: false,
    serial,
    alias,
    serverUrl,
    message: `APK 설치는 되었으나 '${alias}' (${serial})가 서버(${serverUrl})에 접속하지 못했습니다. ① 헤드셋 잠금 해제 여부 ② PC와 같은 Wi-Fi 연결 여부를 확인 후 다시 눌러주세요.`,
  };
}
