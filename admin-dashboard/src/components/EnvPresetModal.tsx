import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceSnapshot } from '@protocol';

export interface WifiPresetItem {
  id: string;
  label: string;
  ssid: string;
  password: string;
  security: 'open' | 'wpa2' | 'wpa3';
  isHotspot?: boolean;
  updatedAt: number;
}

export interface ControlPcPresetItem {
  id: string;
  label: string;
  hostName: string;
  urls: string[];
  isCurrent: boolean;
  updatedAt: number;
}

export interface PresetsSnapshot {
  currentHostName: string;
  currentUrls: string[];
  wifiPresets: WifiPresetItem[];
  pcPresets: ControlPcPresetItem[];
  allKnownServerUrls: string[];
}

interface WifiBatchDeviceResult {
  serial: string;
  alias: string;
  transport: 'USB' | 'WIFI_ADB' | 'NONE';
  targetId: string;
  success: boolean;
  deviceWifiIp?: string;
  message: string;
}

interface Props {
  apiUrl: string;
  connected: boolean;
  devices: DeviceSnapshot[];
  selected: Set<string>;
  usbReadyCount: number;
  onApplied: () => void;
  onClose: () => void;
}

export default function EnvPresetModal({
  apiUrl,
  connected,
  devices,
  selected,
  usbReadyCount,
  onApplied,
  onClose,
}: Props) {
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [scope, setScope] = useState<'selected' | 'all'>(() => (selected.size > 0 ? 'selected' : 'all'));
  const [snap, setSnap] = useState<PresetsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [batchResults, setBatchResults] = useState<WifiBatchDeviceResult[] | null>(null);
  const [lockWifi, setLockWifi] = useState(true);

  // Wi-Fi 추가/수정 폼
  const [editingId, setEditingId] = useState<string | null>(null);
  const [wifiLabel, setWifiLabel] = useState('');
  const [wifiSsid, setWifiSsid] = useState('');
  const [wifiPassword, setWifiPassword] = useState('');
  const [wifiSecurity, setWifiSecurity] = useState<'open' | 'wpa2' | 'wpa3'>('wpa2');
  const [showFormPw, setShowFormPw] = useState(false);
  const [revealedIds, setRevealedIds] = useState<Set<string>>(new Set());

  // 관제 PC 추가 폼
  const [pcLabel, setPcLabel] = useState('');
  const [pcAddress, setPcAddress] = useState('');

  const targetSerials = scope === 'selected' && selected.size > 0 ? [...selected] : undefined;

  const loadPresets = useCallback(async () => {
    try {
      const res = await fetch(`${apiUrl}/api/presets`);
      if (res.ok) {
        const data = (await res.json()) as PresetsSnapshot;
        setSnap(data);
      }
    } catch {
      /* ignore */
    }
  }, [apiUrl]);

  useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  const resetWifiForm = () => {
    setEditingId(null);
    setWifiLabel('');
    setWifiSsid('');
    setWifiPassword('');
    setWifiSecurity('wpa2');
  };

  const detectAndSaveCurrentWifi = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`${apiUrl}/api/wifi/host`);
      const info = (await res.json()) as {
        ok: boolean;
        ssid?: string;
        password?: string;
        security?: 'open' | 'wpa2' | 'wpa3';
        source?: string;
        message: string;
      };
      await loadPresets();
      if (info.ok && info.ssid) {
        setStatusMsg({
          ok: true,
          text: `현재 PC의 ${info.source === 'hotspot' ? '모바일 핫스팟' : 'Wi-Fi'} '${info.ssid}' 정보가 프리셋에 자동 저장되었습니다.`,
        });
      } else {
        setStatusMsg({ ok: false, text: info.message || '현재 PC Wi-Fi 정보를 가져오지 못했습니다.' });
      }
    } catch {
      setStatusMsg({ ok: false, text: 'PC Wi-Fi 조회 요청에 실패했습니다.' });
    } finally {
      setBusy(false);
    }
  };

  const saveWifiPreset = async () => {
    const cleanSsid = wifiSsid.trim();
    if (!cleanSsid) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`${apiUrl}/api/presets/wifi`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editingId ?? undefined,
          label: wifiLabel.trim() || cleanSsid,
          ssid: cleanSsid,
          password: wifiPassword,
          security: wifiPassword ? wifiSecurity : 'open',
        }),
      });
      const data = (await res.json()) as { ok?: boolean; snapshot?: PresetsSnapshot; message?: string };
      if (res.ok && data.snapshot) {
        setSnap(data.snapshot);
        resetWifiForm();
        setStatusMsg({ ok: true, text: `'${cleanSsid}' 프리셋을 저장했습니다.` });
      } else {
        setStatusMsg({ ok: false, text: data.message ?? '프리셋 저장 실패' });
      }
    } catch {
      setStatusMsg({ ok: false, text: '서버 통신 오류로 프리셋을 저장하지 못했습니다.' });
    } finally {
      setBusy(false);
    }
  };

  const removeWifiPreset = async (preset: WifiPresetItem) => {
    if (!window.confirm(`'${preset.label}' (${preset.ssid}) 프리셋을 목록에서 삭제할까요?`)) return;
    const res = await fetch(`${apiUrl}/api/presets/wifi/${encodeURIComponent(preset.id)}`, { method: 'DELETE' });
    if (res.ok) {
      const data = (await res.json()) as { snapshot?: PresetsSnapshot };
      if (data.snapshot) setSnap(data.snapshot);
    }
  };

  const applyWifiPresets = async (presetIds: string[] | undefined, mode: 'save_only' | 'connect_now', label: string) => {
    if (
      mode === 'connect_now' &&
      !window.confirm(
        `대상 기기들을 지금 바로 '${label}' 망으로 전환할까요?\n(관제 PC도 같은 공유기/핫스팟에 연결되어 있으면 잠시 후 자동으로 재접속됩니다)`,
      )
    ) {
      return;
    }
    setBusy(true);
    setStatusMsg(null);
    setBatchResults(null);
    try {
      const res = await fetch(`${apiUrl}/api/presets/wifi/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presetIds,
          mode,
          targets: targetSerials,
          lockWifi,
        }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        succeeded: number;
        total: number;
        message: string;
        results?: WifiBatchDeviceResult[];
      };
      setStatusMsg({ ok: data.succeeded > 0, text: data.message });
      if (Array.isArray(data.results)) setBatchResults(data.results);
      if (data.succeeded > 0) onApplied();
    } catch {
      setStatusMsg({ ok: false, text: 'Wi-Fi 일괄 적용 요청 중 오류가 발생했습니다.' });
    } finally {
      setBusy(false);
    }
  };

  const savePcPreset = async () => {
    const rawAddr = pcAddress.trim();
    if (!rawAddr) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const urls = rawAddr
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await fetch(`${apiUrl}/api/presets/pc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: pcLabel.trim() || undefined,
          urls,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; snapshot?: PresetsSnapshot; message?: string };
      if (res.ok && data.snapshot) {
        setSnap(data.snapshot);
        setPcLabel('');
        setPcAddress('');
        setStatusMsg({ ok: true, text: '관제 PC 프리셋이 추가되었습니다.' });
      } else {
        setStatusMsg({ ok: false, text: data.message ?? '관제 PC 추가 실패' });
      }
    } catch {
      setStatusMsg({ ok: false, text: '관제 PC 저장 요청 실패' });
    } finally {
      setBusy(false);
    }
  };

  const removePcPreset = async (pc: ControlPcPresetItem) => {
    if (!window.confirm(`'${pc.label}' 항목을 목록에서 제거할까요?`)) return;
    const res = await fetch(`${apiUrl}/api/presets/pc/${encodeURIComponent(pc.id)}`, { method: 'DELETE' });
    if (res.ok) {
      const data = (await res.json()) as { snapshot?: PresetsSnapshot };
      if (data.snapshot) setSnap(data.snapshot);
    }
  };

  const syncControlPcsToDevices = async (serverUrl?: string, label?: string) => {
    if (
      serverUrl &&
      !window.confirm(`대상 기기들의 주 접속 관제 PC를 '${label ?? serverUrl}'(으)로 즉시 전환할까요?`)
    ) {
      return;
    }
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`${apiUrl}/api/presets/pc/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targets: targetSerials,
          serverUrl,
          reconnect: Boolean(serverUrl),
        }),
      });
      const data = (await res.json()) as { ok: boolean; message: string };
      setStatusMsg({ ok: data.ok, text: data.message });
    } catch {
      setStatusMsg({ ok: false, text: '관제 PC 목록 동기화 요청 실패' });
    } finally {
      setBusy(false);
    }
  };

  const exportPresetsJson = () => {
    window.open(`${apiUrl}/api/presets/export`, '_blank', 'noopener');
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const res = await fetch(`${apiUrl}/api/presets/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      const data = (await res.json()) as { ok: boolean; snapshot?: PresetsSnapshot; message: string };
      if (data.snapshot) setSnap(data.snapshot);
      setStatusMsg({ ok: Boolean(data.ok), text: data.message });
    } catch {
      setStatusMsg({ ok: false, text: '유효한 프리셋 JSON 파일이 아닙니다.' });
    } finally {
      setBusy(false);
    }
  };

  const wifiPresets = snap?.wifiPresets ?? [];
  const pcPresets = snap?.pcPresets ?? [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-3xl flex-col gap-4 overflow-y-auto rounded-2xl bg-slate-900 p-6 shadow-2xl ring-1 ring-slate-700"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 헤더 */}
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-50">📡 Wi-Fi · 핫스팟 · 관제 PC 기억 프리셋</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              자주 쓰는 공유기/핫스팟과 관제 PC를 한 번만 등록해 두면, 장소나 PC가 바뀌어도 USB 재등록 없이 클릭 한 번으로 전환하거나 자동 접속됩니다.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="shrink-0 rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
          >
            ✕ 닫기
          </button>
        </div>

        {/* 적용 대상 범위 + 파일 백업/복원 */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-950 px-3.5 py-2.5 text-xs ring-1 ring-slate-800">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-slate-200">적용 대상:</span>
            <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
              <button
                type="button"
                disabled={busy}
                onClick={() => setScope('all')}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  scope === 'all' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                전체 기기 ({devices.length}대{usbReadyCount > 0 ? ` · USB ${usbReadyCount}` : ''})
              </button>
              <button
                type="button"
                disabled={busy || selected.size === 0}
                onClick={() => setScope('selected')}
                className={`rounded-md px-2.5 py-1 font-medium transition disabled:opacity-40 ${
                  scope === 'selected' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                선택 기기만 ({selected.size}대)
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={exportPresetsJson}
              title="다른 관제 PC로 옮길 때 저장된 Wi-Fi/PC 목록을 JSON 파일로 내보냅니다"
              className="rounded-md bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
            >
              📤 프리셋 내보내기
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                void handleImportFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => importInputRef.current?.click()}
              title="내보낸 JSON 파일을 불러와 새 관제 PC에 그대로 복원합니다"
              className="rounded-md bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
            >
              📥 프리셋 가져오기
            </button>
          </div>
        </div>

        {/* 상태 알림 */}
        {statusMsg && (
          <div
            className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ring-1 ${
              statusMsg.ok
                ? 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/35'
                : 'bg-rose-400/15 text-rose-300 ring-rose-400/35'
            }`}
          >
            {statusMsg.ok ? '✅ ' : '⚠ '}
            {statusMsg.text}
          </div>
        )}

        {/* 1. 기억된 Wi-Fi · 핫스팟 프리셋 */}
        <div className="flex flex-col gap-3 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-emerald-300">1. 기억된 Wi-Fi · 모바일 핫스팟 목록</div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                <strong className="text-slate-200">[기기에 기억시키기]</strong>를 한 번 눌러 두면 헤드셋이 모든 망을 외워 두어, 현장에서 해당 공유기/핫스팟만 켜도 자동 연결됩니다.
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={!connected || busy}
                onClick={() => void detectAndSaveCurrentWifi()}
                className="rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
              >
                📡 현재 PC 망 자동 추가
              </button>
              {wifiPresets.length > 0 && (
                <button
                  type="button"
                  disabled={!connected || busy}
                  onClick={() =>
                    void applyWifiPresets(
                      wifiPresets.map((w) => w.id),
                      'save_only',
                      `전체 프리셋(${wifiPresets.length}개)`,
                    )
                  }
                  className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                  title="현재 연결을 끊지 않고 아래 모든 Wi-Fi/핫스팟을 기기들에 미리 저장합니다"
                >
                  📥 전체 프리셋({wifiPresets.length}개) 기기에 기억시키기
                </button>
              )}
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 rounded-lg bg-slate-900/70 px-3 py-2 text-xs text-slate-200 ring-1 ring-slate-800">
            <input
              type="checkbox"
              checked={lockWifi}
              disabled={busy}
              onChange={(e) => setLockWifi(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-emerald-400"
            />
            <span className="font-semibold text-emerald-300">🔒 전환·저장 시 다른 저장된 Wi-Fi 삭제 (지정 망에 강력 고정)</span>
            <span className="text-[11px] text-slate-400">
              — 기기가 사내 기존 망 등 다른 Wi-Fi로 자동 이동하는 현상을 차단합니다
            </span>
          </label>

          {/* 저장된 Wi-Fi 프리셋 카드 리스트 */}
          {wifiPresets.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-800 py-5 text-center text-xs text-slate-400">
              아직 저장된 Wi-Fi 프리셋이 없습니다. 위 <strong className="text-slate-200">📡 현재 PC 망 자동 추가</strong>를 누르거나 아래에서 직접 추가해 보세요.
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {wifiPresets.map((w) => {
                const showPw = revealedIds.has(w.id);
                return (
                  <div
                    key={w.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-900 px-3 py-2 text-xs ring-1 ring-slate-800"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-slate-100">{w.label}</span>
                        {w.isHotspot && (
                          <span className="rounded bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 ring-1 ring-amber-400/35">
                            핫스팟
                          </span>
                        )}
                        <span className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[11px] text-sky-300 ring-1 ring-slate-800">
                          SSID: {w.ssid}
                        </span>
                        <span className="text-[10px] uppercase text-slate-400">{w.security}</span>
                        {w.password && (
                          <button
                            type="button"
                            onClick={() =>
                              setRevealedIds((prev) => {
                                const next = new Set(prev);
                                if (!next.delete(w.id)) next.add(w.id);
                                return next;
                              })
                            }
                            className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 hover:text-slate-200"
                          >
                            {showPw ? w.password : '비밀번호 보기'}
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!connected || busy}
                        onClick={() => void applyWifiPresets([w.id], 'save_only', w.label)}
                        title="현재 연결을 유지한 채 이 Wi-Fi만 기기에 미리 기억시킵니다"
                        className="rounded-md bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-400/35 hover:bg-emerald-500/20 disabled:opacity-40"
                      >
                        📥 기억만 시키기
                      </button>
                      <button
                        type="button"
                        disabled={!connected || busy}
                        onClick={() => void applyWifiPresets([w.id], 'connect_now', w.label)}
                        title="대상 기기들을 지금 즉시 이 Wi-Fi/핫스팟으로 전환합니다 (USB + 무선 ADB)"
                        className="rounded-md bg-sky-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
                      >
                        ⚡ 이 망으로 즉시 전환
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setEditingId(w.id);
                          setWifiLabel(w.label);
                          setWifiSsid(w.ssid);
                          setWifiPassword(w.password);
                          setWifiSecurity(w.security);
                        }}
                        className="rounded-md bg-slate-800 px-2 py-1 text-[11px] text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700"
                      >
                        수정
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void removeWifiPreset(w)}
                        className="rounded-md bg-slate-800 px-2 py-1 text-[11px] text-rose-300 ring-1 ring-slate-700 hover:bg-rose-500/20"
                      >
                        삭제
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 새 Wi-Fi 프리셋 직접 등록 / 수정 */}
          <div className="grid gap-2 border-t border-slate-800/80 pt-3 sm:grid-cols-12">
            <input
              value={wifiLabel}
              onChange={(e) => setWifiLabel(e.target.value)}
              placeholder="별칭 (예: 실습실 공유기)"
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-400 sm:col-span-3"
            />
            <input
              value={wifiSsid}
              onChange={(e) => setWifiSsid(e.target.value)}
              placeholder="Wi-Fi 이름 (SSID)"
              spellCheck={false}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-400 sm:col-span-3"
            />
            <div className="relative flex items-center sm:col-span-3">
              <input
                type={showFormPw ? 'text' : 'password'}
                value={wifiPassword}
                onChange={(e) => setWifiPassword(e.target.value)}
                placeholder="비밀번호 (개방형은 비움)"
                spellCheck={false}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 py-1.5 pr-10 pl-2.5 text-xs text-slate-100 outline-none focus:border-sky-400"
              />
              <button
                type="button"
                onClick={() => setShowFormPw((v) => !v)}
                className="absolute right-1.5 rounded px-1 py-0.5 text-[10px] text-slate-400 hover:text-slate-200"
              >
                {showFormPw ? '숨김' : '보기'}
              </button>
            </div>
            <select
              value={wifiSecurity}
              onChange={(e) => setWifiSecurity(e.target.value as 'open' | 'wpa2' | 'wpa3')}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-400 sm:col-span-1"
            >
              <option value="wpa2">WPA2</option>
              <option value="wpa3">WPA3</option>
              <option value="open">개방</option>
            </select>
            <div className="flex gap-1 sm:col-span-2">
              <button
                type="button"
                disabled={!connected || busy || !wifiSsid.trim()}
                onClick={() => void saveWifiPreset()}
                className="flex-1 rounded-lg bg-emerald-500 px-2.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
              >
                {editingId ? '저장' : '+ 추가'}
              </button>
              {editingId && (
                <button
                  type="button"
                  onClick={resetWifiForm}
                  className="rounded-lg bg-slate-800 px-2 py-1.5 text-xs text-slate-300 ring-1 ring-slate-700"
                >
                  취소
                </button>
              )}
            </div>
          </div>

          {batchResults && batchResults.length > 0 && (
            <div className="max-h-36 overflow-y-auto rounded-lg bg-slate-900 p-2 text-[11px] ring-1 ring-slate-800">
              {batchResults.map((r) => (
                <div key={r.serial} className="flex items-center justify-between gap-2 py-0.5">
                  <span className="font-semibold text-slate-200">
                    {r.alias}{' '}
                    <span className="font-mono text-[10px] text-slate-400">
                      ({r.transport === 'USB' ? 'USB' : r.transport === 'WIFI_ADB' ? '무선ADB' : '미연결'})
                    </span>
                  </span>
                  <span className={r.success ? 'text-emerald-300' : 'text-rose-300'}>{r.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 2. 기억된 관제 PC 프리셋 & 자동 발견 */}
        <div className="flex flex-col gap-3 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-sky-300">2. 기억된 관제 PC 목록 (다중 PC 자동 접속)</div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                Agent v1.3.0 이상 기기는 아래 PC 주소들을 모두 기억하고, 새로운 PC도 같은 망에서 자동으로 찾아 접속합니다.
              </div>
            </div>
            <button
              type="button"
              disabled={!connected || busy}
              onClick={() => void syncControlPcsToDevices()}
              className="rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
              title="등록된 모든 관제 PC 주소를 연결된 헤드셋들에 동기화합니다"
            >
              🔄 모든 기기에 관제 PC 목록 기억시키기
            </button>
          </div>

          <div className="flex flex-col gap-2">
            {pcPresets.map((pc) => (
              <div
                key={pc.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-900 px-3 py-2 text-xs ring-1 ring-slate-800"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-slate-100">{pc.label}</span>
                    {pc.isCurrent && (
                      <span className="rounded bg-emerald-400/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-400/35">
                        현재 관제 PC
                      </span>
                    )}
                    {pc.urls.map((u) => (
                      <span
                        key={u}
                        className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[11px] text-slate-300 ring-1 ring-slate-800"
                      >
                        {u}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {!pc.isCurrent && pc.urls[0] && (
                    <button
                      type="button"
                      disabled={!connected || busy}
                      onClick={() => void syncControlPcsToDevices(pc.urls[0], pc.label)}
                      className="rounded-md bg-sky-500/20 px-2.5 py-1 text-[11px] font-semibold text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-500/30 disabled:opacity-40"
                      title="현재 연결된 기기들을 이 관제 PC로 즉시 인계합니다"
                    >
                      ➡ 이 PC로 접속 전환
                    </button>
                  )}
                  {!pc.isCurrent && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void removePcPreset(pc)}
                      className="rounded-md bg-slate-800 px-2 py-1 text-[11px] text-rose-300 ring-1 ring-slate-700 hover:bg-rose-500/20"
                    >
                      삭제
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* 보조 관제 PC 수동 추가 */}
          <div className="flex flex-wrap gap-2 border-t border-slate-800/80 pt-3">
            <input
              value={pcLabel}
              onChange={(e) => setPcLabel(e.target.value)}
              placeholder="다른 관제 PC 이름 (예: 제2실습실 노트북)"
              className="min-w-[12rem] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-400"
            />
            <input
              value={pcAddress}
              onChange={(e) => setPcAddress(e.target.value)}
              placeholder="IP 또는 주소 (예: 192.168.0.25 또는 192.168.137.1)"
              spellCheck={false}
              className="min-w-[14rem] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-400"
            />
            <button
              type="button"
              disabled={!connected || busy || !pcAddress.trim()}
              onClick={() => void savePcPreset()}
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
            >
              + 다른 관제 PC 기억 추가
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
