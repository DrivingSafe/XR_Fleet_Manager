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
  deviceWifiIp?: string;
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

function listLanIps(): string[] {
  const nets = os.networkInterfaces();
  const ips: string[] = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs || /vEthernet|WSL|Loopback|VMware|VirtualBox/i.test(name)) continue;
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
        ips.push(a.address);
      }
    }
  }
  return ips;
}

/** 기기 Wi-Fi IP와 같은 /24 대역의 PC IP가 있으면 최우선 선택 */
function pickMatchingLanIp(deviceWifiIp?: string): string | null {
  const ips = listLanIps();
  if (ips.length === 0) return null;
  if (deviceWifiIp) {
    const prefix = deviceWifiIp.split('.').slice(0, 3).join('.') + '.';
    const matched = ips.find((ip) => ip.startsWith(prefix));
    if (matched) return matched;
  }
  return ips[0];
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function runAdb(adb: string, args: string[], timeout = 30_000): Promise<string> {
  const { stdout, stderr } = await execFileAsync(adb, args, { timeout });
  return `${stdout}\n${stderr}`.trim();
}

async function readDeviceWifiIp(adb: string, serial: string): Promise<string | undefined> {
  try {
    const out = await runAdb(adb, ['-s', serial, 'shell', 'ip', '-4', 'addr', 'show', 'wlan0'], 5_000);
    const m = out.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/);
    return m?.[1];
  } catch {
    return undefined;
  }
}

async function readExistingAlias(adb: string, serial: string): Promise<string | undefined> {
  try {
    const xml = await runAdb(
      adb,
      ['-s', serial, 'shell', `run-as ${AGENT_PKG} cat shared_prefs/questmdm_agent.xml`],
      5_000,
    );
    const m = xml.match(/<string\s+name="alias">([^<]+)<\/string>/);
    const decoded = m?.[1]
      ?.replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&gt;/g, '>')
      .replace(/&lt;/g, '<')
      .replace(/&amp;/g, '&')
      .trim();
    return decoded || undefined;
  } catch {
    return undefined;
  }
}

/**
 * USB로 연결된 XR 기기 1대에 Agent APK 설치 · 권한 부여 · 서버 주소/별칭 주입 · tcpip 5555 활성화를 수행하고,
 * 실제로 관제 서버에 접속(agentConnected)될 때까지 최대 7초 검증한다.
 */
