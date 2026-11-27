import { useEffect, useMemo, useRef, useState } from 'react';
import type { InstalledApp } from '../hooks/useQuestSocket';

export interface FavoriteApp {
  packageName: string;
  label: string;
}

interface Props {
  value: string;
  apps: InstalledApp[];
  favorites: FavoriteApp[];
  loadingApps: boolean;
  disabled: boolean;
  onChange: (packageName: string) => void;
  onToggleFavorite: (app: FavoriteApp) => void;
  onRefreshApps: () => void;
}

const SYSTEM_PREFIXES = ['com.android.', 'com.oculus.', 'com.meta.', 'com.facebook.', 'com.whatsapp.'];

function isSystemApp(pkg: string): boolean {
  return SYSTEM_PREFIXES.some((p) => pkg.startsWith(p));
}

export default function AppPicker({
  value,
  apps,
  favorites,
  loadingApps,
  disabled,
  onChange,
  onToggleFavorite,
  onRefreshApps,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hideSystem, setHideSystem] = useState(true);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const favSet = useMemo(() => new Set(favorites.map((f) => f.packageName)), [favorites]);

  const labelByPkg = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of apps) map.set(a.packageName, a.label);
    for (const f of favorites) {
      if (!map.has(f.packageName)) map.set(f.packageName, f.label);
    }
    return map;
  }, [apps, favorites]);

  const trimmed = value.trim();
  const isCurrentFav = trimmed !== '' && favSet.has(trimmed);
  const currentLabel = trimmed ? labelByPkg.get(trimmed) : undefined;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      window.setTimeout(() => searchInputRef.current?.focus(), 0);
    } else {
      setQuery('');
    }
  }, [open]);

  const { favItems, otherItems, hiddenSystemCount } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (a: FavoriteApp) =>
      !q || a.label.toLowerCase().includes(q) || a.packageName.toLowerCase().includes(q);

    // 즐겨찾기 목록 (설치 목록의 최신 label 우선 반영)
    const favList: FavoriteApp[] = favorites
      .map((f) => ({ packageName: f.packageName, label: labelByPkg.get(f.packageName) ?? f.label }))
      .filter(matches);

    let hiddenCount = 0;
    const rest: FavoriteApp[] = [];
    for (const a of apps) {
      if (favSet.has(a.packageName)) continue;
      if (hideSystem && !q && isSystemApp(a.packageName)) {
        hiddenCount++;
        continue;
      }
      if (matches(a)) rest.push(a);
    }
    return { favItems: favList, otherItems: rest, hiddenSystemCount: hiddenCount };
  }, [apps, favorites, favSet, hideSystem, labelByPkg, query]);

  const selectApp = (pkg: string) => {
    onChange(pkg);
    setOpen(false);
  };

  const toggleCurrentFavorite = () => {
    if (!trimmed) return;
    onToggleFavorite({
      packageName: trimmed,
      label: currentLabel || trimmed.split('.').pop() || trimmed,
    });
  };

  const renderRow = (item: FavoriteApp) => {
    const active = item.packageName === trimmed;
    const isFav = favSet.has(item.packageName);
    return (
      <div
        key={item.packageName}
        className={`flex items-center gap-2 px-3 py-1.5 transition ${
          active ? 'bg-sky-500/15' : 'hover:bg-slate-800/70'
        }`}
      >
        <button
          type="button"
          onClick={() => selectApp(item.packageName)}
          className="flex min-w-0 flex-1 flex-col text-left"
        >
          <span className={`truncate text-xs font-semibold ${active ? 'text-sky-300' : 'text-slate-100'}`}>
            {item.label}
          </span>
          <span className="truncate font-mono text-[10px] text-slate-400">{item.packageName}</span>
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite(item);
          }}
          title={isFav ? '즐겨찾기 해제' : '즐겨찾기 추가'}
          className={`grid h-6 w-6 shrink-0 place-items-center rounded-md text-sm transition ${
            isFav
              ? 'text-amber-400 hover:bg-amber-400/15'
              : 'text-slate-500 hover:bg-slate-700 hover:text-amber-300'
          }`}
        >
          {isFav ? '★' : '☆'}
        </button>
      </div>
    );
  };

  return (
    <div ref={containerRef} className="relative flex min-w-[14rem] flex-1 items-center gap-1">
      <div className="relative flex min-w-0 flex-1 items-center">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setOpen(true)}
          placeholder="앱 선택 또는 패키지명 입력…"
          spellCheck={false}
          title={currentLabel ? `${currentLabel} (${trimmed})` : '앱 패키지명'}
          className="w-full rounded-md border border-slate-700 bg-slate-950 py-1 pr-14 pl-2.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-400"
        />
        <div className="absolute right-1 flex items-center gap-0.5">
          <button
            type="button"
            disabled={!trimmed}
            onClick={toggleCurrentFavorite}
            title={isCurrentFav ? '현재 앱 즐겨찾기 해제' : '현재 앱 즐겨찾기 추가'}
            className={`grid h-5 w-5 place-items-center rounded text-xs transition disabled:opacity-30 ${
              isCurrentFav
                ? 'text-amber-400 hover:bg-amber-400/15'
                : 'text-slate-400 hover:bg-slate-800 hover:text-amber-300'
            }`}
          >
            {isCurrentFav ? '★' : '☆'}
          </button>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            title="앱 목록 열기"
            aria-expanded={open}
            className="grid h-5 w-5 place-items-center rounded text-[11px] text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            {open ? '▴' : '▾'}
          </button>
        </div>
      </div>

      <button
        type="button"
        disabled={disabled || loadingApps}
        onClick={onRefreshApps}
        title="기기에서 설치된 앱 목록 새로고침"
        className="shrink-0 rounded-md bg-slate-800 px-2 py-1 text-xs font-medium text-sky-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
      >
        {loadingApps ? '…' : '↻'}
      </button>

      {open && (
        <div className="absolute top-full left-0 z-40 mt-1.5 w-full min-w-[21rem] max-w-[29rem] overflow-hidden rounded-xl bg-slate-900 shadow-2xl ring-1 ring-slate-700">
          {/* 검색 & 필터 헤더 */}
          <div className="flex items-center gap-1.5 border-b border-slate-800 bg-slate-950/70 p-2">
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="앱 이름 · 패키지명 검색…"
              spellCheck={false}
              className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100 outline-none focus:border-sky-400"
            />
            <button
              type="button"
              onClick={() => setHideSystem((v) => !v)}
              title="Meta/Android 기본 시스템 앱 숨기기"
              className={`shrink-0 rounded-md px-2 py-1 text-[11px] font-medium ring-1 transition ${
                hideSystem
                  ? 'bg-sky-500/20 text-sky-300 ring-sky-400/40'
                  : 'bg-slate-800 text-slate-400 ring-slate-700 hover:text-slate-200'
              }`}
            >
              {hideSystem ? '시스템 숨김' : '전체 표시'}
            </button>
          </div>

          {/* 스크롤 리스트 */}
          <div className="max-h-72 overflow-y-auto">
            {favItems.length > 0 && (
              <div>
                <div className="sticky top-0 z-10 flex items-center justify-between bg-slate-950/90 px-3 py-1 text-[10px] font-semibold tracking-wide text-amber-300 uppercase backdrop-blur-sm">
                  <span>★ 즐겨찾기 ({favItems.length})</span>
                </div>
                <div className="divide-y divide-slate-800/50">{favItems.map(renderRow)}</div>
              </div>
            )}

            <div>
              <div className="sticky top-0 z-10 flex items-center justify-between bg-slate-950/90 px-3 py-1 text-[10px] font-semibold tracking-wide text-slate-400 uppercase backdrop-blur-sm">
                <span>설치된 앱 ({otherItems.length})</span>
                {hiddenSystemCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setHideSystem(false)}
                    className="text-[10px] font-normal text-sky-400 hover:underline"
                  >
                    시스템 앱 {hiddenSystemCount}개 보기
                  </button>
                )}
              </div>
              {otherItems.length > 0 ? (
                <div className="divide-y divide-slate-800/50">{otherItems.map(renderRow)}</div>
              ) : (
                <div className="px-3 py-5 text-center text-xs text-slate-500">
                  {apps.length === 0
                    ? '불러온 앱 목록이 없습니다. 오른쪽 ↻ 버튼을 눌러 조회하세요.'
                    : '검색 결과가 없습니다.'}
                </div>
              )}
            </div>

            {query.trim() !== '' && !labelByPkg.has(query.trim()) && (
              <div className="border-t border-slate-800 p-2">
                <button
                  type="button"
                  onClick={() => selectApp(query.trim())}
                  className="w-full rounded-md bg-slate-800 px-2.5 py-1.5 text-left font-mono text-xs text-sky-300 hover:bg-slate-700"
                >
                  + &ldquo;{query.trim()}&rdquo; 직접 입력으로 선택
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
