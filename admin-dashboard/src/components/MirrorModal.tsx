import { useEffect, useState, useSyncExternalStore } from 'react';
import type { CommandRequest, DeviceSnapshot } from '@protocol';
import type { FrameStore } from '../hooks/frameStore';
import FrameView, { type FrameViewMode } from './FrameView';

interface Props {
  device: DeviceSnapshot;
  frameStore: FrameStore;
  initialFrameMode?: FrameViewMode;
  inspectParams?: { fps: number; width: number; height: number; quality: number };
  busy: boolean;
  onSend: (req: Omit<CommandRequest, 'target'>) => void;
  onClose: () => void;
}

const MODE_LABEL: Record<FrameViewMode, string> = {
  crop: '중앙 크롭',
  blend: '양안 합성',
  mono: '단안',
  sbs: '양안',
};

export default function MirrorModal({
  device: d,
  frameStore,
  initialFrameMode = 'crop',
  inspectParams,
  busy,
  onSend,
  onClose,
}: Props) {
  const frame = useSyncExternalStore(
    (cb) => frameStore.subscribeDevice(d.serial, cb),
    () => frameStore.get(d.serial),
  );
  const [scene, setScene] = useState('0');
  const [volumePct, setVolumePct] = useState(d.volumePct !== undefined && d.volumePct >= 0 ? d.volumePct : 50);
  const [brightnessPct, setBrightnessPct] = useState(
    d.brightnessPct !== undefined && d.brightnessPct >= 0 ? d.brightnessPct : 80,
  );
  const [waitedSec, setWaitedSec] = useState(0);
  const [frameMode, setFrameMode] = useState<FrameViewMode>(initialFrameMode);
  const [blendShift, setBlendShift] = useState(4);
  const pkg = d.foregroundPackage;

  useEffect(() => {
    if (frame || d.status !== 'ONLINE') {
      setWaitedSec(0);
      return;
    }
    const t = window.setInterval(() => setWaitedSec((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [frame, d.status]);

  const loadScene = () => {
    const idx = Number.parseInt(scene, 10);
    if (!pkg || !Number.isInteger(idx)) return;
    onSend({ action: 'LAUNCH_APP', params: { packageName: pkg, sceneIndex: idx } });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="flex w-full max-w-3xl flex-col gap-4 rounded-2xl bg-slate-900 p-5 ring-1 ring-slate-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className={`h-2.5 w-2.5 rounded-full ${d.status === 'ONLINE' ? 'bg-emerald-400' : 'bg-slate-600'}`} />
              <h2 className="text-base font-semibold text-slate-50">
                {d.alias} · 실시간 화면 ({MODE_LABEL[frameMode]})
              </h2>
            </div>
            <div className="mt-0.5 font-mono text-xs text-slate-400">
              {d.serial} · {pkg || '포그라운드 없음'} · 배터리 {d.battery >= 0 ? `${d.battery}%` : '—'}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-lg bg-slate-950 p-0.5 ring-1 ring-slate-800">
              {(['crop', 'blend', 'mono', 'sbs'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    const prevStereo = frameMode === 'blend' || frameMode === 'sbs';
                    const nextStereo = m === 'blend' || m === 'sbs';
                    setFrameMode(m);
                    if (prevStereo !== nextStereo && inspectParams) {
                      onSend({ action: 'SET_MIRROR', params: { enabled: true, ...inspectParams, stereo: nextStereo } });
                    }
                  }}
                  className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                    frameMode === m ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {MODE_LABEL[m]}
                </button>
              ))}
            </div>
            {frameMode === 'blend' && (
              <label className="flex items-center gap-1.5 rounded-lg bg-slate-950 px-2.5 py-1 text-[11px] text-slate-300 ring-1 ring-slate-800">
                <span>정렬</span>
                <input
                  type="range"
                  min={-10}
                  max={15}
                  step={1}
                  value={blendShift}
                  onChange={(e) => setBlendShift(Number(e.target.value))}
                  className="h-1 w-16 accent-sky-400"
                />
                <span className="w-7 text-right tabular-nums">{blendShift}%</span>
              </label>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
            >
              ✕ 닫기
            </button>
          </div>
        </div>

        <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-slate-950 ring-1 ring-slate-800">
          {d.status === 'ONLINE' && frame ? (
            <FrameView frame={frame} alt={`${d.alias} 화면`} mode={frameMode} blendShiftPct={blendShift} />
          ) : (
            <div className="grid h-full place-items-center px-6 text-center text-sm text-slate-400">
              {d.status !== 'ONLINE' ? (
                <span>기기가 오프라인입니다</span>
              ) : (
                <div className="flex flex-col items-center gap-1.5">
                  <span className="animate-pulse text-slate-200">첫 화면 수신 대기 중… ({waitedSec}초)</span>
                  {waitedSec >= 6 && (
                    <span className="text-xs text-amber-300">
                      응답이 지연되고 있습니다. 헤드셋 착용 여부 및 화면 상태를 확인해 주세요.
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
          <div className="flex items-center gap-1.5">
            <input
              value={scene}
              onChange={(e) => setScene(e.target.value.replace(/[^0-9]/g, ''))}
              inputMode="numeric"
              aria-label="씬 번호"
              className="w-16 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-slate-100 outline-none focus:border-sky-400"
            />
            <button
              type="button"
              disabled={busy || !d.sdkConnected || !pkg || scene === ''}
              onClick={loadScene}
              className="rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
            >
              씬 전환
            </button>
          </div>
          <span className="mx-1 h-5 w-px bg-slate-800" />
          <button
            type="button"
            disabled={busy || !pkg}
            onClick={() => onSend({ action: 'SET_KIOSK', params: { enableKiosk: !d.kioskLocked, ...(pkg ? { packageName: pkg } : {}) } })}
            className="rounded-lg bg-amber-400/90 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-40"
          >
            {d.kioskLocked ? '🔓 앱 고정 해제' : '🔒 앱 고정'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onSend({ action: 'WAKE_UP', params: {} })}
            className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-slate-600 disabled:opacity-40"
          >
            ☀ 깨우기
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onSend({ action: 'SLEEP', params: {} })}
            className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-slate-600 disabled:opacity-40"
          >
            🌙 재우기
          </button>
          <button
            type="button"
            disabled={busy || !pkg}
            onClick={() => onSend({ action: 'STOP_APP', params: pkg ? { packageName: pkg } : {} })}
            className="rounded-lg bg-rose-600/90 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
          >
            ■ 앱 종료
          </button>
          <span className="mx-1 h-5 w-px bg-slate-800" />
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-slate-400">🔊</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={volumePct}
              onChange={(e) => setVolumePct(Number(e.target.value))}
              className="h-1.5 w-20 accent-sky-400"
              aria-label="기기 음량"
            />
            <span className="w-8 text-right tabular-nums text-slate-200">{volumePct}%</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => onSend({ action: 'SET_VOLUME', params: { volumePct } })}
              className="rounded-md bg-slate-700 px-2 py-1 text-[11px] font-medium text-slate-100 hover:bg-slate-600 disabled:opacity-40"
            >
              적용
            </button>
          </div>
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-slate-400">☀</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={brightnessPct}
              onChange={(e) => setBrightnessPct(Number(e.target.value))}
              className="h-1.5 w-20 accent-amber-400"
              aria-label="기기 밝기"
            />
            <span className="w-8 text-right tabular-nums text-slate-200">{brightnessPct}%</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => onSend({ action: 'SET_BRIGHTNESS', params: { brightnessPct } })}
              className="rounded-md bg-slate-700 px-2 py-1 text-[11px] font-medium text-slate-100 hover:bg-slate-600 disabled:opacity-40"
            >
              적용
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
