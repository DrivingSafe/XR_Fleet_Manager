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
    <div className="rounded-lg bg-slate-900/70 px-3.5 py-2 ring-1 ring-slate-700/60">
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className="flex items-baseline gap-1">
        <span className={`text-xl font-semibold tabular-nums ${color}`}>{value}</span>
        {sub && <span className="text-[11px] text-slate-500">{sub}</span>}
      </div>
    </div>
  );
}

export default function KpiBar({ total, online, adbConnected, mirroring, kiosk }: Props) {
  return (
    <div className="ml-auto flex flex-wrap gap-2">
      <Kpi label="전체" value={total} tone="info" />
      <Kpi label="온라인" value={online} sub={`/${total}`} tone="ok" />
      <Kpi label="ADB 연결" value={adbConnected} sub={`/${total}`} tone="info" />
      <Kpi label="미러링" value={mirroring} sub={`/${online}`} tone="info" />
      <Kpi label="앱 고정" value={kiosk} sub={`/${total}`} tone="warn" />
    </div>
  );
}
