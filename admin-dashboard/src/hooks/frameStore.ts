export interface DeviceFrame {
  data: string;
  mimeType?: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  timestamp: number;
  receivedAt: number;
}

type Listener = () => void;

/**
 * 프레임 수신 폭주 시 전체 대시보드 재렌더를 막기 위한 외부 스토어.
 * rAF(또는 16ms) 단위로 같은 기기의 프레임을 마지막 1건만 병합해 해당 기기 구독자에게만 알린다.
 */
export class FrameStore {
  private readonly frames = new Map<string, DeviceFrame>();
  private readonly pending = new Map<string, DeviceFrame>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private scheduled = false;

  set(serial: string, frame: Omit<DeviceFrame, 'receivedAt'>): void {
    if (typeof document !== 'undefined' && document.hidden) return;
    this.pending.set(serial, { ...frame, receivedAt: Date.now() });
    if (this.scheduled) return;
    this.scheduled = true;
    const flush = () => {
      this.scheduled = false;
      if (this.pending.size === 0) return;
      const batch = [...this.pending.entries()];
      this.pending.clear();
      for (const [s, f] of batch) {
        this.frames.set(s, f);
        this.emit(s);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(flush);
    } else {
      setTimeout(flush, 16);
    }
  }

  get(serial: string): DeviceFrame | undefined {
    return this.frames.get(serial);
  }

  clear(serial?: string): void {
    if (serial) {
      this.pending.delete(serial);
      if (this.frames.delete(serial)) this.emit(serial);
      return;
    }
    const keys = new Set([...this.frames.keys(), ...this.pending.keys()]);
    this.pending.clear();
    this.frames.clear();
    for (const k of keys) this.emit(k);
  }

  isFresh(serial: string, now: number, windowMs = 10_000): boolean {
    const f = this.frames.get(serial);
    return Boolean(f && now - f.receivedAt <= windowMs);
  }

  countFresh(serials: string[], now: number, windowMs = 10_000): number {
    let n = 0;
    for (const s of serials) {
      if (this.isFresh(s, now, windowMs)) n++;
    }
    return n;
  }

  subscribeDevice(serial: string, listener: Listener): () => void {
    let set = this.listeners.get(serial);
    if (!set) {
      set = new Set();
      this.listeners.set(serial, set);
    }
    set.add(listener);
    return () => {
      const cur = this.listeners.get(serial);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.listeners.delete(serial);
    };
  }

  private emit(serial: string): void {
    const set = this.listeners.get(serial);
    if (!set) return;
    for (const l of set) l();
  }
}
