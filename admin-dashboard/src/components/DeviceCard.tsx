import { memo, useSyncExternalStore } from 'react';
import type { DeviceSnapshot, MirrorStatusInfo } from '@protocol';
import type { AdbWirelessDevice, WirelessAdbStatus } from '../hooks/useAdbStatus';
import type { FrameStore } from '../hooks/frameStore';
import {
  TEMP_HOT,
  TEMP_WARN,
  TONE,
  adbView,
  agoText,
  batteryTone,
  chargeSpeedView,
  linkState,
  rssiBars,
  scrcpyView,
  wifiTone,
} from '../lib/status';
import FrameView from './FrameView';
import StatusChip from './StatusChip';

interface Props {
  device: DeviceSnapshot;
  frameStore: FrameStore;
  adbStatus: WirelessAdbStatus | null;
  adbByIp: Map<string, AdbWirelessDevice>;
  gridMirror: boolean;
  mirrorPaused?: boolean;
  mirrorStatus?: MirrorStatusInfo;
  latestAgentVersion?: string;
  showDetails: boolean;
  selected: boolean;
  now: number;
  onToggle: (serial: string) => void;
  onInspect: (serial: string) => void;
  onToggleMirror?: (serial: string, enabled: boolean) => void;
  onRename: (serial: string, alias: string) => void;
  onRemove: (serial: string) => void;
}

