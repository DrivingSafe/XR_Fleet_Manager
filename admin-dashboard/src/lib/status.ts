import type { DeviceSnapshot } from '@protocol';
import type { AdbWirelessDevice, WirelessAdbStatus } from '../hooks/useAdbStatus';

export type Tone = 'ok' | 'warn' | 'error' | 'info' | 'idle';

/** Tailwind 동적 클래스 조합 금지 — 모든 유틸리티를 리터럴로 선언 */
export const TONE: Record<Tone, { text: string; chip: string; dot: string; bar: string }> = {
  ok: {
    text: 'text-emerald-300',
    chip: 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/30',
    dot: 'bg-emerald-400',
    bar: 'bg-emerald-400',
  },
  warn: {
    text: 'text-amber-300',
    chip: 'bg-amber-400/15 text-amber-300 ring-amber-400/30',
    dot: 'bg-amber-400',
    bar: 'bg-amber-400',
  },
  error: {
    text: 'text-rose-300',
    chip: 'bg-rose-400/15 text-rose-300 ring-rose-400/30',
    dot: 'bg-rose-500',
    bar: 'bg-rose-500',
  },
  info: {
    text: 'text-sky-300',
    chip: 'bg-sky-400/15 text-sky-300 ring-sky-400/30',
    dot: 'bg-sky-400',
    bar: 'bg-sky-400',
  },
  idle: {
    text: 'text-slate-400',
    chip: 'bg-slate-400/10 text-slate-400 ring-slate-400/20',
    dot: 'bg-slate-600',
    bar: 'bg-slate-600',
  },
};

export const RECOVER_WINDOW_MS = 30_000;
export const TEMP_WARN = 41;
export const TEMP_HOT = 45;

export type LinkStateKind = 'online' | 'recovering' | 'offline';

export function linkState(
  d: DeviceSnapshot,
  now: number
): { kind: LinkStateKind; label: string; tone: Tone; sleeping?: boolean } {
  if (d.status === 'ONLINE' && d.agentConnected !== false) {
    if (d.lastSeen > 0 && now - d.lastSeen > 35_000) {
      return { kind: 'recovering', label: '응답 지연', tone: 'warn' };
    }
    if (d.screenOn === false) {
      return { kind: 'online', label: '슬립(화면 꺼짐)', tone: 'idle', sleeping: true };
    }
    return { kind: 'online', label: '온라인', tone: 'ok' };
  }
  if (d.lastSeen > 0 && now - d.lastSeen <= RECOVER_WINDOW_MS) {
    return { kind: 'recovering', label: '연결 끊김', tone: 'warn' };
  }
  return { kind: 'offline', label: '오프라인', tone: 'error' };
}

export function agoText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

export function lastCommTone(ms: number): Tone {
  if (ms <= 15_000) return 'ok';
  if (ms <= 60_000) return 'warn';
  return 'error';
}

export function adbView(
  d: DeviceSnapshot,
  adbStatus: WirelessAdbStatus | null,
  byIp: Map<string, AdbWirelessDevice>,
): { label: string; tone: Tone; wireless?: AdbWirelessDevice } {
  if (adbStatus && !adbStatus.tools.adb) return { label: 'ADB 미설치', tone: 'error' };
  const w = d.ip && d.ip !== '0.0.0.0' ? byIp.get(d.ip) : undefined;
  if (!w) return { label: 'ADB 미연결', tone: 'idle' };
  if (w.state === 'device') return { label: 'ADB 연결', tone: 'ok', wireless: w };
  if (w.state === 'unauthorized') return { label: 'ADB 승인 필요', tone: 'warn', wireless: w };
  return { label: 'ADB 응답없음', tone: 'warn', wireless: w };
}

export function scrcpyView(
  adbStatus: WirelessAdbStatus | null,
  wireless?: AdbWirelessDevice,
): { label: string; tone: Tone } {
  if (adbStatus && !adbStatus.tools.scrcpy) return { label: '—', tone: 'idle' };
  if (!wireless) return { label: '—', tone: 'idle' };
  if (wireless.previewRunning) return { label: 'scrcpy 실행 중', tone: 'info' };
  return { label: 'scrcpy 대기', tone: 'idle' };
}

export function rssiBars(rssi: number): number {
  if (rssi <= -100 || rssi >= 0) return 0;
  if (rssi >= -55) return 4;
  if (rssi >= -65) return 3;
  if (rssi >= -75) return 2;
  return 1;
}

export function wifiTone(rssi: number): Tone {
  if (rssi <= -127) return 'idle';
  const b = rssiBars(rssi);
  if (b <= 1) return 'error';
  if (b === 2) return 'warn';
  return 'ok';
}

export function batteryTone(battery: number, isCharging: boolean): Tone {
  if (battery < 0) return 'idle';
  if (battery < 20 && !isCharging) return 'error';
  if (battery < 40 && !isCharging) return 'warn';
  return 'ok';
}

