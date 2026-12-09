import { useEffect, useRef, useState } from 'react';
import type { CommandRequest } from '@protocol';
import type { InstalledApp } from '../hooks/useQuestSocket';
import AppPicker, { type FavoriteApp } from './AppPicker';

export interface WebXrAppInfo {
  id: string;
  name: string;
  description?: string;
  url: string;
  adminUrl?: string;
  httpsPort: number;
  httpPort: number;
}

interface Props {
  targetLabel: string;
  targetCount: number;
  busy: boolean;
  disabled: boolean;
  gridMirror: boolean;
  apps: InstalledApp[];
  webXrApps?: WebXrAppInfo[];
  onToggleGridMirror: () => void;
  onFetchApps: () => Promise<InstalledApp[]>;
  onSend: (req: Omit<CommandRequest, 'target'>, opts?: { background?: boolean }) => void;
  onOpenApkDeploy?: () => void;
  onOpenEnvPresets?: () => void;
}

type KioskMode = 'keep' | 'on' | 'off';

const LS_KEY = 'questmdm.packageName';
const FAV_KEY = 'questmdm.favoriteApps';
const WEBXR_OPEN_KEY = 'questmdm.webxrOpen';
const WEBXR_URL_KEY = 'questmdm.webxrUrl';
const WEBXR_TUNNEL_KEY = 'questmdm.webxrTunnel';
const WEBXR_ALIAS_KEY = 'questmdm.webxrAlias';

const safeGet = (): string => {
  try {
    return localStorage.getItem(LS_KEY) ?? '';
  } catch {
    return '';
  }
};

const safeGetBool = (key: string, fallback: boolean): boolean => {
  try {
    const raw = localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    /* ignore */
  }
  return fallback;
};

const safeGetWebXrUrl = (): string => {
  try {
    return localStorage.getItem(WEBXR_URL_KEY) ?? 'https://localhost:8443';
  } catch {
    return 'https://localhost:8443';
  }
};

const safeGetFavorites = (): FavoriteApp[] => {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is FavoriteApp =>
        typeof x === 'object' &&
        x !== null &&
        typeof (x as FavoriteApp).packageName === 'string' &&
        (x as FavoriteApp).packageName.trim() !== '' &&
        typeof (x as FavoriteApp).label === 'string',
    );
  } catch {
    return [];
  }
};

const btn =
  'rounded-md px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40';

