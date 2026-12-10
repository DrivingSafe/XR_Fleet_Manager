import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CommandRequest, DeviceSnapshot } from '@protocol';
import ApkDeployModal from './components/ApkDeployModal';
import BulkControlBar from './components/BulkControlBar';
import DeviceCard from './components/DeviceCard';
import DeviceTile from './components/DeviceTile';
import DiagnosticsModal from './components/DiagnosticsModal';
import EnvPresetModal, { type PresetsSnapshot, type WifiPresetItem } from './components/EnvPresetModal';
import GridControl from './components/GridControl';
import GroupSection from './components/GroupSection';
import KpiBar from './components/KpiBar';
import MirrorModal from './components/MirrorModal';
import ResultsPanel from './components/ResultsPanel';
import UsbProvisionModal, { type BatchProvisionProgress } from './components/UsbProvisionModal';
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
const MIRROR_KEY = 'questmdm.gridMirror.v2';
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
    provisionProgress,
    apkProgress,
    mirrorStatuses,
    sendCommand,
    fetchInstalledApps,
    provisionUsb,
    syncUsbWifi,
    fetchHostWifi,
    removeDevice,
    clearFrames,
    dismissResult,
    clearProvisionProgress,
    clearApkProgress,
  } = useQuestSocket();
  const { status: adbStatus, byIp: adbByIp, refresh: refreshAdb } = useAdbStatus(API_URL, connected);
  const now = useNow(2000);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [gridMirror, setGridMirror] = useState<boolean>(
    () => readStorage<'on' | 'off'>(MIRROR_KEY, ['on', 'off'], 'on') === 'on',
  );
  const autoResumedMirror = useRef(false);
  const [pausedMirrorSerials, setPausedMirrorSerials] = useState<Set<string>>(new Set());
  const [restartingAdb, setRestartingAdb] = useState(false);
  const [inspectSerial, setInspectSerial] = useState<string | null>(null);
  const [showAddGuide, setShowAddGuide] = useState(false);
  const [showApkDeploy, setShowApkDeploy] = useState(false);
  const [showEnvPresets, setShowEnvPresets] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [savedWifiPresets, setSavedWifiPresets] = useState<WifiPresetItem[]>([]);
  const [newAlias, setNewAlias] = useState('');
  const [provisionSerial, setProvisionSerial] = useState('');
  const [provisioning, setProvisioning] = useState(false);
  const [provisionRes, setProvisionRes] = useState<ProvisionResult | null>(null);
  const [activeProvisionJobId, setActiveProvisionJobId] = useState<string | null>(null);
  const [provisionStartedAt, setProvisionStartedAt] = useState<number | null>(null);
  const [batchProgress, setBatchProgress] = useState<BatchProvisionProgress | null>(null);
  const [syncWifiEnabled, setSyncWifiEnabled] = useState(true);
  const [lockWifi, setLockWifi] = useState(true);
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
  const [profiles, setProfiles] = useState<ProfileInfo[]>([]);
  const [latestAgentVersion, setLatestAgentVersion] = useState<string>('');
  const [serverVersion, setServerVersion] = useState<string>('');
  const [serverCommit, setServerCommit] = useState<string>('');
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
  const [streamQuality, setStreamQuality] = useState<StreamQuality>(() =>
    readStorage<StreamQuality>(STREAM_QUALITY_KEY, ['hotspot', 'standard', 'high'], 'hotspot'),
  );
  const [showDetails, setShowDetails] = useState(true);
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

  // 초기 접속·새로고침·재연결 시 모니터링이 켜져 있으면 즉시 활성화 (기기 연결 전에도 서버에 상태 등록)
  useEffect(() => {
    if (!connected) {
      autoResumedMirror.current = false;
      return;
    }
    if (!gridMirror || autoResumedMirror.current) return;
    autoResumedMirror.current = true;
    void sendCommand(
      {
        target: 'ALL',
        action: 'SET_MIRROR',
        params: { ...GRID_MIRROR_PRESETS[streamQuality], stereo: false },
      },
      { background: true, quietResult: true },
    );
  }, [connected, gridMirror, sendCommand, streamQuality]);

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
      .then((res) =>
        res.ok
          ? (res.json() as Promise<{ latestAgentVersion?: string; serverVersion?: string; serverCommit?: string }>)
          : null,
      )
      .then((data) => {
        if (data?.latestAgentVersion) setLatestAgentVersion(data.latestAgentVersion);
        if (data?.serverVersion) setServerVersion(data.serverVersion);
        if (data?.serverCommit) setServerCommit(data.serverCommit);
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

  const send = useCallback(
    (req: Omit<CommandRequest, 'target'>, opts?: { background?: boolean }) =>
      void sendCommand({ ...req, target: selected.size > 0 ? [...selected] : 'ALL' }, opts),
    [sendCommand, selected],
  );

  const changeStreamQuality = (next: StreamQuality) => {
    setStreamQuality(next);
    if (inspectSerial) {
      void sendCommand({
        target: inspectSerial,
        action: 'SET_MIRROR',
        params: { ...INSPECT_MIRROR_PRESETS[next], stereo: false },
      });
    } else if (gridMirror) {
      void sendCommand({
        target: 'ALL',
        action: 'SET_MIRROR',
        params: { ...GRID_MIRROR_PRESETS[next], stereo: false },
      });
    }
  };

  const toggleGridMirror = () => {
    const next = !gridMirror;
    setGridMirror(next);
    setPausedMirrorSerials(new Set());
    if (!next) clearFrames();
    void sendCommand({
      target: 'ALL',
      action: 'SET_MIRROR',
      params: next ? { ...GRID_MIRROR_PRESETS[streamQuality], stereo: false } : { enabled: false },
    });
  };

  const toggleDeviceMirror = useCallback(
    (serial: string, enabled: boolean) => {
      if (!gridMirror && enabled) {
        setPausedMirrorSerials(new Set(devices.filter((d) => d.serial !== serial).map((d) => d.serial)));
        setGridMirror(true);
      } else {
        setPausedMirrorSerials((prev) => {
          const next = new Set(prev);
          if (enabled) next.delete(serial);
          else next.add(serial);
          return next;
        });
      }
      if (!enabled) clearFrames(serial);
      void sendCommand(
        {
          target: serial,
          action: 'SET_MIRROR',
          params: enabled ? { ...GRID_MIRROR_PRESETS[streamQuality], stereo: false } : { enabled: false },
        },
        { background: true, quietResult: true },
      );
    },
    [clearFrames, devices, gridMirror, sendCommand, streamQuality],
  );

  const retryDeviceMirror = useCallback(
    (serial: string) => {
      clearFrames(serial);
      setPausedMirrorSerials((prev) => {
        if (!prev.has(serial)) return prev;
        const next = new Set(prev);
        next.delete(serial);
        return next;
      });
      void sendCommand(
        {
          target: serial,
          action: 'SET_MIRROR',
          params: { ...GRID_MIRROR_PRESETS[streamQuality], stereo: false },
        },
        { background: true, quietResult: true },
      );
    },
    [clearFrames, sendCommand, streamQuality],
  );

  const handleRestartAdb = useCallback(async () => {
    setRestartingAdb(true);
    try {
      await fetch(`${API_URL}/api/adb/restart`, { method: 'POST' });
    } catch {
      /* ignore */
    } finally {
      await refreshAdb(true);
      setRestartingAdb(false);
    }
  }, [refreshAdb]);

  const openInspect = (serial: string) => {
    if (!gridMirror) clearFrames(serial);
    setInspectSerial(serial);
    // 핫스팟/다중 기기 대역폭 집중: 확대 보기 동안 나머지 기기 스트림 일시 중지
    if (gridMirror) {
      const others = devices.filter((d) => d.serial !== serial && d.status === 'ONLINE').map((d) => d.serial);
      if (others.length > 0) {
        void sendCommand(
          { target: others, action: 'SET_MIRROR', params: { enabled: false } },
          { background: true, quietResult: true },
        );
      }
    }
    void sendCommand(
      {
        target: serial,
        action: 'SET_MIRROR',
        params: { ...INSPECT_MIRROR_PRESETS[streamQuality], stereo: false },
      },
      { background: true, quietResult: true },
    );
  };

  const closeInspect = () => {
    if (!inspectSerial) return;
    const serial = inspectSerial;
    setInspectSerial(null);
    if (!gridMirror) clearFrames(serial);
    if (gridMirror) {
      const target: string | string[] =
        pausedMirrorSerials.size > 0
          ? devices
              .filter((d) => d.status === 'ONLINE' && !pausedMirrorSerials.has(d.serial))
              .map((d) => d.serial)
          : 'ALL';
      if (Array.isArray(target) && target.length === 0) return;
      void sendCommand(
        {
          target,
          action: 'SET_MIRROR',
          params: { ...GRID_MIRROR_PRESETS[streamQuality], stereo: false },
        },
        { background: true, quietResult: true },
      );
    } else {
      void sendCommand(
        {
          target: serial,
          action: 'SET_MIRROR',
          params: { enabled: false },
        },
        { background: true, quietResult: true },
      );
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
    const pool = readyUsbDevices.length > 0 ? readyUsbDevices : actionableUsbDevices;
    if (pool.length === 0) {
      setProvisionSerial('');
      return;
    }
    if (provisionSerial && readyUsbDevices.some((u) => u.serial === provisionSerial)) {
      return;
    }
    const preferred = actionableUsbDevices[0] ?? pool[0];
    setProvisionSerial(preferred.serial);
  }, [actionableUsbDevices, readyUsbDevices, provisionSerial]);

  useEffect(() => {
    if (!connected || !showAddGuide || provisioning) return;
    const t = window.setInterval(() => {
      void refreshAdb(true);
    }, 3_000);
    return () => window.clearInterval(t);
  }, [connected, showAddGuide, provisioning, refreshAdb]);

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
      lockWifi,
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

  const createJobId = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const runSyncWifiOnly = async () => {
    const wifi = buildWifiPayload();
    if (!wifi) return;
    setProvisioning(true);
    setProvisionRes(null);
    setProvisionStartedAt(Date.now());
    setBatchProgress(null);
    clearProvisionProgress();
    try {
      const targets = readyUsbDevices;
      if (targets.length > 1) {
        let okCount = 0;
        const msgs: string[] = [];
        const completed: Array<{ serial: string; ok: boolean; label: string }> = [];
        for (let i = 0; i < targets.length; i++) {
          const u = targets[i];
          const jobId = createJobId();
          setActiveProvisionJobId(jobId);
          clearProvisionProgress();
          setBatchProgress({
            current: i + 1,
            total: targets.length,
            currentSerial: u.serial,
            completed: [...completed],
          });
          const res = await syncUsbWifi(wifi, u.serial, jobId);
          if (res.ok) okCount++;
          completed.push({ serial: u.serial, ok: res.ok, label: res.deviceWifiIp ?? res.message });
          msgs.push(`${u.serial}: ${res.deviceWifiIp ?? res.message}`);
        }
        setProvisionRes({
          ok: okCount === targets.length,
          message: `USB 기기 Wi-Fi 일괄 변경 (${okCount}/${targets.length}대 성공) — ${msgs.join(' | ')}`,
        });
      } else {
        const jobId = createJobId();
        setActiveProvisionJobId(jobId);
        const res = await syncUsbWifi(wifi, provisionSerial || readyUsbDevices[0]?.serial || undefined, jobId);
        setProvisionRes(res);
      }
      await refreshAdb(true);
    } finally {
      setProvisioning(false);
      setActiveProvisionJobId(null);
      setProvisionStartedAt(null);
      setBatchProgress(null);
    }
  };

  const runProvision = async (targetSerial?: string) => {
    const jobId = createJobId();
    setProvisioning(true);
    setProvisionRes(null);
    setBatchProgress(null);
    setProvisionStartedAt(Date.now());
    setActiveProvisionJobId(jobId);
    clearProvisionProgress();
    try {
      const wifi = syncWifiEnabled ? buildWifiPayload() : undefined;
      const res = await provisionUsb(newAlias, targetSerial || provisionSerial || undefined, wifi, jobId);
      setProvisionRes(res);
      if (res.ok) setNewAlias('');
      await refreshAdb(true);
    } finally {
      setProvisioning(false);
      setActiveProvisionJobId(null);
      setProvisionStartedAt(null);
    }
  };

  const runProvisionAll = async () => {
    const targets = actionableUsbDevices.length > 0 ? actionableUsbDevices : readyUsbDevices;
    if (targets.length === 0) return;
    setProvisioning(true);
    setProvisionRes(null);
    setProvisionStartedAt(Date.now());
    const wifi = syncWifiEnabled ? buildWifiPayload() : undefined;
    let okCount = 0;
    const msgs: string[] = [];
    const completed: Array<{ serial: string; ok: boolean; label: string }> = [];
    try {
      for (let i = 0; i < targets.length; i++) {
        const u = targets[i];
        const jobId = createJobId();
        setActiveProvisionJobId(jobId);
        clearProvisionProgress();
        setBatchProgress({
          current: i + 1,
          total: targets.length,
          currentSerial: u.serial,
          completed: [...completed],
        });
        const res = await provisionUsb(undefined, u.serial, wifi, jobId);
        if (res.ok) okCount++;
        const label = res.ok ? res.alias ?? '완료' : res.message;
        completed.push({ serial: u.serial, ok: res.ok, label });
        msgs.push(`${u.serial}: ${label}`);
      }
      setProvisionRes({
        ok: okCount === targets.length,
        message: `일괄 등록 결과 (${okCount}/${targets.length}대 성공) — ${msgs.join(' | ')}`,
      });
      await refreshAdb(true);
    } finally {
      setProvisioning(false);
      setActiveProvisionJobId(null);
      setProvisionStartedAt(null);
      setBatchProgress(null);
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
      mirrorPaused={pausedMirrorSerials.has(d.serial)}
      mirrorStatus={mirrorStatuses[d.serial]}
      latestAgentVersion={latestAgentVersion}
      compact={computedGrid.compact}
      essentialOnly={focusMode}
      tileHeightPx={computedGrid.tileHeightPx}
      selected={selected.has(d.serial)}
      now={now}
      onToggle={toggle}
      onInspect={openInspect}
      onToggleMirror={toggleDeviceMirror}
      onRetryMirror={retryDeviceMirror}
    />
  );

  const mirrorProgress = useMemo(() => {
    if (!gridMirror || devices.length === 0) return null;
    let totalAwake = 0;
    let streamingCount = 0;
    let sleepingCount = 0;
    let offlineCount = 0;
    const pending: Array<{ serial: string; alias: string; detail: string; retrying: boolean }> = [];
    for (const d of devices) {
      const link = linkState(d, now);
      if (link.kind !== 'online') {
        offlineCount++;
        continue;
      }
      if (link.sleeping) {
        sleepingCount++;
        continue;
      }
      if (pausedMirrorSerials.has(d.serial)) continue;
      totalAwake++;
      const st = mirrorStatuses[d.serial];
      const isStreaming = st?.stage === 'streaming' || frameStore.isFresh(d.serial, now, 15_000);
      if (isStreaming) {
        streamingCount++;
      } else {
        pending.push({
          serial: d.serial,
          alias: d.alias || d.serial.slice(-4),
          detail: st?.detail || '화면 수신 준비 중…',
          retrying: st?.stage === 'retrying' || st?.stage === 'error',
        });
      }
    }
    if (totalAwake === 0 || streamingCount >= totalAwake) return null;
    return {
      totalAwake,
      streamingCount,
      sleepingCount,
      offlineCount,
      pct: Math.round((streamingCount / totalAwake) * 100),
      pending,
    };
  }, [gridMirror, devices, mirrorStatuses, now, frameStore, pausedMirrorSerials]);

  return (
    <div
      className={[
        'mx-auto flex min-h-screen w-full max-w-none flex-col',
        focusMode ? 'gap-1.5 px-2.5 py-1.5' : 'gap-2 px-3 py-2 sm:px-4',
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
                {serverVersion && (
                  <span
                    className="rounded-full bg-slate-950/70 px-2 py-0.5 text-[11px] font-medium text-emerald-300 ring-1 ring-slate-800"
                    title="PC 관제 서버 버전 (Git 커밋)"
                  >
                    관제 v{serverVersion}
                    {serverCommit ? ` (${serverCommit})` : ''}
                  </span>
                )}
                {latestAgentVersion && (
                  <span
                    className="rounded-full bg-slate-950/70 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-slate-800"
                    title="관제 서버가 보유한 최신 Quest Agent APK 버전"
                  >
                    Agent v{latestAgentVersion}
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
                  title="게임·교육용 APK 일괄 설치 및 Quest Agent 원격 일괄 업데이트"
                >
                  📦 APK 설치 · Agent 업데이트{outdatedAgentCount > 0 ? ` (${outdatedAgentCount})` : ''}
                </button>
                <button
                  type="button"
                  onClick={openEnvPresetsModal}
                  className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-amber-300 ring-1 ring-slate-700 transition hover:bg-slate-700"
                  title="기억된 Wi-Fi·핫스팟·관제 PC 목록에서 선택해 무선 일괄 전환하거나 기기에 미리 저장합니다"
                >
                  📡 망·PC 프리셋{savedWifiPresets.length > 0 ? ` (${savedWifiPresets.length})` : ''}
                </button>
                <button
                  type="button"
                  onClick={() => setShowDiagnostics(true)}
                  className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-rose-300 ring-1 ring-slate-700 transition hover:bg-slate-700"
                  title="시스템 진단·이상 기기 원인·실시간 서버 로그 확인 및 원클릭 복구"
                >
                  🩺 진단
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

            {usbDevices.length > 0 && (
              <section
                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-xs ring-1 ${
                  unauthUsbDevices.length > 0 && readyUsbDevices.length === 0
                    ? 'bg-amber-400/15 text-slate-100 ring-amber-400/40'
                    : 'bg-sky-400/15 text-slate-100 ring-sky-400/40'
                }`}
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  <span className="font-medium text-sky-200">🔌 USB 인식 ({usbDevices.length}대):</span>
                  {usbDevices.map((u) => {
                    const ex = deviceMap.get(u.serial);
                    const tag =
                      u.state !== 'device'
                        ? u.state === 'unauthorized'
                          ? '승인대기'
                          : u.state
                        : !ex
                          ? '신규 등록'
                          : !ex.agentConnected
                            ? '재연결 필요'
                            : latestAgentVersion && ex.agentVersion !== latestAgentVersion
                              ? `업데이트→v${latestAgentVersion}`
                              : '연결 완료';
                    const chipTone =
                      u.state !== 'device' || (ex && !ex.agentConnected)
                        ? 'bg-amber-400/20 text-amber-200 ring-amber-400/35'
                        : !ex || (latestAgentVersion && ex.agentVersion !== latestAgentVersion)
                          ? 'bg-sky-500/20 text-sky-200 ring-sky-400/35'
                          : 'bg-emerald-400/15 text-emerald-200 ring-emerald-400/30';
                    return (
                      <span
                        key={u.serial}
                        title={u.serial}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${chipTone}`}
                      >
                        <span>{ex?.alias ?? u.model ?? 'XR'}</span>
                        <span className="opacity-80">({tag})</span>
                      </span>
                    );
                  })}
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
                    {usbSummary.needsUpdate > 0 && usbSummary.needsRegister === 0 ? '🔄 업데이트' : '🔌 USB 등록'}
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
                onToggleGridMirror={toggleGridMirror}
                onFetchApps={handleFetchApps}
                onSend={send}
                onOpenApkDeploy={openApkDeployModal}
                onOpenEnvPresets={openEnvPresetsModal}
              />
            )}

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

      {mirrorProgress && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-slate-900/90 px-3 py-2 text-xs ring-1 ring-sky-500/30">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 animate-pulse rounded-full bg-sky-400" />
            <span className="font-semibold text-sky-200">
              화면 연결 {mirrorProgress.streamingCount}/{mirrorProgress.totalAwake}대 ({mirrorProgress.pct}%)
            </span>
          </div>
          <div className="h-1.5 w-28 overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full rounded-full bg-sky-400 transition-all duration-300"
              style={{ width: `${mirrorProgress.pct}%` }}
            />
          </div>
          <span className="text-[11px] text-slate-400">
            대기 {mirrorProgress.pending.length}
            {mirrorProgress.sleepingCount > 0 ? ` · 슬립 ${mirrorProgress.sleepingCount}` : ''}
            {mirrorProgress.offlineCount > 0 ? ` · 오프라인 ${mirrorProgress.offlineCount}` : ''}
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {mirrorProgress.pending.slice(0, 3).map((item) => (
              <span
                key={item.serial}
                className={`truncate rounded px-1.5 py-0.5 text-[11px] ring-1 ${
                  item.retrying
                    ? 'bg-amber-500/10 text-amber-300 ring-amber-400/30'
                    : 'bg-slate-800/90 text-slate-300 ring-slate-700'
                }`}
              >
                <strong className="font-medium">{item.alias}</strong>: {item.detail}
              </span>
            ))}
            {mirrorProgress.pending.length > 3 && (
              <span className="text-[11px] text-slate-400">외 {mirrorProgress.pending.length - 3}대</span>
            )}
          </div>
        </div>
      )}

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
                      mirrorPaused={pausedMirrorSerials.has(d.serial)}
                      mirrorStatus={mirrorStatuses[d.serial]}
                      latestAgentVersion={latestAgentVersion}
                      showDetails={showDetails}
                      selected={selected.has(d.serial)}
                      now={now}
                      onToggle={toggle}
                      onInspect={openInspect}
                      onToggleMirror={toggleDeviceMirror}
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

      <ResultsPanel run={lastRun} error={error} onDismiss={dismissResult} />

      {inspectedDevice && (
        <MirrorModal
          device={inspectedDevice}
          frameStore={frameStore}
          busy={busy}
          mirrorStatus={mirrorStatuses[inspectedDevice.serial]}
          onRetryMirror={retryDeviceMirror}
          onSend={(req, opts) => void sendCommand({ ...req, target: inspectedDevice.serial }, opts)}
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
          apkProgress={apkProgress}
          onClearApkProgress={clearApkProgress}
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

      {showDiagnostics && (
        <DiagnosticsModal
          apiUrl={API_URL}
          onHealed={() => void refreshAdb(true)}
          onClose={() => setShowDiagnostics(false)}
        />
      )}

      {showAddGuide && (
        <UsbProvisionModal
          connected={connected}
          usbDevices={usbDevices}
          deviceMap={deviceMap}
          latestAgentVersion={latestAgentVersion}
          provisionSerial={provisionSerial}
          onSelectSerial={setProvisionSerial}
          newAlias={newAlias}
          onChangeAlias={setNewAlias}
          provisioning={provisioning}
          provisionRes={provisionRes}
          provisionProgress={
            provisionProgress && activeProvisionJobId && provisionProgress.jobId === activeProvisionJobId
              ? provisionProgress
              : null
          }
          provisionStartedAt={provisionStartedAt}
          batchProgress={batchProgress}
          syncWifiEnabled={syncWifiEnabled}
          onToggleSyncWifi={setSyncWifiEnabled}
          lockWifi={lockWifi}
          onToggleLockWifi={setLockWifi}
          wifiSsid={wifiSsid}
          onChangeWifiSsid={setWifiSsid}
          wifiPassword={wifiPassword}
          onChangeWifiPassword={setWifiPassword}
          wifiSecurity={wifiSecurity}
          onChangeWifiSecurity={setWifiSecurity}
          showWifiPw={showWifiPw}
          onToggleShowWifiPw={() => setShowWifiPw((v) => !v)}
          hostWifiInfo={hostWifiInfo}
          loadingHostWifi={loadingHostWifi}
          savedWifiPresets={savedWifiPresets}
          onSelectWifiPreset={(w) => {
            setWifiSsid(w.ssid);
            setWifiPassword(w.password);
            setWifiSecurity(w.security);
            setSyncWifiEnabled(true);
          }}
          onRefreshUsb={() => void refreshAdb(true)}
          onRestartAdb={() => void handleRestartAdb()}
          restartingAdb={restartingAdb}
          onLoadHostWifi={() => void loadHostWifi()}
          onSyncWifiOnly={() => void runSyncWifiOnly()}
          onProvisionOne={(serial) => void runProvision(serial)}
          onProvisionAll={() => void runProvisionAll()}
          onClose={() => setShowAddGuide(false)}
        />
      )}
    </div>
  );
}
