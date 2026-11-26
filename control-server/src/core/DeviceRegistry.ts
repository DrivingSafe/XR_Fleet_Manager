import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { WebSocket } from 'ws';
import type { DeviceProfileRegistry } from '../devices/profiles';
import {
  DEVICE_OFFLINE_TIMEOUT_MS,
  TARGET_ALL,
  type CommandTarget,
  type DeviceSnapshot,
  type TelemetryMessage,
} from '../types/protocol';

interface Entry {
  snapshot: DeviceSnapshot;
  socket: WebSocket | null;
}

const WS_OPEN = 1;

/**
 * 연결된 Quest 기기의 최신 상태와 serial ↔ ip ↔ WebSocket 매핑.
 * 첫 TELEMETRY 수신 = 기기 등록. 오프라인이 되어도 기록은 유지한다
 * (마지막 IP 로 ADB 비상 폴백이 가능해야 하므로).
 *
 * 이벤트: 'update' (snapshot: DeviceSnapshot) — 상태 변화/오프라인 전환 시
 */
export class DeviceRegistry extends EventEmitter {
  private readonly entries = new Map<string, Entry>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly offlineMs: number = DEVICE_OFFLINE_TIMEOUT_MS,
    private readonly persistPath?: string,
    private readonly profiles?: DeviceProfileRegistry,
  ) {
    super();
    this.loadPersisted();
  }

  start(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), 1_000);
    this.sweeper.unref();
  }

  stop(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  onUpdate(listener: (snapshot: DeviceSnapshot) => void): void {
    this.on('update', listener);
  }

  /** TELEMETRY 반영. 같은 serial 이 새 소켓으로 접속하면 이전 소켓은 닫는다. */
  upsertTelemetry(msg: TelemetryMessage, socket: WebSocket): DeviceSnapshot {
    const { device: d, appState: a } = msg;
    const prev = this.entries.get(d.serial);

    const entry: Entry = {
      socket,
      snapshot: {
        serial: d.serial,
        ip: d.ip,
        alias: d.alias,
        battery: d.battery,
        isCharging: d.isCharging,
        temperature: d.temperature,
        wifiRssi: d.wifiRssi,
        ...(d.screenOn !== undefined ? { screenOn: d.screenOn } : {}),
        ...(d.ramUsedPct !== undefined ? { ramUsedPct: d.ramUsedPct } : {}),
        ...(d.storageFreeGb !== undefined ? { storageFreeGb: d.storageFreeGb } : {}),
        ...(d.wifiLinkMbps !== undefined ? { wifiLinkMbps: d.wifiLinkMbps } : {}),
        ...(d.wifiFreqMhz !== undefined ? { wifiFreqMhz: d.wifiFreqMhz } : {}),
        ...(d.volumePct !== undefined ? { volumePct: d.volumePct } : {}),
        ...(d.brightnessPct !== undefined ? { brightnessPct: d.brightnessPct } : {}),
        deviceType: this.profiles ? this.profiles.detect(d) : (d.deviceType ?? 'QUEST'),
        ...(d.agentVersion !== undefined ? { agentVersion: d.agentVersion } : {}),
        ...(d.manufacturer !== undefined ? { manufacturer: d.manufacturer } : {}),
        ...(d.model !== undefined ? { model: d.model } : {}),
        foregroundPackage: a.foregroundPackage,
        kioskLocked: a.kioskLocked,
        sdkConnected: a.sdkConnected,
        status: 'ONLINE',
        lastSeen: Date.now(),
        agentConnected: true,
      },
    };
    this.entries.set(d.serial, entry);
    if (!prev || prev.snapshot.alias !== entry.snapshot.alias || prev.snapshot.ip !== entry.snapshot.ip) {
      this.savePersisted();
    }

    // entry.socket 을 먼저 교체했으므로, 이전 소켓의 close 이벤트가 와도 detachSocket 은 무시된다
    if (prev?.socket && prev.socket !== socket) {
      prev.socket.close(1008, 'replaced by newer connection');
    }

    this.emit('update', entry.snapshot);
    return entry.snapshot;
  }

  /** 소켓이 끊기면 해당 기기를 즉시 OFFLINE 처리 (타임아웃 10초를 기다리지 않음) */
  detachSocket(socket: WebSocket): void {
    for (const entry of this.entries.values()) {
      if (entry.socket !== socket) continue;
      entry.socket = null;
      entry.snapshot = { ...entry.snapshot, status: 'OFFLINE', agentConnected: false };
      this.emit('update', entry.snapshot);
    }
  }

  get(serial: string): DeviceSnapshot | undefined {
    return this.entries.get(serial)?.snapshot;
  }

  /** 열려 있는 Agent 소켓 (없으면 undefined) */
  getSocket(serial: string): WebSocket | undefined {
    const s = this.entries.get(serial)?.socket;
    return s && s.readyState === WS_OPEN ? s : undefined;
  }

  list(): DeviceSnapshot[] {
    return [...this.entries.values()]
      .map((e) => e.snapshot)
      .sort((a, b) => a.alias.localeCompare(b.alias, undefined, { numeric: true }));
  }

  /** "ALL" | serial | serial[] → 등록된 기기 목록 (오프라인 포함: ADB 폴백 대상이 될 수 있음) */
  resolveTargets(target: CommandTarget): DeviceSnapshot[] {
    const all = this.list();
    const wanted = Array.isArray(target) ? target : [target];
    if (wanted.includes(TARGET_ALL)) return all;
    const set = new Set(wanted);
    return all.filter((d) => set.has(d.serial));
  }

  remove(serial: string): boolean {
    const entry = this.entries.get(serial);
    if (!entry) return false;
    try {
      entry.socket?.close(1000, 'removed');
    } catch {
      /* ignore */
    }
    this.entries.delete(serial);
    this.savePersisted();
    return true;
  }

  private loadPersisted(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8')) as DeviceSnapshot[];
      if (!Array.isArray(raw)) return;
      for (const d of raw) {
        if (!d?.serial) continue;
        this.entries.set(d.serial, {
          socket: null,
          snapshot: {
            ...d,
            deviceType: d.deviceType || 'QUEST',
            status: 'OFFLINE',
            agentConnected: false,
            sdkConnected: false,
          },
        });
      }
    } catch {
      /* 손상된 파일 무시 */
    }
  }

  private savePersisted(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const data = this.list().map((d) => ({
        ...d,
        status: 'OFFLINE' as const,
        agentConnected: false,
        sdkConnected: false,
      }));
      fs.writeFileSync(this.persistPath, JSON.stringify(data, null, 2), 'utf8');
    } catch {
      /* ignore */
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (entry.snapshot.status === 'ONLINE' && now - entry.snapshot.lastSeen > this.offlineMs) {
        entry.snapshot = { ...entry.snapshot, status: 'OFFLINE' };
        this.emit('update', entry.snapshot);
      }
    }
  }
}
