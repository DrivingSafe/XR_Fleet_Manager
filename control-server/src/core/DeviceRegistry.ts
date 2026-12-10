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
  lastBroadcastAt: number;
}

const WS_OPEN = 1;
const HEARTBEAT_BROADCAST_MS = 5_000;

export interface ChargeMetrics {
  chargeWatts?: number;
  chargeMaxWatts?: number;
  chargeSource?: 'AC' | 'USB' | 'WIRELESS';
}

interface BatterySample {
  ts: number;
  pct: number;
  charging: boolean;
}

function hasMeaningfulChange(a: DeviceSnapshot, b: DeviceSnapshot): boolean {
  return (
    a.status !== b.status ||
    a.agentConnected !== b.agentConnected ||
    a.ip !== b.ip ||
    a.alias !== b.alias ||
    a.battery !== b.battery ||
    a.isCharging !== b.isCharging ||
    Math.round(a.chargeWatts ?? -1) !== Math.round(b.chargeWatts ?? -1) ||
    Math.round(a.chargeMaxWatts ?? -1) !== Math.round(b.chargeMaxWatts ?? -1) ||
    a.chargeSource !== b.chargeSource ||
    Math.round((a.batteryRatePerHour ?? 999) / 3) !== Math.round((b.batteryRatePerHour ?? 999) / 3) ||
    Math.round(a.temperature * 2) !== Math.round(b.temperature * 2) ||
    Math.round(a.wifiRssi / 3) !== Math.round(b.wifiRssi / 3) ||
    a.screenOn !== b.screenOn ||
    a.ramUsedPct !== b.ramUsedPct ||
    a.storageFreeGb !== b.storageFreeGb ||
    a.wifiLinkMbps !== b.wifiLinkMbps ||
    a.wifiFreqMhz !== b.wifiFreqMhz ||
    a.volumePct !== b.volumePct ||
    a.brightnessPct !== b.brightnessPct ||
    a.deviceType !== b.deviceType ||
    a.agentVersion !== b.agentVersion ||
    a.foregroundPackage !== b.foregroundPackage ||
    a.kioskLocked !== b.kioskLocked ||
    a.sdkConnected !== b.sdkConnected
  );
}

/**
 * 연결된 Quest 기기의 최신 상태와 serial ↔ ip ↔ WebSocket 매핑.
 * 첫 TELEMETRY 수신 = 기기 등록. 오프라인이 되어도 기록은 유지한다
 * (마지막 IP 로 ADB 비상 폴백이 가능해야 하므로).
 *
 * 이벤트: 'update' (snapshot: DeviceSnapshot) — 상태 변화/오프라인 전환 시
 */
