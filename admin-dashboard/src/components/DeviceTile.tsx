import { memo, useSyncExternalStore } from 'react';
import type { DeviceSnapshot, MirrorStatusInfo } from '@protocol';
import type { FrameStore } from '../hooks/frameStore';
import {
  TONE,
  agoText,
  batteryTone,
  chargeSpeedView,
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
  mirrorPaused?: boolean;
  mirrorStatus?: MirrorStatusInfo;
  latestAgentVersion?: string;
  compact?: boolean;
  essentialOnly?: boolean;
  tileHeightPx?: number;
  selected: boolean;
  now: number;
  onToggle: (serial: string) => void;
  onInspect: (serial: string) => void;
  onToggleMirror?: (serial: string, enabled: boolean) => void;
  onRetryMirror?: (serial: string) => void;
}

export default memo(function DeviceTile({
  device: d,
  frameStore,
  gridMirror,
  mirrorPaused = false,
  mirrorStatus,
  latestAgentVersion,
  compact = false,
  essentialOnly = false,
  tileHeightPx,
  selected,
  now,
  onToggle,
  onInspect,
  onToggleMirror,
  onRetryMirror,
}: Props) {
  const frame = useSyncExternalStore(
    (cb) => frameStore.subscribeDevice(d.serial, cb),
    () => frameStore.get(d.serial),
  );

  const link = linkState(d, now);
  const online = link.kind === 'online';
  const effectiveMirror = gridMirror && !mirrorPaused;
  const warns = warnReasons(d);
  const batTone = batteryTone(d.battery, d.isCharging);
  const charge = online ? chargeSpeedView(d) : null;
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
    charge ? `충전: ${charge.detail}` : null,
    `온도: ${d.temperature.toFixed(1)}°C`,
    d.ramUsedPct !== undefined && d.ramUsedPct >= 0 ? `RAM: ${d.ramUsedPct}%` : null,
    d.foregroundPackage ? `앱: ${d.foregroundPackage}` : '앱: 대기',
    effectiveMirror && mirrorStatus?.detail ? `미러링: ${mirrorStatus.detail}` : mirrorPaused ? '개별 모니터링 꺼짐' : null,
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
        {online && effectiveMirror && frame ? (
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
            ) : mirrorPaused ? (
              <div className="flex flex-col items-center gap-1.5">
                <span className="text-slate-400">개별 모니터링 꺼짐</span>
                {onToggleMirror && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleMirror(d.serial, true);
                    }}
                    className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
                  >
                    ▶ 화면 켜기
                  </button>
                )}
              </div>
            ) : effectiveMirror ? (
              <div className="flex flex-col items-center gap-1">
                <span
                  className={`inline-flex items-center gap-1.5 font-medium ${
                    mirrorStatus?.stage === 'retrying' || mirrorStatus?.stage === 'error'
                      ? 'text-amber-300'
                      : 'text-sky-300'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 animate-pulse rounded-full ${
                      mirrorStatus?.stage === 'retrying' || mirrorStatus?.stage === 'error'
                        ? 'bg-amber-400'
                        : 'bg-sky-400'
                    }`}
                  />
                  {mirrorStatus?.detail || '화면 수신 대기…'}
                </span>
              </div>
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

        {/* 우상단 경고 / 고정 배지 + 개별 모니터 제어 */}
        {(warns.length > 0 || d.kioskLocked || (online && !essentialOnly && (onToggleMirror || onRetryMirror))) && (
          <div className="absolute top-1 right-1 flex items-center gap-1">
            {warns.length > 0 && (
              <span
                className={`pointer-events-none rounded bg-amber-400/90 font-semibold text-slate-950 ${
                  compact ? 'px-1 py-px text-[9.5px]' : 'px-1.5 py-0.5 text-[10px]'
                }`}
              >
                ⚠ {warns[0]}
              </span>
            )}
            {d.kioskLocked && (
              <span
                className={`pointer-events-none rounded bg-slate-950/80 text-amber-300 ring-1 ring-amber-400/40 ${
                  compact ? 'px-1 py-px text-[9.5px]' : 'px-1.5 py-0.5 text-[10px]'
                }`}
              >
                🔒
              </span>
            )}
            {online && !essentialOnly && effectiveMirror && !frame && !link.sleeping && onRetryMirror && (
              <button
                type="button"
                title="이 기기 화면 다시 연결"
                onClick={(e) => {
                  e.stopPropagation();
                  onRetryMirror(d.serial);
                }}
                className={`rounded bg-slate-950/80 text-sky-300 ring-1 ring-slate-700/80 hover:bg-slate-800 ${
                  compact ? 'px-1 py-px text-[9.5px]' : 'px-1.5 py-0.5 text-[10px]'
                }`}
              >
                ↻
              </button>
            )}
            {online && !essentialOnly && onToggleMirror && (
              <button
                type="button"
                title={effectiveMirror ? '이 기기 모니터링 끄기' : '이 기기 모니터링 켜기'}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMirror(d.serial, !effectiveMirror);
                }}
                className={`rounded bg-slate-950/80 ring-1 ring-slate-700/80 hover:bg-slate-800 ${
                  effectiveMirror ? 'text-slate-300' : 'text-sky-300'
                } ${compact ? 'px-1 py-px text-[9.5px]' : 'px-1.5 py-0.5 text-[10px]'}`}
              >
                {effectiveMirror ? '⏸' : '▶'}
              </button>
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

        {/* 배터리 + 충전 속도 */}
        <span className={`shrink-0 font-semibold tabular-nums ${online ? TONE[batTone].text : 'text-slate-500'}`}>
          {d.isCharging ? '⚡' : ''}
          {d.battery >= 0 ? `${d.battery}%` : '—'}
        </span>
        {!essentialOnly && !compact && charge?.compact && (
          <span
            className={`shrink-0 text-[10px] font-medium tabular-nums ${TONE[charge.tone].text}`}
            title={charge.detail}
          >
            {charge.compact}
          </span>
        )}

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
