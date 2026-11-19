import { useCallback, useEffect, useMemo, useState } from 'react';

export interface AdbUsbDevice {
  serial: string;
  state: string;
  model: string;
}

export interface AdbWirelessDevice {
  target: string;
  ip: string;
  state: string;
  model: string;
  previewRunning: boolean;
}

export interface WirelessAdbStatus {
  tools: { adb: boolean; scrcpy: boolean; ffmpeg: boolean };
  usbDevices: AdbUsbDevice[];
  wirelessDevices: AdbWirelessDevice[];
}

export function useAdbStatus(apiUrl: string, connected: boolean, intervalMs = 5_000) {
  const [status, setStatus] = useState<WirelessAdbStatus | null>(null);

  const refresh = useCallback(async () => {
    if (!connected) return;
    try {
      const res = await fetch(`${apiUrl}/api/adb/status`);
      if (!res.ok) return;
      const data = (await res.json()) as WirelessAdbStatus;
      setStatus(data);
    } catch {
      /* ignore */
    }
  }, [apiUrl, connected]);

  useEffect(() => {
    if (!connected) return;
    void refresh();
    const t = window.setInterval(() => void refresh(), intervalMs);
    return () => window.clearInterval(t);
  }, [connected, intervalMs, refresh]);

  const byIp = useMemo(() => {
    const map = new Map<string, AdbWirelessDevice>();
    for (const d of status?.wirelessDevices ?? []) {
      map.set(d.ip, d);
    }
    return map;
  }, [status]);

  return { status, byIp, refresh };
}
