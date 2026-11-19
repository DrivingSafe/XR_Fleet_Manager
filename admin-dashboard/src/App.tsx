import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CommandRequest, DeviceSnapshot } from '@protocol';
import BulkControlBar from './components/BulkControlBar';
import DeviceCard from './components/DeviceCard';
import DeviceTile from './components/DeviceTile';
import GroupSection from './components/GroupSection';
import KpiBar from './components/KpiBar';
import MirrorModal from './components/MirrorModal';
import ResultsPanel from './components/ResultsPanel';
import WirelessAdbPanel from './components/WirelessAdbPanel';
import { useAdbStatus } from './hooks/useAdbStatus';
import { API_URL, useQuestSocket, type InstalledApp, type ProvisionResult } from './hooks/useQuestSocket';
import { groupDevices, type ProfileInfo } from './lib/groups';
import { isWarnDevice, linkState, warnReasons } from './lib/status';

type FilterMode = 'all' | 'online' | 'offline' | 'warn';
type SortMode = 'name' | 'attention' | 'battery';
type ViewMode = 'screen' | 'detail';

const GRID_MIRROR = { enabled: true, fps: 10, width: 480, height: 270, quality: 45 } as const;
const INSPECT_MIRROR = { enabled: true, fps: 30, width: 1280, height: 720, quality: 55 } as const;

const VIEW_KEY = 'questmdm.viewMode';
const SORT_KEY = 'questmdm.sortMode';

function readStorage<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw && (allowed as readonly string[]).includes(raw)) return raw as T;
  } catch {
    /* ignore */
  }
  return fallback;
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

function compareAlias(a: DeviceSnapshot, b: DeviceSnapshot): number {
  return (a.alias || a.serial).localeCompare(b.alias || b.serial, undefined, { numeric: true });
}

