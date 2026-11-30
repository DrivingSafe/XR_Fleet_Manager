import type { DeviceGroup } from '../lib/groups';
import StatusChip from './StatusChip';

interface Props {
  group: DeviceGroup;
  selected: Set<string>;
  columns?: number;
  minTilePx?: number;
  gapPx?: number;
  hideHeader?: boolean;
  onSelectGroup: (serials: string[], select: boolean) => void;
  children: React.ReactNode;
}

export default function GroupSection({
  group,
  selected,
  columns,
  minTilePx = 250,
  gapPx = 12,
  hideHeader = false,
  onSelectGroup,
  children,
}: Props) {
  const serials = group.devices.map((d) => d.serial);
  const onlineCount = group.devices.filter((d) => d.status === 'ONLINE').length;
  const selectedCount = serials.filter((s) => selected.has(s)).length;
  const allSelected = serials.length > 0 && selectedCount === serials.length;

  const gridStyle: React.CSSProperties = {
    gap: `${gapPx}px`,
    gridTemplateColumns: columns
      ? `repeat(${columns}, minmax(0, 1fr))`
      : `repeat(auto-fill, minmax(${minTilePx}px, 1fr))`,
  };

  if (hideHeader) {
    return (
      <div className="grid" style={gridStyle}>
        {children}
      </div>
    );
  }

  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-slate-200">{group.label}</h2>
        {!group.verified && <StatusChip label="미검증" tone="warn" />}
        <span className="text-xs text-slate-400">
          {group.devices.length}대 · 온라인 {onlineCount} · 선택 {selectedCount}
        </span>
        <button
          type="button"
          onClick={() => onSelectGroup(serials, !allSelected)}
          className="ml-auto rounded-md px-2 py-0.5 text-[11px] text-slate-400 ring-1 ring-slate-700 hover:text-slate-200"
        >
          {allSelected ? '그룹 선택 해제' : '그룹 전체 선택'}
        </button>
      </div>
      <div className="grid" style={gridStyle}>
        {children}
      </div>
    </section>
  );
}
