/**
 * 가상 Quest 기기 시뮬레이터 (Quest 없이 서버/대시보드 개발·테스트용).
 *
 *   npm run fake-agents -- [대수=8] [--url=ws://127.0.0.1:8080] [--silent=3,5]
 *
 *   --silent=N,M : N,M 번째 기기는 COMMAND 에 응답하지 않음 → 3초 타임아웃 → ADB 폴백 경로 확인용
 *
 * 동작은 실제 Agent(AgentForegroundService)의 ACK 규칙을 따른다:
 *   LAUNCH_APP SUCCESS / STOP_APP UNSUPPORTED / SET_KIOSK SUCCESS / WAKE_UP SUCCESS / REBOOT UNSUPPORTED
 */
import { WebSocket } from 'ws';
import {
  isCommandMessage,
  isTargeted,
  type CommandAckMessage,
  type CommandMessage,
  type TelemetryMessage,
} from '../types/protocol';

const args = process.argv.slice(2);
const count = Number(args.find((a) => /^\d+$/.test(a)) ?? 8);
const url = args.find((a) => a.startsWith('--url='))?.slice(6) ?? 'ws://127.0.0.1:8080';
const silent = new Set(
  (args.find((a) => a.startsWith('--silent='))?.slice(9) ?? '').split(',').filter(Boolean).map(Number),
);
const maker = args.find((a) => a.startsWith('--maker='))?.slice(8);
const model = args.find((a) => a.startsWith('--model='))?.slice(8);
const deviceType = args.find((a) => a.startsWith('--type='))?.slice(7);

const GAME = 'com.example.content';
const rand = (min: number, max: number) => min + Math.random() * (max - min);

class FakeQuest {
  private ws: WebSocket | null = null;
  readonly serial: string;
  readonly alias: string;
  private ip: string;
  private battery = Math.round(rand(20, 100));
  private charging = Math.random() < 0.3;
  private temp = rand(30, 40);
  private rssi = Math.round(rand(-75, -45));
  private fg = '';
  private kiosk = false;
  private sdk = false;

  constructor(readonly index: number) {
    this.serial = `FAKE${String(index).padStart(10, '0')}`;
    this.alias = `Sim-${String(index).padStart(2, '0')}`;
    this.ip = `192.0.2.${100 + index}`;
  }

  start(): void {
    this.connect();
    setInterval(() => this.tick(), 3_000);
  }

  private connect(): void {
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.on('open', () => this.sendTelemetry());
    ws.on('message', (d) => this.onMessage(d.toString()));
    ws.on('close', () => setTimeout(() => this.connect(), 2_000));
    ws.on('error', () => undefined);
  }

  private tick(): void {
    this.temp = Math.min(48, Math.max(28, this.temp + rand(-0.4, 0.5)));
    this.rssi = Math.round(Math.min(-35, Math.max(-85, this.rssi + rand(-3, 3))));
    if (this.charging) this.battery = Math.min(100, this.battery + (Math.random() < 0.3 ? 1 : 0));
    else if (Math.random() < 0.2) this.battery = Math.max(1, this.battery - 1);
    this.sendTelemetry();
  }

  private sendTelemetry(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const msg: TelemetryMessage = {
      type: 'TELEMETRY',
      timestamp: Math.floor(Date.now() / 1000),
      device: {
        serial: this.serial,
        ip: this.ip,
        alias: this.alias,
        battery: this.battery,
        isCharging: this.charging,
        temperature: Math.round(this.temp * 10) / 10,
        wifiRssi: this.rssi,
        ...(maker ? { manufacturer: maker } : {}),
        ...(model ? { model } : {}),
        ...(deviceType ? { deviceType } : {}),
      },
      appState: { foregroundPackage: this.fg, kioskLocked: this.kiosk, sdkConnected: this.sdk },
    };
    this.ws.send(JSON.stringify(msg));
  }

