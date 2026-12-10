import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSavedWifiGuardInstallCmd,
  buildWifiGuardInstallCmd,
  isConnectedToTargetSsid,
  OFFLINE_WIFI_SHELL,
  parseConnectedWifiSsid,
  parseUsbAdbDevices,
  parseWifiSavedNetworks,
  shQuote,
  STOP_WIFI_GUARD_SHELL,
} from '../adb/UsbProvisioner';

test('parseWifiSavedNetworks: 표준 Android list-networks 출력 파싱 (공백·따옴표·한글 포함)', () => {
  const raw = [
    'Network Id      SSID                         Security type',
    '0               "HD Office WiFi"             wpa2-psk',
    '1               Quest_Hotspot                wpa3-sae',
    '2               실습실 전용망 5G               open',
    '3               Corp-8021x                   wpa2-eap',
  ].join('\n');

  const parsed = parseWifiSavedNetworks(raw);
  assert.deepEqual(parsed, [
    { id: 0, ssid: 'HD Office WiFi', security: 'wpa2-psk' },
    { id: 1, ssid: 'Quest_Hotspot', security: 'wpa3-sae' },
    { id: 2, ssid: '실습실 전용망 5G', security: 'open' },
    { id: 3, ssid: 'Corp-8021x', security: 'wpa2-eap' },
  ]);
});

test('parseWifiSavedNetworks: 비어 있거나 헤더만 있는 출력은 빈 배열 반환', () => {
  assert.deepEqual(parseWifiSavedNetworks('Network Id      SSID      Security type\n'), []);
  assert.deepEqual(parseWifiSavedNetworks(''), []);
});

test('parseConnectedWifiSsid & isConnectedToTargetSsid: 정확한 SSID 일치 및 부분접두사 오판 방지', () => {
  const connected = 'Wifi is enabled\nWifi is connected to "Lab"\n';
  assert.equal(parseConnectedWifiSsid(connected), 'Lab');
  assert.equal(isConnectedToTargetSsid(connected, 'Lab'), true);
  assert.equal(isConnectedToTargetSsid(connected, 'Lab_Guest'), false);

  const guest = 'Wifi is enabled\nWifi is connected to "Lab_Guest"\n';
  assert.equal(isConnectedToTargetSsid(guest, 'Lab'), false);
  assert.equal(isConnectedToTargetSsid(guest, 'Lab_Guest'), true);
});

test('parseConnectedWifiSsid: 미연결 및 unknown ssid 처리', () => {
  assert.equal(parseConnectedWifiSsid('Wifi is enabled\nWifi is not connected\n'), null);
  assert.equal(parseConnectedWifiSsid('WifiInfo: SSID: "<unknown ssid>", BSSID: 02:00:00:00:00:00'), null);
  assert.equal(parseConnectedWifiSsid('WifiInfo: SSID: "XR_Training", BSSID: aa:bb:cc:dd:ee:ff'), 'XR_Training');
  assert.equal(isConnectedToTargetSsid('WifiInfo: SSID: "XR_Training", RSSI: -48', 'XR_Training'), true);
});

test('isConnectedToTargetSsid: Android UTF-8 16진수 이스케이프 한글 SSID 매칭', () => {
  const target = '실습실';
  const hex = Buffer.from(target, 'utf8').toString('hex');
  assert.equal(isConnectedToTargetSsid(`Wifi is connected to "${hex}"`, target), true);
  assert.equal(isConnectedToTargetSsid(`Wifi is connected to "0x${hex.toUpperCase()}"`, target), true);
  const slashEscaped = '\\xec\\x8b\\xa4\\xec\\x8a\\xb5\\xec\\x8b\\xa4';
  assert.equal(isConnectedToTargetSsid(`Wifi is connected to "${slashEscaped}"`, target), true);
  assert.equal(isConnectedToTargetSsid('Wifi is connected to "other"', target), false);
});

test('shQuote: 공백·작은따옴표·특수문자가 포함된 SSID/비밀번호 안전 이스케이프', () => {
  assert.equal(shQuote("It's My $WiFi; & !"), `'It'\\''s My $WiFi; & !'`);
  const inner = `cmd wifi connect-network ${shQuote("XR'Lab 5G")} wpa2 ${shQuote("p@ss'word!")}`;
  const wrapped = `nohup sh -c ${shQuote(inner)} >/dev/null 2>&1 &`;
  assert.ok(wrapped.startsWith("nohup sh -c '"));
  assert.ok(wrapped.includes("'\\''"));
});

