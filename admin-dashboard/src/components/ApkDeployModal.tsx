import { useRef, useState } from 'react';
import type { DeviceSnapshot } from '@protocol';

export interface ApkDeviceInstallResult {
  serial: string;
  alias: string;
  transport: 'USB' | 'WIFI_ADB' | 'NONE';
  targetId: string;
  success: boolean;
  message: string;
  durationMs: number;
}

export interface BatchApkInstallSummary {
  ok: boolean;
  total: number;
  succeeded: number;
  failed: number;
  results: ApkDeviceInstallResult[];
  message: string;
}

interface Props {
  apiUrl: string;
  connected: boolean;
  devices: DeviceSnapshot[];
  selected: Set<string>;
  usbReadyCount: number;
  latestAgentVersion?: string;
  onInstalled: () => void;
  onClose: () => void;
}

export default function ApkDeployModal({
  apiUrl,
  connected,
  devices,
  selected,
  usbReadyCount,
  latestAgentVersion,
  onInstalled,
  onClose,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [scope, setScope] = useState<'selected' | 'all'>(() => (selected.size > 0 ? 'selected' : 'all'));
  const [file, setFile] = useState<File | null>(null);
  const [localPath, setLocalPath] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [reinstall, setReinstall] = useState(true);
  const [wifiConcurrency, setWifiConcurrency] = useState<2 | 3 | 5>(3);
  const [installing, setInstalling] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [summary, setSummary] = useState<BatchApkInstallSummary | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const outdatedDevices = latestAgentVersion
    ? devices.filter((d) => d.agentConnected && d.agentVersion !== latestAgentVersion)
    : [];

  const targetSerials = scope === 'selected' && selected.size > 0 ? [...selected] : undefined;

  const pickFile = (picked: File | undefined | null) => {
    if (!picked) return;
    setFile(picked);
    setErrMsg(null);
  };

  const runUploadInstall = () => {
    if (!file) return;
    setInstalling(true);
    setUploadPct(0);
    setSummary(null);
    setErrMsg(null);

    const qs = new URLSearchParams({
      filename: file.name,
      reinstall: reinstall ? '1' : '0',
      wifiConcurrency: String(wifiConcurrency),
    });
    if (targetSerials && targetSerials.length > 0) {
      qs.set('targets', targetSerials.join(','));
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${apiUrl}/api/apk/install?${qs.toString()}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        setUploadPct(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      setInstalling(false);
      setUploadPct(null);
      try {
        const parsed = JSON.parse(xhr.responseText) as BatchApkInstallSummary;
        if (parsed && Array.isArray(parsed.results)) {
          setSummary(parsed);
          if (parsed.succeeded > 0) onInstalled();
        } else {
          setErrMsg((parsed as { message?: string })?.message ?? `설치 요청 실패 (HTTP ${xhr.status})`);
        }
      } catch {
        setErrMsg(`서버 응답 파싱 실패 (HTTP ${xhr.status})`);
      }
    };

    xhr.onerror = () => {
      setInstalling(false);
      setUploadPct(null);
      setErrMsg('네트워크 오류로 APK 전송에 실패했습니다.');
    };

    xhr.send(file);
  };

  const runPathInstall = async () => {
    const clean = localPath.trim();
    if (!clean) return;
    setInstalling(true);
    setUploadPct(null);
    setSummary(null);
    setErrMsg(null);
    try {
      const res = await fetch(`${apiUrl}/api/apk/install-path`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          apkPath: clean,
          targets: targetSerials,
          reinstallOnConflict: reinstall,
          wifiConcurrency,
        }),
      });
      const data = (await res.json()) as BatchApkInstallSummary;
      if (Array.isArray(data.results)) {
        setSummary(data);
        if (data.succeeded > 0) onInstalled();
      } else {
        setErrMsg(data.message ?? '로컬 경로 APK 설치 실패');
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const runAgentBatchUpdate = async (onlyOutdated = false) => {
    setInstalling(true);
    setUploadPct(null);
    setSummary(null);
    setErrMsg(null);
    const targets = onlyOutdated
      ? outdatedDevices.map((d) => d.serial)
      : targetSerials;
    try {
      const res = await fetch(`${apiUrl}/api/apk/install-agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targets }),
      });
      const data = (await res.json()) as BatchApkInstallSummary;
      if (Array.isArray(data.results)) {
        setSummary(data);
        if (data.succeeded > 0) onInstalled();
      } else {
        setErrMsg(data.message ?? 'Agent 일괄 업데이트 실패');
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!installing) onClose();
      }}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-2xl flex-col gap-4 overflow-y-auto rounded-2xl bg-slate-900 p-6 shadow-xl ring-1 ring-slate-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-50">📦 APK 일괄 설치 (USB + 무선 ADB)</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              USB로 꽂힌 기기는 고속 USB로, 나머지 기기는 무선 ADB(IP:5555)로 자동 분배하여 한 번에 설치합니다.
            </p>
          </div>
          <button
            type="button"
            disabled={installing}
            onClick={onClose}
            className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
          >
            ✕ 닫기
          </button>
        </div>

        {/* 설치 대상 범위 선택 */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-950 px-3.5 py-2.5 text-xs ring-1 ring-slate-800">
          <span className="font-semibold text-slate-200">설치 대상 범위</span>
          <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
            <button
              type="button"
              disabled={installing}
              onClick={() => setScope('all')}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                scope === 'all' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              전체 기기 ({devices.length}대{usbReadyCount > 0 ? ` · USB ${usbReadyCount}대` : ''})
            </button>
            <button
              type="button"
              disabled={installing || selected.size === 0}
              onClick={() => setScope('selected')}
              className={`rounded-md px-2.5 py-1 font-medium transition disabled:opacity-40 ${
                scope === 'selected' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              선택된 기기만 ({selected.size}대)
            </button>
          </div>
        </div>

        {/* 1) 일반 콘텐츠 APK 일괄 배포 */}
        <div className="flex flex-col gap-3 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-sky-300">1. 교육 앱 / Unity APK 파일 일괄 설치</span>
            <span className="text-[11px] text-slate-400">설치 후 모든 권한(-g) 자동 허용</span>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".apk"
            className="hidden"
            onChange={(e) => pickFile(e.target.files?.[0])}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              pickFile(e.dataTransfer.files?.[0]);
            }}
            onClick={() => !installing && fileInputRef.current?.click()}
            className={`flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed px-4 py-5 text-center transition ${
              dragOver
                ? 'border-sky-400 bg-sky-500/10'
                : file
                  ? 'border-emerald-400/50 bg-emerald-500/5'
                  : 'border-slate-700 bg-slate-900/60 hover:border-slate-500'
            }`}
          >
            {file ? (
              <>
                <div className="text-sm font-semibold text-emerald-300">📄 {file.name}</div>
                <div className="text-xs text-slate-400">
                  {(file.size / (1024 * 1024)).toFixed(1)} MB · 클릭하여 다른 파일 선택
                </div>
              </>
            ) : (
              <>
                <div className="text-xs font-semibold text-slate-200">
                  여기를 클릭하거나 <span className="text-sky-300">.apk 파일</span>을 끌어다 놓으세요
                </div>
                <div className="text-[11px] text-slate-500">대용량 Unity APK도 스트리밍 방식으로 안전하게 전송됩니다</div>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5 text-slate-300">
              <input
                type="checkbox"
                checked={reinstall}
                disabled={installing}
                onChange={(e) => setReinstall(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-sky-400"
              />
              <span>서명 충돌 시 기존 앱 자동 삭제 후 재설치</span>
            </label>

            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-slate-400">무선 동시 설치:</span>
              {([2, 3, 5] as const).map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={installing}
                  onClick={() => setWifiConcurrency(n)}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium ring-1 transition ${
                    wifiConcurrency === n
                      ? 'bg-sky-500 text-slate-950 ring-sky-400'
                      : 'bg-slate-900 text-slate-400 ring-slate-700 hover:text-slate-200'
                  }`}
                >
                  {n}대씩
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            disabled={!connected || installing || !file}
            onClick={runUploadInstall}
            className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {installing && file
              ? uploadPct !== null && uploadPct < 100
                ? `⏫ 서버로 APK 전송 중… (${uploadPct}%)`
                : '⏳ 대상 기기들에 병렬 설치 중… (창을 닫지 마세요)'
              : '📦 선택한 APK 파일 일괄 설치 시작'}
          </button>

          {/* 관제 PC 로컬 경로 직접 입력 (대용량 무복사 옵션) */}
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-2.5">
            <input
              value={localPath}
              disabled={installing}
              onChange={(e) => setLocalPath(e.target.value)}
              placeholder="또는 관제 서버 PC 로컬 경로 직접 입력 (예: D:\Builds\VRTraining.apk)"
              spellCheck={false}
              className="min-w-[14rem] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-400"
            />
            <button
              type="button"
              disabled={!connected || installing || !localPath.trim()}
              onClick={() => void runPathInstall()}
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
            >
              경로로 바로 설치
            </button>
          </div>
        </div>

        {/* 2) Quest Agent 일괄 업데이트 (무선 ADB + USB) */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
          <div>
            <div className="text-xs font-semibold text-emerald-300">
              2. Quest Agent 원격 일괄 업데이트 {latestAgentVersion ? `(최신 v${latestAgentVersion})` : ''}
            </div>
            <p className="mt-0.5 text-[11px] text-slate-400">
              USB 케이블 없이도 무선 ADB가 활성화된 모든 기기의 Agent APK와 권한을 한 번에 최신화합니다.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {outdatedDevices.length > 0 && (
              <button
                type="button"
                disabled={!connected || installing}
                onClick={() => void runAgentBatchUpdate(true)}
                className="rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-40"
              >
                🔄 구버전 {outdatedDevices.length}대만 업데이트
              </button>
            )}
            <button
              type="button"
              disabled={!connected || installing}
              onClick={() => void runAgentBatchUpdate(false)}
              className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
            >
              🔄 대상 전체 Agent 재설치
            </button>
          </div>
        </div>

        {installing && (
          <div className="rounded-lg bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-300 ring-1 ring-sky-400/30">
            ⏳ 기기별로 APK 전송 및 패키지 설치(`adb install -r -g`)를 수행 중입니다. 무선 환경과 APK 용량에 따라 수십 초~수 분이 소요될 수 있습니다…
          </div>
        )}

        {errMsg && (
          <div className="rounded-lg bg-rose-500/15 px-3.5 py-2.5 text-xs text-rose-300 ring-1 ring-rose-400/35">
            ⚠ {errMsg}
          </div>
        )}

        {summary && (
          <div className="flex flex-col gap-2 rounded-xl bg-slate-950 p-3.5 ring-1 ring-slate-800">
            <div className="flex items-center gap-2 text-xs">
              <span className="font-semibold text-slate-100">{summary.message}</span>
              <span className="ml-auto text-emerald-300">성공 {summary.succeeded}</span>
              <span className={summary.failed > 0 ? 'text-rose-400' : 'text-slate-500'}>실패 {summary.failed}</span>
            </div>
            <ul className="max-h-56 divide-y divide-slate-800 overflow-y-auto text-xs">
              {summary.results.map((r) => (
                <li key={r.serial} className="flex flex-wrap items-center gap-2 py-1.5">
                  <span className={r.success ? 'text-emerald-400' : 'text-rose-400'}>
                    {r.success ? '✓' : '✗'}
                  </span>
                  <span className="w-24 shrink-0 truncate font-semibold text-slate-100">{r.alias}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset ${
                      r.transport === 'USB'
                        ? 'bg-sky-400/15 text-sky-300 ring-sky-400/30'
                        : r.transport === 'WIFI_ADB'
                          ? 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/30'
                          : 'bg-slate-400/10 text-slate-400 ring-slate-400/20'
                    }`}
                  >
                    {r.transport === 'USB' ? 'USB' : r.transport === 'WIFI_ADB' ? '무선 ADB' : '미연결'}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-slate-300" title={r.message}>
                    {r.message}
                  </span>
                  <span className="tabular-nums text-[11px] text-slate-500">
                    {(r.durationMs / 1000).toFixed(1)}s
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