export interface ChargeSpeedView {
  tier: 'fast' | 'normal' | 'slow' | 'drain' | 'measuring';
  badge: string;
  compact: string;
  detail: string;
  tone: Tone;
}

function formatWatts(w: number): string {
  return w >= 10 ? `${Math.round(w)}W` : `${w.toFixed(1)}W`;
}

export function chargeSpeedView(d: DeviceSnapshot): ChargeSpeedView | null {
  if (!d.isCharging) return null;
  const watts = d.chargeWatts;
  const maxW = d.chargeMaxWatts;
  const rate = d.batteryRatePerHour;
  const src = d.chargeSource;

  let tier: ChargeSpeedView['tier'] = 'measuring';
  if (rate !== undefined && rate < -1) {
    tier = 'drain';
  } else if ((watts !== undefined && watts >= 15) || (maxW !== undefined && watts === undefined && maxW >= 18) || (rate !== undefined && rate >= 50)) {
    tier = 'fast';
  } else if ((watts !== undefined && watts >= 8) || (maxW !== undefined && watts === undefined && maxW >= 10) || (rate !== undefined && rate >= 25)) {
    tier = 'normal';
  } else if (watts !== undefined || maxW !== undefined || rate !== undefined) {
    tier = 'slow';
  }

  const labelMap: Record<ChargeSpeedView['tier'], string> = {
    fast: '고속',
    normal: '보통',
    slow: '저속',
    drain: '방전 중',
    measuring: '측정 중',
  };
  const toneMap: Record<ChargeSpeedView['tier'], Tone> = {
    fast: 'ok',
    normal: 'info',
    slow: 'warn',
    drain: 'error',
    measuring: 'idle',
  };

  const wMain = watts ?? maxW;
  const wPrefix = watts === undefined && maxW !== undefined ? '최대 ' : '';
  const badge =
    wMain !== undefined
      ? `${labelMap[tier]} ${wPrefix}${formatWatts(wMain)}`
      : rate !== undefined
        ? `${labelMap[tier]} ${rate >= 0 ? '+' : ''}${Math.round(rate)}%/h`
        : labelMap[tier];

  const compact =
    wMain !== undefined
      ? `${wPrefix}${formatWatts(wMain)}`
      : rate !== undefined
        ? `${rate >= 0 ? '+' : ''}${Math.round(rate)}%/h`
        : '';

  const parts: string[] = [tier === 'measuring' ? '충전 중 (속도 측정 중)' : `${labelMap[tier]} 충전`];
  if (watts !== undefined) {
    parts.push(`${formatWatts(watts)}${maxW ? ` (최대 ${formatWatts(maxW)}${src ? `, ${src}` : ''})` : src ? ` (${src})` : ''}`);
  } else if (maxW !== undefined) {
    parts.push(`최대 ${formatWatts(maxW)}${src ? ` (${src})` : ''}`);
  } else if (src) {
    parts.push(src);
  }
  if (rate !== undefined) {
    parts.push(`${rate >= 0 ? '+' : ''}${rate.toFixed(0)}%/h`);
    if (rate >= 5 && d.battery >= 0 && d.battery < 99) {
      const mins = Math.max(1, Math.round(((100 - d.battery) / rate) * 60));
      parts.push(mins >= 60 ? `완충 약 ${Math.floor(mins / 60)}시간 ${mins % 60}분` : `완충 약 ${mins}분`);
    }
  }

  return {
    tier,
    badge,
    compact,
    detail: parts.join(' · '),
    tone: toneMap[tier],
  };
}

export function warnReasons(d: DeviceSnapshot): string[] {
  if (d.status !== 'ONLINE') return [];
  const list: string[] = [];
  if (d.temperature >= TEMP_HOT) list.push(`온도 ${d.temperature.toFixed(1)}°C`);
  if (d.battery >= 0 && d.battery < 20 && !d.isCharging) list.push(`배터리 ${d.battery}%`);
  if (d.wifiFreqMhz !== undefined && d.wifiFreqMhz > 0 && d.wifiFreqMhz < 3000) {
    list.push('2.4GHz');
  } else if (d.wifiLinkMbps !== undefined && d.wifiLinkMbps > 0 && d.wifiLinkMbps <= 54) {
    list.push(`저속 ${d.wifiLinkMbps}Mbps`);
  }
  if ((d.ramUsedPct ?? 0) >= 85) list.push(`메모리 ${d.ramUsedPct}%`);
  if (d.storageFreeGb !== undefined && d.storageFreeGb >= 0 && d.storageFreeGb < 5) {
    list.push(`저장공간 ${d.storageFreeGb.toFixed(1)}GB`);
  }
  return list;
}

export function isWarnDevice(d: DeviceSnapshot): boolean {
  return warnReasons(d).length > 0;
}
