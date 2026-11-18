import type { DeviceSnapshot } from '@protocol';
import type { DeviceFrame } from '../hooks/useQuestSocket';
import EyeFrameView from './EyeFrameView';

interface Props {
  device: DeviceSnapshot;
  frame?: DeviceFrame;
  gridMirror: boolean;
  showDetails: boolean;
  selected: boolean;
  now: number;
  onToggle: (serial: string) => void;
  onInspect: (serial: string) => void;
  onRename: (serial: string, alias: string) => void;
  onRemove: (serial: string) => void;
}

const TEMP_WARN = 41;
const TEMP_HOT = 45;

function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  return `${Math.floor(s / 3600)}시간 전`;
}

/** RSSI(dBm) → 0~4 칸 */
function rssiBars(rssi: number): number {
  if (rssi <= -100 || rssi >= 0) return 0;
  if (rssi >= -55) return 4;
  if (rssi >= -65) return 3;
  if (rssi >= -75) return 2;
  return 1;
}

function Badge({ children, tone }: { children: React.ReactNode; tone: 'amber' | 'sky' | 'rose' | 'slate' }) {
  const tones = {
    amber: 'bg-amber-400/15 text-amber-300 ring-amber-400/30',
    sky: 'bg-sky-400/15 text-sky-300 ring-sky-400/30',
    rose: 'bg-rose-400/15 text-rose-300 ring-rose-400/30',
    slate: 'bg-slate-400/10 text-slate-400 ring-slate-400/20',
  };
  return (
    <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${tones[tone]}`}>
      {children}
    </span>
  );
}

export default function DeviceCard({
  device: d,
  frame,
  gridMirror,
  showDetails,
  selected,
  now,
  onToggle,
  onInspect,
  onRename,
  onRemove,
}: Props) {
  const online = d.status === 'ONLINE';
  const lowBattery = d.battery >= 0 && d.battery < 20 && !d.isCharging;
  const highTemp = d.temperature >= TEMP_HOT;
  const highRam = (d.ramUsedPct ?? 0) >= 85;
  const lowStorage = d.storageFreeGb !== undefined && d.storageFreeGb >= 0 && d.storageFreeGb < 5;
  const hasWarning = lowBattery || highTemp || highRam || lowStorage;
  const tempTone = highTemp ? 'text-rose-400' : d.temperature >= TEMP_WARN ? 'text-amber-300' : 'text-slate-200';
  const bars = rssiBars(d.wifiRssi);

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
          <div className="flex items-center gap-2">
            <span
              className={`h-2.5 w-2.5 shrink-0 rounded-full ${online ? 'live-dot bg-emerald-400' : 'bg-slate-600'}`}
              title={online ? 'ONLINE' : 'OFFLINE'}
            />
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
          <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
            {d.serial} · {d.ip}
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
        <div className="mb-1 flex items-baseline justify-between text-xs">
          <span className="text-slate-400">배터리{d.isCharging ? ' ⚡ 충전 중' : ''}</span>
          <span className={`font-semibold tabular-nums ${lowBattery ? 'text-rose-400' : 'text-slate-100'}`}>
            {d.battery >= 0 ? `${d.battery}%` : '—'}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
          <div
            className={`h-full rounded-full ${lowBattery ? 'bg-rose-500' : d.isCharging ? 'bg-emerald-400' : 'bg-sky-400'}`}
            style={{ width: `${Math.max(0, Math.min(100, d.battery))}%` }}
          />
        </div>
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
                  className={`w-[3px] rounded-sm ${i <= bars ? 'bg-emerald-400' : 'bg-slate-700'}`}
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

      {/* 시스템 상태 (상세 보기 켜짐 또는 경고 발생 시 표시) */}
      {(showDetails || hasWarning) &&
        (d.ramUsedPct !== undefined ||
          d.storageFreeGb !== undefined ||
          d.volumePct !== undefined ||
          d.screenOn !== undefined) && (
        <div className="grid grid-cols-3 gap-2 rounded-lg bg-slate-950/60 px-2.5 py-1.5 text-[11px] ring-1 ring-slate-800/80">
          <div>
            <div className="text-[10px] text-slate-500">RAM</div>
            <div className={`font-semibold tabular-nums ${(d.ramUsedPct ?? 0) >= 85 ? 'text-rose-400' : 'text-slate-200'}`}>
              {d.ramUsedPct !== undefined && d.ramUsedPct >= 0 ? `${d.ramUsedPct}%` : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">저장여유</div>
            <div className={`font-semibold tabular-nums ${(d.storageFreeGb ?? 99) < 5 ? 'text-amber-300' : 'text-slate-200'}`}>
              {d.storageFreeGb !== undefined && d.storageFreeGb >= 0 ? `${d.storageFreeGb.toFixed(1)}GB` : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">볼륨 · 화면</div>
            <div className="font-semibold tabular-nums text-slate-200">
              {d.volumePct !== undefined && d.volumePct >= 0 ? (d.volumePct === 0 ? '🔇0%' : `🔊${d.volumePct}%`) : '—'}{' '}
              <span className={d.screenOn === false ? 'text-slate-500' : 'text-emerald-300'}>
                {d.screenOn === undefined ? '' : d.screenOn ? '· 켜짐' : '· 슬립'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* 실시간 화면 미리보기 (상단 '화면 모니터링'이 켜져 있을 때만 표시) */}
      {gridMirror && (
        <div
          onClick={(e) => {
            if (!online) return;
            e.stopPropagation();
            onInspect(d.serial);
          }}
          className={`relative aspect-video w-full overflow-hidden rounded-lg bg-slate-950 ring-1 ring-slate-700/80 ${
            online ? 'hover:ring-sky-400' : ''
          }`}
          title={online ? '클릭하여 실시간 화면 보기' : undefined}
        >
          {online && frame ? (
            <>
              <EyeFrameView
                src={`data:${frame.mimeType ?? 'image/jpeg'};base64,${frame.data}`}
                alt={`${d.alias} 미리보기`}
                eye={frame.mimeType === 'image/png' ? 'left' : 'both'}
              />
              <span className="absolute right-1.5 bottom-1.5 rounded bg-slate-950/75 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                확대 보기
              </span>
            </>
          ) : (
            <div className="grid h-full place-items-center px-2 text-center text-[11px] text-slate-500">
              {online ? '화면 프레임 수신 중…' : '오프라인'}
            </div>
          )}
        </div>
      )}

      {/* 포그라운드 앱 */}
      <div className="text-xs">
        <div className="flex items-center justify-between">
          <span className="text-slate-400">실행 중</span>
          {online && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onInspect(d.serial);
              }}
              title={d.sdkConnected ? 'Unity SDK 10fps 실시간 화면 보기' : '무선 ADB 폴백 화면 보기'}
              className="rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-400/15"
            >
              📺 화면 보기
            </button>
          )}
        </div>
        <div className="break-all font-mono text-[11px] text-slate-200">
          {d.foregroundPackage || '—'}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {d.kioskLocked && <Badge tone="amber">🔒 앱 고정</Badge>}
        {d.sdkConnected && <Badge tone="sky">고속 연동</Badge>}
        {!d.agentConnected && <Badge tone="rose">오프라인 · ADB 대기</Badge>}
        {!d.kioskLocked && !d.sdkConnected && d.agentConnected && <Badge tone="slate">대기</Badge>}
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
        <span className="ml-auto text-[11px] text-slate-500">{ago(now - d.lastSeen)}</span>
      </div>
    </div>
  );
}
