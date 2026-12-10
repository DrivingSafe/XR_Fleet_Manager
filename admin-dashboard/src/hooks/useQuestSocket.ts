import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApkInstallProgressEvent,
  CommandRequest,
  DashboardMessage,
  DeviceCommandResult,
  DeviceSnapshot,
  MirrorStatusInfo,
  ProvisionProgressEvent,
} from '@protocol';
import { FrameStore } from './frameStore';

const HOST = import.meta.env.VITE_SERVER_HOST ?? window.location.hostname;
const WS_URL = `ws://${HOST}:${import.meta.env.VITE_WS_PORT ?? 8080}/dashboard`;
export const API_URL = `http://${HOST}:${import.meta.env.VITE_API_PORT ?? 3000}`;

const BINARY_FRAME_MAGIC = 0x01;
const BINARY_HEADER_FIXED_BYTES = 15;
const textDecoder = new TextDecoder();

export interface CommandRun {
  action: CommandRequest['action'];
  at: number;
  results: DeviceCommandResult[];
}

export interface InstalledApp {
  packageName: string;
  label: string;
}

export interface WifiProvisionInput {
  ssid: string;
  password?: string;
  security?: 'open' | 'wpa2' | 'wpa3';
  lockWifi?: boolean;
}

export interface HostWifiInfo {
  ok: boolean;
  source: 'hotspot' | 'wifi' | 'none';
  ssid: string;
  password: string;
  security: 'open' | 'wpa2' | 'wpa3';
  enterprise?: boolean;
  message: string;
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

export interface QuestSocket {
  /** alias 오름차순(자연 정렬) 기기 목록 */
  devices: DeviceSnapshot[];
  /** 외부 프레임 스토어 (rAF 배칭) */
  frameStore: FrameStore;
  /** 서버 WebSocket 연결 여부 */
  connected: boolean;
  /** 명령 전송 중 */
  busy: boolean;
  /** 마지막 명령 실행 결과 */
  lastRun: CommandRun | null;
  /** HTTP 오류 (서버 다운, 400/404 등) */
  error: string | null;
  /** 실시간 USB 등록/Wi-Fi 동기화 진행 상태 */
  provisionProgress: ProvisionProgressEvent | null;
  /** 실시간 APK 일괄 설치 / Agent 원격 업데이트 진행 상태 */
  apkProgress: ApkInstallProgressEvent | null;
  /** 기기별 화면 미러링 진행 단계 */
  mirrorStatuses: Record<string, MirrorStatusInfo>;
  sendCommand: (req: CommandRequest, opts?: { background?: boolean; quietResult?: boolean }) => Promise<void>;
  fetchInstalledApps: (serial: string) => Promise<InstalledApp[]>;
  provisionUsb: (alias?: string, serial?: string, wifi?: WifiProvisionInput, jobId?: string) => Promise<ProvisionResult>;
  syncUsbWifi: (wifi: WifiProvisionInput, serial?: string, jobId?: string) => Promise<ProvisionResult>;
  fetchHostWifi: () => Promise<HostWifiInfo | null>;
  removeDevice: (serial: string) => Promise<void>;
  clearFrames: (serial?: string) => void;
  dismissResult: () => void;
  clearProvisionProgress: () => void;
  clearApkProgress: () => void;
}

/**
 * 관제 서버와의 실시간 동기화.
 *  - WS /dashboard : SNAPSHOT(최초 전체) → DEVICE_UPDATE / DEVICE_FRAME / COMMAND_RESULT
 *  - HTTP POST /api/commands : 명령 전송 (처리 완료 후 기기별 결과 반환)
 * 끊기면 1s → 5s 백오프로 자동 재연결하며, 재연결 시 SNAPSHOT 으로 상태가 복구된다.
 */
export function useQuestSocket(): QuestSocket {
  const [devices, setDevices] = useState<Record<string, DeviceSnapshot>>({});
  const frameStoreRef = useRef<FrameStore | null>(null);
  if (!frameStoreRef.current) frameStoreRef.current = new FrameStore();
  const frameStore = frameStoreRef.current;

  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastRun, setLastRun] = useState<CommandRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [provisionProgress, setProvisionProgress] = useState<ProvisionProgressEvent | null>(null);
  const [apkProgress, setApkProgress] = useState<ApkInstallProgressEvent | null>(null);
  const [mirrorStatuses, setMirrorStatuses] = useState<Record<string, MirrorStatusInfo>>({});
  const attempt = useRef(0);
  const fgInFlightRef = useRef(0);
  const quietUntilRef = useRef<{ action: CommandRequest['action']; until: number } | null>(null);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let timer: number | undefined;
    let disposed = false;

