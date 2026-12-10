import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebSocket } from 'ws';
import type { AdbExecutor } from '../adb/AdbBackupExecutor';
import { CommandRouter, summarizeAdbOutput } from '../core/CommandRouter';
import { DeviceRegistry } from '../core/DeviceRegistry';
import { adbFallbackShell, type CommandAckMessage, type CommandMessage, type TelemetryMessage } from '../types/protocol';

type AckBehavior = 'SUCCESS' | 'FAILED' | 'UNSUPPORTED' | 'SILENT';

function telemetry(serial: string, alias: string, ip = '192.168.0.101', fg = ''): TelemetryMessage {
  return {
    type: 'TELEMETRY',
    timestamp: 1,
    device: { serial, ip, alias, battery: 80, isCharging: false, temperature: 35, wifiRssi: -50 },
    appState: { foregroundPackage: fg, kioskLocked: false, sdkConnected: false },
  };
}

function setup(behavior: AckBehavior, opts: { ip?: string; fg?: string } = {}) {
  const registry = new DeviceRegistry();
  const adbCalls: Array<{ ip: string; shell: string; expectDisconnect?: boolean }> = [];
  const sent: CommandMessage[] = [];
  let adbFail = false;

  const adb: AdbExecutor = {
    async run(target, shell, runOpts) {
      adbCalls.push({ ip: target.ip, shell, expectDisconnect: runOpts?.expectDisconnect });
      if (adbFail) throw new Error('connect refused');
      return '';
    },
  };
  const router = new CommandRouter(registry, adb, { ackTimeoutMs: 60 });

  const socket = {
    readyState: 1,
    close() {},
    send(text: string) {
      const cmd = JSON.parse(text) as CommandMessage;
      sent.push(cmd);
      if (behavior === 'SILENT') return;
      const ack: CommandAckMessage = {
        type: 'COMMAND_ACK',
        commandId: cmd.commandId,
        serial: 'S1',
        action: cmd.action,
        status: behavior,
        message: `fake ${behavior}`,
        timestamp: 1,
      };
      setTimeout(() => router.handleAck(ack), 5);
    },
  } as unknown as WebSocket;

  registry.upsertTelemetry(telemetry('S1', 'Quest-01', opts.ip, opts.fg), socket);
  return { registry, router, adbCalls, sent, failAdb: () => (adbFail = true) };
}

test('Agent SUCCESS → ADB 미사용', async () => {
  const t = setup('SUCCESS');
  const [r] = await t.router.dispatch({
    target: 'ALL',
    action: 'LAUNCH_APP',
    params: { packageName: 'com.x.y' },
  });
  assert.equal(r.route, 'AGENT');
  assert.equal(r.success, true);
  assert.equal(t.adbCalls.length, 0);
});

test('Agent 무응답(3초 타임아웃) → ADB 폴백', async () => {
  const t = setup('SILENT');
  const [r] = await t.router.dispatch({
    target: 'S1',
    action: 'LAUNCH_APP',
    params: { packageName: 'com.x.y' },
  });
  assert.equal(r.agentOutcome, 'TIMEOUT');
  assert.equal(r.route, 'ADB');
  assert.equal(r.success, true);
  assert.deepEqual(t.adbCalls, [
    {
      ip: '192.168.0.101',
      shell: 'monkey -p com.x.y -c android.intent.category.LAUNCHER 1',
      expectDisconnect: false, // 일반 명령은 연결 끊김을 성공으로 보지 않는다
    },
  ]);
});

test('STOP_APP: Agent UNSUPPORTED → am force-stop 폴백', async () => {
  const t = setup('UNSUPPORTED');
  const [r] = await t.router.dispatch({ target: 'S1', action: 'STOP_APP', params: { packageName: 'com.x.y' } });
  assert.equal(r.agentOutcome, 'UNSUPPORTED');
  assert.equal(r.route, 'ADB');
  assert.equal(t.adbCalls[0].shell, 'am force-stop com.x.y');
});

test('STOP_APP 패키지 생략: 포그라운드 앱으로 보완, 시스템 패키지는 거부', async () => {
  const a = setup('UNSUPPORTED', { fg: 'com.game.vr' });
  await a.router.dispatch({ target: 'S1', action: 'STOP_APP' });
  assert.equal(a.adbCalls[0].shell, 'am force-stop com.game.vr');

  const b = setup('UNSUPPORTED', { fg: 'com.oculus.vrshell' });
  const [r] = await b.router.dispatch({ target: 'S1', action: 'STOP_APP' });
  assert.equal(b.adbCalls.length, 0);
  assert.equal(r.success, false);
});

test('SET_KIOSK 무응답 → ADB 대체 불가, 실패 반환', async () => {
  const t = setup('SILENT');
  const [r] = await t.router.dispatch({ target: 'S1', action: 'SET_KIOSK', params: { enableKiosk: true } });
  assert.equal(r.success, false);
  assert.equal(r.route, 'NONE');
  assert.equal(t.adbCalls.length, 0);
});

