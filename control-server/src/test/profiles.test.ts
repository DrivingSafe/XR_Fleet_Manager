import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeviceProfileRegistry } from '../devices/profiles';

test('manufacturer 판정: Oculus/Meta → QUEST, XREAL → XREAL_AURA', () => {
  const reg = new DeviceProfileRegistry();
  assert.equal(reg.detect({ manufacturer: 'Oculus', model: 'Quest 3' }), 'QUEST');
  assert.equal(reg.detect({ manufacturer: 'Meta', model: 'Quest 3S' }), 'QUEST');
  assert.equal(reg.detect({ manufacturer: 'XREAL', model: 'Aura' }), 'XREAL_AURA');
});

test('정보 없음 → QUEST (하위 호환), 모르는 제조사 → ANDROID', () => {
  const reg = new DeviceProfileRegistry();
  assert.equal(reg.detect({}), 'QUEST');
  assert.equal(reg.detect({ manufacturer: 'AcmeCorp', model: 'X1' }), 'ANDROID');
});

test('명시적 deviceType 우선 판정', () => {
  const reg = new DeviceProfileRegistry();
  assert.equal(reg.detect({ deviceType: 'XREAL_AURA', manufacturer: 'Meta' }), 'XREAL_AURA');
});

test('외부 JSON 으로 새 제품 추가 + 잘못된 id 무시 + capability 부분 덮어쓰기', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'questmdm-prof-'));
  const file = path.join(tmp, 'device-profiles.json');
  fs.writeFileSync(
    file,
    JSON.stringify([
      {
        id: 'ACME_X1',
        label: 'Acme X1',
        vendor: 'Acme',
        aliasPrefix: 'X1',
        match: { manufacturer: '^acme$', model: 'x1' },
        capabilities: { kiosk: false },
        verified: false,
      },
      {
        id: 'bad-id!',
        label: 'Invalid',
      },
      {
        id: 'XREAL_AURA',
        capabilities: { mirror: false },
      },
    ]),
  );

  const reg = new DeviceProfileRegistry(file);
  assert.equal(reg.detect({ manufacturer: 'Acme', model: 'X1 Pro' }), 'ACME_X1');
  const acme = reg.get('ACME_X1');
  assert.equal(acme.capabilities.kiosk, false);
  assert.equal(acme.capabilities.mirror, true); // GENERIC 기본값 유지
  assert.equal(reg.get('bad-id!').id, 'bad-id!'); // 미등록 폴백
  assert.equal(reg.list().some((p) => p.id === 'bad-id!'), false);

  const xreal = reg.get('XREAL_AURA');
  assert.equal(xreal.capabilities.mirror, false);
  assert.equal(xreal.capabilities.kiosk, true); // 내장 기본값 유지

  fs.rmSync(tmp, { recursive: true, force: true });
});
