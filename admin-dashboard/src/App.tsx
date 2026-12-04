import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CommandRequest, DeviceSnapshot } from '@protocol';
import ApkDeployModal from './components/ApkDeployModal';
import BulkControlBar, { type WebXrAppInfo } from './components/BulkControlBar';
import DeviceCard from './components/DeviceCard';
import DeviceTile from './components/DeviceTile';
import EnvPresetModal, { type PresetsSnapshot, type WifiPresetItem } from './components/EnvPresetModal';
import type { FrameViewMode } from './components/FrameView';
import GridControl from './components/GridControl';
import GroupSection from './components/GroupSection';
import KpiBar from './components/KpiBar';
import MirrorModal from './components/MirrorModal';
import ResultsPanel from './components/ResultsPanel';
import WirelessAdbPanel from './components/WirelessAdbPanel';
import { useAdbStatus } from './hooks/useAdbStatus';
import {
  API_URL,
  useQuestSocket,
  type HostWifiInfo,
  type InstalledApp,
  type ProvisionResult,
  type WifiProvisionInput,
} from './hooks/useQuestSocket';
import {
  clampCols,
  resolveGridLayout,
  type GridConfig,
  type GridPreset,
} from './lib/gridLayout';
import { groupDevices, type ProfileInfo } from './lib/groups';
import { isWarnDevice, linkState, warnReasons } from './lib/status';

type FilterMode = 'all' | 'online' | 'offline' | 'warn';
type SortMode = 'name' | 'attention' | 'battery';
type ViewMode = 'screen' | 'detail';
type ThemeMode = 'navy' | 'light' | 'dark';
type StreamQuality = 'hotspot' | 'standard' | 'high';

const GRID_MIRROR_PRESETS: Record<
  StreamQuality,
  { enabled: true; fps: number; width: number; height: number; quality: number }
> = {
  hotspot: { enabled: true, fps: 5, width: 384, height: 216, quality: 35 },
  standard: { enabled: true, fps: 8, width: 480, height: 270, quality: 45 },
  high: { enabled: true, fps: 12, width: 640, height: 360, quality: 55 },
};

const INSPECT_MIRROR_PRESETS: Record<
  StreamQuality,
  { enabled: true; fps: number; width: number; height: number; quality: number }
> = {
  hotspot: { enabled: true, fps: 15, width: 960, height: 540, quality: 48 },
  standard: { enabled: true, fps: 24, width: 1280, height: 720, quality: 55 },
  high: { enabled: true, fps: 30, width: 1280, height: 720, quality: 65 },
};

const VIEW_KEY = 'questmdm.viewMode';
const SORT_KEY = 'questmdm.sortMode';
const THEME_KEY = 'questmdm.theme';
const MIRROR_KEY = 'questmdm.gridMirror';
const FRAME_MODE_KEY = 'questmdm.frameMode';
const STREAM_QUALITY_KEY = 'questmdm.streamQuality';
const TOP_COLLAPSED_KEY = 'questmdm.topCollapsed';
const FOCUS_MODE_KEY = 'questmdm.focusMode';
const GRID_PRESET_KEY = 'questmdm.gridPreset';
const GRID_COLS_KEY = 'questmdm.gridCols';

function readIntStorage(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? clampCols(parsed) : fallback;
  } catch {
    return fallback;
  }
}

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

function isStereoFrameMode(m: FrameViewMode): boolean {
  return m === 'blend' || m === 'sbs';
}

