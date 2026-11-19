import { useEffect, useState } from 'react';
import type { CommandRequest } from '@protocol';
import type { InstalledApp } from '../hooks/useQuestSocket';

interface Props {
  targetLabel: string;
  targetCount: number;
  busy: boolean;
  disabled: boolean;
  gridMirror: boolean;
  apps: InstalledApp[];
  onToggleGridMirror: () => void;
  onFetchApps: () => Promise<InstalledApp[]>;
  onSend: (req: Omit<CommandRequest, 'target'>) => void;
}

type KioskMode = 'keep' | 'on' | 'off';

const LS_KEY = 'questmdm.packageName';
const safeGet = (): string => {
  try {
    return localStorage.getItem(LS_KEY) ?? '';
  } catch {
    return '';
  }
};

const btn =
  'rounded-lg px-3.5 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-40';

export default function BulkControlBar({
  targetLabel,
  targetCount,
  busy,
  disabled,
  gridMirror,
  apps,
  onToggleGridMirror,
  onFetchApps,
  onSend,
}: Props) {
  const [pkg, setPkg] = useState(safeGet);
  const [scene, setScene] = useState('');
  const [kiosk, setKiosk] = useState<KioskMode>('keep');
  const [loadingApps, setLoadingApps] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(LS_KEY, pkg);
    } catch {
      /* ignore */
    }
  }, [pkg]);

  const off = disabled || busy || targetCount === 0;
  const trimmed = pkg.trim();

  const launch = () => {
    const sceneIndex = scene.trim() === '' ? undefined : Number.parseInt(scene, 10);
    onSend({
      action: 'LAUNCH_APP',
      params: {
        packageName: trimmed,
        ...(kiosk !== 'keep' ? { enableKiosk: kiosk === 'on' } : {}),
        ...(sceneIndex !== undefined && Number.isInteger(sceneIndex) ? { sceneIndex } : {}),
      },
    });
  };

  const reboot = () => {
    if (window.confirm(`${targetLabel} (${targetCount}대) 를 재부팅합니다. 계속할까요?`)) {
      onSend({ action: 'REBOOT_DEVICE', params: {} });
    }
  };

  const loadApps = async () => {
    setLoadingApps(true);
    try {
      await onFetchApps();
    } finally {
      setLoadingApps(false);
    }
  };

  return (
    <section className="rounded-xl bg-slate-900/80 p-4 ring-1 ring-slate-700/60">
      <div className="mb-3 flex items-center gap-2 text-sm">
        <span className="text-slate-400">제어 대상</span>
        <span className="rounded-md bg-sky-400/15 px-2 py-0.5 font-semibold text-sky-300 ring-1 ring-inset ring-sky-400/30">
          {targetLabel} · {targetCount}대
        </span>
        {busy && <span className="animate-pulse text-xs text-amber-300">명령 처리 중…</span>}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-[16rem] flex-1 flex-col gap-1 text-xs text-slate-400">
          <div className="flex items-center justify-between gap-2">
            <span>패키지명</span>
            <button
              type="button"
              disabled={disabled || targetCount === 0 || loadingApps}
              onClick={() => void loadApps()}
              title="선택한 기기에 설치된 앱 목록을 불러옵니다."
              className="rounded px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-400/15 disabled:opacity-40"
            >
              {loadingApps ? '불러오는 중…' : '📋 설치된 앱 불러오기'}
            </button>
          </div>
          <input
            value={pkg}
            onChange={(e) => setPkg(e.target.value)}
            list="questmdm-installed-apps"
            placeholder="com.example.content"
            spellCheck={false}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-sky-400"
          />
          <datalist id="questmdm-installed-apps">
            {apps.map((a) => (
              <option key={a.packageName} value={a.packageName}>
                {a.label}
              </option>
            ))}
          </datalist>
        </div>

        <label className="flex w-24 flex-col gap-1 text-xs text-slate-400">
          씬 번호
          <input
            value={scene}
            onChange={(e) => setScene(e.target.value.replace(/[^0-9]/g, ''))}
            inputMode="numeric"
            placeholder="—"
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-sky-400"
          />
        </label>

        <label className="flex flex-col gap-1 text-xs text-slate-400">
          고정 모드
          <select
            value={kiosk}
            onChange={(e) => setKiosk(e.target.value as KioskMode)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-sky-400"
          >
            <option value="keep">현재 유지</option>
            <option value="on">고정</option>
            <option value="off">해제</option>
          </select>
        </label>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          className={`${btn} bg-sky-500 text-slate-950 hover:bg-sky-400`}
          disabled={off || !trimmed}
          onClick={launch}
          title="입력한 패키지명의 앱을 실행합니다."
        >
          ▶ 앱 실행
        </button>
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'STOP_APP', params: trimmed ? { packageName: trimmed } : {} })}
          title="실행 중인 앱을 종료합니다."
        >
          ■ 앱 종료
        </button>
        <span className="mx-1 hidden w-px self-stretch bg-slate-700 sm:block" />
        <button
          className={`${btn} bg-amber-400/90 text-slate-950 hover:bg-amber-300`}
          disabled={off}
          onClick={() =>
            onSend({ action: 'SET_KIOSK', params: { enableKiosk: true, ...(trimmed ? { packageName: trimmed } : {}) } })
          }
          title="앱을 화면에 고정해 홈 이탈을 방지합니다."
        >
          🔒 고정 켜기
        </button>
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'SET_KIOSK', params: { enableKiosk: false } })}
          title="앱 고정을 해제합니다."
        >
          🔓 고정 끄기
        </button>
        <span className="mx-1 hidden w-px self-stretch bg-slate-700 sm:block" />
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'WAKE_UP', params: {} })}
          title="슬립 상태인 기기의 화면을 깨웁니다."
        >
          ☀ 깨우기
        </button>
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'CLEAR_MEMORY', params: {} })}
          title="백그라운드 앱을 정리해 메모리를 확보합니다."
        >
          🧹 메모리 정리
        </button>
        <button
          className={`${btn} bg-rose-500/90 text-white hover:bg-rose-400`}
          disabled={off}
          onClick={reboot}
          title="대상 기기를 재부팅합니다."
        >
          ⟳ 재부팅
        </button>
        <span className="mx-1 hidden w-px self-stretch bg-slate-700 sm:block" />
        <button
          className={`${btn} ${
            gridMirror
              ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
              : 'bg-slate-700 text-slate-100 hover:bg-slate-600'
          }`}
          disabled={off}
          onClick={onToggleGridMirror}
          title="대상 기기들의 실시간 화면 미리보기(10fps)를 켜거나 끕니다."
        >
          {gridMirror ? '📺 화면 모니터링 켜짐' : '📺 화면 모니터링'}
        </button>
      </div>
    </section>
  );
}