test('OFFLINE_WIFI_SHELL: 폐쇄망 Wi-Fi 절전 차단 및 Deep Doze 비활성화 명령 포함', () => {
  assert.match(OFFLINE_WIFI_SHELL, /captive_portal_mode 0/);
  assert.match(OFFLINE_WIFI_SHELL, /wifi_sleep_policy 2/);
  assert.match(OFFLINE_WIFI_SHELL, /wifi_idle_ms 86400000/);
  assert.match(OFFLINE_WIFI_SHELL, /wifi_suspend_optimizations_enabled 0/);
  assert.match(OFFLINE_WIFI_SHELL, /network_recommendations_enabled 0/);
  assert.match(OFFLINE_WIFI_SHELL, /wifi_connected_mac_randomization_enabled 0/);
  assert.match(OFFLINE_WIFI_SHELL, /adb_allowed_connection_time 0/);
  assert.match(OFFLINE_WIFI_SHELL, /device_config put connectivity captive_portal_mode 0/);
  assert.match(OFFLINE_WIFI_SHELL, /CLOSE_SYSTEM_DIALOGS/);
  assert.match(OFFLINE_WIFI_SHELL, /dumpsys deviceidle disable deep/);
});

test('buildWifiGuardInstallCmd: 영문/한글 SSID 와 특수문자 비밀번호 안전 이스케이프 및 라디오 재시작 복구 포함', () => {
  const asciiCmd = buildWifiGuardInstallCmd({ ssid: "XR'Lab 5G", password: "p@ss'word!", security: 'wpa2' });
  assert.ok(asciiCmd.startsWith(STOP_WIFI_GUARD_SHELL));
  assert.match(asciiCmd, /umask 077/);
  assert.match(asciiCmd, /chmod 600 \/data\/local\/tmp\/questmdm_wifi_guard\.sh/);
  assert.match(asciiCmd, /setsid sh \/data\/local\/tmp\/questmdm_wifi_guard\.sh/);
  const m1 = asciiCmd.match(/printf '%s' '([^']+)'/);
  assert.ok(m1?.[1]);
  const decoded1 = Buffer.from(m1[1], 'base64').toString('utf8');
  assert.match(decoded1, /questmdm_wifi_guard\.pid/);
  assert.match(decoded1, /sleep 8/);
  assert.match(decoded1, /ip -4 addr show wlan0/);
  assert.match(decoded1, /cmd wifi set-wifi-enabled disabled/);
  assert.match(decoded1, /cmd wifi connect-network 'XR'\\''Lab 5G' wpa2 'p@ss'\\''word!'/);
  assert.match(decoded1, /wpa3 'p@ss'\\''word!'/);

  const krCmd = buildWifiGuardInstallCmd({ ssid: '실습실_5G', password: '', security: 'open' });
  const m2 = krCmd.match(/printf '%s' '([^']+)'/);
  assert.ok(m2?.[1]);
  const decoded2 = Buffer.from(m2[1], 'base64').toString('utf8');
  assert.match(decoded2, /\*"Wifi is connected"\*/);
  assert.match(decoded2, /cmd wifi connect-network '실습실_5G' open/);
});

test('buildSavedWifiGuardInstallCmd: 자격증명 없는 기존 기기용 라디오/스캔 자동 복구 가드 생성', () => {
  const cmdAscii = buildSavedWifiGuardInstallCmd('iptime5g');
  const m1 = cmdAscii.match(/printf '%s' '([^']+)'/);
  assert.ok(m1?.[1]);
  const decoded1 = Buffer.from(m1[1], 'base64').toString('utf8');
  assert.match(decoded1, /'iptime5g'/);
  assert.doesNotMatch(decoded1, /cmd wifi connect-network/);
  assert.match(decoded1, /cmd wifi start-scan/);
  assert.match(decoded1, /cmd wifi set-wifi-enabled disabled/);

  const cmdGeneric = buildSavedWifiGuardInstallCmd();
  const m2 = cmdGeneric.match(/printf '%s' '([^']+)'/);
  assert.ok(m2?.[1]);
  const decoded2 = Buffer.from(m2[1], 'base64').toString('utf8');
  assert.match(decoded2, /\*"Wifi is connected"\*/);
});

test('parseUsbAdbDevices: 데몬 시작 메시지 및 무선 IP 항목 제외 후 USB 시리얼/상태 정확 파싱', () => {
  const raw = [
    '* daemon not running; starting now at tcp:5037',
    '* daemon started successfully',
    'List of devices attached',
    '2G0YC1ZF740123\tdevice',
    '2G0YC1ZF740456\tunauthorized',
    '2G0YC1ZF740789\toffline',
    '192.168.0.105:5555\tdevice',
    '',
  ].join('\n');
  assert.deepEqual(parseUsbAdbDevices(raw), [
    { serial: '2G0YC1ZF740123', state: 'device' },
    { serial: '2G0YC1ZF740456', state: 'unauthorized' },
    { serial: '2G0YC1ZF740789', state: 'offline' },
  ]);
});
