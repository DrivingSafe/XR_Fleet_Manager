import { useCallback, useEffect, useMemo, useState } from 'react';

interface DiagnosticsIssue {
  serial: string;
  alias: string;
  severity: 'error' | 'warn';
  reason: string;
}

interface DiagnosticsReport {
  ok: boolean;
  serverVersion: string;
  serverCommit?: string;
  latestAgentVersion: string;
  uptimeSec: number;
  ports: { ws: number; http: number; web: number; discovery: number };
  lanIps: Array<{ ip: string; isHotspot: boolean }>;
  tools: { adb: boolean; scrcpy: boolean; ffmpeg: boolean };
  summary: {
    total: number;
    online: number;
    offline: number;
    sleeping: number;
    outdatedAgent: number;
    wirelessAdbConnected: number;
    usbConnected: number;
  };
  issues: DiagnosticsIssue[];
  recentLogs: Array<{ ts: string; line: string }>;
}

interface HealResult {
  ok: boolean;
  total: number;
  policySynced: number;
  guardDeployed: number;
  failed: number;
  message: string;
}

interface Props {
  apiUrl: string;
  onHealed: () => void;
  onClose: () => void;
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}시간 ${m}분`;
  if (m > 0) return `${m}분 ${s}초`;
  return `${s}초`;
}

export default function DiagnosticsModal({ apiUrl, onHealed, onClose }: Props) {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [logQuery, setLogQuery] = useState('');
  const [healing, setHealing] = useState(false);
  const [restartingAdb, setRestartingAdb] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const fetchReport = useCallback(async () => {
    try {
      const res = await fetch(`${apiUrl}/api/diagnostics`);
      if (!res.ok) return;
      const data = (await res.json()) as DiagnosticsReport;
      setReport(data);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [apiUrl]);

  useEffect(() => {
    void fetchReport();
  }, [fetchReport]);

  useEffect(() => {
    if (!autoRefresh) return;
    const t = window.setInterval(() => void fetchReport(), 3_000);
    return () => window.clearInterval(t);
  }, [autoRefresh, fetchReport]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !healing && !restartingAdb) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [healing, restartingAdb, onClose]);

  const handleHealAll = async () => {
    setHealing(true);
    setActionMsg(null);
    try {
      const res = await fetch(`${apiUrl}/api/diagnostics/heal-all`, { method: 'POST' });
      const data = (await res.json()) as HealResult;
      setActionMsg(data.message || '점검 완료');
      onHealed();
      await fetchReport();
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setHealing(false);
    }
  };

  const handleRestartAdb = async () => {
    setRestartingAdb(true);
    setActionMsg(null);
    try {
      await fetch(`${apiUrl}/api/adb/restart`, { method: 'POST' });
      setActionMsg('PC ADB 서버를 재시작하고 무선·USB 기기를 다시 스캔했습니다.');
      onHealed();
      await fetchReport();
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setRestartingAdb(false);
    }
  };

  const handleCopyReport = async () => {
    if (!report) return;
    const lines: string[] = [
      `XR Fleet 관제 진단 리포트 (v${report.serverVersion}${report.serverCommit ? ` ${report.serverCommit}` : ''}, Agent v${report.latestAgentVersion})`,
      `가동시간: ${formatUptime(report.uptimeSec)} · 기기: 온라인 ${report.summary.online}/${report.summary.total} (무선ADB ${report.summary.wirelessAdbConnected}, USB ${report.summary.usbConnected}, 구버전 ${report.summary.outdatedAgent})`,
      `PC IP: ${report.lanIps.map((c) => `${c.ip}${c.isHotspot ? '(핫스팟)' : ''}`).join(', ') || '없음'}`,
      `도구: adb=${report.tools.adb}, ffmpeg=${report.tools.ffmpeg}, scrcpy=${report.tools.scrcpy}`,
      '',
      `[이상 감지 (${report.issues.length}건)]`,
      ...(report.issues.length > 0
        ? report.issues.map((i) => `- [${i.severity.toUpperCase()}] ${i.alias} (${i.serial}): ${i.reason}`)
        : ['- 이상 없음']),
      '',
      '[최근 서버 로그]',
      ...report.recentLogs.slice(0, 40).map((l) => `${l.ts} ${l.line}`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* ignore */
    }
  };

  const filteredLogs = useMemo(() => {
    if (!report) return [];
    const q = logQuery.trim().toLowerCase();
    if (!q) return report.recentLogs;
    return report.recentLogs.filter((l) => l.line.toLowerCase().includes(q) || l.ts.includes(q));
  }, [report, logQuery]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-3 backdrop-blur-sm sm:p-4"
      onClick={() => {
        if (!healing && !restartingAdb) onClose();
      }}
    >
      <div
        className="flex max-h-[92vh] w-[95vw] max-w-4xl flex-col gap-3.5 overflow-y-auto rounded-2xl bg-slate-900 p-5 shadow-2xl ring-1 ring-slate-700"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 헤더 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div>
            <h2 className="text-base font-semibold text-slate-50">🩺 시스템 진단 · 실시간 로그 · 일괄 복구</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              네트워크/ADB 상태, 문제 기기 원인, 서버 실시간 로그를 한 곳에서 확인하고 원클릭으로 복구합니다.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-950 px-2.5 py-1 text-xs text-slate-300 ring-1 ring-slate-800">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="accent-sky-400"
              />
              3초 자동 갱신
            </label>
            <button
              type="button"
              onClick={() => void fetchReport()}
              className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
            >
              ↻ 새로고침
            </button>
            <button
              type="button"
              disabled={healing || restartingAdb}
              onClick={onClose}
              className="rounded-lg bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
            >
              ✕ 닫기
            </button>
          </div>
        </div>

        {/* 요약 & 원클릭 복구 */}
        {loading && !report ? (
          <div className="py-10 text-center text-xs text-slate-400">진단 정보 불러오는 중…</div>
        ) : (
          report && (
            <>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-xl bg-slate-950 p-3.5 text-xs ring-1 ring-slate-800">
                  <div className="mb-2 font-semibold text-slate-200">PC 관제 환경</div>
                  <div className="space-y-1 text-slate-300">
                    <div>
                      버전: <span className="font-mono text-emerald-300">v{report.serverVersion}</span>
                      {report.serverCommit ? ` (${report.serverCommit})` : ''} · Agent 최신{' '}
                      <span className="font-mono text-sky-300">v{report.latestAgentVersion}</span> · 가동{' '}
                      {formatUptime(report.uptimeSec)}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>PC IP:</span>
                      {report.lanIps.length > 0 ? (
                        report.lanIps.map((c) => (
                          <span
                            key={c.ip}
                            className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] text-sky-300 ring-1 ring-slate-800"
                          >
                            {c.ip}
                            {c.isHotspot ? ' (핫스팟)' : ''}
                          </span>
                        ))
                      ) : (
                        <span className="text-rose-400">유효 IP 없음</span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <span>포트: {report.ports.ws}/ws · {report.ports.http}/api · {report.ports.discovery}/udp</span>
                      <span className={report.tools.adb ? 'text-emerald-300' : 'text-rose-400'}>
                        ADB {report.tools.adb ? '✓' : '✗'}
                      </span>
                      <span className={report.tools.ffmpeg ? 'text-emerald-300' : 'text-amber-300'}>
                        ffmpeg {report.tools.ffmpeg ? '✓' : '✗'}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col justify-between gap-2 rounded-xl bg-slate-950 p-3.5 text-xs ring-1 ring-slate-800">
                  <div className="font-semibold text-slate-200">원클릭 현장 복구</div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={healing || report.summary.online === 0}
                      onClick={() => void handleHealAll()}
                      className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                    >
                      {healing ? '점검·적용 중…' : '🔧 전체 Wi-Fi 가드 · 팝업 · ADB 점검'}
                    </button>
                    <button
                      type="button"
                      disabled={restartingAdb}
                      onClick={() => void handleRestartAdb()}
                      className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-amber-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
                    >
                      {restartingAdb ? '재시작 중…' : '🔄 ADB 서버 재시작'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyReport()}
                      className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
                    >
                      {copied ? '복사됨 ✓' : '📋 리포트 복사'}
                    </button>
                  </div>
                  {actionMsg && (
                    <div className="rounded bg-sky-500/15 px-2.5 py-1.5 text-[11px] text-sky-200 ring-1 ring-sky-400/30">
                      {actionMsg}
                    </div>
                  )}
                </div>
              </div>

              {/* 이상 기기 목록 */}
              <div className="rounded-xl bg-slate-950 p-3.5 text-xs ring-1 ring-slate-800">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-semibold text-slate-200">
                    자동 진단 이상 기기 ({report.issues.length}건)
                  </span>
                  <span className="text-[11px] text-slate-400">
                    온라인 {report.summary.online}/{report.summary.total} · 무선ADB {report.summary.wirelessAdbConnected} · USB {report.summary.usbConnected}
                  </span>
                </div>
                {report.issues.length === 0 ? (
                  <div className="rounded-lg bg-emerald-500/10 px-3 py-2 text-emerald-300 ring-1 ring-emerald-400/25">
                    ✓ 현재 감지된 이상 기기가 없습니다.
                  </div>
                ) : (
                  <ul className="max-h-36 divide-y divide-slate-800/80 overflow-y-auto">
                    {report.issues.map((issue, idx) => (
                      <li key={`${issue.serial}-${idx}`} className="flex items-center gap-2 py-1.5 text-[11.5px]">
                        <span
                          className={`rounded px-1.5 py-px text-[10px] font-semibold ${
                            issue.severity === 'error'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-amber-400/20 text-amber-300'
                          }`}
                        >
                          {issue.severity === 'error' ? '오류' : '주의'}
                        </span>
                        <span className="w-28 shrink-0 truncate font-medium text-slate-100">{issue.alias}</span>
                        <span className="text-slate-300">{issue.reason}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* 실시간 서버 로그 */}
              <div className="flex flex-col gap-2 rounded-xl bg-slate-950 p-3.5 text-xs ring-1 ring-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    실시간 관제 서버 로그 ({filteredLogs.length}/{report.recentLogs.length})
                  </span>
                  <input
                    value={logQuery}
                    onChange={(e) => setLogQuery(e.target.value)}
                    placeholder="로그 검색 (예: wifi, mirror, adb, error)…"
                    className="w-64 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100 outline-none focus:border-sky-400"
                  />
                </div>
                <div className="max-h-60 overflow-y-auto rounded-lg bg-slate-900/90 p-2 font-mono text-[11px] leading-relaxed ring-1 ring-slate-800">
                  {filteredLogs.length === 0 ? (
                    <div className="py-4 text-center text-slate-500">일치하는 로그가 없습니다.</div>
                  ) : (
                    filteredLogs.map((l, i) => {
                      const cls = /error|fail|fatal|reject/i.test(l.line)
                        ? 'text-rose-300'
                        : /warn|retry|stalled|timeout/i.test(l.line)
                          ? 'text-amber-300'
                          : 'text-slate-300';
                      return (
                        <div key={`${l.ts}-${i}`} className={`break-all ${cls}`}>
                          <span className="mr-2 text-slate-500">{l.ts}</span>
                          {l.line}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </>
          )
        )}
      </div>
    </div>
  );
}
