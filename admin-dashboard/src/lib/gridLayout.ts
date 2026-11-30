export type GridPreset = 'fit' | 'auto' | 'col';

export interface GridConfig {
  preset: GridPreset;
  /** preset === 'col' 일 때 수동 열 수 (2 ~ 12) */
  columns: number;
}

export interface ComputedGrid {
  /** undefined 이면 CSS auto-fill minmax 사용 */
  columns?: number;
  /** 한 화면 맞춤 시 각 타일의 고정 높이(px). undefined 이면 기본 16:9 aspect-video 사용 */
  tileHeightPx?: number;
  /** 그리드 간격(px) */
  gapPx: number;
  /** 타일 하단 바 축소 여부 (6열 이상 또는 집중 모드 / 작은 높이) */
  compact: boolean;
  /** auto-fill 시 최소 타일 폭(px) */
  minTilePx: number;
}

export const MIN_GRID_COLS = 2;
export const MAX_GRID_COLS = 12;
export const QUICK_COL_PRESETS = [4, 5, 6, 7, 8] as const;

const COMPACT_FOOTER_PX = 24;
const NORMAL_FOOTER_PX = 34;
const MIN_FIT_TILE_H = 104;

export function clampCols(n: number): number {
  return Math.max(MIN_GRID_COLS, Math.min(MAX_GRID_COLS, Math.round(n)));
}

/**
 * 가용 가로(availW) × 세로(availH) 영역 안에 count 대의 16:9 타일을
 * 스크롤 없이 가장 크게 배치하는 최적 열 수와 타일 높이를 계산한다.
 */
export function computeOptimalFit(
  count: number,
  availW: number,
  availH: number,
  gapPx = 6,
  footerPx = COMPACT_FOOTER_PX,
): { columns: number; tileHeightPx?: number } {
  if (count <= 0 || availW <= 0 || availH <= 0) {
    return { columns: 5 };
  }

  const maxCols = Math.min(Math.max(1, count), MAX_GRID_COLS);
  let bestCols = Math.min(5, maxCols);
  let bestHeight: number | undefined;
  let bestFits = false;
  let bestScore = -1;

  for (let cols = 1; cols <= maxCols; cols++) {
    const rows = Math.ceil(count / cols);
    const cellW = (availW - (cols - 1) * gapPx) / cols;
    if (cellW < 110 && cols > 1) continue;

    const naturalVideoH = (cellW * 9) / 16;
    const naturalCellH = naturalVideoH + footerPx;
    const maxFitCellH = (availH - (rows - 1) * gapPx) / rows;

    const fits = maxFitCellH >= MIN_FIT_TILE_H;
    const cellH = fits
      ? Math.min(naturalCellH, maxFitCellH)
      : Math.min(naturalCellH, Math.max(MIN_FIT_TILE_H, maxFitCellH));

    const videoH = Math.max(1, cellH - footerPx);
    // 셀 내부에 실제로 들어가는 16:9 유효 영상 면적으로 점수 산정
    const effW = Math.min(cellW, (videoH * 16) / 9);
    const effH = (effW * 9) / 16;
    const area = effW * effH;

    // 16:9 대비 지나치게 납작한 비율(가로 긴 띠) 및 마지막 줄 빈칸 미세 보정
    const ratio = cellW / videoH;
    const ratioDiff = Math.abs(ratio - 16 / 9);
    const widePenalty = ratio > 2.35 ? Math.max(0.25, 1 - (ratio - 2.35) * 0.45) : 1;
    const aspectFactor = (1 - Math.min(0.35, ratioDiff * 0.09)) * widePenalty;
    const emptySlots = cols * rows - count;
    const fillFactor = 1 - (emptySlots / (cols * rows)) * 0.04;
    const score = area * aspectFactor * fillFactor;

    if (fits && !bestFits) {
      bestFits = true;
      bestScore = score;
      bestCols = cols;
      bestHeight = cellH < naturalCellH - 1 ? Math.floor(cellH) : undefined;
    } else if (fits === bestFits && score > bestScore) {
      bestScore = score;
      bestCols = cols;
      bestHeight = fits && cellH < naturalCellH - 1 ? Math.floor(cellH) : undefined;
    }
  }

  return { columns: bestCols, tileHeightPx: bestHeight };
}

export function resolveGridLayout(params: {
  config: GridConfig;
  deviceCount: number;
  availW: number;
  availH: number;
  focusMode: boolean;
  viewMode: 'screen' | 'detail';
}): ComputedGrid {
  const { config, deviceCount, availW, availH, focusMode, viewMode } = params;
  const effectiveScreenView = focusMode || viewMode === 'screen';

  if (config.preset === 'auto') {
    const gapPx = focusMode ? 8 : 12;
    const minTilePx = focusMode ? 230 : effectiveScreenView ? 250 : 250;
    return {
      columns: undefined,
      tileHeightPx: undefined,
      gapPx,
      compact: focusMode,
      minTilePx,
    };
  }

  if (config.preset === 'fit' && effectiveScreenView) {
    const gapPx = deviceCount >= 25 ? 6 : 8;
    const { columns, tileHeightPx } = computeOptimalFit(
      Math.max(1, deviceCount),
      availW,
      availH,
      gapPx,
      COMPACT_FOOTER_PX,
    );
    const compact = focusMode || columns >= 5 || tileHeightPx !== undefined;
    return {
      columns,
      tileHeightPx,
      gapPx,
      compact,
      minTilePx: 160,
    };
  }

  // 수동 열 지정 ('col') 또는 상세 보기에서의 'fit' 폴백
  const columns =
    config.preset === 'fit'
      ? clampCols(deviceCount >= 30 ? 6 : deviceCount >= 20 ? 5 : 4)
      : clampCols(config.columns);
  const compact = focusMode || columns >= 6;
  const gapPx = columns >= 7 ? 6 : compact ? 8 : 10;

  // 집중 모드에서 수동 열(예: 5열×4행=20대, 6열×5행=30대)을 골랐을 때도
  // 비율 훼손 없이 한 화면에 들어갈 수 있으면 행 높이를 자동 맞춤
  let tileHeightPx: number | undefined;
  if (focusMode && effectiveScreenView && deviceCount > 0 && availW > 0 && availH > 0) {
    const rows = Math.ceil(deviceCount / columns);
    const footerPx = compact ? COMPACT_FOOTER_PX : NORMAL_FOOTER_PX;
    const cellW = (availW - (columns - 1) * gapPx) / columns;
    const naturalCellH = (cellW * 9) / 16 + footerPx;
    const maxFitCellH = (availH - (rows - 1) * gapPx) / rows;
    const fitVideoH = maxFitCellH - footerPx;
    if (
      maxFitCellH < naturalCellH - 1 &&
      maxFitCellH >= MIN_FIT_TILE_H &&
      fitVideoH > 0 &&
      cellW / fitVideoH <= 2.25
    ) {
      tileHeightPx = Math.floor(maxFitCellH);
    }
  }

  return {
    columns,
    tileHeightPx,
    gapPx,
    compact,
    minTilePx: 160,
  };
}
