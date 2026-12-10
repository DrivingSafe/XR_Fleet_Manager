import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DeviceProfileRegistry } from '../devices/profiles';
import type { ProvisionProgressEvent, ProvisionProgressPhase } from '../types/protocol';
import { resolveAdbBin } from './AdbBackupExecutor';
import type { WifiSecurity } from './HostWifi';

const execFileAsync = promisify(execFile);

export type ProvisionProgressCallback = (ev: Omit<ProvisionProgressEvent, 'jobId' | 'timestamp'>) => void;

export const AGENT_PKG = 'com.questmdm.agent';

export interface WifiSyncOptions {
  ssid: string;
  password?: string;
  security?: WifiSecurity;
  /** true(기본): 대상 외 기기에 저장된 다른 Wi-Fi 프로필을 모두 삭제해 다른 망 이탈 방지 */
  lockWifi?: boolean;
}

export interface SavedWifiNetwork {
  id: number;
  ssid: string;
  security: string;
}

export interface ProvisionResult {
  ok: boolean;
  serial?: string;
  alias?: string;
  serverUrl?: string;
  deviceWifiIp?: string;
  wifiSynced?: boolean;
  message: string;
}

export function parseUsbAdbDevices(raw: string): Array<{ serial: string; state: string }> {
  const lines = raw.split(/\r?\n/);
  const headerIdx = lines.findIndex((l) => /^List of devices attached/i.test(l.trim()));
  const body = headerIdx >= 0 ? lines.slice(headerIdx + 1) : lines;
  const out: Array<{ serial: string; state: string }> = [];
  for (const rawLine of body) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*') || /^List of devices attached/i.test(line)) continue;
    const [serial, state] = line.split(/\s+/);
    if (!serial || !state || serial.includes(':')) continue;
    out.push({ serial, state });
  }
  return out;
}

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function resolveAgentApk(): string | null {
  const root = path.resolve(__dirname, '../../..');
  const candidates = [
    path.join(root, 'quest-agent/app/build/outputs/apk/debug/app-debug.apk'),
    path.join(root, 'prebuilt/quest-agent-debug.apk'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

export interface LanCandidate {
  ip: string;
  isHotspot: boolean;
}

export function listLanIps(): LanCandidate[] {
  const nets = os.networkInterfaces();
  const candidates: LanCandidate[] = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs || /vEthernet|WSL|Loopback|VMware|VirtualBox/i.test(name)) continue;
    const hotspotName = /로컬 영역 연결\s*\*|Local Area Connection\s*\*|Wi-Fi Direct|Mobile Hotspot/i.test(name);
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
        const isHotspot = hotspotName || a.address.startsWith('192.168.137.');
        candidates.push({ ip: a.address, isHotspot });
      }
    }
  }
  return candidates;
}

/**
 * 1순위: 기기 Wi-Fi IP와 같은 /24 대역의 PC IP
 * 2순위: Windows 모바일 핫스팟 어댑터 IP (예: 192.168.137.1 — 회사망 IP 오주입 방지)
 * 3순위: 첫 번째 유효 사설 IP
 */
export function pickMatchingLanIp(deviceWifiIp?: string): string | null {
  const list = listLanIps();
  if (list.length === 0) return null;
  if (deviceWifiIp) {
    const prefix = deviceWifiIp.split('.').slice(0, 3).join('.') + '.';
    const matched = list.find((c) => c.ip.startsWith(prefix));
    if (matched) return matched.ip;
  }
  const hotspot = list.find((c) => c.isHotspot);
  if (hotspot) return hotspot.ip;
  return list[0].ip;
}

export function escapeXml(s: string): string {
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
    if (m?.[1]) return m[1];
  } catch {
    /* fallback to ip route */
  }
  try {
    const routeOut = await runAdb(adb, ['-s', serial, 'shell', 'ip', 'route'], 5_000);
    return routeOut.match(/src\s+(\d+\.\d+\.\d+\.\d+)/)?.[1];
  } catch {
    return undefined;
  }
}

