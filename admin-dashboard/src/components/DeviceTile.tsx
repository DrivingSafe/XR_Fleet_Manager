import { memo, useSyncExternalStore } from 'react';
import type { DeviceSnapshot } from '@protocol';
import type { FrameStore } from '../hooks/frameStore';
import {
  TONE,
  agoText,
  batteryTone,
  lastCommTone,
  linkState,
  rssiBars,
  warnReasons,
  wifiTone,
} from '../lib/status';
import FrameView, { type FrameViewMode } from './FrameView';

interface Props {
  device: DeviceSnapshot;
  frameStore: FrameStore;
  gridMirror: boolean;
  frameMode?: FrameViewMode;
  latestAgentVersion?: string;
  selected: boolean;
  now: number;
  onToggle: (serial: string) => void;
  onInspect: (serial: string) => void;
}

export default memo(function DeviceTile({
  device: d,
  frameStore,
  gridMirror,
  frameMode = 'crop',
  latestAgentVersion,
  selected,
  now,
  onToggle,
  onInspect,
}: Props) {
  const frame = useSyncExternalStore(
    (cb) => frameStore.subscribeDevice(d.serial, cb),
    () => frameStore.get(d.serial),
  );

  const link = linkState(d, now);
  const online = link.kind === 'online';
  const warns = warnReasons(d);
  const batTone = batteryTone(d.battery, d.isCharging);
  const wTone = wifiTone(d.wifiRssi);
  const bars = rssiBars(d.wifiRssi);
  const commMs = Math.max(0, now - d.lastSeen);
  const commTone = lastCommTone(commMs);

  const tooltip = [
    `${d.alias} (${d.serial})`,
    `IP: ${d.ip}`,
    `온도: ${d.temperature.toFixed(1)}°C`,
    d.ramUsedPct !== undefined && d.ramUsedPct >= 0 ? `RAM: ${d.ramUsedPct}%` : null,
    d.foregroundPackage ? `앱: ${d.foregroundPackage}` : '앱: 대기',
    d.agentConnected ? 'Agent 연결됨' : 'Agent 끊김',
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <div
      title={tooltip}
      className={[
        'flex flex-col overflow-hidden rounded-xl bg-slate-900/80 ring-1 transition',
        selected
          ? 'ring-2 ring-sky-400'
          : warns.length > 0
            ? 'ring-amber-400/50'
            : 'ring-slate-700/60 hover:ring-slate-500',
        online ? '' : 'opacity-60',
      ].join(' ')}
    >
      {/* 위: 16:9 화면 (온라인일 때 클릭 = 확대) */}
      <div
        onClick={() => {
          if (online) onInspect(d.serial);
        }}
        className={`relative aspect-video w-full bg-slate-950 ${online ? 'cursor-pointer' : ''}`}
      >
        {online && frame ? (
          <FrameView frame={frame} alt={`${d.alias} 화면`} mode={frameMode} />
        ) : (
          <div className="grid h-full place-items-center px-3 text-center text-xs text-slate-500">
            {!online ? (
              <span>
                {link.label} · {agoText(commMs)}
              </span>
            ) : gridMirror ? (
              <span className="animate-pulse text-slate-400">화면 수신 대기…</span>
            ) : (
              <span>모니터링 꺼짐</span>
            )}
          </div>
        )}

        {/* 우상단 경고 / 고정 배지 */}
        {(warns.length > 0 || d.kioskLocked) && (
          <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
            {warns.length > 0 && (
              <span className="rounded bg-amber-400/90 px-1.5 py-0.5 text-[10px] font-semibold text-slate-950">
                ⚠ {warns[0]}
              </span>
            )}
            {d.kioskLocked && (
              <span className="rounded bg-slate-950/80 px-1.5 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-400/40">
                🔒
              </span>
            )}
          </div>
        )}
      </div>

      {/* 아래 한 줄: 클릭 = 선택 */}
      <button
        type="button"
        onClick={() => onToggle(d.serial)}
        aria-pressed={selected}
        className="flex items-center gap-2 border-t border-slate-800 px-3 py-2 text-left text-xs hover:bg-slate-800/40"
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${TONE[link.tone].dot}`} />
        <span className="min-w-0 flex-1 truncate font-semibold text-slate-100">{d.alias}</span>

        {d.agentConnected && latestAgentVersion && d.agentVersion !== latestAgentVersion && (
          <span
            className="shrink-0 rounded bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-400/40"
            title={`설치된 버전: ${d.agentVersion ?? '미보고(구버전)'} · 최신: v${latestAgentVersion}`}
          >
            업데이트
          </span>
        )}
        {d.agentConnected && d.agentVersion && d.agentVersion === latestAgentVersion && (
          <span className="shrink-0 text-[10px] text-slate-500">v{d.agentVersion}</span>
        )}

        {online && commMs > 15_000 && (
          <span className={`shrink-0 text-[10px] tabular-nums ${TONE[commTone].text}`}>{agoText(commMs)}</span>
        )}

        {/* 배터리 */}
        <span className={`shrink-0 font-semibold tabular-nums ${TONE[batTone].text}`}>
          {d.isCharging ? '⚡' : ''}
          {d.battery >= 0 ? `${d.battery}%` : '—'}
        </span>

        {/* Wi-Fi 4칸 */}
        <span className="flex shrink-0 items-end gap-px" aria-label={`Wi-Fi ${d.wifiRssi}dBm`}>
          {[1, 2, 3, 4].map((i) => (
            <span
              key={i}
              className={`w-[2.5px] rounded-sm ${i <= bars ? TONE[wTone].bar : 'bg-slate-700'}`}
              style={{ height: 3 + i * 2.5 }}
            />
          ))}
        </span>
      </button>
    </div>
  );
});
