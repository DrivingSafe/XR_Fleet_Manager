import {
  MAX_GRID_COLS,
  MIN_GRID_COLS,
  QUICK_COL_PRESETS,
  clampCols,
  type GridConfig,
} from '../lib/gridLayout';

interface Props {
  config: GridConfig;
  resolvedColumns?: number;
  onChange: (next: GridConfig) => void;
}

export default function GridControl({ config, resolvedColumns, onChange }: Props) {
  const activeCol = config.preset === 'col' ? config.columns : resolvedColumns ?? 5;
  const isCustomCol =
    config.preset === 'col' && !(QUICK_COL_PRESETS as readonly number[]).includes(config.columns);

  const stepCol = (delta: number) => {
    const base = config.preset === 'col' ? config.columns : resolvedColumns ?? 5;
    onChange({ preset: 'col', columns: clampCols(base + delta) });
  };

  return (
    <div
      className="flex items-center rounded-lg bg-slate-900 p-0.5 text-[11px] ring-1 ring-slate-800"
      title="격자 배치 조절 — '한화면'은 20대 이상도 스크롤 없이 한 모니터에 자동 맞춤"
    >
      <button
        type="button"
        onClick={() => onChange({ ...config, preset: 'fit' })}
        className={`rounded-md px-2 py-0.5 font-medium transition ${
          config.preset === 'fit'
            ? 'bg-sky-500 text-slate-950'
            : 'text-slate-400 hover:text-slate-200'
        }`}
        title="현재 모니터 높이와 기기 대수에 맞춰 스크롤 없이 한 화면에 자동 배치"
      >
        한화면{config.preset === 'fit' && resolvedColumns ? `(${resolvedColumns}열)` : ''}
      </button>

      <button
        type="button"
        onClick={() => onChange({ ...config, preset: 'auto' })}
        className={`rounded-md px-1.5 py-0.5 font-medium transition ${
          config.preset === 'auto'
            ? 'bg-slate-700 text-slate-100'
            : 'text-slate-400 hover:text-slate-200'
        }`}
        title="창 너비에 맞춰 기본 크기로 자동 줄바꿈"
      >
        자동
      </button>

      <span className="mx-0.5 h-3.5 w-px bg-slate-800" />

      <button
        type="button"
        disabled={config.preset === 'col' && config.columns <= MIN_GRID_COLS}
        onClick={() => stepCol(-1)}
        className="rounded px-1.5 py-0.5 font-bold text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-35"
        title="열 수 줄이기 (화면 크게)"
        aria-label="열 수 줄이기"
      >
        −
      </button>

      {QUICK_COL_PRESETS.map((c) => {
        const active = config.preset === 'col' && config.columns === c;
        return (
          <button
            key={c}
            type="button"
            onClick={() => onChange({ preset: 'col', columns: c })}
            className={`rounded-md px-1.5 py-0.5 font-medium tabular-nums transition ${
              active ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
            }`}
            title={`${c}열 고정`}
          >
            {c}열
          </button>
        );
      })}

      {isCustomCol && (
        <span className="rounded-md bg-sky-500 px-1.5 py-0.5 font-semibold tabular-nums text-slate-950">
          {activeCol}열
        </span>
      )}

      <button
        type="button"
        disabled={config.preset === 'col' && config.columns >= MAX_GRID_COLS}
        onClick={() => stepCol(1)}
        className="rounded px-1.5 py-0.5 font-bold text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-35"
        title="열 수 늘리기 (한 줄에 더 많이 표시, 최대 12열)"
        aria-label="열 수 늘리기"
      >
        +
      </button>
    </div>
  );
}