test('REBOOT_DEVICE: Agent 를 거치지 않고 ADB 직행', async () => {
  const t = setup('SUCCESS');
  const [r] = await t.router.dispatch({ target: 'S1', action: 'REBOOT_DEVICE' });
  assert.equal(t.sent.length, 0);
  assert.equal(r.route, 'ADB');
  assert.equal(t.adbCalls[0].shell, 'reboot');
  // 재부팅은 연결 끊김을 성공으로 처리하도록 executor 에 알린다
  assert.equal(t.adbCalls[0].expectDisconnect, true);
});

test('Agent 오프라인(소켓 없음) → 마지막 IP 로 ADB 폴백', async () => {
  const t = setup('SUCCESS');
  t.registry.detachSocket(t.registry.getSocket('S1')!);
  const [r] = await t.router.dispatch({ target: 'S1', action: 'WAKE_UP' });
  assert.equal(r.agentOutcome, 'OFFLINE');
  assert.equal(r.route, 'ADB');
  assert.match(t.adbCalls[0].shell, /com\.oculus\.vrpowermanager\.prox_close/);
  assert.match(t.adbCalls[0].shell, /KEYCODE_WAKEUP/);
});

test('IP 미확보(0.0.0.0) → ADB 시도하지 않고 사유 반환', async () => {
  const t = setup('SILENT', { ip: '0.0.0.0' });
  const [r] = await t.router.dispatch({ target: 'S1', action: 'WAKE_UP' });
  assert.equal(r.success, false);
  assert.match(r.message, /no valid IP/);
  assert.equal(t.adbCalls.length, 0);
});

test('ADB 실패 시 Agent/ADB 사유를 함께 보고', async () => {
  const t = setup('SILENT');
  t.failAdb();
  const [r] = await t.router.dispatch({ target: 'S1', action: 'WAKE_UP' });
  assert.equal(r.success, false);
  assert.equal(r.route, 'ADB');
  assert.match(r.message, /connect refused/);
});

test('늦게 도착한 ACK 는 무시 (타임아웃 후)', async () => {
  const t = setup('SILENT');
  const p = t.router.dispatch({ target: 'S1', action: 'WAKE_UP' });
  const cmdId = await new Promise<string>((res) => {
    const i = setInterval(() => {
      if (t.sent[0]) {
        clearInterval(i);
        res(t.sent[0].commandId);
      }
    }, 5);
  });
  await p;
  assert.doesNotThrow(() =>
    t.router.handleAck({
      type: 'COMMAND_ACK', commandId: cmdId, serial: 'S1', action: 'WAKE_UP',
      status: 'SUCCESS', message: 'late', timestamp: 1,
    }),
  );
});

test('ADB 출력 요약: monkey 잡음 제거 + 실행 대상 없음은 실패', () => {
  const noisy = 'bash arg: -p\n  bash arg: com.oculus.browser\nargs: [-p, com.oculus.browser]\n arg: "-p"\nEvents injected: 1\n## Network stats: elapsed time=12ms';
  assert.deepEqual(summarizeAdbOutput('LAUNCH_APP', 'com.oculus.browser', noisy), {
    ok: true,
    text: 'launched com.oculus.browser (monkey)',
  });
  const none = '** No activities found to run, monkey aborted.';
  assert.deepEqual(summarizeAdbOutput('LAUNCH_APP', 'com.x.y', none), {
    ok: false,
    text: 'no launchable activity for com.x.y',
  });
  // 그 외 액션: 잡음 줄 건너뛰고 첫 의미 있는 줄만, 빈 출력은 빈 문자열
  assert.deepEqual(summarizeAdbOutput('STOP_APP', 'com.x.y', 'bash arg: x\nSome real line\nmore'), {
    ok: true,
    text: 'Some real line',
  });
  assert.equal(summarizeAdbOutput('WAKE_UP', undefined, '').text, '');
});

test('SET_GUARDIAN: Agent 를 거치지 않고 ADB 직행 (끄기=pause 1, 켜기=pause 0)', async () => {
  const t = setup('SUCCESS');
  const [offRes] = await t.router.dispatch({ target: 'S1', action: 'SET_GUARDIAN', params: { enabled: false } });
  const [onRes] = await t.router.dispatch({ target: 'S1', action: 'SET_GUARDIAN', params: { enabled: true } });
  assert.equal(t.sent.length, 0);
  assert.equal(offRes.route, 'ADB');
  assert.equal(offRes.success, true);
  assert.match(t.adbCalls[0].shell, /setprop debug\.oculus\.guardian_pause 1/);
  assert.equal(onRes.route, 'ADB');
  assert.equal(onRes.success, true);
  assert.match(t.adbCalls[1].shell, /setprop debug\.oculus\.guardian_pause 0/);
});