export async function provisionUsbQuest(
  wsPort: number,
  requestedAlias?: string,
  isAgentConnected: (serial: string) => boolean = () => true,
  profiles?: DeviceProfileRegistry,
  requestedSerial?: string,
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
      const unauthSerial = unauth.split(/\s+/)[0];
      return {
        ok: false,
        serial: unauthSerial,
        message:
          '헤드셋이 USB로 연결되었으나 디버깅 권한이 아직 허용되지 않았습니다. 헤드셋을 착용하고 "USB 디버깅 허용 → 항상 허용"을 누른 뒤 다시 등록을 눌러주세요.',
      };
    }
    return {
      ok: false,
      message:
        'USB로 연결된 기기가 감지되지 않습니다. ① 데이터 전송용 USB 케이블 연결 여부 ② 기기 전원 켜짐 여부를 확인해 주세요.',
    };
  }

  const serial =
    (requestedSerial && readySerials.includes(requestedSerial) ? requestedSerial : undefined) ??
    readySerials.find((s) => !isAgentConnected(s)) ??
    readySerials[0];

  const deviceWifiIp = await readDeviceWifiIp(adb, serial);
  const ip = pickMatchingLanIp(deviceWifiIp);
  if (!ip) {
    return { ok: false, serial, message: '관제 PC의 Wi-Fi/LAN IP 주소를 찾을 수 없습니다. 네트워크 연결을 확인해 주세요.' };
  }
  const serverUrl = `ws://${ip}:${wsPort}`;

  let prefix = 'Quest';
  if (profiles) {
    const manufacturer = await runAdb(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.manufacturer'], 5_000).catch(() => '');
    const model = await runAdb(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], 5_000).catch(() => '');
    const typeId = profiles.detect({ manufacturer, model });
    prefix = profiles.get(typeId).aliasPrefix || 'Quest';
  }
  const existingAlias = await readExistingAlias(adb, serial);
  const alias = requestedAlias?.trim() || existingAlias || `${prefix}-${serial.slice(-4)}`;

  try {
    try {
      await runAdb(adb, ['-s', serial, 'install', '-r', '-g', apk], 60_000);
    } catch (installErr) {
      const msg = installErr instanceof Error ? installErr.message : String(installErr);
      if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE| signatures do not match/i.test(msg)) {
        // 이전 다른 PC 빌드 서명과 충돌하는 경우 기존 앱 제거 후 재설치
        await runAdb(adb, ['-s', serial, 'uninstall', AGENT_PKG], 15_000).catch(() => '');
        await runAdb(adb, ['-s', serial, 'install', '-r', '-g', apk], 60_000);
      } else {
        throw installErr;
      }
    }

    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'GET_USAGE_STATS', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'SYSTEM_ALERT_WINDOW', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'RUN_ANY_IN_BACKGROUND', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'PROJECT_MEDIA', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'appops', 'set', AGENT_PKG, 'WRITE_SETTINGS', 'allow']);
    await runAdb(adb, ['-s', serial, 'shell', 'dumpsys', 'deviceidle', 'whitelist', `+${AGENT_PKG}`]);
    await runAdb(
      adb,
      [
        '-s',
        serial,
        'shell',
        'am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null 2>&1; settings put global stay_on_while_plugged_in 7; settings put system screen_off_timeout 86400000',
      ],
      5_000,
    ).catch(() => '');

    // 1) shared_prefs 직접 기록 (구버전 APK 폴백 겸용)
    const prefsXml =
      `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>` +
      `<map><string name="serverUrl">${escapeXml(serverUrl)}</string>` +
      `<string name="alias">${escapeXml(alias)}</string>` +
      `<string name="serial">${escapeXml(serial)}</string></map>`;
    const b64 = Buffer.from(prefsXml, 'utf8').toString('base64');
    await runAdb(
      adb,
      ['-s', serial, 'shell', `run-as ${AGENT_PKG} sh -c 'mkdir -p shared_prefs && echo ${b64} | base64 -d > shared_prefs/questmdm_agent.xml'`],
      5_000,
    ).catch(() => '');

    // 2) 헤드셋 미착용(슬립) 상태에서도 즉시 동작하는 명시적 PROVISION 브로드캐스트 전송
    await runAdb(adb, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']).catch(() => '');
    await runAdb(adb, [
      '-s',
      serial,
      'shell',
      'am',
      'broadcast',
      '-a',
      'com.questmdm.agent.action.PROVISION',
      '-n',
      `${AGENT_PKG}/.receiver.BootReceiver`,
      '-f',
      '0x00000020',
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

    // 3) 착용 상태일 때 보조로 MainActivity 도 호출 (보류되어도 무방)
    await runAdb(adb, [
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
    ]).catch(() => '');

    await runAdb(adb, ['-s', serial, 'tcpip', '5555']).catch(() => '');
  } catch (e) {
    return {
      ok: false,
      serial,
      alias,
      serverUrl,
      deviceWifiIp,
      message: `등록 중 오류 발생: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  // 재설치·재연결 직후 기존 소켓이 닫힐 시간을 1초 확보한 뒤 최대 7초 검증
  await new Promise((r) => setTimeout(r, 1000));
  for (let i = 0; i < 14; i++) {
    if (isAgentConnected(serial)) {
      return {
        ok: true,
        serial,
        alias,
        serverUrl,
        deviceWifiIp,
        message: `'${alias}' (${serial}) 등록 및 관제 서버 연결이 완료되었습니다! 이제 USB 케이블을 뽑으셔도 됩니다.`,
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  if (!deviceWifiIp) {
    return {
      ok: false,
      serial,
      alias,
      serverUrl,
      message: `APK 및 권한 설정은 완료되었으나 헤드셋의 Wi-Fi가 연결되어 있지 않습니다. 헤드셋에서 관제 PC(${ip})와 같은 Wi-Fi에 연결하면 자동으로 대시보드에 표시됩니다.`,
    };
  }

  const devPrefix = deviceWifiIp.split('.').slice(0, 3).join('.');
  const pcPrefix = ip.split('.').slice(0, 3).join('.');
  if (devPrefix !== pcPrefix) {
    return {
      ok: false,
      serial,
      alias,
      serverUrl,
      deviceWifiIp,
      message: `설정은 완료되었으나 기기 Wi-Fi(${deviceWifiIp})가 관제 PC(${ip})와 다른 네트워크에 연결되어 있습니다. 헤드셋 Wi-Fi를 PC와 같은 공유기/망으로 변경해 주세요.`,
    };
  }

  return {
    ok: false,
    serial,
    alias,
    serverUrl,
    deviceWifiIp,
    message: `설정은 완료되었으나 '${alias}' (기기 Wi-Fi: ${deviceWifiIp})가 관제 서버(${serverUrl})에 아직 접속하지 못했습니다. ① PC와 기기가 같은 Wi-Fi인지 ② Windows 방화벽에서 포트 ${wsPort}이 차단되지 않았는지 확인해 주세요.`,
  };
}