export const OFFLINE_WIFI_SHELL =
  'settings put global captive_portal_mode 0; ' +
  'settings put global captive_portal_detection_enabled 0; ' +
  'settings put global captive_portal_use_https 0; ' +
  'settings put global network_avoid_bad_wifi 0; ' +
  'settings put global network_switch_notification_daily_limit 0; ' +
  'settings put global wifi_sleep_policy 2; ' +
  'settings put global wifi_idle_ms 86400000; ' +
  'settings put global wifi_suspend_optimizations_enabled 0; ' +
  'settings put global wifi_watchdog_on 0; ' +
  'settings put global wifi_networks_available_notification_on 0; ' +
  'settings put global wifi_wakeup_enabled 0; ' +
  'settings put global wifi_scan_always_enabled 0; ' +
  'settings put global wifi_poor_connection_avoidance_enabled 0; ' +
  'settings put global network_recommendations_enabled 0; ' +
  'settings put global network_switch_notification_rate_limit_millis 86400000; ' +
  'settings put global wifi_connected_mac_randomization_enabled 0; ' +
  'settings put global private_dns_mode off; ' +
  'settings put global adb_allowed_connection_time 0; ' +
  'cmd device_config put connectivity captive_portal_mode 0 >/dev/null 2>&1 || true; ' +
  'cmd device_config put connectivity network_avoid_bad_wifi 0 >/dev/null 2>&1 || true; ' +
  'cmd wifi set-scan-always-available disabled >/dev/null 2>&1 || true; ' +
  'cmd wifi force-low-latency-mode enabled >/dev/null 2>&1 || true; ' +
  'cmd wifi force-hi-perf-mode enabled >/dev/null 2>&1 || true; ' +
  'dumpsys deviceidle disable deep >/dev/null 2>&1 || true; ' +
  'am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true';

export const STOP_WIFI_GUARD_SHELL =
  'kill "$(cat /data/local/tmp/questmdm_wifi_guard.pid 2>/dev/null)" 2>/dev/null || true; rm -f /data/local/tmp/questmdm_wifi_guard.pid /data/local/tmp/questmdm_wifi_guard.sh';

function buildWifiGuardScript(opts: { ssid?: string; connectCmd?: string }): string {
  const ssid = opts.ssid?.trim() ?? '';
  const hasNonAscii = ssid.length > 0 && /[^\x20-\x7e]/.test(ssid);
  const connectedPattern =
    ssid && !hasNonAscii
      ? `*'\"'${shQuote(ssid)}'\"'*|*'SSID: '${shQuote(ssid)}','*`
      : `*"Wifi is connected"*`;
  const connectLines = opts.connectCmd ? `  ${opts.connectCmd} || true` : '';

  const script = [
    '#!/system/bin/sh',
    'echo $$ > /data/local/tmp/questmdm_wifi_guard.pid',
    'FAILS=0',
    'while true; do',
    '  sleep 8',
    '  ST=$(cmd wifi status 2>/dev/null)',
    '  IP=$(ip -4 addr show wlan0 2>/dev/null)',
    '  OK=0',
    '  case "$ST" in',
    `    ${connectedPattern})`,
    '      case "$IP" in',
    '        *"inet "*) OK=1 ;;',
    '      esac',
    '      ;;',
    '  esac',
    '  if [ "$OK" -eq 1 ]; then',
    '    FAILS=0',
    '    continue',
    '  fi',
    '  FAILS=$((FAILS + 1))',
    '  cmd wifi set-wifi-enabled enabled >/dev/null 2>&1 || true',
    '  cmd wifi start-scan >/dev/null 2>&1 || true',
    '  sleep 1',
    ...(connectLines ? [connectLines] : []),
    '  sleep 4',
    '  ST2=$(cmd wifi status 2>/dev/null)',
    '  case "$ST2" in',
    `    ${connectedPattern})`,
    '      FAILS=0',
    '      am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true',
    '      continue',
    '      ;;',
    '  esac',
    '  if [ "$FAILS" -le 6 ] || [ $((FAILS % 4)) -eq 0 ]; then',
    '    cmd wifi set-wifi-enabled disabled >/dev/null 2>&1 || true',
    '    sleep 1',
    '    cmd wifi set-wifi-enabled enabled >/dev/null 2>&1 || true',
    '    sleep 2',
    '    cmd wifi start-scan >/dev/null 2>&1 || true',
    '    sleep 1',
    ...(connectLines ? [`  ${connectLines}`] : []),
    '    sleep 2',
    '    am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true',
    '  fi',
    'done',
    '',
  ].join('\n');

  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `${STOP_WIFI_GUARD_SHELL}; umask 077; printf '%s' '${b64}' | base64 -d > /data/local/tmp/questmdm_wifi_guard.sh && chmod 600 /data/local/tmp/questmdm_wifi_guard.sh && if command -v setsid >/dev/null 2>&1; then setsid sh /data/local/tmp/questmdm_wifi_guard.sh </dev/null >/dev/null 2>&1 & else nohup sh /data/local/tmp/questmdm_wifi_guard.sh </dev/null >/dev/null 2>&1 & fi`;
}

