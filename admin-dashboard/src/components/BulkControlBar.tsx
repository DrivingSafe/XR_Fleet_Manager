import { useEffect, useState } from 'react';
import type { CommandRequest } from '@protocol';
import type { InstalledApp } from '../hooks/useQuestSocket';

interface Props {
  /** 선택이 없으면 'ALL' 로 전체 일괄 제어 */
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
  const [showAllHints, setShowAllHints] = useState(false);
  const [hint, setHint] = useState<string>('버튼 위에 마우스를 올리거나 오른쪽 ? 도움말을 누르면 기능 설명을 볼 수 있습니다.');

  const tip = (text: string) => ({
    title: text,
    onMouseEnter: () => setHint(text),
    onFocus: () => setHint(text),
    onMouseLeave: () =>
      setHint('버튼 위에 마우스를 올리거나 오른쪽 ? 도움말을 누르면 기능 설명을 볼 수 있습니다.'),
  });

  const loadApps = async () => {
    setLoadingApps(true);
    try {
      await onFetchApps();
    } finally {
      setLoadingApps(false);
    }
  };

  useEffect(() => {
    try {
      localStorage.setItem(LS_KEY, pkg);
    } catch {
      /* 저장 불가 환경(시크릿 모드 등)에서도 동작 */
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
    if (window.confirm(`${targetLabel} (${targetCount}대) 를 재부팅합니다.\n계속할까요?`)) {
      onSend({ action: 'REBOOT_DEVICE', params: {} });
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
              {...tip('선택한 기기에 설치된 앱 목록을 불러와 드롭다운에서 바로 고를 수 있습니다.')}
              className="rounded px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-400/15 disabled:opacity-40"
            >
              {loadingApps ? '불러오는 중…' : '📋 설치된 앱 불러오기'}
            </button>
          </div>
          <input
            value={pkg}
            onChange={(e) => setPkg(e.target.value)}
            placeholder="com.company.vrcontent"
            spellCheck={false}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-sky-400"
          />
          {apps.length > 0 && (
            <select
              value={apps.some((a) => a.packageName === pkg) ? pkg : ''}
              onChange={(e) => {
                if (e.target.value) setPkg(e.target.value);
              }}
              className="mt-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 outline-none focus:border-sky-400"
            >
              <option value="">설치된 앱 선택 ({apps.length}개)…</option>
              {apps.map((a) => (
                <option key={a.packageName} value={a.packageName}>
                  {a.label} ({a.packageName})
                </option>
              ))}
            </select>
          )}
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
          실행 시 앱 고정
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
          {...tip('앱 실행: 입력한 패키지명의 앱을 대상 기기에서 실행합니다. 씬 번호를 적으면 해당 씬으로 이동합니다.')}
        >
          ▶ 앱 실행
        </button>
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'STOP_APP', params: trimmed ? { packageName: trimmed } : {} })}
          {...tip('앱 종료: 실행 중인 앱을 종료합니다. (Unity SDK 앱은 정상 종료, 일반 앱은 ADB 강제 종료)')}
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
          {...tip('앱 고정 켜기: 교육생이 홈 버튼으로 나가거나 앱이 꺼져도 약 1초 만에 지정 앱으로 자동 복귀시켜 이탈을 막습니다.')}
        >
          🔒 앱 고정 켜기
        </button>
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'SET_KIOSK', params: { enableKiosk: false } })}
          {...tip('앱 고정 끄기: 고정을 해제해 교육생이 홈 화면이나 설정(Wi-Fi/볼륨 등)으로 이동할 수 있게 합니다.')}
        >
          🔓 앱 고정 끄기
        </button>
        <span className="mx-1 hidden w-px self-stretch bg-slate-700 sm:block" />
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'WAKE_UP', params: {} })}
          {...tip('깨우기: 화면이 꺼져 있거나 슬립 상태인 기기의 화면을 켭니다.')}
        >
          ☀ 깨우기
        </button>
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'CLEAR_MEMORY', params: {} })}
          {...tip('메모리 정리: 백그라운드에 남아있는 이전 교육 앱들을 종료해 버벅임을 줄입니다.')}
        >
          🧹 메모리 정리
        </button>
        <button
          className={`${btn} bg-rose-500/90 text-white hover:bg-rose-400`}
          disabled={off}
          onClick={reboot}
          {...tip('재부팅: 대상 기기를 재부팅합니다. (재부팅 후 약 40~50초 뒤 자동 재접속)')}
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
          {...tip('전체 화면 미리보기: 선택/전체 기기의 화면을 초당 15회(15fps, 160×90 초저화질)로 카드에 미리보기로 띄웁니다.')}
        >
          {gridMirror ? '📺 미리보기 켜짐 (15fps)' : '📺 전체 화면 미리보기'}
        </button>
      </div>

      {/* 호버링 상세 설명 상태 바 + 태블릿용 전체 도움말 토글 */}
      <div className="mt-3 flex flex-col gap-2 rounded-lg bg-slate-950/70 px-3 py-2 text-xs text-slate-300 ring-1 ring-slate-800">
        <div className="flex items-center gap-2">
          <span className="text-sky-400">ⓘ</span>
          <span className="flex-1">{hint}</span>
          <button
            type="button"
            onClick={() => setShowAllHints((v) => !v)}
            className="shrink-0 rounded px-2 py-0.5 text-[11px] font-medium text-slate-300 ring-1 ring-slate-700 hover:bg-slate-800"
          >
            {showAllHints ? '도움말 접기' : '? 전체 도움말'}
          </button>
        </div>
        {showAllHints && (
          <ul className="grid gap-1 border-t border-slate-800 pt-2 text-[11px] text-slate-400 sm:grid-cols-2">
            <li>• <strong>앱 실행/종료</strong>: 선택한 앱을 띄우거나 종료합니다 (씬 번호 지정 가능).</li>
            <li>• <strong>앱 고정 켜기/끄기</strong>: 교육생이 홈 버튼으로 나가지 못하게 잠그거나 풉니다.</li>
            <li>• <strong>깨우기/재부팅</strong>: 슬립 화면을 켜거나 기기를 재시작합니다.</li>
            <li>• <strong>전체 화면 미리보기 / 화면 보기</strong>: 카드(15fps) 또는 큰 창(60fps)으로 시점을 확인합니다.</li>
          </ul>
        )}
      </div>
    </section>
  );
}