    const open = () => {
      if (disposed) return;
      ws = new WebSocket(WS_URL);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        attempt.current = 0;
        setConnected(true);
      };
      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          const buf = ev.data;
          if (buf.byteLength <= BINARY_HEADER_FIXED_BYTES) return;
          const view = new DataView(buf);
          if (view.getUint8(0) !== BINARY_FRAME_MAGIC) return;
          const flags = view.getUint8(1);
          const mimeType = (flags & 0x01) === 1 ? 'image/png' : 'image/jpeg';
          const singleEye = (flags & 0x02) !== 0;
          const serialLen = view.getUint8(2);
          if (serialLen === 0 || buf.byteLength <= BINARY_HEADER_FIXED_BYTES + serialLen) return;
          const width = view.getUint16(3, false);
          const height = view.getUint16(5, false);
          const timestamp = view.getFloat64(7, false);
          const serial = textDecoder.decode(new Uint8Array(buf, BINARY_HEADER_FIXED_BYTES, serialLen));
          const payload = new Uint8Array(buf, BINARY_HEADER_FIXED_BYTES + serialLen);
          frameStore.setBinary(serial, payload, mimeType, width, height, timestamp, singleEye);
          return;
        }
        let msg: DashboardMessage;
        try {
          msg = JSON.parse(ev.data as string) as DashboardMessage;
        } catch {
          return;
        }
        if (msg.type === 'SNAPSHOT') {
          setDevices(Object.fromEntries(msg.devices.map((d) => [d.serial, d])));
        } else if (msg.type === 'DEVICE_UPDATE') {
          setDevices((prev) => ({ ...prev, [msg.device.serial]: msg.device }));
        } else if (msg.type === 'DEVICE_FRAME') {
          frameStore.set(msg.serial, {
            data: msg.data,
            mimeType: msg.mimeType,
            width: msg.width,
            height: msg.height,
            timestamp: msg.timestamp,
          });
        } else if (msg.type === 'COMMAND_RESULT') {
          if (msg.results.length === 0) return;
          const q = quietUntilRef.current;
          if (q && q.action === msg.action && Date.now() <= q.until && msg.results.every((r) => r.success)) {
            return;
          }
          setLastRun({ action: msg.action, at: Date.now(), results: msg.results });
        } else if (msg.type === 'PROVISION_PROGRESS') {
          setProvisionProgress(msg.progress);
        } else if (msg.type === 'APK_PROGRESS') {
          setApkProgress(msg.progress);
        } else if (msg.type === 'MIRROR_STATUS') {
          setMirrorStatuses((prev) => {
            const next = { ...prev };
            for (const s of msg.statuses) {
              if (s.stage === 'idle') delete next[s.serial];
              else next[s.serial] = s;
            }
            return next;
          });
        }
      };
      ws.onclose = () => {
        setConnected(false);
        if (disposed) return;
        const delay = Math.min(5_000, 1_000 * 2 ** Math.min(attempt.current++, 3));
        timer = window.setTimeout(open, delay);
      };
      ws.onerror = () => ws?.close();
    };

    open();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      ws?.close();
    };
  }, [frameStore]);

  const sendCommand = useCallback(
    async (req: CommandRequest, opts?: { background?: boolean; quietResult?: boolean }) => {
      const isBackground = opts?.background === true;
      const quiet = opts?.quietResult === true;
      if (quiet) {
        quietUntilRef.current = { action: req.action, until: Date.now() + 5_000 };
      }
      if (!isBackground) {
        fgInFlightRef.current += 1;
        setBusy(true);
      }
      setError(null);
      try {
        const res = await fetch(`${API_URL}/api/commands`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(req),
        });
        const body = (await res.json()) as { results?: DeviceCommandResult[]; error?: string };
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        const results = body.results ?? [];
        if (!quiet && results.length > 0) {
          setLastRun({ action: req.action, at: Date.now(), results });
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!isBackground) {
          fgInFlightRef.current = Math.max(0, fgInFlightRef.current - 1);
          if (fgInFlightRef.current === 0) setBusy(false);
        }
      }
    },
    [],
  );

  const fetchInstalledApps = useCallback(async (serial: string): Promise<InstalledApp[]> => {
    setError(null);
    try {
      const res = await fetch(`${API_URL}/api/commands`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: serial, action: 'LIST_APPS', params: {} }),
      });
      const body = (await res.json()) as { results?: DeviceCommandResult[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      const first = body.results?.[0];
      if (!first?.success) throw new Error(first?.message ?? '앱 목록 조회 실패');
      return JSON.parse(first.message) as InstalledApp[];
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return [];
    }
  }, []);

  const provisionUsb = useCallback(
    async (alias?: string, serial?: string, wifi?: WifiProvisionInput, jobId?: string): Promise<ProvisionResult> => {
      try {
        const res = await fetch(`${API_URL}/api/provision`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ alias, serial, jobId, ...(wifi?.ssid?.trim() ? { wifi } : {}) }),
        });
        return (await res.json()) as ProvisionResult;
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    },
    [],
  );

  const syncUsbWifi = useCallback(
    async (wifi: WifiProvisionInput, serial?: string, jobId?: string): Promise<ProvisionResult> => {
      try {
        const res = await fetch(`${API_URL}/api/wifi/sync`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ serial, wifi, jobId }),
        });
        return (await res.json()) as ProvisionResult;
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    },
    [],
  );

  const fetchHostWifi = useCallback(async (): Promise<HostWifiInfo | null> => {
    try {
      const res = await fetch(`${API_URL}/api/wifi/host`);
      if (!res.ok) return null;
      return (await res.json()) as HostWifiInfo;
    } catch {
      return null;
    }
  }, []);

  const removeDevice = useCallback(async (serial: string) => {
    try {
      await fetch(`${API_URL}/api/devices/${encodeURIComponent(serial)}`, { method: 'DELETE' });
    } catch {
      /* ignore */
    }
  }, []);

  const clearFrames = useCallback(
    (serial?: string) => {
      frameStore.clear(serial);
    },
    [frameStore],
  );

  const dismissResult = useCallback(() => {
    setLastRun(null);
    setError(null);
  }, []);

  const clearProvisionProgress = useCallback(() => {
    setProvisionProgress(null);
  }, []);

  const clearApkProgress = useCallback(() => {
    setApkProgress(null);
  }, []);

  const list = useMemo(
    () => Object.values(devices).sort((a, b) => a.alias.localeCompare(b.alias, undefined, { numeric: true })),
    [devices],
  );

  return {
    devices: list,
    frameStore,
    connected,
    busy,
    lastRun,
    error,
    provisionProgress,
    apkProgress,
    mirrorStatuses,
    sendCommand,
    fetchInstalledApps,
    provisionUsb,
    syncUsbWifi,
    fetchHostWifi,
    removeDevice,
    clearFrames,
    dismissResult,
    clearProvisionProgress,
    clearApkProgress,
  };
}
