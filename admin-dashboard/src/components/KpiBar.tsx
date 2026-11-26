import { TONE, type Tone } from '../lib/status';

interface Props {
  total: number;
  online: number;
  adbConnected: number;
  mirroring: number;
  kiosk: number;
}

function Kpi({ label, value, sub, tone }: { label: string; value: number; sub?: string; tone: Tone }) {
  const color = value > 0 ? TONE[tone].text : 'text-slate-500';
  return (
    <div className="flex items-baseline gap-1.5 rounded-lg bg-slate-950/70 px-2.5 py-1 ring-1 ring-slate-800">
      <span className="text-[11px] text-slate-400">{label}</span>
      <span className={`text-sm font-bold tabular-nums ${color}`}>{value}</span>
      {sub && <span className="text-[10px] text-slate-500">{sub}</span>}
    </div>
  );
}

export default function KpiBar({ total, online, adbConnected, mirroring, kiosk }: Props) {
  return (
    <div className="ml-auto flex flex-wrap items-center gap-1.5">
      <Kpi label="전체" value={total} tone="info" />
      <Kpi label="온라인" value={online} sub={`/${total}`} tone="ok" />
      <Kpi label="ADB" value={adbConnected} sub={`/${total}`} tone="info" />
      <Kpi label="미러링" value={mirroring} sub={`/${online}`} tone="info" />
      <Kpi label="고정" value={kiosk} sub={`/${total}`} tone="warn" />
    </div>
  );
}