test('OPEN_URL: Agent 성공 시 ADB 미사용, 구버전 Agent 실패 시 기기명 부착 + thisisunsafe ADB 폴백', async () => {
  const ok = setup('SUCCESS');
  const [r1] = await ok.router.dispatch({
    target: 'S1',
    action: 'OPEN_URL',
    params: { url: 'https://10.130.45.137:8443', useLocalTunnel: true, appendAlias: true },
  });
  assert.equal(r1.route, 'AGENT');
  assert.equal(r1.success, true);
  assert.equal(ok.adbCalls.length, 0);

  const fb = setup('FAILED');
  const [r2] = await fb.router.dispatch({
    target: 'S1',
    action: 'OPEN_URL',
    params: { url: 'https://10.130.45.137:8443', appendAlias: true },
  });
  assert.equal(r2.route, 'ADB');
  assert.equal(r2.success, true);
  assert.match(fb.adbCalls[0].shell, /com\.oculus\.browser/);
  assert.match(fb.adbCalls[0].shell, /autojoin=1/);
  assert.match(fb.adbCalls[0].shell, /thisisunsafe/);
});

test('CONFIGURE_SERVER: Agent 성공 시 ADB 미사용, 구버전 Agent 실패 시 PROVISION 브로드캐스트 폴백', async () => {
  const ok = setup('SUCCESS');
  const [r1] = await ok.router.dispatch({
    target: 'S1',
    action: 'CONFIGURE_SERVER',
    params: { serverHistory: ['ws://192.168.0.10:8080', 'ws://192.168.137.1:8080'] },
  });
  assert.equal(r1.route, 'AGENT');
  assert.equal(r1.success, true);
  assert.equal(ok.adbCalls.length, 0);

  const fb = setup('UNSUPPORTED');
  const [r2] = await fb.router.dispatch({
    target: 'S1',
    action: 'CONFIGURE_SERVER',
    params: {
      serverUrl: 'ws://192.168.137.1:8080',
      serverHistory: ['ws://192.168.137.1:8080', 'ws://192.168.0.10:8080'],
    },
  });
  assert.equal(r2.route, 'ADB');
  assert.equal(r2.success, true);
  assert.match(fb.adbCalls[0].shell, /com\.questmdm\.agent\.action\.PROVISION/);
  assert.match(fb.adbCalls[0].shell, /serverHistory/);
});

test('DeviceRegistry.touchBySocket: 프레임/Pong 수신 시 오프라인 sweep 방지 후 무통신 시 OFFLINE 전환', async () => {
  const registry = new DeviceRegistry(40);
  const socket = {
    readyState: 1,
    close() {},
    terminate() {},
    send() {},
  } as unknown as WebSocket;

  registry.upsertTelemetry(telemetry('S_TOUCH', 'Quest-Touch'), socket);
  await new Promise((r) => setTimeout(r, 25));
  registry.touchBySocket(socket);
  await new Promise((r) => setTimeout(r, 25));
  (registry as unknown as { sweep(): void }).sweep();

  const aliveSnap = registry.get('S_TOUCH');
  assert.equal(aliveSnap?.status, 'ONLINE');
  assert.equal(aliveSnap?.agentConnected, true);

  await new Promise((r) => setTimeout(r, 55));
  (registry as unknown as { sweep(): void }).sweep();

  const offlineSnap = registry.get('S_TOUCH');
  assert.equal(offlineSnap?.status, 'OFFLINE');
  assert.equal(offlineSnap?.agentConnected, false);
  assert.equal(offlineSnap?.screenOn, false);
});

test('DeviceRegistry.detachSocket: 짧은 재접속 유예(detachGraceMs) 내 복귀 시 ONLINE 유지, 초과 시 OFFLINE 전환', async () => {
  const registry = new DeviceRegistry(10_000, undefined, undefined, 50);
  const s1 = { readyState: 1, close() {}, terminate() {}, send() {} } as unknown as WebSocket;
  const s2 = { readyState: 1, close() {}, terminate() {}, send() {} } as unknown as WebSocket;

  registry.upsertTelemetry(telemetry('S_GRACE', 'Quest-Grace'), s1);
  registry.detachSocket(s1);
  assert.equal(registry.get('S_GRACE')?.status, 'ONLINE');

  await new Promise((r) => setTimeout(r, 20));
  registry.upsertTelemetry(telemetry('S_GRACE', 'Quest-Grace'), s2);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(registry.get('S_GRACE')?.status, 'ONLINE');
  assert.equal(registry.get('S_GRACE')?.agentConnected, true);

  registry.detachSocket(s2);
  assert.equal(registry.get('S_GRACE')?.status, 'ONLINE');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(registry.get('S_GRACE')?.status, 'OFFLINE');
  assert.equal(registry.get('S_GRACE')?.agentConnected, false);
  assert.equal(registry.get('S_GRACE')?.screenOn, false);
});

test('adbFallbackShell(WAKE_UP): Quest 3S 자동절전 차단 및 안전한 물리 전원키 에뮬레이션 포함', () => {
  const wakeShell = adbFallbackShell('WAKE_UP', {}) ?? '';
  assert.match(wakeShell, /automation_disable/);
  assert.match(wakeShell, /KEYCODE_WAKEUP/);
  assert.match(wakeShell, /mWakefulness=\(Asleep\|Dozing\).*KEYCODE_POWER/);
});