export default memo(function DeviceCard({
  device: d,
  frameStore,
  adbStatus,
  adbByIp,
  gridMirror,
  mirrorPaused = false,
  mirrorStatus,
  latestAgentVersion,
  showDetails,
  selected,
  now,
  onToggle,
  onInspect,
  onToggleMirror,
  onRename,
  onRemove,
}: Props) {
  const frame = useSyncExternalStore(
    (cb) => frameStore.subscribeDevice(d.serial, cb),
    () => frameStore.get(d.serial),
  );

  const link = linkState(d, now);
  const online = link.kind === 'online';
  const batTone = batteryTone(d.battery, d.isCharging);
  const charge = online ? chargeSpeedView(d) : null;
  const tempTone = d.temperature >= TEMP_HOT ? 'text-rose-400' : d.temperature >= TEMP_WARN ? 'text-amber-300' : 'text-slate-200';
  const wTone = wifiTone(d.wifiRssi);
  const bars = rssiBars(d.wifiRssi);
  const adb = adbView(d, adbStatus, adbByIp);
  const scrcpy = scrcpyView(adbStatus, adb.wireless);
  const isMirroring = frameStore.isFresh(d.serial, now, 10_000);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onToggle(d.serial)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onToggle(d.serial);
        }
      }}
      aria-pressed={selected}
      className={[
        'group relative flex cursor-pointer flex-col gap-3 rounded-xl p-4 text-left ring-1 transition',
        selected ? 'bg-sky-500/10 ring-sky-400/70' : 'bg-slate-900/70 ring-slate-700/60 hover:ring-slate-500',
        online ? '' : 'opacity-60',
      ].join(' ')}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${TONE[link.tone].dot}`} title={link.label} />
            <span className="truncate text-base font-semibold text-slate-50">{d.alias}</span>
            {d.agentConnected && (
              <button
                type="button"
                title="기기 이름 변경"
                onClick={(e) => {
                  e.stopPropagation();
                  const next = window.prompt('새 기기 이름을 입력하세요', d.alias)?.trim();
                  if (next && next !== d.alias) onRename(d.serial, next);
                }}
                className="grid h-7 w-7 place-items-center rounded-md text-xs text-slate-400 hover:bg-slate-800 hover:text-sky-300"
              >
                ✏️
              </button>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-[11px] text-slate-500">
            <span className="truncate">
              {d.serial} · {d.ip}
            </span>
            <span
              className={`shrink-0 rounded px-1 py-px font-sans text-[10px] font-medium ${
                d.agentConnected && latestAgentVersion && d.agentVersion !== latestAgentVersion
                  ? 'bg-amber-400/20 text-amber-300 ring-1 ring-amber-400/35'
                  : 'bg-slate-800 text-slate-400'
              }`}
            >
              {d.agentVersion ? `v${d.agentVersion}` : '구버전'}
            </span>
          </div>
        </div>
        <span
          className={`mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded border text-[11px] ${
            selected ? 'border-sky-400 bg-sky-400 text-slate-900' : 'border-slate-600 text-transparent'
          }`}
          aria-hidden
        >
          ✓
        </span>
      </div>

      {/* 배터리 */}
      <div>
        <div className="mb-1 flex items-baseline justify-between gap-2 text-xs">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="text-slate-400">배터리{d.isCharging ? ' ⚡ 충전 중' : ''}</span>
            {charge && (
              <span
                title={charge.detail}
                className={`rounded px-1.5 py-px text-[10px] font-medium ring-1 ring-inset ${TONE[charge.tone].chip}`}
              >
                {charge.badge}
              </span>
            )}
          </div>
          <span className={`shrink-0 font-semibold tabular-nums ${online ? TONE[batTone].text : 'text-slate-500'}`}>
            {d.battery >= 0 ? `${d.battery}%` : '—'}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
          <div
            className={`h-full rounded-full ${online ? TONE[batTone].bar : 'bg-slate-600'}`}
            style={{ width: `${Math.max(0, Math.min(100, d.battery))}%` }}
          />
        </div>
        {charge && charge.tier !== 'measuring' && (
          <div className="mt-1 truncate text-[10.5px] text-slate-400" title={charge.detail}>
            {charge.detail}
          </div>
        )}
      </div>

      {/* 온도 / Wi-Fi */}
      <div className="grid grid-cols-2 gap-3 text-xs">
        <div>
          <div className="text-slate-400">온도</div>
          <div className={`font-semibold tabular-nums ${tempTone}`}>{d.temperature.toFixed(1)}°C</div>
        </div>
        <div>
          <div className="text-slate-400">Wi-Fi</div>
          <div className="flex items-center gap-1.5">
            <span className="flex items-end gap-px" aria-hidden>
              {[1, 2, 3, 4].map((i) => (
                <span
                  key={i}
                  className={`w-[3px] rounded-sm ${online && i <= bars ? TONE[wTone].bar : 'bg-slate-700'}`}
                  style={{ height: 4 + i * 3 }}
                />
              ))}
            </span>
            <span className="font-semibold tabular-nums text-slate-200">
              {d.wifiRssi <= -127 ? '—' : `${d.wifiRssi} dBm`}
            </span>
          </div>
          {d.wifiLinkMbps !== undefined && d.wifiLinkMbps > 0 && (
            <div className="mt-0.5 text-[10px] text-slate-400 tabular-nums">
              {d.wifiFreqMhz && d.wifiFreqMhz >= 4900 ? '5GHz' : d.wifiFreqMhz && d.wifiFreqMhz > 0 ? '2.4GHz' : ''}{' '}
              {d.wifiLinkMbps}Mbps
            </div>
          )}
        </div>
      </div>

      {/* 상세 수치 */}
      {showDetails && (
        <div className="grid grid-cols-3 gap-2 rounded-lg bg-slate-950/60 px-2.5 py-1.5 text-[11px] ring-1 ring-slate-800/80">
          <div>
            <div className="text-[10px] text-slate-500">RAM</div>
            <div
              className={`font-semibold tabular-nums ${
                !online ? 'text-slate-500' : (d.ramUsedPct ?? 0) >= 85 ? 'text-rose-400' : 'text-slate-200'
              }`}
            >
              {d.ramUsedPct !== undefined && d.ramUsedPct >= 0 ? `${d.ramUsedPct}%` : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">저장여유</div>
            <div
              className={`font-semibold tabular-nums ${
                !online
                  ? 'text-slate-500'
                  : d.storageFreeGb !== undefined && d.storageFreeGb < 5
                  ? 'text-amber-300'
                  : 'text-slate-200'
              }`}
            >
              {d.storageFreeGb !== undefined && d.storageFreeGb >= 0 ? `${d.storageFreeGb.toFixed(1)}GB` : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">볼륨 · 밝기 · 화면</div>
            <div className={`font-semibold tabular-nums ${online ? 'text-slate-200' : 'text-slate-500'}`}>
              {d.volumePct !== undefined && d.volumePct >= 0 ? (d.volumePct === 0 ? '🔇0%' : `🔊${d.volumePct}%`) : '—'}
              {d.brightnessPct !== undefined && d.brightnessPct >= 0 ? ` · ☀${d.brightnessPct}%` : ''}{' '}
              {!online ? (
                <span className="text-slate-500">· 오프라인</span>
              ) : (
                <span className={d.screenOn === false ? 'text-slate-500' : 'text-emerald-300'}>
                  {d.screenOn === undefined ? '' : d.screenOn ? '· 켜짐' : '· 슬립'}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 실시간 미리보기 */}
      {(gridMirror || mirrorPaused) && (
        <div
          onClick={(e) => {
            if (!online || mirrorPaused) return;
            e.stopPropagation();
            onInspect(d.serial);
          }}
          className={`relative aspect-video w-full overflow-hidden rounded-lg bg-slate-950 ring-1 ring-slate-700/80 ${
            online && !mirrorPaused ? 'hover:ring-sky-400' : ''
          }`}
          title={online && !mirrorPaused ? '클릭하여 확대 보기' : undefined}
        >
          {online && !mirrorPaused && frame ? (
            <FrameView frame={frame} alt={`${d.alias} 미리보기`} />
          ) : (
            <div className="grid h-full place-items-center px-2 text-center text-[11px] text-slate-500">
              {!online ? (
                <span>{link.label}</span>
              ) : link.sleeping ? (
                <span>슬립 (화면 꺼짐)</span>
              ) : mirrorPaused ? (
                <span className="text-slate-400">개별 모니터링 꺼짐</span>
              ) : (
                <span
                  className={`inline-flex items-center gap-1.5 ${
                    mirrorStatus?.stage === 'retrying' || mirrorStatus?.stage === 'error'
                      ? 'text-amber-300'
                      : 'text-sky-300'
                  }`}
                >
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                  {mirrorStatus?.detail || '화면 수신 대기…'}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* 포그라운드 앱 */}
      <div className="text-xs">
        <div className="flex items-center justify-between gap-1.5">
          <span className="text-slate-400">실행 중</span>
          {online && (
            <div className="flex items-center gap-1">
              {onToggleMirror && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleMirror(d.serial, !(gridMirror && !mirrorPaused));
                  }}
                  className={`rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 transition ${
                    gridMirror && !mirrorPaused
                      ? 'text-slate-300 ring-slate-700 hover:bg-slate-800'
                      : 'text-emerald-300 ring-emerald-400/40 hover:bg-emerald-400/15'
                  }`}
                >
                  {gridMirror && !mirrorPaused ? '⏸ 끄기' : '▶ 켜기'}
                </button>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onInspect(d.serial);
                }}
                className="rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-400/15"
              >
                📺 화면 보기
              </button>
            </div>
          )}
        </div>
        <div className="break-all font-mono text-[11px] text-slate-200">{d.foregroundPackage || '—'}</div>
      </div>

      {/* 칩 & 액션 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusChip label={link.label} tone={link.tone} dot />
        <StatusChip label={adb.label} tone={adb.tone} />
        {scrcpy.label !== '—' && <StatusChip label={scrcpy.label} tone={scrcpy.tone} />}
        {d.kioskLocked && <StatusChip label="🔒 앱 고정" tone="warn" />}
        {d.sdkConnected && <StatusChip label="고속 연동" tone="info" />}
        {isMirroring && <StatusChip label="미러링 중" tone="info" />}
        {!online && (
          <button
            type="button"
            title="등록 목록에서 제거"
            onClick={(e) => {
              e.stopPropagation();
              if (window.confirm(`'${d.alias}' 기기를 목록에서 삭제할까요?`)) onRemove(d.serial);
            }}
            className="rounded px-1.5 py-0.5 text-[11px] text-slate-400 ring-1 ring-slate-700 hover:bg-rose-500/20 hover:text-rose-300"
          >
            삭제
          </button>
        )}
        <span className="ml-auto text-[11px] text-slate-500">{agoText(now - d.lastSeen)}</span>
      </div>
    </div>
  );
});
