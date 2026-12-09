import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isConnectedToTargetSsid,
  parseConnectedWifiSsid,
  parseWifiSavedNetworks,
  shQuote,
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
