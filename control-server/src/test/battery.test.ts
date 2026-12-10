import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebSocket } from 'ws';
import { parseAdbBatteryPower } from '../adb/BatteryPower';
import { DeviceRegistry } from '../core/DeviceRegistry';
import type { TelemetryMessage } from '../types/protocol';

function telemetry(serial: string, battery: number, isCharging: boolean): TelemetryMessage {
  return {
    type: 'TELEMETRY',
    timestamp: 1,
    device: { serial, ip: '192.168.0.101', alias: 'Quest-01', battery, isCharging, temperature: 36, wifiRssi: -50 },
    appState: { foregroundPackage: '', kioskLocked: false, sdkConnected: false },
  };
}

test('parseAdbBatteryPower: Quest PD 고속 충전 전력(W)·최대 협상 전력·전원 소스 파싱', () => {
  const sample = [
    'Current Battery Service state:',
    '  AC powered: true',
    '  USB powered: false',
    '  Wireless powered: false',
    '  Max charging current: 3000000',
    '  Max charging voltage: 9000000',
    '  level: 54',
    '  voltage: 4150',
    '---SYSFS_CURR---',
    '-3400000',
    '---SYSFS_VOLT---',
    '4150000',
  ].join('\n');

  const parsed = parseAdbBatteryPower(sample);
  assert.equal(parsed.chargeSource, 'AC');
  assert.equal(parsed.chargeMaxWatts, 27);
  assert.equal(parsed.chargeWatts, 14.1);
});

test('parseAdbBatteryPower: PC USB 저속 충전 (sysfs 없음 → 협상 최대 전력만 파싱)', () => {
  const sample = [
    '  AC powered: false',
    '  USB powered: true',
    '  Max charging current: 500000',
    '  Max charging voltage: 5000000',
    '---SYSFS_CURR---',
    '---SYSFS_VOLT---',
  ].join('\n');

  const parsed = parseAdbBatteryPower(sample);
  assert.equal(parsed.chargeSource, 'USB');
  assert.equal(parsed.chargeMaxWatts, 2.5);
  assert.equal(parsed.chargeWatts, undefined);
});

test('DeviceRegistry: 충전 %/h 기울기 계산, 상태 전환 시 초기화, updateChargeMetrics 병합', () => {
  const registry = new DeviceRegistry();
  const socket = { readyState: 1, close() {}, terminate() {}, send() {} } as unknown as WebSocket;

  const t0 = 1_700_000_000_000;
  const s1 = registry.upsertTelemetry(telemetry('S_CHG', 50, true), socket, t0);
  assert.equal(s1.batteryRatePerHour, undefined);

  // 2분 후 +2% → +60%/h
  const s2 = registry.upsertTelemetry(telemetry('S_CHG', 52, true), socket, t0 + 120_000);
  assert.equal(s2.batteryRatePerHour, 60);

  registry.updateChargeMetrics('S_CHG', { chargeWatts: 18.2, chargeMaxWatts: 27, chargeSource: 'AC' });
  const polled = registry.get('S_CHG');
  assert.equal(polled?.chargeWatts, 18.2);
  assert.equal(polled?.chargeMaxWatts, 27);
  assert.equal(polled?.chargeSource, 'AC');

  // 케이블 분리(isCharging=false) 시 기울기/전력 초기화
  const s3 = registry.upsertTelemetry(telemetry('S_CHG', 52, false), socket, t0 + 150_000);
  assert.equal(s3.batteryRatePerHour, undefined);
  assert.equal(s3.chargeWatts, undefined);
});