export function buildWifiGuardInstallCmd(wifi: WifiSyncOptions): string {
  const ssid = wifi.ssid.trim();
  const pass = wifi.password ?? '';
  const sec: WifiSecurity = !pass ? 'open' : wifi.security ?? 'wpa2';
  const alt: WifiSecurity | null = pass ? (sec === 'wpa2' ? 'wpa3' : 'wpa2') : null;
  const connectPrimary =
    sec === 'open'
      ? `cmd wifi connect-network ${shQuote(ssid)} open >/dev/null 2>&1`
      : `cmd wifi connect-network ${shQuote(ssid)} ${sec} ${shQuote(pass)} >/dev/null 2>&1`;
  const connectAlt =
    alt && pass
      ? ` || cmd wifi connect-network ${shQuote(ssid)} ${alt} ${shQuote(pass)} >/dev/null 2>&1`
      : '';
  return buildWifiGuardScript({ ssid, connectCmd: `${connectPrimary}${connectAlt}` });
}

export function buildSavedWifiGuardInstallCmd(targetSsid?: string): string {
  return buildWifiGuardScript({ ssid: targetSsid });
}

async function applyOfflineWifiSettings(adb: string, serial: string): Promise<void> {
  await runAdb(adb, ['-s', serial, 'shell', OFFLINE_WIFI_SHELL], 5_000).catch(() => '');
}

export function parseWifiSavedNetworks(raw: string): SavedWifiNetwork[] {
  const list: SavedWifiNetwork[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.+?)\s+(\S+)\s*$/);
    if (!m) continue;
    const id = Number.parseInt(m[1], 10);
    if (!Number.isInteger(id)) continue;
    let ssid = m[2].trim();
    if (ssid.length >= 2 && ssid.startsWith('"') && ssid.endsWith('"')) {
      ssid = ssid.slice(1, -1);
    }
    const security = m[3].trim();
    if (!ssid) continue;
    list.push({ id, ssid, security });
  }
  return list;
}