  private onMessage(text: string): void {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (!isCommandMessage(data) || !isTargeted(data.target, this.serial)) return;
    if (silent.has(this.index)) return; // 무응답 기기 (타임아웃 테스트)
    const [status, message] = this.apply(data);
    const ack: CommandAckMessage = {
      type: 'COMMAND_ACK',
      commandId: data.commandId,
      serial: this.serial,
      action: data.action,
      status,
      message,
      timestamp: Math.floor(Date.now() / 1000),
    };
    setTimeout(() => {
      this.ws?.send(JSON.stringify(ack));
      this.sendTelemetry();
    }, rand(100, 500));
  }

  private apply(c: CommandMessage): [CommandAckMessage['status'], string] {
    const p = c.params;
    switch (c.action) {
      case 'LAUNCH_APP':
        this.fg = p.packageName ?? GAME;
        if (p.enableKiosk !== undefined) this.kiosk = p.enableKiosk;
        this.sdk = true;
        return ['SUCCESS', `launched ${this.fg}`];
      case 'OPEN_URL':
        this.fg = 'com.oculus.browser';
        if (p.enableKiosk !== undefined) this.kiosk = p.enableKiosk;
        return ['SUCCESS', `opened ${p.url ?? ''}`];
      case 'STOP_APP':
        this.kiosk = false;
        return ['UNSUPPORTED', 'kiosk released; no SDK link — use ADB force-stop'];
      case 'SET_KIOSK':
        if (p.enableKiosk === undefined) return ['FAILED', 'enableKiosk required'];
        this.kiosk = p.enableKiosk;
        return ['SUCCESS', `kiosk ${p.enableKiosk ? 'locked' : 'disabled'}`];
      case 'SET_MIRROR':
        return ['SUCCESS', p.enabled ? `mirror enabled (${p.width ?? 320}x${p.height ?? 180}@${p.fps ?? 1}fps)` : 'mirror disabled'];
      case 'SET_ALIAS':
        if (!p.alias?.trim()) return ['FAILED', 'alias required'];
        return ['SUCCESS', `alias set to ${p.alias.trim()}`];
      case 'SET_VOLUME':
        if (p.volumePct === undefined) return ['FAILED', 'volumePct required'];
        return ['SUCCESS', `volume set to ${p.volumePct}%`];
      case 'SET_BRIGHTNESS':
        if (p.brightnessPct === undefined) return ['FAILED', 'brightnessPct required'];
        return ['SUCCESS', `brightness set to ${p.brightnessPct}%`];
      case 'LIST_APPS':
        return ['SUCCESS', JSON.stringify([{ packageName: GAME, label: 'VR Training' }])];
      case 'CLEAR_MEMORY':
        return ['SUCCESS', '메모리 정리 완료 (RAM 72% → 54%)'];
      case 'WAKE_UP':
        return ['SUCCESS', 'wake requested'];
      case 'SLEEP':
        return ['SUCCESS', 'sleep requested'];
      case 'SET_KEEP_AWAKE':
        return ['SUCCESS', p.enabled === false ? 'keep-awake disabled' : 'keep-awake enabled'];
      case 'SET_ATTENTION':
        return ['SUCCESS', p.enabled === false ? 'attention overlay hidden' : 'attention overlay shown'];
      case 'CONFIGURE_SERVER':
        return ['SUCCESS', `server configured (${p.serverUrl ?? 'history updated'})`];
      case 'CLOSE_POPUPS':
        return ['SUCCESS', p.goHome ? 'sent HOME' : 'closed popups / BACK'];
      case 'SET_GUARDIAN':
        return ['UNSUPPORTED', 'guardian control uses ADB'];
      case 'REBOOT_DEVICE':
        return ['UNSUPPORTED', 'reboot requires system privilege; use ADB fallback'];
      case 'SHUTDOWN_DEVICE':
        return ['UNSUPPORTED', 'shutdown requires system privilege; use ADB fallback'];
    }
  }
}

console.log(`fake agents: ${count} → ${url}${silent.size ? ` (silent: ${[...silent].join(',')})` : ''}`);
for (let i = 1; i <= count; i++) new FakeQuest(i).start();
