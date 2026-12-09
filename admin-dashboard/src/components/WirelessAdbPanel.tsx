import { useEffect, useState } from 'react';
import type { AdbWirelessDevice, WirelessAdbStatus } from '../hooks/useAdbStatus';

interface Props {
  apiUrl: string;
  connected: boolean;
  status: WirelessAdbStatus | null;
  onRefresh: (force?: boolean) => Promise<void>;
}

export default function WirelessAdbPanel({ apiUrl, connected, status, onRefresh }: Props) {
  const [open, setOpen] = useState(false);
  const [selectedUsb, setSelectedUsb] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const list = status?.usbDevices ?? [];
    setSelectedUsb((prev) => {
      if (prev && list.some((d) => d.serial === prev)) return prev;
      return list[0]?.serial ?? '';
    });
  }, [status]);

  const connectUsb = async (serialOverride?: string) => {
    const targetSerial = serialOverride ?? (selectedUsb || undefined);
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`${apiUrl}/api/adb/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serial: targetSerial }),
      });
      const data = (await res.json()) as { ok: boolean; message: string };
      setMsg({ ok: data.ok, text: data.message });
      await onRefresh(true);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const togglePreview = async (d: AdbWirelessDevice) => {
    setBusy(true);
    setMsg(null);
    try {
      const url = d.previewRunning ? `${apiUrl}/api/adb/preview/stop` : `${apiUrl}/api/adb/preview/start`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: d.target, title: `${d.model} (${d.ip})` }),
      });
      const data = (await res.json()) as { ok: boolean; message: string };
      setMsg({ ok: data.ok, text: data.message });
      await onRefresh(true);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (target: string) => {
    setBusy(true);
    try {
      await fetch(`${apiUrl}/api/adb/disconnect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target }),
      });
      await onRefresh(true);
    } finally {
      setBusy(false);
    }
  };

  const toolBadge = (name: string, ok?: boolean) => (
    <span
      className={`rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${
        ok
          ? 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/30'
          : 'bg-rose-400/15 text-rose-300 ring-rose-400/30'
      }`}
    >
      {name} {ok ? '✓' : '✗'}
    </span>
  );

  return (
    <section className="rounded-xl bg-slate-900/80 px-3 py-1.5 ring-1 ring-slate-700/60">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-xs font-semibold text-slate-100 hover:text-sky-300"
        >
          <span>{open ? '▾' : '▸'}</span>
          <span>무선 ADB · scrcpy</span>
        </button>
        {status && (
          <div className="flex items-center gap-1.5">
            {toolBadge('ADB', status.tools.adb)}
            {status.tools.scrcpy ? (
              toolBadge('scrcpy', true)
            ) : (
              <span
                className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] font-medium text-slate-400 ring-1 ring-inset ring-slate-700"
                title="별도 창 미리보기용 선택 도구입니다. 대시보드 화면 모니터링은 scrcpy 없이도 정상 동작합니다."
              >
                scrcpy 선택(미설치)
              </span>
            )}
            {toolBadge('ffmpeg', status.tools.ffmpeg)}
          </div>
        )}
        <span className="ml-auto text-xs text-slate-400">
          USB 인식 {status?.usbDevices.length ?? 0}대 · 무선 연결 {status?.wirelessDevices.length ?? 0}대 · 실행 중 미리보기{' '}
          {status?.wirelessDevices.filter((d) => d.previewRunning).length ?? 0}대
        </span>
      </div>

      {open && (
        <div className="mt-3 flex flex-col gap-3 border-t border-slate-800 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedUsb}
              onChange={(e) => setSelectedUsb(e.target.value)}
              disabled={!connected || (status?.usbDevices.length ?? 0) === 0}
              className="min-w-[16rem] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 outline-none focus:border-sky-400 disabled:opacity-50"
            >
              {(status?.usbDevices.length ?? 0) === 0 ? (
                <option value="">USB로 연결된 기기 없음 (케이블을 꽂아주세요)</option>
              ) : (
                status?.usbDevices.map((d) => (
                  <option key={d.serial} value={d.serial}>
                    {d.model} · {d.serial} ({d.state === 'device' ? '준비됨' : d.state})
                  </option>
                ))
              )}
            </select>
            <button
              type="button"
              disabled={!connected || busy || (status?.usbDevices.length ?? 0) === 0}
              onClick={() => void connectUsb()}
              className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
            >
              {busy ? '연결 진행 중…' : '🔗 연결 (무선 ADB 전환)'}
            </button>
            <button
              type="button"
              disabled={!connected}
              onClick={() => void onRefresh(true)}
              className="rounded-lg bg-slate-800 px-3 py-2 text-xs text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
            >
              새로고침
            </button>
          </div>

          {msg && (
            <div
              className={`rounded-lg px-3 py-2 text-xs ring-1 ${
                msg.ok
                  ? 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/30'
                  : 'bg-rose-500/10 text-rose-300 ring-rose-500/30'
              }`}
            >
              {msg.text}
            </div>
          )}

          {status && status.usbDevices.length > 0 && (
            <div className="divide-y divide-slate-800 rounded-lg bg-slate-950/70 ring-1 ring-slate-800">
              <div className="px-3 py-1.5 text-[11px] font-medium text-sky-300">
                연결된 USB 인식 기기 ({status.usbDevices.length}대)
              </div>
              {status.usbDevices.map((u) => (
                <div key={u.serial} className="flex flex-wrap items-center gap-2.5 px-3 py-1.5 text-xs">
                  <span className={`h-2 w-2 rounded-full ${u.state === 'device' ? 'bg-emerald-400' : 'bg-amber-400'}`} />
                  <span className="font-medium text-slate-100">{u.model}</span>
                  <span className="font-mono text-slate-400">{u.serial}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      u.state === 'device' ? 'bg-emerald-400/15 text-emerald-300' : 'bg-amber-400/15 text-amber-300'
                    }`}
                  >
                    {u.state === 'device' ? '준비됨' : u.state === 'unauthorized' ? '승인 대기' : u.state}
                  </span>
                  {u.state === 'device' && (
                    <button
                      type="button"
                      disabled={!connected || busy}
                      onClick={() => void connectUsb(u.serial)}
                      className="ml-auto rounded bg-sky-500/20 px-2.5 py-0.5 text-[11px] font-medium text-sky-300 ring-1 ring-sky-400/40 hover:bg-sky-500 hover:text-slate-950 disabled:opacity-40"
                    >
                      무선 ADB 연결
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {status && status.wirelessDevices.length > 0 && (
            <div className="divide-y divide-slate-800 rounded-lg bg-slate-950/70 ring-1 ring-slate-800">
              {status.wirelessDevices.map((d) => (
                <div key={d.target} className="flex flex-wrap items-center gap-3 px-3 py-2 text-xs">
                  <span className={`h-2 w-2 rounded-full ${d.state === 'device' ? 'bg-emerald-400' : 'bg-amber-400'}`} />
                  <span className="font-semibold text-slate-100">{d.model}</span>
                  <span className="font-mono text-slate-400">{d.target}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      d.previewRunning ? 'bg-sky-400/15 text-sky-300' : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {d.previewRunning ? 'scrcpy 실행 중 (15fps · 1280p)' : '미리보기 대기'}
                  </span>
                  <div className="ml-auto flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy || d.state !== 'device'}
                      onClick={() => void togglePreview(d)}
                      className={`rounded px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-40 ${
                        d.previewRunning
                          ? 'bg-amber-400 text-slate-950 hover:bg-amber-300'
                          : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                      }`}
                    >
                      {d.previewRunning ? '■ 미리보기 중지' : '▶ scrcpy 미리보기'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void disconnect(d.target)}
                      className="rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-300 ring-1 ring-slate-700 hover:bg-slate-700 disabled:opacity-40"
                    >
                      연결 해제
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