export default function App() {
  const {
    devices,
    frameStore,
    connected,
    busy,
    lastRun,
    error,
    sendCommand,
    fetchInstalledApps,
    provisionUsb,
    removeDevice,
    clearFrames,
    dismissResult,
  } = useQuestSocket();
  const { status: adbStatus, byIp: adbByIp, refresh: refreshAdb } = useAdbStatus(API_URL, connected);
  const now = useNow();

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [gridMirror, setGridMirror] = useState(false);
  const [inspectSerial, setInspectSerial] = useState<string | null>(null);
  const [showAddGuide, setShowAddGuide] = useState(false);
  const [newAlias, setNewAlias] = useState('');
  const [provisioning, setProvisioning] = useState(false);
  const [provisionRes, setProvisionRes] = useState<ProvisionResult | null>(null);
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [profiles, setProfiles] = useState<ProfileInfo[]>([]);
  const [filter, setFilter] = useState<FilterMode>('all');
  const [sortMode, setSortMode] = useState<SortMode>(() =>
    readStorage<SortMode>(SORT_KEY, ['name', 'attention', 'battery'], 'name'),
  );
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    readStorage<ViewMode>(VIEW_KEY, ['screen', 'detail'], 'screen'),
  );
  const [showDetails, setShowDetails] = useState(false);
  const autoFetchedApps = useRef(false);
  const fetchedProfiles = useRef(false);

  useEffect(() => {
    writeStorage(VIEW_KEY, viewMode);
  }, [viewMode]);

  useEffect(() => {
    writeStorage(SORT_KEY, sortMode);
  }, [sortMode]);

  // 목록에서 사라진 기기가 선택에 남지 않도록 정리
  useEffect(() => {
    setSelected((prev) => {
      const known = new Set(devices.map((d) => d.serial));
      const next = new Set([...prev].filter((s) => known.has(s)));
      return next.size === prev.size ? prev : next;
    });
  }, [devices]);

  // 프로파일 목록 1회 로드 (미지원/미검증 배지 및 그룹명 표시에 사용)
  useEffect(() => {
    if (!connected || fetchedProfiles.current) return;
    fetchedProfiles.current = true;
    void fetch(`${API_URL}/api/device-profiles`)
      .then((res) => (res.ok ? (res.json() as Promise<{ profiles?: ProfileInfo[] } | ProfileInfo[]>) : null))
      .then((data) => {
        const list = Array.isArray(data) ? data : data?.profiles;
        if (Array.isArray(list) && list.length > 0) setProfiles(list);
      })
      .catch(() => {
        fetchedProfiles.current = false;
      });
  }, [connected]);

  const toggle = useCallback((serial: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(serial)) next.add(serial);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((serials: string[]) => {
    if (serials.length === 0) return;
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = serials.every((s) => next.has(s));
      for (const s of serials) {
        if (allSelected) next.delete(s);
        else next.add(s);
      }
      return next;
    });
  }, []);

  const stats = useMemo(() => {
    const online = devices.filter((d) => d.status === 'ONLINE');
    const adbConnected = devices.filter((d) => {
      const adb = d.ip ? adbByIp.get(d.ip) : undefined;
      return adb?.state === 'device';
    }).length;
    const mirroring = devices.filter((d) => {
      const adb = d.ip ? adbByIp.get(d.ip) : undefined;
      return Boolean(frameStore.get(d.serial) || adb?.previewRunning);
    }).length;
    return {
      total: devices.length,
      online: online.length,
      offline: devices.length - online.length,
      adbConnected,
      mirroring,
      kiosk: devices.filter((d) => d.kioskLocked).length,
      warn: devices.filter(isWarnDevice).length,
    };
  }, [devices, adbByIp]);

  const targetCount = selected.size > 0 ? selected.size : devices.length;
  const targetLabel = selected.size > 0 ? '선택 기기' : '전체 기기';

  const send = (req: Omit<CommandRequest, 'target'>) =>
    void sendCommand({ ...req, target: selected.size > 0 ? [...selected] : 'ALL' });

  const toggleGridMirror = () => {
    const next = !gridMirror;
    setGridMirror(next);
    if (!next) clearFrames();
    send({
      action: 'SET_MIRROR',
      params: next ? { ...GRID_MIRROR } : { enabled: false },
    });
  };

  const openInspect = (serial: string) => {
    if (!gridMirror) clearFrames(serial);
    setInspectSerial(serial);
    void sendCommand({
      target: serial,
      action: 'SET_MIRROR',
      params: { ...INSPECT_MIRROR },
    });
  };

  const closeInspect = () => {
    if (!inspectSerial) return;
    const serial = inspectSerial;
    setInspectSerial(null);
    if (!gridMirror) clearFrames(serial);
    void sendCommand({
      target: serial,
      action: 'SET_MIRROR',
      params: gridMirror ? { ...GRID_MIRROR } : { enabled: false },
    });
  };

  const inspectedDevice = inspectSerial ? devices.find((d) => d.serial === inspectSerial) : undefined;

  const handleFetchApps = useCallback(async () => {
    const candidate =
      devices.find((d) => selected.has(d.serial) && d.agentConnected) ??
      devices.find((d) => d.agentConnected);
    if (!candidate) return [];
    const list = await fetchInstalledApps(candidate.serial);
    if (list.length > 0) setApps(list);
    return list;
  }, [devices, selected, fetchInstalledApps]);

  // 첫 온라인 기기 접속 시 설치된 앱 목록을 자동으로 1회 불러온다
  useEffect(() => {
    if (autoFetchedApps.current || !connected) return;
    const onlineAgent = devices.find((d) => d.agentConnected);
    if (!onlineAgent) return;
    autoFetchedApps.current = true;
    void fetchInstalledApps(onlineAgent.serial).then((list) => {
      if (list.length > 0) setApps(list);
    });
  }, [connected, devices, fetchInstalledApps]);

  // 5초 버킷으로 정렬 순서를 안정화해 초당 1회 리렌더 시 카드 순서가 흔들리지 않게 한다
  const sortBucket = Math.floor(now / 5000);

  const visibleDevices = useMemo(() => {
    const filtered = devices.filter((d) => {
      if (filter === 'online') return d.status === 'ONLINE';
      if (filter === 'offline') return d.status === 'OFFLINE';
      if (filter === 'warn') return isWarnDevice(d);
      return true;
    });

    if (sortMode === 'name') return filtered;

    const bucketNow = sortBucket * 5000;
    const copy = [...filtered];
    if (sortMode === 'attention') {
      copy.sort((a, b) => {
        const rank = (d: DeviceSnapshot): number => {
          const link = linkState(d, bucketNow);
          if (link.kind === 'offline') return 0;
          if (warnReasons(d).length > 0) return 1;
          if (link.kind === 'recovering') return 2;
          return 3;
        };
        const diff = rank(a) - rank(b);
        if (diff !== 0) return diff;
        return compareAlias(a, b);
      });
    } else if (sortMode === 'battery') {
      copy.sort((a, b) => {
        const ba = a.battery >= 0 ? a.battery : 999;
        const bb = b.battery >= 0 ? b.battery : 999;
        if (ba !== bb) return ba - bb;
        return compareAlias(a, b);
      });
    }
    return copy;
  }, [devices, filter, sortMode, sortBucket]);

  const groups = useMemo(() => groupDevices(visibleDevices, profiles), [visibleDevices, profiles]);

  return (
    <div className="mx-auto flex min-h-screen max-w-[1600px] flex-col gap-4 px-4 py-5 sm:px-6">
      <header className="flex flex-wrap items-center gap-4">
        <div>
          <h1 className="text-lg font-semibold text-slate-50">XR Fleet 원격 관제</h1>
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <span className={`h-2 w-2 rounded-full ${connected ? 'bg-emerald-400' : 'animate-pulse bg-rose-500'}`} />
            <span>{connected ? '관제 서버 연결됨' : '서버 연결 끊김 — 재연결 중…'}</span>
            <button
              type="button"
              onClick={() => setShowAddGuide(true)}
              className="ml-2 rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
            >
              ➕ 기기 추가 방법
            </button>
          </div>
        </div>
        <KpiBar
          total={stats.total}
          online={stats.online}
          adbConnected={stats.adbConnected}
          mirroring={stats.mirroring}
          kiosk={stats.kiosk}
        />
      </header>

      <BulkControlBar
        targetLabel={targetLabel}
        targetCount={targetCount}
        busy={busy}
        disabled={!connected}
        gridMirror={gridMirror}
        apps={apps}
        onToggleGridMirror={toggleGridMirror}
        onFetchApps={handleFetchApps}
        onSend={send}
      />

      <ResultsPanel run={lastRun} error={error} onDismiss={dismissResult} />

      <WirelessAdbPanel apiUrl={API_URL} connected={connected} status={adbStatus} onRefresh={refreshAdb} />

      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
        <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
          {(['all', 'online', 'offline', 'warn'] as const).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                filter === f ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {f === 'all'
                ? `전체 (${stats.total})`
                : f === 'online'
                  ? `온라인 (${stats.online})`
                  : f === 'offline'
                    ? `오프라인 (${stats.offline})`
                    : `주의 (${stats.warn})`}
            </button>
          ))}
        </div>

        <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
          {(['name', 'attention', 'battery'] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSortMode(s)}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                sortMode === s ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {s === 'name' ? '이름순' : s === 'attention' ? '문제 먼저' : '배터리 낮은 순'}
            </button>
          ))}
        </div>

        <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
          {(['screen', 'detail'] as const).map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => setViewMode(v)}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                viewMode === v ? 'bg-slate-700 text-sky-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {v === 'screen' ? '화면 중심' : '상세 카드'}
            </button>
          ))}
        </div>

        {viewMode === 'detail' && (
          <button
            type="button"
            className={`rounded-md px-2.5 py-1 ring-1 transition ${
              showDetails ? 'bg-slate-800 text-sky-300 ring-sky-400/50' : 'ring-slate-700 hover:text-slate-200'
            }`}
            onClick={() => setShowDetails((v) => !v)}
          >
            {showDetails ? '상세 수치 숨기기' : '상세 수치 보기'}
          </button>
        )}

        <span className="mx-1 hidden h-4 w-px bg-slate-800 sm:block" />
        <button
          type="button"
          className="rounded-md px-2 py-1 ring-1 ring-slate-700 hover:text-slate-200"
          onClick={() => setSelected(new Set(visibleDevices.map((d) => d.serial)))}
        >
          전체 선택
        </button>
        <button
          type="button"
          className="rounded-md px-2 py-1 ring-1 ring-slate-700 hover:text-slate-200"
          onClick={() => setSelected(new Set(devices.filter((d) => d.status === 'OFFLINE').map((d) => d.serial)))}
        >
          오프라인만 선택
        </button>
        <button
          type="button"
          className="rounded-md px-2 py-1 ring-1 ring-slate-700 hover:text-slate-200 disabled:opacity-40"
          disabled={selected.size === 0}
          onClick={() => setSelected(new Set())}
        >
          선택 해제
        </button>
        <span>카드를 눌러 개별 선택 · 선택이 없으면 전체에 적용됩니다</span>
      </div>

      {visibleDevices.length === 0 ? (
        <div className="grid flex-1 place-items-center rounded-xl border border-dashed border-slate-700 py-24 text-slate-500">
          {devices.length === 0
            ? connected
              ? '아직 접속한 기기가 없습니다'
              : '서버에 연결하는 중…'
            : '선택한 필터에 해당하는 기기가 없습니다'}
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          {groups.map((group) => (
            <GroupSection
              key={group.id}
              group={group}
              selected={selected}
              minTilePx={viewMode === 'screen' ? 280 : 250}
              onSelectGroup={toggleGroup}
            >
              {group.devices.map((d) =>
                viewMode === 'screen' ? (
                  <DeviceTile
                    key={d.serial}
                    device={d}
                    frameStore={frameStore}
                    gridMirror={gridMirror}
                    selected={selected.has(d.serial)}
                    now={now}
                    onToggle={toggle}
                    onInspect={openInspect}
                  />
                ) : (
                  <DeviceCard
                    key={d.serial}
                    device={d}
                    frameStore={frameStore}
                    adbStatus={adbStatus}
                    adbByIp={adbByIp}
                    gridMirror={gridMirror}
                    showDetails={showDetails}
                    selected={selected.has(d.serial)}
                    now={now}
                    onToggle={toggle}
                    onInspect={openInspect}
                    onRename={(serial, alias) => void sendCommand({ target: serial, action: 'SET_ALIAS', params: { alias } })}
                    onRemove={(serial) => void removeDevice(serial)}
                  />
                ),
              )}
            </GroupSection>
          ))}
        </div>
      )}

      {inspectedDevice && (
        <MirrorModal
          device={inspectedDevice}
          frameStore={frameStore}
          busy={busy}
          onSend={(req) => void sendCommand({ ...req, target: inspectedDevice.serial })}
          onClose={closeInspect}
        />
      )}

      {showAddGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
          onClick={() => setShowAddGuide(false)}
        >
          <div
            className="flex w-full max-w-lg flex-col gap-4 rounded-2xl bg-slate-900 p-6 ring-1 ring-slate-700"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-50">새 기기 추가 방법 (초보자용 3단계)</h2>
              <button
                type="button"
                onClick={() => setShowAddGuide(false)}
                className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-700"
              >
                ✕ 닫기
              </button>
            </div>
            <ol className="flex flex-col gap-3 text-sm text-slate-300">
              <li className="rounded-lg bg-slate-950/70 p-3 ring-1 ring-slate-800">
                <div className="font-semibold text-sky-300">1단계 · 같은 Wi-Fi 연결</div>
                <p className="mt-1 text-xs text-slate-400">
                  새 기기 전원을 켜고, 이 관제 PC와 <strong>같은 Wi-Fi</strong>에 연결해 주세요.
                </p>
              </li>
              <li className="rounded-lg bg-slate-950/70 p-3 ring-1 ring-slate-800">
                <div className="font-semibold text-sky-300">2단계 · USB 케이블 연결 후 아래 버튼 클릭</div>
                <p className="mt-1 text-xs text-slate-400">
                  기기 화면이 켜진 상태에서 USB로 PC에 꽂고(헤드셋 내 &lsquo;USB 디버깅 허용&rsquo; 창이 뜨면{' '}
                  <strong>항상 허용</strong>), 아래에서 기기 이름을 정해 바로 등록하세요.
                </p>
              </li>
              <li className="rounded-lg bg-slate-950/70 p-3 ring-1 ring-slate-800">
                <div className="font-semibold text-sky-300">3단계 · 등록 완료 후 USB 분리</div>
                <p className="mt-1 text-xs text-slate-400">
                  완료 메시지가 뜨면 USB를 뽑습니다. 잠시 후 이 대시보드에 자동으로 카드가 나타납니다!
                  (또는 폴더의 <code className="rounded bg-slate-800 px-1 text-slate-200">scripts\add-quest.bat</code> 실행)
                </p>
              </li>
            </ol>

            <div className="rounded-lg bg-amber-400/10 p-3 text-xs text-amber-200 ring-1 ring-amber-400/25">
              <div className="font-semibold text-amber-300">현장 운영 주의사항</div>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-amber-100/90">
                <li>
                  <strong>Wi-Fi 변경 시:</strong> 기기 IP가 바뀌는 것은 무관하지만, <strong>관제 PC의 IP</strong>가
                  바뀌면 USB로 다시 등록해야 합니다. 전용 공유기에서 PC IP를 고정해 두면 재등록이 필요 없습니다.
                </li>
                <li>
                  <strong>인터넷 없는 환경:</strong> 로컬 공유기만으로도 동작합니다. 기기에서 &lsquo;인터넷 연결
                  없음&rsquo; 알림이 뜨면 <strong>연결 유지</strong>를 선택하세요.
                </li>
                <li>
                  <strong>재부팅 후:</strong> 기기를 껐다 켜도 Agent는 자동 접속되지만, 무선 ADB 폴백(외부 앱 미러링 등)은
                  보안상 초기화되므로 필요 시 USB로 다시 등록해 주세요.
                </li>
              </ul>
            </div>

            <div className="flex flex-col gap-2 border-t border-slate-800 pt-3">
              <div className="flex flex-wrap gap-2">
                <input
                  value={newAlias}
                  onChange={(e) => setNewAlias(e.target.value)}
                  placeholder="기기 이름 (예: Quest-03, 비우면 자동)"
                  className="min-w-[12rem] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-sky-400"
                />
                <button
                  type="button"
                  disabled={!connected || provisioning}
                  onClick={async () => {
                    setProvisioning(true);
                    setProvisionRes(null);
                    try {
                      const res = await provisionUsb(newAlias);
                      setProvisionRes(res);
                      if (res.ok) setNewAlias('');
                    } finally {
                      setProvisioning(false);
                    }
                  }}
                  className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
                >
                  {provisioning ? '등록 진행 중…' : '🔌 USB 연결된 기기 바로 등록'}
                </button>
              </div>
              {provisionRes && (
                <div
                  className={`rounded-lg px-3 py-2 text-xs ring-1 ${
                    provisionRes.ok
                      ? 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/30'
                      : 'bg-rose-500/10 text-rose-300 ring-rose-500/30'
                  }`}
                >
                  {provisionRes.message}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
