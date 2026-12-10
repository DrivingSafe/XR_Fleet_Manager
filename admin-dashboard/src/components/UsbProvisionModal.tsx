import { useEffect, useRef, useState } from 'react';
import type { DeviceSnapshot, ProvisionProgressEvent, ProvisionProgressPhase } from '@protocol';
import type { AdbUsbDevice } from '../hooks/useAdbStatus';
import type { HostWifiInfo, ProvisionResult } from '../hooks/useQuestSocket';
import type { WifiPresetItem } from './EnvPresetModal';

export interface BatchProvisionProgress {
  current: number;
  total: number;
  currentSerial: string;
  completed: Array<{ serial: string; ok: boolean; label: string }>;
}

const STEP_META: Array<{ phase: ProvisionProgressPhase; label: string }> = [
  { phase: 'check', label: 'USB확인' },
  { phase: 'wifi', label: 'Wi-Fi' },
  { phase: 'info', label: '네트워크' },
  { phase: 'install', label: 'APK설치' },
  { phase: 'permissions', label: '권한' },
  { phase: 'provision', label: '서버주입' },
  { phase: 'verify', label: '접속확인' },
];

interface Props {
  connected: boolean;
  usbDevices: AdbUsbDevice[];
  deviceMap: Map<string, DeviceSnapshot>;
  latestAgentVersion: string;
  provisionSerial: string;
  onSelectSerial: (serial: string) => void;
  newAlias: string;
  onChangeAlias: (alias: string) => void;
  provisioning: boolean;
  provisionRes: ProvisionResult | null;
  provisionProgress: ProvisionProgressEvent | null;
  provisionStartedAt: number | null;
  batchProgress: BatchProvisionProgress | null;
  syncWifiEnabled: boolean;
  onToggleSyncWifi: (enabled: boolean) => void;
  lockWifi: boolean;
  onToggleLockWifi: (enabled: boolean) => void;
  wifiSsid: string;
  onChangeWifiSsid: (ssid: string) => void;
  wifiPassword: string;
  onChangeWifiPassword: (pw: string) => void;
  wifiSecurity: 'open' | 'wpa2' | 'wpa3';
  onChangeWifiSecurity: (sec: 'open' | 'wpa2' | 'wpa3') => void;
  showWifiPw: boolean;
  onToggleShowWifiPw: () => void;
  hostWifiInfo: HostWifiInfo | null;
  loadingHostWifi: boolean;
  savedWifiPresets: WifiPresetItem[];
  onSelectWifiPreset: (preset: WifiPresetItem) => void;
  onRefreshUsb: () => void;
  onRestartAdb?: () => void;
  restartingAdb?: boolean;
  onLoadHostWifi: () => void;
  onSyncWifiOnly: () => void;
  onProvisionOne: (targetSerial?: string) => void;
  onProvisionAll: () => void;
  onClose: () => void;
}

