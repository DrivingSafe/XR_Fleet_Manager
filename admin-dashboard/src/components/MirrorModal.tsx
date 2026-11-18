import { useEffect, useState } from 'react';
import type { CommandRequest, DeviceSnapshot } from '@protocol';
import type { DeviceFrame } from '../hooks/useQuestSocket';
import EyeFrameView, { type EyeMode } from './EyeFrameView';

interface Props {
  device: DeviceSnapshot;
  frame?: DeviceFrame;
  busy: boolean;
  onSend: (req: Omit<CommandRequest, 'target'>) => void;
  onClose: () => void;
}

const EYE_OPTIONS: Array<{ id: EyeMode; label: string }> = [
  { id: 'left', label: '좌안 캐스팅' },
  { id: 'right', label: '우안 캐스팅' },
  { id: 'both', label: '양안 원본' },
];

export default function MirrorModal({ device: d, frame, busy, onSend, onClose }: Props) {
  const [scene, setScene] = useState('0');
  const [eye, setEye] = useState<EyeMode>(() => (d.sdkConnected ? 'both' : 'left'));
  const [waitedSec, setWaitedSec] = useState(0);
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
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
                {d.alias} · 실시간 화면 보기 ({d.sdkConnected ? 'Unity SDK · 240×135 @ 60fps' : '무선 ADB 폴백'})
              </h2>
            </div>
            <div className="mt-0.5 font-mono text-xs text-slate-400">
              {d.serial} · {pkg || '포그라운드 없음'} · 배터리 {d.battery >= 0 ? `${d.battery}%` : '—'}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex rounded-lg bg-slate-950 p-0.5 ring-1 ring-slate-800" role="group" aria-label="시점 선택">
              {EYE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setEye(opt.id)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    eye === opt.id ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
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
            <EyeFrameView
              src={`data:${frame.mimeType ?? 'image/jpeg'};base64,${frame.data}`}
              alt={`${d.alias} 화면`}
              eye={eye}
            />
          ) : (
            <div className="grid h-full place-items-center px-6 text-center text-sm text-slate-400">
              {d.status !== 'ONLINE' ? (
                <span>기기가 오프라인입니다</span>
              ) : (
                <div className="flex flex-col items-center gap-1.5">
                  <span className="animate-pulse text-slate-200">
                    {d.sdkConnected
                      ? `첫 화면 수신 대기 중… (예상 1초 이내 · 경과 ${waitedSec}초)`
                      : `첫 화면 캡처·전송 중… (무선 ADB 예상 1~3초 · 경과 ${waitedSec}초)`}
                  </span>
                  {waitedSec >= 6 && (
                    <span className="text-xs text-amber-300">
                      응답이 지연되고 있습니다. 헤드셋 화면이 켜져 있는지(슬립 해제) 확인해 주세요.
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 교육자 즉시 제어 바 */}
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
            ☀ 화면 깨우기
          </button>
          <button
            type="button"
            disabled={busy || !pkg}
            onClick={() => onSend({ action: 'STOP_APP', params: pkg ? { packageName: pkg } : {} })}
            className="rounded-lg bg-rose-600/90 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
          >
            ■ 앱 종료
          </button>
        </div>
      </div>
    </div>
  );
}
