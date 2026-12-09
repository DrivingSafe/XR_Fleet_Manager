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
import FrameView from './FrameView';

interface Props {
  device: DeviceSnapshot;
  frameStore: FrameStore;
  gridMirror: boolean;
  latestAgentVersion?: string;
  compact?: boolean;
  essentialOnly?: boolean;
  tileHeightPx?: number;
  selected: boolean;
  now: number;
  onToggle: (serial: string) => void;
  onInspect: (serial: string) => void;
}

export default memo(function DeviceTile({
  device: d,
  frameStore,
  gridMirror,
  latestAgentVersion,
  compact = false,
  essentialOnly = false,
  tileHeightPx,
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

  const wifiBand =
    d.wifiFreqMhz && d.wifiFreqMhz >= 4900 ? '5GHz' : d.wifiFreqMhz && d.wifiFreqMhz > 0 ? '2.4GHz' : null;
  const wifiDetail = [
    wifiBand,
    d.wifiLinkMbps && d.wifiLinkMbps > 0 ? `${d.wifiLinkMbps}Mbps` : null,
    d.wifiRssi > -127 ? `${d.wifiRssi}dBm` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const tooltip = [
    `${d.alias} (${d.serial})`,
    `IP: ${d.ip}`,
    wifiDetail ? `Wi-Fi: ${wifiDetail}` : null,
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
      style={tileHeightPx !== undefined ? { height: `${tileHeightPx}px` } : undefined}
      className={[
        'flex flex-col overflow-hidden bg-slate-900/80 ring-1 transition',
        compact ? 'rounded-lg' : 'rounded-xl',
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
        className={[
          'relative w-full bg-slate-950',
          tileHeightPx !== undefined ? 'min-h-0 flex-1' : 'aspect-video',
          online ? 'cursor-pointer' : '',
        ].join(' ')}
      >
        {online && frame ? (
          <FrameView frame={frame} alt={`${d.alias} 화면`} />
        ) : (
          <div
            className={`grid h-full place-items-center px-2 text-center text-slate-500 ${
              compact ? 'text-[11px]' : 'text-xs'
            }`}
          >
            {!online ? (
              <span>
                {link.label} · {agoText(commMs)}
              </span>
            ) : link.sleeping ? (
              <span>슬립 (화면 꺼짐)</span>
            ) : gridMirror ? (
              <span className="animate-pulse text-slate-400">화면 수신 대기…</span>
            ) : (
              <span>모니터링 꺼짐</span>
            )}
          </div>
        )}

        {/* 좌상단 선택 표시 */}
        {selected && (
          <span
            aria-hidden
            className="pointer-events-none absolute top-1 left-1 grid h-4 w-4 place-items-center rounded bg-sky-400 text-[10px] font-bold text-slate-950 shadow"
          >
            ✓
          </span>
        )}

        {/* 우상단 경고 / 고정 배지 */}
        {(warns.length > 0 || d.kioskLocked) && (
          <div className="pointer-events-none absolute top-1 right-1 flex items-center gap-1">
            {warns.length > 0 && (
              <span
                className={`rounded bg-amber-400/90 font-semibold text-slate-950 ${
                  compact ? 'px-1 py-px text-[9.5px]' : 'px-1.5 py-0.5 text-[10px]'
                }`}
              >
                ⚠ {warns[0]}
              </span>
            )}
            {d.kioskLocked && (
              <span
                className={`rounded bg-slate-950/80 text-amber-300 ring-1 ring-amber-400/40 ${
                  compact ? 'px-1 py-px text-[9.5px]' : 'px-1.5 py-0.5 text-[10px]'
                }`}
              >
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
        className={[
          'flex shrink-0 items-center border-t border-slate-800 text-left hover:bg-slate-800/40',
          compact ? 'h-[24px] gap-1.5 px-2 text-[11px]' : 'gap-2 px-3 py-2 text-xs',
        ].join(' ')}
      >
        <span
          className={`shrink-0 rounded-full ${compact ? 'h-1.5 w-1.5' : 'h-2 w-2'} ${TONE[link.tone].dot}`}
          title={link.label}
        />
        <span className="min-w-0 flex-1 truncate font-semibold text-slate-100">{d.alias}</span>

        {!essentialOnly && d.agentConnected && latestAgentVersion && d.agentVersion !== latestAgentVersion && (
          <span
            className="shrink-0 rounded bg-amber-400/20 px-1 py-px text-[9.5px] font-medium text-amber-300 ring-1 ring-amber-400/40"
            title={`설치된 버전: ${d.agentVersion ?? '미보고(구버전)'} · 최신: v${latestAgentVersion}`}
          >
            업데이트
          </span>
        )}
        {!essentialOnly && !compact && d.agentConnected && d.agentVersion && d.agentVersion === latestAgentVersion && (
          <span className="shrink-0 text-[10px] text-slate-500">v{d.agentVersion}</span>
        )}

        {!essentialOnly && online && commMs > 15_000 && (
          <span className={`shrink-0 text-[10px] tabular-nums ${TONE[commTone].text}`}>{agoText(commMs)}</span>
        )}

        {/* 배터리 */}
        <span className={`shrink-0 font-semibold tabular-nums ${online ? TONE[batTone].text : 'text-slate-500'}`}>
          {d.isCharging ? '⚡' : ''}
          {d.battery >= 0 ? `${d.battery}%` : '—'}
        </span>

        {/* Wi-Fi 4칸 */}
        <span className="flex shrink-0 items-end gap-px" aria-label={`Wi-Fi ${d.wifiRssi}dBm`}>
          {[1, 2, 3, 4].map((i) => (
            <span
              key={i}
              className={`${compact ? 'w-[2px]' : 'w-[2.5px]'} rounded-sm ${
                online && i <= bars ? TONE[wTone].bar : 'bg-slate-700'
              }`}
              style={{ height: compact ? 2 + i * 2 : 3 + i * 2.5 }}
            />
          ))}
        </span>
      </button>
    </div>
  );
});