function useNow(intervalMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNow(Date.now());
    }, intervalMs);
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
    syncUsbWifi,
    fetchHostWifi,
    removeDevice,
    clearFrames,
    dismissResult,
  } = useQuestSocket();
  const { status: adbStatus, byIp: adbByIp, refresh: refreshAdb } = useAdbStatus(API_URL, connected);
  const now = useNow();

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [gridMirror, setGridMirror] = useState<boolean>(
    () => readStorage<'on' | 'off'>(MIRROR_KEY, ['on', 'off'], 'off') === 'on',
  );
  const autoResumedMirror = useRef(false);
  const [inspectSerial, setInspectSerial] = useState<string | null>(null);
  const [showAddGuide, setShowAddGuide] = useState(false);
  const [showApkDeploy, setShowApkDeploy] = useState(false);
  const [showEnvPresets, setShowEnvPresets] = useState(false);
  const [savedWifiPresets, setSavedWifiPresets] = useState<WifiPresetItem[]>([]);
  const [newAlias, setNewAlias] = useState('');
  const [provisionSerial, setProvisionSerial] = useState('');
  const [provisioning, setProvisioning] = useState(false);
  const [provisionRes, setProvisionRes] = useState<ProvisionResult | null>(null);
  const [syncWifiEnabled, setSyncWifiEnabled] = useState(true);
  const [wifiSsid, setWifiSsid] = useState(() => {
    try {
      return window.localStorage.getItem('questmdm.wifiSsid') ?? '';
    } catch {
      return '';
    }
  });
  const [wifiPassword, setWifiPassword] = useState('');
  const [wifiSecurity, setWifiSecurity] = useState<'open' | 'wpa2' | 'wpa3'>('wpa2');
  const [showWifiPw, setShowWifiPw] = useState(false);
  const [hostWifiInfo, setHostWifiInfo] = useState<HostWifiInfo | null>(null);
  const [loadingHostWifi, setLoadingHostWifi] = useState(false);
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [webXrApps, setWebXrApps] = useState<WebXrAppInfo[]>([]);
  const [profiles, setProfiles] = useState<ProfileInfo[]>([]);
  const [latestAgentVersion, setLatestAgentVersion] = useState<string>('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [sortMode, setSortMode] = useState<SortMode>(() =>
    readStorage<SortMode>(SORT_KEY, ['name', 'attention', 'battery'], 'name'),
  );
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    readStorage<ViewMode>(VIEW_KEY, ['screen', 'detail'], 'screen'),
  );
  const [theme, setTheme] = useState<ThemeMode>(() =>
    readStorage<ThemeMode>(THEME_KEY, ['navy', 'light', 'dark'], 'navy'),
  );
  const [frameMode, setFrameMode] = useState<FrameViewMode>(() =>
    readStorage<FrameViewMode>(FRAME_MODE_KEY, ['crop', 'blend', 'mono', 'sbs'], 'crop'),
  );
  const [streamQuality, setStreamQuality] = useState<StreamQuality>(() =>
    readStorage<StreamQuality>(STREAM_QUALITY_KEY, ['hotspot', 'standard', 'high'], 'hotspot'),
  );
  const [showDetails, setShowDetails] = useState(false);
  const [topCollapsed, setTopCollapsed] = useState<boolean>(
    () => readStorage<'on' | 'off'>(TOP_COLLAPSED_KEY, ['on', 'off'], 'off') === 'on',
  );
  const [focusMode, setFocusMode] = useState<boolean>(
    () => readStorage<'on' | 'off'>(FOCUS_MODE_KEY, ['on', 'off'], 'off') === 'on',
  );
  const [showFocusControls, setShowFocusControls] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );
  const [gridConfig, setGridConfig] = useState<GridConfig>(() => ({
    preset: readStorage<GridPreset>(GRID_PRESET_KEY, ['fit', 'auto', 'col'], 'auto'),
    columns: readIntStorage(GRID_COLS_KEY, 5),
  }));
  const prevGridBeforeFocus = useRef<GridPreset | null>(null);
  const topChromeRef = useRef<HTMLDivElement | null>(null);
  const gridWrapRef = useRef<HTMLDivElement | null>(null);
  const [gridViewport, setGridViewport] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? Math.max(300, window.innerWidth - 32) : 1880,
    height: typeof window !== 'undefined' ? Math.max(260, window.innerHeight - 120) : 840,
  }));
  const autoFetchedApps = useRef(false);
  const fetchedProfiles = useRef(false);

  useEffect(() => {
    writeStorage(VIEW_KEY, viewMode);
  }, [viewMode]);

  useEffect(() => {
    writeStorage(SORT_KEY, sortMode);
  }, [sortMode]);

  useEffect(() => {
    writeStorage(THEME_KEY, theme);
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    writeStorage(MIRROR_KEY, gridMirror ? 'on' : 'off');
  }, [gridMirror]);

  useEffect(() => {
    writeStorage(FRAME_MODE_KEY, frameMode);
  }, [frameMode]);

  useEffect(() => {
    writeStorage(STREAM_QUALITY_KEY, streamQuality);
  }, [streamQuality]);

  useEffect(() => {
    writeStorage(TOP_COLLAPSED_KEY, topCollapsed ? 'on' : 'off');
  }, [topCollapsed]);

  useEffect(() => {
    writeStorage(FOCUS_MODE_KEY, focusMode ? 'on' : 'off');
  }, [focusMode]);

  useEffect(() => {
    writeStorage(GRID_PRESET_KEY, gridConfig.preset);
    writeStorage(GRID_COLS_KEY, String(gridConfig.columns));
  }, [gridConfig]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && showFocusControls) {
        setShowFocusControls(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showFocusControls]);

  const enterFocusMode = useCallback(() => {
    setShowFocusControls(false);
    setGridConfig((prev) => {
      if (prev.preset === 'auto') {
        prevGridBeforeFocus.current = 'auto';
        return { ...prev, preset: 'fit' };
      }
      prevGridBeforeFocus.current = null;
      return prev;
    });
    setFocusMode(true);
    window.scrollTo({ top: 0 });
  }, []);

  const exitFocusMode = useCallback(() => {
    setShowFocusControls(false);
    setFocusMode(false);
    if (prevGridBeforeFocus.current === 'auto') {
      const restore = prevGridBeforeFocus.current;
      prevGridBeforeFocus.current = null;
      setGridConfig((prev) => (prev.preset === 'fit' ? { ...prev, preset: restore } : prev));
    }
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      /* 브라우저 정책에 의해 차단된 경우 무시 */
    }
  }, []);

  // 새로고침/재연결 시 화면 모니터링이 켜져 있었다면 자동으로 재개
  useEffect(() => {
    if (!connected) {
      autoResumedMirror.current = false;
      return;
    }
    if (!gridMirror || autoResumedMirror.current) return;
    if (!devices.some((d) => d.agentConnected)) return;
    autoResumedMirror.current = true;
    void sendCommand({
      target: 'ALL',
      action: 'SET_MIRROR',
      params: { ...GRID_MIRROR_PRESETS[streamQuality], stereo: isStereoFrameMode(frameMode) },
    });
  }, [connected, gridMirror, devices, sendCommand, streamQuality, frameMode]);

  // 목록에서 사라진 기기가 선택에 남지 않도록 정리
  useEffect(() => {
    setSelected((prev) => {
      const known = new Set(devices.map((d) => d.serial));
      const next = new Set([...prev].filter((s) => known.has(s)));
      return next.size === prev.size ? prev : next;
    });
  }, [devices]);

  // 프로파일 목록 및 최신 Agent 버전 1회 로드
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
    void fetch(`${API_URL}/api/health`)
      .then((res) => (res.ok ? (res.json() as Promise<{ latestAgentVersion?: string }>) : null))
      .then((data) => {
        if (data?.latestAgentVersion) setLatestAgentVersion(data.latestAgentVersion);
      })
      .catch(() => {
        /* ignore */
      });
    void fetch(`${API_URL}/api/webxr-apps`)
      .then((res) => (res.ok ? (res.json() as Promise<{ apps?: WebXrAppInfo[] }>) : null))
      .then((data) => {
        if (Array.isArray(data?.apps)) setWebXrApps(data.apps);
      })
      .catch(() => {
        /* ignore */
      });
    void fetch(`${API_URL}/api/presets`)
      .then((res) => (res.ok ? (res.json() as Promise<PresetsSnapshot>) : null))
      .then((data) => {
        if (Array.isArray(data?.wifiPresets)) setSavedWifiPresets(data.wifiPresets);
      })
      .catch(() => {
        /* ignore */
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

  const changeFrameMode = (next: FrameViewMode) => {
    const prevStereo = isStereoFrameMode(frameMode);
    const nextStereo = isStereoFrameMode(next);
    setFrameMode(next);
    if (prevStereo !== nextStereo && gridMirror && !inspectSerial) {
      void sendCommand({
        target: 'ALL',
        action: 'SET_MIRROR',
        params: { ...GRID_MIRROR_PRESETS[streamQuality], stereo: nextStereo },
      });
    }
  };

  const changeStreamQuality = (next: StreamQuality) => {
    setStreamQuality(next);
    const stereo = isStereoFrameMode(frameMode);
    if (inspectSerial) {
      void sendCommand({
        target: inspectSerial,
        action: 'SET_MIRROR',
        params: { ...INSPECT_MIRROR_PRESETS[next], stereo },
      });
    } else if (gridMirror) {
      void sendCommand({
        target: 'ALL',
        action: 'SET_MIRROR',
        params: { ...GRID_MIRROR_PRESETS[next], stereo },
      });
    }
  };

  const toggleGridMirror = () => {
    const next = !gridMirror;
    setGridMirror(next);
    if (!next) clearFrames();
    send({
      action: 'SET_MIRROR',
      params: next ? { ...GRID_MIRROR_PRESETS[streamQuality], stereo: isStereoFrameMode(frameMode) } : { enabled: false },
    });
  };

  const openInspect = (serial: string) => {
    if (!gridMirror) clearFrames(serial);
    setInspectSerial(serial);
    // 핫스팟/다중 기기 대역폭 집중: 확대 보기 동안 나머지 기기 스트림 일시 중지
    if (gridMirror) {
      const others = devices.filter((d) => d.serial !== serial && d.status === 'ONLINE').map((d) => d.serial);
      if (others.length > 0) {
        void sendCommand({ target: others, action: 'SET_MIRROR', params: { enabled: false } });
      }
    }
    void sendCommand({
      target: serial,
      action: 'SET_MIRROR',
      params: { ...INSPECT_MIRROR_PRESETS[streamQuality], stereo: isStereoFrameMode(frameMode) },
    });
  };

  const closeInspect = () => {
    if (!inspectSerial) return;
    const serial = inspectSerial;
    setInspectSerial(null);
    if (!gridMirror) clearFrames(serial);
    if (gridMirror) {
      void sendCommand({
        target: 'ALL',
        action: 'SET_MIRROR',
        params: { ...GRID_MIRROR_PRESETS[streamQuality], stereo: isStereoFrameMode(frameMode) },
      });
    } else {
      void sendCommand({
        target: serial,
        action: 'SET_MIRROR',
        params: { enabled: false },
      });
    }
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

  const usbDevices = adbStatus?.usbDevices ?? [];
  const readyUsbDevices = useMemo(() => usbDevices.filter((u) => u.state === 'device'), [usbDevices]);
  const unauthUsbDevices = useMemo(() => usbDevices.filter((u) => u.state !== 'device'), [usbDevices]);
  const deviceMap = useMemo(() => new Map(devices.map((d) => [d.serial, d])), [devices]);
  const actionableUsbDevices = useMemo(
    () =>
      readyUsbDevices.filter((u) => {
        const ex = deviceMap.get(u.serial);
        return !ex || !ex.agentConnected || (latestAgentVersion !== '' && ex.agentVersion !== latestAgentVersion);
      }),
    [readyUsbDevices, deviceMap, latestAgentVersion],
  );
  const usbSummary = useMemo(() => {
    let needsRegister = 0;
    let needsUpdate = 0;
    for (const u of actionableUsbDevices) {
      const existing = deviceMap.get(u.serial);
      if (!existing || !existing.agentConnected) {
        needsRegister++;
      } else {
        needsUpdate++;
      }
    }
    return { needsRegister, needsUpdate };
  }, [actionableUsbDevices, deviceMap]);

  useEffect(() => {
    const pool = actionableUsbDevices.length > 0 ? actionableUsbDevices : readyUsbDevices;
    if (pool.length === 0) {
      setProvisionSerial('');
      return;
    }
    if (!provisionSerial || !pool.some((u) => u.serial === provisionSerial)) {
      setProvisionSerial(pool[0].serial);
    }
  }, [actionableUsbDevices, readyUsbDevices, provisionSerial]);

  const loadHostWifi = useCallback(async () => {
    setLoadingHostWifi(true);
    try {
      const info = await fetchHostWifi();
      setHostWifiInfo(info);
      if (info?.ok && info.ssid) {
        setWifiSsid(info.ssid);
        setWifiPassword(info.password ?? '');
        setWifiSecurity(info.security ?? 'wpa2');
        setSyncWifiEnabled(true);
      }
    } finally {
      setLoadingHostWifi(false);
    }
  }, [fetchHostWifi]);

  const buildWifiPayload = (): WifiProvisionInput | undefined => {
    const clean = wifiSsid.trim();
    if (!clean) return undefined;
    writeStorage('questmdm.wifiSsid', clean);
    return {
      ssid: clean,
      password: wifiPassword,
      security: wifiPassword ? wifiSecurity : 'open',
    };
  };

  const refreshSavedPresets = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/presets`);
      if (res.ok) {
        const data = (await res.json()) as PresetsSnapshot;
        setSavedWifiPresets(data.wifiPresets);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const openProvisionModal = () => {
    setProvisionRes(null);
    setShowAddGuide(true);
    void refreshAdb(true);
    void loadHostWifi().then(() => refreshSavedPresets());
  };

  const openApkDeployModal = () => {
    setShowFocusControls(false);
    setShowApkDeploy(true);
    void refreshAdb(true);
  };

  const openEnvPresetsModal = () => {
    setShowFocusControls(false);
    setShowEnvPresets(true);
    void refreshAdb(true);
    void refreshSavedPresets();
  };

  const outdatedAgentCount = useMemo(
    () =>
      latestAgentVersion
        ? devices.filter((d) => d.agentConnected && d.agentVersion !== latestAgentVersion).length
        : 0,
    [devices, latestAgentVersion],
  );

  const runSyncWifiOnly = async () => {
    const wifi = buildWifiPayload();
    if (!wifi) return;
    setProvisioning(true);
    setProvisionRes(null);
    try {
      const targets = readyUsbDevices;
      if (targets.length > 1) {
        let okCount = 0;
        const msgs: string[] = [];
        for (const u of targets) {
          const res = await syncUsbWifi(wifi, u.serial);
          if (res.ok) okCount++;
          msgs.push(`${u.serial}: ${res.deviceWifiIp ?? res.message}`);
        }
        setProvisionRes({
          ok: okCount === targets.length,
          message: `USB 기기 Wi-Fi 일괄 변경 (${okCount}/${targets.length}대 성공) — ${msgs.join(' | ')}`,
        });
      } else {
        const res = await syncUsbWifi(wifi, provisionSerial || readyUsbDevices[0]?.serial || undefined);
        setProvisionRes(res);
      }
      await refreshAdb(true);
    } finally {
      setProvisioning(false);
    }
  };

  const runProvision = async (targetSerial?: string) => {
    setProvisioning(true);
    setProvisionRes(null);
    try {
      const wifi = syncWifiEnabled ? buildWifiPayload() : undefined;
      const res = await provisionUsb(newAlias, targetSerial || provisionSerial || undefined, wifi);
      setProvisionRes(res);
      if (res.ok) setNewAlias('');
      await refreshAdb(true);
    } finally {
      setProvisioning(false);
    }
  };

  const runProvisionAll = async () => {
    const targets = actionableUsbDevices.length > 0 ? actionableUsbDevices : readyUsbDevices;
    if (targets.length === 0) return;
    setProvisioning(true);
    setProvisionRes(null);
    const wifi = syncWifiEnabled ? buildWifiPayload() : undefined;
    let okCount = 0;
    const msgs: string[] = [];
    try {
      for (const u of targets) {
        const res = await provisionUsb(undefined, u.serial, wifi);
        if (res.ok) okCount++;
        msgs.push(`${u.serial}: ${res.ok ? res.alias ?? '완료' : res.message}`);
      }
      setProvisionRes({
        ok: okCount === targets.length,
        message: `일괄 등록 결과 (${okCount}/${targets.length}대 성공) — ${msgs.join(' | ')}`,
      });
      await refreshAdb(true);
    } finally {
      setProvisioning(false);
    }
  };

  const measureGridViewport = useCallback(() => {
    const el = gridWrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const docTop = Math.max(0, rect.top + window.scrollY);
    const bottomPad = focusMode ? 8 : 14;
    const nextW = Math.max(240, Math.floor(el.clientWidth));
    const nextH = Math.max(220, Math.floor(window.innerHeight - docTop - bottomPad - 4));
    setGridViewport((prev) =>
      Math.abs(prev.width - nextW) <= 1 && Math.abs(prev.height - nextH) <= 1
        ? prev
        : { width: nextW, height: nextH },
    );
  }, [focusMode]);

  useEffect(() => {
    measureGridViewport();
    const ro = new ResizeObserver(() => measureGridViewport());
    if (topChromeRef.current) ro.observe(topChromeRef.current);
    if (gridWrapRef.current) ro.observe(gridWrapRef.current);
    window.addEventListener('resize', measureGridViewport);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measureGridViewport);
    };
  }, [
    measureGridViewport,
    focusMode,
    topCollapsed,
    viewMode,
    visibleDevices.length,
    Boolean(lastRun || error),
    unauthUsbDevices.length,
    actionableUsbDevices.length,
  ]);

  const effectiveScreenView = focusMode || viewMode === 'screen';

  const computedGrid = useMemo(
    () =>
      resolveGridLayout({
        config: gridConfig,
        deviceCount: visibleDevices.length,
        availW: gridViewport.width,
        availH: gridViewport.height,
        focusMode,
        viewMode,
      }),
    [gridConfig, visibleDevices.length, gridViewport.width, gridViewport.height, focusMode, viewMode],
  );

  const singleVerifiedGroup =
    groups.length === 1 && groups[0].id === 'ALL' && groups[0].verified;
  const flattenScreenGrid =
    effectiveScreenView && (focusMode || gridConfig.preset === 'fit' || singleVerifiedGroup);

  const renderTile = (d: DeviceSnapshot) => (
    <DeviceTile
      key={d.serial}
      device={d}
      frameStore={frameStore}
      gridMirror={gridMirror}
      frameMode={frameMode}
      latestAgentVersion={latestAgentVersion}
      compact={computedGrid.compact}
      essentialOnly={focusMode}
      tileHeightPx={computedGrid.tileHeightPx}
      selected={selected.has(d.serial)}
      now={now}
      onToggle={toggle}
      onInspect={openInspect}
    />
  );

  const wideLayout = focusMode || gridConfig.preset === 'fit' || (computedGrid.columns ?? 0) >= 6;

  return (
    <div
      className={[
        'mx-auto flex min-h-screen w-full flex-col',
        wideLayout ? 'max-w-none' : 'max-w-[2400px]',
        focusMode ? 'gap-1.5 px-2.5 py-1.5' : 'gap-2 px-3.5 py-2.5 sm:px-5',
      ].join(' ')}
    >
      <div ref={topChromeRef} className="relative flex flex-col gap-2">
        {focusMode ? (
          <>
            <header className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-slate-900/90 px-2.5 py-1 text-[11px] shadow-sm ring-1 ring-slate-800 backdrop-blur-sm">
              <div className="flex items-center gap-1.5">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    connected ? 'bg-emerald-400' : 'animate-pulse bg-rose-500'
                  }`}
                  title={connected ? '관제 서버 연결됨' : '서버 재연결 중…'}
                />
                <span className="font-bold text-slate-100">집중 관제</span>
                <span className="rounded bg-slate-950/80 px-1.5 py-0.5 font-semibold tabular-nums text-emerald-300 ring-1 ring-slate-800">
                  온라인 {stats.online}/{stats.total}
                </span>
                {stats.warn > 0 && (
                  <button
                    type="button"
                    onClick={() => setFilter((f) => (f === 'warn' ? 'all' : 'warn'))}
                    className={`rounded px-1.5 py-0.5 font-semibold tabular-nums transition ${
                      filter === 'warn'
                        ? 'bg-amber-400 text-slate-950'
                        : 'bg-amber-400/20 text-amber-300 ring-1 ring-amber-400/40 hover:bg-amber-400/30'
                    }`}
                  >
                    ⚠ 주의 {stats.warn}
                  </button>
                )}
                {selected.size > 0 && (
                  <span className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 font-semibold text-sky-300 ring-1 ring-sky-400/40">
                    선택 {selected.size}대
                    <button
                      type="button"
                      onClick={() => setSelected(new Set())}
                      className="text-[10px] text-slate-300 hover:text-white"
                      title="선택 해제"
                    >
                      ✕
                    </button>
                  </span>
                )}
              </div>

              <div className="flex rounded-lg bg-slate-950/80 p-0.5 ring-1 ring-slate-800">
                {(['all', 'online', 'offline', 'warn'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFilter(f)}
                    className={`rounded px-1.5 py-0.5 font-medium transition ${
                      filter === f ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {f === 'all' ? '전체' : f === 'online' ? '온라인' : f === 'offline' ? '오프라인' : '주의'}
                  </button>
                ))}
              </div>

              <div className="flex rounded-lg bg-slate-950/80 p-0.5 ring-1 ring-slate-800">
                {(['name', 'attention', 'battery'] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setSortMode(s)}
                    className={`rounded px-1.5 py-0.5 font-medium transition ${
                      sortMode === s ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {s === 'name' ? '이름순' : s === 'attention' ? '문제순' : '배터리순'}
                  </button>
                ))}
              </div>

              <GridControl
                config={gridConfig}
                resolvedColumns={computedGrid.columns}
                onChange={setGridConfig}
              />

              <div className="hidden rounded-lg bg-slate-950/80 p-0.5 ring-1 ring-slate-800 xl:flex">
                {(['crop', 'blend', 'mono', 'sbs'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => changeFrameMode(m)}
                    className={`rounded px-1.5 py-0.5 font-medium transition ${
                      frameMode === m ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {m === 'crop' ? '크롭' : m === 'blend' ? '합성' : m === 'mono' ? '단안' : '양안'}
                  </button>
                ))}
              </div>

              <div className="ml-auto flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  disabled={!connected || targetCount === 0 || busy}
                  onClick={toggleGridMirror}
                  className={`rounded-md px-2 py-0.5 font-semibold transition disabled:opacity-40 ${
                    gridMirror
                      ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                      : 'bg-slate-800 text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700'
                  }`}
                >
                  {gridMirror ? '📺 모니터링 켜짐' : '📺 모니터링'}
                </button>
                <button
                  type="button"
                  disabled={!connected || targetCount === 0 || busy}
                  onClick={() =>
                    send({
                      action: 'SET_ATTENTION',
                      params: { enabled: true, message: '잠시 대기해 주세요\n강사의 안내를 따라주세요' },
                    })
                  }
                  className="rounded-md bg-sky-500/20 px-2 py-0.5 font-medium text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-500/30 disabled:opacity-40"
                >
                  ⏸ 집중
                </button>
                <button
                  type="button"
                  disabled={!connected || targetCount === 0 || busy}
                  onClick={() => send({ action: 'SET_ATTENTION', params: { enabled: false } })}
                  className="rounded-md bg-slate-800 px-2 py-0.5 font-medium text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
                >
                  재개
                </button>
                <button
                  type="button"
                  onClick={() =>
                    selected.size === visibleDevices.length && visibleDevices.length > 0
                      ? setSelected(new Set())
                      : setSelected(new Set(visibleDevices.map((d) => d.serial)))
                  }
                  className="rounded-md bg-slate-800 px-2 py-0.5 font-medium text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700"
                >
                  {selected.size === visibleDevices.length && visibleDevices.length > 0 ? '선택해제' : '전체선택'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowFocusControls((v) => !v)}
                  className={`rounded-md px-2 py-0.5 font-medium ring-1 transition ${
                    showFocusControls
                      ? 'bg-sky-500 text-slate-950 ring-sky-400'
                      : 'bg-slate-800 text-sky-300 ring-slate-700 hover:bg-slate-700'
                  }`}
                  title="집중 모드를 유지한 채 일괄 제어판을 팝업으로 열기"
                >
                  ⚙ 일괄제어
                </button>
                <button
                  type="button"
                  onClick={() => void toggleFullscreen()}
                  className="rounded-md bg-slate-800 px-2 py-0.5 font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
                  title="브라우저 주소창·작업표시줄까지 숨겨 모니터 전체 활용"
                >
                  {isFullscreen ? '⛶ 창모드' : '⛶ 전체화면'}
                </button>
                <button
                  type="button"
                  onClick={exitFocusMode}
                  className="rounded-md bg-amber-400/90 px-2 py-0.5 font-semibold text-slate-950 hover:bg-amber-300"
                  title="기본 대시보드 레이아웃으로 복귀"
                >
                  ✕ 기본 화면
                </button>
              </div>
            </header>

            {(lastRun || error) && (
              <div className="flex items-center gap-2 rounded-lg bg-slate-900/95 px-3 py-1 text-[11px] ring-1 ring-slate-700">
                {error ? (
                  <span className="truncate text-rose-300">오류: {error}</span>
                ) : lastRun ? (
                  <>
                    <span className="font-semibold text-slate-200">{lastRun.action} 완료</span>
                    <span className="text-emerald-300">
                      성공 {lastRun.results.filter((r) => r.success).length}
                    </span>
                    {lastRun.results.some((r) => !r.success) && (
                      <span className="text-rose-400">
                        실패 {lastRun.results.filter((r) => !r.success).length}
                      </span>
                    )}
                  </>
                ) : null}
                <button
                  type="button"
                  onClick={dismissResult}
                  className="ml-auto text-slate-400 hover:text-slate-200"
                >
                  닫기 ✕
                </button>
              </div>
            )}

            {showFocusControls && (
              <>
                <div
                  className="fixed inset-0 z-20 bg-black/30"
                  onClick={() => setShowFocusControls(false)}
                />
                <div className="absolute inset-x-0 top-full z-30 mt-1.5 rounded-xl bg-slate-950/95 p-1 shadow-2xl ring-1 ring-sky-400/40 backdrop-blur-md">
                  <BulkControlBar
                    targetLabel={targetLabel}
                    targetCount={targetCount}
                    busy={busy}
                    disabled={!connected}
                    gridMirror={gridMirror}
                    apps={apps}
                    webXrApps={webXrApps}
                    onToggleGridMirror={toggleGridMirror}
                    onFetchApps={handleFetchApps}
                    onSend={send}
                    onOpenApkDeploy={openApkDeployModal}
                    onOpenEnvPresets={openEnvPresetsModal}
                  />
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <header className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-slate-900/80 px-3.5 py-2 shadow-sm ring-1 ring-slate-800 backdrop-blur-sm">
              <div className="flex flex-wrap items-center gap-2.5">
                <img
                  src={theme === 'light' ? '/CI_HD현대_753-198.png' : '/CI_HD현대_753-198_WH.png'}
                  alt="HD현대"
                  className="h-5 w-auto shrink-0 object-contain"
                />
                <span className="hidden h-4 w-px bg-slate-700/70 sm:block" />
                <h1 className="text-sm font-bold tracking-tight text-slate-50 sm:text-base">XR Fleet 관제</h1>
                <span className="inline-flex items-center gap-1 rounded-full bg-slate-950/70 px-2 py-0.5 text-[11px] font-medium text-slate-300 ring-1 ring-slate-800">
                  <span
                    className={`h-2 w-2 rounded-full ${connected ? 'bg-emerald-400' : 'animate-pulse bg-rose-500'}`}
                  />
                  {connected ? '연결됨' : '재연결…'}
                </span>
                {latestAgentVersion && (
                  <span
                    className="rounded-full bg-slate-950/70 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-800"
                    title="관제 서버가 보유한 최신 Agent APK 버전"
                  >
                    v{latestAgentVersion}
                  </span>
                )}
                <button
                  type="button"
                  onClick={openProvisionModal}
                  className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-700 transition hover:bg-slate-700"
                >
                  + USB 등록{usbDevices.length > 0 ? ` (${usbDevices.length})` : ''}
                </button>
                <button
                  type="button"
                  onClick={openApkDeployModal}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 transition ${
                    outdatedAgentCount > 0
                      ? 'bg-emerald-500/20 text-emerald-300 ring-emerald-400/50 hover:bg-emerald-500/30'
                      : 'bg-slate-800 text-emerald-300 ring-slate-700 hover:bg-slate-700'
                  }`}
                  title="USB 연결 및 무선 ADB 기기 전체에 APK를 병렬 설치하거나 Agent를 무선 업데이트합니다"
                >
                  📦 APK 배포{outdatedAgentCount > 0 ? ` · Agent(${outdatedAgentCount})` : ''}
                </button>
                <button
                  type="button"
                  onClick={openEnvPresetsModal}
                  className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-amber-300 ring-1 ring-slate-700 transition hover:bg-slate-700"
                  title="기억된 Wi-Fi·핫스팟·관제 PC 목록에서 선택해 무선 일괄 전환하거나 기기에 미리 저장합니다"
                >
                  📡 망·PC 프리셋{savedWifiPresets.length > 0 ? ` (${savedWifiPresets.length})` : ''}
                </button>
                <div className="flex rounded-md bg-slate-950/70 p-0.5 ring-1 ring-slate-800">
                  {(['navy', 'light', 'dark'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTheme(t)}
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium transition ${
                        theme === t ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {t === 'navy' ? '네이비' : t === 'light' ? '라이트' : '다크'}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setTopCollapsed((v) => !v)}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 transition ${
                    topCollapsed
                      ? 'bg-sky-500/20 text-sky-300 ring-sky-400/50 hover:bg-sky-500/30'
                      : 'bg-slate-800 text-slate-300 ring-slate-700 hover:bg-slate-700'
                  }`}
                  title="일괄 제어판 및 무선 ADB 패널 접기/펼치기"
                >
                  {topCollapsed ? '▾ 상단 펼치기' : '▴ 상단 숨김'}
                </button>
                <button
                  type="button"
                  onClick={enterFocusMode}
                  className="rounded-md bg-sky-500 px-2.5 py-0.5 text-[11px] font-semibold text-slate-950 transition hover:bg-sky-400"
                  title="화면과 배터리 등 필수 정보만 한 모니터에 꽉 채워 보는 집중 관제 모드"
                >
                  🖥 집중 모드
                </button>
              </div>
              <KpiBar
                total={stats.total}
                online={stats.online}
                adbConnected={stats.adbConnected}
                mirroring={stats.mirroring}
                kiosk={stats.kiosk}
              />
            </header>

            {!topCollapsed && (unauthUsbDevices.length > 0 || actionableUsbDevices.length > 0) && (
              <section
                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-xs ring-1 ${
                  unauthUsbDevices.length > 0 && readyUsbDevices.length === 0
                    ? 'bg-amber-400/15 text-slate-100 ring-amber-400/40'
                    : 'bg-sky-400/15 text-slate-100 ring-sky-400/40'
                }`}
              >
                <div className="truncate font-medium">
                  {unauthUsbDevices.length > 0 && readyUsbDevices.length === 0 ? (
                    <span className="text-amber-300">
                      ⚠ USB 기기({unauthUsbDevices[0].serial}) 디버깅 승인 대기 — 헤드셋 내 [항상 허용]을 눌러주세요
                    </span>
                  ) : (
                    <span className="text-sky-300">
                      🔌 USB 대상 감지 ({actionableUsbDevices.length}대):{' '}
                      {actionableUsbDevices
                        .map((u) => {
                          const ex = deviceMap.get(u.serial);
                          const tag = !ex
                            ? '신규 등록'
                            : !ex.agentConnected
                              ? '재연결 필요'
                              : `업데이트 → v${latestAgentVersion}`;
                          return `${ex?.alias ?? u.model ?? 'XR'} (${tag})`;
                        })
                        .join(', ')}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void refreshAdb(true)}
                    className="rounded-md bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
                  >
                    새로고침
                  </button>
                  <button
                    type="button"
                    onClick={openProvisionModal}
                    className="rounded-md bg-sky-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-sky-400"
                  >
                    {usbSummary.needsUpdate > 0 && usbSummary.needsRegister === 0 ? '🔄 업데이트' : '🔌 바로 등록'}
                  </button>
                </div>
              </section>
            )}

            {!topCollapsed && (
              <BulkControlBar
                targetLabel={targetLabel}
                targetCount={targetCount}
                busy={busy}
                disabled={!connected}
                gridMirror={gridMirror}
                apps={apps}
                webXrApps={webXrApps}
                onToggleGridMirror={toggleGridMirror}
                onFetchApps={handleFetchApps}
                onSend={send}
                onOpenApkDeploy={openApkDeployModal}
                onOpenEnvPresets={openEnvPresetsModal}
              />
            )}

            <ResultsPanel run={lastRun} error={error} onDismiss={dismissResult} />

            {!topCollapsed && (
              <WirelessAdbPanel
                apiUrl={API_URL}
                connected={connected}
                status={adbStatus}
                onRefresh={refreshAdb}
              />
            )}

            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
              {topCollapsed && (
                <button
                  type="button"
                  disabled={!connected || targetCount === 0 || busy}
                  onClick={toggleGridMirror}
                  className={`rounded-lg px-2.5 py-1 font-semibold transition disabled:opacity-40 ${
                    gridMirror
                      ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                      : 'bg-slate-800 text-slate-100 ring-1 ring-slate-700 hover:bg-slate-700'
                  }`}
                >
                  {gridMirror ? '📺 모니터링 켜짐' : '📺 모니터링'}
                </button>
              )}

              <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
                {(['all', 'online', 'offline', 'warn'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFilter(f)}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      filter === f ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {f === 'all'
                      ? `전체(${stats.total})`
                      : f === 'online'
                        ? `온라인(${stats.online})`
                        : f === 'offline'
                          ? `오프라인(${stats.offline})`
                          : `주의(${stats.warn})`}
                  </button>
                ))}
              </div>

              <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
                {(['name', 'attention', 'battery'] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setSortMode(s)}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      sortMode === s ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {s === 'name' ? '이름순' : s === 'attention' ? '문제 먼저' : '배터리순'}
                  </button>
                ))}
              </div>

              <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
                {(['screen', 'detail'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setViewMode(v)}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      viewMode === v ? 'bg-slate-700 text-sky-300' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {v === 'screen' ? '화면' : '상세'}
                  </button>
                ))}
              </div>

              <GridControl
                config={gridConfig}
                resolvedColumns={computedGrid.columns}
                onChange={setGridConfig}
              />

              <div className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800" title="실시간 화면 표시 방식 비교">
                {(['crop', 'blend', 'mono', 'sbs'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => changeFrameMode(m)}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      frameMode === m ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {m === 'crop' ? '중앙 크롭' : m === 'blend' ? '양안 합성' : m === 'mono' ? '단안' : '양안'}
                  </button>
                ))}
              </div>

              <div
                className="flex rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800"
                title="네트워크 환경별 미러링 대역폭 프리셋 (핫스팟=5fps 저대역폭)"
              >
                {(['hotspot', 'standard', 'high'] as const).map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => changeStreamQuality(q)}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      streamQuality === q ? 'bg-emerald-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {q === 'hotspot' ? '핫스팟' : q === 'standard' ? '표준' : '고화질'}
                  </button>
                ))}
              </div>

              {viewMode === 'detail' && (
                <button
                  type="button"
                  className={`rounded-md px-2 py-0.5 ring-1 transition ${
                    showDetails ? 'bg-slate-800 text-sky-300 ring-sky-400/50' : 'ring-slate-700 hover:text-slate-200'
                  }`}
                  onClick={() => setShowDetails((v) => !v)}
                >
                  {showDetails ? '수치 숨김' : '상세 수치'}
                </button>
              )}

              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  className="rounded-md px-2 py-0.5 ring-1 ring-slate-700 hover:text-slate-200"
                  onClick={() => setSelected(new Set(visibleDevices.map((d) => d.serial)))}
                >
                  전체 선택
                </button>
                <button
                  type="button"
                  className="rounded-md px-2 py-0.5 ring-1 ring-slate-700 hover:text-slate-200"
                  onClick={() => setSelected(new Set(devices.filter((d) => d.status === 'OFFLINE').map((d) => d.serial)))}
                >
                  오프라인만
                </button>
                <button
                  type="button"
                  className="rounded-md px-2 py-0.5 ring-1 ring-slate-700 hover:text-slate-200 disabled:opacity-40"
                  disabled={selected.size === 0}
                  onClick={() => setSelected(new Set())}
                >
                  해제
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      <div ref={gridWrapRef} className="flex flex-1 flex-col">
        {visibleDevices.length === 0 ? (
          <div className="grid flex-1 place-items-center rounded-xl border border-dashed border-slate-700 py-24 text-slate-500">
            {devices.length === 0
              ? connected
                ? '아직 접속한 기기가 없습니다'
                : '서버에 연결하는 중…'
              : '선택한 필터에 해당하는 기기가 없습니다'}
          </div>
        ) : flattenScreenGrid ? (
          <div
            className="grid"
            style={{
              gap: `${computedGrid.gapPx}px`,
              gridTemplateColumns: computedGrid.columns
                ? `repeat(${computedGrid.columns}, minmax(0, 1fr))`
                : `repeat(auto-fill, minmax(${computedGrid.minTilePx}px, 1fr))`,
            }}
          >
            {visibleDevices.map(renderTile)}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {groups.map((group) => (
              <GroupSection
                key={group.id}
                group={group}
                selected={selected}
                columns={computedGrid.columns}
                minTilePx={computedGrid.minTilePx}
                gapPx={computedGrid.gapPx}
                hideHeader={singleVerifiedGroup}
                onSelectGroup={toggleGroup}
              >
                {group.devices.map((d) =>
                  effectiveScreenView ? (
                    renderTile(d)
                  ) : (
                    <DeviceCard
                      key={d.serial}
                      device={d}
                      frameStore={frameStore}
                      adbStatus={adbStatus}
                      adbByIp={adbByIp}
                      gridMirror={gridMirror}
                      frameMode={frameMode}
                      latestAgentVersion={latestAgentVersion}
                      showDetails={showDetails}
                      selected={selected.has(d.serial)}
                      now={now}
                      onToggle={toggle}
                      onInspect={openInspect}
                      onRename={(serial, alias) =>
                        void sendCommand({ target: serial, action: 'SET_ALIAS', params: { alias } })
                      }
                      onRemove={(serial) => void removeDevice(serial)}
                    />
                  ),
                )}
              </GroupSection>
            ))}
          </div>
        )}
      </div>

      {inspectedDevice && (
        <MirrorModal
          device={inspectedDevice}
          frameStore={frameStore}
          initialFrameMode={frameMode}
          inspectParams={INSPECT_MIRROR_PRESETS[streamQuality]}
          busy={busy}
          onSend={(req) => void sendCommand({ ...req, target: inspectedDevice.serial })}
          onClose={closeInspect}
        />
      )}

      {showApkDeploy && (
        <ApkDeployModal
          apiUrl={API_URL}
          connected={connected}
          devices={devices}
          selected={selected}
          usbReadyCount={readyUsbDevices.length}
          latestAgentVersion={latestAgentVersion}
          onInstalled={() => {
            void refreshAdb(true);
            void handleFetchApps();
          }}
          onClose={() => setShowApkDeploy(false)}
        />
      )}

      {showEnvPresets && (
        <EnvPresetModal
          apiUrl={API_URL}
          connected={connected}
          devices={devices}
          selected={selected}
          usbReadyCount={readyUsbDevices.length}
          onApplied={() => {
            void refreshAdb(true);
            void refreshSavedPresets();
          }}
          onClose={() => {
            setShowEnvPresets(false);
            void refreshSavedPresets();
          }}
        />
      )}

      {showAddGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          onClick={() => setShowAddGuide(false)}
        >
          <div
            className="flex max-h-[90vh] w-full max-w-xl flex-col gap-4 overflow-y-auto rounded-2xl bg-slate-900 p-6 shadow-xl ring-1 ring-slate-700"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-slate-50">USB로 기기 등록 · 재연결</h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  새 기기 최초 등록 또는 관제 PC Wi-Fi 변경 시 USB 케이블로 10초 만에 설정합니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddGuide(false)}
                className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700"
              >
                ✕ 닫기
              </button>
            </div>

            {/* 실시간 USB 연결 감지 상태 */}
            <div className="flex flex-col gap-2 rounded-xl bg-slate-950 p-3.5 ring-1 ring-slate-800">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-200">실시간 연결 상태 확인</span>
                <button
                  type="button"
                  onClick={() => void refreshAdb(true)}
                  className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700"
                >
                  ↻ USB 다시 스캔
                </button>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <div className="flex items-center gap-2 rounded-lg bg-slate-900 px-3 py-2 text-xs ring-1 ring-slate-800">
                  <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${connected ? 'bg-emerald-400' : 'bg-rose-500'}`} />
                  <div>
                    <div className="font-semibold text-slate-100">1. 관제 서버</div>
                    <div className="text-[11px] text-slate-400">{connected ? '정상 실행 중' : '연결 끊김'}</div>
                  </div>
                </div>

                <div className="flex items-center gap-2 rounded-lg bg-slate-900 px-3 py-2 text-xs ring-1 ring-slate-800">
                  <span
                    className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                      readyUsbDevices.length > 0
                        ? 'bg-emerald-400'
                        : unauthUsbDevices.length > 0
                          ? 'animate-pulse bg-amber-400'
                          : 'bg-slate-600'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-100">2. USB 헤드셋 인식</div>
                    <div className="truncate text-[11px] text-slate-400">
                      {readyUsbDevices.length > 0
                        ? (() => {
                            const u = readyUsbDevices[0];
                            const ex = deviceMap.get(u.serial);
                            const name = ex?.alias ? `${ex.alias} · ` : '';
                            return `${name}${u.model || '기기'} (${u.serial}) 준비됨`;
                          })()
                        : unauthUsbDevices.length > 0
                          ? '헤드셋 내 [USB 디버깅 허용] 대기 중'
                          : '연결된 USB 기기 없음'}
                    </div>
                  </div>
                </div>
              </div>

              {unauthUsbDevices.length > 0 && readyUsbDevices.length === 0 && (
                <div className="rounded-lg bg-amber-400/15 px-3 py-2 text-xs text-amber-300 ring-1 ring-amber-400/30">
                  <strong>조치 필요:</strong> 헤드셋을 착용하면 보이는 <strong>&lsquo;USB 디버깅을 허용하시겠습니까?&rsquo;</strong>{' '}
                  창에서 <strong>[항상 허용]</strong>을 누른 뒤 위 <strong>↻ USB 다시 스캔</strong>을 눌러주세요.
                </div>
              )}
            </div>

            {/* HMD Wi-Fi 자동 동기화 (PC 모바일 핫스팟 / 현재 공유기) */}
            <div className="flex flex-col gap-2.5 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-emerald-300">
                  <input
                    type="checkbox"
                    checked={syncWifiEnabled}
                    onChange={(e) => setSyncWifiEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-emerald-400"
                  />
                  <span>📶 등록 시 HMD Wi-Fi도 PC와 동일하게 자동 변경</span>
                </label>
                <button
                  type="button"
                  disabled={!connected || loadingHostWifi || provisioning}
                  onClick={() => void loadHostWifi()}
                  className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
                >
                  {loadingHostWifi ? '조회 중…' : '↻ PC Wi-Fi 다시 불러오기'}
                </button>
              </div>

              {hostWifiInfo && (
                <div
                  className={`text-[11px] ${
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
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="font-semibold text-amber-300">기억된 망 선택:</span>
                  {savedWifiPresets.map((w) => {
                    const active = wifiSsid.trim() === w.ssid;
                    return (
                      <button
                        key={w.id}
                        type="button"
                        onClick={() => {
                          setWifiSsid(w.ssid);
                          setWifiPassword(w.password);
                          setWifiSecurity(w.security);
                          setSyncWifiEnabled(true);
                        }}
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

              <div className="grid gap-2 sm:grid-cols-12">
                <input
                  value={wifiSsid}
                  onChange={(e) => setWifiSsid(e.target.value)}
                  placeholder="Wi-Fi 이름 (SSID)"
                  spellCheck={false}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-400 sm:col-span-5"
                />
                <div className="relative flex items-center sm:col-span-4">
                  <input
                    type={showWifiPw ? 'text' : 'password'}
                    value={wifiPassword}
                    onChange={(e) => setWifiPassword(e.target.value)}
                    placeholder="비밀번호 (개방형은 비움)"
                    spellCheck={false}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 py-1.5 pr-11 pl-3 text-xs text-slate-100 outline-none focus:border-sky-400"
                  />
                  <button
                    type="button"
                    onClick={() => setShowWifiPw((v) => !v)}
                    className="absolute right-1.5 rounded px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                  >
                    {showWifiPw ? '숨김' : '보기'}
                  </button>
                </div>
                <button
                  type="button"
                  disabled={!connected || provisioning || readyUsbDevices.length === 0 || !wifiSsid.trim()}
                  onClick={() => void runSyncWifiOnly()}
                  title="앱 재설치 없이 USB 연결된 기기의 Wi-Fi만 즉시 변경합니다"
                  className="rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-emerald-300 ring-1 ring-emerald-400/40 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40 sm:col-span-3"
                >
                  📶 Wi-Fi만 변경
                </button>
              </div>
            </div>

            {/* 바로 등록 입력 & 실행 영역 */}
            <div className="flex flex-col gap-2.5 rounded-xl bg-slate-950 p-4 ring-1 ring-slate-800">
              <div className="text-xs font-semibold text-sky-300">기기 이름 지정 및 원클릭 등록</div>
              {actionableUsbDevices.length > 1 ? (
                <select
                  value={provisionSerial}
                  onChange={(e) => setProvisionSerial(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 outline-none focus:border-sky-400"
                >
                  {actionableUsbDevices.map((u) => {
                    const ex = deviceMap.get(u.serial);
                    const label = ex?.alias ? `${ex.alias} · ${u.model || 'XR 기기'}` : u.model || 'XR 기기';
                    return (
                      <option key={u.serial} value={u.serial}>
                        대상 기기: {label} ({u.serial})
                      </option>
                    );
                  })}
                </select>
              ) : actionableUsbDevices.length === 1 ? (
                <div className="rounded-lg bg-slate-900 px-3 py-2 text-xs text-slate-200 ring-1 ring-slate-800">
                  대상 기기:{' '}
                  <strong>
                    {deviceMap.get(actionableUsbDevices[0].serial)?.alias
                      ? `${deviceMap.get(actionableUsbDevices[0].serial)?.alias} · `
                      : ''}
                    {actionableUsbDevices[0].model || 'XR 기기'}
                  </strong>{' '}
                  ({actionableUsbDevices[0].serial})
                </div>
              ) : readyUsbDevices.length > 0 ? (
                <div className="rounded-lg bg-emerald-400/10 px-3 py-2 text-xs text-emerald-300 ring-1 ring-emerald-400/25">
                  연결된 USB 기기({readyUsbDevices.length}대)가 모두 최신 버전으로 정상 연결되어 있습니다.
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <input
                  value={newAlias}
                  onChange={(e) => setNewAlias(e.target.value)}
                  placeholder="기기 이름 (예: No.2, Quest-03 · 비워두면 기존 이름 유지)"
                  className="min-w-[13rem] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 outline-none focus:border-sky-400"
                />
                <button
                  type="button"
                  disabled={!connected || provisioning}
                  onClick={() => void runProvision()}
                  className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {provisioning ? '⏳ 설치 및 연결 중…' : '🔌 USB 연결된 기기 바로 등록'}
                </button>
                {actionableUsbDevices.length > 1 && (
                  <button
                    type="button"
                    disabled={!connected || provisioning}
                    onClick={() => void runProvisionAll()}
                    className="rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    대상 {actionableUsbDevices.length}대 일괄 등록
                  </button>
                )}
              </div>
              {provisioning && (
                <div className="text-xs text-sky-300">
                  Agent 설치 · 필수 권한 부여 · 관제 서버 주소 주입 · 접속 확인을 자동으로 수행 중입니다 (약 5~15초, 헤드셋 미착용 상태에서도 동작합니다)…
                </div>
              )}
              {provisionRes && (
                <div
                  className={`rounded-lg px-3.5 py-2.5 text-xs leading-relaxed ring-1 ${
                    provisionRes.ok
                      ? 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/35'
                      : 'bg-rose-400/15 text-rose-300 ring-rose-400/35'
                  }`}
                >
                  <div className="font-semibold">{provisionRes.ok ? '✅ 등록 완료' : '⚠ 등록 확인 필요'}</div>
                  <div className="mt-0.5 text-slate-100">{provisionRes.message}</div>
                </div>
              )}
            </div>

            {/* 초보자용 3단계 가이드 */}
            <ol className="grid gap-2.5 text-xs sm:grid-cols-3">
              <li className="rounded-lg bg-slate-950 p-3 ring-1 ring-slate-800">
                <div className="font-semibold text-sky-300">1단계 · 같은 Wi-Fi</div>
                <p className="mt-1 leading-relaxed text-slate-300">
                  기기 전원을 켜고 관제 PC와 <strong className="text-slate-100">동일한 Wi-Fi</strong>에 연결합니다.
                </p>
              </li>
              <li className="rounded-lg bg-slate-950 p-3 ring-1 ring-slate-800">
                <div className="font-semibold text-sky-300">2단계 · USB 연결</div>
                <p className="mt-1 leading-relaxed text-slate-300">
                  USB 케이블을 연결하고 최초 1회 헤드셋 내 <strong className="text-slate-100">USB 디버깅 항상 허용</strong>을 누릅니다.
                </p>
              </li>
              <li className="rounded-lg bg-slate-950 p-3 ring-1 ring-slate-800">
                <div className="font-semibold text-sky-300">3단계 · 등록 후 분리</div>
                <p className="mt-1 leading-relaxed text-slate-300">
                  위 등록 버튼을 눌러 완료 메시지가 뜨면 <strong className="text-slate-100">USB를 뽑아도 무선으로 유지</strong>됩니다.
                </p>
              </li>
            </ol>

            {/* 현장 운영 주의사항 (라이트/다크 모든 테마 고대비 보장) */}
            <div className="rounded-xl bg-amber-400/15 p-3.5 text-xs ring-1 ring-amber-400/35">
              <div className="font-semibold text-amber-300">💡 현장 운영 주의사항</div>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 leading-relaxed text-slate-200">
                <li>
                  <strong className="text-slate-50">관제 PC Wi-Fi/IP 변경 시:</strong> 기기 IP가 바뀌는 것은 무관하지만,{' '}
                  <strong className="text-slate-50">관제 PC의 IP</strong>가 바뀌면 기존 기기가 이전 IP로 접속을 시도하므로 USB를 꽂아 위 버튼으로 다시 등록해 주세요. (기존 기기 이름은 그대로 유지됩니다)
                </li>
                <li>
                  <strong className="text-slate-50">인터넷 없는 공유기 환경:</strong> 폐쇄망에서도 정상 동작합니다. 헤드셋에 &lsquo;인터넷 연결 없음&rsquo; 알림이 뜨면 <strong className="text-slate-50">연결 유지</strong>를 선택하세요.
                </li>
                <li>
                  <strong className="text-slate-50">헤드셋 재부팅 후:</strong> 전원을 껐다 켜도 관제 서버 접속은 자동 복구됩니다. (외부 앱 ADB 폴백이 필요할 때만 USB로 1회 재연결)
                </li>
              </ul>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