export class DeviceRegistry extends EventEmitter {
  private readonly entries = new Map<string, Entry>();
  private readonly detachTimers = new Map<string, NodeJS.Timeout>();
  private readonly batteryHistory = new Map<string, BatterySample[]>();
  private sweeper: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly offlineMs: number = DEVICE_OFFLINE_TIMEOUT_MS,
    private readonly persistPath?: string,
    private readonly profiles?: DeviceProfileRegistry,
    private readonly detachGraceMs: number = 4_000,
  ) {
    super();
    this.loadPersisted();
  }

  private clearDetachTimer(serial: string): void {
    const t = this.detachTimers.get(serial);
    if (t) {
      clearTimeout(t);
      this.detachTimers.delete(serial);
    }
  }

  start(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), 1_000);
    this.sweeper.unref();
  }

  stop(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const t of this.detachTimers.values()) clearTimeout(t);
    this.detachTimers.clear();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.flushPersistedSync();
    }
  }

  onUpdate(listener: (snapshot: DeviceSnapshot, broadcast: boolean) => void): void {
    this.on('update', listener);
  }

  private recordBatterySample(serial: string, pct: number, charging: boolean, now: number): number | undefined {
    if (pct < 0 || pct > 100) return undefined;
    let hist = this.batteryHistory.get(serial);
    if (!hist || (hist.length > 0 && hist[hist.length - 1].charging !== charging)) {
      hist = [];
      this.batteryHistory.set(serial, hist);
    }
    const cutoff = now - 15 * 60_000;
    while (hist.length > 0 && hist[0].ts < cutoff) hist.shift();

    const last = hist[hist.length - 1];
    if (!last || last.pct !== pct || now - last.ts >= 30_000) {
      hist.push({ ts: now, pct, charging });
      if (hist.length > 40) hist.shift();
    }

    if (hist.length < 2) return undefined;
    const oldest = hist[0];
    const spanMs = now - oldest.ts;
    if (spanMs < 60_000) return undefined;
    if (pct === oldest.pct && spanMs < 180_000) return undefined;
    const rate = ((pct - oldest.pct) / (spanMs / 3_600_000));
    const rounded = Math.round(rate * 10) / 10;
    return Math.max(-200, Math.min(200, rounded));
  }

  /** TELEMETRY 반영. 같은 serial 이 새 소켓으로 접속하면 이전 소켓은 닫는다. */
  upsertTelemetry(msg: TelemetryMessage, socket: WebSocket, now: number = Date.now()): DeviceSnapshot {
    const { device: d, appState: a } = msg;
    this.clearDetachTimer(d.serial);
    const prev = this.entries.get(d.serial);
    const computedRate = this.recordBatterySample(d.serial, d.battery, d.isCharging, now);
    const chargeWatts = d.isCharging ? (d.chargeWatts ?? prev?.snapshot.chargeWatts) : undefined;
    const chargeMaxWatts = d.isCharging ? (d.chargeMaxWatts ?? prev?.snapshot.chargeMaxWatts) : undefined;
    const chargeSource = d.isCharging ? (d.chargeSource ?? prev?.snapshot.chargeSource) : undefined;
    const batteryRatePerHour = d.batteryRatePerHour ?? computedRate;

    const snapshot: DeviceSnapshot = {
      serial: d.serial,
      ip: d.ip,
      alias: d.alias,
      battery: d.battery,
      isCharging: d.isCharging,
      ...(chargeWatts !== undefined ? { chargeWatts } : {}),
      ...(chargeMaxWatts !== undefined ? { chargeMaxWatts } : {}),
      ...(chargeSource !== undefined ? { chargeSource } : {}),
      ...(batteryRatePerHour !== undefined ? { batteryRatePerHour } : {}),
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
      lastSeen: now,
      agentConnected: true,
    };

    const shouldBroadcast =
      !prev ||
      hasMeaningfulChange(prev.snapshot, snapshot) ||
      now - prev.lastBroadcastAt >= HEARTBEAT_BROADCAST_MS;

    const entry: Entry = {
      socket,
      snapshot,
      lastBroadcastAt: shouldBroadcast ? now : prev.lastBroadcastAt,
    };
    this.entries.set(d.serial, entry);
    if (!prev || prev.snapshot.alias !== entry.snapshot.alias || prev.snapshot.ip !== entry.snapshot.ip) {
      this.savePersisted();
    }

    // entry.socket 을 먼저 교체했으므로, 이전 소켓의 close 이벤트가 와도 detachSocket 은 무시된다
    if (prev?.socket && prev.socket !== socket) {
      try {
        prev.socket.close(1008, 'replaced by newer connection');
      } catch {
        /* ignore */
      }
    }

    this.emit('update', entry.snapshot, shouldBroadcast);
    return entry.snapshot;
  }

  /** 프레임/ACK/Pong 수신 시에도 lastSeen 을 갱신해 정상 스트리밍 중 오프라인 오판을 방지 */
  touchBySocket(socket: WebSocket): void {
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (entry.socket !== socket || entry.snapshot.status !== 'ONLINE') continue;
      entry.snapshot = { ...entry.snapshot, lastSeen: now };
      if (now - entry.lastBroadcastAt >= HEARTBEAT_BROADCAST_MS) {
        entry.lastBroadcastAt = now;
        this.emit('update', entry.snapshot, true);
      }
    }
  }

  /** 소켓이 끊기면 짧은 재연결 유예(기본 4초) 후 여전히 미연결일 때만 OFFLINE 전환 */
  detachSocket(socket: WebSocket): void {
    for (const entry of this.entries.values()) {
      if (entry.socket !== socket) continue;
      entry.socket = null;
      const serial = entry.snapshot.serial;
      if (this.detachGraceMs <= 0) {
        entry.snapshot = { ...entry.snapshot, status: 'OFFLINE', agentConnected: false, screenOn: false };
        entry.lastBroadcastAt = Date.now();
        this.emit('update', entry.snapshot, true);
        continue;
      }
      this.clearDetachTimer(serial);
      const timer = setTimeout(() => {
        this.detachTimers.delete(serial);
        const cur = this.entries.get(serial);
        if (!cur || cur.socket !== null) return;
        if (cur.snapshot.status === 'ONLINE' || cur.snapshot.agentConnected) {
          cur.snapshot = { ...cur.snapshot, status: 'OFFLINE', agentConnected: false, screenOn: false };
          cur.lastBroadcastAt = Date.now();
          this.emit('update', cur.snapshot, true);
        }
      }, this.detachGraceMs);
      timer.unref();
      this.detachTimers.set(serial, timer);
    }
  }

  /** 무선 ADB에서 읽은 충전 전력/소스를 온라인 기기 스냅샷에 병합 */
  updateChargeMetrics(serial: string, metrics: ChargeMetrics): void {
    const entry = this.entries.get(serial);
    if (!entry || entry.snapshot.status !== 'ONLINE' || !entry.snapshot.isCharging) return;
    const next: DeviceSnapshot = {
      ...entry.snapshot,
      ...(metrics.chargeWatts !== undefined ? { chargeWatts: metrics.chargeWatts } : {}),
      ...(metrics.chargeMaxWatts !== undefined ? { chargeMaxWatts: metrics.chargeMaxWatts } : {}),
      ...(metrics.chargeSource !== undefined ? { chargeSource: metrics.chargeSource } : {}),
    };
    if (!hasMeaningfulChange(entry.snapshot, next)) {
      entry.snapshot = next;
      return;
    }
    entry.snapshot = next;
    entry.lastBroadcastAt = Date.now();
    this.emit('update', entry.snapshot, true);
  }

  /** 전원 종료/재부팅 등 명령 직후 해당 기기를 즉시 OFFLINE 처리 */
  markOffline(serial: string): void {
    this.clearDetachTimer(serial);
    const entry = this.entries.get(serial);
    if (!entry) return;
    if (entry.socket) {
      try {
        entry.socket.terminate?.();
      } catch {
        /* ignore */
      }
      entry.socket = null;
    }
    entry.snapshot = {
      ...entry.snapshot,
      status: 'OFFLINE',
      agentConnected: false,
      sdkConnected: false,
      screenOn: false,
    };
    entry.lastBroadcastAt = Date.now();
    this.emit('update', entry.snapshot, true);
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
    this.clearDetachTimer(serial);
    this.batteryHistory.delete(serial);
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
          lastBroadcastAt: 0,
          snapshot: {
            ...d,
            deviceType: d.deviceType || 'QUEST',
            status: 'OFFLINE',
            agentConnected: false,
            sdkConnected: false,
            screenOn: false,
          },
        });
      }
    } catch {
      /* 손상된 파일 무시 */
    }
  }

  private savePersisted(): void {
    if (!this.persistPath || this.saveTimer) return;
    const targetPath = this.persistPath;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const data = this.list().map((d) => ({
        ...d,
        status: 'OFFLINE' as const,
        agentConnected: false,
        sdkConnected: false,
        screenOn: false,
      }));
      void fs.promises
        .mkdir(path.dirname(targetPath), { recursive: true })
        .then(() => fs.promises.writeFile(targetPath, JSON.stringify(data, null, 2), 'utf8'))
        .catch(() => undefined);
    }, 500);
    this.saveTimer.unref();
  }

  private flushPersistedSync(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const data = this.list().map((d) => ({
        ...d,
        status: 'OFFLINE' as const,
        agentConnected: false,
        sdkConnected: false,
        screenOn: false,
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
        if (entry.socket) {
          try {
            entry.socket.terminate?.();
          } catch {
            /* ignore */
          }
          entry.socket = null;
        }
        entry.snapshot = {
          ...entry.snapshot,
          status: 'OFFLINE',
          agentConnected: false,
          sdkConnected: false,
          screenOn: false,
        };
        entry.lastBroadcastAt = now;
        this.emit('update', entry.snapshot, true);
      }
    }
  }
}