export function parseConnectedWifiSsid(statusOut: string): string | null {
  if (/Wifi is not connected/i.test(statusOut)) return null;
  const quoted = statusOut.match(/Wifi is connected to "([^"]+)"/i) ?? statusOut.match(/\bSSID:\s*"([^"]+)"/i);
  let val = quoted?.[1];
  if (!val) {
    const plain = statusOut.match(/\bSSID:\s*([^,\r\n]+)/i);
    val = plain?.[1]?.trim();
    if (val && val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
  }
  if (!val || val === '<unknown ssid>' || val === 'null') return null;
  return val;
}

function decodeAndroidEscapedSsid(raw: string): string | null {
  if (!/\\x[0-9a-fA-F]{2}/.test(raw)) return null;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === '\\' && raw[i + 1] === 'x' && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
      bytes.push(Number.parseInt(raw.slice(i + 2, i + 4), 16));
      i += 4;
    } else {
      const encoded = Buffer.from(raw[i], 'utf8');
      for (const b of encoded) bytes.push(b);
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function isConnectedToTargetSsid(statusOut: string, targetSsid: string): boolean {
  const connected = parseConnectedWifiSsid(statusOut);
  if (!connected) return false;
  if (connected === targetSsid) return true;
  if (/[^\x20-\x7e]/.test(targetSsid)) {
    const targetHex = Buffer.from(targetSsid, 'utf8').toString('hex').toLowerCase();
    const cleanedHex = connected.replace(/^0x/i, '').replace(/\\x/gi, '').toLowerCase();
    if (/^[0-9a-f]+$/.test(cleanedHex) && cleanedHex === targetHex) {
      return true;
    }
    const decoded = decodeAndroidEscapedSsid(connected);
    if (decoded === targetSsid) {
      return true;
    }
  }
  return false;
}

export async function listSavedWifiNetworks(adb: string, targetId: string): Promise<SavedWifiNetwork[]> {
  try {
    const out = await runAdb(adb, ['-s', targetId, 'shell', 'cmd', 'wifi', 'list-networks'], 5_000);
    return parseWifiSavedNetworks(out);
  } catch {
    return [];
  }
}

export async function forgetWifiNetworks(adb: string, targetId: string, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const script = ids.map((id) => `cmd wifi forget-network ${id} >/dev/null 2>&1 || true`).join('; ');
  await runAdb(adb, ['-s', targetId, 'shell', script], 8_000).catch(() => '');
  return ids.length;
}

/**
 * Agent 필수 권한(appops + 절전 예외) 및 폐쇄망 공유기 Wi-Fi 유지 설정을 단일 ADB 셸 호출로 일괄 적용한다.
 */
export async function grantAgentPermissions(adb: string, adbTarget: string): Promise<void> {
  await runAdb(
    adb,
    [
      '-s',
      adbTarget,
      'shell',
      `appops set ${AGENT_PKG} GET_USAGE_STATS allow; ` +
        `appops set ${AGENT_PKG} SYSTEM_ALERT_WINDOW allow; ` +
        `appops set ${AGENT_PKG} RUN_ANY_IN_BACKGROUND allow; ` +
        `appops set ${AGENT_PKG} PROJECT_MEDIA allow; ` +
        `appops set ${AGENT_PKG} WRITE_SETTINGS allow; ` +
        `dumpsys deviceidle whitelist +${AGENT_PKG} >/dev/null 2>&1; ` +
        OFFLINE_WIFI_SHELL,
    ],
    10_000,
  ).catch(() => '');
}

/**
 * USB로 연결된 XR 기기의 Wi-Fi를 지정된 SSID/비밀번호로 즉시 연결한다.
 * 폐쇄망 공유기에서도 '인터넷 없음' 팝업으로 연결이 풀리지 않도록 오프라인 유지 정책을 함께 적용한다.
 */
export async function connectUsbDeviceWifi(
  wifi: WifiSyncOptions,
  requestedSerial?: string,
  onProgress?: ProvisionProgressCallback,
): Promise<{ ok: boolean; serial?: string; deviceWifiIp?: string; message: string }> {
  const ssid = wifi.ssid.trim();
  if (!ssid) return { ok: false, message: 'Wi-Fi 이름(SSID)을 입력해 주세요.' };

  const emit = (
    stepIndex: number,
    percent: number,
    phase: ProvisionProgressPhase,
    message: string,
    serial?: string,
  ) => {
    onProgress?.({ serial, stepIndex, totalSteps: 3, percent, phase, message });
  };

  emit(1, 10, 'wifi', 'USB 연결 기기 및 ADB 상태 확인 중…', requestedSerial);

  const adb = resolveAdbBin() ?? 'adb';
  let devicesOut: string;
  try {
    devicesOut = await runAdb(adb, ['devices'], 10_000);
  } catch (e) {
    const msg = `adb 실행 실패: ${e instanceof Error ? e.message : String(e)}`;
    emit(3, 100, 'error', msg, requestedSerial);
    return { ok: false, message: msg };
  }

  const readySerials = parseUsbAdbDevices(devicesOut)
    .filter((d) => d.state === 'device')
    .map((d) => d.serial);

  if (readySerials.length === 0) {
    const msg = 'USB로 연결되어 디버깅이 허용된 기기가 없습니다.';
    emit(3, 100, 'error', msg, requestedSerial);
    return { ok: false, message: msg };
  }

  const serial = requestedSerial && readySerials.includes(requestedSerial) ? requestedSerial : readySerials[0];
  const pass = wifi.password ?? '';
  const sec: WifiSecurity = !pass ? 'open' : wifi.security ?? 'wpa2';
  const lockWifi = wifi.lockWifi !== false;
  const hasNonAscii = /[^\x20-\x7e]/.test(ssid);

  const buildWifiShellCmd = (verb: 'add-network' | 'connect-network', mode: WifiSecurity) =>
    mode === 'open'
      ? `cmd wifi ${verb} ${shQuote(ssid)} open`
      : `cmd wifi ${verb} ${shQuote(ssid)} ${mode} ${shQuote(pass)}`;

  const applyTargetWifi = async (mode: WifiSecurity) => {
    const cmd = `${buildWifiShellCmd('add-network', mode)} >/dev/null 2>&1 || true; ${buildWifiShellCmd('connect-network', mode)}`;
    return runAdb(adb, ['-s', serial, 'shell', cmd], 10_000).catch(() => '');
  };

  try {
    emit(1, 18, 'wifi', `Wi-Fi 활성화 및 이탈 방지 정책 적용 중…`, serial);
    await runAdb(
      adb,
      [
        '-s',
        serial,
        'shell',
        `${STOP_WIFI_GUARD_SHELL}; svc wifi enable >/dev/null 2>&1 || true; cmd wifi set-wifi-enabled enabled >/dev/null 2>&1 || true; cmd wifi remove-all-suggestions >/dev/null 2>&1 || true`,
      ],
      6_000,
    ).catch(() => '');
    await applyOfflineWifiSettings(adb, serial);

    const saved = await listSavedWifiNetworks(adb, serial);
    const idsToForget = saved
      .filter((n) => (lockWifi ? true : n.ssid === ssid))
      .map((n) => n.id);
    if (idsToForget.length > 0) {
      const otherCount = saved.filter((n) => n.ssid !== ssid).length;
      if (lockWifi && otherCount > 0) {
        emit(1, 24, 'wifi', `기존 저장된 다른 Wi-Fi ${otherCount}개 정리 및 고정 설정 중…`, serial);
      }
      await forgetWifiNetworks(adb, serial, idsToForget);
    }

    await runAdb(adb, ['-s', serial, 'shell', 'cmd', 'wifi', 'start-scan'], 5_000).catch(() => '');
    await new Promise((r) => setTimeout(r, 800));

    emit(1, 30, 'wifi', `Wi-Fi '${ssid}' 연결 명령 전송 중…`, serial);
    let activeSec: WifiSecurity = sec;
    const cmdOut = await applyTargetWifi(sec);
    if (/failed|error|unknown/i.test(cmdOut) && pass) {
      const alt: WifiSecurity = sec === 'wpa2' ? 'wpa3' : 'wpa2';
      activeSec = alt;
      await applyTargetWifi(alt);
    }

    // 새 Wi-Fi 전환 및 IP 할당까지 최대 18초 대기 (정확한 대상 SSID 검증 + 보안방식/라디오 재시도)
    let altSecurityTried = false;
    let radioResetTried = false;
    const totalTicks = 24;
    for (let i = 0; i < totalTicks; i++) {
      const secElapsed = Math.round(((i + 1) * 750) / 1000);
      const pct = Math.min(92, 32 + Math.round(((i + 1) / totalTicks) * 60));
      emit(2, pct, 'wifi', `Wi-Fi '${ssid}' 연결 및 IP 할당 대기 중… (${secElapsed}초/18초)`, serial);
      await new Promise((r) => setTimeout(r, 750));

      const statusOut = await runAdb(adb, ['-s', serial, 'shell', 'cmd', 'wifi', 'status'], 5_000).catch(() => '');
      const ip = await readDeviceWifiIp(adb, serial);
      const matchedTarget =
        isConnectedToTargetSsid(statusOut, ssid) ||
        (hasNonAscii && /Wifi is connected/i.test(statusOut) && lockWifi && i >= 3);

      if (ip && matchedTarget) {
        const guardCmd = lockWifi
          ? buildWifiGuardInstallCmd({ ssid, password: pass, security: activeSec, lockWifi: true })
          : STOP_WIFI_GUARD_SHELL;
        await runAdb(adb, ['-s', serial, 'shell', guardCmd], 6_000).catch(() => '');
        const msg = `HMD(${serial}) Wi-Fi가 '${ssid}' (${ip})에 연결${lockWifi ? ' 및 자동 유지' : ''}되었습니다.`;
        emit(3, 100, 'done', msg, serial);
        return {
          ok: true,
          serial,
          deviceWifiIp: ip,
          message: msg,
        };
      }

      if (!altSecurityTried && i === 6 && pass) {
        altSecurityTried = true;
        const alt: WifiSecurity = sec === 'wpa2' ? 'wpa3' : 'wpa2';
        activeSec = alt;
        emit(2, pct, 'wifi', `Wi-Fi '${ssid}' ${alt.toUpperCase()} 방식으로 재시도 중… (${secElapsed}초/18초)`, serial);
        await applyTargetWifi(alt);
      }

      if (!radioResetTried && i === 13) {
        radioResetTried = true;
        emit(2, pct, 'wifi', `Wi-Fi 모듈 재시작 후 '${ssid}' 재연결 중… (${secElapsed}초/18초)`, serial);
        await runAdb(
          adb,
          [
            '-s',
            serial,
            'shell',
            'cmd wifi set-wifi-enabled disabled >/dev/null 2>&1 || true; sleep 1; cmd wifi set-wifi-enabled enabled >/dev/null 2>&1 || true; sleep 1.2; cmd wifi start-scan >/dev/null 2>&1 || true',
          ],
          8_000,
        ).catch(() => '');
        activeSec = sec;
        await applyTargetWifi(sec);
      }
    }

    const finalStatus = await runAdb(adb, ['-s', serial, 'shell', 'cmd', 'wifi', 'status'], 5_000).catch(() => '');
    const actualSsid = parseConnectedWifiSsid(finalStatus);
    const lastIp = await readDeviceWifiIp(adb, serial);
    const msg = `'${ssid}'(으)로 전환되지 않았습니다 (현재 연결: ${actualSsid ? `'${actualSsid}'` : '미연결'}, IP: ${lastIp ?? '없음'}). 비밀번호·보안방식(WPA2/WPA3) 또는 공유기 신호를 확인해 주세요.`;
    emit(3, 100, 'error', msg, serial);
    return {
      ok: false,
      serial,
      deviceWifiIp: lastIp,
      message: msg,
    };
  } catch (e) {
    const msg = `Wi-Fi 변경 중 오류: ${e instanceof Error ? e.message : String(e)}`;
    emit(3, 100, 'error', msg, serial);
    return {
      ok: false,
      serial,
      message: msg,
    };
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
  wifi?: WifiSyncOptions,
  onProgress?: ProvisionProgressCallback,
): Promise<ProvisionResult> {
  const hasWifi = Boolean(wifi?.ssid?.trim());
  const totalSteps = hasWifi ? 7 : 6;
  const emit = (
    stepIndex: number,
    percent: number,
    phase: ProvisionProgressPhase,
    message: string,
    extra: { serial?: string; alias?: string } = {},
  ) => {
    onProgress?.({
      serial: extra.serial,
      alias: extra.alias,
      stepIndex,
      totalSteps,
      percent,
      phase,
      message,
    });
  };

  emit(1, 8, 'check', 'USB 기기 및 Agent APK 확인 중…', { serial: requestedSerial });

  const adb = resolveAdbBin() ?? 'adb';
  const apk = resolveAgentApk();
  if (!apk) {
    const msg = 'Agent APK를 찾을 수 없습니다 (quest-agent 빌드 또는 prebuilt/quest-agent-debug.apk 필요).';
    emit(totalSteps, 100, 'error', msg, { serial: requestedSerial });
    return { ok: false, message: msg };
  }

  let devicesOut: string;
  try {
    devicesOut = await runAdb(adb, ['devices'], 10_000);
  } catch (e) {
    const msg = `adb 실행 실패: ${e instanceof Error ? e.message : String(e)}`;
    emit(totalSteps, 100, 'error', msg, { serial: requestedSerial });
    return { ok: false, message: msg };
  }

  let parsedUsb = parseUsbAdbDevices(devicesOut);
  let readySerials = parsedUsb.filter((d) => d.state === 'device').map((d) => d.serial);
  if (readySerials.length === 0 && parsedUsb.some((d) => d.state === 'offline')) {
    await runAdb(adb, ['reconnect', 'offline'], 4_000).catch(() => '');
    await new Promise((r) => setTimeout(r, 700));
    const retryOut = await runAdb(adb, ['devices'], 8_000).catch(() => '');
    parsedUsb = parseUsbAdbDevices(retryOut);
    readySerials = parsedUsb.filter((d) => d.state === 'device').map((d) => d.serial);
  }
  if (readySerials.length === 0) {
    const unauth = parsedUsb.find((d) => d.state === 'unauthorized');
    if (unauth) {
      const unauthSerial = unauth.serial;
      const msg =
        '헤드셋이 USB로 연결되었으나 디버깅 권한이 아직 허용되지 않았습니다. 헤드셋을 착용하고 "USB 디버깅 허용 → 항상 허용"을 누른 뒤 다시 등록을 눌러주세요.';
      emit(totalSteps, 100, 'error', msg, { serial: unauthSerial });
      return { ok: false, serial: unauthSerial, message: msg };
    }
    const msg =
      'USB로 연결된 기기가 감지되지 않습니다. ① 데이터 전송용 USB 케이블 연결 여부 ② 기기 전원 켜짐 여부를 확인해 주세요.';
    emit(totalSteps, 100, 'error', msg, { serial: requestedSerial });
    return { ok: false, message: msg };
  }

  const serial =
    (requestedSerial && readySerials.includes(requestedSerial) ? requestedSerial : undefined) ??
    readySerials.find((s) => !isAgentConnected(s)) ??
    readySerials[0];

  let step = 1;
  let wifiSynced = false;
  let wifiError: string | undefined;
  if (hasWifi && wifi) {
    step++;
    emit(step, 15, 'wifi', `Wi-Fi '${wifi.ssid.trim()}' 연결 및 IP 대기 중…`, { serial });
    const wifiRes = await connectUsbDeviceWifi(wifi, serial, (wEv) => {
      if (wEv.phase === 'done' || wEv.phase === 'error') return;
      const mappedPct = 15 + Math.round((Math.max(10, Math.min(90, wEv.percent)) / 100) * 17);
      emit(step, mappedPct, 'wifi', wEv.message, { serial });
    });
    wifiSynced = wifiRes.ok;
    if (!wifiRes.ok) wifiError = wifiRes.message;
  } else {
    // Wi-Fi 변경 옵션이 없어도 폐쇄망 공유기 팝업 및 다른 망 이탈 방지 설정은 기본 적용
    await applyOfflineWifiSettings(adb, serial);
  }

  step++;
  emit(step, 38, 'info', '기기 정보 확인 및 관제 PC IP 매칭 중…', { serial });

  const deviceWifiIp = await readDeviceWifiIp(adb, serial);
  const ip = pickMatchingLanIp(deviceWifiIp);
  if (!ip) {
    const msg = '관제 PC의 Wi-Fi/LAN IP 주소를 찾을 수 없습니다. 네트워크 연결을 확인해 주세요.';
    emit(totalSteps, 100, 'error', msg, { serial });
    return { ok: false, serial, message: msg };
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
    step++;
    emit(step, 48, 'install', `'${alias}' Agent APK 설치 중… (약 5~10초)`, { serial, alias });
    try {
      await runAdb(adb, ['-s', serial, 'install', '-r', '-g', apk], 60_000);
    } catch (installErr) {
      const msg = installErr instanceof Error ? installErr.message : String(installErr);
      if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE| signatures do not match/i.test(msg)) {
        // 이전 다른 PC 빌드 서명과 충돌하는 경우 기존 앱 제거 후 재설치
        emit(step, 58, 'install', '서명 충돌 감지 — 기존 Agent 제거 후 재설치 중…', { serial, alias });
        await runAdb(adb, ['-s', serial, 'uninstall', AGENT_PKG], 15_000).catch(() => '');
        await runAdb(adb, ['-s', serial, 'install', '-r', '-g', apk], 60_000);
      } else {
        throw installErr;
      }
    }

    step++;
    emit(step, 72, 'permissions', '필수 권한(화면 캡처·오버레이·절전 예외) 및 폐쇄망 Wi-Fi 설정 적용 중…', {
      serial,
      alias,
    });
    await grantAgentPermissions(adb, serial);
    await runAdb(
      adb,
      [
        '-s',
        serial,
        'shell',
        'am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null 2>&1 || true; am broadcast -a com.oculus.vrpowermanager.automation_disable >/dev/null 2>&1 || true; settings put global stay_on_while_plugged_in 7; settings put system screen_off_timeout 86400000; settings put secure sleep_timeout 86400000; setprop debug.oculus.guardian_pause 1; b=$(settings get system screen_brightness 2>/dev/null); if [ "$b" -lt 20 ] 2>/dev/null; then settings put system screen_brightness 180; fi',
      ],
      5_000,
    ).catch(() => '');

    step++;
    emit(step, 82, 'provision', `관제 서버 주소(${serverUrl}) 주입 및 무선 ADB(5555) 활성화 중…`, {
      serial,
      alias,
    });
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

    // 2) 헤드셋 미착용(슬립) 상태에서도 즉시 동작하는 안전한 전원 깨우기 후 PROVISION 브로드캐스트 전송
    await runAdb(
      adb,
      [
        '-s',
        serial,
        'shell',
        'input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true; sleep 0.3; if dumpsys power 2>/dev/null | grep -Eq "mWakefulness=(Asleep|Dozing)"; then input keyevent KEYCODE_POWER >/dev/null 2>&1 || true; fi',
      ],
      6_000,
    ).catch(() => '');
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

    const curTcpPort = await runAdb(adb, ['-s', serial, 'shell', 'getprop', 'service.adb.tcp.port'], 5_000).catch(() => '');
    if (curTcpPort.trim() !== '5555') {
      await runAdb(adb, ['-s', serial, 'tcpip', '5555'], 10_000).catch(() => '');
    }
    if (deviceWifiIp) {
      await runAdb(adb, ['connect', `${deviceWifiIp}:5555`], 6_000).catch(() => '');
    }
  } catch (e) {
    const msg = `등록 중 오류 발생: ${e instanceof Error ? e.message : String(e)}`;
    emit(totalSteps, 100, 'error', msg, { serial, alias });
    return {
      ok: false,
      serial,
      alias,
      serverUrl,
      deviceWifiIp,
      message: msg,
    };
  }

  step++;
  emit(step, 86, 'verify', '관제 서버 실시간 접속 확인 중…', { serial, alias });

  // 재설치·재연결 직후 기존 소켓이 닫힐 시간을 1초 확보한 뒤 최대 7초 검증
  await new Promise((r) => setTimeout(r, 1000));
  for (let i = 0; i < 14; i++) {
    if (isAgentConnected(serial)) {
      const wifiNote = wifiSynced
        ? ` · Wi-Fi(${wifi?.ssid.trim()}) 동기화`
        : wifiError
          ? ` (⚠ Wi-Fi 변경 실패: ${wifiError})`
          : '';
      const msg = `'${alias}' (${serial})${wifiNote} 등록 및 관제 서버 연결이 완료되었습니다! 이제 USB 케이블을 뽑으셔도 됩니다.`;
      emit(totalSteps, 100, 'done', msg, { serial, alias });
      return {
        ok: true,
        serial,
        alias,
        serverUrl,
        deviceWifiIp,
        wifiSynced,
        message: msg,
      };
    }
    const verifyPct = Math.min(98, 86 + Math.round(((i + 1) / 14) * 12));
    emit(step, verifyPct, 'verify', `관제 서버 실시간 접속 확인 중… (${i + 1}/14)`, { serial, alias });
    await new Promise((r) => setTimeout(r, 500));
  }

  const wifiFailPrefix = wifiError ? `[Wi-Fi 변경 실패: ${wifiError}] ` : '';

  if (!deviceWifiIp) {
    const msg = `${wifiFailPrefix}APK 및 권한 설정은 완료되었으나 헤드셋의 Wi-Fi가 연결되어 있지 않습니다. 헤드셋에서 관제 PC(${ip})와 같은 Wi-Fi에 연결하면 자동으로 대시보드에 표시됩니다.`;
    emit(totalSteps, 100, 'error', msg, { serial, alias });
    return { ok: false, serial, alias, serverUrl, message: msg };
  }

  const devPrefix = deviceWifiIp.split('.').slice(0, 3).join('.');
  const pcPrefix = ip.split('.').slice(0, 3).join('.');
  if (devPrefix !== pcPrefix) {
    const msg = `${wifiFailPrefix}설정은 완료되었으나 기기 Wi-Fi(${deviceWifiIp})가 관제 PC(${ip})와 다른 네트워크에 연결되어 있습니다. 헤드셋 Wi-Fi를 PC와 같은 공유기/망으로 변경해 주세요.`;
    emit(totalSteps, 100, 'error', msg, { serial, alias });
    return { ok: false, serial, alias, serverUrl, deviceWifiIp, message: msg };
  }

  const msg = `${wifiFailPrefix}설정은 완료되었으나 '${alias}' (기기 Wi-Fi: ${deviceWifiIp})가 관제 서버(${serverUrl})에 아직 접속하지 못했습니다. ① PC와 기기가 같은 Wi-Fi인지 ② Windows 방화벽에서 포트 ${wsPort}이 차단되지 않았는지 확인해 주세요.`;
  emit(totalSteps, 100, 'error', msg, { serial, alias });
  return { ok: false, serial, alias, serverUrl, deviceWifiIp, message: msg };
}