export default function UsbProvisionModal({
  connected,
  usbDevices,
  deviceMap,
  latestAgentVersion,
  provisionSerial,
  onSelectSerial,
  newAlias,
  onChangeAlias,
  provisioning,
  provisionRes,
  provisionProgress,
  provisionStartedAt,
  batchProgress,
  syncWifiEnabled,
  onToggleSyncWifi,
  lockWifi,
  onToggleLockWifi,
  wifiSsid,
  onChangeWifiSsid,
  wifiPassword,
  onChangeWifiPassword,
  wifiSecurity,
  onChangeWifiSecurity,
  showWifiPw,
  onToggleShowWifiPw,
  hostWifiInfo,
  loadingHostWifi,
  savedWifiPresets,
  onSelectWifiPreset,
  onRefreshUsb,
  onRestartAdb,
  restartingAdb = false,
  onLoadHostWifi,
  onSyncWifiOnly,
  onProvisionOne,
  onProvisionAll,
  onClose,
}: Props) {
  const aliasInputRef = useRef<HTMLInputElement | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [hideCompleted, setHideCompleted] = useState(false);

  useEffect(() => {
    if (!provisioning || !provisionStartedAt) {
      setElapsedSec(0);
      return;
    }
    const update = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - provisionStartedAt) / 1000)));
    update();
    const t = window.setInterval(update, 500);
    return () => window.clearInterval(t);
  }, [provisioning, provisionStartedAt]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !provisioning) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [provisioning, onClose]);

  const isDeviceCompleted = (u: AdbUsbDevice) => {
    if (u.state !== 'device') return false;
    const ex = deviceMap.get(u.serial);
    return Boolean(ex && ex.agentConnected && (latestAgentVersion === '' || ex.agentVersion === latestAgentVersion));
  };
  const readyUsbDevices = usbDevices.filter((u) => u.state === 'device');
  const unauthUsbDevices = usbDevices.filter((u) => u.state !== 'device');
  const actionableUsbDevices = readyUsbDevices.filter((u) => !isDeviceCompleted(u));
  const completedUsbCount = readyUsbDevices.length - actionableUsbDevices.length;
  const displayedUsbDevices = hideCompleted ? usbDevices.filter((u) => !isDeviceCompleted(u)) : usbDevices;

  const selectedUsb = readyUsbDevices.find((u) => u.serial === provisionSerial) ?? readyUsbDevices[0];
  const selectedExisting = selectedUsb ? deviceMap.get(selectedUsb.serial) : undefined;
  const trimmedSsid = wifiSsid.trim();
  const wifiWillSync = syncWifiEnabled && trimmedSsid.length > 0;

  const batchCount = actionableUsbDevices.length > 1 ? actionableUsbDevices.length : readyUsbDevices.length;
  const nextActionable = actionableUsbDevices.find((u) => u.serial !== (selectedUsb?.serial ?? provisionSerial));
  const activeRunSerial = provisioning
    ? batchProgress?.currentSerial || provisionProgress?.serial || selectedUsb?.serial
    : undefined;
  const batchCompletedMap = new Map((batchProgress?.completed ?? []).map((item) => [item.serial, item]));

  const includeWifiStep =
    provisionProgress?.totalSteps === 7 ||
    provisionProgress?.phase === 'wifi' ||
    (syncWifiEnabled && trimmedSsid.length > 0);
  const visibleSteps = includeWifiStep ? STEP_META : STEP_META.filter((s) => s.phase !== 'wifi');
  const currentPhaseIdx = provisionProgress
    ? visibleSteps.findIndex((s) => s.phase === provisionProgress.phase)
    : -1;
  const progressPct = Math.max(4, Math.min(100, provisionProgress?.percent ?? 6));
  const batchOkCount = (batchProgress?.completed ?? []).filter((c) => c.ok).length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-3 backdrop-blur-sm sm:p-4"
      onClick={() => {
        if (!provisioning) onClose();
      }}
    >
      <div
        className="flex max-h-[92vh] w-[95vw] max-w-5xl flex-col gap-3.5 overflow-y-auto rounded-2xl bg-slate-900 p-4 shadow-2xl ring-1 ring-slate-700 sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 상단 헤더 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div>
            <h2 className="text-base font-medium text-slate-50">USB로 기기 등록 · Wi-Fi 동기화</h2>
            <p className="mt-0.5 text-[13px] font-normal text-slate-300">
              좌측에서 연결된 USB 기기를 확인·선택하고, 우측에서 Wi-Fi 동시 변경 여부와 이름을 지정해 바로 등록하세요.
            </p>
          </div>
          <button
            type="button"
            disabled={provisioning}
            onClick={onClose}
            className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
          >
            ✕ 닫기
          </button>
        </div>

        {/* 본문 2열 그리드: 좌측 전체 USB 기기 리스트 / 우측 Wi-Fi + 원클릭 등록 */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* 좌측: 연결된 USB 인식 기기 전체 리스트 */}
          <div className="flex flex-col gap-2.5 rounded-xl bg-slate-950 p-3.5 ring-1 ring-slate-800 lg:col-span-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2.5 w-2.5 shrink-0 rounded-full ${connected ? 'bg-emerald-400' : 'bg-rose-500'}`}
                  title={connected ? '관제 서버 정상 실행 중' : '관제 서버 연결 끊김'}
                />
                <span className="text-[13px] font-medium text-slate-100">
                  연결된 USB 인식 기기 ({usbDevices.length}대)
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {onRestartAdb && (
                  <button
                    type="button"
                    disabled={provisioning || restartingAdb}
                    onClick={onRestartAdb}
                    title="USB 인식이 안 될 때 PC ADB 서버를 재시작하고 다시 스캔합니다"
                    className="rounded-md bg-slate-800 px-2 py-1 text-xs font-medium text-amber-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
                  >
                    {restartingAdb ? 'ADB 재시작 중…' : 'ADB 재시작'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={provisioning || restartingAdb}
                  onClick={onRefreshUsb}
                  className="rounded-md bg-slate-800 px-2.5 py-1 text-xs font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
                >
                  ↻ 다시 스캔
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="rounded bg-slate-900 px-2 py-0.5 text-slate-300 ring-1 ring-slate-800">
                서버 {connected ? '정상' : '끊김'}
              </span>
              <span className="rounded bg-emerald-400/10 px-2 py-0.5 text-emerald-300 ring-1 ring-emerald-400/25">
                준비 {readyUsbDevices.length}대
              </span>
              {unauthUsbDevices.length > 0 && (
                <span className="rounded bg-amber-400/15 px-2 py-0.5 text-amber-300 ring-1 ring-amber-400/30">
                  승인대기 {unauthUsbDevices.length}대
                </span>
              )}
              {actionableUsbDevices.length > 0 && (
                <span className="rounded bg-sky-400/15 px-2 py-0.5 text-sky-300 ring-1 ring-sky-400/30">
                  등록·갱신 필요 {actionableUsbDevices.length}대
                </span>
              )}
              {completedUsbCount > 0 && (
                <>
                  <span className="rounded bg-emerald-400/15 px-2 py-0.5 text-emerald-300 ring-1 ring-emerald-400/30">
                    완료(분리가능) {completedUsbCount}대
                  </span>
                  <button
                    type="button"
                    onClick={() => setHideCompleted((v) => !v)}
                    className={`ml-auto rounded px-2 py-0.5 text-[11px] font-medium ring-1 transition ${
                      hideCompleted
                        ? 'bg-sky-500/20 text-sky-200 ring-sky-400/40'
                        : 'bg-slate-900 text-slate-300 ring-slate-700 hover:bg-slate-800'
                    }`}
                  >
                    {hideCompleted ? '전체 보기' : '미완료만 보기'}
                  </button>
                </>
              )}
            </div>

            {usbDevices.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-slate-800 px-4 py-7 text-center text-[13px] font-normal text-slate-400">
                <div>USB 케이블로 연결된 기기가 없습니다.</div>
                <div className="space-y-1 text-left text-xs text-slate-400">
                  <div>1. 충전 전용이 아닌 <strong className="text-slate-200">데이터 케이블</strong>인지 확인하세요.</div>
                  <div>2. 헤드셋을 쓰고 <strong className="text-slate-200">[USB 디버깅 허용]</strong> 팝업을 승인하세요.</div>
                  <div>3. Meta Horizon 앱에서 <strong className="text-slate-200">개발자 모드</strong>가 켜져 있어야 합니다.</div>
                </div>
                <div className="text-xs text-slate-500">
                  인식이 계속 안 되면 위 [ADB 재시작] 후 케이블을 다시 꽂아보세요.
                </div>
              </div>
            ) : displayedUsbDevices.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed border-emerald-500/35 bg-emerald-500/5 px-4 py-8 text-center text-[13px] text-emerald-200">
                <div>연결된 USB 기기 {usbDevices.length}대가 모두 등록 완료되었습니다.</div>
                <div className="text-xs text-emerald-300/80">이제 USB 케이블을 분리하셔도 무선으로 연결이 유지됩니다.</div>
                <button
                  type="button"
                  onClick={() => setHideCompleted(false)}
                  className="rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
                >
                  완료 기기 포함 전체 보기
                </button>
              </div>
            ) : (
              <ul className="flex max-h-[420px] flex-col gap-1.5 overflow-y-auto pr-0.5">
                {displayedUsbDevices.map((u) => {
                  const ex = deviceMap.get(u.serial);
                  const isReady = u.state === 'device';
                  const isSelected = isReady && selectedUsb?.serial === u.serial;
                  const isRunningThis = provisioning && activeRunSerial === u.serial;
                  const batchDone = batchCompletedMap.get(u.serial);

                  let badgeText = '연결 완료 · 분리 가능';
                  let badgeClass = 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/30';
                  let actionText = '재등록';

                  if (isRunningThis) {
                    badgeText = '진행 중…';
                    badgeClass = 'bg-sky-500/25 text-sky-200 ring-sky-400/50 animate-pulse';
                  } else if (batchDone) {
                    badgeText = batchDone.ok ? '완료 ✓' : '실패 ✗';
                    badgeClass = batchDone.ok
                      ? 'bg-emerald-400/20 text-emerald-200 ring-emerald-400/40'
                      : 'bg-rose-400/20 text-rose-200 ring-rose-400/40';
                  } else if (!isReady) {
                    badgeText = u.state === 'unauthorized' ? '디버깅 승인 대기' : u.state;
                    badgeClass = 'bg-amber-400/15 text-amber-300 ring-amber-400/30';
                  } else if (!ex) {
                    badgeText = '신규 등록';
                    badgeClass = 'bg-sky-400/15 text-sky-300 ring-sky-400/30';
                    actionText = '등록';
                  } else if (!ex.agentConnected) {
                    badgeText = '재연결 필요';
                    badgeClass = 'bg-amber-400/15 text-amber-300 ring-amber-400/30';
                    actionText = '재연결';
                  } else if (latestAgentVersion && ex.agentVersion !== latestAgentVersion) {
                    badgeText = `업데이트 → v${latestAgentVersion}`;
                    badgeClass = 'bg-sky-400/15 text-sky-300 ring-sky-400/30';
                    actionText = '업데이트';
                  }

                  return (
                    <li
                      key={u.serial}
                      onClick={() => {
                        if (isReady) onSelectSerial(u.serial);
                      }}
                      className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs ring-1 transition ${
                        isSelected
                          ? 'bg-sky-500/15 ring-sky-400'
                          : isReady
                            ? 'cursor-pointer bg-slate-900/90 ring-slate-800 hover:ring-slate-600'
                            : 'bg-slate-900/50 opacity-85 ring-amber-400/25'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              !isReady
                                ? 'animate-pulse bg-amber-400'
                                : isSelected
                                  ? 'bg-sky-400'
                                  : 'bg-emerald-400'
                            }`}
                          />
                          <span className="truncate text-[13px] font-medium text-slate-100">
                            {ex?.alias ? `${ex.alias} · ${u.model || 'XR 기기'}` : u.model || 'XR 기기'}
                          </span>
                          <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${badgeClass}`}>
                            {badgeText}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400">{u.serial}</div>
                      </div>

                      {isReady && (
                        <button
                          type="button"
                          disabled={!connected || provisioning}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectSerial(u.serial);
                            onProvisionOne(u.serial);
                          }}
                          className="shrink-0 rounded-md bg-sky-500/20 px-2.5 py-1 text-xs font-medium text-sky-200 ring-1 ring-sky-400/40 hover:bg-sky-500 hover:text-slate-950 disabled:opacity-40"
                        >
                          {actionText}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {unauthUsbDevices.length > 0 && (
              <div className="rounded-lg bg-amber-400/15 px-3 py-2 text-xs font-normal leading-relaxed text-amber-200 ring-1 ring-amber-400/35">
                <span className="font-medium text-amber-300">승인 대기 안내:</span> 헤드셋을 착용하면 보이는
                &lsquo;USB 디버깅을 허용하시겠습니까?&rsquo; 창에서 <span className="font-medium">[항상 허용]</span>을
                누른 뒤 [↻ 다시 스캔]을 눌러주세요.
              </div>
            )}
          </div>

          {/* 우측: Wi-Fi 동시 변경 설정 + 원클릭 기기 등록 */}
          <div className="flex flex-col gap-3.5 lg:col-span-7">
            {/* 카드 1: Wi-Fi 동시 변경 설정 */}
            <div className="flex flex-col gap-2.5 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-emerald-300">
                  <input
                    type="checkbox"
                    checked={syncWifiEnabled}
                    onChange={(e) => onToggleSyncWifi(e.target.checked)}
                    className="h-4 w-4 rounded accent-emerald-400"
                  />
                  <span>📶 등록 시 HMD Wi-Fi도 함께 변경</span>
                </label>
                <button
                  type="button"
                  disabled={!connected || loadingHostWifi || provisioning}
                  onClick={onLoadHostWifi}
                  className="rounded-md bg-slate-800 px-2.5 py-1 text-xs font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
                >
                  {loadingHostWifi ? '조회 중…' : '↻ PC Wi-Fi 불러오기'}
                </button>
              </div>

              <p className="text-[13px] font-normal leading-relaxed text-slate-300">
                켜면 기기 등록 시 아래 입력된 Wi-Fi로 자동 전환되며, 끄면 기기의 기존 Wi-Fi를 그대로 유지합니다.
              </p>

              {hostWifiInfo && (
                <div
                  className={`text-xs font-normal ${
                    hostWifiInfo.ok
                      ? 'text-emerald-300'
                      : hostWifiInfo.enterprise
                        ? 'text-amber-300'
                        : 'text-slate-400'
                  }`}
                >
                  {hostWifiInfo.source === 'hotspot' ? '📡 ' : hostWifiInfo.ok ? '✓ ' : 'ℹ '}
                  {hostWifiInfo.message}
                </div>
              )}

              {savedWifiPresets.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="font-medium text-amber-300">기억된 망:</span>
                  {savedWifiPresets.map((w) => {
                    const active = trimmedSsid === w.ssid;
                    return (
                      <button
                        key={w.id}
                        type="button"
                        onClick={() => onSelectWifiPreset(w)}
                        className={`rounded-md px-2 py-0.5 font-medium ring-1 transition ${
                          active
                            ? 'bg-sky-500 text-slate-950 ring-sky-400'
                            : 'bg-slate-900 text-slate-200 ring-slate-700 hover:border-sky-400 hover:text-sky-300'
                        }`}
                      >
                        {w.isHotspot ? '📡 ' : '📶 '}
                        {w.label}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={wifiSsid}
                  onChange={(e) => onChangeWifiSsid(e.target.value)}
                  placeholder="Wi-Fi 이름 (SSID)"
                  spellCheck={false}
                  className="min-w-[10rem] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-[13px] font-normal text-slate-100 outline-none focus:border-sky-400"
                />
                <div className="relative flex min-w-[10rem] flex-1 items-center">
                  <input
                    type={showWifiPw ? 'text' : 'password'}
                    value={wifiPassword}
                    onChange={(e) => onChangeWifiPassword(e.target.value)}
                    placeholder="비밀번호 (개방형은 비움)"
                    spellCheck={false}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 py-1.5 pr-12 pl-3 text-[13px] font-normal text-slate-100 outline-none focus:border-sky-400"
                  />
                  <button
                    type="button"
                    onClick={onToggleShowWifiPw}
                    className="absolute right-1.5 rounded px-1.5 py-0.5 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                  >
                    {showWifiPw ? '숨김' : '보기'}
                  </button>
                </div>
                <select
                  value={wifiSecurity}
                  onChange={(e) => onChangeWifiSecurity(e.target.value as 'open' | 'wpa2' | 'wpa3')}
                  aria-label="Wi-Fi 보안 방식"
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-sky-400"
                >
                  <option value="wpa2">WPA2</option>
                  <option value="wpa3">WPA3</option>
                  <option value="open">개방</option>
                </select>
                <button
                  type="button"
                  disabled={!connected || provisioning || readyUsbDevices.length === 0 || !trimmedSsid}
                  onClick={onSyncWifiOnly}
                  title="앱 재설치 없이 USB 연결된 기기의 Wi-Fi만 즉시 변경합니다"
                  className="shrink-0 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-emerald-300 ring-1 ring-emerald-400/40 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  📶 Wi-Fi만 변경
                </button>
              </div>

              <label className="flex cursor-pointer items-center gap-2 rounded-lg bg-slate-900/70 px-3 py-2 text-xs text-slate-200 ring-1 ring-slate-800">
                <input
                  type="checkbox"
                  checked={lockWifi}
                  onChange={(e) => onToggleLockWifi(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-emerald-400"
                />
                <span className="font-medium text-emerald-300">🔒 다른 저장된 Wi-Fi 삭제 (이 망에 강력 고정)</span>
                <span className="text-[11px] text-slate-400">
                  — 기기가 기존 사내망/다른 AP로 자동 이탈하지 않도록 다른 Wi-Fi 프로필을 정리합니다
                </span>
              </label>
            </div>

            {/* 카드 2: 선택 기기 등록 실행 & 결과 (마우스 동선 최소화 클러스터) */}
            <div className="flex flex-col gap-3 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-sky-300">원클릭 기기 등록</span>
                <span className="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-normal text-slate-200 ring-1 ring-slate-800">
                  {selectedUsb ? (
                    <>
                      선택 대상:{' '}
                      <span className="font-medium text-slate-50">
                        {selectedExisting?.alias ? `${selectedExisting.alias} · ` : ''}
                        {selectedUsb.model || 'XR 기기'}
                      </span>{' '}
                      <span className="font-mono text-slate-400">({selectedUsb.serial})</span>
                    </>
                  ) : (
                    <span className="text-slate-400">준비된 USB 기기 없음</span>
                  )}
                </span>
              </div>

              {/* Wi-Fi 동시 변경 여부 명확한 상태 배너 */}
              <div
                className={`rounded-lg px-3 py-2 text-[13px] font-normal ring-1 ${
                  wifiWillSync
                    ? 'bg-emerald-400/12 text-emerald-200 ring-emerald-400/35'
                    : 'bg-amber-400/10 text-amber-200 ring-amber-400/30'
                }`}
              >
                {wifiWillSync ? (
                  <span>
                    📶 <span className="font-medium text-emerald-300">Wi-Fi 동시 변경 ON</span> ·{' '}
                    {lockWifi
                      ? `다른 저장된 Wi-Fi를 정리한 뒤 '${trimmedSsid}'에 고정 연결합니다.`
                      : `등록 시 기기 Wi-Fi가 '${trimmedSsid}'(으)로 함께 변경됩니다.`}
                  </span>
                ) : (
                  <span>
                    🔒 <span className="font-medium text-amber-300">Wi-Fi 변경 안 함</span> · 기기 등록(Agent·서버
                    설정)만 진행하며 기존 Wi-Fi는 유지됩니다.
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={aliasInputRef}
                  value={newAlias}
                  onChange={(e) => onChangeAlias(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && connected && !provisioning && readyUsbDevices.length > 0) {
                      e.preventDefault();
                      onProvisionOne(selectedUsb?.serial);
                    }
                  }}
                  placeholder="기기 이름 (예: No.2, Quest-03 · 비워두면 기존 이름 유지)"
                  className="min-w-[14rem] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm font-normal text-slate-100 outline-none focus:border-sky-400"
                />
                <button
                  type="button"
                  disabled={!connected || provisioning || readyUsbDevices.length === 0}
                  onClick={() => onProvisionOne(selectedUsb?.serial)}
                  className="rounded-lg bg-sky-500 px-4 py-2 text-[13px] font-medium text-slate-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {provisioning
                    ? '⏳ 설치 및 연결 중…'
                    : wifiWillSync
                      ? '🔌 기기 바로 등록 (+ Wi-Fi 변경)'
                      : '🔌 기기만 등록 (Wi-Fi 유지)'}
                </button>
                {batchCount > 1 && (
                  <button
                    type="button"
                    disabled={!connected || provisioning}
                    onClick={onProvisionAll}
                    className="rounded-lg bg-emerald-500 px-3.5 py-2 text-[13px] font-medium text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {wifiWillSync ? `전체 ${batchCount}대 일괄 등록 (+ Wi-Fi)` : `전체 ${batchCount}대 일괄 등록 (Wi-Fi 유지)`}
                  </button>
                )}
              </div>

              {provisioning && (
                <div className="flex flex-col gap-2.5 rounded-lg bg-slate-900/90 p-3 ring-1 ring-sky-400/40">
                  {batchProgress && (
                    <div className="flex items-center justify-between text-xs font-medium text-emerald-300">
                      <span>
                        일괄 진행: {batchProgress.current} / {batchProgress.total}대 (현재 {batchProgress.currentSerial})
                      </span>
                      <span className="tabular-nums text-slate-300">성공 {batchOkCount}대</span>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
                      <span className="truncate font-medium text-sky-200">
                        {provisionProgress?.message ?? '요청 전송 및 USB 기기 응답 대기 중…'}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 tabular-nums text-slate-300">
                      {provisionProgress && (
                        <span>
                          단계 {provisionProgress.stepIndex}/{provisionProgress.totalSteps}
                        </span>
                      )}
                      <span className="font-medium text-sky-300">{progressPct}%</span>
                      <span className="text-slate-400">경과 {elapsedSec}초</span>
                    </div>
                  </div>

                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className="h-full rounded-full bg-sky-400 transition-all duration-300"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    {visibleSteps.map((st, idx) => {
                      const isDone =
                        provisionProgress?.phase === 'done' ||
                        (currentPhaseIdx !== -1 && idx < currentPhaseIdx);
                      const isCurrent =
                        provisionProgress?.phase !== 'done' &&
                        (currentPhaseIdx === idx || (currentPhaseIdx === -1 && idx === 0));
                      return (
                        <span
                          key={st.phase}
                          className={`rounded px-2 py-0.5 font-medium ring-1 ring-inset transition ${
                            isDone
                              ? 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/35'
                              : isCurrent
                                ? 'bg-sky-500/25 text-sky-200 ring-sky-400/50'
                                : 'bg-slate-950 text-slate-500 ring-slate-800'
                          }`}
                        >
                          {isDone ? `✓ ${st.label}` : st.label}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 등록 완료 후 최소 마우스 이동으로 다음 동작 가능 */}
              {provisionRes && (
                <div
                  className={`flex flex-col gap-2.5 rounded-lg px-3.5 py-3 text-[13px] font-normal leading-relaxed ring-1 ${
                    provisionRes.ok
                      ? 'bg-emerald-400/12 text-emerald-200 ring-emerald-400/35'
                      : 'bg-rose-400/12 text-rose-200 ring-rose-400/35'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-slate-50">
                      {provisionRes.ok ? '✅ 등록 완료' : '⚠ 등록 확인 필요'}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {nextActionable && (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectSerial(nextActionable.serial);
                            aliasInputRef.current?.focus();
                          }}
                          className="rounded-md bg-sky-500 px-2.5 py-1 text-xs font-medium text-slate-950 hover:bg-sky-400"
                        >
                          다음 미등록 기기 선택
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={onRefreshUsb}
                        className="rounded-md bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
                      >
                        ↻ 다시 스캔
                      </button>
                      <button
                        type="button"
                        onClick={onClose}
                        className="rounded-md bg-emerald-500 px-3 py-1 text-xs font-medium text-slate-950 hover:bg-emerald-400"
                      >
                        ✓ 완료 · 창 닫기
                      </button>
                    </div>
                  </div>
                  <div className="text-slate-100">{provisionRes.message}</div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 접이식 초보자 가이드 & 현장 주의사항 (기본 접힘으로 스크롤 방지) */}
        <details className="rounded-xl bg-slate-950/80 px-4 py-2.5 ring-1 ring-slate-800">
          <summary className="cursor-pointer select-none text-[13px] font-medium text-slate-300 hover:text-sky-300">
            💡 처음 연결 가이드 · 현장 운영 주의사항 보기
          </summary>
          <div className="mt-3 flex flex-col gap-3">
            <ol className="grid gap-2.5 text-[13px] font-normal sm:grid-cols-3">
              <li className="rounded-lg bg-slate-900 p-3 ring-1 ring-slate-800">
                <div className="font-medium text-sky-300">1단계 · 같은 Wi-Fi</div>
                <p className="mt-1 leading-relaxed text-slate-300">
                  기기 전원을 켜고 관제 PC와 <span className="font-medium text-slate-100">동일한 Wi-Fi</span>에
                  연결하거나 위 옵션으로 자동 변경합니다.
                </p>
              </li>
              <li className="rounded-lg bg-slate-900 p-3 ring-1 ring-slate-800">
                <div className="font-medium text-sky-300">2단계 · USB 연결</div>
                <p className="mt-1 leading-relaxed text-slate-300">
                  USB 케이블을 연결하고 최초 1회 헤드셋 내{' '}
                  <span className="font-medium text-slate-100">USB 디버깅 항상 허용</span>을 누릅니다.
                </p>
              </li>
              <li className="rounded-lg bg-slate-900 p-3 ring-1 ring-slate-800">
                <div className="font-medium text-sky-300">3단계 · 등록 후 분리</div>
                <p className="mt-1 leading-relaxed text-slate-300">
                  등록 완료 메시지가 뜨면 <span className="font-medium text-slate-100">USB를 뽑아도 무선으로 유지</span>
                  됩니다.
                </p>
              </li>
            </ol>

            <div className="rounded-xl bg-amber-400/10 p-3.5 text-[13px] font-normal ring-1 ring-amber-400/30">
              <div className="font-medium text-amber-300">현장 운영 주의사항</div>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 leading-relaxed text-slate-200">
                <li>
                  <span className="font-medium text-slate-50">관제 PC Wi-Fi/IP 변경 시:</span> 기기 IP가 바뀌는 것은
                  무관하지만, <span className="font-medium text-slate-50">관제 PC의 IP</span>가 바뀌면 기존 기기가
                  이전 IP로 접속을 시도하므로 USB를 꽂아 다시 등록해 주세요. (기존 기기 이름은 그대로 유지됩니다)
                </li>
                <li>
                  <span className="font-medium text-slate-50">인터넷 없는 공유기 환경:</span> 폐쇄망에서도 정상
                  동작합니다. 헤드셋에 &lsquo;인터넷 연결 없음&rsquo; 알림이 뜨면{' '}
                  <span className="font-medium text-slate-50">연결 유지</span>를 선택하세요.
                </li>
                <li>
                  <span className="font-medium text-slate-50">헤드셋 재부팅 후:</span> 전원을 껐다 켜도 관제 서버
                  접속은 자동 복구됩니다.
                </li>
              </ul>
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}
