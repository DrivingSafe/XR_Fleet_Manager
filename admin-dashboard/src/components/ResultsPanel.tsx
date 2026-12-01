import type { ExecutionRoute } from '@protocol';
import type { CommandRun } from '../hooks/useQuestSocket';

const ACTION_LABEL: Record<string, string> = {
  LAUNCH_APP: '앱 실행',
  OPEN_URL: 'WebXR / 웹 열기',
  STOP_APP: '앱 종료',
  SET_KIOSK: '앱 고정',
  SET_MIRROR: '화면 미리보기',
  SET_ALIAS: '이름 변경',
  SET_VOLUME: '음량 조절',
  SET_BRIGHTNESS: '화면 밝기 조절',
  LIST_APPS: '앱 목록 조회',
  CLEAR_MEMORY: '메모리 정리',
  WAKE_UP: '화면 깨우기',
  SLEEP: '화면 재우기',
  SET_KEEP_AWAKE: '슬립 방지 설정',
  SET_GUARDIAN: '바운더리 설정',
  SET_ATTENTION: '교육생 집중 안내',
  CLOSE_POPUPS: '팝업/메뉴 닫기',
  REBOOT_DEVICE: '재부팅',
  SHUTDOWN_DEVICE: '기기 전원 종료',
};

const ROUTE_LABEL: Record<ExecutionRoute, string> = {
  AGENT: '에이전트',
  ADB: '무선 ADB',
  NONE: '실패',
};

const ROUTE_STYLE: Record<ExecutionRoute, string> = {
  AGENT: 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/30',
  ADB: 'bg-amber-400/15 text-amber-300 ring-amber-400/30',
  NONE: 'bg-slate-400/10 text-slate-400 ring-slate-400/20',
};

interface Props {
  run: CommandRun | null;
  error: string | null;
  onDismiss: () => void;
}

export default function ResultsPanel({ run, error, onDismiss }: Props) {
  if (!run && !error) return null;

  const failed = run ? run.results.filter((r) => !r.success) : [];
  const okCount = run ? run.results.length - failed.length : 0;
  const rows = run ? [...failed, ...run.results.filter((r) => r.success)] : [];

  return (
    <section className="rounded-xl bg-slate-900/80 p-4 ring-1 ring-slate-700/60">
      <div className="mb-3 flex items-center gap-3 text-sm">
        <span className="font-semibold text-slate-100">
          {run ? `${ACTION_LABEL[run.action] ?? run.action} 결과` : '오류'}
        </span>
        {run && (
          <>
            <span className="text-emerald-300">성공 {okCount}</span>
            <span className={failed.length ? 'text-rose-400' : 'text-slate-500'}>실패 {failed.length}</span>
            <span className="text-xs text-slate-500">
              ADB 폴백 {run.results.filter((r) => r.route === 'ADB').length}대
            </span>
          </>
        )}
        <button onClick={onDismiss} className="ml-auto text-xs text-slate-500 hover:text-slate-300">
          닫기 ✕
        </button>
      </div>

      {error && <div className="rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-300">{error}</div>}

      {rows.length > 0 && (
        <ul className="max-h-64 divide-y divide-slate-800 overflow-auto text-sm">
          {rows.map((r) => (
            <li key={`${r.serial}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
              <span className={`w-4 text-center ${r.success ? 'text-emerald-400' : 'text-rose-400'}`}>
                {r.success ? '✓' : '✗'}
              </span>
              <span className="w-24 shrink-0 font-medium text-slate-100">{r.alias}</span>
              <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${ROUTE_STYLE[r.route]}`}>
                {ROUTE_LABEL[r.route]}
              </span>
              {r.agentOutcome && r.agentOutcome !== 'SUCCESS' && (
                <span className="text-[11px] text-amber-300">Agent {r.agentOutcome}</span>
              )}
              <span className="min-w-0 flex-1 truncate text-slate-400" title={r.message}>
                {r.message}
              </span>
              <span className="text-xs tabular-nums text-slate-500">{(r.durationMs / 1000).toFixed(1)}s</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
