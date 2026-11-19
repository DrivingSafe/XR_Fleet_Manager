import { TONE, type Tone } from '../lib/status';

interface Props {
  label: string;
  tone: Tone;
  dot?: boolean;
  title?: string;
}

export default function StatusChip({ label, tone, dot = false, title }: Props) {
  const t = TONE[tone];
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${t.chip}`}
    >
      {dot && <span className={`h-1.5 w-1.5 rounded-full ${t.dot}`} />}
      {label}
    </span>
  );
}