export default function BulkControlBar({
  targetLabel,
  targetCount,
  busy,
  disabled,
  gridMirror,
  apps,
  webXrApps = [],
  onToggleGridMirror,
  onFetchApps,
  onSend,
  onOpenApkDeploy,
  onOpenEnvPresets,
}: Props) {
  const [pkg, setPkg] = useState(safeGet);
  const [favorites, setFavorites] = useState<FavoriteApp[]>(safeGetFavorites);
  const [scene, setScene] = useState('');
  const [kiosk, setKiosk] = useState<KioskMode>('keep');
  const [volumePct, setVolumePct] = useState(50);
  const [brightnessPct, setBrightnessPct] = useState(80);
  const [volSynced, setVolSynced] = useState(false);
  const [brightSynced, setBrightSynced] = useState(false);
  const [loadingApps, setLoadingApps] = useState(false);

  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const volTimerRef = useRef<number | undefined>(undefined);
  const brightTimerRef = useRef<number | undefined>(undefined);
  const volFlashRef = useRef<number | undefined>(undefined);
  const brightFlashRef = useRef<number | undefined>(undefined);
  const lastSentVolRef = useRef<number | null>(null);
  const lastSentBrightRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      window.clearTimeout(volTimerRef.current);
      window.clearTimeout(brightTimerRef.current);
      window.clearTimeout(volFlashRef.current);
      window.clearTimeout(brightFlashRef.current);
    };
  }, []);

  const flashSynced = (kind: 'vol' | 'bright') => {
    if (kind === 'vol') {
      setVolSynced(true);
      window.clearTimeout(volFlashRef.current);
      volFlashRef.current = window.setTimeout(() => setVolSynced(false), 1200);
    } else {
      setBrightSynced(true);
      window.clearTimeout(brightFlashRef.current);
      brightFlashRef.current = window.setTimeout(() => setBrightSynced(false), 1200);
    }
  };

  const dispatchVolume = (next: number) => {
    if (disabled || targetCount === 0) return;
    if (lastSentVolRef.current === next) return;
    lastSentVolRef.current = next;
    onSendRef.current({ action: 'SET_VOLUME', params: { volumePct: next } }, { background: true });
    flashSynced('vol');
  };

  const dispatchBrightness = (next: number) => {
    if (disabled || targetCount === 0) return;
    if (lastSentBrightRef.current === next) return;
    lastSentBrightRef.current = next;
    onSendRef.current({ action: 'SET_BRIGHTNESS', params: { brightnessPct: next } }, { background: true });
    flashSynced('bright');
  };

  const handleVolumeChange = (next: number) => {
    setVolumePct(next);
    window.clearTimeout(volTimerRef.current);
    volTimerRef.current = window.setTimeout(() => dispatchVolume(next), 180);
  };

  const flushVolume = (val = volumePct) => {
    window.clearTimeout(volTimerRef.current);
    dispatchVolume(val);
  };

  const handleBrightnessChange = (next: number) => {
    setBrightnessPct(next);
    window.clearTimeout(brightTimerRef.current);
    brightTimerRef.current = window.setTimeout(() => dispatchBrightness(next), 180);
  };

  const flushBrightness = (val = brightnessPct) => {
    window.clearTimeout(brightTimerRef.current);
    dispatchBrightness(val);
  };
  const [webXrOpen, setWebXrOpen] = useState(() => safeGetBool(WEBXR_OPEN_KEY, false));
  const [webXrUrl, setWebXrUrl] = useState(safeGetWebXrUrl);
  const [webXrTunnel, setWebXrTunnel] = useState(() => safeGetBool(WEBXR_TUNNEL_KEY, true));
  const [webXrAlias, setWebXrAlias] = useState(() => safeGetBool(WEBXR_ALIAS_KEY, true));

  useEffect(() => {
    try {
      localStorage.setItem(LS_KEY, pkg);
    } catch {
      /* ignore */
    }
  }, [pkg]);

  useEffect(() => {
    try {
      localStorage.setItem(WEBXR_OPEN_KEY, String(webXrOpen));
    } catch {
      /* ignore */
    }
  }, [webXrOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(WEBXR_URL_KEY, webXrUrl);
    } catch {
      /* ignore */
    }
  }, [webXrUrl]);

  useEffect(() => {
    try {
      localStorage.setItem(WEBXR_TUNNEL_KEY, String(webXrTunnel));
    } catch {
      /* ignore */
    }
  }, [webXrTunnel]);

  useEffect(() => {
    try {
      localStorage.setItem(WEBXR_ALIAS_KEY, String(webXrAlias));
    } catch {
      /* ignore */
    }
  }, [webXrAlias]);

  useEffect(() => {
    try {
      localStorage.setItem(FAV_KEY, JSON.stringify(favorites));
    } catch {
      /* ignore */
    }
  }, [favorites]);

  const toggleFavorite = (app: FavoriteApp) => {
    setFavorites((prev) => {
      if (prev.some((f) => f.packageName === app.packageName)) {
        return prev.filter((f) => f.packageName !== app.packageName);
      }
      return [...prev, { packageName: app.packageName, label: app.label || app.packageName }];
    });
  };

  const off = disabled || busy || targetCount === 0;
  const trimmed = pkg.trim();

  const launchPackage = (targetPkg: string) => {
    const clean = targetPkg.trim();
    if (!clean) return;
    const sceneIndex = scene.trim() === '' ? undefined : Number.parseInt(scene, 10);
    onSend({
      action: 'LAUNCH_APP',
      params: {
        packageName: clean,
        ...(kiosk !== 'keep' ? { enableKiosk: kiosk === 'on' } : {}),
        ...(sceneIndex !== undefined && Number.isInteger(sceneIndex) ? { sceneIndex } : {}),
      },
    });
  };

  const launch = () => launchPackage(trimmed);

  const trimmedWebXr = webXrUrl.trim();
  const launchWebXr = () => {
    if (!trimmedWebXr) return;
    const normalizedUrl = /^https?:\/\//i.test(trimmedWebXr) ? trimmedWebXr : `https://${trimmedWebXr}`;
    onSend({
      action: 'OPEN_URL',
      params: {
        url: normalizedUrl,
        useLocalTunnel: webXrTunnel,
        appendAlias: webXrAlias,
        ...(kiosk !== 'keep' ? { enableKiosk: kiosk === 'on' } : {}),
      },
    });
  };

  const openWebXrAdmin = () => {
    try {
      const normalizedUrl = /^https?:\/\//i.test(trimmedWebXr)
        ? trimmedWebXr
        : `https://${trimmedWebXr || 'localhost:8443'}`;
      const u = new URL(normalizedUrl);
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
        window.open(`http://${window.location.hostname}:8081/admin`, '_blank', 'noopener');
      } else {
        window.open(`${u.origin}/admin`, '_blank', 'noopener');
      }
    } catch {
      window.open(`http://${window.location.hostname}:8081/admin`, '_blank', 'noopener');
    }
  };

  const reboot = () => {
    if (window.confirm(`${targetLabel} (${targetCount}대) 를 재부팅합니다. 계속할까요?`)) {
      onSend({ action: 'REBOOT_DEVICE', params: {} });
    }
  };

  const shutdown = () => {
    if (
      window.confirm(
        `${targetLabel} (${targetCount}대) 의 전원을 완전히 종료합니다.\n종료 후에는 기기 전원 버튼을 직접 눌러 켜야 합니다. 계속할까요?`,
      )
    ) {
      onSend({ action: 'SHUTDOWN_DEVICE', params: {} });
    }
  };

  const loadApps = async () => {
    setLoadingApps(true);
    try {
      await onFetchApps();
    } finally {
      setLoadingApps(false);
    }
  };

  return (
    <section className="flex flex-col gap-2 rounded-xl bg-slate-900/80 px-3 py-2.5 ring-1 ring-slate-700/60">
      {/* 1행: 대상 + 앱 선택/실행/종료/고정/모니터링 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className="shrink-0 rounded-md bg-sky-400/15 px-2 py-1 text-xs font-medium text-sky-300 ring-1 ring-inset ring-sky-400/30"
          title="기기를 선택하지 않아도 슬라이드·명령이 전체 기기에 즉시 적용됩니다"
        >
          {targetLabel === '전체 기기' ? `전체 자동 ${targetCount}대` : `${targetLabel} ${targetCount}대`}
        </span>
        {busy && <span className="animate-pulse text-[11px] text-amber-300">처리 중…</span>}

        <AppPicker
          value={pkg}
          apps={apps}
          favorites={favorites}
          loadingApps={loadingApps}
          disabled={disabled || targetCount === 0}
          onChange={setPkg}
          onToggleFavorite={toggleFavorite}
          onRefreshApps={() => void loadApps()}
        />

        <input
          value={scene}
          onChange={(e) => setScene(e.target.value.replace(/[^0-9]/g, ''))}
          inputMode="numeric"
          placeholder="씬"
          title="씬 번호 (선택)"
          className="w-12 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-center text-xs text-slate-100 outline-none focus:border-sky-400"
        />

        <select
          value={kiosk}
          onChange={(e) => setKiosk(e.target.value as KioskMode)}
          title="실행 시 앱 고정 모드"
          className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100 outline-none focus:border-sky-400"
        >
          <option value="keep">고정:유지</option>
          <option value="on">고정:켜기</option>
          <option value="off">고정:해제</option>
        </select>

        <button
          className={`${btn} bg-sky-500 text-slate-950 hover:bg-sky-400`}
          disabled={off || !trimmed}
          onClick={launch}
        >
          ▶ 실행
        </button>
        <button
          className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          disabled={off}
          onClick={() => onSend({ action: 'STOP_APP', params: trimmed ? { packageName: trimmed } : {} })}
        >
          ■ 종료
        </button>
        <button
          className={`${btn} bg-amber-400/90 text-slate-950 hover:bg-amber-300`}
          disabled={off}
          onClick={() =>
            onSend({ action: 'SET_KIOSK', params: { enableKiosk: true, ...(trimmed ? { packageName: trimmed } : {}) } })
          }
          title="앱 고정 켜기"
        >
          🔒 고정
        </button>
        <button
          className={`${btn} bg-slate-800 text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700`}
          disabled={off}
          onClick={() => onSend({ action: 'SET_KIOSK', params: { enableKiosk: false } })}
          title="앱 고정 해제"
        >
          🔓 해제
        </button>
        <button
          className={`${btn} ${
            gridMirror
              ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
              : 'bg-slate-700 text-slate-100 hover:bg-slate-600'
          }`}
          disabled={off}
          onClick={onToggleGridMirror}
        >
          {gridMirror ? '📺 모니터링 켜짐' : '📺 모니터링'}
        </button>
        <button
          type="button"
          className={`${btn} ${
            webXrOpen
              ? 'bg-sky-500 text-slate-950 hover:bg-sky-400'
              : 'bg-slate-800 text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700'
          }`}
          onClick={() => setWebXrOpen((v) => !v)}
          title="오프라인 WebXR 실습 주소를 모든 기기 브라우저에 인증서 경고 없이 동시 실행"
        >
          🌐 WebXR
        </button>
        {onOpenApkDeploy && (
          <button
            type="button"
            disabled={disabled}
            onClick={onOpenApkDeploy}
            className={`${btn} bg-slate-800 text-emerald-300 ring-1 ring-slate-700 hover:bg-slate-700`}
            title="USB 및 무선 ADB 기기 전체/선택 대상에 APK 파일을 한 번에 병렬 설치"
          >
            📦 APK 설치
          </button>
        )}
        {onOpenEnvPresets && (
          <button
            type="button"
            disabled={disabled}
            onClick={onOpenEnvPresets}
            className={`${btn} bg-slate-800 text-amber-300 ring-1 ring-slate-700 hover:bg-slate-700`}
            title="기억된 Wi-Fi·핫스팟·관제 PC 프리셋 선택 및 무선 일괄 전환"
          >
            📡 망·PC
          </button>
        )}
      </div>

      {/* WebXR 일괄 실행 바 */}
      {webXrOpen && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-800/80 pt-2 text-xs">
          <span className="shrink-0 font-semibold text-sky-300">🌐 WebXR</span>
          {webXrApps.length > 0 && (
            <select
              value={webXrApps.find((a) => a.url === trimmedWebXr)?.id ?? ''}
              onChange={(e) => {
                const chosen = webXrApps.find((a) => a.id === e.target.value);
                if (chosen) setWebXrUrl(chosen.url);
              }}
              title="webxr-apps/ 폴더에서 자동 감지된 WebXR 앱 선택"
              className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100 outline-none focus:border-sky-400"
            >
              {webXrApps.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} (:{a.httpsPort})
                </option>
              ))}
              {!webXrApps.some((a) => a.url === trimmedWebXr) && <option value="">직접 입력</option>}
            </select>
          )}
          <input
            value={webXrUrl}
            onChange={(e) => setWebXrUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !off && trimmedWebXr) {
                e.preventDefault();
                launchWebXr();
              }
            }}
            spellCheck={false}
            placeholder="https://localhost:8443 (자동으로 관제 PC IP 매칭)"
            title="https://localhost:8443 으로 두면 각 HMD와 같은 대역의 관제 PC IP로 자동 변환됩니다. 별도 서버라면 https://10.x.x.x:8443 입력"
            className="min-w-[14rem] flex-1 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-sky-400 sm:max-w-xs"
          />
          <label
            className="flex cursor-pointer items-center gap-1 rounded-md bg-slate-950/80 px-2 py-1 text-[11px] text-emerald-300 ring-1 ring-slate-800"
            title="Agent v1.2.0 내장 http://localhost:29080 보안 터널을 통해 '고급 → 안전하지 않음으로 이동' 인증서 경고를 완전히 제거합니다"
          >
            <input
              type="checkbox"
              checked={webXrTunnel}
              onChange={(e) => setWebXrTunnel(e.target.checked)}
              className="h-3 w-3 rounded accent-emerald-400"
            />
            <span>🔒 인증서 경고 제거</span>
          </label>
          <label
            className="flex cursor-pointer items-center gap-1 rounded-md bg-slate-950/80 px-2 py-1 text-[11px] text-slate-200 ring-1 ring-slate-800"
            title="각 HMD 별칭(?name=No.1&autojoin=1)을 자동 전달해 교육생 이름 입력 단계를 생략합니다"
          >
            <input
              type="checkbox"
              checked={webXrAlias}
              onChange={(e) => setWebXrAlias(e.target.checked)}
              className="h-3 w-3 rounded accent-sky-400"
            />
            <span>🏷 기기명 자동입장</span>
          </label>
          <button
            type="button"
            disabled={off || !trimmedWebXr}
            onClick={launchWebXr}
            className={`${btn} bg-sky-500 font-semibold text-slate-950 hover:bg-sky-400`}
          >
            ▶ WebXR 일괄 열기
          </button>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'STOP_APP', params: { packageName: 'com.oculus.browser' } })}
            className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
            title="모든 대상 기기의 메타 퀘스트 브라우저 종료"
          >
            ■ 브라우저 종료
          </button>
          <button
            type="button"
            onClick={openWebXrAdmin}
            className={`${btn} bg-slate-800 text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700`}
            title="새 탭에서 WebXR 강사 컨트롤 데스크(/admin) 열기"
          >
            🎛 강사 콘솔
          </button>
        </div>
      )}

      {/* 즐겨찾기 퀵 바 */}
      {favorites.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-800/70 pt-2">
          <span className="shrink-0 text-[11px] font-semibold text-amber-300">★ 즐겨찾기</span>
          {favorites.map((fav) => {
            const active = fav.packageName === trimmed;
            return (
              <div
                key={fav.packageName}
                className={`inline-flex items-center overflow-hidden rounded-md text-xs ring-1 transition ${
                  active
                    ? 'bg-sky-500/20 text-sky-200 ring-sky-400/50'
                    : 'bg-slate-950/70 text-slate-200 ring-slate-700/80 hover:ring-slate-500'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setPkg(fav.packageName)}
                  title={`${fav.label} (${fav.packageName}) 선택`}
                  className="max-w-[11rem] truncate px-2 py-0.5 text-left font-medium hover:text-sky-300"
                >
                  {fav.label}
                </button>
                <button
                  type="button"
                  disabled={off}
                  onClick={() => {
                    setPkg(fav.packageName);
                    launchPackage(fav.packageName);
                  }}
                  title={`${fav.label} 바로 실행`}
                  className="border-l border-slate-700/80 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300 hover:bg-sky-500 hover:text-slate-950 disabled:opacity-40"
                >
                  ▶
                </button>
                <button
                  type="button"
                  onClick={() => toggleFavorite(fav)}
                  title="즐겨찾기에서 제거"
                  className="border-l border-slate-700/80 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
                >
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 2행: 전원 · 음량/밝기 · 슬립방지 · 교육생 제어 (초슬림 1줄) */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-t border-slate-800/80 pt-2 text-xs">
        <div className="flex items-center gap-1">
          <button
            className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
            disabled={off}
            onClick={() => onSend({ action: 'WAKE_UP', params: {} })}
          >
            ☀ 깨우기
          </button>
          <button
            className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
            disabled={off}
            onClick={() => onSend({ action: 'SLEEP', params: {} })}
            title="OS 깊은 슬립으로 빠지지 않고 화면만 암전(백라이트 최저)시켜 절전합니다."
          >
            🌙 재우기
          </button>
          <button
            className={`${btn} bg-slate-800 text-slate-200 ring-1 ring-slate-700 hover:bg-slate-700`}
            disabled={off}
            onClick={() => onSend({ action: 'CLEAR_MEMORY', params: {} })}
            title="백그라운드 앱 정리"
          >
            🧹 정리
          </button>
          <button
            className={`${btn} bg-rose-500/90 text-white hover:bg-rose-400`}
            disabled={off}
            onClick={reboot}
          >
            ⟳ 재부팅
          </button>
          <button
            className={`${btn} bg-rose-700 text-white hover:bg-rose-600`}
            disabled={off}
            onClick={shutdown}
            title="대상 기기(선택 없으면 전체)의 전원을 완전히 종료합니다 (무선 ADB 필요)."
          >
            ⏻ 전원 종료
          </button>
        </div>

        <span className="hidden h-4 w-px bg-slate-800 sm:block" />

        <div
          className="flex items-center gap-1.5"
          title="슬라이드를 움직이면 선택 여부와 관계없이 대상 기기에 즉시 적용됩니다"
        >
          <span className="text-slate-400">🔊</span>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            disabled={disabled || targetCount === 0}
            value={volumePct}
            onChange={(e) => handleVolumeChange(Number(e.target.value))}
            onPointerUp={() => flushVolume()}
            onTouchEnd={() => flushVolume()}
            onKeyUp={() => flushVolume()}
            className="h-1.5 w-24 cursor-pointer accent-sky-400 disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="음량 조절 (즉시 적용)"
          />
          <span
            className={`w-10 text-right font-medium tabular-nums transition-colors ${
              volSynced ? 'text-emerald-300' : 'text-slate-200'
            }`}
          >
            {volumePct}%{volSynced ? '✓' : ''}
          </span>
        </div>

        <div
          className="flex items-center gap-1.5"
          title="슬라이드를 움직이면 선택 여부와 관계없이 대상 기기에 즉시 적용됩니다"
        >
          <span className="text-slate-400">☀</span>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            disabled={disabled || targetCount === 0}
            value={brightnessPct}
            onChange={(e) => handleBrightnessChange(Number(e.target.value))}
            onPointerUp={() => flushBrightness()}
            onTouchEnd={() => flushBrightness()}
            onKeyUp={() => flushBrightness()}
            className="h-1.5 w-24 cursor-pointer accent-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="화면 밝기 조절 (즉시 적용)"
          />
          <span
            className={`w-10 text-right font-medium tabular-nums transition-colors ${
              brightSynced ? 'text-emerald-300' : 'text-slate-200'
            }`}
          >
            {brightnessPct}%{brightSynced ? '✓' : ''}
          </span>
        </div>

        <span className="hidden h-4 w-px bg-slate-800 sm:block" />

        <div className="flex items-center gap-1">
          <span className="text-[11px] text-slate-400">슬립방지</span>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'SET_KEEP_AWAKE', params: { enabled: true } })}
            className="rounded bg-slate-700 px-2 py-0.5 text-[11px] font-medium text-slate-100 hover:bg-slate-600 disabled:opacity-40"
          >
            켜기
          </button>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'SET_KEEP_AWAKE', params: { enabled: false } })}
            className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
          >
            해제
          </button>
        </div>

        <span className="hidden h-4 w-px bg-slate-800 sm:block" />

        <div className="flex items-center gap-1">
          <span
            className="text-[11px] text-slate-400"
            title="Quest 가디언 바운더리 팝업/경계 제어 (무선 ADB 필요)"
          >
            바운더리
          </span>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'SET_GUARDIAN', params: { enabled: false } })}
            title="바운더리 일시 중지 — 교육생 위치 이동/미설정 시에도 경계 설정 팝업 없이 바로 실행됩니다 (재부팅 시 자동 재적용)"
            className="rounded bg-slate-700 px-2 py-0.5 text-[11px] font-medium text-slate-100 hover:bg-slate-600 disabled:opacity-40"
          >
            끄기
          </button>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'SET_GUARDIAN', params: { enabled: true } })}
            title="바운더리 다시 활성화"
            className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
          >
            켜기
          </button>
        </div>

        <span className="hidden h-4 w-px bg-slate-800 sm:block" />

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={off}
            onClick={() =>
              onSend({
                action: 'SET_ATTENTION',
                params: { enabled: true, message: '잠시 대기해 주세요\n강사의 안내를 따라주세요' },
              })
            }
            className="rounded bg-sky-500/20 px-2 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-500/30 disabled:opacity-40"
          >
            ⏸ 집중
          </button>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'SET_ATTENTION', params: { enabled: false } })}
            className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
          >
            재개
          </button>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'CLOSE_POPUPS', params: { goHome: false } })}
            className="rounded bg-slate-700 px-2 py-0.5 text-[11px] font-medium text-slate-100 hover:bg-slate-600 disabled:opacity-40"
          >
            ↩ 팝업
          </button>
          <button
            type="button"
            disabled={off}
            onClick={() => onSend({ action: 'CLOSE_POPUPS', params: { goHome: true } })}
            className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
          >
            ⌂ 홈
          </button>
        </div>
      </div>
    </section>
  );
}
