import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CommandRequest, DeviceSnapshot, MirrorStatusInfo } from '@protocol';
import type { FrameStore } from '../hooks/frameStore';
import FrameView from './FrameView';

interface Props {
  device: DeviceSnapshot;
  frameStore: FrameStore;
  busy: boolean;
  mirrorStatus?: MirrorStatusInfo;
  onRetryMirror?: (serial: string) => void;
  onSend: (req: Omit<CommandRequest, 'target'>, opts?: { background?: boolean }) => void;
  onClose: () => void;
}

export default function MirrorModal({
  device: d,
  frameStore,
  busy,
  mirrorStatus,
  onRetryMirror,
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
  const [volSynced, setVolSynced] = useState(false);
  const [brightSynced, setBrightSynced] = useState(false);
  const [waitedSec, setWaitedSec] = useState(0);
  const pkg = d.foregroundPackage;

  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const volTimerRef = useRef<number | undefined>(undefined);
  const brightTimerRef = useRef<number | undefined>(undefined);
  const volFlashRef = useRef<number | undefined>(undefined);
  const brightFlashRef = useRef<number | undefined>(undefined);
  const lastSentVolRef = useRef<number | null>(null);
  const lastSentBrightRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      window.clearTimeout(volTimerRef.current);
      window.clearTimeout(brightTimerRef.current);
      window.clearTimeout(volFlashRef.current);
      window.clearTimeout(brightFlashRef.current);
    };
  }, []);

  const flashSynced = (kind: 'vol' | 'bright') => {
    if (kind === 'vol') {
      setVolSynced(true);
      window.clearTimeout(volFlashRef.current);
      volFlashRef.current = window.setTimeout(() => setVolSynced(false), 1200);
    } else {
      setBrightSynced(true);
      window.clearTimeout(brightFlashRef.current);
      brightFlashRef.current = window.setTimeout(() => setBrightSynced(false), 1200);
    }
  };

  const dispatchVolume = (next: number) => {
    if (lastSentVolRef.current === next) return;
    lastSentVolRef.current = next;
    onSendRef.current({ action: 'SET_VOLUME', params: { volumePct: next } }, { background: true });
    flashSynced('vol');
  };

  const dispatchBrightness = (next: number) => {
    if (lastSentBrightRef.current === next) return;
    lastSentBrightRef.current = next;
    onSendRef.current({ action: 'SET_BRIGHTNESS', params: { brightnessPct: next } }, { background: true });
    flashSynced('bright');
  };

  const handleVolumeChange = (next: number) => {
    setVolumePct(next);
    window.clearTimeout(volTimerRef.current);
    volTimerRef.current = window.setTimeout(() => dispatchVolume(next), 180);
  };

  const flushVolume = (val = volumePct) => {
    window.clearTimeout(volTimerRef.current);
    dispatchVolume(val);
  };

  const handleBrightnessChange = (next: number) => {
    setBrightnessPct(next);
    window.clearTimeout(brightTimerRef.current);
    brightTimerRef.current = window.setTimeout(() => dispatchBrightness(next), 180);
  };

  const flushBrightness = (val = brightnessPct) => {
    window.clearTimeout(brightTimerRef.current);
    dispatchBrightness(val);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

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
              <span
  className={`h-2.5 w-2.5 rounded-full ${
    d.status !== 'ONLINE' ? 'bg-rose-500' : d.screenOn === false ? 'bg-slate-500' : 'bg-emerald-400'
  }`}
/>
              <h2 className="text-base font-semibold text-slate-50">
                {d.alias} · 실시간 화면 (단안 최적화)
              </h2>
            </div>
            <div className="mt-0.5 font-mono text-xs text-slate-400">
              {d.serial} · {pkg || '포그라운드 없음'} · 배터리 {d.battery >= 0 ? `${d.battery}%` : '—'}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {d.status === 'ONLINE' && onRetryMirror && (
              <button
                type="button"
                onClick={() => onRetryMirror(d.serial)}
                className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
              >
                ↻ 화면 재연결
              </button>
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
            <FrameView frame={frame} alt={`${d.alias} 화면`} />
          ) : (
            <div className="grid h-full place-items-center px-6 text-center text-sm text-slate-400">
              {d.status !== 'ONLINE' ? (
                <span>기기가 오프라인입니다</span>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <span className="animate-pulse text-slate-200">
                    {mirrorStatus?.detail || '첫 화면 수신 대기 중…'} ({waitedSec}초)
                  </span>
                  {waitedSec >= 6 && (
                    <span className="text-xs text-amber-300">
                      응답이 지연되고 있습니다. 헤드셋 착용 여부 및 화면 상태를 확인해 주세요.
                    </span>
                  )}
                  {onRetryMirror && (
                    <button
                      type="button"
                      onClick={() => onRetryMirror(d.serial)}
                      className="rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
                    >
                      ↻ 화면 다시 요청
                    </button>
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
          <div className="flex items-center gap-1.5 text-xs" title="슬라이드를 움직이면 즉시 적용됩니다">
            <span className="text-slate-400">🔊</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={volumePct}
              onChange={(e) => handleVolumeChange(Number(e.target.value))}
              onPointerUp={() => flushVolume()}
              onTouchEnd={() => flushVolume()}
              onKeyUp={() => flushVolume()}
              className="h-1.5 w-24 cursor-pointer accent-sky-400"
              aria-label="기기 음량 (즉시 적용)"
            />
            <span
              className={`w-10 text-right font-medium tabular-nums transition-colors ${
                volSynced ? 'text-emerald-300' : 'text-slate-200'
              }`}
            >
              {volumePct}%{volSynced ? '✓' : ''}
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-xs" title="슬라이드를 움직이면 즉시 적용됩니다">
            <span className="text-slate-400">☀</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={brightnessPct}
              onChange={(e) => handleBrightnessChange(Number(e.target.value))}
              onPointerUp={() => flushBrightness()}
              onTouchEnd={() => flushBrightness()}
              onKeyUp={() => flushBrightness()}
              className="h-1.5 w-24 cursor-pointer accent-amber-400"
              aria-label="기기 밝기 (즉시 적용)"
            />
            <span
              className={`w-10 text-right font-medium tabular-nums transition-colors ${
                brightSynced ? 'text-emerald-300' : 'text-slate-200'
              }`}
            >
              {brightnessPct}%{brightSynced ? '✓' : ''}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
