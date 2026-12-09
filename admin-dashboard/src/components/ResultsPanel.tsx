import { useEffect, useState } from 'react';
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
  const [expanded, setExpanded] = useState(false);
  const [failedOnly, setFailedOnly] = useState(false);
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    setExpanded(false);
    setFailedOnly(false);
  }, [run?.at, error]);

  const failed = run ? run.results.filter((r) => !r.success) : [];
  const okCount = run ? run.results.length - failed.length : 0;
  const adbCount = run ? run.results.filter((r) => r.route === 'ADB').length : 0;

  useEffect(() => {
    if (!run || error || failed.length > 0 || expanded || hovered) return;
    const t = window.setTimeout(onDismiss, 7000);
    return () => window.clearTimeout(t);
  }, [run, error, failed.length, expanded, hovered, onDismiss]);

  if (!run && !error) return null;

  const allRows = run ? [...failed, ...run.results.filter((r) => r.success)] : [];
  const rows = failedOnly && failed.length > 0 ? failed : allRows;
  const hasFailure = Boolean(error) || failed.length > 0;

  return (
    <aside
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="fixed right-3 bottom-3 z-40 flex flex-col items-end gap-1.5"
      aria-live="polite"
    >
      {/* 위로 펼쳐지는 상세 결과 팝오버 */}
      {expanded && (
        <div className="flex w-[min(92vw,30rem)] flex-col gap-2 rounded-xl bg-slate-900/95 p-3 shadow-2xl ring-1 ring-slate-700 backdrop-blur-md">
          <div className="flex items-center gap-2 border-b border-slate-800 pb-2 text-xs">
            <span className="font-medium text-slate-100">
              {run ? `${ACTION_LABEL[run.action] ?? run.action} 상세 (${run.results.length}대)` : '오류 상세'}
            </span>
            {run && failed.length > 0 && (
              <button
                type="button"
                onClick={() => setFailedOnly((v) => !v)}
                className={`ml-auto rounded px-2 py-0.5 text-[11px] font-medium ring-1 transition ${
                  failedOnly
                    ? 'bg-rose-500/20 text-rose-200 ring-rose-400/40'
                    : 'bg-slate-800 text-slate-300 ring-slate-700 hover:text-slate-100'
                }`}
              >
                {failedOnly ? `전체 보기 (${allRows.length})` : `실패만 (${failed.length})`}
              </button>
            )}
          </div>

          {error && (
            <div className="max-h-32 overflow-y-auto rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-200 ring-1 ring-rose-400/30">
              {error}
            </div>
          )}

          {rows.length > 0 && (
            <ul className="max-h-[40vh] divide-y divide-slate-800/80 overflow-y-auto text-xs">
              {rows.map((r) => (
                <li key={r.serial} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1">
                  <span className={`w-3.5 text-center ${r.success ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {r.success ? '✓' : '✗'}
                  </span>
                  <span className="w-20 shrink-0 truncate font-medium text-slate-100">{r.alias}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset ${ROUTE_STYLE[r.route]}`}
                  >
                    {ROUTE_LABEL[r.route]}
                  </span>
                  {r.agentOutcome && r.agentOutcome !== 'SUCCESS' && (
                    <span className="text-[10px] text-amber-300">Agent {r.agentOutcome}</span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-slate-300" title={r.message}>
                    {r.message}
                  </span>
                  <span className="text-[11px] tabular-nums text-slate-500">{(r.durationMs / 1000).toFixed(1)}s</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 기본 상태: 우측 하단 1줄 컴팩트 필 */}
      <div
        className={`flex h-9 max-w-[min(92vw,28rem)] items-center gap-2 rounded-full px-3 text-xs shadow-lg ring-1 backdrop-blur-md ${
          hasFailure
            ? 'bg-slate-900/95 text-slate-100 ring-rose-400/50'
            : 'bg-slate-900/90 text-slate-100 ring-slate-700/80'
        }`}
      >
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${hasFailure ? 'bg-rose-400' : 'bg-emerald-400'}`}
          aria-hidden
        />

        {error && !run ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="min-w-0 flex-1 truncate text-left text-rose-200 hover:text-rose-100"
            title={error}
          >
            오류: {error}
          </button>
        ) : run ? (
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium text-slate-100">{ACTION_LABEL[run.action] ?? run.action}</span>
            <span className="shrink-0 tabular-nums text-emerald-300">성공 {okCount}</span>
            {failed.length > 0 && (
              <span className="shrink-0 tabular-nums text-rose-300">실패 {failed.length}</span>
            )}
            {adbCount > 0 && <span className="shrink-0 tabular-nums text-amber-300">ADB {adbCount}</span>}
          </div>
        ) : null}

        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="ml-1 shrink-0 rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
        >
          {expanded ? '접기 ▴' : '상세 ▾'}
        </button>

        <button
          type="button"
          onClick={onDismiss}
          className="shrink-0 rounded-md px-1 text-slate-400 hover:text-slate-100"
          aria-label="결과 닫기"
          title="닫기"
        >
          ✕
        </button>
      </div>
    </aside>
  );
}
